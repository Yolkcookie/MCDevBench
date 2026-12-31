import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getMcdevSetting, updateMcdevSetting } from '../config';
import { isNlkGamePhaseLive, parseNlkJsonOutput } from '../netherlink/protocol';
import {
    discoverAngleDirectory,
    inspectManagedTranslatorApk,
    installDeveloperApkToRuntimeDir,
    normalizeTranslatorJitMode,
    resolveDefaultApkTranslatorHomeDir,
    shouldSuggestMultiLaneFallbackOnLaunchFailure,
    validateDeveloperApkFile,
} from './core';
import {
    AngleDiscoverySource,
    ApkTranslatorJitMode,
    ApkTranslatorSnapshot,
} from './types';

const LEGACY_APK_TRANSLATOR_APK_PATH_KEY = 'apkTranslator.apkPath';
const LAST_APK_SOURCE_DIR_STATE_KEY = 'apkTranslator.lastSourceDir';
export const APK_TRANSLATOR_RUNTIME_DIR_KEY = 'apkTranslator.runtimeDir';
export const APK_TRANSLATOR_JIT_MODE_KEY = 'apkTranslator.jitMode';

export interface ApkTranslatorCoordinator {
    readonly resolveNlkPath: () => string;
    readonly openLocalPairingTicket: () => Promise<{ readonly hostPort: string; readonly code: string }>;
    readonly onTranslatorConnected: (deviceId: string) => Promise<void>;
    readonly onTranslatorStateUpdated: () => Promise<void>;
}

interface RawApkAgentStatus {
    running?: boolean;
    pid?: number;
    configured?: boolean;
    device_id?: string;
    device_name?: string;
    apk_path?: string;
    angle_dir?: string;
    runtime_dir?: string;
    jit_mode?: string;
    window_visible?: boolean;
    link?: {
        state?: string;
        last_error?: { message?: string } | string;
    };
    game?: {
        phase?: string;
        pid?: number;
        window_visible?: boolean;
        engine_version?: string;
        game_semver?: string;
    };
}

export class ApkTranslatorManager implements vscode.Disposable {
    private readonly stateEmitter = new vscode.EventEmitter<ApkTranslatorSnapshot>();
    private readonly windowVisibleEmitter = new vscode.EventEmitter<boolean>();
    public readonly onDidChangeState = this.stateEmitter.event;
    public readonly onDidChangeWindowVisible = this.windowVisibleEmitter.event;

    private coordinator?: ApkTranslatorCoordinator;
    private persistentAgentProcess?: cp.ChildProcess;
    private initEnvTimer?: NodeJS.Timeout;
    private localEnvInitialized = false;
    private bootAutoConnectChecked = false;
    private disposed = false;

    private angleReady = false;
    private angleDir = '';
    private angleSource: AngleDiscoverySource = 'none';

    private apkPath = '';
    private apkDisplayName = '';
    private apkValid = false;
    private apkSizeMB = 0;
    private runtimeDir = '';
    private jitMode: ApkTranslatorJitMode = 'nemc';
    private legacySettingMigrationPromise?: Promise<void>;

    private daemonRunning = false;
    private daemonPid = 0;
    private gamePid = 0;
    private paired = false;
    private online = false;
    private deviceId = '';
    private deviceName = 'APK Translator';
    private gamePhase = 'none';
    private windowVisible = false;
    private explicitWindowVisibleDesired?: boolean;
    private engineVersion?: string;
    private gameSemVer?: string;

    private busyAction: string | null = null;
    private connectInFlightPromise?: Promise<boolean>;
    private switchJitInFlightPromise?: Promise<void>;
    private lastMessage?: string;
    private lastError?: string;
    private dismissedErrorText: string | null = null;

    constructor(private readonly context: vscode.ExtensionContext) {
        this.reloadSavedSettings();
        // 延迟至首屏激活之后再探测 ANGLE 目录与本地 base.apk 元数据，避免阻塞 VS Code 窗口启动
        this.initEnvTimer = setTimeout(() => {
            this.initEnvTimer = undefined;
            if (!this.disposed && !this.localEnvInitialized) {
                this.refreshLocalEnvironmentSync();
                this.emitState();
            }
        }, 350);
        this.initEnvTimer.unref?.();
    }

    public get isZh(): boolean {
        return vscode.env.language.toLowerCase().startsWith('zh');
    }

    public get isSupported(): boolean {
        return process.platform === 'win32' && process.arch === 'x64';
    }

    public bindCoordinator(coordinator: ApkTranslatorCoordinator): void {
        this.coordinator = coordinator;
    }

    public getManagedDeviceId(): string {
        return this.deviceId;
    }

    public getActiveGamePid(): number {
        return this.gamePid;
    }

    /**
     * 解析并返回当前动态转译器引擎宿主（nl_apk_host.exe / nemc-dev-runner.exe）的真实进程 PID。
     */
    public async ensureResolvedGamePid(): Promise<number> {
        if (this.gamePid > 0 && isNlkGamePhaseLive(this.gamePhase)) {
            return this.gamePid;
        }
        if (this.isSupported && this.shouldPollAgentDaemon()) {
            await this.queryAgentDaemonStatus();
        }
        return this.gamePid > 0 ? this.gamePid : this.daemonPid;
    }

    public getSnapshot(): ApkTranslatorSnapshot {
        if (!this.localEnvInitialized) {
            this.refreshLocalEnvironmentSync();
        }
        const hostBinaryReady = this.checkHostBinariesExist();
        const effectiveRtDir = this.getEffectiveRuntimeDir();
        const gameRunning = isNlkGamePhaseLive(this.gamePhase);
        const activePid = gameRunning && this.gamePid > 0 ? this.gamePid : this.daemonRunning ? this.daemonPid : 0;
        return {
            supported: this.isSupported,
            hostBinaryReady,
            angleReady: this.angleReady,
            angleDir: this.angleDir,
            angleSource: this.angleSource,
            apkPath: this.apkValid ? this.apkPath : '',
            apkValid: this.apkValid,
            apkFileName: this.apkValid
                ? this.apkDisplayName || path.basename(this.apkPath)
                : '',
            apkSizeMB: this.apkSizeMB,
            runtimeDir: effectiveRtDir,
            jitMode: this.jitMode,
            daemonRunning: this.daemonRunning,
            pid: activePid,
            paired: this.paired,
            online: this.online,
            deviceId: this.deviceId,
            deviceName:
                this.deviceName && this.deviceName !== 'APK 动态转译器'
                    ? this.deviceName
                    : 'APK Translator',
            gamePhase: this.gamePhase,
            gameRunning,
            windowVisible: this.windowVisible,
            engineVersion: this.engineVersion,
            gameSemVer: this.gameSemVer,
            busyAction: this.busyAction,
            lastMessage: this.lastMessage,
            lastError: this.lastError,
        };
    }

    /**
     * 清除错误横幅提示并记录已关闭状态，防止后台轮询或面板折叠重开时重复弹出旧错误。
     */
    public clearError(): void {
        if (this.lastError) {
            this.dismissedErrorText = this.lastError;
            this.lastError = undefined;
            this.emitState();
        }
    }

    public async refreshEnvironment(): Promise<ApkTranslatorSnapshot> {
        this.reloadSavedSettings();
        await this.migrateLegacyExternalApkSettingIfNeeded();
        this.refreshLocalEnvironmentSync();
        if (this.shouldPollAgentDaemon()) {
            await this.queryAgentDaemonStatus();
        }
        this.emitState();
        return this.getSnapshot();
    }

    /**
     * 供后台周期性轮询调用的轻量状态同步：
     * - 当转译器守护进程未运行且本地无 daemon.json 时零子进程、零磁盘扫描直接返回；
     * - 仅在守护进程活跃时查询状态，且仅当关键状态字段变化时才触发事件重绘。
     */
    public async pollStatusIfActive(): Promise<void> {
        if (this.disposed || !this.isSupported) {
            return;
        }
        if (!this.localEnvInitialized) {
            this.refreshLocalEnvironmentSync();
        }
        if (!this.shouldPollAgentDaemon()) {
            return;
        }
        const prevKey = `${this.daemonRunning}|${this.daemonPid}|${this.gamePid}|${this.paired}|${this.online}|${this.gamePhase}|${this.windowVisible}|${this.jitMode}`;
        await this.queryAgentDaemonStatus();
        const nextKey = `${this.daemonRunning}|${this.daemonPid}|${this.gamePid}|${this.paired}|${this.online}|${this.gamePhase}|${this.windowVisible}|${this.jitMode}`;
        if (prevKey !== nextKey) {
            this.emitState();
        }
    }

    /**
     * 扩展启动或守护进程刷新时调用：若用户此前已安装并配对过 APK 动态转译器，自动静默拉起 apk-agent 上线。
     */
    public async ensureOnlineIfPreviouslyPaired(): Promise<void> {
        if (this.disposed || !this.isSupported || this.bootAutoConnectChecked) {
            return;
        }
        this.bootAutoConnectChecked = true;
        this.reloadSavedSettings();
        await this.migrateLegacyExternalApkSettingIfNeeded();
        this.refreshLocalEnvironmentSync();
        if (!this.hasSavedPairingOnDisk() || !this.apkValid || (!this.angleReady && this.jitMode !== 'nemc')) {
            if (this.shouldPollAgentDaemon()) {
                await this.queryAgentDaemonStatus();
            }
            this.emitState();
            return;
        }
        await this.queryAgentDaemonStatus();
        if (!this.daemonRunning) {
            this.ensurePersistentAgentProcess();
            await this.waitForAgentDaemonReady(4000);
        }
        await this.runApkAgentCli(['start', ...this.buildCliConfigFlags()], 10_000).catch(() => null);
        await this.queryAgentDaemonStatus();
        this.emitState();
    }

    /**
     * 弹出文件选择框选择网易《我的世界》ARM64 开发者 APK，校验后导入至转译器自有目录 (<runtimeDir>/app/base.apk) 并自动接入设备列表。
     */
    public async browseAndSelectApk(): Promise<void> {
        this.beginUserAction();
        if (isNlkGamePhaseLive(this.gamePhase)) {
            this.setError(
                this.isZh
                    ? '请先停止运行中的转译器游戏会话后再安装或更换游戏包'
                    : 'Stop the running translator game session before installing or replacing the APK.'
            );
            return;
        }
        const lastSourceDir = (
            this.context.globalState.get<string>(LAST_APK_SOURCE_DIR_STATE_KEY, '') || ''
        ).trim();
        const defaultUri =
            lastSourceDir && fs.existsSync(lastSourceDir)
                ? vscode.Uri.file(lastSourceDir)
                : undefined;

        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            defaultUri,
            openLabel: this.isZh ? '安装游戏 APK' : 'Install Game APK',
            title: this.isZh
                ? '选择网易《我的世界》64 位 (arm64-v8a) 开发者测试启动器 APK（将导入至转译器存储目录）'
                : 'Select NetEase Minecraft ARM64 Developer Launcher APK (imported into translator directory)',
            filters: {
                [this.isZh ? 'Android 安装包 (*.apk)' : 'Android Package (*.apk)']: ['apk'],
            },
        });
        if (!picked || picked.length === 0) {
            return;
        }

        const chosenPath = picked[0].fsPath;
        await this.context.globalState.update(LAST_APK_SOURCE_DIR_STATE_KEY, path.dirname(chosenPath));

        const check = validateDeveloperApkFile(chosenPath);
        if (!check.valid) {
            const errMsg =
                (this.isZh ? check.errorMessageZh : check.errorMessageEn) ||
                (this.isZh ? '无效的开发者 APK' : 'Invalid developer APK');
            this.setError(errMsg);
            return;
        }

        await this.runWithBusy('installGame', async () => {
            const targetRtDir = this.getEffectiveRuntimeDir();
            const installed = await installDeveloperApkToRuntimeDir(chosenPath, targetRtDir);
            this.apkPath = installed.apkPath;
            this.apkDisplayName = installed.displayFileName;
            this.apkValid = installed.installed;
            this.apkSizeMB = installed.apkSizeMB;
            this.emitState();
        });

        if (!this.apkValid) {
            return;
        }

        // 导入自有目录落盘后立即自动配对/同步配置并上线至设备列表
        await this.enableAndConnect(true);
    }

    /**
     * 选择自定义沙盒数据与已安装游戏存放目录（若新目录尚无游戏包且原目录已安装，自动一并迁移）。
     */
    public async browseAndSetRuntimeDir(): Promise<void> {
        this.beginUserAction();
        if (isNlkGamePhaseLive(this.gamePhase)) {
            this.setError(
                this.isZh
                    ? '请先停止正在运行的转译器游戏会话后再更改存储目录'
                    : 'Stop the running translator game session before changing the runtime directory.'
            );
            return;
        }
        const previousDir = this.getEffectiveRuntimeDir();
        const previousInstalled = inspectManagedTranslatorApk(previousDir);
        const defaultUri = fs.existsSync(previousDir) ? vscode.Uri.file(previousDir) : undefined;
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            defaultUri,
            openLabel: this.isZh ? '选择转译器存储目录' : 'Select Translator Storage Folder',
            title: this.isZh
                ? '选择 APK 动态转译器的游戏包、沙盒存档与 JIT 缓存存放目录'
                : 'Select Game APK, Sandbox & JIT Cache Directory for APK Translator',
        });
        if (!picked || picked.length === 0) {
            return;
        }
        const nextDir = picked[0].fsPath;
        await this.runWithBusy('changeDir', async () => {
            const nextInstalled = inspectManagedTranslatorApk(nextDir);
            if (!nextInstalled.installed && previousInstalled.installed) {
                await installDeveloperApkToRuntimeDir(
                    previousInstalled.apkPath,
                    nextDir,
                    previousInstalled.displayFileName
                );
            }
            this.runtimeDir = nextDir;
            await updateMcdevSetting(APK_TRANSLATOR_RUNTIME_DIR_KEY, this.runtimeDir, '');
            this.refreshLocalEnvironmentSync();
            if (this.daemonRunning) {
                await this.runApkAgentCli(['configure', ...this.buildCliConfigFlags()], 8000);
            }
            await this.queryAgentDaemonStatus();
            this.lastMessage = this.isZh
                ? '已更新转译器存储目录'
                : 'Updated translator storage directory';
        });
    }

    private formatJitModeDisplayLabel(mode: ApkTranslatorJitMode): string {
        if (this.isZh) {
            return mode === 'nemc' ? '虚拟内存映射' : mode === 'single' ? '单路兼容' : '多路并行';
        }
        return mode === 'nemc'
            ? 'Virtual Memory Mapping'
            : mode === 'single'
              ? 'Single-Lane Compatible'
              : 'Multi-Lane Parallel';
    }

    /**
     * 若当前存在正在执行中的转译引擎切换操作，等待其完成后再继续启动流程。
     */
    public async waitForPendingJitSwitch(): Promise<void> {
        if (this.switchJitInFlightPromise) {
            await this.switchJitInFlightPromise.catch(() => undefined);
        }
    }

    /**
     * 切换动态转译器引擎（多路并行 / 单路兼容 / 虚拟内存映射）：
     * - 若游戏正在运行中：不中断当前游戏，保存并在后台登记新引擎配置，弹出提示告知将在下次启动游戏时使用新转译器；
     * - 若游戏未在运行：停止残余旧转译宿主，切换为新的转译器引擎并保持在线启用，同时将当前选定设备同步至转译器。
     */
    public async setJitMode(mode: ApkTranslatorJitMode): Promise<void> {
        while (this.switchJitInFlightPromise) {
            await this.switchJitInFlightPromise.catch(() => undefined);
        }
        const task = this.doSetJitMode(mode);
        this.switchJitInFlightPromise = task;
        try {
            await task;
        } finally {
            if (this.switchJitInFlightPromise === task) {
                this.switchJitInFlightPromise = undefined;
            }
        }
    }

    private async doSetJitMode(mode: ApkTranslatorJitMode): Promise<void> {
        this.beginUserAction();
        const normalized = normalizeTranslatorJitMode(mode);
        if (!this.localEnvInitialized) {
            this.refreshLocalEnvironmentSync();
        }
        if (this.shouldPollAgentDaemon()) {
            await this.queryAgentDaemonStatus();
        }

        const gameCurrentlyRunning = isNlkGamePhaseLive(this.gamePhase);
        const wasTranslatorActive = Boolean(
            this.daemonRunning || this.online || this.persistentAgentProcess
        );
        if (normalized === this.jitMode) {
            this.emitState();
            if (wasTranslatorActive && this.deviceId) {
                await this.coordinator?.onTranslatorConnected(this.deviceId);
            } else {
                await this.coordinator?.onTranslatorStateUpdated();
            }
            return;
        }

        const prevJitMode = this.jitMode;
        const modeLabel = this.formatJitModeDisplayLabel(normalized);

        // 从 nemc 切往 multi / single 前先校验运行期组件与 ANGLE 是否齐全，避免原地热切下发空参数后报错
        if (wasTranslatorActive && normalized !== 'nemc') {
            this.refreshLocalEnvironmentSync();
            const missingBin = !this.checkHostBinariesExist(normalized);
            if (missingBin || !this.angleReady) {
                this.lastError = this.isZh
                    ? `无法切换为「${modeLabel}」转译器：缺少 ${missingBin ? 'nl_apk_host 运行组件' : 'ANGLE 图形库'}`
                    : `Cannot switch to "${modeLabel}" translator: missing ${missingBin ? 'nl_apk_host binary' : 'ANGLE graphics libraries'}`;
                this.emitState();
                await this.coordinator?.onTranslatorStateUpdated();
                void vscode.window.showErrorMessage(this.lastError);
                return;
            }
        }

        const rollbackJitMode = async (): Promise<void> => {
            this.jitMode = prevJitMode;
            await updateMcdevSetting(APK_TRANSLATOR_JIT_MODE_KEY, prevJitMode, 'nemc');
        };

        this.jitMode = normalized;
        await updateMcdevSetting(APK_TRANSLATOR_JIT_MODE_KEY, normalized, 'nemc');

        // 转译器未在运行时切换引擎仅保存首选引擎配置，不自动启动转译器守护进程
        if (!gameCurrentlyRunning && !wasTranslatorActive) {
            this.lastMessage = this.isZh
                ? `已切换为「${modeLabel}」转译器`
                : `Switched to "${modeLabel}" translator engine`;
            this.emitState();
            await this.coordinator?.onTranslatorStateUpdated();
            return;
        }

        if (gameCurrentlyRunning) {
            let configureErr: string | undefined;
            if (this.daemonRunning) {
                try {
                    await this.runApkAgentCli(['configure', '--jit', normalized], 6000);
                } catch (err) {
                    configureErr = err instanceof Error ? err.message : String(err);
                }
                await this.queryAgentDaemonStatus();
            }
            if (configureErr || (this.daemonRunning && this.jitMode !== normalized)) {
                await rollbackJitMode();
                this.lastError = this.isZh
                    ? `切换为「${modeLabel}」转译器失败：${configureErr || '守护进程未应用目标引擎'}`
                    : `Failed to switch to "${modeLabel}" translator engine: ${configureErr || 'daemon kept previous engine'}`;
                this.emitState();
                await this.coordinator?.onTranslatorStateUpdated();
                void vscode.window.showErrorMessage(this.lastError);
                return;
            }
            const deferMsg = this.isZh
                ? `游戏正在运行中，已切换为「${modeLabel}」转译器，将在下次启动游戏时生效。`
                : `Game is currently running. Switched to "${modeLabel}"; the new translator engine will take effect on next game launch.`;
            this.lastMessage = deferMsg;
            this.emitState();
            if (this.deviceId) {
                await this.coordinator?.onTranslatorConnected(this.deviceId);
            } else {
                await this.coordinator?.onTranslatorStateUpdated();
            }
            void vscode.window.showInformationMessage(deferMsg);
            return;
        }

        // 游戏未在运行：若 apk-agent 已在线，直接停止任何残余旧引擎宿主并原地热切新引擎配置（零掉线窗口期）
        if (this.daemonRunning && this.online) {
            let switchErr: string | undefined;
            await this.runWithBusy('switchJit', async () => {
                await this.runApkAgentCli(['stop-game'], 6000).catch(() => null);
                try {
                    const cfgRes = await this.runApkAgentCli(
                        ['configure', ...this.buildCliConfigFlags()],
                        6000
                    );
                    if (cfgRes) {
                        this.applyAgentStatusPayload(cfgRes);
                    } else {
                        await this.queryAgentDaemonStatus();
                    }
                } catch (err) {
                    switchErr = err instanceof Error ? err.message : String(err);
                    await this.queryAgentDaemonStatus();
                }
            });
            if (switchErr || this.jitMode !== normalized) {
                await rollbackJitMode();
                this.lastError = this.isZh
                    ? `切换为「${modeLabel}」转译器失败：${switchErr || '守护进程未应用目标引擎'}`
                    : `Failed to switch to "${modeLabel}" translator engine: ${switchErr || 'daemon kept previous engine'}`;
                this.emitState();
                await this.coordinator?.onTranslatorStateUpdated();
                void vscode.window.showErrorMessage(this.lastError);
                return;
            }
            if (this.online && this.deviceId) {
                this.lastMessage = this.isZh
                    ? `已切换为「${modeLabel}」转译器并就绪`
                    : `Switched to "${modeLabel}" translator engine and ready`;
                this.emitState();
                await this.coordinator?.onTranslatorConnected(this.deviceId);
                return;
            }
        }

        if (wasTranslatorActive) {
            await this.runWithBusy('switchJit', async () => {
                await this.runApkAgentCli(['stop'], 10_000).catch(() => null);
                this.killPersistentAgentProcess();
                await this.queryAgentDaemonStatus();
            });
        }

        if (this.apkValid) {
            const ok = await this.enableAndConnect(true);
            if (ok) {
                this.lastMessage = this.isZh
                    ? `已停止旧转译器，切换为「${modeLabel}」并启用`
                    : `Switched to "${modeLabel}" translator engine and enabled`;
                this.emitState();
                if (this.deviceId) {
                    await this.coordinator?.onTranslatorConnected(this.deviceId);
                } else {
                    await this.coordinator?.onTranslatorStateUpdated();
                }
            }
        } else {
            this.emitState();
            if (this.deviceId) {
                await this.coordinator?.onTranslatorConnected(this.deviceId);
            } else {
                await this.coordinator?.onTranslatorStateUpdated();
            }
        }
    }

    /**
     * 启用 APK 动态转译器并静默配对接入本地 MCDevBench 设备列表。
     */
    public async enableAndConnect(fromApkSelection = false): Promise<boolean> {
        if (this.online && this.daemonRunning) {
            return true;
        }
        if (this.connectInFlightPromise) {
            return this.connectInFlightPromise;
        }
        const task = this.doEnableAndConnect(fromApkSelection);
        this.connectInFlightPromise = task;
        try {
            return await task;
        } finally {
            if (this.connectInFlightPromise === task) {
                this.connectInFlightPromise = undefined;
            }
        }
    }

    private async doEnableAndConnect(fromApkSelection = false): Promise<boolean> {
        if (!fromApkSelection) {
            this.beginUserAction();
        }
        if (!this.isSupported) {
            this.setError(
                this.isZh
                    ? 'APK 动态转译器当前仅支持 Windows x64 平台'
                    : 'APK dynamic translator is currently supported on Windows x64 only.'
            );
            return false;
        }
        this.refreshLocalEnvironmentSync();
        if (!this.checkHostBinariesExist()) {
            const missingErr =
                this.jitMode === 'nemc'
                    ? this.isZh
                        ? '未找到内置转译引擎组件 (nemc-dev-runner.exe)'
                        : 'Bundled translator engine binary (nemc-dev-runner.exe) is missing.'
                    : this.isZh
                        ? '未找到内置转译器二进制组件 (nl_apk_host.exe / nl_guest_dynarmic.dll)'
                        : 'Bundled translator binaries (nl_apk_host.exe / nl_guest_dynarmic.dll) are missing.';
            this.setError(missingErr);
            if (!fromApkSelection) {
                this.maybePromptSwitchToMultiLaneOnFailure(missingErr);
            }
            return false;
        }
        if (this.jitMode !== 'nemc' && (!this.angleReady || !this.angleDir)) {
            this.setError(
                this.isZh
                    ? '未检测到可用的 x64 ANGLE D3D11 图形组件 (libEGL.dll / libGLESv2.dll)'
                    : 'x64 ANGLE D3D11 libraries (libEGL.dll / libGLESv2.dll) were not found.'
            );
            return false;
        }
        if (!this.apkPath || !this.apkValid) {
            this.setError(
                this.isZh
                    ? '请先选择包含 arm64-v8a/libminecraftpe.so 的网易开发者 APK'
                    : 'Please select a NetEase developer APK containing arm64-v8a/libminecraftpe.so first.'
            );
            return false;
        }
        if (!this.coordinator) {
            this.setError(
                this.isZh ? '设备协调中心尚未就绪' : 'Device coordinator is not initialized.'
            );
            return false;
        }

        let notifyConnectedId: string | undefined;
        let notifyUpdated = false;
        await this.runWithBusy('connect', async () => {
            const desiredVis = this.explicitWindowVisibleDesired;
            this.ensurePersistentAgentProcess();
            await this.waitForAgentDaemonReady(5000);
            if (desiredVis !== undefined) {
                this.windowVisible = desiredVis;
            }

            // 若已在本地完成配对，直接更新配置并轮询等待回环连接变为 online
            if (this.paired || this.hasSavedPairingOnDisk()) {
                const cfgRes = await this.runApkAgentCli(
                    ['start', ...this.buildCliConfigFlags()],
                    10_000
                ).catch(() => null);
                if (cfgRes) {
                    this.applyAgentStatusPayload(cfgRes);
                }
                if (!this.online) {
                    await this.runApkAgentCli(['reconnect'], 8000).catch(() => null);
                }
                await this.waitForAgentOnline(6000);
                if (this.online && this.deviceId) {
                    this.explicitWindowVisibleDesired = undefined;
                    this.lastMessage = this.isZh
                        ? '已更新 APK 动态转译器配置并就绪'
                        : 'APK translator updated and online';
                    notifyConnectedId = this.deviceId;
                    return;
                }
            }

            // 静默向本地主 nlk daemon 申请无弹窗一次性配对码并完成回环握手
            if (desiredVis !== undefined) {
                this.windowVisible = desiredVis;
            }
            const ticket = await this.coordinator!.openLocalPairingTicket();
            const pairRes = await this.runApkAgentCli(
                ['pair', '--host', ticket.hostPort, '--code', ticket.code, ...this.buildCliConfigFlags()],
                18_000
            );
            if (!pairRes) {
                throw new Error(
                    this.isZh
                        ? '接入本地 MCDevBench 设备中心失败'
                        : 'Failed pairing APK translator with local MCDevBench hub'
                );
            }
            this.applyAgentStatusPayload(pairRes);
            // pair 命令返回时后台 I/O 线程仍在异步建立回环会话，等待 link.state 真正变为 online
            if (!this.online) {
                await this.waitForAgentOnline(8000);
            }
            if (!this.online) {
                await this.runApkAgentCli(['reconnect'], 6000).catch(() => null);
                await this.waitForAgentOnline(4000);
            }
            if (!this.online) {
                throw new Error(
                    this.isZh
                        ? 'APK 动态转译器已启动，但未能连入本地设备守护进程'
                        : 'APK translator daemon started, but failed to establish local hub session'
                );
            }
            this.explicitWindowVisibleDesired = undefined;
            this.lastMessage = this.isZh
                ? 'APK 动态转译器已接入设备列表，点击顶部「运行游戏 (PE)」即可启动测试'
                : 'APK translator connected. Click "Run Game (PE)" to launch.';
            if (this.deviceId) {
                notifyConnectedId = this.deviceId;
            } else {
                notifyUpdated = true;
            }
        });
        if (notifyConnectedId) {
            await this.coordinator?.onTranslatorConnected(notifyConnectedId);
        } else if (notifyUpdated) {
            await this.coordinator?.onTranslatorStateUpdated();
        }
        if (!this.online && !fromApkSelection) {
            this.maybePromptSwitchToMultiLaneOnFailure(this.lastError || '');
        }
        return this.online;
    }

    /**
     * 手动启用第一引擎（虚拟内存映射）失败时，弹出通知建议一键切换至「多路并行」引擎。
     */
    private maybePromptSwitchToMultiLaneOnFailure(errorMessage: string): void {
        if (
            !shouldSuggestMultiLaneFallbackOnLaunchFailure({
                isTranslatorTarget: true,
                jitMode: this.jitMode,
                errorMessage,
            })
        ) {
            return;
        }
        const switchBtn = this.isZh ? '切换为多路并行' : 'Switch to Multi-Lane Parallel';
        const promptText = this.isZh
            ? '动态转译器「虚拟内存映射」引擎启动失败，建议切换为「多路并行」引擎重试。'
            : 'Dynamic translator "Virtual Memory Mapping" engine failed to start. Switch to "Multi-Lane Parallel" and retry?';
        void vscode.window.showWarningMessage(promptText, switchBtn).then(async picked => {
            if (picked !== switchBtn || this.disposed) {
                return;
            }
            await this.setJitMode('multi');
            if (!this.online && this.apkValid) {
                await this.enableAndConnect(true);
            }
        });
    }

    /**
     * 停用并从设备列表解绑下线（保留已选 APK 路径以便下次一键重新启用）。
     */
    public async disableAndDisconnect(): Promise<void> {
        this.beginUserAction();
        await this.runWithBusy('disconnect', async () => {
            await this.runApkAgentCli(['disconnect'], 15_000).catch(() => null);
            this.killPersistentAgentProcess();
            await this.queryAgentDaemonStatus();
            this.lastMessage = this.isZh ? '已停用 APK 动态转译器' : 'APK translator disconnected';
            await this.coordinator?.onTranslatorStateUpdated();
        });
    }

    /**
     * 当用户在上方设备列表中点击删除按钮移除该转译器设备时，同步清理后台 apk-agent 配对状态。
     */
    public async handleRemovedFromDeviceList(): Promise<void> {
        await this.runApkAgentCli(['disconnect'], 12_000).catch(() => null);
        this.killPersistentAgentProcess();
        await this.queryAgentDaemonStatus();
        this.emitState();
    }

    /**
     * 停止当前运行中的转译器游戏会话（保持设备在线）。
     */
    public async stopRunningGame(): Promise<void> {
        this.beginUserAction();
        await this.runWithBusy('stopGame', async () => {
            await this.runApkAgentCli(['stop-game'], 12_000);
            await this.queryAgentDaemonStatus();
            await this.coordinator?.onTranslatorStateUpdated();
        });
    }

    /**
     * 切换原生 ANGLE D3D11 游戏窗口的弹出显示 / 后台停靠隐藏（与内嵌游戏视口双向同步）。
     */
    public async setWindowVisible(visible: boolean, notifyListeners = true): Promise<void> {
        this.explicitWindowVisibleDesired = visible;
        const flag = visible ? '--show-window' : '--hide-window';
        if (this.daemonRunning) {
            const res = await this.runApkAgentCli(['window', flag], 6000).catch(() => null);
            if (res) {
                this.applyAgentStatusPayload(res);
                this.explicitWindowVisibleDesired = undefined;
                this.emitState();
                if (notifyListeners && !this.disposed) {
                    this.windowVisibleEmitter.fire(this.windowVisible);
                }
                await this.coordinator?.onTranslatorStateUpdated();
                return;
            }
        }
        this.windowVisible = visible;
        this.emitState();
        if (notifyListeners && !this.disposed) {
            this.windowVisibleEmitter.fire(this.windowVisible);
        }
    }

    /**
     * 清空已编译的 Dynarmic ARM64->x64 JIT 代码缓存与 ANGLE 着色器缓存（先弹窗确认，删除后弹出 VS Code 通知）。
     */
    public async clearJitCache(): Promise<void> {
        this.beginUserAction();
        if (isNlkGamePhaseLive(this.gamePhase)) {
            this.setError(
                this.isZh
                    ? '请先停止运行中的游戏后再清空 JIT 编译缓存'
                    : 'Stop the running game before clearing the JIT cache.'
            );
            return;
        }

        const confirmLabel = this.isZh ? '确认删除' : 'Delete';
        const picked = await vscode.window.showWarningMessage(
            this.isZh ? '确定要清空动态转译器缓存吗？' : 'Clear dynamic translator caches?',
            {
                modal: true,
                detail: this.isZh
                    ? '将删除已缓存的 Dynarmic ARM64 → x64 JIT 指令块与 ANGLE 着色器缓存（已安装的游戏包与测试存档不受影响）。'
                    : 'This removes cached Dynarmic ARM64 → x64 JIT blocks and ANGLE shader caches. The installed game APK and test worlds will not be affected.',
            },
            confirmLabel
        );
        if (picked !== confirmLabel) {
            return;
        }

        let clearedOk = false;
        await this.runWithBusy('clearCache', async () => {
            const rtDir = this.getEffectiveRuntimeDir();
            const jitCacheDir = path.join(rtDir, 'jit-cache');
            await fs.promises.rm(jitCacheDir, { recursive: true, force: true }).catch(() => undefined);
            await fs.promises.mkdir(jitCacheDir, { recursive: true }).catch(() => undefined);
            await fs.promises.rm(path.join(rtDir, 'nemc-cache', 'shader_cache'), { recursive: true, force: true }).catch(() => undefined);
            await fs.promises.rm(path.join(rtDir, 'nemc-cache', 'jit_cache'), { recursive: true, force: true }).catch(() => undefined);
            if (this.daemonRunning) {
                await this.runApkAgentCli(['clear-cache'], 10_000).catch(() => null);
                await this.queryAgentDaemonStatus();
            }
            clearedOk = true;
        });

        if (clearedOk) {
            void vscode.window.showInformationMessage(
                this.isZh
                    ? '已清空动态转译器 JIT 与着色器缓存'
                    : 'Cleared dynamic translator JIT and shader caches'
            );
        }
    }

    public dispose(): void {
        this.disposed = true;
        if (this.initEnvTimer) {
            clearTimeout(this.initEnvTimer);
            this.initEnvTimer = undefined;
        }
        // 不在窗口关闭或重载时强杀全局共享 apk-agent，由多窗口复用或 2 分钟空闲退出守护优雅停止
        this.persistentAgentProcess = undefined;
        this.windowVisibleEmitter.dispose();
        this.stateEmitter.dispose();
    }

    // ---- 内部实现 ------------------------------------------------------------

    private beginUserAction(): void {
        this.dismissedErrorText = null;
        this.lastError = undefined;
        this.lastMessage = undefined;
    }

    private setError(msg: string): void {
        const trimmed = msg.trim();
        if (!trimmed) {
            return;
        }
        if (this.dismissedErrorText && trimmed === this.dismissedErrorText) {
            return;
        }
        this.lastError = trimmed;
        this.emitState();
    }

    private emitState(): void {
        if (!this.disposed) {
            this.stateEmitter.fire(this.getSnapshot());
        }
    }

    private async runWithBusy(actionName: string, fn: () => Promise<void>): Promise<void> {
        if (this.busyAction) {
            const waitDeadline = Date.now() + 8000;
            while (this.busyAction && Date.now() < waitDeadline && !this.disposed) {
                await new Promise(resolve => setTimeout(resolve, 120));
            }
            if (this.busyAction) {
                return;
            }
        }
        this.busyAction = actionName;
        this.emitState();
        try {
            await fn();
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.setError(msg);
        } finally {
            this.busyAction = null;
            this.emitState();
        }
    }

    private reloadSavedSettings(): void {
        this.runtimeDir = (getMcdevSetting<string>(APK_TRANSLATOR_RUNTIME_DIR_KEY, '') || '').trim();
        this.jitMode = normalizeTranslatorJitMode(getMcdevSetting<string>(APK_TRANSLATOR_JIT_MODE_KEY, 'nemc'));
    }

    /**
     * 平滑迁移并清理旧版本保存在全局 settings.json 中的外部 `"apkTranslator.apkPath"`：
     * 若当前存储目录内尚未导入 `app/base.apk` 且旧外部文件存在且合法，自动静默导入自有目录，随后从全局设置删除该键。
     */
    private async migrateLegacyExternalApkSettingIfNeeded(): Promise<void> {
        if (this.legacySettingMigrationPromise) {
            return this.legacySettingMigrationPromise;
        }
        const legacyPath = (getMcdevSetting<string>(LEGACY_APK_TRANSLATOR_APK_PATH_KEY, '') || '').trim();
        if (!legacyPath) {
            return;
        }
        this.legacySettingMigrationPromise = (async () => {
            try {
                const targetRtDir = this.getEffectiveRuntimeDir();
                const currentManaged = inspectManagedTranslatorApk(targetRtDir);
                if (!currentManaged.installed && validateDeveloperApkFile(legacyPath).valid) {
                    await installDeveloperApkToRuntimeDir(legacyPath, targetRtDir);
                }
                await updateMcdevSetting(LEGACY_APK_TRANSLATOR_APK_PATH_KEY, undefined);
                this.refreshLocalEnvironmentSync();
                if (this.daemonRunning && this.apkValid) {
                    await this.runApkAgentCli(['configure', ...this.buildCliConfigFlags()], 8000).catch(() => null);
                }
            } catch {
                // 若文件被占用或暂时失败，不阻断主流程
            } finally {
                this.legacySettingMigrationPromise = undefined;
            }
        })();
        return this.legacySettingMigrationPromise;
    }

    private refreshLocalEnvironmentSync(): void {
        this.localEnvInitialized = true;
        const angle = discoverAngleDirectory();
        this.angleReady = angle.ready;
        this.angleDir = angle.angleDir;
        this.angleSource = angle.source;

        const managed = inspectManagedTranslatorApk(this.getEffectiveRuntimeDir());
        this.apkPath = managed.apkPath;
        this.apkDisplayName = managed.displayFileName;
        this.apkValid = managed.installed;
        this.apkSizeMB = managed.apkSizeMB;
    }

    private shouldPollAgentDaemon(): boolean {
        if (this.daemonRunning || this.persistentAgentProcess) {
            return true;
        }
        try {
            const daemonJson = path.join(resolveDefaultApkTranslatorHomeDir(), 'daemon.json');
            return fs.existsSync(daemonJson);
        } catch {
            return false;
        }
    }

    private getEffectiveRuntimeDir(): string {
        if (this.runtimeDir) {
            return this.runtimeDir;
        }
        return path.join(resolveDefaultApkTranslatorHomeDir(), 'runtime');
    }

    private checkHostBinariesExist(targetMode: ApkTranslatorJitMode = this.jitMode): boolean {
        const binDir = path.join(this.context.extensionPath, 'bin', 'native', 'windows', 'x64');
        if (targetMode === 'nemc') {
            return fs.existsSync(path.join(binDir, 'nemc-dev-runner.exe'));
        }
        return (
            fs.existsSync(path.join(binDir, 'nl_apk_host.exe')) &&
            fs.existsSync(path.join(binDir, 'nl_guest_dynarmic.dll'))
        );
    }

    private hasSavedPairingOnDisk(): boolean {
        try {
            const cfgFile = path.join(resolveDefaultApkTranslatorHomeDir(), 'config.json');
            if (!fs.existsSync(cfgFile)) {
                return false;
            }
            const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as {
                token?: unknown;
                endpoints?: unknown;
            };
            return (
                typeof parsed?.token === 'string' &&
                parsed.token.length > 0 &&
                Array.isArray(parsed?.endpoints) &&
                parsed.endpoints.length > 0
            );
        } catch {
            return false;
        }
    }

    private buildCliConfigFlags(): string[] {
        const flags: string[] = ['--jit', this.jitMode, '--name', this.deviceName];
        if (this.apkValid && this.apkPath) {
            flags.push('--apk', this.apkPath);
        }
        if (this.angleDir) {
            flags.push('--angle', this.angleDir);
        }
        flags.push('--runtime-dir', this.getEffectiveRuntimeDir());
        flags.push(this.windowVisible ? '--show-window' : '--hide-window');
        return flags;
    }

    private resolveNlkBinaryPath(): string {
        if (this.coordinator) {
            return this.coordinator.resolveNlkPath();
        }
        return path.join(this.context.extensionPath, 'bin', 'native', 'windows', 'x64', 'nlk.exe');
    }

    private ensurePersistentAgentProcess(): void {
        if (!this.isSupported || this.persistentAgentProcess) {
            return;
        }
        const nlkPath = this.resolveNlkBinaryPath();
        if (!fs.existsSync(nlkPath)) {
            return;
        }
        try {
            const child = cp.spawn(nlkPath, ['apk-agent', 'run'], {
                cwd: path.dirname(nlkPath),
                detached: true,
                windowsHide: true,
                stdio: 'ignore',
            });
            child.unref?.();
            this.persistentAgentProcess = child;
            child.once('exit', () => {
                if (this.persistentAgentProcess === child) {
                    this.persistentAgentProcess = undefined;
                }
            });
            child.once('error', () => {
                if (this.persistentAgentProcess === child) {
                    this.persistentAgentProcess = undefined;
                }
            });
        } catch {
            // 后续由 nlk apk-agent CLI 子命令自动拉起
        }
    }

    private killPersistentAgentProcess(): void {
        const proc = this.persistentAgentProcess;
        this.persistentAgentProcess = undefined;
        if (proc && !proc.killed) {
            try {
                proc.kill();
            } catch {
                // ignore
            }
        }
    }

    private async queryAgentDaemonStatus(): Promise<void> {
        if (!this.isSupported) {
            return;
        }
        const data = await this.runApkAgentCli(['status'], 5000).catch(() => null);
        if (data) {
            this.applyAgentStatusPayload(data);
        }
    }

    private async waitForAgentDaemonReady(timeoutMs: number): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline && !this.disposed) {
            await this.queryAgentDaemonStatus();
            if (this.daemonRunning) {
                return true;
            }
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        return this.daemonRunning;
    }

    private async waitForAgentOnline(timeoutMs: number): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline && !this.disposed) {
            await this.queryAgentDaemonStatus();
            if (this.online) {
                return true;
            }
            await new Promise(resolve => setTimeout(resolve, 180));
        }
        return this.online;
    }

    private applyAgentStatusPayload(raw: RawApkAgentStatus): void {
        this.daemonRunning = raw.running === true;
        this.daemonPid = typeof raw.pid === 'number' && raw.pid > 0 ? raw.pid : 0;
        this.gamePid = typeof raw.game?.pid === 'number' && raw.game.pid > 0 ? raw.game.pid : 0;
        this.paired = raw.configured === true;
        if (typeof raw.device_id === 'string' && raw.device_id) {
            this.deviceId = raw.device_id;
        }
        if (typeof raw.device_name === 'string' && raw.device_name) {
            this.deviceName =
                raw.device_name === 'APK 动态转译器' ? 'APK Translator' : raw.device_name;
        }
        const linkState = typeof raw.link?.state === 'string' ? raw.link.state : 'stopped';
        this.online = this.daemonRunning && this.paired && linkState === 'online';
        this.gamePhase = typeof raw.game?.phase === 'string' ? raw.game.phase : 'none';
        if (this.daemonRunning && typeof raw.jit_mode === 'string' && raw.jit_mode.trim()) {
            this.jitMode = normalizeTranslatorJitMode(raw.jit_mode);
        }
        if (typeof raw.window_visible === 'boolean') {
            this.windowVisible = raw.window_visible;
        } else if (typeof raw.game?.window_visible === 'boolean') {
            this.windowVisible = raw.game.window_visible;
        }
        if (typeof raw.game?.engine_version === 'string' && raw.game.engine_version) {
            this.engineVersion = raw.game.engine_version;
        }
        if (typeof raw.game?.game_semver === 'string' && raw.game.game_semver) {
            this.gameSemVer = raw.game.game_semver;
        }
    }

    private runApkAgentCli(subArgs: readonly string[], timeoutMs: number): Promise<RawApkAgentStatus | null> {
        return new Promise((resolve, reject) => {
            const nlkPath = this.resolveNlkBinaryPath();
            if (!fs.existsSync(nlkPath)) {
                resolve(null);
                return;
            }
            const fullArgs = ['--json', 'apk-agent', ...subArgs];
            const child = cp.spawn(nlkPath, fullArgs, {
                cwd: path.dirname(nlkPath),
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '';
            let stderr = '';
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                try {
                    child.kill();
                } catch {
                    // ignore
                }
                reject(new Error(this.isZh ? 'APK 转译器服务响应超时' : 'APK translator daemon timed out'));
            }, timeoutMs);

            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', chunk => {
                stdout += chunk;
            });
            child.stderr.on('data', chunk => {
                stderr += chunk;
            });
            child.once('error', err => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                reject(err);
            });
            child.once('close', () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                const env = parseNlkJsonOutput<RawApkAgentStatus>(stdout);
                if (!env) {
                    if (stderr.trim()) {
                        reject(new Error(stderr.trim()));
                    } else {
                        resolve(null);
                    }
                    return;
                }
                if (!env.ok) {
                    reject(new Error(env.error?.message || stderr.trim() || 'nlk apk-agent failed'));
                    return;
                }
                resolve(env.data ?? null);
            });
        });
    }
}
