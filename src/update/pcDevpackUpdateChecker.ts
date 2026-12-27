import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';
import { getCurrentExtensionVersion } from '../config/versionFingerprint';

export const PC_DEVPACK_HIDE_NOTIFICATION_SETTING_KEY = 'pcDevpack.hideUpdateNotification';

export const NEMC_DEVPACK_CHANNELS_PRIMARY_URL =
    'https://raw.githubusercontent.com/etrnex-studio/nemc-devpack-update/main/data/modpc/channels.json';
export const NEMC_DEVPACK_CHANNELS_FALLBACK_URL =
    'https://cdn.jsdelivr.net/gh/etrnex-studio/nemc-devpack-update@main/data/modpc/channels.json';

export const PC_DEVPACK_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export type PcDevpackTrack = 'stable' | 'beta';

export interface RemotePcDevpackVersionEntry {
    readonly version: string;
    readonly track: PcDevpackTrack;
    readonly md5?: string;
    readonly available: boolean;
}

export interface EvaluatedModpcChannels {
    readonly latestVersion: string | null;
    readonly latestTrack?: PcDevpackTrack;
    readonly entries: readonly RemotePcDevpackVersionEntry[];
    readonly md5ToVersion: ReadonlyMap<string, string>;
}

export interface LocalInstalledPcDevpack {
    readonly version: string;
    readonly executablePath: string;
}

export interface PcDevpackUpdateUiState {
    readonly hasUpdate: boolean;
    readonly latestVersion?: string;
    readonly localVersion?: string;
    readonly showNewBadge: boolean;
    readonly showMessageBanner: boolean;
    readonly checking?: boolean;
}

export const EMPTY_PC_DEVPACK_UI_STATE: PcDevpackUpdateUiState = Object.freeze({
    hasUpdate: false,
    showNewBadge: false,
    showMessageBanner: false,
});

/**
 * 解析点分纯数字版本号（如 "3.10.0.497243"、"3.11.0.499929"），返回非负整数段数组；不合法时返回 null。
 */
export function parseDevpackVersion(raw: unknown): number[] | null {
    if (typeof raw !== 'string') {
        return null;
    }
    const trimmed = raw.trim();
    if (!/^\d+(?:\.\d+)+$/.test(trimmed)) {
        return null;
    }
    const parts = trimmed.split('.').map(seg => Number(seg));
    if (parts.length < 2 || parts.length > 6 || parts.some(n => !Number.isSafeInteger(n) || n < 0)) {
        return null;
    }
    return parts;
}

/**
 * 比较两个点分纯数字版本号：a < b 返回 -1，a === b 返回 0，a > b 返回 1；任一非法返回 null。
 */
export function compareDevpackVersion(a: string, b: string): -1 | 0 | 1 | null {
    const pa = parseDevpackVersion(a);
    const pb = parseDevpackVersion(b);
    if (!pa || !pb) {
        return null;
    }
    const maxLen = Math.max(pa.length, pb.length);
    for (let i = 0; i < maxLen; i += 1) {
        const va = pa[i] ?? 0;
        const vb = pb[i] ?? 0;
        if (va < vb) {
            return -1;
        }
        if (va > vb) {
            return 1;
        }
    }
    return 0;
}

/**
 * 解析 nemc-devpack-update 的 `data/modpc/channels.json` 载荷：
 * 不区分正式版（stable）与测试版（beta），统一按常规版本号大小选出最高可用游戏版本（排除 launcher_x64 启动器条目）。
 */
export function evaluateModpcChannelsPayload(payload: unknown): EvaluatedModpcChannels {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return {
            latestVersion: null,
            entries: [],
            md5ToVersion: new Map(),
        };
    }

    const root = payload as Record<string, unknown>;
    const tracksRaw =
        root.tracks && typeof root.tracks === 'object' && !Array.isArray(root.tracks)
            ? (root.tracks as Record<string, unknown>)
            : {};

    const entries: RemotePcDevpackVersionEntry[] = [];
    const seenVersion = new Set<string>();
    const md5ToVersion = new Map<string, string>();

    const collectTrack = (trackName: PcDevpackTrack) => {
        const trackObj = tracksRaw[trackName];
        if (!trackObj || typeof trackObj !== 'object' || Array.isArray(trackObj)) {
            return;
        }
        const versionsArr = (trackObj as Record<string, unknown>).versions;
        if (Array.isArray(versionsArr)) {
            for (const rawItem of versionsArr) {
                if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
                    continue;
                }
                const item = rawItem as Record<string, unknown>;
                const ver = typeof item.version === 'string' ? item.version.trim() : '';
                if (!parseDevpackVersion(ver)) {
                    continue;
                }
                const available = item.available !== false;
                const md5Raw = typeof item.md5 === 'string' ? item.md5.trim().toLowerCase() : '';
                const md5 = /^[0-9a-f]{32}$/.test(md5Raw) ? md5Raw : undefined;
                if (md5 && !md5ToVersion.has(md5)) {
                    md5ToVersion.set(md5, ver);
                }
                if (!available) {
                    continue;
                }
                if (!seenVersion.has(ver)) {
                    seenVersion.add(ver);
                    entries.push({
                        version: ver,
                        track: trackName,
                        md5,
                        available: true,
                    });
                }
            }
        } else {
            const recommended = (trackObj as Record<string, unknown>).recommended_version;
            if (typeof recommended === 'string' && parseDevpackVersion(recommended.trim())) {
                const ver = recommended.trim();
                if (!seenVersion.has(ver)) {
                    seenVersion.add(ver);
                    entries.push({
                        version: ver,
                        track: trackName,
                        available: true,
                    });
                }
            }
        }
    };

    collectTrack('stable');
    collectTrack('beta');

    // 若 tracks 为空，兜底读取 active_channels 中的 stable_new / stable / beta
    if (entries.length === 0 && root.active_channels && typeof root.active_channels === 'object') {
        const active = root.active_channels as Record<string, unknown>;
        const candidates: Array<{ key: string; track: PcDevpackTrack }> = [
            { key: 'stable_new', track: 'stable' },
            { key: 'stable', track: 'stable' },
            { key: 'beta', track: 'beta' },
        ];
        for (const { key, track } of candidates) {
            const rawVer = active[key];
            if (typeof rawVer === 'string' && parseDevpackVersion(rawVer.trim())) {
                const ver = rawVer.trim();
                if (!seenVersion.has(ver)) {
                    seenVersion.add(ver);
                    entries.push({ version: ver, track, available: true });
                }
            }
        }
    }

    entries.sort((left, right) => {
        const cmp = compareDevpackVersion(right.version, left.version);
        return cmp ?? 0;
    });

    const top = entries[0];
    return {
        latestVersion: top ? top.version : null,
        latestTrack: top?.track,
        entries,
        md5ToVersion,
    };
}

interface PatchMd5CacheRecord {
    readonly mtimeMs: number;
    readonly size: number;
    readonly md5: string;
}

const patchMd5Cache = new Map<string, PatchMd5CacheRecord>();

async function computeFileMd5Cached(filePath: string): Promise<string | null> {
    try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > 32 * 1024 * 1024) {
            return null;
        }
        const normKey = process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
        const cached = patchMd5Cache.get(normKey);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            return cached.md5;
        }

        const md5 = await new Promise<string>((resolve, reject) => {
            const hash = crypto.createHash('md5');
            const stream = fs.createReadStream(filePath);
            stream.on('data', chunk => hash.update(chunk));
            stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
            stream.on('error', reject);
        });

        patchMd5Cache.set(normKey, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            md5,
        });
        return md5;
    } catch {
        return null;
    }
}

type FixedDriveRootsProvider = () => Promise<readonly string[] | null>;

let fixedDriveRootsProvider: FixedDriveRootsProvider | undefined;
let cachedDefaultInstallations: { readonly at: number; readonly items: LocalInstalledPcDevpack[] } | undefined;
let inFlightDefaultScan: Promise<LocalInstalledPcDevpack[]> | undefined;
const DEFAULT_SCAN_CACHE_TTL_MS = 5000;

/**
 * 注册基于 Win32 `GetLogicalDrives` + `DRIVE_FIXED` 的本地固定磁盘根路径提供器，
 * 彻底避免在 Windows 上盲扫 A:~Z: 26 个盘符触发断线网络映射盘（SMB/WebDAV）或休眠外置盘阻塞 libuv 线程池。
 */
export function registerFixedDriveRootsProvider(provider: FixedDriveRootsProvider | undefined): void {
    fixedDriveRootsProvider = provider;
}

function readdirWithTimeout(dirPath: string, timeoutMs: number): Promise<fs.Dirent[] | null> {
    return new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                resolve(null);
            }
        }, timeoutMs);
        timer.unref?.();

        fs.promises
            .readdir(dirPath, { withFileTypes: true })
            .then(entries => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(entries);
                }
            })
            .catch(() => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(null);
                }
            });
    });
}

/**
 * 动态扫描 Windows 本地固定磁盘下的 `MCStudioDownload/game/MinecraftPE_Netease/<version>/Minecraft.Windows.exe`，
 * 按版本号从新到旧排序返回（不依赖原生 DLL 进程级静态缓存，可实时感知运行期间新安装的版本）。
 */
export async function scanDynamicMcStudioGameInstallations(
    options: {
        readonly candidateRoots?: readonly string[];
        readonly bypassCache?: boolean;
    } = {}
): Promise<LocalInstalledPcDevpack[]> {
    const useDefaultRoots = !options.candidateRoots;
    if (useDefaultRoots && !options.bypassCache) {
        if (cachedDefaultInstallations && Date.now() - cachedDefaultInstallations.at < DEFAULT_SCAN_CACHE_TTL_MS) {
            return [...cachedDefaultInstallations.items];
        }
        if (inFlightDefaultScan) {
            return inFlightDefaultScan;
        }
    }

    const doScan = async (): Promise<LocalInstalledPcDevpack[]> => {
        let roots: string[];
        if (options.candidateRoots) {
            roots = [...options.candidateRoots];
        } else if (process.platform === 'win32') {
            let fixedDrives: readonly string[] | null = null;
            if (fixedDriveRootsProvider) {
                fixedDrives = await fixedDriveRootsProvider().catch(() => null);
            }
            if (fixedDrives && fixedDrives.length > 0) {
                roots = fixedDrives.map(drive =>
                    path.join(drive, 'MCStudioDownload', 'game', 'MinecraftPE_Netease')
                );
            } else {
                roots = [];
                for (let code = 67; code <= 90; code += 1) {
                    const driveLetter = String.fromCharCode(code);
                    roots.push(`${driveLetter}:\\MCStudioDownload\\game\\MinecraftPE_Netease`);
                }
            }
        } else {
            return [];
        }

        const found: LocalInstalledPcDevpack[] = [];
        const seenExe = new Set<string>();

        const perRootEntries = await Promise.all(
            roots.map(async gameRoot => ({
                gameRoot,
                dirEntries: options.candidateRoots
                    ? await fs.promises.readdir(gameRoot, { withFileTypes: true }).catch(() => null)
                    : await readdirWithTimeout(gameRoot, 1200),
            }))
        );

        for (const { gameRoot, dirEntries } of perRootEntries) {
            if (!dirEntries) {
                continue;
            }
            for (const entry of dirEntries) {
                if (!entry.isDirectory()) {
                    continue;
                }
                const verName = entry.name.trim();
                if (!parseDevpackVersion(verName)) {
                    continue;
                }
                const exePath = path.join(gameRoot, entry.name, 'Minecraft.Windows.exe');
                try {
                    const st = await fs.promises.stat(exePath);
                    if (!st.isFile()) {
                        continue;
                    }
                } catch {
                    continue;
                }
                const normExe =
                    process.platform === 'win32' ? path.resolve(exePath).toLowerCase() : path.resolve(exePath);
                if (!seenExe.has(normExe)) {
                    seenExe.add(normExe);
                    found.push({
                        version: verName,
                        executablePath: exePath,
                    });
                }
            }
        }

        found.sort((left, right) => {
            const cmp = compareDevpackVersion(right.version, left.version);
            if (cmp !== null && cmp !== 0) {
                return cmp;
            }
            return left.executablePath.localeCompare(right.executablePath);
        });

        if (useDefaultRoots) {
            cachedDefaultInstallations = {
                at: Date.now(),
                items: found,
            };
        }
        return [...found];
    };

    if (!useDefaultRoots) {
        return doScan();
    }
    const task = doScan().finally(() => {
        if (inFlightDefaultScan === task) {
            inFlightDefaultScan = undefined;
        }
    });
    inFlightDefaultScan = task;
    return task;
}

/**
 * 从自定义可执行文件路径提取版本号：优先读取父文件夹点分版本号，若父文件夹已改名则通过同目录 `patch.json` MD5 反查。
 */
export async function resolveVersionFromExecutablePath(
    executablePath: string,
    md5ToVersion?: ReadonlyMap<string, string>
): Promise<string | null> {
    const trimmed = executablePath.trim();
    if (!trimmed) {
        return null;
    }
    try {
        const st = await fs.promises.stat(trimmed);
        if (!st.isFile()) {
            return null;
        }
    } catch {
        return null;
    }

    const parentDir = path.dirname(trimmed);
    const parentName = path.basename(parentDir).trim();
    if (parseDevpackVersion(parentName)) {
        return parentName;
    }

    if (md5ToVersion && md5ToVersion.size > 0) {
        const patchJsonPath = path.join(parentDir, 'patch.json');
        const md5 = await computeFileMd5Cached(patchJsonPath);
        if (md5) {
            return md5ToVersion.get(md5) ?? null;
        }
    }

    return null;
}

/**
 * 综合本机扫描到的所有开发包版本与用户工作区自定义可执行文件路径，得出本机当前已安装的最高版本号。
 */
export async function detectHighestLocalPcDevpackVersion(options: {
    readonly candidateRoots?: readonly string[];
    readonly customExecutablePaths?: readonly string[];
    readonly md5ToVersion?: ReadonlyMap<string, string>;
}): Promise<{
    readonly highestVersion: string | null;
    readonly installations: readonly LocalInstalledPcDevpack[];
}> {
    const installations = await scanDynamicMcStudioGameInstallations({
        candidateRoots: options.candidateRoots,
    });

    let highestVersion: string | null = installations[0]?.version ?? null;

    for (const customPath of options.customExecutablePaths ?? []) {
        const ver = await resolveVersionFromExecutablePath(customPath, options.md5ToVersion);
        if (!ver) {
            continue;
        }
        if (!highestVersion || compareDevpackVersion(highestVersion, ver) === -1) {
            highestVersion = ver;
        }
    }

    return {
        highestVersion,
        installations,
    };
}

export interface FetchChannelsHttpResponse {
    readonly status: 'ok' | 'not_modified' | 'error';
    readonly etag?: string;
    readonly payload?: unknown;
    readonly errorMessage?: string;
}

/**
 * 请求远端 `channels.json`（仅拉取 ~14KB JSON 元数据，绝不下载任何版本包；支持 ETag / 304 零流量校验）。
 */
export function fetchRemoteModpcChannelsJson(options: {
    readonly url?: string;
    readonly etag?: string;
    readonly timeoutMs?: number;
    readonly redirectsLeft?: number;
} = {}): Promise<FetchChannelsHttpResponse> {
    const url = options.url ?? NEMC_DEVPACK_CHANNELS_PRIMARY_URL;
    const timeoutMs = options.timeoutMs ?? 8000;
    const redirectsLeft = options.redirectsLeft ?? 4;
    const extVer = getCurrentExtensionVersion();

    return new Promise(resolve => {
        let settled = false;
        const finish = (res: FetchChannelsHttpResponse) => {
            if (!settled) {
                settled = true;
                resolve(res);
            }
        };

        try {
            const headers: Record<string, string> = {
                'User-Agent': `MCDevBench/${extVer}`,
                Accept: 'application/json',
            };
            if (options.etag) {
                headers['If-None-Match'] = options.etag;
            }

            const req = https.get(
                url,
                {
                    headers,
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
                            finish({ status: 'error', errorMessage: '重定向次数过多' });
                            return;
                        }
                        const nextUrl = new URL(res.headers.location, url).href;
                        void fetchRemoteModpcChannelsJson({
                            url: nextUrl,
                            etag: options.etag,
                            timeoutMs,
                            redirectsLeft: redirectsLeft - 1,
                        }).then(finish);
                        return;
                    }

                    if (code === 304) {
                        res.resume();
                        const nextEtag = typeof res.headers.etag === 'string' ? res.headers.etag : options.etag;
                        finish({ status: 'not_modified', etag: nextEtag });
                        return;
                    }

                    if (code < 200 || code >= 300) {
                        res.resume();
                        finish({ status: 'error', errorMessage: `HTTP ${code}` });
                        return;
                    }

                    const nextEtag = typeof res.headers.etag === 'string' ? res.headers.etag : undefined;
                    const chunks: Buffer[] = [];
                    let totalLen = 0;
                    let exceeded = false;
                    res.on('data', (chunk: Buffer) => {
                        totalLen += chunk.length;
                        if (totalLen <= 512 * 1024) {
                            chunks.push(chunk);
                        } else {
                            exceeded = true;
                        }
                    });
                    res.on('end', () => {
                        if (exceeded) {
                            finish({ status: 'error', errorMessage: '响应体积超出上限' });
                            return;
                        }
                        try {
                            const text = Buffer.concat(chunks).toString('utf8');
                            const parsed = JSON.parse(text) as unknown;
                            finish({
                                status: 'ok',
                                etag: nextEtag,
                                payload: parsed,
                            });
                        } catch (err) {
                            finish({
                                status: 'error',
                                errorMessage: err instanceof Error ? err.message : 'JSON 解析失败',
                            });
                        }
                    });
                    res.on('error', err => {
                        finish({ status: 'error', errorMessage: err.message });
                    });
                }
            );

            req.on('timeout', () => {
                req.destroy(new Error('连接超时'));
            });
            req.on('error', err => {
                finish({ status: 'error', errorMessage: err.message });
            });
        } catch (err) {
            finish({
                status: 'error',
                errorMessage: err instanceof Error ? err.message : String(err),
            });
        }
    });
}

/**
 * 纯状态计算辅助函数：
 * - 当且仅当未关闭更新通知、存在远端与本地版本且 `local < remote`（有版本更新且用户未更新）时 `hasUpdate = true`；
 * - 未点击过本次更新的红色 New 徽标时：`showNewBadge = true, showMessageBanner = false`；
 * - 点击红色 New 徽标后：`showNewBadge = false`（仅本次消失），`showMessageBanner = true`；
 * - 点击绿色提示框关闭按钮后：`showNewBadge = false, showMessageBanner = false`（后台轮询与面板折叠重开均不再复弹）。
 */
export function computePcDevpackUpdateUiState(params: {
    readonly notificationsDisabled: boolean;
    readonly latestRemoteVersion: string | null;
    readonly highestLocalVersion: string | null;
    readonly badgeClickedForVersion?: string;
    readonly bannerDismissedForVersion?: string;
    readonly manualRevealForVersion?: string;
    readonly checking?: boolean;
}): PcDevpackUpdateUiState {
    const withChecking = (base: PcDevpackUpdateUiState): PcDevpackUpdateUiState =>
        params.checking ? { ...base, checking: true } : base;

    const { latestRemoteVersion, highestLocalVersion } = params;
    const isManualRevealed =
        Boolean(latestRemoteVersion) &&
        params.manualRevealForVersion === latestRemoteVersion &&
        params.bannerDismissedForVersion !== latestRemoteVersion;

    if (params.notificationsDisabled && !isManualRevealed) {
        return withChecking(EMPTY_PC_DEVPACK_UI_STATE);
    }
    if (!latestRemoteVersion || !highestLocalVersion) {
        return withChecking(EMPTY_PC_DEVPACK_UI_STATE);
    }
    const cmp = compareDevpackVersion(highestLocalVersion, latestRemoteVersion);
    if (cmp === null || cmp >= 0) {
        return withChecking(EMPTY_PC_DEVPACK_UI_STATE);
    }

    const clickedThisSession =
        isManualRevealed || params.badgeClickedForVersion === latestRemoteVersion;
    const dismissedBanner = params.bannerDismissedForVersion === latestRemoteVersion;

    return withChecking({
        hasUpdate: true,
        latestVersion: latestRemoteVersion,
        localVersion: highestLocalVersion,
        showNewBadge: !clickedThisSession,
        showMessageBanner: clickedThisSession && !dismissedBanner,
    });
}

export function arePcDevpackUiStatesEqual(a: PcDevpackUpdateUiState, b: PcDevpackUpdateUiState): boolean {
    return (
        a.hasUpdate === b.hasUpdate &&
        a.latestVersion === b.latestVersion &&
        a.localVersion === b.localVersion &&
        a.showNewBadge === b.showNewBadge &&
        a.showMessageBanner === b.showMessageBanner &&
        Boolean(a.checking) === Boolean(b.checking)
    );
}
