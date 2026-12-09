import assert from 'node:assert/strict';
import test from 'node:test';
import { validateArchiveListing } from '../src/toolchainDownloadCore';

test('managed archives reject traversal and absolute paths', () => {
    assert.doesNotThrow(() => validateArchiveListing('teal-0.1.0/\nteal-0.1.0/teal\nteal-0.1.0/manifest.json', 'linux-x64'));
    assert.throws(() => validateArchiveListing('../outside/teal', 'linux-x64'), /unsafe path/);
    assert.throws(() => validateArchiveListing('/absolute/teal', 'linux-x64'), /unsafe path/);
    assert.throws(() => validateArchiveListing('C:\\outside\\teal', 'win32-x64'), /unsafe path/);
});

test('managed archives contain a single toolchain with runtime Teal sources', () => {
    assert.doesNotThrow(() => validateArchiveListing('bundle/teal\nbundle/teal-fmt\nbundle/teal-lsp\nbundle/teal-dap\nbundle/runtime/\nbundle/runtime/packages/std/src/ui.tl', 'linux-x64'));
    for (const extra of ['bundle/teal-hosted', 'bundle/compiler.rs', 'bundle/std.tl', 'bundle/runtime/compiler.rs', 'source/compiler.rs', 'source.rs', 'bundle/teal/']) {
        assert.throws(() => validateArchiveListing(`bundle/teal\n${extra}`, 'linux-x64'), /Unexpected distribution archive entry/);
    }
    assert.throws(() => validateArchiveListing('bundle/teal\nbundle/teal', 'linux-x64'), /Unexpected distribution archive entry/);
});
