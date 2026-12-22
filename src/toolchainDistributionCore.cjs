/** 安装器与 CI 共用工具链和 runtime 校验；完成前不得发布安装状态或启动工具。 */
const { access, lstat, readFile, readdir, realpath } = require('node:fs/promises');
const { constants } = require('node:fs');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const distribution = require('./toolchain-targets.json');
const { MULTICALL_LAYOUT, readExecutableLayout } = require('./toolchainLayout.cjs');
const { cnbAssetTarget, cnbRustTarget, cnbTargets, legacyTag, legacySha } = require('./cnbToolchainRelease.cjs');
const { verifyCnbToolchain } = require('./toolchainExecutableCore.cjs');
// 同一份完整性清单覆盖所有工具入口。
const companionTools = ['teal-fmt', 'teal-lsp', 'teal-dap'];
const languageReleaseFiles = ['LICENSE.txt', 'NOTICE.txt',
    ...['data', 'device', 'net', 'system'].map(name => `runtime/packages/${name}/package.toml`)];
const languagePackageExtensions = new Set(['.tl', '.toml', '.json', '.md', '.txt', '.tlm']);
const installationConfig = 'runtime/config/config.toml';
const runtimeExtensions = new Set(['.tl', '.tlm', '.toml', '.json', '.md', '.txt', '.bin']);
const manualExtensions = new Set(['.html', '.md', '.json']);
const validationConcurrency = 16;
const hashingConcurrency = 8;

const macRuntime = 'Teal.app/Contents/Resources/runtime/';
const macTicket = 'Teal.app/Contents/CodeResources';
const macExecutables = ['Teal.app/Contents/MacOS/teal', 'Teal.app/Contents/MacOS/teal-launcher',
    'Teal.app/Contents/Resources/Teal.command'];
const linuxExecutables = ['desktop/install.sh', 'desktop/teal-terminal'];

/** 返回目标的桌面正文清单。新发行的桌面入口必须完整，旧发行继续使用原布局。 */
function desktopLayout(target) {
    const mac = target.startsWith('darwin-');
    const linux = target.startsWith('linux-') || target.startsWith('alpine-');
    const executables = new Set(mac ? macExecutables : linux ? linuxExecutables : []);
    const required = new Set(executables);
    if (mac) {
        required.add('Teal.app/Contents/Info.plist');
        required.add('Teal.app/Contents/Resources/AppIcon.icns');
        required.add('Teal.app/Contents/_CodeSignature/CodeResources');
    }
    if (linux) {
        required.add('desktop/io.funplus.teal.desktop.in');
        for (const size of [16, 32, 48, 64, 128, 256]) required.add(`desktop/icons/teal-${size}.png`);
    }
    return { mac, required, executables, directory: mac ? 'Teal.app' : linux ? 'desktop' : undefined };
}

function allowedDesktopFile(name, layout) {
    return layout.required.has(name) || layout.mac && (name === macTicket || name.startsWith(macRuntime)
        && allowedRuntimeFile(`runtime/${name.slice(macRuntime.length)}`));
}

function allowedDesktopDirectory(name, layout) {
    return [...layout.required].some(file => file.startsWith(`${name}/`))
        || layout.mac && (name === macRuntime.slice(0, -1) || name.startsWith(macRuntime));
}

function requireDesktopFiles(files, layout) {
    if ([...layout.required].some(name => !files.has(name))) throw new Error('Incomplete desktop distribution.');
}

async function mapLimit(values, limit, action) {
    const output = new Array(values.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
        for (;;) {
            const index = next++;
            if (index >= values.length) return;
            output[index] = await action(values[index]);
        }
    }));
    return output;
}

async function hashFile(file) {
    const hash = createHash('sha256');
    let size = 0;
    await new Promise((resolve, reject) => {
        const stream = createReadStream(file);
        stream.on('data', chunk => { size += chunk.length; hash.update(chunk); });
        stream.once('error', reject);
        stream.once('end', resolve);
    });
    return { size, sha256: hash.digest('hex') };
}

/** Teal 源码及运行资源可分发，Rust、构建输入和隐藏缓存不可分发。 */
function allowedRuntimeFile(name) {
    const allowedExtensions = name.startsWith('runtime/docs/') ? manualExtensions : runtimeExtensions;
    return name.startsWith('runtime/')
        && !name.startsWith('runtime/packages/')
        && name.split('/').every(part => part && !part.startsWith('.') && !/[\\:\0]/.test(part)
            && !['target', 'node_modules', 'Cargo.toml', 'Cargo.lock'].includes(part))
        && allowedExtensions.has(path.posix.extname(name));
}

/** 两个发行布局互斥；清单保留实际可执行文件名，而非 VS Code 工具角色。 */
function distributionLayout(suffix, contains) {
    const current = contains('tealc' + suffix);
    if (current && contains('teal' + suffix)) throw new Error('Ambiguous distribution CLI: found both tealc and teal.');
    const language = current || contains('LICENSE.txt') || contains('NOTICE.txt');
    const companions = companionTools.map(tool => tool + suffix);
    // 归档预检只看物理路径；读取并校验清单后再按标记绑定这一形状。
    const singleCli = current && !companions.some(contains);
    const executableFiles = [(current ? 'tealc' : 'teal') + suffix, ...singleCli ? [] : companions];
    const requiredFiles = new Set([...executableFiles, 'toolchain.json']);
    if (language) for (const file of languageReleaseFiles) requiredFiles.add(file);
    const runtimeFile = language
        ? name => name === installationConfig || name.startsWith('runtime/packages/')
            && name.split('/').every(part => part && !part.startsWith('.') && !/[\\:\0]/.test(part)
                && !['target', 'node_modules', 'Cargo.toml', 'Cargo.lock'].includes(part))
            && languagePackageExtensions.has(path.posix.extname(name))
        : allowedRuntimeFile;
    return { current, language, singleCli, executableFiles, requiredFiles, runtimeFile };
}

/** 嵌套资源需要在解压前拒绝链接和特殊文件，防止后续条目通过链接写出暂存目录。 */
function validateToolchainArchiveTypes(listing) {
    const entries = listing.split(/\r?\n/).filter(Boolean);
    if (!entries.length || entries.some(entry => entry[0] !== '-' && entry[0] !== 'd')) {
        throw new Error('The Teal toolchain archive contains a link or special file.');
    }
}

/** 解压前检查整个归档，连分发根目录外的源码和重复条目也不得放行。 */
function validateToolchainArchiveListing(listing, target) {
    if (!Object.hasOwn(distribution.targets, target)) throw new Error(`Unsupported target: ${target}`);
    const layout = desktopLayout(target);
    const suffix = target.startsWith('win32-') ? '.exe' : '';
    const entries = listing.split(/\r?\n/).filter(Boolean);
    const { language, requiredFiles, runtimeFile } = distributionLayout(suffix,
        name => entries.some(entry => entry.split('/').length === 2 && entry.endsWith(`/${name}`)));
    // Rust tar 的目录名不带末尾 /；从子条目收集父目录，不依赖归档条目顺序。
    const directories = new Set();
    for (const entry of entries) {
        const parts = entry.split('/');
        for (let index = 1; index < parts.length; index++) directories.add(parts.slice(0, index).join('/'));
    }
    const seen = new Set();
    const files = new Set();
    let foundDesktop = false;
    let root;
    for (const entry of entries) {
        const parts = entry.replace(/\/$/, '').split('/');
        if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) {
            throw new Error(`The Teal toolchain archive contains an unsafe path: ${entry}`);
        }
        root ??= parts[0];
        const name = parts.join('/');
        const relative = parts.slice(1).join('/');
        const directory = entry.endsWith('/') || directories.has(name);
        const allowedEntry = parts.length === 1 ? directory : directory
            ? parts[1] === 'runtime' || !language && allowedDesktopDirectory(relative, layout)
            : relative === 'manifest.json' || requiredFiles.has(relative) || runtimeFile(relative)
                || !language && allowedDesktopFile(relative, layout);
        if (parts[0] !== root || seen.has(name)
            || !allowedEntry) {
            throw new Error(`Unexpected distribution archive entry: ${entry}`);
        }
        seen.add(name);
        if (parts.length > 1 && parts[1] === layout.directory) foundDesktop = true;
        if (!directory) files.add(relative);
    }
    if (!seen.size) throw new Error('Empty distribution archive.');
    if (language && [...requiredFiles, installationConfig, 'manifest.json'].some(name => !files.has(name))) {
        throw new Error('Incomplete Teal Language distribution archive.');
    }
    if (foundDesktop) requireDesktopFiles(files, layout);
}

async function verifyToolchainDistribution(directory, target) {
    if (!Object.hasOwn(distribution.targets, target)) throw new Error(`Unsupported target: ${target}`);
    const root = await realpath(directory);
    const windows = target.startsWith('win32-');
    const layout = desktopLayout(target);
    const manifestPath = path.join(root, 'manifest.json');
    if (!(await lstat(manifestPath)).isFile()) throw new Error('Missing distribution manifest.');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (![1, 3].includes(manifest?.formatVersion) || !Array.isArray(manifest.files) || !manifest.files.length) {
        throw new Error('Missing or invalid distribution manifest.');
    }
    // 从实际目录选择布局；清单不能把未登记的 CLI 或另一个布局的文件藏起来。
    const actualRootNames = new Set((await readdir(root)).map(name => windows ? name.toLowerCase() : name));
    const suffix = windows ? '.exe' : '';
    const { language, singleCli, executableFiles, requiredFiles: allowed, runtimeFile } = distributionLayout(suffix,
        name => actualRootNames.has(windows ? name.toLowerCase() : name));
    if (language && manifest.formatVersion !== 3) throw new Error('Invalid Teal Language distribution manifest version.');
    for (const tool of executableFiles) {
        const file = path.join(root, tool);
        const info = await lstat(file);
        if (!info.isFile() || !info.size) throw new Error(`Invalid tool: ${tool}`);
        if (!windows) await access(file, constants.X_OK);
    }
    const seen = new Map();
    const directories = new Set();
    for (const file of manifest.files) {
        // 同一清单保护工具和外置运行脚本，不允许借 runtime 路径附带宿主实现。
        if (typeof file?.path !== 'string' || (!allowed.has(file.path) && !runtimeFile(file.path)
            && (language || !allowedDesktopFile(file.path, layout))) || seen.has(file.path)) {
            throw new Error(`Invalid distribution path: ${file?.path}`);
        }
        seen.set(file.path, file);
        if (!Number.isSafeInteger(file.size) || file.size < 0 || (!file.size && (allowed.has(file.path)
            || layout.required.has(file.path) || file.path === macTicket))
            || typeof file.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(file.sha256)) {
            throw new Error(`Invalid distribution metadata: ${file.path}`);
        }
        const parts = file.path.split('/');
        for (let index = 1; index < parts.length; index++) directories.add(parts.slice(0, index).join('/'));
    }
    if ((language || manifest.formatVersion === 3) && [...allowed].some(name => !seen.has(name))) {
        throw new Error('Missing toolchain executable or release metadata.');
    }
    // 旧布局的第 3 版 macOS 入口启动应用包内 CLI；语言工具链直接运行 tealc。
    if (!language && (manifest.formatVersion === 3 && layout.mac
        || [...seen.keys()].some(name => allowedDesktopFile(name, layout)))) {
        requireDesktopFiles(seen, layout);
        if (layout.mac) {
            for (const [name, entry] of seen) {
                const mirror = name.startsWith('runtime/') ? `${macRuntime}${name.slice('runtime/'.length)}`
                    : name.startsWith(macRuntime) ? `runtime/${name.slice(macRuntime.length)}` : undefined;
                if (mirror === undefined) continue;
                const match = seen.get(mirror);
                if (match?.size !== entry.size || match.sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
                    throw new Error(`macOS application runtime differs: ${name}`);
                }
            }
        }
    }
    await mapLimit(manifest.files, validationConcurrency, async file => {
        const full = path.join(root, file.path);
        if (!(await lstat(full)).isFile()) throw new Error(`Invalid distribution file: ${file.path}`);
        if (layout.executables.has(file.path)) await access(full, constants.X_OK);
    });
    const actual = new Set();
    async function visit(directory, relative = '') {
        for (const name of await readdir(directory)) {
            const file = relative ? `${relative}/${name}` : name;
            const resource = path.join(directory, name);
            const info = await lstat(resource);
            if (info.isDirectory() && directories.has(file)) {
                await visit(resource, file);
            } else if (info.isFile() && (file === 'manifest.json' || seen.has(file))) {
                actual.add(file);
            } else {
                throw new Error(`Unexpected distribution file: ${file}`);
            }
        }
    }
    await visit(root);
    if (actual.size !== seen.size + 1 || [...seen.keys()].some(name => !actual.has(name))) {
        throw new Error('Missing distribution files.');
    }
    if (!seen.has(installationConfig)) throw new Error('Missing runtime configuration.');
    await mapLimit(manifest.files, hashingConcurrency, async file => {
        const resource = path.join(root, file.path);
        const content = await hashFile(resource);
        if (content.size !== file.size || content.sha256 !== file.sha256.toLowerCase()) {
            throw new Error(`Distribution digest mismatch: ${file.path}`);
        }
    });
    if (singleCli !== ((await readExecutableLayout(root)) === MULTICALL_LAYOUT)) {
        throw new Error('The executableLayout and physical Teal tools disagree.');
    }
    return root;
}

/** CI 校验后记录固定发行来源；包内回退不得猜测来源或跨目标使用。 */
async function readToolchainIdentity(directory, target) {
    const { identity } = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    const source = identity?.source;
    let gitlab = false;
    if (source?.kind === 'gitlab') {
        let repository;
        try { repository = new globalThis.URL(identity.repository); } catch { /* 下方统一拒绝不完整来源。 */ }
        gitlab = repository?.protocol === 'https:' && !repository.username && !repository.password
            && !repository.search && !repository.hash && /^\/(?:[\w.-]+\/)+[\w.-]+$/.test(repository.pathname)
            && Number.isSafeInteger(source.pipelineId) && source.pipelineId > 0
            && Number.isSafeInteger(source.jobId) && source.jobId > 0
            && /^[a-f0-9]{40}$/.test(source.sha) && /^[a-f0-9]{64}$/.test(source.archiveSha256)
            && identity.release === `gitlab-pipeline-${source.pipelineId}-${source.sha}`;
    }
    const published = !source && identity?.repository === distribution.repository
        && typeof identity.release === 'string' && /^toolchain-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(identity.release);
    const cnb = source?.kind === 'cnb' && identity?.repository === 'https://cnb.cool/teal-si/teal-lang'
        && /^toolchain-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(identity.release)
        && /^[a-f0-9]{40}$/.test(source.sha) && /^[a-f0-9]{64}$/.test(source.archiveSha256)
        && /^[a-zA-Z0-9_.-]{1,128}$/.test(source.buildId) && typeof source.buildId === 'string'
        && /^[a-zA-Z0-9_.-]{1,128}$/.test(source.pipelineId) && typeof source.pipelineId === 'string'
        && cnbTargets.includes(target);
    // 已安装的七目标 CNB VSIX 保留原离线身份；新五资产 VSIX 必须记录规范资产和实际 musl 目标。
    const newCnbContract = cnb && (source.assetTarget !== undefined || source.rustTarget !== undefined);
    if (newCnbContract && (source.assetTarget !== cnbAssetTarget(target, identity.release) || source.rustTarget !== cnbRustTarget(target, identity.release)
        || (identity.release === legacyTag && source.sha !== legacySha))) {
        throw new Error('CNB bundled toolchain asset target does not match the extension host.');
    }
    if (identity?.target !== target || !published && !gitlab && !cnb) {
        throw new Error('Missing or invalid toolchain release identity.');
    }
    if (newCnbContract) await verifyCnbToolchain(directory, target, identity.release);
    return { repository: String(identity.repository), target: String(identity.target), release: String(identity.release), ...(cnb ? { provider: 'cnb' } : {}),
        ...(newCnbContract ? { artifactIdentity: `${source.sha}:${source.archiveSha256}` } : {}) };
}

module.exports = { validateToolchainArchiveListing, validateToolchainArchiveTypes, verifyToolchainDistribution, readToolchainIdentity };
