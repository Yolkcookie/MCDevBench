import * as vscode from 'vscode';
import { McdevConfigStore, getGlobalSettings } from '../config';
import {
    NativeViewportDockMode,
    forceResyncNativeViewport,
    isNativeViewportDockSupported,
    removeNativeViewportGame,
    setNativeViewportGameMode,
    shutdownNativeViewportDock,
    updateNativeViewportLayout
} from '../native/viewportDock';
import { NetherLinkManager, formatNlkExecOutput } from '../netherlink';
import { ManagedSessionSnapshot, McdkProcessManager } from '../runtime';
import { getNonce } from '../utils';

interface WebviewViewportMetrics {
    anchorLeft: number;
    anchorTop: number;
    anchorWidth: number;
    anchorHeight: number;
    webviewWidth: number;
    webviewHeight: number;
    dpr: number;
}

interface PendingKeyControlPayload {
    deviceId?: string;
    kind: 'move' | 'jump' | 'lookDelta' | 'back' | 'key';
    direction?: 'forward' | 'back' | 'left' | 'right';
    dPitch?: number;
    dYaw?: number;
    keyName?: string;
    durationMs?: number;
}

const NETHERLINK_SESSION_PREFIX = 'netherlink-';

function extractNetherLinkDeviceId(sessionId?: string | null): string | undefined {
    if (typeof sessionId === 'string' && sessionId.startsWith(NETHERLINK_SESSION_PREFIX)) {
        const id = sessionId.slice(NETHERLINK_SESSION_PREFIX.length);
        return id || undefined;
    }
    return undefined;
}

function isBenignKeyControlError(message: string): boolean {
    return (
        message.includes('Cannot pop the base game screen') ||
        message.includes('Close the active screen before moving')
    );
}

function createZeroWidthMarker(): string {
    // 使用零宽字符编码 20 位唯一窗口指纹，标签页标题视觉保持纯净，Win32 顶层窗口标题可 100% 唯一匹配
    let marker = '\u2060';
    for (let i = 0; i < 20; i++) {
        marker += Math.random() < 0.5 ? '\u200B' : '\u200C';
    }
    marker += '\u2060';
    return marker;
}

export class GameViewportPanel implements vscode.Disposable {
    private panel?: vscode.WebviewPanel;
    private readonly disposables: vscode.Disposable[] = [];
    private readonly panelDisposables: vscode.Disposable[] = [];
    private readonly tabModeEmitter = new vscode.EventEmitter<boolean>();
    private readonly activeSessionEmitter = new vscode.EventEmitter<string>();
    private readonly stoppingSessionIds = new Set<string>();
    private readonly streamingActiveDevices = new Set<string>();
    private readonly zeroWidthMarker = createZeroWidthMarker();
    private activeSessionId?: string;
    private lastMetrics?: WebviewViewportMetrics;
    private disposeIntent: 'closeGames' | 'popOut' | 'silentClose' = 'closeGames';
    private captureInFlight = false;
    private keyControlInFlight = false;
    private pendingKeyControl?: PendingKeyControlPayload;
    private disposed = false;

    public readonly onDidChangeTabMode = this.tabModeEmitter.event;
    public readonly onDidSelectSession = this.activeSessionEmitter.event;

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly processManager: McdkProcessManager,
        private readonly netherLinkManager?: NetherLinkManager,
        private readonly configStore?: McdevConfigStore
    ) {
        this.disposables.push(
            this.tabModeEmitter,
            this.activeSessionEmitter,
            this.processManager.onDidCreateSession(session => {
                if (session.mcdkPid <= 0) {
                    // 跨端测试实例：自动纳入统一的“Minecraft 游戏”标签页并切换为当前激活标签
                    this.activeSessionId = session.id;
                    this.show(true);
                    void this.syncAllGameDockModes();
                    this.postSessionsState();
                    return;
                }
                const otherRunning = this.processManager
                    .getSessions()
                    .filter(s => s.id !== session.id && s.state === 'running' && s.mcdkPid > 0);
                const currentlyPoppedOut =
                    !this.panel && otherRunning.length > 0 && otherRunning.every(s => !s.docked);

                if (currentlyPoppedOut) {
                    this.processManager.setSessionDocked(session.id, false);
                } else {
                    this.activeSessionId = session.id;
                    if (session.docked && isNativeViewportDockSupported) {
                        this.show(true);
                    }
                }
                void this.syncAllGameDockModes();
                this.postSessionsState();
            }),
            this.processManager.onDidExitSession(session => {
                this.stoppingSessionIds.delete(session.id);
                if (session.mcdkPid > 0) {
                    void removeNativeViewportGame(this.extensionUri.fsPath, session.mcdkPid);
                }
                const hasRemainingRunning = this.processManager
                    .getSessions()
                    .some(s => s.state === 'running' && !this.stoppingSessionIds.has(s.id));
                if (!hasRemainingRunning && this.panel) {
                    this.closeTabWithoutPopOut();
                    return;
                }
                this.ensureValidActiveSession();
                void this.syncAllGameDockModes();
                this.postSessionsState();
            }),
            this.processManager.onDidChangeSessions(() => {
                this.ensureValidActiveSession();
                this.postSessionsState();
            })
        );

        if (this.netherLinkManager) {
            this.disposables.push(
                this.netherLinkManager.onDidChangeState(snapshot => {
                    if (this.panel) {
                        void this.panel.webview.postMessage({
                            type: 'netherlinkState',
                            snapshot,
                        });
                    }
                }),
                this.netherLinkManager.onDidRequestManualCapture(deviceId => {
                    const runningNlkSessions = this.processManager
                        .getSessions()
                        .filter(s => s.state === 'running' && s.id.startsWith(NETHERLINK_SESSION_PREFIX));
                    const matched = deviceId
                        ? runningNlkSessions.find(s => s.id === `${NETHERLINK_SESSION_PREFIX}${deviceId}`)
                        : runningNlkSessions[0];
                    if (matched) {
                        this.activeSessionId = matched.id;
                        this.show(true);
                        void this.syncAllGameDockModes();
                        this.postSessionsState();
                    }
                    const targetDevId = deviceId ?? extractNetherLinkDeviceId(this.activeSessionId);
                    if (this.isDeviceStreaming(targetDevId) && this.panel) {
                        void this.panel.webview.postMessage({
                            type: 'netherlinkForceKeyframe',
                            deviceId: targetDevId,
                        });
                    } else {
                        void this.captureAndPostNetherLinkFrame(targetDevId);
                    }
                })
            );
        }

        if (this.configStore) {
            this.disposables.push(
                this.configStore.onDidChange(() => {
                    void this.postDebugKeybindings();
                })
            );
        }

        this.disposables.push(
            vscode.workspace.onDidChangeConfiguration(evt => {
                if (evt.affectsConfiguration('mcdev-tools.debugKeybindings')) {
                    void this.postDebugKeybindings();
                }
            })
        );
    }

    public get isTabModeActive(): boolean {
        return Boolean(this.panel);
    }

    public show(preserveFocus = false): void {
        if (this.disposed) {
            return;
        }

        if (this.panel) {
            this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Active, preserveFocus);
            void this.pushLayoutToNative();
            void this.syncAllGameDockModes();
            this.postSessionsState();
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'mcdev-tools.gameViewport',
            `Minecraft 游戏${this.zeroWidthMarker}`,
            {
                viewColumn: vscode.ViewColumn.Active,
                preserveFocus,
            },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [this.extensionUri],
            }
        );

        this.panel = panel;
        panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'images', 'icon.png');
        panel.webview.html = this.getHtml(panel.webview);
        this.netherLinkManager?.setPollingActive('game-viewport', panel.visible);

        this.panelDisposables.push(
            panel.webview.onDidReceiveMessage(msg => {
                void this.handleWebviewMessage(msg);
            }),
            panel.onDidChangeViewState(evt => {
                this.netherLinkManager?.setPollingActive('game-viewport', evt.webviewPanel.visible);
                void this.pushLayoutToNative();
                void this.syncAllGameDockModes();
                this.postSessionsState();
            }),
            panel.onDidDispose(() => {
                this.cleanupPanelOnly();
            })
        );

        this.ensureValidActiveSession();
        this.tabModeEmitter.fire(true);
        void this.syncAllGameDockModes();
    }

    /**
     * 将所有运行中的多开游戏窗口纳入标签页模式并打开/切换到游戏标签页
     */
    public dockAllAndOpenTab(preferredSessionId?: string): void {
        for (const session of this.processManager.getSessions()) {
            if (session.state === 'running' && session.mcdkPid > 0) {
                this.processManager.setSessionDocked(session.id, true);
            }
        }
        if (preferredSessionId) {
            this.activeSessionId = preferredSessionId;
        }
        this.ensureValidActiveSession();
        this.show(false);
        void this.syncAllGameDockModes();
        this.postSessionsState();
        const nlkDevId = extractNetherLinkDeviceId(this.activeSessionId);
        if (nlkDevId && !this.isDeviceStreaming(nlkDevId)) {
            void this.captureAndPostNetherLinkFrame(nlkDevId);
        }
    }

    /**
     * 一键弹出全部多开窗口为独立窗口，并关闭游戏标签页
     */
    public popOutAllAndCloseTab(): void {
        for (const session of this.processManager.getSessions()) {
            if (session.state === 'running') {
                this.processManager.setSessionDocked(session.id, false);
                if (session.mcdkPid > 0) {
                    void setNativeViewportGameMode(
                        this.extensionUri.fsPath,
                        session.mcdkPid,
                        NativeViewportDockMode.Standalone
                    );
                }
            }
        }
        const p = this.panel;
        if (p) {
            this.disposeIntent = 'popOut';
            p.dispose();
        } else {
            this.tabModeEmitter.fire(false);
        }
    }

    /**
     * 关闭指定运行中的游戏会话；若它是最后一个正在运行的游戏，立即关闭右侧游戏标签页（且不触发弹出闪烁）
     */
    public stopSessionAndCloseTabIfLast(sessionId: string): void {
        const target = this.processManager
            .getSessions()
            .find(s => s.id === sessionId && s.state === 'running');
        if (target) {
            this.stoppingSessionIds.add(sessionId);
        }
        this.processManager.stopSession(sessionId);

        const hasRemainingRunning = this.processManager
            .getSessions()
            .some(s => s.state === 'running' && !this.stoppingSessionIds.has(s.id));
        if (!hasRemainingRunning && this.panel) {
            this.closeTabWithoutPopOut();
        } else {
            this.ensureValidActiveSession();
            void this.syncAllGameDockModes();
            this.postSessionsState();
        }
    }

    private closeTabWithoutPopOut(): void {
        const p = this.panel;
        if (!p) {
            return;
        }
        this.disposeIntent = 'silentClose';
        p.dispose();
    }

    /**
     * 侧边栏切换多开会话标签时，联动切换标签页内当前展示的游戏窗口或跨端画面
     */
    public selectActiveSession(sessionId: string): void {
        const existsRunning = this.processManager
            .getSessions()
            .some(s => s.id === sessionId && s.state === 'running');
        if (!existsRunning) {
            return;
        }
        this.activeSessionId = sessionId;
        if (this.panel) {
            void this.syncAllGameDockModes();
            this.postSessionsState();
            const nlkDevId = extractNetherLinkDeviceId(sessionId);
            if (nlkDevId && !this.isDeviceStreaming(nlkDevId)) {
                void this.captureAndPostNetherLinkFrame(nlkDevId);
            }
        }
    }

    /**
     * 从侧边栏点击“校准画面”按钮时：确保游戏标签页在前台可见，重新采集布局并强制底层重对齐边框与位置
     */
    public async calibrateViewport(): Promise<void> {
        if (!this.panel) {
            return;
        }
        if (!this.panel.visible) {
            this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Active, true);
        }
        await this.panel.webview.postMessage({ type: 'requestMetrics' });
        await forceResyncNativeViewport(this.extensionUri.fsPath);
        await this.pushLayoutToNative();
        await this.syncAllGameDockModes();
    }

    public async disposeAsync(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.netherLinkManager?.setPollingActive('game-viewport', false);
        for (const d of this.panelDisposables.splice(0)) {
            d.dispose();
        }
        const p = this.panel;
        this.panel = undefined;
        if (p) {
            this.disposeIntent = 'silentClose';
            p.dispose();
        }
        for (const d of this.disposables.splice(0)) {
            d.dispose();
        }
        await shutdownNativeViewportDock(this.extensionUri.fsPath);
    }

    public dispose(): void {
        void this.disposeAsync();
    }

    private cleanupPanelOnly(): void {
        const intent = this.disposeIntent;
        this.disposeIntent = 'closeGames';
        this.pendingKeyControl = undefined;
        this.streamingActiveDevices.clear();
        this.netherLinkManager?.setPollingActive('game-viewport', false);

        for (const d of this.panelDisposables.splice(0)) {
            d.dispose();
        }
        this.panel = undefined;
        this.lastMetrics = undefined;

        // 用户直接关闭 VS Code 的游戏标签页时，直接结束仍在运行的本地内嵌游戏进程，避免产生隐藏边框的后台进程
        if (intent === 'closeGames') {
            let hasDebugSession = false;
            for (const session of this.processManager.getSessions()) {
                if (session.state === 'running' && session.mcdkPid > 0 && !this.stoppingSessionIds.has(session.id)) {
                    this.stoppingSessionIds.add(session.id);
                    if (session.isDebug) {
                        hasDebugSession = true;
                    }
                    this.processManager.stopSession(session.id);
                }
            }
            if (hasDebugSession && vscode.debug.activeDebugSession) {
                void vscode.debug.stopDebugging();
            }
        }
        void updateNativeViewportLayout(this.extensionUri.fsPath, {
            hostTitleMarker: this.zeroWidthMarker,
            relX: 0,
            relY: 0,
            width: 0,
            height: 0,
            webviewW: 0,
            webviewH: 0,
            dpr: 1,
            useFallbackGeometry: true,
            visible: false,
        });
        if (!this.disposed) {
            this.tabModeEmitter.fire(false);
        }
    }

    private ensureValidActiveSession(): void {
        const sessions = this.processManager.getSessions();
        const running = sessions.filter(s => s.state === 'running');
        if (running.length === 0) {
            if (this.activeSessionId && !sessions.some(s => s.id === this.activeSessionId)) {
                this.activeSessionId = sessions[sessions.length - 1]?.id;
            }
            return;
        }
        if (!this.activeSessionId || !running.some(s => s.id === this.activeSessionId)) {
            const dockedRunning = running.find(s => s.docked || s.mcdkPid <= 0);
            this.activeSessionId = (dockedRunning ?? running[running.length - 1]).id;
        }
    }

    private resolveCurrentNlkDeviceId(explicitDeviceId?: unknown): string | undefined {
        if (typeof explicitDeviceId === 'string' && explicitDeviceId) {
            return explicitDeviceId;
        }
        return extractNetherLinkDeviceId(this.activeSessionId);
    }

    private isDeviceStreaming(deviceId?: string): boolean {
        if (!deviceId) {
            return this.streamingActiveDevices.size > 0;
        }
        return this.streamingActiveDevices.has(deviceId);
    }

    private async handleWebviewMessage(msg: any): Promise<void> {
        if (!msg || typeof msg.type !== 'string') {
            return;
        }

        switch (msg.type) {
            case 'ready': {
                this.ensureValidActiveSession();
                this.postSessionsState();
                void this.postDebugKeybindings();
                if (this.netherLinkManager && this.panel) {
                    void this.panel.webview.postMessage({
                        type: 'netherlinkState',
                        snapshot: this.netherLinkManager.getSnapshot(),
                    });
                    const endpoint = await this.netherLinkManager.getStreamEndpoint().catch(() => null);
                    if (endpoint && this.panel) {
                        void this.panel.webview.postMessage({
                            type: 'netherlinkStreamEndpoint',
                            endpoint,
                        });
                    }
                }
                await this.syncAllGameDockModes();
                break;
            }
            case 'netherlinkStreamStatus': {
                const devId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                if (devId) {
                    if (msg.active) {
                        this.streamingActiveDevices.add(devId);
                    } else {
                        this.streamingActiveDevices.delete(devId);
                        if (msg.fallbackCapture) {
                            await this.captureAndPostNetherLinkFrame(devId);
                        }
                    }
                }
                break;
            }
            case 'netherlinkInstallApk': {
                if (this.netherLinkManager) {
                    try {
                        await this.netherLinkManager.installOrExportApk();
                    } catch (err) {
                        this.postNetherLinkError(err);
                    }
                }
                break;
            }
            case 'netherlinkHotReloadShortcut': {
                if (!this.netherLinkManager || typeof msg.kind !== 'string') {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                try {
                    if (msg.kind === 'crossPlatformSync') {
                        await this.netherLinkManager.syncMods('auto');
                    } else if (msg.kind === 'scripts') {
                        await this.netherLinkManager.syncMods('python');
                    } else if (msg.kind === 'addons') {
                        await this.netherLinkManager.syncMods('addons');
                    } else if (msg.kind === 'world') {
                        await this.netherLinkManager.reloadGame('world', deviceId);
                    }
                    if (!this.isDeviceStreaming(deviceId)) {
                        await this.delayAndCapture(deviceId, 220);
                    }
                } catch (err) {
                    this.postNetherLinkError(err);
                }
                break;
            }
            case 'metrics': {
                const m = this.parseMetrics(msg);
                if (!m) {
                    return;
                }
                this.lastMetrics = m;
                await this.pushLayoutToNative();
                break;
            }
            case 'selectSession': {
                if (typeof msg.sessionId === 'string') {
                    this.selectActiveSession(msg.sessionId);
                    this.activeSessionEmitter.fire(msg.sessionId);
                }
                break;
            }
            case 'stopSession': {
                if (typeof msg.sessionId === 'string') {
                    this.stopSessionAndCloseTabIfLast(msg.sessionId);
                }
                break;
            }
            case 'netherlinkCapture': {
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                await this.captureAndPostNetherLinkFrame(deviceId);
                break;
            }
            case 'netherlinkTap': {
                if (!this.netherLinkManager || typeof msg.x !== 'number' || typeof msg.y !== 'number') {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                const holdMs = typeof msg.holdMs === 'number' ? msg.holdMs : undefined;
                try {
                    await this.netherLinkManager.sendTouchTap(msg.x, msg.y, holdMs, deviceId);
                    if (!this.isDeviceStreaming(deviceId)) {
                        await this.delayAndCapture(deviceId, 150);
                    }
                } catch (err) {
                    this.postNetherLinkError(err);
                }
                break;
            }
            case 'netherlinkSwipe': {
                if (
                    !this.netherLinkManager ||
                    typeof msg.x1 !== 'number' ||
                    typeof msg.y1 !== 'number' ||
                    typeof msg.x2 !== 'number' ||
                    typeof msg.y2 !== 'number'
                ) {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                const durationMs = typeof msg.durationMs === 'number' ? msg.durationMs : 300;
                try {
                    await this.netherLinkManager.sendTouchSwipe(msg.x1, msg.y1, msg.x2, msg.y2, durationMs, deviceId);
                    if (!this.isDeviceStreaming(deviceId)) {
                        await this.delayAndCapture(deviceId, 160);
                    }
                } catch (err) {
                    this.postNetherLinkError(err);
                }
                break;
            }
            case 'netherlinkKeyControl': {
                if (!this.netherLinkManager || typeof msg.kind !== 'string') {
                    return;
                }
                this.enqueueKeyControl({
                    deviceId: this.resolveCurrentNlkDeviceId(msg.deviceId),
                    kind: msg.kind,
                    direction: msg.direction,
                    dPitch: typeof msg.dPitch === 'number' ? msg.dPitch : undefined,
                    dYaw: typeof msg.dYaw === 'number' ? msg.dYaw : undefined,
                    keyName: typeof msg.keyName === 'string' ? msg.keyName : undefined,
                    durationMs: typeof msg.durationMs === 'number' ? msg.durationMs : undefined,
                });
                break;
            }
            case 'netherlinkKeyRelease': {
                this.pendingKeyControl = undefined;
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                void this.netherLinkManager?.cancelActiveInput(deviceId);
                break;
            }
            case 'netherlinkQueryUi': {
                if (!this.netherLinkManager || !this.panel) {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                try {
                    const uiResult = await this.netherLinkManager.queryUiTree({
                        text: typeof msg.text === 'string' ? msg.text : undefined,
                        all: Boolean(msg.all),
                        screen: typeof msg.screen === 'string' ? msg.screen : undefined,
                        limit: typeof msg.limit === 'number' ? msg.limit : 80,
                        deviceId,
                    });
                    await this.panel.webview.postMessage({ type: 'netherlinkUiTree', data: uiResult });
                } catch (err) {
                    this.postNetherLinkError(err);
                }
                break;
            }
            case 'netherlinkClickUi': {
                if (!this.netherLinkManager || !this.panel) {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                try {
                    await this.netherLinkManager.clickUiControl({
                        path: typeof msg.path === 'string' ? msg.path : undefined,
                        text: typeof msg.text === 'string' ? msg.text : undefined,
                        screen: typeof msg.screen === 'string' ? msg.screen : undefined,
                        deviceId,
                    });
                    if (!this.isDeviceStreaming(deviceId)) {
                        await this.delayAndCapture(deviceId, 180);
                    }
                    const uiResult = await this.netherLinkManager
                        .queryUiTree({ all: Boolean(msg.all), deviceId })
                        .catch(() => null);
                    if (uiResult && this.panel) {
                        await this.panel.webview.postMessage({ type: 'netherlinkUiTree', data: uiResult });
                    }
                } catch (err) {
                    this.postNetherLinkError(err);
                }
                break;
            }
            case 'netherlinkExec': {
                if (!this.netherLinkManager || !this.panel) {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId);
                const side = msg.side === 'server' ? 'server' : 'client';
                const code = typeof msg.code === 'string' ? msg.code : '';
                try {
                    const result = await this.netherLinkManager.executePython(side, code, deviceId);
                    await this.panel.webview.postMessage({
                        type: 'netherlinkExecResult',
                        result,
                        formatted: formatNlkExecOutput(result),
                    });
                } catch (err) {
                    this.postNetherLinkError(err);
                }
                break;
            }
        }
    }

    private enqueueKeyControl(payload: PendingKeyControlPayload): void {
        if (this.keyControlInFlight) {
            this.pendingKeyControl = payload;
            return;
        }
        void this.drainKeyControlLoop(payload);
    }

    private async drainKeyControlLoop(initial: PendingKeyControlPayload): Promise<void> {
        if (!this.netherLinkManager) {
            return;
        }
        this.keyControlInFlight = true;
        let current: PendingKeyControlPayload | undefined = initial;
        try {
            while (current && !this.disposed && this.panel) {
                const task = current;
                current = undefined;
                try {
                    await this.executeSingleKeyControl(task);
                    if (!this.isDeviceStreaming(task.deviceId)) {
                        void this.captureAndPostNetherLinkFrame(task.deviceId);
                    }
                } catch (err) {
                    const text = err instanceof Error ? err.message : String(err);
                    if (!isBenignKeyControlError(text)) {
                        this.postNetherLinkError(err);
                    }
                }
                if (this.pendingKeyControl) {
                    current = this.pendingKeyControl;
                    this.pendingKeyControl = undefined;
                }
            }
        } finally {
            this.keyControlInFlight = false;
        }
    }

    private async executeSingleKeyControl(task: PendingKeyControlPayload): Promise<void> {
        if (!this.netherLinkManager) {
            return;
        }
        switch (task.kind) {
            case 'move':
                if (task.direction) {
                    await this.netherLinkManager.sendGameControlAction(
                        'move',
                        [task.direction],
                        task.durationMs ?? 380,
                        task.deviceId
                    );
                }
                break;
            case 'jump':
                await this.netherLinkManager.sendGameControlAction('jump', [], undefined, task.deviceId);
                break;
            case 'back':
                await this.netherLinkManager.sendGameControlAction('back', [], undefined, task.deviceId);
                break;
            case 'key':
                if (task.keyName) {
                    await this.netherLinkManager.sendGameControlAction(
                        'key',
                        [task.keyName],
                        task.durationMs ?? 80,
                        task.deviceId
                    );
                }
                break;
            case 'lookDelta':
                await this.netherLinkManager.rotateLookBy(task.dPitch ?? 0, task.dYaw ?? 0, task.deviceId);
                break;
        }
    }

    private async delayAndCapture(deviceId: string | undefined, delayMs: number): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        await this.captureAndPostNetherLinkFrame(deviceId);
    }

    private async captureAndPostNetherLinkFrame(deviceId?: string): Promise<void> {
        if (!this.netherLinkManager || !this.panel || this.captureInFlight) {
            return;
        }
        const snap = this.netherLinkManager.getSnapshot();
        const target = deviceId
            ? snap.devices.find(d => d.id === deviceId)
            : snap.devices.find(d => d.online && d.game?.phase === 'in_world');
        if (!target || !target.online || target.game?.phase !== 'in_world') {
            return;
        }
        this.captureInFlight = true;
        try {
            const frame = await this.netherLinkManager.captureScreen(1280, target.id);
            if (this.panel) {
                await this.panel.webview.postMessage({
                    type: 'netherlinkFrame',
                    deviceId: target.id,
                    frame,
                });
            }
        } catch {
            // 自动流式抓帧偶发超时静默忽略，避免打断游戏操作
        } finally {
            this.captureInFlight = false;
        }
    }

    private postNetherLinkError(err: unknown): void {
        if (!this.panel) {
            return;
        }
        const text = err instanceof Error ? err.message : String(err);
        void this.panel.webview.postMessage({
            type: 'netherlinkActionError',
            error: text,
        });
    }

    private parseMetrics(msg: any): WebviewViewportMetrics | undefined {
        if (
            typeof msg.anchorLeft !== 'number' ||
            typeof msg.anchorTop !== 'number' ||
            typeof msg.anchorWidth !== 'number' ||
            typeof msg.anchorHeight !== 'number' ||
            typeof msg.webviewWidth !== 'number' ||
            typeof msg.webviewHeight !== 'number'
        ) {
            return undefined;
        }
        const dpr = typeof msg.dpr === 'number' && msg.dpr > 0.25 ? msg.dpr : 1;
        return {
            anchorLeft: Math.round(msg.anchorLeft * dpr),
            anchorTop: Math.round(msg.anchorTop * dpr),
            anchorWidth: Math.round(msg.anchorWidth * dpr),
            anchorHeight: Math.round(msg.anchorHeight * dpr),
            webviewWidth: Math.round(webviewWidthSafe(msg.webviewWidth) * dpr),
            webviewHeight: Math.round(webviewWidthSafe(msg.webviewHeight) * dpr),
            dpr,
        };
    }

    private async pushLayoutToNative(): Promise<void> {
        if (!this.panel) {
            return;
        }
        const m = this.lastMetrics;
        const isLocalPcTabActive = !extractNetherLinkDeviceId(this.activeSessionId);
        const visible = this.panel.visible === true && isLocalPcTabActive;
        if (!m) {
            await updateNativeViewportLayout(this.extensionUri.fsPath, {
                hostTitleMarker: this.zeroWidthMarker,
                relX: 0,
                relY: 0,
                width: 0,
                height: 0,
                webviewW: 0,
                webviewH: 0,
                dpr: 1,
                useFallbackGeometry: true,
                visible: false,
            });
            return;
        }

        await updateNativeViewportLayout(this.extensionUri.fsPath, {
            hostTitleMarker: this.zeroWidthMarker,
            relX: m.anchorLeft,
            relY: m.anchorTop,
            width: m.anchorWidth,
            height: m.anchorHeight,
            webviewW: m.webviewWidth,
            webviewH: m.webviewHeight,
            dpr: m.dpr,
            useFallbackGeometry: true,
            visible,
        });
    }

    private async syncAllGameDockModes(): Promise<void> {
        const sessions = this.processManager.getSessions();
        const panelOpen = Boolean(this.panel);

        for (const session of sessions) {
            if (session.state !== 'running' || session.mcdkPid <= 0) {
                continue;
            }
            if (!session.docked || !panelOpen) {
                await setNativeViewportGameMode(
                    this.extensionUri.fsPath,
                    session.mcdkPid,
                    NativeViewportDockMode.Standalone
                );
            } else if (session.id === this.activeSessionId) {
                await setNativeViewportGameMode(
                    this.extensionUri.fsPath,
                    session.mcdkPid,
                    NativeViewportDockMode.DockedActive
                );
            } else {
                await setNativeViewportGameMode(
                    this.extensionUri.fsPath,
                    session.mcdkPid,
                    NativeViewportDockMode.DockedHidden
                );
            }
        }
        await this.pushLayoutToNative();
    }

    private postSessionsState(): void {
        if (!this.panel) {
            return;
        }
        const sessions: ManagedSessionSnapshot[] = this.processManager.getSessions();
        void this.panel.webview.postMessage({
            type: 'sessionsState',
            sessions,
            activeSessionId: this.activeSessionId ?? null,
        });
    }

    private async postDebugKeybindings(): Promise<void> {
        if (!this.panel) {
            return;
        }
        try {
            await this.panel.webview.postMessage({
                type: 'debugKeybindings',
                debugOptions: getGlobalSettings().debugKeybindings,
            });
        } catch {
            // 忽略读取瞬时错误
        }
    }

    private getHtml(webview: vscode.Webview): string {
        const nonce = getNonce();
        const lang = vscode.env.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
        const webviewPath = vscode.Uri.joinPath(this.extensionUri, 'out', 'webview');
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.css'));
        const codiconsUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'codicons', 'codicon.css'));

        return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data: blob:; connect-src ws://127.0.0.1:*;">
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Minecraft 游戏视口</title>
<link href="${codiconsUri}" rel="stylesheet" />
<link href="${styleUri}" rel="stylesheet" />
</head>
<body data-view="game-viewport">
  <div id="root"></div>
  <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
</body>
</html>`;
    }
}

function webviewWidthSafe(val: number): number {
    return Number.isFinite(val) && val > 0 ? val : 0;
}
