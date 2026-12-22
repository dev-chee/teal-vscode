import { copyFile, mkdir, mkdtemp, rm, rmdir } from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { packagePathOverrides } from './toolchainRuntime';

let stagingDirectory: Promise<string> | undefined;
let sequence = 0;
const stagedExecutables = new Map<string, string | undefined>();

/**
 * Windows keeps a running executable open. Copy the actual selected server,
 * preserving the tealc executable name when passing it the lsp subcommand.
 */
export async function stageLanguageServerExecutable(source: string, platform: NodeJS.Platform = process.platform): Promise<string> {
    if (platform !== 'win32') return source;
    const pending = stagingDirectory ??= mkdtemp(path.join(tmpdir(), 'teal-vscode-lsp-'));
    const directory = await pending.catch((error: unknown) => {
        if (stagingDirectory === pending) stagingDirectory = undefined;
        throw error;
    });
    // Temporary-file cleanup may remove the directory between server runs.
    await mkdir(directory, { recursive: true });
    const index = sequence++;
    const dedicated = path.basename(source) === 'tealc.exe' ? path.join(directory, String(index)) : undefined;
    if (dedicated) await mkdir(dedicated);
    const staged = dedicated ? path.join(dedicated, 'tealc.exe') : path.join(directory, `${index}-teal-lsp.exe`);
    try {
        await copyFile(source, staged);
    } catch (error) {
        if (dedicated) await rmdir(dedicated).catch(() => undefined);
        throw error;
    }
    stagedExecutables.set(staged, dedicated);
    return staged;
}

/** Preserve a managed distribution's runtime resources after moving its executable. */
export async function languageServerEnvironment(
    source: string,
    platform: NodeJS.Platform = process.platform,
    environment: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv | undefined> {
    const packages = await packagePathOverrides(source, environment);
    const runtime = path.join(path.dirname(source), 'runtime');
    // Always retain the original runtime configuration root, even if
    // it does not exist at startup and is created while the LSP is running.
    const stagedRuntime = platform === 'win32' && environment.TEAL_RUNTIME_DIR === undefined;
    return packages || stagedRuntime ? { ...environment, ...packages, ...(stagedRuntime ? { TEAL_RUNTIME_DIR: runtime } : {}) } : undefined;
}

export async function releaseLanguageServerExecutable(file: string): Promise<void> {
    const dedicated = stagedExecutables.get(file);
    if (!stagedExecutables.delete(file)) return;
    await rm(file, { force: true }).catch(() => undefined);
    if (dedicated) await rmdir(dedicated).catch(() => undefined);
}

export async function disposeLanguageServerExecutables(): Promise<void> {
    const directoryPromise = stagingDirectory;
    stagingDirectory = undefined;
    const files = [...stagedExecutables.keys()];
    stagedExecutables.clear();
    await Promise.all(files.map((file) => rm(file, { force: true }).catch(() => undefined)));
    if (directoryPromise) {
        const directory = await directoryPromise.catch(() => undefined);
        if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
}
