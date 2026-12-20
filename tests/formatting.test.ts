
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import Module, { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { CancellationToken, TextDocument } from 'vscode';

const loader = Module as unknown as { _load(request: string, parent: NodeModule | undefined, isMain?: boolean): unknown };
const original = loader._load;
let singleExecutable = false;
loader._load = (name, parent, main) => {
    if (name === 'vscode') {
        return {
            workspace: { isTrusted: true, getWorkspaceFolder: () => undefined },
            Range: class { constructor(readonly start: number, readonly end: number) {} },
            TextEdit: { replace: (range: unknown, newText: string) => ({ range, newText }) },
        };
    }
    if (name === './environment' && parent?.filename.endsWith('formatting.js')) {
        return { isSupported: () => true, toolInvocation: async (tool: string) => singleExecutable
            ? { command: 'tealc', args: ['fmt'], cli: 'tealc' } : { command: tool, args: [], cli: 'tealc' } };
    }
    return original.call(Module, name, parent, main);
};
const { provideFormattingEdits } = createRequire(__filename)('../src/formatting') as typeof import('../src/formatting');
loader._load = original;

for (const changed of [false, true]) {
    test(changed ? 'formatter discards an edit for a changed document' : 'formatter sends the unsaved buffer to teal-fmt', async t => {
        singleExecutable = changed;
        const root = await mkdtemp(path.join(tmpdir(), 'teal-format-version-'));
        t.after(() => rm(root, { recursive: true, force: true }));
        const file = path.join(root, '未保存.tl');
        const source = 'fn main()->i32{return 0;}';
        const formatted = 'fn main() -> i32 {\n    return 0;\n}\n';
        const document = {
            isClosed: false, languageId: 'teal', version: 1,
            uri: { scheme: 'file', fsPath: file },
            getText: () => source,
            positionAt: (position: number) => position,
        };
        const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as unknown as CancellationToken;
        let sent: string | undefined;
        t.mock.method(childProcess, 'execFile', (command: string, args: readonly string[], _options: unknown, complete: (error: null, output: string) => void) => {
            assert.equal(command, changed ? 'tealc' : 'teal-fmt');
            assert.deepEqual(args, [...(changed ? ['fmt'] : []), '--stdin-filepath', file]);
            const stdin = Object.assign(new EventEmitter(), {
                end(text: string) {
                    sent = text;
                    if (changed) document.version++;
                    complete(null, formatted);
                },
            });
            return { stdin };
        });
        const edits = await provideFormattingEdits(document as unknown as TextDocument, token);
        assert.equal(sent, source);
        assert.equal(edits.length, changed ? 0 : 1);
        if (!changed) {
            assert.equal(edits[0].newText, formatted);
            assert.equal(edits[0].range.start, 0);
            assert.equal(edits[0].range.end, source.length);
        }
    });
}
