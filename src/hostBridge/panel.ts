import * as vscode from 'vscode';
import * as path from 'path';
import {
    buildDebugFunctionInvocation,
    DebugFunctionService,
    validateSavedFunction
} from '../debugFunctions';
import {
    formatNlkExecOutput,
    isNlkGamePhaseLive,
    NetherLinkManager
} from '../netherlink';
import { getNonce } from '../utils';
import { HostBridgeManager } from './manager';
import { LatestOperationQueue } from './latestOperationQueue';
import { HostBridgeRpcError } from './server';
import {
    DisposableLike,
    GameSessionBridgeLike,
    HostBridgeSessionSummary,
    HostBridgeSnapshot
} from './types';
import { PythonProfilerController } from './pythonProfilerController';
import { PythonMemoryProfilerController } from './pythonMemoryProfilerController';
import { NativeProfilerController } from './nativeProfilerController';
import { PerfLimiterController } from '../perfLimiter';
import {
    buildUiDebuggerChildrenCode,
    buildUiDebuggerNodeCode,
    buildUiDebuggerPickerDisableCode,
    buildUiDebuggerPickerEnableCode,
    buildUiDebuggerPickerPollCode,
    buildUiDebuggerPickerSelectCode,
    buildUiDebuggerPropertyCode,
    buildUiDebuggerRevealCode,
    buildUiDebuggerScreensCode,
    buildUiDebuggerVisibilityCode,
    parseUiDebuggerChildren,
    parseUiDebuggerNode,
    parseUiDebuggerReveal,
    parseUiDebuggerScreens,
    UI_DEBUGGER_PAGE_SIZE
} from './uiDebugger';

const NETHERLINK_SESSION_PREFIX = 'netherlink-';

function extractNetherLinkDeviceId(sessionId: string): string | undefined {
    if (sessionId.startsWith(NETHERLINK_SESSION_PREFIX)) {
        const id = sessionId.slice(NETHERLINK_SESSION_PREFIX.length);
        return id || undefined;
    }
    return undefined;
}

interface UiPickerRuntime {
    connectionGeneration: number;
    timer: NodeJS.Timeout;
    busy: boolean;
    failures: number;
    polls: number;
    webview: vscode.Webview;
}

export class GameDebuggerPanel implements vscode.Disposable {
    private panel?: vscode.WebviewPanel;
    private bridgeSubscription?: DisposableLike;
    private netherLinkSubscription?: vscode.Disposable;
    private messageSubscription?: vscode.Disposable;
    private panelDisposeSubscription?: vscode.Disposable;
    private panelViewStateSubscription?: vscode.Disposable;
    private debugFunctionService?: DebugFunctionService;
    private readonly uiPickers = new Map<string, UiPickerRuntime>();
    private readonly uiPickerQueue = new LatestOperationQueue();
    private readonly uiPropertyQueue = new LatestOperationQueue();
    private pythonProfilerController?: PythonProfilerController;
    private pythonMemoryProfilerController?: PythonMemoryProfilerController;
    private nativeProfilerController?: NativeProfilerController;
    private perfLimiterController?: PerfLimiterController;
    private pendingToolId?: string;
    private releasePromise: Promise<void> = Promise.resolve();

    private readonly sessionBridge: GameSessionBridgeLike = {
        getSnapshot: () => this.buildCombinedSnapshot(),
        executeCode: (sessionId, code, isClient = true) => this.executeSessionCode(sessionId, code, isClient, false),
    };

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly hostBridgeManager: HostBridgeManager,
        private readonly netherLinkManager?: NetherLinkManager
    ) {}

    private buildCombinedSnapshot(pcBase?: HostBridgeSnapshot): HostBridgeSnapshot {
        const base = pcBase ?? this.hostBridgeManager.getSnapshot();
        const pcSessions: HostBridgeSessionSummary[] = base.sessions.map(s => ({
            ...s,
            platform: 'pc',
        }));
        if (!this.netherLinkManager) {
            return {
                ...base,
                sessions: pcSessions,
            };
        }

        const nlkSnap = this.netherLinkManager.getSnapshot();
        const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
        const peSessions: HostBridgeSessionSummary[] = [];
        for (const dev of nlkSnap.devices) {
            if (!dev.online || !isNlkGamePhaseLive(dev.game?.phase)) {
                continue;
            }
            const inWorld = dev.game?.phase === 'in_world';
            const generation = typeof dev.game?.world_epoch === 'number' && dev.game.world_epoch > 0
                ? dev.game.world_epoch
                : 1;
            peSessions.push({
                id: `${NETHERLINK_SESSION_PREFIX}${dev.id}`,
                registrationId: `${NETHERLINK_SESSION_PREFIX}${dev.id}`,
                platform: dev.isApkTranslator
                    ? 'apk_translator'
                    : dev.isRemotePc
                      ? 'remote_pc'
                      : dev.isEmulator
                        ? 'emulator'
                        : 'phone',
                deviceLabel: dev.name,
                connected: true,
                state: inWorld ? 'game_ready' : 'process_started',
                stateSequence: generation,
                connectionGeneration: generation,
                startedAt: typeof dev.game?.started_at === 'number' && dev.game.started_at > 0
                    ? new Date(dev.game.started_at).toISOString()
                    : undefined,
                minecraftPid: typeof dev.game?.pid === 'number' && dev.game.pid > 0 ? dev.game.pid : undefined,
                projectRoot: workspacePath,
                worldName: dev.game?.world_name || dev.name,
                worldFolderName: dev.game?.world_id ?? undefined,
                gameIpcConnected: inWorld,
                debugCapabilityEnabled: true,
                methods: [
                    {
                        name: 'game/code/execute',
                        modes: ['request'],
                        gameAvailability: 'ready',
                    },
                ],
            });
        }

        return {
            status: base.status === 'idle' && peSessions.length > 0 ? 'listening' : base.status,
            port: base.port,
            error: base.error,
            sessions: [...pcSessions, ...peSessions],
        };
    }

    private async executeSessionCode(
        sessionId: string,
        code: string,
        isClient: boolean,
        formatInteractiveOutput: boolean
    ): Promise<unknown> {
        const deviceId = extractNetherLinkDeviceId(sessionId);
        if (!deviceId) {
            return this.hostBridgeManager.executeCode(sessionId, code, isClient);
        }
        if (!this.netherLinkManager) {
            throw new Error('Cross-platform connector is unavailable');
        }
        const execRes = await this.netherLinkManager.executePython(
            isClient ? 'client' : 'server',
            code,
            deviceId
        );
        if (!execRes.ok || execRes.exception) {
            const detail =
                execRes.exception?.traceback ||
                (execRes.exception ? `${execRes.exception.type}: ${execRes.exception.message}` : 'Python execution failed');
            const prefix = execRes.stdout && execRes.stdout.trim() ? `${execRes.stdout.trim()}\n` : '';
            throw new Error(`${prefix}${detail}`);
        }
        if (formatInteractiveOutput) {
            const hasPrintOut = Boolean(
                (execRes.stdout && execRes.stdout.trim()) || (execRes.stderr && execRes.stderr.trim())
            );
            if (hasPrintOut) {
                return formatNlkExecOutput(execRes);
            }
        }
        return execRes.value;
    }

    public show(initialToolId?: string): void {
        if (initialToolId) {
            this.pendingToolId = initialToolId;
        }
        if (this.panel) {
            this.panel.reveal(this.panel.viewColumn, false);
            if (this.pendingToolId) {
                const toolId = this.pendingToolId;
                this.pendingToolId = undefined;
                void this.panel.webview.postMessage({ type: 'selectDebugTool', toolId });
            }
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'mcdev-tools.gameDebugger',
            'MCDevBench - 游戏调试',
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                enableFindWidget: true,
                retainContextWhenHidden: true,
                localResourceRoots: [this.extensionUri]
            }
        );
        this.panel = panel;
        this.pythonProfilerController = new PythonProfilerController(this.sessionBridge);
        panel.iconPath = {
            light: vscode.Uri.joinPath(this.extensionUri, 'images', 'mcdb-tab-light.svg'),
            dark: vscode.Uri.joinPath(this.extensionUri, 'images', 'mcdb-tab-dark.svg'),
        };
        panel.webview.html = this.getHtml(panel.webview);
        this.netherLinkManager?.setPollingActive('game-debugger', panel.visible);

        const pushCombinedSnapshot = (pcBase?: HostBridgeSnapshot) => {
            const snapshot = this.buildCombinedSnapshot(pcBase);
            this.reconcileUiPickers(snapshot);
            this.pythonProfilerController?.reconcile(snapshot);
            this.pythonMemoryProfilerController?.reconcile(snapshot);
            this.nativeProfilerController?.reconcile(snapshot);
            void panel.webview.postMessage({ type: 'hostBridgeState', snapshot });
        };

        this.messageSubscription = panel.webview.onDidReceiveMessage(message => {
            void this.handleMessage(panel.webview, message);
        });
        this.bridgeSubscription = this.hostBridgeManager.onDidChange(pcSnapshot => {
            pushCombinedSnapshot(pcSnapshot);
        });
        if (this.netherLinkManager) {
            this.netherLinkSubscription = this.netherLinkManager.onDidChangeState(() => {
                pushCombinedSnapshot();
            });
        }
        this.panelDisposeSubscription = panel.onDidDispose(() => this.releasePanel());
        this.panelViewStateSubscription = panel.onDidChangeViewState(event => {
            const visible = event.webviewPanel.visible;
            this.netherLinkManager?.setPollingActive('game-debugger', visible);
            this.nativeProfilerController?.setPanelVisible(visible);
            this.perfLimiterController?.setPanelVisible(visible);
            void panel.webview.postMessage({ type: 'debuggerPanelVisibility', visible });
        });
    }

    public dispose(): void {
        const panel = this.panel;
        void this.releasePanel();
        panel?.dispose();
    }

    public async disposeAsync(): Promise<void> {
        const panel = this.panel;
        const release = this.releasePanel();
        panel?.dispose();
        await release;
        await this.releasePromise;
    }

    private releasePanel(): Promise<void> {
        this.netherLinkManager?.setPollingActive('game-debugger', false);
        const pickerCleanup = this.disposeUiPickersAsync();
        const pythonProfilerController = this.pythonProfilerController;
        const pythonMemoryProfilerController = this.pythonMemoryProfilerController;
        const nativeProfilerController = this.nativeProfilerController;
        const perfLimiterController = this.perfLimiterController;
        this.pythonProfilerController = undefined;
        this.pythonMemoryProfilerController = undefined;
        this.nativeProfilerController = undefined;
        this.perfLimiterController = undefined;
        this.pendingToolId = undefined;
        this.messageSubscription?.dispose();
        this.messageSubscription = undefined;
        this.bridgeSubscription?.dispose();
        this.bridgeSubscription = undefined;
        this.netherLinkSubscription?.dispose();
        this.netherLinkSubscription = undefined;
        this.panelDisposeSubscription?.dispose();
        this.panelDisposeSubscription = undefined;
        this.panelViewStateSubscription?.dispose();
        this.panelViewStateSubscription = undefined;
        this.debugFunctionService?.dispose();
        this.debugFunctionService = undefined;
        this.panel = undefined;

        const cleanup = Promise.all([
            pickerCleanup,
            pythonProfilerController?.disposeAsync(),
            pythonMemoryProfilerController?.disposeAsync(),
            nativeProfilerController?.disposeAsync(),
            perfLimiterController?.disposeAsync()
        ]).then(() => undefined);
        this.releasePromise = Promise.allSettled([this.releasePromise, cleanup]).then(results => {
            for (const result of results) {
                if (result.status === 'rejected') {
                    console.error('Failed to release the game debugger panel', result.reason);
                }
            }
        });
        return this.releasePromise;
    }

    private async handleMessage(webview: vscode.Webview, message: any): Promise<void> {
        if (message?.type === 'ready') {
            await this.postState(webview);
            return;
        }
        if (message?.type === 'hostBridgeRefresh') {
            await Promise.all([
                this.hostBridgeManager.refreshSessions(),
                this.netherLinkManager?.refreshStatus(false).catch(() => undefined),
            ]);
            await this.postState(webview);
            return;
        }
        if (typeof message?.type === 'string' && message.type.startsWith('debugFunction')) {
            await this.handleDebugFunctionMessage(webview, message);
            return;
        }
        if (typeof message?.type === 'string' && message.type.startsWith('uiDebugger')) {
            await this.handleUiDebuggerMessage(webview, message);
            return;
        }
        if (typeof message?.type === 'string' && message.type.startsWith('pythonProfiler')) {
            await this.pythonProfilerController?.handleMessage(webview, message);
            return;
        }
        if (typeof message?.type === 'string' && message.type.startsWith('pythonMemoryProfiler')) {
            const controller = this.pythonMemoryProfilerController ??= new PythonMemoryProfilerController(
                this.sessionBridge
            );
            await controller.handleMessage(webview, message);
            return;
        }
        if (typeof message?.type === 'string' && message.type.startsWith('nativeProfiler')) {
            const controller = this.nativeProfilerController ??= new NativeProfilerController(
                this.extensionUri.fsPath,
                this.hostBridgeManager
            );
            controller.setPanelVisible(this.panel?.visible ?? true);
            await controller.handleMessage(webview, message);
            return;
        }
        if (typeof message?.type === 'string' && message.type.startsWith('perfLimiter')) {
            const controller = this.perfLimiterController ??= new PerfLimiterController(
                this.extensionUri.fsPath
            );
            controller.setPanelVisible(this.panel?.visible ?? true);
            await controller.handleMessage(webview, message);
            return;
        }
        if (message?.type !== 'hostBridgeExecute') {
            return;
        }

        const requestId = typeof message.requestId === 'string' && message.requestId.length <= 128
            ? message.requestId
            : '';
        const sessionId = typeof message.sessionId === 'string' && message.sessionId.length <= 128
            ? message.sessionId
            : '';
        const code = typeof message.code === 'string' ? message.code : '';
        const isClient = message.isClient !== false;
        if (!requestId || !sessionId) {
            return;
        }

        try {
            const result = await this.executeSessionCode(sessionId, code, isClient, true);
            await webview.postMessage({
                type: 'hostBridgeExecutionResult',
                requestId,
                sessionId,
                isClient,
                ok: true,
                result
            });
        } catch (error) {
            const rpcError = error instanceof HostBridgeRpcError ? error : undefined;
            await webview.postMessage({
                type: 'hostBridgeExecutionResult',
                requestId,
                sessionId,
                isClient,
                ok: false,
                error: {
                    code: rpcError?.symbolicCode,
                    rpcCode: rpcError?.rpcCode,
                    message: error instanceof Error ? error.message : String(error)
                }
            });
        }
    }

    private async handleUiDebuggerMessage(webview: vscode.Webview, message: any): Promise<void> {
        const requestId = readBoundedString(message.requestId, 128);
        const sessionId = readBoundedString(message.sessionId, 128);
        const connectionGeneration = Number.isInteger(message.connectionGeneration)
            ? Number(message.connectionGeneration)
            : -1;
        if (!requestId || !sessionId || connectionGeneration < 0) {
            return;
        }

        const session = this.sessionBridge.getSnapshot().sessions.find(item => item.id === sessionId);
        if (!session || session.connectionGeneration !== connectionGeneration) {
            await this.postUiDebuggerError(
                webview, requestId, message.type, sessionId, connectionGeneration,
                'The selected game connection has changed'
            );
            return;
        }

        try {
            switch (message.type) {
                case 'uiDebuggerScreens': {
                    const result = await this.sessionBridge.executeCode(
                        sessionId, buildUiDebuggerScreensCode(), true
                    );
                    await webview.postMessage({
                        type: 'uiDebuggerScreensResult', requestId, sessionId, connectionGeneration,
                        screens: parseUiDebuggerScreens(result)
                    });
                    return;
                }
                case 'uiDebuggerChildren': {
                    const screen = readBoundedString(message.screen, 512);
                    const parentPath = readBoundedString(message.parentPath, 4096, true);
                    const offset = Number.isInteger(message.offset) ? Number(message.offset) : 0;
                    if (!screen || parentPath === undefined) {
                        throw new Error('Invalid UI tree path');
                    }
                    const code = buildUiDebuggerChildrenCode(
                        screen, parentPath, offset, UI_DEBUGGER_PAGE_SIZE
                    );
                    const result = await this.sessionBridge.executeCode(sessionId, code, true);
                    await webview.postMessage({
                        type: 'uiDebuggerChildrenResult', requestId, sessionId, connectionGeneration,
                        screen, parentPath,
                        ...parseUiDebuggerChildren(result, parentPath, offset)
                    });
                    return;
                }
                case 'uiDebuggerNode': {
                    const screen = readBoundedString(message.screen, 512);
                    const nodePath = readBoundedString(message.path, 4096);
                    if (!screen || !nodePath) {
                        throw new Error('Invalid UI node path');
                    }
                    const result = await this.sessionBridge.executeCode(
                        sessionId, buildUiDebuggerNodeCode(screen, nodePath), true
                    );
                    await webview.postMessage({
                        type: 'uiDebuggerNodeResult', requestId, sessionId, connectionGeneration,
                        node: parseUiDebuggerNode(result, screen, nodePath)
                    });
                    return;
                }
                case 'uiDebuggerSetVisibility': {
                    const screen = readBoundedString(message.screen, 512);
                    const nodePath = readBoundedString(message.path, 4096);
                    if (!screen || !nodePath || typeof message.visible !== 'boolean') {
                        throw new Error('Invalid UI visibility update');
                    }
                    const result = await this.sessionBridge.executeCode(
                        sessionId,
                        buildUiDebuggerVisibilityCode(screen, nodePath, message.visible),
                        true
                    );
                    await webview.postMessage({
                        type: 'uiDebuggerVisibilityResult', requestId, sessionId, connectionGeneration,
                        screen, path: nodePath, visible: result === true
                    });
                    return;
                }
                case 'uiDebuggerSetProperty': {
                    const screen = readBoundedString(message.screen, 512);
                    const nodePath = readBoundedString(message.path, 4096);
                    const property = readBoundedString(message.property, 64);
                    if (!screen || !nodePath || !property) {
                        throw new Error('Invalid UI property update');
                    }
                    const code = buildUiDebuggerPropertyCode(screen, nodePath, property, message.value);
                    const queueKey = JSON.stringify([
                        sessionId, connectionGeneration, screen, nodePath, property
                    ]);
                    let value: unknown;
                    await this.uiPropertyQueue.runLatest(queueKey, async () => {
                        this.assertUiDebuggerSession(sessionId, connectionGeneration);
                        value = await this.sessionBridge.executeCode(sessionId, code, true);
                    });
                    await webview.postMessage({
                        type: 'uiDebuggerPropertyResult', requestId, sessionId, connectionGeneration,
                        screen, path: nodePath, property, value
                    });
                    return;
                }
                case 'uiDebuggerPickerMode': {
                    const mode = message.mode === 'select' || message.mode === 'layout'
                        ? message.mode
                        : 'off';
                    if (mode !== 'off' && extractNetherLinkDeviceId(sessionId)) {
                        throw new Error('The native UI overlay picker is only supported on Windows PC sessions');
                    }
                    this.uiPickerQueue.invalidateLatest(sessionId);
                    await this.uiPickerQueue.run(sessionId, async () => {
                        try {
                            this.assertUiDebuggerSession(sessionId, connectionGeneration);
                            if (mode !== 'off') {
                                const result = await this.sessionBridge.executeCode(
                                    sessionId, buildUiDebuggerPickerEnableCode(mode === 'layout'), true
                                );
                                if (result !== true) {
                                    throw new Error('The native UI picker is unavailable in this game build');
                                }
                                this.assertUiDebuggerSession(sessionId, connectionGeneration);
                                this.startUiPicker(webview, sessionId, connectionGeneration);
                            } else {
                                await this.stopUiPicker(sessionId, true);
                            }
                        } catch (error) {
                            await this.stopUiPicker(sessionId, true, true);
                            throw error;
                        }
                    });
                    await webview.postMessage({
                        type: 'uiDebuggerPickerModeResult', requestId, sessionId, connectionGeneration,
                        mode
                    });
                    return;
                }
                case 'uiDebuggerPickerSelect': {
                    const screen = readBoundedString(message.screen, 512);
                    const nodePath = readBoundedString(message.path, 4096);
                    if (!screen || !nodePath) {
                        throw new Error('Invalid UI node path');
                    }
                    await this.uiPickerQueue.runLatest(sessionId, async () => {
                        this.assertUiDebuggerSession(sessionId, connectionGeneration);
                        const picker = this.uiPickers.get(sessionId);
                        if (picker?.connectionGeneration !== connectionGeneration) {
                            throw new Error('Enable the native UI picker before selecting a node');
                        }
                        await this.sessionBridge.executeCode(
                            sessionId,
                            buildUiDebuggerPickerSelectCode(screen, nodePath),
                            true
                        );
                    });
                    await webview.postMessage({
                        type: 'uiDebuggerPickerSelectResult', requestId, sessionId, connectionGeneration,
                        screen, path: nodePath
                    });
                    return;
                }
                case 'uiDebuggerReveal': {
                    const screen = readBoundedString(message.screen, 512);
                    const nodePath = readBoundedString(message.path, 4096);
                    if (!screen || !nodePath) {
                        throw new Error('Invalid UI reveal path');
                    }
                    const result = await this.sessionBridge.executeCode(
                        sessionId,
                        buildUiDebuggerRevealCode(screen, nodePath),
                        true
                    );
                    await webview.postMessage({
                        type: 'uiDebuggerRevealResult', requestId, sessionId, connectionGeneration,
                        screen, path: nodePath, pages: parseUiDebuggerReveal(result)
                    });
                    return;
                }
            }
        } catch (error) {
            await this.postUiDebuggerError(
                webview, requestId, message.type, sessionId, connectionGeneration,
                error instanceof Error ? error.message : String(error)
            );
        }
    }

    private startUiPicker(
        webview: vscode.Webview,
        sessionId: string,
        connectionGeneration: number
    ): void {
        const existing = this.uiPickers.get(sessionId);
        if (existing) {
            clearInterval(existing.timer);
        }
        const picker: UiPickerRuntime = {
            connectionGeneration,
            timer: undefined as unknown as NodeJS.Timeout,
            busy: false,
            failures: 0,
            polls: 0,
            webview
        };
        picker.timer = setInterval(() => {
            void this.pollUiPicker(sessionId, picker);
        }, 60);
        this.uiPickers.set(sessionId, picker);
    }

    private async pollUiPicker(sessionId: string, picker: UiPickerRuntime): Promise<void> {
        if (picker.busy || this.uiPickers.get(sessionId) !== picker) {
            return;
        }
        picker.busy = true;
        try {
            picker.polls += 1;
            const includeScreens = picker.polls % 8 === 0;
            const result = await this.sessionBridge.executeCode(
                sessionId, buildUiDebuggerPickerPollCode(includeScreens), true
            );
            picker.failures = 0;
            const eventEnvelope = includeScreens && Array.isArray(result) ? result[0] : result;
            if (includeScreens && Array.isArray(result)) {
                await picker.webview.postMessage({
                    type: 'uiDebuggerScreensEvent',
                    sessionId,
                    connectionGeneration: picker.connectionGeneration,
                    screens: parseUiDebuggerScreens(result[1])
                });
            }
            if (eventEnvelope !== null && eventEnvelope !== undefined) {
                const isResolvedEnvelope = Array.isArray(eventEnvelope)
                    && eventEnvelope.length === 3
                    && typeof eventEnvelope[2] === 'string';
                const event = isResolvedEnvelope ? eventEnvelope[0] : eventEnvelope;
                const screen = isResolvedEnvelope && typeof eventEnvelope[1] === 'string'
                    && eventEnvelope[1].length <= 512
                    ? eventEnvelope[1]
                    : undefined;
                const pickerPath = isResolvedEnvelope && eventEnvelope[2].length <= 4096
                    ? eventEnvelope[2]
                    : undefined;
                await picker.webview.postMessage({
                    type: 'uiDebuggerPickerEvent',
                    sessionId,
                    connectionGeneration: picker.connectionGeneration,
                    event,
                    screen,
                    path: pickerPath
                });
            }
        } catch (error) {
            picker.failures += 1;
            if (picker.failures >= 3) {
                await this.uiPickerQueue.run(
                    sessionId, () => this.stopUiPicker(sessionId, true, true)
                );
                await picker.webview.postMessage({
                    type: 'uiDebuggerPickerStopped',
                    sessionId,
                    connectionGeneration: picker.connectionGeneration,
                    message: error instanceof Error ? error.message : String(error)
                });
            }
        } finally {
            picker.busy = false;
        }
    }

    private async stopUiPicker(
        sessionId: string,
        cleanupGame: boolean,
        suppressCleanupError = false
    ): Promise<void> {
        this.uiPickerQueue.invalidateLatest(sessionId);
        const picker = this.uiPickers.get(sessionId);
        if (picker) {
            clearInterval(picker.timer);
            this.uiPickers.delete(sessionId);
        }
        if (cleanupGame && !extractNetherLinkDeviceId(sessionId)) {
            const cleanup = this.sessionBridge.executeCode(
                sessionId, buildUiDebuggerPickerDisableCode(), true
            );
            if (suppressCleanupError) {
                await cleanup.catch(() => undefined);
            } else {
                await cleanup;
            }
        }
    }

    private reconcileUiPickers(snapshot: HostBridgeSnapshot): void {
        for (const [sessionId, picker] of this.uiPickers) {
            const session = snapshot.sessions.find(item => item.id === sessionId);
            if (
                !session?.connected
                || session.state !== 'game_ready'
                || session.connectionGeneration !== picker.connectionGeneration
            ) {
                clearInterval(picker.timer);
                this.uiPickers.delete(sessionId);
                this.uiPickerQueue.invalidateLatest(sessionId);
                if (session?.connected && !extractNetherLinkDeviceId(sessionId)) {
                    void this.uiPickerQueue.run(sessionId, async () => {
                        await this.sessionBridge.executeCode(
                            sessionId, buildUiDebuggerPickerDisableCode(), true
                        ).catch(() => undefined);
                    });
                }
            }
        }
    }

    private async disposeUiPickersAsync(): Promise<void> {
        const cleanups: Promise<unknown>[] = [];
        const sessionIds = new Set([
            ...this.uiPickers.keys(),
            ...this.uiPickerQueue.keys()
        ]);
        for (const sessionId of sessionIds) {
            this.uiPickerQueue.invalidateLatest(sessionId);
            const picker = this.uiPickers.get(sessionId);
            if (picker) {
                clearInterval(picker.timer);
                this.uiPickers.delete(sessionId);
            }
            if (!extractNetherLinkDeviceId(sessionId)) {
                cleanups.push(this.uiPickerQueue.run(sessionId, async () => {
                    await this.sessionBridge.executeCode(
                        sessionId, buildUiDebuggerPickerDisableCode(), true
                    ).catch(() => undefined);
                }));
            }
        }
        await Promise.all(cleanups);
    }

    private assertUiDebuggerSession(sessionId: string, connectionGeneration: number): void {
        const session = this.sessionBridge.getSnapshot().sessions.find(item => item.id === sessionId);
        if (
            !session?.connected
            || session.state !== 'game_ready'
            || session.connectionGeneration !== connectionGeneration
        ) {
            throw new Error('The selected game connection has changed');
        }
    }

    private async postUiDebuggerError(
        webview: vscode.Webview,
        requestId: string,
        action: string,
        sessionId: string,
        connectionGeneration: number,
        message: string
    ): Promise<void> {
        await webview.postMessage({
            type: 'uiDebuggerError', requestId, action, sessionId, connectionGeneration, message
        });
    }

    private async handleDebugFunctionMessage(webview: vscode.Webview, message: any): Promise<void> {
        const requestId = typeof message.requestId === 'string' && message.requestId.length <= 128
            ? message.requestId
            : '';
        const sessionId = typeof message.sessionId === 'string' && message.sessionId.length <= 128
            ? message.sessionId
            : '';
        if (!requestId) {
            return;
        }
        const workspacePath = this.resolveWorkspacePath(sessionId);
        if (!workspacePath) {
            await this.postDebugFunctionError(webview, requestId, message.type, 'No project is available');
            return;
        }
        const service = this.debugFunctionService ??= new DebugFunctionService();

        try {
            switch (message.type) {
                case 'debugFunctionsLoad': {
                    const functions = await service.load(workspacePath);
                    await webview.postMessage({
                        type: 'debugFunctionsState', requestId, workspacePath, functions
                    });
                    return;
                }
                case 'debugFunctionsDiscover': {
                    const functions = await service.discover(workspacePath, message.force === true);
                    await webview.postMessage({
                        type: 'debugFunctionsDiscovered', requestId, workspacePath, functions
                    });
                    return;
                }
                case 'debugFunctionSave': {
                    const functions = await service.save(workspacePath, message.function);
                    await webview.postMessage({
                        type: 'debugFunctionsState', requestId, workspacePath, functions, saved: true
                    });
                    return;
                }
                case 'debugFunctionDelete': {
                    const id = typeof message.id === 'string' ? message.id : '';
                    const functions = await service.delete(workspacePath, id);
                    await webview.postMessage({
                        type: 'debugFunctionsState', requestId, workspacePath, functions, deletedId: id
                    });
                    return;
                }
                case 'debugFunctionExecute': {
                    if (!sessionId) {
                        throw new Error('Select a game session before running the function');
                    }
                    const saved = validateSavedFunction(message.function);
                    const runtimeArguments = isStringRecord(message.runtimeArguments)
                        ? message.runtimeArguments
                        : {};
                    const code = buildDebugFunctionInvocation(saved, runtimeArguments);
                    const result = await this.executeSessionCode(
                        sessionId,
                        code,
                        saved.target === 'client',
                        true
                    );
                    await webview.postMessage({
                        type: 'debugFunctionExecutionResult',
                        requestId,
                        sessionId,
                        functionId: saved.id,
                        ok: true,
                        result
                    });
                    return;
                }
                case 'debugFunctionOpenSource': {
                    await this.openDebugFunctionSource(
                        workspacePath,
                        typeof message.relativeFilePath === 'string' ? message.relativeFilePath : '',
                        Number.isInteger(message.line) ? Number(message.line) : 1
                    );
                    await webview.postMessage({ type: 'debugFunctionSourceOpened', requestId });
                    return;
                }
            }
        } catch (error) {
            if (message.type === 'debugFunctionExecute') {
                const rpcError = error instanceof HostBridgeRpcError ? error : undefined;
                await webview.postMessage({
                    type: 'debugFunctionExecutionResult',
                    requestId,
                    sessionId,
                    functionId: typeof message.function?.id === 'string' ? message.function.id : '',
                    ok: false,
                    error: {
                        code: rpcError?.symbolicCode,
                        rpcCode: rpcError?.rpcCode,
                        message: error instanceof Error ? error.message : String(error)
                    }
                });
                return;
            }
            await this.postDebugFunctionError(
                webview,
                requestId,
                message.type,
                error instanceof Error ? error.message : String(error)
            );
        }
    }

    private resolveWorkspacePath(sessionId: string): string | undefined {
        if (sessionId) {
            const session = this.sessionBridge.getSnapshot().sessions.find(item => item.id === sessionId);
            if (session?.projectRoot) {
                return path.resolve(session.projectRoot);
            }
        }
        return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    }

    private async openDebugFunctionSource(
        workspacePath: string,
        relativeFilePath: string,
        line: number
    ): Promise<void> {
        const root = path.resolve(workspacePath);
        const target = path.resolve(root, relativeFilePath);
        const relative = path.relative(root, target);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
            throw new Error('Source file is outside the project');
        }
        const document = await vscode.workspace.openTextDocument(target);
        const editor = await vscode.window.showTextDocument(document, { preview: true });
        const position = new vscode.Position(Math.max(0, line - 1), 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }

    private async postDebugFunctionError(
        webview: vscode.Webview,
        requestId: string,
        action: string,
        message: string
    ): Promise<void> {
        await webview.postMessage({
            type: 'debugFunctionsError', requestId, action, message
        });
    }

    private async postState(webview: vscode.Webview): Promise<void> {
        await webview.postMessage({
            type: 'hostBridgeState',
            snapshot: this.buildCombinedSnapshot()
        });
        await webview.postMessage({
            type: 'debuggerPanelVisibility',
            visible: this.panel?.visible ?? true
        });
        if (this.pendingToolId) {
            const toolId = this.pendingToolId;
            this.pendingToolId = undefined;
            await webview.postMessage({ type: 'selectDebugTool', toolId });
        }
    }

    private getHtml(webview: vscode.Webview): string {
        const nonce = getNonce();
        const language = vscode.env.language.startsWith('zh') ? 'zh' : 'en';
        const webviewPath = vscode.Uri.joinPath(this.extensionUri, 'out', 'webview');
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.css'));
        const codiconsUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'codicons', 'codicon.css'));

        return `<!doctype html>
<html lang="${language}">
<head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>MCDevBench - Game Debugger</title>
    <link href="${codiconsUri}" rel="stylesheet" />
    <link href="${styleUri}" rel="stylesheet" />
</head>
<body data-view="game-debugger">
    <div id="root"></div>
    <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
</body>
</html>`;
    }
}

function isStringRecord(value: unknown): value is Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    return Object.values(value).every(item => typeof item === 'string' && item.length <= 64 * 1024);
}

function readBoundedString(value: unknown, maxLength: number, allowEmpty = false): string | undefined {
    if (typeof value !== 'string' || value.length > maxLength || value.includes('\0')) {
        return undefined;
    }
    return allowEmpty || value.length > 0 ? value : undefined;
}
