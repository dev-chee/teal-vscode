import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { open } from 'yauzl';
import { verifyCnbToolchain } from '../src/toolchainExecutableCore.cjs';
export { verifyExecutableTarget } from '../src/toolchainExecutableCore.cjs';
import { validateToolchainArchiveListing, validateToolchainArchiveTypes, verifyToolchainDistribution } from '../src/toolchainDistributionCore.cjs';
import { stageBundledToolchain } from './bundled-toolchain.mjs';
import { retainPackages } from './cnb-artifacts.mjs';
import { cnbTargets, cnbAssetTargetsForTag, cnbAssetTarget, legacyTag, cnbRustTarget, cnbSourceAsset, digest, extensionRepository, requireCnbContext, resolveSource, sourceClient, sourceRepository, stableTag, stableVersion } from './cnb-source.mjs';

const output = path.resolve('target/cnb-vsix');
const work = path.resolve('target/cnb-vsix-work');
const receipt = path.join(output, 'release.json');
const identity = { publisher: 'dev-chee', name: 'teal-vscode' };
const packageName = (version, target) => `teal-vscode-${version}-${target}.vsix`;
const runtime = 'extension/dist/toolchain/';
const run = (script, args = [], env = process.env) => {
    const result = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', env });
    if (result.error || result.status !== 0) throw new Error(`${script} failed (${result.status ?? 'not started'}).`, { cause: result.error });
};

async function fileDigest(file) {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    return hash.digest('hex');
}

export function releaseIdentity(source, target) {
    const asset = cnbSourceAsset(source, target);
    return {
        repository: `https://cnb.cool/${sourceRepository}`, target, release: source.tag,
        source: { kind: 'cnb', sha: source.sha, buildId: source.buildId, pipelineId: asset.pipelineId, archiveSha256: asset.sha256,
            assetTarget: cnbAssetTarget(target, source.tag), rustTarget: cnbRustTarget(target, source.tag) },
    };
}

/** 逐条回读 VSIX：拒绝混包、错目标、缺文件和篡改。未选择的文件不展开。 */
export async function verifyPackagedVsix(file, target, version, source, expectedRuntime, expectedExtension) {
    const archive = await new Promise((resolve, reject) =>
        open(file, { lazyEntries: true, strictFileNames: true }, (error, zip) => error ? reject(error) : resolve(zip)));
    const seen = new Set();
    const metadata = new Map([
        ['extension/package.json', 256 * 1024], ['extension.vsixmanifest', 256 * 1024],
        [`${runtime}manifest.json`, 8 * 1024 * 1024],
    ]);
    const read = {};
    const files = new Map();
    if (!Number.isSafeInteger(archive.entryCount) || archive.entryCount > 100_000) {
        archive.close();
        throw new Error('Too many VSIX entries.');
    }
    try {
        for await (const entry of archive.eachEntry()) {
            const name = entry.fileName;
            const key = name.toLowerCase();
            if (seen.has(key)) throw new Error(`Duplicate VSIX path: ${name}`);
            seen.add(key);
            if (/^extension\/(?:\.cnb(?:\/|\.yml$)|\.git(?:lab(?:\/|[^/]*$)|hub\/)|agents\.md$|publishing\.md$)/i.test(name)) {
                throw new Error(`Internal publishing files must not enter a VSIX: ${name}`);
            }
            if (name.endsWith('/')) continue;
            const limit = metadata.get(name);
            if (!limit && !name.startsWith(runtime) && name !== 'extension/dist/extension.js') continue;
            if (entry.uncompressedSize > (limit ?? 128 * 1024 * 1024)) throw new Error(`Oversize VSIX entry: ${name}`);
            const stream = await archive.openReadStreamPromise(entry);
            const chunks = [];
            const hash = createHash('sha256');
            let size = 0;
            for await (const bytes of stream) {
                size += bytes.length;
                if (size > (limit ?? 128 * 1024 * 1024)) throw new Error(`Oversize VSIX entry: ${name}`);
                if (limit) chunks.push(bytes);
                hash.update(bytes);
            }
            if (limit) read[name] = Buffer.concat(chunks).toString('utf8');
            else files.set(name, { size, sha256: hash.digest('hex') });
        }
    } finally { archive.close(); }
    const manifest = JSON.parse(read['extension/package.json'] ?? 'null');
    const bundled = JSON.parse(read[`${runtime}manifest.json`] ?? 'null');
    const expected = releaseIdentity(source, target);
    if (manifest?.publisher !== identity.publisher || manifest?.name !== identity.name || manifest?.version !== version
        || manifest?.main !== './dist/extension.js'
        || !read['extension.vsixmanifest']?.match(/<Identity\b[^>]*\bTargetPlatform="([^"]+)"/iu)
        || read['extension.vsixmanifest'].match(/<Identity\b[^>]*\bTargetPlatform="([^"]+)"/iu)[1] !== target
        || JSON.stringify(bundled?.identity) !== JSON.stringify(expected)
        || (expectedRuntime && JSON.stringify(bundled) !== JSON.stringify(expectedRuntime))) {
        throw new Error(`VSIX identity does not match ${version} / ${target}.`);
    }
    const extensionHash = files.get('extension/dist/extension.js')?.sha256;
    if (!extensionHash || (expectedExtension && extensionHash !== expectedExtension)) throw new Error('Missing or modified extension entry.');
    files.delete('extension/dist/extension.js');
    if (!Array.isArray(bundled.files) || files.size !== bundled.files.length) throw new Error('VSIX runtime file set differs from its verified manifest.');
    for (const item of bundled.files) {
        const actual = files.get(runtime + item.path);
        if (actual?.size !== item.size || actual.sha256 !== item.sha256.toLowerCase()) {
            throw new Error(`VSIX runtime digest mismatch: ${item.path}.`);
        }
        files.delete(runtime + item.path);
    }
    if (files.size) throw new Error('VSIX contains unexpected runtime files.');
}

export async function prepareSource(client, source, target, tar) {
    const area = path.join(work, target);
    const contents = path.join(area, 'contents');
    await mkdir(contents, { recursive: true });
    const asset = source.assets[target];
    const archive = path.join(area, asset.name);
    const response = await client.download(source.tag, asset, archive);
    if (response.bytes !== asset.size) throw new Error(`CNB source length mismatch: ${target}.`);
    const command = (...args) => execFileSync(tar, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    validateToolchainArchiveListing(command('-tf', archive), target);
    validateToolchainArchiveTypes(command('-tvf', archive));
    command('-xf', archive, '-C', contents);
    const [root, ...extras] = await readdir(contents, { withFileTypes: true });
    if (!root?.isDirectory() || extras.length) throw new Error('Expected one toolchain distribution root.');
    const verified = await verifyToolchainDistribution(path.join(contents, root.name), target);
    const file = path.join(verified, 'manifest.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    if (!manifest.files.some(file => file.path === ((source.tag === legacyTag ? 'teal' : 'tealc') + (target.startsWith('win32-') ? '.exe' : '')))) {
        throw new Error('CNB requires the executable layout declared for this release.');
    }
    await verifyCnbToolchain(verified, target, source.tag);
    await rm(archive);
    return { verified, manifest };
}

async function readPackage() {
    const pkg = JSON.parse(await readFile('package.json', 'utf8'));
    if (pkg.name !== identity.name || pkg.publisher !== identity.publisher || !stableVersion.test(pkg.version ?? '')) {
        throw new Error('Expected the dev-chee.teal-vscode stable version in package.json.');
    }
    return pkg;
}

export async function createVerifiedVsix({ verified, manifest }, source, target, version, file, expectedExtension) {
    await verifyCnbToolchain(verified, target, source.tag);
    // 同一经过验证的归档可以生成 Linux 与 Alpine VSIX，但包身份必须匹配目标。
    manifest = { ...manifest, identity: releaseIdentity(source, target) };
    await writeFile(path.join(verified, 'manifest.json'), JSON.stringify(manifest));
    const { createVSIX } = await import('@vscode/vsce');
    const cleanup = await stageBundledToolchain(verified, target);
    try {
        await createVSIX({ packagePath: file, target, dependencies: false });
        await verifyPackagedVsix(file, target, version, source, manifest, expectedExtension);
        return await fileDigest(file);
    } finally { await cleanup(); }
}

/** 每个规范资产只能准备一次，按宿主生成对应的一个或两个 VSIX。 */
export async function visitSourceGroups(prepare, visit, tag = '') {
    for (const assetTarget of cnbAssetTargetsForTag(tag)) {
        const prepared = await prepare(assetTarget);
        for (const target of cnbTargets.filter(target => cnbAssetTarget(target, tag) === assetTarget)) {
            await visit(prepared, target, assetTarget);
        }
    }
}

export async function initializePackDirectories(workDir, outputDir) {
    // 全新 CI 检出尚未创建 target/，但不复用上次输出。
    await mkdir(path.dirname(workDir), { recursive: true });
    await mkdir(path.dirname(outputDir), { recursive: true });
    await mkdir(workDir);
    await mkdir(outputDir);
}

async function pack(source, client, version, head, buildId) {
    // 不复用上次输出，不删除开发者自己的 dist/toolchain。
    await initializePackDirectories(work, output);
    run('scripts/build.mjs', ['--production']);
    const expectedExtension = await fileDigest('dist/extension.js');
    const files = {};
    await visitSourceGroups(async assetTarget => {
        const tar = process.platform === 'win32' || process.platform === 'darwin' ? 'tar' : 'bsdtar';
        const { verified, manifest } = await prepareSource(client, source, assetTarget, tar);
        if (`${process.platform}-${process.arch}` === 'linux-x64' && assetTarget === cnbAssetTarget('linux-x64', source.tag)) {
            run('scripts/test.mjs', ['--toolchain'], { ...process.env, TEAL_TOOLCHAIN_PATH: verified,
                TEAL_PACKAGE_PATHS: path.join(verified, 'runtime', 'packages') });
        }
        return { verified, manifest };
    }, async (prepared, target, assetTarget) => {
        const file = path.join(output, packageName(version, target));
        files[target] = await createVerifiedVsix(prepared, source, target, version, file, expectedExtension);
        console.log(`Verified ${target} from ${assetTarget}: ${files[target]}`);
    }, source.tag);
    await writeFile(receipt, JSON.stringify({ formatVersion: 1, head, buildId, version, source, files }, null, 2) + '\n', { flag: 'wx' });
}

async function verifyReceipt(source, version, head, buildId) {
    const report = JSON.parse(await readFile(receipt, 'utf8'));
    if (report?.formatVersion !== 1 || report.head !== head || report.version !== version || report.buildId !== buildId
        || Object.keys(report.files ?? {}).sort().join() !== [...cnbTargets].sort().join()
        || JSON.stringify(report.source) !== JSON.stringify(source)) {
        throw new Error('Verified VSIX evidence belongs to a different build, extension commit, or source Release.');
    }
    return Promise.all(cnbTargets.map(async target => {
        const file = path.join(output, packageName(version, target));
        if (!digest.test(report.files[target]) || await fileDigest(file) !== report.files[target]) {
            throw new Error(`Frozen VSIX digest does not match: ${target}.`);
        }
        await verifyPackagedVsix(file, target, version, source);
        return { file, target, sha256: report.files[target] };
    }));
}

const gallery = 'https://marketplace.visualstudio.com/_apis/public/gallery';
export async function marketplaceTargets(version, { validated = false, fetcher = globalThis.fetch } = {}) {
    const result = await fetcher(`${gallery}/extensionquery`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1' },
        body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: `${identity.publisher}.${identity.name}` }],
            pageNumber: 1, pageSize: 1 }], flags: validated ? 33 : 1 }),
        redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!result.ok) throw new Error(`Marketplace readback failed: HTTP ${result.status}.`);
    const body = await result.json();
    const found = body?.results?.[0]?.extensions;
    if (!Array.isArray(found)) throw new Error('Invalid Marketplace readback response.');
    if (!found.length) return [];
    const item = found[0];
    if (found.length !== 1 || item.extensionName !== identity.name || item.publisher?.publisherName !== identity.publisher
        || !Array.isArray(item.versions)) throw new Error('Unexpected Marketplace extension identity.');
    return item.versions.filter(row => row.version === version).map(row => row.targetPlatform ?? 'universal');
}

/** 对既有版本默认拒绝；仅凭冻存 VSIX 的实际相同字节恢复部分发布。 */
export async function pendingUploads(version, packages, list, existingDigest) {
    const occupied = await list(version);
    if (new Set(occupied).size !== occupied.length || occupied.some(target => !packages.some(item => item.target === target))) {
        throw new Error('Marketplace version already has an unexpected or duplicate platform.');
    }
    const pending = [];
    for (const item of packages) {
        if (!occupied.includes(item.target)) pending.push(item.file);
        else if (await existingDigest(version, item.target) !== item.sha256) {
            throw new Error(`Marketplace already contains different or inaccessible bytes for ${version}/${item.target}; refusing to overwrite.`);
        }
    }
    return pending;
}

async function marketplaceDigest(version, target) {
    const url = `${gallery}/publishers/${identity.publisher}/vsextensions/${identity.name}/${version}/vspackage?targetPlatform=${target}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) return undefined;
    const hash = createHash('sha256');
    let size = 0;
    for await (const bytes of response.body) {
        size += bytes.length;
        if (size > 128 * 1024 * 1024) return undefined;
        hash.update(bytes);
    }
    return hash.digest('hex');
}

async function publish(version, packages) {
    const pat = process.env.VSCE_PAT?.trim();
    const entra = ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'].filter(key => process.env[key]?.trim()).length;
    if ((pat && entra) || (!pat && entra !== 3)) throw new Error('Configure either VSCE_PAT or the three Marketplace Entra credentials.');
    const pending = await pendingUploads(version, packages, marketplaceTargets, marketplaceDigest);
    if (pending.length) {
        const args = ['verify-pat', identity.publisher, ...(entra ? ['--azure-credential'] : [])];
        // VSCE_PAT 仅通过环境传递。错误日志不回显 Azure SDK 或凭据诊断。
        const check = spawnSync(process.execPath, ['node_modules/@vscode/vsce/vsce', ...args], { stdio: 'ignore', timeout: 60_000 });
        if (check.error || check.status !== 0) throw new Error('Marketplace credential preflight did not verify publisher access.');
        const { publishVSIX } = await import('@vscode/vsce');
        await publishVSIX(pending, { ...(pat ? { pat } : { azureCredential: true }), skipDuplicate: false });
    }
    console.log('Upload finished; Marketplace validation is checked separately with the status command.');
}

async function main() {
    const { positionals: [action, ...extra] } = parseArgs({ allowPositionals: true });
    if (extra.length || !['package', 'publish', 'status'].includes(action)) {
        throw new Error('Usage: node scripts/cnb-extension.mjs package|publish|status');
    }
    const { version } = await readPackage();
    if (action === 'status') {
        const visible = await marketplaceTargets(version, { validated: true });
        const missing = cnbTargets.filter(target => !visible.includes(target));
        if (missing.length) throw new Error(`Marketplace validation pending or missing: ${missing.join(', ')}.`);
        console.log(`Marketplace ${version}: all seven platforms validated.`);
        return;
    }
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    requireCnbContext(process.env, head, action === 'publish');
    const origin = new URL(execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim());
    if (origin.origin !== 'https://cnb.cool' || origin.pathname.replace(/\.git$/, '') !== `/${extensionRepository}`) {
        throw new Error('The extension checkout must come from the canonical CNB repository.');
    }
    execFileSync('git', ['fetch', '--no-tags', 'origin', 'refs/heads/main'], { stdio: 'ignore' });
    if (execFileSync('git', ['rev-parse', 'FETCH_HEAD'], { encoding: 'utf8' }).trim() !== head) {
        throw new Error('This build commit is no longer CNB main; start from the current commit.');
    }
    const client = sourceClient(process.env.TEAL_CNB_READ_TOKEN);
    const buildId = process.env.CNB_BUILD_ID;
    if (action === 'package') {
        if (!process.env.CNB_TOKEN?.trim()) throw new Error('CNB_TOKEN is required to retain the verified packages.');
        // 每次构建重新发现发布；七个 VSIX 共用同一已核验的五资产快照。
        const source = await resolveSource(client);
        await pack(source, client, version, head, buildId);
        const name = `teal-vscode-${version}-${buildId}.tar.gz`;
        const file = path.join(work, name);
        execFileSync('tar', ['-czf', file, '-C', output, 'release.json', ...cnbTargets.map(target => packageName(version, target))]);
        const hash = await retainPackages({ file, name, head, token: process.env.CNB_TOKEN });
        console.log(`Verified CNB commit attachment: ${name} (SHA-256 ${hash})`);
    } else {
        const recorded = JSON.parse(await readFile(receipt, 'utf8'))?.source?.tag;
        if (!stableTag.test(recorded ?? '')) throw new Error('The package phase did not record a stable CNB toolchain tag.');
        // 如果上游在打包与上传之间发布新版本，仍只上传本次验证通过的七个包。
        const source = await resolveSource(client, recorded);
        await publish(version, await verifyReceipt(source, version, head, buildId));
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
