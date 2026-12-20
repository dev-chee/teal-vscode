import { access, lstat, stat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { executableName } from './platform';
import * as path from 'node:path';
import { MULTICALL_LAYOUT, readExecutableLayout } from './toolchainLayout.cjs';

/** 键表示工具角色；CLI 文件名优先 tealc，旧版仍为 teal。 */
export const toolNames = ['teal', 'teal-fmt', 'teal-lsp', 'teal-dap'] as const;
export type ToolName = typeof toolNames[number];
const multicallModes = { 'teal-fmt': 'fmt', 'teal-lsp': 'lsp', 'teal-dap': 'dap' } as const;

export function isLanguageCli(file: string): boolean {
    return path.basename(file) === executableName('tealc');
}

export interface Toolchain {
    directory: string;
    tools: Partial<Record<ToolName, string>>;
    layout?: typeof MULTICALL_LAYOUT;
}

export async function inspectToolchain(directory: string): Promise<Toolchain | undefined> {
    const canonical = await realpath(directory).catch(() => undefined);
    if (!canonical || !(await stat(canonical).catch(() => undefined))?.isDirectory()) return undefined;
    const layout = await readExecutableLayout(canonical);
    const tools: Toolchain['tools'] = {};
    const roles: readonly ToolName[] = layout === MULTICALL_LAYOUT ? ['teal'] : toolNames;
    await Promise.all(roles.map(async name => {
        const stems = name !== 'teal' ? [name] : layout === MULTICALL_LAYOUT ? ['tealc'] : ['tealc', name];
        for (const stem of stems) {
            const executable = path.join(canonical, executableName(stem));
            try {
                const info = await (layout === MULTICALL_LAYOUT ? lstat(executable) : stat(executable));
                if (!info.isFile() || (layout === MULTICALL_LAYOUT && !info.size)) continue;
                if (process.platform !== 'win32') await access(executable, constants.X_OK);
                tools[name] = executable;
                break;
            } catch { /* 缺少任一工具时此目录不是可用工具链。 */ }
        }
    }));
    return { directory: canonical, tools, layout };
}

export function isCompleteToolchain(toolchain: Toolchain | undefined): toolchain is Toolchain {
    return toolchain !== undefined && (toolchain.layout === MULTICALL_LAYOUT
        ? toolchain.tools.teal !== undefined : toolNames.every(name => toolchain.tools[name] !== undefined));
}

/** 模式与 CLI 从同一份目录选择取得；不通过薄壳、再次搜索 PATH 或读取运行资源环境变量。 */
export function toolchainInvocation(toolchain: Toolchain, role: ToolName): ToolInvocation {
    const cli = toolchain.tools.teal;
    const multicall = toolchain.layout === MULTICALL_LAYOUT;
    const command = multicall ? cli : toolchain.tools[role];
    if (!command || !cli) throw new Error(`Incomplete Teal toolchain at ${toolchain.directory}.`);
    const args = multicall && role !== 'teal' ? [multicallModes[role]] : [];
    return { command, args, cli };
}

export interface ToolInvocation {
    command: string;
    args: string[];
    cli: string;
}

/** 显式目录优先；PATH 中选择一个含有全部工具的目录，不跨目录拼接。 */
export async function resolveToolchain(configuredPath: string, searchPath = process.env.PATH ?? ''): Promise<Toolchain> {
    if (configuredPath.trim()) {
        if (!path.isAbsolute(configuredPath)) throw new Error('teal.toolchain.path must be an absolute directory.');
        const result = await inspectToolchain(configuredPath);
        if (!result) throw new Error(`Toolchain directory does not exist or cannot be read: ${configuredPath}`);
        if (!isCompleteToolchain(result)) throw new Error(`Toolchain directory does not contain all four Teal executables or a marked multicall tealc: ${configuredPath}`);
        return result;
    }
    for (const value of searchPath.split(path.delimiter)) {
        const directory = value.trim().replace(/^"(.*)"$/, '$1');
        // 空或相对 PATH 项会依赖工作目录，不用于自动启动进程。
        if (!path.isAbsolute(directory)) continue;
        const candidate = await inspectToolchain(directory).catch(() => undefined);
        if (!candidate) continue;
        if (isCompleteToolchain(candidate)) return candidate;
    }
    throw new Error('No Teal toolchain found. Set teal.toolchain.path to a complete Teal toolchain directory.');
}

/** Resolve explicit configuration first, then PATH, then verified fallback directories in order. */
export async function resolveToolchainWithFallbacks(
    configuredPath: string,
    fallbackPaths: readonly (string | undefined)[],
    searchPath = process.env.PATH ?? '',
): Promise<Toolchain> {
    if (configuredPath.trim()) return resolveToolchain(configuredPath, searchPath);

    let pathToolchain: Toolchain | undefined;
    try { pathToolchain = await resolveToolchain('', searchPath); } catch { /* try managed installation below */ }
    if (isCompleteToolchain(pathToolchain)) return pathToolchain;

    for (const directory of fallbackPaths) {
        if (!directory) continue;
        try {
            const fallback = await resolveToolchain(directory, '');
            if (isCompleteToolchain(fallback)) return fallback;
        } catch { /* Try the next verified fallback directory. */ }
    }
    throw new Error('No Teal toolchain found. Run Teal: Install Toolchain or set teal.toolchain.path to a complete Teal toolchain directory.');
}

/** 保留托管工具链调用面；新的回退来源由 resolveToolchainWithFallbacks 按顺序处理。 */
export async function resolveToolchainWithManaged(configuredPath: string, managedPath?: string, searchPath = process.env.PATH ?? ''): Promise<Toolchain> {
    return resolveToolchainWithFallbacks(configuredPath, [managedPath], searchPath);
}
