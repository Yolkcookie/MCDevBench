import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
    downloadWithMirrorFallback,
    isValidContentRange,
    parseWindowsArchiveFromRepoXml,
    slimEmulatorDirectory,
} from './downloader';
import {
    EXT4_BLOCK_SIZE,
    INCOMPAT_ENCRYPT,
    buildEmptyExt4Image,
    clearExt4EncryptFlag,
    hasValidExt4Superblock,
    readExt4FilesystemBytes,
    setExt4EncryptFlag,
} from './userdataExt4';
import {
    buildAndroidBootRepairShellCommand,
    buildAndroidProvisionSettingsCommand,
    buildEmulatorLaunchArgs,
    buildPostBootAppRepairShellCommand,
    computeEmulatorRotateSteps,
    detectZygoteCrashProgress,
    diagnoseAndroidBootCrashLog,
    diagnosePostBootAppCrashLog,
    needsEmulatorChineseLocaleSetup,
    parseEmulatorAccelerationQuadrant,
} from './bootRepair';

test('buildEmptyExt4Image creates a valid 4KB-block ext4 image and toggles FBE encrypt flag', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-ext4-test-'));
    const imgPath = path.join(tmpDir, 'userdata-qemu.img');
    try {
        const buf = buildEmptyExt4Image({ sizeMB: 16, encrypt: false });
        assert.equal(buf.length, 16 * 1024 * 1024);
        assert.equal(buf.length % EXT4_BLOCK_SIZE, 0);
        fs.writeFileSync(imgPath, buf);

        assert.equal(hasValidExt4Superblock(imgPath), true);
        assert.equal(readExt4FilesystemBytes(imgPath), 16 * 1024 * 1024);

        const incompatBefore = fs.readFileSync(imgPath).readUInt32LE(1024 + 0x60);
        assert.equal((incompatBefore & INCOMPAT_ENCRYPT) !== 0, false);

        setExt4EncryptFlag(imgPath);
        const incompatWithEnc = fs.readFileSync(imgPath).readUInt32LE(1024 + 0x60);
        assert.equal((incompatWithEnc & INCOMPAT_ENCRYPT) !== 0, true);

        clearExt4EncryptFlag(imgPath);
        const incompatCleared = fs.readFileSync(imgPath).readUInt32LE(1024 + 0x60);
        assert.equal((incompatCleared & INCOMPAT_ENCRYPT) !== 0, false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('parseWindowsArchiveFromRepoXml selects stable Windows x64 archives and skips beta channels', () => {
    const sampleXml = `
        <sdk:sdk-repository>
            <remotePackage path="emulator">
                <channelRef ref="channel-0"/>
                <archives>
                    <archive>
                        <host-os>linux</host-os>
                        <complete><url>emulator-linux_x64-12000000.zip</url></complete>
                    </archive>
                    <archive>
                        <host-os>windows</host-os>
                        <complete><url>emulator-windows_x64-12000000.zip</url></complete>
                    </archive>
                </archives>
            </remotePackage>
            <remotePackage path="emulator">
                <channelRef ref="channel-2"/>
                <archives>
                    <archive>
                        <host-os>windows</host-os>
                        <complete><url>emulator-windows_x64-99999999-canary.zip</url></complete>
                    </archive>
                </archives>
            </remotePackage>
            <remotePackage path="system-images;android-35;google_apis;x86_64">
                <channelRef ref="channel-0"/>
                <archives>
                    <archive>
                        <complete><url>x86_64-35_r09.zip</url></complete>
                    </archive>
                </archives>
            </remotePackage>
        </sdk:sdk-repository>
    `;

    assert.equal(
        parseWindowsArchiveFromRepoXml(sampleXml, 'emulator'),
        'emulator-windows_x64-12000000.zip'
    );
    assert.equal(
        parseWindowsArchiveFromRepoXml(
            sampleXml,
            'system-images;android-35;google_apis;x86_64',
            'sys-img/google_apis/'
        ),
        'sys-img/google_apis/x86_64-35_r09.zip'
    );
});

test('isValidContentRange strictly validates byte offsets and total length', () => {
    assert.equal(isValidContentRange('bytes 0-1023/4096', '1024', 0, 1023, 4096), true);
    assert.equal(isValidContentRange('bytes 0-4095/4096', '4096', 0, 1023, 4096), false);
    assert.equal(isValidContentRange('bytes 0-1023/9999', '1024', 0, 1023, 4096), false);
    assert.equal(isValidContentRange(undefined, '1024', 0, 1023, 4096), false);
});

test('slimEmulatorDirectory removes unused foreign-arch QEMU binaries while keeping x86_64', async () => {
    const tmpEmu = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-slim-test-'));
    const qemuDir = path.join(tmpEmu, 'qemu', 'windows-x86_64');
    fs.mkdirSync(qemuDir, { recursive: true });

    try {
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-x86_64.exe'), 'keep-me');
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-x86_64-headless.exe'), 'keep-headless');
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-aarch64.exe'), Buffer.alloc(1024, 1));
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-armel.exe'), Buffer.alloc(512, 2));
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-i386-headless.exe'), Buffer.alloc(256, 3));

        const saved = await slimEmulatorDirectory(tmpEmu);
        assert.equal(saved, 1024 + 512 + 256);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-x86_64.exe')), true);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-x86_64-headless.exe')), true);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-aarch64.exe')), false);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-armel.exe')), false);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-i386-headless.exe')), false);
    } finally {
        fs.rmSync(tmpEmu, { recursive: true, force: true });
    }
});

test('downloadWithMirrorFallback resumes interrupted multi-range chunks in place without progress regression', async () => {
    // 9 MB payload (>= 8 MB triggers multi-range path)
    const totalLen = 9 * 1024 * 1024;
    const payload = Buffer.alloc(totalLen);
    for (let i = 0; i < totalLen; i += 4096) {
        payload.writeUInt32LE(i, i);
    }

    let droppedOnce = false;
    const server = http.createServer((req, res) => {
        const range = req.headers.range;
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(range || ''));
        if (!m) {
            res.writeHead(200, { 'Content-Length': String(totalLen) });
            res.end(payload);
            return;
        }
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${totalLen}`,
            'Content-Length': String(slice.length),
            'Accept-Ranges': 'bytes',
        });
        // 模拟第二个分块首次传输到一半断流，验证单分块原地续传且不重下整包
        if (!droppedOnce && start > 0 && slice.length > 512 * 1024) {
            droppedOnce = true;
            res.write(slice.subarray(0, 256 * 1024));
            setTimeout(() => res.destroy(), 10);
            return;
        }
        res.end(slice);
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-dl-range-test-'));
    const destFile = path.join(tmpDir, 'payload.bin');

    try {
        const observedPercents: number[] = [];
        await downloadWithMirrorFallback(
            [`http://127.0.0.1:${port}/test.zip`],
            destFile,
            totalLen,
            {
                connections: 2,
                onProgress: info => observedPercents.push(info.percent),
            }
        );

        assert.equal(droppedOnce, true);
        const downloaded = fs.readFileSync(destFile);
        assert.equal(downloaded.length, totalLen);
        assert.equal(downloaded.equals(payload), true);
        for (let i = 1; i < observedPercents.length; i++) {
            assert.ok(
                observedPercents[i] >= observedPercents[i - 1],
                `Progress regressed: ${observedPercents.join(', ')}`
            );
        }
    } finally {
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('detectZygoteCrashProgress catches fast zygote PID respawns even when init.svc.zygote reports running', () => {
    const first = detectZygoteCrashProgress('', '1210 1211', 'running');
    assert.equal(first.crashed, false);
    assert.equal(first.nextPids, '1210 1211');

    // 同一组 PID（顺序打乱）正常运行时不误判为崩溃
    const steady = detectZygoteCrashProgress(first.nextPids, '1211 1210', 'running');
    assert.equal(steady.crashed, false);
    assert.equal(steady.nextPids, '1210 1211');

    // system_server 致命异常导致 zygote 极速重启为新 PID（采样时状态已回到 running）：必须立即捕获崩溃！
    const respawned = detectZygoteCrashProgress(steady.nextPids, '2884 2885', 'running');
    assert.equal(respawned.crashed, true);
    assert.equal(respawned.nextPids, '2884 2885');

    // 显式 restarting 状态同样捕获崩溃
    const restarting = detectZygoteCrashProgress(respawned.nextPids, '', 'restarting');
    assert.equal(restarting.crashed, true);
});

test('diagnoseAndroidBootCrashLog detects SettingsProvider XML corruption, SELinux denials, and protects packages.xml', () => {
    const sampleBootloopLog = [
        '12-27 13:05:23.704  2934  2934 W system_server: type=1400 audit(0.0:34): avc:  denied  { open } for  path="/data/misc/appcompat/compat_framework_overrides.xml" dev="dm-46" ino=8297 scontext=u:r:system_server:s0 tcontext=u:object_r:bluetooth_data_file:s0 tclass=file permissive=0',
        '12-27 13:06:10.230  1260  1260 E SettingsState: parse settings xml failed',
        '12-27 13:06:10.234  1260  1260 E Zygote  : java.lang.RuntimeException: Unable to get provider com.android.providers.settings.SettingsProvider: java.lang.IllegalStateException: No fallback file found for: /data/system/users/0/settings_secure.xml',
        // 即使伪造日志指向 packages.xml，白名单也绝不将其列入删除名单
        'No fallback file found for: /data/system/packages.xml',
    ].join('\n');

    const diag = diagnoseAndroidBootCrashLog(sampleBootloopLog);
    assert.equal(diag.needsRepair, true);
    assert.equal(diag.hasSettingsOrXmlIssue, true);
    assert.equal(diag.hasSelinuxDataDenial, true);
    assert.deepEqual(diag.explicitCorruptedPaths, ['/data/system/users/0/settings_secure.xml']);

    const cmd = buildAndroidBootRepairShellCommand(diag);
    const b64Match = /^echo ([A-Za-z0-9+/=]+) \| base64 -d \| sh$/.exec(cmd);
    assert.ok(b64Match, 'repair command must use base64-encoded shell payload');
    const decodedScript = Buffer.from(b64Match[1], 'base64').toString('utf8');
    assert.equal(decodedScript.includes("rm -f '/data/system/users/0/settings_secure.xml'"), true);
    assert.equal(decodedScript.includes('abx2xml "$f" /dev/null'), true);
    assert.equal(decodedScript.includes('packages.xml'), false);
    assert.equal(decodedScript.includes('restorecon -RF'), true);
    assert.equal(decodedScript.includes('restorecon -RD /data/data /data/user_de/0'), true);
    assert.equal(decodedScript.includes('com.android.providers.*/databases/*-shm'), true);

    const cleanDiag = diagnoseAndroidBootCrashLog(
        [
            '12-27 13:08:00.000 I ActivityManager: System now ready',
            '12-29 19:42:26.487 E ResilientAtomicFile: Failed to verity-protect package manager settings',
            '12-29 19:42:26.487 E ResilientAtomicFile: java.io.IOException: Failed to enable fs-verity on FD(466): Operation not supported on transport endpoint',
        ].join('\n')
    );
    assert.equal(cleanDiag.needsRepair, false);
});

test('diagnosePostBootAppCrashLog and provision command repair android.process.acore crashes and re-provision Settings', () => {
    const provisionCmd = buildAndroidProvisionSettingsCommand();
    assert.equal(provisionCmd.includes('settings put global device_provisioned 1'), true);
    assert.equal(provisionCmd.includes('settings put secure user_setup_complete 1'), true);
    assert.equal(provisionCmd.includes('settings put global captive_portal_mode 0'), true);
    assert.equal(provisionCmd.includes('settings put secure show_ime_with_hard_keyboard 0'), true);
    assert.equal(provisionCmd.includes('settings put global charging_sounds_enabled 0'), true);
    assert.equal(provisionCmd.includes('cmd audio set-ringer-mode NORMAL'), true);
    assert.equal(provisionCmd.includes('cmd media_session volume --stream 4 --adj mute'), true);
    assert.equal(provisionCmd.includes('cmd media_session volume --stream 3 --adj unmute'), true);
    assert.equal(provisionCmd.includes('cmd media_session volume --stream 3 --set 15'), true);
    assert.equal(provisionCmd.includes('--stream 1 --set 0'), false);
    assert.equal(provisionCmd.includes('--stream 2 --set 0'), false);

    const acoreCrashLog = [
        '12-27 14:02:11.412  3812  3812 E AndroidRuntime: FATAL EXCEPTION: main',
        '12-27 14:02:11.412  3812  3812 E AndroidRuntime: Process: android.process.acore, PID: 3812',
        '12-27 14:02:11.412  3812  3812 E AndroidRuntime: android.database.sqlite.SQLiteCantOpenDatabaseException: Cannot open database \'/data/user/0/com.android.providers.contacts/databases/contacts2.db\' with flags 0x30000010: Directory /data/user/0/com.android.providers.contacts/databases doesn\'t exist or is not accessible',
        '12-27 14:02:11.409  3812  3812 W main: type=1400 audit(0.0:88): avc:  denied  { read write } for  name="contacts2.db-shm" dev="dm-46" scontext=u:r:priv_app:s0:c512,c768 tcontext=u:object_r:app_data_file:s0:c153,c256,c512,c768 tclass=file permissive=0',
    ].join('\n');

    const postDiag = diagnosePostBootAppCrashLog(acoreCrashLog);
    assert.equal(postDiag.needsRepair, true);
    assert.equal(postDiag.hasProviderCrash, true);
    assert.equal(postDiag.hasSelinuxAppDataDenial, true);

    const bootDiag = diagnoseAndroidBootCrashLog(acoreCrashLog);
    assert.equal(bootDiag.needsRepair, true);
    assert.equal(bootDiag.hasAppProviderDbIssue, true);
    assert.equal(bootDiag.hasSelinuxDataDenial, true);

    const repairCmd = buildPostBootAppRepairShellCommand();
    const b64Match = /^echo ([A-Za-z0-9+/=]+) \| base64 -d \| sh$/.exec(repairCmd);
    assert.ok(b64Match, 'post-boot repair command must use base64-encoded shell payload');
    const decoded = Buffer.from(b64Match[1], 'base64').toString('utf8');
    assert.equal(decoded.includes('com.android.providers.*/databases/*-shm'), true);
    assert.equal(decoded.includes('restorecon -RD /data/data /data/user_de/0'), true);
    assert.equal(decoded.includes('am force-stop com.android.providers.contacts'), true);
    assert.equal(decoded.includes('CLOSE_SYSTEM_DIALOGS'), true);

    assert.equal(diagnosePostBootAppCrashLog('12-27 14:05:00.000 I ActivityTaskManager: Displayed com.android.settings/.Settings').needsRepair, false);
});

test('parseEmulatorAccelerationQuadrant and computeEmulatorRotateSteps keep game landscape upright and fix 180-degree inverted portrait', () => {
    assert.equal(parseEmulatorAccelerationQuadrant('acceleration = 0:9.81:0\r\nOK'), 0);
    assert.equal(parseEmulatorAccelerationQuadrant('acceleration = -9.81:-1.90735e-06:0  OK'), 1);
    assert.equal(parseEmulatorAccelerationQuadrant('acceleration = -8.57617e-07:-9.81:0  OK'), 2);
    assert.equal(parseEmulatorAccelerationQuadrant('acceleration = 9.81:-1.90735e-06:0  OK'), 3);
    assert.equal(parseEmulatorAccelerationQuadrant('KO: unknown sensor'), null);

    // 进入游戏（wantLandscape = true）：竖屏 0° 或倒立竖屏 180° 均只需 1 次旋转进入正立横屏；已在横屏 1 或 3 则 0 次旋转不抖动
    assert.equal(computeEmulatorRotateSteps(0, true), 1);
    assert.equal(computeEmulatorRotateSteps(1, true), 0);
    assert.equal(computeEmulatorRotateSteps(2, true), 1);
    assert.equal(computeEmulatorRotateSteps(3, true), 0);

    // 退出游戏或桌面扶正（wantLandscape = false）：始终精确归位至象限 0（0° 标准正立竖屏），自动将象限 2（180° 倒立）转 2 次翻正
    assert.equal(computeEmulatorRotateSteps(0, false), 0);
    assert.equal(computeEmulatorRotateSteps(1, false), 3);
    assert.equal(computeEmulatorRotateSteps(2, false), 2);
    assert.equal(computeEmulatorRotateSteps(3, false), 1);
});

test('buildEmulatorLaunchArgs never passes -change-locale (prevents forced cold boot and mid-launch zygote SIGKILL)', () => {
    const snapArgs = buildEmulatorLaunchArgs({
        avdName: 'android_15',
        port: 5554,
        chosenGpu: 'host',
        gpuVendor: 'nvidia',
        memoryMB: 4096,
        cores: 4,
        lcdWidth: 1080,
        lcdHeight: 1920,
        snapshotName: 'mcdk_quickboot',
        hasValidSnap: true,
        accelReady: true,
    });
    assert.equal(snapArgs.includes('-change-locale'), false);
    assert.equal(snapArgs.includes('-no-snapshot-load'), false);
    assert.equal(snapArgs.includes('-snapshot'), true);
    assert.equal(snapArgs.includes('mcdk_quickboot'), true);
    assert.equal(snapArgs.includes('-Vulkan'), false);

    const coldAmdArgs = buildEmulatorLaunchArgs({
        avdName: 'android_15',
        port: 5556,
        chosenGpu: 'host',
        gpuVendor: 'amd',
        memoryMB: 4096,
        cores: 4,
        lcdWidth: 1080,
        lcdHeight: 1920,
        snapshotName: 'mcdk_quickboot',
        hasValidSnap: false,
        accelReady: false,
    });
    assert.equal(coldAmdArgs.includes('-change-locale'), false);
    assert.equal(coldAmdArgs.includes('-no-snapshot-load'), true);
    assert.equal(coldAmdArgs.includes('-Vulkan'), true);
    assert.equal(coldAmdArgs.includes('-accel'), true);

    assert.equal(needsEmulatorChineseLocaleSetup(''), true);
    assert.equal(needsEmulatorChineseLocaleSetup('en-US'), true);
    assert.equal(needsEmulatorChineseLocaleSetup('zh-CN'), false);
    assert.equal(needsEmulatorChineseLocaleSetup('zh_CN'), false);
    assert.equal(needsEmulatorChineseLocaleSetup('zh-Hans-CN'), false);
});
