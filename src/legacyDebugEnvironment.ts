/** Preserve every DAP field except the missing legacy debuggee package path. */
export function legacyTerminalPackagePath<T extends object>(message: T, packagePath: string): T {
    const request = message as Record<string, unknown>;
    if (request.type !== 'request' || request.command !== 'runInTerminal') return message;
    const args = request.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return message;
    const fields = args as Record<string, unknown>;
    const env = fields.env;
    if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env))) return message;
    if (env && Object.hasOwn(env, 'TEAL_PACKAGE_PATHS')) return message;
    return { ...message, arguments: { ...fields, env: { ...env, TEAL_PACKAGE_PATHS: packagePath } } };
}
