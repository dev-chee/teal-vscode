import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { archiveName, targets } from './toolchain-release.mjs';
import { validateToolchainArchiveListing, validateToolchainArchiveTypes, verifyToolchainDistribution } from '../src/toolchainDistributionCore.cjs';
import { writeRuntimeFixture } from '../tests/helpers/toolchainFixture.cjs';

const validateLinuxListing = listing => validateToolchainArchiveListing(listing, 'linux-x64');

const linuxDesktopFiles = ['desktop/install.sh', 'desktop/teal-terminal', 'desktop/io.funplus.teal.desktop.in',
    ...[16, 32, 48, 64, 128, 256].map(size => `desktop/icons/teal-${size}.png`)];
const macDesktopFiles = ['Teal.app/Contents/MacOS/teal', 'Teal.app/Contents/MacOS/teal-launcher',
    'Teal.app/Contents/Info.plist', 'Teal.app/Contents/Resources/Teal.command',
    'Teal.app/Contents/Resources/AppIcon.icns', 'Teal.app/Contents/_CodeSignature/CodeResources'];

test('archive listing requires a complete desktop entry for the selected target', () => {
    for (const [target, files] of [['linux-armhf', linuxDesktopFiles], ['alpine-arm64', linuxDesktopFiles],
        ['darwin-arm64', macDesktopFiles]]) {
        const listing = entries => ['bundle', 'bundle/teal', ...entries.map(name => `bundle/${name}`)].join('\n');
        assert.doesNotThrow(() => validateToolchainArchiveListing(listing(files), target));
        assert.throws(() => validateToolchainArchiveListing(listing(files.slice(1)), target), /Incomplete desktop/);
        assert.throws(() => validateToolchainArchiveListing(listing([...files, `${files[0]}.bak`]), target), /Unexpected distribution/);
        assert.throws(() => validateToolchainArchiveListing(listing(files), 'win32-x64'), /Unexpected distribution/);
    }
});

test('an installed macOS desktop entry requires the matching runtime and executable launchers', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-desktop-release-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const files = [];
    const add = async (file, contents) => {
        const full = path.join(root, file);
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, contents, { mode: 0o755 });
        files.push({ path: file, size: Buffer.byteLength(contents), sha256: createHash('sha256').update(contents).digest('hex') });
    };
    await add('teal', 'fixture');
    await add('toolchain.json', '{}');
    const save = (formatVersion = 3) => writeFile(path.join(root, 'manifest.json'), JSON.stringify({ formatVersion, files }));
    await writeRuntimeFixture(root, files);
    await save();
    await assert.rejects(verifyToolchainDistribution(root, 'darwin-x64'), /Incomplete desktop/);
    for (const { path: name } of files.filter(entry => entry.path.startsWith('runtime/'))) {
        await add(`Teal.app/Contents/Resources/${name}`, await readFile(path.join(root, name)));
    }
    for (const file of macDesktopFiles) await add(file, 'fixture');
    for (const version of [1, 3]) {
        await save(version);
        assert.equal(await verifyToolchainDistribution(root, 'darwin-x64'), await realpath(root));
    }
    await assert.rejects(verifyToolchainDistribution(root, 'linux-x64'), /Invalid distribution path/);
    if (process.platform !== 'win32') {
        await chmod(path.join(root, macDesktopFiles[1]), 0o644);
        await assert.rejects(verifyToolchainDistribution(root, 'darwin-x64'), { code: 'EACCES' });
        await chmod(path.join(root, macDesktopFiles[1]), 0o755);
    }
    const mirror = files.find(file => file.path.startsWith('Teal.app/Contents/Resources/runtime/'));
    mirror.sha256 = '0'.repeat(64);
    await save();
    await assert.rejects(verifyToolchainDistribution(root, 'darwin-x64'), /application runtime differs/);
});

test('Teal 0.3 standard library interfaces are verified without the legacy builtins path', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-runtime-layout-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const target = process.platform === 'win32' ? 'win32-x64' : 'linux-x64';
    const executable = target.startsWith('win32-') ? 'teal.exe' : 'teal';
    const content = Buffer.from('fixture executable, never executed');
    await writeFile(path.join(root, executable), content, { mode: 0o755 });
    const files = [{ path: executable, size: content.length, sha256: createHash('sha256').update(content).digest('hex') }];
    const interfaces = {
        'runtime/packages/std/src/builtin.tli': 'builtin global {}\n',
        'runtime/packages/std/src/host.tli': 'host interface\n',
        'runtime/packages/std/src/agentic.tli': 'agentic interface\n',
        'runtime/packages/std/src/lib.tl': 'pub fn label() -> string { return "label"; }\n',
    };
    await writeRuntimeFixture(root, files, interfaces);
    const legacy = 'runtime/packages/std/builtins.tli';
    await rm(path.join(root, legacy));
    const manifest = { formatVersion: 1, files: files.filter(file => file.path !== legacy) };
    const save = value => writeFile(path.join(root, 'manifest.json'), JSON.stringify(value));
    await save(manifest);
    assert.equal(await verifyToolchainDistribution(root, target), await realpath(root));
    for (const [file, source] of Object.entries(interfaces)) {
        await rm(path.join(root, file));
        await save({ ...manifest, files: manifest.files.filter(entry => entry.path !== file) });
        await assert.rejects(verifyToolchainDistribution(root, target), /Missing runtime resources/);
        await writeFile(path.join(root, file), source);
    }
    await save(manifest);
    await writeFile(path.join(root, 'runtime/packages/std/src/host.tli'), 'corrupted interface');
    await assert.rejects(verifyToolchainDistribution(root, target), /Distribution digest mismatch/);
});

test('Teal 0.4 native standard library ships the generated interfaces without implementation source', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-native-std-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const content = 'fixture executable';
    await writeFile(path.join(root, 'teal.exe'), content);
    await writeFile(path.join(root, 'toolchain.json'), '{}');
    const files = ['teal.exe', 'toolchain.json'].map((file, index) => {
        const data = index ? '{}' : content;
        return { path: file, size: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') };
    });
    const manifest = 'name = "std"\nversion = "72.0.0"\nedition = "2026"\n[target]\nkind = "lib"\npath = "lib.tl"\n';
    const interfaces = {
        'runtime/packages/std/src/builtin.tli': 'builtin global {}\n',
        'runtime/packages/std/src/host.tli': 'host interface\n',
        'runtime/packages/std/src/agentic.tli': 'agentic interface\n',
    };
    await writeRuntimeFixture(root, files, { 'runtime/packages/std/package.toml': manifest, ...interfaces });
    const omitted = ['runtime/packages/std/builtins.tli', 'runtime/packages/std/src/ui.tl'];
    for (const file of omitted) await rm(path.join(root, file));
    const entries = files.filter(file => !omitted.includes(file.path));
    const save = recorded => writeFile(path.join(root, 'manifest.json'), JSON.stringify({ formatVersion: 1, files: recorded }));
    await save(entries);
    assert.equal(await verifyToolchainDistribution(root, 'win32-x64'), await realpath(root));
    for (const [file, source] of Object.entries(interfaces)) {
        await rm(path.join(root, file));
        await save(entries.filter(entry => entry.path !== file));
        await assert.rejects(verifyToolchainDistribution(root, 'win32-x64'), /Missing runtime resources/);
        await writeFile(path.join(root, file), source);
    }
});

test('current distributions ship feature manifests and generate declaration previews on demand', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-feature-packages-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const resources = {
        'teal.exe': 'cli',
        'teal-fmt.exe': 'formatter',
        'teal-lsp.exe': 'language server',
        'teal-dap.exe': 'debug adapter',
        'toolchain.json': '{"nativeProgram":89}',
        'runtime/config/config.toml': 'version = 17\n',
        'runtime/docs/index.html': '<h1>Teal manual</h1>',
        'runtime/packages/catalog.toml': 'packages = ["agents", "core", "data", "device", "net", "system"]\n',
        'runtime/packages/agents/package.toml': 'name = "agents"\nedition = "2026"\n',
        'runtime/packages/core/package.toml': 'name = "core"\nedition = "2026"\n',
        'runtime/packages/data/package.toml': 'name = "data"\nedition = "2026"\n',
        'runtime/packages/device/package.toml': 'name = "device"\nedition = "2026"\n',
        'runtime/packages/net/package.toml': 'name = "net"\nedition = "2026"\n',
        'runtime/packages/system/package.toml': 'name = "system"\nedition = "2026"\n',
    };
    const files = [];
    for (const [name, content] of Object.entries(resources)) {
        const file = path.join(root, name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
        files.push({ path: name, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') });
    }
    const save = entries => writeFile(path.join(root, 'manifest.json'), JSON.stringify({ formatVersion: 3, files: entries }));
    await save(files);
    assert.equal(await verifyToolchainDistribution(root, 'win32-x64'), await realpath(root));

    for (const name of ['runtime/packages/agents/package.toml', 'runtime/packages/core/package.toml',
        'runtime/packages/data/package.toml', 'runtime/packages/device/package.toml',
        'runtime/packages/net/package.toml', 'runtime/packages/system/package.toml', 'runtime/config/config.toml']) {
        const file = path.join(root, name);
        await rm(file);
        await rmdir(path.dirname(file));
        await save(files.filter(file => file.path !== name));
        await assert.rejects(verifyToolchainDistribution(root, 'win32-x64'), /Missing runtime resources/);
        await mkdir(path.dirname(file));
        await writeFile(file, resources[name]);
    }

    const legacy = 'runtime/packages/std/package.toml';
    const legacyContent = 'name = "std"\nedition = "2026"\n';
    await mkdir(path.dirname(path.join(root, legacy)));
    await writeFile(path.join(root, legacy), legacyContent);
    await save([...files, { path: legacy, size: Buffer.byteLength(legacyContent),
        sha256: createHash('sha256').update(legacyContent).digest('hex') }]);
    await assert.rejects(verifyToolchainDistribution(root, 'win32-x64'), /retired std package/);
});

test('the manifest binds all four executables and rejects obsolete layouts', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-distribution-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const files = [];
    for (const name of ['teal.exe', 'teal-fmt.exe', 'teal-lsp.exe', 'teal-dap.exe', 'toolchain.json']) {
        const bytes = Buffer.from(name === 'toolchain.json' ? '{}' : name);
        await writeFile(path.join(root, name), bytes);
        files.push({ path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    await writeRuntimeFixture(root, files);
    const save = (records, formatVersion = 3) => writeFile(path.join(root, 'manifest.json'),
        JSON.stringify({ formatVersion, files: records }));
    await save(files);
    assert.equal(await verifyToolchainDistribution(root, 'win32-x64'), await realpath(root));
    const listing = files.map(file => `bundle/${file.path}`).join('\n');
    assert.doesNotThrow(() => validateToolchainArchiveListing(listing, 'win32-x64'));
    assert.throws(() => validateToolchainArchiveListing(listing + '\nbundle/libexec/teal-hosted.exe', 'win32-x64'));
    for (const name of ['teal.exe', 'teal-fmt.exe', 'teal-lsp.exe', 'teal-dap.exe', 'toolchain.json']) {
        await save(files.filter(file => file.path !== name));
        await assert.rejects(verifyToolchainDistribution(root, 'win32-x64'), /Missing toolchain executable or release metadata/);
    }
    await save(files, 2);
    await assert.rejects(verifyToolchainDistribution(root, 'win32-x64'), /invalid distribution manifest/);
    await save(files);
    await writeFile(path.join(root, 'teal.exe'), 'changed');
    await assert.rejects(verifyToolchainDistribution(root, 'win32-x64'), /digest mismatch/i);
});

test('archive listings accept Rust tar directory entries without trailing slashes', () => {
    const root = 'teal-0.1.2-x86_64-unknown-linux-musl';
    const entries = [root, `${root}/teal`, `${root}/manifest.json`, `${root}/runtime`,
        `${root}/runtime/packages`, `${root}/runtime/packages/std`,
        `${root}/runtime/packages/std/src`, `${root}/runtime/packages/std/src/ui.tl`];
    assert.doesNotThrow(() => validateLinuxListing(entries.join('\n')));
    assert.doesNotThrow(() => validateLinuxListing(entries.reverse().join('\n')));
});

test('inferred archive directories preserve path, root, duplicate and layout restrictions', () => {
    const valid = 'bundle\nbundle/teal\nbundle/runtime\nbundle/runtime/packages/std/src/ui.tl\n';
    for (const extra of ['bundle/', 'bundle/runtime/', 'bundle/teal', 'bundle/teal/child.tl',
        'other/runtime/source.tl', 'bundle/compiler\nbundle/compiler/source.tl',
        'bundle/runtime/../source.tl', 'bundle/runtime/.cache/source.tl',
        'bundle/runtime/target/source.tl', '/outside/source.tl', '../outside/source.tl']) {
        assert.throws(() => validateLinuxListing(valid + extra));
    }
    assert.throws(() => validateLinuxListing(''), /Empty distribution archive/);
    assert.throws(() => validateLinuxListing('bundle'), /Unexpected distribution archive entry/);
});

test('archive listings allow runtime Teal sources and reject implementation files and links', () => {
    const valid = 'bundle/\nbundle/teal\nbundle/runtime/\nbundle/runtime/packages/\nbundle/runtime/packages/std/src/ui.tl\n';
    assert.doesNotThrow(() => validateLinuxListing(valid));
    assert.doesNotThrow(() => validateLinuxListing(`${valid}bundle/runtime/docs/index.html\n`));
    for (const file of ['compiler.rs', 'runtime/compiler.rs', 'runtime/build.py', 'runtime/Cargo.toml',
        'runtime/.git/config.toml', 'runtime/../source.tl', 'runtime/target/source.tl', 'runtime/config/index.html',
        'runtime/docs/implementation.tl']) {
        assert.throws(() => validateLinuxListing(`${valid}bundle/${file}\n`));
    }
    assert.doesNotThrow(() => validateToolchainArchiveTypes('drwxr-xr-x root\n-rw-r--r-- root/runtime/source.tl\n'));
    for (const type of ['l', 'h', 'b', 'c', 'p']) {
        assert.throws(() => validateToolchainArchiveTypes(`${type}rwxr-xr-x root/runtime/source.tl\n`), /link or special/);
    }
});

test('bundled VSIX verification rejects latest and malformed toolchain release selectors before network access', () => {
    const script = fileURLToPath(new URL('./verify-toolchain.mjs', import.meta.url));
    for (const release of ['latest', '', 'toolchain-v1.2.3-beta']) {
        const result = spawnSync(process.execPath, [script, '--target', 'linux-x64', '--release', release, '--require-pinned-release'], {
            encoding: 'utf8',
            env: { ...process.env, GITHUB_TOKEN: '' },
        });
        assert.notEqual(result.status, 0, release);
        assert.match(result.stderr, /explicit toolchain-vX\.Y\.Z release/);
    }
});

// POSIX 夹具保留真实 tar 权限位；Windows 对应安装路径由原生 CI 验证。
test('installer gate verifies archive digest, the teal executable and runtime sources', { skip: process.platform === 'win32' }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-release-verification-'));
    try {
        const bundle = path.join(root, 'bundle');
        await mkdir(bundle, { recursive: true });
        for (const tool of ['teal']) {
            const file = path.join(bundle, tool);
            await writeFile(file, '#!/bin/sh\nexit 0\n');
            await chmod(file, 0o755);
        }
        const content = Buffer.from('fixture runtime');
        await writeFile(path.join(bundle, 'toolchain.json'), content);
        const runtimeManifest = { formatVersion: 1, files: [{ path: 'toolchain.json', size: content.length, sha256: createHash('sha256').update(content).digest('hex') }] };
        for (const tool of ['teal']) {
            const bytes = await readFile(path.join(bundle, tool));
            runtimeManifest.files.push({ path: tool, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        }
        await writeRuntimeFixture(bundle, runtimeManifest.files);
        const archive = path.join(root, 'fixture.tar.gz');
        const preload = path.join(root, 'mock-fetch.mjs');
        await writeFile(preload, `
            import { readFileSync } from 'node:fs';
            const release = JSON.parse(readFileSync(process.env.FIXTURE_RELEASE, 'utf8'));
            globalThis.fetch = async (url) => String(url).includes('/releases/tags/')
                ? Response.json(release) : new Response(readFileSync(process.env.FIXTURE_ARCHIVE));
        `);
        const invoke = async (corruptArchive, corruptRuntime) => {
            const manifest = structuredClone(runtimeManifest);
            if (corruptRuntime) manifest.files[corruptRuntime === 'source'
                ? manifest.files.findIndex(file => file.path === 'runtime/packages/std/src/ui.tl') : 0].sha256 = '0'.repeat(64);
            await writeFile(path.join(bundle, 'manifest.json'), JSON.stringify(manifest));
            const packed = spawnSync('tar', ['-czf', archive, '-C', root, 'bundle'], { encoding: 'utf8' });
            assert.equal(packed.status, 0, packed.stderr);
            const digest = createHash('sha256').update(await readFile(archive)).digest('hex');
            const release = { tag_name: 'toolchain-fixture', assets: targets.map((target) => ({ name: archiveName(target), digest: `sha256:${corruptArchive ? '0'.repeat(64) : digest}`, browser_download_url: 'https://example.invalid/fixture' })) };
            const metadata = path.join(root, 'release.json');
            await writeFile(metadata, JSON.stringify(release));
            await rm(path.join(root, 'target'), { recursive: true, force: true });
            return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('./verify-toolchain.mjs', import.meta.url)), '--target', 'linux-x64', '--release', 'toolchain-fixture'], {
                cwd: root, encoding: 'utf8', timeout: 30_000,
                env: { ...process.env, FIXTURE_RELEASE: metadata, FIXTURE_ARCHIVE: archive, GITHUB_ENV: path.join(root, 'github-env'), GITHUB_TOKEN: '' },
            });
        };
        const success = await invoke(false, false);
        assert.equal(success.status, 0, success.stderr);
        const installed = await readFile(path.join(root, 'target/toolchain-path.txt'), 'utf8');
        assert.equal(await readFile(path.join(installed, 'toolchain.json'), 'utf8'), content.toString());
        assert.match(await readFile(path.join(root, 'github-env'), 'utf8'), /TEAL_TOOLCHAIN_PATH=/);
        const badArchive = await invoke(true, false);
        assert.notEqual(badArchive.status, 0);
        assert.match(badArchive.stderr, /SHA-256 digest.*does not match/);
        const badRuntime = await invoke(false, true);
        assert.notEqual(badRuntime.status, 0);
        assert.match(badRuntime.stderr, /Distribution digest mismatch/);
        const badSource = await invoke(false, 'source');
        assert.notEqual(badSource.status, 0);
        assert.match(badSource.stderr, /Distribution digest mismatch: runtime\/packages\/std\/src\/ui.tl/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/** 通过真实脚本重复校验；只检查夹具文件，不执行其中的工具。 */
async function verifierFixture(t) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-verifier-rerun-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = path.join(root, 'work');
    await mkdir(cwd);
    // tar 按内容识别夹具格式；Windows 使用其原生的 .exe 入口布局。
    const target = process.platform === 'win32' ? 'win32-x64' : 'linux-x64';
    const targetRoot = path.join(cwd, 'target/toolchains', target);
    const selection = path.join(cwd, 'target/toolchain-path.txt');
    const exported = path.join(root, 'github-env');
    const preload = path.join(root, 'mock-fetch.mjs');
    await writeFile(preload, `
        import { readFileSync } from 'node:fs';
        globalThis.fetch = async url => String(url).startsWith('https://api.github.com/')
            ? Response.json(JSON.parse(readFileSync(process.env.FIXTURE_RELEASE, 'utf8')))
            : new Response(readFileSync(process.env.FIXTURE_ARCHIVE));
    `);
    let sequence = 0;
    async function invoke({ name = 'teal-0.1.0', content = 'original runtime', omit, identity } = {}) {
        const payload = path.join(root, `payload-${sequence++}`);
        const bundle = path.join(payload, name);
        await mkdir(bundle, { recursive: true });
        for (const tool of ['teal']) {
            const file = path.join(bundle, tool + (target.startsWith('win32-') ? '.exe' : ''));
            await writeFile(file, 'fixture executable, never executed');
            await chmod(file, 0o755);
        }
        const resource = Buffer.from(content);
        await writeFile(path.join(bundle, 'toolchain.json'), resource);
        const files = [];
        for (const file of await readdir(bundle)) {
            const bytes = await readFile(path.join(bundle, file));
            files.push({ path: file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        }
        await writeRuntimeFixture(bundle, files);
        await writeFile(path.join(bundle, 'manifest.json'), JSON.stringify({ formatVersion: 1, files, identity }));
        if (omit) await rm(path.join(bundle, omit === 'teal' && target.startsWith('win32-') ? 'teal.exe' : omit));
        const archive = path.join(payload, 'fixture.tar.gz');
        const packed = spawnSync('tar', ['-czf', archive, '-C', payload, name], { encoding: 'utf8' });
        assert.equal(packed.status, 0, packed.stderr);
        const digest = createHash('sha256').update(await readFile(archive)).digest('hex');
        const metadata = path.join(payload, 'release.json');
        await writeFile(metadata, JSON.stringify({ tag_name: 'toolchain-v1.2.3', assets: targets.map(platform => ({
            name: archiveName(platform), digest: `sha256:${digest}`, browser_download_url: 'https://example.invalid/fixture',
        })) }));
        return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('./verify-toolchain.mjs', import.meta.url)), '--target', target, '--release', 'toolchain-v1.2.3', '--require-pinned-release'], {
            cwd, encoding: 'utf8', timeout: 30_000,
            env: { ...process.env, FIXTURE_RELEASE: metadata, FIXTURE_ARCHIVE: archive, GITHUB_ENV: exported, GITHUB_TOKEN: '' },
        });
    }
    return { invoke, target, targetRoot, selection, exported };
}

test('verification records the actual selected release and target instead of archive-supplied identity', async t => {
    const fixture = await verifierFixture(t);
    const result = await fixture.invoke({ identity: { repository: 'other/repository', release: 'toolchain-v9.0.0', target: 'darwin-arm64' } });
    assert.equal(result.status, 0, result.stderr);
    const directory = await readFile(fixture.selection, 'utf8');
    const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.identity, { repository: 'dev-chee/teal-vscode', release: 'toolchain-v1.2.3', target: fixture.target });
});

for (const omit of ['teal', 'toolchain.json']) {
    test(`repeated verification rejects a missing ${omit} and preserves the previous selection`, async t => {
        const fixture = await verifierFixture(t);
        const first = await fixture.invoke();
        assert.equal(first.status, 0, first.stderr);
        const selected = await readFile(fixture.selection, 'utf8');
        const exported = await readFile(fixture.exported, 'utf8');
        const generations = await readdir(fixture.targetRoot);
        const broken = await fixture.invoke({ omit });
        assert.notEqual(broken.status, 0, 'old files must not fill holes in the new archive');
        assert.match(broken.stderr, /ENOENT/);
        assert.equal(await readFile(fixture.selection, 'utf8'), selected);
        assert.equal(await readFile(fixture.exported, 'utf8'), exported);
        assert.equal(await readFile(path.join(selected, 'toolchain.json'), 'utf8'), 'original runtime');
        assert.deepEqual(await readdir(fixture.targetRoot), generations, 'failed candidates must be removed without deleting the old installation');
    });
}

for (const name of ['teal-0.1.0', 'teal-0.2.0']) {
    test(`repeated verification accepts ${name} without changing a previously selected directory`, async t => {
        const fixture = await verifierFixture(t);
        const first = await fixture.invoke();
        assert.equal(first.status, 0, first.stderr);
        const previous = await readFile(fixture.selection, 'utf8');
        const next = await fixture.invoke({ name, content: 'updated runtime' });
        assert.equal(next.status, 0, next.stderr);
        const selected = await readFile(fixture.selection, 'utf8');
        assert.notEqual(selected, previous, 'each verified archive must retain its own directory');
        assert.equal(await readFile(path.join(selected, 'toolchain.json'), 'utf8'), 'updated runtime');
        assert.equal(await readFile(path.join(previous, 'toolchain.json'), 'utf8'), 'original runtime');
        assert.equal((await readFile(fixture.exported, 'utf8')).trim().split(/\r?\n/).at(-1), `TEAL_TOOLCHAIN_PATH=${selected}`);
    });
}
