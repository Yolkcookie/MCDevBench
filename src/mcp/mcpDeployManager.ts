import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveMcDevBenchAppDataRoot } from '../netherlink/streamServer';
import { BuildMcpConfigOptions, buildMcpClientConfigJson } from './mcpDeployCore';

export { BuildMcpConfigOptions, buildMcpClientConfigJson };

export const ASSISTANT_GITHUB_URL = 'https://github.com/GitHub-Zero123/mcdk-assistant';

const BRIDGE_NATIVE_BINARIES = [
    'mcdk_stdio_bridge.exe',
    'mcdk.exe',
    'mcdev-lane-shim.dll',
    'mcdev-tracy-bridge.dll',
    'mcdk-api.dll',
    'gpu_hook.dll',
    'nlk.exe',
] as const;

const BRIDGE_TOP_BINARIES = ['mcdk-python-review.exe'] as const;

export interface McpDeploySnapshot {
    readonly mcpRootDir: string;
    readonly bridgeInstalled: boolean;
    readonly bridgeExePath: string;
    readonly busyTarget: 'bridge' | null;
    readonly configJsonPreview: string;
    readonly lastError?: string;
}

export class McpDeployManager implements vscode.Disposable {
    private readonly stateEmitter = new vscode.EventEmitter<McpDeploySnapshot>();
    public readonly onDidChangeState = this.stateEmitter.event;

    private busyTarget: 'bridge' | null = null;
    private lastError?: string;
    private serverHost = 'localhost';
    private serverPort = 19133;
    private authToken = '';
    private startupSyncTimer?: NodeJS.Timeout;

    constructor(private readonly context: vscode.ExtensionContext) {
        // 若用户此前已部署过跳板 MCP，延迟至 VS Code 首屏渲染完成后在后台静默同步最新二进制，不抢占启动期磁盘 IO
        this.startupSyncTimer = setTimeout(() => {
            this.startupSyncTimer = undefined;
            void this.silentRefreshInstalledBridgeIfPresent();
        }, 3500);
        this.startupSyncTimer.unref?.();
    }

    public dispose(): void {
        if (this.startupSyncTimer) {
            clearTimeout(this.startupSyncTimer);
            this.startupSyncTimer = undefined;
        }
        this.stateEmitter.dispose();
    }

    private get isZh(): boolean {
        return vscode.env.language.toLowerCase().startsWith('zh');
    }

    public getMcpRootDir(): string {
        return path.join(resolveMcDevBenchAppDataRoot(), 'mcp');
    }

    public getBridgeDir(): string {
        return path.join(this.getMcpRootDir(), 'bridge');
    }

    public getBridgeExePath(): string {
        const exe = process.platform === 'win32' ? 'mcdk_stdio_bridge.exe' : 'mcdk_stdio_bridge';
        return path.join(this.getBridgeDir(), exe);
    }

    public setServerEndpointHint(host?: string, port?: number, authToken?: string): void {
        const nextHost = (host || 'localhost').trim() || 'localhost';
        const nextPort = typeof port === 'number' && port > 0 ? port : 19133;
        const nextToken = (authToken || '').trim();
        if (
            nextHost !== this.serverHost ||
            nextPort !== this.serverPort ||
            nextToken !== this.authToken
        ) {
            this.serverHost = nextHost;
            this.serverPort = nextPort;
            this.authToken = nextToken;
            this.emitState();
        }
    }

    public getSnapshot(): McpDeploySnapshot {
        const bridgeExePath = this.getBridgeExePath();
        const bridgeInstalled = fs.existsSync(bridgeExePath);
        return {
            mcpRootDir: this.getMcpRootDir(),
            bridgeInstalled,
            bridgeExePath,
            busyTarget: this.busyTarget,
            configJsonPreview: buildMcpClientConfigJson({
                bridgeInstalled,
                bridgeExePath,
                serverHost: this.serverHost,
                serverPort: this.serverPort,
                authToken: this.authToken,
                forVscodeWorkspace: false,
            }),
            lastError: this.lastError,
        };
    }

    private emitState(): void {
        this.stateEmitter.fire(this.getSnapshot());
    }

    /**
     * 清除上一次部署/卸载产生的错误提示。
     */
    public clearError(): void {
        if (this.lastError !== undefined) {
            this.lastError = undefined;
            this.emitState();
        }
    }

    private getBundledNativeDir(): string {
        return path.join(this.context.extensionPath, 'bin', 'native', 'windows', 'x64');
    }

    private getBundledRootBinDir(): string {
        return path.join(this.context.extensionPath, 'bin');
    }

    private async silentRefreshInstalledBridgeIfPresent(): Promise<void> {
        const bridgeExe = this.getBridgeExePath();
        if (!fs.existsSync(bridgeExe)) {
            return;
        }
        try {
            await this.copyBundledBridgeFiles(true);
        } catch {
            // 若当前正在被 AI 客户端占用锁住，静默跳过
        }
    }

    private async syncSingleBinary(src: string, dst: string, isRequired: boolean, ignoreBusyLock: boolean): Promise<void> {
        if (!fs.existsSync(src)) {
            if (isRequired && !ignoreBusyLock) {
                throw new Error(
                    this.isZh
                        ? `未找到内置跳板组件文件: ${src}`
                        : `Bundled bridge component not found: ${src}`
                );
            }
            return;
        }
        try {
            if (fs.existsSync(dst)) {
                const [sStat, dStat] = await Promise.all([
                    fs.promises.stat(src),
                    fs.promises.stat(dst),
                ]);
                if (sStat.size === dStat.size && Math.abs(sStat.mtimeMs - dStat.mtimeMs) < 1000) {
                    return;
                }
            }
            await fs.promises.copyFile(src, dst);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            const isLockErr = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
            if (ignoreBusyLock && isLockErr) {
                return;
            }
            if (isRequired) {
                if (isLockErr) {
                    throw new Error(
                        this.isZh
                            ? `跳板 MCP 组件 (${path.basename(dst)}) 正在被某个 AI 客户端占用运行，请先关闭使用它的 AI 会话后再同步更新`
                            : `${path.basename(dst)} is currently in use by an AI client. Close the session and retry.`
                    );
                }
                throw new Error(
                    this.isZh
                        ? `同步跳板组件 ${path.basename(dst)} 失败: ${err instanceof Error ? err.message : String(err)}`
                        : `Failed to sync ${path.basename(dst)}: ${err instanceof Error ? err.message : String(err)}`
                );
            }
        }
    }

    private async copyBundledBridgeFiles(ignoreBusyLock = false): Promise<void> {
        const nativeSrcDir = this.getBundledNativeDir();
        const rootBinDir = this.getBundledRootBinDir();
        const bundledBridge = path.join(nativeSrcDir, 'mcdk_stdio_bridge.exe');
        if (!fs.existsSync(bundledBridge)) {
            throw new Error(
                this.isZh
                    ? `未找到内置跳板二进制: ${bundledBridge}`
                    : `Bundled bridge binary not found: ${bundledBridge}`
            );
        }
        const destDir = this.getBridgeDir();
        await fs.promises.mkdir(destDir, { recursive: true });

        for (const name of BRIDGE_NATIVE_BINARIES) {
            await this.syncSingleBinary(
                path.join(nativeSrcDir, name),
                path.join(destDir, name),
                true,
                ignoreBusyLock
            );
        }
        for (const name of BRIDGE_TOP_BINARIES) {
            await this.syncSingleBinary(
                path.join(rootBinDir, name),
                path.join(destDir, name),
                false,
                ignoreBusyLock
            );
        }
    }

    /**
     * 一键安装或同步更新「跳板 MCP」到固定目录 `%LOCALAPPDATA%\MCDevBench\mcp\bridge\`。
     */
    public async installBridge(): Promise<void> {
        if (this.busyTarget) {
            return;
        }
        const wasInstalled = fs.existsSync(this.getBridgeExePath());
        this.busyTarget = 'bridge';
        this.lastError = undefined;
        this.emitState();
        try {
            await this.copyBundledBridgeFiles(false);
            vscode.window.showInformationMessage(
                this.isZh
                    ? wasInstalled
                        ? `跳板 MCP 已同步更新至最新版本：${this.getBridgeExePath()}`
                        : `跳板 MCP 已安装就绪：${this.getBridgeExePath()}`
                    : wasInstalled
                        ? `Jump-Host MCP updated: ${this.getBridgeExePath()}`
                        : `Jump-Host MCP installed: ${this.getBridgeExePath()}`
            );
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(this.lastError);
        } finally {
            this.busyTarget = null;
            this.emitState();
        }
    }

    /**
     * 卸载已部署的「跳板 MCP」（清理 `%LOCALAPPDATA%\MCDevBench\mcp\bridge\`）。
     */
    public async uninstallBridge(): Promise<void> {
        if (this.busyTarget) {
            return;
        }
        const bridgeDir = this.getBridgeDir();
        if (!fs.existsSync(bridgeDir)) {
            this.emitState();
            return;
        }

        const confirmLabel = this.isZh ? '卸载' : 'Uninstall';
        const picked = await vscode.window.showWarningMessage(
            this.isZh
                ? '确定要卸载跳板 MCP 吗？卸载后将移除本地部署目录中的跳板程序（随时可重新一键安装）。'
                : 'Uninstall Jump-Host MCP? This removes the deployed bridge binaries (you can reinstall anytime).',
            { modal: true },
            confirmLabel
        );
        if (picked !== confirmLabel) {
            return;
        }

        this.busyTarget = 'bridge';
        this.lastError = undefined;
        this.emitState();
        try {
            await fs.promises.rm(bridgeDir, { recursive: true, force: false });
            vscode.window.showInformationMessage(
                this.isZh ? '已卸载跳板 MCP' : 'Jump-Host MCP uninstalled.'
            );
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            const busyMsg =
                code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
                    ? this.isZh
                        ? '跳板 MCP 正在被某个 AI 客户端占用运行，请先关闭使用它的 AI 会话后再卸载'
                        : 'Jump-Host MCP is currently in use by an AI client. Close the AI session and retry.'
                    : err instanceof Error
                        ? err.message
                        : String(err);
            this.lastError = busyMsg;
            vscode.window.showErrorMessage(busyMsg);
        } finally {
            this.busyTarget = null;
            this.emitState();
        }
    }

    public async copyConfigToClipboard(): Promise<void> {
        const snap = this.getSnapshot();
        await vscode.env.clipboard.writeText(snap.configJsonPreview);
        vscode.window.showInformationMessage(
            this.isZh
                ? '已复制跳板 MCP 对接配置 JSON 到剪贴板'
                : 'Copied Jump-Host MCP configuration JSON to clipboard.'
        );
    }

    public async openDeployDirectory(): Promise<void> {
        const bridgeDir = this.getBridgeDir();
        const targetDir = fs.existsSync(bridgeDir) ? bridgeDir : this.getMcpRootDir();
        await fs.promises.mkdir(targetDir, { recursive: true });
        await vscode.env.openExternal(vscode.Uri.file(targetDir));
    }

    public async openAssistantGithub(): Promise<void> {
        await vscode.env.openExternal(vscode.Uri.parse(ASSISTANT_GITHUB_URL));
    }
}
