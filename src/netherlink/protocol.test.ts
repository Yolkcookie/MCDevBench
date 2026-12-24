import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    BUNDLED_NETHERLINK_APK_NAME,
    BUNDLED_NETHERLINK_VERSION_CODE,
    NETHERLINK_ANDROID_PACKAGE,
    NETHERLINK_DEFAULT_PORT,
    NETHERLINK_PAIR_URI_PREFIX,
    clampRelativeCoord,
    convertNlkLogRecord,
    extractPairingOffer,
    formatNlkExecOutput,
    isApkSignatureConflictError,
    isNlkGamePhaseLive,
    parseDumpsysPackageVersionCode,
    parseNlkJsonOutput,
    pickTargetDevice,
    summarizeSyncResult,
} from './protocol';

describe('NetherLink protocol helpers', () => {
    it('parses single-line and multi-line nlk JSON envelopes', () => {
        const single = parseNlkJsonOutput<{ version: string }>(
            '{"ok":true,"command":"version","data":{"version":"0.1.2"},"elapsed_ms":1}\n'
        );
        assert.equal(single?.ok, true);
        assert.equal(single?.data?.version, '0.1.2');

        const multi = parseNlkJsonOutput<{ running: boolean }>(
            'warning line\n{"ok":true,"command":"daemon","data":{"running":true}}\n'
        );
        assert.equal(multi?.ok, true);
        assert.equal(multi?.data?.running, true);

        assert.equal(parseNlkJsonOutput('not json at all'), null);
    });

    it('clamps relative touch coordinates within safe engine viewport bounds', () => {
        assert.equal(clampRelativeCoord(-0.2), 0.001);
        assert.equal(clampRelativeCoord(0), 0.001);
        assert.equal(clampRelativeCoord(1), 0.999);
        assert.equal(clampRelativeCoord(1.5), 0.999);
        assert.equal(clampRelativeCoord(0.54321), 0.5432);
        assert.equal(clampRelativeCoord(Number.NaN), 0.5);
    });

    it('extracts pairing offer details from exit-code-10 response', () => {
        const envelope = parseNlkJsonOutput<Record<string, unknown>>(
            JSON.stringify({
                ok: false,
                command: 'pair',
                data: {
                    code: '482193',
                    uri: 'netherlink://pair?v=1&ot=abcd',
                    qr_rows: ['1110111', '1010101', '1110111'],
                    address: '192.168.1.20:47100',
                    addresses: ['192.168.1.20', '10.0.2.2'],
                    pc_name: 'DEV-PC',
                    expires_in_s: 300,
                },
                error: {
                    code: 'needs_user_action',
                    message: 'A pairing window is open',
                    user_steps: ['打开手机端扫码', '或输入配对码 482193'],
                },
            })
        );
        const offer = extractPairingOffer(envelope, false);
        assert.ok(offer);
        assert.equal(offer.open, true);
        assert.equal(offer.code, '482193');
        assert.equal(offer.uri, 'netherlink://pair?v=1&ot=abcd');
        assert.deepEqual(offer.qrRows, ['1110111', '1010101', '1110111']);
        assert.equal(offer.address, '192.168.1.20:47100');
        assert.deepEqual(offer.addresses, ['192.168.1.20', '10.0.2.2']);
        assert.equal(offer.userSteps?.length, 2);
    });

    it('formats sync summary for Python hot-reload and skipped world reload', () => {
        const hotReload = summarizeSyncResult(
            {
                upload_files: 2,
                transfer: { ms: 165 },
                reload: { kind: 'python', updated: [{ module: 'a.b' }, { module: 'a.c' }], failed: [] },
            },
            true
        );
        assert.equal(hotReload, '上传 2 个文件 · 热更 2 个 Python 模块 · 165 ms');

        const skipped = summarizeSyncResult(
            {
                upload_files: 0,
                reload: { kind: 'addons', skipped: true },
            },
            false
        );
        assert.equal(skipped, 'No file changes · Reload skipped (applies on next world entry)');
    });

    it('converts Safaia log records and preserves severity levels', () => {
        const errLine = convertNlkLogRecord(
            { seq: 12, t: 1700000000000, level: 'error', text: 'ZeroDivisionError: integer division or modulo by zero' },
            5
        );
        assert.equal(errLine.seq, 5);
        assert.equal(errLine.level, 'error');
        assert.match(errLine.time, /^\d{2}:\d{2}:\d{2}$/);

        const sysLine = convertNlkLogRecord(
            { seq: 1, level: 'system', text: '已连接游戏（NetherLink）' },
            1
        );
        assert.equal(sysLine.level, 'system');
        assert.equal(sysLine.text, '[MCDK] [Game] 已连接游戏');
    });

    it('picks target device and formats exec output', () => {
        const devices = [
            { id: 'dev-1', name: 'OfflinePhone', online: false, paired: true },
            { id: 'dev-2', name: 'Emulator_API35', online: true, paired: true, game: { phase: 'in_world' } },
        ];
        assert.equal(pickTargetDevice(devices, '')?.id, 'dev-2');
        assert.equal(pickTargetDevice(devices, 'dev-1')?.id, 'dev-1');
        assert.equal(isNlkGamePhaseLive(devices[1].game?.phase), true);
        assert.equal(isNlkGamePhaseLive('exited'), false);

        const formatted = formatNlkExecOutput({
            side: 'server',
            ok: true,
            value: ['player1'],
            repr: "['player1']",
            type: 'list',
            stdout: 'hello from server\n',
            stderr: '',
            exception: null,
        });
        assert.equal(formatted, "hello from server\n=> ['player1']");
    });

    it('detects Android APK signature conflicts and parses dumpsys versionCode', () => {
        assert.equal(
            isApkSignatureConflictError(
                'adb: failed to install NetherLink-0.2.3.apk: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package dev.netherlink signatures do not match newer version]'
            ),
            true
        );
        assert.equal(isApkSignatureConflictError('Success'), false);
        assert.equal(
            parseDumpsysPackageVersionCode('    versionCode=5 minSdk=28 targetSdk=28\n    versionName=0.1.2'),
            5
        );
        assert.equal(NETHERLINK_ANDROID_PACKAGE, 'dev.netherlink.mcdk');
        assert.equal(NETHERLINK_DEFAULT_PORT, 47120);
        assert.equal(NETHERLINK_PAIR_URI_PREFIX, 'netherlink-mcdk://pair?v=1');
        assert.equal(BUNDLED_NETHERLINK_APK_NAME, 'NetherLink-MCDK-0.2.4.apk');
        assert.equal(BUNDLED_NETHERLINK_VERSION_CODE, 9);
    });
});
