import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    BUNDLED_NETHERLINK_APK_NAME,
    BUNDLED_NETHERLINK_MIN_AGENT_VERSION,
    BUNDLED_NETHERLINK_VERSION_CODE,
    LEGACY_MCDK_ANDROID_PACKAGE,
    NETHERLINK_ANDROID_PACKAGE,
    NETHERLINK_DEFAULT_PORT,
    NETHERLINK_PAIR_URI_PREFIX,
    VALID_STREAM_CODEC_MODES,
    VALID_STREAM_FPS_VALUES,
    VALID_STREAM_MAX_EDGE_VALUES,
    applyDeviceOrder,
    assignDeviceAdbSerial,
    buildShareablePairingUri,
    clampRelativeCoord,
    clampStreamMaxEdgeToDevice,
    classifyNlkDeviceRoute,
    classifyPairingAddresses,
    convertNlkLogRecord,
    deduplicateManagedBuiltinEmulatorDevices,
    decryptPairingUri,
    encryptPairingUri,
    extractPairingOffer,
    formatNlkExecOutput,
    isApkSignatureConflictError,
    isApkTranslatorDevice,
    isConnectorAgentOutdated,
    isManagedBuiltinSdkEmulatorName,
    isNlkDaemonOutdated,
    isNlkGamePhaseLive,
    isPeAndroidDevice,
    isRemoteWindowsPcDevice,
    isUnsupportedWirelessApkPushError,
    localizeRemotePcLinkError,
    parseDumpsysPackageVersionCode,
    parseNlkJsonOutput,
    parseRemotePcAgentStatus,
    pickLaunchTargetDevice,
    pickSyncTargetDevices,
    pickTargetDevice,
    pruneStaleDeviceAdbSerials,
    reconcileDeviceAdbSerialMapOnInit,
    resolveConnectedPeConnectorTarget,
    resolvePairingCompletion,
    resolveUninstallConnectorPackage,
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
        assert.equal(NETHERLINK_ANDROID_PACKAGE, 'dev.mcdevbench.app');
        assert.equal(NETHERLINK_DEFAULT_PORT, 47120);
        assert.equal(NETHERLINK_PAIR_URI_PREFIX, 'mcdevbench://pair?v=1');
        assert.equal(BUNDLED_NETHERLINK_APK_NAME, 'MCDevBench-1.6.1.apk');
        assert.equal(BUNDLED_NETHERLINK_VERSION_CODE, 45);
        assert.equal(BUNDLED_NETHERLINK_MIN_AGENT_VERSION, '1.6.1');
        assert.equal(isConnectorAgentOutdated('0.2.4'), true);
        assert.equal(isConnectorAgentOutdated('v0.1.2'), true);
        assert.equal(isConnectorAgentOutdated('0.3.0'), true);
        assert.equal(isConnectorAgentOutdated('1.0.0'), true);
        assert.equal(isConnectorAgentOutdated('1.0.1'), true);
        assert.equal(isConnectorAgentOutdated('1.1.0'), true);
        assert.equal(isConnectorAgentOutdated('1.2.0'), true);
        assert.equal(isConnectorAgentOutdated('1.2.1'), true);
        assert.equal(isConnectorAgentOutdated('1.3.0'), true);
        assert.equal(isConnectorAgentOutdated('1.3.1'), true);
        assert.equal(isConnectorAgentOutdated('1.4.0'), true);
        assert.equal(isConnectorAgentOutdated('1.4.1'), true);
        assert.equal(isConnectorAgentOutdated('1.5.0'), true);
        assert.equal(isConnectorAgentOutdated('1.5.1'), true);
        assert.equal(isConnectorAgentOutdated('1.6.0'), true);
        assert.equal(isConnectorAgentOutdated('1.6.1'), false);
        assert.equal(isConnectorAgentOutdated('1.6.1', BUNDLED_NETHERLINK_MIN_AGENT_VERSION, 44, 45), true);
        assert.equal(isConnectorAgentOutdated('1.6.1', BUNDLED_NETHERLINK_MIN_AGENT_VERSION, 45, 45), false);
        assert.equal(isConnectorAgentOutdated('1.6.1', BUNDLED_NETHERLINK_MIN_AGENT_VERSION, 46, 45), false);
        assert.equal(isConnectorAgentOutdated('1.6.1'), false);
        assert.equal(isConnectorAgentOutdated(''), false);

        // 验证真机设备列表编码、帧率、分辨率选项顺序及超过设备分辨率时按设备最高分辨率钳制
        assert.deepEqual([...VALID_STREAM_CODEC_MODES], ['auto', 'mjpeg', 'h264', 'h265']);
        assert.deepEqual([...VALID_STREAM_FPS_VALUES], [0, 15, 24, 30, 60]);
        assert.deepEqual([...VALID_STREAM_MAX_EDGE_VALUES], [0, 640, 960, 1280, 1920, 2560, 3840]);
        assert.equal(clampStreamMaxEdgeToDevice(3840, 1920, 1080), 1920);
        assert.equal(clampStreamMaxEdgeToDevice(2560, 2400, 1080), 2400);
        assert.equal(clampStreamMaxEdgeToDevice(1280, 2400, 1080), 1280);
        assert.equal(clampStreamMaxEdgeToDevice(3840, 3840, 2160), 3840);
        assert.equal(clampStreamMaxEdgeToDevice(3840), 3840);
    });

    it('resolves connected PE target for connector quick update and classifies legacy wireless push errors', () => {
        const translator = {
            id: 'apk-1',
            name: 'APK Translator',
            online: true,
            paired: true,
            platform: 'win64_apk',
            isApkTranslator: true,
        };
        const remotePc = {
            id: 'pc-1',
            name: 'Office-PC',
            online: true,
            paired: true,
            platform: 'windows_pc',
            isRemotePc: true,
        };
        const offlinePhone = {
            id: 'phone-off',
            name: 'Pixel 7',
            online: false,
            paired: true,
            agentOutdated: false,
        };
        const onlinePhoneUpdated = {
            id: 'phone-new',
            name: 'Xiaomi 14',
            online: true,
            paired: true,
            agentOutdated: false,
        };
        const onlinePhoneOutdated = {
            id: 'phone-old',
            name: 'Vivo X100',
            online: true,
            paired: true,
            agentOutdated: true,
        };

        assert.equal(isPeAndroidDevice(translator), false);
        assert.equal(isPeAndroidDevice(remotePc), false);
        assert.equal(isPeAndroidDevice(onlinePhoneOutdated), true);

        const list = [translator, remotePc, offlinePhone, onlinePhoneUpdated, onlinePhoneOutdated];

        // 显式指定在线 PE 设备返回该设备；指定离线设备或转译器/远程 PC 返回 undefined
        assert.equal(resolveConnectedPeConnectorTarget(list, 'phone-old')?.id, 'phone-old');
        assert.equal(resolveConnectedPeConnectorTarget(list, 'phone-off'), undefined);
        assert.equal(resolveConnectedPeConnectorTarget(list, 'apk-1'), undefined);
        assert.equal(resolveConnectedPeConnectorTarget(list, 'pc-1'), undefined);

        // 未指定 deviceId 时优先命中在线且需更新连接器的 PE 设备，或当前选中的在线 PE 设备
        assert.equal(resolveConnectedPeConnectorTarget(list)?.id, 'phone-old');
        assert.equal(resolveConnectedPeConnectorTarget(list, undefined, 'phone-new')?.id, 'phone-new');
        assert.equal(resolveConnectedPeConnectorTarget([translator, remotePc, offlinePhone]), undefined);

        // 旧版连接器不支持 apk.push 通道或 agent.install_apk 方法的错误识别
        assert.equal(isUnsupportedWirelessApkPushError('not_implemented', 'channel kind is not supported'), true);
        assert.equal(isUnsupportedWirelessApkPushError('invalid_argument', '未知方法 agent.install_apk'), true);
        assert.equal(isUnsupportedWirelessApkPushError('device_offline', 'The phone is not connected'), false);
    });

    it('keeps pairing QR panel open when an existing phone is already online until a new device pairs', () => {
        const existingPhone = { id: 'phone-1', name: 'Xiaomi 14', online: true, paired: true };
        const baseline = new Set(['phone-1']);

        // 已有实体手机在线且新设备尚未扫码时，配对二维码必须保持打开，不能被已在线设备误关闭
        const keepOpen = resolvePairingCompletion({
            daemonPairingOpen: true,
            devices: [existingPhone],
            baselineOnlineIds: baseline,
        });
        assert.equal(keepOpen.shouldDismiss, false);
        assert.equal(keepOpen.newlyOnlineDevice, undefined);

        // 第二台新设备配对上线后，自动收起二维码并返回新设备以便自动选中
        const secondPhone = { id: 'phone-2', name: 'Pixel 9', online: true, paired: true };
        const pairedSecond = resolvePairingCompletion({
            daemonPairingOpen: true,
            devices: [existingPhone, secondPhone],
            baselineOnlineIds: baseline,
        });
        assert.equal(pairedSecond.shouldDismiss, true);
        assert.equal(pairedSecond.newlyOnlineDevice?.id, 'phone-2');

        // daemon 报告配对口关闭（超时或主动取消）时，正常收起二维码
        const closedByDaemon = resolvePairingCompletion({
            daemonPairingOpen: false,
            devices: [existingPhone],
            baselineOnlineIds: baseline,
        });
        assert.equal(closedByDaemon.shouldDismiss, true);
    });

    it('schedules multi-device launch and concurrent hot-reload targets', () => {
        const phoneA = {
            id: 'phone-a',
            name: 'Phone A',
            online: true,
            paired: true,
            game: { phase: 'in_world' },
        };
        const phoneB = {
            id: 'phone-b',
            name: 'Phone B',
            online: true,
            paired: true,
            game: { phase: 'none' },
        };
        const offlinePhoneC = {
            id: 'phone-c',
            name: 'Phone C',
            online: false,
            paired: true,
            game: { phase: 'none' },
        };

        // 选中的 Phone A 已在运行游戏，而 Phone B 在线且空闲：再次点击“运行游戏”自动调度启动 Phone B
        assert.equal(
            pickLaunchTargetDevice([phoneA, phoneB, offlinePhoneC], 'phone-a')?.id,
            'phone-b'
        );

        // 用户显式选中空闲在线的 Phone B：直接启动 Phone B
        assert.equal(
            pickLaunchTargetDevice([phoneA, phoneB, offlinePhoneC], 'phone-b')?.id,
            'phone-b'
        );

        // 用户显式选中离线的 Phone C：保留返回离线的 Phone C 以便弹出离线提示
        assert.equal(
            pickLaunchTargetDevice([phoneA, phoneB, offlinePhoneC], 'phone-c')?.id,
            'phone-c'
        );

        // 多台设备同时在线运行游戏时，全局同步自动覆盖全部运行中的在线设备
        const phoneBLive = { ...phoneB, game: { phase: 'in_world' } };
        const syncTargets = pickSyncTargetDevices([phoneA, phoneBLive, offlinePhoneC], 'phone-a');
        assert.deepEqual(
            syncTargets.map(d => d.id),
            ['phone-a', 'phone-b']
        );

        // 指定单台 deviceIdOverride 时，仅返回该目标设备
        const singleTarget = pickSyncTargetDevices([phoneA, phoneBLive], 'phone-a', 'phone-b');
        assert.deepEqual(
            singleTarget.map(d => d.id),
            ['phone-b']
        );

        // 拖拽排序：已知 ID 按用户顺序排列，已移除的旧 ID 安全忽略，新配对设备稳定追加在末尾
        const reordered = applyDeviceOrder(
            [phoneA, phoneB, offlinePhoneC],
            ['stale-removed', 'phone-c', 'phone-b']
        );
        assert.deepEqual(
            reordered.map(d => d.id),
            ['phone-c', 'phone-b', 'phone-a']
        );
    });

    it('classifies USB, private LAN, and Tailscale/public remote routes accurately', () => {
        assert.equal(classifyNlkDeviceRoute('usb', '127.0.0.1:54321', false), 'usb');
        assert.equal(classifyNlkDeviceRoute('lan', '192.168.31.88:50123', false), 'lan');
        assert.equal(classifyNlkDeviceRoute('lan', '10.0.0.15:40111', false), 'lan');
        assert.equal(classifyNlkDeviceRoute('lan', '172.20.10.2:49999', false), 'lan');
        assert.equal(classifyNlkDeviceRoute('lan', '100.99.253.117:58166', false), 'remote');
        assert.equal(classifyNlkDeviceRoute('lan', '[fd7a:115c:a1e0::5]:51111', false), 'remote');
        assert.equal(classifyNlkDeviceRoute('lan', '171.111.180.43:28322', false), 'remote');
        assert.equal(classifyNlkDeviceRoute('lan', '100.99.253.117:58166', true), 'lan');
    });

    it('identifies remote Windows PC nodes and normalizes pc-agent status snapshots', () => {
        assert.equal(isRemoteWindowsPcDevice(null), false);
        assert.equal(isRemoteWindowsPcDevice({ platform: 'android' }), false);
        assert.equal(isRemoteWindowsPcDevice({ platform: 'windows_pc' }), true);
        assert.equal(isRemoteWindowsPcDevice({ isRemotePc: true }), true);
        assert.equal(isApkTranslatorDevice(null), false);
        assert.equal(isApkTranslatorDevice({ platform: 'android' }), false);
        assert.equal(isApkTranslatorDevice({ platform: 'win64_apk' }), true);
        assert.equal(isApkTranslatorDevice({ isApkTranslator: true }), true);

        const parsed = parseRemotePcAgentStatus({
            running: true,
            configured: true,
            device_id: 'pcnode001',
            device_name: 'Office PC (PC)',
            endpoints: ['nl+tcp://100.64.10.2:47120'],
            paired_pc: { id: 'master01', name: 'Studio Master' },
            mcdk_available: true,
            capture_available: true,
            link: {
                state: 'online',
                endpoint: 'nl+tcp://100.64.10.2:47120',
                rtt_ms: 18,
            },
            game: {
                phase: 'in_world',
                world_name: 'remote_test_world',
            },
        });
        assert.equal(parsed?.running, true);
        assert.equal(parsed?.configured, true);
        assert.equal(parsed?.deviceId, 'pcnode001');
        assert.equal(parsed?.deviceName, 'Office PC (PC)');
        assert.equal(parsed?.linkState, 'online');
        assert.equal(parsed?.endpoint, 'nl+tcp://100.64.10.2:47120');
        assert.equal(parsed?.pairedPcName, 'Studio Master');
        assert.equal(parsed?.rttMs, 18);
        assert.equal(parsed?.gamePhase, 'in_world');
        assert.equal(parsed?.worldName, 'remote_test_world');
        assert.equal(parsed?.mcdkAvailable, true);
        assert.equal(parsed?.captureAvailable, true);
        assert.equal(parsed?.lastError, null);
        assert.match(
            localizeRemotePcLinkError('The link token was not accepted', true) || '',
            /配对码或配对链接无效或已过期/
        );
        assert.equal(
            localizeRemotePcLinkError('The link token was not accepted', false),
            'The link token was not accepted'
        );
    });

    it('classifies pairing addresses with adapter labels and filters proxy/virtual noise', () => {
        const items = classifyPairingAddresses(
            ['198.18.0.1', '100.64.245.60', '172.24.16.1', '192.168.31.74', '10.0.2.2'],
            47120,
            {
                '198.18.0.1': 'Meta',
                '100.64.245.60': 'Tailscale',
                '172.24.16.1': 'vEthernet (WSL)',
                '192.168.31.74': 'WLAN',
            }
        );
        assert.deepEqual(items, [
            {
                address: '192.168.31.74:47120',
                ip: '192.168.31.74',
                kind: 'lan',
                adapter: 'WLAN',
            },
            {
                address: '100.64.245.60:47120',
                ip: '100.64.245.60',
                kind: 'remote_vpn',
                adapter: 'Tailscale',
            },
            {
                address: '10.0.2.2:47120',
                ip: '10.0.2.2',
                kind: 'emulator',
            },
        ]);

        const fixedNonce = Buffer.from('000102030405060708090a0b', 'hex');
        const shareUri = buildShareablePairingUri(
            'mcdevbench://pair?v=1&ep=nl%2Btcp://10.0.2.2:47120&ep=nl%2Btcp://100.64.10.2:47120&ot=abc123token',
            'Studio PC',
            fixedNonce
        );
        assert.equal(
            shareUri,
            'mcdevbench://pair?c=AQABAgMEBQYHCAkKC4Ih0elKr7hgMtRbuDDsbHteVtlQCAANXxIEsXAIi2iboe9y0uYNlyLOU-9bP5XgYgNDNO-K3y0RJsWvdmW0oxc2tC335fbEFXFlpdkg'
        );
        assert.equal(shareUri?.includes('100.64.10.2'), false);
        assert.equal(shareUri?.includes('Studio'), false);
        assert.equal(shareUri?.includes('abc123token'), false);
        assert.equal(
            decryptPairingUri(shareUri!),
            'mcdevbench://pair?v=1&ep=nl%2Btcp://100.64.10.2:47120&ot=abc123token&pc=Studio%20PC'
        );

        // 随机 Nonce 每次加密结果不同且篡改后验签拒绝
        const r1 = encryptPairingUri('mcdevbench://pair?v=1&ep=nl%2Btcp://192.168.1.5:47120&ot=xyz');
        const r2 = encryptPairingUri('mcdevbench://pair?v=1&ep=nl%2Btcp://192.168.1.5:47120&ot=xyz');
        assert.notEqual(r1, r2);
        assert.equal(decryptPairingUri(r1), 'mcdevbench://pair?v=1&ep=nl%2Btcp://192.168.1.5:47120&ot=xyz');
        assert.equal(decryptPairingUri(r2), 'mcdevbench://pair?v=1&ep=nl%2Btcp://192.168.1.5:47120&ot=xyz');
        assert.equal(decryptPairingUri(`${r1.slice(0, -1)}${r1.endsWith('A') ? 'B' : 'A'}`), null);
    });

    it('distinguishes system logs from engine/error logs in convertNlkLogRecord including single-letter levels', () => {
        const { convertNlkLogRecord } = require('./protocol');
        assert.equal(
            convertNlkLogRecord({ seq: 1, level: 'E', text: '*** setCachedDeviceId(222226d3-ad8e-412a-90cd-ab8b5d203602)' }, 1).level,
            'system'
        );
        assert.equal(
            convertNlkLogRecord({ seq: 2, level: 'I', text: '[NEMC-Dev-Runner] World ready (netherlink_test)' }, 2).level,
            'system'
        );
        assert.equal(
            convertNlkLogRecord({ seq: 3, level: 'I', text: '[ApkTranslator] Game session stopped' }, 3).level,
            'system'
        );
        assert.equal(
            convertNlkLogRecord({ seq: 4, level: 'E', text: '[ApkTranslator] Fatal: crash' }, 4).level,
            'error'
        );
        assert.equal(
            convertNlkLogRecord({ seq: 5, level: 'W', text: '  File "netease_scripts_abc/Client.py", line 12, in OnTick' }, 5).level,
            'warn'
        );
    });

    it('evaluates emulator infinite world warning conditions across missing, wrapped, and flat .mcdev.json configs', () => {
        const {
            resolveProjectEffectiveWorldType,
            shouldPromptEmulatorInfiniteWorldWarning,
        } = require('./protocol');
        const { wrapConfigWithFingerprintKey } = require('../config/versionFingerprint');

        // 无 .mcdev.json 或空对象时默认 world_type = 2（超平坦世界）
        assert.equal(resolveProjectEffectiveWorldType(undefined), 2);
        assert.equal(resolveProjectEffectiveWorldType(''), 2);
        assert.equal(resolveProjectEffectiveWorldType('{}'), 2);

        // mcfp2 指纹键包裹的超平坦世界（world_type = 2）、无限世界（world_type = 1）与旧世界（world_type = 0）
        const wrappedFlat = JSON.stringify(wrapConfigWithFingerprintKey({ world_type: 2 }));
        const wrappedInfinite = JSON.stringify(wrapConfigWithFingerprintKey({ world_type: 1 }));
        const wrappedOld = JSON.stringify(wrapConfigWithFingerprintKey({ world_type: 0 }));
        assert.equal(resolveProjectEffectiveWorldType(wrappedFlat), 2);
        assert.equal(resolveProjectEffectiveWorldType(wrappedInfinite), 1);
        assert.equal(resolveProjectEffectiveWorldType(wrappedOld), 0);

        // 默认超平坦（无配置）不弹窗；仅当 platform === 'emulator' 且显式配置为无限世界且未点过“不再提示”时弹窗
        assert.equal(
            shouldPromptEmulatorInfiniteWorldWarning({
                platform: 'emulator',
                hideWarning: false,
                rawMcdevJsonText: undefined,
            }),
            false
        );
        assert.equal(
            shouldPromptEmulatorInfiniteWorldWarning({
                platform: 'emulator',
                hideWarning: false,
                rawMcdevJsonText: wrappedInfinite,
            }),
            true
        );
        assert.equal(
            shouldPromptEmulatorInfiniteWorldWarning({
                platform: 'emulator',
                hideWarning: false,
                rawMcdevJsonText: wrappedFlat,
            }),
            false
        );
        assert.equal(
            shouldPromptEmulatorInfiniteWorldWarning({
                platform: 'emulator',
                hideWarning: true,
                rawMcdevJsonText: wrappedInfinite,
            }),
            false
        );
        assert.equal(
            shouldPromptEmulatorInfiniteWorldWarning({
                platform: 'apk_translator',
                hideWarning: false,
                rawMcdevJsonText: undefined,
            }),
            false
        );
        assert.equal(
            shouldPromptEmulatorInfiniteWorldWarning({
                platform: 'phone',
                hideWarning: false,
                rawMcdevJsonText: undefined,
            }),
            false
        );
    });

    it('detects in-game save-and-quit world exit accurately across launch, reload, and screen stage overwrite', () => {
        const { hasCrossPlatformGameLeftWorld } = require('./protocol');

        // 1. 首次启动进档期间（尚未进入过世界）：loading 属于正常加载，绝不误判为退出
        assert.equal(
            hasCrossPlatformGameLeftWorld({
                deviceOnline: true,
                gamePhase: 'loading',
                worldEpoch: 0,
                enteredWorldObserved: false,
                pendingLaunch: true,
                busyOperation: 'launch',
                stopping: false,
            }),
            false
        );

        // 2. 玩家已进入过世界后点击“保存并退出”退回主菜单（即使 launch 仍在途且 stage 已被覆盖为 screen）：立即判定退档
        assert.equal(
            hasCrossPlatformGameLeftWorld({
                deviceOnline: true,
                gamePhase: 'loading',
                worldEpoch: 1,
                enteredWorldObserved: true,
                pendingLaunch: true,
                busyOperation: 'launch',
                stopping: false,
            }),
            true
        );

        // 3. VS Code 窗口重载后接管已进过世界的会话（enteredWorldObserved=false，但 world_epoch >= 1 且非启动/重载期）退回主菜单：立即判定退档
        assert.equal(
            hasCrossPlatformGameLeftWorld({
                deviceOnline: true,
                gamePhase: 'loading',
                worldEpoch: 1,
                enteredWorldObserved: false,
                pendingLaunch: false,
                busyOperation: null,
                stopping: false,
            }),
            true
        );

        // 4. 存档或附加包热重载（sync / reload-world / reload-addons）期间短暂退回 loading：豁免不关闭标签页
        for (const reloadOp of ['sync', 'reload-world', 'reload-addons']) {
            assert.equal(
                hasCrossPlatformGameLeftWorld({
                    deviceOnline: true,
                    gamePhase: 'loading',
                    worldEpoch: 1,
                    enteredWorldObserved: true,
                    pendingLaunch: false,
                    busyOperation: reloadOp,
                    stopping: false,
                }),
                false
            );
        }

        // 5. 动态转译器原地重进存档期间 boot_stage 上报为 reloading_world：即使 busyOperation 已释放也绝不误判为玩家退档杀进程
        assert.equal(
            hasCrossPlatformGameLeftWorld({
                deviceOnline: true,
                gamePhase: 'loading',
                bootStage: 'reloading_world',
                worldEpoch: 1,
                enteredWorldObserved: true,
                pendingLaunch: false,
                busyOperation: null,
                stopping: false,
            }),
            false
        );

        // 6. 正在停止中或仍在 in_world：不触发
        assert.equal(
            hasCrossPlatformGameLeftWorld({
                deviceOnline: true,
                gamePhase: 'loading',
                worldEpoch: 1,
                enteredWorldObserved: true,
                pendingLaunch: false,
                busyOperation: null,
                stopping: true,
            }),
            false
        );
        assert.equal(
            hasCrossPlatformGameLeftWorld({
                deviceOnline: true,
                gamePhase: 'in_world',
                worldEpoch: 1,
                enteredWorldObserved: true,
                pendingLaunch: false,
                busyOperation: null,
                stopping: false,
            }),
            false
        );
    });

    it('hides stream codec/fps/resolution dropdowns for local native-window translator and emulator while keeping phone, remote PC, and remote-host fallback', () => {
        const { shouldShowDeviceStreamDropdowns } = require('./protocol');

        // 本机 Windows 直连模式：动态转译器与安卓模拟器走原生窗口零拷贝直出，隐藏三个下拉框
        assert.equal(
            shouldShowDeviceStreamDropdowns({
                nativeViewportSupported: true,
                isManagedApkTranslator: true,
                isManagedBuiltinEmulator: false,
            }),
            false
        );
        assert.equal(
            shouldShowDeviceStreamDropdowns({
                nativeViewportSupported: true,
                isManagedApkTranslator: false,
                isManagedBuiltinEmulator: true,
            }),
            false
        );

        // 移动设备（PE 真机）与远程 PC：正常显示三个下拉框
        assert.equal(
            shouldShowDeviceStreamDropdowns({
                nativeViewportSupported: true,
                isManagedApkTranslator: false,
                isManagedBuiltinEmulator: false,
            }),
            true
        );

        // Remote-SSH / Tunnel 等非本机原生窗口内嵌环境：回退走视频流，全部显示三个下拉框
        assert.equal(
            shouldShowDeviceStreamDropdowns({
                nativeViewportSupported: false,
                isManagedApkTranslator: true,
                isManagedBuiltinEmulator: false,
            }),
            true
        );
        assert.equal(
            shouldShowDeviceStreamDropdowns({
                nativeViewportSupported: false,
                isManagedApkTranslator: false,
                isManagedBuiltinEmulator: true,
            }),
            true
        );
    });

    it('detects outdated nlk daemon and pc-agent by version mismatch even when binary mtime is older than daemon start', () => {
        // 跨版本升级（1.5.0 -> 1.6.0）：即使新版 nlk.exe 打包时间早于旧 daemon 启动时间，也必须判定为过期触发热替换
        assert.equal(
            isNlkDaemonOutdated({
                runningVersion: '1.5.0',
                expectedVersion: '1.6.0',
                daemonStartedAtMs: 2_000_000_000_000,
                binaryMtimeMs: 1_900_000_000_000,
            }),
            true
        );

        // 版本一致且二进制未重编：不误触发重启
        assert.equal(
            isNlkDaemonOutdated({
                runningVersion: '1.6.0',
                expectedVersion: '1.6.0',
                daemonStartedAtMs: 2_000_000_000_000,
                binaryMtimeMs: 1_999_999_000_000,
            }),
            false
        );

        // 同版本本地开发重编二进制：mtime 晚于启动时间超过 1 秒时触发重启
        assert.equal(
            isNlkDaemonOutdated({
                runningVersion: '1.6.0',
                expectedVersion: '1.6.0',
                daemonStartedAtMs: 2_000_000_000_000,
                binaryMtimeMs: 2_000_000_005_000,
            }),
            true
        );

        // 缺少版本号但未超过二进制时间：不误判过期
        assert.equal(
            isNlkDaemonOutdated({
                runningVersion: '',
                expectedVersion: '1.6.0',
                daemonStartedAtMs: 2_000_000_000_000,
                binaryMtimeMs: 2_000_000_000_500,
            }),
            false
        );
    });

    it('resolves connector uninstall package strictly by < 0.3.0 legacy package boundary', () => {
        // 早期旧版前身（< 0.3.0）使用旧包名 dev.netherlink.mcdk
        assert.equal(resolveUninstallConnectorPackage('0.2.4'), LEGACY_MCDK_ANDROID_PACKAGE);
        assert.equal(resolveUninstallConnectorPackage('v0.2.9'), LEGACY_MCDK_ANDROID_PACKAGE);

        // 0.3.0 及以上（含未更新的 1.5.0、当前 1.6.0 与未知版本）一律卸载当前包名 dev.mcdevbench.app
        assert.equal(resolveUninstallConnectorPackage('0.3.0'), NETHERLINK_ANDROID_PACKAGE);
        assert.equal(resolveUninstallConnectorPackage('1.5.0'), NETHERLINK_ANDROID_PACKAGE);
        assert.equal(resolveUninstallConnectorPackage('v1.6.0'), NETHERLINK_ANDROID_PACKAGE);
        assert.equal(resolveUninstallConnectorPackage(''), NETHERLINK_ANDROID_PACKAGE);
        assert.equal(resolveUninstallConnectorPackage(undefined), NETHERLINK_ANDROID_PACKAGE);
    });

    it('deduplicates multiple managed sdk_gphone Android emulator records safely by online status and paired_at', () => {
        const rawNames = new Map<string, string>([
            ['27c1462c', 'Google sdk_gphone64_x86_64'],
            ['phone-1', 'Xiaomi 25091RP04C'],
            ['a7c693c6', 'Google sdk_gphone64_x86_64'],
            ['apk-1', 'APK Translator'],
        ]);

        // 1. 两条均离线且带 paired_at：即使新配对 ID（27c1462c）按 std::map 字典序排在旧 ID（a7c693c6）前面，也必须按 paired_at 保留新项
        const offlineDedup = deduplicateManagedBuiltinEmulatorDevices(
            [
                { id: '27c1462c', name: 'Android 15', online: false, paired_at: 1700000400 },
                { id: 'phone-1', name: 'Xiaomi 25091RP04C', online: false, paired_at: 1700000100 },
                { id: 'a7c693c6', name: 'Android 15', online: false, paired_at: 1700000200 },
                { id: 'apk-1', name: 'APK Translator', online: true, platform: 'win64_apk', isApkTranslator: true },
            ],
            rawNames
        );
        assert.deepEqual(
            offlineDedup.devices.map(d => d.id),
            ['27c1462c', 'phone-1', 'apk-1']
        );
        assert.equal(offlineDedup.keptEmulatorId, '27c1462c');
        assert.deepEqual(offlineDedup.duplicateIdsToRemove, ['a7c693c6']);

        // 2. 两条均离线且均无 paired_at（兼容旧版 daemon）：不凭随机 ID 顺序盲目删除，等待上线或新版 daemon 接管
        const offlineNoTs = deduplicateManagedBuiltinEmulatorDevices(
            [
                { id: '27c1462c', name: 'Android 15', online: false },
                { id: 'a7c693c6', name: 'Android 15', online: false },
            ],
            rawNames,
            '27c1462c'
        );
        assert.deepEqual(
            offlineNoTs.devices.map(d => d.id),
            ['27c1462c', 'a7c693c6']
        );
        assert.equal(offlineNoTs.keptEmulatorId, '27c1462c');
        assert.deepEqual(offlineNoTs.duplicateIdsToRemove, []);

        // 3. 一条在线一条离线：优先保留在线项并将离线冗余项标记为待移除
        const onlineDedup = deduplicateManagedBuiltinEmulatorDevices(
            [
                { id: '27c1462c', name: 'Android 15', online: true, paired_at: 1700000200 },
                { id: 'a7c693c6', name: 'Android 15', online: false, paired_at: 1700000400 },
            ],
            rawNames
        );
        assert.deepEqual(
            onlineDedup.devices.map(d => d.id),
            ['27c1462c']
        );
        assert.equal(onlineDedup.keptEmulatorId, '27c1462c');
        assert.deepEqual(onlineDedup.duplicateIdsToRemove, ['a7c693c6']);

        // 4. 两条均在线（例如同时连着外部 AVD）：保留全部在线项不误隐藏，也不触发自动清理
        const bothOnline = deduplicateManagedBuiltinEmulatorDevices(
            [
                { id: '27c1462c', name: 'Android 15', online: true, paired_at: 1700000200 },
                { id: 'a7c693c6', name: 'Android 15', online: true, paired_at: 1700000400 },
            ],
            rawNames
        );
        assert.deepEqual(
            bothOnline.devices.map(d => d.id),
            ['27c1462c', 'a7c693c6']
        );
        assert.equal(bothOnline.keptEmulatorId, 'a7c693c6');
        assert.deepEqual(bothOnline.duplicateIdsToRemove, []);

        // 5. 远程 Windows PC（platform === 'windows_pc'）即使主机名含 sdk_gphone 也绝不可被误判为受管安卓模拟器
        assert.equal(isManagedBuiltinSdkEmulatorName('PC sdk_gphone_host', 'windows_pc'), false);
        assert.equal(isManagedBuiltinSdkEmulatorName('mcdk_android_15', 'windows_pc'), false);
        assert.equal(isManagedBuiltinSdkEmulatorName('Google sdk_gphone64_x86_64', 'win64_apk'), false);
        assert.equal(isManagedBuiltinSdkEmulatorName('Google sdk_gphone64_x86_64', 'android'), true);
        assert.equal(isManagedBuiltinSdkEmulatorName('mcdk_android_15', undefined), true);
    });

    it('reconciles, exclusively assigns, and prunes stale deviceAdbSerials across workspaces and daemon dedup', () => {
        // 1. 工作区 A 首次迁移至全局状态
        const initA = reconcileDeviceAdbSerialMapOnInit(undefined, { 'phone-a': 'SER-A', 'emu-old': 'emulator-5554' });
        assert.deepEqual(initA.serials, { 'phone-a': 'SER-A', 'emu-old': 'emulator-5554' });
        assert.equal(initA.shouldUpdateGlobal, true);
        assert.equal(initA.shouldClearWorkspace, true);

        // 2. 切到工作区 B 时不丢失工作区 B 独有未迁移项，且以全局映射优先
        const initB = reconcileDeviceAdbSerialMapOnInit(initA.serials, { 'phone-a': 'OLD-SER', 'phone-b': 'SER-B' });
        assert.deepEqual(initB.serials, { 'phone-a': 'SER-A', 'emu-old': 'emulator-5554', 'phone-b': 'SER-B' });
        assert.equal(initB.shouldUpdateGlobal, true);
        assert.equal(initB.shouldClearWorkspace, true);

        // 3. 当 daemon.cpp 自动去重移除了 emu-old 后，按权威活跃设备集剔除幽灵映射，不阻塞新设备占用该序列号
        const pruned = pruneStaleDeviceAdbSerials(initB.serials, new Set(['phone-a', 'phone-b', 'emu-new']));
        assert.equal(pruned.changed, true);
        assert.deepEqual(pruned.serials, { 'phone-a': 'SER-A', 'phone-b': 'SER-B' });

        // 4. 同一物理序列号赋给新设备 ID 时，排他性清除指向该序列号的旧 ID 键
        const assigned = assignDeviceAdbSerial(
            { 'emu-old': 'emulator-5554', 'phone-a': 'SER-A' },
            'emu-new',
            'emulator-5554'
        );
        assert.equal(assigned.changed, true);
        assert.deepEqual(assigned.serials, { 'phone-a': 'SER-A', 'emu-new': 'emulator-5554' });

        // 5. 重复写入相同映射时不触发无谓落盘
        const noop = assignDeviceAdbSerial(assigned.serials, 'emu-new', 'emulator-5554');
        assert.equal(noop.changed, false);
        assert.deepEqual(noop.serials, assigned.serials);
    });
});
