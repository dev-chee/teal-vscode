import distribution from '../src/toolchain-targets.json';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { ExtensionContext } from 'vscode';
import { currentManagedToolchainTarget, installManagedToolchain, loadManagedToolchain, updateManagedToolchain } from '../src/managedToolchain';
import { executableName, toolchainTargets } from '../src/platform';
import { releaseAssetName } from '../src/toolchainDownloadCore';
import { elfFixture, elfInterpreterFixture, writeRuntimeFixture } from './helpers/toolchainFixture.cjs';
import { cnbAssetTargets, cnbAssetTarget, cnbRustTarget, legacySha } from '../src/cnbToolchainRelease.cjs';

const target = currentManagedToolchainTarget();
assert.ok(target, 'installation regressions require a supported native host');
const nativeTarget = target;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
type Defect = 'missing-manifest' | 'corrupt-metadata' | 'empty-tool' | 'missing-metadata' | 'bad-manifest' | 'unsafe-path' | 'non-executable' | 'source-file' | 'source-directory' | 'source-in-manifest' | 'missing-runtime' | 'corrupt-runtime' | 'runtime-link';

async function archive(root: string, name: string, defect?: Defect) {
    const fixture = path.join(root, name);
    const bundle = path.join(fixture, 'bundle');
    await mkdir(bundle, { recursive: true });
    for (const tool of ['teal']) {
        const file = path.join(bundle, executableName(tool));
        await writeFile(file, defect === 'empty-tool' && tool === 'teal' ? '' : 'fixture executable');
        await chmod(file, defect === 'non-executable' && tool === 'teal' ? 0o600 : 0o755);
    }
    const content = Buffer.from(JSON.stringify({ fixture: `metadata ${name}` }));
    await writeFile(path.join(bundle, 'toolchain.json'), content);
    const manifest = { formatVersion: defect === 'bad-manifest' ? 99 : 1, files: [{
        path: defect === 'unsafe-path' ? '../outside.txt' : 'toolchain.json', size: content.length,
        sha256: defect === 'corrupt-metadata' ? '0'.repeat(64) : digest(content),
    }] };
    for (const tool of ['teal']) {
        const file = executableName(tool);
        const bytes = await readFile(path.join(bundle, file));
        manifest.files.push({ path: file, size: bytes.length, sha256: digest(bytes) });
    }
    await writeRuntimeFixture(bundle, manifest.files, {
        'runtime/config/config.toml': '',
        'runtime/templates/config.toml': '[permissions]\nrules = []\n',
    });
    await writeFile(path.join(bundle, 'manifest.json'), JSON.stringify(manifest));
    if (defect === 'missing-runtime') await rm(path.join(bundle, 'runtime/docs/index.html'));
    if (defect === 'corrupt-runtime') await writeFile(path.join(bundle, 'runtime/docs/index.html'), 'changed source');
    if (defect === 'runtime-link') {
        await rm(path.join(bundle, 'runtime/docs/index.html'));
        await fs.symlink(path.join(bundle, 'toolchain.json'), path.join(bundle, 'runtime/docs/index.html'));
    }
    if (defect === 'source-file') await writeFile(path.join(bundle, 'compiler.rs'), 'fn main() {}');
    if (defect === 'source-directory') {
        await mkdir(path.join(bundle, 'runtime/private'), { recursive: true });
        await writeFile(path.join(bundle, 'runtime/private/compiler.rs'), 'fn main() {}');
    }
    if (defect === 'source-in-manifest') {
        const bytes = Buffer.from('fn main() {}');
        await writeFile(path.join(bundle, 'compiler.rs'), bytes);
        manifest.files.push({ path: 'compiler.rs', size: bytes.length, sha256: digest(bytes) });
        await writeFile(path.join(bundle, 'manifest.json'), JSON.stringify(manifest));
    }
    if (defect === 'missing-manifest') await rm(path.join(bundle, 'manifest.json'));
    if (defect === 'missing-metadata') await rm(path.join(bundle, 'toolchain.json'));
    const packed = path.join(fixture, 'fixture.tar.gz');
    // tar 在 Windows 和 Unix 均按内容识别格式；夹具只验证安装入口，不执行假工具。
    const result = spawnSync('tar', ['-czf', packed, '-C', fixture, 'bundle'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const bytes = await readFile(packed);
    return { bytes, release: { id: parseInt(digest(Buffer.from(name)).slice(0, 8), 16) + 1, tag_name: `toolchain-v${/v(\d+)$/.exec(name)?.[1] ?? 2}.0.0`, assets: toolchainTargets.map(platform => ({
        name: releaseAssetName(platform), browser_download_url: `https://fixture.invalid/${name}`,
        digest: `sha256:${digest(bytes)}`, size: bytes.length,
    })) } };
}

function context(root: string): ExtensionContext {
    return { globalStorageUri: { fsPath: path.join(root, 'storage') } } as ExtensionContext;
}
const statePath = (ctx: ExtensionContext) => path.join(ctx.globalStorageUri.fsPath, 'managed-toolchain/current.json');

test('same extension installs and refreshes successive CNB releases, preserving its cache on failed or older releases',
    { skip: !currentManagedToolchainTarget(true) }, async t => {
        const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-cnb-updates-')));
        try {
            const target = currentManagedToolchainTarget(true)!;
            async function release(version: string, marker = version) {
                const work = path.join(root, `archive-${marker}`);
                const bundle = path.join(work, 'bundle');
                await mkdir(bundle, { recursive: true });
                let native = Buffer.alloc(80);
                const windows = target.startsWith('win32-');
                const arm = target.endsWith('-arm64');
                if (windows) {
                    native.writeUInt16LE(0x5a4d);
                    native.writeUInt32LE(64, 60);
                    native.writeUInt32LE(0x4550, 64);
                    native.writeUInt16LE(arm ? 0xaa64 : 0x8664, 68);
                } else if (target.startsWith('darwin-')) {
                    native.writeUInt32LE(0xfeedfacf);
                    native.writeUInt32LE(0x0100000c, 4);
                } else {
                    native = Buffer.from(elfFixture(arm ? 183 : 62));
                }
                const legacy = version === '0.7.0';
                if (legacy && target.startsWith('linux-')) native = Buffer.from(elfInterpreterFixture(arm ? 183 : 62, arm ? '/lib/ld-linux-aarch64.so.1' : '/lib64/ld-linux-x86-64.so.2'));
                if (legacy && target === 'alpine-x64') native = Buffer.from(elfInterpreterFixture(62, '/lib/ld-musl-x86_64.so.1'));
                const executables = legacy ? ['teal', 'teal-fmt', 'teal-lsp', 'teal-dap'] : ['tealc'];
                const resources: Record<string, string | Buffer> = {
                    ...Object.fromEntries(executables.map(name => [name + (windows ? '.exe' : ''), native])),
                    'toolchain.json': JSON.stringify({ version: 2, buildVersion: version, target: cnbRustTarget(target, legacy ? 'toolchain-v0.7.0' : ''), ...(legacy ? {} : { executableLayout: 'multicall-v1' }) }),
                    'LICENSE.txt': 'fixture license', 'NOTICE.txt': 'fixture notice', 'runtime/config/config.toml': marker,
                    ...Object.fromEntries(['data', 'device', 'net', 'system'].map(name => [`runtime/packages/${name}/package.toml`, marker])),
                };
                const files = [];
                for (const [name, content] of Object.entries(resources)) {
                    const bytes = Buffer.from(content);
                    const file = path.join(bundle, name);
                    await mkdir(path.dirname(file), { recursive: true });
                    await writeFile(file, bytes, { mode: 0o755 });
                    files.push({ path: name, size: bytes.length, sha256: digest(bytes) });
                }
                await writeFile(path.join(bundle, 'manifest.json'), JSON.stringify({ formatVersion: 3, files }));
                const packed = path.join(work, 'archive.tar.gz');
                const result = spawnSync('tar', ['-czf', packed, '-C', work, 'bundle'], { encoding: 'utf8' });
                assert.equal(result.status, 0, result.stderr);
                const bytes = await readFile(packed);
                const sha256 = digest(bytes);
                const tag_name = `toolchain-v${version}`;
                const buildId = 'build-1';
                const targetMap = legacy ? distribution.targets : Object.fromEntries(cnbAssetTargets.map(platform => [platform, { rustTarget: cnbRustTarget(platform) }]));
                const artifacts = Object.fromEntries(Object.entries(targetMap).map(([platform, { rustTarget }]) => {
                    const name = `teal-${version}-${rustTarget}.${platform.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
                    return [platform, { archiveName: name, archiveAsset: name, archiveSha256: sha256, receiptAsset: `teal-receipt-${platform}-${buildId}.json`, receiptSha256: sha256, pipelineId: `pipeline-${platform}` }];
                }));
                const assets = [...Object.values(artifacts).map(asset => ({ name: asset.archiveName, size: bytes.length })),
                    { name: `teal-manual-${version}.tar.gz`, size: 10 }];
                const sourceSha = legacy ? legacySha : digest(Buffer.from(version)).slice(0, 40);
                return { bytes, body: { id: 'release-id', tag_name, assets },
                    git: { name: tag_name, commit: { id: sourceSha } },
                    annotations: [{ key: 'teal.toolchain.provenance', value: JSON.stringify({
                        formatVersion: 2, repository: 'teal-si/teal-lang', refName: legacy ? 'release' : 'main', version, buildId, sha: sourceSha,
                        verificationAsset: 'teal-verification-build-1.tar.gz', verificationSha256: sha256, verificationPipelineId: 'verify', artifacts,
                    }) }] };
            }
            const first = await release('0.7.0');
            const second = await release('0.9.0');
            let selected = first, denied = false, downloads = 0, metadataReads = 0;
            t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
                const url = new URL(String(input));
                assert.equal(url.origin, 'https://api.cnb.cool');
                assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-read-only');
                if (denied) return new Response(null, { status: 401 });
                if (url.pathname.endsWith('/releases/latest') || url.pathname.includes('/releases/tags/')) { metadataReads++; return Response.json(selected.body); }
                if (url.pathname.includes('/git/tags/')) return Response.json(selected.git);
                if (url.pathname.includes('/git/tag-annotations/')) return Response.json(selected.annotations);
                assert.ok(url.pathname.includes('/releases/download/'));
                downloads++;
                return new Response(selected.bytes);
            });
            const ctx = context(root);
            const options = { force: true, cnb: { readToken: async () => 'test-read-only', bundledVersion: 'toolchain-v0.7.0' } };
            const installed = await updateManagedToolchain(ctx, 'latest', target, options);
            assert.equal(installed?.release, 'toolchain-v0.7.0');
            assert.equal(installed?.cnbStaticAsset, cnbAssetTarget(target, 'toolchain-v0.7.0'));
            selected = second;
            const upgraded = await updateManagedToolchain(ctx, 'latest', target, options);
            assert.equal(upgraded?.release, 'toolchain-v0.9.0');
            assert.equal(upgraded?.cnbStaticAsset, cnbAssetTarget(target));
            assert.equal(await readFile(path.join(upgraded!.directory, 'runtime/config/config.toml'), 'utf8'), '0.9.0');
            assert.notEqual(upgraded?.directory, installed?.directory);
            assert.equal(await loadManagedToolchain(ctx), upgraded?.directory);
            assert.equal((await updateManagedToolchain(ctx, 'latest', target, options))?.directory, upgraded?.directory);
            assert.equal(downloads, 2);
            selected = first; // 当前 Latest 被回退时，本机已安装版本不得回退。
            assert.equal((await updateManagedToolchain(ctx, 'latest', target, options))?.directory, upgraded?.directory);
            selected = await release('0.9.0', 'rewritten');
            await assert.rejects(updateManagedToolchain(ctx, 'latest', target, options), /changed its source or archive/);
            denied = true;
            await assert.rejects(updateManagedToolchain(ctx, 'latest', target, options), /requires a read token/);
            assert.equal(await loadManagedToolchain(ctx), upgraded?.directory);
            // 新缓存不能仅凭重写自洽清单把错误 Rust target 冒充经过验证的五资产合同。
            const formatsPath = path.join(upgraded!.directory, 'toolchain.json');
            const formats = JSON.parse(await readFile(formatsPath, 'utf8'));
            const wrong = Buffer.from(JSON.stringify({ ...formats, target: 'wrong-target' }));
            await writeFile(formatsPath, wrong);
            const manifestPath = path.join(upgraded!.directory, 'manifest.json');
            const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
            const item = manifest.files.find((file: { path: string }) => file.path === 'toolchain.json');
            item.size = wrong.length;
            item.sha256 = digest(wrong);
            await writeFile(manifestPath, JSON.stringify(manifest));
            assert.equal(await loadManagedToolchain(ctx), installed?.directory);
            // A verified bundled copy of the *same* archive is not a managed installation;
            // do not transfer or unpack it again, even on an immediate explicit update check.
            denied = false;
            selected = first;
            const bundleCtx = context(path.join(root, 'bundle-only'));
            const bundleOptions = { cnb: { ...options.cnb, bundledIdentity: `${first.git.commit.id}:${digest(first.bytes)}` } };
            const beforeBundle = downloads;
            assert.equal(await updateManagedToolchain(bundleCtx, 'latest', target, bundleOptions), undefined);
            assert.equal(await loadManagedToolchain(bundleCtx), undefined);
            await assert.rejects(readFile(statePath(bundleCtx)), /ENOENT/);
            const beforeStamp = metadataReads;
            assert.equal(await updateManagedToolchain(bundleCtx, 'latest', target, bundleOptions), undefined);
            assert.equal(metadataReads, beforeStamp, 'bundle confirmation throttles independent-window checks');
            assert.equal(await updateManagedToolchain(bundleCtx, 'latest', target, { ...bundleOptions, force: true }), undefined);
            assert.equal(downloads, beforeBundle);
            selected = await release('0.7.0', 'rewritten-legacy');
            await assert.rejects(updateManagedToolchain(bundleCtx, 'latest', target, { ...bundleOptions, force: true }), /changed its source or archive/);
            assert.equal(downloads, beforeBundle);
            selected = second;
            assert.equal((await updateManagedToolchain(bundleCtx, 'latest', target, { ...bundleOptions, force: true }))?.release, 'toolchain-v0.9.0');
            assert.equal(downloads, beforeBundle + 1, 'newer release is still independently installed');
            // The distinct explicit install command is not suppressed by a verified bundle.
            selected = first;
            const manual = await installManagedToolchain(context(path.join(root, 'manual')), 'latest', target, undefined, bundleOptions);
            assert.equal(manual.release, 'toolchain-v0.7.0');
            assert.equal(downloads, beforeBundle + 2);
        } finally { await rm(root, { recursive: true, force: true }); }
    });

test('real installer selects the complete release and reuses its verified resources', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-entry-')));
    try {
        const valid = await archive(root, 'complete-v1');
        const ctx = context(root);
        let downloads = 0;
        let metadata = 0;
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
            if (String(input).startsWith('https://api.github.com/')) {
                metadata++;
                return Response.json([{ tag_name: 'toolchain-v2.0.0', assets: valid.release.assets.slice(0, 1) }, valid.release]);
            }
            downloads++;
            return new Response(valid.bytes);
        });
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        assert.equal(installed.release, 'toolchain-v1.0.0');
        assert.equal(await readFile(path.join(installed.directory, 'toolchain.json'), 'utf8'), JSON.stringify({ fixture: 'metadata complete-v1' }));
        assert.match(await readFile(path.join(installed.directory, 'runtime/docs/index.html'), 'utf8'), /Teal manual/);
        assert.equal(await readFile(path.join(installed.directory, 'runtime/config/config.toml'), 'utf8'), '');
        assert.equal(await loadManagedToolchain(ctx), installed.directory);
        assert.equal(await loadManagedToolchain(ctx, 'toolchain-v1.0.0'), installed.directory);
        assert.equal(await loadManagedToolchain(ctx, 'toolchain-v2.0.0'), undefined, 'a legacy selection cannot satisfy another folder pin');
        assert.deepEqual(await installManagedToolchain(ctx, 'latest', nativeTarget), installed);
        assert.equal(metadata, 2, 'latest must be resolved before reusing a cache');
        assert.equal(downloads, 1);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('real installer rejects invalid distributions without changing the previous installation', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-reject-')));
    try {
        let selected = await archive(root, 'valid-v1');
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([selected.release]) : new Response(selected.bytes));
        const ctx = context(root);
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        const before = await readFile(statePath(ctx), 'utf8');
        const defects: Defect[] = ['missing-manifest', 'corrupt-metadata', 'empty-tool', 'missing-metadata', 'bad-manifest', 'unsafe-path', 'source-file', 'source-directory', 'source-in-manifest', 'missing-runtime', 'corrupt-runtime'];
        if (process.platform !== 'win32') defects.push('non-executable', 'runtime-link');
        for (const defect of defects) {
            selected = await archive(root, `invalid-${defect}`, defect);
            await assert.rejects(installManagedToolchain(ctx, 'latest', nativeTarget), defect);
            assert.equal(await readFile(statePath(ctx), 'utf8'), before, defect);
            assert.equal(await loadManagedToolchain(ctx), installed.directory, defect);
            assert.equal(await readFile(path.join(installed.directory, 'toolchain.json'), 'utf8'), JSON.stringify({ fixture: 'metadata valid-v1' }));
            assert.deepEqual((await readdir(path.dirname(statePath(ctx)))).sort(), ['current.json', 'installations']);
        }
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('real installer repairs corrupt metadata and empty executables in a same-tag cache', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-repair-')));
    try {
        const valid = await archive(root, 'complete-v1');
        let downloads = 0;
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
            if (String(input).startsWith('https://api.github.com/')) return Response.json([valid.release]);
            downloads++;
            return new Response(valid.bytes);
        });
        const ctx = context(root);
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        for (const file of ['toolchain.json', executableName('teal'), 'runtime/docs/index.html']) {
            await writeFile(path.join(installed.directory, file), '');
            assert.equal(await loadManagedToolchain(ctx), undefined, file);
            const repaired = await installManagedToolchain(ctx, 'latest', nativeTarget);
            assert.notEqual(repaired.directory, installed.directory);
            assert.equal(repaired.release, installed.release);
            assert.equal(await loadManagedToolchain(ctx), repaired.directory);
            installed.directory = repaired.directory;
        }
        assert.equal(downloads, 4);
    } finally { await rm(root, { recursive: true, force: true }); }
});

type CommitFault = 'move' | 'open' | 'write' | 'sync' | 'close' | 'publish';

test('real installer preserves the old selection on commit I/O failures and can retry', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-rollback-')));
    try {
        const old = await archive(root, 'v1');
        const next = await archive(root, 'v2');
        let selected = old;
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([selected.release]) : new Response(selected.bytes));
        const ctx = context(root);
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        const before = await readFile(statePath(ctx), 'utf8');
        selected = next;
        const realOpen = fs.open.bind(fs);
        const realRename = fs.rename.bind(fs);
        for (const fault of ['move', 'open', 'write', 'sync', 'close', 'publish'] as CommitFault[]) {
            await t.test(fault, async sub => {
                const failure = Object.assign(new Error(`injected ${fault}`), { code: fault === 'write' ? 'ENOSPC' : 'EACCES' });
                sub.mock.method(fs, 'rename', async (...[source, destination]: Parameters<typeof fs.rename>) => {
                    if ((fault === 'move' && String(destination).includes(`${path.sep}installations${path.sep}`))
                        || (fault === 'publish' && String(destination) === statePath(ctx))) throw failure;
                    return realRename(source, destination);
                });
                sub.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
                    if (fault === 'open') throw failure;
                    const handle = await realOpen(...args);
                    if (fault === 'write') {
                        const write = handle.writeFile.bind(handle);
                        sub.mock.method(handle, 'writeFile', async () => { await write('{"directory":'); throw failure; });
                    }
                    if (fault === 'sync') sub.mock.method(handle, 'sync', async () => { throw failure; });
                    if (fault === 'close') {
                        const close = handle.close.bind(handle);
                        sub.mock.method(handle, 'close', async () => { await close(); throw failure; });
                    }
                    return handle;
                });
                await assert.rejects(installManagedToolchain(ctx, 'latest', nativeTarget), error => error === failure);
                assert.equal(await readFile(statePath(ctx), 'utf8'), before);
                assert.equal(await loadManagedToolchain(ctx), installed.directory);
                assert.equal(await readFile(path.join(installed.directory, 'toolchain.json'), 'utf8'), JSON.stringify({ fixture: 'metadata v1' }));
                assert.ok(!(await readdir(path.dirname(statePath(ctx)))).some(name => name.startsWith('.staging-')));
            });
        }
        const recovered = await installManagedToolchain(ctx, 'latest', nativeTarget);
        assert.equal(recovered.release, 'toolchain-v2.0.0');
        assert.equal(await loadManagedToolchain(ctx), recovered.directory);
        assert.equal(await readFile(path.join(installed.directory, 'toolchain.json'), 'utf8'), JSON.stringify({ fixture: 'metadata v1' }));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('same-tag repair does not delete the previous generation when publishing fails', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-same-tag-')));
    try {
        const valid = await archive(root, 'v1');
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([valid.release]) : new Response(valid.bytes));
        const ctx = context(root);
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        const before = await readFile(statePath(ctx), 'utf8');
        await writeFile(path.join(installed.directory, 'toolchain.json'), 'corrupt');
        const realRename = fs.rename.bind(fs);
        const fault = t.mock.method(fs, 'rename', async (...[source, destination]: Parameters<typeof fs.rename>) => {
            if (String(destination) === statePath(ctx)) throw Object.assign(new Error('injected publish failure'), { code: 'EACCES' });
            return realRename(source, destination);
        });
        await assert.rejects(installManagedToolchain(ctx, 'latest', nativeTarget), /injected publish/);
        assert.equal(await readFile(statePath(ctx), 'utf8'), before);
        assert.equal(await readFile(path.join(installed.directory, executableName('teal')), 'utf8'), 'fixture executable');
        fault.mock.restore();
        const repaired = await installManagedToolchain(ctx, 'latest', nativeTarget);
        assert.notEqual(repaired.directory, installed.directory);
        assert.equal(await loadManagedToolchain(ctx), repaired.directory);
        assert.equal(await readFile(path.join(repaired.directory, 'toolchain.json'), 'utf8'), JSON.stringify({ fixture: 'metadata v1' }));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('a publication error after rename is reconciled without deleting the selected generation', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-published-')));
    try {
        const valid = await archive(root, 'v1');
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([valid.release]) : new Response(valid.bytes));
        const ctx = context(root);
        const rename = fs.rename.bind(fs);
        t.mock.method(fs, 'rename', async (...[source, destination]: Parameters<typeof fs.rename>) => {
            await rename(source, destination);
            if (String(destination) === statePath(ctx)) throw Object.assign(new Error('injected lost acknowledgment'), { code: 'EIO' });
        });
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        assert.equal(await loadManagedToolchain(ctx), installed.directory);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('rollback cleanup failure preserves the previous installation and a later retry succeeds', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-cleanup-')));
    try {
        let selected = await archive(root, 'v1');
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([selected.release]) : new Response(selected.bytes));
        const ctx = context(root);
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        const before = await readFile(statePath(ctx), 'utf8');
        selected = await archive(root, 'v2');
        const primary = Object.assign(new Error('injected state open'), { code: 'ENOSPC' });
        const cleanup = Object.assign(new Error('injected rollback cleanup'), { code: 'EACCES' });
        const originalRm = fs.rm.bind(fs);
        const openFault = t.mock.method(fs, 'open', async () => { throw primary; });
        const rmFault = t.mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
            if (String(args[0]).includes(`${path.sep}installations${path.sep}`)) throw cleanup;
            return originalRm(...args);
        });
        await assert.rejects(installManagedToolchain(ctx, 'latest', nativeTarget), error => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [primary, cleanup]);
            return true;
        });
        assert.equal(await readFile(statePath(ctx), 'utf8'), before);
        assert.equal(await loadManagedToolchain(ctx), installed.directory);
        openFault.mock.restore();
        rmFault.mock.restore();
        const recovered = await installManagedToolchain(ctx, 'latest', nativeTarget);
        assert.equal(await loadManagedToolchain(ctx), recovered.directory);
        assert.equal(recovered.release, 'toolchain-v2.0.0');
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('an unconfirmed publication keeps the selected data and remains recoverable', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-uncertain-')));
    try {
        const valid = await archive(root, 'v1');
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([valid.release]) : new Response(valid.bytes));
        const ctx = context(root);
        const rename = fs.rename.bind(fs);
        const read = fs.readFile.bind(fs);
        let publicationFailed = false;
        t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
            await rename(...args);
            if (String(args[1]) === statePath(ctx)) {
                publicationFailed = true;
                throw Object.assign(new Error('injected publication acknowledgment'), { code: 'EIO' });
            }
        });
        const readFault = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
            if (publicationFailed && String(args[0]) === statePath(ctx)) throw new Error('injected confirmation read');
            return read(...args);
        });
        await assert.rejects(installManagedToolchain(ctx, 'latest', nativeTarget), /publication acknowledgment/);
        readFault.mock.restore();
        const selected = JSON.parse(await readFile(statePath(ctx), 'utf8'));
        assert.equal(await loadManagedToolchain(ctx), selected.directory);
        assert.equal(await readFile(path.join(selected.directory, 'toolchain.json'), 'utf8'), JSON.stringify({ fixture: 'metadata v1' }));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('concurrent installations cannot roll back a different successful generation', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-concurrent-')));
    try {
        let selected = await archive(root, 'v1');
        let concurrent = false;
        let metadataReads = 0;
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
            if (String(input).startsWith('https://api.github.com/')) {
                if (concurrent) {
                    metadataReads++;
                }
                return Response.json([selected.release]);
            }
            return new Response(selected.bytes);
        });
        const ctx = context(root);
        const previous = await installManagedToolchain(ctx, 'latest', nativeTarget);
        selected = await archive(root, 'v2');
        concurrent = true;
        const rename = fs.rename.bind(fs);
        let failed = false;
        t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
            if (String(args[1]) === statePath(ctx) && !failed) {
                failed = true;
                throw new Error('injected one concurrent failure');
            }
            return rename(...args);
        });
        const results = await Promise.allSettled([
            installManagedToolchain(ctx, 'latest', nativeTarget),
            installManagedToolchain(ctx, 'latest', nativeTarget),
        ]);
        const successes = results.filter(result => result.status === 'fulfilled');
        assert.equal(successes.length, 1);
        assert.equal(metadataReads, 2, "the lock serializes metadata and publication across installers");
        assert.equal(await loadManagedToolchain(ctx), successes[0].value.directory);
        assert.equal(await readFile(path.join(previous.directory, 'toolchain.json'), 'utf8'), JSON.stringify({ fixture: 'metadata v1' }));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('combined state write and close failures are preserved without changing the selection', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-double-io-')));
    try {
        let selected = await archive(root, 'v1');
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([selected.release]) : new Response(selected.bytes));
        const ctx = context(root);
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        selected = await archive(root, 'v2');
        const originalOpen = fs.open.bind(fs);
        const writeError = new Error('injected write failure');
        const closeError = new Error('injected close failure');
        t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
            const handle = await originalOpen(...args);
            const close = handle.close.bind(handle);
            t.mock.method(handle, 'writeFile', async () => { throw writeError; });
            t.mock.method(handle, 'close', async () => { await close(); throw closeError; });
            return handle;
        });
        await assert.rejects(installManagedToolchain(ctx, 'latest', nativeTarget), error => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [writeError, closeError]);
            return true;
        });
        assert.equal(await loadManagedToolchain(ctx), installed.directory);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('temporary cleanup failure after publication cannot undo a successful installation', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-install-committed-')));
    try {
        const valid = await archive(root, 'v1');
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([valid.release]) : new Response(valid.bytes));
        const ctx = context(root);
        const originalRm = fs.rm.bind(fs);
        t.mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
            if (path.basename(String(args[0])).startsWith('.staging-')) throw new Error('injected post-commit cleanup');
            return originalRm(...args);
        });
        const installed = await installManagedToolchain(ctx, 'latest', nativeTarget);
        assert.equal(await loadManagedToolchain(ctx), installed.directory);
        assert.deepEqual(await installManagedToolchain(ctx, 'latest', nativeTarget), installed);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('background updates share throttling, honor pins, migrate provenance and never downgrade', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-auto-install-')));
    try {
        let selected = await archive(root, 'v1');
        let metadata = 0, downloads = 0;
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
            if (String(input).startsWith('https://api.github.com/')) { metadata++; return Response.json(String(input).includes('/tags/') ? selected.release : [selected.release]); }
            downloads++; return new Response(selected.bytes);
        });
        const ctx = context(root);
        const first = await updateManagedToolchain(ctx, 'latest', nativeTarget);
        assert.ok(first);
        assert.equal(first.repository, 'dev-chee/teal-vscode');
        assert.ok(first.releaseId);
        assert.deepEqual(await updateManagedToolchain(ctx, 'latest', nativeTarget), first);
        assert.equal(metadata, 1);
        selected = await archive(root, 'v2');
        const next = await updateManagedToolchain(ctx, 'latest', nativeTarget, { force: true });
        assert.equal(next?.release, 'toolchain-v2.0.0');
        selected = await archive(root, 'v1');
        assert.deepEqual(await updateManagedToolchain(ctx, 'latest', nativeTarget, { force: true }), next);
        assert.equal(downloads, 2);
        const pinned = await updateManagedToolchain(ctx, 'toolchain-v1.0.0', nativeTarget);
        assert.equal(pinned?.release, 'toolchain-v1.0.0');
        const before = metadata;
        await updateManagedToolchain(ctx, 'toolchain-v1.0.0', nativeTarget);
        assert.equal(metadata, before);
        const legacy = { directory: pinned!.directory, release: pinned!.release, target: pinned!.target };
        await writeFile(statePath(ctx), JSON.stringify(legacy));
        assert.equal(await loadManagedToolchain(ctx), legacy.directory);
        const migrated = await updateManagedToolchain(ctx, 'toolchain-v1.0.0', nativeTarget);
        assert.notEqual(migrated?.directory, legacy.directory);
        assert.equal(migrated?.repository, 'dev-chee/teal-vscode');
        const saved = await readFile(statePath(ctx), 'utf8');
        await assert.rejects(updateManagedToolchain(ctx, 'latest', nativeTarget, { force: true, canCommit: async () => false }), /cancelled/);
        assert.equal(await readFile(statePath(ctx), 'utf8'), saved);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('configuration changes during a real download cancel publication and preserve the old toolchain', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-update-cancel-')));
    try {
        let selected = await archive(root, 'v1');
        let allowed = true, cancelDownload = false;
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
            assert.ok(options?.signal, 'metadata and downloads have cancellation and time limits');
            if (String(input).startsWith('https://api.github.com/')) return Response.json([selected.release]);
            if (cancelDownload) allowed = false;
            return new Response(selected.bytes);
        });
        const ctx = context(root);
        const first = await installManagedToolchain(ctx, 'latest', nativeTarget);
        const before = await readFile(statePath(ctx), 'utf8');
        selected = await archive(root, 'v2'); cancelDownload = true;
        await assert.rejects(installManagedToolchain(ctx, 'latest', nativeTarget, undefined, { canCommit: async () => allowed }), /cancelled/);
        assert.equal(await readFile(statePath(ctx), 'utf8'), before);
        assert.equal(await loadManagedToolchain(ctx), first.directory);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('initial background installation retries failures and cancellation without force', async t => {
    for (const failure of ['metadata', 'download', 'configuration', 'signal'] as const) {
        await t.test(failure, async t => {
            const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-initial-retry-')));
            try {
                const valid = await archive(root, 'v1');
                const ctx = context(root);
                const controller = new AbortController();
                let failing = true, allowed = true, metadata = 0;
                t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
                    if (String(input).startsWith('https://api.github.com/')) {
                        metadata++;
                        if (failing && failure === 'metadata') throw new Error('temporary metadata failure');
                        return Response.json([valid.release]);
                    }
                    if (failing && failure === 'download') throw new Error('temporary download failure');
                    if (failing && failure === 'configuration') allowed = false;
                    if (failing && failure === 'signal') controller.abort();
                    return new Response(valid.bytes);
                });
                await assert.rejects(updateManagedToolchain(ctx, 'latest', nativeTarget, {
                    signal: controller.signal, canCommit: async () => allowed,
                }));
                assert.equal(await loadManagedToolchain(ctx), undefined);
                failing = false; allowed = true;
                const installed = await updateManagedToolchain(ctx, 'latest', nativeTarget);
                assert.equal(installed?.release, valid.release.tag_name);
                assert.equal(metadata, 2);
                assert.deepEqual(await updateManagedToolchain(ctx, 'latest', nativeTarget), installed);
                assert.equal(metadata, 2, 'a successful retry must retain shared throttling');
            } finally { await rm(root, { recursive: true, force: true }); }
        });
    }
});

test('an old failed-attempt stamp cannot throttle an absent or corrupt installation', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-empty-check-')));
    try {
        const valid = await archive(root, 'v1');
        const ctx = context(root);
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([valid.release]) : new Response(valid.bytes));
        const managed = path.dirname(statePath(ctx));
        await mkdir(managed, { recursive: true });
        const stamp = { repository: 'dev-chee/teal-vscode', release: 'latest', target: nativeTarget, time: Date.now(), installation: '' };
        await writeFile(path.join(managed, 'last-check.json'), JSON.stringify(stamp));
        const first = await updateManagedToolchain(ctx, 'latest', nativeTarget);
        assert.ok(first);
        await writeFile(path.join(first.directory, executableName('teal')), '');
        await writeFile(path.join(managed, 'last-check.json'), JSON.stringify(stamp));
        const repaired = await updateManagedToolchain(ctx, 'latest', nativeTarget);
        assert.ok(repaired);
        assert.notEqual(repaired.directory, first.directory);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('independent windows retain a fixed legacy cache after another window updates latest', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-window-pins-')));
    try {
        const older = await archive(root, 'v1');
        const newer = await archive(root, 'v2');
        let selected = older;
        let network = 0;
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
            network++;
            return String(input).startsWith('https://api.github.com/') ? Response.json([selected.release]) : new Response(selected.bytes);
        });
        const firstWindow = context(root);
        const secondWindow = context(root);
        const pinned = await installManagedToolchain(firstWindow, 'latest', nativeTarget);
        assert.equal(await loadManagedToolchain(firstWindow, 'toolchain-v1.0.0'), pinned.directory);
        selected = newer;
        const latest = await updateManagedToolchain(secondWindow, 'latest', nativeTarget, { force: true });
        assert.equal(latest?.release, 'toolchain-v2.0.0');
        const before = network;
        const reopenedWindow = context(root);
        assert.equal(await loadManagedToolchain(reopenedWindow, 'toolchain-v1.0.0'), pinned.directory);
        assert.equal(await loadManagedToolchain(reopenedWindow, 'latest'), latest?.directory);
        assert.equal(await loadManagedToolchain(reopenedWindow, 'toolchain-v3.0.0'), undefined);
        assert.equal(await loadManagedToolchain(reopenedWindow, 'latest', [latest!.directory]), pinned.directory);
        const excludedAlias = path.join(root, 'candidate-alias');
        await fs.symlink(latest!.directory, excludedAlias, 'junction');
        assert.equal(await loadManagedToolchain(reopenedWindow, 'latest', [excludedAlias]), pinned.directory,
            'an alias must exclude the same failed installation');
        if (process.platform === 'win32') {
            const alternateDrive = latest!.directory[0].toLowerCase() + latest!.directory.slice(1);
            assert.equal(await loadManagedToolchain(reopenedWindow, 'latest', [alternateDrive]), pinned.directory);
        }
        assert.equal(network, before, 'offline cache selection must never fetch');
        assert.equal(await readFile(path.join(pinned.directory, 'toolchain.json'), 'utf8'), JSON.stringify({ fixture: 'metadata v1' }));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('successful updates compact history and prune expired unreferenced generations', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-generation-retention-')));
    try {
        let selected = await archive(root, 'v1');
        t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).startsWith('https://api.github.com/')
            ? Response.json([selected.release]) : new Response(selected.bytes));
        const ctx = context(root);
        const generations = [];
        for (let version = 1; version <= 5; version++) {
            selected = await archive(root, `v${version}`);
            const installed = await updateManagedToolchain(ctx, 'latest', nativeTarget, { force: true });
            assert.ok(installed);
            generations.push(installed);
            if (version === 1) {
                const retired = new Date(Date.now() - 8 * 24 * 60 * 60_000);
                await utimes(installed.directory, retired, retired);
            }
        }
        const state = JSON.parse(await readFile(statePath(ctx), 'utf8')) as { release: string; previous: Array<{ release: string; directory: string }> };
        assert.equal(state.release, 'toolchain-v5.0.0');
        assert.deepEqual(state.previous.map(record => record.release), ['toolchain-v4.0.0', 'toolchain-v3.0.0', 'toolchain-v2.0.0']);
        await assert.rejects(stat(generations[0].directory), { code: 'ENOENT' });
        for (const generation of generations.slice(1)) await stat(generation.directory);
    } finally { await rm(root, { recursive: true, force: true }); }
});
