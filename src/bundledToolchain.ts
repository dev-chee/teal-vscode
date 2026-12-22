import * as path from 'node:path';
import { currentToolchainTarget } from './hostPlatform';
import { readToolchainIdentity, verifyToolchainDistribution } from './toolchainDistributionCore.cjs';

export interface BundledToolchain {
    directory: string;
    release: string;
    provider?: 'cnb';
    artifactIdentity?: string;
}

/** 判断 CNB 包内工具链能否为当前选择提供离线回退。 */
export function usesCnbBundle(bundle: BundledToolchain | undefined, release: string): boolean {
    return bundle?.provider === 'cnb' && (release === 'latest' || bundle.release === release);
}

/** 只识别来源，不代替启动前的完整发行目录验证。 */
export async function hasCnbBundledIdentity(extensionPath: string, target = currentToolchainTarget()): Promise<boolean> {
    if (!target) return false;
    try {
        const identity = await readToolchainIdentity(path.join(extensionPath, 'dist', 'toolchain'), target);
        return identity.provider === 'cnb';
    } catch { return false; }
}

/**
 * 返回 target VSIX 中随扩展安装的工具链目录。包内内容仍要按 manifest 校验，
 * 所以损坏或通用 VSIX 不会被当作可执行工具链。
 */
export async function resolveBundledToolchain(extensionPath: string, target = currentToolchainTarget()): Promise<BundledToolchain | undefined> {
    if (!target) return undefined;
    try {
        const directory = await verifyToolchainDistribution(path.join(extensionPath, 'dist', 'toolchain'), target);
        const identity = await readToolchainIdentity(directory, target);
        return { directory, release: identity.release, ...(identity.provider === 'cnb' ? { provider: 'cnb' } : {}),
            ...(identity.artifactIdentity ? { artifactIdentity: identity.artifactIdentity } : {}) };
    } catch {
        return undefined;
    }
}
