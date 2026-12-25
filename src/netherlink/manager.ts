import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    MCDEV_ROOT_SETTING_KEY,
    annotateBatchWithLogFilter,
    getGlobalSettings,
    getMcdevSetting,
    reconcileProjectMcdevJsonOnDisk,
    updateMcdevSetting,
} from '../config';
import { McdkProcessManager, ParsedLogLine } from '../runtime';
import {
    capturePcMinecraftWindowFrame,
    postPcMinecraftWindowInput,
} from '../native/pcWindowStream';
import {
    BUNDLED_NETHERLINK_APK_NAME,
    BUNDLED_NETHERLINK_MIN_AGENT_VERSION,
    BUNDLED_NETHERLINK_VERSION_CODE,
    LEGACY_MCDK_ANDROID_PACKAGE,
    NETHERLINK_ANDROID_PACKAGE,
    NETHERLINK_DEFAULT_PORT,
    NETHERLINK_LAUNCHER_COMPONENT,
    NETHERLINK_PAIR_URI_PREFIX,
    buildShareablePairingUri,
    clampRelativeCoord,
    classifyNlkDeviceRoute,
    classifyPairingAddresses,
    convertNlkLogRecord,
    extractPairingOffer,
    isApkSignatureConflictError,
    isConnectorAgentOutdated,
    isNlkGamePhaseLive,
    isRemoteWindowsPcDevice,
    localizeRemotePcLinkError,
    parseDumpsysPackageVersionCode,
    parseNlkJsonOutput,
    parseRemotePcAgentStatus,
    pickLaunchTargetDevice,
    pickSyncTargetDevices,
    pickTargetDevice,
    resolvePairingCompletion,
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
const USB_PAIRED_DEVICES_KEY = 'netherlink.usbPairedDeviceIds';
const DEVICE_ADB_SERIAL_MAP_KEY = 'netherlink.deviceAdbSerials';
const SELECTED_DEVICE_KEY = 'netherlink.selectedDeviceId';
const REMOTE_DEVICE_NAME_SETTING_KEY = 'netherlink.remoteDeviceName';
const STATUS_POLL_INTERVAL_MS = 2500;
const LOG_POLL_INTERVAL_MS = 1200;
const AUTO_CONNECTOR_SCAN_INTERVAL_MS = 4500;
const AUTO_PAIR_SERIAL_COOLDOWN_MS = 15_000;
const DEFAULT_AUTO_REFRESH_MS = -1;
const VALID_AUTO_REFRESH_VALUES = [-1, 500, 1000, 1500] as const;
const VALID_STREAM_CODEC_MODES: readonly NetherLinkStreamCodecMode[] = ['auto', 'h265', 'h264', 'mjpeg'];
const VALID_STREAM_FPS_VALUES = [0, 60, 45, 30, 15] as const;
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

export type CrossPlatformRevealMode = 'devices' | 'pair' | 'emulator';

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
    private readonly rawDeviceNamesById = new Map<string, string>();
    private readonly autoPairCooldownBySerial = new Map<string, number>();
    private readonly notifiedOutdatedDeviceIds = new Set<string>();
    private readonly notifiedLegacyVanillaSerials = new Set<string>();
    private readonly busyByDevice = new Map<string, string>();
    private readonly stoppingDeviceIds = new Set<string>();
    private pairingBaselineOnlineIds = new Set<string>();
    private readonly daemonControl = new DaemonControlClient();
    private readonly cancelControl = new DaemonControlClient();
    private readonly streamServer: NetherLinkStreamServer;
    private readonly activeStreamCodecs: Record<string, string> = {};
    private readonly saveWatcherDisposable: vscode.Disposable;
    private readonly configWatcherDisposable: vscode.Disposable;

    private statusPollTimer?: NodeJS.Timeout;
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
    private logPollInFlight = false;
    private autoPairScanInFlight = false;
    private lastAutoPairScanAtMs = 0;
    private disposed = false;

    private cachedVersion?: string;
    private daemonRunning = false;
    private listenEndpoint?: string;
    private devices: NlkDeviceSummary[] = [];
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
    private pairingOffer: NetherLinkPairingOffer | null = null;
    private busyAction: string | null = null;
    private lastSyncSummary?: string;
    private lastMessage?: string;
    private lastError?: string;
    private builtinEmulator?: BuiltinEmulatorManager;
    private readonly emulatorDisposables: vscode.Disposable[] = [];

    public readonly onDidChangeState = this.stateEmitter.event;
    public readonly onDidRequestManualCapture = this.manualCaptureEmitter.event;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly processManager?: McdkProcessManager
    ) {
        this.autoSyncOnSave = context.workspaceState.get<boolean>(AUTO_SYNC_KEY, true);
        const savedUsbIds = context.workspaceState.get<string[]>(USB_PAIRED_DEVICES_KEY, []);
        this.usbPairedDeviceIds = new Set(Array.isArray(savedUsbIds) ? savedUsbIds.filter(Boolean) : []);
        const rawSerialMap = context.workspaceState.get<Record<string, string>>(DEVICE_ADB_SERIAL_MAP_KEY, {});
        this.deviceAdbSerials = {};
        if (rawSerialMap && typeof rawSerialMap === 'object') {
            for (const [devId, serial] of Object.entries(rawSerialMap)) {
                if (devId && typeof serial === 'string' && serial.trim()) {
                    this.deviceAdbSerials[devId] = serial.trim();
                }
            }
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

    public isManagedBuiltinEmulatorDevice(deviceId: string): boolean {
        if (!deviceId || !this.builtinEmulator) {
            return false;
        }
        const mappedSerial = this.deviceAdbSerials[deviceId];
        if (mappedSerial && mappedSerial === this.builtinEmulator.serial) {
            return true;
        }
        const rawName = this.rawDeviceNamesById.get(deviceId) || '';
        if (/\bsdk_gphone/i.test(rawName)) {
            return true;
        }
        const dev = this.devices.find(d => d.id === deviceId);
        return Boolean(dev && /^(?:Android \d+|mcdk_android_\d+)$/i.test((dev.name || '').trim()));
    }

    /**
     * 启动跨端游戏前的零延迟在线状态校验：
     * 若尚未添加任何设备，或当前目标手机/模拟器处于离线状态，返回明确提示文案与应自动展开的面板模式。
     */
    public checkLaunchReadiness(): CrossPlatformLaunchReadiness {
        const emuSnap = this.builtinEmulator?.getSnapshot();
        if (this.devices.length === 0) {
            if (emuSnap?.provisionState === 'ready' && emuSnap.vmState !== 'running') {
                return {
                    ready: false,
                    revealMode: 'emulator',
                    message: this.isZh
                        ? '当前无在线测试设备（安卓模拟器尚未启动），请先在展开的面板中启动模拟器或添加手机设备'
                        : 'No online device (Android emulator is stopped). Start the emulator or add a phone first.',
                };
            }
            return {
                ready: false,
                revealMode: 'pair',
                message: this.isZh
                    ? '尚未添加手机设备或安卓模拟器，请先在展开的面板中添加设备或部署模拟器'
                    : 'No mobile device or Android emulator added yet. Add a device or deploy the emulator first.',
            };
        }

        const target = pickLaunchTargetDevice(this.devices, this.selectedDeviceId);

        if (!target || !target.online) {
            const isEmu = Boolean(target?.isEmulator);
            const isRemotePc = Boolean(target?.isRemotePc);
            const devLabel = target?.name ? (this.isZh ? `「${target.name}」` : ` "${target.name}"`) : '';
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

    public get isZh(): boolean {
        return vscode.env.language.toLowerCase().startsWith('zh');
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
        return {
            available: fs.existsSync(nlkPath),
            nlkPath,
            version: this.cachedVersion,
            apkAvailable: fs.existsSync(apkPath),
            apkPath,
            daemonRunning: this.daemonRunning,
            listenEndpoint: this.listenEndpoint,
            devices: this.devices,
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
            remotePcAgent: this.remotePcAgentStatus,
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
        this.emulatorDisposables.push(
            emulator.onDidChangeState(() => {
                this.emitState();
            }),
            emulator.onDidBootReady(async ({ adbPath, serial }) => {
                if (this.disposed) {
                    return;
                }
                // 若 daemon 在内置 adb 部署前启动、尚未识别到 adb，自动重启 daemon 以加载 NLK_ADB
                if (this.daemonRunning && (!this.usbStatus?.adb || !fs.existsSync(this.usbStatus.adb)) && fs.existsSync(adbPath)) {
                    await this.runNlk(['daemon', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
                    this.daemonRunning = false;
                    this.daemonStartedAtMs = 0;
                }
                this.autoPairCooldownBySerial.delete(serial);
                await this.refreshStatus(true);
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
    }): Promise<void> {
        const { deviceId, codecMode, fps } = options;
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
        this.emitState();
    }

    public requestManualCapture(deviceId?: string): void {
        if (!this.disposed) {
            this.manualCaptureEmitter.fire(deviceId);
        }
    }

    public async getStreamEndpoint(): Promise<NlkStreamEndpointInfo> {
        return this.streamServer.ensureStarted();
    }

    public async ensureStreamCapableDaemon(): Promise<NlkDaemonInfo | null> {
        const nlkPath = this.resolveNlkPath();
        if (!fs.existsSync(nlkPath)) {
            return null;
        }
        const existing = readNlkDaemonInfo();
        if (existing && existing.streamCapable && existing.keepAliveCapable && !this.isRunningDaemonOutdated(nlkPath)) {
            return existing;
        }
        if (existing) {
            await this.runNlk(['daemon', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
            this.daemonRunning = false;
            this.daemonStartedAtMs = 0;
        }
        this.ensurePersistentDaemonIfNeeded();
        const statusRes = await this.runNlk<Record<string, unknown>>(['daemon', 'status'], { timeoutMs: 6000 }).catch(() => null);
        if (statusRes?.envelope?.data) {
            this.applyDaemonStatusPayload(statusRes.envelope.data);
        }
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
            const confirmLabel = this.isZh ? '删除设备' : 'Remove Device';
            const picked = await vscode.window.showWarningMessage(
                isRemotePcTarget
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
                /\bsdk_gphone/i.test(rawName) ||
                /^(?:Android \d+|mcdk_android_\d+)$/i.test((targetDev?.name || '').trim());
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
            if (this.deviceAdbSerials[deviceId] !== undefined) {
                delete this.deviceAdbSerials[deviceId];
                await this.context.workspaceState.update(DEVICE_ADB_SERIAL_MAP_KEY, this.deviceAdbSerials);
            }
            if (this.usbPairedDeviceIds.delete(deviceId)) {
                await this.persistUsbPairedDeviceIds();
            }

            // 从设备列表删除手机/模拟器时，同步通过 ADB 自动卸载该设备上的连接器 APK（远程 PC 节点跳过 ADB 卸载）
            if (!targetDev?.isRemotePc) {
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

    public async refreshStatus(forceStartDaemon = false): Promise<NetherLinkStateSnapshot> {
        if (this.disposed || this.statusRefreshInFlight) {
            return this.getSnapshot();
        }
        const nlkPath = this.resolveNlkPath();
        if (!fs.existsSync(nlkPath)) {
            this.daemonRunning = false;
            this.devices = [];
            this.emitState();
            return this.getSnapshot();
        }

        this.statusRefreshInFlight = true;
        try {
            let handledViaTcp = false;
            const liveInfo = readNlkDaemonInfo();
            if (!forceStartDaemon && liveInfo && liveInfo.keepAliveCapable && liveInfo.streamCapable && !this.isRunningDaemonOutdated(nlkPath)) {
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

                // 若后台常驻 daemon 早于当前磁盘上的 nlk.exe 编译时间，或为外部启动的原版 nlk（缺少实时流 / keep_alive 能力），立即静默重启切换
                const currentInfo = readNlkDaemonInfo();
                if (
                    this.daemonRunning &&
                    (this.isRunningDaemonOutdated(nlkPath) || !currentInfo?.streamCapable || !currentInfo?.keepAliveCapable)
                ) {
                    await this.runNlk(['daemon', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
                    this.daemonRunning = false;
                    this.daemonStartedAtMs = 0;
                    const restartedRes = await this.runNlk<Record<string, unknown>>(['daemon', 'status'], { timeoutMs: 6000 });
                    this.applyDaemonStatusPayload(restartedRes.envelope?.data);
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
            this.pcAgentBootChecked = true;
            this.reconcileExternalLogSessions();
            this.reconcileTimers();
            void this.reconcileUsbAutoTunnel();
            if (Date.now() - this.lastAutoPairScanAtMs >= AUTO_CONNECTOR_SCAN_INTERVAL_MS) {
                void this.reconcileInstalledAdbConnectors(false);
            }
        } finally {
            this.statusRefreshInFlight = false;
            this.emitState();
        }
        return this.getSnapshot();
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
            if (this.daemonRunning && this.isRunningDaemonOutdated(nlkPath)) {
                await this.runNlk(['daemon', 'stop'], { timeoutMs: 5000 }).catch(() => undefined);
                this.daemonRunning = false;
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

    public async launchGame(options?: { fresh?: boolean; deviceId?: string }): Promise<void> {
        const targetCandidate = options?.deviceId
            ? this.devices.find(d => d.id === options.deviceId || d.name === options.deviceId)
            : pickLaunchTargetDevice(this.devices, this.selectedDeviceId);
        const targetId = targetCandidate?.id ?? this.resolveEffectiveDeviceId(options?.deviceId);

        await this.runForDevice(targetId, 'launch', async resolvedDeviceId => {
            this.lastError = undefined;
            const workspacePath = this.requireWorkspacePath();
            await reconcileProjectMcdevJsonOnDisk(workspacePath).catch(() => undefined);
            const args = ['launch'];
            if (options?.fresh) {
                args.push('--fresh');
            } else {
                args.push('--reuse');
            }
            const res = await this.runNlk<Record<string, unknown>>(args, {
                cwd: workspacePath,
                timeoutMs: 110_000,
                includeDeviceSelector: false,
                deviceIdOverride: resolvedDeviceId,
            });
            if (res.exitCode === 10) {
                const offer = extractPairingOffer(res.envelope, false);
                if (offer) {
                    this.pairingBaselineOnlineIds = new Set(
                        this.devices.filter(d => d.online).map(d => d.id)
                    );
                    this.pairingOffer = this.enrichPairingOffer(offer);
                }
                const steps = res.envelope?.error?.user_steps?.join('；') || res.envelope?.error?.message || '';
                throw new Error(steps || (this.isZh ? '需要手机端确认操作' : 'Phone confirmation required'));
            }
            if (!res.envelope?.ok) {
                throw new Error(res.envelope?.error?.message || res.stderr.trim() || 'Failed to launch Android game');
            }
            const worldId = typeof res.envelope.data?.world_id === 'string' ? res.envelope.data.world_id : '';
            await this.refreshStatus(false);
            this.appendNoticeToLog(
                this.isZh
                    ? `测试世界已就绪${worldId ? ` (${worldId})` : ''}`
                    : `Test world is ready${worldId ? ` (${worldId})` : ''}`,
                'system',
                resolvedDeviceId,
                '[MCDK] [Game]'
            );
            await this.pollActiveDeviceLogs();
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
                    const singleSummary = await this.runForDevice(target.id, 'sync', async resolvedDeviceId => {
                        const res = await this.runNlk<Record<string, unknown>>(['sync', '--reload', reloadMode], {
                            cwd: workspacePath,
                            timeoutMs: 120_000,
                            includeDeviceSelector: false,
                            deviceIdOverride: resolvedDeviceId,
                        });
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
                    await this.runForDevice(devId, `reload-${kind}`, async resolvedDeviceId => {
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
     * 更新指定设备（或任意已连接设备）上的旧版连接器 APK；若该设备未通过 USB/ADB 连接则引导导出新版 APK 文件。
     */
    public async updateOrExportConnectorForDevice(deviceId?: string): Promise<void> {
        const apkPath = this.resolveApkPath();
        if (!fs.existsSync(apkPath)) {
            throw new Error(this.isZh ? `未找到内置 APK: ${apkPath}` : `Bundled APK not found: ${apkPath}`);
        }
        const adbPath = this.findAdbExecutable();
        if (adbPath) {
            const onlineSerials = await this.listOnlineAdbSerials().catch(() => [] as string[]);
            let targetSerial: string | undefined;
            if (deviceId) {
                const mappedSerial = this.deviceAdbSerials[deviceId];
                if (mappedSerial && onlineSerials.includes(mappedSerial)) {
                    targetSerial = mappedSerial;
                } else if (this.isManagedBuiltinEmulatorDevice(deviceId) && this.builtinEmulator && onlineSerials.includes(this.builtinEmulator.serial)) {
                    targetSerial = this.builtinEmulator.serial;
                } else {
                    const targetDev = this.devices.find(d => d.id === deviceId);
                    const rawName = (this.rawDeviceNamesById.get(deviceId) || targetDev?.name || '').trim().toLowerCase();
                    if (rawName) {
                        const occupiedSerials = new Set(
                            Object.entries(this.deviceAdbSerials)
                                .filter(([id, s]) => id !== deviceId && onlineSerials.includes(s))
                                .map(([, s]) => s)
                        );
                        for (const serial of onlineSerials) {
                            if (occupiedSerials.has(serial)) {
                                continue;
                            }
                            const model = (await this.queryAdbDeviceModelName(adbPath, serial)).trim().toLowerCase();
                            if (model && model === rawName) {
                                targetSerial = serial;
                                break;
                            }
                        }
                    }
                }
            } else if (onlineSerials.length > 0) {
                targetSerial = onlineSerials[0];
            }
            if (targetSerial) {
                await this.installApkViaAdb(targetSerial);
                vscode.window.showInformationMessage(
                    this.isZh
                        ? `已通过 USB/ADB 将连接器更新至新版 ${APK_FILENAME}`
                        : `Updated mobile connector via ADB to ${APK_FILENAME}`
                );
                return;
            }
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
        this.streamServer.dispose();
        this.daemonControl.dispose();
        this.cancelControl.dispose();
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
            this.devices = (data.devices as NlkDeviceSummary[]).map(dev => {
                const rawName = dev.name || '';
                this.rawDeviceNamesById.set(dev.id, rawName);
                const mappedSerial = this.deviceAdbSerials[dev.id] || '';
                const isRemotePc = isRemoteWindowsPcDevice(dev);
                const isBuiltinSdk = !isRemotePc && /\bsdk_gphone/i.test(rawName);
                const isEmulator =
                    !isRemotePc &&
                    (isBuiltinSdk ||
                        /\b(?:emulator|generic_x86|android sdk built for|vbox86p)\b/i.test(rawName) ||
                        /^(?:emulator-\d+|127\.0\.0\.1:\d+|localhost:\d+)$/i.test(mappedSerial));
                const agentOutdated = Boolean(!isRemotePc && dev.online && isConnectorAgentOutdated(dev.agent_version));
                const route = dev.online
                    ? classifyNlkDeviceRoute(dev.route, dev.remote, isEmulator)
                    : dev.route;
                return {
                    ...dev,
                    route,
                    name: isBuiltinSdk ? emuDisplayName : rawName,
                    isRemotePc,
                    isEmulator,
                    agentOutdated,
                };
            });
            for (const dev of this.devices) {
                if (dev.online && dev.agentOutdated && !this.notifiedOutdatedDeviceIds.has(dev.id)) {
                    this.notifiedOutdatedDeviceIds.add(dev.id);
                    const verTag = dev.agent_version ? `v${dev.agent_version.replace(/^v/i, '')}` : '旧版';
                    const actionLabel = this.isZh ? '立即更新 / 导出 APK' : 'Update / Export APK';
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

    private isRunningDaemonOutdated(nlkPath: string): boolean {
        if (!this.daemonRunning || this.daemonStartedAtMs <= 0) {
            return false;
        }
        try {
            const stat = fs.statSync(nlkPath);
            return stat.mtimeMs > this.daemonStartedAtMs + 1000;
        } catch {
            return false;
        }
    }

    private async persistUsbPairedDeviceIds(): Promise<void> {
        await this.context.workspaceState.update(USB_PAIRED_DEVICES_KEY, [...this.usbPairedDeviceIds]);
    }

    private async syncObservedUsbDevices(): Promise<void> {
        let changed = false;
        for (const dev of this.devices) {
            if (dev.online && dev.route === 'usb') {
                if (!this.usbPairedDeviceIds.has(dev.id)) {
                    this.usbPairedDeviceIds.add(dev.id);
                    changed = true;
                }
            } else if (
                dev.online &&
                (dev.route === 'lan' || dev.route === 'remote') &&
                !this.usbPairingActive
            ) {
                // 设备已改走局域网连接且未在进行 USB 配对：释放 USB 绑定标记以便自动关闭闲置隧道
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
        const shouldPollStatus = !this.disposed && this.activePollSources.size > 0;
        if (shouldPollStatus && !this.statusPollTimer) {
            this.statusPollTimer = setInterval(() => {
                void this.refreshStatus(false);
            }, STATUS_POLL_INTERVAL_MS);
            this.statusPollTimer.unref?.();
        } else if (!shouldPollStatus && this.statusPollTimer) {
            clearInterval(this.statusPollTimer);
            this.statusPollTimer = undefined;
        }

        const hasLiveAndroidGame = !this.disposed && this.devices.some(
            d => d.online && isNlkGamePhaseLive(d.game?.phase)
        );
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
        for (const device of this.devices) {
            const sessionId = `netherlink-${device.id}`;
            if (device.online && isNlkGamePhaseLive(device.game?.phase)) {
                seenLiveIds.add(sessionId);
                this.activeExternalSessions.add(sessionId);
                let assignedLabel = this.sessionLabelsByDevice.get(device.id);
                if (!assignedLabel) {
                    assignedLabel = this.processManager.allocateIndexedLabel(modBaseName);
                    this.sessionLabelsByDevice.set(device.id, assignedLabel);
                }
                const isManagedEmu = this.isManagedBuiltinEmulatorDevice(device.id);
                const dockedByDefault = isManagedEmu ? !emuWindowShown : true;
                this.processManager.ensureExternalSession(
                    sessionId,
                    assignedLabel,
                    () => {
                        void this.stopGame(device.id).catch(err => {
                            vscode.window.showErrorMessage(String(err instanceof Error ? err.message : err));
                        });
                    },
                    {
                        platform: device.isRemotePc ? 'remote_pc' : device.isEmulator ? 'emulator' : 'phone',
                        dockedByDefault,
                    }
                );
            } else if (this.activeExternalSessions.has(sessionId)) {
                this.activeExternalSessions.delete(sessionId);
                this.sessionLabelsByDevice.delete(device.id);
                this.logCursors.delete(device.id);
                this.cachedRotations.delete(device.id);
                this.processManager.markExternalSessionExited(sessionId, 0);
            }
        }

        for (const oldId of [...this.activeExternalSessions]) {
            if (!seenLiveIds.has(oldId)) {
                this.activeExternalSessions.delete(oldId);
                const devId = oldId.startsWith('netherlink-') ? oldId.slice('netherlink-'.length) : '';
                if (devId) {
                    this.sessionLabelsByDevice.delete(devId);
                }
                this.processManager.markExternalSessionExited(oldId, 0);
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
        configured: boolean;
        offlineStatus: RemotePcAgentStatus | null;
    } {
        const home = this.resolvePcAgentHomeDir();
        const daemonJsonPath = path.join(home, 'daemon.json');
        const configJsonPath = path.join(home, 'config.json');
        const hasDaemonJson = fs.existsSync(daemonJsonPath);
        if (!fs.existsSync(configJsonPath)) {
            return { hasDaemonJson, configured: false, offlineStatus: null };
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
            return { hasDaemonJson, configured: false, offlineStatus: null };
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
        if (autoStartIfConfigured && localState.configured && !localState.hasDaemonJson) {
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
            return devicesOut.stdout
                .split(/\r?\n/)
                .map(l => l.trim())
                .filter(l => l && !l.startsWith('List of devices') && !l.startsWith('*'))
                .map(l => l.split(/\s+/))
                .filter(parts => parts.length >= 2 && parts[1] === 'device')
                .map(parts => parts[0]);
        } catch {
            return [];
        }
    }

    private async recordDeviceAdbSerial(deviceId: string, serial: string): Promise<void> {
        if (!deviceId || !serial || this.deviceAdbSerials[deviceId] === serial) {
            return;
        }
        this.deviceAdbSerials[deviceId] = serial;
        await this.context.workspaceState.update(DEVICE_ADB_SERIAL_MAP_KEY, this.deviceAdbSerials);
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
                    // 已配对设备暂处于离线：先尝试建好 USB 隧道等待其凭据自动重连，若未恢复再执行静默重新配对
                    this.ensurePersistentDaemonIfNeeded();
                    const port = this.resolveCurrentListenPort();
                    await this.execBinary(adbPath, ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`], 6000).catch(
                        () => undefined
                    );
                    await this.runNlk<NlkUsbStatus>(['usb', 'on'], { timeoutMs: 10_000 }).catch(() => undefined);
                    await new Promise(resolve => setTimeout(resolve, 1400));
                    const checkRes = await this.runNlk<Record<string, unknown>>(['daemon', 'status'], {
                        timeoutMs: 4000,
                    }).catch(() => null);
                    if (checkRes?.envelope?.data) {
                        this.applyDaemonStatusPayload(checkRes.envelope.data);
                        this.emitState();
                    }
                    const refreshed = this.devices.find(d => d.id === existingDev.id);
                    if (refreshed?.online) {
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

        // 若目标设备上已安装的连接器版本低于当前随附 APK（如旧版缺少 silent 静默配对能力），先自动热升级 APK
        const bundledApk = this.resolveApkPath();
        if (fs.existsSync(bundledApk)) {
            const dumpOut = await this.execBinary(
                adbPath,
                ['-s', serial, 'shell', 'dumpsys', 'package', NETHERLINK_ANDROID_PACKAGE],
                8000
            ).catch(() => null);
            const installedVer = dumpOut ? parseDumpsysPackageVersionCode(dumpOut.stdout) : null;
            if (installedVer !== null && installedVer < BUNDLED_NETHERLINK_VERSION_CODE) {
                await this.execBinary(adbPath, ['-s', serial, 'install', '-r', bundledApk], 90_000).catch(
                    () => undefined
                );
            }
        }

        // 预先通过 ADB 静默授予连接器悬浮窗、通知与省电白名单权限
        await this.execBinary(
            adbPath,
            [
                '-s',
                serial,
                'shell',
                `appops set ${NETHERLINK_ANDROID_PACKAGE} SYSTEM_ALERT_WINDOW allow; appops set ${NETHERLINK_ANDROID_PACKAGE} POST_NOTIFICATIONS allow; dumpsys deviceidle whitelist +${NETHERLINK_ANDROID_PACKAGE}`,
            ],
            8000
        ).catch(() => undefined);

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
        const sent = await this.execBinary(
            adbPath,
            [
                '-s',
                serial,
                'shell',
                `am start -a android.intent.action.VIEW -n ${NETHERLINK_LAUNCHER_COMPONENT} --ez silent_pair true --ez background_finish true -d ${quotedUri}`,
            ],
            12_000
        ).catch(() => null);
        if (!sent || sent.exitCode !== 0) {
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
                    await this.context.workspaceState.update(DEVICE_ADB_SERIAL_MAP_KEY, this.deviceAdbSerials);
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
            const isLegacyOutdated = isConnectorAgentOutdated(info.agentVersion);
            const primaryPkg = isLegacyOutdated ? LEGACY_MCDK_ANDROID_PACKAGE : NETHERLINK_ANDROID_PACKAGE;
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
                child.stdin.end(stdinText, 'utf8');
            }
        });
    }

    private emitState(): void {
        if (!this.disposed) {
            this.stateEmitter.fire(this.getSnapshot());
        }
    }
}
