import { isLanguageCli } from './toolchain';

/** 配置值在调用工具前校验，并复制数组，避免后续修改影响本次调用。 */
export function stringArray(value: unknown, name: string): string[] {
    if (!Array.isArray(value) || value.some((item: unknown) => typeof item !== 'string')) {
        throw new Error(`${name} must be an array of strings.`);
    }
    return [...value] as string[];
}

export function runArguments(program: string, options: unknown, args: unknown, cli?: string): string[] {
    const flags = stringArray(options, 'teal.run.options');
    const programArgs = stringArray(args, 'teal.run.args');
    if (flags.includes('--')) throw new Error('Use teal.run.args for program arguments; teal.run.options must not contain --.');
    if (cli && isLanguageCli(cli) && flags.some(flag => flag === '--permission-file' || flag.startsWith('--permission-file='))) {
        throw new Error('The tealc toolchain does not support --permission-file. Remove it for ordinary programs or run with the embedding host that owns permissions.');
    }
    return ['run', ...flags, program, '--', ...programArgs];
}
