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
import { marketplaceTargets, pendingUploads, releaseIdentity, verifyExecutableTarget, verifyPackagedVsix } from './cnb-extension.mjs';
import { cnbTargets, requireCnbContext, resolveSource, sourceAssets, sourceClient } from './cnb-source.mjs';
import { distribution } from './toolchain-release.mjs';

const head = 'a'.repeat(40);
const fileHash = 'b'.repeat(64);
const tag = 'toolchain-v0.8.0';

function fixture() {
    const assets = {}, rows = [];
    for (const target of cnbTargets) {
        const name = `teal-0.8.0-${distribution.targets[target].rustTarget}.${target.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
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

test('CNB uses one pinned seven-platform Release with matching provenance, rejects incomplete and mixed snapshots', () => {
    const valid = fixture();
    assert.equal(cnbTargets.length, 7);
    assert.deepEqual(Object.keys(valid.resolve().assets), cnbTargets);
    for (const change of [
        f => f.release.assets.pop(),
        f => f.release.assets.push(f.release.assets[0]),
        f => f.release.draft = true,
        f => f.gitTag.commit.id = 'c'.repeat(40),
        f => f.release.assets[0].hash_value = 'e'.repeat(64),
        f => f.provenance.artifacts['linux-armhf'] = f.provenance.artifacts['linux-x64'],
        f => delete f.provenance.artifacts['linux-arm64'],
    ]) {
        const broken = fixture();
        change(broken);
        assert.throws(broken.resolve);
    }
    assert.throws(() => sourceAssets('latest', valid.gitTag, valid.annotations(), valid.release));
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
        const elf = Buffer.alloc(64);
        elf.writeUInt32BE(0x7f454c46, 0);
        elf[4] = 2; elf[5] = 1;
        elf.writeUInt16LE(62, 18);
        await writeFile(file, elf);
        await verifyExecutableTarget(file, 'alpine-x64');
        await assert.rejects(verifyExecutableTarget(file, 'linux-arm64'), /architecture/);
        const mach = Buffer.alloc(64);
        mach.writeUInt32LE(0xfeedfacf, 0);
        mach.writeUInt32LE(0x0100000c, 4);
        await writeFile(file, mach);
        await verifyExecutableTarget(file, 'darwin-arm64');
        await assert.rejects(verifyExecutableTarget(file, 'linux-arm64'), /architecture/);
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
