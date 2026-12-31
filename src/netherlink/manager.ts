import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    MCDEV_ROOT_SETTING_KEY,
    annotateBatchWithLogFilter,
    getCurrentExtensionVersion,
    getGlobalSettings,
    getMcdevSetting,
    reconcileProjectMcdevJsonOnDisk,
    updateMcdevSetting,
} from '../config';
import { McdkProcessManager, ParsedLogLine } from '../runtime';
import { writeNlkRuntimeConfig } from '../utils';
import {
    capturePcMinecraftWindowAudio,
    capturePcMinecraftWindowFrame,
    postPcMinecraftWindowInput,
    shutdownPcMinecraftWindowAudio,
} from '../native/pcWindowStream';
import {
    BUNDLED_NETHERLINK_APK_NAME,
    BUNDLED_NETHERLINK_MIN_AGENT_VERSION,
    BUNDLED_NETHERLINK_VERSION_CODE,
    EMULATOR_HIDE_INFINITE_WORLD_WARNING_SETTING_KEY,
    LEGACY_MCDK_ANDROID_PACKAGE,
    NETHERLINK_ADB_CONTROL_RECEIVER_COMPONENT,
    NETHERLINK_ADB_PAIR_ACTION,
    NETHERLINK_ADB_WAKE_ACTION,
    NETHERLINK_ANDROID_PACKAGE,
    NETHERLINK_DEFAULT_PORT,
    NETHERLINK_LAUNCHER_COMPONENT,
    NETHERLINK_PAIR_URI_PREFIX,
    VALID_STREAM_CODEC_MODES,
    VALID_STREAM_FPS_VALUES,
    VALID_STREAM_MAX_EDGE_VALUES,
    applyDeviceOrder,
    assignDeviceAdbSerial,
    buildShareablePairingUri,
    clampRelativeCoord,
    classifyNlkDeviceRoute,
    classifyPairingAddresses,
    convertNlkLogRecord,
    deduplicateManagedBuiltinEmulatorDevices,
    extractPairingOffer,
    hasCrossPlatformGameLeftWorld,
    isApkSignatureConflictError,
    isApkTranslatorDevice,
    isConnectorAgentOutdated,
    isManagedBuiltinSdkEmulatorName,
    isNlkDaemonOutdated,
    isNlkGamePhaseLive,
    isRemoteWindowsPcDevice,
    isUnsupportedWirelessApkPushError,
    localizeRemotePcLinkError,
    normalizeDeviceOrderIds,
    parseDumpsysPackageVersionCode,
    parseNlkJsonOutput,
    parseRemotePcAgentStatus,
    pickLaunchTargetDevice,
    pickSyncTargetDevices,
    pickTargetDevice,
    pruneStaleDeviceAdbSerials,
    reconcileDeviceAdbSerialMapOnInit,
    resolveConnectedPeConnectorTarget,
    resolvePairingCompletion,
    resolveUninstallConnectorPackage,
    shouldPromptEmulatorInfiniteWorldWarning,
    shouldShowDeviceStreamDropdowns,
    summarizeSyncResult,
} from './protocol';
import {
    DaemonControlClient,
    NetherLinkStreamServer,
    NlkDaemonInfo,
    NlkStreamEndpointInfo,
    hasPairedNlkDevices,
    readNlkDaemonInfo,
    resolveNlkHomeDir,
} from './streamServer';
import type { BuiltinEmulatorManager } from '../emulator';
import {
    EmulatorNativeInputEvent,
    setEmulatorGameInputStateNative,
    setEmulatorWindowLoadingStatus,
    waitEmulatorInputEventsNative,
} from '../emulator/nativeWindow';
import { isRemoteNameActive } from '../utils/remoteUri';
import { shouldSuggestMultiLaneFallbackOnLaunchFailure, type ApkTranslatorManager } from '../translator';
import {
    CrossPlatformTargetKind,
    buildCrossPlatformLaunchProgress,
    deriveLiveLaunchProgressFromDevice,
    formatTranslatorLaunchBadgeName,
} from './launchProgress';
import {
    NetherLinkLaunchProgress,
    NetherLinkLaunchStepId,
    NetherLinkPairingOffer,
    NetherLinkSimulatorFrame,
    NetherLinkStateSnapshot,
    NetherLinkStreamCodecMode,
    NlkDeviceSummary,
    NlkEnvelope,
    NlkExecResult,
    NlkLogsPayload,
    NlkObservation,
    NlkShotPayload,
    NlkUiQueryResult,
    NlkUsbStatus,
    RemotePcAgentStatus,
} from './types';

const AUTO_SYNC_KEY = 'netherlink.autoSyncOnSave.v2';
const AUTO_REFRESH_MS_KEY = 'netherlink.autoRefreshMs';
const DEVICE_REFRESH_MAP_KEY = 'netherlink.deviceRefreshMs';
const STREAM_CODEC_MODE_KEY = 'netherlink.streamCodecMode';
const DEVICE_CODEC_MODE_MAP_KEY = 'netherlink.deviceCodecModes';
const STREAM_FPS_KEY = 'netherlink.streamFps';
const DEVICE_STREAM_FPS_MAP_KEY = 'netherlink.deviceStreamFps';
const STREAM_MAX_EDGE_KEY = 'netherlink.streamMaxEdge';
const DEVICE_STREAM_MAX_EDGE_MAP_KEY = 'netherlink.deviceStreamMaxEdge';
const USB_PAIRED_DEVICES_KEY = 'netherlink.usbPairedDeviceIds';
const DEVICE_ADB_SERIAL_MAP_KEY = 'netherlink.deviceAdbSerials';
const SELECTED_DEVICE_KEY = 'netherlink.selectedDeviceId';
const DEVICE_ORDER_GLOBAL_KEY = 'netherlink.deviceOrder';
const REMOTE_DEVICE_NAME_SETTING_KEY = 'netherlink.remoteDeviceName';
const STATUS_POLL_INTERVAL_MS = 2500;
const ACTIVE_GAME_STATUS_POLL_INTERVAL_MS = 1000;
const LOG_POLL_INTERVAL_MS = 1200;
const AUTO_CONNECTOR_SCAN_INTERVAL_MS = 4500;
const AUTO_PAIR_SERIAL_COOLDOWN_MS = 15_000;
const DEFAULT_AUTO_REFRESH_MS = -1;
const VALID_AUTO_REFRESH_VALUES = [-1, 500, 1000, 1500] as const;
const APK_FILENAME = BUNDLED_NETHERLINK_APK_NAME;

interface RunNlkOptions {
    cwd?: string;
    stdinText?: string;
    timeoutMs?: number;
    includeDeviceSelector?: boolean;
    deviceIdOverride?: string;
}

interface RunNlkRawResult<T> {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    envelope: NlkEnvelope<T> | null;
}

export type CrossPlatformRevealMode = 'devices' | 'pair' | 'translator' | 'emulator';

export interface CrossPlatformLaunchReadiness {
    readonly ready: boolean;
    readonly message?: string;
    readonly revealMode?: CrossPlatformRevealMode;
    readonly targetDevice?: NlkDeviceSummary;
}

export class NetherLinkManager implements vscode.Disposable {
    private readonly stateEmitter = new vscode.EventEmitter<NetherLinkStateSnapshot>();
    private readonly manualCaptureEmitter = new vscode.EventEmitter<string | undefined>();
    private readonly activePollSources = new Set<string>();
    private readonly logCursors = new Map<string, number>();
    private readonly cachedRotations = new Map<string, [number, number]>();
    private readonly sessionLabelsByDevice = new Map<string, string>();
    private readonly activeExternalSessions = new Set<string>();
    private readonly pendingLaunchSessions = new Set<string>();
    private readonly launchProgressBySession = new Map<string, NetherLinkLaunchProgress>();
    private readonly inFlightAutoBootSessions = new Set<string>();
    private readonly lastOnlineAdbSerials = new Set<string>();
    private readonly rawDeviceNamesById = new Map<string, string>();
    private readonly autoPairCooldownBySerial = new Map<string, number>();
    private readonly notifiedOutdatedDeviceIds = new Set<string>();
    private readonly notifiedLegacyVanillaSerials = new Set<string>();
    private readonly busyByDevice = new Map<string, string>();
    private readonly stoppingDeviceIds = new Set<string>();
    private readonly reloadingWorldUntilByDevice = new Map<string, number>();
    private readonly enteredWorldDeviceIds = new Set<string>();
    private readonly userExitedWorldDeviceIds = new Set<string>();
    private readonly pendingLaunchBaselineByDevice = new Map<
        string,
        { previousSession: string | null; previousPhase: string; fresh: boolean }
    >();
    private readonly offlineSessionSinceByDevice = new Map<string, number>();
    private pairingBaselineOnlineIds = new Set<string>();
    private readonly daemonControl = new DaemonControlClient();
    private readonly cancelControl = new DaemonControlClient();
    private readonly emuInputControl = new DaemonControlClient();
    private emuNativeInputTargetId = '';
    private emuNativeTextInputActive = false;
    private emuNativeInputLoopRunning = false;
    private readonly streamServer: NetherLinkStreamServer;
    private readonly activeStreamCodecs: Record<string, string> = {};
    private readonly saveWatcherDisposable: vscode.Disposable;
    private readonly configWatcherDisposable: vscode.Disposable;

    private statusPollTimer?: NodeJS.Timeout;
    private currentStatusPollIntervalMs = 0;
    private logPollTimer?: NodeJS.Timeout;
    private saveSyncDebounceTimer?: NodeJS.Timeout;
    private usbPairWatchTimer?: NodeJS.Timeout;
    private readonly usbPairSentSerials = new Set<string>();
    private waitPairProcess?: cp.ChildProcess;
    private persistentDaemonProcess?: cp.ChildProcess;
    private persistentPcAgentProcess?: cp.ChildProcess;
    private remotePcAgentStatus: RemotePcAgentStatus | null = null;
    private dismissedRemotePcRawError: string | null = null;
    private pcAgentBootChecked = false;

    private statusRefreshInFlight = false;
    private statusRefreshPromise?: Promise<NetherLinkStateSnapshot>;
    private logPollInFlight = false;
    private autoPairScanInFlight = false;
    private infiniteWorldPromptInFlight = false;
    private lastAutoPairScanAtMs = 0;
    private lastEmittedSnapshotJson = '';
    private disposed = false;

    private cachedVersion?: string;
    private daemonRunning = false;
    private listenEndpoint?: string;
    private devices: NlkDeviceSummary[] = [];
    private deviceOrder: string[];
    private selectedDeviceId: string;
    private usbStatus: NlkUsbStatus | null = null;
    private usbPairedDeviceIds: Set<string>;
    private deviceAdbSerials: Record<string, string>;
    private usbPairingActive = false;
    private usbReconcileInFlight = false;
    private daemonStartedAtMs = 0;
    private autoSyncOnSave: boolean;
    private autoRefreshMs: number;
    private deviceRefreshMs: Record<string, number>;
    private streamCodecMode: NetherLinkStreamCodecMode;
    private deviceCodecModes: Record<string, NetherLinkStreamCodecMode>;
    private streamFps: number;
    private deviceStreamFps: Record<string, number>;
    private streamMaxEdge: number;
    private deviceStreamMaxEdge: Record<string, number>;
    private pairingOffer: NetherLinkPairingOffer | null = null;
    private busyAction: string | null = null;
    private lastSyncSummary?: string;
    private lastMessage?: string;
    private lastError?: string;
    private builtinEmulator?: BuiltinEmulatorManager;
    private apkTranslator?: ApkTranslatorManager;
    private lastNemcFallbackPromptAt = 0;
    private readonly emulatorDisposables: vscode.Disposable[] = [];
    private readonly translatorDisposables: vscode.Disposable[] = [];

    public readonly onDidChangeState = this.stateEmitter.event;
    public readonly onDidRequestManualCapture = this.manualCaptureEmitter.event;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly processManager?: McdkProcessManager
    ) {
        this.autoSyncOnSave = context.workspaceState.get<boolean>(AUTO_SYNC_KEY, true);
        const savedOrder = context.globalState.get<unknown[]>(DEVICE_ORDER_GLOBAL_KEY, []);
        this.deviceOrder = Array.isArray(savedOrder) ? normalizeDeviceOrderIds(savedOrder) : [];
        const savedUsbIds = context.workspaceState.get<string[]>(USB_PAIRED_DEVICES_KEY, []);
        this.usbPairedDeviceIds = new Set(Array.isArray(savedUsbIds) ? savedUsbIds.filter(Boolean) : []);
        const globalSerialMap = context.globalState.get<Record<string, string>>(DEVICE_ADB_SERIAL_MAP_KEY);
        const workspaceSerialMap = context.workspaceState.get<Record<string, string>>(DEVICE_ADB_SERIAL_MAP_KEY);
        const serialInit = reconcileDeviceAdbSerialMapOnInit(globalSerialMap, workspaceSerialMap);
        this.deviceAdbSerials = serialInit.serials;
        if (serialInit.shouldUpdateGlobal) {
            void context.globalState.update(DEVICE_ADB_SERIAL_MAP_KEY, { ...this.deviceAdbSerials });
        }
        if (serialInit.shouldClearWorkspace) {
            void context.workspaceState.update(DEVICE_ADB_SERIAL_MAP_KEY, undefined);
        }
        const savedRefresh = context.workspaceState.get<number>(AUTO_REFRESH_MS_KEY, DEFAULT_AUTO_REFRESH_MS);
        this.autoRefreshMs = (VALID_AUTO_REFRESH_VALUES as readonly number[]).includes(savedRefresh)
            ? savedRefresh
            : DEFAULT_AUTO_REFRESH_MS;
        const rawMap = context.workspaceState.get<Record<string, number>>(DEVICE_REFRESH_MAP_KEY, {});
        this.deviceRefreshMs = {};
        if (rawMap && typeof rawMap === 'object') {
            for (const [devId, val] of Object.entries(rawMap)) {
                if ((VALID_AUTO_REFRESH_VALUES as readonly number[]).includes(val)) {
                    this.deviceRefreshMs[devId] = val;
                }
            }
        }

        const savedCodec = context.workspaceState.get<NetherLinkStreamCodecMode>(STREAM_CODEC_MODE_KEY, 'auto');
        this.streamCodecMode = VALID_STREAM_CODEC_MODES.includes(savedCodec) ? savedCodec : 'auto';
        const rawCodecMap = context.workspaceState.get<Record<string, NetherLinkStreamCodecMode>>(DEVICE_CODEC_MODE_MAP_KEY, {});
        this.deviceCodecModes = {};
        if (rawCodecMap && typeof rawCodecMap === 'object') {
            for (const [devId, val] of Object.entries(rawCodecMap)) {
                if (VALID_STREAM_CODEC_MODES.includes(val)) {
                    this.deviceCodecModes[devId] = val;
                }
            }
        }

        const savedFps = context.workspaceState.get<number>(STREAM_FPS_KEY, 0);
        this.streamFps = (VALID_STREAM_FPS_VALUES as readonly number[]).includes(savedFps) ? savedFps : 0;
        const rawFpsMap = context.workspaceState.get<Record<string, number>>(DEVICE_STREAM_FPS_MAP_KEY, {});
        this.deviceStreamFps = {};
        if (rawFpsMap && typeof rawFpsMap === 'object') {
            for (const [devId, val] of Object.entries(rawFpsMap)) {
                if ((VALID_STREAM_FPS_VALUES as readonly number[]).includes(val)) {
                    this.deviceStreamFps[devId] = val;
                }
            }
        }

        const savedMaxEdge = context.workspaceState.get<number>(STREAM_MAX_EDGE_KEY, 0);
        this.streamMaxEdge = (VALID_STREAM_MAX_EDGE_VALUES as readonly number[]).includes(savedMaxEdge)
            ? savedMaxEdge
            : 0;
        const rawMaxEdgeMap = context.workspaceState.get<Record<string, number>>(
            DEVICE_STREAM_MAX_EDGE_MAP_KEY,
            {}
        );
        this.deviceStreamMaxEdge = {};
        if (rawMaxEdgeMap && typeof rawMaxEdgeMap === 'object') {
            for (const [devId, val] of Object.entries(rawMaxEdgeMap)) {
                if ((VALID_STREAM_MAX_EDGE_VALUES as readonly number[]).includes(val)) {
                    this.deviceStreamMaxEdge[devId] = val;
                }
            }
        }
        this.selectedDeviceId = context.workspaceState.get<string>(SELECTED_DEVICE_KEY, '');

        this.streamServer = new NetherLinkStreamServer({
            ensureStreamDaemon: () => this.ensureStreamCapableDaemon(),
            onStreamMeta: (devId, meta) => {
                if (!devId) {
                    return;
                }
                let changed = false;
                if (this.activeStreamCodecs[devId] !== meta.codec) {
                    this.activeStreamCodecs[devId] = meta.codec;
                    changed = true;
                }
                // 若用户显式指定了 H.265/H.264，但设备无对应硬件编码器而自动回退到其他编码（如模拟器回退到 MJPEG），自动将下拉框同步为实际生效编码
                const configured = this.deviceCodecModes[devId];
                const actualMode = meta.codec as NetherLinkStreamCodecMode;
                if (
                    configured &&
                    configured !== 'auto' &&
                    configured !== actualMode &&
                    VALID_STREAM_CODEC_MODES.includes(actualMode)
                ) {
                    this.deviceCodecModes[devId] = actualMode;
                    void this.context.workspaceState.update(DEVICE_CODEC_MODE_MAP_KEY, this.deviceCodecModes);
                    changed = true;
                }
                if (changed) {
                    this.emitState();
                }
            },
            onStreamClosed: devId => {
                if (devId && this.activeStreamCodecs[devId] !== undefined) {
                    delete this.activeStreamCodecs[devId];
                    this.emitState();
                }
            },
            capturePcWindowFrame: (pid, maxHeight) =>
                capturePcMinecraftWindowFrame(this.context.extensionPath, pid, maxHeight),
            capturePcWindowAudio: pid =>
                capturePcMinecraftWindowAudio(this.context.extensionPath, pid),
            postPcWindowInput: (pid, cmd) =>
                postPcMinecraftWindowInput(this.context.extensionPath, pid, cmd),
        });

        this.saveWatcherDisposable = vscode.workspace.onDidSaveTextDocument(doc => {
            this.handleDocumentSaved(doc);
        });
        this.configWatcherDisposable = vscode.workspace.onDidChangeConfiguration(evt => {
            if (evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY)) {
                this.cachedVersion = undefined;
                this.emitState();
                void this.refreshStatus(true);
            }
        });
    }

    public getStreamServer(): NetherLinkStreamServer {
        return this.streamServer;
    }

    public getBuiltinEmulator(): BuiltinEmulatorManager | undefined {
        return this.builtinEmulator;
    }

    public getApkTranslator(): ApkTranslatorManager | undefined {
        return this.apkTranslator;
    }

    public isManagedApkTranslatorDevice(deviceId: string): boolean {
        if (!deviceId) {
            return false;
        }
        if (deviceId === '__booting_translator__') {
            return true;
        }
        if (this.apkTranslator && this.apkTranslator.getManagedDeviceId() === deviceId) {
            return true;
        }
        const dev = this.devices.find(d => d.id === deviceId);
        return isApkTranslatorDevice(dev);
    }

    public isManagedBuiltinEmulatorDevice(deviceId: string): boolean {
        if (!deviceId || !this.builtinEmulator) {
            return false;
        }
        if (deviceId === '__booting_emulator__') {
            return true;
        }
        const dev = this.devices.find(d => d.id === deviceId);
        if (dev?.isRemotePc || dev?.isApkTranslator) {
            return false;
        }
        const mappedSerial = this.deviceAdbSerials[deviceId];
        if (mappedSerial && mappedSerial === this.builtinEmulator.serial) {
            return true;
        }
        const rawName = this.rawDeviceNamesById.get(deviceId) || '';
        if (isManagedBuiltinSdkEmulatorName(rawName, dev?.platform)) {
            return true;
        }
        return Boolean(dev && /^(?:Android \d+|mcdk_android_\d+)$/i.test((dev.name || '').trim()));
    }

    private computeDeviceEmulatorRunning(dev: NlkDeviceSummary): boolean {
        if (!dev.isEmulator) {
            return false;
        }
        if (dev.online) {
            return true;
        }
        if (this.isManagedBuiltinEmulatorDevice(dev.id)) {
            return this.builtinEmulator?.getSnapshot().vmState === 'running';
        }
        const serial = this.deviceAdbSerials[dev.id];
        if (!serial) {
            return false;
        }
        if (this.lastOnlineAdbSerials.has(serial)) {
            return true;
        }
        return Boolean(
            this.usbStatus?.devices?.some(item => item.serial === serial && item.state === 'device')
        );
    }

    /**
     * 启动跨端游戏前的零延迟在线状态校验：
     * 若尚未添加任何设备，或当前目标手机/模拟器处于离线状态，返回明确提示文案与应自动展开的面板模式。
     */
    public checkLaunchReadiness(): CrossPlatformLaunchReadiness {
        const emuSnap = this.builtinEmulator?.getSnapshot();
        const transSnap = this.apkTranslator?.getSnapshot();
        if (this.devices.length === 0) {
            if (transSnap?.apkValid && !transSnap.online) {
                return {
                    ready: false,
                    revealMode: 'translator',
                    message: this.isZh
                        ? 'APK 动态转译器尚未启用上线，请先在展开的转译器面板中点击「启用转译器」'
                        : 'APK translator is not online yet. Click "Enable Translator" in the translator panel first.',
                };
            }
            if (emuSnap?.provisionState === 'ready' && emuSnap.vmState !== 'running') {
                return {
                    ready: false,
                    revealMode: 'emulator',
                    message: this.isZh
                        ? '当前无在线测试设备（安卓模拟器尚未启动），请先在展开的面板中启动模拟器、添加转译器或添加手机设备'
                        : 'No online device (Android emulator is stopped). Start the emulator, add a translator, or add a phone first.',
                };
            }
            return {
                ready: false,
                revealMode: 'pair',
                message: this.isZh
                    ? '尚未添加测试设备，请先添加手机设备、添加转译器或部署安卓模拟器'
                    : 'No test device added yet. Add a phone, add an APK translator, or deploy the Android emulator first.',
            };
        }

        const target = pickLaunchTargetDevice(this.devices, this.selectedDeviceId);

        if (!target || !target.online) {
            const isEmu = Boolean(target?.isEmulator);
            const isRemotePc = Boolean(target?.isRemotePc);
            const isTranslator = Boolean(target?.isApkTranslator);
            const devLabel = target?.name ? (this.isZh ? `「${target.name}」` : ` "${target.name}"`) : '';
            if (isTranslator) {
                return {
                    ready: false,
                    revealMode: 'translator',
                    targetDevice: target,
                    message: this.isZh
                        ? `APK 动态转译器${devLabel}当前处于离线状态，请先在转译器面板中启用连接`
                        : `APK translator${devLabel} is offline. Enable it in the translator panel first.`,
                };
            }
            if (isRemotePc) {
                return {
                    ready: false,
                    revealMode: 'devices',
                    targetDevice: target,
                    message: this.isZh
                        ? `远程 PC 设备${devLabel}当前处于离线状态，请确保远程电脑已启动并接入 MCDevBench`
                        : `Remote PC${devLabel} is offline. Make sure the remote PC is running and connected to MCDevBench.`,
                };
            }
            if (isEmu) {
                return {
                    ready: false,
                    revealMode: 'emulator',
                    targetDevice: target,
                    message: this.isZh
                        ? `安卓模拟器${devLabel}当前处于离线状态，请先启动模拟器后再运行游戏`
                        : `Android emulator${devLabel} is offline. Start the emulator before running the game.`,
                };
            }
            return {
                ready: false,
                revealMode: 'devices',
                targetDevice: target,
                message: this.isZh
                    ? `手机设备${devLabel}当前处于离线状态，请连接手机并打开连接器 MCDevBench`
                    : `Mobile device${devLabel} is offline. Connect your phone and open MCDevBench.`,
            };
        }

        return {
            ready: true,
            targetDevice: target,
        };
    }

    /**
     * 运行跨端游戏前的自愈就绪检查：
     * 若安卓模拟器已处于运行状态，但连接器尚未唤醒上线（如快照刚恢复或后台服务未重连），
     * 自动在后台无界面唤醒连接器并建立隧道重连，避免出现“模拟器已启动却无法运行游戏”。
     */
    public async ensureLaunchReady(): Promise<CrossPlatformLaunchReadiness> {
        let readiness = this.checkLaunchReadiness();
        const emuSnap = this.builtinEmulator?.getSnapshot();
        if (!readiness.ready && emuSnap?.vmState === 'running') {
            if (!emuSnap.netherLinkInstalled) {
                const uninstalledByUser = this.context.globalState.get<boolean>(
                    'emulator.connectorUninstalledByUser',
                    false
                );
                if (!uninstalledByUser && this.builtinEmulator) {
                    await this.builtinEmulator.installConnectorApk().catch(() => undefined);
                }
            }
            this.autoPairCooldownBySerial.delete(emuSnap.serial);
            await this.refreshStatus(true);
            await this.reconcileInstalledAdbConnectors(true);
            await this.refreshStatus(false);
            readiness = this.checkLaunchReadiness();
        }

        if (
            readiness.ready &&
            readiness.targetDevice?.isEmulator &&
            this.builtinEmulator &&
            this.builtinEmulator.getSnapshot().vmState === 'running' &&
            !this.builtinEmulator.getSnapshot().mcTestInstalled
        ) {
            const refreshedSnap = await this.builtinEmulator.recheckInstalledPackages();
            if (!refreshedSnap.mcTestInstalled) {
                return {
                    ready: false,
                    revealMode: 'emulator',
                    targetDevice: readiness.targetDevice,
                    message: this.isZh
                        ? '安卓模拟器尚未安装网易《我的世界测试版》，请先在安卓模拟器面板点击「安装游戏」'
                        : 'Minecraft Dev APK is not installed in the Android emulator yet. Click "Install Game" first.',
                };
            }
        }

        return readiness;
    }

    private setSessionLaunchProgress(progress: NetherLinkLaunchProgress): void {
        const normalizedProgress =
            progress.platform === 'apk_translator'
                ? {
                      ...progress,
                      deviceName: formatTranslatorLaunchBadgeName(
                          progress.deviceName,
                          this.apkTranslator?.getSnapshot().jitMode ?? 'nemc',
                          this.isZh
                      ),
                  }
                : progress;
        this.launchProgressBySession.set(normalizedProgress.sessionId, normalizedProgress);
        if (
            normalizedProgress.platform === 'emulator' &&
            this.isManagedBuiltinEmulatorDevice(normalizedProgress.deviceId)
        ) {
            const isStreamStep =
                normalizedProgress.steps[normalizedProgress.stepIndex - 1]?.id === 'connect_stream';
            const statusPayload = isStreamStep
                ? ''
                : JSON.stringify({
                      deviceName: normalizedProgress.deviceName || 'Android 15',
                      stepIndex: normalizedProgress.stepIndex,
                      totalSteps: normalizedProgress.totalSteps,
                      startedAtMs: normalizedProgress.startedAtMs,
                      title: normalizedProgress.title,
                      detail: normalizedProgress.detail,
                      steps: normalizedProgress.steps,
                  });
            void setEmulatorWindowLoadingStatus(this.context.extensionPath, statusPayload);
        }
        this.emitState();
    }

    private clearSessionLaunchProgress(sessionId: string): void {
        const prev = this.launchProgressBySession.get(sessionId);
        if (this.launchProgressBySession.delete(sessionId)) {
            if (prev?.platform === 'emulator') {
                void setEmulatorWindowLoadingStatus(this.context.extensionPath, '');
            }
            this.emitState();
        }
    }

    private rebindPendingLaunchSession(
        oldDeviceId: string,
        newDeviceId: string,
        onStop: () => void
    ): string {
        const oldSessionId = `netherlink-${oldDeviceId}`;
        const newSessionId = `netherlink-${newDeviceId}`;
        if (oldSessionId === newSessionId) {
            return newSessionId;
        }
        const existingLabel = this.sessionLabelsByDevice.get(oldDeviceId);
        if (existingLabel) {
            this.sessionLabelsByDevice.delete(oldDeviceId);
            this.sessionLabelsByDevice.set(newDeviceId, existingLabel);
        }
        if (this.pendingLaunchSessions.delete(oldSessionId)) {
            this.pendingLaunchSessions.add(newSessionId);
        }
        if (this.activeExternalSessions.delete(oldSessionId)) {
            this.activeExternalSessions.add(newSessionId);
        }
        const prevProgress = this.launchProgressBySession.get(oldSessionId);
        if (prevProgress) {
            this.launchProgressBySession.delete(oldSessionId);
            this.launchProgressBySession.set(newSessionId, {
                ...prevProgress,
                sessionId: newSessionId,
                deviceId: newDeviceId,
            });
        }
        this.processManager?.rebindExternalSessionId(oldSessionId, newSessionId, onStop);
        this.emitState();
        return newSessionId;
    }

    /**
     * 点击“运行游戏 (PE)”时的一键全自动引导与进入游戏流程：
     * - 当动态转译器或安卓模拟器处于未启动/连接器未启动状态时，立即打开游戏视口并自动拉起转译器或模拟器与连接器，随后自动同步模组并进入世界；
     * - 全程实时维护 `launchProgressBySession`，向内嵌标签页与弹出窗口清晰展示当前加载阶段。
     */
    public async runCrossPlatformWithAutoBoot(): Promise<{
        readonly launched: boolean;
        readonly revealMode?: CrossPlatformRevealMode;
        readonly message?: string;
    }> {
        const workspacePath = this.requireWorkspacePath();

        if (this.apkTranslator) {
            await this.apkTranslator.waitForPendingJitSwitch();
            await this.apkTranslator.refreshEnvironment().catch(() => undefined);
            await this.refreshStatusGuaranteed(false).catch(() => undefined);
        }
        let emuSnap = this.builtinEmulator?.getSnapshot();
        const transSnap = this.apkTranslator?.getSnapshot();
        const translatorGraphicsReady = Boolean(
            transSnap && (transSnap.jitMode === 'nemc' || transSnap.angleReady)
        );
        const explicitTransSelected = Boolean(
            this.selectedDeviceId &&
                transSnap?.deviceId &&
                this.selectedDeviceId === transSnap.deviceId
        );
        const target = explicitTransSelected
            ? this.devices.find(d => d.id === transSnap!.deviceId || d.isApkTranslator)
            : this.devices.length > 0
              ? pickLaunchTargetDevice(this.devices, this.selectedDeviceId)
              : undefined;

        const wantTranslator = Boolean(
            explicitTransSelected ||
                target?.isApkTranslator ||
                (!target &&
                    transSnap?.supported &&
                    transSnap.hostBinaryReady &&
                    translatorGraphicsReady &&
                    transSnap.apkValid)
        );
        const wantBuiltinEmulator = Boolean(
            !wantTranslator &&
                ((target?.isEmulator && this.isManagedBuiltinEmulatorDevice(target.id)) ||
                    (!target && emuSnap?.supported && emuSnap.provisionState === 'ready'))
        );

        // 1. 动态转译器前置校验与自动开启 + 进入世界
        if (wantTranslator) {
            if (!transSnap?.supported || !transSnap.hostBinaryReady) {
                return {
                    launched: false,
                    revealMode: 'translator',
                    message: this.isZh
                        ? '未找到内置动态转译器组件 (nl_apk_host.exe / nl_guest_dynarmic.dll)'
                        : 'Bundled APK translator binaries are missing.',
                };
            }
            if (!translatorGraphicsReady) {
                return {
                    launched: false,
                    revealMode: 'translator',
                    message: this.isZh
                        ? '未检测到可用的 x64 ANGLE D3D11 图形组件 (libEGL.dll / libGLESv2.dll)'
                        : 'x64 ANGLE D3D11 libraries were not found.',
                };
            }
            if (!transSnap.apkValid) {
                return {
                    launched: false,
                    revealMode: 'translator',
                    message: this.isZh
                        ? '动态转译器尚未安装游戏 APK，请先在展开的转译器面板点击「安装游戏」'
                        : 'No developer APK installed in dynamic translator. Click "Install Game" first.',
                };
            }

            const embedByDefault = this.isEmbedViewportByDefault();
            let curDeviceId = target?.id || transSnap.deviceId || '__booting_translator__';
            let curSessionId = `netherlink-${curDeviceId}`;
            if (this.inFlightAutoBootSessions.has(curSessionId)) {
                const existingLabel = this.sessionLabelsByDevice.get(curDeviceId);
                if (this.processManager && existingLabel) {
                    this.processManager.ensureExternalSession(curSessionId, existingLabel, undefined, {
                        platform: 'apk_translator',
                        dockedByDefault: embedByDefault,
                        forceReveal: true,
                    });
                }
                return { launched: true };
            }

            let aborted = false;
            const startedAtMs = Date.now();
            const modBaseName = vscode.workspace.workspaceFolders?.[0]?.name || 'Minecraft';
            let assignedLabel = this.sessionLabelsByDevice.get(curDeviceId);
            if (!assignedLabel && this.processManager) {
                assignedLabel = this.processManager.allocateIndexedLabel(modBaseName);
                this.sessionLabelsByDevice.set(curDeviceId, assignedLabel);
            }

            if (this.apkTranslator) {
                await this.apkTranslator.setWindowVisible(!embedByDefault, false);
            }

            const makeStopHandler = () => () => {
                aborted = true;
                const liveDev = this.devices.find(d => d.id === curDeviceId);
                if (liveDev?.online && isNlkGamePhaseLive(liveDev.game?.phase)) {
                    void this.stopGame(curDeviceId).catch(() => undefined);
                } else {
                    this.pendingLaunchSessions.delete(curSessionId);
                    this.clearSessionLaunchProgress(curSessionId);
                    this.processManager?.markExternalSessionExited(curSessionId, 0);
                }
            };

            this.pendingLaunchSessions.add(curSessionId);
            this.activeExternalSessions.add(curSessionId);
            this.inFlightAutoBootSessions.add(curSessionId);
            if (this.processManager && assignedLabel) {
                this.processManager.ensureExternalSession(
                    curSessionId,
                    assignedLabel,
                    makeStopHandler(),
                    {
                        platform: 'apk_translator',
                        dockedByDefault: embedByDefault,
                        forceReveal: true,
                    }
                );
            }

            try {
                const initiallyOnline = Boolean(target?.online && transSnap.online);
                if (!initiallyOnline) {
                    this.setSessionLaunchProgress(
                        buildCrossPlatformLaunchProgress({
                            sessionId: curSessionId,
                            deviceId: curDeviceId,
                            deviceName: target?.name || 'APK Translator',
                            platform: 'apk_translator',
                            activeStep: 'boot_device',
                            startedAtMs,
                            isZh: this.isZh,
                        })
                    );
                    this.appendNoticeToLog(
                        this.isZh
                            ? '正在自动启动动态转译器并建立本地连接...'
                            : 'Starting dynamic translator and connecting automatically...',
                        'system',
                        curDeviceId
                    );
                    const connected = await this.apkTranslator!.enableAndConnect(true);
                    if (aborted) {
                        return { launched: true };
                    }
                    await this.refreshStatusGuaranteed(true);
                    const findOnlineTransDev = () =>
                        this.devices.find(d => d.isApkTranslator && d.online) ||
                        (this.apkTranslator?.getManagedDeviceId()
                            ? this.devices.find(
                                  d => d.id === this.apkTranslator?.getManagedDeviceId() && d.online
                              )
                            : undefined);
                    let onlineTransDev = findOnlineTransDev();
                    const transWaitDeadline = Date.now() + 6000;
                    while (!onlineTransDev && Date.now() < transWaitDeadline && !aborted) {
                        await new Promise(resolve => setTimeout(resolve, 250));
                        await this.refreshStatusGuaranteed(false);
                        onlineTransDev = findOnlineTransDev();
                    }
                    if (aborted) {
                        return { launched: true };
                    }
                    if (!connected && !onlineTransDev?.online) {
                        const errDetail = this.apkTranslator?.getSnapshot().lastError;
                        throw new Error(
                            errDetail ||
                                (this.isZh
                                    ? '自动启动动态转译器失败，请检查转译器面板配置'
                                    : 'Failed to start APK dynamic translator automatically')
                        );
                    }
                    if (!onlineTransDev?.online) {
                        throw new Error(
                            this.isZh
                                ? '动态转译器守护进程已启动，但尚未在本地设备中心上线，请重试'
                                : 'Dynamic translator started, but is not online in local device hub yet'
                        );
                    }
                    if (onlineTransDev.id !== curDeviceId) {
                        this.inFlightAutoBootSessions.delete(curSessionId);
                        curDeviceId = onlineTransDev.id;
                        curSessionId = this.rebindPendingLaunchSession(
                            target?.id || transSnap.deviceId || '__booting_translator__',
                            curDeviceId,
                            makeStopHandler()
                        );
                        this.inFlightAutoBootSessions.add(curSessionId);
                    }
                }

                if (aborted) {
                    return { launched: true };
                }
                if (this.selectedDeviceId !== curDeviceId) {
                    await this.selectDevice(curDeviceId);
                }

                this.setSessionLaunchProgress(
                    buildCrossPlatformLaunchProgress({
                        sessionId: curSessionId,
                        deviceId: curDeviceId,
                        deviceName:
                            this.devices.find(d => d.id === curDeviceId)?.name || 'APK Translator',
                        platform: 'apk_translator',
                        activeStep: 'sync_mods',
                        startedAtMs,
                        isZh: this.isZh,
                    })
                );
                this.appendNoticeToLog(
                    this.isZh
                        ? '动态转译器已就绪，正在同步模组配置并启动游戏引擎...'
                        : 'Dynamic translator ready. Syncing mods and launching game engine...',
                    'system',
                    curDeviceId
                );

                await this.launchGame({
                    deviceId: curDeviceId,
                    startedAtMs,
                    preserveWindowMode: true,
                    skipInfiniteWorldPrompt: true,
                });
                return { launched: true };
            } catch (err) {
                if (!aborted) {
                    const errText = err instanceof Error ? err.message : String(err);
                    this.appendNoticeToLog(errText, 'error', curDeviceId);
                    this.promptSwitchToMultiLaneOnPrimaryEngineFailure(errText, {
                        canAutoRelaunch: true,
                        deviceId: curDeviceId,
                        aborted,
                    });
                    const liveDev = this.devices.find(d => d.id === curDeviceId);
                    if (!liveDev?.online || !isNlkGamePhaseLive(liveDev.game?.phase)) {
                        this.pendingLaunchSessions.delete(curSessionId);
                        this.activeExternalSessions.delete(curSessionId);
                        this.sessionLabelsByDevice.delete(curDeviceId);
                        this.clearSessionLaunchProgress(curSessionId);
                        this.processManager?.markExternalSessionExited(curSessionId, 1);
                    }
                }
                throw err;
            } finally {
                this.inFlightAutoBootSessions.delete(curSessionId);
                this.pendingLaunchSessions.delete(curSessionId);
            }
        }

        // 2. 受管本机安卓模拟器前置校验与自动开启模拟器 + 自动开启连接器 + 进入世界
        if (wantBuiltinEmulator && this.builtinEmulator) {
            if (!emuSnap?.supported || emuSnap.provisionState !== 'ready') {
                return {
                    launched: false,
                    revealMode: 'emulator',
                    message: this.isZh
                        ? '安卓模拟器尚未部署，请先在展开的安卓模拟器面板点击「一键部署」'
                        : 'Android emulator is not deployed yet. Deploy it in the emulator panel first.',
                };
            }
            if (emuSnap.vmState === 'running' && !emuSnap.mcTestInstalled) {
                emuSnap = await this.builtinEmulator.recheckInstalledPackages();
            }
            if (emuSnap.vmState === 'running' && !emuSnap.mcTestInstalled) {
                return {
                    launched: false,
                    revealMode: 'emulator',
                    message: this.isZh
                        ? '安卓模拟器尚未安装网易《我的世界测试版》，请先在安卓模拟器面板点击「安装游戏」'
                        : 'Minecraft Dev APK is not installed in the Android emulator yet. Click "Install Game" first.',
                };
            }

            const embedByDefault = this.isEmbedViewportByDefault();
            let curDeviceId = target?.id || '__booting_emulator__';
            let curSessionId = `netherlink-${curDeviceId}`;
            if (this.inFlightAutoBootSessions.has(curSessionId)) {
                const existingLabel = this.sessionLabelsByDevice.get(curDeviceId);
                if (this.processManager && existingLabel) {
                    this.processManager.ensureExternalSession(curSessionId, existingLabel, undefined, {
                        platform: 'emulator',
                        dockedByDefault: embedByDefault,
                        forceReveal: true,
                    });
                }
                return { launched: true };
            }

            void this.maybePromptEmulatorInfiniteWorldWarning(workspacePath);

            let aborted = false;
            const startedAtMs = Date.now();
            const modBaseName = vscode.workspace.workspaceFolders?.[0]?.name || 'Minecraft';
            let assignedLabel = this.sessionLabelsByDevice.get(curDeviceId);
            if (!assignedLabel && this.processManager) {
                assignedLabel = this.processManager.allocateIndexedLabel(modBaseName);
                this.sessionLabelsByDevice.set(curDeviceId, assignedLabel);
            }

            await this.builtinEmulator.setWindowVisible(!embedByDefault, !embedByDefault);

            const makeStopHandler = () => () => {
                aborted = true;
                const liveDev = this.devices.find(d => d.id === curDeviceId);
                if (liveDev?.online && isNlkGamePhaseLive(liveDev.game?.phase)) {
                    void this.stopGame(curDeviceId).catch(() => undefined);
                } else {
                    this.pendingLaunchSessions.delete(curSessionId);
                    this.clearSessionLaunchProgress(curSessionId);
                    this.processManager?.markExternalSessionExited(curSessionId, 0);
                }
            };

            this.pendingLaunchSessions.add(curSessionId);
            this.activeExternalSessions.add(curSessionId);
            this.inFlightAutoBootSessions.add(curSessionId);
            if (this.processManager && assignedLabel) {
                this.processManager.ensureExternalSession(
                    curSessionId,
                    assignedLabel,
                    makeStopHandler(),
                    {
                        platform: 'emulator',
                        dockedByDefault: embedByDefault,
                        forceReveal: true,
                    }
                );
            }

            let emuStateSub: vscode.Disposable | undefined;
            try {
                // 阶段 A：若安卓模拟器未运行，自动开启安卓模拟器并实时镜像开机子步骤
                if (this.builtinEmulator.getSnapshot().vmState !== 'running') {
                    const pushEmuBootProgress = (detailMsg?: string) => {
                        if (aborted) {
                            return;
                        }
                        this.setSessionLaunchProgress(
                            buildCrossPlatformLaunchProgress({
                                sessionId: curSessionId,
                                deviceId: curDeviceId,
                                deviceName: target?.name || 'Android 15',
                                platform: 'emulator',
                                activeStep: 'boot_device',
                                startedAtMs,
                                isZh: this.isZh,
                                detail: detailMsg,
                            })
                        );
                    };
                    pushEmuBootProgress(this.builtinEmulator.getSnapshot().lastMessage);
                    let lastLoggedBootMsg = '';
                    this.appendNoticeToLog(
                        this.isZh
                            ? '正在自动启动安卓模拟器（预计约需 15~60 秒）...'
                            : 'Starting Android emulator automatically (estimated 15~60s)...',
                        'system',
                        curDeviceId
                    );
                    emuStateSub = this.builtinEmulator.onDidChangeState(snap => {
                        if (snap.vmState === 'starting' && snap.lastMessage) {
                            pushEmuBootProgress(snap.lastMessage);
                            if (snap.lastMessage !== lastLoggedBootMsg) {
                                lastLoggedBootMsg = snap.lastMessage;
                                this.appendNoticeToLog(snap.lastMessage, 'system', curDeviceId);
                            }
                        }
                    });
                    await this.builtinEmulator.startEmulator();
                    emuStateSub.dispose();
                    emuStateSub = undefined;
                }

                if (aborted) {
                    return { launched: true };
                }

                emuSnap = this.builtinEmulator.getSnapshot();
                if (!emuSnap.mcTestInstalled) {
                    emuSnap = await this.builtinEmulator.recheckInstalledPackages();
                }
                if (!emuSnap.mcTestInstalled) {
                    this.pendingLaunchSessions.delete(curSessionId);
                    this.activeExternalSessions.delete(curSessionId);
                    this.sessionLabelsByDevice.delete(curDeviceId);
                    this.clearSessionLaunchProgress(curSessionId);
                    this.processManager?.markExternalSessionExited(curSessionId, 0);
                    return {
                        launched: false,
                        revealMode: 'emulator',
                        message: this.isZh
                            ? '安卓模拟器已启动，但尚未安装网易《我的世界测试版》，请在展开的安卓模拟器面板点击「安装游戏」'
                            : 'Android emulator booted, but Minecraft Dev APK is not installed yet. Click "Install Game" first.',
                    };
                }

                // 阶段 B：确保模拟器的 MCDevBench 连接器已安装、唤醒并连入设备列表
                await this.refreshStatusGuaranteed(true);
                let onlineEmuDev = this.devices.find(
                    d => d.online && this.isManagedBuiltinEmulatorDevice(d.id)
                );
                if (!onlineEmuDev) {
                    this.setSessionLaunchProgress(
                        buildCrossPlatformLaunchProgress({
                            sessionId: curSessionId,
                            deviceId: curDeviceId,
                            deviceName: target?.name || 'Android 15',
                            platform: 'emulator',
                            activeStep: 'start_connector',
                            startedAtMs,
                            isZh: this.isZh,
                        })
                    );
                    this.appendNoticeToLog(
                        this.isZh
                            ? '安卓模拟器已就绪，正在后台启动 MCDevBench 连接器并建立通信隧道...'
                            : 'Android emulator booted. Waking MCDevBench connector and establishing tunnel...',
                        'system',
                        curDeviceId
                    );

                    if (!emuSnap.netherLinkInstalled) {
                        await this.builtinEmulator.installConnectorApk();
                    }
                    if (aborted) {
                        return { launched: true };
                    }
                    this.autoPairCooldownBySerial.delete(emuSnap.serial);
                    await this.refreshStatusGuaranteed(true);
                    await this.reconcileInstalledAdbConnectors(true);
                    await this.refreshStatusGuaranteed(false);

                    const waitDeadline = Date.now() + 20_000;
                    let pollRound = 0;
                    while (Date.now() < waitDeadline && !aborted) {
                        onlineEmuDev = this.devices.find(
                            d => d.online && this.isManagedBuiltinEmulatorDevice(d.id)
                        );
                        if (onlineEmuDev) {
                            break;
                        }
                        await new Promise(resolve => setTimeout(resolve, 500));
                        pollRound += 1;
                        if (pollRound % 3 === 0 && !this.autoPairScanInFlight) {
                            await this.reconcileInstalledAdbConnectors(true).catch(() => undefined);
                        }
                        await this.refreshStatusGuaranteed(false);
                    }

                    if (aborted) {
                        return { launched: true };
                    }
                    if (!onlineEmuDev) {
                        throw new Error(
                            this.isZh
                                ? '安卓模拟器已启动，但连接器未能成功连入本地守护进程，请检查防火墙或点击「安装连接器」重试'
                                : 'Android emulator is running, but the MCDevBench connector could not connect to local hub.'
                        );
                    }
                }

                if (onlineEmuDev.id !== curDeviceId) {
                    const prevDevId = curDeviceId;
                    this.inFlightAutoBootSessions.delete(curSessionId);
                    curDeviceId = onlineEmuDev.id;
                    curSessionId = this.rebindPendingLaunchSession(
                        prevDevId,
                        curDeviceId,
                        makeStopHandler()
                    );
                    this.inFlightAutoBootSessions.add(curSessionId);
                }

                if (aborted) {
                    return { launched: true };
                }
                if (this.selectedDeviceId !== curDeviceId) {
                    await this.selectDevice(curDeviceId);
                }

                this.setSessionLaunchProgress(
                    buildCrossPlatformLaunchProgress({
                        sessionId: curSessionId,
                        deviceId: curDeviceId,
                        deviceName: onlineEmuDev.name,
                        platform: 'emulator',
                        activeStep: 'sync_mods',
                        startedAtMs,
                        isZh: this.isZh,
                    })
                );
                this.appendNoticeToLog(
                    this.isZh
                        ? '连接器已连入，正在增量同步模组并启动 Minecraft...'
                        : 'Connector online. Syncing mods and launching Minecraft...',
                    'system',
                    curDeviceId
                );

                await this.launchGame({
                    deviceId: curDeviceId,
                    startedAtMs,
                    preserveWindowMode: true,
                    skipInfiniteWorldPrompt: true,
                });
                return { launched: true };
            } catch (err) {
                if (!aborted) {
                    const errText = err instanceof Error ? err.message : String(err);
                    this.appendNoticeToLog(errText, 'error', curDeviceId);
                    const liveDev = this.devices.find(d => d.id === curDeviceId);
                    if (!liveDev?.online || !isNlkGamePhaseLive(liveDev.game?.phase)) {
                        this.pendingLaunchSessions.delete(curSessionId);
                        this.activeExternalSessions.delete(curSessionId);
                        this.sessionLabelsByDevice.delete(curDeviceId);
                        this.clearSessionLaunchProgress(curSessionId);
                        this.processManager?.markExternalSessionExited(curSessionId, 1);
                    }
                }
                throw err;
            } finally {
                emuStateSub?.dispose();
                this.inFlightAutoBootSessions.delete(curSessionId);
                this.pendingLaunchSessions.delete(curSessionId);
            }
        }

        // 3. 真机手机、外部模拟器或远程 PC：若通过 ADB 可唤醒连接器则先尝试自愈唤醒
        if (target && !target.online && !target.isRemotePc) {
            await this.reconcileInstalledAdbConnectors(true).catch(() => undefined);
            await this.refreshStatus(false);
        }

        const readiness = await this.ensureLaunchReady();
        if (!readiness.ready || !readiness.targetDevice) {
            return {
                launched: false,
                revealMode: readiness.revealMode ?? 'devices',
                message: readiness.message,
            };
        }

        const readyDevice = readiness.targetDevice;
        if (this.selectedDeviceId !== readyDevice.id) {
            await this.selectDevice(readyDevice.id);
        }
        await this.launchGame({ fresh: false, deviceId: readyDevice.id });
        return { launched: true };
    }

    public get isZh(): boolean {
        return vscode.env.language.toLowerCase().startsWith('zh');
    }

    public isEmbedViewportByDefault(): boolean {
        return getMcdevSetting<boolean>('viewport.embedByDefault', true);
    }

    public resolveNlkPath(): string {
        const configured = (getMcdevSetting<string>('netherlinkPath', '') || '').trim();
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (configured) {
            return path.isAbsolute(configured) || !workspaceFolder
                ? configured
                : path.join(workspaceFolder.uri.fsPath, configured);
        }
        return path.join(this.context.extensionPath, 'bin', 'native', 'windows', 'x64', 'nlk.exe');
    }

    public resolveApkPath(): string {
        return path.join(this.context.extensionPath, 'bin', 'android', APK_FILENAME);
    }

    public getEffectiveLocalDeviceName(): string {
        const configured = (getMcdevSetting<string>(REMOTE_DEVICE_NAME_SETTING_KEY, '') || '').trim();
        return configured || os.hostname() || 'PC';
    }

    public async setLocalDeviceName(rawName: string): Promise<void> {
        const trimmed = (rawName || '').trim();
        const hostDefault = (os.hostname() || 'PC').trim();
        const toSave = !trimmed || trimmed === hostDefault ? '' : trimmed;
        await updateMcdevSetting(REMOTE_DEVICE_NAME_SETTING_KEY, toSave, '');
        const effective = toSave || hostDefault;

        // 若本地已存在 RemotePcAgent/config.json，同步更新磁盘中的 device_name
        const cfgPath = path.join(this.resolvePcAgentHomeDir(), 'config.json');
        if (fs.existsSync(cfgPath)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
                if (parsed && typeof parsed === 'object' && parsed.device_name !== effective) {
                    parsed.device_name = effective;
                    fs.writeFileSync(cfgPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
                }
            } catch {
                // ignore
            }
        }
        if (this.remotePcAgentStatus) {
            this.remotePcAgentStatus = {
                ...this.remotePcAgentStatus,
                deviceName: effective,
            };
        }
        this.emitState();
    }

    private enrichPairingOffer(offer: NetherLinkPairingOffer, syncLiveInterfaces = false): NetherLinkPairingOffer {
        let port = NETHERLINK_DEFAULT_PORT;
        const listenMatch = /:(\d+)$/.exec(this.listenEndpoint || offer.address || '');
        if (listenMatch) {
            port = Number(listenMatch[1]) || NETHERLINK_DEFAULT_PORT;
        }
        const ipToAdapter: Record<string, string> = {};
        const liveIpv4List: string[] = [];
        try {
            const nets = os.networkInterfaces();
            for (const [adapterName, list] of Object.entries(nets)) {
                if (!Array.isArray(list)) {
                    continue;
                }
                for (const item of list) {
                    if (item && !item.internal && item.address) {
                        ipToAdapter[item.address] = adapterName;
                        ipToAdapter[item.address.toLowerCase()] = adapterName;
                        if (item.family === 'IPv4') {
                            liveIpv4List.push(item.address);
                        }
                    }
                }
            }
        } catch {
            // ignore
        }
        let rawList: readonly string[];
        if (syncLiveInterfaces && liveIpv4List.length > 0) {
            rawList = [...liveIpv4List, '10.0.2.2'];
        } else {
            const baseList =
                offer.addresses && offer.addresses.length > 0
                    ? offer.addresses
                    : offer.address
                      ? [offer.address]
                      : [];
            rawList = liveIpv4List.length > 0
                ? [...new Set([...baseList.filter(a => {
                    const bareIp = a.replace(/^nl\+tcp:\/\//i, '').split(':')[0];
                    return bareIp === '10.0.2.2' || Boolean(ipToAdapter[bareIp]);
                }), ...liveIpv4List, '10.0.2.2'])]
                : baseList;
        }
        const addressItems = classifyPairingAddresses(rawList, port, ipToAdapter);
        const pcName = offer.pcName || os.hostname() || 'PC';

        // 若本机网卡在配对期间发生增减（如开启/关闭异地组网），同步把最新可达端点更新进远程密文配对链接
        let dynamicBaseUri = offer.uri;
        if (dynamicBaseUri && addressItems.length > 0) {
            const qIdx = dynamicBaseUri.indexOf('?');
            if (qIdx > 0) {
                const prefix = dynamicBaseUri.slice(0, qIdx + 1);
                const nonEpParts = dynamicBaseUri
                    .slice(qIdx + 1)
                    .split('&')
                    .filter(p => p && !p.startsWith('ep=') || decodeURIComponent(p).includes('//127.0.0.1:'));
                const freshEpParts = addressItems.map(
                    item => `ep=nl%2Btcp://${item.address}`
                );
                dynamicBaseUri = `${prefix}${[...freshEpParts, ...nonEpParts].join('&')}`;
            }
        }

        return {
            ...offer,
            pcName,
            shareUri: buildShareablePairingUri(dynamicBaseUri, pcName),
            addressItems,
        };
    }

    public getSnapshot(): NetherLinkStateSnapshot {
        const nlkPath = this.resolveNlkPath();
        const apkPath = this.resolveApkPath();
        const target = pickTargetDevice(this.devices, this.selectedDeviceId);
        const rawBuiltinEmu = this.builtinEmulator?.getSnapshot();
        const builtinEmuGameRunning = Boolean(
            rawBuiltinEmu &&
            rawBuiltinEmu.vmState === 'running' &&
            this.devices.some(
                d =>
                    d.online &&
                    isNlkGamePhaseLive(d.game?.phase) &&
                    this.isManagedBuiltinEmulatorDevice(d.id)
            )
        );
        const nativeViewportSupported =
            process.platform === 'win32' &&
            process.arch === 'x64' &&
            !isRemoteNameActive(vscode.env.remoteName);
        const enrichedDevices = this.devices.map(dev => {
            const usesNativeWindow = !shouldShowDeviceStreamDropdowns({
                nativeViewportSupported,
                isManagedApkTranslator: this.isManagedApkTranslatorDevice(dev.id),
                isManagedBuiltinEmulator: this.isManagedBuiltinEmulatorDevice(dev.id),
            });
            return {
                ...dev,
                usesNativeWindow,
                ...(dev.isEmulator
                    ? { emulatorRunning: this.computeDeviceEmulatorRunning(dev) }
                    : {}),
            };
        });
        const launchProgressBySession: Record<string, NetherLinkLaunchProgress> = {};
        for (const [sid, prog] of this.launchProgressBySession.entries()) {
            launchProgressBySession[sid] = prog;
        }
        return {
            available: fs.existsSync(nlkPath),
            nlkPath,
            version: this.cachedVersion,
            apkAvailable: fs.existsSync(apkPath),
            apkPath,
            nativeViewportSupported,
            daemonRunning: this.daemonRunning,
            listenEndpoint: this.listenEndpoint,
            devices: enrichedDevices,
            selectedDeviceId: target?.id ?? this.selectedDeviceId,
            usb: this.usbStatus,
            usbAutoTunnel: this.shouldKeepUsbTunnelActive(),
            autoSyncOnSave: this.autoSyncOnSave,
            autoRefreshMs: (target && this.deviceRefreshMs[target.id] !== undefined)
                ? this.deviceRefreshMs[target.id]
                : this.autoRefreshMs,
            deviceRefreshMs: { ...this.deviceRefreshMs },
            streamCodecMode: (target && this.deviceCodecModes[target.id] !== undefined)
                ? this.deviceCodecModes[target.id]
                : this.streamCodecMode,
            deviceCodecModes: { ...this.deviceCodecModes },
            streamFps: (target && this.deviceStreamFps[target.id] !== undefined)
                ? this.deviceStreamFps[target.id]
                : this.streamFps,
            deviceStreamFps: { ...this.deviceStreamFps },
            streamMaxEdge: target
                ? (this.deviceStreamMaxEdge[target.id] ?? this.streamMaxEdge)
                : this.streamMaxEdge,
            deviceStreamMaxEdge: { ...this.deviceStreamMaxEdge },
            streamCodecs: { ...this.activeStreamCodecs },
            pairing: this.pairingOffer,
            busyAction: this.busyAction,
            lastSyncSummary: this.lastSyncSummary,
            lastMessage: this.lastMessage,
            lastError: this.lastError,
            localDeviceName: this.getEffectiveLocalDeviceName(),
            builtinEmulator: rawBuiltinEmu
                ? { ...rawBuiltinEmu, gameRunning: builtinEmuGameRunning }
                : undefined,
            apkTranslator: this.apkTranslator?.getSnapshot(),
            remotePcAgent: this.remotePcAgentStatus,
            launchProgressBySession,
        };
    }

    /**
     * 清除跨端连接管理器的错误提示（含远程设备接入卡片错误）。
     */
    public clearError(): void {
        let changed = false;
        if (this.lastError !== undefined) {
            this.lastError = undefined;
            changed = true;
        }
        if (this.remotePcAgentStatus?.lastError) {
            this.dismissedRemotePcRawError = this.remotePcAgentStatus.lastError;
            this.remotePcAgentStatus = {
                ...this.remotePcAgentStatus,
                lastError: null,
            };
            changed = true;
        }
        if (this.apkTranslator) {
            this.apkTranslator.clearError();
        }
        if (changed) {
            this.emitState();
        }
    }

    private normalizeIncomingRemotePcStatus(
        parsed: RemotePcAgentStatus | null,
        fromActivePairAttempt = false
    ): RemotePcAgentStatus | null {
        if (!parsed) {
            return null;
        }
        if (parsed.linkState === 'online') {
            this.dismissedRemotePcRawError = null;
        }
        // 未完成配对的空闲态下，后台轮询不展示历史遗留的配对错误（仅当次主动点击连接失败或已配对设备重连受阻时展示）
        if (!parsed.configured && !fromActivePairAttempt) {
            return {
                ...parsed,
                lastError: null,
            };
        }
        const localizedErr = localizeRemotePcLinkError(parsed.lastError, this.isZh);
        if (
            localizedErr &&
            this.dismissedRemotePcRawError &&
            (localizedErr === this.dismissedRemotePcRawError || parsed.lastError === this.dismissedRemotePcRawError)
        ) {
            return {
                ...parsed,
                lastError: null,
            };
        }
        return {
            ...parsed,
            lastError: localizedErr,
        };
    }

    public attachBuiltinEmulator(emulator: BuiltinEmulatorManager): void {
        for (const d of this.emulatorDisposables.splice(0)) {
            d.dispose();
        }
        this.builtinEmulator = emulator;
        let prevVmState = emulator.getSnapshot().vmState;
        this.emulatorDisposables.push(
            emulator.onDidChangeState(snap => {
                const transitionedToStopped = prevVmState !== 'stopped' && snap.vmState === 'stopped';
                prevVmState = snap.vmState;
                this.emitState();
                if (transitionedToStopped && !this.disposed) {
                    void this.refreshStatusGuaranteed(false);
                }
            }),
            emulator.onDidBootReady(async ({ adbPath, serial }) => {
                if (this.disposed) {
                    return;
                }
                // 若正由 runCrossPlatformWithAutoBoot 串行编排自动启动并进游戏，交由主链路统一建立连接，
                // 避免后台异步并发执行 daemon stop 或重复发送 ADB_PAIR 切断正在进行的 nlk launch
                if (this.inFlightAutoBootSessions.size > 0) {
                    return;
                }
                await this.refreshStatusGuaranteed(true);
                const alreadyOnline = this.devices.some(
                    d => d.online && this.isManagedBuiltinEmulatorDevice(d.id)
                );
                if (alreadyOnline) {
                    return;
                }
                // 若 daemon 在内置 adb 部署前启动、尚未识别到 adb，自动重启 daemon 以加载 NLK_ADB
                if (this.daemonRunning && (!this.usbStatus?.adb || !fs.existsSync(this.usbStatus.adb)) && fs.existsSync(adbPath)) {
                    await this.runNlk(['daemon', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
                    this.daemonRunning = false;
                    this.daemonStartedAtMs = 0;
                }
                this.autoPairCooldownBySerial.delete(serial);
                await this.refreshStatusGuaranteed(true);
                await this.reconcileInstalledAdbConnectors(true);
            }),
            emulator.onDidInstallConnector(async ({ serial }) => {
                if (this.disposed) {
                    return;
                }
                this.autoPairCooldownBySerial.delete(serial);
                await this.reconcileInstalledAdbConnectors(true);
            })
        );
        this.emitState();
    }

    public attachApkTranslator(translator: ApkTranslatorManager): void {
        for (const d of this.translatorDisposables.splice(0)) {
            d.dispose();
        }
        this.apkTranslator = translator;
        translator.bindCoordinator({
            resolveNlkPath: () => this.resolveNlkPath(),
            openLocalPairingTicket: () => this.openSilentLocalPairingTicket(),
            onTranslatorConnected: async (deviceId: string) => {
                if (this.disposed) {
                    return;
                }
                await this.refreshStatusGuaranteed(true);
                if (deviceId) {
                    await this.selectDevice(deviceId);
                }
            },
            onTranslatorStateUpdated: async () => {
                if (!this.disposed) {
                    await this.refreshStatusGuaranteed(false);
                }
            },
        });
        this.translatorDisposables.push(
            translator.onDidChangeState(() => {
                this.emitState();
            })
        );
        this.emitState();
    }

    private async openSilentLocalPairingTicket(): Promise<{ readonly hostPort: string; readonly code: string }> {
        const nlkPath = this.resolveNlkPath();
        if (!this.daemonRunning) {
            await this.evictLegacyNlkHomeDaemons(nlkPath);
        }
        const liveInfo = readNlkDaemonInfo();
        if (liveInfo && this.isRunningDaemonOutdated(nlkPath, liveInfo)) {
            await this.stopRunningDaemonForUpgrade();
        }
        this.ensurePersistentDaemonIfNeeded();
        let res = await this.runNlk<Record<string, unknown>>(['pair', '--no-window'], { timeoutMs: 15_000 });
        let offer = extractPairingOffer(res.envelope, false);
        if (!offer?.code) {
            await this.forceEvictOrphanNlkProcesses(nlkPath);
            this.ensurePersistentDaemonIfNeeded();
            await new Promise(resolve => setTimeout(resolve, 250));
            res = await this.runNlk<Record<string, unknown>>(['pair', '--no-window'], { timeoutMs: 15_000 });
            offer = extractPairingOffer(res.envelope, false);
        }
        if (!offer?.code) {
            throw new Error(
                this.isZh
                    ? '无法从本地设备守护进程申请配对令牌'
                    : 'Failed to request a local pairing ticket from nlk daemon'
            );
        }
        let port = NETHERLINK_DEFAULT_PORT;
        const listenText = (this.listenEndpoint || offer.address || '').trim();
        const portMatch = /:(\d+)$/.exec(listenText);
        if (portMatch) {
            const parsedPort = Number(portMatch[1]);
            if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
                port = parsedPort;
            }
        }
        return {
            hostPort: `127.0.0.1:${port}`,
            code: offer.code,
        };
    }

    public setPollingActive(source: string, active: boolean): void {
        if (this.disposed) {
            return;
        }
        if (active) {
            this.activePollSources.add(source);
            // 仅当本地已有历史配对过的设备记录时才自动拉起 daemon 监听端口，避免未配对新用户打开 VS Code 即触发 Windows 防火墙询问
            void this.refreshStatus(hasPairedNlkDevices());
        } else {
            this.activePollSources.delete(source);
            void this.reconcileUsbAutoTunnel();
        }
        this.reconcileTimers();
    }

    public async selectDevice(deviceId: string): Promise<void> {
        this.selectedDeviceId = deviceId;
        await this.context.workspaceState.update(SELECTED_DEVICE_KEY, deviceId);
        this.emitState();
        void this.reconcileUsbAutoTunnel();
    }

    /**
     * 保存用户拖拽重排后的设备顺序（全局跨工作区持久化）并立即刷新快照。
     */
    public async reorderDevices(orderedIds: readonly string[]): Promise<void> {
        const cleaned = normalizeDeviceOrderIds(orderedIds);
        for (const dev of this.devices) {
            if (!cleaned.includes(dev.id)) {
                cleaned.push(dev.id);
            }
        }
        this.deviceOrder = cleaned;
        this.devices = applyDeviceOrder(this.devices, this.deviceOrder);
        await this.context.globalState.update(DEVICE_ORDER_GLOBAL_KEY, this.deviceOrder);
        this.emitState();
    }

    public async setAutoSyncOnSave(enabled: boolean): Promise<void> {
        this.autoSyncOnSave = enabled;
        await this.context.workspaceState.update(AUTO_SYNC_KEY, enabled);
        this.emitState();
    }

    public async setAutoRefreshMs(intervalMs: number, deviceId?: string): Promise<void> {
        const sanitized = (VALID_AUTO_REFRESH_VALUES as readonly number[]).includes(intervalMs)
            ? intervalMs
            : DEFAULT_AUTO_REFRESH_MS;
        this.autoRefreshMs = sanitized;
        await this.context.workspaceState.update(AUTO_REFRESH_MS_KEY, sanitized);
        if (deviceId) {
            this.deviceRefreshMs[deviceId] = sanitized;
            await this.context.workspaceState.update(DEVICE_REFRESH_MAP_KEY, this.deviceRefreshMs);
        }
        this.emitState();
    }

    public async setStreamConfig(options: {
        deviceId?: string;
        codecMode?: string;
        fps?: number;
        maxEdge?: number;
    }): Promise<void> {
        const { deviceId, codecMode, fps, maxEdge } = options;
        if (codecMode !== undefined) {
            const sanitizedCodec: NetherLinkStreamCodecMode = VALID_STREAM_CODEC_MODES.includes(
                codecMode as NetherLinkStreamCodecMode
            )
                ? (codecMode as NetherLinkStreamCodecMode)
                : 'auto';
            if (deviceId) {
                this.deviceCodecModes[deviceId] = sanitizedCodec;
                await this.context.workspaceState.update(DEVICE_CODEC_MODE_MAP_KEY, this.deviceCodecModes);
            } else {
                this.streamCodecMode = sanitizedCodec;
                await this.context.workspaceState.update(STREAM_CODEC_MODE_KEY, sanitizedCodec);
            }
        }
        if (fps !== undefined) {
            const sanitizedFps = (VALID_STREAM_FPS_VALUES as readonly number[]).includes(fps) ? fps : 0;
            if (deviceId) {
                this.deviceStreamFps[deviceId] = sanitizedFps;
                await this.context.workspaceState.update(DEVICE_STREAM_FPS_MAP_KEY, this.deviceStreamFps);
            } else {
                this.streamFps = sanitizedFps;
                await this.context.workspaceState.update(STREAM_FPS_KEY, sanitizedFps);
            }
        }
        if (maxEdge !== undefined) {
            const sanitizedMaxEdge = (VALID_STREAM_MAX_EDGE_VALUES as readonly number[]).includes(maxEdge)
                ? maxEdge
                : 0;
            if (deviceId) {
                this.deviceStreamMaxEdge[deviceId] = sanitizedMaxEdge;
                await this.context.workspaceState.update(
                    DEVICE_STREAM_MAX_EDGE_MAP_KEY,
                    this.deviceStreamMaxEdge
                );
            } else {
                this.streamMaxEdge = sanitizedMaxEdge;
                await this.context.workspaceState.update(STREAM_MAX_EDGE_KEY, sanitizedMaxEdge);
            }
        }
        this.emitState();
    }

    public requestManualCapture(deviceId?: string): void {
        if (!this.disposed) {
            this.manualCaptureEmitter.fire(deviceId);
        }
    }

    public getStreamEndpoint(): Promise<NlkStreamEndpointInfo> {
        return this.streamServer.ensureStarted();
    }

    /**
     * 当动态转译器第一引擎「虚拟内存映射 (nemc)」启动失败时，在 VS Code 通知里建议切换为「多路并行」引擎。
     */
    private promptSwitchToMultiLaneOnPrimaryEngineFailure(
        errorMessage: string,
        options?: {
            readonly canAutoRelaunch?: boolean;
            readonly deviceId?: string;
            readonly aborted?: boolean;
        }
    ): void {
        const translator = this.apkTranslator;
        if (!translator) {
            return;
        }
        const isTranslatorTarget = options?.deviceId
            ? this.isManagedApkTranslatorDevice(options.deviceId)
            : true;
        const jitMode = translator.getSnapshot().jitMode;
        if (
            !shouldSuggestMultiLaneFallbackOnLaunchFailure({
                isTranslatorTarget,
                jitMode,
                aborted: options?.aborted,
                errorMessage,
            })
        ) {
            return;
        }
        // 避免 runCrossPlatformWithAutoBoot 与 launchGame 冒泡异常重复弹窗
        const now = Date.now();
        if (now - this.lastNemcFallbackPromptAt < 3000) {
            return;
        }
        this.lastNemcFallbackPromptAt = now;

        const switchAndRetryBtn = this.isZh ? '切换为多路并行并重试' : 'Switch to Multi-Lane & Retry';
        const switchOnlyBtn = this.isZh ? '切换为多路并行' : 'Switch to Multi-Lane';
        const promptText = this.isZh
            ? '动态转译器「虚拟内存映射」引擎启动失败，建议切换为「多路并行」引擎。'
            : 'Dynamic translator "Virtual Memory Mapping" engine failed to start. Switching to "Multi-Lane Parallel" is recommended.';
        const buttons = options?.canAutoRelaunch
            ? [switchAndRetryBtn, switchOnlyBtn]
            : [switchOnlyBtn];

        void vscode.window.showWarningMessage(promptText, ...buttons).then(async picked => {
            if (!picked || this.disposed || !this.apkTranslator) {
                return;
            }
            try {
                await this.apkTranslator.setJitMode('multi');
                if (picked === switchAndRetryBtn) {
                    const res = await this.runCrossPlatformWithAutoBoot();
                    if (!res.launched && res.message) {
                        void vscode.window.showWarningMessage(res.message);
                    }
                }
            } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err);
                void vscode.window.showErrorMessage(`MCDevBench: ${errMsg}`);
            }
        });
    }

    public async ensureStreamCapableDaemon(): Promise<NlkDaemonInfo | null> {
        const nlkPath = this.resolveNlkPath();
        if (!fs.existsSync(nlkPath)) {
            return null;
        }
        const existing = readNlkDaemonInfo();
        if (
            existing &&
            existing.streamCapable &&
            existing.keepAliveCapable &&
            !this.isRunningDaemonOutdated(nlkPath, existing)
        ) {
            const probe = await this.daemonControl
                .call<Record<string, unknown>>('daemon.status', {}, 1500)
                .catch(() => null);
            if (probe?.ok) {
                return existing;
            }
        }
        if (existing) {
            await this.stopRunningDaemonForUpgrade();
        }
        await this.startAndWaitForDaemonReady();
        return readNlkDaemonInfo();
    }

    public dismissPairing(): void {
        this.stopUsbPairWatcher();
        if (this.waitPairProcess && !this.waitPairProcess.killed) {
            this.waitPairProcess.kill();
            this.waitPairProcess = undefined;
        }
        this.pairingOffer = null;
        this.pairingBaselineOnlineIds.clear();
        this.usbPairingActive = false;
        this.emitState();
        void this.runNlk(['pair', '--cancel'], { timeoutMs: 4000 })
            .catch(() => undefined)
            .finally(() => {
                void this.reconcileUsbAutoTunnel();
            });
    }

    public async removeDevice(deviceId: string, options?: { skipConfirm?: boolean }): Promise<void> {
        if (!deviceId) {
            return;
        }
        if (!options?.skipConfirm) {
            const targetObj = this.devices.find(d => d.id === deviceId);
            const devName = (targetObj?.name || deviceId).trim();
            const isRemotePcTarget = Boolean(targetObj?.isRemotePc);
            const isTranslatorTarget = Boolean(targetObj?.isApkTranslator);
            const confirmLabel = this.isZh ? '删除设备' : 'Remove Device';
            const picked = await vscode.window.showWarningMessage(
                isTranslatorTarget
                    ? this.isZh
                        ? `确定要从设备列表中移除「${devName}」吗？移除后将停用当前转译器会话（已选 APK 与缓存目录保留，可随时在“添加转译器”中重新启用）。`
                        : `Remove "${devName}" from the device list? This stops the translator session (your selected APK and cache are preserved).`
                    : isRemotePcTarget
                      ? this.isZh
                          ? `确定要删除远程 PC 设备「${devName}」吗？删除后将解除该远程电脑的配对（后续可随时重新添加）。`
                          : `Remove remote PC "${devName}"? This unpairs the remote computer (you can re-pair anytime).`
                      : this.isZh
                        ? `确定要删除设备「${devName}」吗？删除后将解除配对，并在 USB/ADB 连接状态下自动卸载设备上的连接器（后续可随时重新添加）。`
                        : `Remove device "${devName}"? This unpairs the device and uninstalls its connector if reachable via ADB (you can re-pair anytime).`,
                { modal: true },
                confirmLabel
            );
            if (picked !== confirmLabel) {
                return;
            }
        }
        await this.runExclusive('remove-device', async () => {
            const targetDev = this.devices.find(d => d.id === deviceId);
            const rawName = (this.rawDeviceNamesById.get(deviceId) || targetDev?.name || '').trim();
            const mappedSerial = this.deviceAdbSerials[deviceId];
            const isBuiltinEmu =
                !targetDev?.isRemotePc &&
                !targetDev?.isApkTranslator &&
                (isManagedBuiltinSdkEmulatorName(rawName, targetDev?.platform) ||
                    /^Android \d+$/i.test((targetDev?.name || '').trim()));
            const wasOnlyPairedDevice = this.devices.length <= 1;

            const sessionId = `netherlink-${deviceId}`;
            if (this.activeExternalSessions.has(sessionId)) {
                this.activeExternalSessions.delete(sessionId);
                this.sessionLabelsByDevice.delete(deviceId);
                this.logCursors.delete(deviceId);
                this.cachedRotations.delete(deviceId);
                this.processManager?.markExternalSessionExited(sessionId, 0);
            }

            let res = await this.runNlk<Record<string, unknown>>(['devices', '--remove', deviceId], {
                timeoutMs: 10_000,
            });
            if (!res.envelope?.ok && (res.envelope?.error?.message || '').includes('Unknown daemon method')) {
                await this.runNlk(['daemon', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
                res = await this.runNlk<Record<string, unknown>>(['devices', '--remove', deviceId], {
                    timeoutMs: 10_000,
                });
            }
            if (!res.envelope?.ok) {
                throw new Error(res.envelope?.error?.message || res.stderr.trim() || 'Failed to remove device');
            }

            if (this.selectedDeviceId === deviceId) {
                this.selectedDeviceId = '';
                await this.context.workspaceState.update(SELECTED_DEVICE_KEY, '');
            }
            if (this.deviceRefreshMs[deviceId] !== undefined) {
                delete this.deviceRefreshMs[deviceId];
                await this.context.workspaceState.update(DEVICE_REFRESH_MAP_KEY, this.deviceRefreshMs);
            }
            if (this.deviceCodecModes[deviceId] !== undefined) {
                delete this.deviceCodecModes[deviceId];
                await this.context.workspaceState.update(DEVICE_CODEC_MODE_MAP_KEY, this.deviceCodecModes);
            }
            if (this.deviceStreamFps[deviceId] !== undefined) {
                delete this.deviceStreamFps[deviceId];
                await this.context.workspaceState.update(DEVICE_STREAM_FPS_MAP_KEY, this.deviceStreamFps);
            }
            if (this.deviceStreamMaxEdge[deviceId] !== undefined) {
                delete this.deviceStreamMaxEdge[deviceId];
                await this.context.workspaceState.update(
                    DEVICE_STREAM_MAX_EDGE_MAP_KEY,
                    this.deviceStreamMaxEdge
                );
            }
            if (this.deviceAdbSerials[deviceId] !== undefined) {
                delete this.deviceAdbSerials[deviceId];
                await this.persistDeviceAdbSerials();
            }
            if (this.usbPairedDeviceIds.delete(deviceId)) {
                await this.persistUsbPairedDeviceIds();
            }
            if (this.deviceOrder.includes(deviceId)) {
                this.deviceOrder = this.deviceOrder.filter(id => id !== deviceId);
                await this.context.globalState.update(DEVICE_ORDER_GLOBAL_KEY, this.deviceOrder);
            }

            // 若删除的只是历史残留的重复受管安卓模拟器记录，且列表中仍留有另一条受管安卓模拟器记录，绝不能误卸载模拟器内的连接器
            const hasRemainingBuiltinEmu =
                isBuiltinEmu &&
                this.devices.some(d => d.id !== deviceId && this.isManagedBuiltinEmulatorDevice(d.id));

            // 从设备列表删除手机/模拟器时，同步通过 ADB 自动卸载该设备上的连接器 APK（转译器、远程 PC 节点与重复模拟器残留项跳过 ADB 卸载）
            if (targetDev?.isApkTranslator) {
                await this.apkTranslator?.handleRemovedFromDeviceList();
            } else if (!targetDev?.isRemotePc && !hasRemainingBuiltinEmu) {
                await this.uninstallConnectorForRemovedDevice({
                    rawName,
                    mappedSerial,
                    isBuiltinEmu,
                    wasOnlyPairedDevice,
                    agentVersion: targetDev?.agent_version,
                });
            }

            await this.refreshStatus(false);
        });
    }

    /**
     * 确保拿到一次包含当前操作之后最新守护进程状态的确定性刷新（不会因后台周期性轮询在途而提前返回旧快照）。
     */
    private async refreshStatusGuaranteed(forceStartDaemon = false): Promise<NetherLinkStateSnapshot> {
        if (this.disposed) {
            return this.getSnapshot();
        }
        if (this.statusRefreshPromise) {
            await this.statusRefreshPromise.catch(() => undefined);
        }
        return this.refreshStatus(forceStartDaemon);
    }

    private statusRefreshInFlightForced = false;

    public async refreshStatus(forceStartDaemon = false): Promise<NetherLinkStateSnapshot> {
        if (this.disposed) {
            return this.getSnapshot();
        }
        if (this.statusRefreshPromise) {
            if (forceStartDaemon && !this.statusRefreshInFlightForced) {
                await this.statusRefreshPromise.catch(() => undefined);
                if (this.disposed) {
                    return this.getSnapshot();
                }
                return this.refreshStatus(true);
            }
            return this.statusRefreshPromise;
        }
        this.statusRefreshInFlightForced = forceStartDaemon;
        const task = this.doRefreshStatus(forceStartDaemon);
        this.statusRefreshPromise = task;
        this.statusRefreshInFlight = true;
        try {
            return await task;
        } finally {
            if (this.statusRefreshPromise === task) {
                this.statusRefreshPromise = undefined;
                this.statusRefreshInFlightForced = false;
            }
            this.statusRefreshInFlight = false;
        }
    }

    private async doRefreshStatus(forceStartDaemon = false): Promise<NetherLinkStateSnapshot> {
        const nlkPath = this.resolveNlkPath();
        if (!fs.existsSync(nlkPath)) {
            this.daemonRunning = false;
            this.devices = [];
            this.emitState();
            return this.getSnapshot();
        }

        try {
            let handledViaTcp = false;
            const liveInfo = readNlkDaemonInfo();
            if (!forceStartDaemon && !liveInfo) {
                // 本地无 daemon.json 说明后台守护进程未运行：空闲轮询直接零子进程短路返回，不在后台每 2.5 秒派生 nlk.exe
                handledViaTcp = true;
                this.daemonRunning = false;
                this.daemonStartedAtMs = 0;
                if (this.devices.some(d => d.online)) {
                    this.devices = this.devices.map(d => ({ ...d, online: false }));
                }
            } else if (
                !forceStartDaemon &&
                liveInfo &&
                liveInfo.keepAliveCapable &&
                liveInfo.streamCapable &&
                !this.isRunningDaemonOutdated(nlkPath, liveInfo)
            ) {
                const statusReply = await this.daemonControl.call<Record<string, unknown>>('daemon.status', {}, 4000).catch(() => null);
                if (statusReply?.ok && statusReply.result) {
                    handledViaTcp = true;
                    if (!this.cachedVersion && typeof statusReply.result.version === 'string' && statusReply.result.version) {
                        this.cachedVersion = statusReply.result.version;
                    }
                    this.applyDaemonStatusPayload(statusReply.result);
                    const usbReply = await this.daemonControl.call<NlkUsbStatus>('usb.status', {}, 4000).catch(() => null);
                    if (usbReply?.ok && usbReply.result) {
                        this.usbStatus = usbReply.result;
                    }
                }
            }

            if (!handledViaTcp) {
                if (!this.cachedVersion) {
                    const verRes = await this.runNlk<{ version?: string }>(['version'], { timeoutMs: 5000 });
                    if (verRes.envelope?.ok && verRes.envelope.data?.version) {
                        this.cachedVersion = verRes.envelope.data.version;
                    }
                }

                const daemonRes = await this.runNlk<Record<string, unknown>>(
                    forceStartDaemon ? ['devices'] : ['daemon', 'status'],
                    { timeoutMs: 8000 }
                );

                if (forceStartDaemon && daemonRes.envelope?.ok) {
                    const statusRes = await this.runNlk<Record<string, unknown>>(['daemon', 'status'], { timeoutMs: 6000 });
                    this.applyDaemonStatusPayload(statusRes.envelope?.data);
                } else {
                    this.applyDaemonStatusPayload(daemonRes.envelope?.data);
                }

                // 若后台常驻 daemon 版本落后于当前扩展、二进制已更新或缺少流能力，立即停旧并拉起新版常驻进程
                const currentInfo = readNlkDaemonInfo();
                if (
                    this.daemonRunning &&
                    (this.isRunningDaemonOutdated(nlkPath, currentInfo) ||
                        !currentInfo?.streamCapable ||
                        !currentInfo?.keepAliveCapable)
                ) {
                    await this.stopRunningDaemonForUpgrade();
                    await this.startAndWaitForDaemonReady();
                }

                if (this.daemonRunning) {
                    const usbRes = await this.runNlk<NlkUsbStatus>(['usb', 'status'], { timeoutMs: 6000 });
                    if (usbRes.envelope?.ok && usbRes.envelope.data) {
                        this.usbStatus = usbRes.envelope.data;
                    }
                }
            }

            await this.syncObservedUsbDevices();
            await this.refreshRemotePcAgentStatus(!this.pcAgentBootChecked);
            if (this.apkTranslator) {
                await this.apkTranslator.ensureOnlineIfPreviouslyPaired();
                await this.apkTranslator.pollStatusIfActive();
            }
            this.pcAgentBootChecked = true;
            this.reconcileExternalLogSessions();
            this.reconcileTimers();
            void this.reconcileUsbAutoTunnel();
            if (
                this.shouldBackgroundScanAdbConnectors() &&
                Date.now() - this.lastAutoPairScanAtMs >= AUTO_CONNECTOR_SCAN_INTERVAL_MS
            ) {
                void this.reconcileInstalledAdbConnectors(false);
            }
        } finally {
            this.statusRefreshInFlight = false;
            this.emitState();
        }
        return this.getSnapshot();
    }

    private shouldBackgroundScanAdbConnectors(): boolean {
        if (this.pairingOffer?.open || this.usbPairingActive) {
            return true;
        }
        const emuState = this.builtinEmulator?.getSnapshot().vmState;
        if (emuState === 'running' || emuState === 'starting') {
            return true;
        }
        return this.devices.some(d => !d.online && !d.isRemotePc && !d.isApkTranslator);
    }

    public async startPairing(viaUsb = false): Promise<NetherLinkPairingOffer | null> {
        return this.runExclusive('pair', async () => {
            this.lastError = undefined;
            this.lastMessage = undefined;
            this.pairingBaselineOnlineIds = new Set(
                this.devices.filter(d => d.online).map(d => d.id)
            );
            const nlkPath = this.resolveNlkPath();
            if (!this.daemonRunning) {
                await this.evictLegacyNlkHomeDaemons(nlkPath);
            }
            const liveInfo = readNlkDaemonInfo();
            if (liveInfo && this.isRunningDaemonOutdated(nlkPath, liveInfo)) {
                await this.stopRunningDaemonForUpgrade();
            }
            this.ensurePersistentDaemonIfNeeded();

            const useUsb = Boolean(viaUsb);
            this.usbPairingActive = useUsb;
            if (!useUsb && !this.shouldKeepUsbTunnelActive() && this.usbStatus?.enabled) {
                await this.runNlk<NlkUsbStatus>(['usb', 'off'], { timeoutMs: 8000 }).catch(() => undefined);
            }

            const args = useUsb ? ['pair', '--no-window', '--usb'] : ['pair', '--no-window'];
            let res = await this.runNlk<Record<string, unknown>>(args, { timeoutMs: 25_000 });

            let offer = extractPairingOffer(res.envelope, useUsb);
            if (
                (res.envelope?.error?.message || '').includes('Unknown option') ||
                res.envelope?.error?.code === 'daemon_unavailable'
            ) {
                // 清理旧版（如 0.2.x MCDK\NetherLink）遗留占用 47120 端口的孤儿 nlk.exe 守护进程并自动重试
                await this.forceEvictOrphanNlkProcesses(nlkPath);
                this.ensurePersistentDaemonIfNeeded();
                await new Promise(resolve => setTimeout(resolve, 250));
                res = await this.runNlk<Record<string, unknown>>(args, { timeoutMs: 25_000 });
                offer = extractPairingOffer(res.envelope, useUsb);
            }

            if (offer) {
                this.pairingOffer = this.enrichPairingOffer(offer);
                return this.pairingOffer;
            }

            if (!res.envelope?.ok) {
                this.usbPairingActive = false;
                const errMsg = res.envelope?.error?.message || res.stderr.trim() || 'Failed to start pairing';
                const rawErr = res.envelope?.error as unknown as Record<string, unknown> | undefined;
                const errHint = typeof rawErr?.hint === 'string' ? rawErr.hint : '';
                throw new Error(errHint ? `${errMsg} (${errHint})` : errMsg);
            }
            await this.refreshStatus(false);
            return this.pairingOffer;
        });
    }

    /**
     * 在不刷新现有二维码与 6 位配对码的前提下，开启 USB 数据线配对并将当前配对会话推送至 USB 设备
     */
    public async enableUsbPairing(): Promise<void> {
        if (!this.pairingOffer?.open || !this.pairingOffer.uri) {
            await this.startPairing(true);
            return;
        }
        const adbPath = this.findAdbExecutable();
        if (!adbPath) {
            throw new Error(
                this.isZh
                    ? '未检测到 adb.exe，请先安装 Android Platform-Tools（或先部署安卓模拟器）后再使用 USB 数据线配对'
                    : 'adb.exe not found. Install Android Platform-Tools (or deploy the Android emulator) first.'
            );
        }

        await this.runExclusive('usb-pair', async () => {
            this.lastError = undefined;
            this.ensurePersistentDaemonIfNeeded();
            const usbRes = await this.runNlk<NlkUsbStatus>(['usb', 'on'], { timeoutMs: 20_000 });
            if (!usbRes.envelope?.ok) {
                const steps = usbRes.envelope?.error?.user_steps?.join('\n') ?? '';
                const msg = usbRes.envelope?.error?.message || (this.isZh ? '开启 USB 隧道失败' : 'Failed to enable USB route');
                throw new Error(steps ? `${msg}\n${steps}` : msg);
            }
            this.usbStatus = usbRes.envelope.data ?? null;
            this.usbPairingActive = true;
            this.usbPairSentSerials.clear();
            if (this.pairingOffer) {
                this.pairingOffer = {
                    ...this.pairingOffer,
                    viaUsb: true,
                };
            }
            await this.dispatchUsbPairingIntentOnce();
            this.startUsbPairWatcher();
        });
    }

    /**
     * 取消 USB 数据线配对（保留当前二维码与 6 位配对码供扫码使用，不刷新二维码）
     */
    public async cancelUsbPairing(): Promise<void> {
        this.stopUsbPairWatcher();
        this.usbPairingActive = false;
        if (this.pairingOffer) {
            this.pairingOffer = {
                ...this.pairingOffer,
                viaUsb: false,
            };
        }
        this.emitState();
        if (!this.shouldKeepUsbTunnelActive() && this.usbStatus?.enabled) {
            await this.runNlk<NlkUsbStatus>(['usb', 'off'], { timeoutMs: 8000 }).catch(() => undefined);
            await this.refreshStatus(false);
        }
    }

    /**
     * 手动刷新配对二维码与 6 位配对码（若当前已开启 USB 配对则同步保持并重新推送新配对请求）
     */
    public async refreshPairingQr(): Promise<NetherLinkPairingOffer | null> {
        const keepUsb = Boolean(this.usbPairingActive && this.pairingOffer?.viaUsb);
        this.stopUsbPairWatcher();
        const nextOffer = await this.startPairing(false);
        if (keepUsb && nextOffer?.open) {
            await this.enableUsbPairing().catch(() => undefined);
        }
        return this.pairingOffer;
    }

    public async setUsbRoute(enabled: boolean): Promise<void> {
        this.usbPairingActive = enabled;
        await this.runExclusive('usb', async () => {
            this.lastError = undefined;
            if (enabled) {
                this.ensurePersistentDaemonIfNeeded();
            }
            const res = await this.runNlk<NlkUsbStatus>(['usb', enabled ? 'on' : 'off'], { timeoutMs: 25_000 });
            if (!res.envelope?.ok) {
                const steps = res.envelope?.error?.user_steps?.join('\n') ?? '';
                const msg = res.envelope?.error?.message || 'Failed to switch USB route';
                throw new Error(steps ? `${msg}\n${steps}` : msg);
            }
            this.usbStatus = res.envelope.data ?? null;
            await this.refreshStatus(false);
        });
    }

    private async maybePromptEmulatorInfiniteWorldWarning(workspacePath: string): Promise<void> {
        const hideWarning =
            getMcdevSetting<boolean>(EMULATOR_HIDE_INFINITE_WORLD_WARNING_SETTING_KEY, false) === true;
        if (hideWarning || this.infiniteWorldPromptInFlight) {
            return;
        }

        let rawMcdevJsonText: string | null = null;
        const configPath = path.join(workspacePath, '.mcdev.json');
        try {
            rawMcdevJsonText = await fs.promises.readFile(configPath, 'utf8');
        } catch {
            rawMcdevJsonText = null;
        }

        if (
            !shouldPromptEmulatorInfiniteWorldWarning({
                platform: 'emulator',
                hideWarning:
                    getMcdevSetting<boolean>(
                        EMULATOR_HIDE_INFINITE_WORLD_WARNING_SETTING_KEY,
                        false
                    ) === true,
                rawMcdevJsonText,
                promptInFlight: this.infiniteWorldPromptInFlight,
            })
        ) {
            return;
        }

        this.infiniteWorldPromptInFlight = true;
        try {
            const closeBtn = this.isZh ? '关闭' : 'Close';
            const dontShowAgainBtn = this.isZh ? '不再提示' : "Don't Show Again";
            const message = this.isZh
                ? '当前使用安卓模拟器生成「无限世界」，地形持续生成可能会导致运行卡顿，建议在「世界设置」中切换为「超平坦世界」。'
                : 'Generating an "Infinity" world on the Android emulator may cause performance lag. Switching to a "Flat" world in World Settings is recommended.';
            const picked = await vscode.window.showWarningMessage(
                message,
                closeBtn,
                dontShowAgainBtn
            );
            if (picked === dontShowAgainBtn) {
                await updateMcdevSetting(
                    EMULATOR_HIDE_INFINITE_WORLD_WARNING_SETTING_KEY,
                    true,
                    false
                );
            }
        } finally {
            this.infiniteWorldPromptInFlight = false;
        }
    }

    public async launchGame(options?: {
        fresh?: boolean;
        deviceId?: string;
        startedAtMs?: number;
        preserveWindowMode?: boolean;
        skipInfiniteWorldPrompt?: boolean;
    }): Promise<void> {
        const targetCandidate = options?.deviceId
            ? this.devices.find(d => d.id === options.deviceId || d.name === options.deviceId)
            : pickLaunchTargetDevice(this.devices, this.selectedDeviceId);
        const targetId = targetCandidate?.id ?? this.resolveEffectiveDeviceId(options?.deviceId);

        await this.runForDevice(targetId, 'launch', async resolvedDeviceId => {
            this.lastError = undefined;
            const workspacePath = this.requireWorkspacePath();
            await reconcileProjectMcdevJsonOnDisk(workspacePath).catch(() => undefined);

            const isManagedEmu = this.isManagedBuiltinEmulatorDevice(resolvedDeviceId);
            const isManagedTrans = this.isManagedApkTranslatorDevice(resolvedDeviceId);
            const devObj = this.devices.find(d => d.id === resolvedDeviceId);
            const platform: CrossPlatformTargetKind = isManagedTrans || devObj?.isApkTranslator
                ? 'apk_translator'
                : devObj?.isRemotePc
                  ? 'remote_pc'
                  : isManagedEmu || devObj?.isEmulator
                    ? 'emulator'
                    : 'phone';
            if (!options?.skipInfiniteWorldPrompt && platform === 'emulator') {
                void this.maybePromptEmulatorInfiniteWorldWarning(workspacePath);
            }
            const sessionId = `netherlink-${resolvedDeviceId}`;
            const startedAtMs =
                options?.startedAtMs ??
                this.launchProgressBySession.get(sessionId)?.startedAtMs ??
                Date.now();

            const embedPref = this.isEmbedViewportByDefault();

            // 遵循扩展全局设置“默认将游戏窗口内嵌到标签页”（若在自动引导期间用户已手动切换过窗口模式则尊重当前会话状态）
            if (!options?.preserveWindowMode) {
                if (isManagedEmu && this.builtinEmulator) {
                    await this.builtinEmulator.setWindowVisible(!embedPref, !embedPref);
                } else if (isManagedTrans && this.apkTranslator) {
                    await this.apkTranslator.setWindowVisible(!embedPref, false);
                }
            }

            // 预建会话并推送初始“同步模组与世界配置”阶段进度，使内嵌页面 / 独立窗口立刻打开并显示清晰步骤
            this.enteredWorldDeviceIds.delete(resolvedDeviceId);
            this.userExitedWorldDeviceIds.delete(resolvedDeviceId);
            this.pendingLaunchSessions.add(sessionId);
            this.activeExternalSessions.add(sessionId);
            if (this.processManager) {
                const modBaseName = vscode.workspace.workspaceFolders?.[0]?.name || 'Minecraft';
                let assignedLabel = this.sessionLabelsByDevice.get(resolvedDeviceId);
                if (!assignedLabel) {
                    assignedLabel = this.processManager.allocateIndexedLabel(modBaseName);
                    this.sessionLabelsByDevice.set(resolvedDeviceId, assignedLabel);
                }
                const emuWindowShown = this.builtinEmulator?.getSnapshot().windowVisible === true;
                const transWindowShown = this.apkTranslator?.getSnapshot().windowVisible === true;
                const dockedByDefault = options?.preserveWindowMode
                    ? isManagedEmu
                        ? !emuWindowShown
                        : isManagedTrans
                          ? !transWindowShown
                          : embedPref
                    : embedPref;
                this.processManager.ensureExternalSession(
                    sessionId,
                    assignedLabel,
                    () => {
                        void this.stopGame(resolvedDeviceId).catch(err => {
                            vscode.window.showErrorMessage(
                                String(err instanceof Error ? err.message : err)
                            );
                        });
                    },
                    {
                        platform,
                        dockedByDefault,
                        forceReveal: !options?.preserveWindowMode,
                    }
                );
            }
            this.setSessionLaunchProgress(
                buildCrossPlatformLaunchProgress({
                    sessionId,
                    deviceId: resolvedDeviceId,
                    deviceName: devObj?.name,
                    platform,
                    activeStep: 'sync_mods',
                    startedAtMs,
                    isZh: this.isZh,
                })
            );

            const nlkConfig = await writeNlkRuntimeConfig(workspacePath);
            const args = [
                'launch',
                '--timeout',
                '150',
                '--project',
                workspacePath,
                '--config',
                nlkConfig.configPath,
            ];
            const shouldLaunchFresh = options?.fresh ?? nlkConfig.effectiveResetWorld;
            if (shouldLaunchFresh) {
                args.push('--fresh');
            } else {
                args.push('--reuse');
            }
            const preLaunchDev = this.devices.find(d => d.id === resolvedDeviceId) ?? devObj;
            this.pendingLaunchBaselineByDevice.set(resolvedDeviceId, {
                previousSession: preLaunchDev?.game?.session ?? null,
                previousPhase: preLaunchDev?.game?.phase ?? 'none',
                fresh: shouldLaunchFresh,
            });

            // 启动阻塞等待进入世界期间每 500ms 高频刷新状态并同步最新底层加载阶段（挂载 APK / JIT 转译 / 进入世界）
            const syncLiveStage = () => {
                const latestDev = this.devices.find(d => d.id === resolvedDeviceId);
                this.setSessionLaunchProgress(
                    deriveLiveLaunchProgressFromDevice({
                        sessionId,
                        deviceId: resolvedDeviceId,
                        deviceName: latestDev?.name ?? devObj?.name,
                        platform,
                        device: latestDev,
                        startedAtMs,
                        isZh: this.isZh,
                    })
                );
            };
            const launchPollTimer = setInterval(() => {
                if (!this.disposed) {
                    void this.refreshStatus(false).then(() => {
                        if (!this.disposed && this.pendingLaunchSessions.has(sessionId)) {
                            syncLiveStage();
                        }
                    });
                }
            }, 500);
            launchPollTimer.unref?.();

            try {
                const res = await this.runNlk<Record<string, unknown>>(args, {
                    cwd: workspacePath,
                    timeoutMs: 165_000,
                    includeDeviceSelector: false,
                    deviceIdOverride: resolvedDeviceId,
                }).finally(() => {
                    clearInterval(launchPollTimer);
                });
                if (res.exitCode === 10) {
                    const offer = extractPairingOffer(res.envelope, false);
                    if (offer) {
                        this.pairingBaselineOnlineIds = new Set(
                            this.devices.filter(d => d.online).map(d => d.id)
                        );
                        this.pairingOffer = this.enrichPairingOffer(offer);
                    }
                    const steps =
                        res.envelope?.error?.user_steps?.join('；') ||
                        res.envelope?.error?.message ||
                        '';
                    throw new Error(
                        steps || (this.isZh ? '需要手机端确认操作' : 'Phone confirmation required')
                    );
                }
                if (!res.envelope?.ok) {
                    if (this.userExitedWorldDeviceIds.delete(resolvedDeviceId)) {
                        return;
                    }
                    throw new Error(
                        res.envelope?.error?.message ||
                            res.stderr.trim() ||
                            'Failed to launch Android game'
                    );
                }
                const worldId =
                    typeof res.envelope.data?.world_id === 'string'
                        ? res.envelope.data.world_id
                        : '';
                this.pendingLaunchSessions.delete(sessionId);
                await this.refreshStatus(false);

                // 进入世界后推进至“建立实时画面流”，首帧到达后视口自动切换为实时画面
                this.setSessionLaunchProgress(
                    buildCrossPlatformLaunchProgress({
                        sessionId,
                        deviceId: resolvedDeviceId,
                        deviceName:
                            this.devices.find(d => d.id === resolvedDeviceId)?.name ?? devObj?.name,
                        platform,
                        activeStep: 'connect_stream',
                        startedAtMs,
                        isZh: this.isZh,
                    })
                );
                setTimeout(() => {
                    this.clearSessionLaunchProgress(sessionId);
                }, 2500).unref?.();

                if (
                    (isManagedEmu && this.builtinEmulator?.getSnapshot().windowVisible === false) ||
                    (isManagedTrans && this.apkTranslator?.getSnapshot().windowVisible === false)
                ) {
                    this.requestManualCapture(resolvedDeviceId);
                }
                this.appendNoticeToLog(
                    this.isZh
                        ? `测试世界已就绪${worldId ? ` (${worldId})` : ''}`
                        : `Test world is ready${worldId ? ` (${worldId})` : ''}`,
                    'system',
                    resolvedDeviceId,
                    '[MCDK] [Game]'
                );
                await this.pollActiveDeviceLogs();
            } catch (err) {
                this.pendingLaunchSessions.delete(sessionId);
                this.clearSessionLaunchProgress(sessionId);
                if (this.userExitedWorldDeviceIds.delete(resolvedDeviceId)) {
                    return;
                }
                if (platform === 'apk_translator') {
                    this.promptSwitchToMultiLaneOnPrimaryEngineFailure(
                        err instanceof Error ? err.message : String(err),
                        { canAutoRelaunch: true, deviceId: resolvedDeviceId }
                    );
                }
                const latestDev = this.devices.find(d => d.id === resolvedDeviceId);
                if (!latestDev?.online || !isNlkGamePhaseLive(latestDev.game?.phase)) {
                    this.activeExternalSessions.delete(sessionId);
                    this.sessionLabelsByDevice.delete(resolvedDeviceId);
                    this.processManager?.markExternalSessionExited(sessionId, 1);
                }
                throw err;
            } finally {
                this.pendingLaunchBaselineByDevice.delete(resolvedDeviceId);
            }
        });
    }

    public async stopGame(deviceIdOverride?: string): Promise<void> {
        const resolvedId = this.resolveEffectiveDeviceId(deviceIdOverride);
        if (!resolvedId) {
            return;
        }
        if (this.stoppingDeviceIds.has(resolvedId)) {
            return;
        }
        this.stoppingDeviceIds.add(resolvedId);
        try {
            this.lastError = undefined;
            const res = await this.runNlk<Record<string, unknown>>(['stop'], {
                timeoutMs: 35_000,
                includeDeviceSelector: false,
                deviceIdOverride: resolvedId,
            });
            if (!res.envelope?.ok) {
                throw new Error(res.envelope?.error?.message || res.stderr.trim() || 'Failed to stop Android game');
            }
            this.appendNoticeToLog(
                this.isZh ? '已结束进程' : 'Process terminated',
                'system',
                resolvedId,
                '[MCDK] [Game]'
            );
            await this.refreshStatus(false);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.appendNoticeToLog(msg, 'error', resolvedId);
            throw err;
        } finally {
            this.stoppingDeviceIds.delete(resolvedId);
        }
    }

    public async syncMods(
        reloadMode: 'auto' | 'python' | 'addons' | 'world' | 'none' = 'auto',
        deviceIdOverride?: string
    ): Promise<string> {
        this.lastError = undefined;
        const workspacePath = this.requireWorkspacePath();
        await reconcileProjectMcdevJsonOnDisk(workspacePath).catch(() => undefined);
        const nlkConfig = await writeNlkRuntimeConfig(workspacePath);

        const rawTargets = pickSyncTargetDevices(this.devices, this.selectedDeviceId, deviceIdOverride);
        const targets = deviceIdOverride
            ? rawTargets
            : rawTargets.filter(d => !this.busyByDevice.has(d.id) && !this.stoppingDeviceIds.has(d.id));

        if (targets.length === 0) {
            if (!deviceIdOverride && rawTargets.length > 0) {
                return this.lastSyncSummary || (this.isZh ? '设备忙碌中，已跳过本轮自动同步' : 'Skipped sync while device is busy');
            }
            const fallbackId = this.resolveEffectiveDeviceId(deviceIdOverride);
            if (!fallbackId) {
                throw new Error(this.isZh ? '当前没有在线的跨端测试设备' : 'No online cross-platform device available');
            }
            targets.push({ id: fallbackId, name: fallbackId, online: true, paired: true });
        }

        const summaries: string[] = [];
        const errors: Error[] = [];

        await Promise.all(
            targets.map(async target => {
                try {
                    if (reloadMode === 'world' || reloadMode === 'addons') {
                        this.reloadingWorldUntilByDevice.set(target.id, Date.now() + 45_000);
                    }
                    const singleSummary = await this.runForDevice(target.id, 'sync', async resolvedDeviceId => {
                        if (reloadMode === 'world' || reloadMode === 'addons') {
                            this.reloadingWorldUntilByDevice.set(resolvedDeviceId, Date.now() + 45_000);
                        }
                        try {
                            const res = await this.runNlk<Record<string, unknown>>(
                                [
                                    'sync',
                                    '--reload',
                                    reloadMode,
                                    '--project',
                                    workspacePath,
                                    '--config',
                                    nlkConfig.configPath,
                                ],
                                {
                                    cwd: workspacePath,
                                    timeoutMs: 120_000,
                                    includeDeviceSelector: false,
                                    deviceIdOverride: resolvedDeviceId,
                                }
                            );
                            if (!res.envelope?.ok) {
                                throw new Error(
                                    res.envelope?.error?.message || res.stderr.trim() || 'Failed to sync mods to Android'
                                );
                            }
                            const summary = summarizeSyncResult(res.envelope.data, this.isZh);
                            this.appendNoticeToLog(summary, 'system', resolvedDeviceId, '[HotReload]');
                            if (res.exitCode === 6) {
                                this.appendNoticeToLog(
                                    this.isZh
                                        ? '部分 Python 模块热重载出现异常，请检查上方报错堆栈'
                                        : 'Some Python modules failed during hot-reload',
                                    'error',
                                    resolvedDeviceId,
                                    '[HotReload]'
                                );
                            }
                            return targets.length > 1 ? `${target.name}: ${summary}` : summary;
                        } finally {
                            if (reloadMode === 'world' || reloadMode === 'addons') {
                                this.reloadingWorldUntilByDevice.set(resolvedDeviceId, Date.now() + 2500);
                            }
                        }
                    });
                    summaries.push(singleSummary);
                } catch (err) {
                    errors.push(err instanceof Error ? err : new Error(String(err)));
                }
            })
        );

        await this.refreshStatus(false);
        await this.pollActiveDeviceLogs();

        if (summaries.length === 0 && errors.length > 0) {
            throw errors[0];
        }
        const combinedSummary = summaries.join(' | ');
        this.lastSyncSummary = combinedSummary;
        this.emitState();
        return combinedSummary;
    }

    public async reloadGame(kind: 'python' | 'addons' | 'world', deviceIdOverride?: string): Promise<void> {
        this.lastError = undefined;
        // 打开了模组工作区时，重载世界/附加包先下发最新世界配置与变更模组文件（若切换了地形类型则重进时自动重建新地形）
        if ((kind === 'world' || kind === 'addons') && vscode.workspace.workspaceFolders?.[0]) {
            await this.syncMods(kind, deviceIdOverride);
            return;
        }
        const targets = deviceIdOverride
            ? pickSyncTargetDevices(this.devices, this.selectedDeviceId, deviceIdOverride)
            : this.devices.filter(d => d.online && isNlkGamePhaseLive(d.game?.phase));

        const effectiveIds = targets.length > 0
            ? targets.map(d => d.id)
            : [this.resolveEffectiveDeviceId(deviceIdOverride)].filter((id): id is string => Boolean(id));

        const errors: Error[] = [];
        await Promise.all(
            effectiveIds.map(async devId => {
                try {
                    if (kind === 'world' || kind === 'addons') {
                        this.reloadingWorldUntilByDevice.set(devId, Date.now() + 45_000);
                    }
                    await this.runForDevice(devId, `reload-${kind}`, async resolvedDeviceId => {
                        if (kind === 'world' || kind === 'addons') {
                            this.reloadingWorldUntilByDevice.set(resolvedDeviceId, Date.now() + 45_000);
                        }
                        try {
                            const res = await this.runNlk<Record<string, unknown>>(['reload', kind], {
                                timeoutMs: 100_000,
                                includeDeviceSelector: false,
                                deviceIdOverride: resolvedDeviceId,
                            });
                            if (!res.envelope?.ok) {
                                throw new Error(
                                    res.envelope?.error?.message || res.stderr.trim() || `Failed to reload ${kind}`
                                );
                            }
                            const isWorld = kind === 'world';
                            const reloadText = this.isZh
                                ? (kind === 'world' ? '已重新进入存档' : kind === 'addons' ? '已重载附加包' : '已重载脚本')
                                : `Reload (${kind}) finished`;
                            this.appendNoticeToLog(
                                reloadText,
                                'system',
                                resolvedDeviceId,
                                isWorld ? '[MCDK] [Game]' : '[HotReload]'
                            );
                        } finally {
                            if (kind === 'world' || kind === 'addons') {
                                this.reloadingWorldUntilByDevice.set(resolvedDeviceId, Date.now() + 2500);
                            }
                        }
                    });
                } catch (err) {
                    errors.push(err instanceof Error ? err : new Error(String(err)));
                }
            })
        );

        await this.refreshStatus(false);
        await this.pollActiveDeviceLogs();
        if (errors.length === effectiveIds.length && errors.length > 0) {
            throw errors[0];
        }
    }

    public async captureScreen(maxEdge = 1280, deviceIdOverride?: string): Promise<NetherLinkSimulatorFrame> {
        const startedAt = Date.now();
        const shotsDir = path.join(os.tmpdir(), 'mcdk-netherlink-shots');
        await fs.promises.mkdir(shotsDir, { recursive: true });
        const outFile = path.join(shotsDir, `frame-${startedAt}-${Math.random().toString(36).slice(2, 8)}.jpg`);
        try {
            const res = await this.runNlk<NlkShotPayload>(
                ['shot', '-o', outFile, '--format', 'jpg', '--quality', '82', '--max-edge', String(maxEdge)],
                { timeoutMs: 20_000, includeDeviceSelector: true, deviceIdOverride }
            );
            if (!res.envelope?.ok || !res.envelope.data) {
                throw new Error(res.envelope?.error?.message || res.stderr.trim() || 'Screen capture failed');
            }
            const bytes = await fs.promises.readFile(outFile);
            const shot = res.envelope.data;
            const now = Date.now();
            return {
                imageDataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`,
                width: shot.width || 960,
                height: shot.height || 540,
                fullWidth: shot.full_width || shot.width || 1920,
                fullHeight: shot.full_height || shot.height || 1080,
                capturedAt: now,
                captureElapsedMs: Math.max(1, now - startedAt),
            };
        } finally {
            await fs.promises.unlink(outFile).catch(() => undefined);
        }
    }

    public async observeGame(deviceIdOverride?: string): Promise<NlkObservation> {
        const res = await this.runNlk<NlkObservation>(['observe'], {
            timeoutMs: 12_000,
            includeDeviceSelector: true,
            deviceIdOverride,
        });
        if (!res.envelope?.ok || !res.envelope.data) {
            throw new Error(res.envelope?.error?.message || 'Failed to observe game state');
        }
        const rot = res.envelope.data.player?.rotation;
        const resolvedId = this.resolveEffectiveDeviceId(deviceIdOverride);
        if (resolvedId && Array.isArray(rot) && rot.length >= 2) {
            this.cachedRotations.set(resolvedId, [Number(rot[0]) || 0, Number(rot[1]) || 0]);
        }
        return res.envelope.data;
    }

    public async queryUiTree(options?: {
        text?: string;
        all?: boolean;
        screen?: string;
        limit?: number;
        deviceId?: string;
    }): Promise<NlkUiQueryResult> {
        const op = options?.text && options.text.trim() ? 'find' : 'tree';
        const args = ['ui', op, '--limit', String(options?.limit ?? 60)];
        if (op === 'find' && options?.text) {
            args.push('--text', options.text.trim());
        } else if (options?.all) {
            args.push('--all');
        }
        if (options?.screen && options.screen.trim()) {
            args.push('--screen', options.screen.trim());
        }
        const res = await this.runNlk<NlkUiQueryResult>(args, {
            timeoutMs: 12_000,
            includeDeviceSelector: true,
            deviceIdOverride: options?.deviceId,
        });
        if (!res.envelope?.ok || !res.envelope.data) {
            throw new Error(res.envelope?.error?.message || 'Failed to query Android UI controls');
        }
        return res.envelope.data;
    }

    public async clickUiControl(options: {
        path?: string;
        text?: string;
        screen?: string;
        deviceId?: string;
    }): Promise<void> {
        const args = ['ui', 'click'];
        if (options.path) {
            args.push('--path', options.path);
        } else if (options.text) {
            args.push('--text', options.text);
        } else {
            throw new Error('Control path or text is required');
        }
        if (options.screen) {
            args.push('--screen', options.screen);
        }
        const res = await this.runNlk<Record<string, unknown>>(args, {
            timeoutMs: 15_000,
            includeDeviceSelector: true,
            deviceIdOverride: options.deviceId,
        });
        if (!res.envelope?.ok) {
            throw new Error(res.envelope?.error?.message || 'Failed to click UI control');
        }
    }

    private async tryFastAutomation(
        automationParams: Record<string, unknown>,
        deviceIdOverride?: string,
        timeoutMs = 8_000
    ): Promise<boolean> {
        const targetId = this.resolveEffectiveDeviceId(deviceIdOverride) || '';
        try {
            const reply = await this.daemonControl.call(
                'device.call',
                {
                    device: targetId,
                    method: 'game.automation',
                    params: automationParams,
                    timeout_ms: timeoutMs,
                },
                timeoutMs + 1_500
            );
            if (reply.ok) {
                return true;
            }
            const errCode = reply.error?.code || '';
            if (errCode === 'daemon_unavailable') {
                return false;
            }
            throw new Error(reply.error?.message || 'Automation request failed');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (
                msg.includes('Persistent daemon control channel is unavailable') ||
                msg.includes('Daemon control socket closed') ||
                msg.includes('ECONNREFUSED')
            ) {
                return false;
            }
            throw err;
        }
    }

    public async cancelActiveInput(deviceIdOverride?: string): Promise<void> {
        const targetId = this.resolveEffectiveDeviceId(deviceIdOverride) || '';
        await this.cancelInputImmediate(targetId);
    }

    private async cancelInputImmediate(targetId: string): Promise<void> {
        try {
            await this.cancelControl.call(
                'device.call',
                {
                    device: targetId,
                    method: 'game.automation',
                    params: { op: 'cancel' },
                    timeout_ms: 2_000,
                },
                2_500
            );
        } catch {
            // 忽略取消瞬时错误
        }
    }

    public async sendTouchTap(relX: number, relY: number, holdMs?: number, deviceIdOverride?: string): Promise<void> {
        const cx = clampRelativeCoord(relX);
        const cy = clampRelativeCoord(relY);
        const isHold = Boolean(holdMs && holdMs >= 120);
        const clampedHold = isHold ? Math.min(5000, Math.round(holdMs!)) : undefined;

        const fastStep: Record<string, unknown> = isHold
            ? { type: 'hold', x: cx, y: cy, unit: 'relative', duration_ms: clampedHold }
            : { type: 'tap', x: cx, y: cy, unit: 'relative' };
        if (await this.tryFastAutomation({ op: 'act', actions: [fastStep], observe: false }, deviceIdOverride)) {
            return;
        }

        const x = String(cx);
        const y = String(cy);
        const args = isHold
            ? ['input', 'hold', x, y, '--duration', String(clampedHold)]
            : ['input', 'tap', x, y];
        const res = await this.runNlk<Record<string, unknown>>(args, {
            timeoutMs: 15_000,
            includeDeviceSelector: true,
            deviceIdOverride,
        });
        if (!res.envelope?.ok) {
            throw new Error(res.envelope?.error?.message || 'Touch action failed');
        }
    }

    public async sendTouchSwipe(
        x1: number,
        y1: number,
        x2: number,
        y2: number,
        durationMs = 320,
        deviceIdOverride?: string
    ): Promise<void> {
        const cx1 = clampRelativeCoord(x1);
        const cy1 = clampRelativeCoord(y1);
        const cx2 = clampRelativeCoord(x2);
        const cy2 = clampRelativeCoord(y2);
        const clampedDur = Math.min(3000, Math.max(40, Math.round(durationMs)));

        const fastStep = {
            type: 'swipe',
            x: cx1,
            y: cy1,
            to_x: cx2,
            to_y: cy2,
            duration_ms: clampedDur,
        };
        if (await this.tryFastAutomation({ op: 'act', actions: [fastStep], observe: false }, deviceIdOverride)) {
            return;
        }

        const args = [
            'input',
            'swipe',
            String(cx1),
            String(cy1),
            String(cx2),
            String(cy2),
            '--duration',
            String(clampedDur),
        ];
        const res = await this.runNlk<Record<string, unknown>>(args, {
            timeoutMs: 15_000,
            includeDeviceSelector: true,
            deviceIdOverride,
        });
        if (!res.envelope?.ok) {
            throw new Error(res.envelope?.error?.message || 'Swipe action failed');
        }
    }

    public async sendGameControlAction(
        action: 'back' | 'jump' | 'key' | 'move' | 'look',
        extraArgs: readonly string[] = [],
        durationMs?: number,
        deviceIdOverride?: string
    ): Promise<void> {
        const fastStep: Record<string, unknown> = { type: action };
        if (action === 'move' && extraArgs[0]) {
            fastStep.direction = extraArgs[0];
        } else if (action === 'key' && extraArgs[0]) {
            fastStep.key = extraArgs[0];
        } else if (action === 'look' && extraArgs.length >= 2) {
            fastStep.pitch = Number(extraArgs[0]) || 0;
            fastStep.yaw = Number(extraArgs[1]) || 0;
        }
        if (durationMs && (action === 'move' || action === 'key')) {
            fastStep.duration_ms = Math.min(5000, Math.max(30, Math.round(durationMs)));
        }
        if (await this.tryFastAutomation({ op: 'act', actions: [fastStep], observe: false }, deviceIdOverride)) {
            return;
        }

        const args = ['input', action, ...extraArgs];
        if (durationMs && (action === 'move' || action === 'key')) {
            args.push('--duration', String(Math.min(5000, Math.max(30, Math.round(durationMs)))));
        }
        const res = await this.runNlk<Record<string, unknown>>(args, {
            timeoutMs: 15_000,
            includeDeviceSelector: true,
            deviceIdOverride,
        });
        if (!res.envelope?.ok) {
            throw new Error(res.envelope?.error?.message || `Action ${action} failed`);
        }
    }

    public async rotateLookBy(dPitch: number, dYaw: number, deviceIdOverride?: string): Promise<void> {
        const resolvedId = this.resolveEffectiveDeviceId(deviceIdOverride) || 'default';
        let current = this.cachedRotations.get(resolvedId);
        if (!current) {
            const obs = await this.observeGame(deviceIdOverride).catch(() => null);
            const rot = obs?.player?.rotation;
            current = Array.isArray(rot) && rot.length >= 2 ? [Number(rot[0]) || 0, Number(rot[1]) || 0] : [0, 0];
        }
        const nextPitch = Math.max(-89, Math.min(89, current[0] + dPitch));
        let nextYaw = current[1] + dYaw;
        while (nextYaw > 180) {
            nextYaw -= 360;
        }
        while (nextYaw < -180) {
            nextYaw += 360;
        }
        const rounded: [number, number] = [
            Math.round(nextPitch * 10) / 10,
            Math.round(nextYaw * 10) / 10,
        ];
        this.cachedRotations.set(resolvedId, rounded);
        await this.sendGameControlAction('look', [String(rounded[0]), String(rounded[1])], undefined, deviceIdOverride);
    }

    public async executePython(side: 'client' | 'server', code: string, deviceIdOverride?: string): Promise<NlkExecResult> {
        if (!code.trim()) {
            throw new Error(this.isZh ? '请输入要执行的 Python 代码' : 'Python code cannot be empty');
        }
        const res = await this.runNlk<NlkExecResult>(['exec', '--side', side, '-'], {
            stdinText: code,
            timeoutMs: 35_000,
            includeDeviceSelector: true,
            deviceIdOverride,
        });
        if (!res.envelope?.ok || !res.envelope.data) {
            throw new Error(res.envelope?.error?.message || res.stderr.trim() || 'Python execution failed');
        }
        await this.pollActiveDeviceLogs();
        return res.envelope.data;
    }

    public async installOrExportApk(): Promise<void> {
        const onlineSerials = await this.listOnlineAdbSerials();
        if (onlineSerials.length > 0) {
            const installItem = {
                id: 'install' as const,
                label: this.isZh
                    ? `$(device-mobile) 一键安装到已连接设备 (${onlineSerials.join(', ')})`
                    : `$(device-mobile) Install directly onto (${onlineSerials.join(', ')})`,
                description: 'ADB',
            };
            const exportItem = {
                id: 'export' as const,
                label: this.isZh ? '$(package) 导出 APK 文件到本地...' : '$(package) Export APK file locally...',
            };
            const picked = await vscode.window.showQuickPick([installItem, exportItem], {
                placeHolder: this.isZh
                    ? '检测到已连接 ADB 设备，请选择安装方式'
                    : 'Connected ADB device detected. Choose an action:',
            });
            if (!picked) {
                return;
            }
            if (picked.id === 'install') {
                const installedMsg = await this.installApkViaAdb();
                vscode.window.showInformationMessage(installedMsg);
                return;
            }
        }
        const saved = await this.exportApk();
        if (saved) {
            vscode.window.showInformationMessage(
                this.isZh ? `手机端 APK 已导出至: ${saved}` : `Exported Android APK to: ${saved}`
            );
        }
    }

    public async exportApk(): Promise<string | undefined> {
        const apkPath = this.resolveApkPath();
        if (!fs.existsSync(apkPath)) {
            throw new Error(this.isZh ? `未找到内置 APK: ${apkPath}` : `Bundled APK not found: ${apkPath}`);
        }
        const defaultUri = vscode.Uri.file(path.join(os.homedir(), 'Downloads', APK_FILENAME));
        const target = await vscode.window.showSaveDialog({
            defaultUri,
            saveLabel: this.isZh ? '导出连接器 APK 文件' : 'Export Connector APK',
            filters: { 'Android Package': ['apk'] },
        });
        if (!target) {
            return undefined;
        }
        await fs.promises.copyFile(apkPath, target.fsPath);
        await vscode.commands.executeCommand('revealFileInOS', target);
        return target.fsPath;
    }

    /**
     * 查找目标设备对应的在线 ADB 序列号（若未通过 USB/ADB 连接或未安装 adb.exe 则返回 undefined）。
     */
    private async findOnlineAdbSerialForDevice(deviceId?: string): Promise<string | undefined> {
        const adbPath = this.findAdbExecutable();
        if (!adbPath) {
            return undefined;
        }
        const onlineSerials = await this.listOnlineAdbSerials().catch(() => [] as string[]);
        if (onlineSerials.length === 0) {
            return undefined;
        }
        if (!deviceId) {
            return onlineSerials[0];
        }
        const mappedSerial = this.deviceAdbSerials[deviceId];
        if (mappedSerial && onlineSerials.includes(mappedSerial)) {
            return mappedSerial;
        }
        if (
            this.isManagedBuiltinEmulatorDevice(deviceId) &&
            this.builtinEmulator &&
            onlineSerials.includes(this.builtinEmulator.serial)
        ) {
            return this.builtinEmulator.serial;
        }
        const targetDev = this.devices.find(d => d.id === deviceId);
        const rawName = (this.rawDeviceNamesById.get(deviceId) || targetDev?.name || '').trim().toLowerCase();
        if (rawName) {
            const activeDeviceIds = new Set(this.devices.map(d => d.id));
            const occupiedSerials = new Set(
                Object.entries(this.deviceAdbSerials)
                    .filter(([id, s]) => id !== deviceId && activeDeviceIds.has(id) && onlineSerials.includes(s))
                    .map(([, s]) => s)
            );
            for (const serial of onlineSerials) {
                if (occupiedSerials.has(serial)) {
                    continue;
                }
                const model = (await this.queryAdbDeviceModelName(adbPath, serial)).trim().toLowerCase();
                if (model && model === rawName) {
                    return serial;
                }
            }
        }
        return undefined;
    }

    /**
     * 将内置最新版连接器 APK 直接推送给已连接的 PE 设备（有 USB/ADB 时静默覆盖安装，纯无线网络时经 NetherLink 通道高速推送并拉起手机系统安装界面）。
     */
    private async pushConnectorApkToConnectedDevice(targetDev: NlkDeviceSummary, apkPath: string): Promise<void> {
        const APK_FILENAME = BUNDLED_NETHERLINK_APK_NAME;
        const matchedSerial = await this.findOnlineAdbSerialForDevice(targetDev.id);
        if (matchedSerial) {
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: this.isZh
                        ? `正在向「${targetDev.name}」推送并安装连接器 (${APK_FILENAME})…`
                        : `Pushing and installing connector (${APK_FILENAME}) onto "${targetDev.name}"…`,
                },
                async () => {
                    await this.installApkViaAdb(matchedSerial);
                }
            );
            vscode.window.showInformationMessage(
                this.isZh
                    ? `已通过 USB/ADB 将「${targetDev.name}」连接器更新至新版 ${APK_FILENAME}`
                    : `Updated connector on "${targetDev.name}" via ADB to ${APK_FILENAME}`
            );
            return;
        }

        const pushOutcome = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: this.isZh
                    ? `正在向「${targetDev.name}」推送新版连接器 (${APK_FILENAME})…`
                    : `Pushing ${APK_FILENAME} to "${targetDev.name}"…`,
            },
            async () => {
                const callPushApk = async () => {
                    const pushClient = new DaemonControlClient();
                    try {
                        return await pushClient.call<Record<string, unknown>>(
                            'device.push_apk',
                            {
                                device: targetDev.id,
                                apk_path: apkPath,
                                file_name: APK_FILENAME,
                                timeout_ms: 120_000,
                            },
                            125_000
                        );
                    } finally {
                        pushClient.dispose();
                    }
                };

                let reply = await callPushApk().catch(async () => {
                    await this.refreshStatusGuaranteed(true);
                    return callPushApk();
                });

                if (!reply.ok && (reply.error?.message || '').includes('Unknown daemon method')) {
                    await this.runNlk(['daemon', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
                    await this.refreshStatusGuaranteed(true);
                    await this.runNlk(['wait', 'device', '--timeout', '6'], {
                        timeoutMs: 8000,
                        includeDeviceSelector: true,
                        deviceIdOverride: targetDev.id,
                    }).catch(() => undefined);
                    reply = await callPushApk();
                }
                return reply;
            }
        );

        if (pushOutcome.ok) {
            const summary = this.isZh
                ? `已将新版连接器 ${APK_FILENAME} 推送至「${targetDev.name}」，请在手机端确认覆盖安装。`
                : `Pushed ${APK_FILENAME} to "${targetDev.name}". Please confirm installation on your phone.`;
            this.appendNoticeToLog(summary, 'system', targetDev.id, '[MCDK]');
            vscode.window.showInformationMessage(summary);
            return;
        }

        const errCode = pushOutcome.error?.code;
        const errMsg = pushOutcome.error?.message || 'Failed to push connector APK';
        if (isUnsupportedWirelessApkPushError(errCode, errMsg)) {
            const exportBtn = this.isZh ? '导出 APK' : 'Export APK';
            const picked = await vscode.window.showWarningMessage(
                this.isZh
                    ? `设备「${targetDev.name}」当前运行的旧版连接器暂不支持无线直推（本次更新后即可无线一键推送），请连接 USB 数据线重试或先导出 APK 安装。`
                    : `The older connector on "${targetDev.name}" does not support wireless push yet (available after upgrading to this version). Connect via USB to retry or export the APK.`,
                exportBtn
            );
            if (picked === exportBtn) {
                const exported = await this.exportApk();
                if (exported) {
                    vscode.window.showInformationMessage(
                        this.isZh
                            ? `已导出新版连接器 ${APK_FILENAME} 至: ${exported}`
                            : `Exported ${APK_FILENAME} to: ${exported}`
                    );
                }
            }
            return;
        }

        throw new Error(errMsg);
    }

    /**
     * 更新指定设备（或任意已连接 PE 设备）上的旧版连接器 APK：
     * - 当目标 PE 设备处于连接中时，弹出 VS Code 通知询问「直接推送给手机端」或「导出 APK」实现快捷更新；
     * - 当设备未在线时，优先尝试匹配的 USB/ADB 更新，否则引导导出新版 APK 文件。
     */
    public async updateOrExportConnectorForDevice(deviceId?: string): Promise<void> {
        const APK_FILENAME = BUNDLED_NETHERLINK_APK_NAME;
        const apkPath = this.resolveApkPath();
        if (!fs.existsSync(apkPath)) {
            throw new Error(this.isZh ? `未找到内置 APK: ${apkPath}` : `Bundled APK not found: ${apkPath}`);
        }

        let connectedPe = resolveConnectedPeConnectorTarget(this.devices, deviceId, this.selectedDeviceId);
        if (!connectedPe) {
            await this.refreshStatus(false).catch(() => undefined);
            connectedPe = resolveConnectedPeConnectorTarget(this.devices, deviceId, this.selectedDeviceId);
        }

        if (connectedPe) {
            const pushBtn = this.isZh ? '直接推送给手机端' : 'Push to Phone';
            const exportBtn = this.isZh ? '导出 APK' : 'Export APK';
            const picked = await vscode.window.showInformationMessage(
                this.isZh
                    ? `PE 设备「${connectedPe.name}」已连接，请选择连接器 (${APK_FILENAME}) 更新方式：`
                    : `PE device "${connectedPe.name}" is connected. Choose how to update the connector (${APK_FILENAME}):`,
                pushBtn,
                exportBtn
            );
            if (!picked) {
                return;
            }
            if (picked === pushBtn) {
                await this.pushConnectorApkToConnectedDevice(connectedPe, apkPath);
                return;
            }
            const exported = await this.exportApk();
            if (exported) {
                vscode.window.showInformationMessage(
                    this.isZh
                        ? `已导出新版连接器 ${APK_FILENAME} 至: ${exported}`
                        : `Exported ${APK_FILENAME} to: ${exported}`
                );
            }
            return;
        }

        const targetSerial = await this.findOnlineAdbSerialForDevice(deviceId);
        if (targetSerial) {
            await this.installApkViaAdb(targetSerial);
            vscode.window.showInformationMessage(
                this.isZh
                    ? `已通过 USB/ADB 将连接器更新至新版 ${APK_FILENAME}`
                    : `Updated mobile connector via ADB to ${APK_FILENAME}`
            );
            return;
        }

        const exported = await this.exportApk();
        if (exported) {
            vscode.window.showInformationMessage(
                this.isZh
                    ? `已导出新版连接器 ${APK_FILENAME}，请发送到手机安装（安装后建议卸载旧版 NetherLink MCDK）。`
                    : `Exported ${APK_FILENAME}. Install it on your phone to upgrade.`
            );
        }
    }

    private async wakeConnectorWithoutInterruptingGame(adbPath: string, serial: string): Promise<void> {
        const isEmu = Boolean(this.builtinEmulator && serial === this.builtinEmulator.serial);
        const dumpOut = await this.execBinary(
            adbPath,
            ['-s', serial, 'shell', 'dumpsys', 'package', NETHERLINK_ANDROID_PACKAGE],
            5000
        ).catch(() => null);
        const installedVer = dumpOut ? parseDumpsysPackageVersionCode(dumpOut.stdout) : null;

        if (installedVer === null || installedVer >= BUNDLED_NETHERLINK_VERSION_CODE) {
            const shellParts = [
                ...(isEmu ? [`wm dismiss-keyguard 2>/dev/null || true`] : []),
                `appops set ${NETHERLINK_ANDROID_PACKAGE} SYSTEM_ALERT_WINDOW allow`,
                `pm grant ${NETHERLINK_ANDROID_PACKAGE} android.permission.POST_NOTIFICATIONS 2>/dev/null || true`,
                `appops set ${NETHERLINK_ANDROID_PACKAGE} RUN_ANY_IN_BACKGROUND allow`,
                `dumpsys deviceidle whitelist +${NETHERLINK_ANDROID_PACKAGE}`,
                `cmd deviceidle tempwhitelist -d 60000 ${NETHERLINK_ANDROID_PACKAGE}`,
                `am broadcast -a ${NETHERLINK_ADB_WAKE_ACTION} -n ${NETHERLINK_ADB_CONTROL_RECEIVER_COMPONENT} --include-stopped-packages`,
            ];
            const bcRes = await this.execBinary(
                adbPath,
                ['-s', serial, 'shell', shellParts.join('; ')],
                8000
            ).catch(() => null);
            if (bcRes && bcRes.exitCode === 0) {
                return;
            }
        }

        // 旧版 APK (< versionCode 21) 兼容保底
        const mcPidOut = await this.execBinary(
            adbPath,
            ['-s', serial, 'shell', 'pidof', 'com.netease.mctest'],
            4000
        ).catch(() => null);
        const mcRunning = Boolean(mcPidOut && mcPidOut.exitCode === 0 && mcPidOut.stdout.trim());
        const args = mcRunning
            ? [
                  '-s',
                  serial,
                  'shell',
                  'am',
                  'start',
                  '-n',
                  NETHERLINK_LAUNCHER_COMPONENT,
                  '--ez',
                  'background_finish',
                  'true',
              ]
            : ['-s', serial, 'shell', 'am', 'start', '-n', NETHERLINK_LAUNCHER_COMPONENT];
        await this.execBinary(adbPath, args, 8000).catch(() => undefined);
    }

    public async installApkViaAdb(targetSerialOverride?: string): Promise<string> {
        const { msg, installedSerials } = await this.runExclusive('install-apk', async () => {
            const apkPath = this.resolveApkPath();
            if (!fs.existsSync(apkPath)) {
                throw new Error(this.isZh ? `未找到内置 APK: ${apkPath}` : `Bundled APK not found: ${apkPath}`);
            }
            const adbPath = this.findAdbExecutable();
            if (!adbPath) {
                throw new Error(
                    this.isZh
                        ? '未检测到 adb.exe，请先点击“导出连接器 APK 文件”手动传到手机或拖入模拟器安装，或配置 ANDROID_HOME / NLK_ADB'
                        : 'adb.exe not found. Use "Export Connector APK" to install manually, or set ANDROID_HOME / NLK_ADB.'
                );
            }
            const devicesOut = await this.execBinary(adbPath, ['devices'], 15_000);
            const allOnlineSerials = devicesOut.stdout
                .split(/\r?\n/)
                .map(l => l.trim())
                .filter(l => l && !l.startsWith('List of devices') && !l.startsWith('*'))
                .map(l => l.split(/\s+/))
                .filter(parts => parts.length >= 2 && parts[1] === 'device')
                .map(parts => parts[0]);

            const onlineSerials = targetSerialOverride
                ? allOnlineSerials.filter(s => s === targetSerialOverride)
                : allOnlineSerials;

            if (onlineSerials.length === 0) {
                throw new Error(
                    this.isZh
                        ? '未检测到已连接 USB 调试的目标安卓设备或运行中的安卓模拟器'
                        : 'Target Android device or running emulator was not found via adb devices'
                );
            }

            for (const serial of onlineSerials) {
                const installRes = await this.execBinary(adbPath, ['-s', serial, 'install', '-r', apkPath], 90_000);
                if (installRes.exitCode !== 0) {
                    const combinedErr = `${installRes.stderr || ''}\n${installRes.stdout || ''}`.trim();
                    if (isApkSignatureConflictError(combinedErr)) {
                        const replaceAction = this.isZh ? '卸载旧版并安装' : 'Uninstall & Reinstall';
                        const promptMsg = this.isZh
                            ? `检测到设备 (${serial}) 已安装不同签名的连接器，因 Android 签名机制限制无法直接覆盖安装（versionCode=${BUNDLED_NETHERLINK_VERSION_CODE}）。是否自动卸载旧版并安装当前连接器？`
                            : `Device (${serial}) already has a connector signed with a different certificate. Uninstall existing app and install the bundled connector APK?`;
                        const picked = await vscode.window.showWarningMessage(promptMsg, { modal: true }, replaceAction);
                        if (picked !== replaceAction) {
                            throw new Error(
                                this.isZh
                                    ? `已取消覆盖安装（设备 ${serial} 存在不同签名的连接器）`
                                    : `Installation cancelled due to signature conflict on ${serial}`
                            );
                        }
                        await this.execBinary(adbPath, ['-s', serial, 'uninstall', NETHERLINK_ANDROID_PACKAGE], 30_000);
                        const retryRes = await this.execBinary(adbPath, ['-s', serial, 'install', apkPath], 90_000);
                        if (retryRes.exitCode !== 0) {
                            throw new Error(`adb reinstall (${serial}) failed: ${retryRes.stderr || retryRes.stdout}`);
                        }
                    } else {
                        throw new Error(`adb install (${serial}) failed: ${combinedErr}`);
                    }
                }
                // 自动清理同端口 (47120) 旧版 v0.2.x 定制包 dev.netherlink.mcdk，防止新旧两个 agent 抢占同一台守护进程（不影响官方原版 dev.netherlink）
                await this.execBinary(
                    adbPath,
                    ['-s', serial, 'uninstall', LEGACY_MCDK_ANDROID_PACKAGE],
                    15_000
                ).catch(() => undefined);
                // 唤醒新版连接器重新握手连入（若 MC 测试版正在运行则后台静默完成，不打断前台游戏）
                await this.wakeConnectorWithoutInterruptingGame(adbPath, serial);
            }
            const summary = this.isZh
                ? `已将 ${APK_FILENAME} 安装到设备: ${onlineSerials.join(', ')}`
                : `Installed ${APK_FILENAME} onto: ${onlineSerials.join(', ')}`;
            this.appendNoticeToLog(summary, 'system', undefined, '[MCDK]');
            return { msg: summary, installedSerials: onlineSerials };
        });

        for (const serial of installedSerials) {
            this.autoPairCooldownBySerial.delete(serial);
        }
        await new Promise(resolve => setTimeout(resolve, 1200));
        await this.refreshStatus(false);
        await this.reconcileInstalledAdbConnectors(true);
        return msg;
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.stopUsbPairWatcher();
        if (this.statusPollTimer) {
            clearInterval(this.statusPollTimer);
            this.statusPollTimer = undefined;
            this.currentStatusPollIntervalMs = 0;
        }
        if (this.logPollTimer) {
            clearInterval(this.logPollTimer);
            this.logPollTimer = undefined;
        }
        if (this.saveSyncDebounceTimer) {
            clearTimeout(this.saveSyncDebounceTimer);
            this.saveSyncDebounceTimer = undefined;
        }
        if (this.waitPairProcess && !this.waitPairProcess.killed) {
            this.waitPairProcess.kill();
            this.waitPairProcess = undefined;
        }
        if (this.usbStatus?.enabled) {
            // 扩展停用退出时自动撤除 USB 隧道
            try {
                const nlkPath = this.resolveNlkPath();
                if (fs.existsSync(nlkPath)) {
                    const child = cp.spawn(nlkPath, ['usb', 'off', '--json'], {
                        detached: true,
                        windowsHide: true,
                        stdio: 'ignore',
                    });
                    child.unref();
                }
            } catch {
                // ignore
            }
        }
        for (const d of this.emulatorDisposables.splice(0)) {
            d.dispose();
        }
        for (const d of this.translatorDisposables.splice(0)) {
            d.dispose();
        }
        this.emuNativeInputTargetId = '';
        this.emuNativeTextInputActive = false;
        void setEmulatorGameInputStateNative(this.context.extensionPath, false, false);
        void shutdownPcMinecraftWindowAudio(this.context.extensionPath);
        this.streamServer.dispose();
        this.daemonControl.dispose();
        this.cancelControl.dispose();
        this.emuInputControl.dispose();
        this.saveWatcherDisposable.dispose();
        this.configWatcherDisposable.dispose();
        this.manualCaptureEmitter.dispose();
        this.stateEmitter.dispose();
    }

    private applyDaemonStatusPayload(data: Record<string, unknown> | undefined): void {
        if (!data || data.running === false) {
            this.daemonRunning = false;
            this.daemonStartedAtMs = 0;
            return;
        }
        this.daemonRunning = true;
        if (typeof data.started_at === 'number') {
            this.daemonStartedAtMs = data.started_at;
        }
        if (typeof data.listen === 'string') {
            this.listenEndpoint = data.listen;
        }
        if (Array.isArray(data.devices)) {
            const sysApi = this.builtinEmulator?.getSnapshot().components.systemImageApi;
            const androidVer =
                sysApi === 34 ? 14 : sysApi === 33 ? 13 : sysApi === 32 || sysApi === 31 ? 12 : sysApi === 30 ? 11 : 15;
            const emuDisplayName = `Android ${androidVer}`;
            this.rawDeviceNamesById.clear();
            const mappedDevices = (data.devices as NlkDeviceSummary[]).map(dev => {
                const rawName = dev.name || '';
                this.rawDeviceNamesById.set(dev.id, rawName);
                const mappedSerial = this.deviceAdbSerials[dev.id] || '';
                const isRemotePc = isRemoteWindowsPcDevice(dev);
                const isApkTranslator = !isRemotePc && isApkTranslatorDevice(dev);
                const isBuiltinSdk = !isRemotePc && !isApkTranslator && isManagedBuiltinSdkEmulatorName(rawName, dev.platform);
                const isEmulator =
                    !isRemotePc &&
                    !isApkTranslator &&
                    (isBuiltinSdk ||
                        /\b(?:emulator|generic_x86|android sdk built for|vbox86p)\b/i.test(rawName) ||
                        /^(?:emulator-\d+|127\.0\.0\.1:\d+|localhost:\d+)$/i.test(mappedSerial));
                const agentOutdated = Boolean(
                    !isRemotePc &&
                        !isApkTranslator &&
                        dev.online &&
                        isConnectorAgentOutdated(
                            dev.agent_version,
                            BUNDLED_NETHERLINK_MIN_AGENT_VERSION,
                            dev.agent_version_code
                        )
                );
                const route = dev.online
                    ? isApkTranslator
                        ? 'lan'
                        : classifyNlkDeviceRoute(dev.route, dev.remote, isEmulator)
                    : dev.route;
                return {
                    ...dev,
                    route,
                    name: isBuiltinSdk
                        ? emuDisplayName
                        : isApkTranslator && (!rawName || rawName === 'APK 动态转译器')
                          ? 'APK Translator'
                          : rawName,
                    isRemotePc,
                    isApkTranslator,
                    isEmulator,
                    agentOutdated,
                };
            });
            const activeMappedIds = new Set(mappedDevices.map(d => d.id));
            const prunedSerials = pruneStaleDeviceAdbSerials(this.deviceAdbSerials, activeMappedIds);
            if (prunedSerials.changed) {
                this.deviceAdbSerials = prunedSerials.serials;
                void this.persistDeviceAdbSerials();
            }
            const emuDedup = deduplicateManagedBuiltinEmulatorDevices(
                mappedDevices,
                this.rawDeviceNamesById,
                this.selectedDeviceId
            );
            if (emuDedup.duplicateIdsToRemove.length > 0) {
                if (
                    emuDedup.keptEmulatorId &&
                    emuDedup.duplicateIdsToRemove.includes(this.selectedDeviceId)
                ) {
                    this.selectedDeviceId = emuDedup.keptEmulatorId;
                    void this.context.workspaceState.update(SELECTED_DEVICE_KEY, this.selectedDeviceId);
                }
                for (const staleId of emuDedup.duplicateIdsToRemove) {
                    void this.pruneDuplicateBuiltinEmulatorRecord(staleId);
                }
            }
            this.devices = applyDeviceOrder(emuDedup.devices, this.deviceOrder);
            for (const dev of this.devices) {
                if (dev.online && dev.agentOutdated && !this.notifiedOutdatedDeviceIds.has(dev.id)) {
                    this.notifiedOutdatedDeviceIds.add(dev.id);
                    const verTag = dev.agent_version ? `v${dev.agent_version.replace(/^v/i, '')}` : '旧版';
                    const actionLabel = this.isZh ? '更新连接器' : 'Update Connector';
                    void vscode.window
                        .showWarningMessage(
                            this.isZh
                                ? `[MCDevBench] 检测到设备“${dev.name}”正在运行旧版连接器 (${verTag})，请更新至新版 MCDevBench v${BUNDLED_NETHERLINK_MIN_AGENT_VERSION} 连接器。`
                                : `[MCDevBench] Device "${dev.name}" is running an older connector (${verTag}). Please update to MCDevBench v${BUNDLED_NETHERLINK_MIN_AGENT_VERSION}.`,
                            actionLabel
                        )
                        .then(picked => {
                            if (picked === actionLabel) {
                                void this.updateOrExportConnectorForDevice(dev.id).catch(err => {
                                    vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
                                });
                            }
                        });
                }
            }
        }
        const hub = data.hub as Record<string, unknown> | undefined;
        const pairing = hub?.pairing as Record<string, unknown> | undefined;
        if (this.pairingOffer) {
            const daemonPairingOpen = typeof pairing?.open === 'boolean' ? pairing.open : undefined;
            const completion = resolvePairingCompletion({
                daemonPairingOpen,
                devices: this.devices,
                baselineOnlineIds: this.pairingBaselineOnlineIds,
            });
            if (completion.newlyOnlineDevice) {
                this.selectedDeviceId = completion.newlyOnlineDevice.id;
                void this.context.workspaceState.update(
                    SELECTED_DEVICE_KEY,
                    completion.newlyOnlineDevice.id
                );
            }
            if (completion.shouldDismiss) {
                this.stopUsbPairWatcher();
                this.pairingOffer = null;
                this.pairingBaselineOnlineIds.clear();
                this.usbPairingActive = false;
            } else {
                this.pairingOffer = this.enrichPairingOffer(this.pairingOffer, true);
            }
        }
    }

    private isRunningDaemonOutdated(nlkPath: string, liveInfo?: NlkDaemonInfo | null): boolean {
        const info = liveInfo === undefined ? readNlkDaemonInfo() : liveInfo;
        const startedAtMs = info?.startedAt ?? this.daemonStartedAtMs;
        if (!info && (!this.daemonRunning || startedAtMs <= 0)) {
            return false;
        }
        let binaryMtimeMs = 0;
        try {
            binaryMtimeMs = fs.statSync(nlkPath).mtimeMs;
        } catch {
            binaryMtimeMs = 0;
        }
        return isNlkDaemonOutdated({
            runningVersion: info?.version,
            expectedVersion: getCurrentExtensionVersion(),
            daemonStartedAtMs: startedAtMs,
            binaryMtimeMs,
        });
    }

    private isLocalPidAlive(pid: number): boolean {
        if (!Number.isInteger(pid) || pid <= 0) {
            return false;
        }
        try {
            process.kill(pid, 0);
            return true;
        } catch (err: any) {
            return Boolean(err && err.code === 'EPERM');
        }
    }

    /**
     * 停止旧版或过期的常驻主 daemon，并等待旧状态文件清理释放 47120 端口；若文件对应 PID 已退出则直接清理僵死状态文件。
     */
    private async stopRunningDaemonForUpgrade(): Promise<void> {
        await this.runNlk(['daemon', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
        this.daemonRunning = false;
        this.daemonStartedAtMs = 0;
        this.cachedVersion = undefined;
        this.persistentDaemonProcess = undefined;
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
            const info = readNlkDaemonInfo();
            if (!info) {
                break;
            }
            if (info.pid > 0 && !this.isLocalPidAlive(info.pid)) {
                try {
                    fs.rmSync(path.join(resolveNlkHomeDir(), 'daemon.json'), { force: true });
                } catch {
                    // ignore
                }
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    /**
     * 拉起新版常驻主 daemon 并轮询等待控制端口就绪，随后同步最新运行状态。
     */
    private async startAndWaitForDaemonReady(): Promise<void> {
        this.ensurePersistentDaemonIfNeeded();
        const deadline = Date.now() + 3500;
        while (Date.now() < deadline && !readNlkDaemonInfo()) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        const statusRes = await this.runNlk<Record<string, unknown>>(['daemon', 'status'], { timeoutMs: 6000 }).catch(
            () => null
        );
        if (statusRes?.envelope?.data) {
            this.applyDaemonStatusPayload(statusRes.envelope.data);
        }
    }

    private async persistUsbPairedDeviceIds(): Promise<void> {
        await this.context.workspaceState.update(USB_PAIRED_DEVICES_KEY, [...this.usbPairedDeviceIds]);
    }

    private async syncObservedUsbDevices(): Promise<void> {
        let changed = false;
        for (const dev of this.devices) {
            if (dev.online && (dev.route === 'usb' || dev.isEmulator)) {
                if (!this.usbPairedDeviceIds.has(dev.id)) {
                    this.usbPairedDeviceIds.add(dev.id);
                    changed = true;
                }
            } else if (
                dev.online &&
                !dev.isEmulator &&
                (dev.route === 'lan' || dev.route === 'remote') &&
                !this.usbPairingActive
            ) {
                // 非模拟器设备已改走局域网连接且未在进行 USB 配对：释放 USB 绑定标记以便自动关闭闲置隧道
                if (this.usbPairedDeviceIds.delete(dev.id)) {
                    changed = true;
                }
            }
        }
        if (changed) {
            await this.persistUsbPairedDeviceIds();
        }
    }

    private shouldKeepUsbTunnelActive(): boolean {
        if (this.usbPairingActive && this.pairingOffer?.open) {
            return true;
        }
        if (this.inFlightAutoBootSessions.size > 0 || this.pendingLaunchSessions.size > 0) {
            return true;
        }
        // 只要受管安卓模拟器处于启动或运行状态（或存在在线模拟器设备），必须始终维持 adb reverse 隧道开启，
        // 防止侧边栏折叠或单局游戏退出时触发 nlk usb off 撤掉隧道导致模拟器频繁闪断掉线
        const emuVmState = this.builtinEmulator?.getSnapshot().vmState;
        if (emuVmState === 'running' || emuVmState === 'starting') {
            return true;
        }
        if (this.devices.some(d => d.online && d.isEmulator)) {
            return true;
        }
        const hasLiveGameOnUsb = this.devices.some(
            d => (d.route === 'usb' || this.usbPairedDeviceIds.has(d.id)) && d.online && isNlkGamePhaseLive(d.game?.phase)
        );
        if (hasLiveGameOnUsb) {
            return true;
        }
        if (this.activePollSources.size === 0) {
            return false;
        }
        return this.devices.some(d => d.route === 'usb' || this.usbPairedDeviceIds.has(d.id));
    }

    private async reconcileUsbAutoTunnel(): Promise<void> {
        if (this.disposed || this.usbReconcileInFlight || this.busyAction) {
            return;
        }
        const shouldBeActive = this.shouldKeepUsbTunnelActive();
        const currentlyEnabled = Boolean(this.usbStatus?.enabled);

        if (shouldBeActive && !currentlyEnabled) {
            if (!this.findAdbExecutable()) {
                return;
            }
            this.usbReconcileInFlight = true;
            try {
                this.ensurePersistentDaemonIfNeeded();
                const res = await this.runNlk<NlkUsbStatus>(['usb', 'on'], { timeoutMs: 12_000 });
                if (res.envelope?.ok && res.envelope.data) {
                    this.usbStatus = res.envelope.data;
                    this.emitState();
                }
            } catch {
                // ignore
            } finally {
                this.usbReconcileInFlight = false;
            }
        } else if (!shouldBeActive && currentlyEnabled && this.daemonRunning) {
            this.usbReconcileInFlight = true;
            try {
                const res = await this.runNlk<NlkUsbStatus>(['usb', 'off'], { timeoutMs: 10_000 });
                if (res.envelope?.ok && res.envelope.data) {
                    this.usbStatus = res.envelope.data;
                    this.emitState();
                }
            } catch {
                // ignore
            } finally {
                this.usbReconcileInFlight = false;
            }
        }
    }

    private reconcileTimers(): void {
        const hasLiveAndroidGame = !this.disposed && this.devices.some(
            d => d.online && isNlkGamePhaseLive(d.game?.phase)
        );
        const hasActiveSessionLifecycle =
            !this.disposed &&
            (this.activeExternalSessions.size > 0 ||
                this.pendingLaunchSessions.size > 0 ||
                this.inFlightAutoBootSessions.size > 0 ||
                hasLiveAndroidGame);
        const shouldPollStatus =
            !this.disposed && (this.activePollSources.size > 0 || hasActiveSessionLifecycle);
        const desiredPollMs = hasActiveSessionLifecycle
            ? ACTIVE_GAME_STATUS_POLL_INTERVAL_MS
            : STATUS_POLL_INTERVAL_MS;

        if (shouldPollStatus) {
            if (!this.statusPollTimer || this.currentStatusPollIntervalMs !== desiredPollMs) {
                if (this.statusPollTimer) {
                    clearInterval(this.statusPollTimer);
                }
                this.currentStatusPollIntervalMs = desiredPollMs;
                this.statusPollTimer = setInterval(() => {
                    void this.refreshStatus(false);
                }, desiredPollMs);
                this.statusPollTimer.unref?.();
            }
        } else if (this.statusPollTimer) {
            clearInterval(this.statusPollTimer);
            this.statusPollTimer = undefined;
            this.currentStatusPollIntervalMs = 0;
        }

        if (hasLiveAndroidGame && !this.logPollTimer) {
            this.logPollTimer = setInterval(() => {
                void this.pollActiveDeviceLogs();
            }, LOG_POLL_INTERVAL_MS);
            this.logPollTimer.unref?.();
        } else if (!hasLiveAndroidGame && this.logPollTimer) {
            clearInterval(this.logPollTimer);
            this.logPollTimer = undefined;
        }
    }

    private reconcileExternalLogSessions(): void {
        if (!this.processManager) {
            return;
        }
        const modBaseName = vscode.workspace.workspaceFolders?.[0]?.name || 'Minecraft';
        const seenLiveIds = new Set<string>();
        const emuWindowShown = this.builtinEmulator?.getSnapshot().windowVisible === true;
        const translatorWindowShown = this.apkTranslator?.getSnapshot().windowVisible === true;
        for (const device of this.devices) {
            const sessionId = `netherlink-${device.id}`;
            if (device.online && device.game?.phase === 'in_world') {
                const launchBase = this.pendingLaunchBaselineByDevice.get(device.id);
                const isStalePreFreshWorld = Boolean(
                    launchBase &&
                        launchBase.fresh &&
                        launchBase.previousPhase === 'in_world' &&
                        launchBase.previousSession &&
                        device.game?.session === launchBase.previousSession
                );
                if (!isStalePreFreshWorld) {
                    this.enteredWorldDeviceIds.add(device.id);
                }
            }

            // 用户在游戏内点击「保存并退出」离开存档（非首次进档加载、非存档/附加包重载期间从 in_world 退回 loading）：
            // 立即标记会话退出以秒关右侧标签页（绝不回退显示“正在加载”卡片），并后台结束残余主界面空壳游戏进程
            const reloadGraceUntil = this.reloadingWorldUntilByDevice.get(device.id) ?? 0;
            if (reloadGraceUntil > 0 && Date.now() >= reloadGraceUntil) {
                this.reloadingWorldUntilByDevice.delete(device.id);
            }
            const inReloadGrace = reloadGraceUntil > Date.now();
            const leftWorldInGame =
                !inReloadGrace &&
                hasCrossPlatformGameLeftWorld({
                    deviceOnline: Boolean(device.online),
                    gamePhase: device.game?.phase,
                    bootStage: device.game?.boot_stage,
                    worldEpoch: device.game?.world_epoch,
                    enteredWorldObserved: this.enteredWorldDeviceIds.has(device.id),
                    pendingLaunch: this.pendingLaunchSessions.has(sessionId),
                    busyOperation: this.busyByDevice.get(device.id) ?? null,
                    stopping: this.stoppingDeviceIds.has(device.id),
                });

            if (leftWorldInGame) {
                this.enteredWorldDeviceIds.delete(device.id);
                this.pendingLaunchBaselineByDevice.delete(device.id);
                const hadInFlightLaunch =
                    this.pendingLaunchSessions.delete(sessionId) ||
                    this.busyByDevice.get(device.id) === 'launch';
                if (hadInFlightLaunch) {
                    this.userExitedWorldDeviceIds.add(device.id);
                }
                this.clearSessionLaunchProgress(sessionId);
                if (this.activeExternalSessions.has(sessionId)) {
                    this.activeExternalSessions.delete(sessionId);
                    this.sessionLabelsByDevice.delete(device.id);
                    this.logCursors.delete(device.id);
                    this.cachedRotations.delete(device.id);
                    this.processManager.markExternalSessionExited(sessionId, 0);
                }
                void this.stopGame(device.id).catch(() => undefined);
                continue;
            }

            if (
                device.online &&
                !this.stoppingDeviceIds.has(device.id) &&
                isNlkGamePhaseLive(device.game?.phase)
            ) {
                const wasActiveSession = this.activeExternalSessions.has(sessionId);
                this.offlineSessionSinceByDevice.delete(device.id);
                seenLiveIds.add(sessionId);
                this.activeExternalSessions.add(sessionId);
                let assignedLabel = this.sessionLabelsByDevice.get(device.id);
                if (!assignedLabel) {
                    assignedLabel = this.processManager.allocateIndexedLabel(modBaseName);
                    this.sessionLabelsByDevice.set(device.id, assignedLabel);
                }
                const isManagedEmu = this.isManagedBuiltinEmulatorDevice(device.id);
                if (isManagedEmu && !wasActiveSession) {
                    // 游戏启动即刻将模拟器旋至正立横屏 16:9（独立桌面窗口与后续进入世界无缝内嵌均直接横屏展示）
                    void this.builtinEmulator?.ensureGameLandscapeWindow(true);
                }
                const isManagedTrans = Boolean(device.isApkTranslator);
                const embedPref = this.isEmbedViewportByDefault();
                const dockedByDefault = isManagedEmu
                    ? !emuWindowShown
                    : isManagedTrans
                      ? !translatorWindowShown
                      : embedPref;
                this.processManager.ensureExternalSession(
                    sessionId,
                    assignedLabel,
                    () => {
                        void this.stopGame(device.id).catch(err => {
                            vscode.window.showErrorMessage(String(err instanceof Error ? err.message : err));
                        });
                    },
                    {
                        platform: device.isApkTranslator
                            ? 'apk_translator'
                            : device.isRemotePc
                              ? 'remote_pc'
                              : device.isEmulator
                                ? 'emulator'
                                : 'phone',
                        dockedByDefault,
                    }
                );
            } else if (this.pendingLaunchSessions.has(sessionId)) {
                this.offlineSessionSinceByDevice.delete(device.id);
                seenLiveIds.add(sessionId);
            } else if (this.activeExternalSessions.has(sessionId)) {
                // 若设备本身并非在线回报游戏已退出，而是发生了短暂链路闪断（如 ADB 隧道瞬时重连），
                // 且对应模拟器/转译器宿主进程并未停止，给予 12 秒重连宽限期，防止瞬时闪断导致游戏视口标签页无故闪退关闭
                const isManagedEmu = this.isManagedBuiltinEmulatorDevice(device.id);
                const hostStillAlive = isManagedEmu
                    ? this.builtinEmulator?.getSnapshot().vmState === 'running'
                    : device.isApkTranslator
                      ? this.apkTranslator?.getSnapshot().daemonRunning === true
                      : true;
                const canHoldOfflineGrace =
                    !device.online && !this.stoppingDeviceIds.has(device.id) && hostStillAlive;
                if (canHoldOfflineGrace) {
                    const now = Date.now();
                    const since = this.offlineSessionSinceByDevice.get(device.id) ?? now;
                    if (!this.offlineSessionSinceByDevice.has(device.id)) {
                        this.offlineSessionSinceByDevice.set(device.id, since);
                        if (!device.isRemotePc && !device.isApkTranslator && !this.autoPairScanInFlight) {
                            void this.reconcileInstalledAdbConnectors(true).catch(() => undefined);
                        }
                    }
                    if (now - since < 12_000) {
                        seenLiveIds.add(sessionId);
                        continue;
                    }
                }
                this.offlineSessionSinceByDevice.delete(device.id);
                this.enteredWorldDeviceIds.delete(device.id);
                this.activeExternalSessions.delete(sessionId);
                this.sessionLabelsByDevice.delete(device.id);
                this.logCursors.delete(device.id);
                this.cachedRotations.delete(device.id);
                this.clearSessionLaunchProgress(sessionId);
                this.processManager.markExternalSessionExited(sessionId, 0);
            }
        }

        for (const oldId of [...this.activeExternalSessions]) {
            if (!seenLiveIds.has(oldId) && !this.pendingLaunchSessions.has(oldId)) {
                this.activeExternalSessions.delete(oldId);
                const devId = oldId.startsWith('netherlink-') ? oldId.slice('netherlink-'.length) : '';
                if (devId) {
                    this.enteredWorldDeviceIds.delete(devId);
                    this.sessionLabelsByDevice.delete(devId);
                }
                this.clearSessionLaunchProgress(oldId);
                this.processManager.markExternalSessionExited(oldId, 0);
            }
        }

        this.syncEmulatorNativeInputBridge();
    }

    /**
     * 同步本机安卓模拟器在游戏运行期（in_world）的原生无输入法弹窗键盘与中文输入桥：
     * - 非编辑态拦截模拟器前台游戏键直发连接器，杜绝 Windows 中文输入法弹窗与 QEMU 0.02ms 脉冲吞移动；
     * - 编辑态（聊天框/指令框/告示牌）切换至透明 IME 桥窗口支持中文输入法组词与剪贴板粘贴。
     */
    private syncEmulatorNativeInputBridge(): void {
        if (
            this.disposed ||
            process.platform !== 'win32' ||
            process.arch !== 'x64' ||
            isRemoteNameActive(vscode.env.remoteName)
        ) {
            return;
        }
        const liveEmuDev = this.devices.find(
            d =>
                d.online &&
                d.game?.phase === 'in_world' &&
                this.isManagedBuiltinEmulatorDevice(d.id)
        );
        const nextDeviceId = liveEmuDev?.id || '';
        if (!nextDeviceId) {
            if (this.emuNativeInputTargetId) {
                this.emuNativeInputTargetId = '';
                this.emuNativeTextInputActive = false;
                void setEmulatorGameInputStateNative(this.context.extensionPath, false, false);
            }
            return;
        }

        if (this.emuNativeInputTargetId !== nextDeviceId) {
            this.emuNativeInputTargetId = nextDeviceId;
            this.emuNativeTextInputActive = false;
            void setEmulatorGameInputStateNative(this.context.extensionPath, true, false);
        }

        if (!this.emuNativeInputLoopRunning) {
            void this.runEmulatorNativeInputPumpLoop();
        }
    }

    private tryTriggerEmulatorNativeHotReloadShortcut(
        deviceId: string,
        evt: EmulatorNativeInputEvent
    ): boolean {
        if (
            evt.action !== 'down' ||
            evt.ctrl ||
            evt.alt ||
            typeof evt.vk !== 'number' ||
            evt.vk <= 0
        ) {
            return false;
        }
        const keyCodeStr = String(evt.vk);
        const kb = getGlobalSettings().debugKeybindings;
        const crossKey = typeof kb.reload_cross_platform_key === 'string' ? kb.reload_cross_platform_key : '';
        const pyKey = typeof kb.reload_key === 'string' ? kb.reload_key : '';
        const worldKey = typeof kb.reload_world_key === 'string' ? kb.reload_world_key : '';
        const addonKey = typeof kb.reload_addon_key === 'string' ? kb.reload_addon_key : '';
        const shaderKey = typeof kb.reload_shaders_key === 'string' ? kb.reload_shaders_key : '';

        if (crossKey && keyCodeStr === crossKey) {
            void this.syncMods('auto', deviceId).catch(() => undefined);
            return true;
        }
        if (pyKey && keyCodeStr === pyKey) {
            void this.syncMods('python', deviceId).catch(() => undefined);
            return true;
        }
        if ((addonKey && keyCodeStr === addonKey) || (shaderKey && keyCodeStr === shaderKey)) {
            void this.syncMods('addons', deviceId).catch(() => undefined);
            return true;
        }
        if (worldKey && keyCodeStr === worldKey) {
            void this.reloadGame('world', deviceId).catch(() => undefined);
            return true;
        }
        return false;
    }

    private applyEmulatorTextInputFlag(nextTextInput: boolean): void {
        if (!this.emuNativeInputTargetId || this.disposed) {
            return;
        }
        if (this.emuNativeTextInputActive !== nextTextInput) {
            this.emuNativeTextInputActive = nextTextInput;
            void setEmulatorGameInputStateNative(
                this.context.extensionPath,
                true,
                nextTextInput
            );
        }
    }

    private async dispatchEmulatorGameControlRpc(
        deviceId: string,
        controlParams: Record<string, unknown>
    ): Promise<void> {
        if (!deviceId || this.disposed) {
            return;
        }
        try {
            const reply = await this.emuInputControl.call<Record<string, unknown>>(
                'device.call',
                {
                    device: deviceId,
                    method: 'game.stream.control',
                    params: controlParams,
                    timeout_ms: 1500,
                },
                1800
            );
            if (reply.ok && reply.result && typeof reply.result.text_input === 'boolean') {
                this.applyEmulatorTextInputFlag(reply.result.text_input);
            }
        } catch {
            // 瞬态断连或会话退出时静默忽略
        }
    }

    private async runEmulatorNativeInputPumpLoop(): Promise<void> {
        if (this.emuNativeInputLoopRunning) {
            return;
        }
        this.emuNativeInputLoopRunning = true;
        let lastIdleStatePollAt = 0;

        try {
            while (!this.disposed && this.emuNativeInputTargetId) {
                const targetId = this.emuNativeInputTargetId;
                const events = await waitEmulatorInputEventsNative(
                    this.context.extensionPath,
                    220
                );
                if (this.disposed || !this.emuNativeInputTargetId) {
                    break;
                }

                let needDelayedStateVerify = false;
                if (events.length > 0) {
                    for (const evt of events) {
                        if (evt.kind === 'sync_state') {
                            // 鼠标点击可能触发打开或收起聊天框，稍作延迟以待游戏 UI 线程完成 showKeyboard/hideKeyboard
                            needDelayedStateVerify = true;
                            continue;
                        }
                        if (evt.kind === 'text' && typeof evt.text === 'string' && evt.text.length > 0) {
                            await this.dispatchEmulatorGameControlRpc(targetId, {
                                op: 'text',
                                text: evt.text,
                            });
                            continue;
                        }
                        if (evt.kind === 'key') {
                            if (
                                !this.emuNativeTextInputActive &&
                                this.tryTriggerEmulatorNativeHotReloadShortcut(targetId, evt)
                            ) {
                                continue;
                            }
                            if (evt.action === 'release_all') {
                                await this.dispatchEmulatorGameControlRpc(targetId, {
                                    op: 'key',
                                    action: 'release_all',
                                });
                                continue;
                            }
                            if (typeof evt.key === 'string' && evt.key.length > 0) {
                                await this.dispatchEmulatorGameControlRpc(targetId, {
                                    op: 'key',
                                    key: evt.key,
                                    action: evt.action || 'press',
                                    shift: Boolean(evt.shift),
                                    ctrl: Boolean(evt.ctrl),
                                    alt: Boolean(evt.alt),
                                });
                                if (
                                    evt.key === 't' ||
                                    evt.key === 'slash' ||
                                    evt.key === 'enter' ||
                                    evt.key === 'esc'
                                ) {
                                    needDelayedStateVerify = true;
                                }
                            }
                        }
                    }
                }

                const now = Date.now();
                if (needDelayedStateVerify) {
                    lastIdleStatePollAt = now;
                    setTimeout(() => {
                        if (!this.disposed && this.emuNativeInputTargetId === targetId) {
                            void this.dispatchEmulatorGameControlRpc(targetId, {
                                op: 'input_state',
                            });
                        }
                    }, 160);
                } else if (now - lastIdleStatePollAt >= 450) {
                    lastIdleStatePollAt = now;
                    await this.dispatchEmulatorGameControlRpc(targetId, {
                        op: 'input_state',
                    });
                }
            }
        } finally {
            this.emuNativeInputLoopRunning = false;
            if (!this.emuNativeInputTargetId && !this.disposed) {
                void setEmulatorGameInputStateNative(this.context.extensionPath, false, false);
            }
        }
    }

    private appendNoticeToLog(
        message: string,
        level: 'system' | 'warn' | 'error' = 'system',
        deviceIdOverride?: string,
        prefix: '[MCDK] [Game]' | '[MCDK]' | '[HotReload]' = '[MCDK] [Game]'
    ): void {
        if (!this.processManager || !message.trim()) {
            return;
        }
        const targetId = this.resolveEffectiveDeviceId(deviceIdOverride);
        const sessionId = targetId
            ? `netherlink-${targetId}`
            : [...this.activeExternalSessions][0];
        if (!sessionId) {
            return;
        }
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        const formattedPrefix = level === 'error'
            ? `${prefix === '[HotReload]' ? '[HotReload]' : '[MCDK]'} [ERROR]`
            : level === 'warn'
                ? `${prefix === '[HotReload]' ? '[HotReload]' : '[MCDK]'} [WARN]`
                : prefix;
        this.processManager.appendExternalParsedLogs(sessionId, [
            {
                time,
                level,
                text: `${formattedPrefix} ${message}`,
            },
        ]);
    }

    private async pollActiveDeviceLogs(): Promise<void> {
        if (this.disposed || this.logPollInFlight || !this.processManager) {
            return;
        }
        const liveDevices = this.devices.filter(d => d.online && isNlkGamePhaseLive(d.game?.phase));
        if (liveDevices.length === 0) {
            return;
        }
        this.logPollInFlight = true;
        try {
            const logFilter = getGlobalSettings().logFilter;
            const pm = this.processManager;
            await Promise.all(
                liveDevices.map(async device => {
                    const cursor = this.logCursors.get(device.id);
                    const buildArgs = (sinceCursor?: number) => {
                        const a = [
                            'logs',
                            '-d',
                            device.id,
                            '--mode',
                            'inline',
                            '--limit',
                            sinceCursor !== undefined ? '300' : '150',
                        ];
                        if (sinceCursor !== undefined) {
                            a.push('--since', String(sinceCursor));
                        }
                        return a;
                    };

                    let res = await this.runNlk<NlkLogsPayload>(buildArgs(cursor), { timeoutMs: 8000 }).catch(
                        () => null
                    );
                    if (!res?.envelope?.ok || !res.envelope.data) {
                        return;
                    }
                    let payload = res.envelope.data;
                    // 若手机端 :agent 重启过导致日志序号从 1 重新开始，重置游标并重拉一次首屏日志，杜绝游标悬空失聪
                    if (
                        cursor !== undefined &&
                        cursor > 0 &&
                        typeof payload.next === 'number' &&
                        payload.next < cursor
                    ) {
                        this.logCursors.delete(device.id);
                        const retry = await this.runNlk<NlkLogsPayload>(buildArgs(undefined), { timeoutMs: 8000 }).catch(
                            () => null
                        );
                        if (retry?.envelope?.ok && retry.envelope.data) {
                            payload = retry.envelope.data;
                        }
                    }
                    if (typeof payload.next === 'number') {
                        this.logCursors.set(device.id, payload.next);
                    }
                    if (Array.isArray(payload.lines) && payload.lines.length > 0) {
                        const converted = payload.lines.map((item, idx) => convertNlkLogRecord(item, idx + 1));
                        const annotated = annotateBatchWithLogFilter(converted, logFilter);
                        pm.appendExternalParsedLogs(`netherlink-${device.id}`, annotated);
                        if (
                            payload.connected === false ||
                            converted.some(
                                line =>
                                    line.text.includes('游戏连接已断开') ||
                                    line.text.includes('客户端结束进程') ||
                                    line.text.includes('玩家退出客户端')
                            )
                        ) {
                            void this.refreshStatus(false);
                        }
                    } else if (payload.connected === false) {
                        void this.refreshStatus(false);
                    }
                })
            );
        } finally {
            this.logPollInFlight = false;
        }
    }

    private handleDocumentSaved(doc: vscode.TextDocument): void {
        if (!this.autoSyncOnSave || this.disposed) {
            return;
        }
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder || doc.uri.scheme !== 'file') {
            return;
        }
        const rel = path.relative(workspaceFolder.uri.fsPath, doc.uri.fsPath);
        if (rel.startsWith('..') || path.isAbsolute(rel) || rel.startsWith('.mcdev') || rel.startsWith('.git')) {
            return;
        }
        if (!this.devices.some(d => d.online)) {
            return;
        }

        if (this.saveSyncDebounceTimer) {
            clearTimeout(this.saveSyncDebounceTimer);
        }
        this.saveSyncDebounceTimer = setTimeout(() => {
            this.saveSyncDebounceTimer = undefined;
            if (!this.devices.some(d => d.online)) {
                return;
            }
            void this.syncMods('auto').catch(err => {
                const msg = err instanceof Error ? err.message : String(err);
                this.appendNoticeToLog(msg, 'error');
                this.emitState();
            });
        }, 500);
    }

    private resolvePcAgentHomeDir(): string {
        const custom = (process.env.NLK_PC_AGENT_HOME || '').trim();
        if (custom) {
            return custom;
        }
        if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
            return path.join(process.env.LOCALAPPDATA, 'MCDevBench', 'RemotePcAgent');
        }
        return path.join(os.tmpdir(), 'MCDevBench-RemotePcAgent');
    }

    private readLocalPcAgentFiles(): {
        hasDaemonJson: boolean;
        daemonInfo: NlkDaemonInfo | null;
        configured: boolean;
        offlineStatus: RemotePcAgentStatus | null;
    } {
        const home = this.resolvePcAgentHomeDir();
        const daemonJsonPath = path.join(home, 'daemon.json');
        const configJsonPath = path.join(home, 'config.json');
        const hasDaemonJson = fs.existsSync(daemonJsonPath);
        const daemonInfo = hasDaemonJson ? readNlkDaemonInfo(home) : null;
        if (!fs.existsSync(configJsonPath)) {
            return { hasDaemonJson, daemonInfo, configured: false, offlineStatus: null };
        }
        try {
            const cfg = JSON.parse(fs.readFileSync(configJsonPath, 'utf8')) as Record<string, unknown>;
            const eps = Array.isArray(cfg.endpoints)
                ? cfg.endpoints.filter((item): item is string => typeof item === 'string')
                : [];
            const token = typeof cfg.token === 'string' ? cfg.token.trim() : '';
            const configured = eps.length > 0 && token.length > 0;
            const pairedPc =
                cfg.paired_pc && typeof cfg.paired_pc === 'object'
                    ? (cfg.paired_pc as Record<string, unknown>)
                    : null;
            return {
                hasDaemonJson,
                daemonInfo,
                configured,
                offlineStatus: {
                    running: false,
                    configured,
                    deviceId: typeof cfg.device_id === 'string' ? cfg.device_id : '',
                    deviceName: typeof cfg.device_name === 'string' ? cfg.device_name : '',
                    linkState: 'stopped',
                    endpoint: eps[0] ?? null,
                    pairedPcName: pairedPc && typeof pairedPc.name === 'string' ? pairedPc.name : null,
                    rttMs: null,
                    gamePhase: 'none',
                    worldName: null,
                    lastError: null,
                },
            };
        } catch {
            return { hasDaemonJson, daemonInfo, configured: false, offlineStatus: null };
        }
    }

    private ensurePersistentPcAgentIfNeeded(): void {
        if (
            this.remotePcAgentStatus?.running ||
            (this.persistentPcAgentProcess &&
                !this.persistentPcAgentProcess.killed &&
                this.persistentPcAgentProcess.exitCode === null)
        ) {
            return;
        }
        const nlkPath = this.resolveNlkPath();
        if (!fs.existsSync(nlkPath)) {
            return;
        }
        try {
            const child = cp.spawn(nlkPath, ['pc-agent', 'run'], {
                detached: true,
                windowsHide: true,
                stdio: 'ignore',
                env: this.buildNlkEnv(),
            });
            child.once('exit', () => {
                if (this.persistentPcAgentProcess === child) {
                    this.persistentPcAgentProcess = undefined;
                }
            });
            child.once('error', () => {
                if (this.persistentPcAgentProcess === child) {
                    this.persistentPcAgentProcess = undefined;
                }
            });
            child.unref();
            this.persistentPcAgentProcess = child;
        } catch {
            // 后续由 nlk pc-agent CLI 子命令兜底拉起
        }
    }

    public async refreshRemotePcAgentStatus(autoStartIfConfigured = false): Promise<RemotePcAgentStatus | null> {
        const localState = this.readLocalPcAgentFiles();
        if (!localState.hasDaemonJson && !localState.configured) {
            this.remotePcAgentStatus = localState.offlineStatus;
            return this.remotePcAgentStatus;
        }
        let hasDaemonJson = localState.hasDaemonJson;
        // 检测到后台残留的旧版 pc-agent 时，先核实其是否确实在运行；停旧清理后仅在原本运行中或允许自动拉起时启动新版
        if (localState.daemonInfo) {
            const nlkPath = this.resolveNlkPath();
            let binaryMtimeMs = 0;
            try {
                binaryMtimeMs = fs.statSync(nlkPath).mtimeMs;
            } catch {
                binaryMtimeMs = 0;
            }
            if (
                isNlkDaemonOutdated({
                    runningVersion: localState.daemonInfo.version,
                    expectedVersion: getCurrentExtensionVersion(),
                    daemonStartedAtMs: localState.daemonInfo.startedAt,
                    binaryMtimeMs,
                })
            ) {
                const preRes = await this.runNlk<Record<string, unknown>>(['pc-agent', 'status'], {
                    timeoutMs: 3000,
                }).catch(() => null);
                const wasRunning = Boolean(
                    preRes?.envelope?.ok &&
                        preRes.envelope.data &&
                        parseRemotePcAgentStatus(preRes.envelope.data)?.running
                );
                const pcAgentHome = this.resolvePcAgentHomeDir();
                this.remotePcAgentStatus = null;
                this.persistentPcAgentProcess = undefined;
                if (wasRunning) {
                    await this.runNlk(['pc-agent', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
                    const stopDeadline = Date.now() + 2500;
                    while (Date.now() < stopDeadline) {
                        const info = readNlkDaemonInfo(pcAgentHome);
                        if (!info) {
                            break;
                        }
                        if (info.pid > 0 && !this.isLocalPidAlive(info.pid)) {
                            try {
                                fs.rmSync(path.join(pcAgentHome, 'daemon.json'), { force: true });
                            } catch {
                                // ignore
                            }
                            break;
                        }
                        await new Promise(resolve => setTimeout(resolve, 100));
                    }
                } else {
                    // 进程已退出但残留旧版僵死 daemon.json：直接清理避免后续轮询反复空等
                    try {
                        fs.rmSync(path.join(pcAgentHome, 'daemon.json'), { force: true });
                    } catch {
                        // ignore
                    }
                }
                hasDaemonJson = Boolean(readNlkDaemonInfo(pcAgentHome));
                if ((wasRunning || autoStartIfConfigured) && localState.configured) {
                    this.ensurePersistentPcAgentIfNeeded();
                    const startDeadline = Date.now() + 3000;
                    while (Date.now() < startDeadline && !readNlkDaemonInfo(pcAgentHome)) {
                        await new Promise(resolve => setTimeout(resolve, 100));
                    }
                    hasDaemonJson = Boolean(readNlkDaemonInfo(pcAgentHome));
                }
            }
        }
        if (autoStartIfConfigured && localState.configured && !hasDaemonJson) {
            this.ensurePersistentPcAgentIfNeeded();
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        const res = await this.runNlk<Record<string, unknown>>(['pc-agent', 'status'], { timeoutMs: 5000 }).catch(
            () => null
        );
        if (res?.envelope?.ok && res.envelope.data) {
            this.remotePcAgentStatus = this.normalizeIncomingRemotePcStatus(
                parseRemotePcAgentStatus(res.envelope.data)
            );
            if (autoStartIfConfigured && this.remotePcAgentStatus?.configured && !this.remotePcAgentStatus.running) {
                this.ensurePersistentPcAgentIfNeeded();
                await new Promise(resolve => setTimeout(resolve, 350));
                const retry = await this.runNlk<Record<string, unknown>>(['pc-agent', 'status'], {
                    timeoutMs: 5000,
                }).catch(() => null);
                if (retry?.envelope?.ok && retry.envelope.data) {
                    this.remotePcAgentStatus = this.normalizeIncomingRemotePcStatus(
                        parseRemotePcAgentStatus(retry.envelope.data)
                    );
                }
            }
        } else {
            this.remotePcAgentStatus = localState.offlineStatus;
        }
        return this.remotePcAgentStatus;
    }

    /**
     * 将当前 Windows PC 作为远程测试设备配对并接入另一台主开发机的 MCDevBench。
     */
    public async pairAsRemotePc(
        hostOrUri: string,
        code?: string,
        deviceName?: string
    ): Promise<RemotePcAgentStatus | null> {
        const trimmedHost = (hostOrUri || '').trim();
        const trimmedCode = (code || '').trim();
        const trimmedName = (deviceName || '').trim();
        if (!trimmedHost) {
            throw new Error(
                this.isZh
                    ? '请填写主开发机地址（例如 100.64.x.x:47120）或粘贴远程配对链接'
                    : 'Enter the master PC address (e.g. 100.64.x.x:47120) or paste the pairing link'
            );
        }
        if (trimmedName && trimmedName !== this.getEffectiveLocalDeviceName()) {
            await this.setLocalDeviceName(trimmedName);
        }
        const effectiveDeviceName = this.getEffectiveLocalDeviceName();
        return this.runExclusive('pair-remote-pc', async () => {
            this.lastError = undefined;
            this.dismissedRemotePcRawError = null;
            this.ensurePersistentPcAgentIfNeeded();
            await new Promise(resolve => setTimeout(resolve, 200));

            const args = ['pc-agent', 'pair', '--host', trimmedHost, '--timeout', '20'];
            if (trimmedCode) {
                args.push('--code', trimmedCode);
            }
            if (effectiveDeviceName) {
                args.push('--name', effectiveDeviceName);
            }
            const res = await this.runNlk<Record<string, unknown>>(args, { timeoutMs: 28_000 });
            if (!res.envelope?.ok) {
                if (res.envelope?.data) {
                    this.remotePcAgentStatus = this.normalizeIncomingRemotePcStatus(
                        parseRemotePcAgentStatus(res.envelope.data)
                    );
                }
                const rawErrMsg =
                    res.envelope?.error?.message ||
                    res.stderr.trim() ||
                    (this.isZh ? '连接主开发机配对失败' : 'Failed to pair with master PC');
                const errMsg = localizeRemotePcLinkError(rawErrMsg, this.isZh) || rawErrMsg;
                const hint = res.envelope?.error?.hint ? ` (${res.envelope.error.hint})` : '';
                throw new Error(`${errMsg}${hint}`);
            }
            this.remotePcAgentStatus = this.normalizeIncomingRemotePcStatus(
                parseRemotePcAgentStatus(res.envelope.data)
            );
            return this.remotePcAgentStatus;
        });
    }

    /**
     * 立即触发本机远程 PC 受控端重连主开发机。
     */
    public async reconnectRemotePc(): Promise<void> {
        await this.runExclusive('reconnect-remote-pc', async () => {
            this.lastError = undefined;
            this.dismissedRemotePcRawError = null;
            this.ensurePersistentPcAgentIfNeeded();
            await new Promise(resolve => setTimeout(resolve, 200));
            const res = await this.runNlk<Record<string, unknown>>(['pc-agent', 'reconnect'], { timeoutMs: 10_000 });
            if (!res.envelope?.ok) {
                throw new Error(
                    res.envelope?.error?.message ||
                        res.stderr.trim() ||
                        (this.isZh ? '重连主开发机失败' : 'Failed to reconnect to master PC')
                );
            }
            this.remotePcAgentStatus = this.normalizeIncomingRemotePcStatus(
                parseRemotePcAgentStatus(res.envelope.data)
            );
        });
    }

    /**
     * 断开并解除本机作为远程 PC 节点与主开发机的绑定。
     */
    public async disconnectRemotePc(): Promise<void> {
        await this.runExclusive('disconnect-remote-pc', async () => {
            this.lastError = undefined;
            const res = await this.runNlk<Record<string, unknown>>(['pc-agent', 'disconnect'], { timeoutMs: 15_000 });
            if (this.persistentPcAgentProcess && !this.persistentPcAgentProcess.killed) {
                try {
                    this.persistentPcAgentProcess.kill();
                } catch {
                    // ignore
                }
            }
            this.persistentPcAgentProcess = undefined;
            if (!res.envelope?.ok) {
                throw new Error(
                    res.envelope?.error?.message ||
                        res.stderr.trim() ||
                        (this.isZh ? '断开远程 PC 接入失败' : 'Failed to disconnect remote PC agent')
                );
            }
            this.remotePcAgentStatus = this.normalizeIncomingRemotePcStatus(
                parseRemotePcAgentStatus(res.envelope.data)
            );
            this.dismissedRemotePcRawError = null;
        });
    }

    private ensurePersistentDaemonIfNeeded(): void {
        if (
            this.daemonRunning ||
            (this.persistentDaemonProcess &&
                !this.persistentDaemonProcess.killed &&
                this.persistentDaemonProcess.exitCode === null)
        ) {
            return;
        }
        const nlkPath = this.resolveNlkPath();
        if (!fs.existsSync(nlkPath)) {
            return;
        }
        try {
            const child = cp.spawn(nlkPath, ['daemon', 'run'], {
                detached: true,
                windowsHide: true,
                stdio: 'ignore',
                env: this.buildNlkEnv(),
            });
            child.once('exit', () => {
                if (this.persistentDaemonProcess === child) {
                    this.persistentDaemonProcess = undefined;
                }
            });
            child.once('error', () => {
                if (this.persistentDaemonProcess === child) {
                    this.persistentDaemonProcess = undefined;
                }
            });
            child.unref();
            this.persistentDaemonProcess = child;
        } catch {
            // 由后续 nlk 命令本身处理
        }
    }

    /**
     * 检查并关闭旧版状态目录（%LOCALAPPDATA%\MCDK\NetherLink 或 %LOCALAPPDATA%\NetherLink）中遗留占着 47120 端口的旧 daemon。
     */
    private async evictLegacyNlkHomeDaemons(nlkPath: string): Promise<void> {
        if (process.platform !== 'win32') {
            return;
        }
        const localAppData = (process.env.LOCALAPPDATA || '').trim();
        if (!localAppData) {
            return;
        }
        const modernHome = path.resolve(resolveNlkHomeDir());
        const legacyHomes = [
            path.join(localAppData, 'MCDK', 'NetherLink'),
            path.join(localAppData, 'NetherLink'),
        ];
        for (const legacyDir of legacyHomes) {
            if (path.resolve(legacyDir).toLowerCase() === modernHome.toLowerCase()) {
                continue;
            }
            const daemonJson = path.join(legacyDir, 'daemon.json');
            if (!fs.existsSync(daemonJson)) {
                continue;
            }
            let legacyPid = 0;
            try {
                const parsed = JSON.parse(fs.readFileSync(daemonJson, 'utf8')) as Record<string, unknown>;
                if (typeof parsed.pid === 'number' && parsed.pid > 0) {
                    legacyPid = parsed.pid;
                }
            } catch {
                // ignore malformed json
            }
            if (fs.existsSync(nlkPath)) {
                await new Promise<void>(resolve => {
                    const child = cp.spawn(nlkPath, ['daemon', 'stop', '--json'], {
                        windowsHide: true,
                        stdio: 'ignore',
                        env: { ...this.buildNlkEnv(), NLK_HOME: legacyDir },
                    });
                    const timer = setTimeout(() => {
                        child.kill();
                        resolve();
                    }, 2500);
                    child.once('close', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    child.once('error', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                });
            }
            if (legacyPid > 0) {
                try {
                    process.kill(legacyPid);
                } catch {
                    // already exited
                }
            }
            await fs.promises.unlink(daemonJson).catch(() => undefined);
        }
    }

    /**
     * 当当前 NLK_HOME 守护进程启动报 daemon_unavailable（47120 端口被旧版孤儿 nlk.exe 占用）时，强制清理所有残留 nlk.exe 进程后重建。
     */
    private async forceEvictOrphanNlkProcesses(nlkPath: string): Promise<void> {
        await this.runNlk(['daemon', 'stop'], { timeoutMs: 3000 }).catch(() => undefined);
        await this.evictLegacyNlkHomeDaemons(nlkPath);
        this.daemonRunning = false;
        this.daemonStartedAtMs = 0;
        this.persistentDaemonProcess = undefined;
        if (process.platform === 'win32') {
            await new Promise<void>(resolve => {
                const killer = cp.spawn('taskkill.exe', ['/F', '/IM', 'nlk.exe'], {
                    windowsHide: true,
                    stdio: 'ignore',
                });
                const timer = setTimeout(() => {
                    killer.kill();
                    resolve();
                }, 3000);
                killer.once('close', () => {
                    clearTimeout(timer);
                    resolve();
                });
                killer.once('error', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
    }

    private spawnBackgroundWaitPair(viaUsb: boolean): void {
        if (this.waitPairProcess && !this.waitPairProcess.killed) {
            this.waitPairProcess.kill();
        }
        const nlkPath = this.resolveNlkPath();
        const args = viaUsb
            ? ['pair', '--no-window', '--usb', '--wait', '--timeout', '300']
            : ['pair', '--no-window', '--wait', '--timeout', '300'];
        const child = cp.spawn(nlkPath, args, {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: this.buildNlkEnv(),
        });
        this.waitPairProcess = child;
        child.once('close', () => {
            if (this.waitPairProcess === child) {
                this.waitPairProcess = undefined;
            }
            void this.refreshStatus(false);
        });
    }

    private startUsbPairWatcher(): void {
        this.stopUsbPairWatcher();
        this.usbPairWatchTimer = setInterval(() => {
            if (this.disposed || !this.usbPairingActive || !this.pairingOffer?.open) {
                this.stopUsbPairWatcher();
                return;
            }
            void this.dispatchUsbPairingIntentOnce();
        }, 2000);
        this.usbPairWatchTimer.unref?.();
    }

    private stopUsbPairWatcher(): void {
        if (this.usbPairWatchTimer) {
            clearInterval(this.usbPairWatchTimer);
            this.usbPairWatchTimer = undefined;
        }
        this.usbPairSentSerials.clear();
    }

    private buildUsbPairingUri(baseUri: string, pcName?: string): { uri: string; port: number } {
        let port = NETHERLINK_DEFAULT_PORT;
        const listenMatch = /:(\d+)$/.exec(this.listenEndpoint || '');
        if (listenMatch) {
            port = Number(listenMatch[1]) || NETHERLINK_DEFAULT_PORT;
        } else {
            const epMatch = /:(\d+)(?:&|$)/.exec(baseUri);
            if (epMatch) {
                port = Number(epMatch[1]) || NETHERLINK_DEFAULT_PORT;
            }
        }
        const localEp = `ep=nl%2Btcp://127.0.0.1:${port}`;
        let uri = baseUri;
        if (!uri.includes('127.0.0.1:')) {
            uri = uri.replace(NETHERLINK_PAIR_URI_PREFIX, `${NETHERLINK_PAIR_URI_PREFIX}&${localEp}`);
        }
        if (!/[?&]pc=/.test(uri)) {
            const hostLabel = pcName || os.hostname() || 'PC';
            uri += `&pc=${encodeURIComponent(hostLabel)}`;
        }
        return { uri, port };
    }

    private async dispatchUsbPairingIntentOnce(): Promise<void> {
        if (!this.pairingOffer?.open || !this.pairingOffer.uri) {
            return;
        }
        const adbPath = this.findAdbExecutable();
        if (!adbPath) {
            return;
        }
        const serials = await this.listOnlineAdbSerials();
        const pending = serials.filter(s => !this.usbPairSentSerials.has(s));
        if (pending.length === 0) {
            return;
        }
        const { uri, port } = this.buildUsbPairingUri(this.pairingOffer.uri, this.pairingOffer.pcName);
        const quotedUri = `'${uri.replace(/'/g, `'\\''`)}'`;
        for (const serial of pending) {
            const rev = await this.execBinary(adbPath, ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`], 10_000).catch(
                () => null
            );
            if (!rev || rev.exitCode !== 0) {
                continue;
            }
            // 若该 USB 序列号对应的设备已在列表中处于在线状态，切勿向其发送一次性配对码（避免抢占新设备的一次性配对令牌）
            const modelName = await this.queryAdbDeviceModelName(adbPath, serial);
            const matchedDev = this.findMatchedPairedDeviceForSerial(serial, modelName);
            if (matchedDev?.online) {
                await this.recordDeviceAdbSerial(matchedDev.id, serial);
                this.usbPairSentSerials.add(serial);
                continue;
            }
            const sent = await this.execBinary(
                adbPath,
                [
                    '-s',
                    serial,
                    'shell',
                    `am start -a android.intent.action.VIEW -n ${NETHERLINK_LAUNCHER_COMPONENT} -d ${quotedUri}`,
                ],
                15_000
            ).catch(() => null);
            if (sent && sent.exitCode === 0 && !sent.stdout.includes('Error') && !sent.stderr.includes('Error')) {
                this.usbPairSentSerials.add(serial);
            }
        }
    }

    private async listOnlineAdbSerials(): Promise<string[]> {
        const adbPath = this.findAdbExecutable();
        if (!adbPath) {
            return [];
        }
        try {
            const devicesOut = await this.execBinary(adbPath, ['devices'], 10_000);
            const serials = devicesOut.stdout
                .split(/\r?\n/)
                .map(l => l.trim())
                .filter(l => l && !l.startsWith('List of devices') && !l.startsWith('*'))
                .map(l => l.split(/\s+/))
                .filter(parts => parts.length >= 2 && parts[1] === 'device')
                .map(parts => parts[0]);
            this.lastOnlineAdbSerials.clear();
            for (const s of serials) {
                this.lastOnlineAdbSerials.add(s);
            }
            return serials;
        } catch {
            return [];
        }
    }

    private readonly pruningEmulatorIds = new Set<string>();

    private async persistDeviceAdbSerials(): Promise<void> {
        await this.context.globalState.update(DEVICE_ADB_SERIAL_MAP_KEY, { ...this.deviceAdbSerials });
        await this.context.workspaceState.update(DEVICE_ADB_SERIAL_MAP_KEY, undefined);
    }

    private async pruneDuplicateBuiltinEmulatorRecord(staleDeviceId: string): Promise<void> {
        if (!staleDeviceId || this.disposed || this.pruningEmulatorIds.has(staleDeviceId)) {
            return;
        }
        this.pruningEmulatorIds.add(staleDeviceId);
        try {
            await this.runNlk(['devices', '--remove', staleDeviceId], { timeoutMs: 5000 }).catch(() => undefined);
            if (this.deviceAdbSerials[staleDeviceId] !== undefined) {
                delete this.deviceAdbSerials[staleDeviceId];
                await this.persistDeviceAdbSerials();
            }
            if (this.usbPairedDeviceIds.delete(staleDeviceId)) {
                await this.persistUsbPairedDeviceIds();
            }
            if (this.deviceRefreshMs[staleDeviceId] !== undefined) {
                delete this.deviceRefreshMs[staleDeviceId];
                await this.context.workspaceState.update(DEVICE_REFRESH_MAP_KEY, this.deviceRefreshMs);
            }
            if (this.deviceCodecModes[staleDeviceId] !== undefined) {
                delete this.deviceCodecModes[staleDeviceId];
                await this.context.workspaceState.update(DEVICE_CODEC_MODE_MAP_KEY, this.deviceCodecModes);
            }
            if (this.deviceStreamFps[staleDeviceId] !== undefined) {
                delete this.deviceStreamFps[staleDeviceId];
                await this.context.workspaceState.update(DEVICE_STREAM_FPS_MAP_KEY, this.deviceStreamFps);
            }
            if (this.deviceStreamMaxEdge[staleDeviceId] !== undefined) {
                delete this.deviceStreamMaxEdge[staleDeviceId];
                await this.context.workspaceState.update(
                    DEVICE_STREAM_MAX_EDGE_MAP_KEY,
                    this.deviceStreamMaxEdge
                );
            }
            if (this.deviceOrder.includes(staleDeviceId)) {
                this.deviceOrder = this.deviceOrder.filter(id => id !== staleDeviceId);
                await this.context.globalState.update(DEVICE_ORDER_GLOBAL_KEY, this.deviceOrder);
            }
        } finally {
            this.pruningEmulatorIds.delete(staleDeviceId);
        }
    }

    private async recordDeviceAdbSerial(deviceId: string, serial: string): Promise<void> {
        const assigned = assignDeviceAdbSerial(this.deviceAdbSerials, deviceId, serial);
        if (!assigned.changed) {
            return;
        }
        this.deviceAdbSerials = assigned.serials;
        await this.persistDeviceAdbSerials();
    }

    private async queryAdbDeviceModelName(adbPath: string, serial: string): Promise<string> {
        const res = await this.execBinary(
            adbPath,
            ['-s', serial, 'shell', 'getprop ro.product.manufacturer; getprop ro.product.model'],
            6000
        ).catch(() => null);
        if (!res || res.exitCode !== 0) {
            return '';
        }
        const lines = res.stdout
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(Boolean);
        if (lines.length >= 2) {
            return `${lines[0]} ${lines[1]}`.trim();
        }
        return lines[0] || '';
    }

    private resolveCurrentListenPort(fallbackUri?: string): number {
        const listenMatch = /:(\d+)$/.exec(this.listenEndpoint || '');
        if (listenMatch) {
            return Number(listenMatch[1]) || NETHERLINK_DEFAULT_PORT;
        }
        if (fallbackUri) {
            const epMatch = /:(\d+)(?:&|$)/.exec(fallbackUri);
            if (epMatch) {
                return Number(epMatch[1]) || NETHERLINK_DEFAULT_PORT;
            }
        }
        return NETHERLINK_DEFAULT_PORT;
    }

    private findMatchedPairedDeviceForSerial(
        serial: string,
        adbModelName: string,
        onlineSerials?: ReadonlySet<string>
    ): NlkDeviceSummary | undefined {
        const byMapped = this.devices.find(d => this.deviceAdbSerials[d.id] === serial);
        if (byMapped) {
            return byMapped;
        }
        if (this.builtinEmulator && serial === this.builtinEmulator.serial) {
            const byBuiltin = this.devices.find(d => {
                const raw = this.rawDeviceNamesById.get(d.id) || d.name || '';
                return (
                    /\bsdk_gphone/i.test(raw) ||
                    /^(?:Android \d+|mcdk_android_\d+)$/i.test((d.name || '').trim())
                );
            });
            if (byBuiltin) {
                return byBuiltin;
            }
        }
        if (adbModelName) {
            const norm = adbModelName.toLowerCase();
            return this.devices.find(d => {
                const existingSerial = this.deviceAdbSerials[d.id];
                if (existingSerial && existingSerial !== serial && (!onlineSerials || onlineSerials.has(existingSerial))) {
                    return false;
                }
                const raw = (this.rawDeviceNamesById.get(d.id) || d.name || '').trim().toLowerCase();
                return raw === norm;
            });
        }
        return undefined;
    }

    /**
     * 自动扫描在线 ADB 设备：凡检测到已安装连接器 (dev.mcdevbench.app) 且尚未在设备列表中在线的设备，
     * 自动通过后台静默配对（免弹窗、免手动扫码）将其添加到设备列表。
     */
    public async reconcileInstalledAdbConnectors(immediate = false): Promise<void> {
        if (this.disposed || this.autoPairScanInFlight || (this.busyAction && !immediate)) {
            return;
        }
        // 用户正在手动展示二维码/配对码添加设备时，暂停后台周期性静默配对扫描，避免抢占或关闭当前一次性配对口
        if (!immediate && this.pairingOffer?.open) {
            return;
        }
        const nlkPath = this.resolveNlkPath();
        const adbPath = this.findAdbExecutable();
        if (!adbPath || !fs.existsSync(nlkPath)) {
            return;
        }

        this.autoPairScanInFlight = true;
        this.lastAutoPairScanAtMs = Date.now();
        try {
            const onlineSerials = await this.listOnlineAdbSerials();
            if (onlineSerials.length === 0) {
                return;
            }

            for (const serial of onlineSerials) {
                if (this.disposed) {
                    return;
                }
                // 安卓模拟器正在启动或正在安装 APK 期间，暂停周期性后台连接器扫描，交由模拟器完成后的事件有序触发，杜绝双路并发重装
                if (!immediate && this.builtinEmulator && serial === this.builtinEmulator.serial) {
                    const emuSnap = this.builtinEmulator.getSnapshot();
                    if (
                        emuSnap.vmState === 'starting' ||
                        emuSnap.busyAction === 'start' ||
                        emuSnap.busyAction === 'install-connector' ||
                        emuSnap.busyAction === 'install-apk'
                    ) {
                        continue;
                    }
                }
                const pkgOut = await this.execBinary(
                    adbPath,
                    ['-s', serial, 'shell', 'pm', 'path', NETHERLINK_ANDROID_PACKAGE],
                    6000
                ).catch(() => null);
                const connectorInstalled = Boolean(
                    pkgOut && pkgOut.exitCode === 0 && pkgOut.stdout.includes('package:')
                );

                if (!connectorInstalled) {
                    this.autoPairCooldownBySerial.delete(serial);
                    // 检测设备是否只装有旧版官方 dev.netherlink 或旧版 dev.netherlink.mcdk，提示可一键安装全新独立的 MCDevBench 连接器
                    if (!this.notifiedLegacyVanillaSerials.has(serial)) {
                        const legacyOut = await this.execBinary(
                            adbPath,
                            ['-s', serial, 'shell', 'sh', '-c', 'pm path dev.netherlink || pm path dev.netherlink.mcdk'],
                            5000
                        ).catch(() => null);
                        if (legacyOut && legacyOut.exitCode === 0 && legacyOut.stdout.includes('package:')) {
                            this.notifiedLegacyVanillaSerials.add(serial);
                            const modelLabel = (await this.queryAdbDeviceModelName(adbPath, serial)) || serial;
                            const installLabel = this.isZh ? '一键安装 MCDevBench 连接器' : 'Install MCDevBench Connector';
                            void vscode.window
                                .showInformationMessage(
                                    this.isZh
                                        ? `[MCDevBench] 检测到 USB 设备“${modelLabel}”装有旧版 NetherLink，尚未安装全新独立的 MCDevBench 连接器（独立应用并存，不会替换原有 NetherLink）。是否立即安装？`
                                        : `[MCDevBench] USB device "${modelLabel}" has legacy NetherLink installed. Install the standalone MCDevBench connector now (coexists without replacing NetherLink)?`,
                                    installLabel
                                )
                                .then(picked => {
                                    if (picked === installLabel) {
                                        void this.installApkViaAdb(serial).catch(err => {
                                            vscode.window.showErrorMessage(
                                                err instanceof Error ? err.message : String(err)
                                            );
                                        });
                                    }
                                });
                        }
                    }
                    continue;
                }

                // 若 USB 设备上的 dev.mcdevbench.app 版本低于当前内置 APK，自动热升级至最新 MCDevBench 连接器
                const bundledApk = this.resolveApkPath();
                if (fs.existsSync(bundledApk)) {
                    const dumpOut = await this.execBinary(
                        adbPath,
                        ['-s', serial, 'shell', 'dumpsys', 'package', NETHERLINK_ANDROID_PACKAGE],
                        6000
                    ).catch(() => null);
                    const installedVer = dumpOut ? parseDumpsysPackageVersionCode(dumpOut.stdout) : null;
                    if (installedVer !== null && installedVer < BUNDLED_NETHERLINK_VERSION_CODE) {
                        const upgRes = await this.execBinary(
                            adbPath,
                            ['-s', serial, 'install', '-r', bundledApk],
                            90_000
                        ).catch(() => null);
                        if (upgRes && upgRes.exitCode === 0) {
                            await this.execBinary(
                                adbPath,
                                ['-s', serial, 'uninstall', LEGACY_MCDK_ANDROID_PACKAGE],
                                15_000
                            ).catch(() => undefined);
                            await this.wakeConnectorWithoutInterruptingGame(adbPath, serial);
                            const rawModel = (await this.queryAdbDeviceModelName(adbPath, serial)) || serial;
                            const sysApi = this.builtinEmulator?.getSnapshot().components.systemImageApi;
                            const androidVer =
                                sysApi === 34 ? 14 : sysApi === 33 ? 13 : sysApi === 32 || sysApi === 31 ? 12 : sysApi === 30 ? 11 : 15;
                            const modelLabel = /\bsdk_gphone/i.test(rawModel) ? `Android ${androidVer}` : rawModel;
                            void vscode.window.showInformationMessage(
                                this.isZh
                                    ? `[MCDevBench] 已将设备“${modelLabel}”上的旧版连接器自动更新至新版 ${APK_FILENAME}`
                                    : `[MCDevBench] Automatically upgraded connector on "${modelLabel}" to ${APK_FILENAME}`
                            );
                        }
                    }
                }

                const adbModelName = await this.queryAdbDeviceModelName(adbPath, serial);
                const existingDev = this.findMatchedPairedDeviceForSerial(serial, adbModelName);
                if (existingDev) {
                    await this.recordDeviceAdbSerial(existingDev.id, serial);
                    if (existingDev.online) {
                        continue;
                    }
                    // 已配对设备暂处于离线：建好 USB 隧道并在后台静默唤醒 :agent 前台服务尝试用既有凭据自动重连，避免无故重配对和界面跳动
                    this.ensurePersistentDaemonIfNeeded();
                    const port = this.resolveCurrentListenPort();
                    await this.execBinary(adbPath, ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`], 6000).catch(
                        () => undefined
                    );
                    await this.runNlk<NlkUsbStatus>(['usb', 'on'], { timeoutMs: 10_000 }).catch(() => undefined);
                    await this.wakeConnectorWithoutInterruptingGame(adbPath, serial);

                    let recoveredOnline = false;
                    for (let attempt = 0; attempt < 8; attempt++) {
                        await new Promise(resolve => setTimeout(resolve, 450));
                        if (this.disposed) {
                            return;
                        }
                        const checkRes = await this.runNlk<Record<string, unknown>>(['daemon', 'status'], {
                            timeoutMs: 4000,
                        }).catch(() => null);
                        if (checkRes?.envelope?.data) {
                            this.applyDaemonStatusPayload(checkRes.envelope.data);
                        }
                        if (this.devices.find(d => d.id === existingDev.id)?.online) {
                            recoveredOnline = true;
                            break;
                        }
                    }
                    if (recoveredOnline) {
                        await this.syncObservedUsbDevices();
                        this.emitState();
                        continue;
                    }
                }

                const lastAttempt = this.autoPairCooldownBySerial.get(serial) ?? 0;
                if (!immediate && Date.now() - lastAttempt < AUTO_PAIR_SERIAL_COOLDOWN_MS) {
                    continue;
                }

                await this.silentAutoPairAdbSerial(adbPath, serial, adbModelName, existingDev?.id);
            }
        } finally {
            this.autoPairScanInFlight = false;
        }
    }

    private async silentAutoPairAdbSerial(
        adbPath: string,
        serial: string,
        adbModelName: string,
        previousOfflineDeviceId?: string
    ): Promise<void> {
        this.autoPairCooldownBySerial.set(serial, Date.now());

        // 若目标设备上已安装的连接器版本低于当前随附 APK（如旧版缺少无界面后台广播配对能力），先自动热升级 APK
        let installedVer: number | null = null;
        const bundledApk = this.resolveApkPath();
        const dumpOut = await this.execBinary(
            adbPath,
            ['-s', serial, 'shell', 'dumpsys', 'package', NETHERLINK_ANDROID_PACKAGE],
            8000
        ).catch(() => null);
        installedVer = dumpOut ? parseDumpsysPackageVersionCode(dumpOut.stdout) : null;
        if (fs.existsSync(bundledApk) && installedVer !== null && installedVer < BUNDLED_NETHERLINK_VERSION_CODE) {
            const upg = await this.execBinary(adbPath, ['-s', serial, 'install', '-r', bundledApk], 90_000).catch(
                () => null
            );
            if (upg && upg.exitCode === 0) {
                installedVer = BUNDLED_NETHERLINK_VERSION_CODE;
            }
        }

        const isEmu = Boolean(this.builtinEmulator && serial === this.builtinEmulator.serial);
        const permParts = [
            ...(isEmu ? [`wm dismiss-keyguard 2>/dev/null || true`] : []),
            `appops set ${NETHERLINK_ANDROID_PACKAGE} SYSTEM_ALERT_WINDOW allow`,
            `pm grant ${NETHERLINK_ANDROID_PACKAGE} android.permission.POST_NOTIFICATIONS 2>/dev/null || true`,
            `appops set ${NETHERLINK_ANDROID_PACKAGE} RUN_ANY_IN_BACKGROUND allow`,
            `dumpsys deviceidle whitelist +${NETHERLINK_ANDROID_PACKAGE}`,
            `cmd deviceidle tempwhitelist -d 60000 ${NETHERLINK_ANDROID_PACKAGE}`,
        ];
        // 预先通过 ADB 静默授予连接器悬浮窗、通知、后台运行与省电白名单权限（模拟器同步开启开机自启）
        await this.execBinary(adbPath, ['-s', serial, 'shell', permParts.join('; ')], 8000).catch(() => undefined);

        this.ensurePersistentDaemonIfNeeded();
        const usbRes = await this.runNlk<NlkUsbStatus>(['usb', 'on'], { timeoutMs: 15_000 }).catch(() => null);
        if (usbRes?.envelope?.ok && usbRes.envelope.data) {
            this.usbStatus = usbRes.envelope.data;
        }

        const userHadPairingOpen = Boolean(this.pairingOffer?.open && this.pairingOffer.uri);
        let baseUri = userHadPairingOpen ? this.pairingOffer?.uri : undefined;
        let pcName = userHadPairingOpen ? this.pairingOffer?.pcName : undefined;

        if (!baseUri) {
            const pairRes = await this.runNlk<Record<string, unknown>>(['pair', '--no-window'], {
                timeoutMs: 15_000,
            }).catch(() => null);
            const tempOffer = pairRes ? extractPairingOffer(pairRes.envelope, true) : null;
            baseUri = tempOffer?.uri;
            pcName = tempOffer?.pcName;
        }
        if (!baseUri) {
            return;
        }

        const { uri: usbUri, port } = this.buildUsbPairingUri(baseUri, pcName);
        const silentUri = /[?&]silent=/.test(usbUri) ? usbUri : `${usbUri}&silent=1`;

        await this.execBinary(adbPath, ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`], 8000).catch(
            () => undefined
        );

        const onlineBefore = new Set(this.devices.filter(d => d.online).map(d => d.id));
        const quotedUri = `'${silentUri.replace(/'/g, `'\\''`)}'`;
        const useBackgroundReceiver = installedVer === null || installedVer >= BUNDLED_NETHERLINK_VERSION_CODE;
        const sent = await this.execBinary(
            adbPath,
            [
                '-s',
                serial,
                'shell',
                useBackgroundReceiver
                    ? `am broadcast -a ${NETHERLINK_ADB_PAIR_ACTION} -n ${NETHERLINK_ADB_CONTROL_RECEIVER_COMPONENT} --include-stopped-packages --es uri ${quotedUri}`
                    : `am start -a android.intent.action.VIEW -n ${NETHERLINK_LAUNCHER_COMPONENT} --ez silent_pair true --ez background_finish true -d ${quotedUri}`,
            ],
            12_000
        ).catch(() => null);
        if (!sent || sent.exitCode !== 0) {
            if (!userHadPairingOpen) {
                await this.runNlk(['pair', '--cancel'], { timeoutMs: 4000 }).catch(() => undefined);
            }
            return;
        }

        let pairedDevice: NlkDeviceSummary | undefined;
        for (let i = 0; i < 16; i++) {
            await new Promise(resolve => setTimeout(resolve, 450));
            if (this.disposed) {
                return;
            }
            const statusRes = await this.runNlk<Record<string, unknown>>(['daemon', 'status'], {
                timeoutMs: 4000,
            }).catch(() => null);
            if (statusRes?.envelope?.data) {
                this.applyDaemonStatusPayload(statusRes.envelope.data);
            }
            const byMatch = this.findMatchedPairedDeviceForSerial(serial, adbModelName);
            if (byMatch?.online) {
                pairedDevice = byMatch;
                break;
            }
            const newlyOnline = this.devices.find(d => d.online && !onlineBefore.has(d.id));
            if (newlyOnline) {
                pairedDevice = newlyOnline;
                break;
            }
        }

        if (pairedDevice) {
            await this.recordDeviceAdbSerial(pairedDevice.id, serial);
            if (previousOfflineDeviceId && previousOfflineDeviceId !== pairedDevice.id) {
                await this.runNlk(['devices', '--remove', previousOfflineDeviceId], {
                    timeoutMs: 5000,
                }).catch(() => undefined);
                if (this.deviceAdbSerials[previousOfflineDeviceId] !== undefined) {
                    delete this.deviceAdbSerials[previousOfflineDeviceId];
                    await this.persistDeviceAdbSerials();
                }
            }
            if (!userHadPairingOpen) {
                await this.runNlk(['pair', '--cancel'], { timeoutMs: 4000 }).catch(() => undefined);
            }
            const finalRes = await this.runNlk<Record<string, unknown>>(['daemon', 'status'], {
                timeoutMs: 4000,
            }).catch(() => null);
            if (finalRes?.envelope?.data) {
                this.applyDaemonStatusPayload(finalRes.envelope.data);
            }
            await this.syncObservedUsbDevices();
            this.emitState();
        } else if (!userHadPairingOpen) {
            await this.runNlk(['pair', '--cancel'], { timeoutMs: 4000 }).catch(() => undefined);
        }
    }

    private async uninstallConnectorForRemovedDevice(info: {
        rawName: string;
        mappedSerial?: string;
        isBuiltinEmu: boolean;
        wasOnlyPairedDevice: boolean;
        agentVersion?: string;
    }): Promise<void> {
        const adbPath = this.findAdbExecutable();
        if (!adbPath) {
            if (info.isBuiltinEmu) {
                await this.builtinEmulator?.notifyConnectorUninstalledByUser();
            }
            return;
        }

        const onlineSerials = await this.listOnlineAdbSerials();
        let targetSerial: string | undefined;

        if (info.mappedSerial && onlineSerials.includes(info.mappedSerial)) {
            targetSerial = info.mappedSerial;
        } else if (
            info.isBuiltinEmu &&
            this.builtinEmulator &&
            onlineSerials.includes(this.builtinEmulator.serial)
        ) {
            targetSerial = this.builtinEmulator.serial;
        } else if (info.rawName) {
            const targetNorm = info.rawName.trim().toLowerCase();
            for (const serial of onlineSerials) {
                const modelName = await this.queryAdbDeviceModelName(adbPath, serial);
                if (modelName && modelName.toLowerCase() === targetNorm) {
                    targetSerial = serial;
                    break;
                }
            }
        }

        if (!targetSerial && info.wasOnlyPairedDevice && onlineSerials.length === 1) {
            targetSerial = onlineSerials[0];
        }

        if (targetSerial) {
            this.autoPairCooldownBySerial.delete(targetSerial);
            const primaryPkg = resolveUninstallConnectorPackage(info.agentVersion);
            await this.execBinary(adbPath, ['-s', targetSerial, 'uninstall', primaryPkg], 25_000).catch(
                () => undefined
            );
        }

        if (
            info.isBuiltinEmu ||
            (this.builtinEmulator && targetSerial === this.builtinEmulator.serial)
        ) {
            await this.builtinEmulator?.notifyConnectorUninstalledByUser();
        }
    }

    private resolveEffectiveDeviceId(deviceIdOverride?: string): string | undefined {
        if (deviceIdOverride) {
            return deviceIdOverride;
        }
        const picked = pickTargetDevice(this.devices, this.selectedDeviceId);
        if (picked && !picked.online) {
            const firstOnline = this.devices.find(d => d.online);
            if (firstOnline) {
                return firstOnline.id;
            }
        }
        return picked?.id;
    }

    private findAdbExecutable(): string | undefined {
        const builtinAdb = this.builtinEmulator?.getResolvedAdbPath();
        if (builtinAdb && fs.existsSync(builtinAdb)) {
            return builtinAdb;
        }
        if (this.usbStatus?.adb && fs.existsSync(this.usbStatus.adb)) {
            return this.usbStatus.adb;
        }
        const exeName = process.platform === 'win32' ? 'adb.exe' : 'adb';
        if (process.env.NLK_ADB && fs.existsSync(process.env.NLK_ADB)) {
            return process.env.NLK_ADB;
        }
        for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
            const sdk = process.env[key];
            if (sdk) {
                const candidate = path.join(sdk, 'platform-tools', exeName);
                if (fs.existsSync(candidate)) {
                    return candidate;
                }
            }
        }
        if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
            const localCandidate = path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', exeName);
            if (fs.existsSync(localCandidate)) {
                return localCandidate;
            }
        }
        const pathEnv = process.env.PATH || '';
        for (const dir of pathEnv.split(path.delimiter)) {
            const trimmed = dir.trim().replace(/^"|"$/g, '');
            if (trimmed) {
                const candidate = path.join(trimmed, exeName);
                if (fs.existsSync(candidate)) {
                    return candidate;
                }
            }
        }
        return undefined;
    }

    private requireWorkspacePath(): string {
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) {
            throw new Error(this.isZh ? '请先打开模组工作区文件夹' : 'Open a workspace folder first');
        }
        return folder.uri.fsPath;
    }

    private async runForDevice<T>(
        deviceId: string | undefined,
        actionName: string,
        task: (resolvedDeviceId: string) => Promise<T>
    ): Promise<T> {
        const resolvedId = this.resolveEffectiveDeviceId(deviceId);
        if (!resolvedId) {
            throw new Error(this.isZh ? '当前没有可用的跨端测试设备' : 'No target cross-platform device available');
        }
        const existingAction = this.busyByDevice.get(resolvedId);
        if (existingAction) {
            const devName = this.devices.find(d => d.id === resolvedId)?.name || resolvedId;
            throw new Error(
                this.isZh
                    ? `设备「${devName}」正在执行任务 (${existingAction})，请稍候...`
                    : `Device "${devName}" is currently busy (${existingAction})`
            );
        }
        this.busyByDevice.set(resolvedId, actionName);
        try {
            return await task(resolvedId);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.appendNoticeToLog(msg, 'error', resolvedId);
            throw err;
        } finally {
            this.busyByDevice.delete(resolvedId);
        }
    }

    private async runExclusive<T>(actionName: string, task: () => Promise<T>): Promise<T> {
        if (this.busyAction) {
            throw new Error(
                this.isZh
                    ? `正在执行任务 (${this.busyAction})，请稍候...`
                    : `Another NetherLink task (${this.busyAction}) is currently running`
            );
        }
        this.busyAction = actionName;
        this.emitState();
        try {
            return await task();
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.appendNoticeToLog(msg, 'error');
            throw err;
        } finally {
            this.busyAction = null;
            this.emitState();
        }
    }

    private async runNlk<T = Record<string, unknown>>(
        args: readonly string[],
        options: RunNlkOptions = {}
    ): Promise<RunNlkRawResult<T>> {
        const nlkPath = this.resolveNlkPath();
        if (!fs.existsSync(nlkPath)) {
            throw new Error(`找不到 nlk.exe: ${nlkPath}`);
        }
        const finalArgs = [...args, '--json'];
        if (options.deviceIdOverride) {
            finalArgs.push('-d', options.deviceIdOverride);
        } else if (options.includeDeviceSelector) {
            const target = pickTargetDevice(this.devices, this.selectedDeviceId);
            if (target && (this.devices.length > 1 || this.selectedDeviceId)) {
                finalArgs.push('-d', target.id);
            }
        }
        const raw = await this.execBinary(nlkPath, finalArgs, options.timeoutMs ?? 30_000, options.cwd, options.stdinText);
        return {
            ...raw,
            envelope: parseNlkJsonOutput<T>(raw.stdout),
        };
    }

    private buildNlkEnv(): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            NLK_JSON: '1',
            NLK_HOME: resolveNlkHomeDir(),
        };
        if (!env.NLK_ADB) {
            const adb = this.findAdbExecutable();
            if (adb) {
                env.NLK_ADB = adb;
            }
        }
        return env;
    }

    private execBinary(
        executable: string,
        args: readonly string[],
        timeoutMs: number,
        cwd?: string,
        stdinText?: string
    ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
        return new Promise((resolve, reject) => {
            const child = cp.spawn(executable, [...args], {
                cwd,
                windowsHide: true,
                env: this.buildNlkEnv(),
                stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
            });

            let stdout = '';
            let stderr = '';
            let settled = false;

            const timer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                child.kill();
                reject(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s: ${path.basename(executable)} ${args.join(' ')}`));
            }, timeoutMs);
            timer.unref?.();

            child.stdout?.on('data', (chunk: Buffer) => {
                stdout += chunk.toString('utf8');
            });
            child.stderr?.on('data', (chunk: Buffer) => {
                if (stderr.length < 65536) {
                    stderr += chunk.toString('utf8');
                }
            });

            child.once('error', err => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                reject(err);
            });

            child.once('close', code => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve({ exitCode: code, stdout, stderr });
            });

            if (stdinText !== undefined && child.stdin) {
                child.stdin.on('error', () => undefined);
                child.stdin.end(stdinText, 'utf8');
            }
        });
    }

    private emitState(): void {
        if (this.disposed) {
            return;
        }
        const snap = this.getSnapshot();
        const serialized = JSON.stringify(snap);
        if (serialized === this.lastEmittedSnapshotJson) {
            return;
        }
        this.lastEmittedSnapshotJson = serialized;
        this.stateEmitter.fire(snap);
    }
}
