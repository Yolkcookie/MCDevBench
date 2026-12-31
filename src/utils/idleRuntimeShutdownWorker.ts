import * as cp from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

export interface IdleShutdownWorkerPayload {
    readonly activeWindowsDir: string;
    readonly idleTimeoutMs?: number;
    readonly pollIntervalMs?: number;
    readonly nlkExePath?: string;
    readonly translatorRuntimeDir?: string;
    readonly translatorAgentHomeDir?: string;
    readonly emulatorRuntimeDir?: string;
    readonly adbExePath?: string;
    readonly emulatorPort?: number;
}

interface WindowLockRecord {
    readonly pid?: number;
    readonly updatedAt?: number;
}

interface GuardStateRecord {
    readonly guardPid: number;
    readonly startedAt: number;
    readonly deadlineAt: number;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function isProcessPidAlive(pid: number): boolean {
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

const WINDOW_LOCK_STALE_MS = 120_000;
const MANAGED_EMULATOR_AVD_RE = /^(?:android_\d+|mcdk_android_\d+|mcdk_emulator)$/i;

export function sweepAndCountActiveWindows(activeWindowsDir: string): number {
    if (!activeWindowsDir || !fs.existsSync(activeWindowsDir)) {
        return 0;
    }
    let liveCount = 0;
    let entries: string[] = [];
    try {
        entries = fs.readdirSync(activeWindowsDir);
    } catch {
        return 0;
    }
    const now = Date.now();
    for (const name of entries) {
        if (!name.startsWith('window-') || !name.endsWith('.json')) {
            continue;
        }
        const fullPath = path.join(activeWindowsDir, name);
        try {
            const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as WindowLockRecord;
            const pid = typeof raw?.pid === 'number' ? raw.pid : 0;
            const updatedAt =
                typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
                    ? raw.updatedAt
                    : 0;
            // 若记录带有心跳时间戳且超过 4 倍心跳间隔未刷新，说明窗口已异常退出（防范 PID 复用或 EPERM 僵尸锁）
            const heartbeatExpired = updatedAt > 0 && now - updatedAt > WINDOW_LOCK_STALE_MS;
            if (!heartbeatExpired && isProcessPidAlive(pid)) {
                liveCount += 1;
            } else {
                fs.rmSync(fullPath, { force: true });
            }
        } catch {
            try {
                fs.rmSync(fullPath, { force: true });
            } catch {
                // ignore
            }
        }
    }
    return liveCount;
}

function readFileMtimeMs(filePath: string): number {
    try {
        return fs.statSync(filePath).mtimeMs;
    } catch {
        return 0;
    }
}

function resolveWindowsPowerShellPath(): string {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const fullPath = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(fullPath) ? fullPath : 'powershell.exe';
}

function execFileWithTimeout(
    exe: string,
    args: readonly string[],
    timeoutMs: number
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
    return new Promise(resolve => {
        const hasPathSep = exe.includes('/') || exe.includes('\\');
        if (!exe || (hasPathSep && !fs.existsSync(exe))) {
            resolve({ exitCode: -1, stdout: '', stderr: 'missing executable' });
            return;
        }
        let settled = false;
        const finish = (exitCode: number, stdout: string, stderr: string) => {
            if (!settled) {
                settled = true;
                resolve({ exitCode, stdout, stderr });
            }
        };
        try {
            const isWinBatch =
                process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe);
            const launchExe = isWinBatch ? process.env.ComSpec || 'cmd.exe' : exe;
            const launchArgs = isWinBatch ? ['/d', '/c', exe, ...args] : [...args];
            const child = cp.execFile(
                launchExe,
                launchArgs,
                {
                    timeout: timeoutMs,
                    windowsHide: true,
                    maxBuffer: 2 * 1024 * 1024,
                },
                (err, stdout, stderr) => {
                    if (err) {
                        const code = typeof (err as any).code === 'number' ? (err as any).code : 1;
                        finish(code, String(stdout || ''), String(stderr || err.message || ''));
                        return;
                    }
                    finish(0, String(stdout || ''), String(stderr || ''));
                }
            );
            child.on('error', err => finish(-1, '', err.message));
        } catch (err) {
            finish(-1, '', err instanceof Error ? err.message : String(err));
        }
    });
}

function isLocalTcpPortOpen(port: number, timeoutMs = 180): Promise<boolean> {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return Promise.resolve(false);
    }
    return new Promise(resolve => {
        const sock = new net.Socket();
        let settled = false;
        const finish = (open: boolean) => {
            if (!settled) {
                settled = true;
                sock.destroy();
                resolve(open);
            }
        };
        sock.setTimeout(timeoutMs);
        sock.once('connect', () => finish(true));
        sock.once('timeout', () => finish(false));
        sock.once('error', () => finish(false));
        sock.connect(port, '127.0.0.1');
    });
}

async function detectOpenEmulatorPorts(preferredPort?: number): Promise<number[]> {
    const ports: number[] = [];
    if (preferredPort && preferredPort > 0 && preferredPort <= 65535) {
        if (await isLocalTcpPortOpen(preferredPort)) {
            ports.push(preferredPort);
        }
    }
    for (let port = 5554; port <= 5584; port += 2) {
        if (port === preferredPort) {
            continue;
        }
        if (await isLocalTcpPortOpen(port, 120)) {
            ports.push(port);
        }
    }
    return ports;
}

function parseAdbAvdName(stdout: string): string {
    const lines = String(stdout || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => Boolean(line) && line.toUpperCase() !== 'OK');
    return lines[0] || '';
}

async function isManagedEmulatorPort(
    adbExe: string,
    port: number,
    preferredPort?: number
): Promise<boolean> {
    if (!adbExe || !fs.existsSync(adbExe)) {
        return Boolean(preferredPort && port === preferredPort);
    }
    const serial = `emulator-${port}`;
    const res = await execFileWithTimeout(adbExe, ['-s', serial, 'emu', 'avd', 'name'], 3000);
    const avdName = parseAdbAvdName(res.stdout);
    if (avdName) {
        return MANAGED_EMULATOR_AVD_RE.test(avdName);
    }
    // 仅当调用方明确指定了受管模拟器端口且查询无输出（例如无响应或测试桩）时放行，绝不盲杀未知扫描端口
    return Boolean(preferredPort && port === preferredPort);
}

async function stopTranslatorGracefully(payload: IdleShutdownWorkerPayload): Promise<void> {
    const nlkExe = (payload.nlkExePath || '').trim();
    if (!nlkExe || !fs.existsSync(nlkExe)) {
        return;
    }
    // 使用 stop 停止后台 apk-agent 与转译宿主以释放内存，同时保留本地配对配置供下次打开 VS Code 自动上线
    await execFileWithTimeout(nlkExe, ['apk-agent', 'stop'], 15_000);
}

async function stopEmulatorGracefully(payload: IdleShutdownWorkerPayload): Promise<void> {
    const runtimeDir = (payload.emulatorRuntimeDir || '').trim();
    const adbExe =
        (payload.adbExePath && fs.existsSync(payload.adbExePath)
            ? payload.adbExePath
            : runtimeDir
              ? path.join(runtimeDir, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
              : '') || '';

    const candidatePorts = await detectOpenEmulatorPorts(payload.emulatorPort);
    let openPort = 0;
    for (const port of candidatePorts) {
        if (await isManagedEmulatorPort(adbExe, port, payload.emulatorPort)) {
            openPort = port;
            break;
        }
    }
    if (openPort <= 0) {
        return;
    }

    const serial = `emulator-${openPort}`;
    if (adbExe && fs.existsSync(adbExe)) {
        // 先刷盘再通过 emu kill 触发 QEMU 保存快照优雅关机，杜绝截断系统设置产生脏快照
        await execFileWithTimeout(adbExe, ['-s', serial, 'shell', 'sync'], 3500);
        await execFileWithTimeout(adbExe, ['-s', serial, 'emu', 'kill'], 15_000);
    }

    const waitDeadline = Date.now() + 25_000;
    while (Date.now() < waitDeadline) {
        if (!(await isLocalTcpPortOpen(openPort, 150))) {
            return;
        }
        await sleep(500);
    }

    // 超时兜底：仅终止可执行路径明确位于受管安卓模拟器目录下的 qemu-system 进程
    if (process.platform === 'win32' && runtimeDir && fs.existsSync(runtimeDir)) {
        const escapedPrefix = path.resolve(runtimeDir).replace(/'/g, "''");
        const psCmd =
            `$prefix = '${escapedPrefix}'; ` +
            `Get-CimInstance Win32_Process -Filter "Name LIKE 'qemu-system%'" -ErrorAction SilentlyContinue | ` +
            `Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) } | ` +
            `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
        await execFileWithTimeout(
            resolveWindowsPowerShellPath(),
            ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
            8000
        );
    }
}

export async function runIdleShutdownWorker(payload: IdleShutdownWorkerPayload): Promise<'cancelled' | 'stopped'> {
    const activeWindowsDir = payload.activeWindowsDir;
    if (!activeWindowsDir) {
        return 'cancelled';
    }
    fs.mkdirSync(activeWindowsDir, { recursive: true });

    const idleTimeoutMs = Math.max(100, Number(payload.idleTimeoutMs) || 120_000);
    const pollIntervalMs = Math.max(
        40,
        Math.min(3000, Number(payload.pollIntervalMs) || Math.floor(idleTimeoutMs / 24) || 2500)
    );
    const startedAt = Date.now();
    const deadlineAt = startedAt + idleTimeoutMs;
    const guardFile = path.join(activeWindowsDir, 'idle-guard.json');

    const guardRecord: GuardStateRecord = {
        guardPid: process.pid,
        startedAt,
        deadlineAt,
    };
    fs.writeFileSync(guardFile, JSON.stringify(guardRecord), 'utf8');

    const hostJsonPath = payload.translatorAgentHomeDir
        ? path.join(payload.translatorAgentHomeDir, 'apk_host.json')
        : '';
    const baselineHostJsonMtime = hostJsonPath ? readFileMtimeMs(hostJsonPath) : 0;

    const removeOwnGuardFile = () => {
        try {
            if (!fs.existsSync(guardFile)) {
                return;
            }
            const cur = JSON.parse(fs.readFileSync(guardFile, 'utf8')) as Partial<GuardStateRecord>;
            if (cur.guardPid === process.pid) {
                fs.rmSync(guardFile, { force: true });
            }
        } catch {
            // ignore
        }
    };

    try {
        while (Date.now() < deadlineAt) {
            if (sweepAndCountActiveWindows(activeWindowsDir) > 0) {
                return 'cancelled';
            }
            // 若新打开的 VS Code 删掉了 guardFile 或由更新的退出守护接管，当前旧守护立即让出并退出
            try {
                if (!fs.existsSync(guardFile)) {
                    return 'cancelled';
                }
                const cur = JSON.parse(fs.readFileSync(guardFile, 'utf8')) as Partial<GuardStateRecord>;
                if (cur.guardPid !== process.pid) {
                    return 'cancelled';
                }
            } catch {
                return 'cancelled';
            }

            const remaining = deadlineAt - Date.now();
            if (remaining <= 0) {
                break;
            }
            await sleep(Math.min(pollIntervalMs, remaining));
        }

        if (sweepAndCountActiveWindows(activeWindowsDir) > 0) {
            return 'cancelled';
        }
        // 跳出等待循环后复查 guardPid，防止最后一次睡眠期间已被新窗口/新守护接管而越权停机
        try {
            if (!fs.existsSync(guardFile)) {
                return 'cancelled';
            }
            const cur = JSON.parse(fs.readFileSync(guardFile, 'utf8')) as Partial<GuardStateRecord>;
            if (cur.guardPid !== process.pid) {
                return 'cancelled';
            }
        } catch {
            return 'cancelled';
        }

        // 若倒计时期间用户通过外部 CLI 新启动了转译器会话，则不误杀该转译器会话
        const currentHostJsonMtime = hostJsonPath ? readFileMtimeMs(hostJsonPath) : 0;
        const translatorUsedExternally =
            currentHostJsonMtime > 0 && currentHostJsonMtime > Math.max(baselineHostJsonMtime, startedAt + 50);

        await Promise.all([
            translatorUsedExternally ? Promise.resolve() : stopTranslatorGracefully(payload),
            stopEmulatorGracefully(payload),
        ]);
        return 'stopped';
    } finally {
        removeOwnGuardFile();
    }
}

if (require.main === module) {
    const rawArg = process.argv[2] || '';
    try {
        const parsed = JSON.parse(rawArg) as IdleShutdownWorkerPayload;
        void runIdleShutdownWorker(parsed).finally(() => {
            process.exit(0);
        });
    } catch {
        process.exit(0);
    }
}
