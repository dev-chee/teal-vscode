import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { resolveToolchain, resolveToolchainWithFallbacks, toolchainInvocation, toolNames } from '../src/toolchain';
import { executableName } from '../src/platform';

async function fixture(name: string): Promise<string> {
    return realpath(await mkdtemp(path.join(tmpdir(), `teal-vscode-${name}-`)));
}

async function tools(directory: string, names: readonly string[]): Promise<void> {
    await mkdir(directory, { recursive: true });
    await Promise.all(names.map((name) => writeFile(path.join(directory, executableName(name)), 'fixture', { mode: 0o755 })));
}

test('an explicit absolute directory is canonical when it exposes all four tools', async () => {
    const root = await fixture('configured');
    try {
        const directory = path.join(root, '工具链 with spaces');
        await tools(directory, toolNames);
        const result = await resolveToolchain(directory);
        assert.equal(result.directory, await import('node:fs/promises').then(({ realpath }) => realpath(directory)));
        assert.deepEqual(result.tools, Object.fromEntries(toolNames.map(name =>
            [name, path.join(result.directory, executableName(name))])));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('a configured relative or unreadable path fails without PATH fallback', async () => {
    const root = await fixture('invalid-configured');
    try {
        const fallback = path.join(root, 'fallback');
        const legacy = path.join(root, 'legacy');
        await tools(fallback, toolNames);
        await tools(legacy, ['teal-lsp']);
        await assert.rejects(resolveToolchain('relative-tools', fallback), /absolute directory/);
        await assert.rejects(resolveToolchain(path.join(root, 'missing'), fallback), /does not exist/);
        await assert.rejects(resolveToolchain(legacy, fallback), /does not contain all four Teal executables/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('PATH skips incomplete directories and selects the first complete toolchain', async () => {
    const root = await fixture('complete');
    try {
        const legacy = path.join(root, 'legacy');
        const current = path.join(root, 'current');
        await tools(legacy, ['teal-lsp', 'teal-dap']);
        await tools(current, toolNames);
        const result = await resolveToolchain('', [legacy, current].join(path.delimiter));
        assert.equal(result.directory, await import('node:fs/promises').then(({ realpath }) => realpath(current)));
        assert.deepEqual(Object.keys(result.tools).sort(), [...toolNames].sort());
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('PATH keeps the first complete toolchain and never combines directories', async () => {
    const root = await fixture('partial');
    try {
        const first = path.join(root, 'first');
        const second = path.join(root, 'second');
        await tools(first, ['teal']);
        await tools(second, toolNames.slice(1));
        await assert.rejects(resolveToolchain('', [first, second].join(path.delimiter)), /No Teal toolchain/);
        await tools(first, toolNames);
        await tools(second, toolNames);
        const result = await resolveToolchain('', [first, second].join(path.delimiter));
        assert.equal(result.directory, await import('node:fs/promises').then(({ realpath }) => realpath(first)));
        assert.deepEqual(Object.keys(result.tools).sort(), [...toolNames].sort());
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('PATH ignores empty and relative entries, supports a quoted absolute directory, and rejects no tools', async () => {
    const root = await fixture('path');
    try {
        const directory = path.join(root, 'quoted directory');
        await tools(directory, toolNames);
        const result = await resolveToolchain('', ['', 'relative', `"${directory}"`].join(path.delimiter));
        assert.equal(result.directory, await import('node:fs/promises').then(({ realpath }) => realpath(directory)));
        assert.deepEqual(Object.keys(result.tools).sort(), [...toolNames].sort());
        await assert.rejects(resolveToolchain('', path.join(root, 'missing')), /No Teal toolchain found/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});


test('Linux ignores Windows executables and files without execute permission', { skip: process.platform !== 'linux' }, async () => {
    const root = await fixture('linux-executable');
    try {
        await tools(root, toolNames.slice(1));
        await writeFile(path.join(root, 'teal.exe'), 'Windows fixture', { mode: 0o755 });
        await writeFile(path.join(root, 'teal'), 'Linux fixture', { mode: 0o644 });
        await assert.rejects(resolveToolchain(root), /does not contain all four Teal executables/);
        await chmod(path.join(root, 'teal'), 0o755);
        assert.equal((await resolveToolchain(root)).tools.teal, path.join(root, 'teal'));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('explicit, PATH and verified fallback directories resolve a renamed CLI without changing its role', async t => {
    const root = await fixture('renamed');
    t.after(() => rm(root, { recursive: true, force: true }));
    const modern = path.join(root, 'modern');
    const legacy = path.join(root, 'legacy');
    await tools(legacy, toolNames);
    await tools(modern, ['tealc', ...toolNames.slice(1)]);
    const currentCli = path.join(modern, executableName('tealc'));
    assert.equal((await resolveToolchain(modern)).tools.teal, currentCli);
    assert.equal((await resolveToolchain('', [modern, legacy].join(path.delimiter))).tools.teal, currentCli);
    assert.equal((await resolveToolchainWithFallbacks('', [modern, legacy], '')).tools.teal, currentCli);
    assert.equal((await resolveToolchain('', [legacy, modern].join(path.delimiter))).tools.teal,
        path.join(legacy, executableName('teal')));
    await tools(modern, ['teal']);
    assert.equal((await resolveToolchain(modern)).tools.teal, currentCli);
    await rm(currentCli);
    assert.equal((await resolveToolchain(modern)).tools.teal, path.join(modern, executableName('teal')));
});

test('a marked source install resolves all roles to one tealc without probing other directories', async t => {
    const root = await fixture('multicall');
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = path.join(root, 'bin');
    const foreign = path.join(root, 'resources');
    await tools(directory, ['tealc']);
    await tools(foreign, toolNames);
    const marker = path.join(directory, 'toolchain.json');
    const setMarker = (layout: unknown) => writeFile(marker, JSON.stringify({ version: 2, executableLayout: layout }));
    await assert.rejects(resolveToolchain(directory), /does not contain all four/);
    for (const invalid of ['future-layout', null, false]) {
        await setMarker(invalid);
        await assert.rejects(resolveToolchain(directory, foreign), /Unsupported Teal executableLayout/);
    }
    await setMarker('multicall-v1');
    const expected = path.join(directory, executableName('tealc'));
    const toolchain = await resolveToolchain('', [directory, foreign].join(path.delimiter));
    assert.equal(toolchain.directory, directory);
    for (const [role, args] of [
        ['teal', []], ['teal-fmt', ['fmt']], ['teal-lsp', ['lsp']], ['teal-dap', ['dap']],
    ] as const) {
        assert.deepEqual(toolchainInvocation(toolchain, role), { command: expected, args, cli: expected });
    }
    await rm(expected);
    await tools(directory, ['teal']);
    await assert.rejects(resolveToolchain(directory, foreign), /marked multicall tealc/);
});
