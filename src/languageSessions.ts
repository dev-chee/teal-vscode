import { realpath } from 'node:fs/promises';
import { isWithinRoot } from './platform';

export interface LanguageGroup {
    key: string;
    root: string;
    documents: readonly { uri: string; path: string }[];
    /** 稳定范围选择器不随打开的文档集合改变。 */
    selectorSignature?: string;
    foreground?: boolean;
}

export interface LanguageSession {
    isRunning(): boolean;
    handlesDiskChanges?(): boolean;
    dispose(): Promise<void>;
}

export interface LanguageSessionHost<Group extends LanguageGroup> {
    groups(): readonly Group[];
    start(group: Group): Promise<LanguageSession>;
    report(error: unknown): void;
    changed?(): void;
}

/** 串行管理会话和刷新事件；编辑器事件与实际进程由宿主提供。 */
export class LanguageSessions<Group extends LanguageGroup> {
    private readonly sessions = new Map<string, { group: Group; root: string; signature: string; session: LanguageSession }>();
    private readonly dirtyRoots = new Set<string>();
    private readonly forcedRoots = new Set<string>();
    private queue: Promise<void> = Promise.resolve();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private timerUrgent = false;
    private forcePending = false;
    private stopping = false;

    constructor(private readonly host: LanguageSessionHost<Group>) {}

    diskChanged(file: { uri: string; path: string }): void {
        if (this.stopping) return;
        for (const group of this.host.groups()) {
            const current = this.sessions.get(group.key)?.session;
            // 原生 LSP 已登记文件监听时由协议增量处理；旧工具链保留重启兜底。
            if (current?.isRunning() && current.handlesDiskChanges?.()) continue;
            if (!group.documents.some((document) => document.uri === file.uri) && isWithinRoot(group.root, file.path)) {
                this.dirtyRoots.add(group.key);
            }
        }
        if (this.dirtyRoots.size) this.schedule();
    }

    owner(file: string): string | undefined {
        let owner: { key: string; length: number } | undefined;
        for (const { group, root, session } of this.sessions.values()) {
            if (!session.isRunning()) continue;
            // 只比较实际包含输入路径的根；链接目标长度不能决定编辑器别名的层级。
            const canonicalLength = isWithinRoot(root, file) ? root.length : -1;
            const editorLength = group.root === root ? canonicalLength : isWithinRoot(group.root, file) ? group.root.length : -1;
            const length = Math.max(canonicalLength, editorLength);
            if (length >= 0 && (!owner || length > owner.length)) {
                owner = { key: group.key, length };
            }
        }
        return owner?.key;
    }

    schedule(force = false, urgent = false): void {
        if (this.stopping) return;
        // 全量刷新也覆盖正在启动、尚未登记到 sessions 的会话。
        this.forcePending ||= force;
        // 首次打开新根时不能把启动推迟到普通刷新防抖的末端；
        // 后续事件不再延长已经安排的快速启动，仍合并短时批量打开。
        if (this.timer && this.timerUrgent) return;
        if (this.timer) clearTimeout(this.timer);
        this.timerUrgent = urgent;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.timerUrgent = false;
            void this.refresh().catch((error: unknown) => this.host.report(error));
        }, urgent ? 50 : 400);
    }

    scheduleOpening(key: string): void {
        this.schedule(false, !this.sessions.get(key)?.session.isRunning());
    }

    scheduleScopes(keys: readonly string[]): void {
        if (this.stopping || !keys.length) return;
        for (const key of keys) this.forcedRoots.add(key);
        this.schedule();
    }

    refresh(force = false): Promise<void> {
        return this.enqueue(force);
    }

    /** 工具链切换只刷新受影响的根；启动错误必须返回给更新器以恢复旧选择。 */
    refreshScopes(keys: readonly string[], force = false): Promise<void> {
        return this.enqueue(force, new Set(keys), true);
    }

    private enqueue(force: boolean, keys?: ReadonlySet<string>, strict = false): Promise<void> {
        const operation = this.queue.then(() => this.reconcile(force, keys, strict)).finally(() => this.host.changed?.());
        this.queue = operation.catch(() => {});
        return operation;
    }

    private async stop(key: string, session: LanguageSession): Promise<void> {
        const current = this.sessions.get(key);
        this.sessions.delete(key);
        try { await session.dispose(); }
        catch (error) {
            // 停止失败时保留句柄供重试，不能同时启动同根的第二个进程。
            if (current) this.sessions.set(key, current);
            this.dirtyRoots.add(key);
            throw error;
        }
    }

    private async reconcile(force: boolean, keys?: ReadonlySet<string>, strict = false): Promise<void> {
        const groups = new Map((this.stopping ? [] : this.host.groups()).map((group) => [group.key, group]));
        const dirty = new Set(this.dirtyRoots);
        for (const key of dirty) if (!keys || keys.has(key)) this.dirtyRoots.delete(key);
        const scopedForce = new Set(this.forcedRoots);
        for (const key of scopedForce) if (!keys || keys.has(key)) this.forcedRoots.delete(key);
        force ||= this.forcePending;
        if (!keys) this.forcePending = false;
        const signature = (group: Group) => group.selectorSignature ?? group.documents.map((document) => document.uri).sort().join('\n');
        const failures: unknown[] = [];
        for (const [key, current] of [...this.sessions]) {
            if (keys && !keys.has(key)) continue;
            const group = groups.get(key);
            const documentSetChanged = !!group && (current.group.documents.length !== group.documents.length
                || current.group.documents.some((document, index) => document.uri !== group.documents[index]?.uri));
            // 稳定 selector 不能隐瞒工作区链接被重新指向的事实；新文档加入时
            // 仅复核一次根身份，不重新解析原有文档或重启正常的根。
            const rootChanged = !!group && documentSetChanged && current.signature === signature(group)
                && (await realpath(group.root).catch(() => undefined)) !== current.root;
            if (!group || force || scopedForce.has(key) || dirty.has(key) || rootChanged || current.signature !== signature(group) || (strict || documentSetChanged) && !current.session.isRunning()) {
                try { await this.stop(key, current.session); }
                catch (error) { failures.push(error); }
            } else {
                current.group = group;
            }
        }
        if (failures.length) throw new AggregateError(failures, 'Some Teal language sessions could not be stopped.');
        const pending = [...groups].filter(([key]) => (!keys || keys.has(key)) && !this.sessions.has(key));
        const disjoint = async (left: Group, right: Group): Promise<boolean> => {
            const [a, b] = await Promise.all([left.root, right.root].map(root => realpath(root).catch(() => undefined)));
            return !!a && !!b && [left.root, a].every(l =>
                [right.root, b].every(r => !isWithinRoot(l, r) && !isWithinRoot(r, l)));
        };
        // 前台根不与后台根争抢首次初始化。只有和排在前面的根均不重叠时
        // 才能提前，保留嵌套及物理别名的既有归属顺序。
        const foreground = pending.findIndex(([, group]) => group.foreground);
        if (foreground > 0) {
            const selected = pending[foreground];
            let canMove = true;
            for (const [, earlier] of pending.slice(0, foreground)) {
                if (!await disjoint(selected[1], earlier)) { canMove = false; break; }
            }
            if (canMove) pending.unshift(...pending.splice(foreground, 1));
        }
        const start = async ([key, group]: [string, Group]) => {
            if (this.stopping) return;
            try {
                const documentSignature = signature(group);
                const session = await this.host.start(group);
                const root = await realpath(group.root).catch(() => group.root);
                this.sessions.set(key, { group, root, session, signature: documentSignature });
                if (this.stopping) await this.stop(key, session);
            } catch (error) {
                this.host.report(error);
                if (strict) failures.push(error);
            }
        };
        for (let i = 0; i < pending.length && !this.stopping;) {
            const first = pending[i], second = pending[i + 1];
            let batch = [first];
            // 仅独立物理后台根并发启动，最多两个进程。
            if (second && !first[1].foreground && !second[1].foreground && await disjoint(first[1], second[1])) {
                batch = [first, second];
            }
            const results = await Promise.allSettled(batch.map(start));
            for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
            i += batch.length;
        }
        if (failures.length) throw new AggregateError(failures, 'Some Teal language sessions could not be started.');
    }

    async dispose(): Promise<void> {
        this.stopping = true;
        if (this.timer) clearTimeout(this.timer);
        await this.refresh();
    }
}
