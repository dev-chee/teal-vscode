interface OffsetEdit {
    start: number;
    end: number;
    newText: string;
}

// 只识别 Teal 源码中的 ASCII 空白；所有其他 UTF-16 单元必须逐个完全匹配。
const whitespace = (code: number) => code === 32 || (code >= 9 && code <= 13);

/**
 * 格式化通常只调整空白。在一次线性遍历中生成不重叠的精确编辑，
 * 免去编辑器对大段全文替换再做昂贵差分。字符变化或编辑过多时保留全文回退。
 */
export function whitespaceEdits(source: string, formatted: string, limit = 2048): OffsetEdit[] | undefined {
    const edits: OffsetEdit[] = [];
    let i = 0, j = 0;
    for (;;) {
        const before = i, after = j;
        while (i < source.length && whitespace(source.charCodeAt(i))) i++;
        while (j < formatted.length && whitespace(formatted.charCodeAt(j))) j++;
        if (i - before !== j - after || (i !== before && source.slice(before, i) !== formatted.slice(after, j))) {
            if (edits.length >= limit) return undefined;
            edits.push({ start: before, end: i, newText: formatted.slice(after, j) });
        }
        if (i === source.length || j === formatted.length) {
            return i === source.length && j === formatted.length ? edits : undefined;
        }
        if (source.charCodeAt(i) !== formatted.charCodeAt(j)) return undefined;
        i++; j++;
    }
}
