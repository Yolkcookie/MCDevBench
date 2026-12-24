import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
    disposeTrackedMcdkTerminals,
    resolveMcdkLaunchArgs
} from './utils';
import { prepareWorldGameRulesForLaunch } from './world/levelDatGameRules';
import { McDevToolsSidebarProvider } from './sidebar';
import { dynamicLibraryManager } from './native/dynamicLibraryManager';
import { GameDebuggerPanel, HostBridgeManager, PreparedHostBridgeLaunch } from './hostBridge';
import { shutdownAllNativeProfilerCaptures } from './hostBridge/nativeProfilerCapture';
import {
    MCDEV_ROOT_SETTING_KEY,
    McdevConfigStore,
    getMcdevSetting,
    migrateLegacyGlobalLogFilterRules,
    verifyAndReconcileGlobalSettingsFingerprint
} from './config';
import { McdkProcessManager } from './runtime';
import { GameViewportPanel } from './viewport/gameViewportPanel';
import { NetherLinkManager } from './netherlink';
import { BuiltinEmulatorManager } from './emulator';
import { shutdownNativePerfLimiter } from './perfLimiter';
import { 
    McDevToolsDebugConfigurationProvider,
    McdbgDebugConfigurationProvider,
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
let activeSidebarProvider: McDevToolsSidebarProvider | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    console.log('Minecraft ModPC Debug 插件已激活');
    extensionContext = context;

    // 1. 优先校验 VS Code 用户全局 settings.json 中的 "mcdev-tools" 版本指纹（异常时归档为 mcdev-tools_old）
    await verifyAndReconcileGlobalSettingsFingerprint(context);

    void migrateLegacyGlobalLogFilterRules().catch((err) => {
        console.warn('迁移旧版全局日志过滤规则失败:', err);
    });

    mcdevConfigStore = new McdevConfigStore();
    // 2. 启动时立即校验当前已打开工作区的 .mcdev.json 版本指纹（异常时归档为 .mcdev_old.json）
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        void mcdevConfigStore.getSnapshot(folder.uri.fsPath).catch(() => undefined);
    }
    mcdkProcessManager = new McdkProcessManager(context.extensionPath);
    builtinEmulatorManager = new BuiltinEmulatorManager(context);
    netherLinkManager = new NetherLinkManager(context, mcdkProcessManager);
    netherLinkManager.attachBuiltinEmulator(builtinEmulatorManager);
    gameViewportPanel = new GameViewportPanel(
        context.extensionUri,
        mcdkProcessManager,
        netherLinkManager,
        mcdevConfigStore
    );
    ptvsd.setPtvsdProcessManager(mcdkProcessManager);
    ptvsd.setProcessDetectorExtensionPath(context.extensionPath);
    context.subscriptions.push(
        mcdevConfigStore,
        mcdkProcessManager,
        builtinEmulatorManager,
        netherLinkManager,
        gameViewportPanel
    );

    // 立即注册常驻侧边栏提供器，并开启隐藏时保留 Webview 上下文（切换其他插件面板不重置展开状态与输入）
    const sidebarProvider = new McDevToolsSidebarProvider(
        context.extensionUri,
        mcdevConfigStore,
        mcdkProcessManager,
        gameViewportPanel,
        netherLinkManager,
        undefined,
        builtinEmulatorManager
    );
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

    // 只要已打开工作区或用户显式启用插件，即启用快捷键等上下文（无需强制存在 .mcdev.json）
    const updateEnabledContext = (): void => {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const userEnabled = getMcdevSetting<boolean>('enable', false);
        const pluginEnabled = Boolean(workspaceFolder) || userEnabled;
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
            if (evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY)) {
                void verifyAndReconcileGlobalSettingsFingerprint(context).then(() => {
                    updateEnabledContext();
                });
            }
        })
    );

    hostBridgeManager = await HostBridgeManager.create(context, mcdevConfigStore);
    context.subscriptions.push(hostBridgeManager);
    sidebarProvider.setHostBridgeManager(hostBridgeManager);
    gameDebuggerPanel = new GameDebuggerPanel(context.extensionUri, hostBridgeManager);
    context.subscriptions.push(gameDebuggerPanel);

    // 注册命令
    registerCommands(context);
    
    // 注册调试配置提供者
    registerDebugProviders(context);
    
    // 监听调试会话结束事件
    registerDebugSessionListener(context);
}

/**
 * 注册所有命令
 */
function registerCommands(context: vscode.ExtensionContext): void {
    // 启动调试命令
    const startDebugCmd = vscode.commands.registerCommand('mcdev-tools.startDebug', async () => {
        await startDebugSession();
    });

    // 侧边栏面板回退命令
    const panelCmd = vscode.commands.registerCommand('mcdev-tools.showSidebarPanel', async () => {
        await showSidebarPanel(context);
    });

    // 运行游戏命令 (Ctrl+F5)
    const runCmd = vscode.commands.registerCommand('mcdev-tools.runGame', async () => {
        await runMcdk();
    });

    const openGameDebuggerCmd = vscode.commands.registerCommand('mcdev-tools.openGameDebugger', () => {
        gameDebuggerPanel?.show();
    });

    const openPerfLimiterCmd = vscode.commands.registerCommand('mcdev-tools.openPerfLimiter', () => {
        gameDebuggerPanel?.show('perf-limiter');
    });

    const launchGameDebuggerCmd = vscode.commands.registerCommand('mcdev-tools.launchGameDebugger', async () => {
        await runMcdk({ forceHostBridge: true });
        gameDebuggerPanel?.show();
    });

    const openGameViewportCmd = vscode.commands.registerCommand('mcdev-tools.openGameViewport', () => {
        gameViewportPanel?.dockAllAndOpenTab();
    });

    const stopAllGamesCmd = vscode.commands.registerCommand('mcdev-tools.stopAllGames', async () => {
        await stopAllGameProcesses();
    });

    const netherlinkPairCmd = vscode.commands.registerCommand('mcdev-tools.netherlinkPair', async () => {
        try {
            await netherLinkManager?.startPairing();
        } catch (err) {
            vscode.window.showErrorMessage(`跨端测试配对失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    });

    const netherlinkLaunchCmd = vscode.commands.registerCommand('mcdev-tools.netherlinkLaunch', async () => {
        try {
            await netherLinkManager?.launchGame();
        } catch (err) {
            vscode.window.showErrorMessage(`跨端测试启动失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    });

    const netherlinkSyncCmd = vscode.commands.registerCommand('mcdev-tools.netherlinkSync', async () => {
        try {
            const summary = await netherLinkManager?.syncMods('auto');
            if (summary) {
                vscode.window.showInformationMessage(`跨端测试: ${summary}`);
            }
        } catch (err) {
            vscode.window.showErrorMessage(`跨端测试同步失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    });

    const netherlinkApkCmd = vscode.commands.registerCommand('mcdev-tools.netherlinkApk', async () => {
        try {
            await netherLinkManager?.installOrExportApk();
        } catch (err) {
            vscode.window.showErrorMessage(`APK 操作失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    });

    context.subscriptions.push(
        startDebugCmd,
        panelCmd,
        runCmd,
        openGameDebuggerCmd,
        openPerfLimiterCmd,
        launchGameDebuggerCmd,
        openGameViewportCmd,
        stopAllGamesCmd,
        netherlinkPairCmd,
        netherlinkLaunchCmd,
        netherlinkSyncCmd,
        netherlinkApkCmd
    );
}

/**
 * 注册调试配置提供者
 */
function registerDebugProviders(context: vscode.ExtensionContext): void {
    // ptvsd 模式 provider（推荐）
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
    // 监听调试会话结束，清理 ptvsd 会话
    const debugEndDisposable = vscode.debug.onDidTerminateDebugSession((session) => {
        // ptvsd 会话会在进程退出时自动清理
        console.log(`调试会话结束: ${session.name}`);
    });

    context.subscriptions.push(debugEndDisposable);
}

/**
 * 启动调试会话（从 GUI 按钮调用）
 * 总是启动新实例，不检查重新附加
 */
async function startDebugSession(): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
        vscode.window.showErrorMessage('请先打开工作区');
        return;
    }

    // 使用 launchNewInstance 直接启动，不走 provider 的重新附加逻辑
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
 * 一键关闭所有运行中的游戏进程
 */
async function stopAllGameProcesses(): Promise<void> {
    mcdkProcessManager?.stopAllRunningSessions();
    const killedCount = await ptvsd.killAllModpcProcesses();
    ptvsd.cleanupAllSessions();
    if (vscode.debug.activeDebugSession) {
        void vscode.debug.stopDebugging();
    }
    disposeTrackedMcdkTerminals();

    await activeSidebarProvider?.refreshRunningGameCount(true);
    activeSidebarProvider?.scheduleGameCountRefresh();

    if (killedCount > 0) {
        vscode.window.showInformationMessage(`已关闭 ${killedCount} 个游戏进程`);
    } else {
        vscode.window.showInformationMessage('当前没有正在运行的游戏进程');
    }
}

/**
 * 显示侧边栏面板（回退方案）
 */
async function showSidebarPanel(context: vscode.ExtensionContext): Promise<void> {
    const panel = vscode.window.createWebviewPanel(
        'mcdevSidebarPanel', 
        'Minecraft (.mcdev.json)', 
        vscode.ViewColumn.One, 
        { enableScripts: true, retainContextWhenHidden: true }
    );
    
    if (!hostBridgeManager) {
        throw new Error('Host Bridge manager is not initialized');
    }
    if (!mcdevConfigStore) {
        throw new Error('.mcdev.json configuration store is not initialized');
    }
    const provider = new McDevToolsSidebarProvider(
        context.extensionUri,
        mcdevConfigStore,
        mcdkProcessManager,
        gameViewportPanel,
        netherLinkManager,
        hostBridgeManager
    );
    provider.resolveWebviewPanel(panel);
    context.subscriptions.push(provider);
}

/**
 * 运行 mcdk.exe（无断点调试模式，Ctrl+F5；可通过 options.forceHostBridge 自动启用游戏调试桥接）
 */
async function runMcdk(options?: { forceHostBridge?: boolean }): Promise<void> {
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

    // 检查是否已有前台用户启动的 Minecraft 进程在运行（忽略 AI 后台 --background 自动化测试实例）
    const mcRunning = await ptvsd.isForegroundModpcRunning();

    // 不设置 ptvsd 环境变量，正常启动（无调试）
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

    // 如果已有 Minecraft 进程，启用子进程模式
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
    const procManager = mcdkProcessManager;
    const bridgeManager = hostBridgeManager;
    const configStore = mcdevConfigStore;
    activeSidebarProvider = undefined;
    gameDebuggerPanel = undefined;
    gameViewportPanel = undefined;
    netherLinkManager = undefined;
    builtinEmulatorManager = undefined;
    mcdkProcessManager = undefined;
    hostBridgeManager = undefined;
    mcdevConfigStore = undefined;
    ptvsd.setPtvsdProcessManager(undefined);

    try {
        ptvsd.cleanupAllSessions();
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
            await shutdownAllNativeProfilerCaptures(extensionContext.extensionPath);
        } finally {
            await dynamicLibraryManager.unloadAll();
        }
    }
}
