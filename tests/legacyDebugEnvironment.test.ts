import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyTerminalPackagePath } from '../src/legacyDebugEnvironment';

test('legacy debug terminal forwards only the missing package path', () => {
    const request = { type: 'request', seq: 4, command: 'runInTerminal', arguments: { cwd: 'workspace', args: ['teal', '--debuggee'], env: { ORIGINAL: null } } };
    const forwarded = legacyTerminalPackagePath(request, 'package path');
    assert.deepEqual(forwarded, { ...request, arguments: { ...request.arguments, env: { ORIGINAL: null, TEAL_PACKAGE_PATHS: 'package path' } } });
    assert.deepEqual(request.arguments.env, { ORIGINAL: null });
    for (const value of ['explicit', '', null]) {
        const explicit = { ...request, arguments: { ...request.arguments, env: { TEAL_PACKAGE_PATHS: value } } };
        assert.equal(legacyTerminalPackagePath(explicit, 'package path'), explicit);
    }
    const empty = { ...request, arguments: { cwd: 'workspace', args: ['teal'] } };
    assert.deepEqual(legacyTerminalPackagePath(empty, ''), { ...empty, arguments: { ...empty.arguments, env: { TEAL_PACKAGE_PATHS: '' } } });
    for (const frame of [{ type: 'event', event: 'stopped' }, { ...request, command: 'launch' }, { ...request, arguments: { env: 'invalid' } }]) {
        assert.equal(legacyTerminalPackagePath(frame, 'package path'), frame);
    }
});
