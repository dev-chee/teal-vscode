import { downloadVerifiedAsset, maxAssetBytes } from '../src/toolchainTransferCore.cjs';
import { distribution, targets } from './toolchain-release.mjs';

export const sourceRepository = 'teal-si/teal-lang';
export const extensionRepository = 'teal-si/teal-vscode';
export const apiOrigin = 'https://api.cnb.cool';
export const cnbTargets = Object.freeze(targets.filter(target => !['linux-armhf', 'darwin-x64'].includes(target)));
export const sha = /^[a-f0-9]{40}$/;
export const digest = /^[a-f0-9]{64}$/;
const id = /^[a-zA-Z0-9_.-]{1,128}$/;
const version = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)';
export const stableVersion = new RegExp(`^${version}$`);
export const stableTag = new RegExp(`^toolchain-v${version}$`);
export const packageEvents = ['web_trigger_extension_package', 'api_trigger_extension_package'];
export const releaseEvents = ['web_trigger_extension_release', 'api_trigger_extension_release'];

export function requireCnbContext(env, head, publishing = false) {
    const events = publishing ? releaseEvents : [...packageEvents, ...releaseEvents];
    if (env.CNB_REPO_SLUG !== extensionRepository || env.CNB_BRANCH !== 'main' || !events.includes(env.CNB_EVENT)
        || !sha.test(head) || env.CNB_COMMIT !== head || !id.test(env.CNB_BUILD_ID ?? '')) {
        throw new Error('Expected an authorized teal-vscode main CNB event and its exact checkout.');
    }
}

/** 始终固定到 CNB API，转发到对象存储时不携带仓库凭据。 */
export function sourceClient(token, fetcher = globalThis.fetch) {
    const endpoint = (tail) => `${apiOrigin}/${sourceRepository}/-/${tail}`;
    const headers = token?.trim() ? { Authorization: `Bearer ${token.trim()}`, Accept: 'application/json' } : { Accept: 'application/json' };
    async function json(route) {
        const result = await fetcher(endpoint(route), { headers, redirect: 'error', signal: AbortSignal.timeout(30_000) });
        if (!result.ok) throw new Error(`CNB source query failed: HTTP ${result.status} (${route.split('/')[0]}).`);
        return result.json();
    }
    async function download(tag, asset, destination) {
        return downloadVerifiedAsset({
            name: asset.name, digest: asset.sha256, size: asset.size,
            browser_download_url: endpoint(`releases/download/${tag}/${encodeURIComponent(asset.name)}`),
        }, destination, { fetcher: async (input, options) => {
            let url = new URL(input);
            let authorized = true;
            for (let attempt = 0; attempt < 6; attempt++) {
                const response = await fetcher(url, { ...options, headers: authorized ? headers : {}, redirect: 'manual' });
                if (![301, 302, 303, 307, 308].includes(response.status)) return response;
                const location = response.headers.get('location');
                await response.body?.cancel();
                const next = location ? new URL(location, url) : undefined;
                if (!next || next.protocol !== 'https:' || next.username || next.password) break;
                authorized &&= next.origin === apiOrigin;
                url = next;
            }
            throw new Error('Invalid CNB download redirect.');
        } });
    }
    return { json, download };
}

export function sourceAssets(tag, gitTag, annotations, release) {
    if (!stableTag.test(tag)) throw new Error('Set a concrete toolchain-vX.Y.Z tag, not latest.');
    const version = tag.slice('toolchain-v'.length);
    const values = Array.isArray(annotations) ? annotations.filter(row => row.key === 'teal.toolchain.provenance') : [];
    if (values.length !== 1 || typeof values[0].value !== 'string') throw new Error('Missing unique CNB toolchain release provenance.');
    const record = JSON.parse(values[0].value);
    const commit = gitTag?.commit?.id ?? gitTag?.commit?.sha ?? gitTag?.target;
    if (gitTag?.name !== tag || record?.formatVersion !== 2 || !sha.test(commit ?? '') || record.sha !== commit
        || record.repository !== sourceRepository || record.version !== version || record.refName !== 'main'
        || !id.test(record.buildId ?? '') || !id.test(record.verificationPipelineId ?? '')
        || record.verificationAsset !== `teal-verification-${record.buildId}.tar.gz` || !digest.test(record.verificationSha256 ?? '')
        || Object.keys(record.artifacts ?? {}).sort().join() !== [...cnbTargets].sort().join()) {
        throw new Error('CNB tag provenance does not match the seven-platform toolchain contract.');
    }
    if (release?.tag_name !== tag || !release.id || release.draft === true || release.prerelease === true
        || (release.tag_commitish != null && ![tag, commit, `refs/tags/${tag}`].includes(release.tag_commitish))
        || !Array.isArray(release.assets)) {
        throw new Error('CNB source is not a published stable Release.');
    }
    const nameRows = new Map();
    for (const asset of release.assets) {
        if (typeof asset?.name !== 'string' || nameRows.has(asset.name)) throw new Error('Invalid or duplicate CNB Release attachment.');
        nameRows.set(asset.name, asset);
    }
    const validSize = size => Number.isSafeInteger(size) && size > 0 && size <= maxAssetBytes;
    if (!validSize(nameRows.get(`teal-manual-${version}.tar.gz`)?.size)) throw new Error('CNB source Release is missing the manual attachment.');
    const assets = Object.fromEntries(cnbTargets.map(target => {
        const input = record.artifacts[target];
        const name = `teal-${version}-${distribution.targets[target].rustTarget}.${target.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
        const row = nameRows.get(name);
        if (input?.archiveName !== name || input.archiveAsset !== name || !digest.test(input.archiveSha256 ?? '')
            || input.receiptAsset !== `teal-receipt-${target}-${record.buildId}.json` || !digest.test(input.receiptSha256 ?? '')
            || !id.test(input.pipelineId ?? '') || !validSize(row?.size)
            || (String(row.hash_algo).toLowerCase() === 'sha256' && row.hash_value?.toLowerCase() !== input.archiveSha256)) {
            throw new Error(`CNB source Release does not match ${target}.`);
        }
        return [target, { name, sha256: input.archiveSha256, size: row.size, pipelineId: input.pipelineId }];
    }));
    return { tag, sha: commit, buildId: record.buildId, assets };
}

export async function resolveSource(client, tag) {
    if (!stableTag.test(tag)) throw new Error('A pinned CNB toolchain-vX.Y.Z tag is required.');
    const [gitTag, annotations, release] = await Promise.all([
        client.json(`git/tags/${tag}`), client.json(`git/tag-annotations/${tag}`), client.json(`releases/tags/${tag}`),
    ]);
    return sourceAssets(tag, gitTag, annotations, release);
}
