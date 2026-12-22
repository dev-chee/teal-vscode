import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { toolNames } from '../src/toolchain';
import { resolveBundledToolchain } from '../src/bundledToolchain';
import { elfFixture } from './helpers/toolchainFixture.cjs';

async function distribution(root: string): Promise<string> {
    const directory = path.join(root, 'dist', 'toolchain');
    await mkdir(directory, { recursive: true });
    const formats = path.join(directory, 'toolchain.json');
    for (const tool of toolNames) {
        const executable = path.join(directory, tool);
        await writeFile(executable, 'fixture executable');
        await chmod(executable, 0o755);
    }
    await writeFile(formats, '{}');
    const config = 'runtime/config/config.toml';
    const manual = 'runtime/docs/index.html';
    for (const [name, text] of [[config, 'version = 17\n'], [manual, '<h1>Teal manual</h1>\n']]) {
        const file = path.join(directory, name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, text);
    }
    const names = [...toolNames, 'toolchain.json', config, manual];
    const files = await Promise.all(names.map(async name => {
        const content = await readFile(path.join(directory, name));
        return { path: name, size: content.length, sha256: createHash('sha256').update(content).digest('hex') };
    }));
    await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ formatVersion: 1, files,
        identity: { repository: 'dev-chee/teal-vscode', target: 'linux-x64', release: 'toolchain-v2.0.0' },
    }));
    return directory;
}

test('a target VSIX exposes its manifest-verified bundled toolchain', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-vscode-bundled-')));
    try {
        const directory = await distribution(root);
        assert.deepEqual(await resolveBundledToolchain(root, 'linux-x64'), { directory, release: 'toolchain-v2.0.0' });
        await writeFile(path.join(directory, 'teal'), 'tampered');
        assert.equal(await resolveBundledToolchain(root, 'linux-x64'), undefined);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('bundled toolchains require a stable release identity for the matching target and repository', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-vscode-bundled-identity-')));
    try {
        const directory = await distribution(root);
        const file = path.join(directory, 'manifest.json');
        const manifest = JSON.parse(await readFile(file, 'utf8'));
        for (const identity of [undefined, null, {},
            { ...manifest.identity, release: 'latest' },
            { ...manifest.identity, release: 'toolchain-v2.0.0-beta' },
            { ...manifest.identity, target: 'darwin-arm64' },
            { ...manifest.identity, repository: 'other/repository' },
        ]) {
            await writeFile(file, JSON.stringify({ ...manifest, identity }));
            assert.equal(await resolveBundledToolchain(root, 'linux-x64'), undefined);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('bundled GitLab builds retain their pipeline, job and source identity without claiming a public Release', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-vscode-bundled-gitlab-')));
    try {
        const directory = await distribution(root);
        const file = path.join(directory, 'manifest.json');
        const manifest = JSON.parse(await readFile(file, 'utf8'));
        const source = { kind: 'gitlab', pipelineId: 123, jobId: 456, sha: 'a'.repeat(40), archiveSha256: 'b'.repeat(64) };
        const identity = { repository: 'https://gitlab.example.com/group/teal', target: 'linux-x64', source,
            release: `gitlab-pipeline-123-${source.sha}` };
        await writeFile(file, JSON.stringify({ ...manifest, identity }));
        assert.deepEqual(await resolveBundledToolchain(root, 'linux-x64'), { directory, release: identity.release });
        for (const change of [{ release: 'toolchain-v2.0.0' }, { repository: 'http://gitlab.example.com/group/teal' },
            { source: { ...source, jobId: 0 } }, { source: { ...source, sha: 'latest' } }, { target: 'linux-arm64' }]) {
            await writeFile(file, JSON.stringify({ ...manifest, identity: { ...identity, ...change } }));
            assert.equal(await resolveBundledToolchain(root, 'linux-x64'), undefined);
        }
    } finally { await rm(root, { recursive: true, force: true }); }
});


test('new Linux and Alpine CNB bundles preserve host identity while sharing the static archive target', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'teal-cnb-bundled-static-')));
    try {
        const directory = path.join(root, 'dist', 'toolchain');
        const formats = { version: 2, buildVersion: '0.8.0', target: 'x86_64-unknown-linux-musl', executableLayout: 'multicall-v1' };
        const resources: Record<string, string | Buffer> = {
            tealc: elfFixture(62), 'toolchain.json': JSON.stringify(formats), 'LICENSE.txt': 'license', 'NOTICE.txt': 'notice',
            'runtime/config/config.toml': 'fixture',
            ...Object.fromEntries(['data', 'device', 'net', 'system'].map(name => [`runtime/packages/${name}/package.toml`, 'fixture'])),
        };
        const files = [];
        for (const [name, contents] of Object.entries(resources)) {
            const file = path.join(directory, name);
            const bytes = Buffer.from(contents);
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, bytes, { mode: 0o755 });
            files.push({ path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        }
        const release = 'toolchain-v0.8.0';
        const source = { kind: 'cnb', sha: 'a'.repeat(40), archiveSha256: 'b'.repeat(64), buildId: 'fixture-build',
            pipelineId: 'fixture-worker', assetTarget: 'linux-x64', rustTarget: formats.target };
        const file = path.join(directory, 'manifest.json');
        for (const target of ['linux-x64', 'alpine-x64'] as const) {
            const identity = { repository: 'https://cnb.cool/teal-si/teal-lang', target, release, source };
            await writeFile(file, JSON.stringify({ formatVersion: 3, files, identity }));
            assert.deepEqual(await resolveBundledToolchain(root, target), { directory, release, provider: 'cnb', artifactIdentity: `${source.sha}:${source.archiveSha256}` });
            const other = target === 'linux-x64' ? 'alpine-x64' : 'linux-x64';
            assert.equal(await resolveBundledToolchain(root, other), undefined);
            for (const change of [{ assetTarget: 'linux-arm64' }, { rustTarget: 'x86_64-unknown-linux-gnu' }]) {
                await writeFile(file, JSON.stringify({ formatVersion: 3, files, identity: { ...identity, source: { ...source, ...change } } }));
                assert.equal(await resolveBundledToolchain(root, target), undefined);
            }
        }
    } finally { await rm(root, { recursive: true, force: true }); }
});
