import * as vscode from 'vscode';
import { MCDEV_ROOT_SETTING_KEY, getMcdevSetting } from '../config';
import {
    EXTENSION_HIDE_UPDATE_NOTIFICATION_SETTING_KEY,
    EXTENSION_UPDATE_CHECK_INTERVAL_MS,
    SKIPPED_EXTENSION_UPDATE_VERSION_KEY,
    UpdateCheckResult,
    checkLatestGithubRelease,
    shouldNotifyExtensionUpdate,
} from './updateChecker';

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
        const downloadBtn = isZh ? '前往 GitHub 下载更新' : 'Download on GitHub';
        const ignoreBtn = isZh ? '忽略此版本' : 'Ignore This Version';

        const picked = await vscode.window.showInformationMessage(
            isZh
                ? `发现新版本 MCDevBench v${latestVersion}（当前版本 v${result.currentVersion}）！`
                : `New version MCDevBench v${latestVersion} is available (current: v${result.currentVersion})!`,
            downloadBtn,
            ignoreBtn
        );

        if (picked === downloadBtn) {
            void vscode.env.openExternal(vscode.Uri.parse(result.htmlUrl));
        } else if (picked === ignoreBtn) {
            await this._context.globalState.update(SKIPPED_EXTENSION_UPDATE_VERSION_KEY, latestVersion);
        }
    }
}
