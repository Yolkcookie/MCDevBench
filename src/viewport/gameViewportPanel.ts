import * as vscode from 'vscode';
import { MCDEV_ROOT_SETTING_KEY, McdevConfigStore, getGlobalSettings } from '../config';
import { HostBridgeManager } from '../hostBridge';
import {
    NativeViewportDockMode,
    NativeViewportTargetKind,
    isNativeViewportDockSupported,
    isRemoteExtensionHost,
    locateNativeViewportFiducial,
    pollNativeViewportActions,
    queryNativeViewportHostState,
    removeNativeViewportGame,
    setNativeViewportGameMode,
    setNativeViewportTargetMode,
    shutdownNativeViewportDock,
    updateNativeViewportLayout,
} from '../native/viewportDock';
import { NetherLinkManager, NlkStreamEndpointInfo } from '../netherlink';
import { ManagedSessionSnapshot, McdkProcessManager } from '../runtime';
import { getNonce } from '../utils';
import {
    buildViewportConnectSrcCsp,
    httpUriToWebSocketBaseUrl,
} from '../utils/remoteUri';
import { StandaloneMobilePopoutManager } from './standalonePopoutManager';
import { ViewportGeometryTracker, ViewportPhysicalMetrics } from './viewportGeometry';

type WebviewViewportMetrics = ViewportPhysicalMetrics;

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
const PANEL_STREAM_SOURCE = 'panel';

function extractNetherLinkDeviceId(sessionId?: string | null): string | undefined {
    if (typeof sessionId === 'string' && sessionId.startsWith(NETHERLINK_SESSION_PREFIX)) {
        const id = sessionId.slice(NETHERLINK_SESSION_PREFIX.length);
        return id || undefined;
    }
    return undefined;
}

function toStreamSourceKey(sourceSessionId?: string): string {
    return sourceSessionId ? `popout:${sourceSessionId}` : PANEL_STREAM_SOURCE;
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
    private readonly streamingSourcesByDevice = new Map<string, Set<string>>();
    private readonly captureInFlightDevices = new Set<string>();
    private readonly keyControlInFlightDevices = new Set<string>();
    private readonly pendingKeyControlByDevice = new Map<string, PendingKeyControlPayload>();
    private readonly activeNativeCrossPlatformPids = new Map<
        string,
        { pid: number; kind: NativeViewportTargetKind }
    >();
    private lastNativeCrossDockSyncKey = '';
    private readonly zeroWidthMarker = createZeroWidthMarker();
    private readonly popoutManager: StandaloneMobilePopoutManager;
    private static readonly MAX_FIDUCIAL_COLOR_RETRIES = 5;
    private readonly geometryTracker = new ViewportGeometryTracker();
    private readonly metricsWaiters = new Set<() => void>();
    private readonly fiducialDoneWaiters = new Set<() => void>();
    private activeSessionId?: string;
    private lastMetrics?: WebviewViewportMetrics;
    private pendingPcLaunchCount = 0;
    private resizeDragActive = false;
    private dragReleasePollTimer?: NodeJS.Timeout;
    private dragSettlePushTimer?: NodeJS.Timeout;
    private standaloneActionPollTimer?: NodeJS.Timeout;
    private fiducialRetryTimer?: NodeJS.Timeout;
    private fiducialRetryCount = 0;
    private fiducialEpoch = 0;
    private activeLocateEpoch = 0;
    private opticalScanInFlight = false;
    private pendingOpticalRelocate = false;
    private disposeIntent: 'closeGames' | 'popOut' | 'silentClose' = 'closeGames';
    private syncDockInFlight?: Promise<void>;
    private syncDockQueued = false;
    private syncingEmulatorVisibility = false;
    private syncingTranslatorVisibility = false;
    private disposePromise?: Promise<void>;
    private disposed = false;
    private hostBridgeManager?: HostBridgeManager;
    private readonly activeVscodeDebugSessions = new Set<vscode.DebugSession>();

    public readonly onDidChangeTabMode = this.tabModeEmitter.event;
    public readonly onDidSelectSession = this.activeSessionEmitter.event;

    public setHostBridgeManager(manager: HostBridgeManager): void {
        this.hostBridgeManager = manager;
    }

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly processManager: McdkProcessManager,
        private readonly netherLinkManager?: NetherLinkManager,
        private readonly configStore?: McdevConfigStore
    ) {
        this.popoutManager = new StandaloneMobilePopoutManager(extensionUri, {
            onClientMessage: (sessionId, msg) => {
                void this.handleWebviewMessage(msg, sessionId);
            },
            onUserClosedWindow: sessionId => {
                const devId = extractNetherLinkDeviceId(sessionId);
                if (devId) {
                    this.setDeviceStreamingSource(devId, toStreamSourceKey(sessionId), false);
                }
                // 用户直接点击了独立手机弹出窗口的系统关闭按钮，同步停止该手机测试会话
                this.stopSessionAndCloseTabIfLast(sessionId);
            },
        });
        if (this.netherLinkManager) {
            this.popoutManager.attachStreamServer(this.netherLinkManager.getStreamServer());
        }

        if (vscode.debug.activeDebugSession) {
            this.activeVscodeDebugSessions.add(vscode.debug.activeDebugSession);
        }

        this.disposables.push(
            this.tabModeEmitter,
            this.activeSessionEmitter,
            this.popoutManager,
            vscode.debug.onDidStartDebugSession(ds => {
                this.activeVscodeDebugSessions.add(ds);
            }),
            vscode.debug.onDidTerminateDebugSession(ds => {
                this.activeVscodeDebugSessions.delete(ds);
            }),
            this.processManager.onDidCreateSession(session => {
                this.stoppingSessionIds.delete(session.id);
                if (session.docked) {
                    if (
                        session.mcdkPid <= 0 ||
                        isNativeViewportDockSupported ||
                        process.platform === 'win32'
                    ) {
                        this.activeSessionId = session.id;
                        this.show(false);
                    }
                } else {
                    void this.openStandaloneWindowForUndockedSession(session);
                }
                void this.syncAllGameDockModes();
                this.postSessionsState();
            }),
            this.processManager.onDidExitSession(session => {
                this.stoppingSessionIds.delete(session.id);
                const devId = extractNetherLinkDeviceId(session.id);
                if (devId) {
                    this.streamingSourcesByDevice.delete(devId);
                    this.pendingKeyControlByDevice.delete(devId);
                }
                this.popoutManager.closeWindow(session.id);
                if (session.mcdkPid > 0) {
                    void removeNativeViewportGame(this.extensionUri.fsPath, session.mcdkPid);
                }
                const trackedCross = this.activeNativeCrossPlatformPids.get(session.id);
                if (trackedCross) {
                    this.activeNativeCrossPlatformPids.delete(session.id);
                    const releasePromise = removeNativeViewportGame(
                        this.extensionUri.fsPath,
                        trackedCross.pid
                    );
                    if (trackedCross.kind === NativeViewportTargetKind.AndroidEmulator) {
                        void releasePromise
                            .catch(() => undefined)
                            .then(async () => {
                                const emu = this.netherLinkManager?.getBuiltinEmulator();
                                if (!emu) {
                                    return;
                                }
                                await emu.setGameAudioMuted(false).catch(() => undefined);
                                await emu.ensureGameLandscapeWindow(false);
                            });
                    }
                } else if (devId && this.netherLinkManager?.isManagedBuiltinEmulatorDevice(devId)) {
                    const emu = this.netherLinkManager.getBuiltinEmulator();
                    if (emu) {
                        void emu
                            .setGameAudioMuted(false)
                            .catch(() => undefined)
                            .then(() => emu.ensureGameLandscapeWindow(false));
                    }
                }
                const hasRemainingDocked = this.hasAnyDockedRunningSession();
                if (!hasRemainingDocked && this.panel) {
                    this.closeTabWithoutPopOut();
                    return;
                }
                this.ensureValidActiveSession();
                void this.syncAllGameDockModes();
                this.postSessionsState();
            }),
            this.processManager.onDidChangeSessions(() => {
                for (const s of this.processManager.getSessions()) {
                    if (s.state !== 'running') {
                        this.stoppingSessionIds.delete(s.id);
                    }
                }
                const hasRemainingDocked = this.hasAnyDockedRunningSession();
                if (!hasRemainingDocked && this.panel) {
                    this.closeTabWithoutPopOut();
                    return;
                }
                this.ensureValidActiveSession();
                if (hasRemainingDocked && !this.panel) {
                    this.show(false);
                    return;
                }
                this.postSessionsState();
            })
        );

        if (this.netherLinkManager) {
            const builtinEmu = this.netherLinkManager.getBuiltinEmulator();
            if (builtinEmu) {
                this.disposables.push(
                    builtinEmu.onDidChangeWindowVisible(visible => {
                        if (this.syncingEmulatorVisibility || this.disposed) {
                            return;
                        }
                        if (visible) {
                            // 用户在模拟器卡片手动点击“显示屏幕”时，将正在内嵌中的本机模拟器实例自动切换为弹出态
                            let changedAny = false;
                            for (const s of this.processManager.getSessions()) {
                                const devId = extractNetherLinkDeviceId(s.id);
                                if (
                                    s.state === 'running' &&
                                    s.docked &&
                                    devId &&
                                    this.netherLinkManager?.isManagedBuiltinEmulatorDevice(devId)
                                ) {
                                    this.processManager.setSessionDocked(s.id, false);
                                    changedAny = true;
                                }
                            }
                            if (changedAny) {
                                if (!this.hasAnyDockedRunningSession() && this.panel) {
                                    this.closeTabWithoutPopOut();
                                } else {
                                    this.ensureValidActiveSession();
                                    void this.syncAllGameDockModes();
                                    this.postSessionsState();
                                }
                            }
                        } else {
                            // 用户在模拟器运行游戏期间点击“嵌入标签”（隐藏原生模拟器窗口）时，自动将该模拟器实例重新嵌入到“Minecraft 游戏”标签页
                            for (const s of this.processManager.getSessions()) {
                                const devId = extractNetherLinkDeviceId(s.id);
                                if (
                                    s.state === 'running' &&
                                    !s.docked &&
                                    devId &&
                                    this.netherLinkManager?.isManagedBuiltinEmulatorDevice(devId)
                                ) {
                                    void this.dockSession(s.id);
                                    break;
                                }
                            }
                        }
                    }),
                    builtinEmu.onDidRequestReloadWorld(() => {
                        if (this.disposed || !this.netherLinkManager) {
                            return;
                        }
                        for (const s of this.processManager.getSessions()) {
                            const devId = extractNetherLinkDeviceId(s.id);
                            if (
                                s.state === 'running' &&
                                devId &&
                                this.netherLinkManager.isManagedBuiltinEmulatorDevice(devId)
                            ) {
                                void this.netherLinkManager.reloadGame('world', devId).catch(() => undefined);
                                break;
                            }
                        }
                    })
                );
            }

            const apkTrans = this.netherLinkManager.getApkTranslator();
            if (apkTrans) {
                this.disposables.push(
                    apkTrans.onDidChangeWindowVisible(visible => {
                        if (this.syncingTranslatorVisibility || this.disposed) {
                            return;
                        }
                        if (visible) {
                            let changedAny = false;
                            for (const s of this.processManager.getSessions()) {
                                const devId = extractNetherLinkDeviceId(s.id);
                                if (
                                    s.state === 'running' &&
                                    s.docked &&
                                    devId &&
                                    this.netherLinkManager?.isManagedApkTranslatorDevice(devId)
                                ) {
                                    this.processManager.setSessionDocked(s.id, false);
                                    changedAny = true;
                                }
                            }
                            if (changedAny) {
                                if (!this.hasAnyDockedRunningSession() && this.panel) {
                                    this.closeTabWithoutPopOut();
                                } else {
                                    this.ensureValidActiveSession();
                                    void this.syncAllGameDockModes();
                                    this.postSessionsState();
                                }
                            }
                        } else {
                            for (const s of this.processManager.getSessions()) {
                                const devId = extractNetherLinkDeviceId(s.id);
                                if (
                                    s.state === 'running' &&
                                    !s.docked &&
                                    devId &&
                                    this.netherLinkManager?.isManagedApkTranslatorDevice(devId)
                                ) {
                                    void this.dockSession(s.id);
                                    break;
                                }
                            }
                        }
                    })
                );
            }

            this.disposables.push(
                this.netherLinkManager.onDidChangeState(snapshot => {
                    const payload = {
                        type: 'netherlinkState',
                        snapshot,
                    };
                    if (this.panel) {
                        void this.panel.webview.postMessage(payload);
                    }
                    this.popoutManager.broadcastToAllWindows(payload);

                    if (isNativeViewportDockSupported) {
                        const nextSyncKey = this.computeNativeCrossDockStateKey(snapshot);
                        if (nextSyncKey !== this.lastNativeCrossDockSyncKey) {
                            this.lastNativeCrossDockSyncKey = nextSyncKey;
                            void this.syncAllGameDockModes();
                        }
                    }
                }),
                this.netherLinkManager.onDidRequestManualCapture(deviceId => {
                    const runningNlkSessions = this.processManager
                        .getSessions()
                        .filter(s => s.state === 'running' && s.id.startsWith(NETHERLINK_SESSION_PREFIX));
                    const matched = deviceId
                        ? runningNlkSessions.find(s => s.id === `${NETHERLINK_SESSION_PREFIX}${deviceId}`)
                        : runningNlkSessions[0];
                    if (matched && matched.docked) {
                        this.activeSessionId = matched.id;
                        this.show(true);
                        void this.syncAllGameDockModes();
                        this.postSessionsState();
                    }
                    const targetDevId = deviceId ?? extractNetherLinkDeviceId(this.activeSessionId);
                    if (targetDevId && this.resolveNativeCrossPlatformKind(targetDevId)) {
                        void this.syncAllGameDockModes();
                        this.postSessionsState();
                        return;
                    }
                    const keyframeMsg = {
                        type: 'netherlinkForceKeyframe',
                        deviceId: targetDevId,
                    };
                    if (matched && this.popoutManager.hasOpenWindow(matched.id)) {
                        this.popoutManager.postToWindow(matched.id, keyframeMsg);
                    } else if (this.isDeviceStreaming(targetDevId) && this.panel) {
                        void this.panel.webview.postMessage(keyframeMsg);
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
                if (evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY)) {
                    void this.postDebugKeybindings();
                }
            })
        );
    }

    public get isTabModeActive(): boolean {
        return Boolean(this.panel);
    }

    /**
     * 在拉起本地 PC 游戏进程前预先打开「Minecraft 游戏」标签页，等待 Webview 返回真实标签页宽高
     * 并完成 32-bit 光学标尺屏幕坐标锁定，确保游戏窗口创建出来的第一帧即按精确尺寸一步嵌入到位。
     */
    public async prepareForEmbeddedPcLaunch(timeoutMs = 1800): Promise<() => void> {
        if (this.disposed || !isNativeViewportDockSupported) {
            return () => undefined;
        }
        this.pendingPcLaunchCount += 1;
        let released = false;
        const release = (): void => {
            if (released) {
                return;
            }
            released = true;
            this.pendingPcLaunchCount = Math.max(0, this.pendingPcLaunchCount - 1);
            if (!this.disposed) {
                this.postSessionsState();
            }
        };

        const hadValidMetrics = Boolean(
            this.panel &&
                this.panel.visible &&
                this.lastMetrics &&
                this.lastMetrics.anchorWidth >= 64 &&
                this.lastMetrics.anchorHeight >= 64
        );
        this.show(false);
        this.postSessionsState();

        if (!hadValidMetrics) {
            await this.waitForNextValidMetrics(timeoutMs, 'none');
        }

        if (!this.disposed && this.panel) {
            // 统一由宿主以递增 epoch 唤醒一次随机色标尺定位，并在定位成功隐藏标尺后再继续启动游戏进程
            await this.waitForFiducialSettle(480);
            await this.pushLayoutToNative(undefined, false, true);
        }
        return release;
    }

    private waitForFiducialSettle(timeoutMs: number): Promise<void> {
        if (!this.panel || this.disposed || !isNativeViewportDockSupported) {
            return Promise.resolve();
        }
        return new Promise<void>(resolve => {
            let done = false;
            const finish = () => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(timer);
                this.fiducialDoneWaiters.delete(finish);
                resolve();
            };
            const timer = setTimeout(finish, Math.max(60, timeoutMs));
            timer.unref?.();
            this.fiducialDoneWaiters.add(finish);
            this.triggerOpticalRelocateFromHost();
        });
    }

    private notifyFiducialDoneWaiters(): void {
        if (this.fiducialDoneWaiters.size === 0) {
            return;
        }
        for (const waiter of [...this.fiducialDoneWaiters]) {
            waiter();
        }
        this.fiducialDoneWaiters.clear();
    }

    private waitForNextValidMetrics(
        timeoutMs: number,
        requestMode: 'none' | 'metrics'
    ): Promise<void> {
        if (
            requestMode === 'none' &&
            this.lastMetrics &&
            this.lastMetrics.anchorWidth >= 64 &&
            this.lastMetrics.anchorHeight >= 64
        ) {
            return Promise.resolve();
        }
        return new Promise<void>(resolve => {
            let done = false;
            const finish = () => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(timer);
                this.metricsWaiters.delete(finish);
                resolve();
            };
            const timer = setTimeout(finish, Math.max(40, timeoutMs));
            timer.unref?.();
            this.metricsWaiters.add(finish);
            if (this.panel && requestMode === 'metrics') {
                void this.panel.webview.postMessage({ type: 'requestMetrics' });
            }
        });
    }

    private hasAnyDockedRunningSession(): boolean {
        return this.processManager
            .getSessions()
            .some(s => s.state === 'running' && s.docked && !this.stoppingSessionIds.has(s.id));
    }

    /**
     * 当用户关闭了“默认将游戏窗口内嵌到标签页”（session.docked === false）时，
     * 自动以对应的独立桌面窗口方式打开该实例（PC / 本机安卓模拟器 / 本机转译器使用各自原生窗口，手机 / 远程 PC / 远程宿主弹出独立投屏窗口）。
     */
    private async openStandaloneWindowForUndockedSession(
        session: ManagedSessionSnapshot
    ): Promise<void> {
        if (this.disposed || session.state !== 'running' || session.docked) {
            return;
        }
        if (session.mcdkPid > 0) {
            if (isNativeViewportDockSupported) {
                await setNativeViewportGameMode(
                    this.extensionUri.fsPath,
                    session.mcdkPid,
                    NativeViewportDockMode.Standalone
                );
            } else if (this.netherLinkManager && process.platform === 'win32') {
                const endpoint = await this.netherLinkManager.getStreamEndpoint();
                await this.popoutManager.openWindow({
                    sessionId: session.id,
                    deviceId: `pc:${session.mcdkPid}`,
                    title: session.label,
                    endpoint,
                });
            }
            return;
        }

        const deviceId = extractNetherLinkDeviceId(session.id);
        if (!deviceId || !this.netherLinkManager) {
            return;
        }

        if (
            this.netherLinkManager.isManagedBuiltinEmulatorDevice(deviceId) &&
            !isRemoteExtensionHost()
        ) {
            const emu = this.netherLinkManager.getBuiltinEmulator();
            if (emu) {
                this.syncingEmulatorVisibility = true;
                try {
                    await emu.setWindowVisible(true, true);
                } finally {
                    this.syncingEmulatorVisibility = false;
                }
            }
            return;
        }

        if (
            this.netherLinkManager.isManagedApkTranslatorDevice(deviceId) &&
            !isRemoteExtensionHost()
        ) {
            const trans = this.netherLinkManager.getApkTranslator();
            if (trans) {
                this.syncingTranslatorVisibility = true;
                try {
                    await trans.setWindowVisible(true, false);
                } finally {
                    this.syncingTranslatorVisibility = false;
                }
            }
            return;
        }

        // 真机手机、远程 PC 或 Remote-SSH 宿主：若尚未处于临时占位 ID 阶段，自动弹出独立投屏窗口
        if (deviceId === '__booting_emulator__' || deviceId === '__booting_translator__') {
            return;
        }
        const endpoint = await this.netherLinkManager.getStreamEndpoint();
        const dev = this.netherLinkManager.getSnapshot().devices.find(d => d.id === deviceId);
        const winTitle = dev?.name ? `${session.label} · ${dev.name}` : session.label;
        await this.popoutManager.openWindow({
            sessionId: session.id,
            deviceId,
            title: winTitle,
            endpoint,
        });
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
        panel.iconPath = {
            light: vscode.Uri.joinPath(this.extensionUri, 'images', 'mcdb-tab-light.svg'),
            dark: vscode.Uri.joinPath(this.extensionUri, 'images', 'mcdb-tab-dark.svg'),
        };
        panel.webview.html = this.getHtml(panel.webview);
        if (isRemoteExtensionHost() && !this.lastMappedStreamWsUrl && this.netherLinkManager) {
            void this.resolveWebviewStreamEndpoint()
                .then(endpoint => {
                    if (endpoint && this.panel === panel && !this.disposed) {
                        panel.webview.html = this.getHtml(panel.webview);
                    }
                })
                .catch(() => undefined);
        }
        this.netherLinkManager?.setPollingActive('game-viewport', panel.visible);

        this.panelDisposables.push(
            panel.webview.onDidReceiveMessage(msg => {
                void this.handleWebviewMessage(msg);
            }),
            panel.onDidChangeViewState(evt => {
                this.netherLinkManager?.setPollingActive('game-viewport', evt.webviewPanel.visible);
                if (evt.webviewPanel.visible && this.needsNativeWindowDocking()) {
                    this.triggerOpticalRelocateFromHost();
                } else {
                    void this.pushLayoutToNative();
                }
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
     * 将单个已弹出的运行实例（PC、真机手机或安卓模拟器）重新嵌入到“Minecraft 游戏”标签页
     */
    public async dockSession(sessionId: string): Promise<void> {
        const target = this.processManager
            .getSessions()
            .find(s => s.id === sessionId && s.state === 'running');
        if (!target) {
            return;
        }

        const deviceId = extractNetherLinkDeviceId(target.id);
        if (deviceId) {
            this.setDeviceStreamingSource(deviceId, toStreamSourceKey(target.id), false);
            this.popoutManager.closeWindow(target.id);
            if (this.netherLinkManager?.isManagedBuiltinEmulatorDevice(deviceId)) {
                const emu = this.netherLinkManager.getBuiltinEmulator();
                if (emu && emu.getSnapshot().windowVisible) {
                    this.syncingEmulatorVisibility = true;
                    try {
                        await emu.setWindowVisible(false, false);
                    } finally {
                        this.syncingEmulatorVisibility = false;
                    }
                }
            } else if (this.netherLinkManager?.isManagedApkTranslatorDevice(deviceId)) {
                const trans = this.netherLinkManager.getApkTranslator();
                if (trans && trans.getSnapshot().windowVisible) {
                    this.syncingTranslatorVisibility = true;
                    try {
                        await trans.setWindowVisible(false, false);
                    } finally {
                        this.syncingTranslatorVisibility = false;
                    }
                }
            }
        }

        this.processManager.setSessionDocked(target.id, true);
        this.activeSessionId = target.id;
        this.show(false);
        await this.syncAllGameDockModes();
        this.postSessionsState();
        if (
            deviceId &&
            !this.resolveNativeCrossPlatformKind(deviceId) &&
            !this.isDeviceStreaming(deviceId)
        ) {
            void this.captureAndPostNetherLinkFrame(deviceId);
        }
    }

    /**
     * 将单个内嵌中的运行实例弹出为外部独立桌面窗口：
     * - PC 实例：恢复 Win32 标准带标题栏桌面窗口；
     * - 安卓模拟器实例：变回并置前激活安卓模拟器自身的原生窗口；
     * - 真机手机实例：弹出无地址栏的独立桌面手机投屏操控窗口；
     * 弹出的实例将不再显示在内嵌标签页中；若已无其他内嵌实例，自动关闭内嵌标签页。
     */
    public async popOutSession(sessionId?: string): Promise<void> {
        const targetId = sessionId ?? this.activeSessionId;
        if (!targetId) {
            return;
        }
        const target = this.processManager
            .getSessions()
            .find(s => s.id === targetId && s.state === 'running');
        if (!target) {
            return;
        }

        this.processManager.setSessionDocked(target.id, false);
        const deviceId = extractNetherLinkDeviceId(target.id);
        if (deviceId) {
            this.setDeviceStreamingSource(deviceId, PANEL_STREAM_SOURCE, false);
        }

        const noDockedRemain = !this.hasAnyDockedRunningSession();
        // 若弹出后已无其他内嵌会话，先关闭 VS Code 内嵌标签页使宿主完成焦点收敛，再弹出并置前目标窗口，避免标签页关闭反抢焦点将模拟器压在 VS Code 下方
        if (noDockedRemain && this.panel) {
            this.closeTabWithoutPopOut();
        }

        if (target.mcdkPid > 0) {
            if (isNativeViewportDockSupported) {
                await setNativeViewportGameMode(
                    this.extensionUri.fsPath,
                    target.mcdkPid,
                    NativeViewportDockMode.Standalone
                );
            } else if (this.netherLinkManager && process.platform === 'win32') {
                const endpoint = await this.netherLinkManager.getStreamEndpoint();
                await this.popoutManager.openWindow({
                    sessionId: target.id,
                    deviceId: `pc:${target.mcdkPid}`,
                    title: target.label,
                    endpoint,
                });
            }
        } else if (deviceId && this.netherLinkManager) {
            if (
                this.netherLinkManager.isManagedBuiltinEmulatorDevice(deviceId) &&
                !isRemoteExtensionHost()
            ) {
                const trackedCross = this.activeNativeCrossPlatformPids.get(target.id);
                if (trackedCross && isNativeViewportDockSupported) {
                    await setNativeViewportTargetMode(
                        this.extensionUri.fsPath,
                        trackedCross.pid,
                        NativeViewportDockMode.Standalone,
                        NativeViewportTargetKind.AndroidEmulator
                    );
                }
                const emu = this.netherLinkManager.getBuiltinEmulator();
                if (emu) {
                    void emu.setGameAudioMuted(false).catch(() => undefined);
                    this.syncingEmulatorVisibility = true;
                    try {
                        await emu.setWindowVisible(true, true);
                        // 延迟二次置前确认，抵消 VS Code 标签页销毁后的异步焦点回弹
                        setTimeout(() => {
                            if (emu.getSnapshot().windowVisible) {
                                void emu.setWindowVisible(true, true);
                            }
                        }, 90);
                    } finally {
                        this.syncingEmulatorVisibility = false;
                    }
                }
            } else if (
                this.netherLinkManager.isManagedApkTranslatorDevice(deviceId) &&
                !isRemoteExtensionHost()
            ) {
                const trackedCross = this.activeNativeCrossPlatformPids.get(target.id);
                if (trackedCross && isNativeViewportDockSupported) {
                    await setNativeViewportTargetMode(
                        this.extensionUri.fsPath,
                        trackedCross.pid,
                        NativeViewportDockMode.Standalone,
                        NativeViewportTargetKind.ApkTranslator
                    );
                }
                const trans = this.netherLinkManager.getApkTranslator();
                if (trans) {
                    this.syncingTranslatorVisibility = true;
                    try {
                        await trans.setWindowVisible(true, false);
                        // 延迟二次置前激活，抵消 VS Code 内嵌标签页销毁后的异步焦点回弹
                        setTimeout(() => {
                            if (trans.getSnapshot().windowVisible) {
                                void trans.setWindowVisible(true, false);
                            }
                        }, 90);
                    } finally {
                        this.syncingTranslatorVisibility = false;
                    }
                }
            } else {
                const endpoint = await this.netherLinkManager.getStreamEndpoint();
                const dev = this.netherLinkManager.getSnapshot().devices.find(d => d.id === deviceId);
                const winTitle = dev?.name ? `${target.label} · ${dev.name}` : target.label;
                await this.popoutManager.openWindow({
                    sessionId: target.id,
                    deviceId,
                    title: winTitle,
                    endpoint,
                });
            }
        }

        if (noDockedRemain) {
            if (!this.panel) {
                await this.syncAllGameDockModes();
            }
        } else {
            this.ensureValidActiveSession();
            await this.syncAllGameDockModes();
            this.postSessionsState();
        }
    }

    /**
     * 关闭指定运行中的游戏会话；若它是最后一个内嵌运行中的游戏，立即关闭右侧游戏标签页
     */
    public stopSessionAndCloseTabIfLast(sessionId: string): void {
        const target = this.processManager
            .getSessions()
            .find(s => s.id === sessionId && s.state === 'running');
        if (target) {
            this.stoppingSessionIds.add(sessionId);
        }
        const devId = extractNetherLinkDeviceId(sessionId);
        if (devId) {
            this.setDeviceStreamingSource(devId, toStreamSourceKey(sessionId), false);
            this.pendingKeyControlByDevice.delete(devId);
        }
        this.popoutManager.closeWindow(sessionId);
        this.processManager.stopSession(sessionId);
        if (target?.isDebug) {
            this.stopMatchedVscodeDebugSession(target);
        }

        // 保底超时释放：若外部或跨端停止请求失败导致会话未退出，避免会话被永久标记为 stopping
        setTimeout(() => {
            if (this.stoppingSessionIds.has(sessionId)) {
                this.stoppingSessionIds.delete(sessionId);
                if (!this.disposed) {
                    this.postSessionsState();
                }
            }
        }, 12_000).unref?.();

        if (!this.hasAnyDockedRunningSession() && this.panel) {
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
     * 侧边栏切换多开会话标签时：仅当目标会话处于内嵌态时，联动切换内嵌标签页展示的画面
     */
    public selectActiveSession(sessionId: string): void {
        const target = this.processManager
            .getSessions()
            .find(s => s.id === sessionId && s.state === 'running');
        if (!target || !target.docked) {
            return;
        }
        this.activeSessionId = sessionId;
        if (this.panel) {
            void this.syncAllGameDockModes();
            this.postSessionsState();
            const nlkDevId = extractNetherLinkDeviceId(sessionId);
            if (
                nlkDevId &&
                !this.resolveNativeCrossPlatformKind(nlkDevId) &&
                !this.isDeviceStreaming(nlkDevId)
            ) {
                void this.captureAndPostNetherLinkFrame(nlkDevId);
            }
        }
    }

    public disposeAsync(): Promise<void> {
        if (this.disposePromise) {
            return this.disposePromise;
        }
        this.disposed = true;
        this.stopStandaloneActionPoller();
        this.stopDragReleaseWatcher();
        this.clearFiducialRetryTimers();
        this.notifyFiducialDoneWaiters();
        for (const waiter of [...this.metricsWaiters]) {
            waiter();
        }
        this.metricsWaiters.clear();
        this.disposePromise = (async () => {
            this.popoutManager.closeAllWindows();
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
            if (this.syncDockInFlight) {
                await this.syncDockInFlight.catch(() => undefined);
            }
            await shutdownNativeViewportDock(this.extensionUri.fsPath);
        })();
        return this.disposePromise;
    }

    public dispose(): void {
        void this.disposeAsync();
    }

    private cleanupPanelOnly(): void {
        const intent = this.disposeIntent;
        this.disposeIntent = 'closeGames';
        this.clearStreamingSourceFromAllDevices(PANEL_STREAM_SOURCE);
        this.netherLinkManager?.setPollingActive('game-viewport', false);

        for (const d of this.panelDisposables.splice(0)) {
            d.dispose();
        }
        this.stopDragReleaseWatcher();
        this.clearFiducialRetryTimers();
        this.notifyFiducialDoneWaiters();
        for (const waiter of [...this.metricsWaiters]) {
            waiter();
        }
        this.metricsWaiters.clear();
        this.pendingOpticalRelocate = false;
        this.opticalScanInFlight = false;
        this.activeLocateEpoch = 0;
        this.panel = undefined;
        this.lastMetrics = undefined;
        this.geometryTracker.reset();

        // 用户直接点击内嵌标签页右上角关闭按钮时，仅结束当时仍处于内嵌态 (docked === true) 的游戏会话，绝不误杀早已弹出的独立窗口
        if (intent === 'closeGames') {
            const debugTargetsToStop: ManagedSessionSnapshot[] = [];
            for (const session of this.processManager.getSessions()) {
                if (
                    session.state === 'running' &&
                    session.docked &&
                    !this.stoppingSessionIds.has(session.id)
                ) {
                    this.stoppingSessionIds.add(session.id);
                    const devId = extractNetherLinkDeviceId(session.id);
                    if (devId) {
                        this.pendingKeyControlByDevice.delete(devId);
                    }
                    if (session.isDebug) {
                        debugTargetsToStop.push(session);
                    }
                    this.processManager.stopSession(session.id);
                }
            }
            for (const dbgTarget of debugTargetsToStop) {
                this.stopMatchedVscodeDebugSession(dbgTarget);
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

    private stopMatchedVscodeDebugSession(target: ManagedSessionSnapshot): void {
        if (typeof target.debugPort === 'number' && target.debugPort > 0) {
            for (const ds of this.activeVscodeDebugSessions) {
                if (ds.configuration?.connect?.port === target.debugPort) {
                    void vscode.debug.stopDebugging(ds);
                    return;
                }
            }
            if (vscode.debug.activeDebugSession?.configuration?.connect?.port === target.debugPort) {
                void vscode.debug.stopDebugging(vscode.debug.activeDebugSession);
            }
            return;
        }
        if (this.activeVscodeDebugSessions.size === 1) {
            const [onlySession] = this.activeVscodeDebugSessions;
            if (onlySession) {
                void vscode.debug.stopDebugging(onlySession);
            }
        }
    }

    private ensureValidActiveSession(): void {
        const sessions = this.processManager.getSessions();
        const dockedRunning = sessions.filter(s => s.state === 'running' && s.docked);
        if (dockedRunning.length === 0) {
            return;
        }
        if (!this.activeSessionId || !dockedRunning.some(s => s.id === this.activeSessionId)) {
            this.activeSessionId = dockedRunning[dockedRunning.length - 1].id;
        }
    }

    private resolveCurrentNlkDeviceId(explicitDeviceId?: unknown, sourceSessionId?: string): string | undefined {
        if (typeof explicitDeviceId === 'string' && explicitDeviceId) {
            return explicitDeviceId;
        }
        if (sourceSessionId) {
            return extractNetherLinkDeviceId(sourceSessionId);
        }
        return extractNetherLinkDeviceId(this.activeSessionId);
    }

    private setDeviceStreamingSource(deviceId: string, sourceKey: string, active: boolean): void {
        if (active) {
            let set = this.streamingSourcesByDevice.get(deviceId);
            if (!set) {
                set = new Set<string>();
                this.streamingSourcesByDevice.set(deviceId, set);
            }
            set.add(sourceKey);
        } else {
            const set = this.streamingSourcesByDevice.get(deviceId);
            if (set) {
                set.delete(sourceKey);
                if (set.size === 0) {
                    this.streamingSourcesByDevice.delete(deviceId);
                }
            }
        }
    }

    private clearStreamingSourceFromAllDevices(sourceKey: string): void {
        for (const [devId, set] of [...this.streamingSourcesByDevice.entries()]) {
            set.delete(sourceKey);
            if (set.size === 0) {
                this.streamingSourcesByDevice.delete(devId);
            }
        }
    }

    private isDeviceStreaming(deviceId?: string): boolean {
        if (!deviceId) {
            return this.streamingSourcesByDevice.size > 0;
        }
        const set = this.streamingSourcesByDevice.get(deviceId);
        return Boolean(set && set.size > 0);
    }

    private postReplyToSource(payload: Record<string, unknown>, sourceSessionId?: string): void {
        if (sourceSessionId && this.popoutManager.hasOpenWindow(sourceSessionId)) {
            this.popoutManager.postToWindow(sourceSessionId, payload);
            return;
        }
        if (this.panel) {
            void this.panel.webview.postMessage(payload);
        }
    }

    private async handleWebviewMessage(msg: any, sourceSessionId?: string): Promise<void> {
        if (!msg || typeof msg.type !== 'string') {
            return;
        }

        switch (msg.type) {
            case 'ready': {
                if (sourceSessionId) {
                    const sessions = this.processManager.getSessions();
                    const pcStreamingFallback =
                        !isNativeViewportDockSupported && process.platform === 'win32';
                    this.popoutManager.postToWindow(sourceSessionId, {
                        type: 'sessionsState',
                        sessions,
                        activeSessionId: sourceSessionId,
                        pcStreamingFallback,
                    });
                    this.popoutManager.postToWindow(sourceSessionId, {
                        type: 'debugKeybindings',
                        debugOptions: getGlobalSettings().debugKeybindings,
                    });
                    if (this.netherLinkManager) {
                        this.popoutManager.postToWindow(sourceSessionId, {
                            type: 'netherlinkState',
                            snapshot: this.netherLinkManager.getSnapshot(),
                        });
                        const endpoint = await this.resolveWebviewStreamEndpoint().catch(() => null);
                        if (endpoint) {
                            this.popoutManager.postToWindow(sourceSessionId, {
                                type: 'netherlinkStreamEndpoint',
                                endpoint,
                            });
                        }
                    }
                    return;
                }

                this.ensureValidActiveSession();
                this.postSessionsState();
                void this.postDebugKeybindings();
                if (this.netherLinkManager && this.panel) {
                    void this.panel.webview.postMessage({
                        type: 'netherlinkState',
                        snapshot: this.netherLinkManager.getSnapshot(),
                    });
                    const endpoint = await this.resolveWebviewStreamEndpoint().catch(() => null);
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
            case 'popOutCurrentSession': {
                const sid = typeof msg.sessionId === 'string' ? msg.sessionId : this.activeSessionId;
                if (sid) {
                    await this.popOutSession(sid);
                }
                break;
            }
            case 'dockSelfToTab': {
                const sid = sourceSessionId ?? (typeof msg.sessionId === 'string' ? msg.sessionId : undefined);
                if (sid) {
                    await this.dockSession(sid);
                }
                break;
            }
            case 'netherlinkStreamStatus': {
                const devId = this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId);
                if (devId) {
                    const sourceKey = toStreamSourceKey(sourceSessionId);
                    if (msg.active) {
                        this.setDeviceStreamingSource(devId, sourceKey, true);
                    } else {
                        this.setDeviceStreamingSource(devId, sourceKey, false);
                        if (msg.fallbackCapture) {
                            await this.captureAndPostNetherLinkFrame(devId, sourceSessionId);
                        }
                    }
                }
                break;
            }
            case 'netherlinkInstallApk': {
                if (this.netherLinkManager) {
                    const devId = this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId);
                    try {
                        await this.netherLinkManager.updateOrExportConnectorForDevice(devId);
                    } catch (err) {
                        this.postNetherLinkError(err, sourceSessionId);
                    }
                }
                break;
            }
            case 'pcHotReloadShortcut': {
                if (!this.hostBridgeManager || typeof msg.kind !== 'string') {
                    return;
                }
                if (
                    msg.kind !== 'scripts' &&
                    msg.kind !== 'world' &&
                    msg.kind !== 'addons' &&
                    msg.kind !== 'shaders'
                ) {
                    return;
                }
                const sid = typeof msg.sessionId === 'string' ? msg.sessionId : this.activeSessionId;
                const matched = sid
                    ? this.processManager.getSessions().find(s => s.id === sid && s.state === 'running')
                    : undefined;
                const targetPid = matched && matched.mcdkPid > 0 ? matched.mcdkPid : undefined;
                try {
                    await this.hostBridgeManager.triggerHotReload(msg.kind, targetPid);
                } catch {
                    // ignore transient bridge error when game IPC is still initializing
                }
                break;
            }
            case 'netherlinkHotReloadShortcut': {
                if (!this.netherLinkManager || typeof msg.kind !== 'string') {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId);
                try {
                    if (msg.kind === 'crossPlatformSync') {
                        await this.netherLinkManager.syncMods('auto', deviceId);
                    } else if (msg.kind === 'scripts') {
                        await this.netherLinkManager.syncMods('python', deviceId);
                    } else if (msg.kind === 'addons' || msg.kind === 'shaders') {
                        await this.netherLinkManager.syncMods('addons', deviceId);
                    } else if (msg.kind === 'world') {
                        await this.netherLinkManager.reloadGame('world', deviceId);
                    }
                    if (!this.isDeviceStreaming(deviceId)) {
                        await this.delayAndCapture(deviceId, 220, sourceSessionId);
                    }
                } catch (err) {
                    this.postNetherLinkError(err, sourceSessionId);
                }
                break;
            }
            case 'netherlinkSetAudioMuted': {
                if (!this.netherLinkManager) {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId);
                if (deviceId && this.netherLinkManager.isManagedBuiltinEmulatorDevice(deviceId)) {
                    void this.netherLinkManager.getBuiltinEmulator()?.setGameAudioMuted(Boolean(msg.muted));
                }
                break;
            }
            case 'metrics': {
                if (sourceSessionId) {
                    return;
                }
                const m = this.parseMetrics(msg);
                if (!m) {
                    return;
                }
                const prevM = this.lastMetrics;
                const sizeChanged = Boolean(
                    prevM &&
                        (prevM.anchorWidth !== m.anchorWidth ||
                            prevM.anchorHeight !== m.anchorHeight ||
                            prevM.webviewWidth !== m.webviewWidth ||
                            prevM.webviewHeight !== m.webviewHeight)
                );
                this.lastMetrics = m;
                if (m.anchorWidth >= 64 && m.anchorHeight >= 64 && this.metricsWaiters.size > 0) {
                    for (const waiter of [...this.metricsWaiters]) {
                        waiter();
                    }
                    this.metricsWaiters.clear();
                }

                const hostState = isNativeViewportDockSupported
                    ? await queryNativeViewportHostState(this.extensionUri.fsPath, this.zeroWidthMarker)
                    : undefined;

                // 按住鼠标拖拽分割线或窗口外框期间，冻结窗口修改不调用 pushLayoutToNative，待鼠标松开后一步到位定位缩放
                if ((sizeChanged && hostState?.leftButtonDown) || (this.resizeDragActive && hostState?.leftButtonDown)) {
                    this.beginDragReleaseWatcher();
                    return;
                }

                if (sizeChanged) {
                    this.pendingOpticalRelocate = true;
                    this.fiducialRetryCount = 0;
                }
                const needOpticalLocate =
                    this.pendingOpticalRelocate || !prevM || !this.geometryTracker.isCalibrated;
                await this.pushLayoutToNative(hostState, needOpticalLocate);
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
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId);
                const requestedMaxEdge =
                    typeof msg.maxEdge === 'number' && Number.isFinite(msg.maxEdge)
                        ? Math.max(256, Math.min(3840, Math.round(msg.maxEdge)))
                        : undefined;
                await this.captureAndPostNetherLinkFrame(deviceId, sourceSessionId, requestedMaxEdge);
                break;
            }
            case 'netherlinkTap': {
                if (!this.netherLinkManager || typeof msg.x !== 'number' || typeof msg.y !== 'number') {
                    return;
                }
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId);
                const holdMs = typeof msg.holdMs === 'number' ? msg.holdMs : undefined;
                try {
                    await this.netherLinkManager.sendTouchTap(msg.x, msg.y, holdMs, deviceId);
                    if (!this.isDeviceStreaming(deviceId)) {
                        await this.delayAndCapture(deviceId, 150, sourceSessionId);
                    }
                } catch (err) {
                    this.postNetherLinkError(err, sourceSessionId);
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
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId);
                const durationMs = typeof msg.durationMs === 'number' ? msg.durationMs : 300;
                try {
                    await this.netherLinkManager.sendTouchSwipe(msg.x1, msg.y1, msg.x2, msg.y2, durationMs, deviceId);
                    if (!this.isDeviceStreaming(deviceId)) {
                        await this.delayAndCapture(deviceId, 160, sourceSessionId);
                    }
                } catch (err) {
                    this.postNetherLinkError(err, sourceSessionId);
                }
                break;
            }
            case 'netherlinkKeyControl': {
                if (!this.netherLinkManager || typeof msg.kind !== 'string') {
                    return;
                }
                this.enqueueKeyControl(
                    {
                        deviceId: this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId),
                        kind: msg.kind,
                        direction: msg.direction,
                        dPitch: typeof msg.dPitch === 'number' ? msg.dPitch : undefined,
                        dYaw: typeof msg.dYaw === 'number' ? msg.dYaw : undefined,
                        keyName: typeof msg.keyName === 'string' ? msg.keyName : undefined,
                        durationMs: typeof msg.durationMs === 'number' ? msg.durationMs : undefined,
                    },
                    sourceSessionId
                );
                break;
            }
            case 'netherlinkKeyRelease': {
                const deviceId = this.resolveCurrentNlkDeviceId(msg.deviceId, sourceSessionId);
                const bucketKey = deviceId || '__default__';
                this.pendingKeyControlByDevice.delete(bucketKey);
                void this.netherLinkManager?.cancelActiveInput(deviceId);
                break;
            }
        }
    }

    private enqueueKeyControl(payload: PendingKeyControlPayload, sourceSessionId?: string): void {
        const bucketKey = payload.deviceId || '__default__';
        if (this.keyControlInFlightDevices.has(bucketKey)) {
            this.pendingKeyControlByDevice.set(bucketKey, payload);
            return;
        }
        void this.drainKeyControlLoop(bucketKey, payload, sourceSessionId);
    }

    private async drainKeyControlLoop(
        bucketKey: string,
        initial: PendingKeyControlPayload,
        sourceSessionId?: string
    ): Promise<void> {
        if (!this.netherLinkManager) {
            return;
        }
        this.keyControlInFlightDevices.add(bucketKey);
        let current: PendingKeyControlPayload | undefined = initial;
        try {
            while (current && !this.disposed) {
                const task = current;
                current = undefined;
                try {
                    await this.executeSingleKeyControl(task);
                    if (!this.isDeviceStreaming(task.deviceId)) {
                        void this.captureAndPostNetherLinkFrame(task.deviceId, sourceSessionId);
                    }
                } catch (err) {
                    const text = err instanceof Error ? err.message : String(err);
                    if (!isBenignKeyControlError(text)) {
                        this.postNetherLinkError(err, sourceSessionId);
                    }
                }
                const next = this.pendingKeyControlByDevice.get(bucketKey);
                if (next) {
                    this.pendingKeyControlByDevice.delete(bucketKey);
                    current = next;
                }
            }
        } finally {
            this.keyControlInFlightDevices.delete(bucketKey);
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

    private async delayAndCapture(
        deviceId: string | undefined,
        delayMs: number,
        sourceSessionId?: string
    ): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        await this.captureAndPostNetherLinkFrame(deviceId, sourceSessionId);
    }

    private async captureAndPostNetherLinkFrame(
        deviceId?: string,
        sourceSessionId?: string,
        requestedMaxEdge?: number
    ): Promise<void> {
        if (!this.netherLinkManager) {
            return;
        }
        const snap = this.netherLinkManager.getSnapshot();
        const target = deviceId
            ? snap.devices.find(d => d.id === deviceId)
            : snap.devices.find(d => d.online && d.game?.phase === 'in_world');
        if (!target || !target.online || target.game?.phase !== 'in_world') {
            return;
        }
        if (this.captureInFlightDevices.has(target.id)) {
            return;
        }
        this.captureInFlightDevices.add(target.id);
        try {
            const configuredEdge =
                snap.deviceStreamMaxEdge[target.id] ?? snap.streamMaxEdge;
            const effectiveEdge = configuredEdge > 0 ? configuredEdge : (requestedMaxEdge ?? 1280);
            const frame = await this.netherLinkManager.captureScreen(effectiveEdge, target.id);
            const payload = {
                type: 'netherlinkFrame',
                deviceId: target.id,
                frame,
            };
            const targetSessionId = sourceSessionId ?? `${NETHERLINK_SESSION_PREFIX}${target.id}`;
            if (this.popoutManager.hasOpenWindow(targetSessionId)) {
                this.popoutManager.postToWindow(targetSessionId, payload);
            }
            if (this.panel) {
                await this.panel.webview.postMessage(payload);
            }
        } catch {
            // 自动流式抓帧偶发超时静默忽略，避免打断游戏操作
        } finally {
            this.captureInFlightDevices.delete(target.id);
        }
    }

    private postNetherLinkError(err: unknown, sourceSessionId?: string): void {
        const text = err instanceof Error ? err.message : String(err);
        this.postReplyToSource(
            {
                type: 'netherlinkActionError',
                error: text,
            },
            sourceSessionId
        );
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
        const fiducialCellPhysW =
            typeof msg.fiducialCellPhysW === 'number' && Number.isFinite(msg.fiducialCellPhysW) && msg.fiducialCellPhysW >= 2
                ? Math.round(msg.fiducialCellPhysW)
                : undefined;
        return {
            anchorLeft: Math.round(msg.anchorLeft * dpr),
            anchorTop: Math.round(msg.anchorTop * dpr),
            anchorWidth: Math.round(msg.anchorWidth * dpr),
            anchorHeight: Math.round(msg.anchorHeight * dpr),
            webviewWidth: Math.round(webviewWidthSafe(msg.webviewWidth) * dpr),
            webviewHeight: Math.round(webviewWidthSafe(msg.webviewHeight) * dpr),
            dpr,
            fiducialVisible: msg.fiducialVisible === true,
            fiducialEpoch:
                typeof msg.fiducialEpoch === 'number' && Number.isFinite(msg.fiducialEpoch)
                    ? Math.round(msg.fiducialEpoch)
                    : undefined,
            fiducialLeft:
                typeof msg.fiducialLeft === 'number' && Number.isFinite(msg.fiducialLeft)
                    ? Math.round(msg.fiducialLeft * dpr)
                    : undefined,
            fiducialTop:
                typeof msg.fiducialTop === 'number' && Number.isFinite(msg.fiducialTop)
                    ? Math.round(msg.fiducialTop * dpr)
                    : undefined,
            fiducialCellPhysW,
            fiducialRgb0:
                typeof msg.fiducialRgb0 === 'number' && Number.isFinite(msg.fiducialRgb0)
                    ? msg.fiducialRgb0 | 0
                    : undefined,
            fiducialRgb1:
                typeof msg.fiducialRgb1 === 'number' && Number.isFinite(msg.fiducialRgb1)
                    ? msg.fiducialRgb1 | 0
                    : undefined,
        };
    }

    private resolveNativeCrossPlatformKind(
        deviceId?: string
    ): NativeViewportTargetKind.ApkTranslator | NativeViewportTargetKind.AndroidEmulator | null {
        if (!isNativeViewportDockSupported || !deviceId || !this.netherLinkManager) {
            return null;
        }
        if (this.netherLinkManager.isManagedApkTranslatorDevice(deviceId)) {
            return NativeViewportTargetKind.ApkTranslator;
        }
        if (this.netherLinkManager.isManagedBuiltinEmulatorDevice(deviceId)) {
            return NativeViewportTargetKind.AndroidEmulator;
        }
        return null;
    }

    private isNativeCrossDeviceInWorld(deviceId: string): boolean {
        if (
            !this.netherLinkManager ||
            deviceId === '__booting_translator__' ||
            deviceId === '__booting_emulator__'
        ) {
            return false;
        }
        const snap = this.netherLinkManager.getSnapshot();
        const dev = snap.devices.find(d => d.id === deviceId);
        if (dev?.online) {
            if (dev.game?.phase === 'in_world') {
                return true;
            }
            // 游戏已进入过世界并正在原地重进存档（host.reload world/addons）：保持原生窗口持续嵌入在视口内，不拔出窗口也不回退显示冷启动进度大卡片
            if (
                dev.game?.phase === 'loading' &&
                (dev.game?.boot_stage === 'reloading_world' || (dev.game?.world_epoch ?? 0) >= 1)
            ) {
                return true;
            }
        }
        if (
            this.netherLinkManager.isManagedApkTranslatorDevice(deviceId) &&
            snap.apkTranslator?.online &&
            snap.apkTranslator.gamePhase === 'in_world'
        ) {
            return true;
        }
        return false;
    }

    private computeNativeCrossDockStateKey(
        snapshot = this.netherLinkManager?.getSnapshot()
    ): string {
        if (!snapshot) {
            return '';
        }
        const parts: string[] = [];
        for (const s of this.processManager.getSessions()) {
            if (s.state !== 'running') {
                continue;
            }
            const devId = extractNetherLinkDeviceId(s.id);
            const kind = this.resolveNativeCrossPlatformKind(devId);
            if (!devId || !kind) {
                continue;
            }
            const dev = snapshot.devices.find(d => d.id === devId);
            const phase = dev?.game?.phase ?? '';
            const bootStage = dev?.game?.boot_stage ?? '';
            const worldEpoch = dev?.game?.world_epoch ?? 0;
            const transPhase =
                kind === NativeViewportTargetKind.ApkTranslator ? snapshot.apkTranslator?.gamePhase ?? '' : '';
            const extraPid =
                kind === NativeViewportTargetKind.ApkTranslator
                    ? snapshot.apkTranslator?.pid ?? 0
                    : snapshot.builtinEmulator?.qemuPid ?? 0;
            parts.push(
                `${s.id}:${s.docked ? 1 : 0}:${dev?.online ? 1 : 0}:${phase}:${bootStage}:${worldEpoch}:${transPhase}:${extraPid}`
            );
        }
        return parts.join('|');
    }

    private needsNativeWindowDocking(prewarmForIncomingPc = false): boolean {
        if (!isNativeViewportDockSupported) {
            return false;
        }
        if (prewarmForIncomingPc || this.pendingPcLaunchCount > 0) {
            return true;
        }
        return this.processManager.getSessions().some(s => {
            if (s.state !== 'running' || !s.docked) {
                return false;
            }
            if (s.mcdkPid > 0) {
                return true;
            }
            const devId = extractNetherLinkDeviceId(s.id);
            return Boolean(devId && this.resolveNativeCrossPlatformKind(devId));
        });
    }

    private clearFiducialRetryTimers(): void {
        if (this.fiducialRetryTimer) {
            clearTimeout(this.fiducialRetryTimer);
            this.fiducialRetryTimer = undefined;
        }
    }

    private hideFiducialInWebview(): void {
        this.clearFiducialRetryTimers();
        this.activeLocateEpoch = 0;
        const hideEpoch = ++this.fiducialEpoch;
        if (this.lastMetrics && this.lastMetrics.fiducialVisible) {
            this.lastMetrics = {
                ...this.lastMetrics,
                fiducialVisible: false,
                fiducialEpoch: hideEpoch,
            };
        }
        if (this.panel && !this.disposed) {
            void this.panel.webview.postMessage({
                type: 'fiducialHide',
                epoch: hideEpoch,
            });
        }
        this.notifyFiducialDoneWaiters();
    }

    private triggerOpticalRelocateFromHost(resetRetries = true): void {
        this.clearFiducialRetryTimers();
        this.pendingOpticalRelocate = true;
        if (resetRetries) {
            this.fiducialRetryCount = 0;
        }
        const nextEpoch = ++this.fiducialEpoch;
        this.activeLocateEpoch = nextEpoch;
        if (this.panel && !this.disposed) {
            void this.panel.webview.postMessage({
                type: 'fiducialReseedAndShow',
                epoch: nextEpoch,
            });
        }
    }

    private scheduleNextRandomColorRetry(): void {
        this.clearFiducialRetryTimers();
        if (this.fiducialRetryCount >= GameViewportPanel.MAX_FIDUCIAL_COLOR_RETRIES) {
            // 连续多组随机互补色均未命中（如窗口正被外部软件全屏遮挡），立即隐藏标尺以免残留任何点点
            this.pendingOpticalRelocate = false;
            this.fiducialRetryCount = 0;
            this.hideFiducialInWebview();
            return;
        }
        this.fiducialRetryCount += 1;
        const delayMs = 40 * this.fiducialRetryCount;
        this.fiducialRetryTimer = setTimeout(() => {
            this.fiducialRetryTimer = undefined;
            if (this.disposed || !this.panel || !this.panel.visible || this.resizeDragActive) {
                return;
            }
            // 检测失败时自动通知前端推进 epoch 并更换一组全新随机互补色重绘
            this.triggerOpticalRelocateFromHost(false);
        }, delayMs);
        this.fiducialRetryTimer.unref?.();
    }

    private beginDragReleaseWatcher(): void {
        this.clearFiducialRetryTimers();
        if (this.dragSettlePushTimer) {
            clearTimeout(this.dragSettlePushTimer);
            this.dragSettlePushTimer = undefined;
        }
        if (!this.resizeDragActive) {
            this.resizeDragActive = true;
            this.hideFiducialInWebview();
            if (this.panel) {
                void this.panel.webview.postMessage({
                    type: 'hostResizeDragState',
                    dragging: true,
                });
            }
        }
        if (this.dragReleasePollTimer) {
            return;
        }
        this.dragReleasePollTimer = setInterval(() => {
            if (!this.panel || this.disposed) {
                this.stopDragReleaseWatcher();
                return;
            }
            void queryNativeViewportHostState(this.extensionUri.fsPath, this.zeroWidthMarker)
                .then(hostState => {
                    if (!hostState || !hostState.leftButtonDown) {
                        if (this.dragReleasePollTimer) {
                            clearInterval(this.dragReleasePollTimer);
                            this.dragReleasePollTimer = undefined;
                        }
                        this.resizeDragActive = false;
                        if (this.panel && !this.disposed) {
                            void this.panel.webview.postMessage({
                                type: 'hostResizeDragState',
                                dragging: false,
                            });
                            if (this.dragSettlePushTimer) {
                                clearTimeout(this.dragSettlePushTimer);
                            }
                            // 鼠标松开后等待尾帧布局落稳，若存在本地 PC 停靠窗口则亮出随机色标尺测准新位置并立即隐藏
                            this.dragSettlePushTimer = setTimeout(() => {
                                this.dragSettlePushTimer = undefined;
                                if (!this.panel || this.disposed || this.resizeDragActive) {
                                    return;
                                }
                                if (this.needsNativeWindowDocking()) {
                                    this.triggerOpticalRelocateFromHost();
                                } else {
                                    void this.panel.webview.postMessage({ type: 'requestMetrics' });
                                }
                            }, 36);
                            this.dragSettlePushTimer.unref?.();
                        }
                    }
                })
                .catch(() => undefined);
        }, 36);
        this.dragReleasePollTimer.unref?.();
    }

    private stopDragReleaseWatcher(): void {
        if (this.dragReleasePollTimer) {
            clearInterval(this.dragReleasePollTimer);
            this.dragReleasePollTimer = undefined;
        }
        if (this.dragSettlePushTimer) {
            clearTimeout(this.dragSettlePushTimer);
            this.dragSettlePushTimer = undefined;
        }
        this.resizeDragActive = false;
    }

    private async pushLayoutToNative(
        prequeriedHost?: Awaited<ReturnType<typeof queryNativeViewportHostState>>,
        scanOpticalFiducial = false,
        prewarmForIncomingPc = false
    ): Promise<void> {
        if (!this.panel || this.disposed) {
            return;
        }
        const m = this.lastMetrics;
        const activeTarget = this.processManager
            .getSessions()
            .find(s => s.id === this.activeSessionId && s.state === 'running' && s.docked);
        const activeCrossDevId = activeTarget
            ? extractNetherLinkDeviceId(activeTarget.id)
            : undefined;
        const activeCrossKind = this.resolveNativeCrossPlatformKind(activeCrossDevId);
        const isActiveNativeCrossReady = Boolean(
            activeCrossDevId && activeCrossKind && this.isNativeCrossDeviceInWorld(activeCrossDevId)
        );
        const isNativeDockedTabActive =
            Boolean(activeTarget && activeTarget.mcdkPid > 0) ||
            isActiveNativeCrossReady ||
            (prewarmForIncomingPc && !activeTarget) ||
            (this.pendingPcLaunchCount > 0 && !activeTarget);
        const visible =
            this.panel.visible === true &&
            isNativeDockedTabActive &&
            Boolean(m && m.anchorWidth >= 32 && m.anchorHeight >= 32);
        if (!m || m.anchorWidth < 32 || m.anchorHeight < 32) {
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

        const hostState =
            prequeriedHost ??
            (isNativeViewportDockSupported
                ? await queryNativeViewportHostState(this.extensionUri.fsPath, this.zeroWidthMarker)
                : undefined);

        const requiresNativeDock = this.needsNativeWindowDocking(prewarmForIncomingPc);
        const wantsOpticalLocate =
            requiresNativeDock &&
            (scanOpticalFiducial || this.pendingOpticalRelocate || !this.geometryTracker.isCalibrated) &&
            this.panel.visible &&
            Boolean(hostState && !hostState.leftButtonDown);

        if (wantsOpticalLocate && hostState) {
            const isFreshFiducialMetrics =
                m.fiducialVisible === true &&
                (this.activeLocateEpoch === 0 || m.fiducialEpoch === this.activeLocateEpoch) &&
                typeof m.fiducialLeft === 'number' &&
                typeof m.fiducialTop === 'number' &&
                typeof m.fiducialCellPhysW === 'number' &&
                m.fiducialCellPhysW >= 2 &&
                typeof m.fiducialRgb0 === 'number' &&
                typeof m.fiducialRgb1 === 'number';

            if (isFreshFiducialMetrics && !this.opticalScanInFlight) {
                const scanEpoch = m.fiducialEpoch ?? this.activeLocateEpoch;
                this.opticalScanInFlight = true;
                try {
                    const fidOffset = await locateNativeViewportFiducial(this.extensionUri.fsPath, {
                        hostTitleMarker: this.zeroWidthMarker,
                        fiducialLeft: m.fiducialLeft!,
                        fiducialTop: m.fiducialTop!,
                        fiducialCellPhysW: m.fiducialCellPhysW!,
                        fiducialRgb0: m.fiducialRgb0!,
                        fiducialRgb1: m.fiducialRgb1!,
                        webviewWidth: m.webviewWidth,
                        webviewHeight: m.webviewHeight,
                    });
                    if (fidOffset) {
                        this.pendingOpticalRelocate = false;
                        this.fiducialRetryCount = 0;
                        this.geometryTracker.applyOpticalFiducialOffset(fidOffset, m, hostState);
                        // 定位完成：立即递增 epoch 并隐藏顶边随机色标尺，阻断一切在途旧消息重开标尺
                        this.hideFiducialInWebview();
                    } else if (this.pendingOpticalRelocate && scanEpoch === this.activeLocateEpoch) {
                        // 检测失败：自动旋转色相更换随机互补色并重试
                        this.scheduleNextRandomColorRetry();
                    }
                } finally {
                    this.opticalScanInFlight = false;
                }
            } else if (
                !this.opticalScanInFlight &&
                !this.fiducialRetryTimer &&
                this.activeLocateEpoch === 0
            ) {
                // 标尺当前处于隐藏态且尚未发起本轮请求，由宿主统一发起带唯一 epoch 的随机色显示请求
                this.triggerOpticalRelocateFromHost(true);
            }
        } else if (m.fiducialVisible && !this.opticalScanInFlight) {
            // 兜底必隐不变量：只要当前已无需光学定位（如启动期已完成校准），发现前端标尺仍可见立即强制隐藏！
            this.hideFiducialInWebview();
        }

        const resolved = this.geometryTracker.updateOnMetrics(m, hostState);

        await updateNativeViewportLayout(this.extensionUri.fsPath, {
            hostTitleMarker: this.zeroWidthMarker,
            relX: resolved.relX,
            relY: resolved.relY,
            width: resolved.width,
            height: resolved.height,
            webviewW: m.webviewWidth,
            webviewH: m.webviewHeight,
            dpr: m.dpr,
            useFallbackGeometry: resolved.useFallbackGeometry,
            visible,
        });
    }

    private syncAllGameDockModes(): Promise<void> {
        if (this.disposed) {
            return Promise.resolve();
        }
        if (this.syncDockInFlight) {
            this.syncDockQueued = true;
            return this.syncDockInFlight;
        }
        const runLoop = async (): Promise<void> => {
            do {
                this.syncDockQueued = false;
                if (this.disposed) {
                    break;
                }
                const sessions = this.processManager.getSessions();
                const panelOpen = Boolean(this.panel);

                for (const session of sessions) {
                    if (this.disposed) {
                        break;
                    }
                    if (session.state !== 'running') {
                        continue;
                    }
                    if (session.mcdkPid > 0) {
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
                        continue;
                    }

                    const devId = extractNetherLinkDeviceId(session.id);
                    const crossKind = this.resolveNativeCrossPlatformKind(devId);
                    if (!devId || !crossKind || !this.netherLinkManager) {
                        continue;
                    }
                    const isInWorld = this.isNativeCrossDeviceInWorld(devId);
                    const snapDev = this.netherLinkManager
                        .getSnapshot()
                        .devices.find(d => d.id === devId);
                    let targetPid = 0;
                    if (crossKind === NativeViewportTargetKind.ApkTranslator) {
                        const trans = this.netherLinkManager.getApkTranslator();
                        const devGamePid =
                            typeof snapDev?.game?.pid === 'number' && snapDev.game.pid > 0
                                ? snapDev.game.pid
                                : 0;
                        const activeGamePid = devGamePid || (trans ? trans.getActiveGamePid() : 0);
                        targetPid =
                            activeGamePid > 0
                                ? activeGamePid
                                : isInWorld && trans
                                  ? await trans.ensureResolvedGamePid()
                                  : 0;
                    } else if (crossKind === NativeViewportTargetKind.AndroidEmulator) {
                        const emu = this.netherLinkManager.getBuiltinEmulator();
                        if (emu) {
                            if (isInWorld) {
                                await emu.ensureGameLandscapeWindow(true);
                            }
                            const eSnap = emu.getSnapshot();
                            targetPid =
                                eSnap.qemuPid > 0
                                    ? eSnap.qemuPid
                                    : isInWorld
                                      ? await emu.ensureResolvedQemuPid()
                                      : 0;
                        }
                    }

                    const prevTracked = this.activeNativeCrossPlatformPids.get(session.id);
                    if (prevTracked && prevTracked.pid > 0 && prevTracked.pid !== targetPid) {
                        await removeNativeViewportGame(this.extensionUri.fsPath, prevTracked.pid);
                        this.activeNativeCrossPlatformPids.delete(session.id);
                    }
                    if (targetPid <= 0) {
                        continue;
                    }

                    if (!session.docked || !panelOpen) {
                        if (crossKind === NativeViewportTargetKind.ApkTranslator) {
                            this.activeNativeCrossPlatformPids.set(session.id, {
                                pid: targetPid,
                                kind: crossKind,
                            });
                            await setNativeViewportTargetMode(
                                this.extensionUri.fsPath,
                                targetPid,
                                NativeViewportDockMode.Standalone,
                                crossKind
                            );
                        } else if (prevTracked) {
                            await setNativeViewportTargetMode(
                                this.extensionUri.fsPath,
                                targetPid,
                                NativeViewportDockMode.Standalone,
                                crossKind
                            );
                        }
                        continue;
                    }

                    this.activeNativeCrossPlatformPids.set(session.id, {
                        pid: targetPid,
                        kind: crossKind,
                    });
                    // 加载期保持离屏停泊渲染并在标签页展示 5 步实时进度卡片；进入世界后立即以 0 误差光学坐标嵌入原生窗口
                    if (session.id === this.activeSessionId && isInWorld) {
                        await setNativeViewportTargetMode(
                            this.extensionUri.fsPath,
                            targetPid,
                            NativeViewportDockMode.DockedActive,
                            crossKind
                        );
                    } else {
                        await setNativeViewportTargetMode(
                            this.extensionUri.fsPath,
                            targetPid,
                            NativeViewportDockMode.DockedHidden,
                            crossKind
                        );
                    }
                }
                if (!this.disposed) {
                    this.syncStandaloneActionPoller();
                    await this.pushLayoutToNative();
                }
            } while (this.syncDockQueued && !this.disposed);
        };

        const p = runLoop().finally(() => {
            if (this.syncDockInFlight === p) {
                this.syncDockInFlight = undefined;
            }
        });
        this.syncDockInFlight = p;
        return p;
    }

    private postSessionsState(): void {
        const sessions: ManagedSessionSnapshot[] = this.processManager.getSessions();
        const pcStreamingFallback = !isNativeViewportDockSupported && process.platform === 'win32';
        if (this.panel) {
            void this.panel.webview.postMessage({
                type: 'sessionsState',
                sessions,
                activeSessionId: this.activeSessionId ?? null,
                pcStreamingFallback,
                nativeDockedCrossPlatform: isNativeViewportDockSupported,
                pendingPcLaunch: this.pendingPcLaunchCount > 0,
            });
        }
        this.popoutManager.broadcastToAllWindows({
            type: 'sessionsState',
            sessions,
            pcStreamingFallback,
            nativeDockedCrossPlatform: false,
        });
        this.syncStandaloneActionPoller();
    }

    private hasAnyStandaloneNativeOverlaySession(): boolean {
        if (!isNativeViewportDockSupported || this.disposed) {
            return false;
        }
        const panelOpen = Boolean(this.panel);
        for (const s of this.processManager.getSessions()) {
            if (s.state !== 'running') {
                continue;
            }
            if (s.docked && panelOpen) {
                continue;
            }
            if (s.mcdkPid > 0) {
                return true;
            }
            const devId = extractNetherLinkDeviceId(s.id);
            if (
                devId &&
                this.resolveNativeCrossPlatformKind(devId) === NativeViewportTargetKind.ApkTranslator
            ) {
                return true;
            }
        }
        return false;
    }

    private syncStandaloneActionPoller(): void {
        if (!this.hasAnyStandaloneNativeOverlaySession()) {
            this.stopStandaloneActionPoller();
            return;
        }
        if (this.standaloneActionPollTimer) {
            return;
        }
        this.standaloneActionPollTimer = setInterval(() => {
            if (this.disposed || !this.hasAnyStandaloneNativeOverlaySession()) {
                this.stopStandaloneActionPoller();
                return;
            }
            void pollNativeViewportActions(this.extensionUri.fsPath).then(actions => {
                if (this.disposed || actions.length === 0) {
                    return;
                }
                const sessions = this.processManager.getSessions();
                for (const act of actions) {
                    const matched = sessions.find(s => {
                        if (s.state !== 'running') {
                            return false;
                        }
                        if (act.kind === NativeViewportTargetKind.LocalPc) {
                            return s.mcdkPid === act.pid;
                        }
                        if (act.kind === NativeViewportTargetKind.ApkTranslator) {
                            const tracked = this.activeNativeCrossPlatformPids.get(s.id);
                            if (tracked && tracked.pid === act.pid) {
                                return true;
                            }
                            const devId = extractNetherLinkDeviceId(s.id);
                            return Boolean(
                                devId &&
                                    this.netherLinkManager?.isManagedApkTranslatorDevice(devId)
                            );
                        }
                        return false;
                    });
                    if (!matched) {
                        continue;
                    }
                    if (act.action === 'dock') {
                        void this.dockSession(matched.id);
                    } else if (act.action === 'reload_world') {
                        if (matched.mcdkPid > 0) {
                            void this.hostBridgeManager
                                ?.triggerHotReload('world', matched.mcdkPid)
                                .catch(() => undefined);
                        } else {
                            const devId = extractNetherLinkDeviceId(matched.id);
                            if (devId) {
                                void this.netherLinkManager
                                    ?.reloadGame('world', devId)
                                    .catch(() => undefined);
                            }
                        }
                    }
                }
            });
        }, 160);
        this.standaloneActionPollTimer.unref?.();
    }

    private stopStandaloneActionPoller(): void {
        if (this.standaloneActionPollTimer) {
            clearInterval(this.standaloneActionPollTimer);
            this.standaloneActionPollTimer = undefined;
        }
    }

    private async postDebugKeybindings(): Promise<void> {
        const payload = {
            type: 'debugKeybindings',
            debugOptions: getGlobalSettings().debugKeybindings,
        };
        if (this.panel) {
            try {
                await this.panel.webview.postMessage(payload);
            } catch {
                // ignore
            }
        }
        this.popoutManager.broadcastToAllWindows(payload);
    }

    private lastMappedStreamWsUrl?: string;

    /**
     * 解析供 Webview 或远程客户端浏览器连接的视频流端点：
     * 本机直连保持零开销 `ws://127.0.0.1:<port>`；Remote-SSH 等远程宿主下自动经 `asExternalUri` 建立端口转发隧道。
     */
    private async resolveWebviewStreamEndpoint(): Promise<NlkStreamEndpointInfo | null> {
        if (!this.netherLinkManager) {
            return null;
        }
        const raw = await this.netherLinkManager.getStreamEndpoint();
        if (!isRemoteExtensionHost()) {
            return raw;
        }
        const localHttpUri = vscode.Uri.parse(`http://127.0.0.1:${raw.port}`);
        const externalUri = await vscode.env.asExternalUri(localHttpUri);
        const mappedWsUrl = httpUriToWebSocketBaseUrl(externalUri.toString(true));
        this.lastMappedStreamWsUrl = mappedWsUrl;
        return {
            ...raw,
            wsUrl: mappedWsUrl,
        };
    }

    private getHtml(webview: vscode.Webview): string {
        const nonce = getNonce();
        const lang = vscode.env.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
        const webviewPath = vscode.Uri.joinPath(this.extensionUri, 'out', 'webview');
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.css'));
        const codiconsUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'codicons', 'codicon.css'));
        const connectSrc = buildViewportConnectSrcCsp(
            isRemoteExtensionHost(),
            this.lastMappedStreamWsUrl
        );

        return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data: blob:; connect-src ${connectSrc};">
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
