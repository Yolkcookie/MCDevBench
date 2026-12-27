import * as cp from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import { URL } from 'url';

const USER_AGENT = 'MCDK-AndroidRuntime/1.0 (Windows x64)';

// Google 官方仓库基准地址：国内直连 googledownloads.cn 与 dl.google.com 并发/回退择优
export const GOOGLE_REPO_BASES = [
    'https://dl.google.com/android/repository/',
    'https://googledownloads.cn/android/repository/',
] as const;

export const SDK_MIRROR_BASES = [
    'https://dl.google.com/android/repository/',
    'https://googledownloads.cn/android/repository/',
    'https://mirrors.cloud.tencent.com/AndroidSDK/',
] as const;

const FALLBACK_FILENAMES = {
    platformTools: 'platform-tools-latest-windows.zip',
    emulator: 'emulator-windows_x64-12650904.zip',
    sysImgApi35: 'sys-img/google_apis/x86_64-35_r09.zip',
    aehd: 'aehd-windows_v2.2.zip',
};

export interface DownloadProgressInfo {
    downloadedBytes: number;
    totalBytes: number;
    percent: number;
    speedBps: number;
}

export interface DownloadOptions {
    connections?: number;
    signal?: AbortSignal;
    onProgress?: (info: DownloadProgressInfo) => void;
}

function createAbortError(): Error {
    const err = new Error('Download cancelled');
    err.name = 'AbortError';
    return err;
}

export function openHttpStream(
    targetUrl: string,
    options: {
        method?: 'GET' | 'HEAD';
        headers?: Record<string, string>;
        timeoutMs?: number;
        signal?: AbortSignal;
        redirectsLeft?: number;
    } = {}
): Promise<http.IncomingMessage> {
    const {
        method = 'GET',
        headers = {},
        timeoutMs = 20_000,
        signal,
        redirectsLeft = 6,
    } = options;

    if (signal?.aborted) {
        return Promise.reject(createAbortError());
    }
    if (redirectsLeft < 0) {
        return Promise.reject(new Error('Too many HTTP redirects'));
    }

    return new Promise((resolve, reject) => {
        let parsed: URL;
        try {
            parsed = new URL(targetUrl);
        } catch (err) {
            reject(err);
            return;
        }

        const mod = parsed.protocol === 'http:' ? http : https;
        let settled = false;

        const onAbort = () => {
            if (settled) {
                return;
            }
            settled = true;
            req.destroy(createAbortError());
            reject(createAbortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const cleanup = () => {
            signal?.removeEventListener('abort', onAbort);
        };

        const req = mod.request(
            targetUrl,
            {
                method,
                timeout: timeoutMs,
                headers: {
                    'User-Agent': USER_AGENT,
                    'Accept-Encoding': 'identity',
                    ...headers,
                },
            },
            res => {
                const code = res.statusCode ?? 0;
                if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
                    res.resume();
                    cleanup();
                    settled = true;
                    const nextUrl = new URL(res.headers.location, targetUrl).href;
                    openHttpStream(nextUrl, {
                        method,
                        headers,
                        timeoutMs,
                        signal,
                        redirectsLeft: redirectsLeft - 1,
                    }).then(resolve, reject);
                    return;
                }
                cleanup();
                settled = true;
                resolve(res);
            }
        );

        req.on('timeout', () => {
            cleanup();
            if (!settled) {
                settled = true;
                req.destroy(new Error(`HTTP timeout: ${parsed.host}`));
                reject(new Error(`HTTP timeout: ${parsed.host}`));
            }
        });

        req.on('error', err => {
            cleanup();
            if (!settled) {
                settled = true;
                reject(err);
            }
        });

        req.end();
    });
}

export async function fetchTextWithFallback(
    relativePath: string,
    signal?: AbortSignal,
    maxBytes = 4 * 1024 * 1024
): Promise<{ text: string; baseUsed: string }> {
    let lastError: Error | undefined;
    for (const base of SDK_MIRROR_BASES) {
        if (signal?.aborted) {
            throw createAbortError();
        }
        const url = new URL(relativePath.replace(/^\/+/, ''), base).href;
        try {
            const res = await openHttpStream(url, { timeoutMs: 15_000, signal });
            if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
                res.resume();
                throw new Error(`HTTP ${res.statusCode} from ${base}`);
            }
            const text = await new Promise<string>((resolve, reject) => {
                const chunks: Buffer[] = [];
                let len = 0;
                res.on('data', (chunk: Buffer) => {
                    len += chunk.length;
                    if (len > maxBytes) {
                        res.destroy(new Error('XML response exceeded size limit'));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                res.on('error', reject);
            });
            if (text.includes('<sdk:') || text.includes('<remotePackage')) {
                return { text, baseUsed: base };
            }
        } catch (err) {
            if ((err as Error)?.name === 'AbortError') {
                throw err;
            }
            lastError = err instanceof Error ? err : new Error(String(err));
        }
    }
    throw lastError ?? new Error(`Failed to fetch ${relativePath}`);
}

/**
 * 从 Android SDK 官方 repository2-3.xml 文本中提取指定 remotePackage 的 Windows x64 zip 文件路径。
 */
export function parseWindowsArchiveFromRepoXml(
    xmlText: string,
    packagePath: string,
    archivePrefix = ''
): string | undefined {
    const escapedPath = packagePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blockRegex = new RegExp(
        `<remotePackage\\s+path="${escapedPath}"[\\s\\S]*?<\\/remotePackage>`,
        'g'
    );
    const candidates: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = blockRegex.exec(xmlText)) !== null) {
        const block = match[0];
        // 仅选取 stable channel (channelRef ref="channel-0" 或未指定非稳定渠道)
        if (/channelRef\s+ref="channel-[123]"/.test(block)) {
            continue;
        }
        const archiveRegex = /<archive>[\s\S]*?<\/archive>/g;
        let archMatch: RegExpExecArray | null;
        while ((archMatch = archiveRegex.exec(block)) !== null) {
            const archBlock = archMatch[0];
            const hasHostOs = /<host-os>([^<]+)<\/host-os>/.exec(archBlock);
            if (hasHostOs && hasHostOs[1].trim().toLowerCase() !== 'windows') {
                continue;
            }
            const urlMatch = /<url>([^<]+)<\/url>/.exec(archBlock);
            if (!urlMatch) {
                continue;
            }
            const rawUrl = urlMatch[1].trim();
            if (!/\.zip$/i.test(rawUrl)) {
                continue;
            }
            if (packagePath === 'emulator' && !/windows|win/i.test(rawUrl)) {
                continue;
            }
            const rel = /^https?:\/\//i.test(rawUrl)
                ? rawUrl
                : `${archivePrefix}${rawUrl.replace(/^\/+/, '')}`;
            candidates.push(rel);
        }
    }
    return candidates.length > 0 ? candidates[candidates.length - 1] : undefined;
}

export async function resolveRuntimeComponentCandidateUrls(
    component: 'platform-tools' | 'emulator' | 'system-image' | 'aehd',
    signal?: AbortSignal
): Promise<{ urls: string[]; apiLevel?: number; tag?: string }> {
    let relPath = '';
    let apiLevel: number | undefined;
    let tag: string | undefined;

    if (component === 'platform-tools') {
        relPath = FALLBACK_FILENAMES.platformTools;
    } else if (component === 'aehd') {
        relPath = FALLBACK_FILENAMES.aehd;
    } else if (component === 'emulator') {
        try {
            const { text } = await fetchTextWithFallback('repository2-3.xml', signal);
            relPath = parseWindowsArchiveFromRepoXml(text, 'emulator') || FALLBACK_FILENAMES.emulator;
        } catch (err) {
            if ((err as Error)?.name === 'AbortError') {
                throw err;
            }
            relPath = FALLBACK_FILENAMES.emulator;
        }
    } else if (component === 'system-image') {
        // 优先使用已在 NetherLink 验证通过的 Android 15 (API 35) Google APIs x86_64（自带 ARM64 转译且无商店弹窗），回退 API 34
        try {
            const { text } = await fetchTextWithFallback('sys-img/google_apis/sys-img2-3.xml', signal);
            const api35 = parseWindowsArchiveFromRepoXml(
                text,
                'system-images;android-35;google_apis;x86_64',
                'sys-img/google_apis/'
            );
            if (api35) {
                relPath = api35;
                apiLevel = 35;
                tag = 'google_apis';
            } else {
                const api34 = parseWindowsArchiveFromRepoXml(
                    text,
                    'system-images;android-34;google_apis;x86_64',
                    'sys-img/google_apis/'
                );
                if (api34) {
                    relPath = api34;
                    apiLevel = 34;
                    tag = 'google_apis';
                }
            }
        } catch (err) {
            if ((err as Error)?.name === 'AbortError') {
                throw err;
            }
        }
        if (!relPath) {
            relPath = FALLBACK_FILENAMES.sysImgApi35;
            apiLevel = 35;
            tag = 'google_apis';
        }
    }

    const urls = /^https?:\/\//i.test(relPath)
        ? [relPath]
        : SDK_MIRROR_BASES.map(base => new URL(relPath.replace(/^\/+/, ''), base).href);

    return { urls, apiLevel, tag };
}

export function isValidContentRange(
    contentRangeHeader: string | undefined,
    contentLengthHeader: string | undefined,
    expectedStart: number,
    expectedEnd: number,
    expectedTotal: number
): boolean {
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(contentRangeHeader || '').trim());
    if (!match) {
        return false;
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = Number(match[3]);
    if (start !== expectedStart || end !== expectedEnd || total !== expectedTotal) {
        return false;
    }
    if (contentLengthHeader !== undefined) {
        const len = Number(contentLengthHeader);
        if (Number.isFinite(len) && len !== expectedEnd - expectedStart + 1) {
            return false;
        }
    }
    return true;
}

async function probeHeadOrRange(
    url: string,
    signal?: AbortSignal
): Promise<{ totalBytes: number; acceptRanges: boolean }> {
    const res = await openHttpStream(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        timeoutMs: 15_000,
        signal,
    });
    const code = res.statusCode ?? 0;
    const cr = String(res.headers['content-range'] || '');
    const cl = Number(res.headers['content-length'] || 0);
    res.destroy();

    if (code === 206) {
        const m = /\/(\d+)$/.exec(cr);
        const total = m ? Number(m[1]) : 0;
        if (total > 0) {
            return { totalBytes: total, acceptRanges: true };
        }
    }
    if (code === 200 && cl > 0) {
        return { totalBytes: cl, acceptRanges: false };
    }
    throw new Error(`HTTP ${code} when probing ${url}`);
}

async function downloadSingleStream(
    url: string,
    destFile: string,
    totalHint: number,
    options: DownloadOptions
): Promise<void> {
    const partFile = `${destFile}.part`;
    let existingBytes = 0;
    try {
        existingBytes = fs.statSync(partFile).size;
    } catch {
        existingBytes = 0;
    }

    if (totalHint > 0 && existingBytes >= totalHint) {
        await fs.promises.rm(partFile, { force: true }).catch(() => undefined);
        existingBytes = 0;
    }

    const headers: Record<string, string> = {};
    if (existingBytes > 0) {
        headers.Range = `bytes=${existingBytes}-`;
    }

    let res = await openHttpStream(url, {
        method: 'GET',
        headers,
        timeoutMs: 30_000,
        signal: options.signal,
    });
    let code = res.statusCode ?? 0;
    if (code === 416 && existingBytes > 0) {
        res.resume();
        await fs.promises.rm(partFile, { force: true }).catch(() => undefined);
        existingBytes = 0;
        res = await openHttpStream(url, {
            method: 'GET',
            timeoutMs: 30_000,
            signal: options.signal,
        });
        code = res.statusCode ?? 0;
    }
    if (code !== 200 && code !== 206) {
        res.resume();
        throw new Error(`HTTP ${code}`);
    }

    const resuming = code === 206 && existingBytes > 0;
    const startOffset = resuming ? existingBytes : 0;
    const contentLen = Number(res.headers['content-length'] || 0);
    const totalBytes = contentLen > 0 ? startOffset + contentLen : totalHint;

    await fs.promises.mkdir(path.dirname(partFile), { recursive: true });
    const ws = fs.createWriteStream(partFile, { flags: resuming ? 'a' : 'w' });

    let downloaded = startOffset;
    let lastReportAt = Date.now();
    let speedWindowStart = Date.now();
    let speedWindowBytes = 0;
    let currentSpeed = 0;

    await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            res.destroy(createAbortError());
            ws.destroy();
            reject(createAbortError());
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        res.on('data', (chunk: Buffer) => {
            downloaded += chunk.length;
            speedWindowBytes += chunk.length;
            const now = Date.now();
            const elapsed = now - speedWindowStart;
            if (elapsed >= 600) {
                currentSpeed = Math.round((speedWindowBytes * 1000) / elapsed);
                speedWindowStart = now;
                speedWindowBytes = 0;
            }
            if (now - lastReportAt >= 200) {
                lastReportAt = now;
                const pct = totalBytes > 0 ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : 0;
                options.onProgress?.({
                    downloadedBytes: downloaded,
                    totalBytes,
                    percent: pct,
                    speedBps: currentSpeed,
                });
            }
        });

        res.pipe(ws);
        ws.on('finish', () => {
            options.signal?.removeEventListener('abort', onAbort);
            if (!res.complete || (totalBytes > 0 && downloaded !== totalBytes)) {
                void fs.promises.rm(partFile, { force: true }).catch(() => undefined);
                reject(
                    new Error(
                        `Incomplete HTTP response stream (${downloaded}/${totalBytes > 0 ? totalBytes : '?'} bytes)`
                    )
                );
                return;
            }
            resolve();
        });
        const fail = (err: Error) => {
            options.signal?.removeEventListener('abort', onAbort);
            ws.destroy();
            void fs.promises.rm(partFile, { force: true }).catch(() => undefined);
            reject(err);
        };
        res.on('error', fail);
        ws.on('error', fail);
    });

    await fs.promises.rename(partFile, destFile);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(createAbortError());
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function downloadMultiRange(
    url: string,
    destFile: string,
    totalBytes: number,
    connections: number,
    options: DownloadOptions
): Promise<void> {
    const partFile = `${destFile}.mpart`;
    await fs.promises.mkdir(path.dirname(partFile), { recursive: true });
    const fh = await fs.promises.open(partFile, 'w');

    // 本轮并发下载独立子 AbortController：任一分块彻底失败退出时立即中断所有兄弟连接，杜绝旧流继续上报进度导致回退跳变
    const attemptAbort = new AbortController();
    let attemptClosed = false;
    const onParentAbort = () => attemptAbort.abort();
    if (options.signal?.aborted) {
        attemptAbort.abort();
    } else {
        options.signal?.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
        await fh.truncate(totalBytes);

        const chunkCount = Math.max(1, Math.min(connections, Math.ceil(totalBytes / (4 * 1024 * 1024))));
        const baseChunkSize = Math.floor(totalBytes / chunkCount);
        const ranges: Array<{ start: number; end: number }> = [];
        for (let i = 0; i < chunkCount; i++) {
            const start = i * baseChunkSize;
            const end = i === chunkCount - 1 ? totalBytes - 1 : (i + 1) * baseChunkSize - 1;
            ranges.push({ start, end });
        }

        let downloaded = 0;
        let lastReportAt = Date.now();
        let speedWindowStart = Date.now();
        let speedWindowBytes = 0;
        let currentSpeed = 0;
        const maxChunkRetries = 4;

        await Promise.all(
            ranges.map(async ({ start, end }) => {
                let writePos = start;
                let attempt = 0;

                while (writePos <= end) {
                    if (options.signal?.aborted) {
                        throw createAbortError();
                    }
                    if (attemptAbort.signal.aborted) {
                        throw new Error('Sibling range aborted');
                    }

                    try {
                        const reqStart = writePos;
                        const res = await openHttpStream(url, {
                            method: 'GET',
                            headers: { Range: `bytes=${reqStart}-${end}` },
                            timeoutMs: 35_000,
                            signal: attemptAbort.signal,
                        });
                        if (
                            res.statusCode !== 206 ||
                            !isValidContentRange(
                                res.headers['content-range'],
                                res.headers['content-length'],
                                reqStart,
                                end,
                                totalBytes
                            )
                        ) {
                            res.destroy();
                            throw new Error(`Invalid Content-Range response (${res.statusCode})`);
                        }

                        await new Promise<void>((resolve, reject) => {
                            let writeChain = Promise.resolve();
                            res.on('data', (chunk: Buffer) => {
                                if (attemptClosed) {
                                    return;
                                }
                                const offset = writePos;
                                writePos += chunk.length;
                                downloaded += chunk.length;
                                speedWindowBytes += chunk.length;

                                const now = Date.now();
                                const elapsed = now - speedWindowStart;
                                if (elapsed >= 600) {
                                    currentSpeed = Math.round((speedWindowBytes * 1000) / elapsed);
                                    speedWindowStart = now;
                                    speedWindowBytes = 0;
                                }
                                if (!attemptClosed && now - lastReportAt >= 200) {
                                    lastReportAt = now;
                                    options.onProgress?.({
                                        downloadedBytes: downloaded,
                                        totalBytes,
                                        percent: Math.min(100, Math.round((downloaded / totalBytes) * 100)),
                                        speedBps: currentSpeed,
                                    });
                                }

                                writeChain = writeChain.then(async () => {
                                    if (!attemptClosed) {
                                        await fh.write(chunk, 0, chunk.length, offset);
                                    }
                                });
                                writeChain.catch(err => {
                                    res.destroy(err);
                                    reject(err);
                                });
                            });
                            res.on('end', () => {
                                writeChain.then(resolve, reject);
                            });
                            res.on('error', reject);
                        });

                        if (writePos !== end + 1) {
                            throw new Error(`Incomplete range chunk (${writePos - start}/${end - start + 1})`);
                        }
                    } catch (chunkErr) {
                        if (options.signal?.aborted || (chunkErr as Error)?.name === 'AbortError') {
                            if (options.signal?.aborted) {
                                throw createAbortError();
                            }
                            throw chunkErr;
                        }
                        attempt += 1;
                        if (attempt > maxChunkRetries || attemptAbort.signal.aborted) {
                            attemptClosed = true;
                            attemptAbort.abort();
                            throw chunkErr;
                        }
                        await delay(500 * attempt, attemptAbort.signal);
                    }
                }
            })
        );
    } catch (err) {
        attemptClosed = true;
        attemptAbort.abort();
        options.signal?.removeEventListener('abort', onParentAbort);
        await fh.close().catch(() => undefined);
        await fs.promises.rm(partFile, { force: true }).catch(() => undefined);
        throw err;
    }

    attemptClosed = true;
    options.signal?.removeEventListener('abort', onParentAbort);
    await fh.close();
    await fs.promises.rename(partFile, destFile);
}

export async function downloadWithMirrorFallback(
    candidateUrls: readonly string[],
    destFile: string,
    minValidBytes: number,
    options: DownloadOptions = {}
): Promise<string> {
    const connections = Math.max(1, Math.min(12, options.connections ?? 6));
    const errors: string[] = [];

    for (const url of candidateUrls) {
        if (options.signal?.aborted) {
            throw createAbortError();
        }
        try {
            const probe = await probeHeadOrRange(url, options.signal);
            if (probe.acceptRanges && probe.totalBytes >= 8 * 1024 * 1024 && connections > 1) {
                try {
                    await downloadMultiRange(url, destFile, probe.totalBytes, connections, options);
                } catch (multiErr) {
                    if ((multiErr as Error)?.name === 'AbortError') {
                        throw multiErr;
                    }
                    await downloadSingleStream(url, destFile, probe.totalBytes, options);
                }
            } else {
                await downloadSingleStream(url, destFile, probe.totalBytes, options);
            }

            const stat = await fs.promises.stat(destFile);
            if (stat.size < minValidBytes) {
                await fs.promises.rm(destFile, { force: true }).catch(() => undefined);
                throw new Error(`File too small (${stat.size} < ${minValidBytes})`);
            }
            options.onProgress?.({
                downloadedBytes: stat.size,
                totalBytes: stat.size,
                percent: 100,
                speedBps: 0,
            });
            return url;
        } catch (err) {
            if ((err as Error)?.name === 'AbortError') {
                throw err;
            }
            errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    throw new Error(`All download mirrors failed:\n${errors.join('\n')}`);
}

export async function extractZipArchive(
    zipPath: string,
    destDir: string,
    signal?: AbortSignal
): Promise<void> {
    if (signal?.aborted) {
        throw createAbortError();
    }
    await fs.promises.mkdir(destDir, { recursive: true });

    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const tarExe = path.join(sysRoot, 'System32', 'tar.exe');
    const useTar = process.platform === 'win32' && fs.existsSync(tarExe);

    await new Promise<void>((resolve, reject) => {
        const child = useTar
            ? cp.spawn(tarExe, ['-xf', zipPath, '-C', destDir], {
                  windowsHide: true,
                  stdio: ['ignore', 'pipe', 'pipe'],
              })
            : cp.spawn(
                  'powershell.exe',
                  [
                      '-NoProfile',
                      '-NonInteractive',
                      '-ExecutionPolicy',
                      'Bypass',
                      '-Command',
                      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}')`,
                  ],
                  {
                      windowsHide: true,
                      stdio: ['ignore', 'pipe', 'pipe'],
                  }
              );

        let stderr = '';
        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderr.length < 16384) {
                stderr += chunk.toString('utf8');
            }
        });

        const onAbort = () => {
            child.kill();
            reject(createAbortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        child.once('error', err => {
            signal?.removeEventListener('abort', onAbort);
            reject(err);
        });
        child.once('close', code => {
            signal?.removeEventListener('abort', onAbort);
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`Archive extraction failed (exit ${code}): ${stderr.trim()}`));
            }
        });
    });
}

/**
 * 裁剪 emulator 目录中在 Windows x86_64 上永不使用到的异构 QEMU 目标二进制（节省约 350~420 MB 空间）。
 */
export async function slimEmulatorDirectory(emulatorDir: string): Promise<number> {
    const qemuWinDir = path.join(emulatorDir, 'qemu', 'windows-x86_64');
    if (!fs.existsSync(qemuWinDir)) {
        return 0;
    }
    let savedBytes = 0;
    const entries = await fs.promises.readdir(qemuWinDir);
    for (const name of entries) {
        if (
            /^qemu-system-(aarch64|armel|i386)/i.test(name) &&
            /\.exe$/i.test(name)
        ) {
            const full = path.join(qemuWinDir, name);
            try {
                const st = await fs.promises.stat(full);
                await fs.promises.rm(full, { force: true });
                savedBytes += st.size;
            } catch {
                // ignore
            }
        }
    }
    return savedBytes;
}
