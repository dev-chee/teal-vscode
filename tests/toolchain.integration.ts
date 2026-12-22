import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runArguments } from '../src/configuration';
import { prepareDebugConfiguration } from '../src/debugOptions';
import { LanguageSessions, type LanguageGroup } from '../src/languageSessions';
import { isLanguageCli, resolveToolchain, toolchainInvocation } from '../src/toolchain';
import { languageServerEnvironment, releaseLanguageServerExecutable, stageLanguageServerExecutable } from '../src/languageServerExecutable';
import { launchLanguageServer } from '../src/languageServerProcess';
import { ProtocolPeer } from './helpers/protocolPeer';

const toolchain = process.env.TEAL_TOOLCHAIN_PATH;
assert.ok(toolchain, 'Set TEAL_TOOLCHAIN_PATH to rebuilt native Teal executables');
const document = (file: string) => ({ path: file, uri: pathToFileURL(file).toString() });
/** 0.7.0 is the standalone-language predecessor of multicall: four executables,
 * but ordinary-language CLI semantics. Desktop-host tools retain their separate contract. */
async function ordinaryLanguageCli(cli: string): Promise<boolean> {
    if (isLanguageCli(cli)) return true;
    const metadata = await readFile(path.join(path.dirname(cli), 'toolchain.json'), 'utf8')
        .then(value => JSON.parse(value), () => undefined);
    return metadata?.buildVersion === '0.7.0'
        && metadata.version === 2 && Number.isInteger(metadata.nativeProgram)
        && Number.isInteger(metadata.nativeModuleIr);
}

test('CLI receives generated run arguments, Unicode arguments and synchronous terminal input', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-cli-integration-')));
    try {
        const resolved = await resolveToolchain(toolchain);
        assert.ok(resolved.tools.teal);
        const teal = resolved.tools.teal;
        assert.ok(teal);
        const program = path.join(root, '中文 with spaces.tl');
        const current = await ordinaryLanguageCli(teal);
        const installedPackages = path.join(toolchain, 'runtime/packages');
        const runtimePackages = await access(installedPackages).then(() => installedPackages,
            () => path.resolve(toolchain, '../../packages'));
        const env = current ? { ...process.env, TEAL_PACKAGE_PATHS: process.env.TEAL_PACKAGE_PATHS ?? runtimePackages } : process.env;
        const argsOptions = current ? ['--build-profile', 'release'] : ['--permission-file', 'permissions.toml'];
        await writeFile(program, current
            ? 'use system::args; task main() -> i32 { let values = args(); if values[0] != "a b" { exit(17); } if values[1] != "中文" { exit(19); } if input() != "stdin value" { exit(18); } return 0; }\n'
            : 'host "system/environment" as system { fn args() -> [string]; }\ntask main() -> i32 { let args = system::args(); if args[0] != "a b" { exit(17); } if args[1] != "中文" { exit(19); } if input() != "stdin value" { exit(18); } return 0; }\n');
        await writeFile(path.join(root, 'permissions.toml'), '[permissions]\nrules = []\n');
        const result = spawnSync(teal, runArguments(program, argsOptions, ['a b', '中文'], teal), { cwd: root, env, input: 'stdin value\n', encoding: 'utf8', timeout: Number(process.env.TEAL_TEST_TIMEOUT_MS ?? 20_000) });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('session coordination refreshes a real parent LSP after saving a nested dependency', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-lsp-integration-')));
    const peers: Array<{ group: LanguageGroup; peer: ProtocolPeer }> = [];
    const errors: unknown[] = [];
    await mkdir(path.join(root, 'src/child'), { recursive: true });
    await writeFile(path.join(root, 'package.toml'), 'name = "lsp-integration"\nversion = "1.0.0"\nedition = "2026"\n[target]\nkind = "bin"\npath = "main.tl"\n');
    const main = document(path.join(root, 'src/main.tl'));
    const lib = document(path.join(root, 'src/child/lib.tl'));
    await writeFile(main.path, 'mod child { pub mod lib; }\nuse package::child::lib;\nfn main() -> i32 { let value: i32 = lib::value(); print(value); return 0; }\n');
    await writeFile(lib.path, 'pub fn value() -> i32 { return 1; }\n');
    const launch = toolchainInvocation(await resolveToolchain(toolchain), 'teal-lsp');
    const groups = [{ key: 'parent', root, documents: [main] }, { key: 'child', root: path.dirname(lib.path), documents: [lib] }];
    const sessions = new LanguageSessions({
        groups: () => groups,
        report: (error) => errors.push(error),
        start: async (group) => {
            const peer = new ProtocolPeer(launch.command, group.root, launch.args);
            peers.push({ group, peer });
            try {
                await peer.request('initialize', { rootUri: pathToFileURL(group.root).toString(), capabilities: {}, initializationOptions: { entryFiles: [] } });
                peer.send({ jsonrpc: '2.0', method: 'initialized', params: {} });
                for (const file of group.documents) peer.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: file.uri, languageId: 'teal', version: 1, text: await readFile(file.path, 'utf8') } } });
                await peer.request('textDocument/documentSymbol', { textDocument: { uri: group.documents[0].uri } });
                return { isRunning: () => peer.process.exitCode === null && peer.process.signalCode === null, dispose: () => peer.dispose() };
            } catch (error) { await peer.dispose(); throw error; }
        },
    });
    try {
        await sessions.refresh();
        assert.deepEqual(errors, []);
        const initial = await peers[0].peer.wait((message) => message.method === 'textDocument/publishDiagnostics' && message.params?.uri === main.uri);
        assert.ok(!initial.params?.diagnostics?.some((diagnostic) => diagnostic.severity === 1), JSON.stringify(initial.params?.diagnostics));
        await writeFile(lib.path, 'pub fn value() -> string { return "changed"; }\n');
        peers[1].peer.send({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri: lib.uri, version: 2 }, contentChanges: [{ text: await readFile(lib.path, 'utf8') }] } });
        sessions.diskChanged(lib);
        await sessions.refresh();
        assert.deepEqual(errors, []);
        assert.equal(peers.length, 3);
        assert.equal(peers[2].group.key, 'parent');
        assert.equal(peers[1].peer.process.exitCode, null);
        const refreshed = await peers[2].peer.wait((message) => message.method === 'textDocument/publishDiagnostics' && message.params?.uri === main.uri);
        assert.ok(refreshed.params?.diagnostics?.some((diagnostic) => diagnostic.severity === 1 && diagnostic.message.includes('Expected i32')));
    } finally { await sessions.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('normalized launch options reach real DAP and support stop, stack trace and continue', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-dap-integration-')));
    const env = { ...process.env, TEAL_HOME: path.join(root, 'home') };
    const launch = toolchainInvocation(await resolveToolchain(toolchain), 'teal-dap');
    const peer = new ProtocolPeer(launch.command, root, launch.args, env);
    let child: ChildProcess | undefined;
    try {
        const program = path.join(root, 'main.tl');
        await writeFile(program, 'task main() -> i32 { let value = 1; print(value); return 0; }\n');
        await writeFile(path.join(root, 'permissions.toml'), '[permissions]\nrules = []\n');
        const current = await ordinaryLanguageCli((await resolveToolchain(toolchain)).tools.teal ?? '');
        const options = current ? {} : { permissionFile: 'permissions.toml' };
        const config = await prepareDebugConfiguration({ type: 'teal', request: 'launch', name: 'probe', program, ...options, stopOnEntry: true }, { baseDirectory: root, documents: [] });
        await peer.response(peer.dap('initialize', { adapterID: 'teal', supportsRunInTerminalRequest: true }));
        const seq = peer.dap('launch', config);
        const terminal = await peer.wait((message) => message.type === 'request' && message.command === 'runInTerminal');
        const args = terminal.arguments?.args;
        assert.ok(args);
        assert.equal(terminal.arguments?.kind, 'integrated');
        assert.ok(!args.includes('--tier'));
        if (current) assert.ok(!args.includes('--permission-file'));
        else assert.equal(args[args.indexOf('--permission-file') + 1], path.join(root, 'permissions.toml'));
        child = spawn(args[0], args.slice(1), { cwd: terminal.arguments?.cwd, env, stdio: 'ignore' });
        const exited = once(child, 'exit');
        void exited.catch(() => {});
        peer.send({ seq: 100, type: 'response', request_seq: terminal.seq, command: 'runInTerminal', success: true, body: { processId: child.pid } });
        await peer.response(seq);
        await peer.wait((message) => message.event === 'initialized');
        await peer.response(peer.dap('configurationDone'));
        await peer.wait((message) => message.event === 'stopped');
        const stack = await peer.response(peer.dap('stackTrace', { threadId: 1 }));
        assert.ok(stack.body?.stackFrames?.length);
        await peer.response(peer.dap('continue', { threadId: 1 }));
        await peer.wait((message) => message.event === 'terminated');
        assert.equal((await exited)[0], 0);
    } finally {
        await peer.dispose();
        if (child && child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
        await rm(root, { recursive: true, force: true });
    }
});

test('the selected formatter executable and mode format stdin', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-fmt-integration-')));
    try {
        const format = toolchainInvocation(await resolveToolchain(toolchain), 'teal-fmt');
        const result = spawnSync(format.command, [...format.args, '--stdin-filepath', path.join(root, 'source.tl')], {
            cwd: root, input: 'fn main()->i32{return 0;}', encoding: 'utf8', timeout: 20_000,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /fn main\(\) -> i32/);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('Windows staged multicall server speaks LSP directly', { skip: process.platform !== 'win32' }, async t => {
    const invocation = toolchainInvocation(await resolveToolchain(toolchain), 'teal-lsp');
    if (invocation.args[0] !== 'lsp') { t.skip('legacy toolchain has no multicall entry'); return; }
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-staged-lsp-integration-')));
    let staged: string | undefined;
    let peer: ProtocolPeer | undefined;
    try {
        staged = await stageLanguageServerExecutable(invocation.command);
        assert.equal(path.basename(staged), 'tealc.exe');
        peer = new ProtocolPeer(staged, root, invocation.args, await languageServerEnvironment(invocation.command));
        const response = await peer.request('initialize', { rootUri: pathToFileURL(root).toString(), capabilities: {} });
        assert.ok('result' in response && response.result);
        await peer.dispose();
        peer = undefined;
        const server = launchLanguageServer(staged, root, await languageServerEnvironment(invocation.command),
            () => {}, invocation.args);
        await server.ready;
        assert.equal(await server.stop(false), true, 'forced shutdown must terminate the actual staged process');
        await releaseLanguageServerExecutable(staged);
        await assert.rejects(access(staged), { code: 'ENOENT' });
        staged = undefined;
    } finally {
        await peer?.dispose();
        if (staged) await releaseLanguageServerExecutable(staged);
        await rm(root, { recursive: true, force: true });
    }
});
