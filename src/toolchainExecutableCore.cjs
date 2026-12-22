const { open: openFile, readFile } = require('node:fs/promises');
const { Buffer } = require('node:buffer');
const path = require('node:path');
const { cnbTargets, cnbRustTarget, legacyTag } = require('./cnbToolchainRelease.cjs');

/** 有界读取 ELF 表；所有偏移必须对应实际归档中的字节。 */
async function readRange(handle, size, offset, length) {
    if (offset < 0n || offset + BigInt(length) > BigInt(size)) throw new Error('Invalid ELF table bounds.');
    const bytes = Buffer.alloc(length);
    if ((await handle.read(bytes, 0, length, Number(offset))).bytesRead !== length) throw new Error('Truncated ELF table.');
    return bytes;
}

/** 有界校验 ELF 可执行文件及程序头表。 */
async function executableSegments(handle, header) {
    const { size } = await handle.stat();
    if (!Number.isSafeInteger(size) || header[6] !== 1 || header.readUInt32LE(20) !== 1
        || ![2, 3].includes(header.readUInt16LE(16)) || header.readBigUInt64LE(24) === 0n
        || header.readUInt16LE(52) !== 64 || header.readUInt16LE(54) !== 56) {
        throw new Error('Expected a valid ELF executable.');
    }
    const count = header.readUInt16LE(56);
    const offset = header.readBigUInt64LE(32);
    if (count === 0 || count === 0xffff || offset < 64n) throw new Error('Invalid ELF program header table.');
    const segments = await readRange(handle, size, offset, count * 56);
    return { size, count, segments };
}

/** 0.7.0 历史资产使用其实际 libc 和加载器，禁止把动态 musl 归档交给 GNU 宿主。 */
async function verifyLegacyLinuxElf(handle, header, target) {
    if (target === 'alpine-arm64') return verifyStaticElf(handle, header);
    const expected = {
        'linux-x64': '/lib64/ld-linux-x86-64.so.2',
        'linux-arm64': '/lib/ld-linux-aarch64.so.1',
        'alpine-x64': '/lib/ld-musl-x86_64.so.1',
    }[target];
    if (!expected) throw new Error(`Unexpected historical Linux target: ${target}.`);
    const { size, count, segments } = await executableSegments(handle, header);
    let executable = false, interpreter = false;
    for (let index = 0; index < count; index++) {
        const segment = segments.subarray(index * 56, (index + 1) * 56);
        const type = segment.readUInt32LE();
        if (type === 1 && (segment.readUInt32LE(4) & 1)) executable = true;
        if (type !== 3) continue;
        const length = segment.readBigUInt64LE(32);
        const expectedBytes = Buffer.from(expected + '\0');
        if (interpreter || length !== BigInt(expectedBytes.length)
            || !(await readRange(handle, size, segment.readBigUInt64LE(8), Number(length))).equals(expectedBytes)) {
            throw new Error(`Historical ELF interpreter does not match ${target}.`);
        }
        interpreter = true;
    }
    if (!executable || !interpreter) throw new Error(`Missing executable segment or historical ELF interpreter: ${target}.`);
}

/** 核对新版 musl 二进制不依赖加载器或外部库；静态 PIE 的动态重定位表可保留。 */
async function verifyStaticElf(handle, header) {
    const { size, count, segments } = await executableSegments(handle, header);
    let executable = false;
    for (let index = 0; index < count; index++) {
        const segment = segments.subarray(index * 56, (index + 1) * 56);
        const type = segment.readUInt32LE();
        if (type === 1 && (segment.readUInt32LE(4) & 1)) executable = true;
        if (type === 3) throw new Error('Static musl ELF contains a dynamic interpreter.');
        if (type !== 2) continue;
        const length = segment.readBigUInt64LE(32);
        if (length === 0n || length > 8n * 1024n * 1024n || length % 16n !== 0n) {
            throw new Error('Invalid ELF dynamic table.');
        }
        const entries = await readRange(handle, size, segment.readBigUInt64LE(8), Number(length));
        let terminated = false;
        for (let offset = 0; offset < entries.length; offset += 16) {
            const tag = entries.readBigInt64LE(offset);
            if (tag === 0n) { terminated = true; break; }
            if ([1n, 0x7ffffffdn, 0x7fffffffn, 0x6ffffefcn, 0x6ffffefbn, 0x6ffffffen, 0x6fffffffn].includes(tag)) {
                throw new Error('Static musl ELF has an external library or symbol-version requirement.');
            }
        }
        if (!terminated) throw new Error('Unterminated ELF dynamic table.');
    }
    if (!executable) throw new Error('Static musl ELF has no executable segment.');
    const sections = header.readUInt16LE(60);
    const sectionOffset = header.readBigUInt64LE(40);
    if (sections || sectionOffset) {
        if (!sections || sectionOffset < 64n || header.readUInt16LE(58) !== 64) throw new Error('Invalid ELF section table.');
        const table = await readRange(handle, size, sectionOffset, sections * 64);
        for (let index = 0; index < sections; index++) {
            if (table.readUInt32LE(index * 64 + 4) === 0x6ffffffe) throw new Error('Static musl ELF contains a GNU version-needs section.');
        }
    }
}

/** 宿主可以校验其他平台的文件头，但不冒充目标平台原生运行验收。 */
async function verifyExecutableTarget(file, target, tag = '') {
    if (!cnbTargets.includes(target)) throw new Error(`Unknown CNB target: ${target}.`);
    const handle = await openFile(file, 'r');
    let matches;
    try {
        const header = Buffer.alloc(64);
        if ((await handle.read(header, 0, header.length, 0)).bytesRead !== header.length) {
            throw new Error(`Truncated tealc binary: ${target}.`);
        }
        const arm = target.endsWith('-arm64');
        if (target.startsWith('win32-')) {
            const offset = header.readUInt32LE(60);
            const pe = Buffer.alloc(6);
            matches = header.readUInt16LE() === 0x5a4d && offset >= 64
                && (await handle.read(pe, 0, pe.length, offset)).bytesRead === pe.length
                && pe.readUInt32LE() === 0x4550 && pe.readUInt16LE(4) === (arm ? 0xaa64 : 0x8664);
        } else if (target.startsWith('darwin-')) {
            matches = header.readUInt32LE() === 0xfeedfacf && header.readUInt32LE(4) === 0x0100000c;
        } else {
            matches = header.readUInt32BE() === 0x7f454c46 && header[4] === 2 && header[5] === 1
                && header.readUInt16LE(18) === (arm ? 183 : 62);
            if (matches) {
                if (tag === legacyTag) await verifyLegacyLinuxElf(handle, header, target);
                else await verifyStaticElf(handle, header);
            }
        }
    } finally { await handle.close(); }
    if (!matches) throw new Error(`tealc binary format or architecture does not match ${target}.`);
}

/** 新 CNB 合同中归档、内嵌元数据和实际二进制必须同时匹配固定目标及版本。 */
async function verifyCnbToolchain(directory, target, tag) {
    const formats = JSON.parse(await readFile(path.join(directory, 'toolchain.json'), 'utf8'));
    if (formats?.target !== cnbRustTarget(target, tag) || formats?.buildVersion !== tag.slice('toolchain-v'.length)
        || (tag === legacyTag ? Object.hasOwn(formats, 'executableLayout') : formats?.executableLayout !== 'multicall-v1') || formats?.version !== 2) {
        throw new Error(`CNB toolchain metadata does not match ${tag} / ${target}.`);
    }
    const names = tag === legacyTag ? ['teal', 'teal-fmt', 'teal-lsp', 'teal-dap'] : ['tealc'];
    for (const name of names) await verifyExecutableTarget(path.join(directory, name + (target.startsWith('win32-') ? '.exe' : '')), target, tag);
}

module.exports = { verifyExecutableTarget, verifyCnbToolchain };
