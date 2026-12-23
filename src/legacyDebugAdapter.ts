import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as vscode from 'vscode';
import { StreamMessageReader, StreamMessageWriter, type Message } from 'vscode-languageclient/node';
import { legacyTerminalPackagePath } from './legacyDebugEnvironment';

/**
 * 0.7.0 的独立 DAP 只把命令传给 runInTerminal，不传递包路径。
 * 通过 VS Code 官方内联适配器逐条转发，且仅补充这一缺失环境变量。
 * 新版 tealc 原生转发该字段，不经过此兼容桥；attach 也不经过此桥。
 */
export class LegacyDebugAdapter implements vscode.DebugAdapter {
    private readonly events = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
    readonly onDidSendMessage = this.events.event;
    private readonly child: ChildProcessWithoutNullStreams;
    private readonly reader: StreamMessageReader;
    private readonly writer: StreamMessageWriter;
    private readonly pending = new Map<number, string>();
    private closed = false;
    private disposed = false;
    private stopping = false;
    private terminated = false;
    private cleanExit = false;
    private lastSeq = 0;
    private killTimer?: NodeJS.Timeout;

    constructor(command: string, args: readonly string[], cwd: string, packagePath: string,
        private readonly log: (message: string) => void) {
        this.child = spawn(command, args, {
            cwd, windowsHide: true, env: { ...process.env, TEAL_PACKAGE_PATHS: packagePath },
        });
        this.reader = new StreamMessageReader(this.child.stdout);
        this.writer = new StreamMessageWriter(this.child.stdin);
        this.child.stderr.on('data', (data: Buffer) => this.log('[DAP] ' + String(data)));
        this.child.on('error', error => this.fail(error.message));
        this.child.stdin.on('error', error => this.fail(error.message));
        this.child.once('close', (code, signal) => {
            clearTimeout(this.killTimer);
            this.fail(`Legacy debug adapter exited (${code ?? signal ?? 'unknown'}).`, code === 0 && this.terminated);
        });
        this.reader.onError(error => this.fail(error.message));
        this.writer.onError(([error]) => this.fail(error.message));
        this.reader.listen(message => {
            if (this.closed || this.disposed) return;
            const frame = message as unknown as Record<string, unknown>;
            if (typeof frame.seq === 'number') this.lastSeq = Math.max(this.lastSeq, frame.seq);
            if (frame.type === 'response' && typeof frame.request_seq === 'number') this.pending.delete(frame.request_seq);
            if (frame.type === 'event' && frame.event === 'terminated') this.terminated = true;
            this.events.fire(legacyTerminalPackagePath(frame, packagePath));
        });
    }

    handleMessage(message: vscode.DebugProtocolMessage): void {
        if (this.disposed) return;
        const frame = message as Record<string, unknown>;
        if (this.closed) {
            if (this.cleanExit && frame.type === 'request' && frame.command === 'disconnect' && typeof frame.seq === 'number') {
                this.events.fire({ type: 'response', seq: ++this.lastSeq, request_seq: frame.seq, command: 'disconnect', success: true });
            }
            return;
        }
        if (frame.type === 'request' && typeof frame.seq === 'number' && typeof frame.command === 'string') {
            this.pending.set(frame.seq, frame.command);
        }
        void this.writer.write(message as Message).catch(error => this.fail(String(error)));
    }

    /** 报告本进程未完成的请求，不记录含调试鉴权令牌的原始协议帧。 */
    private fail(message: string, cleanExit = false): void {
        if (this.closed || this.disposed) return;
        this.closed = true;
        this.cleanExit = cleanExit;
        for (const [request_seq, command] of this.pending) {
            // 正常 terminated 后旧适配器可能在客户端 disconnect 到达前已退出。
            if (cleanExit && command === 'disconnect') {
                this.events.fire({ type: 'response', seq: ++this.lastSeq, request_seq, command, success: true });
            } else {
                this.log('[DAP] ' + message);
                this.events.fire({ type: 'response', seq: ++this.lastSeq, request_seq, command, success: false, message });
            }
        }
        if (!this.terminated && !this.pending.size) this.log('[DAP] ' + message);
        this.pending.clear();
        if (!this.terminated) this.events.fire({ type: 'event', seq: ++this.lastSeq, event: 'terminated' });
        this.stop();
    }

    private stop(): void {
        if (this.stopping) return;
        this.stopping = true;
        this.reader.dispose();
        this.writer.dispose();
        this.child.stdin.end();
        if (this.child.pid !== undefined && this.child.exitCode === null && this.child.signalCode === null && !this.killTimer) {
            this.killTimer = setTimeout(() => {
                if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
            }, 1000);
            this.killTimer.unref();
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.pending.clear();
        this.stop();
        this.events.dispose();
    }
}
