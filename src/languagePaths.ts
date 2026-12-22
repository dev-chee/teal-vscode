import { realpath } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { isWithinRoot } from './platform';

/** The editor's Windows URI conversion lowercases the drive letter; do not
 * treat otherwise different spellings (including directory aliases) as equal. */
export function sameFormattingPath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
    const drive = (file: string) => platform === 'win32'
        ? file.replace(/^[A-Z]:/, value => value.toLowerCase()) : file;
    return drive(left) === drive(right);
}

function key(file: string): string {
    const normalized = path.normalize(file);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function mapLimit<T, Result>(values: readonly T[], limit: number, action: (value: T) => Promise<Result>): Promise<Result[]> {
    const output = new Array<Result>(values.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
        for (;;) {
            const index = next++;
            if (index >= values.length) return;
            output[index] = await action(values[index]);
        }
    });
    await Promise.all(workers);
    return output;
}

export type ResolvedDocumentPaths = ReadonlyMap<string, string | undefined>;

function uniqueDocuments(documents: readonly { path: string }[]): Map<string, string> {
    const unique = new Map<string, string>();
    for (const document of documents) unique.set(key(document.path), unique.get(key(document.path)) ?? document.path);
    return unique;
}

/** 解析一份打开文档快照；多个工作区根可复用同一结果。 */
export async function resolveDocumentPaths(documents: readonly { path: string }[]): Promise<ResolvedDocumentPaths> {
    const unique = uniqueDocuments(documents);
    return new Map(await mapLimit([...unique.entries()], 16, async ([documentKey, document]) => [
        documentKey,
        await realpath(document).catch(() => undefined),
    ] as const));
}

/** 服务端使用规范路径；编辑器仍使用原工作区及已打开文档的路径。 */
export class LanguagePaths {
    private readonly canonical = new Map<string, string>();
    private readonly editor = new Map<string, string>();
    private readonly aliases = new Map<string, string[]>();
    private readonly owned = new Set<string>();

    private constructor(private readonly root: string, private readonly canonicalRoot: string) {}

    static async create(root: string, documents: readonly { path: string }[], resolvedPaths?: ResolvedDocumentPaths): Promise<LanguagePaths> {
        const result = new LanguagePaths(root, await realpath(root).catch(() => root));
        // 分组文档先于跨根快照列出；保留该优先级，同时避免同一路径重复访问远程文件系统。
        const unique = uniqueDocuments(documents);
        const resolved = resolvedPaths ?? await resolveDocumentPaths(documents);
        for (const [documentKey, document] of unique) {
            const canonical = resolved.has(documentKey) ? resolved.get(documentKey) ?? result.toCanonical(document)
                : await realpath(document).catch(() => result.toCanonical(document));
            result.remember(documentKey, document, canonical);
        }
        return result;
    }

    private remember(documentKey: string, file: string, canonical: string): void {
        this.canonical.set(documentKey, canonical);
        const canonicalKey = key(canonical);
        const aliases = this.aliases.get(canonicalKey);
        if (aliases) aliases.push(file);
        else this.aliases.set(canonicalKey, [file]);
        if (!this.editor.has(canonicalKey)) this.editor.set(canonicalKey, file);
    }

    /** 新打开的文档在 didOpen 序列化前登记；已解析的初始快照不再次 I/O。 */
    openDocument(file: string): void {
        const documentKey = key(file);
        let canonical = this.canonical.get(documentKey);
        if (canonical === undefined) {
            // 只解析新增文档一次。同步边界避免 didChange 或请求先于 didOpen
            // 使用错误的链接 URI；批量初始文档仍使用异步并发快照。
            try { canonical = realpathSync.native(file); }
            catch { canonical = this.toCanonical(file); }
            this.remember(documentKey, file, canonical);
        }
        const canonicalKey = key(canonical);
        const previous = this.editor.get(canonicalKey);
        if (!previous || !this.owned.has(key(previous))) this.editor.set(canonicalKey, file);
        this.owned.add(documentKey);
    }

    closeDocument(file: string): void {
        const documentKey = key(file);
        const canonical = this.canonical.get(documentKey);
        this.owned.delete(documentKey);
        this.canonical.delete(documentKey);
        if (canonical === undefined) return;
        const canonicalKey = key(canonical);
        const aliases = this.aliases.get(canonicalKey);
        if (aliases) {
            const index = aliases.findIndex(alias => key(alias) === documentKey);
            if (index >= 0) aliases.splice(index, 1);
            if (!aliases.length) this.aliases.delete(canonicalKey);
        }
        if (key(this.editor.get(canonicalKey) ?? '') !== documentKey) return;
        this.editor.delete(canonicalKey);
        // 仅检查同一个物理文件的别名，不扫描工作区所有打开文档。
        const fallback = aliases?.find(alias => this.owned.has(key(alias))) ?? aliases?.[0];
        if (fallback !== undefined) this.editor.set(canonicalKey, fallback);
    }

    toCanonical(file: string): string {
        return this.canonical.get(key(file)) ?? (isWithinRoot(this.root, file)
            ? path.join(this.canonicalRoot, path.relative(this.root, file)) : file);
    }

    toEditor(file: string): string {
        return this.editor.get(key(file)) ?? (isWithinRoot(this.canonicalRoot, file)
            ? path.join(this.root, path.relative(this.canonicalRoot, file)) : file);
    }
}
