import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
    compareDevpackVersion,
    computePcDevpackUpdateUiState,
    detectHighestLocalPcDevpackVersion,
    evaluateModpcChannelsPayload,
    parseDevpackVersion,
    registerFixedDriveRootsProvider,
    scanDynamicMcStudioGameInstallations,
} from './pcDevpackUpdateChecker';

test('parseDevpackVersion and compareDevpackVersion handle 4-segment NetEase game versions', () => {
    assert.deepEqual(parseDevpackVersion('3.10.0.497243'), [3, 10, 0, 497243]);
    assert.equal(parseDevpackVersion('PCLauncher_x64'), null);
    assert.equal(parseDevpackVersion('3'), null);
    assert.equal(parseDevpackVersion('3.10.0.beta1'), null);

    assert.equal(compareDevpackVersion('3.10.0.467018', '3.10.0.497243'), -1);
    assert.equal(compareDevpackVersion('3.10.0.497243', '3.11.0.499929'), -1);
    assert.equal(compareDevpackVersion('3.11.0.499929', '3.11.0.499929'), 0);
    assert.equal(compareDevpackVersion('3.11.0.500001', '3.11.0.499929'), 1);
});

test('evaluateModpcChannelsPayload unifies stable and beta tracks and excludes launcher_x64 and unavailable entries', () => {
    const betaHigherPayload = {
        active_channels: {
            stable_new: '3.10.0.497243',
            stable: '3.10.0.497243',
            beta: '3.11.0.499929',
            launcher_x64: '9.99.9.999999',
        },
        tracks: {
            launcher_x64: {
                recommended_version: '9.99.9.999999',
                versions: [
                    {
                        version: '9.99.9.999999',
                        available: true,
                    },
                ],
            },
            stable: {
                recommended_version: '3.10.0.497243',
                versions: [
                    {
                        version: '3.10.0.497243',
                        md5: '854a33cc9943d08c71f5467ce35fe3c4',
                        available: true,
                    },
                    {
                        version: '3.12.0.999999',
                        md5: '11111111111111111111111111111111',
                        available: false,
                    },
                ],
            },
            beta: {
                recommended_version: '3.11.0.499929',
                versions: [
                    {
                        version: '3.11.0.499929',
                        md5: '4104f75d7bdfe088728c8169e498adf9',
                        available: true,
                    },
                ],
            },
        },
    };

    const res1 = evaluateModpcChannelsPayload(betaHigherPayload);
    assert.equal(res1.latestVersion, '3.11.0.499929');
    assert.equal(res1.latestTrack, 'beta');
    assert.equal(res1.md5ToVersion.get('854a33cc9943d08c71f5467ce35fe3c4'), '3.10.0.497243');
    assert.equal(res1.md5ToVersion.get('4104f75d7bdfe088728c8169e498adf9'), '3.11.0.499929');

    const stableHigherPayload = {
        tracks: {
            stable: {
                versions: [{ version: '3.11.0.520100', available: true }],
            },
            beta: {
                versions: [{ version: '3.11.0.499929', available: true }],
            },
        },
    };
    const res2 = evaluateModpcChannelsPayload(stableHigherPayload);
    assert.equal(res2.latestVersion, '3.11.0.520100');
    assert.equal(res2.latestTrack, 'stable');
});

test('detectHighestLocalPcDevpackVersion scans directory versions and resolves custom exe via patch.json MD5', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcdb-devpack-test-'));
    try {
        const gameRoot = path.join(tmpRoot, 'MCStudioDownload', 'game', 'MinecraftPE_Netease');
        const v1Dir = path.join(gameRoot, '3.10.0.467018');
        const v2Dir = path.join(gameRoot, '3.10.0.497243');
        await fs.promises.mkdir(v1Dir, { recursive: true });
        await fs.promises.mkdir(v2Dir, { recursive: true });
        await fs.promises.writeFile(path.join(v1Dir, 'Minecraft.Windows.exe'), 'stub1');
        await fs.promises.writeFile(path.join(v2Dir, 'Minecraft.Windows.exe'), 'stub2');

        const scanOnly = await detectHighestLocalPcDevpackVersion({
            candidateRoots: [gameRoot],
        });
        assert.equal(scanOnly.highestVersion, '3.10.0.497243');
        assert.equal(scanOnly.installations.length, 2);
        assert.equal(scanOnly.installations[0].version, '3.10.0.497243');

        // 模拟自定义重命名目录下的开发包，通过 patch.json MD5 反查出更高版本 3.11.0.499929
        const customDir = path.join(tmpRoot, 'CustomModPcFolder');
        await fs.promises.mkdir(customDir, { recursive: true });
        const customExe = path.join(customDir, 'Minecraft.Windows.exe');
        const patchContent = '{"dirs":["data"],"files":{}}';
        const patchMd5 = crypto.createHash('md5').update(patchContent).digest('hex').toLowerCase();
        await fs.promises.writeFile(customExe, 'stub-custom');
        await fs.promises.writeFile(path.join(customDir, 'patch.json'), patchContent);

        const md5Map = new Map<string, string>([[patchMd5, '3.11.0.499929']]);
        const withCustom = await detectHighestLocalPcDevpackVersion({
            candidateRoots: [gameRoot],
            customExecutablePaths: [customExe],
            md5ToVersion: md5Map,
        });
        assert.equal(withCustom.highestVersion, '3.11.0.499929');
    } finally {
        await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('computePcDevpackUpdateUiState enforces New badge session click, dismissible banner, and hide setting', () => {
    // 1. 检测到新版本且用户尚未点击 New
    const initial = computePcDevpackUpdateUiState({
        notificationsDisabled: false,
        latestRemoteVersion: '3.11.0.499929',
        highestLocalVersion: '3.10.0.497243',
    });
    assert.deepEqual(initial, {
        hasUpdate: true,
        latestVersion: '3.11.0.499929',
        localVersion: '3.10.0.497243',
        showNewBadge: true,
        showMessageBanner: false,
    });

    // 2. 用户点击红色 New 图标：New 图标消失（仅本次），下方展开绿色消息框
    const afterClickBadge = computePcDevpackUpdateUiState({
        notificationsDisabled: false,
        latestRemoteVersion: '3.11.0.499929',
        highestLocalVersion: '3.10.0.497243',
        badgeClickedForVersion: '3.11.0.499929',
    });
    assert.equal(afterClickBadge.showNewBadge, false);
    assert.equal(afterClickBadge.showMessageBanner, true);

    // 3. 用户点击绿色消息框关闭按钮：后台轮询或折叠重开均保持关闭不复弹
    const afterDismissBanner = computePcDevpackUpdateUiState({
        notificationsDisabled: false,
        latestRemoteVersion: '3.11.0.499929',
        highestLocalVersion: '3.10.0.497243',
        badgeClickedForVersion: '3.11.0.499929',
        bannerDismissedForVersion: '3.11.0.499929',
    });
    assert.equal(afterDismissBanner.showNewBadge, false);
    assert.equal(afterDismissBanner.showMessageBanner, false);

    // 4. 远端在运行期间发布了更新的下一版本：重新显示红色 New 图标
    const newerPublished = computePcDevpackUpdateUiState({
        notificationsDisabled: false,
        latestRemoteVersion: '3.11.0.510000',
        highestLocalVersion: '3.10.0.497243',
        badgeClickedForVersion: '3.11.0.499929',
        bannerDismissedForVersion: '3.11.0.499929',
    });
    assert.equal(newerPublished.showNewBadge, true);
    assert.equal(newerPublished.showMessageBanner, false);

    // 5. 用户已更新到最新版：不显示 New 图标与消息框
    const upToDate = computePcDevpackUpdateUiState({
        notificationsDisabled: false,
        latestRemoteVersion: '3.11.0.499929',
        highestLocalVersion: '3.11.0.499929',
    });
    assert.equal(upToDate.hasUpdate, false);
    assert.equal(upToDate.showNewBadge, false);
    assert.equal(upToDate.showMessageBanner, false);

    // 6. 开启“不显示更新通知”设置后：一律不显示
    const disabled = computePcDevpackUpdateUiState({
        notificationsDisabled: true,
        latestRemoteVersion: '3.11.0.499929',
        highestLocalVersion: '3.10.0.497243',
    });
    assert.equal(disabled.hasUpdate, false);
    assert.equal(disabled.showNewBadge, false);
    assert.equal(disabled.showMessageBanner, false);

    // 7. 用户在下拉框主动点击“检查更新”：即使开启了隐藏自动通知，也应直接展开可关闭更新横幅，并在检查期间标记 checking
    const checkingInFlight = computePcDevpackUpdateUiState({
        notificationsDisabled: true,
        latestRemoteVersion: null,
        highestLocalVersion: '3.10.0.497243',
        checking: true,
    });
    assert.equal(checkingInFlight.checking, true);
    assert.equal(checkingInFlight.hasUpdate, false);

    const manualRevealed = computePcDevpackUpdateUiState({
        notificationsDisabled: true,
        latestRemoteVersion: '3.11.0.499929',
        highestLocalVersion: '3.10.0.497243',
        manualRevealForVersion: '3.11.0.499929',
    });
    assert.equal(manualRevealed.hasUpdate, true);
    assert.equal(manualRevealed.showNewBadge, false);
    assert.equal(manualRevealed.showMessageBanner, true);

    const manualDismissed = computePcDevpackUpdateUiState({
        notificationsDisabled: true,
        latestRemoteVersion: '3.11.0.499929',
        highestLocalVersion: '3.10.0.497243',
        manualRevealForVersion: '3.11.0.499929',
        bannerDismissedForVersion: '3.11.0.499929',
    });
    assert.equal(manualDismissed.hasUpdate, false);
    assert.equal(manualDismissed.showMessageBanner, false);
});

test('scanDynamicMcStudioGameInstallations uses registered DRIVE_FIXED provider instead of blind 26-drive sweep', async () => {
    const tmpDriveRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcdb-fixed-drive-'));
    try {
        const verDir = path.join(tmpDriveRoot, 'MCStudioDownload', 'game', 'MinecraftPE_Netease', '3.11.0.499929');
        await fs.promises.mkdir(verDir, { recursive: true });
        await fs.promises.writeFile(path.join(verDir, 'Minecraft.Windows.exe'), 'stub');

        let providerCalls = 0;
        registerFixedDriveRootsProvider(async () => {
            providerCalls += 1;
            return [tmpDriveRoot];
        });

        const foundFirst = await scanDynamicMcStudioGameInstallations({ bypassCache: true });
        if (process.platform === 'win32') {
            assert.equal(providerCalls, 1);
            assert.equal(foundFirst.length, 1);
            assert.equal(foundFirst[0].version, '3.11.0.499929');

            // 5 秒 TTL 内二次默认调用直接命中内存缓存，不重复扫盘
            const foundCached = await scanDynamicMcStudioGameInstallations();
            assert.equal(providerCalls, 1);
            assert.equal(foundCached.length, 1);
        }
    } finally {
        registerFixedDriveRootsProvider(undefined);
        await fs.promises.rm(tmpDriveRoot, { recursive: true, force: true });
    }
});
