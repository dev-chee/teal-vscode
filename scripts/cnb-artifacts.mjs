import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { apiOrigin, extensionRepository, sha } from './cnb-source.mjs';

const assetLimit = 512 * 1024 * 1024;
function signedUrl(value) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid CNB signed asset URL.');
    return url;
}

/** 保留七包及回执作为构建提交附件。以构建 ID 命名，不覆盖已冻存的不同内容。 */
export async function retainPackages({ file, name, head, token, fetcher = globalThis.fetch }) {
    if (!sha.test(head) || !/^[a-zA-Z0-9_.-]+\.tar\.gz$/.test(name) || !token?.trim()) throw new Error('Missing CNB commit attachment identity or token.');
    const metadata = await stat(file);
    const size = metadata.size;
    if (!metadata.isFile() || size <= 0 || size > assetLimit) throw new Error('Invalid CNB VSIX archive length.');
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    const expected = hash.digest('hex');
    const authorization = `Bearer ${token.trim()}`;
    const base = `${apiOrigin}/${extensionRepository}/-/`;
    const assetRoute = `git/commit-assets/${head}`;
    async function lookup() {
        const response = await fetcher(base + assetRoute, { headers: { Authorization: authorization }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
        if (response.status === 404) return undefined;
        if (!response.ok) throw new Error(`CNB attachment lookup failed: HTTP ${response.status}.`);
        const rows = await response.json();
        if (rows === null) return undefined;
        if (!Array.isArray(rows)) throw new Error('Invalid CNB commit attachments.');
        const matches = rows.filter(row => row.name === name);
        if (matches.length > 1) throw new Error('Duplicate CNB commit attachment.');
        return matches[0];
    }
    async function requireSame(row) {
        if (row?.size_in_byte !== size) throw new Error('CNB attachment is missing or has a different size.');
        if (String(row.hash_algo).toLowerCase() === 'sha256') {
            if (row.hash_value?.toLowerCase() !== expected) throw new Error('CNB attachment digest conflicts with verified packages.');
            return;
        }
        const signal = AbortSignal.timeout(300_000);
        let response = await fetcher(base + `commit-assets/download/${head}/${encodeURIComponent(name)}`,
            { headers: { Authorization: authorization }, redirect: 'manual', signal });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const url = signedUrl(response.headers.get('location'));
            await response.body?.cancel();
            response = await fetcher(url, { redirect: 'error', signal });
        }
        if (!response.ok || !response.body) throw new Error('CNB attachment could not be read back.');
        let actualSize = 0;
        const actual = createHash('sha256');
        for await (const bytes of response.body) {
            actualSize += bytes.length;
            if (actualSize > size) throw new Error('CNB archive exceeds the verified size.');
            actual.update(bytes);
        }
        if (actualSize !== size || actual.digest('hex') !== expected) throw new Error('CNB attachment bytes differ.');
    }
    const existing = await lookup();
    if (existing) {
        await requireSame(existing);
        return expected;
    }
    const request = await fetcher(base + assetRoute + '/asset-upload-url', {
        method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset_name: name, size, ttl: 30 }), redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!request.ok) throw new Error(`CNB attachment upload reservation failed: HTTP ${request.status}.`);
    const ticket = await request.json();
    const upload = signedUrl(ticket.upload_url);
    const verify = signedUrl(ticket.verify_url);
    try {
        const transfer = await fetcher(upload, { method: 'PUT', body: createReadStream(file), duplex: 'half',
            headers: { 'Content-Length': String(size), 'Content-Type': 'application/octet-stream' },
            redirect: 'error', signal: AbortSignal.timeout(300_000) });
        if (!transfer.ok) throw new Error('Upload rejected.');
        const confirmation = await fetcher(verify, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
            headers: { Accept: 'application/vnd.cnb.api+json', ...(verify.origin === apiOrigin ? { Authorization: authorization } : {}) } });
        if (!confirmation.ok) throw new Error('Confirmation rejected.');
    } catch {
        // 响应丢失时只回读，不把预签名地址或凭据写入日志。
    }
    await requireSame(await lookup());
    return expected;
}
