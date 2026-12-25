import * as https from 'https';
import { compareSemver, getCurrentExtensionVersion } from '../config/versionFingerprint';

export const MCDEVBENCH_REPO_OWNER = 'Yolkcookie';
export const MCDEVBENCH_REPO_NAME = 'MCDevBench';
export const MCDEVBENCH_GITHUB_URL = `https://github.com/${MCDEVBENCH_REPO_OWNER}/${MCDEVBENCH_REPO_NAME}`;
export const MCDEVBENCH_RELEASES_URL = `${MCDEVBENCH_GITHUB_URL}/releases`;
export const MCDEVBENCH_LATEST_RELEASE_API = `https://api.github.com/repos/${MCDEVBENCH_REPO_OWNER}/${MCDEVBENCH_REPO_NAME}/releases/latest`;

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
 */
export function checkLatestGithubRelease(
    options: {
        readonly currentVersion?: string;
        readonly apiUrl?: string;
        readonly timeoutMs?: number;
        readonly redirectsLeft?: number;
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
            const req = https.get(
                apiUrl,
                {
                    headers: {
                        'User-Agent': `MCDevBench/${currentVersion}`,
                        Accept: 'application/vnd.github+json',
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
                            currentVersion,
                            apiUrl: nextUrl,
                            timeoutMs,
                            redirectsLeft: redirectsLeft - 1,
                        }).then(finish);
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
                            finish(evaluateGithubReleasePayload(parsed, currentVersion));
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
