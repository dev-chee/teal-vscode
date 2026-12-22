const { createHash } = require('node:crypto');
const { mkdir, writeFile } = require('node:fs/promises');
const path = require('node:path');

const runtimeResources = {
    'runtime/config/config.toml': 'version = 17\n',
    'runtime/docs/index.html': '<h1>Teal manual</h1>\n',
};

/** 将当前分发契约必需的 runtime 资源及其摘要加入夹具清单。 */
async function writeRuntimeFixture(bundle, files, additions = {}) {
    const main = files.find(entry => entry.path === 'teal' || entry.path === 'teal.exe');
    if (main) {
        const extension = path.extname(main.path);
        for (const name of ['teal-fmt', 'teal-lsp', 'teal-dap']) {
            const file = name + extension;
            if (files.some(entry => entry.path === file)) continue;
            const bytes = globalThis.Buffer.from(name);
            await writeFile(path.join(bundle, file), bytes, { mode: 0o755 });
            files.push({ path: file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        }
    }
    for (const [file, source] of Object.entries({ ...runtimeResources, ...additions })) {
        await mkdir(path.dirname(path.join(bundle, file)), { recursive: true });
        await writeFile(path.join(bundle, file), source);
        const bytes = globalThis.Buffer.from(source);
        files.push({ path: file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
}

/** 构造 ELF64 静态与动态段夹具，不执行伪造的工具。 */
function elfFixture(machine, segmentType = 0, dynamicTag = 0n) {
    const bytes = globalThis.Buffer.alloc(208);
    bytes.writeUInt32BE(0x7f454c46);
    bytes[4] = 2; bytes[5] = 1; bytes[6] = 1;
    bytes.writeUInt16LE(segmentType ? 3 : 2, 16);
    bytes.writeUInt16LE(machine, 18);
    bytes.writeUInt32LE(1, 20);
    bytes.writeBigUInt64LE(64n, 24);
    bytes.writeBigUInt64LE(64n, 32);
    bytes.writeUInt16LE(64, 52);
    bytes.writeUInt16LE(56, 54);
    bytes.writeUInt16LE(segmentType ? 2 : 1, 56);
    bytes.writeUInt32LE(1, 64);
    bytes.writeUInt32LE(1, 68);
    if (segmentType) {
        bytes.writeUInt32LE(segmentType, 120);
        bytes.writeBigUInt64LE(176n, 128);
        bytes.writeBigUInt64LE(32n, 152);
        bytes.writeBigInt64LE(dynamicTag, 176);
    }
    return bytes;
}

function elfInterpreterFixture(machine, interpreter) {
    const bytes = elfFixture(machine, 3);
    const value = globalThis.Buffer.from(interpreter + '\0');
    if (value.length > 32) throw new Error('fixture interpreter too long');
    bytes.writeBigUInt64LE(BigInt(value.length), 152);
    value.copy(bytes, 176);
    return bytes;
}

module.exports = { runtimeResources, writeRuntimeFixture, elfFixture, elfInterpreterFixture };
