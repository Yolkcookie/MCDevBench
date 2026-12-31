import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
    resolveMcdkLaunchArgs
} from './utils';
import {
    clearMcdkTempCacheAndLogs,
    formatFreedBytes
} from './utils/tempCacheCleaner';
import {
    handleExtensionDeactivateIdleGuard,
    registerActiveVscodeWindowSession,
} from './utils/idleRuntimeShutdownGuard';
import { prepareWorldGameRulesForLaunch } from './world/levelDatGameRules';
import { McDevToolsSidebarProvider } from './sidebar';
import { dynamicLibraryManager } from './native/dynamicLibraryManager';
import { configureGameDiscoveryExtensionPath } from './native/gameDiscovery';
import { GameDebuggerPanel, HostBridgeManager, PreparedHostBridgeLaunch } from './hostBridge';
import { shutdownAllNativeProfilerCaptures } from './hostBridge/nativeProfilerCapture';
import {
    LEGACY_GLOBAL_SETTINGS_ROOT_KEY,
    MCDEV_ROOT_SETTING_KEY,
    McdevConfigStore,
    getMcdevSetting,
    migrateLegacyGlobalLogFilterRules,
    verifyAndReconcileGlobalSettingsFingerprint
} from './config';
import { McdkProcessManager } from './runtime';
import { GameViewportPanel } from './viewport/gameViewportPanel';
import { NetherLinkManager, isNlkGamePhaseLive } from './netherlink';
import { BuiltinEmulatorManager } from './emulator';
import { ApkTranslatorManager } from './translator';
import { shutdownEmulatorWindowsNative } from './emulator/nativeWindow';
import { McpDeployManager } from './mcp/mcpDeployManager';
import { shutdownNativePerfLimiter } from './perfLimiter';
import {
    BRAND_MIGRATION_NOTIFIED_KEY,
    checkAndNotifyLegacyUpgradeOnActivate,
    openGearMenuQuickPick,
} from './update/aboutAndSettings';
import { checkAndAutoOpenChangelogOnActivate, openChangelogPanel } from './update/changelogPanel';
import { ExtensionUpdateManager } from './update/extensionUpdateManager';
import { PcDevpackUpdateManager } from './update/pcDevpackUpdateManager';
import { 
    McDevToolsDebugConfigurationProvider,
    McdbgDebugConfigurationProvider,
    cleanupAllSessions as cleanupAllMcdbgSessions,
    ptvsd
} from './debugger';

let extensionContext: vscode.ExtensionContext;
let mcdevConfigStore: McdevConfigStore | undefined;
let hostBridgeManager: HostBridgeManager | undefined;
let gameDebuggerPanel: GameDebuggerPanel | undefined;
let mcdkProcessManager: McdkProcessManager | undefined;
let gameViewportPanel: GameViewportPanel | undefined;
let netherLinkManager: NetherLinkManager | undefined;
let builtinEmulatorManager: BuiltinEmulatorManager | undefined;
let apkTranslatorManager: ApkTranslatorManager | undefined;
let mcpDeployManager: McpDeployManager | undefined;
let extensionUpdateManager: ExtensionUpdateManager | undefined;
let pcDevpackUpdateManager: PcDevpackUpdateManager | undefined;
let activeSidebarProvider: McDevToolsSidebarProvider | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    console.log('MCDevBench 扩展已激活');
    extensionContext = context;
    registerActiveVscodeWindowSession();
    configureGameDiscoveryExtensionPath(context.extensionPath);

    // 1. 首屏零 await 极速完成所有管理器构造、侧边栏视图、命令与调试器注册，绝不阻塞 VS Code 启动界面首帧渲染
    mcdevConfigStore = new McdevConfigStore();
    mcdkProcessManager = new McdkProcessManager(context.extensionPath);
    builtinEmulatorManager = new BuiltinEmulatorManager(context);
    apkTranslatorManager = new ApkTranslatorManager(context);
    mcpDeployManager = new McpDeployManager(context);
    extensionUpdateManager = new ExtensionUpdateManager(context);
    pcDevpackUpdateManager = new PcDevpackUpdateManager(mcdevConfigStore);
    netherLinkManager = new NetherLinkManager(context, mcdkProcessManager);
    netherLinkManager.attachBuiltinEmulator(builtinEmulatorManager);
    netherLinkManager.attachApkTranslator(apkTranslatorManager);
    gameViewportPanel = new GameViewportPanel(
        context.extensionUri,
        mcdkProcessManager,
        netherLinkManager,
        mcdevConfigStore
    );
    hostBridgeManager = HostBridgeManager.createSync(context, mcdevConfigStore);
    gameViewportPanel.setHostBridgeManager(hostBridgeManager);
    gameDebuggerPanel = new GameDebuggerPanel(context.extensionUri, hostBridgeManager, netherLinkManager);

    ptvsd.setPtvsdProcessManager(mcdkProcessManager);
    ptvsd.setProcessDetectorExtensionPath(context.extensionPath);
    ptvsd.setViewportLaunchPreparer(() =>
        gameViewportPanel ? gameViewportPanel.prepareForEmbeddedPcLaunch() : Promise.resolve(() => undefined)
    );
    context.subscriptions.push(
        mcdevConfigStore,
        mcdkProcessManager,
        builtinEmulatorManager,
        apkTranslatorManager,
        mcpDeployManager,
        extensionUpdateManager,
        pcDevpackUpdateManager,
        netherLinkManager,
        gameViewportPanel,
        hostBridgeManager,
        gameDebuggerPanel
    );

    // 立即注册常驻侧边栏提供器，并开启隐藏时保留 Webview 上下文（切换其他插件面板不重置展开状态与输入）
    const sidebarProvider = new McDevToolsSidebarProvider(
        context.extensionUri,
        mcdevConfigStore,
        mcdkProcessManager,
        gameViewportPanel,
        netherLinkManager,
        hostBridgeManager,
        builtinEmulatorManager,
        mcpDeployManager,
        apkTranslatorManager,
        pcDevpackUpdateManager
    );
    sidebarProvider.setLaunchCallbacks({
        onRunPcGame: () => runMcdk(),
        onLaunchGameDebugger: async () => {
            const hasConnectedPcSession = (hostBridgeManager?.getSnapshot().sessions ?? []).some(
                s => s.connected && (s.state === 'game_ready' || s.state === 'process_started' || s.state === 'starting')
            );
            const hasLivePeSession = (netherLinkManager?.getSnapshot().devices ?? []).some(
                d => d.online && isNlkGamePhaseLive(d.game?.phase)
            );
            if (!hasConnectedPcSession && !hasLivePeSession) {
                await runMcdk({ forceHostBridge: true });
            }
            gameDebuggerPanel?.show();
        },
        onStartBreakpointDebug: () => startDebugSession(),
    });
    activeSidebarProvider = sidebarProvider;
    const sidebarDisp = vscode.window.registerWebviewViewProvider(
        'mcdev-tools.sidebar',
        sidebarProvider,
        {
            webviewOptions: {
                retainContextWhenHidden: true
            }
        }
    );
    context.subscriptions.push(sidebarProvider, sidebarDisp);

    // 初始化 ptvsd 持久化存储
    ptvsd.initStorage(context);

    // 只要已打开工作区即启用快捷键等上下文
    const updateEnabledContext = (): void => {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const pluginEnabled = Boolean(workspaceFolder);
        void vscode.commands.executeCommand('setContext', 'mcdev-tools:enabled', pluginEnabled);
        void vscode.commands.executeCommand('setContext', 'mcdev-tools:showSidebar', true);
    };
    updateEnabledContext();
    context.subscriptions.push(
        mcdevConfigStore.onDidChange(() => updateEnabledContext()),
        vscode.workspace.onDidChangeWorkspaceFolders(evt => {
            for (const added of evt.added) {
                void mcdevConfigStore?.getSnapshot(added.uri.fsPath).catch(() => undefined);
            }
            updateEnabledContext();
        }),
        vscode.workspace.onDidChangeConfiguration(evt => {
            if (
                evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY) ||
                evt.affectsConfiguration(LEGACY_GLOBAL_SETTINGS_ROOT_KEY)
            ) {
                void verifyAndReconcileGlobalSettingsFingerprint(context).then(() => {
                    updateEnabledContext();
                });
            }
        })
    );

    // 注册保留的核心命令（顶栏按钮与 Ctrl+F5 快捷键）与调试提供者
    registerCommands(context);
    registerDebugProviders(context);
    registerDebugSessionListener(context);

    // 2. 将磁盘配置指纹校准、旧版迁移、更新日志检测与在线版本检查全部错峰延后到后台异步执行，让出 VS Code 首屏渲染帧
    let cancelled = false;
    const deferredBootTimer = setTimeout(() => {
        if (cancelled) {
            return;
        }
        void (async () => {
            const globalReconcile = await verifyAndReconcileGlobalSettingsFingerprint(context);
            if (cancelled) {
                return;
            }
            void migrateLegacyGlobalLogFilterRules().catch(err => {
                console.warn('迁移旧版全局日志过滤规则失败:', err);
            });
            for (const folder of vscode.workspace.workspaceFolders ?? []) {
                void mcdevConfigStore?.getSnapshot(folder.uri.fsPath).catch(() => undefined);
            }

            // 启动 MCDevBench 扩展自身与 PC 开发包版本检查（内部自带错峰延迟 timer）
            extensionUpdateManager?.start();
            pcDevpackUpdateManager?.start();

            const previousBrandNotifiedVersion = context.globalState.get<string>(BRAND_MIGRATION_NOTIFIED_KEY, '');
            void checkAndAutoOpenChangelogOnActivate({
                context,
                globalReconcile,
                previousBrandNotifiedVersion,
            });
            void checkAndNotifyLegacyUpgradeOnActivate({
                context,
                globalReconcile,
                netherLinkManager,
                configStore: mcdevConfigStore,
            });
        })();
    }, 350);
    deferredBootTimer.unref?.();
    context.subscriptions.push({
        dispose: () => {
            cancelled = true;
            clearTimeout(deferredBootTimer);
        },
    });
}

/**
 * 注册必需的核心命令（侧边栏标题栏按钮及 Ctrl+F5 快捷启动）
 */
function registerCommands(context: vscode.ExtensionContext): void {
    const runCmd = vscode.commands.registerCommand('mcdev-tools.runGame', async () => {
        await runMcdk();
    });

    const openPluginSettingsCmd = vscode.commands.registerCommand('mcdev-tools.openPluginSettings', async () => {
        await openGearMenuQuickPick(context, mcdevConfigStore, netherLinkManager);
    });

    const openChangelogCmd = vscode.commands.registerCommand('mcdev-tools.openChangelog', () => {
        openChangelogPanel(context);
    });

    const clearTempCacheCmd = vscode.commands.registerCommand('mcdev-tools.clearTempCache', async () => {
        const isZh = vscode.env.language.toLowerCase().startsWith('zh');
        const confirmLabel = isZh ? '确认删除' : 'Delete';
        const picked = await vscode.window.showWarningMessage(
            isZh ? '确定要清空 MCDB 缓存日志与临时文件吗？' : 'Clear MCDB temporary caches and logs?',
            {
                modal: true,
                detail: isZh
                    ? '将清除 MCDB 运行产生的临时配置文件、历史会话日志、诊断与性能采样缓存及临时截图（不会影响项目 .mcdev.json、已配对设备与安卓模拟器）。'
                    : 'This removes temporary runtime configs, session logs, review/profiler caches, and screenshots. Project .mcdev.json, paired devices, and the Android emulator will not be affected.',
            },
            confirmLabel
        );
        if (picked !== confirmLabel) {
            return;
        }
        try {
            const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
            const hasRunningPcGames = (mcdkProcessManager?.getSessions() ?? []).some(
                s => s.state === 'running' && s.platform === 'pc'
            );
            const clearedMemoryCount = mcdkProcessManager?.clearAllLogsAndExitedSessions() ?? 0;
            const stats = await clearMcdkTempCacheAndLogs({
                workspaceRoots,
                hasRunningPcGames,
            });
            const totalItems = stats.removedFiles + stats.removedDirs;
            if (totalItems > 0) {
                vscode.window.showInformationMessage(
                    isZh
                        ? `已清空 MCDB 缓存日志与临时文件（清理 ${stats.removedFiles} 个文件，释放 ${formatFreedBytes(stats.freedBytes)}）`
                        : `Cleared MCDB temp caches and logs (${stats.removedFiles} files, ${formatFreedBytes(stats.freedBytes)} freed)`
                );
            } else if (clearedMemoryCount > 0) {
                vscode.window.showInformationMessage(
                    isZh ? '已清空运行日志缓存' : 'Cleared runtime log buffer'
                );
            } else {
                vscode.window.showInformationMessage(
                    isZh ? '当前没有需要清理的 MCDB 临时缓存文件' : 'No MCDB temporary cache files to clean'
                );
            }
        } catch (err) {
            vscode.window.showErrorMessage(
                isZh
                    ? `清空缓存日志失败: ${err instanceof Error ? err.message : String(err)}`
                    : `Failed to clear temp caches: ${err instanceof Error ? err.message : String(err)}`
            );
        }
    });

    context.subscriptions.push(
        runCmd,
        openPluginSettingsCmd,
        openChangelogCmd,
        clearTempCacheCmd
    );
}

/**
 * 注册调试配置提供者
 */
function registerDebugProviders(context: vscode.ExtensionContext): void {
    if (!hostBridgeManager) {
        throw new Error('Host Bridge manager is not initialized');
    }
    const ptvsdProvider = new McDevToolsDebugConfigurationProvider(context.extensionPath, hostBridgeManager);
    const ptvsdProviderDisposable = vscode.debug.registerDebugConfigurationProvider(
        'mcdev-tools',
        ptvsdProvider
    );

    // mcdbg 注入模式 provider
    const mcdbgProvider = new McdbgDebugConfigurationProvider(context.extensionPath);
    const mcdbgProviderDisposable = vscode.debug.registerDebugConfigurationProvider(
        'mcdev-tools-inject',
        mcdbgProvider
    );

    // 注册动态调试配置提供者（用于 F5 无配置启动，默认使用 ptvsd）
    const dynamicProvider = vscode.debug.registerDebugConfigurationProvider(
        'mcdev-tools',
        {
            provideDebugConfigurations(): vscode.ProviderResult<vscode.DebugConfiguration[]> {
                return [
                    {
                        type: 'mcdev-tools',
                        request: 'launch',
                        name: 'Minecraft Python Debug',
                        dapConfig: {
                            justMyCode: false
                        }
                    }
                ];
            }
        },
        vscode.DebugConfigurationProviderTriggerKind.Dynamic
    );

    context.subscriptions.push(ptvsdProviderDisposable, mcdbgProviderDisposable, dynamicProvider);
}

/**
 * 注册调试会话监听器
 */
function registerDebugSessionListener(context: vscode.ExtensionContext): void {
    const debugEndDisposable = vscode.debug.onDidTerminateDebugSession((session) => {
        const port = session.configuration?.connect?.port;
        if (typeof port === 'number' && port > 0) {
            ptvsd.notifyDapDisconnected(port);
        }
    });

    context.subscriptions.push(debugEndDisposable);
}

/**
 * 启动断点调试会话（从侧边栏 GUI 按钮调用）
 */
async function startDebugSession(): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
        vscode.window.showErrorMessage('请先打开工作区');
        return;
    }

    if (!hostBridgeManager) {
        throw new Error('Host Bridge manager is not initialized');
    }
    const config = await ptvsd.launchNewInstance(extensionContext.extensionPath, hostBridgeManager);
    if (config) {
        activeSidebarProvider?.scheduleGameCountRefresh();
        await vscode.debug.startDebugging(workspaceFolder, config);
    }
}

/**
 * 运行 mcdk.exe（与断点调试启动共享同一串行准备队列，防止快速连点覆写会话与配置）
 */
function runMcdk(options?: { forceHostBridge?: boolean }): Promise<void> {
    return ptvsd.enqueuePcLaunch(() => runMcdkInternal(options));
}

async function runMcdkInternal(options?: { forceHostBridge?: boolean }): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
        vscode.window.showErrorMessage('请先打开工作区');
        return;
    }

    const mcdkPathConfig = getMcdevSetting<string>('mcdkPath', '');

    const mcdkPath = mcdkPathConfig
        ? (path.isAbsolute(mcdkPathConfig)
            ? mcdkPathConfig
            : path.join(workspaceFolder.uri.fsPath, mcdkPathConfig))
        : path.join(extensionContext.extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk.exe');

    if (!fs.existsSync(mcdkPath)) {
        vscode.window.showErrorMessage(`找不到 mcdk.exe: ${mcdkPath}`);
        return;
    }

    // 同时检查托管中的活跃 PC 会话与系统前台 Minecraft 进程（强制刷新缓存），杜绝首实例尚在创建存档时二次启动撞死在 default 会话锁
    const hasManagedRunningPc = (mcdkProcessManager?.getSessions() ?? []).some(
        s => s.state === 'running' && s.platform === 'pc'
    );
    const mcRunning = hasManagedRunningPc || (await ptvsd.isForegroundModpcRunning(true));

    const env: NodeJS.ProcessEnv = { 
        ...process.env,
        MCDEV_IS_PLUGIN_ENV: '1',
        MCDEV_OUTPUT_MODE: '1'
    };

    let bridgeLaunch: PreparedHostBridgeLaunch | undefined;
    if (hostBridgeManager) {
        try {
            bridgeLaunch = await hostBridgeManager.prepareLaunch(workspaceFolder.uri.fsPath, {
                forceEnable: options?.forceHostBridge !== false
            });
            if (bridgeLaunch) {
                Object.assign(env, bridgeLaunch.environment);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            vscode.window.showWarningMessage(`Host Bridge 启动失败，本次游戏将不启用代码控制台: ${message}`);
        }
    }

    if (mcRunning) {
        console.log('检测到已存在的 Minecraft 进程，启用子进程模式');
        env['MCDEV_IS_SUBPROCESS_MODE'] = '1';
    }

    let postLaunchGameRulesSync: (() => void) | undefined;
    let mcdkArgs: string[];
    try {
        [postLaunchGameRulesSync, mcdkArgs] = await Promise.all([
            prepareWorldGameRulesForLaunch(workspaceFolder.uri.fsPath, workspaceFolder.name),
            resolveMcdkLaunchArgs(
                workspaceFolder.uri.fsPath,
                mcRunning,
                workspaceFolder.name,
                extensionContext.extensionPath,
                mcdkPath
            )
        ]);
    } catch (error) {
        if (bridgeLaunch && hostBridgeManager) {
            hostBridgeManager.releaseLaunch(bridgeLaunch.registrationId);
        }
        const msg = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`启动失败: ${msg}`);
        return;
    }

    if (!mcdkProcessManager) {
        throw new Error('McdkProcessManager is not initialized');
    }

    const embedByDefault = getMcdevSetting<boolean>('viewport.embedByDefault', true);
    const releaseViewportPrewarm =
        embedByDefault && gameViewportPanel
            ? await gameViewportPanel.prepareForEmbeddedPcLaunch()
            : undefined;
    const sessionLabel = mcdkProcessManager.allocateIndexedLabel(workspaceFolder.name);

    let launchedChild;
    try {
        const launched = mcdkProcessManager.launch({
            label: sessionLabel,
            mcdkPath,
            args: mcdkArgs,
            cwd: workspaceFolder.uri.fsPath,
            env,
            closeOnExit: false,
            isDebug: false,
            dockedByDefault: embedByDefault
        });
        launchedChild = launched.child;
    } catch (error) {
        if (bridgeLaunch && hostBridgeManager) {
            hostBridgeManager.releaseLaunch(bridgeLaunch.registrationId);
        }
        throw error;
    } finally {
        releaseViewportPrewarm?.();
    }
    postLaunchGameRulesSync?.();
    activeSidebarProvider?.scheduleGameCountRefresh();
    if (bridgeLaunch && hostBridgeManager) {
        hostBridgeManager.trackProcess(bridgeLaunch.registrationId, launchedChild);
    }
}

export async function deactivate(): Promise<void> {
    const panel = gameDebuggerPanel;
    const viewport = gameViewportPanel;
    const nlManager = netherLinkManager;
    const emuManager = builtinEmulatorManager;
    const transManager = apkTranslatorManager;
    const procManager = mcdkProcessManager;
    const bridgeManager = hostBridgeManager;
    const configStore = mcdevConfigStore;

    try {
        const emuSnap = emuManager?.getSnapshot();
        const transSnap = transManager?.getSnapshot();
        const emuActive = emuSnap?.vmState === 'running' || emuSnap?.vmState === 'starting';
        const emuSerialMatch = emuActive ? /^emulator-(\d+)$/.exec(emuSnap?.serial || '') : null;
        handleExtensionDeactivateIdleGuard({
            extensionPath: extensionContext?.extensionPath || '',
            translatorRuntimeDir: transSnap?.runtimeDir,
            emulatorRuntimeDir: emuSnap?.runtimeDir,
            emulatorPort: emuSerialMatch ? Number(emuSerialMatch[1]) : undefined,
        });
    } catch (err) {
        console.warn('Failed to arm idle runtime shutdown guard', err);
    }

    ptvsd.setViewportLaunchPreparer(undefined);
    extensionUpdateManager = undefined;
    pcDevpackUpdateManager = undefined;
    activeSidebarProvider = undefined;
    gameDebuggerPanel = undefined;
    gameViewportPanel = undefined;
    netherLinkManager = undefined;
    builtinEmulatorManager = undefined;
    apkTranslatorManager = undefined;
    mcdkProcessManager = undefined;
    hostBridgeManager = undefined;
    mcdevConfigStore = undefined;
    ptvsd.setPtvsdProcessManager(undefined);

    try {
        ptvsd.cleanupAllSessions();
        cleanupAllMcdbgSessions();
        vscode.commands.executeCommand('setContext', 'mcdev-tools:enabled', false);
        vscode.commands.executeCommand('setContext', 'mcdev-tools:showSidebar', false);
        try {
            nlManager?.dispose();
        } catch (error) {
            console.error('Failed to dispose NetherLink manager', error);
        }
        try {
            emuManager?.dispose();
        } catch (error) {
            console.error('Failed to dispose Built-in Emulator manager', error);
        }
        try {
            await viewport?.disposeAsync();
        } catch (error) {
            console.error('Failed to dispose the game viewport panel', error);
        }
        try {
            // 重载窗口或停用扩展时保持运行中的 PC/PE 游戏继续运行（内嵌窗口已由 viewport.disposeAsync 恢复为独立窗口）
            procManager?.dispose();
        } catch (error) {
            console.error('Failed to dispose the MCDK process manager', error);
        }
        try {
            await panel?.disposeAsync();
        } catch (error) {
            console.error('Failed to dispose the game debugger panel', error);
        }
        try {
            await bridgeManager?.disposeAsync();
        } catch (error) {
            console.error('Failed to dispose the Host Bridge manager', error);
        }
        try {
            configStore?.dispose();
        } catch (error) {
            console.error('Failed to dispose the .mcdev.json configuration store', error);
        }
    } finally {
        try {
            await shutdownNativePerfLimiter(extensionContext.extensionPath);
        } catch (error) {
            console.error('Failed to shut down native perf limiter', error);
        }
        try {
            await shutdownEmulatorWindowsNative(extensionContext.extensionPath);
        } catch (error) {
            console.error('Failed to shut down native emulator window overlay', error);
        }
        try {
            await shutdownAllNativeProfilerCaptures(extensionContext.extensionPath);
        } finally {
            await dynamicLibraryManager.unloadAll();
        }
    }
}
