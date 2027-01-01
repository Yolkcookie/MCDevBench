import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import { compareSemver, getCurrentExtensionVersion } from '../config/versionFingerprint';

export type UpdateSourcePlatform = 'github' | 'gitee';

export const MCDEVBENCH_REPO_OWNER = 'Yolkcookie';
export const MCDEVBENCH_REPO_NAME = 'MCDevBench';
export const MCDEVBENCH_GITHUB_URL = `https://github.com/${MCDEVBENCH_REPO_OWNER}/${MCDEVBENCH_REPO_NAME}`;
export const MCDEVBENCH_RELEASES_URL = `${MCDEVBENCH_GITHUB_URL}/releases`;
export const MCDEVBENCH_LATEST_RELEASE_API = `https://api.github.com/repos/${MCDEVBENCH_REPO_OWNER}/${MCDEVBENCH_REPO_NAME}/releases/latest`;

export const MCDEVBENCH_GITEE_OWNER = 'Yolkcookie';
export const MCDEVBENCH_GITEE_REPO_NAME = 'mcdev-bench';
export const MCDEVBENCH_GITEE_URL = `https://gitee.com/${MCDEVBENCH_GITEE_OWNER}/${MCDEVBENCH_GITEE_REPO_NAME}`;
export const MCDEVBENCH_GITEE_RELEASES_URL = `${MCDEVBENCH_GITEE_URL}/releases`;
export const MCDEVBENCH_GITEE_LATEST_RELEASE_API = `https://gitee.com/api/v5/repos/${MCDEVBENCH_GITEE_OWNER}/${MCDEVBENCH_GITEE_REPO_NAME}/releases/latest`;

/** 默认并发检查更新的仓库平台列表 */
export const DEFAULT_UPDATE_SOURCES: readonly UpdateSourcePlatform[] = ['github', 'gitee'];

/** 任意平台率先返回确定结果后，等待另一平台合并最高版本与备选下载源的宽限时间（毫秒） */
export const DUAL_SOURCE_GRACE_WINDOW_MS = 1500;

/** 全局设置键：开启后不自动检测 MCDevBench 扩展更新 */
export const EXTENSION_HIDE_UPDATE_NOTIFICATION_SETTING_KEY = 'update.hideExtensionUpdateNotification';

/** globalState 持久化键：用户主动选择忽略的扩展版本号 */
export const SKIPPED_EXTENSION_UPDATE_VERSION_KEY = 'mcdevbench.skippedExtensionUpdateVersion';

/** 后台自动检测扩展更新的轮询间隔（30 分钟，配合 ETag 304 零配额消耗） */
export const EXTENSION_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export function getUpdateSourceDisplayName(source?: UpdateSourcePlatform): string {
    return source === 'gitee' ? 'Gitee' : 'GitHub';
}

export function getPlatformRepoUrl(source: UpdateSourcePlatform): string {
    return source === 'gitee' ? MCDEVBENCH_GITEE_URL : MCDEVBENCH_GITHUB_URL;
}

export function getPlatformReleasesUrl(source: UpdateSourcePlatform): string {
    return source === 'gitee' ? MCDEVBENCH_GITEE_RELEASES_URL : MCDEVBENCH_RELEASES_URL;
}

export function getPlatformLatestReleaseApiUrl(source: UpdateSourcePlatform): string {
    return source === 'gitee' ? MCDEVBENCH_GITEE_LATEST_RELEASE_API : MCDEVBENCH_LATEST_RELEASE_API;
}

export interface GithubReleaseAssetInfo {
    readonly name: string;
    readonly downloadUrl: string;
    readonly sizeBytes: number;
}

export interface ReleaseSourceCandidate {
    readonly source: UpdateSourcePlatform;
    readonly sourceLabel: string;
    readonly latestVersion?: string;
    readonly htmlUrl: string;
    readonly vsixAsset?: GithubReleaseAssetInfo;
    readonly apkAsset?: GithubReleaseAssetInfo;
}

export interface UpdateCheckResult {
    readonly status: 'up_to_date' | 'update_available' | 'no_release_published' | 'error';
    readonly currentVersion: string;
    readonly latestVersion?: string;
    readonly releaseTitle?: string;
    readonly releaseNotes?: string;
    readonly htmlUrl: string;
    readonly publishedAt?: string;
    readonly vsixAsset?: GithubReleaseAssetInfo;
    readonly apkAsset?: GithubReleaseAssetInfo;
    readonly errorMessage?: string;
    readonly etag?: string;
    readonly notModified?: boolean;
    /** 命中结果所属仓库平台（github 或 gitee） */
    readonly source?: UpdateSourcePlatform;
    /** 同版本可用的其他平台候选（用于主源下载失败时自动容灾回退） */
    readonly alternateSources?: readonly ReleaseSourceCandidate[];
    /** 双平台各自的原始检测结果明细 */
    readonly sourceResults?: Partial<Record<UpdateSourcePlatform, UpdateCheckResult>>;
}

/**
 * 判断后台自动检测结果是否应当弹出 VS Code 更新通知：
 * - 仅在发现新版本（update_available）时通知，网络错误或已是最新均静默；
 * - 用户开启“不显示扩展更新通知”时不通知；
 * - 本次会话已通知过相同（或更高）版本时不重复打扰；
 * - 用户曾点击“忽略此版本”且远端版本未超过已忽略版本时不通知。
 */
export function shouldNotifyExtensionUpdate(params: {
    readonly result: UpdateCheckResult;
    readonly notificationsDisabled?: boolean;
    readonly notifiedVersionInSession?: string;
    readonly skippedVersion?: string;
}): boolean {
    const { result, notificationsDisabled, notifiedVersionInSession, skippedVersion } = params;
    if (notificationsDisabled) {
        return false;
    }
    if (result.status !== 'update_available' || !result.latestVersion) {
        return false;
    }
    if (notifiedVersionInSession) {
        const cmpSession = compareSemver(result.latestVersion, notifiedVersionInSession);
        if (cmpSession === null || cmpSession <= 0) {
            return false;
        }
    }
    if (skippedVersion) {
        const cmpSkipped = compareSemver(result.latestVersion, skippedVersion);
        if (cmpSkipped !== null && cmpSkipped <= 0) {
            return false;
        }
    }
    return true;
}

/**
 * 将 Release 的 tag_name（如 "v0.3.1"、"release-0.3.1"）规范化为纯 SemVer 字符串。
 */
export function normalizeReleaseTagToSemver(tagName: unknown): string | null {
    if (typeof tagName !== 'string') {
        return null;
    }
    const trimmed = tagName.trim().replace(/^(?:v|release[-_]?)/i, '');
    const match = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(trimmed);
    return match ? match[1] : null;
}

function buildFallbackReleaseHtmlUrl(source: UpdateSourcePlatform, rawTagName: unknown): string {
    if (typeof rawTagName === 'string' && rawTagName.trim()) {
        return `${getPlatformRepoUrl(source)}/releases/tag/${encodeURIComponent(rawTagName.trim())}`;
    }
    return getPlatformReleasesUrl(source);
}

/**
 * 解析 GitHub / Gitee `/releases/latest` 返回的 JSON 负载并与本地版本比对。
 * 兼容 Gitee OpenAPI v5 不返回根节点 `html_url`、`published_at` 及附件 `size` 字段的结构差异。
 */
export function evaluateReleasePayload(
    payload: unknown,
    currentVersion = getCurrentExtensionVersion(),
    source: UpdateSourcePlatform = 'github'
): UpdateCheckResult {
    const defaultReleasesUrl = getPlatformReleasesUrl(source);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return {
            status: 'error',
            currentVersion,
            htmlUrl: defaultReleasesUrl,
            errorMessage: '无效的版本响应数据',
            source,
        };
    }

    const record = payload as Record<string, unknown>;
    const htmlUrl =
        typeof record.html_url === 'string' && record.html_url.startsWith('https://')
            ? record.html_url
            : buildFallbackReleaseHtmlUrl(source, record.tag_name);
    const latestVersion = normalizeReleaseTagToSemver(record.tag_name) ?? normalizeReleaseTagToSemver(record.name);
    if (!latestVersion) {
        return {
            status: 'no_release_published',
            currentVersion,
            htmlUrl,
            source,
        };
    }

    const assetsRaw = Array.isArray(record.assets) ? record.assets : [];
    let vsixAsset: GithubReleaseAssetInfo | undefined;
    let apkAsset: GithubReleaseAssetInfo | undefined;
    for (const item of assetsRaw) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const a = item as Record<string, unknown>;
        const name = typeof a.name === 'string' ? a.name : '';
        const downloadUrl = typeof a.browser_download_url === 'string' ? a.browser_download_url : '';
        const sizeBytes = typeof a.size === 'number' && Number.isFinite(a.size) && a.size > 0 ? a.size : 0;
        if (!name || !downloadUrl.startsWith('https://')) {
            continue;
        }
        const lower = name.toLowerCase();
        if (!vsixAsset && lower.endsWith('.vsix')) {
            vsixAsset = { name, downloadUrl, sizeBytes };
        } else if (!apkAsset && lower.endsWith('.apk')) {
            apkAsset = { name, downloadUrl, sizeBytes };
        }
    }

    const cmp = compareSemver(currentVersion, latestVersion);
    const hasUpdate = cmp !== null && cmp < 0;
    const publishedAt =
        typeof record.published_at === 'string' && record.published_at.trim()
            ? record.published_at
            : typeof record.created_at === 'string' && record.created_at.trim()
              ? record.created_at
              : undefined;

    return {
        status: hasUpdate ? 'update_available' : 'up_to_date',
        currentVersion,
        latestVersion,
        releaseTitle: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : `v${latestVersion}`,
        releaseNotes: typeof record.body === 'string' ? record.body.trim() : '',
        htmlUrl,
        publishedAt,
        vsixAsset,
        apkAsset,
        source,
    };
}

/**
 * 解析 GitHub Releases `/releases/latest` 返回的 JSON 负载并与本地版本比对。
 */
export function evaluateGithubReleasePayload(
    payload: unknown,
    currentVersion = getCurrentExtensionVersion()
): UpdateCheckResult {
    return evaluateReleasePayload(payload, currentVersion, 'github');
}

/**
 * 解析 Gitee OpenAPI v5 `/releases/latest` 返回的 JSON 负载并与本地版本比对。
 */
export function evaluateGiteeReleasePayload(
    payload: unknown,
    currentVersion = getCurrentExtensionVersion()
): UpdateCheckResult {
    return evaluateReleasePayload(payload, currentVersion, 'gitee');
}

export interface SinglePlatformCheckOptions {
    readonly currentVersion?: string;
    readonly apiUrl?: string;
    readonly timeoutMs?: number;
    readonly redirectsLeft?: number;
    readonly etag?: string;
    readonly cachedPayload?: unknown;
    readonly signal?: AbortSignal;
    readonly onRawPayload?: (payload: unknown, etag?: string) => void;
}

function checkReleaseFromPlatform(
    source: UpdateSourcePlatform,
    options: SinglePlatformCheckOptions = {}
): Promise<UpdateCheckResult> {
    const currentVersion = options.currentVersion ?? getCurrentExtensionVersion();
    const apiUrl = options.apiUrl ?? getPlatformLatestReleaseApiUrl(source);
    const defaultReleasesUrl = getPlatformReleasesUrl(source);
    const sourceLabel = getUpdateSourceDisplayName(source);
    const timeoutMs = options.timeoutMs ?? 8500;
    const redirectsLeft = options.redirectsLeft ?? 5;

    return new Promise(resolve => {
        let settled = false;
        const finish = (result: UpdateCheckResult) => {
            if (!settled) {
                settled = true;
                resolve(result);
            }
        };

        if (options.signal?.aborted) {
            finish({
                status: 'error',
                currentVersion,
                htmlUrl: defaultReleasesUrl,
                errorMessage: `已中止 ${sourceLabel} 检查`,
                source,
            });
            return;
        }

        try {
            const headers: Record<string, string> = {
                'User-Agent': `MCDevBench/${currentVersion}`,
                Accept: source === 'github' ? 'application/vnd.github+json' : 'application/json',
            };
            if (options.etag && options.cachedPayload !== undefined) {
                headers['If-None-Match'] = options.etag;
            }

            const transport = apiUrl.startsWith('http://') ? http : https;
            const req = transport.get(
                apiUrl,
                {
                    headers,
                    timeout: timeoutMs,
                },
                res => {
                    const code = res.statusCode ?? 0;
                    const responseEtag =
                        typeof res.headers.etag === 'string' && res.headers.etag.trim()
                            ? res.headers.etag.trim()
                            : undefined;

                    if (
                        (code === 301 || code === 302 || code === 303 || code === 307 || code === 308) &&
                        typeof res.headers.location === 'string' &&
                        res.headers.location.trim()
                    ) {
                        res.resume();
                        if (redirectsLeft <= 0) {
                            finish({
                                status: 'error',
                                currentVersion,
                                htmlUrl: defaultReleasesUrl,
                                errorMessage: `${sourceLabel} API 重定向次数过多`,
                                source,
                            });
                            return;
                        }
                        const nextUrl = new URL(res.headers.location, apiUrl).href;
                        void checkReleaseFromPlatform(source, {
                            ...options,
                            currentVersion,
                            apiUrl: nextUrl,
                            timeoutMs,
                            redirectsLeft: redirectsLeft - 1,
                        }).then(finish);
                        return;
                    }
                    if (code === 304 && options.cachedPayload !== undefined) {
                        res.resume();
                        const evaluated = evaluateReleasePayload(options.cachedPayload, currentVersion, source);
                        finish({
                            ...evaluated,
                            etag: responseEtag ?? options.etag,
                            notModified: true,
                        });
                        return;
                    }
                    if (code === 404) {
                        res.resume();
                        finish({
                            status: 'no_release_published',
                            currentVersion,
                            htmlUrl: defaultReleasesUrl,
                            source,
                        });
                        return;
                    }
                    if (code < 200 || code >= 300) {
                        res.resume();
                        finish({
                            status: 'error',
                            currentVersion,
                            htmlUrl: defaultReleasesUrl,
                            errorMessage: `${sourceLabel} API 返回 HTTP ${code}`,
                            source,
                        });
                        return;
                    }

                    const chunks: Buffer[] = [];
                    let totalLen = 0;
                    res.on('data', (chunk: Buffer) => {
                        totalLen += chunk.length;
                        if (totalLen <= 512 * 1024) {
                            chunks.push(chunk);
                        }
                    });
                    res.on('end', () => {
                        try {
                            const text = Buffer.concat(chunks).toString('utf8');
                            const parsed = JSON.parse(text) as unknown;
                            options.onRawPayload?.(parsed, responseEtag);
                            const evaluated = evaluateReleasePayload(parsed, currentVersion, source);
                            finish({
                                ...evaluated,
                                etag: responseEtag,
                            });
                        } catch (err) {
                            finish({
                                status: 'error',
                                currentVersion,
                                htmlUrl: defaultReleasesUrl,
                                errorMessage: err instanceof Error ? err.message : `解析 ${sourceLabel} 响应 JSON 失败`,
                                source,
                            });
                        }
                    });
                    res.on('error', err => {
                        finish({
                            status: 'error',
                            currentVersion,
                            htmlUrl: defaultReleasesUrl,
                            errorMessage: err.message,
                            source,
                        });
                    });
                }
            );

            const onAbort = () => {
                req.destroy(new Error(`已中止 ${sourceLabel} 检查`));
            };
            options.signal?.addEventListener('abort', onAbort, { once: true });

            req.on('timeout', () => {
                req.destroy(new Error(`连接 ${sourceLabel} 超时`));
            });
            req.on('error', err => {
                options.signal?.removeEventListener('abort', onAbort);
                finish({
                    status: 'error',
                    currentVersion,
                    htmlUrl: defaultReleasesUrl,
                    errorMessage: err.message,
                    source,
                });
            });
            req.on('close', () => {
                options.signal?.removeEventListener('abort', onAbort);
            });
        } catch (err) {
            finish({
                status: 'error',
                currentVersion,
                htmlUrl: defaultReleasesUrl,
                errorMessage: err instanceof Error ? err.message : String(err),
                source,
            });
        }
    });
}

/**
 * 在线请求 GitHub Releases API 检查是否存在新版本。
 * 支持传入 `etag` 与 `cachedPayload` 发起 `If-None-Match` 条件请求，命中 HTTP 304 时复用缓存负载重新评估。
 */
export function checkLatestGithubRelease(options: SinglePlatformCheckOptions = {}): Promise<UpdateCheckResult> {
    return checkReleaseFromPlatform('github', options);
}

/**
 * 在线请求 Gitee Releases API 检查是否存在新版本。
 * 支持传入 `etag` 与 `cachedPayload` 发起 `If-None-Match` 条件请求，命中 HTTP 304 时复用缓存负载重新评估。
 */
export function checkLatestGiteeRelease(options: SinglePlatformCheckOptions = {}): Promise<UpdateCheckResult> {
    return checkReleaseFromPlatform('gitee', options);
}

export interface PlatformCheckOutcome {
    readonly source: UpdateSourcePlatform;
    readonly result: UpdateCheckResult;
    readonly arrivalOrder: number;
}

/**
 * 合并多个仓库平台（GitHub / Gitee）的检测结果并择优：
 * 1. `update_available` > `up_to_date` > `no_release_published` / `error`；
 * 2. 多个平台均发现新版本时，优先选择语义化版本更高者；同版本优先含 `.vsix` 附件且响应更快者，并将另一平台收入 `alternateSources` 供自动容灾回退；
 * 3. 若未获取到任何有效版本，全部为 `no_release_published` 返回无发布，若存在网络/接口错误则返回合并诊断摘要避免掩盖故障。
 */
export function mergePlatformUpdateCheckResults(
    outcomes: readonly PlatformCheckOutcome[],
    currentVersion = getCurrentExtensionVersion()
): UpdateCheckResult {
    if (outcomes.length === 0) {
        return {
            status: 'error',
            currentVersion,
            htmlUrl: MCDEVBENCH_RELEASES_URL,
            errorMessage: '未配置可用的更新检查源',
        };
    }

    const sourceResults: Partial<Record<UpdateSourcePlatform, UpdateCheckResult>> = {};
    for (const item of outcomes) {
        sourceResults[item.source] = item.result;
    }

    const updates = outcomes.filter(item => item.result.status === 'update_available' && item.result.latestVersion);
    if (updates.length > 0) {
        const sorted = [...updates].sort((a, b) => {
            const cmpVer = compareSemver(a.result.latestVersion!, b.result.latestVersion!);
            if (cmpVer !== null && cmpVer !== 0) {
                return cmpVer > 0 ? -1 : 1;
            }
            const aHasVsix = a.result.vsixAsset ? 1 : 0;
            const bHasVsix = b.result.vsixAsset ? 1 : 0;
            if (aHasVsix !== bHasVsix) {
                return bHasVsix - aHasVsix;
            }
            return a.arrivalOrder - b.arrivalOrder;
        });

        const winner = sorted[0];
        const alternateSources: ReleaseSourceCandidate[] = sorted
            .slice(1)
            .filter(
                cand =>
                    cand.source !== winner.source &&
                    cand.result.latestVersion &&
                    winner.result.latestVersion &&
                    compareSemver(cand.result.latestVersion, winner.result.latestVersion) === 0
            )
            .map(cand => ({
                source: cand.source,
                sourceLabel: getUpdateSourceDisplayName(cand.source),
                latestVersion: cand.result.latestVersion,
                htmlUrl: cand.result.htmlUrl,
                vsixAsset: cand.result.vsixAsset,
                apkAsset: cand.result.apkAsset,
            }));

        return {
            ...winner.result,
            source: winner.source,
            alternateSources: alternateSources.length > 0 ? alternateSources : undefined,
            sourceResults,
        };
    }

    const upToDates = outcomes.filter(item => item.result.status === 'up_to_date');
    if (upToDates.length > 0) {
        const sorted = [...upToDates].sort((a, b) => {
            if (a.result.latestVersion && b.result.latestVersion) {
                const cmpVer = compareSemver(a.result.latestVersion, b.result.latestVersion);
                if (cmpVer !== null && cmpVer !== 0) {
                    return cmpVer > 0 ? -1 : 1;
                }
            }
            return a.arrivalOrder - b.arrivalOrder;
        });
        const winner = sorted[0];
        return {
            ...winner.result,
            source: winner.source,
            sourceResults,
        };
    }

    const allNoRelease = outcomes.every(item => item.result.status === 'no_release_published');
    if (allNoRelease) {
        const first = outcomes[0];
        return {
            ...first.result,
            source: first.source,
            sourceResults,
        };
    }

    const diagnosticParts = outcomes.map(item => {
        const label = getUpdateSourceDisplayName(item.source);
        if (item.result.status === 'no_release_published') {
            return `${label}: 暂无公开 Release`;
        }
        return `${label}: ${item.result.errorMessage || '网络请求异常'}`;
    });

    const preferredErr = outcomes.find(item => item.result.status === 'error') ?? outcomes[0];
    return {
        status: 'error',
        currentVersion,
        htmlUrl: preferredErr.result.htmlUrl || MCDEVBENCH_RELEASES_URL,
        errorMessage: diagnosticParts.join('；'),
        source: preferredErr.source,
        sourceResults,
    };
}

export interface MultiPlatformCheckOptions {
    readonly currentVersion?: string;
    readonly sources?: readonly UpdateSourcePlatform[];
    readonly apiUrls?: Partial<Record<UpdateSourcePlatform, string>>;
    readonly etags?: Partial<Record<UpdateSourcePlatform, string>>;
    readonly cachedPayloads?: Partial<Record<UpdateSourcePlatform, unknown>>;
    readonly timeoutMs?: number;
    readonly graceWindowMs?: number;
    readonly onRawPayload?: (source: UpdateSourcePlatform, payload: unknown, etag?: string) => void;
}

/**
 * 并发检查 GitHub 与 Gitee 两个平台的最新 Release：
 * 任一平台率先返回有效版本结果后，仅等待短暂宽限窗口以合并更高版本与备选源，超时后自动中止慢源避免长时间阻塞。
 */
export function checkLatestRelease(options: MultiPlatformCheckOptions = {}): Promise<UpdateCheckResult> {
    const currentVersion = options.currentVersion ?? getCurrentExtensionVersion();
    const sources =
        options.sources && options.sources.length > 0
            ? Array.from(new Set(options.sources))
            : DEFAULT_UPDATE_SOURCES;
    const timeoutMs = options.timeoutMs ?? 8500;
    const graceWindowMs = options.graceWindowMs ?? DUAL_SOURCE_GRACE_WINDOW_MS;

    if (sources.length === 1) {
        const only = sources[0];
        return checkReleaseFromPlatform(only, {
            currentVersion,
            apiUrl: options.apiUrls?.[only],
            etag: options.etags?.[only],
            cachedPayload: options.cachedPayloads?.[only],
            timeoutMs,
            onRawPayload: (payload, etag) => options.onRawPayload?.(only, payload, etag),
        }).then(result => mergePlatformUpdateCheckResults([{ source: only, result, arrivalOrder: 0 }], currentVersion));
    }

    return new Promise(resolve => {
        let settled = false;
        let arrivalSeq = 0;
        let graceTimer: NodeJS.Timeout | undefined;
        const completed: PlatformCheckOutcome[] = [];
        const controllers = new Map<UpdateSourcePlatform, AbortController>();

        const finalize = () => {
            if (settled) {
                return;
            }
            settled = true;
            if (graceTimer) {
                clearTimeout(graceTimer);
                graceTimer = undefined;
            }
            for (const ctrl of controllers.values()) {
                ctrl.abort();
            }
            resolve(mergePlatformUpdateCheckResults(completed, currentVersion));
        };

        for (const source of sources) {
            const ctrl = new AbortController();
            controllers.set(source, ctrl);

            void checkReleaseFromPlatform(source, {
                currentVersion,
                apiUrl: options.apiUrls?.[source],
                etag: options.etags?.[source],
                cachedPayload: options.cachedPayloads?.[source],
                timeoutMs,
                signal: ctrl.signal,
                onRawPayload: (payload, etag) => options.onRawPayload?.(source, payload, etag),
            }).then(result => {
                if (settled) {
                    return;
                }
                completed.push({
                    source,
                    result,
                    arrivalOrder: arrivalSeq++,
                });

                if (completed.length >= sources.length) {
                    finalize();
                    return;
                }

                const isDecisive = result.status === 'update_available' || result.status === 'up_to_date';
                if (isDecisive && !graceTimer) {
                    if (graceWindowMs <= 0) {
                        finalize();
                    } else {
                        graceTimer = setTimeout(() => {
                            graceTimer = undefined;
                            finalize();
                        }, graceWindowMs);
                        graceTimer.unref?.();
                    }
                }
            });
        }
    });
}

export interface VsixDownloadCandidate {
    readonly source: UpdateSourcePlatform;
    readonly sourceLabel: string;
    readonly url: string;
    readonly fileName: string;
    readonly expectedSizeBytes?: number;
}

function buildFallbackVsixUrl(source: UpdateSourcePlatform, latestVersion: string): string {
    return `${getPlatformRepoUrl(source)}/releases/download/v${latestVersion}/MCDevBench-${latestVersion}.vsix`;
}

/**
 * 解析扩展更新对应的主 `.vsix` 下载直链（优先取 Release 附件列表中的 `.vsix`，若未命中则按对应平台标准命名拼接回退直链）。
 */
export function resolveReleaseVsixDownloadUrl(result: UpdateCheckResult): string | null {
    if (result.vsixAsset?.downloadUrl) {
        return result.vsixAsset.downloadUrl;
    }
    if (result.latestVersion) {
        return buildFallbackVsixUrl(result.source ?? 'github', result.latestVersion);
    }
    return null;
}

/**
 * 按优先级生成扩展更新的 `.vsix` 多源容灾下载候选列表（主命中平台排第一，同版本备用平台紧随其后并去重）。
 */
export function resolveReleaseVsixDownloadCandidates(result: UpdateCheckResult): VsixDownloadCandidate[] {
    const out: VsixDownloadCandidate[] = [];
    const seenUrls = new Set<string>();
    const defaultFileName = `MCDevBench-${result.latestVersion || 'latest'}.vsix`;

    const append = (
        source: UpdateSourcePlatform,
        asset: GithubReleaseAssetInfo | undefined,
        version: string | undefined
    ) => {
        const url = asset?.downloadUrl ?? (version ? buildFallbackVsixUrl(source, version) : null);
        if (!url || seenUrls.has(url)) {
            return;
        }
        seenUrls.add(url);
        out.push({
            source,
            sourceLabel: getUpdateSourceDisplayName(source),
            url,
            fileName: asset?.name ? path.basename(asset.name) : defaultFileName,
            expectedSizeBytes: asset?.sizeBytes && asset.sizeBytes > 0 ? asset.sizeBytes : undefined,
        });
    };

    append(result.source ?? 'github', result.vsixAsset, result.latestVersion);
    if (result.alternateSources) {
        for (const alt of result.alternateSources) {
            append(alt.source, alt.vsixAsset, alt.latestVersion ?? result.latestVersion);
        }
    }
    return out;
}

export interface DownloadReleaseAssetOptions {
    readonly url: string;
    readonly destFilePath: string;
    readonly expectedSizeBytes?: number;
    readonly timeoutMs?: number;
    readonly redirectsLeft?: number;
    readonly signal?: AbortSignal;
    readonly onProgress?: (info: {
        readonly downloadedBytes: number;
        readonly totalBytes: number;
        readonly percent: number;
    }) => void;
}

/**
 * 从 GitHub / Gitee Releases（含多跳 CDN 重定向）流式拉取 `.vsix` 安装包至本地临时文件，
 * 并校验 ZIP/VSIX 头部魔数 `PK\x03\x04`，杜绝将 HTML 错误页或登录页误当作安装包交给 VS Code。
 */
export async function downloadReleaseAssetToFile(options: DownloadReleaseAssetOptions): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const redirectsLeft = options.redirectsLeft ?? 8;
    const currentVersion = getCurrentExtensionVersion();
    const partFilePath = `${options.destFilePath}.part`;

    await fs.promises.mkdir(path.dirname(options.destFilePath), { recursive: true });

    await new Promise<void>((resolve, reject) => {
        let settled = false;
        let outStream: fs.WriteStream | undefined;

        const cleanupPartAndReject = (err: Error) => {
            void fs.promises
                .rm(partFilePath, { force: true })
                .catch(() => undefined)
                .then(() => fs.promises.rm(options.destFilePath, { force: true }).catch(() => undefined))
                .finally(() => reject(err));
        };

        const fail = (err: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            if (outStream && !outStream.closed) {
                outStream.once('close', () => cleanupPartAndReject(err));
                try {
                    outStream.destroy();
                } catch {
                    cleanupPartAndReject(err);
                }
                return;
            }
            cleanupPartAndReject(err);
        };

        if (options.signal?.aborted) {
            fail(new Error('用户已取消下载'));
            return;
        }

        let parsedUrl: URL;
        try {
            parsedUrl = new URL(options.url);
        } catch {
            fail(new Error('无效的下载地址'));
            return;
        }
        const isLoopbackHttp =
            parsedUrl.protocol === 'http:' &&
            (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '::1');
        if (parsedUrl.protocol !== 'https:' && !isLoopbackHttp) {
            fail(new Error(`拒绝使用不安全的下载协议：${parsedUrl.protocol}`));
            return;
        }

        const transport = parsedUrl.protocol === 'http:' ? http : https;
        const req = transport.get(
            parsedUrl.href,
            {
                headers: {
                    'User-Agent': `MCDevBench/${currentVersion}`,
                    Accept: 'application/octet-stream, */*',
                },
                timeout: timeoutMs,
            },
            res => {
                const code = res.statusCode ?? 0;
                if (
                    (code === 301 || code === 302 || code === 303 || code === 307 || code === 308) &&
                    typeof res.headers.location === 'string' &&
                    res.headers.location.trim()
                ) {
                    res.resume();
                    if (redirectsLeft <= 0) {
                        fail(new Error('下载重定向次数过多'));
                        return;
                    }
                    let nextUrl: string;
                    try {
                        nextUrl = new URL(res.headers.location, parsedUrl.href).href;
                    } catch {
                        fail(new Error('下载重定向地址无效'));
                        return;
                    }
                    settled = true;
                    void downloadReleaseAssetToFile({
                        ...options,
                        url: nextUrl,
                        redirectsLeft: redirectsLeft - 1,
                    }).then(resolve, reject);
                    return;
                }

                if (code < 200 || code >= 300) {
                    res.resume();
                    fail(new Error(`下载安装包失败（HTTP ${code}）`));
                    return;
                }

                const contentLen = Number(res.headers['content-length']);
                const hasContentLength = Number.isFinite(contentLen) && contentLen > 0;
                const totalBytes = hasContentLength
                    ? contentLen
                    : options.expectedSizeBytes && options.expectedSizeBytes > 0
                      ? options.expectedSizeBytes
                      : 0;

                let downloadedBytes = 0;
                let headerChecked = false;
                let headerPrefix = Buffer.alloc(0);

                outStream = fs.createWriteStream(partFilePath);
                outStream.on('error', err => fail(err));

                res.on('data', (chunk: Buffer) => {
                    if (settled) {
                        return;
                    }
                    if (!headerChecked) {
                        headerPrefix = Buffer.concat([headerPrefix, chunk]);
                        if (headerPrefix.length >= 4) {
                            headerChecked = true;
                            if (
                                headerPrefix[0] !== 0x50 ||
                                headerPrefix[1] !== 0x4b ||
                                headerPrefix[2] !== 0x03 ||
                                headerPrefix[3] !== 0x04
                            ) {
                                req.destroy();
                                fail(new Error('下载的文件不是有效的 VSIX 安装包'));
                                return;
                            }
                        }
                    }

                    downloadedBytes += chunk.length;
                    if (options.onProgress) {
                        const percent =
                            totalBytes > 0
                                ? Math.min(100, Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)))
                                : 0;
                        options.onProgress({
                            downloadedBytes,
                            totalBytes,
                            percent,
                        });
                    }
                });

                res.on('error', err => fail(err));
                res.on('aborted', () => fail(new Error('下载连接意外中断')));
                res.on('close', () => {
                    if (!settled && !res.complete) {
                        fail(new Error('下载连接在传输完成前中断'));
                    }
                });
                res.pipe(outStream);

                outStream.on('finish', () => {
                    if (settled) {
                        return;
                    }
                    const expectedAssetBytes =
                        options.expectedSizeBytes && options.expectedSizeBytes > 0
                            ? options.expectedSizeBytes
                            : 0;
                    if (
                        !res.complete ||
                        downloadedBytes < 4 ||
                        (hasContentLength && downloadedBytes !== contentLen) ||
                        (expectedAssetBytes > 0 && downloadedBytes !== expectedAssetBytes) ||
                        (headerPrefix.length >= 4 &&
                            (headerPrefix[0] !== 0x50 ||
                                headerPrefix[1] !== 0x4b ||
                                headerPrefix[2] !== 0x03 ||
                                headerPrefix[3] !== 0x04))
                    ) {
                        fail(new Error('下载的 VSIX 安装包不完整或已损坏'));
                        return;
                    }
                    settled = true;
                    void fs.promises
                        .rename(partFilePath, options.destFilePath)
                        .then(
                            () => resolve(),
                            renameErr => {
                                void fs.promises.rm(partFilePath, { force: true }).catch(() => undefined);
                                reject(renameErr instanceof Error ? renameErr : new Error(String(renameErr)));
                            }
                        );
                });
            }
        );

        const onAbort = () => {
            req.destroy();
            fail(new Error('用户已取消下载'));
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        req.on('timeout', () => {
            req.destroy(new Error('下载安装包超时'));
        });
        req.on('error', err => {
            options.signal?.removeEventListener('abort', onAbort);
            fail(err);
        });
        req.on('close', () => {
            options.signal?.removeEventListener('abort', onAbort);
        });
    });
}

/** 向后兼容导出别名 */
export const downloadGithubReleaseAssetToFile = downloadReleaseAssetToFile;
