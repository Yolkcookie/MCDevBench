import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import test from 'node:test';
import { clearMcdkTempCacheAndLogs, removeTreeNoFollowLinks } from './tempCacheCleaner';

test('removeTreeNoFollowLinks removes Windows directory junctions without deleting target files', async () => {
    const sandbox = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcdev-cleaner-link-'));
    try {
        const realModDir = path.join(sandbox, 'real-user-mod');
        const laneDir = path.join(sandbox, 'lane-temp');
        const junctionPath = path.join(laneDir, 'mounted-mod');
        await fs.promises.mkdir(realModDir, { recursive: true });
        await fs.promises.mkdir(laneDir, { recursive: true });

        const preciousFile = path.join(realModDir, 'modMain.py');
        await fs.promises.writeFile(preciousFile, 'print("do not delete")\n', 'utf8');
        await fs.promises.writeFile(path.join(laneDir, 'lane.log'), 'temp log data', 'utf8');

        await fs.promises.symlink(
            realModDir,
            junctionPath,
            process.platform === 'win32' ? 'junction' : 'dir'
        );

        const stats = await removeTreeNoFollowLinks(laneDir);
        assert.equal(fs.existsSync(laneDir), false);
        assert.ok(stats.removedFiles >= 1);
        // 被 Junction 指向的真实用户模组文件必须 100% 完好无损
        assert.equal(fs.existsSync(preciousFile), true);
        assert.equal(await fs.promises.readFile(preciousFile, 'utf8'), 'print("do not delete")\n');
    } finally {
        await fs.promises.rm(sandbox, { recursive: true, force: true });
    }
});

test('clearMcdkTempCacheAndLogs purges temp caches while preserving configs and paired devices', async () => {
    const sandbox = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcdev-cleaner-all-'));
    try {
        const fakeLocalAppData = path.join(sandbox, 'LocalAppData');
        const fakeUserProfile = path.join(sandbox, 'UserProfile');
        const fakeTmp = path.join(sandbox, 'Temp');
        const workspace = path.join(sandbox, 'Workspace');

        // 1. 构造 %LOCALAPPDATA%\MCDevBench 临时文件及旧版 %LOCALAPPDATA%\mcdk 遗留文件
        const runtimeFile = path.join(fakeLocalAppData, 'MCDevBench', 'runtime', 'runtime-abc.json');
        const sessionLog = path.join(fakeLocalAppData, 'MCDevBench', 'projects', 'p1', 'sessions', 'main.log');
        const legacyMcdkFile = path.join(fakeLocalAppData, 'mcdk', 'popout-profile', 'old.tmp');
        const legacyNlkFile = path.join(fakeLocalAppData, 'NetherLink', 'daemon.log');
        await fs.promises.mkdir(path.dirname(runtimeFile), { recursive: true });
        await fs.promises.mkdir(path.dirname(sessionLog), { recursive: true });
        await fs.promises.mkdir(path.dirname(legacyMcdkFile), { recursive: true });
        await fs.promises.mkdir(path.dirname(legacyNlkFile), { recursive: true });
        await fs.promises.writeFile(runtimeFile, '{}', 'utf8');
        await fs.promises.writeFile(sessionLog, 'log line 1\n', 'utf8');
        await fs.promises.writeFile(legacyMcdkFile, 'old', 'utf8');
        await fs.promises.writeFile(legacyNlkFile, 'old log', 'utf8');

        // 2. 构造 NetherLink 目录（logs/cache 应被清理，devices.json 必须保留）
        const nlkHome = path.join(fakeLocalAppData, 'MCDevBench', 'NetherLink');
        const nlkDevices = path.join(nlkHome, 'devices.json');
        const nlkLog = path.join(nlkHome, 'logs', 'nlk-1.log');
        const nlkCache = path.join(nlkHome, 'cache', 'sync-hashes.txt');
        await fs.promises.mkdir(path.dirname(nlkLog), { recursive: true });
        await fs.promises.mkdir(path.dirname(nlkCache), { recursive: true });
        await fs.promises.writeFile(nlkDevices, '{"devices":[{"id":"phone-1"}]}', 'utf8');
        await fs.promises.writeFile(nlkLog, 'nlk log', 'utf8');
        await fs.promises.writeFile(nlkCache, 'hashes', 'utf8');

        // 3. 构造工作区（reviews/profiles/.netherlink 应被清理，.mcdev.json 与 debug-functions.json 必须保留）
        const mcdevJson = path.join(workspace, '.mcdev.json');
        const debugFuncs = path.join(workspace, '.mcdev', 'debug-functions.json');
        const reviewReport = path.join(workspace, '.mcdev', 'reviews', 'python-review.md');
        const profileSvg = path.join(workspace, '.mcdev', 'profiles', 'cpu.svg');
        const nlkShot = path.join(workspace, '.netherlink', 'shots', 'shot-1.png');
        await fs.promises.mkdir(path.dirname(debugFuncs), { recursive: true });
        await fs.promises.mkdir(path.dirname(reviewReport), { recursive: true });
        await fs.promises.mkdir(path.dirname(profileSvg), { recursive: true });
        await fs.promises.mkdir(path.dirname(nlkShot), { recursive: true });
        await fs.promises.writeFile(mcdevJson, '{"world_name":"demo"}', 'utf8');
        await fs.promises.writeFile(debugFuncs, '{"functions":[]}', 'utf8');
        await fs.promises.writeFile(reviewReport, '# report', 'utf8');
        await fs.promises.writeFile(profileSvg, '<svg/>', 'utf8');
        await fs.promises.writeFile(nlkShot, 'png', 'utf8');

        // 4. 构造 %TEMP% 下的临时目录
        const tempShots = path.join(fakeTmp, 'mcdk-netherlink-shots', 'frame-1.jpg');
        const tempTracy = path.join(fakeTmp, 'mcdev-native-profile-123', 'capture.tracy');
        await fs.promises.mkdir(path.dirname(tempShots), { recursive: true });
        await fs.promises.mkdir(path.dirname(tempTracy), { recursive: true });
        await fs.promises.writeFile(tempShots, 'jpg', 'utf8');
        await fs.promises.writeFile(tempTracy, 'tracy', 'utf8');

        const stats = await clearMcdkTempCacheAndLogs({
            workspaceRoots: [workspace],
            hasRunningPcGames: false,
            tmpDir: fakeTmp,
            env: {
                LOCALAPPDATA: fakeLocalAppData,
                USERPROFILE: fakeUserProfile,
                NLK_HOME: nlkHome,
            },
        });

        assert.ok(stats.removedFiles >= 7);
        assert.equal(fs.existsSync(runtimeFile), false);
        assert.equal(fs.existsSync(sessionLog), false);
        if (process.platform === 'win32') {
            assert.equal(fs.existsSync(path.join(fakeLocalAppData, 'mcdk')), false);
            assert.equal(fs.existsSync(path.join(fakeLocalAppData, 'NetherLink')), false);
        }
        assert.equal(fs.existsSync(nlkLog), false);
        assert.equal(fs.existsSync(nlkCache), false);
        assert.equal(fs.existsSync(reviewReport), false);
        assert.equal(fs.existsSync(profileSvg), false);
        assert.equal(fs.existsSync(nlkShot), false);
        assert.equal(fs.existsSync(tempShots), false);
        assert.equal(fs.existsSync(tempTracy), false);

        // 受保护的用户配置与已配对设备凭据必须完好保留
        assert.equal(fs.existsSync(nlkDevices), true);
        assert.equal(fs.existsSync(mcdevJson), true);
        assert.equal(fs.existsSync(debugFuncs), true);
    } finally {
        await fs.promises.rm(sandbox, { recursive: true, force: true });
    }
});
