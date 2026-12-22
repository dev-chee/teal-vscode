import { stat } from 'node:fs/promises';
import * as path from 'node:path';

/** 只将所选发行目录内的标准源码包交给本次进程，不修改全局环境。 */
export async function packagePathOverrides(
    source: string, environment: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string> | undefined> {
    // 用户显式选择的源码路径优先，包括空值。
    if (environment.TEAL_PACKAGE_PATHS !== undefined) return undefined;
    const packages = path.join(path.dirname(source), 'runtime', 'packages');
    if ((await stat(packages).catch(() => undefined))?.isDirectory()) return { TEAL_PACKAGE_PATHS: packages };
    return undefined;
}
