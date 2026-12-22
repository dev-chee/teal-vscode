import { createMessageConnection, ResponseError, type MessageConnection, type CancellationToken } from 'vscode-languageclient/node';
import { launchLanguageServer } from './languageServerProcess';

type Worker = { process: ReturnType<typeof launchLanguageServer>; connection?: MessageConnection };

/** A lazy, bounded formatting lane independent of semantic LSP requests. */
export class FormatterWorker {
    private worker?: Worker;
    private busy = false;
    private disposed = false;
    private unavailable = false;
    private idle?: NodeJS.Timeout;
    private closing?: Promise<void>;

    constructor(private readonly command: string, private readonly cwd: string,
        private readonly env: NodeJS.ProcessEnv | undefined, private readonly log: (message: string) => void) {}

    async format(path: string, version: number, text: string, token: CancellationToken): Promise<string | undefined> {
        if (this.disposed || this.unavailable || this.busy || this.closing || token.isCancellationRequested) return undefined;
        if (Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) return undefined;
        const params = { path, version, text };
        if (Buffer.byteLength(JSON.stringify(params)) > 16 * 1024 * 1024 - 1024) return undefined;
        this.busy = true;
        clearTimeout(this.idle);
        let timeout: NodeJS.Timeout | undefined;
        try {
            const worker = this.worker ??= { process: launchLanguageServer(this.command, this.cwd, this.env, this.log, ['fmt', '--editor-stdio'], 'FMT') };
            const child = await worker.process.ready;
            if (this.disposed || this.worker !== worker || token.isCancellationRequested) return undefined;
            if (!worker.connection) {
                child.stdin.on('error', error => this.log('[FMT] ' + String(error)));
                child.stderr.on('data', data => this.log('[FMT] ' + String(data)));
                const connection = createMessageConnection(child.stdout, child.stdin);
                connection.listen();
                worker.connection = connection;
            }
            const result = await Promise.race([
                worker.connection.sendRequest<{ version: number; formatted: string | null }>('teal/format', params, token),
                new Promise<never>((_, reject) => {
                    timeout = setTimeout(() => reject(new Error('Formatter worker timed out')), 10000);
                    timeout.unref();
                }),
            ]);
            if (this.disposed || token.isCancellationRequested) return undefined;
            if (!result || result.version !== version || (result.formatted !== null && typeof result.formatted !== 'string')) {
                throw new Error('Invalid formatter worker response');
            }
            return result.formatted ?? text;
        } catch (error) {
            if (!this.disposed && !(error instanceof ResponseError && (error.code === -32602 || error.code === -32603))) {
                this.unavailable = true;
                this.log('[FMT] Falling back to CLI: ' + String(error));
                void this.close(false).catch(error => this.log('[FMT] ' + String(error)));
            }
            return undefined;
        } finally {
            clearTimeout(timeout);
            this.busy = false;
            if (this.worker && !this.disposed && !this.closing) {
                this.idle = setTimeout(() => { void this.close(true).catch(error => this.log('[FMT] ' + String(error))); }, 60000);
                this.idle.unref();
            }
        }
    }

    private close(graceful: boolean): Promise<void> {
        clearTimeout(this.idle);
        if (this.closing) return this.closing;
        const worker = this.worker;
        this.worker = undefined;
        if (!worker) return Promise.resolve();
        const operation = (async () => {
            worker.connection?.dispose();
            const child = await worker.process.ready.catch(() => undefined);
            child?.stdin.end();
            await worker.process.stop(graceful);
        })();
        this.closing = operation;
        const complete = () => { if (this.closing === operation) this.closing = undefined; };
        void operation.then(complete, complete);
        return operation;
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        await this.close(true);
    }
}
