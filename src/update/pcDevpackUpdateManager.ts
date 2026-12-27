import * as path from 'path';
import * as vscode from 'vscode';
import { MCDEV_ROOT_SETTING_KEY, McdevConfigStore, getMcdevSetting } from '../config';
import {
    EMPTY_PC_DEVPACK_UI_STATE,
    EvaluatedModpcChannels,
    NEMC_DEVPACK_CHANNELS_FALLBACK_URL,
    NEMC_DEVPACK_CHANNELS_PRIMARY_URL,
    PC_DEVPACK_CHECK_INTERVAL_MS,
    PC_DEVPACK_HIDE_NOTIFICATION_SETTING_KEY,
    PcDevpackUpdateUiState,
    arePcDevpackUiStatesEqual,
    compareDevpackVersion,
    computePcDevpackUpdateUiState,
    detectHighestLocalPcDevpackVersion,
    evaluateModpcChannelsPayload,
    fetchRemoteModpcChannelsJson,
} from './pcDevpackUpdateChecker';

/**
 * 管理 PC 开发包定时版本检查（启动时 + 每隔 30 分钟；若用户开启“不显示 PC 版本更新通知”则永不检测）。
 */
export class PcDevpackUpdateManager implements vscode.Disposable {
    private readonly _onDidChangeState = new vscode.EventEmitter<PcDevpackUpdateUiState>();
    public readonly onDidChangeState = this._onDidChangeState.event;

    private readonly _onDidChangeInstalledPaths = new vscode.EventEmitter<readonly string[]>();
    public readonly onDidChangeInstalledPaths = this._onDidChangeInstalledPaths.event;

    private _disposed = false;
    private _pollTimer?: NodeJS.Timeout;
    private _initialTimer?: NodeJS.Timeout;
    private _configSub?: vscode.Disposable;
    private _workspaceConfigSub?: vscode.Disposable;
    private _checkInFlight: Promise<void> | undefined;

    private _cachedEtag?: string;
    private _cachedRemote?: EvaluatedModpcChannels;
    private _highestLocalVersion: string | null = null;
    private _lastKnownInstalledPathsKey = '';

    // 仅保存在当前宿主会话内存中（实现“点击 New 图标消失（仅本次）”及关闭绿色消息框后后台轮询不复弹）
    private _badgeClickedForVersion?: string;
    private _bannerDismissedForVersion?: string;
    private _manualRevealForVersion?: string;
    private _manualChecking = false;
    private _manualCheckInFlight: Promise<void> | undefined;
    private _state: PcDevpackUpdateUiState = EMPTY_PC_DEVPACK_UI_STATE;

    constructor(private readonly _configStore?: McdevConfigStore) {
        this._configSub = vscode.workspace.onDidChangeConfiguration(evt => {
            if (evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY)) {
                this.reconcileScheduleWithSetting();
            }
        });
        if (this._configStore) {
            this._workspaceConfigSub = this._configStore.onDidChange(() => {
                if (!this.isNotificationHidden() && this._cachedRemote) {
                    void this.refreshLocalOnly();
                }
            });
        }
    }

    public start(): void {
        if (this._disposed) {
            return;
        }
        this.reconcileScheduleWithSetting();
    }

    public getState(): PcDevpackUpdateUiState {
        return this._state;
    }

    public isNotificationHidden(): boolean {
        return getMcdevSetting<boolean>(PC_DEVPACK_HIDE_NOTIFICATION_SETTING_KEY, false) === true;
    }

    /**
     * 用户点击启动路径下拉框内的红色 New 图标：图标消失（仅本次会话），并在跨端启动栏下方展开绿色可关闭消息框。
     */
    public handleClickNewBadge(): void {
        if (!this._state.hasUpdate || !this._state.latestVersion) {
            return;
        }
        this._badgeClickedForVersion = this._state.latestVersion;
        this._bannerDismissedForVersion = undefined;
        this.recomputeAndEmitState();
    }

    /**
     * 用户点击绿色更新消息框的关闭按钮：记录已关闭状态，防止后续每 30 分钟轮询或折叠重开侧边栏时重新弹出。
     */
    public handleDismissBanner(): void {
        if (!this._state.latestVersion) {
            return;
        }
        this._badgeClickedForVersion = this._state.latestVersion;
        this._bannerDismissedForVersion = this._state.latestVersion;
        this._manualRevealForVersion = undefined;
        this.recomputeAndEmitState();
    }

    /**
     * 仅重新扫描本机已安装的开发包目录（例如用户展开游戏启动路径下拉框时调用，若用户刚通过 MCStudio 更新完毕可即时消掉 New 图标）。
     */
    public async refreshLocalOnly(): Promise<void> {
        if (this._disposed || this.isNotificationHidden()) {
            return;
        }
        try {
            await this.scanLocalVersions();
            this.recomputeAndEmitState();
        } catch {
            // 忽略瞬时磁盘访问异常
        }
    }

    /**
     * 执行一次远端 + 本机 PC 版本对比（不下载任何游戏包体，后台异常静默忽略）。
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

    /**
     * 用户在 PC 游戏路径下拉框主动点击「检查更新」：
     * 不受“不显示更新通知”后台轮询屏蔽开关限制，强制拉取最新远端版本元数据并重扫本地安装目录，向用户给出明确通知反馈。
     */
    public async checkNowManual(): Promise<void> {
        if (this._disposed) {
            return;
        }
        if (this._manualCheckInFlight) {
            return this._manualCheckInFlight;
        }
        this._manualCheckInFlight = this.doCheckNowManual().finally(() => {
            this._manualCheckInFlight = undefined;
        });
        return this._manualCheckInFlight;
    }

    public dispose(): void {
        this._disposed = true;
        this.stopTimer();
        this._configSub?.dispose();
        this._configSub = undefined;
        this._workspaceConfigSub?.dispose();
        this._workspaceConfigSub = undefined;
        this._onDidChangeState.dispose();
        this._onDidChangeInstalledPaths.dispose();
    }

    private reconcileScheduleWithSetting(): void {
        if (this._disposed) {
            return;
        }
        if (this.isNotificationHidden()) {
            // 开启“不显示更新通知”后：停止定时器并永不检测 PC 更新
            this.stopTimer();
            this.recomputeAndEmitState();
            return;
        }

        if (!this._pollTimer) {
            this._pollTimer = setInterval(() => {
                void this.checkNow();
            }, PC_DEVPACK_CHECK_INTERVAL_MS);
            this._pollTimer.unref?.();

            // 延迟首次后台检查，避开 VS Code 窗口首屏启动与代码服务初始化高峰
            this._initialTimer = setTimeout(() => {
                this._initialTimer = undefined;
                void this.checkNow();
            }, 5500);
            this._initialTimer.unref?.();
        }
    }

    private stopTimer(): void {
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

        let remoteRes = await fetchRemoteModpcChannelsJson({
            url: NEMC_DEVPACK_CHANNELS_PRIMARY_URL,
            etag: this._cachedEtag,
        });

        // 主源（raw.githubusercontent.com）网络不通时静默尝试备用 CDN 源
        if (remoteRes.status === 'error') {
            const fallbackRes = await fetchRemoteModpcChannelsJson({
                url: NEMC_DEVPACK_CHANNELS_FALLBACK_URL,
            });
            if (fallbackRes.status === 'ok') {
                remoteRes = fallbackRes;
            }
        }

        if (this._disposed || this.isNotificationHidden()) {
            return;
        }

        if (remoteRes.status === 'ok' && remoteRes.payload) {
            const evaluated = evaluateModpcChannelsPayload(remoteRes.payload);
            if (evaluated.latestVersion) {
                this._cachedRemote = evaluated;
                if (remoteRes.etag) {
                    this._cachedEtag = remoteRes.etag;
                }
            }
        } else if (remoteRes.status === 'not_modified' && remoteRes.etag) {
            this._cachedEtag = remoteRes.etag;
        }

        await this.scanLocalVersions();
        this.recomputeAndEmitState();
    }

    private async doCheckNowManual(): Promise<void> {
        if (this._disposed) {
            return;
        }
        const isZh = vscode.env.language.toLowerCase().startsWith('zh');
        this._manualChecking = true;
        this.recomputeAndEmitState();

        try {
            let remoteRes = await fetchRemoteModpcChannelsJson({
                url: NEMC_DEVPACK_CHANNELS_PRIMARY_URL,
            });
            if (remoteRes.status === 'error') {
                const fallbackRes = await fetchRemoteModpcChannelsJson({
                    url: NEMC_DEVPACK_CHANNELS_FALLBACK_URL,
                });
                if (fallbackRes.status === 'ok') {
                    remoteRes = fallbackRes;
                }
            }

            if (this._disposed) {
                return;
            }

            if (remoteRes.status === 'ok' && remoteRes.payload) {
                const evaluated = evaluateModpcChannelsPayload(remoteRes.payload);
                if (evaluated.latestVersion) {
                    this._cachedRemote = evaluated;
                    if (remoteRes.etag) {
                        this._cachedEtag = remoteRes.etag;
                    }
                }
            }

            await this.scanLocalVersions();

            if (remoteRes.status === 'error' && !this._cachedRemote?.latestVersion) {
                const errDetail = remoteRes.errorMessage || (isZh ? '网络请求异常' : 'Network error');
                void vscode.window.showWarningMessage(
                    isZh
                        ? `检查 PC 游戏更新失败：${errDetail}`
                        : `Failed to check PC game updates: ${errDetail}`
                );
                return;
            }

            const latestVer = this._cachedRemote?.latestVersion ?? null;
            const localVer = this._highestLocalVersion;

            if (!latestVer) {
                void vscode.window.showWarningMessage(
                    isZh
                        ? '检查 PC 游戏更新失败：未获取到有效的远端版本信息。'
                        : 'Failed to check PC game updates: no valid remote version metadata found.'
                );
                return;
            }

            if (!localVer) {
                void vscode.window.showInformationMessage(
                    isZh
                        ? `未检测到本地已安装的 PC 游戏，当前最新版本为 ${latestVer}（可前往 MCStudio 下载）。`
                        : `No local PC game installation detected. Latest available version: ${latestVer} (download via MCStudio).`
                );
                return;
            }

            const cmp = compareDevpackVersion(localVer, latestVer);
            if (cmp !== null && cmp < 0) {
                this._badgeClickedForVersion = latestVer;
                this._bannerDismissedForVersion = undefined;
                this._manualRevealForVersion = latestVer;
                void vscode.window.showInformationMessage(
                    isZh
                        ? `检测到 PC 版本更新：${latestVer}（当前本地最高版本：${localVer}），可前往 MCStudio 更新。`
                        : `PC version update available: ${latestVer} (current local: ${localVer}). Update via MCStudio.`
                );
            } else {
                void vscode.window.showInformationMessage(
                    isZh
                        ? `当前 PC 游戏已是最新版本（${localVer}）。`
                        : `PC game is already up to date (${localVer}).`
                );
            }
        } finally {
            this._manualChecking = false;
            this.recomputeAndEmitState();
        }
    }

    private async collectWorkspaceCustomExePaths(): Promise<string[]> {
        const customPaths: string[] = [];
        if (!this._configStore) {
            return customPaths;
        }
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            try {
                const snap = await this._configStore.getSnapshot(folder.uri.fsPath);
                const rawPath = snap.config.game_executable_path;
                if (typeof rawPath === 'string' && rawPath.trim()) {
                    const resolved = path.isAbsolute(rawPath.trim())
                        ? rawPath.trim()
                        : path.join(folder.uri.fsPath, rawPath.trim());
                    customPaths.push(resolved);
                }
            } catch {
                // ignore
            }
        }
        return customPaths;
    }

    private async scanLocalVersions(): Promise<void> {
        const customExecutablePaths = await this.collectWorkspaceCustomExePaths();
        const result = await detectHighestLocalPcDevpackVersion({
            customExecutablePaths,
            md5ToVersion: this._cachedRemote?.md5ToVersion,
        });
        this._highestLocalVersion = result.highestVersion;

        const paths = result.installations.map(item => item.executablePath).map(p => p.replace(/\\/g, '/'));
        const pathsKey = paths.map(p => (process.platform === 'win32' ? p.toLowerCase() : p)).join('\n');
        if (this._lastKnownInstalledPathsKey && pathsKey !== this._lastKnownInstalledPathsKey) {
            this._onDidChangeInstalledPaths.fire(paths);
        }
        this._lastKnownInstalledPathsKey = pathsKey;
    }

    private recomputeAndEmitState(): void {
        const next = computePcDevpackUpdateUiState({
            notificationsDisabled: this.isNotificationHidden(),
            latestRemoteVersion: this._cachedRemote?.latestVersion ?? null,
            highestLocalVersion: this._highestLocalVersion,
            badgeClickedForVersion: this._badgeClickedForVersion,
            bannerDismissedForVersion: this._bannerDismissedForVersion,
            manualRevealForVersion: this._manualRevealForVersion,
            checking: this._manualChecking,
        });

        // 若用户已完成更新（本地最高版本已 >= 远端最高版本），自动清空本次点击缓存
        if (!next.hasUpdate && !this.isNotificationHidden() && this._cachedRemote?.latestVersion && this._highestLocalVersion) {
            const cmp = compareDevpackVersion(this._highestLocalVersion, this._cachedRemote.latestVersion);
            if (cmp !== null && cmp >= 0) {
                this._badgeClickedForVersion = undefined;
                this._bannerDismissedForVersion = undefined;
                this._manualRevealForVersion = undefined;
            }
        }

        if (!arePcDevpackUiStatesEqual(this._state, next)) {
            this._state = next;
            this._onDidChangeState.fire(next);
        }
    }
}
