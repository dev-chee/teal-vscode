import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { isLocalTealDocument } from './documents';
import { toolInvocation, isSupported } from './environment';
import type { ToolInvocation } from './toolchain';
import { whitespaceEdits } from './formattingEdits';

/** 向当前工作区的格式化器发送内存正文，仅应用仍对应当前版本的完整编辑。 */
export type PersistentFormatter = (document: vscode.TextDocument, invocation: ToolInvocation, token: vscode.CancellationToken) => Promise<string | undefined>;

export async function provideFormattingEdits(document: vscode.TextDocument, token: vscode.CancellationToken, persistent?: PersistentFormatter): Promise<vscode.TextEdit[]> {
    if (!isSupported() || !vscode.workspace.isTrusted || !isLocalTealDocument(document) || token.isCancellationRequested) return [];
    const version = document.version;
    const source = document.getText();
    const metadata = await stat(document.uri.fsPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
    });
    if (metadata && (metadata.mode & 0o222) === 0) return [];
    const invocation = await toolInvocation('teal-fmt', document.uri);
    const { command, args } = invocation;
    if (document.isClosed || document.version !== version || token.isCancellationRequested) return [];

    const cancellation = new AbortController();
    const subscription = token.onCancellationRequested(() => cancellation.abort());
    try {
        const persistentResult = await persistent?.(document, invocation, token);
        if (document.isClosed || document.version !== version || token.isCancellationRequested) return [];
        const formatted = persistentResult ?? await new Promise<string>((resolve, reject) => {
            const file = document.uri.fsPath;
            const cwd = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? path.dirname(file);
            const child = execFile(command, [...args, '--stdin-filepath', file], {
                cwd, windowsHide: true, encoding: 'utf8',
                maxBuffer: 32 * 1024 * 1024, signal: cancellation.signal,
            }, (error, stdout) => error ? reject(error) : resolve(stdout));
            // CLI 可在读取配置失败时先退出；处理退出状态，同时消费关闭的管道错误。
            child.stdin?.on('error', () => undefined);
            child.stdin?.end(source, 'utf8');
        });
        if (document.isClosed || document.version !== version || token.isCancellationRequested || formatted === source) return [];
        // 小文件保持原有单编辑快速路径；大文件尝试线性空白差分。
        const edits = source.length >= 4096 ? whitespaceEdits(source, formatted) : undefined;
        if (edits) return edits.map(edit => vscode.TextEdit.replace(
            new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.end)), edit.newText));
        return [vscode.TextEdit.replace(new vscode.Range(document.positionAt(0), document.positionAt(source.length)), formatted)];
    } catch (error) {
        if (token.isCancellationRequested) return [];
        throw error;
    } finally {
        subscription.dispose();
    }
}
