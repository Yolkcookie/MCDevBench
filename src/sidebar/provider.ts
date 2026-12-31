import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as cp from 'child_process';
import { getNonce } from '../utils';
import { ensureMcdevDirectory } from '../utils/mcdevDirectory';
import {
    MCDEV_ROOT_SETTING_KEY,
    McdevConfigSnapshot,
    McdevConfigStore,
    McdevGlobalSettings,
    getGlobalSettings,
    isDebugKeybindingField,
    migrateLegacyProjectDebugKeybindings,
    setGlobalDebugKeybinding,
    setGlobalHideSystemLogs,
    setGlobalLogFilterEnabled
} from '../config';
import { McdkProcessManager, ParsedLogLine } from '../runtime';
import { GameViewportPanel } from '../viewport/gameViewportPanel';
import { NetherLinkManager, CrossPlatformRevealMode, decryptPairingUri, isNlkGamePhaseLive } from '../netherlink';
import { BuiltinEmulatorManager, EmulatorDevicePreset, EmulatorGpuMode } from '../emulator';
import { ApkTranslatorJitMode, ApkTranslatorManager } from '../translator';
import { McpDeployManager } from '../mcp/mcpDeployManager';
import { HostBridgeManager } from '../hostBridge';
import { PcDevpackUpdateManager } from '../update/pcDevpackUpdateManager';
import {
    getGameExecutablePaths,
    isGameExecutableDiscoverySupported
} from '../native/gameDiscovery';
import { countRunningModpcProcesses } from '../debugger/ptvsd/processDetector';

const GAME_COUNT_POLL_INTERVAL_MS = 2500;
const CODE_REVIEW_TIMEOUT_MS = 90_000;

export interface SidebarLaunchCallbacks {
    readonly onRunPcGame?: () => Promise<void>;
    readonly onLaunchGameDebugger?: () => Promise<void>;
    readonly onStartBreakpointDebug?: () => Promise<void>;
}

/**
 * 侧边栏 Webview 提供者，用于可视化编辑 .mcdev.json
 */
export class McDevToolsSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    private _view?: vscode.WebviewView;
    private _activeWebview?: vscode.Webview;
    private _configSubscription?: vscode.Disposable;
    private _workspaceFoldersSubscription?: vscode.Disposable;
    private _runtimeSubscriptions: vscode.Disposable[] = [];
    private _visibilitySubscription?: vscode.Disposable;
    private _reviewProcess?: cp.ChildProcess;
    private _messageSubscription?: vscode.Disposable;
    private _gameCountPollTimer?: NodeJS.Timeout;
    private _initialPollSetupTimer?: NodeJS.Timeout;
    private _quickRefreshTimers: NodeJS.Timeout[] = [];
    private _lastPostedGameCount?: number;
    private _gameCountRefreshInFlight = false;
    private _selfSaveDepth = 0;
    private _boundWorkspacePath?: string;
    private _lastGlobalSettings?: McdevGlobalSettings;
    private _launchCallbacks?: SidebarLaunchCallbacks;
    private _hostBridgeManager?: HostBridgeManager;
    private _emulatorManager?: BuiltinEmulatorManager;
    private _translatorManager?: ApkTranslatorManager;
    private _mcpDeployManager?: McpDeployManager;
    private _pcDevpackUpdateManager?: PcDevpackUpdateManager;
    
    constructor(
        private readonly _extensionUri: vscode.Uri,
        private readonly _configStore: McdevConfigStore,
        private readonly _processManager?: McdkProcessManager,
        private readonly _viewportPanel?: GameViewportPanel,
        private readonly _netherLinkManager?: NetherLinkManager,
        hostBridgeManager?: HostBridgeManager,
        emulatorManager?: BuiltinEmulatorManager,
        mcpDeployManager?: McpDeployManager,
        translatorManager?: ApkTranslatorManager,
        pcDevpackUpdateManager?: PcDevpackUpdateManager
    ) {
        this._hostBridgeManager = hostBridgeManager;
        this._emulatorManager = emulatorManager;
        this._mcpDeployManager = mcpDeployManager;
        this._translatorManager = translatorManager;
        this._pcDevpackUpdateManager = pcDevpackUpdateManager;
    }

    public setHostBridgeManager(manager: HostBridgeManager | undefined): void {
        this._hostBridgeManager = manager;
    }

    public setLaunchCallbacks(callbacks: SidebarLaunchCallbacks): void {
        this._launchCallbacks = callbacks;
    }

    public revealDeviceManagement(mode: CrossPlatformRevealMode = 'devices'): void {
        void vscode.commands.executeCommand('mcdev-tools.sidebar.focus').then(undefined, () => undefined);
        if (this._activeWebview) {
            void this._activeWebview.postMessage({
                type: 'revealDeviceManagement',
                mode,
            });
        }
    }

    public async handleRunCrossPlatform(): Promise<void> {
        const manager = this._netherLinkManager;
        if (!manager) {
            return;
        }
        try {
            const result = await manager.runCrossPlatformWithAutoBoot();
            if (!result.launched) {
                this.revealDeviceManagement(result.revealMode ?? 'devices');
                if (result.message) {
                    void vscode.window.showWarningMessage(result.message);
                }
            }
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`MCDevBench: ${text}`);
            if (this._activeWebview) {
                void this._activeWebview.postMessage({
                    type: 'netherlinkState',
                    snapshot: manager.getSnapshot(),
                });
            }
        }
    }

    public resolveWebviewView(
        webviewView: vscode.WebviewView, 
        _context: vscode.WebviewViewResolveContext, 
        _token: vscode.CancellationToken
    ): void {
        try {
            console.log('McDevToolsSidebarProvider.resolveWebviewView called');
            this._view = webviewView;
            const webview = webviewView.webview;
            this._activeWebview = webview;
            this._lastPostedGameCount = undefined;

            this.configureWebview(webview);

            webviewView.webview.html = this.getHtmlForWebview(webview);

            // 立即通知前端已注册
            try { 
                webview.postMessage({ type: 'providerRegistered' }); 
            } catch (e) { 
                console.error('postMessage(providerRegistered) failed', e); 
            }

            this.setupMessageHandler(webview);
            this.setupConfigSubscription(webview);
            this.setupRuntimeLogSubscriptions(webview);
            this.setupGameCountPolling(webviewView);

            this._workspaceFoldersSubscription?.dispose();
            this._workspaceFoldersSubscription = vscode.workspace.onDidChangeWorkspaceFolders(() => {
                if (!this._activeWebview) {
                    return;
                }
                this.configureWebview(this._activeWebview);
                this.setupConfigSubscription(this._activeWebview);
                void this.handleReady(this._activeWebview);
            });

            // Clean up watcher when view is disposed
            webviewView.onDidDispose(() => {
                this.dispose();
            });
        } catch (err) {
            console.error('resolveWebviewView top-level error', err);
        }
    }

    public async refreshRunningGameCount(force = false): Promise<void> {
        const webview = this._activeWebview;
        if (!webview || this._gameCountRefreshInFlight) {
            return;
        }
        this._gameCountRefreshInFlight = true;
        try {
            const count = await countRunningModpcProcesses(force);
            if (force || count !== this._lastPostedGameCount) {
                this._lastPostedGameCount = count;
                await webview.postMessage({ type: 'runningGameCount', count });
            }
        } catch {
            // 忽略瞬时进程查询失败
        } finally {
            this._gameCountRefreshInFlight = false;
        }
    }

    public scheduleGameCountRefresh(): void {
        this.clearQuickRefreshTimers();
        for (const delayMs of [800, 2000, 4000]) {
            const timer = setTimeout(() => {
                void this.refreshRunningGameCount(true);
            }, delayMs);
            timer.unref?.();
            this._quickRefreshTimers.push(timer);
        }
    }

    public dispose(): void {
        if (this._initialPollSetupTimer) {
            clearTimeout(this._initialPollSetupTimer);
            this._initialPollSetupTimer = undefined;
        }
        this._netherLinkManager?.setPollingActive('sidebar', false);
        this.stopGameCountTimer();
        this.clearQuickRefreshTimers();
        this._visibilitySubscription?.dispose();
        this._visibilitySubscription = undefined;
        this._activeWebview = undefined;
        this._messageSubscription?.dispose();
        this._messageSubscription = undefined;
        this._configSubscription?.dispose();
        this._configSubscription = undefined;
        this._workspaceFoldersSubscription?.dispose();
        this._workspaceFoldersSubscription = undefined;
        for (const sub of this._runtimeSubscriptions.splice(0)) {
            sub.dispose();
        }
        if (this._reviewProcess && !this._reviewProcess.killed) {
            this._reviewProcess.kill();
        }
        this._reviewProcess = undefined;
    }

    private setupGameCountPolling(webviewView: vscode.WebviewView): void {
        this._visibilitySubscription?.dispose();
        if (this._initialPollSetupTimer) {
            clearTimeout(this._initialPollSetupTimer);
            this._initialPollSetupTimer = undefined;
        }
        if (webviewView.visible) {
            // 延迟首轮原生进程快照与守护轮询，把 Webview 首帧 HTML/React 挂载与窗口启动渲染资源完全让给 UI
            this._initialPollSetupTimer = setTimeout(() => {
                this._initialPollSetupTimer = undefined;
                if (this._view?.visible) {
                    void this.refreshRunningGameCount(true);
                    this.startGameCountTimer();
                    this._netherLinkManager?.setPollingActive('sidebar', true);
                }
            }, 450);
            this._initialPollSetupTimer.unref?.();
        }
        this._visibilitySubscription = webviewView.onDidChangeVisibility(() => {
            if (this._initialPollSetupTimer) {
                clearTimeout(this._initialPollSetupTimer);
                this._initialPollSetupTimer = undefined;
            }
            if (webviewView.visible) {
                void this.refreshRunningGameCount(true);
                this.startGameCountTimer();
                this._netherLinkManager?.setPollingActive('sidebar', true);
            } else {
                this.stopGameCountTimer();
                this._netherLinkManager?.setPollingActive('sidebar', false);
            }
        });
    }

    private startGameCountTimer(): void {
        this.stopGameCountTimer();
        this._gameCountPollTimer = setInterval(() => {
            void this.refreshRunningGameCount(false);
        }, GAME_COUNT_POLL_INTERVAL_MS);
        this._gameCountPollTimer.unref?.();
    }

    private stopGameCountTimer(): void {
        if (this._gameCountPollTimer) {
            clearInterval(this._gameCountPollTimer);
            this._gameCountPollTimer = undefined;
        }
    }

    private clearQuickRefreshTimers(): void {
        for (const timer of this._quickRefreshTimers) {
            clearTimeout(timer);
        }
        this._quickRefreshTimers = [];
    }

    private configureWebview(webview: vscode.Webview): void {
        const roots: vscode.Uri[] = [this._extensionUri];
        for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
            roots.push(workspaceFolder.uri);
        }
        webview.options = { enableScripts: true, localResourceRoots: roots };
    }

    /**
     * 设置消息处理器
     */
    private setupMessageHandler(webview: vscode.Webview): void {
        this._messageSubscription?.dispose();
        this._messageSubscription = webview.onDidReceiveMessage(async (msg) => {
            if (msg?.type === 'ready') {
                await this.handleReady(webview);
            } else if (msg?.type === 'createConfig') {
                await this.handleCreateConfig(webview);
            } else if (msg?.type === 'reloadConfig') {
                await this.handleReloadConfig(webview);
            } else if (msg?.type === 'save') {
                await this.handleSave(webview, msg.content);
            } else if (msg?.type === 'browseFolder') {
                await this.handleBrowseFolder(webview, msg.index);
            } else if (msg?.type === 'browseSkin') {
                await this.handleBrowseSkin(webview);
            } else if (msg?.type === 'updateSkinPreview') {
                await this.handleUpdateSkinPreview(webview, msg.path);
            } else if (msg?.type === 'runGame') {
                await this.commitPendingConfigIfPresent(webview, msg.pendingContent);
                if (this._launchCallbacks?.onRunPcGame) {
                    await this._launchCallbacks.onRunPcGame();
                } else {
                    await vscode.commands.executeCommand('mcdev-tools.runGame');
                }
            } else if (msg?.type === 'runCrossPlatform') {
                await this.commitPendingConfigIfPresent(webview, msg.pendingContent);
                await this.handleRunCrossPlatform();
            } else if (msg?.type === 'startDebug') {
                await this.commitPendingConfigIfPresent(webview, msg.pendingContent);
                await this._launchCallbacks?.onStartBreakpointDebug?.();
            } else if (msg?.type === 'launchGameDebugger') {
                await this.commitPendingConfigIfPresent(webview, msg.pendingContent);
                await this._launchCallbacks?.onLaunchGameDebugger?.();
            } else if (msg?.type === 'browseGameExecutable') {
                await this.handleBrowseGameExecutable(webview, msg.currentPath);
            } else if (msg?.type === 'getGameExecutablePaths') {
                await this.handleGetGameExecutablePaths(webview);
                void this._pcDevpackUpdateManager?.refreshLocalOnly();
            } else if (msg?.type === 'pcDevpackUpdateAction') {
                if (msg.action === 'clickNewBadge') {
                    this._pcDevpackUpdateManager?.handleClickNewBadge();
                } else if (msg.action === 'dismissBanner') {
                    this._pcDevpackUpdateManager?.handleDismissBanner();
                } else if (msg.action === 'checkNow') {
                    await this.handleGetGameExecutablePaths(webview);
                    await this._pcDevpackUpdateManager?.checkNowManual();
                }
            } else if (msg?.type === 'openExternal') {
                await this.handleOpenExternal(msg.url);
            } else if (msg?.type === 'runCodeReview') {
                await this.handleCodeReview(webview, msg);
            } else if (msg?.type === 'openReviewReport') {
                await this.handleOpenReviewReport(msg.path);
            } else if (msg?.type === 'clearRuntimeLogs') {
                if (typeof msg.sessionId === 'string' && this._processManager) {
                    if (msg.removeIfExited) {
                        this._processManager.removeExitedSession(msg.sessionId);
                    } else {
                        this._processManager.clearSessionLogs(msg.sessionId);
                    }
                }
            } else if (msg?.type === 'stopRuntimeSession') {
                if (typeof msg.sessionId === 'string') {
                    if (this._viewportPanel) {
                        this._viewportPanel.stopSessionAndCloseTabIfLast(msg.sessionId);
                    } else if (this._processManager) {
                        this._processManager.stopSession(msg.sessionId);
                    }
                }
            } else if (msg?.type === 'selectRuntimeSession') {
                if (typeof msg.sessionId === 'string') {
                    this._viewportPanel?.selectActiveSession(msg.sessionId);
                }
            } else if (msg?.type === 'dockGameSession') {
                if (typeof msg.sessionId === 'string' && this._viewportPanel) {
                    await this._viewportPanel.dockSession(msg.sessionId);
                }
            } else if (msg?.type === 'popOutGameSession') {
                if (this._viewportPanel) {
                    await this._viewportPanel.popOutSession(
                        typeof msg.sessionId === 'string' ? msg.sessionId : undefined
                    );
                }
            } else if (msg?.type === 'setHideSystemLogs') {
                if (typeof msg.hide === 'boolean') {
                    await setGlobalHideSystemLogs(msg.hide);
                }
            } else if (msg?.type === 'setLogFilterEnabled') {
                if (typeof msg.enabled === 'boolean') {
                    await setGlobalLogFilterEnabled(msg.enabled);
                }
            } else if (msg?.type === 'setDebugKeybinding') {
                if (isDebugKeybindingField(msg.field)) {
                    await setGlobalDebugKeybinding(msg.field, msg.value);
                }
            } else if (msg?.type === 'manualHotReload') {
                await this.handleManualHotReload(msg);
            } else if (msg?.type === 'netherlinkAction') {
                await this.handleNetherLinkAction(webview, msg);
            } else if (msg?.type === 'emulatorAction') {
                await this.handleEmulatorAction(webview, msg);
            } else if (msg?.type === 'translatorAction') {
                await this.handleTranslatorAction(webview, msg);
            } else if (msg?.type === 'mcpDeployAction') {
                await this.handleMcpDeployAction(webview, msg);
            } else if (msg?.type === 'log') {
                const prefix = `[Webview ${msg.level || 'log'}]`;
                if (msg.level === 'error') {
                    console.error(prefix, ...msg.args);
                } else if (msg.level === 'warn') {
                    console.warn(prefix, ...msg.args);
                } else {
                    console.log(prefix, ...msg.args);
                }
            }
        });
    }

    /**
     * 处理 ready 消息（仅读取已存在的 .mcdev.json，不自动生成）
     */
    private async handleReady(webview: vscode.Webview): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const language = vscode.env.language;
        
        if (!workspaceFolder) {
            const globalSettings = getGlobalSettings();
            webview.postMessage({
                type: 'init',
                content: '{}',
                configExists: false,
                hasWorkspace: false,
                workspaceName: '',
                language,
                hideSystemLogs: globalSettings.hideSystemLogs,
                logFilterEnabled: globalSettings.logFilter.enabled,
                debugKeybindings: globalSettings.debugKeybindings,
                gameExecutableDiscoverySupported: isGameExecutableDiscoverySupported
            });
            if (this._mcpDeployManager) {
                void webview.postMessage({
                    type: 'mcpDeployState',
                    snapshot: this._mcpDeployManager.getSnapshot(),
                });
            }
            if (this._pcDevpackUpdateManager) {
                void webview.postMessage({
                    type: 'pcDevpackUpdateState',
                    state: this._pcDevpackUpdateManager.getState(),
                });
            }
            return;
        }

        try {
            const snapshot = await this._configStore.getSnapshot(workspaceFolder.uri.fsPath);
            await this.postConfig(webview, workspaceFolder, snapshot, { language });
        } catch (e) {
            const globalSettings = getGlobalSettings();
            webview.postMessage({
                type: 'init',
                content: '{}',
                configExists: false,
                hasWorkspace: true,
                workspaceName: workspaceFolder.name,
                error: String(e),
                language,
                hideSystemLogs: globalSettings.hideSystemLogs,
                logFilterEnabled: globalSettings.logFilter.enabled,
                debugKeybindings: globalSettings.debugKeybindings,
                gameExecutableDiscoverySupported: isGameExecutableDiscoverySupported
            });
        }
    }

    /**
     * 兼容旧消息：重新加载当前配置快照，不再强制生成空 .mcdev.json
     */
    private async handleCreateConfig(webview: vscode.Webview): Promise<void> {
        await this.handleReloadConfig(webview);
    }

    /**
     * 重新从磁盘读取 .mcdev.json 状态
     */
    private async handleReloadConfig(webview: vscode.Webview): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const language = vscode.env.language;
        if (!workspaceFolder) {
            await this.handleReady(webview);
            return;
        }
        try {
            const snapshot = await this._configStore.reloadSnapshot(workspaceFolder.uri.fsPath);
            await this.postConfig(webview, workspaceFolder, snapshot, { language });
        } catch (e) {
            vscode.window.showErrorMessage(`读取 .mcdev.json 失败: ${e}`);
        }
    }

    private async writeConfigWithSelfGuard(workspacePath: string, content: string) {
        this._selfSaveDepth += 1;
        try {
            return await this._configStore.write(workspacePath, content);
        } finally {
            this._selfSaveDepth = Math.max(0, this._selfSaveDepth - 1);
        }
    }

    private async commitPendingConfigIfPresent(webview: vscode.Webview, pendingContent: unknown): Promise<void> {
        if (typeof pendingContent !== 'string') {
            return;
        }
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            return;
        }
        if (this._boundWorkspacePath && normalizeWorkspacePath(workspaceFolder.uri.fsPath) !== this._boundWorkspacePath) {
            return;
        }
        try {
            await this.writeConfigWithSelfGuard(workspaceFolder.uri.fsPath, pendingContent);
            await webview.postMessage({ type: 'saved' });
        } catch (e) {
            console.warn('Pre-launch config save failed:', e);
        }
    }

    /**
     * 处理 save 消息（当且仅当存在非默认配置项时写入 .mcdev.json；全默认空对象时不生成并自动清理旧空文件）
     */
    private async handleSave(webview: vscode.Webview, content: string): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            vscode.window.showErrorMessage('请先打开工作区以保存 .mcdev.json');
            return;
        }
        if (this._boundWorkspacePath && normalizeWorkspacePath(workspaceFolder.uri.fsPath) !== this._boundWorkspacePath) {
            await this.handleReady(webview);
            return;
        }
        try {
            const result = await this.writeConfigWithSelfGuard(workspaceFolder.uri.fsPath, content);
            await webview.postMessage({ type: 'saved' });
            if (result === 'written') {
                vscode.window.showInformationMessage('.mcdev.json 已保存');
            } else if (result === 'deleted') {
                vscode.window.showInformationMessage('已恢复全部默认配置，已移除 .mcdev.json');
            }
        } catch (e) {
            vscode.window.showErrorMessage(`保存 .mcdev.json 失败: ${e}`);
        }
    }

    /**
     * 处理 browseFolder 消息
     */
    private async handleBrowseFolder(webview: vscode.Webview, index: number): Promise<void> {
        const result = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: '选择 MOD 目录',
            title: '选择 MOD 目录'
        });
        if (result && result.length > 0) {
            webview.postMessage({ 
                type: 'folderSelected', 
                index: index,
                path: result[0].fsPath 
            });
        }
    }

    private async buildSkinPreviewUri(webview: vscode.Webview, filePath: string): Promise<string | undefined> {
        try {
            if (!/\.png$/i.test(filePath)) {
                return undefined;
            }
            const st = await fs.promises.stat(filePath);
            if (!st.isFile()) {
                return undefined;
            }
            if (st.size <= 8 * 1024 * 1024) {
                const buf = await fs.promises.readFile(filePath);
                return `data:image/png;base64,${buf.toString('base64')}`;
            }
            const resolvedTarget = path.resolve(filePath);
            const inWorkspace = (vscode.workspace.workspaceFolders ?? []).some(folder => {
                const root = path.resolve(folder.uri.fsPath);
                const rel = path.relative(root, resolvedTarget);
                return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
            });
            return inWorkspace ? webview.asWebviewUri(vscode.Uri.file(resolvedTarget)).toString() : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * 处理皮肤文件选择
     */
    private async handleBrowseSkin(webview: vscode.Webview): Promise<void> {
        const result = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: '选择皮肤 PNG 文件',
            title: '选择皮肤 PNG 文件',
            filters: {
                'PNG Images': ['png'],
                'All Files': ['*']
            }
        });

        if (result && result.length > 0) {
            const fileUri = result[0];
            const previewUri = await this.buildSkinPreviewUri(webview, fileUri.fsPath);

            webview.postMessage({
                type: 'skinSelected',
                path: fileUri.fsPath,
                previewUri
            });
        }
    }

    /**
     * 根据给定路径更新皮肤预览（不修改配置文件）
     */
    private async handleUpdateSkinPreview(webview: vscode.Webview, skinPath: string | undefined): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            return;
        }

        if (!skinPath || !skinPath.trim()) {
            webview.postMessage({ type: 'skinPreview', previewUri: undefined });
            return;
        }

        const filePath = path.isAbsolute(skinPath.trim())
            ? skinPath.trim()
            : path.join(workspaceFolder.uri.fsPath, skinPath.trim());
        const previewUri = await this.buildSkinPreviewUri(webview, filePath);
        webview.postMessage({ type: 'skinPreview', previewUri });
    }

    /**
     * 处理浏览游戏可执行文件路径
     */
    private async handleBrowseGameExecutable(webview: vscode.Webview, currentPath?: string): Promise<void> {
        let defaultUri: vscode.Uri | undefined;
        if (currentPath && currentPath.trim()) {
            try {
                const parentDir = path.dirname(currentPath.trim());
                if (parentDir && fs.existsSync(parentDir)) {
                    defaultUri = vscode.Uri.file(parentDir);
                }
            } catch {
                // ignore invalid path
            }
        }

        const result = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            defaultUri,
            openLabel: '选择 Minecraft 可执行文件',
            title: '选择 Minecraft.Windows.exe',
            filters: {
                'Executable': ['exe'],
                'All Files': ['*']
            }
        });

        if (result && result.length > 0) {
            webview.postMessage({
                type: 'gameExecutableSelected',
                path: result[0].fsPath
            });
        }
    }

    private async handleGetGameExecutablePaths(webview: vscode.Webview): Promise<void> {
        if (!isGameExecutableDiscoverySupported) {
            return;
        }

        try {
            const paths = await getGameExecutablePaths(this._extensionUri.fsPath);
            await webview.postMessage({ type: 'gameExecutablePaths', paths });
        } catch (error) {
            console.error('Failed to discover game executable paths:', error);
            await webview.postMessage({ type: 'gameExecutablePaths', paths: [] });
        }
    }

    /**
     * 打开外部链接
     */
    private async handleOpenExternal(url: string | undefined): Promise<void> {
        if (!url || typeof url !== 'string') {
            return;
        }

        const uri = vscode.Uri.parse(url);
        if (uri.scheme === 'https' || uri.scheme === 'http') {
            await vscode.env.openExternal(uri);
        }
    }

    private async handleCodeReview(webview: vscode.Webview, message: any): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const targetId = typeof message?.targetId === 'string' ? message.targetId : '';
        const sendStatus = (status: string, extra: Record<string, unknown> = {}) => {
            webview.postMessage({ type: 'codeReviewStatus', targetId, status, ...extra });
        };

        if (!workspaceFolder || !targetId || typeof message?.targetPath !== 'string') {
            sendStatus('error');
            vscode.window.showErrorMessage('无法启动代码诊断：工作区或目标路径无效。');
            return;
        }

        if (this._reviewProcess && !this._reviewProcess.killed) {
            sendStatus('error');
            vscode.window.showWarningMessage('已有代码诊断任务正在运行。');
            return;
        }

        const workspacePath = workspaceFolder.uri.fsPath;
        const targetPath = path.isAbsolute(message.targetPath)
            ? path.resolve(message.targetPath)
            : path.resolve(workspacePath, message.targetPath);
        const executablePath = vscode.Uri.joinPath(
            this._extensionUri,
            'bin',
            'mcdk-python-review.exe'
        ).fsPath;
        const reportDirectory = path.resolve(workspacePath, '.mcdev', 'reviews');
        const requestedName = typeof message.outputPath === 'string'
            ? path.basename(message.outputPath)
            : 'python-review.md';
        const safeName = requestedName
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
            .replace(/[. ]+$/g, '') || 'python-review.md';
        const reportName = safeName.toLowerCase().endsWith('.md')
            ? safeName
            : `${safeName}.md`;
        const reportPath = path.join(reportDirectory, reportName);

        try {
            if (!fs.existsSync(executablePath)) {
                throw new Error(`诊断工具不存在: ${executablePath}`);
            }
            if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
                throw new Error(`目标目录不存在: ${targetPath}`);
            }
            await ensureMcdevDirectory(workspacePath);
            await fs.promises.mkdir(reportDirectory, { recursive: true });
        } catch (error) {
            sendStatus('error');
            vscode.window.showErrorMessage(`无法启动代码诊断：${String(error)}`);
            return;
        }

        const args = [
            targetPath,
            '--format',
            'markdown',
            '--output',
            reportPath,
        ];
        let stderr = '';
        let finished = false;

        try {
            const child = cp.spawn(executablePath, args, {
                cwd: workspacePath,
                windowsHide: true,
                stdio: ['ignore', 'ignore', 'pipe'],
            });
            this._reviewProcess = child;
            sendStatus('running');

            const timeoutTimer = setTimeout(() => {
                if (finished) return;
                finished = true;
                this._reviewProcess = undefined;
                try {
                    child.kill();
                } catch {
                    // ignore
                }
                sendStatus('error');
                vscode.window.showErrorMessage('代码诊断超时（超过 90 秒），已自动终止。');
            }, CODE_REVIEW_TIMEOUT_MS);
            timeoutTimer.unref?.();

            child.stderr.on('data', (chunk: Buffer) => {
                if (stderr.length < 32768) stderr += chunk.toString('utf8');
            });

            child.once('error', (error) => {
                clearTimeout(timeoutTimer);
                if (finished) return;
                finished = true;
                this._reviewProcess = undefined;
                sendStatus('error');
                vscode.window.showErrorMessage(`代码诊断启动失败：${error.message}`);
            });

            child.once('close', (code) => {
                clearTimeout(timeoutTimer);
                if (finished) return;
                finished = true;
                this._reviewProcess = undefined;

                if (code !== 0) {
                    sendStatus('error');
                    const detail = stderr.trim() || `退出码 ${code ?? 'unknown'}`;
                    vscode.window.showErrorMessage(`代码诊断失败：${detail}`);
                    return;
                }

                void (async () => {
                    let fh: fs.promises.FileHandle | undefined;
                    try {
                        fh = await fs.promises.open(reportPath, 'r');
                        const headBuf = Buffer.alloc(16384);
                        const { bytesRead } = await fh.read(headBuf, 0, headBuf.length, 0);
                        const reportHead = headBuf.subarray(0, bytesRead).toString('utf8');
                        const overview = reportHead.match(
                            /^\|\s*\*\*\d+\*\*[^|]*\|\s*\*\*\d+\*\*[^|]*\|\s*\*\*(\d+)\*\*/m
                        );
                        if (!overview) {
                            throw new Error('无法从 Markdown 概览中解析诊断数量。');
                        }
                        const issueCount = Number.parseInt(overview[1], 10);
                        sendStatus(issueCount > 0 ? 'issues' : 'clean', {
                            issueCount,
                            outputPath: reportPath,
                        });
                    } catch (error) {
                        sendStatus('error');
                        vscode.window.showErrorMessage(`诊断报告读取失败：${String(error)}`);
                    } finally {
                        await fh?.close().catch(() => undefined);
                    }
                })();
            });
        } catch (error) {
            this._reviewProcess = undefined;
            sendStatus('error');
            vscode.window.showErrorMessage(`代码诊断启动失败：${String(error)}`);
        }
    }

    private async handleOpenReviewReport(reportPath: string | undefined): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder || !reportPath || typeof reportPath !== 'string') {
            return;
        }

        const reportsRoot = path.resolve(workspaceFolder.uri.fsPath, '.mcdev', 'reviews');
        const resolvedReport = path.resolve(reportPath);
        if (
            resolvedReport !== reportsRoot &&
            !resolvedReport.startsWith(`${reportsRoot}${path.sep}`)
        ) {
            vscode.window.showErrorMessage('拒绝打开工作区诊断目录之外的文件。');
            return;
        }
        if (!fs.existsSync(resolvedReport) || path.extname(resolvedReport).toLowerCase() !== '.md') {
            vscode.window.showErrorMessage('诊断报告不存在。');
            return;
        }

        const document = await vscode.workspace.openTextDocument(resolvedReport);
        await vscode.window.showTextDocument(document, { preview: true });
    }

    private setupRuntimeLogSubscriptions(webview: vscode.Webview): void {
        for (const sub of this._runtimeSubscriptions.splice(0)) {
            sub.dispose();
        }
        if (!this._processManager) {
            return;
        }
        this._runtimeSubscriptions.push(
            this._processManager.onDidCreateSession(session => {
                void webview.postMessage({
                    type: 'runtimeSessions',
                    sessions: this._processManager?.getSessions() ?? [],
                    selectSessionId: session.id,
                    autoExpand: true,
                });
            }),
            this._processManager.onDidChangeSessions(sessions => {
                void webview.postMessage({
                    type: 'runtimeSessions',
                    sessions,
                });
            }),
            this._processManager.onDidAppendLogs(evt => {
                void webview.postMessage({
                    type: 'runtimeLogAppend',
                    sessionId: evt.sessionId,
                    lines: evt.lines,
                });
            }),
            this._processManager.onDidClearLogs(sessionId => {
                void webview.postMessage({
                    type: 'runtimeLogCleared',
                    sessionId,
                });
            }),
            this._processManager.onDidRebindSession(evt => {
                void webview.postMessage({
                    type: 'runtimeSessionRebound',
                    oldSessionId: evt.oldSessionId,
                    newSessionId: evt.newSessionId,
                });
            }),
            vscode.workspace.onDidChangeConfiguration(evt => {
                if (!evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY)) {
                    return;
                }
                const prev = this._lastGlobalSettings;
                const next = getGlobalSettings();
                this._lastGlobalSettings = next;

                if (!prev || prev.hideSystemLogs !== next.hideSystemLogs) {
                    void webview.postMessage({
                        type: 'hideSystemLogsChanged',
                        hideSystemLogs: next.hideSystemLogs,
                    });
                }
                if (!prev || prev.logFilter.enabled !== next.logFilter.enabled) {
                    void webview.postMessage({
                        type: 'logFilterEnabledChanged',
                        logFilterEnabled: next.logFilter.enabled,
                    });
                }
                const filterRulesChanged =
                    !prev ||
                    prev.logFilter.mode !== next.logFilter.mode ||
                    prev.logFilter.keepError !== next.logFilter.keepError ||
                    prev.logFilter.ignoreCase !== next.logFilter.ignoreCase ||
                    JSON.stringify(prev.logFilter.rules) !== JSON.stringify(next.logFilter.rules);
                if (filterRulesChanged) {
                    this._processManager?.recomputeAllSessionFilters();
                    this.postInitialRuntimeSessions(webview);
                }
                if (!prev || JSON.stringify(prev.debugKeybindings) !== JSON.stringify(next.debugKeybindings)) {
                    void webview.postMessage({
                        type: 'debugKeybindingsChanged',
                        debugKeybindings: next.debugKeybindings,
                    });
                }
            })
        );
        if (this._netherLinkManager) {
            this._runtimeSubscriptions.push(
                this._netherLinkManager.onDidChangeState(snapshot => {
                    void webview.postMessage({
                        type: 'netherlinkState',
                        snapshot,
                    });
                })
            );
        }
        if (this._mcpDeployManager) {
            this._runtimeSubscriptions.push(
                this._mcpDeployManager.onDidChangeState(snapshot => {
                    void webview.postMessage({
                        type: 'mcpDeployState',
                        snapshot,
                    });
                })
            );
        }
        if (this._pcDevpackUpdateManager) {
            this._runtimeSubscriptions.push(
                this._pcDevpackUpdateManager.onDidChangeState(state => {
                    void webview.postMessage({
                        type: 'pcDevpackUpdateState',
                        state,
                    });
                }),
                this._pcDevpackUpdateManager.onDidChangeInstalledPaths(() => {
                    void this.handleGetGameExecutablePaths(webview);
                })
            );
        }
        if (this._viewportPanel) {
            this._runtimeSubscriptions.push(
                this._viewportPanel.onDidChangeTabMode(isTabMode => {
                    void webview.postMessage({
                        type: 'viewportTabModeChanged',
                        isTabMode,
                    });
                }),
                this._viewportPanel.onDidSelectSession(sessionId => {
                    void webview.postMessage({
                        type: 'selectRuntimeSessionFromViewport',
                        sessionId,
                    });
                })
            );
        }
    }

    private postInitialRuntimeSessions(webview: vscode.Webview): void {
        if (!this._processManager) {
            return;
        }
        const sessions = this._processManager.getSessions();
        const initialLogs: Record<string, readonly ParsedLogLine[]> = {};
        for (const s of sessions) {
            initialLogs[s.id] = this._processManager.getSessionLogs(s.id);
        }
        void webview.postMessage({
            type: 'runtimeSessions',
            sessions,
            initialLogs,
            isViewportTabMode: this._viewportPanel?.isTabModeActive === true,
        });
    }

    private setupConfigSubscription(webview: vscode.Webview): void {
        this._configSubscription?.dispose();
        this._configSubscription = undefined;
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            this._boundWorkspacePath = undefined;
            return;
        }

        const currentWorkspacePath = normalizeWorkspacePath(workspaceFolder.uri.fsPath);
        this._boundWorkspacePath = currentWorkspacePath;
        this._configSubscription = this._configStore.onDidChange(async workspacePath => {
            if (this._selfSaveDepth > 0) {
                return;
            }
            if (normalizeWorkspacePath(workspacePath) !== currentWorkspacePath) {
                return;
            }
            try {
                const snapshot = await this._configStore.getSnapshot(workspaceFolder.uri.fsPath);
                await this.postConfig(webview, workspaceFolder, snapshot);
            } catch (error) {
                console.error('Error refreshing shared .mcdev.json configuration:', error);
            }
        });
    }

    private async postConfig(
        webview: vscode.Webview,
        workspaceFolder: vscode.WorkspaceFolder,
        snapshot: McdevConfigSnapshot,
        options: { language?: string } = {}
    ): Promise<void> {
        const skinPath = snapshot.config.skin_info?.skin;
        let skinPreviewUri: string | undefined;
        if (snapshot.exists && typeof skinPath === 'string' && skinPath.trim()) {
            const filePath = path.isAbsolute(skinPath.trim())
                ? skinPath.trim()
                : path.join(workspaceFolder.uri.fsPath, skinPath.trim());
            skinPreviewUri = await this.buildSkinPreviewUri(webview, filePath);
        }

        if (snapshot.exists && snapshot.config.debug_options) {
            await migrateLegacyProjectDebugKeybindings(snapshot.config.debug_options);
        }

        const globalSettings = getGlobalSettings();
        this._lastGlobalSettings = globalSettings;
        await webview.postMessage({
            type: 'init',
            content: JSON.stringify(snapshot.config),
            configExists: snapshot.exists,
            hasWorkspace: true,
            workspaceName: workspaceFolder.name,
            language: options.language,
            skinPreviewUri,
            hideSystemLogs: globalSettings.hideSystemLogs,
            logFilterEnabled: globalSettings.logFilter.enabled,
            debugKeybindings: globalSettings.debugKeybindings,
            isViewportTabMode: this._viewportPanel?.isTabModeActive === true,
            gameExecutableDiscoverySupported: isGameExecutableDiscoverySupported
        });
        this.postInitialRuntimeSessions(webview);
        if (this._netherLinkManager) {
            void webview.postMessage({
                type: 'netherlinkState',
                snapshot: this._netherLinkManager.getSnapshot(),
            });
        }
        if (this._mcpDeployManager) {
            const mcpCfg = snapshot.config.mcp_server_config;
            this._mcpDeployManager.setServerEndpointHint(
                mcpCfg?.server_ip,
                mcpCfg?.server_port,
                mcpCfg?.auth_token
            );
            void webview.postMessage({
                type: 'mcpDeployState',
                snapshot: this._mcpDeployManager.getSnapshot(),
            });
        }
        if (this._pcDevpackUpdateManager) {
            void webview.postMessage({
                type: 'pcDevpackUpdateState',
                state: this._pcDevpackUpdateManager.getState(),
            });
        }
    }

    private async handleManualHotReload(msg: any): Promise<void> {
        const kind = typeof msg?.kind === 'string' ? msg.kind : '';
        const targetSessionId = typeof msg?.sessionId === 'string' ? msg.sessionId : undefined;
        const nlkManager = this._netherLinkManager;
        const hbManager = this._hostBridgeManager;
        const isZh = vscode.env.language.toLowerCase().startsWith('zh');

        try {
            // 1. 仅跨端增量同步热重载
            if (kind === 'crossPlatformSync') {
                if (!nlkManager) {
                    return;
                }
                await nlkManager.syncMods('auto');
                return;
            }

            // 2. 指定了具体会话 ID（例如在“运行日志”面板点击“重进存档”小按钮）
            if (targetSessionId) {
                if (targetSessionId.startsWith('netherlink-')) {
                    const deviceId = targetSessionId.slice('netherlink-'.length);
                    if (kind === 'world') {
                        await nlkManager?.reloadGame('world', deviceId);
                    } else if (kind === 'scripts') {
                        await nlkManager?.syncMods('python', deviceId);
                    } else if (kind === 'addons') {
                        await nlkManager?.syncMods('addons', deviceId);
                    }
                    return;
                }
                const pcSession = this._processManager?.getSessions().find(s => s.id === targetSessionId);
                if (pcSession && pcSession.state === 'running' && pcSession.mcdkPid > 0 && hbManager) {
                    if (kind === 'world' || kind === 'scripts' || kind === 'addons' || kind === 'shaders') {
                        const count = await hbManager.triggerHotReload(kind, pcSession.mcdkPid);
                        if (count === 0) {
                            vscode.window.showWarningMessage(
                                isZh ? '当前电脑游戏实例尚未进入世界或未连接调试通道' : 'PC game instance is not in world yet'
                            );
                        }
                    }
                }
                return;
            }

            // 3. 全局双端合并热重载（同时作用于正在运行的电脑实例与在线跨端实例）
            const tasks: Promise<unknown>[] = [];
            let triggeredAny = false;

            if (hbManager && (kind === 'scripts' || kind === 'world' || kind === 'addons' || kind === 'shaders')) {
                tasks.push(
                    hbManager.triggerHotReload(kind).then(count => {
                        if (count > 0) {
                            triggeredAny = true;
                        }
                    })
                );
            }

            if (nlkManager && kind !== 'shaders') {
                const snap = nlkManager.getSnapshot();
                const hasOnlineDevice = snap.devices.some(d => d.online);
                const hasLiveDevice = snap.devices.some(d => d.online && isNlkGamePhaseLive(d.game?.phase));
                if (kind === 'scripts' && hasOnlineDevice) {
                    triggeredAny = true;
                    tasks.push(nlkManager.syncMods('python'));
                } else if (kind === 'addons' && hasOnlineDevice) {
                    triggeredAny = true;
                    tasks.push(nlkManager.syncMods('addons'));
                } else if (kind === 'world' && hasLiveDevice) {
                    triggeredAny = true;
                    tasks.push(nlkManager.reloadGame('world'));
                }
            }

            await Promise.all(tasks);
            if (!triggeredAny) {
                vscode.window.showWarningMessage(
                    isZh
                        ? '当前没有已进入世界的电脑游戏或在线的跨端测试设备'
                        : 'No active in-world PC game or online cross-platform device found'
                );
            }
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(isZh ? `热重载失败: ${text}` : `Hot-reload failed: ${text}`);
        }
    }

    private async handleNetherLinkAction(webview: vscode.Webview, msg: any): Promise<void> {
        const manager = this._netherLinkManager;
        if (!manager) {
            return;
        }
        const action = typeof msg?.action === 'string' ? msg.action : '';
        try {
            switch (action) {
                case 'refresh':
                    await manager.refreshStatus(true);
                    break;
                case 'selectDevice':
                    if (typeof msg.deviceId === 'string') {
                        await manager.selectDevice(msg.deviceId);
                    }
                    break;
                case 'reorderDevices':
                    if (Array.isArray(msg.deviceIds)) {
                        await manager.reorderDevices(
                            msg.deviceIds.filter((id: unknown): id is string => typeof id === 'string')
                        );
                    }
                    break;
                case 'removeDevice':
                    if (typeof msg.deviceId === 'string' && msg.deviceId) {
                        await manager.removeDevice(msg.deviceId);
                    }
                    break;
                case 'pair':
                    await manager.startPairing(typeof msg.usb === 'boolean' ? msg.usb : undefined);
                    break;
                case 'refreshQr':
                    await manager.refreshPairingQr();
                    break;
                case 'startUsbPair':
                    await manager.enableUsbPairing();
                    break;
                case 'cancelUsbPair':
                    await manager.cancelUsbPairing();
                    break;
                case 'closePairing':
                    manager.dismissPairing();
                    break;
                case 'clearError':
                    manager.clearError();
                    break;
                case 'setUsb':
                    await manager.setUsbRoute(Boolean(msg.enabled));
                    break;
                case 'setAutoSync':
                    await manager.setAutoSyncOnSave(Boolean(msg.enabled));
                    break;
                case 'setAutoRefresh':
                    if (typeof msg.intervalMs === 'number') {
                        await manager.setAutoRefreshMs(
                            msg.intervalMs,
                            typeof msg.deviceId === 'string' ? msg.deviceId : undefined
                        );
                    }
                    break;
                case 'setStreamConfig':
                    await manager.setStreamConfig({
                        deviceId: typeof msg.deviceId === 'string' ? msg.deviceId : undefined,
                        codecMode: typeof msg.codecMode === 'string' ? msg.codecMode : undefined,
                        fps: typeof msg.fps === 'number' ? msg.fps : undefined,
                        maxEdge: typeof msg.maxEdge === 'number' ? msg.maxEdge : undefined,
                    });
                    break;
                case 'manualCapture':
                    manager.requestManualCapture(typeof msg.deviceId === 'string' ? msg.deviceId : undefined);
                    break;
                case 'launch':
                    await manager.launchGame({
                        fresh: Boolean(msg.fresh),
                        deviceId: typeof msg.deviceId === 'string' ? msg.deviceId : undefined,
                    });
                    break;
                case 'stop':
                    await manager.stopGame(typeof msg.deviceId === 'string' ? msg.deviceId : undefined);
                    break;
                case 'sync':
                    await manager.syncMods('auto', typeof msg.deviceId === 'string' ? msg.deviceId : undefined);
                    break;
                case 'reload': {
                    const kind = msg.kind === 'addons' || msg.kind === 'world' ? msg.kind : 'python';
                    await manager.reloadGame(kind, typeof msg.deviceId === 'string' ? msg.deviceId : undefined);
                    break;
                }
                case 'apk':
                    await manager.installOrExportApk();
                    break;
                case 'updateConnector':
                    await manager.updateOrExportConnectorForDevice(
                        typeof msg.deviceId === 'string' ? msg.deviceId : undefined
                    );
                    break;
                case 'pairRemotePc':
                    await manager.pairAsRemotePc(
                        typeof msg.host === 'string' ? msg.host : '',
                        typeof msg.code === 'string' ? msg.code : undefined,
                        typeof msg.deviceName === 'string' ? msg.deviceName : undefined
                    );
                    break;
                case 'reconnectRemotePc':
                    await manager.reconnectRemotePc();
                    break;
                case 'disconnectRemotePc':
                    await manager.disconnectRemotePc();
                    break;
                case 'setRemoteDeviceName':
                    if (typeof msg.deviceName === 'string') {
                        await manager.setLocalDeviceName(msg.deviceName);
                    }
                    break;
                case 'copyText':
                    if (typeof msg.text === 'string' && msg.text) {
                        await vscode.env.clipboard.writeText(msg.text);
                        if (typeof msg.notify === 'string' && msg.notify.trim()) {
                            void vscode.window.showInformationMessage(msg.notify.trim());
                        }
                    }
                    break;
                case 'inspectClipboardPairingUri': {
                    let clip = '';
                    try {
                        clip = (await vscode.env.clipboard.readText()) || '';
                    } catch {
                        clip = '';
                    }
                    const match = /(?:mcdevbench|netherlink(?:-mcdk)?):\/\/pair\?[^\s"'<>]+/i.exec(clip);
                    if (match && match[0] && decryptPairingUri(match[0])) {
                        await webview.postMessage({
                            type: 'netherlinkClipboardPairUri',
                            uri: match[0],
                            manual: Boolean(msg.manual),
                        });
                    }
                    break;
                }
            }
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`NetherLink: ${text}`);
            await webview.postMessage({
                type: 'netherlinkState',
                snapshot: manager.getSnapshot(),
            });
        }
    }

    private async handleMcpDeployAction(webview: vscode.Webview, msg: any): Promise<void> {
        const mgr = this._mcpDeployManager;
        if (!mgr) {
            return;
        }
        const action = typeof msg?.action === 'string' ? msg.action : '';
        switch (action) {
            case 'refresh':
                await webview.postMessage({
                    type: 'mcpDeployState',
                    snapshot: mgr.getSnapshot(),
                });
                break;
            case 'installBridge':
                await mgr.installBridge();
                break;
            case 'uninstallBridge':
                await mgr.uninstallBridge();
                break;
            case 'copyConfig':
                await mgr.copyConfigToClipboard();
                break;
            case 'openDir':
                await mgr.openDeployDirectory();
                break;
            case 'openAssistantGithub':
                await mgr.openAssistantGithub();
                break;
            case 'clearError':
                mgr.clearError();
                break;
        }
    }

    private async handleEmulatorAction(webview: vscode.Webview, msg: any): Promise<void> {
        const emu = this._emulatorManager;
        if (!emu) {
            return;
        }
        const action = typeof msg?.action === 'string' ? msg.action : '';
        try {
            switch (action) {
                case 'ensurePreflight':
                    await emu.ensurePreflightInitialized();
                    break;
                case 'refresh':
                    await emu.refreshEnvironment();
                    break;
                case 'browseDir':
                    await emu.browseAndSetRuntimeDir();
                    break;
                case 'provision':
                    await emu.provisionRuntime();
                    break;
                case 'cancelProvision':
                    emu.cancelProvision();
                    break;
                case 'setupAccel':
                    await emu.setupHypervisorAcceleration();
                    break;
                case 'start':
                    await emu.startEmulator();
                    break;
                case 'stop':
                    await emu.stopEmulator();
                    break;
                case 'setWindowVisible':
                    await emu.setWindowVisible(Boolean(msg.visible));
                    break;
                case 'setPreset':
                    if (msg.preset === 'low' || msg.preset === 'mid' || msg.preset === 'high') {
                        await emu.setPreset(msg.preset as EmulatorDevicePreset);
                    }
                    break;
                case 'setGpuMode':
                    if (typeof msg.gpuMode === 'string') {
                        await emu.setGpuMode(msg.gpuMode as EmulatorGpuMode);
                    }
                    break;
                case 'installApk':
                    await emu.installApkFromDialog();
                    break;
                case 'installConnector':
                    await emu.installConnectorApk();
                    break;
                case 'clearError':
                    emu.clearError();
                    break;
            }
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            const isZh = vscode.env.language.toLowerCase().startsWith('zh');
            vscode.window.showErrorMessage(`${isZh ? '安卓模拟器' : 'Android Emulator'}: ${text}`);
            if (this._netherLinkManager) {
                await webview.postMessage({
                    type: 'netherlinkState',
                    snapshot: this._netherLinkManager.getSnapshot(),
                });
            }
        }
    }

    private async handleTranslatorAction(webview: vscode.Webview, msg: any): Promise<void> {
        const trans = this._translatorManager;
        if (!trans) {
            return;
        }
        const action = typeof msg?.action === 'string' ? msg.action : '';
        try {
            switch (action) {
                case 'refresh':
                    await trans.refreshEnvironment();
                    break;
                case 'browseApk':
                    await trans.browseAndSelectApk();
                    break;
                case 'browseDir':
                    await trans.browseAndSetRuntimeDir();
                    break;
                case 'setJitMode':
                    if (
                        msg.jitMode === 'multi' ||
                        msg.jitMode === 'dual' ||
                        msg.jitMode === 'single' ||
                        msg.jitMode === 'nemc'
                    ) {
                        await trans.setJitMode(
                            (msg.jitMode === 'dual' ? 'multi' : msg.jitMode) as ApkTranslatorJitMode
                        );
                    }
                    break;
                case 'connect':
                    await trans.enableAndConnect();
                    break;
                case 'disconnect':
                    await trans.disableAndDisconnect();
                    break;
                case 'stopGame':
                    await trans.stopRunningGame();
                    break;
                case 'setWindowVisible':
                    await trans.setWindowVisible(Boolean(msg.visible));
                    break;
                case 'clearCache':
                    await trans.clearJitCache();
                    break;
                case 'clearError':
                    trans.clearError();
                    break;
            }
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            const isZh = vscode.env.language.toLowerCase().startsWith('zh');
            vscode.window.showErrorMessage(`${isZh ? '动态转译器' : 'Dynamic Translator'}: ${text}`);
            if (this._netherLinkManager) {
                await webview.postMessage({
                    type: 'netherlinkState',
                    snapshot: this._netherLinkManager.getSnapshot(),
                });
            }
        }
    }

    /**
     * 获取 Webview HTML
     */
    public getHtmlForWebview(webview: vscode.Webview): string {
        const nonce = getNonce();
        const vscodeLanguage = vscode.env.language;
        const lang = (vscodeLanguage && vscodeLanguage.startsWith('zh')) ? 'zh' : 'en';

        // Get URIs for built webview assets
        const webviewPath = vscode.Uri.joinPath(this._extensionUri, 'out', 'webview');
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.css'));
        const codiconsUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'codicons', 'codicon.css'));

        return `<!doctype html>
<html lang="${lang}">
<head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>MCDevBench</title>
    <link href="${codiconsUri}" rel="stylesheet" />
    <link href="${styleUri}" rel="stylesheet" />
</head>
<body>
    <div id="root"></div>
    <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
</body>
</html>`;
    }
}

function normalizeWorkspacePath(workspacePath: string): string {
    const normalized = path.normalize(workspacePath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
