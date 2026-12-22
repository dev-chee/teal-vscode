const { downloadVerifiedAsset, maxAssetBytes } = require('./toolchainTransferCore.cjs');
const distribution = require('./toolchain-targets.json');
const sourceRepository = 'teal-si/teal-lang';
const apiOrigin = 'https://api.cnb.cool';
const cnbTargets = Object.freeze(Object.keys(distribution.targets).filter(target => !['linux-armhf', 'darwin-x64'].includes(target)));
const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const id = /^[a-zA-Z0-9_.-]{1,128}$/;
const version = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)';
const stableVersion = new RegExp(`^${version}$`);
const stableTag = new RegExp(`^toolchain-v${version}$`);
/** 始终固定到 CNB API，转发到对象存储时不携带仓库凭据。 */
function sourceClient(token, fetcher = globalThis.fetch, signal) {
    const endpoint = (tail) => `${apiOrigin}/${sourceRepository}/-/${tail}`;
    const headers = token?.trim() ? { Authorization: `Bearer ${token.trim()}`, Accept: 'application/json' } : { Accept: 'application/json' };
    async function json(route) {
        const timeout = globalThis.AbortSignal.timeout(30_000);
        const result = await fetcher(endpoint(route), { headers, redirect: 'error',
            signal: signal ? globalThis.AbortSignal.any([signal, timeout]) : timeout });
        if (result.status === 401 || result.status === 403) {
            throw new Error('CNB Toolchain Release requires a read token. Run Teal: 配置 CNB 工具链访问令牌.');
        }
        if (!result.ok) throw new Error(`CNB source query failed: HTTP ${result.status} (${route.split('/')[0]}).`);
        return result.json();
    }
    async function download(tag, asset, destination) {
        return downloadVerifiedAsset({
            name: asset.name, digest: asset.sha256, size: asset.size,
            browser_download_url: endpoint(`releases/download/${tag}/${encodeURIComponent(asset.name)}`),
        }, destination, { signal, fetcher: async (input, options) => {
            let url = new globalThis.URL(input);
            let authorized = true;
            for (let attempt = 0; attempt < 6; attempt++) {
                const response = await fetcher(url, { ...options, headers: authorized ? headers : {}, redirect: 'manual' });
                if (![301, 302, 303, 307, 308].includes(response.status)) return response;
                const location = response.headers.get('location');
                await response.body?.cancel();
                const next = location ? new globalThis.URL(location, url) : undefined;
                if (!next || next.protocol !== 'https:' || next.username || next.password) break;
                authorized &&= next.origin === apiOrigin;
                url = next;
            }
            throw new Error('Invalid CNB download redirect.');
        } });
    }
    return { json, download };
}

function sourceAssets(tag, gitTag, annotations, release) {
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

async function resolveSource(client, selector = 'latest') {
    const latest = selector === 'latest' ? await client.json('releases/latest') : undefined;
    const tag = selector === 'latest' ? latest?.tag_name : selector;
    if (!stableTag.test(tag ?? '')) throw new Error('CNB has no stable toolchain-vX.Y.Z Release for the requested selection.');
    const [gitTag, annotations, release] = await Promise.all([
        client.json(`git/tags/${tag}`), client.json(`git/tag-annotations/${tag}`), latest ?? client.json(`releases/tags/${tag}`),
    ]);
    return sourceAssets(tag, gitTag, annotations, release);
}

module.exports = { sourceRepository, apiOrigin, cnbTargets, sha, digest, stableVersion, stableTag, sourceClient, sourceAssets, resolveSource };
