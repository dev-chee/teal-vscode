import assert from 'node:assert/strict';
import test from 'node:test';
import { whitespaceEdits } from '../src/formattingEdits';

function apply(source: string, edits: NonNullable<ReturnType<typeof whitespaceEdits>>): string {
    let last = 0, result = '';
    for (const edit of edits) {
        assert.ok(edit.start >= last && edit.end >= edit.start);
        result += source.slice(last, edit.start) + edit.newText;
        last = edit.end;
    }
    return result + source.slice(last);
}

for (const [source, formatted] of [
    ['fn x()->i32{return 1;}', 'fn x() -> i32 {\n    return 1;\n}\n'],
    ['\r\nfn 🦋x(){\t// 中文 e\u0301\r\n}', 'fn 🦋x() {\r\n    // 中文 e\u0301\r\n}\r\n'],
    ['a  b\t c', 'a b\n    c'],
    ['', '\n'],
    ['\t\r\n', ''],
    ['print("a b")', 'print("a b")\n'],
]) {
    test(`precise whitespace edits reconstruct output: ${JSON.stringify(source)}`, () => {
        const edits = whitespaceEdits(source, formatted);
        assert.ok(edits);
        assert.equal(apply(source, edits), formatted);
    });
}

test('non-whitespace changes and excessive edits require the whole replacement', () => {
    assert.equal(whitespaceEdits('fn a() {}', 'fn b() {}'), undefined);
    assert.equal(whitespaceEdits('a', 'ab'), undefined);
    assert.equal(whitespaceEdits('a b c d e', 'a  b  c  d  e', 3), undefined);
    assert.equal(whitespaceEdits('a b', 'a  b', 1)?.length, 1);
    assert.deepEqual(whitespaceEdits('unchanged', 'unchanged'), []);
});

test('large sets of independently reformatted lines remain exact', () => {
    const source = Array.from({ length: 500 }, (_, index) => `fn n${index}(){return;}`).join('\n');
    const formatted = Array.from({ length: 500 }, (_, index) => `fn n${index}() {\n    return;\n}`).join('\n') + '\n';
    const edits = whitespaceEdits(source, formatted);
    assert.ok(edits && edits.length > 500);
    assert.equal(apply(source, edits), formatted);
});
