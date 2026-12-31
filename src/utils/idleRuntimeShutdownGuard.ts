import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { getMcdevSetting } from '../config';
import { resolveMcDevBenchAppDataRoot } from '../netherlink/streamServer';
import { resolveDefaultApkTranslatorHomeDir } from '../translator/core';
import {
    IdleShutdownWorkerPayload,
    sweepAndCountActiveWindows,
} from './idleRuntimeShutdownWorker';

/**
 * 全局设置键：开启后，关闭所有 VS Code 窗口且 2 分钟内未重新打开或使用时自动停止动态转译器与安卓模拟器。
 */
export const AUTO_STOP_RUNTIMES_ON_EXIT_SETTING_KEY = 'lifecycle.autoStopRuntimesAfterExit';

/** 默认空闲停止等待时长：2 分钟（120,000 ms） */
export const DEFAULT_EXIT_IDLE_STOP_DELAY_MS = 2 * 60 * 1000;

let heartbeatTimer: NodeJS.Timeout | undefined;
let registeredLockPath: string | undefined;

export function resolveActiveWindowsDir(appDataRoot = resolveMcDevBenchAppDataRoot()): string {
    return path.join(appDataRoot, 'active-windows');
}

function writeWindowLockSync(lockFile: string): void {
    try {
        fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        fs.writeFileSync(
            lockFile,
            JSON.stringify({
                pid: process.pid,
                ppid: process.ppid,
                updatedAt: Date.now(),
            }),
            'utf8'
        );
    } catch {
        // ignore transient filesystem errors
    }
}

/**
 * 在 VS Code 窗口激活扩展时登记当前窗口存活锁，并立即清除任何正在倒计时中的退出停止守护标记。
 */
export function registerActiveVscodeWindowSession(appDataRoot = resolveMcDevBenchAppDataRoot()): void {
    const dir = resolveActiveWindowsDir(appDataRoot);
    const lockFile = path.join(dir, `window-${process.pid}.json`);
    registeredLockPath = lockFile;
    writeWindowLockSync(lockFile);

    // 新窗口激活意味着用户重新回到了 VS Code，立即移除旧的 idle-guard.json 以取消后台 2 分钟停止倒计时
    try {
        fs.rmSync(path.join(dir, 'idle-guard.json'), { force: true });
    } catch {
        // ignore
    }

    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
    }
    heartbeatTimer = setInterval(() => {
        writeWindowLockSync(lockFile);
    }, 30_000);
    heartbeatTimer.unref?.();
}

/**
 * 在当前 VS Code 窗口停用或关闭时注销本窗口的存活锁。
 */
export function unregisterActiveVscodeWindowSession(appDataRoot = resolveMcDevBenchAppDataRoot()): void {
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
    }
    const dir = resolveActiveWindowsDir(appDataRoot);
    const lockFile = registeredLockPath || path.join(dir, `window-${process.pid}.json`);
    registeredLockPath = undefined;
    try {
        fs.rmSync(lockFile, { force: true });
    } catch {
        // ignore
    }
}

export interface ScheduleIdleShutdownInput {
    readonly extensionPath: string;
    readonly appDataRoot?: string;
    readonly idleTimeoutMs?: number;
    readonly translatorRuntimeDir?: string;
    readonly emulatorRuntimeDir?: string;
    readonly adbExePath?: string;
    readonly emulatorPort?: number;
    readonly forceEnabled?: boolean;
}

/**
 * 在 VS Code 关闭（`deactivate()`）时调用：
 * 1. 先移除本窗口存活锁；
 * 2. 若用户开启了「关闭 VS Code 后 2 分钟内未使用则自动停止转译器与安卓模拟器」，且当前已无其他打开的 VS Code 窗口，
 *    拉起一个脱离父句柄（`ELECTRON_RUN_AS_NODE=1`）的无窗口轻量后台守护计时器。
 */
export function handleExtensionDeactivateIdleGuard(input: ScheduleIdleShutdownInput): boolean {
    const appDataRoot = input.appDataRoot || resolveMcDevBenchAppDataRoot();
    unregisterActiveVscodeWindowSession(appDataRoot);

    const enabled =
        input.forceEnabled !== undefined
            ? input.forceEnabled
            : getMcdevSetting<boolean>(AUTO_STOP_RUNTIMES_ON_EXIT_SETTING_KEY, false) === true;
    if (!enabled) {
        return false;
    }

    const activeWindowsDir = resolveActiveWindowsDir(appDataRoot);
    if (sweepAndCountActiveWindows(activeWindowsDir) > 0) {
        // 仍有其他打开中的 VS Code 窗口正在运行 MCDevBench，不启动关闭倒计时
        return false;
    }

    const workerJsPath = path.join(input.extensionPath, 'out', 'utils', 'idleRuntimeShutdownWorker.js');
    if (!fs.existsSync(workerJsPath)) {
        return false;
    }

    const nlkExeName = process.platform === 'win32' ? 'nlk.exe' : 'nlk';
    const nlkCandidate = path.join(
        input.extensionPath,
        'bin',
        'native',
        process.platform === 'win32' ? 'windows' : process.platform,
        process.arch,
        nlkExeName
    );
    const defaultTranslatorHome = resolveDefaultApkTranslatorHomeDir();

    const payload: IdleShutdownWorkerPayload = {
        activeWindowsDir,
        idleTimeoutMs: input.idleTimeoutMs ?? DEFAULT_EXIT_IDLE_STOP_DELAY_MS,
        nlkExePath: fs.existsSync(nlkCandidate) ? nlkCandidate : undefined,
        translatorRuntimeDir: input.translatorRuntimeDir,
        translatorAgentHomeDir: defaultTranslatorHome,
        emulatorRuntimeDir:
            input.emulatorRuntimeDir || path.join(appDataRoot, 'android-runtime'),
        adbExePath: input.adbExePath,
        emulatorPort: input.emulatorPort,
    };

    try {
        const child = cp.spawn(process.execPath, [workerJsPath, JSON.stringify(payload)], {
            detached: true,
            windowsHide: true,
            stdio: 'ignore',
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
            },
        });
        child.unref();
        return true;
    } catch {
        return false;
    }
}
