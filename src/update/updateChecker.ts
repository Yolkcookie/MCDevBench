import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import { compareSemver, getCurrentExtensionVersion } from '../config/versionFingerprint';

export const MCDEVBENCH_REPO_OWNER = 'Yolkcookie';
export const MCDEVBENCH_REPO_NAME = 'MCDevBench';
export const MCDEVBENCH_GITHUB_URL = `https://github.com/${MCDEVBENCH_REPO_OWNER}/${MCDEVBENCH_REPO_NAME}`;
export const MCDEVBENCH_RELEASES_URL = `${MCDEVBENCH_GITHUB_URL}/releases`;
export const MCDEVBENCH_LATEST_RELEASE_API = `https://api.github.com/repos/${MCDEVBENCH_REPO_OWNER}/${MCDEVBENCH_REPO_NAME}/releases/latest`;

/** 全局设置键：开启后不自动检测 MCDevBench 扩展更新 */
export const EXTENSION_HIDE_UPDATE_NOTIFICATION_SETTING_KEY = 'update.hideExtensionUpdateNotification';

/** globalState 持久化键：用户主动选择忽略的扩展版本号 */
export const SKIPPED_EXTENSION_UPDATE_VERSION_KEY = 'mcdevbench.skippedExtensionUpdateVersion';

/** 后台自动检测扩展更新的轮询间隔（30 分钟，配合 ETag 304 零配额消耗） */
export const EXTENSION_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export interface GithubReleaseAssetInfo {
    readonly name: string;
    readonly downloadUrl: string;
    readonly sizeBytes: number;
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
 * 将 GitHub Release 的 tag_name（如 "v0.3.1"、"release-0.3.1"）规范化为纯 SemVer 字符串。
 */
export function normalizeReleaseTagToSemver(tagName: unknown): string | null {
    if (typeof tagName !== 'string') {
        return null;
    }
    const trimmed = tagName.trim().replace(/^(?:v|release[-_]?)/i, '');
    const match = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(trimmed);
    return match ? match[1] : null;
}

/**
 * 解析 GitHub Releases `/releases/latest` 返回的 JSON 负载并与本地版本比对。
 */
export function evaluateGithubReleasePayload(
    payload: unknown,
    currentVersion = getCurrentExtensionVersion()
): UpdateCheckResult {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return {
            status: 'error',
            currentVersion,
            htmlUrl: MCDEVBENCH_RELEASES_URL,
            errorMessage: '无效的版本响应数据',
        };
    }

    const record = payload as Record<string, unknown>;
    const htmlUrl =
        typeof record.html_url === 'string' && record.html_url.startsWith('https://')
            ? record.html_url
            : MCDEVBENCH_RELEASES_URL;
    const latestVersion = normalizeReleaseTagToSemver(record.tag_name) ?? normalizeReleaseTagToSemver(record.name);
    if (!latestVersion) {
        return {
            status: 'no_release_published',
            currentVersion,
            htmlUrl,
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
        const sizeBytes = typeof a.size === 'number' && Number.isFinite(a.size) ? a.size : 0;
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

    return {
        status: hasUpdate ? 'update_available' : 'up_to_date',
        currentVersion,
        latestVersion,
        releaseTitle: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : `v${latestVersion}`,
        releaseNotes: typeof record.body === 'string' ? record.body.trim() : '',
        htmlUrl,
        publishedAt: typeof record.published_at === 'string' ? record.published_at : undefined,
        vsixAsset,
        apkAsset,
    };
}

/**
 * 在线请求 GitHub Releases API 检查是否存在新版本。
 * 支持传入 `etag` 与 `cachedPayload` 发起 `If-None-Match` 条件请求，命中 HTTP 304 时复用缓存负载重新评估，不消耗 GitHub API 速率配额。
 */
export function checkLatestGithubRelease(
    options: {
        readonly currentVersion?: string;
        readonly apiUrl?: string;
        readonly timeoutMs?: number;
        readonly redirectsLeft?: number;
        readonly etag?: string;
        readonly cachedPayload?: unknown;
        readonly onRawPayload?: (payload: unknown, etag?: string) => void;
    } = {}
): Promise<UpdateCheckResult> {
    const currentVersion = options.currentVersion ?? getCurrentExtensionVersion();
    const apiUrl = options.apiUrl ?? MCDEVBENCH_LATEST_RELEASE_API;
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

        try {
            const headers: Record<string, string> = {
                'User-Agent': `MCDevBench/${currentVersion}`,
                Accept: 'application/vnd.github+json',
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
                                htmlUrl: MCDEVBENCH_RELEASES_URL,
                                errorMessage: 'GitHub API 重定向次数过多',
                            });
                            return;
                        }
                        const nextUrl = new URL(res.headers.location, apiUrl).href;
                        void checkLatestGithubRelease({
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
                        const evaluated = evaluateGithubReleasePayload(options.cachedPayload, currentVersion);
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
                            htmlUrl: MCDEVBENCH_RELEASES_URL,
                        });
                        return;
                    }
                    if (code < 200 || code >= 300) {
                        res.resume();
                        finish({
                            status: 'error',
                            currentVersion,
                            htmlUrl: MCDEVBENCH_RELEASES_URL,
                            errorMessage: `GitHub API 返回 HTTP ${code}`,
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
                            const evaluated = evaluateGithubReleasePayload(parsed, currentVersion);
                            finish({
                                ...evaluated,
                                etag: responseEtag,
                            });
                        } catch (err) {
                            finish({
                                status: 'error',
                                currentVersion,
                                htmlUrl: MCDEVBENCH_RELEASES_URL,
                                errorMessage: err instanceof Error ? err.message : '解析响应 JSON 失败',
                            });
                        }
                    });
                    res.on('error', err => {
                        finish({
                            status: 'error',
                            currentVersion,
                            htmlUrl: MCDEVBENCH_RELEASES_URL,
                            errorMessage: err.message,
                        });
                    });
                }
            );

            req.on('timeout', () => {
                req.destroy(new Error('连接 GitHub 超时'));
            });
            req.on('error', err => {
                finish({
                    status: 'error',
                    currentVersion,
                    htmlUrl: MCDEVBENCH_RELEASES_URL,
                    errorMessage: err.message,
                });
            });
        } catch (err) {
            finish({
                status: 'error',
                currentVersion,
                htmlUrl: MCDEVBENCH_RELEASES_URL,
                errorMessage: err instanceof Error ? err.message : String(err),
            });
        }
    });
}

/**
 * 解析扩展更新对应的 `.vsix` 下载直链（优先取 Release 附件列表中的 `.vsix`，若未命中则按标准命名拼接回退直链）。
 */
export function resolveReleaseVsixDownloadUrl(result: UpdateCheckResult): string | null {
    if (result.vsixAsset?.downloadUrl) {
        return result.vsixAsset.downloadUrl;
    }
    if (result.latestVersion) {
        return `${MCDEVBENCH_GITHUB_URL}/releases/download/v${result.latestVersion}/MCDevBench-${result.latestVersion}.vsix`;
    }
    return null;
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
 * 从 GitHub Releases（含 `objects.githubusercontent.com` CDN 多跳重定向）流式拉取 `.vsix` 安装包至本地临时文件，
 * 并校验 ZIP/VSIX 头部魔数 `PK\x03\x04`，杜绝将 HTML 错误页误当作安装包交给 VS Code。
 */
export async function downloadGithubReleaseAssetToFile(options: DownloadReleaseAssetOptions): Promise<void> {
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
                    void downloadGithubReleaseAssetToFile({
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
            req.destroy(new Error('从 GitHub 下载安装包超时'));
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
