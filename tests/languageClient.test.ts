import assert from 'node:assert/strict';
import childProcess, { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import Module, { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import * as executables from '../src/languageServerExecutable';
import type { Reporter } from '../src/reporting';
import type { LanguageClientOptions, ServerOptions } from 'vscode-languageclient/node';
import { isWithinRoot } from '../src/platform';

const loader = Module as unknown as { _load(request: string, parent: NodeModule | undefined, isMain?: boolean): unknown };
const originalLoad = loader._load;
const load = createRequire(__filename);
const noop = () => ({ dispose() {} });
let entries: unknown = [];
let fault: 'constructor' | 'watcher' | 'listener' | 'start' | undefined;
let executableFile = '';
let executableArgs: string[] = [];
let disposedClients = 0;
let disposedWatchers = 0;
let exerciseProcess = false;
let shutdownTimesOut = false;
let closedBeforeClientTimeout = false;
let watcherChanged: ((uri: ReturnType<typeof fileUri>) => void) | undefined;
let configChanged: ((event: { affectsConfiguration(section: string): boolean }) => void) | undefined;
let shutdownNotification: boolean | 'force' | undefined;
const folder = { uri: { fsPath: tmpdir(), toString: () => pathToFileURL(tmpdir()).toString() }, name: 'fixture', index: 0 };
let folders: Array<typeof folder> = [];
const clientOptions: LanguageClientOptions[] = [];
function fileUri(file: string) {
    const uri = { scheme: 'file', fsPath: file, query: '', fragment: '', toString: () => pathToFileURL(file).toString(), with: () => uri };
    return uri;
}
const vscode = {
    workspace: {
        isTrusted: true,
        get workspaceFolders() { return folders; },
        textDocuments: [{ uri: { scheme: 'file', fsPath: path.join(tmpdir(), 'main.tl'), toString: () => pathToFileURL(path.join(tmpdir(), 'main.tl')).toString() }, languageId: 'teal', isClosed: false }],
        getWorkspaceFolder: (uri: { fsPath: string }) => folders.filter(item => isWithinRoot(item.uri.fsPath, uri.fsPath)).sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0] ?? folder,
        getConfiguration: () => ({ get: () => entries }),
        onDidOpenTextDocument: noop, onDidCloseTextDocument: noop,
        onDidChangeWorkspaceFolders: noop, onDidGrantWorkspaceTrust: noop,
        onDidChangeConfiguration: (listener: typeof configChanged) => { configChanged = listener; return noop(); },
        createFileSystemWatcher: () => {
            if (fault === 'watcher') throw new Error('watcher setup failed');
            return { dispose() { disposedWatchers++; }, onDidCreate: () => {
                if (fault === 'listener') throw new Error('watcher listener failed');
                return noop();
            }, onDidChange: (listener: typeof watcherChanged) => { watcherChanged = listener; return noop(); }, onDidDelete: noop };
        },
    },
    Uri: { file: fileUri, parse: (value: string) => fileUri(fileURLToPath(value)) },
    RelativePattern: class {},
    Disposable: { from: (...items: Array<{ dispose(): void }>) => ({ dispose() { items.forEach(item => item.dispose()); } }) },
};
class Client {
    state = 2;
    private child: ChildProcessWithoutNullStreams | undefined;
    constructor(_id: string, _name: string, private readonly server: ServerOptions, options: LanguageClientOptions) {
        if (fault === 'constructor') throw new Error('client construction failed');
        clientOptions.push(options);
    }
    onDidChangeState = noop;
    error(_message: string, _data?: unknown, showNotification?: boolean | 'force') { shutdownNotification = showNotification; }
    async start() {
        if (fault === 'start') throw new Error('client startup failed');
        if (exerciseProcess && typeof this.server === 'function') this.child = await this.server() as ChildProcessWithoutNullStreams;
    }
    async dispose(timeout = 2000) {
        disposedClients++;
        if (shutdownTimesOut) {
            if (this.child) {
                closedBeforeClientTimeout = await Promise.race([
                    once(this.child, 'close').then(() => true),
                    delay(timeout, false, { ref: false }),
                ]);
            }
            this.error('Connection closed', undefined, 'force');
            throw new Error('Stopping the server timed out');
        }
        this.child?.stdin.end();
    }
}

loader._load = (request, parent, isMain) => {
    if (request === 'vscode') return vscode;
    if (request === 'vscode-languageclient/node') return { CancellationToken: { None: {} }, LanguageClient: Client, State: { Running: 2 }, CloseAction: {}, ErrorAction: {} };
    if (request === './environment' && parent?.filename.endsWith('languageClient.js')) return { isSupported: () => true, toolInvocation: async () => ({ command: executableFile, args: executableArgs, cli: executableFile }) };
    return originalLoad.call(Module, request, parent, isMain);
};
const { LanguageClients } = load('../src/languageClient') as typeof import('../src/languageClient');
loader._load = originalLoad;

for (const failure of ['configuration', 'constructor', 'watcher', 'listener', 'start', 'none'] as const) {
    test(`language client releases staged executables after ${failure}`, async t => {
        const root = await mkdtemp(path.join(tmpdir(), 'teal-client-lifecycle-'));
        const source = path.join(root, 'teal.exe');
        executableFile = source;
        await writeFile(source, 'fixture executable, never executed');
        entries = failure === 'configuration' ? [123] : [];
        fault = failure === 'configuration' || failure === 'none' ? undefined : failure;
        disposedClients = disposedWatchers = 0;
        const errors: string[] = [];
        const copies: string[] = [];
        const stage = executables.stageLanguageServerExecutable;
        t.mock.method(executables, 'stageLanguageServerExecutable', async (file: string) => {
            const copy = await stage(file, 'win32');
            copies.push(copy);
            return copy;
        });
        const reporter = { report(error: Error) { errors.push(error.message); }, output: { appendLine() {} } } as unknown as Reporter;
        const clients = new LanguageClients(reporter);
        try {
            await clients.refresh();
            if (failure === 'none') {
                assert.deepEqual(errors, []);
                assert.equal(await readFile(copies[0], 'utf8'), 'fixture executable, never executed');
                await clients.dispose();
                assert.equal(disposedClients, 1);
                assert.equal(disposedWatchers, 1);
            } else {
                assert.equal(errors.length, 1);
                assert.match(errors[0], failure === 'configuration' ? /entryFiles.*array of strings/ : /failed/);
                if (failure === 'configuration') assert.equal(copies.length, 0, 'validate before copying');
            }
            for (const file of copies) await assert.rejects(readFile(file), /ENOENT/);
        } finally {
            await clients.dispose();
            await executables.disposeLanguageServerExecutables();
            await rm(root, { recursive: true, force: true });
        }
    });
}

test('restart recovers from shutdown timeout and launches a fresh copy of the configured toolchain', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'teal-client-restart-'));
    executableFile = path.join(directory, 'tealc.exe');
    executableArgs = ['lsp'];
    t.after(() => { executableArgs = []; });
    await writeFile(executableFile, 'first image');
    entries = [];
    fault = undefined;
    exerciseProcess = true;
    const spawn = childProcess.spawn;
    const children: ChildProcessWithoutNullStreams[] = [];
    const copies: string[] = [];
    const stage = executables.stageLanguageServerExecutable;
    t.mock.method(executables, 'stageLanguageServerExecutable', (file: string) => stage(file, 'win32'));
    t.mock.method(childProcess, 'spawn', (file: string, args: string[]) => {
        assert.deepEqual(args, ['lsp']);
        assert.equal(path.basename(file), 'tealc.exe');
        assert.ok(children.every(child => child.exitCode !== null || child.signalCode !== null));
        const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
        copies.push(file);
        children.push(child);
        return child;
    });
    const errors: unknown[] = [];
    const reporter = { report: (error: unknown) => { errors.push(error); }, output: { appendLine() {} } } as unknown as Reporter;
    const clients = new LanguageClients(reporter);
    try {
        await clients.refresh();
        await writeFile(executableFile, 'synchronized image');
        shutdownTimesOut = true;
        await clients.refresh(true);
        assert.ok(closedBeforeClientTimeout, 'closing the child must release pending requests before client timeout');
        assert.equal(shutdownNotification, false, 'intentional shutdown errors should only be logged');
        assert.equal(copies.length, 2);
        assert.equal(await readFile(copies[1], 'utf8'), 'synchronized image');
        assert.notEqual(copies[0], copies[1]);
        await assert.rejects(readFile(copies[0]), /ENOENT/);
        assert.deepEqual(errors, []);
    } finally {
        shutdownTimesOut = false;
        exerciseProcess = false;
        await clients.dispose();
        await executables.disposeLanguageServerExecutables();
        await rm(directory, { recursive: true, force: true });
    }
});

test('existing clients map cross-root results to a child buffer opened after parent startup', async () => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-client-uri-')));
    const documents = [...vscode.workspace.textDocuments];
    const actual = path.join(directory, 'real');
    const alias = path.join(directory, 'alias');
    const nested = path.join(actual, 'child');
    const inner = path.join(nested, 'inner.tl');
    const main = path.join(alias, 'main.tl');
    await mkdir(nested, { recursive: true });
    await symlink(actual, alias, 'junction');
    await writeFile(path.join(actual, 'main.tl'), '');
    await writeFile(inner, '');
    executableFile = path.join(directory, 'teal.exe');
    await writeFile(executableFile, 'fixture executable, never executed');
    folders = [{ uri: fileUri(alias), name: 'parent', index: 0 }, { uri: fileUri(nested), name: 'child', index: 1 }];
    vscode.workspace.textDocuments.splice(0, documents.length, { uri: fileUri(main), languageId: 'teal', isClosed: false });
    clientOptions.length = 0;
    fault = undefined; entries = [];
    const errors: unknown[] = [];
    const clients = new LanguageClients({ report: (error: unknown) => { errors.push(error); }, output: { appendLine() {} } } as unknown as Reporter);
    try {
        await clients.refresh();
        const parent = clientOptions[0];
        assert.equal(parent.uriConverters?.protocol2Code(pathToFileURL(inner).toString()).fsPath, path.join(alias, 'child', 'inner.tl'));
        vscode.workspace.textDocuments.push({ uri: fileUri(inner), languageId: 'teal', isClosed: false });
        await clients.refresh();
        assert.equal(clientOptions.length, 2, 'the parent client must stay alive');
        assert.equal(parent.uriConverters?.protocol2Code(pathToFileURL(inner).toString()).fsPath, inner, 'the existing client must prefer the new child buffer');
        vscode.workspace.textDocuments.pop();
        await clients.refresh();
        assert.equal(parent.uriConverters?.protocol2Code(pathToFileURL(inner).toString()).fsPath, path.join(alias, 'child', 'inner.tl'), 'removing the child must release its URI mapping');
        assert.deepEqual(errors, []);
    } finally {
        await clients.dispose();
        await executables.disposeLanguageServerExecutables();
        folders = [];
        vscode.workspace.textDocuments.splice(0, vscode.workspace.textDocuments.length, ...documents);
        await rm(directory, { recursive: true, force: true });
    }
});

test('diagnostics from a later linked child remain visible through its editor path', async () => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-client-linked-child-')));
    const documents = [...vscode.workspace.textDocuments];
    const parent = path.join(directory, 'long-parent-workspace');
    const actual = path.join(directory, 'x');
    const alias = path.join(parent, 'linked-child');
    await mkdir(parent); await mkdir(actual);
    await symlink(actual, alias, 'junction');
    const main = path.join(parent, 'main.tl'), inner = path.join(alias, 'inner.tl');
    await writeFile(main, ''); await writeFile(inner, '');
    executableFile = path.join(directory, 'teal.exe');
    await writeFile(executableFile, 'fixture executable, never executed');
    folders = [{ uri: fileUri(parent), name: 'parent', index: 0 }, { uri: fileUri(alias), name: 'child', index: 1 }];
    vscode.workspace.textDocuments.splice(0, documents.length, { uri: fileUri(main), languageId: 'teal', isClosed: false });
    clientOptions.length = 0;
    fault = undefined; entries = [];
    const errors: unknown[] = [];
    const clients = new LanguageClients({ report: (error: unknown) => { errors.push(error); }, output: { appendLine() {} } } as unknown as Reporter);
    try {
        await clients.refresh();
        vscode.workspace.textDocuments.push({ uri: fileUri(inner), languageId: 'teal', isClosed: false });
        await clients.refresh();
        assert.equal(clientOptions.length, 2, 'the original parent client remains alive');
        const child = clientOptions[1];
        const editorUri = child.uriConverters!.protocol2Code(pathToFileURL(path.join(actual, 'inner.tl')).href);
        assert.equal(editorUri.fsPath, inner);
        const diagnostic = { message: 'child compiler error' } as import('vscode').Diagnostic;
        let published: readonly import('vscode').Diagnostic[] | undefined;
        await child.middleware!.handleDiagnostics!(editorUri, [diagnostic], (_uri, diagnostics) => { published = diagnostics; });
        assert.deepEqual(published, [diagnostic]);
        assert.deepEqual(errors, []);
    } finally {
        await clients.dispose();
        await executables.disposeLanguageServerExecutables();
        folders = [];
        vscode.workspace.textDocuments.splice(0, vscode.workspace.textDocuments.length, ...documents);
        await rm(directory, { recursive: true, force: true });
    }
});


test('registered disk watcher avoids redundant restart, old clients and unregistration keep fallback', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-client-native-watch-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const documents = [...vscode.workspace.textDocuments];
    const main = path.join(root, 'main.tl'), changed = path.join(root, 'closed.tl');
    await writeFile(main, ''); await writeFile(changed, '');
    executableFile = path.join(root, 'teal.exe');
    await writeFile(executableFile, 'fixture');
    vscode.workspace.textDocuments.splice(0, documents.length, { uri: fileUri(main), languageId: 'teal', isClosed: false });
    folders = [{ uri: fileUri(root), name: 'watch', index: 0 }];
    clientOptions.length = 0;
    const errors: unknown[] = [];
    const clients = new LanguageClients({ report: (error: unknown) => errors.push(error), output: { appendLine() {} }, reset() {} } as unknown as Reporter);
    try {
        await clients.refresh();
        assert.ok(clientOptions[0].synchronize?.fileEvents, 'own root watcher is connected to protocol batching');
        const watcher = { id: 'native', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: '**/*.tl' }] } };
        await clientOptions[0].middleware!.handleRegisterCapability!({ registrations: [watcher] }, async () => {});
        watcherChanged!(fileUri(changed));
        await clients.refresh();
        assert.equal(clientOptions.length, 1, 'registered incremental watcher keeps process');
        // Only settings consumed by language server startup should trigger restart.
        configChanged!({ affectsConfiguration: section => section === 'teal' || section === 'teal.run' });
        await clients.refresh();
        assert.equal(clientOptions.length, 1);
        await clientOptions[0].middleware!.handleUnregisterCapability!({ unregisterations: [{ id: watcher.id, method: watcher.method }] }, async () => {});
        watcherChanged!(fileUri(changed));
        await clients.refresh();
        assert.equal(clientOptions.length, 2, 'unregistration restores legacy behavior');
        configChanged!({ affectsConfiguration: section => section === 'teal' || section === 'teal.lsp' });
        await clients.refresh();
        assert.equal(clientOptions.length, 3, 'LSP settings are still applied');
        assert.deepEqual(errors, []);
    } finally {
        await clients.dispose();
        await executables.disposeLanguageServerExecutables();
        folders = [];
        vscode.workspace.textDocuments.splice(0, vscode.workspace.textDocuments.length, ...documents);
    }
});


test('a leaf workspace keeps its server when opening a linked document and releases the alias on close', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-client-live-open-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const documents = [...vscode.workspace.textDocuments];
    const project = path.join(root, 'project'), external = path.join(root, 'external');
    await mkdir(project); await mkdir(external);
    const main = path.join(project, 'main.tl'), canonical = path.join(external, 'other.tl');
    const alias = path.join(project, 'linked');
    await writeFile(main, ''); await writeFile(canonical, '');
    await symlink(external, alias, 'junction');
    const linked = { uri: fileUri(path.join(alias, 'other.tl')), languageId: 'teal', isClosed: false };
    executableFile = path.join(root, 'teal.exe');
    await writeFile(executableFile, 'fixture');
    vscode.workspace.textDocuments.splice(0, documents.length, { uri: fileUri(main), languageId: 'teal', isClosed: false });
    folders = [{ uri: fileUri(project), name: 'leaf', index: 0 }];
    clientOptions.length = 0;
    const errors: unknown[] = [];
    const clients = new LanguageClients({ report: (error: unknown) => errors.push(error), output: { appendLine() {} } } as unknown as Reporter);
    try {
        await clients.refresh();
        const options = clientOptions[0];
        assert.match(JSON.stringify(options.documentSelector), /\*\*\/\*/);
        vscode.workspace.textDocuments.push(linked);
        await options.middleware!.didOpen!(linked as unknown as import('vscode').TextDocument, async document => {
            assert.equal(options.uriConverters!.code2Protocol(document.uri), pathToFileURL(canonical).href);
        });
        await clients.refresh();
        assert.equal(clientOptions.length, 1, 'same root remains alive when the set of documents changes');
        assert.equal(options.uriConverters!.protocol2Code(pathToFileURL(canonical).href).fsPath, linked.uri.fsPath);
        linked.isClosed = true;
        vscode.workspace.textDocuments.pop();
        await options.middleware!.didClose!(linked as unknown as import('vscode').TextDocument, async document => {
            assert.equal(options.uriConverters!.code2Protocol(document.uri), pathToFileURL(canonical).href);
        });
        await clients.refresh();
        assert.equal(clientOptions.length, 1);
        assert.equal(options.uriConverters!.protocol2Code(pathToFileURL(canonical).href).fsPath, canonical);
        assert.deepEqual(errors, []);
    } finally {
        await clients.dispose();
        await executables.disposeLanguageServerExecutables();
        folders = [];
        vscode.workspace.textDocuments.splice(0, vscode.workspace.textDocuments.length, ...documents);
    }
});
