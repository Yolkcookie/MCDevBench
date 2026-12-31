import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    buildCrossPlatformLaunchProgress,
    deriveLiveLaunchProgressFromDevice,
    formatTranslatorLaunchBadgeName,
} from './launchProgress';
import { NlkDeviceSummary } from './types';

describe('Cross-platform launch progress & offline status helpers', () => {
    it('builds 5-step launch progress for APK translator with ordered step states', () => {
        const bootProg = buildCrossPlatformLaunchProgress({
            sessionId: 'netherlink-apk-1',
            deviceId: 'apk-1',
            deviceName: 'APK Translator',
            platform: 'apk_translator',
            activeStep: 'boot_device',
            startedAtMs: 1000,
            isZh: true,
        });
        assert.equal(bootProg.totalSteps, 5);
        assert.equal(bootProg.stepIndex, 1);
        assert.equal(bootProg.steps[0].state, 'active');
        assert.equal(bootProg.steps[1].state, 'pending');
        assert.ok(bootProg.title.includes('动态转译器'));

        const engineProg = buildCrossPlatformLaunchProgress({
            sessionId: 'netherlink-apk-1',
            deviceId: 'apk-1',
            platform: 'apk_translator',
            activeStep: 'boot_engine',
            startedAtMs: 1000,
            isZh: true,
        });
        assert.equal(engineProg.stepIndex, 3);
        assert.equal(engineProg.steps[0].state, 'done');
        assert.equal(engineProg.steps[1].state, 'done');
        assert.equal(engineProg.steps[2].state, 'active');
        assert.equal(engineProg.steps[3].state, 'pending');

        assert.equal(
            formatTranslatorLaunchBadgeName('APK Translator', 'multi', true),
            'APK Translator · 多路并行'
        );
        assert.equal(
            formatTranslatorLaunchBadgeName('APK Translator', 'dual', true),
            'APK Translator · 多路并行'
        );
        assert.equal(
            formatTranslatorLaunchBadgeName('APK Translator', 'single', true),
            'APK Translator · 单路兼容'
        );
        assert.equal(
            formatTranslatorLaunchBadgeName('APK Translator', 'nemc', true),
            'APK Translator · 虚拟内存映射'
        );
        assert.equal(
            formatTranslatorLaunchBadgeName('APK Translator · 多路并行', 'multi', true),
            'APK Translator · 多路并行'
        );
        assert.equal(
            formatTranslatorLaunchBadgeName('APK Translator', 'multi', false),
            'APK Translator · Multi-Lane Parallel'
        );
    });

    it('builds 5-step launch progress for Android emulator including connector stage', () => {
        const connProg = buildCrossPlatformLaunchProgress({
            sessionId: 'netherlink-emu-1',
            deviceId: 'emu-1',
            deviceName: 'Android 15',
            platform: 'emulator',
            activeStep: 'start_connector',
            startedAtMs: 2000,
            isZh: true,
        });
        assert.equal(connProg.totalSteps, 5);
        assert.equal(connProg.stepIndex, 2);
        assert.equal(connProg.steps[0].id, 'boot_device');
        assert.equal(connProg.steps[0].state, 'done');
        assert.equal(connProg.steps[1].id, 'start_connector');
        assert.equal(connProg.steps[1].state, 'active');
        assert.ok(connProg.title.includes('连接器'));
    });

    it('derives fine-grained live progress from translator boot_stage and game phase', () => {
        const baseDevice: NlkDeviceSummary = {
            id: 'apk-99',
            name: 'APK Translator',
            online: true,
            paired: true,
            isApkTranslator: true,
        };

        const syncing = deriveLiveLaunchProgressFromDevice({
            sessionId: 'netherlink-apk-99',
            deviceId: 'apk-99',
            platform: 'apk_translator',
            device: { ...baseDevice, game: { phase: 'none' } },
            startedAtMs: 100,
            isZh: true,
        });
        assert.equal(syncing.stepIndex, 2);
        assert.equal(syncing.steps[1].id, 'sync_mods');

        const translating = deriveLiveLaunchProgressFromDevice({
            sessionId: 'netherlink-apk-99',
            deviceId: 'apk-99',
            platform: 'apk_translator',
            device: {
                ...baseDevice,
                game: { phase: 'loading', boot_stage: 'translating_engine' },
            },
            startedAtMs: 100,
            isZh: true,
        });
        assert.equal(translating.stepIndex, 3);
        assert.ok(translating.title.includes('ARM64→x64'));

        const loadingWorld = deriveLiveLaunchProgressFromDevice({
            sessionId: 'netherlink-apk-99',
            deviceId: 'apk-99',
            platform: 'apk_translator',
            device: {
                ...baseDevice,
                game: { phase: 'loading', boot_stage: 'loading_world' },
            },
            startedAtMs: 100,
            isZh: true,
        });
        assert.equal(loadingWorld.stepIndex, 4);
        assert.ok(loadingWorld.title.includes('测试存档'));

        const waitingHud = deriveLiveLaunchProgressFromDevice({
            sessionId: 'netherlink-apk-99',
            deviceId: 'apk-99',
            platform: 'apk_translator',
            device: {
                ...baseDevice,
                game: { phase: 'loading', boot_stage: 'waiting_hud' },
            },
            startedAtMs: 100,
            isZh: true,
        });
        assert.equal(waitingHud.stepIndex, 4);
        assert.ok(waitingHud.title.includes('游戏界面就绪'));

        const inWorld = deriveLiveLaunchProgressFromDevice({
            sessionId: 'netherlink-apk-99',
            deviceId: 'apk-99',
            platform: 'apk_translator',
            device: {
                ...baseDevice,
                game: { phase: 'in_world', boot_stage: 'in_world' },
            },
            startedAtMs: 100,
            isZh: true,
        });
        assert.equal(inWorld.stepIndex, 5);
        assert.equal(inWorld.steps[4].id, 'connect_stream');
    });

    it('derives live progress for Android emulator and direct phone sessions', () => {
        const emuDev: NlkDeviceSummary = {
            id: 'emu-5554',
            name: 'Android 15',
            online: true,
            paired: true,
            isEmulator: true,
            emulatorRunning: true,
            game: { phase: 'launching' },
        };
        const emuLaunching = deriveLiveLaunchProgressFromDevice({
            sessionId: 'netherlink-emu-5554',
            deviceId: 'emu-5554',
            platform: 'emulator',
            device: emuLaunchingDev(emuDev, 'launching'),
            startedAtMs: 500,
            isZh: true,
        });
        assert.equal(emuLaunching.stepIndex, 4);
        assert.ok(emuLaunching.title.includes('安卓模拟器'));

        const phoneProg = deriveLiveLaunchProgressFromDevice({
            sessionId: 'netherlink-phone-1',
            deviceId: 'phone-1',
            platform: 'phone',
            device: {
                id: 'phone-1',
                name: 'Pixel',
                online: true,
                paired: true,
                game: { phase: 'none' },
            },
            startedAtMs: 500,
            isZh: false,
        });
        assert.equal(phoneProg.totalSteps, 3);
        assert.equal(phoneProg.stepIndex, 1);
    });
});

function emuLaunchingDev(base: NlkDeviceSummary, phase: string): NlkDeviceSummary {
    return {
        ...base,
        game: { phase },
    };
}
