import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
    MCDEVBENCH_GITEE_RELEASES_URL,
    MCDEVBENCH_GITEE_URL,
    MCDEVBENCH_RELEASES_URL,
    checkLatestGiteeRelease,
    checkLatestGithubRelease,
    checkLatestRelease,
    downloadGithubReleaseAssetToFile,
    evaluateGiteeReleasePayload,
    evaluateGithubReleasePayload,
    mergePlatformUpdateCheckResults,
    normalizeReleaseTagToSemver,
    resolveReleaseVsixDownloadCandidates,
    resolveReleaseVsixDownloadUrl,
    shouldNotifyExtensionUpdate,
} from './updateChecker';

test('normalizeReleaseTagToSemver strips v/release prefixes and preserves prerelease suffix', () => {
    assert.equal(normalizeReleaseTagToSemver('v0.3.0'), '0.3.0');
    assert.equal(normalizeReleaseTagToSemver('release-1.2.4-beta.1'), '1.2.4-beta.1');
    assert.equal(normalizeReleaseTagToSemver('0.2.4'), '0.2.4');
    assert.equal(normalizeReleaseTagToSemver('invalid'), null);
});

test('evaluateGithubReleasePayload detects newer release and extracts VSIX/APK assets', () => {
    const result = evaluateGithubReleasePayload(
        {
            tag_name: 'v0.4.0',
            name: 'MCDevBench v0.4.0',
            body: '全新手机端连接器界面',
            html_url: 'https://github.com/Yolkcookie/MCDevBench/releases/tag/v0.4.0',
            assets: [
                {
                    name: 'MCDevBench-0.4.0.vsix',
                    browser_download_url: 'https://github.com/Yolkcookie/MCDevBench/releases/download/v0.4.0/MCDevBench-0.4.0.vsix',
                    size: 10485760,
                },
                {
                    name: 'MCDevBench-0.4.0.apk',
                    browser_download_url: 'https://github.com/Yolkcookie/MCDevBench/releases/download/v0.4.0/MCDevBench-0.4.0.apk',
                    size: 1120000,
                },
            ],
        },
        '0.3.0'
    );

    assert.equal(result.status, 'update_available');
    assert.equal(result.source, 'github');
    assert.equal(result.latestVersion, '0.4.0');
    assert.equal(result.vsixAsset?.name, 'MCDevBench-0.4.0.vsix');
    assert.equal(result.apkAsset?.name, 'MCDevBench-0.4.0.apk');
});

test('evaluateGiteeReleasePayload handles Gitee v5 schema without html_url/size and ignores source archives', () => {
    const result = evaluateGiteeReleasePayload(
        {
            id: 90123,
            tag_name: 'v1.7.0',
            name: 'MCDevBench v1.7.0',
            body: '新增 GitHub 与 Gitee 双平台检查更新',
            created_at: '2027-01-01T16:00:00+08:00',
            assets: [
                {
                    name: 'v1.7.0.zip',
                    browser_download_url: 'https://gitee.com/Yolkcookie/mcdev-bench/archive/refs/tags/v1.7.0.zip',
                },
                {
                    name: 'v1.7.0.tar.gz',
                    browser_download_url: 'https://gitee.com/Yolkcookie/mcdev-bench/archive/refs/tags/v1.7.0.tar.gz',
                },
                {
                    name: 'MCDevBench-1.7.0.vsix',
                    browser_download_url:
                        'https://gitee.com/Yolkcookie/mcdev-bench/releases/download/v1.7.0/MCDevBench-1.7.0.vsix',
                },
                {
                    name: 'MCDevBench-1.7.0.apk',
                    browser_download_url:
                        'https://gitee.com/Yolkcookie/mcdev-bench/releases/download/v1.7.0/MCDevBench-1.7.0.apk',
                },
            ],
        },
        '1.6.0'
    );

    assert.equal(result.status, 'update_available');
    assert.equal(result.source, 'gitee');
    assert.equal(result.latestVersion, '1.7.0');
    assert.equal(result.htmlUrl, `${MCDEVBENCH_GITEE_URL}/releases/tag/v1.7.0`);
    assert.equal(result.publishedAt, '2027-01-01T16:00:00+08:00');
    assert.equal(result.vsixAsset?.name, 'MCDevBench-1.7.0.vsix');
    assert.equal(result.vsixAsset?.sizeBytes, 0);
    assert.equal(result.apkAsset?.name, 'MCDevBench-1.7.0.apk');
});

test('evaluateGithubReleasePayload marks equal or older release as up_to_date', () => {
    const same = evaluateGithubReleasePayload({ tag_name: 'v0.3.0' }, '0.3.0');
    assert.equal(same.status, 'up_to_date');

    const older = evaluateGithubReleasePayload({ tag_name: 'v0.2.4' }, '0.3.0');
    assert.equal(older.status, 'up_to_date');
    assert.equal(older.htmlUrl, 'https://github.com/Yolkcookie/MCDevBench/releases/tag/v0.2.4');

    const missingTag = evaluateGithubReleasePayload({ name: 'bad' }, '0.3.0');
    assert.equal(missingTag.status, 'no_release_published');
    assert.equal(missingTag.htmlUrl, MCDEVBENCH_RELEASES_URL);
});

test('mergePlatformUpdateCheckResults prioritizes higher version, faster same-version source, and preserves error diagnostics', () => {
    const gh170 = evaluateGithubReleasePayload(
        {
            tag_name: 'v1.7.0',
            html_url: 'https://github.com/Yolkcookie/MCDevBench/releases/tag/v1.7.0',
            assets: [
                {
                    name: 'MCDevBench-1.7.0.vsix',
                    browser_download_url:
                        'https://github.com/Yolkcookie/MCDevBench/releases/download/v1.7.0/MCDevBench-1.7.0.vsix',
                    size: 1000,
                },
            ],
        },
        '1.6.0'
    );
    const gitee170 = evaluateGiteeReleasePayload(
        {
            tag_name: 'v1.7.0',
            assets: [
                {
                    name: 'MCDevBench-1.7.0.vsix',
                    browser_download_url:
                        'https://gitee.com/Yolkcookie/mcdev-bench/releases/download/v1.7.0/MCDevBench-1.7.0.vsix',
                },
            ],
        },
        '1.6.0'
    );
    const gitee180 = evaluateGiteeReleasePayload(
        {
            tag_name: 'v1.8.0',
            assets: [
                {
                    name: 'MCDevBench-1.8.0.vsix',
                    browser_download_url:
                        'https://gitee.com/Yolkcookie/mcdev-bench/releases/download/v1.8.0/MCDevBench-1.8.0.vsix',
                },
            ],
        },
        '1.6.0'
    );

    // 1. 同版本更新时优先选择先响应者，并将另一平台作为容灾备用源
    const sameVerMerged = mergePlatformUpdateCheckResults(
        [
            { source: 'gitee', result: gitee170, arrivalOrder: 0 },
            { source: 'github', result: gh170, arrivalOrder: 1 },
        ],
        '1.6.0'
    );
    assert.equal(sameVerMerged.status, 'update_available');
    assert.equal(sameVerMerged.source, 'gitee');
    assert.equal(sameVerMerged.alternateSources?.length, 1);
    assert.equal(sameVerMerged.alternateSources?.[0].source, 'github');

    const candidates = resolveReleaseVsixDownloadCandidates(sameVerMerged);
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0].source, 'gitee');
    assert.equal(candidates[1].source, 'github');

    // 2. 跨版本时更高版本胜出（即使较晚到达），且不混入旧版作为备用源
    const higherVerMerged = mergePlatformUpdateCheckResults(
        [
            { source: 'github', result: gh170, arrivalOrder: 0 },
            { source: 'gitee', result: gitee180, arrivalOrder: 1 },
        ],
        '1.6.0'
    );
    assert.equal(higherVerMerged.source, 'gitee');
    assert.equal(higherVerMerged.latestVersion, '1.8.0');
    assert.equal(higherVerMerged.alternateSources, undefined);

    // 3. Gitee 暂无公开 Release (404) + GitHub 已是最新 -> 正常返回 up_to_date
    const gitee404 = {
        status: 'no_release_published' as const,
        currentVersion: '1.6.0',
        htmlUrl: MCDEVBENCH_GITEE_RELEASES_URL,
        source: 'gitee' as const,
    };
    const ghUpToDate = evaluateGithubReleasePayload({ tag_name: 'v1.6.0' }, '1.6.0');
    const privateGiteeMerged = mergePlatformUpdateCheckResults(
        [
            { source: 'gitee', result: gitee404, arrivalOrder: 0 },
            { source: 'github', result: ghUpToDate, arrivalOrder: 1 },
        ],
        '1.6.0'
    );
    assert.equal(privateGiteeMerged.status, 'up_to_date');
    assert.equal(privateGiteeMerged.source, 'github');

    // 4. 一方 404 另一方网络错误 -> 不掩盖网络错误，返回合并诊断摘要
    const ghTimeout = {
        status: 'error' as const,
        currentVersion: '1.6.0',
        htmlUrl: MCDEVBENCH_RELEASES_URL,
        errorMessage: '连接 GitHub 超时',
        source: 'github' as const,
    };
    const mixedErr = mergePlatformUpdateCheckResults(
        [
            { source: 'gitee', result: gitee404, arrivalOrder: 0 },
            { source: 'github', result: ghTimeout, arrivalOrder: 1 },
        ],
        '1.6.0'
    );
    assert.equal(mixedErr.status, 'error');
    assert.match(mixedErr.errorMessage || '', /Gitee: 暂无公开 Release/);
    assert.match(mixedErr.errorMessage || '', /GitHub: 连接 GitHub 超时/);
});

test('shouldNotifyExtensionUpdate enforces disabled switch, session dedup, and skipped version threshold', () => {
    const updateRes = evaluateGithubReleasePayload(
        {
            tag_name: 'v1.1.0',
            html_url: 'https://github.com/Yolkcookie/MCDevBench/releases/tag/v1.1.0',
        },
        '1.0.0'
    );
    const upToDateRes = evaluateGithubReleasePayload({ tag_name: 'v1.0.0' }, '1.0.0');

    // 发现新版本且未屏蔽时应触发通知
    assert.equal(shouldNotifyExtensionUpdate({ result: updateRes }), true);

    // 已是最新版本或报错时不通知
    assert.equal(shouldNotifyExtensionUpdate({ result: upToDateRes }), false);
    assert.equal(
        shouldNotifyExtensionUpdate({
            result: {
                status: 'error',
                currentVersion: '1.0.0',
                htmlUrl: MCDEVBENCH_RELEASES_URL,
                errorMessage: 'timeout',
            },
        }),
        false
    );

    // 用户开启“不显示扩展更新通知”时不通知
    assert.equal(
        shouldNotifyExtensionUpdate({
            result: updateRes,
            notificationsDisabled: true,
        }),
        false
    );

    // 当前会话已通知过同一版本（或更高版本）时不重复弹窗
    assert.equal(
        shouldNotifyExtensionUpdate({
            result: updateRes,
            notifiedVersionInSession: '1.1.0',
        }),
        false
    );
    assert.equal(
        shouldNotifyExtensionUpdate({
            result: updateRes,
            notifiedVersionInSession: '1.0.5',
        }),
        true
    );

    // 用户点击过“忽略此版本”时不通知该版本，但后续发布更高版本 v1.2.0 时恢复通知
    assert.equal(
        shouldNotifyExtensionUpdate({
            result: updateRes,
            skippedVersion: '1.1.0',
        }),
        false
    );
    const newerRes = evaluateGithubReleasePayload({ tag_name: 'v1.2.0' }, '1.0.0');
    assert.equal(
        shouldNotifyExtensionUpdate({
            result: newerRes,
            skippedVersion: '1.1.0',
        }),
        true
    );
});

test('checkLatestGithubRelease and checkLatestGiteeRelease support If-None-Match ETag conditional 304 caching', async () => {
    const etagValue = 'W/"mcdb-rel-110"';
    const releasePayload = {
        tag_name: 'v1.1.0',
        name: 'MCDevBench v1.1.0',
        html_url: 'https://github.com/Yolkcookie/MCDevBench/releases/tag/v1.1.0',
    };
    const giteePayload = {
        tag_name: 'v1.1.0',
        name: 'MCDevBench v1.1.0',
        created_at: '2027-01-01T12:00:00+08:00',
        assets: [
            {
                name: 'MCDevBench-1.1.0.vsix',
                browser_download_url:
                    'https://gitee.com/Yolkcookie/mcdev-bench/releases/download/v1.1.0/MCDevBench-1.1.0.vsix',
            },
        ],
    };
    let ghCount = 0;
    let giteeCount = 0;
    let sawIfNoneMatch = '';
    let sawGiteeAccept = '';

    const server = http.createServer((req, res) => {
        const inm = req.headers['if-none-match'];
        if (typeof inm === 'string') {
            sawIfNoneMatch = inm;
        }
        if (req.url === '/gitee/latest') {
            giteeCount += 1;
            sawGiteeAccept = String(req.headers.accept || '');
            if (inm === etagValue) {
                res.writeHead(304, { ETag: etagValue });
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json', ETag: etagValue });
            res.end(JSON.stringify(giteePayload));
            return;
        }
        ghCount += 1;
        if (inm === etagValue) {
            res.writeHead(304, { ETag: etagValue });
            res.end();
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'application/json',
            ETag: etagValue,
        });
        res.end(JSON.stringify(releasePayload));
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const port = (server.address() as AddressInfo).port;
        const ghApiUrl = `http://127.0.0.1:${port}/releases/latest`;
        const giteeApiUrl = `http://127.0.0.1:${port}/gitee/latest`;

        let cachedPayload: unknown;
        let cachedEtag: string | undefined;

        const first = await checkLatestGithubRelease({
            currentVersion: '1.0.0',
            apiUrl: ghApiUrl,
            onRawPayload: (payload, etag) => {
                cachedPayload = payload;
                cachedEtag = etag;
            },
        });
        assert.equal(first.status, 'update_available');
        assert.equal(first.source, 'github');
        assert.equal(first.latestVersion, '1.1.0');
        assert.equal(first.etag, etagValue);
        assert.equal(first.notModified, undefined);
        assert.equal(cachedEtag, etagValue);

        const second = await checkLatestGithubRelease({
            currentVersion: '1.0.0',
            apiUrl: ghApiUrl,
            etag: cachedEtag,
            cachedPayload,
        });
        assert.equal(ghCount, 2);
        assert.equal(sawIfNoneMatch, etagValue);
        assert.equal(second.status, 'update_available');
        assert.equal(second.latestVersion, '1.1.0');
        assert.equal(second.notModified, true);
        assert.equal(second.etag, etagValue);

        // Gitee 单源 ETag 304 复用
        let cachedGiteePayload: unknown;
        let cachedGiteeEtag: string | undefined;
        const gFirst = await checkLatestGiteeRelease({
            currentVersion: '1.0.0',
            apiUrl: giteeApiUrl,
            onRawPayload: (payload, etag) => {
                cachedGiteePayload = payload;
                cachedGiteeEtag = etag;
            },
        });
        assert.equal(gFirst.status, 'update_available');
        assert.equal(gFirst.source, 'gitee');
        assert.equal(gFirst.htmlUrl, `${MCDEVBENCH_GITEE_URL}/releases/tag/v1.1.0`);
        assert.equal(sawGiteeAccept, 'application/json');

        const gSecond = await checkLatestGiteeRelease({
            currentVersion: '1.0.0',
            apiUrl: giteeApiUrl,
            etag: cachedGiteeEtag,
            cachedPayload: cachedGiteePayload,
        });
        assert.equal(giteeCount, 2);
        assert.equal(gSecond.notModified, true);
        assert.equal(gSecond.source, 'gitee');
        assert.equal(gSecond.latestVersion, '1.1.0');
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test('checkLatestRelease races GitHub & Gitee with grace window and does not prematurely abort on 404', async () => {
    const timers: NodeJS.Timeout[] = [];
    const server = http.createServer((req, res) => {
        if (req.url === '/slow-github') {
            const t = setTimeout(() => {
                if (!res.writableEnded) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ tag_name: 'v1.7.0' }));
                }
            }, 3000);
            timers.push(t);
            return;
        }
        if (req.url === '/fast-gitee') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
                JSON.stringify({
                    tag_name: 'v1.7.0',
                    assets: [
                        {
                            name: 'MCDevBench-1.7.0.vsix',
                            browser_download_url:
                                'https://gitee.com/Yolkcookie/mcdev-bench/releases/download/v1.7.0/MCDevBench-1.7.0.vsix',
                        },
                    ],
                })
            );
            return;
        }
        if (req.url === '/private-gitee-404') {
            res.writeHead(404);
            res.end();
            return;
        }
        if (req.url === '/github-170-delayed') {
            const t = setTimeout(() => {
                if (!res.writableEnded) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            tag_name: 'v1.7.0',
                            html_url: 'https://github.com/Yolkcookie/MCDevBench/releases/tag/v1.7.0',
                        })
                    );
                }
            }, 120);
            timers.push(t);
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const port = (server.address() as AddressInfo).port;

        // 1. GitHub 卡顿 3s，Gitee 毫秒返回 + 100ms 宽限窗 -> 总耗时远小于 1s 即返回 Gitee 结果
        const startAt = Date.now();
        const fastRes = await checkLatestRelease({
            currentVersion: '1.6.0',
            apiUrls: {
                github: `http://127.0.0.1:${port}/slow-github`,
                gitee: `http://127.0.0.1:${port}/fast-gitee`,
            },
            timeoutMs: 4000,
            graceWindowMs: 100,
        });
        const elapsed = Date.now() - startAt;
        assert.equal(fastRes.status, 'update_available');
        assert.equal(fastRes.source, 'gitee');
        assert.equal(fastRes.latestVersion, '1.7.0');
        assert.equal(elapsed < 1200, true, `Expected grace-window early finish (<1200ms), got ${elapsed}ms`);

        // 2. Gitee 私密仓秒回 404，不得提前截断，应完整等待 GitHub 120ms 返回 v1.7.0
        const waitGhRes = await checkLatestRelease({
            currentVersion: '1.6.0',
            apiUrls: {
                github: `http://127.0.0.1:${port}/github-170-delayed`,
                gitee: `http://127.0.0.1:${port}/private-gitee-404`,
            },
            timeoutMs: 3000,
            graceWindowMs: 50,
        });
        assert.equal(waitGhRes.status, 'update_available');
        assert.equal(waitGhRes.source, 'github');
        assert.equal(waitGhRes.latestVersion, '1.7.0');
    } finally {
        for (const t of timers) {
            clearTimeout(t);
        }
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test('downloadGithubReleaseAssetToFile follows 302 redirects, validates VSIX ZIP magic, and rejects HTML errors', async () => {
    const fakeVsixBytes = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.alloc(4096, 0x61),
    ]);

    const server = http.createServer((req, res) => {
        if (req.url === '/download/v2.0.0/MCDevBench-2.0.0.vsix') {
            res.writeHead(302, { Location: '/cdn/MCDevBench-2.0.0.vsix' });
            res.end();
            return;
        }
        if (req.url === '/cdn/MCDevBench-2.0.0.vsix') {
            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(fakeVsixBytes.length),
            });
            res.end(fakeVsixBytes);
            return;
        }
        if (req.url === '/bad.vsix') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html>Rate limited</html>');
            return;
        }
        if (req.url === '/truncated.vsix') {
            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(fakeVsixBytes.length),
            });
            res.write(fakeVsixBytes.subarray(0, 64));
            res.socket?.destroy();
            return;
        }
        if (req.url === '/short-size.vsix') {
            const shortBytes = fakeVsixBytes.subarray(0, 128);
            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(shortBytes.length),
            });
            res.end(shortBytes);
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-upd-test-'));
    try {
        const port = (server.address() as AddressInfo).port;
        const destFile = path.join(tmpDir, 'MCDevBench-2.0.0.vsix');
        let lastPct = 0;

        await downloadGithubReleaseAssetToFile({
            url: `http://127.0.0.1:${port}/download/v2.0.0/MCDevBench-2.0.0.vsix`,
            destFilePath: destFile,
            onProgress: info => {
                lastPct = info.percent;
            },
        });

        assert.equal(lastPct, 100);
        assert.deepEqual(fs.readFileSync(destFile), fakeVsixBytes);

        const badDest = path.join(tmpDir, 'bad.vsix');
        await assert.rejects(
            () =>
                downloadGithubReleaseAssetToFile({
                    url: `http://127.0.0.1:${port}/bad.vsix`,
                    destFilePath: badDest,
                }),
            /不是有效的 VSIX 安装包/
        );
        assert.equal(fs.existsSync(badDest), false);

        const truncDest = path.join(tmpDir, 'truncated.vsix');
        await assert.rejects(
            () =>
                downloadGithubReleaseAssetToFile({
                    url: `http://127.0.0.1:${port}/truncated.vsix`,
                    destFilePath: truncDest,
                }),
            /中断|不完整|aborted|hang up/i
        );
        assert.equal(fs.existsSync(truncDest), false);
        assert.equal(fs.existsSync(`${truncDest}.part`), false);

        const shortDest = path.join(tmpDir, 'short-size.vsix');
        await assert.rejects(
            () =>
                downloadGithubReleaseAssetToFile({
                    url: `http://127.0.0.1:${port}/short-size.vsix`,
                    destFilePath: shortDest,
                    expectedSizeBytes: fakeVsixBytes.length,
                }),
            /不完整|已损坏/
        );
        assert.equal(fs.existsSync(shortDest), false);
        assert.equal(fs.existsSync(`${shortDest}.part`), false);

        assert.equal(
            resolveReleaseVsixDownloadUrl({
                status: 'update_available',
                currentVersion: '1.5.0',
                latestVersion: '1.6.0',
                htmlUrl: 'https://github.com/Yolkcookie/MCDevBench/releases/tag/v1.6.0',
                source: 'github',
            }),
            'https://github.com/Yolkcookie/MCDevBench/releases/download/v1.6.0/MCDevBench-1.6.0.vsix'
        );
        assert.equal(
            resolveReleaseVsixDownloadUrl({
                status: 'update_available',
                currentVersion: '1.5.0',
                latestVersion: '1.6.0',
                htmlUrl: 'https://gitee.com/Yolkcookie/mcdev-bench/releases/tag/v1.6.0',
                source: 'gitee',
            }),
            'https://gitee.com/Yolkcookie/mcdev-bench/releases/download/v1.6.0/MCDevBench-1.6.0.vsix'
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test('Android connector UpdateChecker & SettingsActivity enforce dual GitHub/Gitee release checking', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const androidUpdateChecker = fs.readFileSync(
        path.join(
            repoRoot,
            'native',
            'netherlink',
            'android',
            'app',
            'src',
            'main',
            'java',
            'dev',
            'netherlink',
            'app',
            'UpdateChecker.java'
        ),
        'utf8'
    );
    const androidSettings = fs.readFileSync(
        path.join(
            repoRoot,
            'native',
            'netherlink',
            'android',
            'app',
            'src',
            'main',
            'java',
            'dev',
            'netherlink',
            'app',
            'SettingsActivity.java'
        ),
        'utf8'
    );

    assert.equal(androidUpdateChecker.includes('https://gitee.com/Yolkcookie/mcdev-bench'), true);
    assert.equal(
        androidUpdateChecker.includes('https://gitee.com/api/v5/repos/Yolkcookie/mcdev-bench/releases/latest'),
        true
    );
    assert.equal(androidUpdateChecker.includes('downloadApkWithFallbackAsync'), true);
    assert.equal(androidUpdateChecker.includes('magicBuf[0] != 0x50'), true);
    assert.equal(androidSettings.includes('UpdateChecker.downloadApkWithFallbackAsync'), true);
    assert.equal(androidSettings.includes('国内镜像仓库（Gitee）'), true);
});
