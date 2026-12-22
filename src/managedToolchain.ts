import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ManagedToolchainTarget } from './platform';
import { parseManagedState, type ManagedState } from './managedState';
import { currentToolchainTarget } from './hostPlatform';
import { readToolchainRelease, releaseAssetName, validateArchiveListing, type ReleaseAsset } from './toolchainDownloadCore';
import { inspectToolchain, isCompleteToolchain, toolNames } from './toolchain';
import { validateToolchainArchiveTypes, verifyToolchainDistribution } from './toolchainDistributionCore.cjs';
import { compareToolchainVersions } from './toolchainReleaseCore.cjs';
import { downloadVerifiedAsset } from './toolchainTransferCore.cjs';
import { cnbTargets, cnbAssetTarget, cnbSourceAsset, resolveSource, sourceClient, sourceRepository } from './cnbToolchainRelease.cjs';
import { verifyCnbToolchain } from './toolchainExecutableCore.cjs';
import distribution from './toolchain-targets.json';
import { withManagedLock } from './managedLock';

const managedDirectoryName = 'managed-toolchain';
const retainedPreviousGenerations = 3;
const retiredGenerationGraceMs = 7 * 24 * 60 * 60_000;
const execFileAsync = promisify(execFile);
export type ManagedToolchainStorage = Pick<vscode.ExtensionContext, 'globalStorageUri'>;

interface ReleaseInfo {
    id: number;
    tag_name: string;
    assets: ReleaseAsset[];
    draft?: boolean;
    prerelease?: boolean;
}

export { parseSha256Digest, releaseApiUrl, releaseAssetName, validateAssetUrl, verifySha256 } from './toolchainDownloadCore';

function managedRoot(context: ManagedToolchainStorage): string {
    return path.join(context.globalStorageUri.fsPath, managedDirectoryName);
}

async function fetchRelease(release: string, signal?: AbortSignal): Promise<ReleaseInfo> {
    const info = await readToolchainRelease(release, undefined, globalThis.fetch, signal) as ReleaseInfo;
    if (!Number.isSafeInteger(info.id) || info.id <= 0) throw new Error('Invalid toolchain Release ID.');
    return info;
}

async function extractArchive(archive: string, destination: string, target: ManagedToolchainTarget): Promise<void> {
    const listed = await execFileAsync('tar', ['-tf', archive], { maxBuffer: 4 * 1024 * 1024 });
    const types = await execFileAsync('tar', ['-tvf', archive], { maxBuffer: 4 * 1024 * 1024 });
    validateToolchainArchiveTypes(types.stdout);
    validateArchiveListing(listed.stdout, target);
    await execFileAsync('tar', ['-xf', archive, '-C', destination], { maxBuffer: 4 * 1024 * 1024 });
}

async function findToolchainRoot(root: string): Promise<string | undefined> {
    const queue: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }];
    while (queue.length) {
        const current = queue.shift()!;
        const candidate = await inspectToolchain(current.directory);
        if (isCompleteToolchain(candidate)) return candidate.directory;
        if (current.depth >= 4) continue;
        const entries = await readdir(current.directory, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isDirectory() && entry.name !== '.' && entry.name !== '..') {
                queue.push({ directory: path.join(current.directory, entry.name), depth: current.depth + 1 });
            }
        }
    }
    return undefined;
}

async function readManagedRecords(context: ManagedToolchainStorage): Promise<ManagedState[]> {
    try {
        const value = JSON.parse(await readFile(path.join(managedRoot(context), 'current.json'), 'utf8'));
        const records = [value, ...(Array.isArray(value?.previous) ? value.previous : [])];
        const seen = new Set<string>();
        const target = currentToolchainTarget();
        return records.map(record => parseManagedState(record, target)).filter((record): record is ManagedState => {
            if (!record || seen.has(record.directory)) return false;
            seen.add(record.directory);
            return true;
        });
    } catch { return []; }
}

/** 仅回收已脱离状态、且超过宽限期的本宿主代次，避免影响刚切换的进程。 */
async function pruneRetiredInstallations(root: string, retained: ReadonlySet<string>): Promise<void> {
    const installations = path.join(root, 'installations');
    const cutoff = Date.now() - retiredGenerationGraceMs;
    for (const entry of await readdir(installations, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory()) continue;
        const directory = path.join(installations, entry.name);
        if (retained.has(directory)) continue;
        const metadata = await stat(directory).catch(() => undefined);
        if (!metadata || metadata.mtimeMs > cutoff) continue;
        await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

async function readManagedState(context: ManagedToolchainStorage, release = 'latest', excluded: readonly string[] = [],
    minimum?: string): Promise<ManagedState | undefined> {
    const tag = release.trim() || 'latest';
    const excludedDirectories = new Set(await Promise.all(excluded.map(directory => realpath(directory).catch(() => directory))));
    for (const value of await readManagedRecords(context)) try {
        if (tag.toLowerCase() !== 'latest' && value.release !== tag) continue;
        if (minimum && (compareToolchainVersions(value.release, minimum) ?? -1) < 0) continue;
        const toolchain = await inspectToolchain(value.directory);
        if (!isCompleteToolchain(toolchain) || excludedDirectories.has(toolchain.directory)) continue;
        await verifyToolchainDistribution(toolchain.directory, value.target);
        if (value.cnbStaticAsset) await verifyCnbToolchain(toolchain.directory, value.target, value.release);
        return { ...value, directory: toolchain.directory };
    } catch { /* 失败代次或损坏缓存不能阻止恢复较旧的已校验安装。 */ }
    return undefined;
}

export async function loadManagedToolchain(context: ManagedToolchainStorage, release = 'latest', excluded: readonly string[] = [],
    minimum?: string): Promise<string | undefined> {
    return (await readManagedState(context, release, excluded, minimum))?.directory;
}

export async function installManagedToolchain(
    context: ManagedToolchainStorage,
    release: string,
    target: ManagedToolchainTarget,
    report?: (message: string) => void,
    options: InstallOptions = {},
): Promise<ManagedState> {
    return withManagedLock(managedRoot(context), async signal => {
        const installed = await installLocked(context, release, target, report, { ...options, signal });
        if (!installed) throw new Error('Explicit installation did not produce a managed toolchain.');
        return installed;
    }, options.signal);
}

export interface InstallOptions {
    signal?: AbortSignal;
    /** CNB 来源独立于 GitHub 缓存；readToken 由扩展宿主的 SecretStorage 提供。 */
    cnb?: { readToken: () => Promise<string | undefined>; bundledVersion?: string; bundledIdentity?: string };
    /** 配置、信任或扩展生命周期发生变化时，提交前取消候选安装。 */
    canCommit?: () => Promise<boolean>;
}

function repositoryFor(options: InstallOptions): string {
    return options.cnb ? sourceRepository : distribution.repository;
}

async function checkCommit(options: InstallOptions): Promise<void> {
    options.signal?.throwIfAborted();
    if (options.canCommit && !await options.canCommit()) throw new Error('Toolchain update cancelled because configuration or workspace trust changed.');
    options.signal?.throwIfAborted();
}

/** 只有实际核验过架构、清单及来源的包内工具链可代替同一远端制品。 */
function bundledInstallation(options: InstallOptions, release: string): string | undefined {
    const version = options.cnb?.bundledVersion, identity = options.cnb?.bundledIdentity;
    if (!version || !identity || !/^[a-f0-9]{40}:[a-f0-9]{64}$/.test(identity)) return undefined;
    const selector = release.trim() || 'latest';
    return selector.toLowerCase() === 'latest' || selector === version ? `bundle|${version}|${identity}` : undefined;
}

/** 检查时间和安装事务共用锁，避免其他窗口重复下载或以旧结果覆盖新版本。 */
export async function updateManagedToolchain(
    context: ManagedToolchainStorage, release: string, target: ManagedToolchainTarget,
    options: InstallOptions & { force?: boolean; intervalMs?: number } = {},
): Promise<ManagedState | undefined> {
    const root = managedRoot(context);
    return withManagedLock(root, async signal => {
        const settings = { ...options, signal };
        await checkCommit(settings);
        const existing = await readManagedState(context, release, [], release === 'latest' ? options.cnb?.bundledVersion : undefined);
        const repository = repositoryFor(options);
        const identity = (state: ManagedState | undefined) => state ? `${state.directory}|${state.repository ?? ''}|${state.artifactIdentity ?? state.releaseId ?? ''}` : '';
        const latest = (release.trim() || 'latest').toLowerCase() === 'latest';
        const bundle = bundledInstallation(options, release);
        if (!options.force) {
            if (!latest && existing?.release === release && existing.repository === repository && (existing.releaseId || existing.artifactIdentity)) return existing;
            const stamp = await readFile(path.join(root, 'last-check.json'), 'utf8').then(value => JSON.parse(value)).catch(() => undefined);
            if ((existing || bundle) && stamp?.repository === repository && stamp.release === release && stamp.target === target
                && typeof stamp.time === 'number' && Date.now() >= stamp.time && Date.now() - stamp.time < (options.intervalMs ?? 6 * 60 * 60_000)
                && stamp.installation === (existing ? identity(existing) : bundle)) return existing;
        }
        const time = Date.now();
        const record = async (state: ManagedState | undefined) => {
            const temporary = path.join(root, `.check-${randomUUID()}`);
            try {
                await writeFile(temporary, JSON.stringify({ repository, release, target, time, installation: state ? identity(state) : bundle }));
                await rename(temporary, path.join(root, 'last-check.json'));
            } finally { await rm(temporary, { force: true }); }
        };
        const installed = await installLocked(context, release, target, undefined, settings, true);
        // 安装已提交；节流记录清理失败不能把成功的安装报告为失败。
        await record(installed).catch(() => {});
        return installed;
    }, options.signal);
}

async function installLocked(
    context: ManagedToolchainStorage, release: string, target: ManagedToolchainTarget,
    report: ((message: string) => void) | undefined, options: InstallOptions, allowBundled = false,
): Promise<ManagedState | undefined> {
    const root = managedRoot(context);
    await checkCommit(options);
    report?.('Reading the Teal toolchain release metadata…');
    const repository = repositoryFor(options);
    const latest = (release.trim() || 'latest').toLowerCase() === 'latest';
    const minimum = latest ? options.cnb?.bundledVersion : undefined;
    const existing = await readManagedState(context, 'latest', [], minimum);
    const client = options.cnb ? sourceClient(await options.cnb.readToken(), undefined, options.signal) : undefined;
    const cnbRelease = client ? await resolveSource(client, release) : undefined;
    const githubRelease = client ? undefined : await fetchRelease(release, options.signal);
    const tag = cnbRelease?.tag ?? githubRelease!.tag_name;
    await checkCommit(options);
    if (minimum && (compareToolchainVersions(tag, minimum) ?? -1) < 0) {
        if (existing) return existing;
        throw new Error('The current CNB Release is older than the bundled toolchain; refusing to downgrade.');
    }
    const cnbAsset = cnbRelease ? cnbSourceAsset(cnbRelease, target) : undefined;
    const githubAsset = githubRelease?.assets.find(asset => asset.name === releaseAssetName(target));
    const archiveName = cnbAsset?.name ?? githubAsset?.name;
    if (!archiveName) throw new Error(`The release ${tag} does not contain a verified archive for ${target}.`);
    const artifactIdentity = cnbAsset && cnbRelease ? `${cnbRelease.sha}:${cnbAsset.sha256}` : undefined;
    if (existing && existing.target === target && existing.repository === repository) {
        if (latest && compareToolchainVersions(existing.release, tag) === 1) return existing;
        if (existing.release === tag) {
            if (artifactIdentity && existing.artifactIdentity !== artifactIdentity) throw new Error('The CNB toolchain tag changed its source or archive; refusing to replace the installed release.');
            if (artifactIdentity || existing.releaseId === githubRelease?.id) return existing;
        }
    }

    // 自动检查或显式检查只需确认同一不可变制品，不再下载、解压、
    // 验证并保存与已经校验的 VSIX 正文完全相同的一份工具链。
    // 明确执行 Install 命令仍按原合同创建托管安装。
    if (allowBundled && !existing && bundledInstallation(options, release)
        && tag === options.cnb?.bundledVersion && artifactIdentity) {
        if (artifactIdentity !== options.cnb?.bundledIdentity) throw new Error('The CNB toolchain tag changed its source or archive from the bundled release.');
        return undefined;
    }

    const installationId = randomUUID();
    const staging = path.join(root, `.staging-${installationId}`);
    // 每次安装独立成代，避免修复同标签时删除仍被其他窗口或进程使用的目录。
    const finalDirectory = path.join(root, 'installations', `${target}-${installationId}`);
    const state: ManagedState = { directory: finalDirectory, release: tag, target, repository,
        ...(artifactIdentity ? { artifactIdentity, cnbStaticAsset: cnbAssetTarget(target, tag) } : { releaseId: githubRelease?.id }) };
    let retainedDirectories = new Set<string>();
    let publicationAttempted = false;
    let committed = false;
    try {
        await mkdir(staging, { recursive: true });
        const archivePath = path.join(staging, archiveName);
        report?.(`Downloading ${archiveName}…`);
        if (client && cnbAsset) {
            const { bytes } = await client.download(tag, cnbAsset, archivePath);
            if (bytes !== cnbAsset.size) throw new Error('CNB toolchain archive length does not match the Release.');
        } else await downloadVerifiedAsset(githubAsset!, archivePath, {
            headers: { Accept: 'application/octet-stream', 'User-Agent': 'teal-vscode' },
            signal: options.signal,
        });
        const extracted = path.join(staging, 'contents');
        await mkdir(extracted, { recursive: true });
        await extractArchive(archivePath, extracted, target);
        const toolchainRoot = await findToolchainRoot(extracted);
        if (!toolchainRoot) throw new Error(`The downloaded release did not contain a complete Teal toolchain (${toolNames.join(', ')}).`);
        // 完成与 CI 相同的分发校验后，才允许替换目录和发布 current.json。
        await verifyToolchainDistribution(toolchainRoot, target);
        if (client) await verifyCnbToolchain(toolchainRoot, target, tag);
        await checkCommit(options);
        await mkdir(path.dirname(finalDirectory), { recursive: true });
        await rename(toolchainRoot, finalDirectory);
        const temporaryState = path.join(staging, 'selection.json');
        const file = await open(temporaryState, 'wx', 0o600);
        try {
            // 选择与历史引用一次原子发布，供旧窗口固定版本及 LSP 失败回滚使用。
            const previous = (await readManagedRecords(context))
                .filter(record => record.directory !== state.directory)
                .slice(0, retainedPreviousGenerations);
            retainedDirectories = new Set([state.directory, ...previous.map(record => record.directory)]);
            await file.writeFile(JSON.stringify({ ...state, previous }, null, 2), 'utf8');
            await file.sync();
        } catch (error) {
            try { await file.close(); }
            catch (closeError) { throw new AggregateError([error, closeError], `State write failed: ${String(error)}; closing the state file also failed.`, { cause: closeError }); }
            throw error;
        }
        await file.close();
        await checkCommit(options);
        publicationAttempted = true;
        try {
            await rename(temporaryState, path.join(root, 'current.json'));
        } catch (error) {
            // I/O 报错可能发生在替换生效之后；读回确认，不能删除可能已被选中的代次。
            const selected = await readFile(path.join(root, 'current.json'), 'utf8')
                .then(value => parseManagedState(JSON.parse(value), target)).catch(() => undefined);
            if (selected?.directory !== state.directory || selected.release !== state.release) throw error;
        }
        committed = true;
        return state;
    } catch (error) {
        const cleanupErrors: unknown[] = [];
        // 发布之前的候选代次从未可见，可以安全回滚；发布结果不确定时保留数据。
        if (!publicationAttempted) {
            await rm(finalDirectory, { recursive: true, force: true }).catch(cleanup => cleanupErrors.push(cleanup));
        }
        await rm(staging, { recursive: true, force: true }).catch(cleanup => cleanupErrors.push(cleanup));
        if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], `Toolchain installation failed: ${String(error)}; cleanup also failed.`, { cause: error });
        throw error;
    } finally {
        // 提交之后的临时文件清理失败不能把已成功的安装报告为失败。
        if (committed) {
            await rm(staging, { recursive: true, force: true }).catch(() => {});
            await pruneRetiredInstallations(root, retainedDirectories).catch(() => {});
        }
    }
}

export function currentManagedToolchainTarget(cnb = false): ManagedToolchainTarget | undefined {
    const target = currentToolchainTarget();
    return !cnb || (target && cnbTargets.includes(target)) ? target : undefined;
}
