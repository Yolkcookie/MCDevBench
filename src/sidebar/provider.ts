import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as cp from 'child_process';
import { getNonce } from '../utils';
import { ensureMcdevDirectory } from '../utils/mcdevDirectory';
import {
    McdevConfigSnapshot,
    McdevConfigStore,
    getGlobalSettings,
    isDebugKeybindingField,
    migrateLegacyProjectDebugKeybindings,
    setGlobalDebugKeybinding,
    setGlobalHideSystemLogs,
    setGlobalLogFilterEnabled
} from '../config';
import { McdkProcessManager, ParsedLogLine } from '../runtime';
import { GameViewportPanel } from '../viewport/gameViewportPanel';
import { NetherLinkManager, isNlkGamePhaseLive } from '../netherlink';
import { BuiltinEmulatorManager, EmulatorDevicePreset, EmulatorGpuMode } from '../emulator';
import { HostBridgeManager } from '../hostBridge';
import {
    getGameExecutablePaths,
    isGameExecutableDiscoverySupported
} from '../native/gameDiscovery';
import { countRunningModpcProcesses } from '../debugger/ptvsd/processDetector';

const GAME_COUNT_POLL_INTERVAL_MS = 2500;

/**
 * 侧边栏 Webview 提供者，用于可视化编辑 .mcdev.json
 */
export class McDevToolsSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    private _view?: vscode.WebviewView;
    private _activeWebview?: vscode.Webview;
    private _configSubscription?: vscode.Disposable;
    private _runtimeSubscriptions: vscode.Disposable[] = [];
    private _visibilitySubscription?: vscode.Disposable;
    private _reviewProcess?: cp.ChildProcess;
    private _messageSubscription?: vscode.Disposable;
    private _gameCountPollTimer?: NodeJS.Timeout;
    private _quickRefreshTimers: NodeJS.Timeout[] = [];
    private _lastPostedGameCount?: number;
    private _gameCountRefreshInFlight = false;
    private _hostBridgeManager?: HostBridgeManager;
    private _emulatorManager?: BuiltinEmulatorManager;
    
    constructor(
        private readonly _extensionUri: vscode.Uri,
        private readonly _configStore: McdevConfigStore,
        private readonly _processManager?: McdkProcessManager,
        private readonly _viewportPanel?: GameViewportPanel,
        private readonly _netherLinkManager?: NetherLinkManager,
        hostBridgeManager?: HostBridgeManager,
        emulatorManager?: BuiltinEmulatorManager
    ) {
        this._hostBridgeManager = hostBridgeManager;
        this._emulatorManager = emulatorManager;
    }

    public setHostBridgeManager(manager: HostBridgeManager | undefined): void {
        this._hostBridgeManager = manager;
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

            // Clean up watcher when view is disposed
            webviewView.onDidDispose(() => {
                this.dispose();
            });
        } catch (err) {
            console.error('resolveWebviewView top-level error', err);
        }
    }

    public resolveWebviewPanel(panel: vscode.WebviewPanel): void {
        const webview = panel.webview;
        this._activeWebview = webview;
        this._lastPostedGameCount = undefined;
        this.configureWebview(webview);
        webview.html = this.getHtmlForWebview(webview);
        this.setupMessageHandler(webview);
        this.setupConfigSubscription(webview);
        this.setupRuntimeLogSubscriptions(webview);
        this.startGameCountTimer();
        panel.onDidDispose(() => this.dispose());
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
        if (webviewView.visible) {
            this.startGameCountTimer();
            this._netherLinkManager?.setPollingActive('sidebar', true);
        }
        this._visibilitySubscription = webviewView.onDidChangeVisibility(() => {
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
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (workspaceFolder) {
            roots.push(workspaceFolder.uri);
            try {
                const parsed = path.parse(workspaceFolder.uri.fsPath);
                if (parsed.root) {
                    roots.push(vscode.Uri.file(parsed.root));
                }
            } catch {
                // The extension root remains sufficient if the workspace root cannot be parsed.
            }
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
                await vscode.commands.executeCommand('mcdev-tools.runGame');
            } else if (msg?.type === 'startDebug') {
                await vscode.commands.executeCommand('mcdev-tools.startDebug');
            } else if (msg?.type === 'browseGameExecutable') {
                await this.handleBrowseGameExecutable(webview, msg.currentPath);
            } else if (msg?.type === 'getGameExecutablePaths') {
                await this.handleGetGameExecutablePaths(webview);
            } else if (msg?.type === 'openExternal') {
                await this.handleOpenExternal(msg.url);
            } else if (msg?.type === 'runCodeReview') {
                await this.handleCodeReview(webview, msg);
            } else if (msg?.type === 'openReviewReport') {
                await this.handleOpenReviewReport(msg.path);
            } else if (msg?.type === 'openGameDebugger') {
                await vscode.commands.executeCommand('mcdev-tools.openGameDebugger');
            } else if (msg?.type === 'openPerfLimiter') {
                await vscode.commands.executeCommand('mcdev-tools.openPerfLimiter');
            } else if (msg?.type === 'launchGameDebugger') {
                await vscode.commands.executeCommand('mcdev-tools.launchGameDebugger');
            } else if (msg?.type === 'stopAllGames') {
                await vscode.commands.executeCommand('mcdev-tools.stopAllGames');
            } else if (msg?.type === 'openPluginSettings') {
                await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:Yolkcookie.mcdev-tools');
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
            } else if (msg?.type === 'dockAllGameViewports') {
                if (this._viewportPanel) {
                    this._viewportPanel.dockAllAndOpenTab(
                        typeof msg.sessionId === 'string' ? msg.sessionId : undefined
                    );
                } else {
                    await vscode.commands.executeCommand('mcdev-tools.openGameViewport');
                }
            } else if (msg?.type === 'popOutAllGameViewports') {
                this._viewportPanel?.popOutAllAndCloseTab();
            } else if (msg?.type === 'calibrateGameViewport') {
                await this._viewportPanel?.calibrateViewport();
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

    /**
     * 处理 save 消息（当且仅当存在非默认配置项时写入 .mcdev.json；全默认空对象时不生成并自动清理旧空文件）
     */
    private async handleSave(webview: vscode.Webview, content: string): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            vscode.window.showErrorMessage('请先打开工作区以保存 .mcdev.json');
            return;
        }
        try {
            const result = await this._configStore.write(workspaceFolder.uri.fsPath, content);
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
            const webviewUri = webview.asWebviewUri(fileUri);

            webview.postMessage({
                type: 'skinSelected',
                path: fileUri.fsPath,
                previewUri: webviewUri.toString()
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

        try {
            let filePath = skinPath;
            if (!path.isAbsolute(filePath)) {
                filePath = path.join(workspaceFolder.uri.fsPath, filePath);
            }
            const fileUri = vscode.Uri.file(filePath);
            const webviewUri = webview.asWebviewUri(fileUri);
            webview.postMessage({ type: 'skinPreview', previewUri: webviewUri.toString() });
        } catch (e) {
            console.error('Failed to build skin preview URI:', e);
            webview.postMessage({ type: 'skinPreview', previewUri: undefined });
        }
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
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            this._reviewProcess = child;
            sendStatus('running');

            child.stderr.on('data', (chunk: Buffer) => {
                if (stderr.length < 32768) stderr += chunk.toString('utf8');
            });

            child.once('error', (error) => {
                if (finished) return;
                finished = true;
                this._reviewProcess = undefined;
                sendStatus('error');
                vscode.window.showErrorMessage(`代码诊断启动失败：${error.message}`);
            });

            child.once('close', (code) => {
                if (finished) return;
                finished = true;
                this._reviewProcess = undefined;

                if (code !== 0) {
                    sendStatus('error');
                    const detail = stderr.trim() || `退出码 ${code ?? 'unknown'}`;
                    vscode.window.showErrorMessage(`代码诊断失败：${detail}`);
                    return;
                }

                try {
                    const report = fs.readFileSync(reportPath, 'utf8');
                    const overview = report.match(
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
                }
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
            vscode.workspace.onDidChangeConfiguration(evt => {
                if (evt.affectsConfiguration('mcdev-tools.logFilter.hideSystemLogs')) {
                    void webview.postMessage({
                        type: 'hideSystemLogsChanged',
                        hideSystemLogs: getGlobalSettings().hideSystemLogs,
                    });
                }
                if (evt.affectsConfiguration('mcdev-tools.logFilter.enabled')) {
                    void webview.postMessage({
                        type: 'logFilterEnabledChanged',
                        logFilterEnabled: getGlobalSettings().logFilter.enabled,
                    });
                }
                if (
                    evt.affectsConfiguration('mcdev-tools.logFilter.rules') ||
                    evt.affectsConfiguration('mcdev-tools.logFilter.mode') ||
                    evt.affectsConfiguration('mcdev-tools.logFilter.keepError') ||
                    evt.affectsConfiguration('mcdev-tools.logFilter.ignoreCase')
                ) {
                    this._processManager?.recomputeAllSessionFilters();
                    this.postInitialRuntimeSessions(webview);
                }
                if (evt.affectsConfiguration('mcdev-tools.debugKeybindings')) {
                    void webview.postMessage({
                        type: 'debugKeybindingsChanged',
                        debugKeybindings: getGlobalSettings().debugKeybindings,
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
            return;
        }

        const currentWorkspacePath = normalizeWorkspacePath(workspaceFolder.uri.fsPath);
        this._configSubscription = this._configStore.onDidChange(async workspacePath => {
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
            const filePath = path.isAbsolute(skinPath)
                ? skinPath
                : path.join(workspaceFolder.uri.fsPath, skinPath);
            skinPreviewUri = webview.asWebviewUri(vscode.Uri.file(filePath)).toString();
        }

        if (snapshot.exists && snapshot.config.debug_options) {
            await migrateLegacyProjectDebugKeybindings(snapshot.config.debug_options);
        }

        const globalSettings = getGlobalSettings();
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
            void this._netherLinkManager.refreshStatus(false);
        }
        void this.refreshRunningGameCount(true);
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
                        await nlkManager?.syncMods('python');
                    } else if (kind === 'addons') {
                        await nlkManager?.syncMods('addons');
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
                    });
                    break;
                case 'manualCapture':
                    manager.requestManualCapture(typeof msg.deviceId === 'string' ? msg.deviceId : undefined);
                    break;
                case 'launch':
                    await manager.launchGame({ fresh: Boolean(msg.fresh) });
                    break;
                case 'stop':
                    await manager.stopGame();
                    break;
                case 'sync':
                    await manager.syncMods('auto');
                    break;
                case 'reload': {
                    const kind = msg.kind === 'addons' || msg.kind === 'world' ? msg.kind : 'python';
                    await manager.reloadGame(kind);
                    break;
                }
                case 'apk':
                    await manager.installOrExportApk();
                    break;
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

    private async handleEmulatorAction(webview: vscode.Webview, msg: any): Promise<void> {
        const emu = this._emulatorManager;
        if (!emu) {
            return;
        }
        const action = typeof msg?.action === 'string' ? msg.action : '';
        try {
            switch (action) {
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
            }
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            const isZh = vscode.env.language.toLowerCase().startsWith('zh');
            vscode.window.showErrorMessage(`${isZh ? '内置模拟器' : 'Built-in Emulator'}: ${text}`);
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
    <title>MC Dev Tools</title>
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
