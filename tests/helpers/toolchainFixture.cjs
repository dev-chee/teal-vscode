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

module.exports = { runtimeResources, writeRuntimeFixture };
