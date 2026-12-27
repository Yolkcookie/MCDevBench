import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { McdevConfigStore } from '../config';
import { HostBridgeRpcError, HostBridgeServer } from './server';
import {
    DisposableLike,
    HostBridgeSnapshot,
    PreparedHostBridgeLaunch
} from './types';

const INSTANCE_ID_KEY = 'hostBridge.instanceId';
const PORT_KEY = 'hostBridge.port';
const LEGACY_SECRET_CLEANED_KEY = 'hostBridge.legacySecretCleaned';
const CREDENTIALS_KEY_PREFIX = 'mcdev-tools.hostBridge.credentials';
const PRUNE_INTERVAL_MS = 10 * 60 * 1_000;

export class HostBridgeManager implements vscode.Disposable {
    private readonly server: HostBridgeServer;
    private readonly terminalRegistrations = new Map<vscode.Terminal, string>();
    private readonly terminalSubscription: vscode.Disposable;
    private readonly pruneTimer: NodeJS.Timeout;
    private disposePromise?: Promise<void>;
    private disposed = false;

    private constructor(
        context: vscode.ExtensionContext,
        private readonly configStore: McdevConfigStore,
        instanceId: string
    ) {
        const packageJson = context.extension.packageJSON as { name?: string; version?: string };
        this.server = new HostBridgeServer({
            name: packageJson.name ?? 'mcdev-tools',
            version: packageJson.version ?? '0.0.0',
            instanceId
        });
        this.terminalSubscription = vscode.window.onDidCloseTerminal(terminal => {
            const registrationId = this.terminalRegistrations.get(terminal);
            if (!registrationId) {
                return;
            }
            this.terminalRegistrations.delete(terminal);
            this.server.releaseRegistration(registrationId);
        });

        this.pruneTimer = setInterval(() => this.server.pruneRegistrations(), PRUNE_INTERVAL_MS);
        this.pruneTimer.unref?.();
    }

    /**
     * 同步创建 HostBridgeManager，避免在扩展 activate() 关键路径上阻塞等待系统密钥环（Windows DPAPI）IPC。
     */
    public static createSync(
        context: vscode.ExtensionContext,
        configStore: McdevConfigStore
    ): HostBridgeManager {
        let instanceId = context.workspaceState.get<string>(INSTANCE_ID_KEY);
        if (!instanceId) {
            instanceId = crypto.randomUUID();
            void context.workspaceState.update(INSTANCE_ID_KEY, instanceId);
        }
        if (context.workspaceState.get(PORT_KEY) !== undefined) {
            void context.workspaceState.update(PORT_KEY, undefined);
        }
        if (!context.workspaceState.get<boolean>(LEGACY_SECRET_CLEANED_KEY, false)) {
            const targetId = instanceId;
            setTimeout(() => {
                void context.secrets
                    .delete(`${CREDENTIALS_KEY_PREFIX}.${targetId}`)
                    .then(
                        () => context.workspaceState.update(LEGACY_SECRET_CLEANED_KEY, true),
                        () => undefined
                    );
            }, 2500).unref?.();
        }
        return new HostBridgeManager(context, configStore, instanceId);
    }

    public static async create(
        context: vscode.ExtensionContext,
        configStore: McdevConfigStore
    ): Promise<HostBridgeManager> {
        return HostBridgeManager.createSync(context, configStore);
    }

    public onDidChange(listener: (snapshot: HostBridgeSnapshot) => void): DisposableLike {
        return this.server.onDidChange(listener);
    }

    public getSnapshot(): HostBridgeSnapshot {
        return this.server.getSnapshot();
    }

    public async prepareLaunch(
        workspacePath: string,
        options?: { forceEnable?: boolean }
    ): Promise<PreparedHostBridgeLaunch | undefined> {
        this.assertNotDisposed();
        if (!options?.forceEnable && !await this.configStore.isGameDebuggerEnabled(workspacePath)) {
            return undefined;
        }
        if (!this.server.isListening) {
            // Port 0 delegates collision-free ephemeral port selection to the OS.
            await this.server.start(0);
        }
        return this.server.registerLaunch(workspacePath);
    }

    public trackTerminal(registrationId: string, terminal: vscode.Terminal): void {
        this.assertNotDisposed();
        this.terminalRegistrations.set(terminal, registrationId);
    }

    public trackProcess(
        registrationId: string,
        child: { once(event: 'close', listener: () => void): unknown }
    ): void {
        this.assertNotDisposed();
        child.once('close', () => {
            if (!this.disposed) {
                this.server.releaseRegistration(registrationId);
            }
        });
    }

    public releaseLaunch(registrationId: string): void {
        this.server.releaseRegistration(registrationId);
    }

    public async executeCode(sessionId: string, code: string, isClient: boolean): Promise<unknown> {
        if (!code.trim()) {
            throw new HostBridgeRpcError(-32602, 'Code cannot be empty', { code: 'INVALID_PARAMS' });
        }
        if (Buffer.byteLength(code, 'utf8') > 1024 * 1024) {
            throw new HostBridgeRpcError(-32602, 'Code exceeds the 1 MiB editor limit', { code: 'INVALID_PARAMS' });
        }
        return this.server.request(sessionId, 'game/code/execute', { code, isClient }, 15_000);
    }

    /**
     * 对运行中的本地电脑游戏实例触发手动热重载（支持指定 mcdkPid 或针对全部已进入世界的实例）
     */
    public async triggerHotReload(
        kind: 'scripts' | 'world' | 'addons' | 'shaders',
        targetMcdkPid?: number
    ): Promise<number> {
        this.assertNotDisposed();
        const snapshot = this.server.getSnapshot();
        const readySessions = snapshot.sessions.filter(s => {
            if (!s.connected || !s.gameIpcConnected) {
                return false;
            }
            if (typeof targetMcdkPid === 'number' && targetMcdkPid > 0) {
                return s.mcdkPid === targetMcdkPid;
            }
            return true;
        });

        if (readySessions.length === 0) {
            return 0;
        }

        await Promise.all(
            readySessions.map(async session => {
                if (kind === 'world' || kind === 'addons') {
                    await this.server.request(
                        session.id,
                        'game/reload',
                        { addons: kind === 'addons' },
                        15_000
                    );
                } else if (kind === 'scripts') {
                    await this.executeCode(
                        session.id,
                        'from DEBUG_ENV_SCRIPT.Game import RELOAD_MOD\nRELOAD_MOD()',
                        true
                    );
                } else if (kind === 'shaders') {
                    await this.executeCode(
                        session.id,
                        'from DEBUG_ENV_SCRIPT.Game import RELOAD_SHADERS\nRELOAD_SHADERS()',
                        true
                    );
                }
            })
        );
        return readySessions.length;
    }

    public async refreshSessions(): Promise<void> {
        // Explicit UI refresh only. Session readiness otherwise comes from stateChanged notifications.
        await this.server.refreshSessions();
    }

    public dispose(): void {
        void this.disposeAsync();
    }

    public disposeAsync(): Promise<void> {
        if (!this.disposePromise) {
            this.disposePromise = this.performDispose();
        }
        return this.disposePromise;
    }

    private async performDispose(): Promise<void> {
        this.disposed = true;
        clearInterval(this.pruneTimer);
        this.terminalSubscription.dispose();
        this.terminalRegistrations.clear();
        await this.server.dispose();
    }

    private assertNotDisposed(): void {
        if (this.disposed) {
            throw new Error('Host Bridge manager has been disposed');
        }
    }
}
