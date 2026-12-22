import { isToolchainTarget, type ManagedToolchainTarget } from './platform';
import { cnbAssetTarget, cnbTargets, sourceRepository, stableTag, legacyTag, legacySha } from './cnbToolchainRelease.cjs';

export interface ManagedState {
    directory: string;
    release: string;
    target: ManagedToolchainTarget;
    repository?: string;
    releaseId?: number;
    artifactIdentity?: string;
    /** CNB 资产标识（含正式 0.7.0 历史 ABI）；旧代次没有此标记，仍可离线恢复。 */
    cnbStaticAsset?: string;
}

/** 缓存随宿主架构和 ABI 隔离；远程环境迁移后不能复用旧平台工具。 */
export function parseManagedState(value: unknown, hostTarget: ManagedToolchainTarget | undefined): ManagedState | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const state = value as Partial<ManagedState>;
    if (typeof state.directory !== 'string' || typeof state.release !== 'string'
        || !isToolchainTarget(state.target) || state.target !== hostTarget) return undefined;
    if (state.repository !== undefined && typeof state.repository !== 'string') return undefined;
    if (state.releaseId !== undefined && (!Number.isSafeInteger(state.releaseId) || state.releaseId <= 0)) return undefined;
    if (state.artifactIdentity !== undefined && (typeof state.artifactIdentity !== 'string'
        || !/^[a-f0-9]{40}:[a-f0-9]{64}$/.test(state.artifactIdentity))) return undefined;
    if (state.cnbStaticAsset !== undefined && (state.repository !== sourceRepository || !state.artifactIdentity
        || !stableTag.test(state.release) || !cnbTargets.includes(state.target)
        || state.cnbStaticAsset !== cnbAssetTarget(state.target, state.release)
        || (state.release === legacyTag && !state.artifactIdentity.startsWith(`${legacySha}:`)))) return undefined;
    return { directory: state.directory, release: state.release, target: state.target,
        ...(state.repository === undefined ? {} : { repository: state.repository }),
        ...(state.releaseId === undefined ? {} : { releaseId: state.releaseId }),
        ...(state.artifactIdentity === undefined ? {} : { artifactIdentity: state.artifactIdentity }),
        ...(state.cnbStaticAsset === undefined ? {} : { cnbStaticAsset: state.cnbStaticAsset }) };
}
