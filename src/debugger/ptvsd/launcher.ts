/**
 * ptvsd 调试启动器
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as net from 'net';
import { HostBridgeManager, PreparedHostBridgeLaunch } from '../../hostBridge';
import { McdkProcessManager } from '../../runtime';
import { resolveMcdkLaunchArgs } from '../../utils';
import { prepareWorldGameRulesForLaunch } from '../../world/levelDatGameRules';
import {
    PtvsdDebugSession,
    PtvsdDebugConfig,
    createSession,
    removeSession,
    getAllSessions,
    generateDebugConfiguration,
    getDebugConfigFromSettings
} from './index';
import { getMcdevSetting } from '../../config';
import { saveSession, getAllPersistedSessions, removePersistedSession, clearSession } from './storage';
import { isForegroundModpcRunning } from './processDetector';

let sharedProcessManager: McdkProcessManager | undefined;
let viewportLaunchPreparer: (() => Promise<() => void>) | undefined;
const attachedDapPorts = new Set<number>();

export function setPtvsdProcessManager(manager: McdkProcessManager | undefined): void {
    sharedProcessManager = manager;
}

export function setViewportLaunchPreparer(preparer: (() => Promise<() => void>) | undefined): void {
    viewportLaunchPreparer = preparer;
}

export function notifyDapDisconnected(port: number): void {
    attachedDapPorts.delete(port);
    // 若对应端口已不再监听，说明游戏进程已退出，立即回收端口与持久化会话
    void isDebugPortActive('127.0.0.1', port).then((alive) => {
        if (!alive) {
            removeSession(port);
            void removePersistedSession(port);
        }
    });
}

function isEmbedViewportByDefault(): boolean {
    return getMcdevSetting<boolean>('viewport.embedByDefault', true);
}

async function hasRunningForegroundPcInstance(): Promise<boolean> {
    const hasManaged = (sharedProcessManager?.getSessions() ?? []).some(
        s => s.state === 'running' && s.platform === 'pc'
    );
    if (hasManaged) {
        return true;
    }
    return isForegroundModpcRunning(true);
}

/**
 * 获取 mcdk.exe 路径
 */
export function getMcdkPath(
    workspaceFolder: vscode.WorkspaceFolder,
    mcdkPathConfig: string,
    extensionPath: string
): string {
    if (mcdkPathConfig) {
        return path.isAbsolute(mcdkPathConfig)
            ? mcdkPathConfig
            : path.join(workspaceFolder.uri.fsPath, mcdkPathConfig);
    }
    return path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk.exe');
}

/**
 * 检查端口是否有调试器在监听
 */
async function isDebugPortActive(host: string, port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        socket.setTimeout(1000);

        socket.on('connect', () => {
            socket.destroy();
            resolve(true);
        });

        socket.on('error', () => {
            socket.destroy();
            resolve(false);
        });

        socket.on('timeout', () => {
            socket.destroy();
            resolve(false);
        });

        socket.connect(port, host);
    });
}

/**
 * 尝试重新附加到已存在但当前未挂载 DAP 的前台调试会话
 */
async function tryReattachExistingSession(
    ptvsdConfig: PtvsdDebugConfig
): Promise<vscode.DebugConfiguration | undefined> {
    const mcRunning = await hasRunningForegroundPcInstance();
    if (!mcRunning) {
        for (const s of getAllSessions()) {
            removeSession(s.debugPort);
        }
        attachedDapPorts.clear();
        await clearSession();
        return undefined;
    }

    // 1. 检查内存中的活动会话（排除已有活跃 VS Code DAP 连接的端口）
    const sessions = getAllSessions();
    for (const session of sessions) {
        const isActive = await isDebugPortActive(session.debugIp, session.debugPort);
        if (!isActive) {
            removeSession(session.debugPort);
            attachedDapPorts.delete(session.debugPort);
            await removePersistedSession(session.debugPort);
            continue;
        }
        if (attachedDapPorts.has(session.debugPort)) {
            continue;
        }
        vscode.window.showInformationMessage(
            `检测到活动的调试会话 (端口: ${session.debugPort})，正在重新附加...`
        );
        attachedDapPorts.add(session.debugPort);
        return generateDebugConfiguration(session, ptvsdConfig.justMyCode, ptvsdConfig.debugOptions);
    }

    // 2. 检查持久化存储的所有会话（按最近保存优先，仅清理失效项而不误删其他多开存活项）
    const persistedList = [...getAllPersistedSessions()].sort((a, b) => b.savedAt - a.savedAt);
    for (const item of persistedList) {
        const isActive = await isDebugPortActive(item.ip, item.port);
        if (!isActive) {
            await removePersistedSession(item.port);
            attachedDapPorts.delete(item.port);
            continue;
        }
        if (attachedDapPorts.has(item.port)) {
            continue;
        }
        vscode.window.showInformationMessage(
            `检测到之前的调试会话 (端口: ${item.port})，正在重新附加...`
        );
        const mappings = [
            {
                localRoot: item.workspacePath,
                remoteRoot: item.workspacePath,
            },
            ...(ptvsdConfig.additionalPathMappings ?? []),
        ];
        const tempSession: PtvsdDebugSession = {
            id: `restored_${item.port}`,
            pid: 0,
            debugIp: item.ip,
            debugPort: item.port,
            status: 'connected',
            createdAt: new Date(item.savedAt),
            pathMappings: mappings,
            workspacePath: item.workspacePath,
        };
        attachedDapPorts.add(item.port);
        return generateDebugConfiguration(tempSession, ptvsdConfig.justMyCode, ptvsdConfig.debugOptions);
    }

    return undefined;
}

let sharedPcLaunchChain: Promise<void> = Promise.resolve();

/**
 * 将本地 PC 普通启动、侧边栏断点调试启动与 F5 启动放入同一串行队列，避免并发争抢首实例锁或调试端口。
 */
export function enqueuePcLaunch<T>(fn: () => Promise<T>): Promise<T> {
    const next = sharedPcLaunchChain.then(fn, fn);
    sharedPcLaunchChain = next.then(
        () => undefined,
        () => undefined
    );
    return next;
}

/**
 * 等待调试端口就绪（并发感知目标进程早退以立即失败，避免无意义等待至超时）
 */
async function waitForDebugPort(
    host: string,
    port: number,
    timeout: number,
    token?: vscode.CancellationToken,
    hasProcessExited?: () => boolean
): Promise<boolean> {
    const startTime = Date.now();
    const checkInterval = 500;

    while (Date.now() - startTime < timeout) {
        if (token?.isCancellationRequested || hasProcessExited?.()) {
            return false;
        }

        const connected = await isDebugPortActive(host, port);
        if (connected) {
            return true;
        }
        if (hasProcessExited?.()) {
            return false;
        }

        await new Promise(r => setTimeout(r, checkInterval));
    }

    return false;
}

/**
 * 使用 ptvsd 模式启动调试会话（F5 入口）
 */
export async function launchPtvsdDebugSession(
    launchConfig: vscode.DebugConfiguration,
    extensionPath: string,
    hostBridgeManager: HostBridgeManager
): Promise<vscode.DebugConfiguration | undefined> {
    return enqueuePcLaunch(async () => {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            vscode.window.showErrorMessage('请先打开工作区');
            return undefined;
        }

        const ptvsdConfig = getDebugConfigFromSettings(launchConfig);
        const timeout = launchConfig.timeout ?? getMcdevSetting<number>('timeout', 60000);
        const mcdkPathConfig = launchConfig.mcdkPath ?? getMcdevSetting<string>('mcdkPath', '');
        const mcdkPath = getMcdkPath(workspaceFolder, mcdkPathConfig, extensionPath);

        const existingSession = await tryReattachExistingSession(ptvsdConfig);
        if (existingSession) {
            return existingSession;
        }

        return spawnAndWaitForPtvsdInstance({
            workspaceFolder,
            extensionPath,
            hostBridgeManager,
            ptvsdConfig,
            timeout,
            mcdkPath,
            notifySubClient: false,
        });
    });
}

/**
 * 从侧边栏 GUI 按钮启动新的断点调试实例（始终启动新实例，已存在前台游戏时自动走 Sub 副客户端）
 */
export async function launchNewInstance(
    extensionPath: string,
    hostBridgeManager: HostBridgeManager
): Promise<vscode.DebugConfiguration | undefined> {
    return enqueuePcLaunch(async () => {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            vscode.window.showErrorMessage('请先打开工作区');
            return undefined;
        }

        const ptvsdConfig = getDebugConfigFromSettings();
        const timeout = getMcdevSetting<number>('timeout', 60000);
        const mcdkPathConfig = getMcdevSetting<string>('mcdkPath', '');
        const mcdkPath = getMcdkPath(workspaceFolder, mcdkPathConfig, extensionPath);

        return spawnAndWaitForPtvsdInstance({
            workspaceFolder,
            extensionPath,
            hostBridgeManager,
            ptvsdConfig,
            timeout,
            mcdkPath,
            notifySubClient: true,
        });
    });
}

async function spawnAndWaitForPtvsdInstance(params: {
    workspaceFolder: vscode.WorkspaceFolder;
    extensionPath: string;
    hostBridgeManager: HostBridgeManager;
    ptvsdConfig: PtvsdDebugConfig;
    timeout: number;
    mcdkPath: string;
    notifySubClient: boolean;
}): Promise<vscode.DebugConfiguration | undefined> {
    const { workspaceFolder, extensionPath, hostBridgeManager, ptvsdConfig, timeout, mcdkPath, notifySubClient } = params;

    const mcRunning = await hasRunningForegroundPcInstance();

    let session: PtvsdDebugSession;
    try {
        session = await createSession(workspaceFolder.uri.fsPath, ptvsdConfig);
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(msg);
        return undefined;
    }

    const env: NodeJS.ProcessEnv = {
        ...process.env,
        MCDEV_PTVSD_IP: ptvsdConfig.ip,
        MCDEV_PTVSD_PORT: session.debugPort.toString(),
        MCDEV_IS_PLUGIN_ENV: '1',
        MCDEV_OUTPUT_MODE: '1',
    };

    const bridgeLaunch = await prepareHostBridgeLaunch(hostBridgeManager, workspaceFolder.uri.fsPath);
    if (bridgeLaunch) {
        Object.assign(env, bridgeLaunch.environment);
    }

    if (mcRunning) {
        console.log('检测到已存在的前台 Minecraft 进程，启用子进程模式');
        env['MCDEV_IS_SUBPROCESS_MODE'] = '1';
        if (notifySubClient) {
            vscode.window.showInformationMessage(`启动 Sub 客户端 (端口: ${session.debugPort})`);
        }
    }

    let postLaunchGameRulesSync: (() => void) | undefined;
    let mcdkArgs: string[];
    try {
        [postLaunchGameRulesSync, mcdkArgs] = await Promise.all([
            prepareWorldGameRulesForLaunch(workspaceFolder.uri.fsPath, workspaceFolder.name),
            resolveMcdkLaunchArgs(workspaceFolder.uri.fsPath, mcRunning, workspaceFolder.name, extensionPath, mcdkPath),
        ]);
    } catch (error) {
        if (bridgeLaunch) {
            hostBridgeManager.releaseLaunch(bridgeLaunch.registrationId);
        }
        removeSession(session.debugPort);
        const msg = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`启动调试失败: ${msg}`);
        return undefined;
    }

    if (!sharedProcessManager) {
        if (bridgeLaunch) {
            hostBridgeManager.releaseLaunch(bridgeLaunch.registrationId);
        }
        removeSession(session.debugPort);
        throw new Error('McdkProcessManager is not initialized');
    }

    const embedByDefault = isEmbedViewportByDefault();
    const releaseViewportPrewarm =
        embedByDefault && viewportLaunchPreparer
            ? await viewportLaunchPreparer()
            : undefined;

    let stopLaunchedProcess: () => void;
    let childExitedEarly = false;
    let childEarlyExitCode: number | null = null;
    try {
        const launched = sharedProcessManager.launch({
            label: sharedProcessManager.allocateIndexedLabel(workspaceFolder.name),
            mcdkPath,
            args: mcdkArgs,
            cwd: workspaceFolder.uri.fsPath,
            env,
            closeOnExit: false,
            isDebug: true,
            debugPort: session.debugPort,
            dockedByDefault: embedByDefault,
        });
        // 游戏子进程退出时自动释放调试端口与持久化记录，防止首选端口永久泄漏
        launched.child.once('close', code => {
            childExitedEarly = true;
            childEarlyExitCode = code;
            attachedDapPorts.delete(session.debugPort);
            removeSession(session.debugPort);
            void removePersistedSession(session.debugPort);
        });
        launched.child.once('error', () => {
            childExitedEarly = true;
        });
        if (bridgeLaunch) {
            hostBridgeManager.trackProcess(bridgeLaunch.registrationId, launched.child);
        }
        stopLaunchedProcess = () => sharedProcessManager?.stopSession(launched.session.id);
    } catch (error) {
        if (bridgeLaunch) {
            hostBridgeManager.releaseLaunch(bridgeLaunch.registrationId);
        }
        removeSession(session.debugPort);
        throw error;
    } finally {
        releaseViewportPrewarm?.();
    }
    postLaunchGameRulesSync?.();

    const result = await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: mcRunning && notifySubClient ? 'Minecraft Sub Client Debug' : 'Minecraft Python Debug',
            cancellable: true,
        },
        async (progress, token): Promise<vscode.DebugConfiguration | undefined> => {
            progress.report({ message: `等待游戏启动并初始化调试器 (端口: ${session.debugPort})...` });

            const portReady = await waitForDebugPort(
                ptvsdConfig.ip,
                session.debugPort,
                timeout,
                token,
                () => childExitedEarly
            );

            if (token.isCancellationRequested) {
                stopLaunchedProcess();
                if (bridgeLaunch) {
                    hostBridgeManager.releaseLaunch(bridgeLaunch.registrationId);
                }
                removeSession(session.debugPort);
                vscode.window.showWarningMessage('调试已取消');
                return undefined;
            }

            if (!portReady) {
                stopLaunchedProcess();
                if (bridgeLaunch) {
                    hostBridgeManager.releaseLaunch(bridgeLaunch.registrationId);
                }
                removeSession(session.debugPort);
                if (childExitedEarly) {
                    vscode.window.showErrorMessage(
                        `游戏或启动器在调试端口就绪前已退出${
                            childEarlyExitCode !== null ? ` (退出码: ${childEarlyExitCode})` : ''
                        }，请查看运行日志面板了解详情。`
                    );
                } else {
                    vscode.window.showErrorMessage(
                        `等待调试器超时 (${timeout / 1000}秒)，已自动终止挂起的启动会话。\n` +
                            '可能的原因：\n' +
                            '1. 游戏启动较慢，请尝试增加 timeout 配置\n' +
                            '2. 游戏版本不支持 ptvsd 调试'
                    );
                }
                return undefined;
            }

            progress.report({ message: '调试器就绪，正在附加...' });

            await saveSession({
                port: session.debugPort,
                ip: ptvsdConfig.ip,
                workspacePath: workspaceFolder.uri.fsPath,
                savedAt: Date.now(),
            });

            attachedDapPorts.add(session.debugPort);
            return generateDebugConfiguration(session, ptvsdConfig.justMyCode, ptvsdConfig.debugOptions);
        }
    );

    return result;
}

async function prepareHostBridgeLaunch(
    manager: HostBridgeManager,
    workspacePath: string
): Promise<PreparedHostBridgeLaunch | undefined> {
    try {
        return await manager.prepareLaunch(workspacePath, { forceEnable: true });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.showWarningMessage(`Host Bridge 启动失败，本次游戏将不启用代码控制台: ${message}`);
        return undefined;
    }
}
