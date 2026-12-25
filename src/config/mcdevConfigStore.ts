import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import * as vscode from 'vscode';
import { McdevConfig } from '../types';
import {
    McdevCompatIssue,
    inspectMcdevJsonCompatibility
} from './mcdevCompatibility';
import {
    buildUpdatedProjectMcdevJsonText,
    reconcileProjectMcdevJsonOnDisk,
    stripFingerprintWrapperOrField
} from './versionFingerprint';

export interface McdevConfigSnapshot {
    readonly exists: boolean;
    readonly config: McdevConfig;
    readonly hasSyntaxError?: boolean;
    readonly issues?: readonly McdevCompatIssue[];
    readonly cleanedLegacy?: boolean;
}

export type McdevConfigWriteResult = 'written' | 'deleted' | 'noop';

export class McdevConfigStore implements vscode.Disposable {
    private readonly cache = new Map<string, Promise<McdevConfigSnapshot>>();
    private readonly selfWriteCounts = new Map<string, number>();
    private readonly selfWriteExpiryTimers = new Map<string, NodeJS.Timeout>();
    private readonly lastNotifiedIssueSignature = new Map<string, string>();
    private readonly changeEmitter = new vscode.EventEmitter<string>();
    private readonly watcher: vscode.FileSystemWatcher;
    private disposed = false;

    constructor() {
        this.watcher = vscode.workspace.createFileSystemWatcher('**/.mcdev.json');
        this.watcher.onDidChange(uri => this.handleFileEvent(uri));
        this.watcher.onDidCreate(uri => this.handleFileEvent(uri));
        this.watcher.onDidDelete(uri => this.handleFileEvent(uri));
    }

    public readonly onDidChange = this.changeEmitter.event;

    public getSnapshot(workspacePath: string): Promise<McdevConfigSnapshot> {
        this.assertNotDisposed();
        const key = workspaceKey(workspacePath);
        const cached = this.cache.get(key);
        if (cached) {
            return cached;
        }

        const pending = this.readSnapshot(workspacePath).catch(error => {
            this.cache.delete(key);
            throw error;
        });
        this.cache.set(key, pending);
        return pending;
    }

    public reloadSnapshot(workspacePath: string): Promise<McdevConfigSnapshot> {
        this.assertNotDisposed();
        this.cache.delete(workspaceKey(workspacePath));
        return this.getSnapshot(workspacePath);
    }

    public async isGameDebuggerEnabled(workspacePath: string): Promise<boolean> {
        const snapshot = await this.getSnapshot(workspacePath);
        return isGameDebuggerEnabled(snapshot.config);
    }

    public async isCloseLogOnExitEnabled(workspacePath: string): Promise<boolean> {
        const snapshot = await this.getSnapshot(workspacePath);
        return isCloseLogOnExitEnabled(snapshot.config);
    }

    public async write(workspacePath: string, content: string): Promise<McdevConfigWriteResult> {
        this.assertNotDisposed();
        const existing = await this.getSnapshot(workspacePath);

        const incomingReport = inspectMcdevJsonCompatibility(content, workspacePath);
        if (incomingReport.hasSyntaxError) {
            throw new Error(incomingReport.issues[0]?.message || '待保存的 .mcdev.json 格式无效');
        }
        const businessConfig = stripFingerprintWrapperOrField(
            incomingReport.config as Record<string, unknown>
        );
        const isEmpty = Object.keys(businessConfig).length === 0;
        const key = workspaceKey(workspacePath);
        const configUri = configUriFor(workspacePath);
        const configFsPath = configUri.fsPath;

        let existingRawText = '';
        let filePhysicallyExists = false;
        try {
            existingRawText = await fs.promises.readFile(configFsPath, 'utf8');
            filePhysicallyExists = true;
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                throw err;
            }
        }

        if (!isEmpty && existing.exists && isDeepStrictEqual(existing.config, businessConfig)) {
            return 'noop';
        }

        const updated = buildUpdatedProjectMcdevJsonText(existingRawText, businessConfig);

        if (updated.shouldDeleteFile) {
            if (!filePhysicallyExists) {
                this.lastNotifiedIssueSignature.delete(key);
                this.cache.set(key, Promise.resolve({ exists: false, config: {}, hasSyntaxError: false, issues: [] }));
                return 'noop';
            }
            this.markSelfWrite(key);
            try {
                let deleted = false;
                try {
                    await vscode.workspace.fs.delete(configUri, { useTrash: false });
                    deleted = true;
                } catch (error) {
                    if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) {
                        throw error;
                    }
                    this.clearSelfWrite(key);
                }

                this.lastNotifiedIssueSignature.delete(key);
                this.cache.set(key, Promise.resolve({ exists: false, config: {}, hasSyntaxError: false, issues: [] }));
                this.changeEmitter.fire(workspacePath);
                return deleted ? 'deleted' : 'noop';
            } catch (error) {
                this.clearSelfWrite(key);
                this.cache.delete(key);
                throw error;
            }
        }

        if (filePhysicallyExists && updated.text === existingRawText) {
            return 'noop';
        }

        this.markSelfWrite(key);
        try {
            await vscode.workspace.fs.writeFile(configUri, Buffer.from(updated.text, 'utf8'));
            const nextSnapshot: McdevConfigSnapshot = isEmpty
                ? { exists: false, config: {}, hasSyntaxError: false, issues: [] }
                : {
                      exists: true,
                      config: businessConfig as McdevConfig,
                      hasSyntaxError: false,
                      issues: incomingReport.issues,
                  };
            this.cache.set(key, Promise.resolve(nextSnapshot));
            if (isEmpty) {
                this.lastNotifiedIssueSignature.delete(key);
            } else {
                this.notifyCompatibilityIssues(workspacePath, incomingReport.issues);
            }
            this.changeEmitter.fire(workspacePath);
            return isEmpty ? (existing.exists ? 'deleted' : 'noop') : 'written';
        } catch (error) {
            this.clearSelfWrite(key);
            this.cache.delete(key);
            throw error;
        }
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.watcher.dispose();
        this.changeEmitter.dispose();
        for (const timer of this.selfWriteExpiryTimers.values()) {
            clearTimeout(timer);
        }
        this.cache.clear();
        this.selfWriteCounts.clear();
        this.selfWriteExpiryTimers.clear();
    }

    private markSelfWrite(key: string): void {
        const previousExpiry = this.selfWriteExpiryTimers.get(key);
        if (previousExpiry) {
            clearTimeout(previousExpiry);
        }
        this.selfWriteCounts.set(key, (this.selfWriteCounts.get(key) ?? 0) + 1);
        const timer = setTimeout(() => {
            this.selfWriteCounts.delete(key);
            this.selfWriteExpiryTimers.delete(key);
        }, 1_200);
        timer.unref?.();
        this.selfWriteExpiryTimers.set(key, timer);
    }

    private clearSelfWrite(key: string): void {
        const cur = this.selfWriteCounts.get(key) ?? 0;
        if (cur <= 1) {
            this.selfWriteCounts.delete(key);
            const timer = this.selfWriteExpiryTimers.get(key);
            if (timer) {
                clearTimeout(timer);
                this.selfWriteExpiryTimers.delete(key);
            }
        } else {
            this.selfWriteCounts.set(key, cur - 1);
        }
    }

    private async readSnapshot(workspacePath: string): Promise<McdevConfigSnapshot> {
        const key = workspaceKey(workspacePath);
        this.markSelfWrite(key);
        let reconciled;
        try {
            reconciled = await reconcileProjectMcdevJsonOnDisk(workspacePath);
        } catch (err) {
            this.clearSelfWrite(key);
            throw err;
        }
        if (reconciled.action === 'none' || reconciled.action === 'current') {
            this.clearSelfWrite(key);
        }

        if (reconciled.action === 'cleaned_legacy' && !reconciled.configExists) {
            this.lastNotifiedIssueSignature.delete(key);
            if (reconciled.anomalyReason) {
                void vscode.window.showInformationMessage(
                    '[MCDevBench] 已识别并清理工作区内的旧版 .mcdev.json 数据，保存项目配置时将自动使用全新版本指纹格式。'
                );
            }
            return {
                exists: false,
                config: {},
                hasSyntaxError: false,
                issues: [],
                cleanedLegacy: true,
            };
        }

        if (!reconciled.configExists) {
            this.lastNotifiedIssueSignature.delete(key);
            return { exists: false, config: {}, hasSyntaxError: false, issues: [] };
        }

        const report = inspectMcdevJsonCompatibility(reconciled.rawText, workspacePath);
        this.notifyCompatibilityIssues(workspacePath, report.issues);
        return {
            exists: true,
            config: report.config,
            hasSyntaxError: report.hasSyntaxError,
            issues: report.issues,
            cleanedLegacy: reconciled.action === 'cleaned_legacy',
        };
    }

    private notifyCompatibilityIssues(workspacePath: string, issues: readonly McdevCompatIssue[]): void {
        const actionable = issues.filter(i => i.severity === 'error' || i.severity === 'warning');
        const key = workspaceKey(workspacePath);
        if (actionable.length === 0) {
            this.lastNotifiedIssueSignature.delete(key);
            return;
        }
        const signature = actionable.map(i => `${i.code}:${i.field || ''}:${i.line || 0}`).join('|');
        if (this.lastNotifiedIssueSignature.get(key) === signature) {
            return;
        }
        this.lastNotifiedIssueSignature.set(key, signature);

        const summary = actionable[0].message;
        const moreSuffix = actionable.length > 1 ? `（另有 ${actionable.length - 1} 项原生兼容问题）` : '';
        const openBtn = '打开 .mcdev.json';
        void vscode.window
            .showWarningMessage(`[MCDevBench] ${summary}${moreSuffix}`, openBtn)
            .then(picked => {
                if (picked === openBtn) {
                    void vscode.window.showTextDocument(configUriFor(workspacePath));
                }
            });
    }

    private handleFileEvent(uri: vscode.Uri): void {
        const workspacePath = workspacePathForConfigUri(uri);
        if (!workspacePath) {
            return;
        }
        const key = workspaceKey(workspacePath);
        if ((this.selfWriteCounts.get(key) ?? 0) > 0) {
            this.clearSelfWrite(key);
            return;
        }
        this.cache.delete(key);
        void this.getSnapshot(workspacePath)
            .then(() => {
                this.changeEmitter.fire(workspacePath);
            })
            .catch(() => {
                this.changeEmitter.fire(workspacePath);
            });
    }

    private assertNotDisposed(): void {
        if (this.disposed) {
            throw new Error('.mcdev.json configuration store has been disposed');
        }
    }
}

export function isGameDebuggerEnabled(config: McdevConfig): boolean {
    return config.mcdev_tools?.game_debugger?.enabled === true;
}

export function isCloseLogOnExitEnabled(config: McdevConfig): boolean {
    return config.mcdev_tools?.game_debugger?.close_log_on_exit === true;
}

function configUriFor(workspacePath: string): vscode.Uri {
    return vscode.Uri.file(path.join(workspacePath, '.mcdev.json'));
}

function workspacePathForConfigUri(uri: vscode.Uri): string | undefined {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        if (workspaceKey(folder.uri.fsPath) === workspaceKey(path.dirname(uri.fsPath))) {
            return folder.uri.fsPath;
        }
    }
    return undefined;
}

function workspaceKey(workspacePath: string): string {
    const normalized = path.normalize(workspacePath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
