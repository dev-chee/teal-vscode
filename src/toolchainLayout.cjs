/** 发行和源码安装共用的可执行布局标记。旧目录缺少标记即可。 */
const { lstat, readFile } = require('node:fs/promises');
const path = require('node:path');

const MULTICALL_LAYOUT = 'multicall-v1';

/** @param {string} directory */
async function readExecutableLayout(directory) {
    const file = path.join(directory, 'toolchain.json');
    const info = await lstat(file).catch(error => {
        if (error?.code === 'ENOENT') return undefined;
        throw error;
    });
    if (!info) return undefined;
    if (!info.isFile()) throw new Error(`Invalid toolchain metadata: ${file}`);
    const metadata = JSON.parse(await readFile(file, 'utf8'));
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        throw new Error(`Invalid toolchain metadata: ${file}`);
    }
    if (!Object.hasOwn(metadata, 'executableLayout')) return undefined;
    if (metadata.executableLayout !== MULTICALL_LAYOUT) {
        throw new Error(`Unsupported Teal executableLayout: ${JSON.stringify(metadata.executableLayout)}`);
    }
    return MULTICALL_LAYOUT;
}

module.exports = { MULTICALL_LAYOUT, readExecutableLayout };
