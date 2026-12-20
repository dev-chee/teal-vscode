import assert from 'node:assert/strict';
import test from 'node:test';
import { runArguments, stringArray } from '../src/configuration';
import { isLocalTealDocument } from '../src/documents';

test('run arguments preserve spaces, unicode, flags and the program argument boundary', () => {
    assert.deepEqual(runArguments('/tmp/中文 program.tl', ['--permission-file', 'permission file.toml'], ['a b', '--', '中文']),
        ['run', '--permission-file', 'permission file.toml', '/tmp/中文 program.tl', '--', 'a b', '--', '中文']);
    assert.throws(() => runArguments('main.tl', ['--'], []), /must not contain/);
    assert.throws(() => runArguments('main.tl', [], [1]), /array of strings/);
    assert.throws(() => stringArray(null, 'config'), /array of strings/);
    const input = ['a'];
    const output = stringArray(input, 'config');
    input.push('b');
    assert.deepEqual(output, ['a']);
});

test('only open Teal file documents participate in execution and LSP grouping', () => {
    const doc = { uri: { scheme: 'file' }, languageId: 'teal', isClosed: false };
    assert.ok(isLocalTealDocument(doc));
    assert.ok(!isLocalTealDocument({ ...doc, uri: { scheme: 'git' } }));
    assert.ok(!isLocalTealDocument({ ...doc, uri: { scheme: 'untitled' } }));
    assert.ok(!isLocalTealDocument({ ...doc, languageId: 'plaintext' }));
    assert.ok(!isLocalTealDocument({ ...doc, isClosed: true }));
});

test('new CLI fails closed on legacy permission options without changing program arguments', () => {
    const current = process.platform === 'win32' ? 'tealc.exe' : 'tealc';
    const legacy = process.platform === 'win32' ? 'teal.exe' : 'teal';
    for (const flags of [['--permission-file', 'permissions.toml'], ['--permission-file=permissions.toml']]) {
        assert.throws(() => runArguments('main.tl', flags, [], current), /does not support --permission-file/);
        assert.deepEqual(runArguments('main.tl', flags, [], legacy), ['run', ...flags, 'main.tl', '--']);
        assert.deepEqual(runArguments('main.tl', [], flags, current), ['run', 'main.tl', '--', ...flags]);
    }
});
