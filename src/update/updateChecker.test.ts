import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    MCDEVBENCH_RELEASES_URL,
    evaluateGithubReleasePayload,
    normalizeReleaseTagToSemver,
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
