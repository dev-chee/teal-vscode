import * as path from 'node:path';
import * as vscode from 'vscode';

/** 让宿主用例与激活入口回归共用同一份工具链测试上下文。 */
export function toolchainTestContext(root: string, subscriptions: vscode.Disposable[]): vscode.ExtensionContext {
    const stored = new Map<string, string>();
    const listeners = new Set<(event: vscode.SecretStorageChangeEvent) => unknown>();
    const context: Pick<vscode.ExtensionContext, 'globalStorageUri' | 'extensionUri' | 'subscriptions' | 'secrets'> = {
        globalStorageUri: vscode.Uri.file(path.join(root, 'storage')),
        extensionUri: vscode.Uri.file(root),
        subscriptions,
        secrets: {
            get: async key => stored.get(key),
            store: async (key, value) => { stored.set(key, value); for (const listener of listeners) listener({ key }); },
            delete: async key => { stored.delete(key); for (const listener of listeners) listener({ key }); },
            onDidChange: listener => {
                listeners.add(listener);
                return { dispose: () => { listeners.delete(listener); } };
            },
        },
    };
    return context as vscode.ExtensionContext;
}
