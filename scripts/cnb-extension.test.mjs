import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { ZipFile } from 'yazl';
import { retainPackages } from './cnb-artifacts.mjs';
import { initializePackDirectories, marketplaceTargets, pendingUploads, releaseIdentity, verifyExecutableTarget, verifyPackagedVsix, visitSourceGroups } from './cnb-extension.mjs';
import { cnbTargets, cnbAssetTargets, cnbAssetTargetsForTag, cnbSourceAsset, cnbRustTarget, legacyTag, legacySha, requireCnbContext, resolveSource, sourceAssets, sourceClient } from './cnb-source.mjs';
import { elfFixture, elfInterpreterFixture } from '../tests/helpers/toolchainFixture.cjs';
import { verifyCnbToolchain } from '../src/toolchainExecutableCore.cjs';

const head = 'a'.repeat(40);
const fileHash = 'b'.repeat(64);
const tag = 'toolchain-v0.8.0';

function fixture() {
    const assets = {}, rows = [];
    for (const target of cnbAssetTargets) {
        const name = `teal-0.8.0-${cnbRustTarget(target)}.${target.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
        assets[target] = { archiveName: name, archiveAsset: name, archiveSha256: fileHash, receiptAsset: `teal-receipt-${target}-run-1.json`,
            receiptSha256: fileHash, pipelineId: `worker-${target}` };
        rows.push({ name, size: 40, hash_algo: 'sha256', hash_value: fileHash });
    }
    rows.push({ name: 'teal-manual-0.8.0.tar.gz', size: 15 });
    const gitTag = { name: tag, commit: { id: head } };
    const provenance = { formatVersion: 2, sha: head, repository: 'teal-si/teal-lang', refName: 'main', version: '0.8.0',
        buildId: 'run-1', verificationAsset: 'teal-verification-run-1.tar.gz', verificationSha256: fileHash,
        verificationPipelineId: 'verification', artifacts: assets };
    const release = { id: 8, tag_name: tag, tag_commitish: tag, draft: false, prerelease: false, assets: rows };
    const annotations = () => [{ key: 'teal.toolchain.provenance', value: JSON.stringify(provenance) }];
    return { gitTag, provenance, release, annotations, resolve: () => sourceAssets(tag, gitTag, annotations(), release) };
}

test('CNB uses five assets for seven host VSIX targets and rejects incomplete or mixed snapshots', () => {
    const valid = fixture();
    assert.equal(cnbTargets.length, 7);
    assert.equal(cnbAssetTargets.length, 5);
    const source = valid.resolve();
    assert.deepEqual(Object.keys(source.assets), cnbAssetTargets);
    for (const arch of ['x64', 'arm64']) {
        const linux = `linux-${arch}`;
        const alpine = `alpine-${arch}`;
        assert.equal(cnbSourceAsset(source, linux), cnbSourceAsset(source, alpine));
        assert.match(cnbSourceAsset(source, linux).name, /unknown-linux-musl/);
        assert.equal(releaseIdentity(source, linux).source.assetTarget, linux);
        assert.equal(releaseIdentity(source, alpine).source.assetTarget, linux);
        assert.equal(releaseIdentity(source, alpine).target, alpine);
        assert.equal(releaseIdentity(source, alpine).source.archiveSha256, releaseIdentity(source, linux).source.archiveSha256);
    }
    for (const change of [
        f => f.release.assets.pop(),
        f => f.release.assets.push(f.release.assets[0]),
        f => f.release.draft = true,
        f => f.gitTag.commit.id = 'c'.repeat(40),
        f => f.release.assets[0].hash_value = 'e'.repeat(64),
        f => f.provenance.artifacts['linux-armhf'] = f.provenance.artifacts['linux-x64'],
        f => delete f.provenance.artifacts['linux-arm64'],
        f => f.provenance.artifacts['alpine-x64'] = f.provenance.artifacts['linux-x64'],
        f => f.release.assets.push({ name: 'teal-0.8.0-x86_64-unknown-linux-gnu.tar.gz', size: 40 }),
        f => {
            const asset = f.provenance.artifacts['linux-x64'];
            const row = f.release.assets.find(row => row.name === asset.archiveName);
            row.name = asset.archiveName = asset.archiveAsset = asset.archiveName.replace('-linux-musl', '-linux-gnu');
        },
    ]) {
        const broken = fixture();
        change(broken);
        assert.throws(broken.resolve);
    }
    assert.throws(() => sourceAssets('latest', valid.gitTag, valid.annotations(), valid.release));
});

test('packaging prepares five source groups once and visits seven distinct host VSIX targets', async () => {
    const prepared = new Map();
    const packages = new Map();
    await visitSourceGroups(async assetTarget => {
        assert.ok(!prepared.has(assetTarget));
        const resource = { assetTarget };
        prepared.set(assetTarget, resource);
        return resource;
    }, async (resource, target, assetTarget) => {
        assert.equal(resource, prepared.get(assetTarget));
        assert.ok(!packages.has(target));
        packages.set(target, resource);
    });
    assert.deepEqual([...prepared.keys()], cnbAssetTargets);
    assert.deepEqual([...packages.keys()].sort(), [...cnbTargets].sort());
    for (const arch of ['x64', 'arm64']) assert.equal(packages.get(`linux-${arch}`), packages.get(`alpine-${arch}`));
});

test('package resolves CNB Latest, while publishing reopens only the exact tag recorded in its receipt', async () => {
    const data = fixture();
    const calls = [];
    const client = { json: async route => {
        calls.push(route);
        if (route === 'releases/latest' || route === `releases/tags/${tag}`) return data.release;
        if (route === `git/tags/${tag}`) return data.gitTag;
        if (route === `git/tag-annotations/${tag}`) return data.annotations();
        throw new Error(`Unexpected query: ${route}`);
    } };
    const snapshot = await resolveSource(client);
    assert.equal(calls[0], 'releases/latest');
    assert.equal(calls.filter(route => route === 'releases/latest').length, 1);
    calls.length = 0;
    assert.deepEqual(await resolveSource(client, snapshot.tag), snapshot);
    assert.ok(!calls.includes('releases/latest'));
    assert.ok(calls.includes(`releases/tags/${tag}`));
});

test('only explicit release events of this CNB main checkout can enter Marketplace', () => {
    const env = { CNB_REPO_SLUG: 'teal-si/teal-vscode', CNB_BRANCH: 'main', CNB_BUILD_ID: 'build-11',
        CNB_COMMIT: head, CNB_EVENT: 'web_trigger_extension_package' };
    requireCnbContext(env, head);
    assert.throws(() => requireCnbContext(env, head, true));
    const release = { ...env, CNB_EVENT: 'api_trigger_extension_release' };
    requireCnbContext(release, head, true);
    for (const change of [{ CNB_BRANCH: 'release' }, { CNB_REPO_SLUG: 'other/teal-vscode' }, { CNB_COMMIT: 'b'.repeat(40) },
        { CNB_EVENT: 'push' }, { CNB_EVENT: 'api_trigger_extension_package' }]) {
        assert.throws(() => requireCnbContext({ ...release, ...change }, head, true));
    }
});

test('source download checks bytes and never sends the read token to object storage', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-cnb-source-'));
    try {
        const responses = [];
        const payload = Buffer.from('approved bytes');
        const client = sourceClient('fixture-private', async (url, options) => {
            responses.push([new URL(url).origin, options.headers.Authorization]);
            return responses.length === 1 ? new Response(null, { status: 302, headers: { Location: 'https://objects.example.test/file' } })
                : new Response(payload);
        });
        const asset = { name: 'archive.zip', size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };
        const result = path.join(root, 'archive.zip');
        assert.equal((await client.download(tag, asset, result)).bytes, payload.length);
        assert.deepEqual(await readFile(result), payload);
        assert.deepEqual(responses, [['https://api.cnb.cool', 'Bearer fixture-private'], ['https://objects.example.test', undefined]]);
        await assert.rejects(client.download(tag, { ...asset, sha256: fileHash }, path.join(root, 'bad.zip')), /digest/);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('VSIX readback requires target, matching pin, and actual runtime bundle bytes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-cnb-vsix-'));
    const source = fixture().resolve();
    const target = 'win32-x64';
    try {
        const manifest = { identity: releaseIdentity(source, target), files: [{ path: 'tealc.exe', size: 3,
            sha256: createHash('sha256').update('abc').digest('hex') }] };
        async function make(name, platform, binary, pin = manifest) {
            const zip = new ZipFile();
            const add = (file, content) => zip.addBuffer(Buffer.from(content), file);
            add('extension/package.json', JSON.stringify({ name: 'teal-vscode', publisher: 'dev-chee', version: '0.3.0', main: './dist/extension.js' }));
            add('extension.vsixmanifest', `<PackageManifest><Metadata><Identity Id="teal-vscode" TargetPlatform="${platform}"/></Metadata></PackageManifest>`);
            add('extension/dist/extension.js', 'activate');
            add('extension/dist/toolchain/manifest.json', JSON.stringify(pin));
            add('extension/dist/toolchain/tealc.exe', binary);
            const file = path.join(root, name);
            zip.end();
            await pipeline(zip.outputStream, createWriteStream(file));
            return file;
        }
        await verifyPackagedVsix(await make('ok.vsix', target, 'abc'), target, '0.3.0', source, manifest);
        await assert.rejects(verifyPackagedVsix(await make('wrong-target.vsix', 'win32-arm64', 'abc'), target, '0.3.0', source), /identity/);
        await assert.rejects(verifyPackagedVsix(await make('tampered.vsix', target, 'xyz'), target, '0.3.0', source), /digest/);
        const pin = { ...manifest, identity: { ...manifest.identity, release: 'toolchain-v0.7.0' } };
        await assert.rejects(verifyPackagedVsix(await make('old.vsix', target, 'abc', pin), target, '0.3.0', source), /identity/);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('cross-packaging checks binary architecture, not merely the archive label', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-cnb-machine-'));
    const file = path.join(root, 'tealc');
    try {
        const pe = Buffer.alloc(70);
        pe.writeUInt16LE(0x5a4d, 0);
        pe.writeUInt32LE(64, 60);
        pe.writeUInt32LE(0x4550, 64);
        pe.writeUInt16LE(0xaa64, 68);
        await writeFile(file, pe);
        await verifyExecutableTarget(file, 'win32-arm64');
        await assert.rejects(verifyExecutableTarget(file, 'win32-x64'), /architecture/);
        await writeFile(file, elfFixture(62));
        await verifyExecutableTarget(file, 'alpine-x64');
        await verifyExecutableTarget(file, 'linux-x64');
        await assert.rejects(verifyExecutableTarget(file, 'linux-arm64'), /architecture/);
        for (const [arch, machine] of [['x64', 62], ['arm64', 183]]) {
            await writeFile(file, elfFixture(machine, 2, 7n));
            await verifyExecutableTarget(file, `linux-${arch}`); // 静态 PIE 重定位合法
            await writeFile(file, elfFixture(machine, 3));
            await assert.rejects(verifyExecutableTarget(file, `linux-${arch}`), /interpreter/);
            for (const tag of [1n, 0x6ffffffen]) {
                await writeFile(file, elfFixture(machine, 2, tag));
                await assert.rejects(verifyExecutableTarget(file, `alpine-${arch}`), /external/);
            }
        }
        const mach = Buffer.alloc(64);
        mach.writeUInt32LE(0xfeedfacf, 0);
        mach.writeUInt32LE(0x0100000c, 4);
        await writeFile(file, mach);
        await verifyExecutableTarget(file, 'darwin-arm64');
        await assert.rejects(verifyExecutableTarget(file, 'linux-arm64'), /architecture/);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('new CNB metadata binds the version and musl triple to both Linux host labels', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-cnb-static-metadata-'));
    try {
        await writeFile(path.join(root, 'tealc'), elfFixture(62));
        const formats = { version: 2, buildVersion: '0.8.0', target: cnbRustTarget('linux-x64'), executableLayout: 'multicall-v1' };
        await writeFile(path.join(root, 'toolchain.json'), JSON.stringify(formats));
        await verifyCnbToolchain(root, 'linux-x64', tag);
        await verifyCnbToolchain(root, 'alpine-x64', tag);
        await assert.rejects(verifyCnbToolchain(root, 'linux-arm64', tag), /metadata/);
        for (const change of [{ target: 'x86_64-unknown-linux-gnu' }, { buildVersion: '0.7.0' }, { executableLayout: 'legacy' }]) {
            await writeFile(path.join(root, 'toolchain.json'), JSON.stringify({ ...formats, ...change }));
            await assert.rejects(verifyCnbToolchain(root, 'linux-x64', tag), /metadata/);
        }
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('Marketplace uses validated flags for readback and never replaces conflicting applications', async () => {
    const list = await marketplaceTargets('0.3.0', { validated: true, fetcher: async (_url, options) => {
        assert.equal(JSON.parse(options.body).flags, 33);
        return Response.json({ results: [{ extensions: [{ extensionName: 'teal-vscode', publisher: { publisherName: 'dev-chee' },
            versions: [{ version: '0.2.0', targetPlatform: 'win32-arm64' }, { version: '0.3.0', targetPlatform: 'win32-x64' }] }] }] });
    } });
    assert.deepEqual(list, ['win32-x64']);
    const packages = [{ target: 'win32-x64', file: 'one.vsix', sha256: fileHash }, { target: 'win32-arm64', file: 'two.vsix', sha256: fileHash }];
    assert.deepEqual(await pendingUploads('0.3.0', packages, async () => list, async () => fileHash), ['two.vsix']);
    await assert.rejects(pendingUploads('0.3.0', packages, async () => list, async () => 'c'.repeat(64)), /different/);
    await assert.rejects(pendingUploads('0.3.0', packages, async () => ['universal'], async () => undefined), /unexpected/);
});

test('CNB retains verified packages and does not send a write token to presigned uploads', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-cnb-attachment-'));
    try {
        const file = path.join(root, 'release.tar.gz');
        const name = 'release.tar.gz';
        const payload = Buffer.from('frozen fixture');
        await writeFile(file, payload);
        const hash = createHash('sha256').update(payload).digest('hex');
        let stored = false;
        const options = { name, file, head, token: 'fixture-write', fetcher: async (value, request) => {
            const url = new URL(value);
            if (url.host === 'objects.example.test') {
                assert.equal(request.headers.Authorization, undefined);
                if (request.method === 'PUT') for await (const chunk of request.body) assert.deepEqual(chunk, payload);
                else stored = true;
                return new Response(null, { status: 200 });
            }
            assert.equal(request.headers.Authorization, 'Bearer fixture-write');
            if (request.method === 'POST') return Response.json({ upload_url: 'https://objects.example.test/put', verify_url: 'https://objects.example.test/confirm' });
            return Response.json(stored ? [{ name, size_in_byte: payload.length, hash_algo: 'sha256', hash_value: hash }] : []);
        } };
        assert.equal(await retainPackages(options), hash);
        assert.equal(await retainPackages(options), hash);
    } finally { await rm(root, { recursive: true, force: true }); }
});


test('only the exact published 0.7.0 snapshot may use the historical nine-asset contract', async () => {
    const targets = JSON.parse(await readFile(new URL('../src/toolchain-targets.json', import.meta.url), 'utf8')).targets;
    const make = () => {
        const f = fixture();
        f.gitTag = { name: legacyTag, commit: { id: legacySha } };
        f.provenance = { ...f.provenance, version: '0.7.0', sha: legacySha, refName: 'release', artifacts: {} };
        f.release = { ...f.release, tag_name: legacyTag, tag_commitish: legacyTag, assets: [] };
        for (const [target, { rustTarget }] of Object.entries(targets)) {
            const name = `teal-0.7.0-${rustTarget}.${target.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
            f.provenance.artifacts[target] = { archiveName: name, archiveAsset: name, archiveSha256: fileHash,
                receiptAsset: `teal-receipt-${target}-run-1.json`, receiptSha256: fileHash, pipelineId: `worker-${target}` };
            f.release.assets.push({ name, size: 40, hash_algo: 'sha256', hash_value: fileHash });
        }
        f.release.assets.push({ name: 'teal-manual-0.7.0.tar.gz', size: 15 });
        f.resolve = () => sourceAssets(legacyTag, f.gitTag, [{ key: 'teal.toolchain.provenance', value: JSON.stringify(f.provenance) }], f.release);
        return f;
    };
    const source = make().resolve();
    assert.deepEqual(Object.keys(source.assets), cnbAssetTargetsForTag(legacyTag));
    for (const arch of ['x64', 'arm64']) {
        assert.notEqual(cnbSourceAsset(source, `linux-${arch}`), cnbSourceAsset(source, `alpine-${arch}`));
        assert.equal(releaseIdentity(source, `linux-${arch}`).source.assetTarget, `linux-${arch}`);
        assert.match(cnbSourceAsset(source, `linux-${arch}`).name, /linux-gnu/);
        assert.match(cnbSourceAsset(source, `alpine-${arch}`).name, /linux-musl/);
    }
    for (const change of [
        f => { f.provenance.sha = f.gitTag.commit.id = head; },
        f => { f.provenance.refName = 'main'; },
        f => { delete f.provenance.artifacts['linux-armhf']; },
        f => { f.provenance.artifacts['alpine-x64'] = f.provenance.artifacts['linux-x64']; },
        f => { f.release.assets = f.release.assets.filter(a => !a.name.includes('i686') && !a.name.includes('armv7')); },
        f => { f.release.assets[0].hash_value = 'e'.repeat(64); },
    ]) { const bad = make(); change(bad); assert.throws(bad.resolve); }
    const groups = [], packages = [];
    await visitSourceGroups(async asset => { groups.push(asset); return asset; }, async (asset, target) => {
        packages.push(target); assert.equal(asset, releaseIdentity(source, target).source.assetTarget);
    }, legacyTag);
    assert.deepEqual(groups, cnbAssetTargetsForTag(legacyTag));
    assert.deepEqual(packages.sort(), [...cnbTargets].sort());
});

test('0.7.0 checks each historical Linux loader while newer tools still require static ELF', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-cnb-070-abi-'));
    try {
        for (const [host, machine, interpreter] of [
            ['linux-x64', 62, '/lib64/ld-linux-x86-64.so.2'],
            ['linux-arm64', 183, '/lib/ld-linux-aarch64.so.1'],
            ['alpine-x64', 62, '/lib/ld-musl-x86_64.so.1'],
            ['alpine-arm64', 183, undefined],
        ]) {
            await writeFile(path.join(root, 'toolchain.json'), JSON.stringify({ version: 2, buildVersion: '0.7.0', target: cnbRustTarget(host, legacyTag) }));
            const bytes = interpreter ? elfInterpreterFixture(machine, interpreter) : elfFixture(machine);
            for (const name of ['teal', 'teal-fmt', 'teal-lsp', 'teal-dap']) await writeFile(path.join(root, name), bytes);
            await verifyCnbToolchain(root, host, legacyTag);
            await writeFile(path.join(root, 'teal-dap'), elfInterpreterFixture(machine, '/lib/invalid-loader.so'));
            await assert.rejects(verifyCnbToolchain(root, host, legacyTag), /interpreter/);
            await assert.rejects(verifyCnbToolchain(root, host, tag), /metadata/);
        }
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('fresh CI checkout creates the parent target directory without reusing old output', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'teal-cnb-fresh-'));
    try {
        const work = path.join(root, 'target', 'cnb-vsix-work');
        const output = path.join(root, 'target', 'cnb-vsix');
        await initializePackDirectories(work, output);
        await writeFile(path.join(output, 'frozen'), 'artifact');
        await assert.rejects(initializePackDirectories(work, output), { code: 'EEXIST' });
        assert.equal(await readFile(path.join(output, 'frozen'), 'utf8'), 'artifact');
    } finally { await rm(root, { recursive: true, force: true }); }
});
