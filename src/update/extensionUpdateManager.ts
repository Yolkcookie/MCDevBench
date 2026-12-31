import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { MCDEV_ROOT_SETTING_KEY, getMcdevSetting } from '../config';
import {
    EXTENSION_HIDE_UPDATE_NOTIFICATION_SETTING_KEY,
    EXTENSION_UPDATE_CHECK_INTERVAL_MS,
    SKIPPED_EXTENSION_UPDATE_VERSION_KEY,
    UpdateCheckResult,
    checkLatestGithubRelease,
    downloadGithubReleaseAssetToFile,
    resolveReleaseVsixDownloadUrl,
    shouldNotifyExtensionUpdate,
} from './updateChecker';

let activeExtensionInstallTask: Promise<boolean> | undefined;

/**
 * 从 GitHub Releases 直接流式拉取最新 `.vsix` 安装包并调用 VS Code 内置扩展安装接口自动覆盖安装，
 * 安装完成后弹窗提示用户一键重启（重载）窗口生效。
 */
export async function downloadAndInstallExtensionUpdate(result: UpdateCheckResult): Promise<boolean> {
    if (activeExtensionInstallTask) {
        return activeExtensionInstallTask;
    }
    const task = doDownloadAndInstallExtensionUpdate(result);
    activeExtensionInstallTask = task;
    try {
        return await task;
    } finally {
        if (activeExtensionInstallTask === task) {
            activeExtensionInstallTask = undefined;
        }
    }
}

async function doDownloadAndInstallExtensionUpdate(result: UpdateCheckResult): Promise<boolean> {
    const isZh = vscode.env.language.toLowerCase().startsWith('zh');
    const latestVersion = result.latestVersion || '';
    const downloadUrl = resolveReleaseVsixDownloadUrl(result);
    if (!downloadUrl) {
        void vscode.env.openExternal(vscode.Uri.parse(result.htmlUrl));
        return false;
    }

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcdevbench-update-'));
    const fileName = result.vsixAsset?.name
        ? path.basename(result.vsixAsset.name)
        : `MCDevBench-${latestVersion || 'latest'}.vsix`;
    const tempVsixPath = path.join(tempDir, fileName);
    const abortController = new AbortController();

    try {
        const installed = await vscode.window.withProgress<boolean>(
            {
                location: vscode.ProgressLocation.Notification,
                title: isZh
                    ? `MCDevBench: 正在更新至 v${latestVersion}`
                    : `MCDevBench: Updating to v${latestVersion}`,
                cancellable: true,
            },
            async (progress, token) => {
                token.onCancellationRequested(() => {
                    abortController.abort();
                });

                let reportedPercent = 0;
                progress.report({
                    message: isZh ? '正在连接 GitHub 拉取扩展安装包…' : 'Downloading VSIX package from GitHub…',
                });

                await downloadGithubReleaseAssetToFile({
                    url: downloadUrl,
                    destFilePath: tempVsixPath,
                    expectedSizeBytes: result.vsixAsset?.sizeBytes,
                    signal: abortController.signal,
                    onProgress: info => {
                        const mbDone = (info.downloadedBytes / (1024 * 1024)).toFixed(1);
                        if (info.totalBytes > 0) {
                            const mbTotal = (info.totalBytes / (1024 * 1024)).toFixed(1);
                            const delta = Math.max(0, info.percent - reportedPercent);
                            if (delta > 0) {
                                reportedPercent = info.percent;
                            }
                            progress.report({
                                increment: delta > 0 ? delta * 0.85 : undefined,
                                message: isZh
                                    ? `正在拉取安装包 (${mbDone} / ${mbTotal} MB, ${info.percent}%)…`
                                    : `Downloading (${mbDone} / ${mbTotal} MB, ${info.percent}%)…`,
                            });
                        } else {
                            progress.report({
                                message: isZh
                                    ? `正在拉取安装包 (已下载 ${mbDone} MB)…`
                                    : `Downloading (${mbDone} MB)…`,
                            });
                        }
                    },
                });

                if (token.isCancellationRequested) {
                    return false;
                }

                progress.report({
                    increment: Math.max(0, 85 - reportedPercent * 0.85),
                    message: isZh ? '下载完成，正在自动安装扩展…' : 'Installing extension package…',
                });

                await vscode.commands.executeCommand(
                    'workbench.extensions.installExtension',
                    vscode.Uri.file(tempVsixPath)
                );

                progress.report({
                    increment: 15,
                    message: isZh ? '安装完成' : 'Installation complete',
                });
                return true;
            }
        );

        if (!installed) {
            return false;
        }

        // 安装命令返回后立即清理临时目录，避免点击重启窗口中断后续 finally 清理造成 %TEMP% 残留
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);

        const reloadBtn = isZh ? '重启窗口' : 'Reload Window';
        const picked = await vscode.window.showInformationMessage(
            isZh
                ? `MCDevBench v${latestVersion} 已自动安装完成，重启窗口后即可生效。`
                : `MCDevBench v${latestVersion} has been installed. Reload the window to activate it.`,
            reloadBtn
        );
        if (picked === reloadBtn) {
            await vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
        return true;
    } catch (err) {
        if (abortController.signal.aborted) {
            return false;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        const openBrowserBtn = isZh ? '前往 GitHub 手动下载' : 'Download Manually on GitHub';
        const picked = await vscode.window.showErrorMessage(
            isZh
                ? `自动拉取并安装 MCDevBench v${latestVersion} 失败：${errMsg}`
                : `Failed to download and install MCDevBench v${latestVersion}: ${errMsg}`,
            openBrowserBtn
        );
        if (picked === openBrowserBtn) {
            void vscode.env.openExternal(vscode.Uri.parse(result.htmlUrl));
        }
        return false;
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

/**
 * 管理 MCDevBench 扩展自身的后台自动版本检查（启动时 + 每隔 30 分钟 ETag 条件轮询），
 * 当发现 GitHub Releases 存在新版本时弹出 VS Code 原生通知。
 */
export class ExtensionUpdateManager implements vscode.Disposable {
    private _disposed = false;
    private _pollTimer?: NodeJS.Timeout;
    private _initialTimer?: NodeJS.Timeout;
    private _configSub?: vscode.Disposable;
    private _checkInFlight: Promise<void> | undefined;

    private _cachedEtag?: string;
    private _cachedPayload?: unknown;
    private _notifiedVersionInSession?: string;

    constructor(private readonly _context: vscode.ExtensionContext) {
        this._configSub = vscode.workspace.onDidChangeConfiguration(evt => {
            if (evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY)) {
                this.reconcileScheduleWithSetting();
            }
        });
    }

    public start(): void {
        if (this._disposed) {
            return;
        }
        this.reconcileScheduleWithSetting();
    }

    public isNotificationHidden(): boolean {
        return getMcdevSetting<boolean>(EXTENSION_HIDE_UPDATE_NOTIFICATION_SETTING_KEY, false) === true;
    }

    /**
     * 执行一次后台静默更新检查；仅在发现新版本且未被忽略/通知过时弹出 VS Code 通知。
     */
    public async checkNow(): Promise<void> {
        if (this._disposed || this.isNotificationHidden()) {
            return;
        }
        if (this._checkInFlight) {
            return this._checkInFlight;
        }
        this._checkInFlight = this.doCheckNow().finally(() => {
            this._checkInFlight = undefined;
        });
        return this._checkInFlight;
    }

    public dispose(): void {
        this._disposed = true;
        this.stopTimers();
        this._configSub?.dispose();
        this._configSub = undefined;
    }

    private reconcileScheduleWithSetting(): void {
        if (this._disposed) {
            return;
        }
        if (this.isNotificationHidden()) {
            this.stopTimers();
            return;
        }

        if (!this._pollTimer) {
            this._pollTimer = setInterval(() => {
                void this.checkNow();
            }, EXTENSION_UPDATE_CHECK_INTERVAL_MS);
            this._pollTimer.unref?.();

            // 启动后稍作延迟异步检查，避免与启动初期窗口初始化提示拥挤重叠
            this._initialTimer = setTimeout(() => {
                this._initialTimer = undefined;
                void this.checkNow();
            }, 2500);
            this._initialTimer.unref?.();
        }
    }

    private stopTimers(): void {
        if (this._initialTimer) {
            clearTimeout(this._initialTimer);
            this._initialTimer = undefined;
        }
        if (this._pollTimer) {
            clearInterval(this._pollTimer);
            this._pollTimer = undefined;
        }
    }

    private async doCheckNow(): Promise<void> {
        if (this._disposed || this.isNotificationHidden()) {
            return;
        }

        const result = await checkLatestGithubRelease({
            etag: this._cachedEtag,
            cachedPayload: this._cachedPayload,
            onRawPayload: (payload, etag) => {
                this._cachedPayload = payload;
                this._cachedEtag = etag;
            },
        });

        if (result.etag) {
            this._cachedEtag = result.etag;
        }

        if (this._disposed || this.isNotificationHidden()) {
            return;
        }

        const skippedVersion = this._context.globalState.get<string>(SKIPPED_EXTENSION_UPDATE_VERSION_KEY, '');
        if (
            !shouldNotifyExtensionUpdate({
                result,
                notificationsDisabled: this.isNotificationHidden(),
                notifiedVersionInSession: this._notifiedVersionInSession,
                skippedVersion: skippedVersion || undefined,
            })
        ) {
            return;
        }

        const latestVersion = result.latestVersion!;
        this._notifiedVersionInSession = latestVersion;
        void this.promptUpdateNotification(result, latestVersion);
    }

    private async promptUpdateNotification(result: UpdateCheckResult, latestVersion: string): Promise<void> {
        const isZh = vscode.env.language.toLowerCase().startsWith('zh');
        const autoInstallBtn = isZh ? '拉取并自动安装' : 'Download & Install';
        const downloadBtn = isZh ? '前往 GitHub 下载' : 'Open GitHub Release';
        const ignoreBtn = isZh ? '忽略此版本' : 'Ignore This Version';

        const picked = await vscode.window.showInformationMessage(
            isZh
                ? `发现新版本 MCDevBench v${latestVersion}（当前版本 v${result.currentVersion}）！`
                : `New version MCDevBench v${latestVersion} is available (current: v${result.currentVersion})!`,
            autoInstallBtn,
            downloadBtn,
            ignoreBtn
        );

        if (picked === autoInstallBtn) {
            await downloadAndInstallExtensionUpdate(result);
        } else if (picked === downloadBtn) {
            void vscode.env.openExternal(vscode.Uri.parse(result.htmlUrl));
        } else if (picked === ignoreBtn) {
            await this._context.globalState.update(SKIPPED_EXTENSION_UPDATE_VERSION_KEY, latestVersion);
        }
    }
}
