import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
    MCDEVBENCH_RELEASES_URL,
    checkLatestGithubRelease,
    downloadGithubReleaseAssetToFile,
    evaluateGithubReleasePayload,
    normalizeReleaseTagToSemver,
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
    assert.equal(result.latestVersion, '0.4.0');
    assert.equal(result.vsixAsset?.name, 'MCDevBench-0.4.0.vsix');
    assert.equal(result.apkAsset?.name, 'MCDevBench-0.4.0.apk');
});

test('evaluateGithubReleasePayload marks equal or older release as up_to_date', () => {
    const same = evaluateGithubReleasePayload({ tag_name: 'v0.3.0' }, '0.3.0');
    assert.equal(same.status, 'up_to_date');

    const older = evaluateGithubReleasePayload({ tag_name: 'v0.2.4' }, '0.3.0');
    assert.equal(older.status, 'up_to_date');
    assert.equal(older.htmlUrl, MCDEVBENCH_RELEASES_URL);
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

test('checkLatestGithubRelease supports If-None-Match ETag conditional 304 caching', async () => {
    const etagValue = 'W/"mcdb-rel-110"';
    const releasePayload = {
        tag_name: 'v1.1.0',
        name: 'MCDevBench v1.1.0',
        html_url: 'https://github.com/Yolkcookie/MCDevBench/releases/tag/v1.1.0',
    };
    let requestCount = 0;
    let sawIfNoneMatch = '';

    const server = http.createServer((req, res) => {
        requestCount += 1;
        const inm = req.headers['if-none-match'];
        if (typeof inm === 'string') {
            sawIfNoneMatch = inm;
        }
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
        const apiUrl = `http://127.0.0.1:${port}/releases/latest`;

        let cachedPayload: unknown;
        let cachedEtag: string | undefined;

        const first = await checkLatestGithubRelease({
            currentVersion: '1.0.0',
            apiUrl,
            onRawPayload: (payload, etag) => {
                cachedPayload = payload;
                cachedEtag = etag;
            },
        });
        assert.equal(first.status, 'update_available');
        assert.equal(first.latestVersion, '1.1.0');
        assert.equal(first.etag, etagValue);
        assert.equal(first.notModified, undefined);
        assert.equal(cachedEtag, etagValue);

        const second = await checkLatestGithubRelease({
            currentVersion: '1.0.0',
            apiUrl,
            etag: cachedEtag,
            cachedPayload,
        });
        assert.equal(requestCount, 2);
        assert.equal(sawIfNoneMatch, etagValue);
        assert.equal(second.status, 'update_available');
        assert.equal(second.latestVersion, '1.1.0');
        assert.equal(second.notModified, true);
        assert.equal(second.etag, etagValue);
    } finally {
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
            }),
            'https://github.com/Yolkcookie/MCDevBench/releases/download/v1.6.0/MCDevBench-1.6.0.vsix'
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
