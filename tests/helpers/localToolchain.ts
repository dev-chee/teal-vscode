import { chmod, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { executableName } from '../../src/platform';
import { toolNames } from '../../src/toolchain';

/** 本地工具链夹具使用同目录的四个可执行文件。 */
export async function writeLocalToolchain(directory: string): Promise<void> {
    await Promise.all(toolNames.map(async name => {
        const file = path.join(directory, executableName(name));
        await writeFile(file, 'fixture executable, never executed');
        await chmod(file, 0o755);
    }));
}
