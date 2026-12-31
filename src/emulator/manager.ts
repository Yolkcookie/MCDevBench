import * as cp from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    downloadWithMirrorFallback,
    extractZipArchive,
    resolveRuntimeComponentCandidateUrls,
    slimEmulatorDirectory,
} from './downloader';
import { manageEmulatorWindowsNative } from './nativeWindow';
import {
    BuiltinEmulatorSnapshot,
    EMULATOR_PRESET_SPECS,
    EmulatorComponentStatus,
    EmulatorDevicePreset,
    EmulatorGpuMode,
    EmulatorPreflightReport,
    EmulatorProvisionProgress,
    EmulatorProvisionState,
    EmulatorVmState,
} from './types';
import {
    MCDEV_ROOT_SETTING_KEY,
    getMcdevSetting,
    updateMcdevSetting,
} from '../config';
import { isRemoteNameActive } from '../utils/remoteUri';
import {
    BUNDLED_NETHERLINK_APK_NAME,
    BUNDLED_NETHERLINK_VERSION_CODE,
    LEGACY_MCDK_ANDROID_PACKAGE,
    NETHERLINK_ADB_CONTROL_RECEIVER_COMPONENT,
    NETHERLINK_ADB_WAKE_ACTION,
    NETHERLINK_ANDROID_PACKAGE,
    isApkSignatureConflictError,
    parseDumpsysPackageVersionCode,
} from '../netherlink/protocol';
import {
    buildEmptyExt4Image,
    clearExt4EncryptFlag,
    hasValidExt4Superblock,
    readExt4FilesystemBytes,
    setExt4EncryptFlag,
} from './userdataExt4';
import {
    EmulatorPhysicalQuadrant,
    buildAndroidBootRepairShellCommand,
    buildAndroidProvisionSettingsCommand,
    buildEmulatorLaunchArgs,
    buildPostBootAppRepairShellCommand,
    computeEmulatorRotateSteps,
    detectZygoteCrashProgress,
    diagnoseAndroidBootCrashLog,
    diagnosePostBootAppCrashLog,
    needsEmulatorChineseLocaleSetup,
    parseEmulatorAccelerationQuadrant,
} from './bootRepair';

const RUNTIME_DIR_STATE_KEY = 'emulator.runtimeDir';
const PRESET_STATE_KEY = 'emulator.devicePreset';
const GPU_MODE_STATE_KEY = 'emulator.gpuMode';
const WINDOW_VISIBLE_STATE_KEY = 'emulator.windowVisible';
const PORT_STATE_KEY = 'emulator.lastPort';
const CONNECTOR_UNINSTALLED_BY_USER_KEY = 'emulator.connectorUninstalledByUser';
const MCTEST_INSTALLED_CACHE_KEY = 'emulator.cachedMcTestInstalled';
const PREFLIGHT_CACHE_STATE_KEY = 'emulator.cachedPreflight';
const EMU_VERSION_CACHE_STATE_KEY = 'emulator.cachedEmulatorVersion';
const AVD_NAME = 'android_15';
const LEGACY_AVD_NAMES = ['mcdk_android_15', 'mcdk_emulator'] as const;
const SNAPSHOT_NAME = 'mcdk_quickboot';
const DEFAULT_DATA_PARTITION_MB = 8192;
const MIN_SYSIMG_BYTES = 300 * 1024 * 1024;
const NETHERLINK_PACKAGE = NETHERLINK_ANDROID_PACKAGE;
const MCTEST_PACKAGE = 'com.netease.mctest';
const BUNDLED_APK_NAME = BUNDLED_NETHERLINK_APK_NAME;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function formatAndroidVersionLabel(apiLevel: number): string {
    switch (apiLevel) {
        case 35:
            return 'Android 15';
        case 34:
            return 'Android 14';
        case 33:
            return 'Android 13';
        case 32:
        case 31:
            return 'Android 12';
        case 30:
            return 'Android 11';
        default:
            return `Android (API ${apiLevel})`;
    }
}

function isTcpPortOpen(port: number, timeoutMs = 150): Promise<boolean> {
    return new Promise(resolve => {
        const sock = net.connect({ host: '127.0.0.1', port });
        let settled = false;
        const finish = (ok: boolean) => {
            if (settled) {
                return;
            }
            settled = true;
            try {
                sock.destroy();
            } catch {
                // ignore
            }
            resolve(ok);
        };
        sock.setTimeout(timeoutMs, () => finish(false));
        sock.once('connect', () => finish(true));
        sock.once('error', () => finish(false));
    });
}

async function findFreeEmulatorPort(startEvenPort = 5554): Promise<number> {
    for (let port = startEvenPort; port <= 5620; port += 2) {
        const [consoleBusy, adbBusy] = await Promise.all([
            isTcpPortOpen(port, 100),
            isTcpPortOpen(port + 1, 100),
        ]);
        if (!consoleBusy && !adbBusy) {
            return port;
        }
    }
    return startEvenPort;
}

function toWindowsShortPath(targetPath: string): string {
    if (process.platform !== 'win32' || !targetPath || /^[\x20-\x7e]*$/.test(targetPath)) {
        return targetPath;
    }
    try {
        const res = cp.spawnSync(
            'cmd.exe',
            ['/d', '/c', `for %I in ("${targetPath}") do @echo %~sI`],
            { encoding: 'utf8', windowsHide: true, timeout: 4000 }
        );
        const out = (res.stdout || '').trim();
        if (res.status === 0 && out && fs.existsSync(out)) {
            return out;
        }
    } catch {
        // ignore
    }
    return targetPath;
}

export class BuiltinEmulatorManager implements vscode.Disposable {
    private readonly stateEmitter = new vscode.EventEmitter<BuiltinEmulatorSnapshot>();
    private readonly bootReadyEmitter = new vscode.EventEmitter<{ serial: string; adbPath: string }>();
    private readonly connectorInstalledEmitter = new vscode.EventEmitter<{ serial: string; adbPath: string }>();
    private readonly windowVisibleEmitter = new vscode.EventEmitter<boolean>();
    private readonly reloadWorldEmitter = new vscode.EventEmitter<void>();
    private readonly configDisposable: vscode.Disposable;

    private provisionAbort?: AbortController;
    private emulatorChild?: cp.ChildProcess;
    private windowSweepTimer?: NodeJS.Timeout;
    private bootSweepTimer?: NodeJS.Timeout;
    private startupLightCheckTimer?: NodeJS.Timeout;
    private refreshInFlightPromise?: Promise<BuiltinEmulatorSnapshot>;
    private preflightCheckedInSession = false;
    private cachedEmulatorVersion?: string;
    private disposed = false;

    private runtimeDir: string;
    private provisionState: EmulatorProvisionState = 'checking';
    private components: EmulatorComponentStatus = {
        adbReady: false,
        emulatorReady: false,
        systemImageReady: false,
    };
    private progress: EmulatorProvisionProgress | null = null;
    private preflight: EmulatorPreflightReport | null = null;
    private vmState: EmulatorVmState = 'stopped';
    private port = 5554;
    private qemuPid = 0;
    private windowVisible: boolean;
    private preset: EmulatorDevicePreset;
    private gpuMode: EmulatorGpuMode;
    private netherLinkInstalled = false;
    private mcTestInstalled = false;
    private busyAction: string | null = null;
    private bootStopRequested = false;
    private bootInFlightPromise?: Promise<void>;
    private rotatedToLandscapeByGame = false;
    private orientationSyncInFlight?: Promise<void>;
    private lastMessage?: string;
    private lastError?: string;

    public readonly onDidChangeState = this.stateEmitter.event;
    public readonly onDidBootReady = this.bootReadyEmitter.event;
    public readonly onDidInstallConnector = this.connectorInstalledEmitter.event;
    public readonly onDidChangeWindowVisible = this.windowVisibleEmitter.event;
    public readonly onDidRequestReloadWorld = this.reloadWorldEmitter.event;

    constructor(private readonly context: vscode.ExtensionContext) {
        this.runtimeDir = this.resolveInitialRuntimeDir();
        const savedPreset = context.globalState.get<EmulatorDevicePreset>(PRESET_STATE_KEY, 'mid');
        this.preset = savedPreset === 'low' || savedPreset === 'mid' || savedPreset === 'high' ? savedPreset : 'mid';

        const savedGpu = context.globalState.get<EmulatorGpuMode>(GPU_MODE_STATE_KEY, 'auto');
        this.gpuMode =
            savedGpu === 'host' || savedGpu === 'swangle_indirect' || savedGpu === 'swiftshader_indirect'
                ? savedGpu
                : 'auto';

        // 默认隐藏独立模拟器窗口并走 VS Code 内嵌标签视口，避免历史残留弹出状态导致启动时弹窗
        this.windowVisible = false;
        void context.globalState.update(WINDOW_VISIBLE_STATE_KEY, false);
        const savedPort = context.globalState.get<number>(PORT_STATE_KEY, 5554);
        if (Number.isInteger(savedPort) && savedPort >= 5554 && savedPort <= 5680 && savedPort % 2 === 0) {
            this.port = savedPort;
        }
        const savedPreflight = context.globalState.get<EmulatorPreflightReport | null>(PREFLIGHT_CACHE_STATE_KEY, null);
        if (savedPreflight && typeof savedPreflight === 'object' && typeof savedPreflight.cpuName === 'string') {
            this.preflight = savedPreflight;
        }
        const savedEmuVer = context.globalState.get<string>(EMU_VERSION_CACHE_STATE_KEY, '');
        if (savedEmuVer) {
            this.cachedEmulatorVersion = savedEmuVer;
        }
        this.mcTestInstalled = context.globalState.get<boolean>(MCTEST_INSTALLED_CACHE_KEY, false);

        // 启动同步阶段先用纯文件检查立刻确定就绪态，避免侧边栏长期显示 checking 且零子进程开销
        if (this.isSupported) {
            const fastComp = this.inspectComponentsFastSync(this.runtimeDir);
            this.components = fastComp;
            this.provisionState =
                fastComp.adbReady && fastComp.emulatorReady && fastComp.systemImageReady
                    ? 'ready'
                    : 'not_installed';
        } else {
            this.provisionState = 'not_installed';
        }

        this.configDisposable = vscode.workspace.onDidChangeConfiguration(evt => {
            if (evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY)) {
                const configured = this.getConfiguredRuntimeDir();
                if (configured && configured !== this.runtimeDir) {
                    this.runtimeDir = configured;
                    this.preflightCheckedInSession = false;
                    void this.refreshEnvironmentLight();
                }
            }
        });

        // 延迟执行轻量运行态探测（仅探测本地端口是否开启，不在启动期拉起 PowerShell WMI / emulator.exe 子进程）
        this.startupLightCheckTimer = setTimeout(() => {
            this.startupLightCheckTimer = undefined;
            void this.refreshEnvironmentLight();
        }, 650);
        this.startupLightCheckTimer.unref?.();
    }

    public get isSupported(): boolean {
        return process.platform === 'win32' && process.arch === 'x64';
    }

    public get isZh(): boolean {
        return vscode.env.language.toLowerCase().startsWith('zh');
    }

    public get serial(): string {
        return `emulator-${this.port}`;
    }

    public getResolvedAdbPath(): string | undefined {
        if (this.components.adbPath && fs.existsSync(this.components.adbPath)) {
            return this.components.adbPath;
        }
        const candidate = path.join(this.runtimeDir, 'platform-tools', 'adb.exe');
        return fs.existsSync(candidate) ? candidate : undefined;
    }

    public getSnapshot(): BuiltinEmulatorSnapshot {
        const spec = EMULATOR_PRESET_SPECS[this.preset];
        return {
            supported: this.isSupported,
            runtimeDir: this.runtimeDir,
            provisionState: this.provisionState,
            components: { ...this.components },
            progress: this.progress ? { ...this.progress } : null,
            preflight: this.preflight ? { ...this.preflight } : null,
            vmState: this.vmState,
            serial: this.serial,
            qemuPid: this.qemuPid,
            windowVisible: this.windowVisible,
            preset: this.preset,
            cores: spec.cores,
            memoryMB: spec.memoryMB,
            dataPartitionMB: DEFAULT_DATA_PARTITION_MB,
            gpuMode: this.gpuMode,
            netherLinkInstalled: this.netherLinkInstalled,
            mcTestInstalled: this.mcTestInstalled,
            busyAction: this.busyAction,
            lastMessage: this.lastMessage,
            lastError: this.lastError,
        };
    }

    /**
     * 清除模拟器卡片上的错误提示。
     */
    public clearError(): void {
        if (this.lastError !== undefined) {
            this.lastError = undefined;
            this.emitState();
        }
    }

    /**
     * 启动期零重型子进程的轻量环境探测：
     * 仅检查运行时组件文件就位情况与本地模拟器 TCP 端口（端口未开放时绝不拉起 PowerShell WMI、emulator.exe 或 adb.exe）。
     */
    public async refreshEnvironmentLight(): Promise<BuiltinEmulatorSnapshot> {
        if (!this.isSupported || this.disposed) {
            this.provisionState = 'not_installed';
            this.emitState();
            return this.getSnapshot();
        }
        const components = this.inspectComponentsFastSync(this.runtimeDir);
        this.components = components;
        if (this.provisionState !== 'provisioning') {
            this.provisionState =
                components.adbReady && components.emulatorReady && components.systemImageReady
                    ? 'ready'
                    : 'not_installed';
        }
        await this.reconcileRunningState(false);
        if (this.vmState === 'stopped') {
            this.migrateLegacyAvdIfNeeded(
                path.join(this.runtimeDir, 'avd'),
                components.systemImageApi ?? 35
            );
        }
        this.emitState();
        return this.getSnapshot();
    }

    /**
     * 当用户在侧边栏展开「安卓模拟器」卡片时按需触发一次硬件加速与磁盘余量预检（本会话内已刷新过则复用缓存）。
     */
    public async ensurePreflightInitialized(): Promise<BuiltinEmulatorSnapshot> {
        if (this.preflightCheckedInSession && this.preflight) {
            return this.getSnapshot();
        }
        return this.refreshEnvironment();
    }

    public async refreshEnvironment(): Promise<BuiltinEmulatorSnapshot> {
        if (!this.isSupported || this.disposed) {
            this.provisionState = 'not_installed';
            this.emitState();
            return this.getSnapshot();
        }
        if (this.refreshInFlightPromise) {
            return this.refreshInFlightPromise;
        }
        const task = this.doRefreshEnvironmentFull().finally(() => {
            if (this.refreshInFlightPromise === task) {
                this.refreshInFlightPromise = undefined;
            }
        });
        this.refreshInFlightPromise = task;
        return task;
    }

    private async doRefreshEnvironmentFull(): Promise<BuiltinEmulatorSnapshot> {
        if (this.provisionState !== 'provisioning' && !this.preflight) {
            this.provisionState = 'checking';
            this.emitState();
        }

        const components = await this.inspectComponents(this.runtimeDir);
        this.components = components;
        if (components.emulatorVersion && components.emulatorVersion !== this.cachedEmulatorVersion) {
            this.cachedEmulatorVersion = components.emulatorVersion;
            void this.context.globalState.update(EMU_VERSION_CACHE_STATE_KEY, components.emulatorVersion);
        }

        if (this.provisionState !== 'provisioning') {
            this.provisionState =
                components.adbReady && components.emulatorReady && components.systemImageReady
                    ? 'ready'
                    : 'not_installed';
        }

        const preflight = await this.collectPreflight(this.runtimeDir, components.emulatorPath);
        this.preflight = preflight;
        this.preflightCheckedInSession = true;
        void this.context.globalState.update(PREFLIGHT_CACHE_STATE_KEY, preflight);

        // 探测是否有已在运行中的本机模拟器实例可接管
        await this.reconcileRunningState(true);
        if (this.vmState === 'stopped') {
            this.migrateLegacyAvdIfNeeded(
                path.join(this.runtimeDir, 'avd'),
                components.systemImageApi ?? 35
            );
        }

        this.emitState();
        return this.getSnapshot();
    }

    public async browseAndSetRuntimeDir(): Promise<void> {
        if (this.vmState === 'running' || this.vmState === 'starting') {
            throw new Error(
                this.isZh
                    ? '请先停止运行中的安卓模拟器，再切换运行时目录'
                    : 'Stop the running Android emulator before changing runtime directory'
            );
        }
        const defaultUri = fs.existsSync(this.runtimeDir)
            ? vscode.Uri.file(this.runtimeDir)
            : vscode.Uri.file(path.dirname(this.runtimeDir));

        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            defaultUri,
            openLabel: this.isZh ? '选择模拟器运行时目录' : 'Select Emulator Runtime Directory',
            title: this.isZh
                ? '选择安卓模拟器与系统镜像存放目录（建议预留 10 GB+ 空间，可选已有 Android SDK 目录）'
                : 'Select Android Emulator Runtime Directory (10 GB+ free space recommended)',
        });
        if (!picked || picked.length === 0) {
            return;
        }
        this.runtimeDir = picked[0].fsPath;
        await this.context.globalState.update(RUNTIME_DIR_STATE_KEY, this.runtimeDir);
        await updateMcdevSetting('androidEmulator.runtimeDir', this.runtimeDir, '');
        this.lastError = undefined;
        await this.refreshEnvironment();
    }

    public async setPreset(preset: EmulatorDevicePreset): Promise<void> {
        if (preset !== 'low' && preset !== 'mid' && preset !== 'high') {
            return;
        }
        if (this.vmState === 'running' || this.vmState === 'starting' || this.vmState === 'stopping') {
            throw new Error(
                this.isZh
                    ? '请先停止安卓模拟器后再修改机型档位'
                    : 'Stop the Android emulator before changing hardware preset'
            );
        }
        this.preset = preset;
        await this.context.globalState.update(PRESET_STATE_KEY, preset);
        this.emitState();
    }

    public async setGpuMode(mode: EmulatorGpuMode): Promise<void> {
        if (!['auto', 'host', 'swangle_indirect', 'swiftshader_indirect'].includes(mode)) {
            return;
        }
        this.gpuMode = mode;
        await this.context.globalState.update(GPU_MODE_STATE_KEY, mode);
        this.emitState();
    }

    public async setWindowVisible(visible: boolean, focusWhenShown = true): Promise<void> {
        // Remote-SSH 等远程宿主下远端桌面窗口对本地用户不可见，始终保持远端 QEMU 窗口隐藏并走流视口
        const effectiveVisible = isRemoteNameActive(vscode.env.remoteName) ? false : visible;
        const changed = this.windowVisible !== effectiveVisible;
        this.windowVisible = effectiveVisible;
        await this.context.globalState.update(WINDOW_VISIBLE_STATE_KEY, effectiveVisible);
        if (this.vmState === 'running' || this.vmState === 'starting') {
            const res = await manageEmulatorWindowsNative(
                this.context.extensionPath,
                this.runtimeDir,
                !effectiveVisible,
                effectiveVisible && focusWhenShown
            );
            if (res && res.qemuPid > 0) {
                this.qemuPid = res.qemuPid;
            }
            if (res?.stopRequested) {
                this.handleOverlayStopRequest();
            } else if (res?.hideRequested && effectiveVisible) {
                this.handleOverlayHideRequest();
            }
        }
        if (this.vmState === 'running') {
            if (this.windowSweepTimer) {
                clearInterval(this.windowSweepTimer);
                this.windowSweepTimer = undefined;
            }
            this.startSteadyWindowSweep();
        }
        if (changed) {
            this.windowVisibleEmitter.fire(effectiveVisible);
        }
        this.emitState();
    }

    /**
     * 解析并返回当前运行中安卓模拟器的真实 QEMU 进程 PID（供原生窗口内嵌停靠引擎绑定主窗口）。
     */
    public async ensureResolvedQemuPid(): Promise<number> {
        if (this.qemuPid > 0 && (this.vmState === 'running' || this.vmState === 'starting')) {
            return this.qemuPid;
        }
        if (!this.isSupported || (this.vmState !== 'running' && this.vmState !== 'starting')) {
            return 0;
        }
        const res = await manageEmulatorWindowsNative(
            this.context.extensionPath,
            this.runtimeDir,
            !this.windowVisible
        );
        if (res && res.qemuPid > 0) {
            this.qemuPid = res.qemuPid;
        }
        return this.qemuPid;
    }

    private async queryPhysicalQuadrant(adbExe: string): Promise<EmulatorPhysicalQuadrant | null> {
        const res = await this.execCommand(
            adbExe,
            ['-s', this.serial, 'emu', 'sensor', 'get', 'acceleration'],
            3000
        ).catch(() => null);
        if (!res || res.exitCode !== 0) {
            return null;
        }
        return parseEmulatorAccelerationQuadrant(res.stdout);
    }

    /**
     * 实时切换安卓模拟器的媒体游戏音轨（STREAM_MUSIC）静音状态，供跨端视口工具栏喇叭按钮直接联动控制。
     */
    public async setGameAudioMuted(muted: boolean): Promise<void> {
        if (!this.isSupported || this.disposed || this.vmState !== 'running') {
            return;
        }
        const adbExe = this.getResolvedAdbPath();
        if (!adbExe) {
            return;
        }
        const cmd = `am broadcast -a dev.netherlink.agent.ADB_AUDIO -n ${NETHERLINK_ADB_CONTROL_RECEIVER_COMPONENT} --include-stopped-packages --ez muted ${muted ? 'true' : 'false'}`;
        await this.execCommand(adbExe, ['-s', this.serial, 'shell', cmd], 5000).catch(() => undefined);
    }

    /**
     * 在安卓模拟器进入/退出 Minecraft 及开机/存快照时，基于 QEMU 物理重力加速度传感器 4 象限真值同步窗口方向：
     * - 进入游戏（wantLandscape = true）：精确旋转至正立横屏象限（1 或 3），绝不因内嵌 SetWindowPos 宽高变化而误触发重复旋转；
     * - 退出游戏或桌面归位（wantLandscape = false）：精确计算 (4 - quadrant) % 4 步归位至 0° 标准正立竖屏（自动纠正 180° 倒立状态）。
     */
    public async ensureGameLandscapeWindow(wantLandscape: boolean): Promise<void> {
        if (!this.isSupported || this.disposed || this.vmState !== 'running') {
            if (this.vmState !== 'running') {
                this.rotatedToLandscapeByGame = false;
            }
            return;
        }
        while (this.orientationSyncInFlight) {
            await this.orientationSyncInFlight.catch(() => undefined);
        }
        const task = (async () => {
            if (this.disposed || this.vmState !== 'running') {
                return;
            }
            const adbExe = this.getResolvedAdbPath();
            if (!adbExe) {
                return;
            }
            const initialWin = await manageEmulatorWindowsNative(
                this.context.extensionPath,
                this.runtimeDir,
                !this.windowVisible
            );
            if (initialWin && initialWin.qemuPid > 0) {
                this.qemuPid = initialWin.qemuPid;
            }

            const quadrant = await this.queryPhysicalQuadrant(adbExe);
            let steps = 0;
            if (quadrant !== null) {
                steps = computeEmulatorRotateSteps(quadrant, wantLandscape);
            } else if (initialWin && initialWin.emuWidth > 0 && initialWin.emuHeight > 0) {
                // 极端旧版无传感器查询能力时的单次宽高兜底
                if (wantLandscape && !this.rotatedToLandscapeByGame && initialWin.emuHeight > initialWin.emuWidth + 16) {
                    steps = 1;
                } else if (!wantLandscape && this.rotatedToLandscapeByGame && initialWin.emuWidth > initialWin.emuHeight + 16) {
                    steps = 3;
                }
            }

            if (steps > 0) {
                for (let i = 0; i < steps; i++) {
                    await this.execCommand(adbExe, ['-s', this.serial, 'emu', 'rotate'], 4000).catch(
                        () => null
                    );
                    if (i + 1 < steps) {
                        await sleep(130);
                    }
                }
                // 等待 QEMU Qt6 主窗口异步完成物理姿态与窗口几何更新，防止未旋转完即被视口接管采样旧尺寸
                for (let poll = 0; poll < 12; poll++) {
                    await sleep(80);
                    if (this.disposed || this.vmState !== 'running') {
                        break;
                    }
                    const [curQ, curWin] = await Promise.all([
                        this.queryPhysicalQuadrant(adbExe),
                        manageEmulatorWindowsNative(
                            this.context.extensionPath,
                            this.runtimeDir,
                            !this.windowVisible
                        ),
                    ]);
                    if (curWin && curWin.qemuPid > 0) {
                        this.qemuPid = curWin.qemuPid;
                    }
                    const sensorMatches =
                        curQ === null ||
                        (wantLandscape ? curQ === 1 || curQ === 3 : curQ === 0);
                    const winGeomMatches =
                        !curWin ||
                        curWin.emuWidth <= 0 ||
                        curWin.emuHeight <= 0 ||
                        (wantLandscape
                            ? curWin.emuWidth > curWin.emuHeight
                            : curWin.emuHeight > curWin.emuWidth);
                    if (sensorMatches && winGeomMatches) {
                        break;
                    }
                }
            }

            this.rotatedToLandscapeByGame = wantLandscape;
        })();
        this.orientationSyncInFlight = task;
        try {
            await task;
        } finally {
            if (this.orientationSyncInFlight === task) {
                this.orientationSyncInFlight = undefined;
            }
        }
    }

    public cancelProvision(): void {
        if (this.provisionAbort) {
            this.provisionAbort.abort();
            this.provisionAbort = undefined;
        }
    }

    public async provisionRuntime(): Promise<void> {
        if (!this.isSupported) {
            throw new Error(this.isZh ? '安卓模拟器当前仅支持 Windows x64' : 'Android emulator requires Windows x64');
        }
        if (this.provisionState === 'provisioning') {
            return;
        }

        const abortController = new AbortController();
        this.provisionAbort = abortController;
        this.provisionState = 'provisioning';
        this.busyAction = 'provision';
        this.lastError = undefined;
        this.lastMessage = undefined;
        this.emitState();

        const tmpDir = path.join(this.runtimeDir, '_tmp');
        try {
            await fs.promises.mkdir(tmpDir, { recursive: true });

            // 磁盘余量守卫：完整下载 + 解压峰值约需 6 GB
            const preflight = await this.collectPreflight(this.runtimeDir);
            this.preflight = preflight;
            if (preflight.freeDiskMB > 0 && preflight.freeDiskMB < 6000) {
                throw new Error(
                    this.isZh
                        ? `目标磁盘剩余空间不足（当前仅剩 ${(preflight.freeDiskMB / 1024).toFixed(1)} GB，部署镜像与数据盘至少需 6 GB）。请先点击“更改目录”切换到空间充足的磁盘。`
                        : `Insufficient disk space (${(preflight.freeDiskMB / 1024).toFixed(1)} GB free, at least 6 GB required). Change runtime directory first.`
                );
            }

            let currentComp = await this.inspectComponents(this.runtimeDir);

            // 1. 部署 platform-tools (adb.exe)
            if (!currentComp.adbReady) {
                this.updateProgress({
                    stage: 'resolve',
                    component: 'platform-tools',
                    percent: 2,
                    downloadedBytes: 0,
                    totalBytes: 0,
                    speedBps: 0,
                    message: this.isZh ? '正在解析 Android Platform-Tools 下载源...' : 'Resolving Android Platform-Tools...',
                });
                const { urls } = await resolveRuntimeComponentCandidateUrls('platform-tools', abortController.signal);
                const zipPath = path.join(tmpDir, 'platform-tools.zip');
                await downloadWithMirrorFallback(urls, zipPath, 4 * 1024 * 1024, {
                    connections: 4,
                    signal: abortController.signal,
                    onProgress: info => {
                        this.updateProgress({
                            stage: 'download',
                            component: 'platform-tools',
                            percent: 2 + Math.round(info.percent * 0.08),
                            downloadedBytes: info.downloadedBytes,
                            totalBytes: info.totalBytes,
                            speedBps: info.speedBps,
                            message: this.isZh
                                ? `正在下载 ADB 工具 (${(info.downloadedBytes / 1048576).toFixed(1)} MB)...`
                                : `Downloading ADB tools (${(info.downloadedBytes / 1048576).toFixed(1)} MB)...`,
                        });
                    },
                });
                this.updateProgress({
                    stage: 'extract',
                    component: 'platform-tools',
                    percent: 11,
                    downloadedBytes: 0,
                    totalBytes: 0,
                    speedBps: 0,
                    message: this.isZh ? '正在解压 ADB 工具...' : 'Extracting ADB tools...',
                });
                await this.extractArchiveAtomically(zipPath, path.join(tmpDir, 'extract-pt'), this.runtimeDir, abortController.signal);
                await fs.promises.rm(zipPath, { force: true }).catch(() => undefined);
            }

            // 2. 部署 Google 官方 Android Emulator 并自动裁剪异构冗余
            currentComp = await this.inspectComponents(this.runtimeDir);
            if (!currentComp.emulatorReady) {
                this.updateProgress({
                    stage: 'resolve',
                    component: 'emulator',
                    percent: 13,
                    downloadedBytes: 0,
                    totalBytes: 0,
                    speedBps: 0,
                    message: this.isZh ? '正在解析 Android Emulator 引擎...' : 'Resolving Android Emulator engine...',
                });
                const { urls } = await resolveRuntimeComponentCandidateUrls('emulator', abortController.signal);
                const zipPath = path.join(tmpDir, 'emulator.zip');
                await downloadWithMirrorFallback(urls, zipPath, 150 * 1024 * 1024, {
                    connections: 8,
                    signal: abortController.signal,
                    onProgress: info => {
                        this.updateProgress({
                            stage: 'download',
                            component: 'emulator',
                            percent: 14 + Math.round(info.percent * 0.24),
                            downloadedBytes: info.downloadedBytes,
                            totalBytes: info.totalBytes,
                            speedBps: info.speedBps,
                            message: this.isZh
                                ? `正在下载安卓模拟器引擎 (${(info.downloadedBytes / 1048576).toFixed(0)}/${(info.totalBytes / 1048576).toFixed(0)} MB)...`
                                : `Downloading emulator engine (${(info.downloadedBytes / 1048576).toFixed(0)}/${(info.totalBytes / 1048576).toFixed(0)} MB)...`,
                        });
                    },
                });
                this.updateProgress({
                    stage: 'extract',
                    component: 'emulator',
                    percent: 39,
                    downloadedBytes: 0,
                    totalBytes: 0,
                    speedBps: 0,
                    message: this.isZh ? '正在解压并裁剪模拟器引擎冗余架构...' : 'Extracting & slimming emulator engine...',
                });
                await this.extractArchiveAtomically(zipPath, path.join(tmpDir, 'extract-emu'), this.runtimeDir, abortController.signal);
                await fs.promises.rm(zipPath, { force: true }).catch(() => undefined);
                const savedBytes = await slimEmulatorDirectory(path.join(this.runtimeDir, 'emulator'));
                if (savedBytes > 0) {
                    this.lastMessage = this.isZh
                        ? `已自动精简异构 QEMU 组件 ${(savedBytes / 1048576).toFixed(0)} MB`
                        : `Slimmed unused QEMU binaries by ${(savedBytes / 1048576).toFixed(0)} MB`;
                }
            }

            // 3. 部署 Android 15 (API 35) Google APIs x86_64 系统镜像（含官方 ARM64 转译）
            currentComp = await this.inspectComponents(this.runtimeDir);
            if (!currentComp.systemImageReady) {
                this.updateProgress({
                    stage: 'resolve',
                    component: 'system-image',
                    percent: 42,
                    downloadedBytes: 0,
                    totalBytes: 0,
                    speedBps: 0,
                    message: this.isZh
                        ? '正在获取 Android 15 (ARM64 转译) 系统镜像源...'
                        : 'Resolving Android 15 (ARM64 translation) system image...',
                });
                const resolved = await resolveRuntimeComponentCandidateUrls('system-image', abortController.signal);
                const api = resolved.apiLevel ?? 35;
                const androidLabel = formatAndroidVersionLabel(api);
                const tag = resolved.tag ?? 'google_apis';
                const zipPath = path.join(tmpDir, `sysimg-${api}.zip`);
                await downloadWithMirrorFallback(resolved.urls, zipPath, 300 * 1024 * 1024, {
                    connections: 8,
                    signal: abortController.signal,
                    onProgress: info => {
                        this.updateProgress({
                            stage: 'download',
                            component: 'system-image',
                            percent: 44 + Math.round(info.percent * 0.44),
                            downloadedBytes: info.downloadedBytes,
                            totalBytes: info.totalBytes,
                            speedBps: info.speedBps,
                            message: this.isZh
                                ? `正在下载 ${androidLabel} 系统镜像 (${(info.downloadedBytes / 1048576).toFixed(0)}/${(info.totalBytes / 1048576).toFixed(0)} MB)...`
                                : `Downloading ${androidLabel} system image (${(info.downloadedBytes / 1048576).toFixed(0)}/${(info.totalBytes / 1048576).toFixed(0)} MB)...`,
                        });
                    },
                });
                const destSysImgParent = path.join(this.runtimeDir, 'system-images', `android-${api}`, tag);
                await fs.promises.mkdir(destSysImgParent, { recursive: true });
                this.updateProgress({
                    stage: 'extract',
                    component: 'system-image',
                    percent: 90,
                    downloadedBytes: 0,
                    totalBytes: 0,
                    speedBps: 0,
                    message: this.isZh
                        ? `正在解压 ${androidLabel} 系统镜像（约需 20~40 秒）...`
                        : `Extracting ${androidLabel} system image...`,
                });
                await this.extractArchiveAtomically(
                    zipPath,
                    path.join(tmpDir, `extract-sysimg-${api}`),
                    destSysImgParent,
                    abortController.signal
                );
                await fs.promises.rm(zipPath, { force: true }).catch(() => undefined);
            }

            await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);

            this.components = await this.inspectComponents(this.runtimeDir);
            this.preflight = await this.collectPreflight(this.runtimeDir, this.components.emulatorPath);
            if (!this.components.adbReady || !this.components.emulatorReady || !this.components.systemImageReady) {
                throw new Error(
                    this.isZh
                        ? '运行时解压完成，但关键组件校验未通过，请重试'
                        : 'Runtime extraction finished, but component verification failed'
                );
            }

            this.provisionState = 'ready';
            this.progress = null;
            this.lastMessage = undefined;
        } catch (err) {
            const isAbort = (err as Error)?.name === 'AbortError';
            this.components = await this.inspectComponents(this.runtimeDir);
            const allReady =
                this.components.adbReady && this.components.emulatorReady && this.components.systemImageReady;
            this.provisionState = allReady ? 'ready' : isAbort ? 'not_installed' : 'error';
            this.progress = null;
            if (isAbort) {
                this.lastMessage = this.isZh ? '已取消运行时下载' : 'Provisioning cancelled';
            } else {
                this.lastError = err instanceof Error ? err.message : String(err);
            }
            if (!isAbort) {
                throw err;
            }
        } finally {
            this.provisionAbort = undefined;
            this.busyAction = null;
            this.emitState();
        }
    }

    public async setupHypervisorAcceleration(): Promise<void> {
        if (!this.isSupported) {
            return;
        }
        const pickEnableWhpx = {
            id: 'whpx' as const,
            label: this.isZh
                ? '$(shield) 开启 Windows 虚拟机监控程序平台 (WHPX，推荐)'
                : '$(shield) Enable Windows Hypervisor Platform (WHPX, Recommended)',
            description: this.isZh ? '需管理员权限，开启后需重启一次电脑' : 'Requires UAC elevation & reboot',
        };
        const pickInstallAehd = {
            id: 'aehd' as const,
            label: this.isZh
                ? '$(zap) 下载并安装 Google AEHD 硬件加速驱动'
                : '$(zap) Download & Install Google AEHD Driver',
            description: this.isZh ? '免重启即装即用（需关闭内核隔离/内存完整性 HVCI）' : 'No reboot required (HVCI must be off)',
        };

        const picked = await vscode.window.showQuickPick([pickEnableWhpx, pickInstallAehd], {
            placeHolder: this.isZh
                ? '选择安卓模拟器硬件加速启用方式'
                : 'Choose hardware acceleration setup method',
        });
        if (!picked) {
            return;
        }

        if (picked.id === 'whpx') {
            const cmd =
                'Start-Process powershell.exe -Verb RunAs -ArgumentList \'-NoProfile -Command "Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All -NoRestart; Enable-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -All -NoRestart; Write-Host \"WHPX enabled. Please restart Windows.\" -ForegroundColor Green; Pause"\'';
            cp.spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', cmd], {
                windowsHide: true,
                stdio: 'ignore',
            }).unref();
            vscode.window.showInformationMessage(
                this.isZh
                    ? '请在弹出的管理员窗口确认开启 WHPX，完成后重启一次电脑即可生效。'
                    : 'Approve UAC prompt to enable WHPX, then restart Windows once.'
            );
            return;
        }

        this.busyAction = 'aehd';
        this.emitState();
        try {
            const aehdDir = path.join(this.runtimeDir, 'aehd');
            const tmpZip = path.join(this.runtimeDir, '_tmp', 'aehd.zip');
            await fs.promises.mkdir(path.dirname(tmpZip), { recursive: true });
            const { urls } = await resolveRuntimeComponentCandidateUrls('aehd');
            await downloadWithMirrorFallback(urls, tmpZip, 32 * 1024, { connections: 2 });
            await extractZipArchive(tmpZip, aehdDir);
            await fs.promises.rm(tmpZip, { force: true }).catch(() => undefined);

            const batPath = path.join(aehdDir, 'silent_install.bat');
            if (!fs.existsSync(batPath)) {
                throw new Error('silent_install.bat not found in AEHD package');
            }
            await new Promise<void>(resolve => {
                const child = cp.spawn(
                    'powershell.exe',
                    [
                        '-NoProfile',
                        '-WindowStyle',
                        'Hidden',
                        '-Command',
                        `Start-Process cmd.exe -Verb RunAs -Wait -WorkingDirectory '${aehdDir.replace(/'/g, "''")}' -ArgumentList '/c silent_install.bat'`,
                    ],
                    { windowsHide: true, stdio: 'ignore' }
                );
                child.once('close', () => resolve());
                child.once('error', () => resolve());
            });
            await this.refreshEnvironment();
        } finally {
            this.busyAction = null;
            this.emitState();
        }
    }

    public async startEmulator(): Promise<void> {
        if (!this.isSupported) {
            throw new Error(this.isZh ? '安卓模拟器仅支持 Windows x64' : 'Android emulator requires Windows x64');
        }
        if (this.vmState === 'running') {
            return;
        }
        if (this.bootInFlightPromise) {
            return this.bootInFlightPromise;
        }

        const task = this.doStartEmulator();
        this.bootInFlightPromise = task;
        try {
            await task;
        } finally {
            if (this.bootInFlightPromise === task) {
                this.bootInFlightPromise = undefined;
            }
        }
    }

    private async doStartEmulator(): Promise<void> {
        this.components = await this.inspectComponents(this.runtimeDir);
        if (!this.components.adbReady || !this.components.emulatorReady || !this.components.systemImageReady) {
            throw new Error(
                this.isZh
                    ? '安卓模拟器运行时尚未部署完整，请先点击“一键部署”'
                    : 'Android emulator runtime is not installed yet'
            );
        }

        // 先探测本机是否已有健康运行中的受管模拟器实例（例如刚重载 VS Code 窗口时异步预检尚未跑完），
        // 若已在运行则直接无损接管并唤醒连接器，严禁误入下方 cleanupOrphanLocks 强杀运行中的模拟器
        await this.reconcileRunningState();
        if ((this.vmState as EmulatorVmState) === 'running') {
            await this.postBootSetup(this.components.adbPath!, this.serial);
            this.emitState();
            return;
        }

        this.vmState = 'starting';
        this.busyAction = 'start';
        this.bootStopRequested = false;
        this.lastError = undefined;
        this.lastMessage = this.isZh ? '正在准备虚拟设备并启动内核...' : 'Preparing AVD and booting Android...';
        this.emitState();

        try {
            const adbExe = this.components.adbPath!;
            const emulatorExe = this.components.emulatorPath!;
            const sysImgDir = this.components.systemImageDir!;
            const apiLevel = this.components.systemImageApi ?? 35;
            const sysTag = this.components.systemImageTag ?? 'google_apis';

            // 清理磁盘路径已失效的历史残留 adb.exe 进程，并确保当前受管 ADB Server 在线监听
            await this.evictDeletedLegacyAdbProcesses();
            await this.execCommand(adbExe, ['start-server'], 12_000).catch(() => undefined);

            const preflight = await this.collectPreflight(this.runtimeDir, emulatorExe);
            this.preflight = preflight;

            const avdHome = path.join(this.runtimeDir, 'avd');
            this.migrateLegacyAvdIfNeeded(avdHome, apiLevel);
            const avdDir = path.join(avdHome, `${AVD_NAME}.avd`);
            await fs.promises.mkdir(avdDir, { recursive: true });
            await this.cleanupOrphanLocks(avdDir);

            this.port = await findFreeEmulatorPort(5554);
            await this.context.globalState.update(PORT_STATE_KEY, this.port);
            const spec = EMULATOR_PRESET_SPECS[this.preset];

            const gpuCandidates = this.buildGpuAttemptOrder(preflight);
            let booted = false;
            let lastBootErr = '';

            for (let attempt = 0; attempt < gpuCandidates.length; attempt++) {
                const chosenGpu = gpuCandidates[attempt];
                await this.prepareAvdFiles({
                    avdHome,
                    avdDir,
                    emulatorExe,
                    sysImgDir,
                    apiLevel,
                    sysTag,
                    cores: spec.cores,
                    memoryMB: spec.memoryMB,
                    lcdWidth: spec.lcdWidth,
                    lcdHeight: spec.lcdHeight,
                    lcdDensity: spec.lcdDensity,
                    gpu: chosenGpu,
                });

                const hasValidSnap = this.hasValidSnapshot(avdDir, spec.lcdWidth, spec.lcdHeight);
                const args = buildEmulatorLaunchArgs({
                    avdName: AVD_NAME,
                    port: this.port,
                    chosenGpu,
                    gpuVendor: preflight.gpuVendor,
                    memoryMB: spec.memoryMB,
                    cores: spec.cores,
                    lcdWidth: spec.lcdWidth,
                    lcdHeight: spec.lcdHeight,
                    snapshotName: SNAPSHOT_NAME,
                    hasValidSnap,
                    accelReady: preflight.accelReady,
                });

                // 启动前开启高频窗口压制：拦截 conhost / netsimd 黑框与悬浮工具栏
                this.startBootWindowSweep();

                const safeSdkRoot = toWindowsShortPath(this.runtimeDir);
                const safeAvdHome = toWindowsShortPath(avdHome);
                const child = cp.spawn(emulatorExe, args, {
                    cwd: path.dirname(emulatorExe),
                    windowsHide: true,
                    detached: true,
                    stdio: ['ignore', 'pipe', 'pipe'],
                    env: {
                        ...process.env,
                        ANDROID_SDK_ROOT: safeSdkRoot,
                        ANDROID_HOME: safeSdkRoot,
                        ANDROID_AVD_HOME: safeAvdHome,
                        ANDROID_EMULATOR_HOME: safeAvdHome,
                        ...(preflight.accelReady ? {} : { ANDROID_I_WANT_MY_TCG: 'yes' }),
                    },
                });
                this.emulatorChild = child;
                child.unref();

                let earlyExitCode: number | null = null;
                let stderrTail = '';
                child.stderr?.on('data', (chunk: Buffer) => {
                    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
                });
                child.once('exit', code => {
                    earlyExitCode = code ?? -1;
                });

                const androidLabel = formatAndroidVersionLabel(apiLevel);
                this.lastMessage = this.isZh
                    ? `正在引导 ${androidLabel} (${chosenGpu}${hasValidSnap ? ' · 快照恢复' : ' · 首次冷启动'})...`
                    : `Booting ${androidLabel} (${chosenGpu})...`;
                this.emitState();

                const waitOk = await this.waitForAndroidBootCompleted(
                    adbExe,
                    this.serial,
                    avdDir,
                    () => earlyExitCode,
                    hasValidSnap ? 95_000 : 210_000
                );
                if (this.bootStopRequested) {
                    await this.forceStopQemuProcesses(adbExe, avdDir);
                    this.stopWindowSweeps();
                    this.emulatorChild = undefined;
                    this.qemuPid = 0;
                    this.vmState = 'stopped';
                    this.lastMessage = this.isZh ? '安卓模拟器已停止' : 'Android emulator stopped';
                    return;
                }
                if (waitOk) {
                    booted = true;
                    break;
                }

                lastBootErr = stderrTail.trim() || `exit=${earlyExitCode ?? 'timeout'} (gpu=${chosenGpu})`;
                await this.forceStopQemuProcesses(adbExe, avdDir);
                await this.cleanupOrphanLocks(avdDir);
            }

            if (!booted) {
                throw new Error(
                    this.isZh
                        ? `安卓模拟器启动失败: ${lastBootErr}`
                        : `Failed to boot Android emulator: ${lastBootErr}`
                );
            }

            this.vmState = 'running';
            this.startSteadyWindowSweep();

            // 联网探测优化 + 自动安装内置 NetherLink APK + 检测测试版 MC
            await this.postBootSetup(adbExe, this.serial);
            this.bootReadyEmitter.fire({ serial: this.serial, adbPath: adbExe });
        } catch (err) {
            this.stopWindowSweeps();
            this.vmState = 'error';
            this.lastError = err instanceof Error ? err.message : String(err);
            throw err;
        } finally {
            this.busyAction = null;
            this.emitState();
        }
    }

    public async stopEmulator(): Promise<void> {
        if (this.vmState === 'stopped' || this.vmState === 'stopping') {
            return;
        }
        const wasStarting = this.vmState === 'starting';
        if (wasStarting) {
            // 启动过程中中止必须立起停机标志，阻止 doStartEmulator 继续轮询下一 GPU 候选并严禁固化半开机脏快照
            this.bootStopRequested = true;
        }
        this.vmState = 'stopping';
        this.busyAction = 'stop';
        this.lastMessage = this.isZh
            ? wasStarting
                ? '正在中止启动并关闭模拟器...'
                : '正在保存快速快照并关闭模拟器...'
            : wasStarting
              ? 'Aborting boot and stopping emulator...'
              : 'Saving snapshot and stopping emulator...';
        this.emitState();

        const avdDir = path.join(this.runtimeDir, 'avd', `${AVD_NAME}.avd`);
        try {
            const adbExe = this.getResolvedAdbPath();
            if (wasStarting) {
                await this.forceStopQemuProcesses(adbExe, avdDir, false);
                if (this.bootInFlightPromise) {
                    await this.bootInFlightPromise.catch(() => undefined);
                }
                return;
            }
            if (adbExe) {
                // 保存快照前先将物理姿态归位至 0° 标准正立竖屏，防止把横屏或 180° 倒立状态固化进快速启动快照
                const curQ = await this.queryPhysicalQuadrant(adbExe);
                if (curQ !== null && curQ !== 0) {
                    const resetSteps = computeEmulatorRotateSteps(curQ, false);
                    for (let i = 0; i < resetSteps; i++) {
                        await this.execCommand(adbExe, ['-s', this.serial, 'emu', 'rotate'], 4000).catch(
                            () => undefined
                        );
                        if (i + 1 < resetSteps) {
                            await sleep(130);
                        }
                    }
                    await sleep(250);
                }
                // 先将 Android 页缓存中的系统设置 XML 与权限缓存刷盘，再显式保存 mcdk_quickboot 快照（防止冷启动 -no-snapshot-load 后 emu kill 未自动创建自定义快照目录）
                await this.execCommand(adbExe, ['-s', this.serial, 'shell', 'sync'], 3000).catch(() => undefined);
                await this.execCommand(
                    adbExe,
                    ['-s', this.serial, 'emu', 'avd', 'snapshot', 'save', SNAPSHOT_NAME],
                    22_000
                ).catch(() => undefined);
                await this.execCommand(adbExe, ['-s', this.serial, 'emu', 'kill'], 15_000).catch(() => undefined);
            }

            // 等待 QEMU 写完快照并自然退出（最长 25 秒）
            const deadline = Date.now() + 25_000;
            while (Date.now() < deadline) {
                const open = await isTcpPortOpen(this.port, 150);
                if (!open) {
                    break;
                }
                await sleep(600);
            }

            if (await isTcpPortOpen(this.port, 150)) {
                // 优雅关机超时进入强杀时，写盘中的快照可能已被腰斩，一并清理避免下次加载脏快照
                await this.forceStopQemuProcesses(adbExe, avdDir, false);
            }
        } finally {
            this.stopWindowSweeps();
            this.emulatorChild = undefined;
            this.qemuPid = 0;
            this.windowVisible = false;
            void this.context.globalState.update(WINDOW_VISIBLE_STATE_KEY, false);
            this.vmState = 'stopped';
            this.busyAction = null;
            this.lastMessage = this.isZh ? '安卓模拟器已停止' : 'Android emulator stopped';
            this.emitState();
        }
    }

    public async installConnectorApk(): Promise<void> {
        const adbExe = this.getResolvedAdbPath();
        if (!adbExe || this.vmState !== 'running') {
            throw new Error(
                this.isZh
                    ? '请先启动安卓模拟器后再安装连接器'
                    : 'Start the Android emulator before installing connector APK'
            );
        }
        const bundledApk = path.join(this.context.extensionPath, 'bin', 'android', BUNDLED_APK_NAME);
        if (!fs.existsSync(bundledApk)) {
            throw new Error(
                this.isZh ? `未找到内置连接器 APK: ${bundledApk}` : `Bundled connector APK not found: ${bundledApk}`
            );
        }

        this.busyAction = 'install-connector';
        this.lastError = undefined;
        this.emitState();

        try {
            let res = await this.execCommand(adbExe, ['-s', this.serial, 'install', '-r', bundledApk], 90_000);
            if (res.exitCode !== 0 && isApkSignatureConflictError(`${res.stderr}\n${res.stdout}`)) {
                await this.execCommand(adbExe, ['-s', this.serial, 'uninstall', NETHERLINK_PACKAGE], 25_000).catch(
                    () => undefined
                );
                res = await this.execCommand(adbExe, ['-s', this.serial, 'install', bundledApk], 90_000);
            }
            if (res.exitCode !== 0) {
                throw new Error(res.stderr.trim() || res.stdout.trim() || `adb install exit ${res.exitCode}`);
            }
            await this.execCommand(adbExe, ['-s', this.serial, 'uninstall', LEGACY_MCDK_ANDROID_PACKAGE], 15_000).catch(
                () => undefined
            );
            await this.context.globalState.update(CONNECTOR_UNINSTALLED_BY_USER_KEY, false);
            await this.refreshInstalledPackages(adbExe, this.serial);
            await this.configureAndWakeConnectorInEmulator(adbExe, this.serial);
            this.connectorInstalledEmitter.fire({ serial: this.serial, adbPath: adbExe });
            const okMsg = this.isZh
                ? '成功将连接器 (MCDevBench) 安装到安卓模拟器'
                : 'Installed connector (MCDevBench) into Android emulator';
            vscode.window.showInformationMessage(okMsg);
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err);
            throw err;
        } finally {
            this.busyAction = null;
            this.emitState();
        }
    }

    public async installApkFromDialog(): Promise<void> {
        if (this.vmState !== 'running') {
            throw new Error(
                this.isZh ? '请先启动安卓模拟器后再安装游戏' : 'Start the Android emulator before installing game APK'
            );
        }
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: this.isZh ? '安装到安卓模拟器' : 'Install to Android Emulator',
            title: this.isZh
                ? '选择要安装的 APK（如网易《我的世界测试版》 com.netease.mctest）'
                : 'Select APK to install into Android emulator',
            filters: {
                'Android Package': ['apk'],
            },
        });
        if (!picked || picked.length === 0) {
            return;
        }
        await this.installApkFile(picked[0].fsPath);
    }

    public async installApkFile(apkPath: string): Promise<void> {
        const adbExe = this.getResolvedAdbPath();
        if (!adbExe || this.vmState !== 'running') {
            throw new Error(this.isZh ? '安卓模拟器未在运行中' : 'Android emulator is not running');
        }
        this.busyAction = 'install-apk';
        this.lastError = undefined;
        this.lastMessage = this.isZh
            ? `正在安装 ${path.basename(apkPath)}（大型游戏包约需 15~45 秒）...`
            : `Installing ${path.basename(apkPath)}...`;
        this.emitState();

        try {
            const res = await this.execCommand(adbExe, ['-s', this.serial, 'install', '-r', apkPath], 240_000);
            if (res.exitCode !== 0) {
                throw new Error(res.stderr.trim() || res.stdout.trim() || `adb install exit ${res.exitCode}`);
            }
            await this.refreshInstalledPackages(adbExe, this.serial);
            this.lastMessage = this.isZh
                ? `成功安装 ${path.basename(apkPath)}`
                : `Installed ${path.basename(apkPath)}`;
            vscode.window.showInformationMessage(this.lastMessage);
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err);
            throw err;
        } finally {
            this.busyAction = null;
            this.emitState();
        }
    }

    public async notifyConnectorUninstalledByUser(): Promise<void> {
        await this.context.globalState.update(CONNECTOR_UNINSTALLED_BY_USER_KEY, true);
        this.netherLinkInstalled = false;
        const adbExe = this.getResolvedAdbPath();
        if (adbExe && this.vmState === 'running') {
            await this.refreshInstalledPackages(adbExe, this.serial).catch(() => undefined);
        }
        this.emitState();
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.startupLightCheckTimer) {
            clearTimeout(this.startupLightCheckTimer);
            this.startupLightCheckTimer = undefined;
        }
        this.cancelProvision();
        this.stopWindowSweeps();
        this.configDisposable.dispose();
        this.reloadWorldEmitter.dispose();
        this.windowVisibleEmitter.dispose();
        this.connectorInstalledEmitter.dispose();
        this.bootReadyEmitter.dispose();
        this.stateEmitter.dispose();
    }

    private resolveInitialRuntimeDir(): string {
        const configured = this.getConfiguredRuntimeDir();
        if (configured) {
            return configured;
        }
        const baseLocal = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        const legacyDefaultDir = path.join(baseLocal, 'MCDK', 'android-runtime');
        const modernDefaultDir = path.join(baseLocal, 'MCDevBench', 'android-runtime');

        const saved = (this.context.globalState.get<string>(RUNTIME_DIR_STATE_KEY, '') || '').trim();
        const isUsingLegacyDefault =
            !saved || saved.toLowerCase() === legacyDefaultDir.toLowerCase();

        // 若旧默认目录 %LOCALAPPDATA%\MCDK\android-runtime 已有部署数据且新目录尚未创建，自动无损重命名迁移至 MCDevBench
        if (isUsingLegacyDefault && fs.existsSync(legacyDefaultDir) && !fs.existsSync(modernDefaultDir)) {
            try {
                fs.mkdirSync(path.dirname(modernDefaultDir), { recursive: true });
                fs.renameSync(legacyDefaultDir, modernDefaultDir);
                void this.context.globalState.update(RUNTIME_DIR_STATE_KEY, modernDefaultDir);
                const oldParent = path.dirname(legacyDefaultDir);
                if (fs.existsSync(oldParent) && fs.readdirSync(oldParent).length === 0) {
                    fs.rmdirSync(oldParent);
                }
                return modernDefaultDir;
            } catch {
                // 若模拟器当前正在运行占用目录，暂继续使用现有目录，待下次空闲启动时自动迁移
                return legacyDefaultDir;
            }
        }

        if (saved && !isUsingLegacyDefault) {
            return saved;
        }
        if (fs.existsSync(modernDefaultDir)) {
            return modernDefaultDir;
        }

        // 若本机已安装官方 Android SDK 且具备 emulator 与系统镜像，优先零下载识别复用
        const sdkCandidates = [
            process.env.ANDROID_HOME,
            process.env.ANDROID_SDK_ROOT,
            process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : undefined,
        ].filter((v): v is string => Boolean(v && v.trim()));

        for (const sdkDir of sdkCandidates) {
            if (
                fs.existsSync(path.join(sdkDir, 'emulator', 'emulator.exe')) &&
                fs.existsSync(path.join(sdkDir, 'platform-tools', 'adb.exe')) &&
                this.findExistingSystemImage(sdkDir) !== null
            ) {
                return sdkDir;
            }
        }

        return modernDefaultDir;
    }

    private getConfiguredRuntimeDir(): string {
        return (getMcdevSetting<string>('androidEmulator.runtimeDir', '') || '').trim();
    }

    private findExistingSystemImage(
        rootDir: string
    ): { dir: string; api: number; tag: string } | null {
        const sysRoot = path.join(rootDir, 'system-images');
        if (!fs.existsSync(sysRoot)) {
            return null;
        }
        let apiDirs: string[] = [];
        try {
            apiDirs = fs
                .readdirSync(sysRoot)
                .filter(d => /^android-\d+$/.test(d))
                .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
        } catch {
            return null;
        }

        const preferredTags = ['google_apis', 'google_apis_playstore', 'default'];
        for (const apiDir of apiDirs) {
            const api = Number(apiDir.split('-')[1]);
            if (api < 30) {
                continue;
            }
            let tags: string[] = [];
            try {
                tags = fs.readdirSync(path.join(sysRoot, apiDir));
            } catch {
                continue;
            }
            tags.sort((a, b) => {
                const ia = preferredTags.indexOf(a);
                const ib = preferredTags.indexOf(b);
                return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
            });
            for (const tag of tags) {
                const candidate = path.join(sysRoot, apiDir, tag, 'x86_64');
                const sysImg = path.join(candidate, 'system.img');
                const kernel = path.join(candidate, 'kernel-ranchu');
                try {
                    if (fs.existsSync(kernel) && fs.statSync(sysImg).size >= MIN_SYSIMG_BYTES) {
                        return { dir: candidate, api, tag };
                    }
                } catch {
                    // ignore
                }
            }
        }
        return null;
    }

    private inspectComponentsFastSync(rootDir: string): EmulatorComponentStatus {
        const adbPath = path.join(rootDir, 'platform-tools', 'adb.exe');
        const emulatorPath = path.join(rootDir, 'emulator', 'emulator.exe');
        const adbReady = fs.existsSync(adbPath);
        const emulatorReady = fs.existsSync(emulatorPath);
        const sysImg = this.findExistingSystemImage(rootDir);
        return {
            adbReady,
            emulatorReady,
            systemImageReady: sysImg !== null,
            adbPath: adbReady ? adbPath : undefined,
            emulatorPath: emulatorReady ? emulatorPath : undefined,
            emulatorVersion: emulatorReady ? this.cachedEmulatorVersion : undefined,
            systemImageDir: sysImg?.dir,
            systemImageApi: sysImg?.api,
            systemImageTag: sysImg?.tag,
        };
    }

    private async inspectComponents(rootDir: string): Promise<EmulatorComponentStatus> {
        const fast = this.inspectComponentsFastSync(rootDir);
        let emulatorVersion = fast.emulatorVersion;
        if (fast.emulatorReady && fast.emulatorPath) {
            const verRes = await this.execCommand(fast.emulatorPath, ['-version'], 8000).catch(() => null);
            const m = verRes ? /Android emulator version\s+([\d.]+)/i.exec(verRes.stdout + verRes.stderr) : null;
            if (m) {
                emulatorVersion = m[1];
            }
        }
        return {
            ...fast,
            emulatorVersion,
        };
    }

    private async collectPreflight(
        targetDir: string,
        emulatorExe?: string
    ): Promise<EmulatorPreflightReport> {
        const sysRoot = process.env.SystemRoot || 'C:\\Windows';
        const whpxDll = fs.existsSync(path.join(sysRoot, 'System32', 'WinHvPlatform.dll'));
        const aehdSys = fs.existsSync(path.join(sysRoot, 'System32', 'drivers', 'aehd.sys'));

        const driveMatch = /^([A-Za-z]):/.exec(path.resolve(targetDir));
        const driveLetter = driveMatch ? driveMatch[1].toUpperCase() : 'C';

        let cpuName = os.cpus()[0]?.model?.trim() || 'x86_64 CPU';
        const logicalCores = Math.max(1, os.cpus().length);
        const totalMemoryMB = Math.round(os.totalmem() / 1048576);
        let freeDiskMB = 0;
        let fileSystem = 'NTFS';
        let gpuName = '';
        let vtState: 'ok' | 'off' | 'unknown' = 'unknown';
        let hypervisorPresent = false;

        try {
            const psCmd = [
                'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {};',
                '$ErrorActionPreference = "SilentlyContinue";',
                '$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 Name,VirtualizationFirmwareEnabled;',
                '$cs = Get-CimInstance Win32_ComputerSystem | Select-Object -First 1 HypervisorPresent;',
                `$vol = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${driveLetter}:'" | Select-Object -First 1 FreeSpace,FileSystem;`,
                '$gpus = @(Get-CimInstance Win32_VideoController | Select-Object Name);',
                '[pscustomobject]@{ cpu=$cpu; cs=$cs; vol=$vol; gpus=$gpus } | ConvertTo-Json -Depth 4 -Compress',
            ].join(' ');
            const res = await this.execCommand(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
                10_000
            );
            if (res.exitCode === 0 && res.stdout.trim()) {
                const raw = JSON.parse(res.stdout.replace(/^\uFEFF/, '').trim());
                if (raw?.cpu?.Name) {
                    cpuName = String(raw.cpu.Name).trim();
                }
                hypervisorPresent = raw?.cs?.HypervisorPresent === true;
                if (raw?.cpu?.VirtualizationFirmwareEnabled === true || hypervisorPresent) {
                    vtState = 'ok';
                } else if (raw?.cpu?.VirtualizationFirmwareEnabled === false && !hypervisorPresent) {
                    vtState = 'off';
                }
                if (raw?.vol?.FreeSpace) {
                    freeDiskMB = Math.round(Number(raw.vol.FreeSpace) / 1048576);
                }
                if (raw?.vol?.FileSystem) {
                    fileSystem = String(raw.vol.FileSystem).toUpperCase();
                }
                const gpus = Array.isArray(raw?.gpus) ? raw.gpus : [];
                const realGpu =
                    gpus.find((g: any) => g?.Name && !/microsoft basic|remote|virtual/i.test(String(g.Name))) ||
                    gpus[0];
                if (realGpu?.Name) {
                    gpuName = String(realGpu.Name).trim();
                }
            }
        } catch {
            // ignore CIM failure
        }

        let accelReady = false;
        let accelKind: 'whpx' | 'aehd' | 'none' = 'none';

        if (emulatorExe && fs.existsSync(emulatorExe)) {
            const check = await this.execCommand(emulatorExe, ['-accel-check'], 12_000).catch(() => null);
            const text = check ? `${check.stdout}\n${check.stderr}` : '';
            if (/accel:\s*\r?\n?0\b/.test(text) && !/not installed|ERROR_ACCESS_DENIED/i.test(text)) {
                accelReady = true;
                accelKind = aehdSys && /aehd/i.test(text) ? 'aehd' : 'whpx';
                vtState = 'ok';
            }
        } else {
            if (whpxDll && hypervisorPresent) {
                accelReady = true;
                accelKind = 'whpx';
            } else if (aehdSys) {
                accelReady = true;
                accelKind = 'aehd';
            }
        }

        const lowerGpu = gpuName.toLowerCase();
        const gpuVendor: 'nvidia' | 'amd' | 'intel' | 'unknown' = /nvidia|geforce|quadro|rtx|gtx/.test(lowerGpu)
            ? 'nvidia'
            : /amd|radeon/.test(lowerGpu)
              ? 'amd'
              : /intel|iris|uhd|arc/.test(lowerGpu)
                ? 'intel'
                : 'unknown';

        return {
            vtState,
            whpxAvailable: whpxDll && hypervisorPresent,
            aehdInstalled: aehdSys,
            accelReady,
            accelKind,
            cpuName,
            logicalCores,
            totalMemoryMB,
            freeDiskMB,
            fileSystem,
            gpuName,
            gpuVendor,
        };
    }

    private buildGpuAttemptOrder(preflight: EmulatorPreflightReport): string[] {
        if (!preflight.accelReady) {
            return ['swiftshader_indirect'];
        }
        if (this.gpuMode !== 'auto') {
            return [this.gpuMode];
        }
        return ['host', 'swangle_indirect', 'swiftshader_indirect'];
    }

    private async prepareAvdFiles(params: {
        avdHome: string;
        avdDir: string;
        emulatorExe: string;
        sysImgDir: string;
        apiLevel: number;
        sysTag: string;
        cores: number;
        memoryMB: number;
        lcdWidth: number;
        lcdHeight: number;
        lcdDensity: number;
        gpu: string;
    }): Promise<void> {
        const {
            avdHome,
            avdDir,
            emulatorExe,
            sysImgDir,
            apiLevel,
            sysTag,
            cores,
            memoryMB,
            lcdWidth,
            lcdHeight,
            lcdDensity,
            gpu,
        } = params;

        const rootIni = [
            'avd.ini.encoding=UTF-8',
            `path=${avdDir.replace(/\\/g, '/')}`,
            `target=android-${apiLevel}`,
            '',
        ].join('\n');
        fs.writeFileSync(path.join(avdHome, `${AVD_NAME}.ini`), rootIni, 'utf8');

        const sysDirNorm = `${sysImgDir.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
        const snapKey = `${apiLevel}|${sysTag}|${sysDirNorm}|${lcdWidth}x${lcdHeight}@${lcdDensity}`;
        const keyFile = path.join(avdDir, 'snapshot.key');
        const prevKey = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '';
        if (prevKey && prevKey !== snapKey) {
            try {
                fs.rmSync(path.join(avdDir, 'snapshots'), { recursive: true, force: true });
            } catch {
                // ignore
            }
        }
        fs.writeFileSync(keyFile, snapKey, 'utf8');

        const displayName = formatAndroidVersionLabel(apiLevel);
        const configIni = [
            `AvdId=${AVD_NAME}`,
            `avd.ini.displayname=${displayName}`,
            'avd.ini.encoding=UTF-8',
            'abi.type=x86_64',
            'hw.cpu.arch=x86_64',
            `hw.cpu.ncore=${cores}`,
            `hw.ramSize=${memoryMB}`,
            'vm.heapSize=384',
            `image.sysdir.1=${sysDirNorm}`,
            `tag.id=${sysTag}`,
            'tag.display=Google APIs',
            `disk.dataPartition.size=${DEFAULT_DATA_PARTITION_MB}M`,
            'hw.gpu.enabled=yes',
            `hw.gpu.mode=${gpu}`,
            'hw.keyboard=yes',
            'hw.wifi=yes',
            `hw.lcd.width=${lcdWidth}`,
            `hw.lcd.height=${lcdHeight}`,
            `hw.lcd.density=${lcdDensity}`,
            'hw.mainKeys=no',
            'ShowDeviceFrame=no',
            `PlayStore.enabled=${sysTag.includes('playstore') ? 'true' : 'false'}`,
            'hw.sdCard=no',
            'hw.audioInput=no',
            'hw.camera.back=none',
            'hw.camera.front=none',
            'hw.gps=no',
            'hw.sensors.orientation=no',
            '',
        ].join('\n');
        fs.writeFileSync(path.join(avdDir, 'config.ini'), configIni, 'utf8');

        await this.ensureDataPartition(avdDir, emulatorExe, DEFAULT_DATA_PARTITION_MB);
    }

    /**
     * 将旧版 AVD 目录（如 mcdk_android_15.avd）无损重命名迁移为 android_15.avd，保留已安装游戏与数据盘
     */
    private migrateLegacyAvdIfNeeded(avdHome: string, apiLevel = 35): void {
        if (!fs.existsSync(avdHome)) {
            return;
        }
        const targetDir = path.join(avdHome, `${AVD_NAME}.avd`);
        const targetHasData = fs.existsSync(path.join(targetDir, 'userdata-qemu.img'));

        if (!targetHasData) {
            for (const legacyName of LEGACY_AVD_NAMES) {
                const legacyDir = path.join(avdHome, `${legacyName}.avd`);
                if (!fs.existsSync(legacyDir)) {
                    continue;
                }
                try {
                    if (fs.existsSync(targetDir)) {
                        fs.rmSync(targetDir, { recursive: true, force: true });
                    }
                    fs.renameSync(legacyDir, targetDir);
                    fs.rmSync(path.join(avdHome, `${legacyName}.ini`), { force: true });

                    // 清理包含旧 AVD 名称或旧目录路径的瞬态运行期文件与旧快照，完整保留 userdata/cache/encryptionkey 磁盘镜像
                    fs.rmSync(path.join(targetDir, 'hardware-qemu.ini'), { force: true });
                    fs.rmSync(path.join(targetDir, 'emu-launch-params.txt'), { force: true });
                    fs.rmSync(path.join(targetDir, 'snapshots'), { recursive: true, force: true });

                    const rootIni = [
                        'avd.ini.encoding=UTF-8',
                        `path=${targetDir.replace(/\\/g, '/')}`,
                        `target=android-${apiLevel}`,
                        '',
                    ].join('\n');
                    fs.writeFileSync(path.join(avdHome, `${AVD_NAME}.ini`), rootIni, 'utf8');

                    const cfgPath = path.join(targetDir, 'config.ini');
                    if (fs.existsSync(cfgPath)) {
                        const displayName = formatAndroidVersionLabel(apiLevel);
                        const updatedCfg = fs
                            .readFileSync(cfgPath, 'utf8')
                            .replace(/^AvdId=.*$/m, `AvdId=${AVD_NAME}`)
                            .replace(/^avd\.ini\.displayname=.*$/m, `avd.ini.displayname=${displayName}`);
                        fs.writeFileSync(cfgPath, updatedCfg, 'utf8');
                    }
                    break;
                } catch {
                    // 若文件被外部进程占用，下次停止状态或启动前再重试迁移
                }
            }
        }
    }

    private async ensureDataPartition(avdDir: string, emulatorExe: string, dataMB: number): Promise<void> {
        const imgPath = path.join(avdDir, 'userdata-qemu.img');
        const qcowOverlay = `${imgPath}.qcow2`;
        const wantBytes = Math.max(2048, dataMB) * 1024 * 1024;

        let curSize = 0;
        try {
            curSize = fs.statSync(imgPath).size;
        } catch {
            curSize = 0;
        }

        if (curSize > 0 && hasValidExt4Superblock(imgPath)) {
            const fsBytes = readExt4FilesystemBytes(imgPath);
            if (curSize >= wantBytes && fsBytes >= wantBytes * 0.9) {
                return;
            }
            // 若已有 quickboot qcow2 差量层，不能直接改底层 raw 镜像以免损坏覆盖层
            if (fs.existsSync(qcowOverlay)) {
                return;
            }
        } else {
            try {
                await fs.promises.rm(imgPath, { force: true });
                await fs.promises.rm(qcowOverlay, { force: true });
            } catch {
                // ignore
            }
            await fs.promises.writeFile(imgPath, buildEmptyExt4Image({ sizeMB: 64, encrypt: false }));
        }

        const emuDir = path.dirname(emulatorExe);
        const qemuImgExe = path.join(emuDir, 'qemu-img.exe');
        const bin64Dir = path.join(emuDir, 'bin64');
        const resize2fsExe = path.join(bin64Dir, 'resize2fs.exe');

        try {
            clearExt4EncryptFlag(imgPath);
            const safeImgPath = toWindowsShortPath(imgPath);
            const safeEmuDir = toWindowsShortPath(emuDir);
            const safeBin64Dir = toWindowsShortPath(bin64Dir);
            if (fs.existsSync(qemuImgExe)) {
                const qRes = await this.execCommand(
                    toWindowsShortPath(qemuImgExe),
                    ['resize', '-f', 'raw', safeImgPath, String(wantBytes)],
                    30_000,
                    safeEmuDir
                );
                if (qRes.exitCode !== 0) {
                    throw new Error(`qemu-img resize failed (status=${qRes.exitCode})`);
                }
            }
            if (fs.existsSync(resize2fsExe)) {
                const rRes = await this.execCommand(
                    toWindowsShortPath(resize2fsExe),
                    [safeImgPath],
                    180_000,
                    safeBin64Dir
                );
                if (rRes.exitCode !== 0) {
                    throw new Error(`resize2fs failed (status=${rRes.exitCode})`);
                }
            }
            const resizedBytes = readExt4FilesystemBytes(imgPath);
            if (resizedBytes < wantBytes * 0.9) {
                throw new Error(`Data partition resize incomplete (${Math.round(resizedBytes / 1048576)}MB)`);
            }
        } finally {
            try {
                setExt4EncryptFlag(imgPath);
            } catch {
                // ignore
            }
        }
    }

    private hasValidSnapshot(avdDir: string, expectedWidth?: number, expectedHeight?: number): boolean {
        const snapDir = path.join(avdDir, 'snapshots', SNAPSHOT_NAME);
        const fileSize = (p: string) => {
            try {
                return fs.statSync(p).size;
            } catch {
                return 0;
            }
        };
        const pb = fileSize(path.join(snapDir, 'snapshot.pb'));
        const ram = Math.max(
            fileSize(path.join(snapDir, 'ram.bin')),
            fileSize(path.join(snapDir, 'ram.img'))
        );
        if (pb > 1024 && ram > 1024 * 1024) {
            if (expectedWidth && expectedHeight) {
                try {
                    const hwIniPath = path.join(snapDir, 'hardware.ini');
                    if (fs.existsSync(hwIniPath)) {
                        const hwIni = fs.readFileSync(hwIniPath, 'utf8');
                        const wMatch = /^hw\.lcd\.width\s*=\s*(\d+)/m.exec(hwIni);
                        const hMatch = /^hw\.lcd\.height\s*=\s*(\d+)/m.exec(hwIni);
                        if (
                            (wMatch && Number(wMatch[1]) !== expectedWidth) ||
                            (hMatch && Number(hMatch[1]) !== expectedHeight)
                        ) {
                            fs.rmSync(snapDir, { recursive: true, force: true });
                            return false;
                        }
                    }
                } catch {
                    // ignore
                }
            }
            return true;
        }
        if (pb > 0 || ram > 0) {
            try {
                fs.rmSync(snapDir, { recursive: true, force: true });
            } catch {
                // ignore
            }
        }
        return false;
    }

    private async cleanupOrphanLocks(avdDir: string): Promise<void> {
        if (!fs.existsSync(avdDir)) {
            return;
        }
        const pidLockFile = path.join(avdDir, 'hardware-qemu.ini.lock', 'pid');
        if (fs.existsSync(pidLockFile)) {
            try {
                const lockedPid = Number(fs.readFileSync(pidLockFile, 'utf8').trim());
                if (Number.isInteger(lockedPid) && lockedPid > 0) {
                    // 先核对进程映像名确实属于模拟器进程，防止系统重启或崩溃后 PID 复用误杀无关用户进程
                    const listRes = await this.execCommand(
                        'tasklist.exe',
                        ['/FI', `PID eq ${lockedPid}`, '/FO', 'CSV', '/NH'],
                        4000
                    ).catch(() => null);
                    const firstCol = listRes?.stdout?.trim() || '';
                    if (/^"(qemu-system|emulator|netsimd)[^"]*"/im.test(firstCol)) {
                        await this.execCommand('taskkill.exe', ['/PID', String(lockedPid), '/T', '/F'], 5000).catch(
                            () => undefined
                        );
                        await sleep(600);
                    }
                }
            } catch {
                // ignore
            }
        }

        try {
            for (const entry of fs.readdirSync(avdDir)) {
                if (/\.lock$/i.test(entry)) {
                    fs.rmSync(path.join(avdDir, entry), { recursive: true, force: true });
                }
            }
        } catch {
            // ignore
        }
    }

    private async evictDeletedLegacyAdbProcesses(): Promise<void> {
        if (process.platform !== 'win32') {
            return;
        }
        const psScript = [
            '$ErrorActionPreference = "SilentlyContinue";',
            'Get-Process -Name adb | ForEach-Object {',
            '  $p = $_.Path;',
            '  if ($p -and -not (Test-Path -LiteralPath $p)) { Stop-Process -Id $_.Id -Force }',
            '}',
        ].join(' ');
        await this.execCommand(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
            5000
        ).catch(() => undefined);
    }

    private async waitForAndroidBootCompleted(
        adbExe: string,
        serial: string,
        avdDir: string,
        getEarlyExitCode: () => number | null,
        timeoutMs: number
    ): Promise<boolean> {
        let deadline = Date.now() + timeoutMs;
        let adbRespondedAt = 0;
        let bootCompletedFirstSeenAt = 0;
        let lastZygotePids = '';
        let zygoteCrashCount = 0;
        let repairAttempts = 0;
        let fallbackInspectedAfterStall = false;

        while (Date.now() < deadline && !this.disposed && !this.bootStopRequested) {
            const exited = getEarlyExitCode();
            if (exited !== null) {
                // 注意 emulator.exe 有时把 qemu 分离后退出 0，此时用控制台端口判断真实存活
                await sleep(500);
                if (!(await isTcpPortOpen(this.port, 200))) {
                    return false;
                }
            }

            const prop = await this.execCommand(
                adbExe,
                [
                    '-s',
                    serial,
                    'shell',
                    'getprop sys.boot_completed; getprop init.svc.zygote; pidof zygote64 zygote; getprop sys.user.0.ce_available; pm path android 2>&1',
                ],
                5000
            ).catch(() => null);

            if (prop && prop.exitCode === 0) {
                const lines = prop.stdout.split(/\r?\n/).map(s => s.trim());
                const bootCompleted = lines[0] || '';
                const zygoteState = lines[1] || '';
                const currentZygotePids = lines[2] || '';
                const userCeAvailable = lines[3] || '';
                const pmProbe = lines.slice(4).join(' ');
                const pmServiceAlive = pmProbe.includes('package:');

                // 即使 sys.boot_completed 为 1（例如从脏快照恢复或开机后 system_server 因 access.abx 损坏二次崩溃），
                // 也必须同时确认 PackageManagerService 真正在线响应，否则继续留在自愈循环中自动修复并重引导
                if (bootCompleted === '1' && pmServiceAlive) {
                    if (bootCompletedFirstSeenAt === 0) {
                        bootCompletedFirstSeenAt = Date.now();
                    }
                    // 等待 Android User 0 CE 存储与桌面解锁完毕（FallbackHome 退出），避免未解锁过渡期拉起游戏被系统桌面抢焦顶掉
                    if (userCeAvailable === '1' || Date.now() - bootCompletedFirstSeenAt >= 8000) {
                        return true;
                    }
                    await sleep(800);
                    continue;
                }
                if (adbRespondedAt === 0) {
                    adbRespondedAt = Date.now();
                    this.lastMessage = this.isZh
                        ? 'Android 内核已响应，正在初始化系统桌面与框架服务...'
                        : 'Android kernel online, initializing system services...';
                    this.emitState();
                }

                // 通过 zygote PID 跳变 + 服务状态双重检测 system_server/zygote 崩溃重启循环（避免重启过快长期显示 running 导致漏检）
                const progress = detectZygoteCrashProgress(lastZygotePids, currentZygotePids, zygoteState);
                lastZygotePids = progress.nextPids;
                if (progress.crashed) {
                    zygoteCrashCount += 1;
                }

                const stalledTooLong =
                    !fallbackInspectedAfterStall && adbRespondedAt > 0 && Date.now() - adbRespondedAt >= 18_000;
                if ((zygoteCrashCount >= 1 || stalledTooLong) && repairAttempts < 2) {
                    if (stalledTooLong) {
                        fallbackInspectedAfterStall = true;
                    }
                    const repaired = await this.tryRepairCorruptedBootMetadata(
                        adbExe,
                        serial,
                        avdDir,
                        stalledTooLong && zygoteCrashCount === 0
                    );
                    if (repaired) {
                        repairAttempts += 1;
                        zygoteCrashCount = 0;
                        lastZygotePids = '';
                        bootCompletedFirstSeenAt = 0;
                        adbRespondedAt = Date.now();
                        fallbackInspectedAfterStall = false;
                        // 修复并触发重引导后给予充足的干净开机时间预算
                        deadline = Math.max(deadline, Date.now() + 90_000);
                        await sleep(2500);
                        continue;
                    }
                }
            }
            await sleep(1200);
        }
        return false;
    }

    /**
     * 无损修复因 QEMU 异常断电或强杀导致的系统启动元数据损坏：
     * - `/data/system/users/0/settings_*.xml` 等系统设置 ABX/XML 写入截断乱码（SettingsProvider 致命异常）；
     * - `/data/misc/appcompat/*.xml` 或 `/data/system` SELinux 安全上下文退化；
     * - `/data/system/environ/classpath`（BOOTCLASSPATH 缺失）与 `com.android.permission/access.abx` 截断损坏；
     * 完整保留已安装游戏 APK、连接器配对凭据与测试存档。
     */
    private async tryRepairCorruptedBootMetadata(
        adbExe: string,
        serial: string,
        avdDir: string,
        forceXmlScan = false
    ): Promise<boolean> {
        const checkOut = await this.execCommand(
            adbExe,
            ['-s', serial, 'logcat', '-b', 'crash,system,main', '-d', '-t', '180'],
            6000
        ).catch(() => null);
        const crashLog = checkOut ? checkOut.stdout : '';
        const diagnosis = diagnoseAndroidBootCrashLog(crashLog);
        if (!diagnosis.needsRepair && !forceXmlScan) {
            return false;
        }

        if (diagnosis.needsRepair) {
            this.lastMessage = this.isZh
                ? '检测到上次异常关闭遗留的系统启动缓存损坏，正在自动无损修复...'
                : 'Repairing Android boot metadata after unclean shutdown...';
            this.emitState();
        }

        await this.execCommand(adbExe, ['-s', serial, 'root'], 8000).catch(() => null);
        await sleep(1000);
        await this.execCommand(adbExe, ['-s', serial, 'wait-for-device'], 15_000).catch(() => null);

        const repairCmd = buildAndroidBootRepairShellCommand(diagnosis, forceXmlScan);
        const fixRes = await this.execCommand(adbExe, ['-s', serial, 'shell', repairCmd], 15_000).catch(() => null);
        if (!fixRes || fixRes.exitCode !== 0) {
            return false;
        }
        const actuallyRepaired = diagnosis.needsRepair || /MCDEV_REPAIRED=1\b/.test(fixRes.stdout);
        if (!actuallyRepaired) {
            return false;
        }

        // 清理旧 quickboot 快照以免下次恢复到损坏前后的不一致内存态，保留 userdata 数据盘不变
        await fs.promises
            .rm(path.join(avdDir, 'snapshots', SNAPSHOT_NAME), { recursive: true, force: true })
            .catch(() => undefined);

        this.lastMessage = this.isZh
            ? '系统启动缓存已无损修复，正在重新引导 Android 系统...'
            : 'Boot metadata repaired, rebooting Android system...';
        this.emitState();

        await this.execCommand(adbExe, ['-s', serial, 'reboot'], 8000).catch(() => null);
        return true;
    }

    private async postBootSetup(adbExe: string, serial: string): Promise<void> {
        this.lastMessage = this.isZh
            ? 'Android 系统启动完成，正在校验游戏与连接器环境...'
            : 'Android booted, verifying game and connector packages...';
        this.emitState();

        // 确保设备始终处于已完成初始化置备状态（防止断电重建 settings_secure.xml 后 device_provisioned/user_setup_complete
        // 退回 0 导致 Android 15 系统「设置」打不开），并关闭 Google Captive Portal 联网校验
        await this.execCommand(adbExe, ['-s', serial, 'shell', buildAndroidProvisionSettingsCommand()], 6000).catch(
            () => undefined
        );

        // 巡检开机期是否存在因上次断电导致的应用层 SELinux 标签错位或截断 *-shm（例如 "android.process.acore 屡次停止运行"）
        await this.repairPostBootAppDataIfNeeded(adbExe, serial);

        // 仅在全新英文镜像首次冷启动时一次性切换为简体中文并同步等待 zygote 重启就绪，
        // 避免使用 `-change-locale` 强制冷启或在刚拉起游戏时异步杀掉 zygote 进程组
        await this.ensureChineseLocaleOnce(adbExe, serial);

        await this.refreshInstalledPackages(adbExe, serial);

        // 自动安装或升级插件随附的增强版 NetherLink APK（若用户在设备列表主动删除并卸载过连接器，则尊重用户意愿不强行重装）
        const uninstalledByUser = this.context.globalState.get<boolean>(CONNECTOR_UNINSTALLED_BY_USER_KEY, false);
        const bundledApk = path.join(this.context.extensionPath, 'bin', 'android', BUNDLED_APK_NAME);
        if (fs.existsSync(bundledApk) && (this.netherLinkInstalled || !uninstalledByUser)) {
            let needsInstall = !this.netherLinkInstalled;
            if (this.netherLinkInstalled) {
                const dumpRes = await this.execCommand(
                    adbExe,
                    ['-s', serial, 'shell', 'dumpsys', 'package', NETHERLINK_PACKAGE],
                    8000
                ).catch(() => null);
                const installedVer = dumpRes ? parseDumpsysPackageVersionCode(dumpRes.stdout) : null;
                if (installedVer !== null && installedVer < BUNDLED_NETHERLINK_VERSION_CODE) {
                    needsInstall = true;
                }
            }

            if (needsInstall) {
                this.lastMessage = this.isZh
                    ? '正在将 MCDevBench 连接器安装到安卓模拟器...'
                    : 'Installing MCDevBench connector into Android emulator...';
                this.emitState();
                let res = await this.execCommand(adbExe, ['-s', serial, 'install', '-r', bundledApk], 90_000).catch(
                    () => null
                );
                if (res && res.exitCode !== 0 && isApkSignatureConflictError(`${res.stderr}\n${res.stdout}`)) {
                    await this.execCommand(adbExe, ['-s', serial, 'uninstall', NETHERLINK_PACKAGE], 25_000).catch(
                        () => null
                    );
                    res = await this.execCommand(adbExe, ['-s', serial, 'install', bundledApk], 90_000).catch(
                        () => null
                    );
                }
                if (res && res.exitCode === 0) {
                    this.netherLinkInstalled = true;
                    await this.execCommand(
                        adbExe,
                        ['-s', serial, 'uninstall', LEGACY_MCDK_ANDROID_PACKAGE],
                        15_000
                    ).catch(() => undefined);
                }
            }
        }

        if (this.netherLinkInstalled) {
            this.lastMessage = this.isZh
                ? '正在后台唤醒 MCDevBench 连接器服务...'
                : 'Waking MCDevBench connector service in background...';
            this.emitState();
            await this.configureAndWakeConnectorInEmulator(adbExe, serial);
        }

        await manageEmulatorWindowsNative(this.context.extensionPath, this.runtimeDir, !this.windowVisible).then(r => {
            if (r && r.qemuPid > 0) {
                this.qemuPid = r.qemuPid;
            }
            if (r?.stopRequested) {
                this.handleOverlayStopRequest();
            } else if (r?.hideRequested) {
                this.handleOverlayHideRequest();
            }
        });
        // 开机就绪后自动校验并将物理姿态扶正为 0° 标准正立竖屏桌面
        await this.ensureGameLandscapeWindow(false);

        // 清理遗留的 default_boot 快照目录，避免预设分辨率变化或冷启动时 QEMU 误回退到旧快照冲掉新安装的连接器或游戏包
        const legacyDefaultSnap = path.join(this.runtimeDir, 'avd', `${AVD_NAME}.avd`, 'snapshots', 'default_boot');
        await fs.promises.rm(legacyDefaultSnap, { recursive: true, force: true }).catch(() => undefined);

        this.lastMessage = this.mcTestInstalled
            ? this.isZh
                ? '安卓模拟器已就绪（MCDevBench 连接器与 MC 测试版均已就位）'
                : 'Android emulator ready (MCDevBench & MC dev installed)'
            : this.isZh
              ? '安卓模拟器已启动！请点击“安装游戏”装入网易《我的世界测试版》'
              : 'Android emulator booted! Click "Install Game" to install Minecraft Dev APK';
    }

    private async extractArchiveAtomically(
        zipPath: string,
        stagingDir: string,
        destDir: string,
        signal?: AbortSignal
    ): Promise<void> {
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        await fs.promises.mkdir(stagingDir, { recursive: true });
        try {
            await extractZipArchive(zipPath, stagingDir, signal);
            await fs.promises.mkdir(destDir, { recursive: true });
            const entries = await fs.promises.readdir(stagingDir);
            for (const entry of entries) {
                const srcEntry = path.join(stagingDir, entry);
                const dstEntry = path.join(destDir, entry);
                await fs.promises.rm(dstEntry, { recursive: true, force: true }).catch(() => undefined);
                await fs.promises.rename(srcEntry, dstEntry);
            }
        } finally {
            await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    /**
     * 仅在全新英文 AVD 上一次性写入简体中文区域属性并同步等待 framework 重启就绪；
     * 已应用 `zh-*` 的系统或快照直接跳过，零重启开销且不会与后续游戏启动竞态。
     */
    private async ensureChineseLocaleOnce(adbExe: string, serial: string): Promise<void> {
        const curRes = await this.execCommand(
            adbExe,
            ['-s', serial, 'shell', 'getprop persist.sys.locale'],
            4000
        ).catch(() => null);
        if (!curRes || curRes.exitCode !== 0 || !needsEmulatorChineseLocaleSetup(curRes.stdout)) {
            return;
        }

        this.lastMessage = this.isZh
            ? '正在首次初始化安卓模拟器中文环境...'
            : 'Initializing Chinese locale on Android emulator...';
        this.emitState();

        const beforeZygoteRes = await this.execCommand(
            adbExe,
            ['-s', serial, 'shell', 'pidof zygote64 zygote'],
            4000
        ).catch(() => null);
        const beforeZygote = (beforeZygoteRes?.stdout || '').trim();

        try {
            await this.execCommand(adbExe, ['-s', serial, 'root'], 8000).catch(() => null);
            await sleep(700);
            await this.execCommand(adbExe, ['-s', serial, 'wait-for-device'], 12_000).catch(() => null);
            await this.execCommand(
                adbExe,
                [
                    '-s',
                    serial,
                    'shell',
                    'setprop persist.sys.locale zh-CN; setprop persist.sys.language zh; setprop persist.sys.country CN; setprop ctl.restart zygote',
                ],
                10_000
            ).catch(() => null);
        } finally {
            await this.execCommand(adbExe, ['-s', serial, 'unroot'], 8000).catch(() => null);
            await sleep(600);
            await this.execCommand(adbExe, ['-s', serial, 'wait-for-device'], 12_000).catch(() => null);
        }

        // 同步等待新的 zygote 与 PackageManagerService 恢复就绪后再交出控制权
        const deadline = Date.now() + 45_000;
        let sawRestarted = !beforeZygote;
        while (Date.now() < deadline && !this.disposed && !this.bootStopRequested) {
            const probe = await this.execCommand(
                adbExe,
                ['-s', serial, 'shell', 'pidof zygote64 zygote; getprop sys.boot_completed; pm path android 2>&1'],
                5000
            ).catch(() => null);
            if (probe && probe.exitCode === 0) {
                const lines = probe.stdout.split(/\r?\n/).map(s => s.trim());
                const curZygote = lines[0] || '';
                const bootDone = lines[1] || '';
                const pmAlive = lines.slice(2).join(' ').includes('package:');
                if (curZygote && curZygote !== beforeZygote) {
                    sawRestarted = true;
                }
                if (sawRestarted && bootDone === '1' && pmAlive) {
                    break;
                }
            }
            await sleep(1000);
        }
    }

    /**
     * 开机后快速巡检 `crash/system` 日志：若发现 `android.process.acore` 等系统核心 Provider 因上次断电残留的
     * 损坏 `*-shm` 或 `/data/data` SELinux 标签错位反复崩溃，则自动短暂切换 `adb root` 执行无损自愈、收起崩溃弹窗并恢复 `unroot`。
     */
    private async repairPostBootAppDataIfNeeded(adbExe: string, serial: string): Promise<void> {
        const logRes = await this.execCommand(
            adbExe,
            ['-s', serial, 'logcat', '-b', 'crash,system', '-d', '-t', '160'],
            5000
        ).catch(() => null);
        if (!logRes || !logRes.stdout) {
            return;
        }
        const diagnosis = diagnosePostBootAppCrashLog(logRes.stdout);
        if (!diagnosis.needsRepair) {
            return;
        }

        this.lastMessage = this.isZh
            ? '检测到系统核心应用缓存异常，正在自动修复应用数据标签...'
            : 'Repairing Android system provider cache and SELinux labels...';
        this.emitState();

        try {
            await this.execCommand(adbExe, ['-s', serial, 'root'], 8000).catch(() => null);
            await sleep(700);
            await this.execCommand(adbExe, ['-s', serial, 'wait-for-device'], 12_000).catch(() => null);
            await this.execCommand(adbExe, ['-s', serial, 'shell', buildPostBootAppRepairShellCommand()], 15_000).catch(
                () => null
            );
            // 清理可能固化的旧坏快照，确保下次正常关闭模拟器时保存修复后的干净快照
            const avdDir = path.join(this.runtimeDir, 'avd', `${AVD_NAME}.avd`);
            await fs.promises
                .rm(path.join(avdDir, 'snapshots', SNAPSHOT_NAME), { recursive: true, force: true })
                .catch(() => undefined);
        } finally {
            await this.execCommand(adbExe, ['-s', serial, 'unroot'], 8000).catch(() => null);
            await sleep(600);
            await this.execCommand(adbExe, ['-s', serial, 'wait-for-device'], 12_000).catch(() => null);
            await this.execCommand(
                adbExe,
                ['-s', serial, 'shell', buildAndroidProvisionSettingsCommand()],
                6000
            ).catch(() => undefined);
        }
    }

    /**
     * 在安卓模拟器中自动解锁屏幕、授予悬浮窗与后台启动权限，并通过无界面后台广播拉起 :agent 前台服务（零屏幕闪烁）。
     */
    private async configureAndWakeConnectorInEmulator(adbExe: string, serial: string): Promise<void> {
        const shellCmd = [
            `wm dismiss-keyguard 2>/dev/null || true`,
            `cmd audio set-ringer-mode NORMAL >/dev/null 2>&1 || true`,
            `cmd media_session volume --stream 2 --adj unmute >/dev/null 2>&1 || true`,
            `cmd media_session volume --stream 2 --set 1 >/dev/null 2>&1 || true`,
            `cmd media_session volume --stream 1 --adj unmute >/dev/null 2>&1 || true`,
            `cmd media_session volume --stream 5 --adj unmute >/dev/null 2>&1 || true`,
            `cmd media_session volume --stream 4 --adj mute >/dev/null 2>&1 || true`,
            `cmd media_session volume --stream 3 --adj unmute >/dev/null 2>&1 || true`,
            `cmd media_session volume --stream 3 --set 15 >/dev/null 2>&1 || true`,
            `appops set ${NETHERLINK_PACKAGE} SYSTEM_ALERT_WINDOW allow`,
            `pm grant ${NETHERLINK_PACKAGE} android.permission.POST_NOTIFICATIONS 2>/dev/null || true`,
            `appops set ${NETHERLINK_PACKAGE} RUN_ANY_IN_BACKGROUND allow`,
            `dumpsys deviceidle whitelist +${NETHERLINK_PACKAGE}`,
            `cmd deviceidle tempwhitelist -d 60000 ${NETHERLINK_PACKAGE}`,
            `am broadcast -a ${NETHERLINK_ADB_WAKE_ACTION} -n ${NETHERLINK_ADB_CONTROL_RECEIVER_COMPONENT} --include-stopped-packages`,
        ].join('; ');
        await this.execCommand(adbExe, ['-s', serial, 'shell', shellCmd], 10_000).catch(() => undefined);
    }

    /**
     * 在模拟器运行态下实时重查已安装的游戏与连接器包（若连接器缺失且未被用户手动卸载则自动静默补装并唤醒），
     * 防止冷启动初期 PackageManager 尚未扫描完毕导致的瞬态“未安装游戏”假阴性永久卡住启动入口。
     */
    public async recheckInstalledPackages(): Promise<BuiltinEmulatorSnapshot> {
        const adbExe = this.getResolvedAdbPath();
        if (adbExe && this.vmState === 'running') {
            await this.refreshInstalledPackages(adbExe, this.serial);
            const uninstalledByUser = this.context.globalState.get<boolean>(CONNECTOR_UNINSTALLED_BY_USER_KEY, false);
            const bundledApk = path.join(this.context.extensionPath, 'bin', 'android', BUNDLED_APK_NAME);
            if (!this.netherLinkInstalled && !uninstalledByUser && fs.existsSync(bundledApk)) {
                const res = await this.execCommand(adbExe, ['-s', this.serial, 'install', '-r', bundledApk], 90_000).catch(
                    () => null
                );
                if (res && res.exitCode === 0) {
                    this.netherLinkInstalled = true;
                    await this.configureAndWakeConnectorInEmulator(adbExe, this.serial);
                }
            }
            this.emitState();
        }
        return this.getSnapshot();
    }

    private async refreshInstalledPackages(adbExe: string, serial: string): Promise<void> {
        let lines = new Set<string>();
        for (let attempt = 0; attempt < 6; attempt++) {
            const res = await this.execCommand(adbExe, ['-s', serial, 'shell', 'pm', 'list', 'packages'], 10_000).catch(
                () => null
            );
            if (res && res.exitCode === 0) {
                lines = new Set(
                    res.stdout
                        .split(/\r?\n/)
                        .map(l => l.trim().replace(/^package:/, ''))
                        .filter(Boolean)
                );
                // 正常 Android 系统至少包含数十个系统包；少于 20 个说明冷启动初期 PackageManager 尚未就绪
                if (lines.size >= 20) {
                    break;
                }
            }
            if (attempt < 5) {
                await sleep(1200);
            }
        }

        let hasConnector = lines.has(NETHERLINK_PACKAGE);
        let hasMcTest = lines.has(MCTEST_PACKAGE);

        // 二次精确路径确认：防止多用户解锁过渡期 pm list packages 漏报已落盘在 /data/app 的应用包
        if (!hasMcTest) {
            const mcPathRes = await this.execCommand(
                adbExe,
                ['-s', serial, 'shell', 'pm', 'path', MCTEST_PACKAGE],
                5000
            ).catch(() => null);
            if (mcPathRes && mcPathRes.exitCode === 0 && mcPathRes.stdout.includes('package:')) {
                hasMcTest = true;
            }
        }
        if (!hasConnector) {
            const nlPathRes = await this.execCommand(
                adbExe,
                ['-s', serial, 'shell', 'pm', 'path', NETHERLINK_PACKAGE],
                5000
            ).catch(() => null);
            if (nlPathRes && nlPathRes.exitCode === 0 && nlPathRes.stdout.includes('package:')) {
                hasConnector = true;
            }
        }

        if (lines.size >= 20 || hasMcTest || hasConnector) {
            const prevNl = this.netherLinkInstalled;
            const prevMc = this.mcTestInstalled;
            this.netherLinkInstalled = hasConnector;
            this.mcTestInstalled = hasMcTest;
            void this.context.globalState.update(MCTEST_INSTALLED_CACHE_KEY, hasMcTest);
            if (prevNl !== hasConnector || prevMc !== hasMcTest) {
                this.emitState();
            }
        }
    }

    private async verifyManagedAvdOnSerial(adbExe: string, serial: string): Promise<boolean> {
        const avdRes = await this.execCommand(adbExe, ['-s', serial, 'emu', 'avd', 'name'], 3500).catch(() => null);
        if (!avdRes || avdRes.exitCode !== 0) {
            return false;
        }
        const firstLine = (avdRes.stdout.split(/\r?\n/)[0] || '').trim();
        return (
            firstLine === AVD_NAME ||
            (LEGACY_AVD_NAMES as readonly string[]).includes(firstLine)
        );
    }

    private async reconcileRunningState(probeAllAdbDevices = true): Promise<void> {
        if (
            this.vmState === 'starting' ||
            this.vmState === 'stopping' ||
            this.busyAction === 'start' ||
            this.busyAction === 'stop'
        ) {
            return;
        }
        const adbExe = this.getResolvedAdbPath();
        if (!adbExe) {
            return;
        }
        const candidatePorts: number[] = [this.port];
        if (this.port !== 5554) {
            candidatePorts.push(5554);
        }

        if (!probeAllAdbDevices) {
            // 启动期零子进程快速过滤：先用纯本地 TCP 端口探测判断是否有模拟器正在监听控制台端口，
            // 若端口全部关闭说明本机无运行中的模拟器，直接跳过避免无故冷拉起后台 adb.exe server
            let anyOpen = false;
            for (const p of candidatePorts) {
                if (await isTcpPortOpen(p, 80)) {
                    anyOpen = true;
                    break;
                }
            }
            if (!anyOpen) {
                if (this.vmState === 'running') {
                    this.vmState = 'stopped';
                    this.qemuPid = 0;
                    this.stopWindowSweeps();
                }
                return;
            }
        } else {
            const devOut = await this.execCommand(adbExe, ['devices'], 5000).catch(() => null);
            if (devOut && devOut.exitCode === 0) {
                for (const line of devOut.stdout.split(/\r?\n/)) {
                    const m = /^emulator-(\d+)\s+device\b/.exec(line.trim());
                    if (m) {
                        const p = Number(m[1]);
                        if (Number.isInteger(p) && p >= 5554 && !candidatePorts.includes(p)) {
                            candidatePorts.push(p);
                        }
                    }
                }
            }
        }

        for (const candidatePort of candidatePorts) {
            const open = await isTcpPortOpen(candidatePort, 120);
            if (!open) {
                continue;
            }
            const candidateSerial = `emulator-${candidatePort}`;
            const isOurs = await this.verifyManagedAvdOnSerial(adbExe, candidateSerial);
            if (!isOurs) {
                continue;
            }
            const prop = await this.execCommand(
                adbExe,
                ['-s', candidateSerial, 'shell', 'getprop', 'sys.boot_completed'],
                4000
            ).catch(() => null);
            if (prop && prop.exitCode === 0 && prop.stdout.trim() === '1') {
                const wasStopped = this.vmState !== 'running';
                if (this.port !== candidatePort) {
                    this.port = candidatePort;
                    void this.context.globalState.update(PORT_STATE_KEY, candidatePort);
                }
                this.vmState = 'running';
                await this.refreshInstalledPackages(adbExe, this.serial);
                if (wasStopped && this.netherLinkInstalled) {
                    await this.configureAndWakeConnectorInEmulator(adbExe, this.serial);
                }
                this.startSteadyWindowSweep();
                return;
            }
        }

        if (this.vmState === 'running') {
            this.vmState = 'stopped';
            this.qemuPid = 0;
            this.stopWindowSweeps();
        }
    }

    private async forceStopQemuProcesses(
        adbExe?: string,
        avdDir?: string,
        allowSnapshotOnKill?: boolean
    ): Promise<void> {
        const wasFullyBooted =
            allowSnapshotOnKill !== undefined
                ? allowSnapshotOnKill
                : this.vmState === 'running' || this.vmState === 'stopping';
        if (adbExe) {
            await this.execCommand(adbExe, ['-s', this.serial, 'shell', 'sync'], 2500).catch(() => undefined);
            // 仅在已完成开机时发送 emu kill；未完成开机的半死状态严禁触发快照保存后又被 taskkill 腰斩写坏 qcow2/ext4
            if (wasFullyBooted) {
                await this.execCommand(adbExe, ['-s', this.serial, 'emu', 'kill'], 5000).catch(() => undefined);
            }
        }
        if (this.qemuPid > 0) {
            await this.execCommand('taskkill.exe', ['/PID', String(this.qemuPid), '/T', '/F'], 5000).catch(
                () => undefined
            );
        }
        if (this.emulatorChild?.pid) {
            await this.execCommand('taskkill.exe', ['/PID', String(this.emulatorChild.pid), '/T', '/F'], 5000).catch(
                () => undefined
            );
        }
        if (!wasFullyBooted && avdDir) {
            await fs.promises
                .rm(path.join(avdDir, 'snapshots', SNAPSHOT_NAME), { recursive: true, force: true })
                .catch(() => undefined);
        }
    }

    private handleOverlayStopRequest(): void {
        if (this.vmState === 'running') {
            void this.stopEmulator();
        } else if (this.vmState === 'starting') {
            this.bootStopRequested = true;
            void this.forceStopQemuProcesses(this.getResolvedAdbPath());
        }
    }

    private handleOverlayHideRequest(): void {
        if (this.windowVisible) {
            void this.setWindowVisible(false, false);
        }
    }

    private startBootWindowSweep(): void {
        this.stopWindowSweeps();
        const startedAt = Date.now();
        this.bootSweepTimer = setInterval(() => {
            if (this.disposed || Date.now() - startedAt > 22_000) {
                if (this.bootSweepTimer) {
                    clearInterval(this.bootSweepTimer);
                    this.bootSweepTimer = undefined;
                }
                return;
            }
            void manageEmulatorWindowsNative(this.context.extensionPath, this.runtimeDir, !this.windowVisible).then(
                res => {
                    if (res && res.qemuPid > 0 && this.qemuPid !== res.qemuPid) {
                        this.qemuPid = res.qemuPid;
                        this.emitState();
                    }
                    if (res?.stopRequested) {
                        this.handleOverlayStopRequest();
                    } else if (res?.hideRequested) {
                        this.handleOverlayHideRequest();
                    } else if (res?.reloadWorldRequested) {
                        this.reloadWorldEmitter.fire();
                    }
                }
            );
        }, 180);
        this.bootSweepTimer.unref?.();
    }

    private startSteadyWindowSweep(): void {
        if (this.bootSweepTimer) {
            clearInterval(this.bootSweepTimer);
            this.bootSweepTimer = undefined;
        }
        if (this.windowSweepTimer) {
            return;
        }
        const sweepOnce = () => {
            void manageEmulatorWindowsNative(this.context.extensionPath, this.runtimeDir, !this.windowVisible).then(
                async res => {
                    if (res?.stopRequested) {
                        this.handleOverlayStopRequest();
                        return;
                    }
                    if (res?.hideRequested) {
                        this.handleOverlayHideRequest();
                        return;
                    }
                    if (res?.reloadWorldRequested) {
                        this.reloadWorldEmitter.fire();
                    }
                    if (res && res.qemuPid > 0) {
                        if (this.qemuPid !== res.qemuPid) {
                            this.qemuPid = res.qemuPid;
                            this.emitState();
                        }
                    } else if (this.vmState === 'running') {
                        const alive = await isTcpPortOpen(this.port, 150);
                        if (!alive) {
                            this.stopWindowSweeps();
                            this.vmState = 'stopped';
                            this.qemuPid = 0;
                            this.emitState();
                        }
                    }
                }
            );
        };
        sweepOnce();
        const intervalMs = this.windowVisible ? 200 : 2400;
        this.windowSweepTimer = setInterval(sweepOnce, intervalMs);
        this.windowSweepTimer.unref?.();
    }

    private stopWindowSweeps(): void {
        if (this.bootSweepTimer) {
            clearInterval(this.bootSweepTimer);
            this.bootSweepTimer = undefined;
        }
        if (this.windowSweepTimer) {
            clearInterval(this.windowSweepTimer);
            this.windowSweepTimer = undefined;
        }
    }

    private updateProgress(progress: EmulatorProvisionProgress): void {
        this.progress = progress;
        this.emitState();
    }

    private execCommand(
        executable: string,
        args: readonly string[],
        timeoutMs: number,
        cwd?: string
    ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
        return new Promise((resolve, reject) => {
            const child = cp.spawn(executable, [...args], {
                ...(cwd ? { cwd } : {}),
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '';
            let stderr = '';
            let settled = false;

            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    child.kill();
                    reject(new Error(`Timeout executing ${path.basename(executable)}`));
                }
            }, timeoutMs);
            timer.unref?.();

            child.stdout?.on('data', (chunk: Buffer) => {
                stdout += chunk.toString('utf8');
            });
            child.stderr?.on('data', (chunk: Buffer) => {
                if (stderr.length < 32768) {
                    stderr += chunk.toString('utf8');
                }
            });
            child.once('error', err => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
            });
            child.once('close', code => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve({ exitCode: code, stdout, stderr });
                }
            });
        });
    }

    private emitState(): void {
        if (!this.disposed) {
            this.stateEmitter.fire(this.getSnapshot());
        }
    }
}
