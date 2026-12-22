import * as path from 'node:path';
import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import * as vscode from 'vscode';
import { CancellationToken, CloseAction, ErrorAction, LanguageClient, State, type LanguageClientOptions } from 'vscode-languageclient/node';
import { stringArray } from './configuration';
import { isLocalTealDocument } from './documents';
import { toolInvocation, isSupported } from './environment';
import { LanguagePaths, resolveDocumentPaths, sameFormattingPath, type ResolvedDocumentPaths } from './languagePaths';
import { LanguageDiagnostics } from './languageDiagnostics';
import { isWithinRoot } from './platform';
import { LanguageSessions, type LanguageGroup, type LanguageSession } from './languageSessions';
import { languageServerEnvironment, releaseLanguageServerExecutable, stageLanguageServerExecutable } from './languageServerExecutable';
import { launchLanguageServer } from './languageServerProcess';
import { FormatterWorker } from './formatterWorker';
import type { Reporter } from './reporting';
import type { ToolInvocation } from './toolchain';
import type { PersistentFormatter } from './formatting';

interface Group extends LanguageGroup {
    folder: vscode.WorkspaceFolder;
    workspace: boolean;
    patterns: string[];
    documents: { uri: string; path: string }[];
    allDocuments: { path: string }[];
    resolvePaths(): Promise<ResolvedDocumentPaths>;
}

function globLiteral(value: string): string {
    return value.replace(/[?*[\]{}]/g, (character) => `[${character}]`);
}

/** VS Code 事件、文档和进程适配；会话调度规则集中在 LanguageSessions。 */
export class LanguageClients {
    private readonly sessions: LanguageSessions<Group>;
    private readonly subscriptions: vscode.Disposable[];
    private readonly diagnostics = new Set<LanguageDiagnostics<vscode.Uri, vscode.Diagnostic>>();
    private readonly paths = new Map<string, LanguagePaths>();
    private readonly formatters = new Map<string, PersistentFormatter>();

    constructor(private readonly reporter: Reporter) {
        this.sessions = new LanguageSessions({ groups: () => this.groups(), start: (group) => this.start(group), report: (error) => reporter.report(error), changed: () => { for (const diagnostics of this.diagnostics) diagnostics.refresh(); } });
        const localDocuments = new Set(vscode.workspace.textDocuments.filter(isLocalTealDocument).map(document => document.uri.toString()));
        this.subscriptions = [
            vscode.workspace.onDidOpenTextDocument(document => {
                if (isLocalTealDocument(document)) {
                    localDocuments.add(document.uri.toString());
                    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
                    this.sessions.scheduleOpening((folder?.uri ?? vscode.Uri.file(path.dirname(document.uri.fsPath))).toString());
                }
            }),
            vscode.workspace.onDidCloseTextDocument(document => {
                // Close 也可能来自语言模式切换；按此前的成员身份判断。
                if (localDocuments.delete(document.uri.toString()) || document.languageId === 'teal' && document.uri.scheme === 'file') this.sessions.schedule();
            }),
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.sessions.schedule(true)),
            vscode.workspace.onDidGrantWorkspaceTrust(() => this.sessions.schedule(true)),
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration('teal')) reporter.reset();
                // 运行参数、工具链自动更新开关等不会改变已启动 LSP 的配置。
                const sections = ['teal.lsp', 'teal.toolchain.path', 'teal.toolchain.release'];
                if (sections.some(section => event.affectsConfiguration(section))) {
                    this.sessions.scheduleScopes(this.groups().filter(group =>
                        sections.some(section => event.affectsConfiguration(section, group.folder.uri))).map(group => group.key));
                }
            }),
        ];
    }

    private groups(): Group[] {
        if (!isSupported() || !vscode.workspace.isTrusted) return [];
        const allDocuments = vscode.workspace.textDocuments.filter(isLocalTealDocument).map(document => ({ path: document.uri.fsPath }));
        let pathSnapshot: Promise<ResolvedDocumentPaths> | undefined;
        const resolvePaths = () => pathSnapshot ??= resolveDocumentPaths(allDocuments);
        const groups = new Map<string, Group>();
        const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
        for (const document of vscode.workspace.textDocuments) {
            if (!isLocalTealDocument(document)) continue;
            const parent = vscode.Uri.file(path.dirname(document.uri.fsPath));
            const workspace = vscode.workspace.getWorkspaceFolder(document.uri);
            const folder = workspace ?? { uri: parent, name: path.basename(parent.fsPath), index: 0 };
            const key = folder.uri.toString();
            const group = groups.get(key) ?? { key, root: folder.uri.fsPath, folder, workspace: !!workspace, patterns: [], documents: [], allDocuments, resolvePaths };
            group.documents.push({ uri: document.uri.toString(), path: document.uri.fsPath });
            groups.set(key, group);
        }
        const activeDocument = vscode.window?.activeTextEditor?.document;
        const activeUri = activeDocument && isLocalTealDocument(activeDocument) ? activeDocument.uri.toString() : undefined;
        for (const group of groups.values()) {
            group.foreground = activeUri !== undefined && group.documents.some(document => document.uri === activeUri);
            // 工作区叶根使用稳定递归选择器；非工作区文件按其直属目录分组。
            // 包含嵌套工作区的父根保留精确文档选择器，避免两个客户端同时
            // 处理子根的缓冲区及请求（VS Code glob 不支持整棵子树排除）。
            const nested = group.workspace && workspaceFolders.some(folder =>
                folder.uri.toString() !== group.key && isWithinRoot(group.root, folder.uri.fsPath));
            const root = globLiteral(group.root.replace(/\\/g, '/').replace(/\/$/, ''));
            group.patterns = nested ? group.documents.map(document => globLiteral(document.path.replace(/\\/g, '/')))
                : [root + (group.workspace ? '/**/*' : '/*')];
            group.selectorSignature = JSON.stringify([...group.patterns].sort());
        }
        return [...groups.values()];
    }

    private async start(group: Group): Promise<LanguageSession> {
        const config = vscode.workspace.getConfiguration('teal', group.folder.uri);
        const entryFiles = stringArray(config.get('lsp.entryFiles', []), 'teal.lsp.entryFiles').map((file) => path.resolve(group.root, file));
        const { command: sourceCommand, args } = await toolInvocation('teal-lsp', group.folder.uri);
        const sourceIdentity = await stat(sourceCommand);
        const command = await stageLanguageServerExecutable(sourceCommand);
        const diagnostics = new LanguageDiagnostics<vscode.Uri, vscode.Diagnostic>(group.key, file => this.sessions.owner(file));
        let clientPaths: LanguagePaths | undefined;
        let client: LanguageClient | undefined;
        let server: ReturnType<typeof launchLanguageServer> | undefined;
        let formatterWorker: FormatterWorker | undefined;
        let started = false;
        let stopping = false;
        const subscriptions: vscode.Disposable[] = [];
        const dispose = async () => {
            stopping = true;
            this.formatters.delete(group.key);
            this.diagnostics.delete(diagnostics);
            diagnostics.dispose();
            if (clientPaths && this.paths.get(group.key) === clientPaths) this.paths.delete(group.key);
            const failures: unknown[] = [];
            for (const subscription of subscriptions.splice(0)) {
                try { subscription.dispose(); }
                catch (error) { failures.push(error); }
            }
            const formatterShutdown = formatterWorker?.dispose().catch(error => { failures.push(error); });
            let shutdownError: unknown;
            // 在客户端自己的超时清掉连接前回收进程，让关闭事件结束旧连接上的待处理请求。
            const shutdown = client?.dispose(5000).then(() => true, error => {
                shutdownError = error;
                return false;
            }) ?? Promise.resolve(true);
            const graceful = await Promise.race([shutdown, delay(2000, false, { ref: false })]);
            try {
                const terminated = await server?.stop(graceful);
                await shutdown;
                await formatterShutdown;
                await releaseLanguageServerExecutable(command);
                if (!graceful || terminated) {
                    this.reporter.output.appendLine(`[LSP] Recovered shutdown in ${group.root}${shutdownError === undefined ? '' : `: ${String(shutdownError)}`}`);
                }
            } catch (error) {
                if (shutdownError !== undefined) failures.push(shutdownError);
                failures.push(error);
            }
            await formatterShutdown;
            if (failures.length) throw new AggregateError(failures, 'Language server cleanup failed.');
        };
        // 复制后的环境、客户端和监听器初始化也可能失败，统一纳入清理范围。
        try {
            const environment = await languageServerEnvironment(sourceCommand);
            const configEnvironment = [process.env.TEAL_HOME, process.env.TEAL_RUNTIME_DIR, process.env.HOME, process.env.USERPROFILE];
            // 跨工作区结果也优先复用已打开的缓冲区；本会话文档优先于其他别名。
            const paths = await LanguagePaths.create(group.root, [
                ...group.documents,
                ...group.allDocuments,
            ], await group.resolvePaths());
            clientPaths = paths;
            this.paths.set(group.key, paths);
            const activePaths = (file: string) => this.paths.get(this.sessions.owner(file) ?? group.key) ?? paths;
            const mapUri = (uri: vscode.Uri, map: (file: string) => string): vscode.Uri => {
                if (uri.scheme !== 'file') return uri;
                const file = map(uri.fsPath);
                return file === uri.fsPath ? uri : vscode.Uri.file(file).with({ query: uri.query, fragment: uri.fragment });
            };
            this.diagnostics.add(diagnostics);
            const nativeWatchers = new Set<string>();
            const options: LanguageClientOptions = {
                documentSelector: group.patterns.map(pattern => ({ language: 'teal', scheme: 'file', pattern })),
                workspaceFolder: group.folder,
                uriConverters: {
                    code2Protocol: uri => mapUri(uri, file => paths.toCanonical(file)).toString(),
                    protocol2Code: value => mapUri(vscode.Uri.parse(value), file => activePaths(file).toEditor(file)),
                },
                initializationOptions: { entryFiles },
                synchronize: {},
                outputChannel: this.reporter.output,
                traceOutputChannel: this.reporter.output,
                errorHandler: { error: () => ({ action: ErrorAction.Shutdown }), closed: () => ({ action: CloseAction.DoNotRestart }) },
                middleware: {
                    didOpen: async (document, next) => {
                        paths.openDocument(document.uri.fsPath);
                        await next(document);
                    },
                    didClose: async (document, next) => {
                        // next 同步构造协议 URI，完成后才释放别名；若期间重开则保留新映射。
                        await next(document);
                        if (!vscode.workspace.textDocuments.some(current =>
                            isLocalTealDocument(current) && current.uri.toString() === document.uri.toString())) {
                            for (const openPaths of this.paths.values()) openPaths.closeDocument(document.uri.fsPath);
                        }
                    },
                    handleRegisterCapability: async (params, next) => {
                        await next(params, CancellationToken.None);
                        for (const registration of params.registrations) {
                            // 只有服务器实际登记了文件监听，才可以不重启。
                            if (registration.method === 'workspace/didChangeWatchedFiles'
                                && Array.isArray(registration.registerOptions?.watchers)
                                && registration.registerOptions.watchers.some((watcher: { globPattern?: string | { pattern?: string }; kind?: number }) =>
                                    (typeof watcher.globPattern === 'string' ? watcher.globPattern : watcher.globPattern?.pattern) === '**/*.tl'
                                    && (watcher.kind === undefined || (watcher.kind & 7) === 7))) nativeWatchers.add(registration.id);
                        }
                    },
                    handleUnregisterCapability: async (params, next) => {
                        await next(params, CancellationToken.None);
                        for (const registration of params.unregisterations) nativeWatchers.delete(registration.id);
                    },
                    handleDiagnostics: (uri, items, next) => diagnostics.update(uri, activePaths(uri.fsPath).toCanonical(uri.fsPath), items, next),
                    provideWorkspaceSymbols: async (query, token, next) => {
                        const symbols = await next(query, token);
                        // 同一个 workspace-symbol 响应通常有多个位于同一文件的符号。
                        // 只在单个同步过滤阶段复用归属结果，不跨请求缓存拓扑。
                        const owners = new Map<string, string | undefined>();
                        return symbols?.filter(symbol => {
                            const file = symbol.location.uri.fsPath;
                            if (!owners.has(file)) owners.set(file, this.sessions.owner(activePaths(file).toCanonical(file)));
                            return owners.get(file) === group.key;
                        });
                    },
                },
            };
            const active = new class extends LanguageClient {
                override error(message: string, data?: unknown, showNotification?: boolean | 'force'): void {
                    // 回收旧连接时保留协议日志，由会话管理器报告真正的重启失败。
                    super.error(message, data, stopping ? false : showNotification);
                }
            }('teal', `Teal (${group.folder.name})`, () => {
                server = launchLanguageServer(command, group.root, environment, message => this.reporter.output.appendLine(message), args);
                return server.ready;
            }, options);
            client = active;
            subscriptions.push(active.onDidChangeState((event) => {
                if (event.newState === State.Stopped && started && !stopping) {
                    this.reporter.report(new Error(`Language server stopped for ${group.folder.name}. Run teal.restartServer to retry.`));
                }
            }));
            const fileWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(group.folder, '**/*.tl'));
            subscriptions.push(fileWatcher);
            // 同一根监听经语言客户端批量发送。即使原生动态监听正换代，
            // 本地文件变化仍有通知；未登记能力的旧服务保留 restart 回退。
            options.synchronize!.fileEvents = fileWatcher;
            const changed = (uri: vscode.Uri) => this.sessions.diskChanged({ uri: uri.toString(), path: uri.fsPath });
            subscriptions.push(fileWatcher.onDidCreate(changed), fileWatcher.onDidDelete(changed), fileWatcher.onDidChange(changed));
            const session: LanguageSession = {
                isRunning: () => active.state === State.Running,
                handlesDiskChanges: () => nativeWatchers.size > 0,
                dispose,
            };
            this.reporter.output.appendLine(`[LSP] Starting ${command} in ${group.root}`);
            await active.start();
            started = true;
            const experimental = active.initializeResult?.capabilities.experimental as {
                tealDocumentFormatting?: { version?: number; method?: string };
                tealFormatWorker?: { version?: number; method?: string; argument?: string };
            } | undefined;
            const formatCapability = experimental?.tealDocumentFormatting;
            const workerCapability = experimental?.tealFormatWorker;
            if (workerCapability?.version === 1 && workerCapability.method === 'teal/format' && workerCapability.argument === '--editor-stdio') {
                formatterWorker = new FormatterWorker(command, group.root, environment, message => this.reporter.output.appendLine(message));
            }
            if (formatterWorker || (formatCapability?.version === 1 && formatCapability.method === 'teal/formatDocument')) {
                this.formatters.set(group.key, async (document, invocation, token) => {
                    // Only the same selected multicall executable, scope and canonical source
                    // may reuse the persistent formatter. Prefer CLI on path aliases or upgrade.
                    const expectedRoot = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? path.dirname(document.uri.fsPath);
                    if (stopping || active.state !== State.Running
                        || !sameFormattingPath(group.root, expectedRoot)
                        || [process.env.TEAL_HOME, process.env.TEAL_RUNTIME_DIR, process.env.HOME, process.env.USERPROFILE]
                            .some((value, index) => value !== configEnvironment[index])
                        || !sameFormattingPath(invocation.command, sourceCommand) || invocation.args.join(' ') !== 'fmt'
                        || !sameFormattingPath(paths.toCanonical(document.uri.fsPath), document.uri.fsPath)
                        || vscode.workspace.textDocuments.some(other => other !== document && isLocalTealDocument(other)
                            && sameFormattingPath(paths.toCanonical(other.uri.fsPath), document.uri.fsPath))
                        || vscode.languages.match(options.documentSelector!, document) === 0) return undefined;
                    const identity = await stat(sourceCommand).catch(() => undefined);
                    if (!identity || identity.size !== sourceIdentity.size || identity.mtimeMs !== sourceIdentity.mtimeMs
                        || identity.ctimeMs !== sourceIdentity.ctimeMs || identity.ino !== sourceIdentity.ino || identity.dev !== sourceIdentity.dev) return undefined;
                    const version = document.version;
                    try {
                        if (formatterWorker) {
                            const result = await formatterWorker.format(document.uri.fsPath, version, document.getText(), token);
                            if (document.isClosed || document.version !== version || token.isCancellationRequested) return undefined;
                            return result;
                        }
                        const edits = await active.sendRequest<{ range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[] | null>(
                            'teal/formatDocument', {
                                textDocument: { ...active.code2ProtocolConverter.asTextDocumentIdentifier(document), version },
                                options: { tabSize: 4, insertSpaces: true },
                            }, token);
                        if (document.isClosed || document.version !== version || token.isCancellationRequested) return undefined;
                        if (edits === null) return undefined;
                        if (edits.length === 0) return document.getText();
                        const edit = edits[0];
                        const end = document.positionAt(document.getText().length);
                        if (edits.length !== 1 || edit.range.start.line !== 0 || edit.range.start.character !== 0
                            || edit.range.end.line !== end.line || edit.range.end.character !== end.character) return undefined;
                        return edit.newText;
                    } catch {
                        // Old/disconnected/mismatched servers or native format errors retain
                        // the existing CLI path, including its diagnostics.
                        return undefined;
                    }
                });
            }
            return session;
        } catch (error) {
            try { await dispose(); }
            catch (cleanup) { throw new AggregateError([error, cleanup], `Language server startup failed: ${String(error)}; cleanup also failed.`, { cause: cleanup }); }
            throw error;
        }
    }

    async formatDocument(document: vscode.TextDocument, invocation: ToolInvocation, token: vscode.CancellationToken): Promise<string | undefined> {
        const owner = this.sessions.owner(document.uri.fsPath);
        return owner === undefined ? undefined : this.formatters.get(owner)?.(document, invocation, token);
    }

    refresh(force = false): Promise<void> { return this.sessions.refresh(force); }

    refreshScopes(keys: readonly string[], force = false): Promise<void> { return this.sessions.refreshScopes(keys, force); }

    async dispose(): Promise<void> {
        for (const subscription of this.subscriptions) subscription.dispose();
        await this.sessions.dispose();
    }
}
