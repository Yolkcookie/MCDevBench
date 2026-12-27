import * as cp from 'child_process';
import { StringDecoder } from 'string_decoder';
import * as vscode from 'vscode';
import {
    annotateBatchWithLogFilter,
    findTrailingIncompleteTracebackStart,
    getGlobalSettings
} from '../config';
import { closeNativeViewportGame } from '../native/viewportDock';
import {
    ParsedLogLine,
    StreamLineSplitter,
    computeNextIndexedSessionLabel,
    parseRawLogLine
} from './logParser';

const MAX_LOG_LINES_PER_SESSION = 5000;
const MIN_PROTECTED_UNFILTERED_LINES = 1500;
const MAX_RETAINED_EXITED_SESSIONS = 4;
const LOG_FLUSH_INTERVAL_MS = 90;
const MAX_PENDING_TRACEBACK_WAIT_MS = 160;
const GRACEFUL_CLOSE_TIMEOUT_MS = 5000;
const GAME_EXITED_LOG_LINE = '[MCDK] [Game] 已结束进程';

export interface LaunchManagedMcdkOptions {
    label: string;
    mcdkPath: string;
    args: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    closeOnExit: boolean;
    isDebug: boolean;
    debugPort?: number;
    dockedByDefault: boolean;
}

export type RuntimeSessionPlatform = 'pc' | 'phone' | 'apk_translator' | 'emulator' | 'remote_pc';

export interface ManagedSessionSnapshot {
    readonly id: string;
    readonly label: string;
    readonly mcdkPid: number;
    readonly platform: RuntimeSessionPlatform;
    readonly state: 'running' | 'exited';
    readonly exitCode: number | null;
    readonly startedAt: number;
    readonly docked: boolean;
    readonly isDebug: boolean;
    readonly debugPort?: number;
    readonly lineCount: number;
}

export interface LogAppendEvent {
    readonly sessionId: string;
    readonly lines: readonly ParsedLogLine[];
}

export interface SessionRebindEvent {
    readonly oldSessionId: string;
    readonly newSessionId: string;
}

interface InternalManagedSession {
    id: string;
    label: string;
    readonly child?: cp.ChildProcess;
    externalStopHandler?: () => void;
    readonly mcdkPid: number;
    platform: RuntimeSessionPlatform;
    startedAt: number;
    readonly closeOnExit: boolean;
    readonly isDebug: boolean;
    readonly debugPort?: number;
    state: 'running' | 'exited';
    exitCode: number | null;
    docked: boolean;
    stoppedByUser: boolean;
    stoppingGracefully: boolean;
    forceKillTimer?: NodeJS.Timeout;
    nextSeq: number;
    logs: ParsedLogLine[];
    pendingBatch: ParsedLogLine[];
    pendingTracebackSince?: number;
}

export class McdkProcessManager implements vscode.Disposable {
    private readonly sessions = new Map<string, InternalManagedSession>();
    private readonly stateEmitter = new vscode.EventEmitter<readonly ManagedSessionSnapshot[]>();
    private readonly logAppendEmitter = new vscode.EventEmitter<LogAppendEvent>();
    private readonly logClearedEmitter = new vscode.EventEmitter<string>();
    private readonly sessionReboundEmitter = new vscode.EventEmitter<SessionRebindEvent>();
    private readonly sessionCreatedEmitter = new vscode.EventEmitter<ManagedSessionSnapshot>();
    private readonly sessionExitedEmitter = new vscode.EventEmitter<ManagedSessionSnapshot>();
    private flushTimer?: NodeJS.Timeout;
    private sessionCounter = 0;
    private disposed = false;

    public readonly onDidChangeSessions = this.stateEmitter.event;
    public readonly onDidAppendLogs = this.logAppendEmitter.event;
    public readonly onDidClearLogs = this.logClearedEmitter.event;
    public readonly onDidRebindSession = this.sessionReboundEmitter.event;
    public readonly onDidCreateSession = this.sessionCreatedEmitter.event;
    public readonly onDidExitSession = this.sessionExitedEmitter.event;

    constructor(private readonly extensionPath = '') {}

    public launch(options: LaunchManagedMcdkOptions): {
        session: ManagedSessionSnapshot;
        child: cp.ChildProcess;
    } {
        if (this.disposed) {
            throw new Error('McdkProcessManager has been disposed');
        }

        const child = cp.spawn(options.mcdkPath, [...options.args], {
            cwd: options.cwd,
            env: options.env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const mcdkPid = child.pid ?? 0;
        this.sessionCounter += 1;
        const id = `session-${this.sessionCounter}-${Date.now().toString(36)}`;

        const session: InternalManagedSession = {
            id,
            label: options.label,
            child,
            mcdkPid,
            platform: 'pc',
            startedAt: Date.now(),
            closeOnExit: options.closeOnExit,
            isDebug: options.isDebug,
            ...(typeof options.debugPort === 'number' && options.debugPort > 0
                ? { debugPort: options.debugPort }
                : {}),
            state: 'running',
            exitCode: null,
            docked: options.dockedByDefault,
            stoppedByUser: false,
            stoppingGracefully: false,
            nextSeq: 1,
            logs: [],
            pendingBatch: [],
        };

        this.sessions.set(id, session);
        this.pruneExitedSessions();

        this.attachStream(session, child.stdout, 'stdout');
        this.attachStream(session, child.stderr, 'stderr');

        child.once('error', (err) => {
            this.appendLine(session, `[ERROR] 启动 mcdk.exe 失败: ${err.message}`, 'stderr');
        });

        child.once('close', (code) => {
            if (session.forceKillTimer) {
                clearTimeout(session.forceKillTimer);
                session.forceKillTimer = undefined;
            }
            session.state = 'exited';
            session.exitCode = code;

            if (
                session.stoppedByUser &&
                !this.disposed &&
                !session.logs.some(line => line.text.trim() === GAME_EXITED_LOG_LINE)
            ) {
                this.appendLine(session, GAME_EXITED_LOG_LINE, 'stdout');
            }
            this.flushPendingLogs(true);

            const exitedSnapshot = this.toSnapshot(session);
            this.sessionExitedEmitter.fire(exitedSnapshot);

            if (session.closeOnExit) {
                this.sessions.delete(session.id);
                this.logClearedEmitter.fire(session.id);
            } else {
                this.pruneExitedSessions();
            }
            this.emitSessionsChanged();
        });

        const snapshot = this.toSnapshot(session);
        this.sessionCreatedEmitter.fire(snapshot);
        this.emitSessionsChanged();

        return { session: snapshot, child };
    }

    public getSessions(): ManagedSessionSnapshot[] {
        return Array.from(this.sessions.values()).map(s => this.toSnapshot(s));
    }

    /**
     * 为指定模组名称分配带 #序号 的标签（第一个标签固定从 #1 开始，自动复用已释放的最小正整数序号）
     */
    public allocateIndexedLabel(baseName: string): string {
        const labels = Array.from(this.sessions.values(), s => s.label);
        return computeNextIndexedSessionLabel(baseName, labels);
    }

    public getSessionLogs(sessionId: string): readonly ParsedLogLine[] {
        return this.sessions.get(sessionId)?.logs ?? [];
    }

    public clearSessionLogs(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session) {
            return;
        }
        session.logs = [];
        session.pendingBatch = [];
        session.pendingTracebackSince = undefined;
        this.logClearedEmitter.fire(sessionId);
        this.emitSessionsChanged();
    }

    public removeExitedSession(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session || session.state === 'running') {
            return;
        }
        this.sessions.delete(sessionId);
        this.logClearedEmitter.fire(sessionId);
        this.emitSessionsChanged();
    }

    /**
     * 一键移除所有已退出的历史会话，并清空仍在运行会话的内存日志缓冲
     */
    public clearAllLogsAndExitedSessions(): number {
        let affected = 0;
        for (const [id, session] of [...this.sessions.entries()]) {
            if (session.state !== 'running') {
                this.sessions.delete(id);
                this.logClearedEmitter.fire(id);
                affected += 1;
            } else if (session.logs.length > 0 || session.pendingBatch.length > 0) {
                session.logs = [];
                session.pendingBatch = [];
                session.pendingTracebackSince = undefined;
                this.logClearedEmitter.fire(id);
                affected += 1;
            }
        }
        if (affected > 0) {
            this.emitSessionsChanged();
        }
        return affected;
    }

    public setSessionDocked(sessionId: string, docked: boolean): ManagedSessionSnapshot | undefined {
        const session = this.sessions.get(sessionId);
        if (!session) {
            return undefined;
        }
        if (session.docked !== docked) {
            session.docked = docked;
            this.emitSessionsChanged();
        }
        return this.toSnapshot(session);
    }

    public findSessionByPid(mcdkPid: number): ManagedSessionSnapshot | undefined {
        for (const session of this.sessions.values()) {
            if (session.mcdkPid === mcdkPid) {
                return this.toSnapshot(session);
            }
        }
        return undefined;
    }

    public ensureExternalSession(
        id: string,
        label: string,
        onStop?: () => void,
        options?: {
            platform?: RuntimeSessionPlatform;
            dockedByDefault?: boolean;
            forceReveal?: boolean;
        }
    ): ManagedSessionSnapshot {
        if (this.disposed) {
            throw new Error('McdkProcessManager has been disposed');
        }
        const resolvedPlatform: RuntimeSessionPlatform = options?.platform ?? 'phone';
        const existing = this.sessions.get(id);
        if (existing) {
            if (onStop) {
                existing.externalStopHandler = onStop;
            }
            let changed = false;
            const wasExited = existing.state !== 'running';
            if (existing.label !== label) {
                existing.label = label;
                changed = true;
            }
            if (existing.platform !== resolvedPlatform) {
                existing.platform = resolvedPlatform;
                changed = true;
            }
            if (wasExited) {
                existing.state = 'running';
                existing.exitCode = null;
                existing.startedAt = Date.now();
                existing.stoppedByUser = false;
                existing.stoppingGracefully = false;
                if (options?.dockedByDefault !== undefined) {
                    existing.docked = options.dockedByDefault;
                }
                changed = true;
            } else if (options?.forceReveal && options.dockedByDefault !== undefined) {
                if (existing.docked !== options.dockedByDefault) {
                    existing.docked = options.dockedByDefault;
                    changed = true;
                }
            }
            const snapshot = this.toSnapshot(existing);
            if (wasExited || options?.forceReveal) {
                this.sessionCreatedEmitter.fire(snapshot);
            }
            if (changed || options?.forceReveal) {
                this.emitSessionsChanged();
            }
            return snapshot;
        }

        const session: InternalManagedSession = {
            id,
            label,
            externalStopHandler: onStop,
            mcdkPid: 0,
            platform: resolvedPlatform,
            startedAt: Date.now(),
            closeOnExit: false,
            isDebug: false,
            state: 'running',
            exitCode: null,
            docked: options?.dockedByDefault ?? true,
            stoppedByUser: false,
            stoppingGracefully: false,
            nextSeq: 1,
            logs: [],
            pendingBatch: [],
        };

        this.sessions.set(id, session);
        this.pruneExitedSessions();
        const snapshot = this.toSnapshot(session);
        this.sessionCreatedEmitter.fire(snapshot);
        this.emitSessionsChanged();
        return snapshot;
    }

    /**
     * 将预创建的临时启动占位会话平滑重绑定到配对完成后的真实设备会话 ID，
     * 完整保留实例序号标签、已输出的启动日志与视口停靠状态。
     */
    public rebindExternalSessionId(
        oldId: string,
        newId: string,
        onStop?: () => void
    ): ManagedSessionSnapshot | undefined {
        if (this.disposed || !oldId || !newId || oldId === newId) {
            return this.sessions.get(newId) ? this.toSnapshot(this.sessions.get(newId)!) : undefined;
        }
        const session = this.sessions.get(oldId);
        if (!session || session.child) {
            return undefined;
        }
        this.flushPendingLogs(true);
        this.sessions.delete(oldId);
        session.id = newId;
        if (onStop) {
            session.externalStopHandler = onStop;
        }
        this.sessions.set(newId, session);
        this.sessionReboundEmitter.fire({ oldSessionId: oldId, newSessionId: newId });
        this.emitSessionsChanged();
        return this.toSnapshot(session);
    }

    public appendExternalParsedLogs(sessionId: string, lines: readonly Omit<ParsedLogLine, 'seq'>[]): void {
        if (this.disposed || lines.length === 0) {
            return;
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
            return;
        }
        const logFilter = getGlobalSettings().logFilter;
        const rawEntries: ParsedLogLine[] = lines.map(item => ({
            seq: session.nextSeq++,
            time: item.time,
            level: item.level,
            text: item.text,
            ...(item.filtered ? { filtered: true } : {}),
        }));
        const added = annotateBatchWithLogFilter(rawEntries, logFilter);
        session.logs.push(...added);
        this.trimSessionLogs(session);
        session.pendingBatch.push(...added);
        this.scheduleFlush();
    }

    /**
     * 当用户在设置中修改过滤规则时，对内存中所有现有会话日志即时重算 filtered 标记
     */
    public recomputeAllSessionFilters(): void {
        if (this.disposed) {
            return;
        }
        const logFilter = getGlobalSettings().logFilter;
        for (const session of this.sessions.values()) {
            if (session.logs.length > 0) {
                session.logs = annotateBatchWithLogFilter(session.logs, logFilter);
            }
        }
        this.emitSessionsChanged();
    }

    public markExternalSessionExited(sessionId: string, exitCode: number | null = 0): void {
        const session = this.sessions.get(sessionId);
        if (!session || session.child || session.state === 'exited') {
            return;
        }
        session.state = 'exited';
        session.exitCode = exitCode;
        this.flushPendingLogs(true);
        const snapshot = this.toSnapshot(session);
        this.sessionExitedEmitter.fire(snapshot);
        this.pruneExitedSessions();
        this.emitSessionsChanged();
    }

    public stopSession(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session || session.state !== 'running') {
            return;
        }
        session.stoppedByUser = true;
        if (!session.child) {
            session.externalStopHandler?.();
            return;
        }
        if (session.stoppingGracefully) {
            if (session.forceKillTimer) {
                clearTimeout(session.forceKillTimer);
                session.forceKillTimer = undefined;
            }
            this.killProcessTree(session.child);
            return;
        }
        this.gracefulStopOrKill(session);
    }

    public stopAllRunningSessions(): void {
        for (const session of this.sessions.values()) {
            if (session.state === 'running') {
                session.stoppedByUser = true;
                if (!session.child) {
                    session.externalStopHandler?.();
                    this.markExternalSessionExited(session.id, 0);
                    continue;
                }
                if (this.disposed) {
                    if (session.forceKillTimer) {
                        clearTimeout(session.forceKillTimer);
                        session.forceKillTimer = undefined;
                    }
                    this.killProcessTree(session.child);
                } else {
                    this.gracefulStopOrKill(session);
                }
            }
        }
    }

    private gracefulStopOrKill(session: InternalManagedSession): void {
        const child = session.child;
        if (!child) {
            session.externalStopHandler?.();
            return;
        }
        if (!this.extensionPath || session.mcdkPid <= 0) {
            this.killProcessTree(child);
            return;
        }
        session.stoppingGracefully = true;
        void closeNativeViewportGame(this.extensionPath, session.mcdkPid).then((closedWindow) => {
            if (session.state !== 'running') {
                return;
            }
            if (!closedWindow) {
                this.killProcessTree(child);
                return;
            }
            const timer = setTimeout(() => {
                session.forceKillTimer = undefined;
                if (session.state === 'running') {
                    this.killProcessTree(child);
                }
            }, GRACEFUL_CLOSE_TIMEOUT_MS);
            timer.unref?.();
            session.forceKillTimer = timer;
        });
    }

    public clearAllExitedLogs(): void {
        for (const [id, session] of [...this.sessions.entries()]) {
            if (session.state === 'exited') {
                this.sessions.delete(id);
                this.logClearedEmitter.fire(id);
            }
        }
        this.emitSessionsChanged();
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
        // 重载窗口或停用扩展时保持运行中的 PC 与跨端 PE 游戏继续运行，仅清理定时器并解绑子进程引用
        for (const session of this.sessions.values()) {
            if (session.forceKillTimer) {
                clearTimeout(session.forceKillTimer);
                session.forceKillTimer = undefined;
            }
            if (session.child) {
                try {
                    session.child.stdout?.removeAllListeners();
                    session.child.stderr?.removeAllListeners();
                    session.child.removeAllListeners();
                    session.child.unref();
                } catch {
                    // ignore
                }
            }
        }
        this.sessions.clear();
        this.stateEmitter.dispose();
        this.logAppendEmitter.dispose();
        this.logClearedEmitter.dispose();
        this.sessionReboundEmitter.dispose();
        this.sessionCreatedEmitter.dispose();
        this.sessionExitedEmitter.dispose();
    }

    private attachStream(
        session: InternalManagedSession,
        stream: NodeJS.ReadableStream | null,
        kind: 'stdout' | 'stderr'
    ): void {
        if (!stream) {
            return;
        }
        const decoder = new StringDecoder('utf8');
        const splitter = new StreamLineSplitter();

        stream.on('data', (chunk: Buffer | string) => {
            const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
            for (const line of splitter.push(text)) {
                this.appendLine(session, line, kind);
            }
        });

        stream.once('end', () => {
            const rest = decoder.end();
            if (rest) {
                for (const line of splitter.push(rest)) {
                    this.appendLine(session, line, kind);
                }
            }
            for (const line of splitter.flush()) {
                this.appendLine(session, line, kind);
            }
            this.flushPendingLogs(true);
        });
    }

    private appendLine(
        session: InternalManagedSession,
        rawLine: string,
        kind: 'stdout' | 'stderr'
    ): void {
        if (this.disposed) {
            return;
        }
        if (session.stoppedByUser && kind === 'stderr' && rawLine.includes('游戏异常退出')) {
            return;
        }
        const parsed = parseRawLogLine(rawLine, kind, session.nextSeq++);
        session.pendingBatch.push(parsed);
        this.scheduleFlush();
    }

    private scheduleFlush(): void {
        if (this.disposed || this.flushTimer) {
            return;
        }
        this.flushTimer = setTimeout(() => {
            this.flushTimer = undefined;
            this.flushPendingLogs();
        }, LOG_FLUSH_INTERVAL_MS);
        this.flushTimer.unref?.();
    }

    private flushPendingLogs(force = false): void {
        if (this.disposed) {
            return;
        }
        const logFilter = getGlobalSettings().logFilter;
        const now = Date.now();
        let needReschedule = false;
        for (const session of this.sessions.values()) {
            if (session.pendingBatch.length === 0) {
                session.pendingTracebackSince = undefined;
                continue;
            }
            let rawBatch = session.pendingBatch;
            if (!force && session.child && session.state === 'running') {
                const incompleteStart = findTrailingIncompleteTracebackStart(rawBatch, line => line.text);
                if (incompleteStart >= 0) {
                    if (session.pendingTracebackSince === undefined) {
                        session.pendingTracebackSince = now;
                    }
                    if (now - session.pendingTracebackSince < MAX_PENDING_TRACEBACK_WAIT_MS) {
                        session.pendingBatch = rawBatch.slice(incompleteStart);
                        rawBatch = rawBatch.slice(0, incompleteStart);
                        needReschedule = true;
                        if (rawBatch.length === 0) {
                            continue;
                        }
                    } else {
                        session.pendingBatch = [];
                        session.pendingTracebackSince = undefined;
                    }
                } else {
                    session.pendingBatch = [];
                    session.pendingTracebackSince = undefined;
                }
            } else {
                session.pendingBatch = [];
                session.pendingTracebackSince = undefined;
            }

            let batch = rawBatch;
            if (session.child) {
                batch = annotateBatchWithLogFilter(rawBatch, logFilter);
                session.logs.push(...batch);
                this.trimSessionLogs(session);
            }

            if (batch.length === 0) {
                continue;
            }
            this.logAppendEmitter.fire({
                sessionId: session.id,
                lines: batch,
            });
        }
        if (needReschedule) {
            this.scheduleFlush();
        }
    }

    /**
     * 裁剪超长日志缓存：优先淘汰最早的被过滤引擎噪声行，确保有效模组日志不被海量刷屏噪声挤出
     */
    private trimSessionLogs(session: InternalManagedSession): void {
        if (session.logs.length <= MAX_LOG_LINES_PER_SESSION) {
            return;
        }
        let excess = session.logs.length - MAX_LOG_LINES_PER_SESSION;
        let unfilteredCount = session.logs.reduce((acc, item) => acc + (item.filtered ? 0 : 1), 0);
        const kept: ParsedLogLine[] = [];
        for (const line of session.logs) {
            if (excess > 0) {
                if (line.filtered) {
                    excess -= 1;
                    continue;
                }
                if (unfilteredCount > Math.min(MIN_PROTECTED_UNFILTERED_LINES, MAX_LOG_LINES_PER_SESSION)) {
                    excess -= 1;
                    unfilteredCount -= 1;
                    continue;
                }
            }
            kept.push(line);
        }
        if (kept.length > MAX_LOG_LINES_PER_SESSION) {
            kept.splice(0, kept.length - MAX_LOG_LINES_PER_SESSION);
        }
        session.logs = kept;
    }

    private pruneExitedSessions(): void {
        const exitedIds: string[] = [];
        for (const session of this.sessions.values()) {
            if (session.state === 'exited') {
                exitedIds.push(session.id);
            }
        }
        while (exitedIds.length > MAX_RETAINED_EXITED_SESSIONS) {
            const oldest = exitedIds.shift();
            if (oldest) {
                this.sessions.delete(oldest);
                this.logClearedEmitter.fire(oldest);
            }
        }
    }

    private killProcessTree(child: cp.ChildProcess): void {
        const pid = child.pid;
        if (process.platform === 'win32' && pid) {
            const killer = cp.spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore',
            });
            killer.unref();
            return;
        }
        try {
            child.kill();
        } catch {
            // 忽略已退出进程
        }
    }

    private toSnapshot(session: InternalManagedSession): ManagedSessionSnapshot {
        return {
            id: session.id,
            label: session.label,
            mcdkPid: session.mcdkPid,
            platform: session.platform,
            state: session.state,
            exitCode: session.exitCode,
            startedAt: session.startedAt,
            docked: session.docked,
            isDebug: session.isDebug,
            ...(session.debugPort ? { debugPort: session.debugPort } : {}),
            lineCount: session.logs.length,
        };
    }

    private emitSessionsChanged(): void {
        if (!this.disposed) {
            this.stateEmitter.fire(this.getSessions());
        }
    }
}
