import { sha } from '../src/cnbToolchainRelease.cjs';
export { sourceRepository, apiOrigin, cnbTargets, cnbAssetTargets, cnbAssetTargetsForTag, cnbAssetTarget, legacyTag, legacySha, cnbRustTarget, cnbSourceAsset, sha, digest, stableVersion, stableTag, sourceClient, sourceAssets, resolveSource } from '../src/cnbToolchainRelease.cjs';
export const extensionRepository = 'teal-si/teal-vscode';
const id = /^[a-zA-Z0-9_.-]{1,128}$/;

export const packageEvents = ['web_trigger_extension_package', 'api_trigger_extension_package'];
export const releaseEvents = ['web_trigger_extension_release', 'api_trigger_extension_release'];

export function requireCnbContext(env, head, publishing = false) {
    const events = publishing ? releaseEvents : [...packageEvents, ...releaseEvents];
    if (env.CNB_REPO_SLUG !== extensionRepository || env.CNB_BRANCH !== 'main' || !events.includes(env.CNB_EVENT)
        || !sha.test(head) || env.CNB_COMMIT !== head || !id.test(env.CNB_BUILD_ID ?? '')) {
        throw new Error('Expected an authorized teal-vscode main CNB event and its exact checkout.');
    }
}
