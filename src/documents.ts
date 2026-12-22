import { sameFilePath } from './platform';

export interface SourceDocument {
    readonly uri: { readonly scheme: string; readonly fsPath: string };
    readonly isClosed: boolean;
    readonly isDirty: boolean;
    save(): PromiseLike<boolean>;
}

export function isLocalTealDocument(document: { uri: { scheme: string }; languageId: string; isClosed: boolean }): boolean {
    return document.uri.scheme === 'file' && document.languageId === 'teal' && !document.isClosed;
}

export async function saveDocument(document: SourceDocument): Promise<void> {
    if (!await document.save()) throw new Error('The Teal file could not be saved.');
}

/** 同路径的 Git 历史文档和已关闭文档不代表磁盘上将执行的程序。 */
export async function saveProgram(program: string, documents: readonly SourceDocument[]): Promise<void> {
    // 精确路径优先；只有同一磁盘文件的别名才参与回退匹配。
    const candidates = documents.filter(item => item.uri.scheme === 'file' && !item.isClosed);
    let document = candidates.find(item => item.uri.fsPath === program);
    if (!document) {
        // 别名扫描仍以文档原顺序选择；独立身份查询有限并发，
        // 避免大量无关打开文件把启动调试变成串行磁盘往返。
        const batchSize = 8;
        for (let start = 0; start < candidates.length && !document; start += batchSize) {
            const batch = candidates.slice(start, start + batchSize);
            const matches = batch.map(candidate => sameFilePath(candidate.uri.fsPath, program));
            for (let i = 0; i < batch.length; i++) {
                if (await matches[i]) { document = batch[i]; break; }
            }
        }
    }
    if (document?.isDirty) {
        await saveDocument(document);
        // 编辑器可能通过原子替换保存；硬链接别名不再对应同一文件时必须中止。
        if (!await sameFilePath(document.uri.fsPath, program)) throw new Error('The saved document no longer identifies the launch program.');
    }
}
