import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { isLanguageCli } from '../../src/toolchain';

/** 0.7.0 is the standalone-language predecessor of multicall: four executables,
 * but ordinary-language CLI semantics. Desktop-host tools retain their separate contract. */
export async function ordinaryLanguageCli(cli: string): Promise<boolean> {
    if (isLanguageCli(cli)) return true;
    const metadata = await readFile(path.join(path.dirname(cli), 'toolchain.json'), 'utf8')
        .then(value => JSON.parse(value), () => undefined);
    return metadata?.buildVersion === '0.7.0'
        && metadata.version === 2 && Number.isInteger(metadata.nativeProgram)
        && Number.isInteger(metadata.nativeModuleIr);
}
