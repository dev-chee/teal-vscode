const { open: openFile } = require('node:fs/promises');
const { Buffer } = require('node:buffer');
const { cnbTargets } = require('./cnbToolchainRelease.cjs');

/** Linux 可以校验其他平台的文件头，但不冒充目标平台原生运行验收。 */
async function verifyExecutableTarget(file, target) {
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
        }
    } finally { await handle.close(); }
    if (!matches) throw new Error(`tealc binary format or architecture does not match ${target}.`);
}

module.exports = { verifyExecutableTarget };
