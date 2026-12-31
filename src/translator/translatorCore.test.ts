import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
    MANAGED_TRANSLATOR_APK_FILE_NAME,
    PE_IMAGE_FILE_MACHINE_AMD64,
    discoverAngleDirectory,
    inspectManagedTranslatorApk,
    inspectPeMachineType,
    installDeveloperApkToRuntimeDir,
    isValidX64AngleDirectory,
    normalizeTranslatorJitMode,
    resolveManagedTranslatorApkMetaPath,
    resolveManagedTranslatorApkPath,
    shouldSuggestMultiLaneFallbackOnLaunchFailure,
    validateDeveloperApkFile,
} from './core';

function buildMinimalPeStub(machine: number): Buffer {
    const buf = Buffer.alloc(128, 0);
    // DOS Header "MZ"
    buf.writeUInt16LE(0x5a4d, 0);
    // e_lfanew = 64
    buf.writeUInt32LE(64, 0x3c);
    // PE Signature "PE\0\0"
    buf.writeUInt32LE(0x00004550, 64);
    // IMAGE_FILE_HEADER.Machine
    buf.writeUInt16LE(machine, 68);
    return buf;
}

function buildStoredZipWithEntries(entryNames: readonly string[]): Buffer {
    const localChunks: Buffer[] = [];
    const cdChunks: Buffer[] = [];
    let localOffset = 0;

    for (const name of entryNames) {
        const nameBytes = Buffer.from(name, 'utf8');
        const payload = Buffer.from('stub', 'utf8');

        const localHdr = Buffer.alloc(30);
        localHdr.writeUInt32LE(0x04034b50, 0);
        localHdr.writeUInt16LE(20, 4);
        localHdr.writeUInt16LE(0, 6);
        localHdr.writeUInt16LE(0, 8);
        localHdr.writeUInt32LE(0, 10);
        localHdr.writeUInt32LE(0, 14);
        localHdr.writeUInt32LE(payload.length, 18);
        localHdr.writeUInt32LE(payload.length, 22);
        localHdr.writeUInt16LE(nameBytes.length, 26);
        localHdr.writeUInt16LE(0, 28);
        localChunks.push(localHdr, nameBytes, payload);

        const cdHdr = Buffer.alloc(46);
        cdHdr.writeUInt32LE(0x02014b50, 0);
        cdHdr.writeUInt16LE(20, 4);
        cdHdr.writeUInt16LE(20, 6);
        cdHdr.writeUInt16LE(0, 8);
        cdHdr.writeUInt16LE(0, 10);
        cdHdr.writeUInt32LE(0, 12);
        cdHdr.writeUInt32LE(0, 16);
        cdHdr.writeUInt32LE(payload.length, 20);
        cdHdr.writeUInt32LE(payload.length, 24);
        cdHdr.writeUInt16LE(nameBytes.length, 28);
        cdHdr.writeUInt16LE(0, 30);
        cdHdr.writeUInt16LE(0, 32);
        cdHdr.writeUInt16LE(0, 34);
        cdHdr.writeUInt16LE(0, 36);
        cdHdr.writeUInt32LE(0, 38);
        cdHdr.writeUInt32LE(localOffset, 42);
        cdChunks.push(cdHdr, nameBytes);

        localOffset += localHdr.length + nameBytes.length + payload.length;
    }

    const cdBody = Buffer.concat(cdChunks);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entryNames.length, 8);
    eocd.writeUInt16LE(entryNames.length, 10);
    eocd.writeUInt32LE(cdBody.length, 12);
    eocd.writeUInt32LE(localOffset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, cdBody, eocd]);
}

describe('APK Translator Core Utilities', () => {
    it('verifies x64 PE machine headers and discovers VS Code nested ANGLE directories', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-translator-test-'));
        try {
            const x86Dir = path.join(tmpRoot, 'x86-angle');
            fs.mkdirSync(x86Dir, { recursive: true });
            fs.writeFileSync(path.join(x86Dir, 'libEGL.dll'), buildMinimalPeStub(0x014c));
            fs.writeFileSync(path.join(x86Dir, 'libGLESv2.dll'), buildMinimalPeStub(0x014c));
            assert.equal(inspectPeMachineType(path.join(x86Dir, 'libEGL.dll')), 0x014c);
            assert.equal(isValidX64AngleDirectory(x86Dir), false);

            const vscodeRoot = path.join(tmpRoot, 'VSCode');
            const commitSubDir = path.join(vscodeRoot, '5333c1dd67');
            fs.mkdirSync(commitSubDir, { recursive: true });
            fs.writeFileSync(path.join(vscodeRoot, 'Code.exe'), 'stub');
            fs.writeFileSync(path.join(commitSubDir, 'libEGL.dll'), buildMinimalPeStub(PE_IMAGE_FILE_MACHINE_AMD64));
            fs.writeFileSync(path.join(commitSubDir, 'libGLESv2.dll'), buildMinimalPeStub(PE_IMAGE_FILE_MACHINE_AMD64));

            assert.equal(isValidX64AngleDirectory(commitSubDir), true);

            // 即使显式传入了 32 位目录，也必须跳过不兼容架构并命中 VS Code 自带的 x64 ANGLE 子目录
            const found = discoverAngleDirectory({
                configuredDir: x86Dir,
                execPath: path.join(vscodeRoot, 'Code.exe'),
                localAppData: path.join(tmpRoot, 'empty-localappdata'),
                androidHome: '',
                programFiles: path.join(tmpRoot, 'empty-pf'),
                programFilesX86: path.join(tmpRoot, 'empty-pf86'),
            });
            assert.equal(found.ready, true);
            assert.equal(found.source, 'vscode');
            assert.equal(found.angleDir.toLowerCase(), commitSubDir.toLowerCase());
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('validates ARM64 developer APKs via ZIP EOCD without loading entire archive', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-apk-zip-test-'));
        try {
            const validApk = path.join(tmpRoot, 'dev_arm64.apk');
            fs.writeFileSync(
                validApk,
                buildStoredZipWithEntries([
                    'AndroidManifest.xml',
                    'assets/vanilla.mcp',
                    'lib/arm64-v8a/libminecraftpe.so',
                ])
            );
            const okRes = validateDeveloperApkFile(validApk);
            assert.equal(okRes.valid, true);
            assert.equal(okRes.hasArm64Lib, true);

            const arm32OnlyApk = path.join(tmpRoot, 'dev_arm32.apk');
            fs.writeFileSync(
                arm32OnlyApk,
                buildStoredZipWithEntries(['AndroidManifest.xml', 'lib/armeabi-v7a/libminecraftpe.so'])
            );
            const arm32Res = validateDeveloperApkFile(arm32OnlyApk);
            assert.equal(arm32Res.valid, false);
            assert.equal(arm32Res.hasOtherArchLib, true);
            assert.equal(arm32Res.errorCode, 'missing_arm64_lib');

            const connectorApk = path.join(tmpRoot, 'MCDevBench-0.3.0.apk');
            fs.writeFileSync(
                connectorApk,
                buildStoredZipWithEntries(['AndroidManifest.xml', 'lib/arm64-v8a/libnetherlink_agent.so'])
            );
            const connRes = validateDeveloperApkFile(connectorApk);
            assert.equal(connRes.valid, false);
            assert.equal(connRes.hasOtherArchLib, false);
            assert.equal(connRes.errorCode, 'missing_arm64_lib');

            const corruptFile = path.join(tmpRoot, 'broken.apk');
            fs.writeFileSync(corruptFile, 'not a zip file at all');
            const brokenRes = validateDeveloperApkFile(corruptFile);
            assert.equal(brokenRes.valid, false);
            assert.equal(brokenRes.errorCode, 'not_zip');

            const missingRes = validateDeveloperApkFile(path.join(tmpRoot, 'no_such.apk'));
            assert.equal(missingRes.valid, false);
            assert.equal(missingRes.errorCode, 'not_found');
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('normalizes translator JIT mode safely with nemc as default', () => {
        assert.equal(normalizeTranslatorJitMode('nemc'), 'nemc');
        assert.equal(normalizeTranslatorJitMode('multi'), 'multi');
        assert.equal(normalizeTranslatorJitMode('dual'), 'multi');
        assert.equal(normalizeTranslatorJitMode('single'), 'single');
        assert.equal(normalizeTranslatorJitMode('nemc-dev-runner'), 'nemc');
        assert.equal(normalizeTranslatorJitMode('anything_else'), 'nemc');
        assert.equal(normalizeTranslatorJitMode(undefined), 'nemc');

        const repoRoot = path.resolve(__dirname, '..', '..');
        const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
            contributes?: {
                configuration?: {
                    properties?: {
                        'mcdev-bench'?: {
                            patternProperties?: Record<
                                string,
                                { properties?: Record<string, { default?: unknown; enum?: unknown[] }> }
                            >;
                        };
                    };
                };
            };
        };
        const patternBlocks = Object.values(
            pkgJson.contributes?.configuration?.properties?.['mcdev-bench']?.patternProperties ?? {}
        );
        const jitProp = patternBlocks[0]?.properties?.['apkTranslator.jitMode'];
        assert.equal(jitProp?.default, 'nemc');
        assert.deepEqual(jitProp?.enum, ['nemc', 'multi', 'single']);

        const managerTs = fs.readFileSync(path.join(repoRoot, 'src/translator/manager.ts'), 'utf8');
        assert.equal(
            managerTs.includes('if (!gameCurrentlyRunning && !wasTranslatorActive)'),
            true,
            'Switching JIT engine while translator is stopped must only save preference without starting daemon'
        );

        // 验证第一引擎（虚拟内存映射）启动失败时触发切换「多路并行」建议，且排除非引擎错误与其他引擎
        assert.equal(
            shouldSuggestMultiLaneFallbackOnLaunchFailure({
                isTranslatorTarget: true,
                jitMode: 'nemc',
                errorMessage: 'nemc-dev-runner.exe failed to initialize',
            }),
            true
        );
        assert.equal(
            shouldSuggestMultiLaneFallbackOnLaunchFailure({
                isTranslatorTarget: true,
                jitMode: 'multi',
                errorMessage: 'nl_apk_host.exe failed to initialize',
            }),
            false
        );
        assert.equal(
            shouldSuggestMultiLaneFallbackOnLaunchFailure({
                isTranslatorTarget: true,
                jitMode: 'single',
                errorMessage: 'nl_apk_host.exe failed to initialize',
            }),
            false
        );
        assert.equal(
            shouldSuggestMultiLaneFallbackOnLaunchFailure({
                isTranslatorTarget: false,
                jitMode: 'nemc',
                errorMessage: 'emulator failed',
            }),
            false
        );
        assert.equal(
            shouldSuggestMultiLaneFallbackOnLaunchFailure({
                isTranslatorTarget: true,
                jitMode: 'nemc',
                aborted: true,
                errorMessage: 'cancelled',
            }),
            false
        );
        assert.equal(
            shouldSuggestMultiLaneFallbackOnLaunchFailure({
                isTranslatorTarget: true,
                jitMode: 'nemc',
                errorMessage: 'Developer APK path is not configured or does not exist',
            }),
            false
        );
    });

    it('installs developer APK into self-contained runtime app/base.apk and cleans stale jit-cache on overwrite', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-managed-apk-test-'));
        try {
            const externalDir = path.join(tmpRoot, 'downloads');
            const runtimeDir = path.join(tmpRoot, 'translator-runtime');
            fs.mkdirSync(externalDir, { recursive: true });

            assert.equal(inspectManagedTranslatorApk(runtimeDir).installed, false);

            const externalApk = path.join(externalDir, 'dev_launcher_3.11.100.apk');
            fs.writeFileSync(
                externalApk,
                buildStoredZipWithEntries([
                    'AndroidManifest.xml',
                    'assets/vanilla.mcp',
                    'lib/arm64-v8a/libminecraftpe.so',
                ])
            );

            const firstInstall = await installDeveloperApkToRuntimeDir(externalApk, runtimeDir);
            assert.equal(firstInstall.installed, true);
            assert.equal(firstInstall.apkPath, resolveManagedTranslatorApkPath(runtimeDir));
            assert.equal(path.basename(firstInstall.apkPath), MANAGED_TRANSLATOR_APK_FILE_NAME);
            assert.equal(firstInstall.displayFileName, 'dev_launcher_3.11.100.apk');
            assert.equal(fs.existsSync(resolveManagedTranslatorApkMetaPath(runtimeDir)), true);

            // 删除外部下载目录中的源安装包后，转译器自有目录内的游戏包依然独立有效
            fs.rmSync(externalApk, { force: true });
            const afterSourceDeleted = inspectManagedTranslatorApk(runtimeDir);
            assert.equal(afterSourceDeleted.installed, true);
            assert.equal(afterSourceDeleted.displayFileName, 'dev_launcher_3.11.100.apk');

            // 模拟产生旧版 JIT 缓存后再次覆盖安装新版本开发者包，断言旧 JIT 缓存自动清空
            const jitCacheDir = path.join(runtimeDir, 'jit-cache');
            fs.mkdirSync(jitCacheDir, { recursive: true });
            const staleCacheFile = path.join(jitCacheDir, 'stale_block.bin');
            fs.writeFileSync(staleCacheFile, 'old-jit-code');

            const nextExternalApk = path.join(externalDir, 'dev_launcher_3.12.0.apk');
            fs.writeFileSync(
                nextExternalApk,
                buildStoredZipWithEntries([
                    'AndroidManifest.xml',
                    'lib/arm64-v8a/libminecraftpe.so',
                ])
            );
            const secondInstall = await installDeveloperApkToRuntimeDir(nextExternalApk, runtimeDir);
            assert.equal(secondInstall.installed, true);
            assert.equal(secondInstall.displayFileName, 'dev_launcher_3.12.0.apk');
            assert.equal(fs.existsSync(staleCacheFile), false);

            // 验证 apk-meta.json 持久化了 validatedArm64 与 mtimeMs，避免冷启动重复扫描数十 MB ZIP 中央目录
            const persistedMeta = JSON.parse(
                fs.readFileSync(resolveManagedTranslatorApkMetaPath(runtimeDir), 'utf8')
            ) as { validatedArm64?: boolean; sizeBytes?: number; mtimeMs?: number };
            assert.equal(persistedMeta.validatedArm64, true);
            assert.equal(typeof persistedMeta.sizeBytes, 'number');
            assert.equal(typeof persistedMeta.mtimeMs, 'number');
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('enforces translator 3-engine world-reload invariants and emulator FMOD hook / silent-channel guards', () => {
        const repoRoot = path.resolve(__dirname, '..', '..');
        const readRepoFile = (relPath: string): string =>
            fs.readFileSync(path.join(repoRoot, relPath), 'utf8');

        // 1. 安卓模拟器与跨架构二进制转译（ndk_translation / houdini）必须彻底跳过 FMOD GOT 采集钩子
        const engineBridgeJava = readRepoFile(
            'native/netherlink/android/app/src/main/java/dev/netherlink/game/EngineBridge.java'
        );
        const engineBridgeJni = readRepoFile(
            'native/netherlink/src/game_bridge/src/engine_bridge_jni.cpp'
        );
        assert.equal(engineBridgeJava.includes('libndk_translation.so'), true);
        assert.equal(engineBridgeJava.includes('libhoudini.so'), true);
        assert.equal(engineBridgeJni.includes('libndk_translation.so'), true);
        assert.equal(engineBridgeJni.includes('libhoudini.so'), true);
        assert.equal(engineBridgeJava.includes('isEmulatorRuntime()'), true);
        assert.equal(engineBridgeJni.includes('isRunningUnderEmulatorOrTranslation'), true);

        // 2. 安卓模拟器非游戏系统音轨必须通过 AudioManager 静音、通知渠道无声，且严禁对 STREAM_ALARM(4) 执行非法 --set 0
        const bootReceiverJava = readRepoFile(
            'native/netherlink/android/app/src/main/java/dev/netherlink/agent/BootReceiver.java'
        );
        const agentServiceJava = readRepoFile(
            'native/netherlink/android/app/src/main/java/dev/netherlink/agent/AgentService.java'
        );
        const agentControllerJava = readRepoFile(
            'native/netherlink/android/app/src/main/java/dev/netherlink/agent/AgentController.java'
        );
        const bootRepairTs = readRepoFile('src/emulator/bootRepair.ts');
        const emuManagerTs = readRepoFile('src/emulator/manager.ts');
        assert.equal(bootReceiverJava.includes('applySilentSystemAudioOnEmulator'), true);
        assert.equal(bootReceiverJava.includes('AudioManager.STREAM_NOTIFICATION'), true);
        assert.equal(bootReceiverJava.includes('AudioManager.ADJUST_MUTE'), true);
        assert.equal(bootReceiverJava.includes('AudioManager.STREAM_MUSIC'), true);
        assert.equal(bootReceiverJava.includes('AudioManager.ADJUST_UNMUTE'), true);
        assert.equal(agentServiceJava.includes('"agent_silent"'), true);
        assert.equal(agentServiceJava.includes('setSound(null, null)'), true);
        assert.equal(agentControllerJava.includes('setSound(null, null)'), true);
        assert.equal(bootRepairTs.includes('--stream 4 --set 0'), false);
        assert.equal(emuManagerTs.includes('--stream 4 --set 0'), false);

        // 3. 世界启动脚本必须支持无抛错静默重试且在重试轮次跳过磁盘删档与 level.dat 改写
        const startWorldPy = readRepoFile(
            'native/netherlink/android/app/src/main/resources/netherlink/nl_start_world.py'
        );
        assert.equal(startWorldPy.includes('ALLOW_PLAY_RETRY'), true);
        assert.equal(startWorldPy.includes('IS_PLAY_RETRY_ATTEMPT'), true);
        assert.equal(startWorldPy.includes('_nl_last_play_world_ok'), true);
        assert.equal(startWorldPy.includes('if not _is_retry_attempt:'), true);
        assert.equal(startWorldPy.includes("or 'developer'"), true);
        assert.equal(startWorldPy.includes("InitOfflinePlayer(0, 'NetherLink')"), false);

        // 4. 虚拟内存映射（nemc-dev-runner）与单/多路转译器（nl_apk_host）必须同步具备 CheckPlayWorld 重试与屏幕栈 hud_screen 识别
        const nemcServeCpp = readRepoFile('native/nemc-dev-runner/src/runtime/serve/mcdev_serve.cpp');
        const apkDaemonBridgeCpp = readRepoFile('native/netherlink/src/apk_host/host/daemon_bridge.cpp');
        assert.equal(nemcServeCpp.includes('CheckPlayWorld'), true);
        assert.equal(nemcServeCpp.includes('IS_PLAY_RETRY_ATTEMPT'), true);
        assert.equal(nemcServeCpp.includes('get_all_screen_fullnames'), true);
        assert.equal(apkDaemonBridgeCpp.includes('checkPlayWorld'), true);
        assert.equal(apkDaemonBridgeCpp.includes('IS_PLAY_RETRY_ATTEMPT'), true);
        assert.equal(apkDaemonBridgeCpp.includes('get_all_screen_fullnames'), true);

        // 5. 单/多路转译器（nl_apk_host）必须拦截退档误退、支持 3 路并发与服务端高优调度，并在重进存档期间对称退出实时配对以恢复 8,000,000 批量加载预算
        const apkRuntimeCpp = readRepoFile('native/netherlink/src/apk_host/host/runtime.cpp');
        const apkPlatformCpp = readRepoFile('native/netherlink/src/apk_host/host/platform.cpp');
        assert.equal(apkPlatformCpp.includes('ignoreActivityQuit_'), true);
        assert.equal(apkDaemonBridgeCpp.includes('setIgnoreActivityQuit(true)'), true);
        assert.equal(apkDaemonBridgeCpp.includes('leaveRealtimeMode()'), true);
        assert.equal(apkRuntimeCpp.includes('void Host::leaveRealtimeMode()'), true);
        assert.equal(apkRuntimeCpp.includes("budget = 8'000'000ULL;"), true);
        assert.equal(apkRuntimeCpp.includes('tagGuestThreadName'), true);
        assert.equal(
            apkRuntimeCpp.indexOf('if (other) current = scheduled;') < apkRuntimeCpp.indexOf('if (paused) {'),
            true
        );

        // 6. 帧率与模拟器横屏内嵌门禁：禁止常驻开启每帧 glReadPixels 回读、禁止运行期开启 cycle counting、禁止失焦打入 13 FPS 限帧、禁止模拟器内嵌自锁 9:16
        const apkInputCpp = readRepoFile('native/netherlink/src/apk_host/host/input.cpp');
        const apkWindowCpp = readRepoFile('native/netherlink/src/apk_host/host/window.cpp');
        const viewportDockCpp = readRepoFile('native/mcdevtool/tools/mcdk_api/src/viewport_dock.cpp');
        assert.equal(nemcServeCpp.includes('graphics_->SetCaptureEnabled(false)'), true);
        assert.equal(nemcServeCpp.includes('graphics_->SetCaptureEnabled(true)'), false);
        assert.equal(
            nemcServeCpp.includes('run_opts.jit_cfg.enable_cycle_counting = run_opts.enable_cycle_counting_in_run'),
            true
        );
        assert.equal(apkInputCpp.includes('if (!event.code)'), true);
        assert.equal(apkWindowCpp.includes('case WM_SYSKEYDOWN:'), true);
        assert.equal(apkWindowCpp.includes('applyAltTouchToggle'), true);
        assert.equal(apkWindowCpp.includes('SC_KEYMENU'), true);
        assert.equal(apkWindowCpp.includes('ShowCursor(FALSE)'), true);
        assert.equal(apkWindowCpp.includes('ShowCursor(TRUE)'), true);
        assert.equal(apkRuntimeCpp.includes('setGameplay(true);'), true);
        assert.equal(apkRuntimeCpp.includes('queryNativeIsInGame'), true);
        assert.equal(viewportDockCpp.includes('constexpr double aspect = 16.0 / 9.0;'), true);
        assert.equal(viewportDockCpp.includes('aspect = 9.0 / 16.0;'), false);

        // 7. CLI --jit 参数白名单必须包含 multi，且 nemc 触控切换不得因失焦/按 Esc/开关模组 UI 自动打回键鼠
        const nlkCommandsCpp = readRepoFile('native/netherlink/src/host/cli/src/commands.cpp');
        const nemcInputCtxHpp = readRepoFile('native/nemc-dev-runner/include/nemc/runtime/input_context.hpp');
        assert.equal(
            nlkCommandsCpp.includes('valued("jit", "mode", "Translator execution engine mode", {"multi", "dual", "single", "nemc"})'),
            true
        );
        assert.equal(nemcInputCtxHpp.includes('if (ev.kind == DesktopInputKind::WindowFocus)'), false);
        assert.equal(nemcInputCtxHpp.includes('if (was_hud && !is_hud && !cursor_lock_requested)'), false);

        // 8. 真机 PE 音频串流门禁：音频开关必须带会话代际号防重连竞态、:agent 转发层必须独立排队音频包、OpenSL ES GUID 必须正确
        const screenStreamerJava = readRepoFile(
            'native/netherlink/android/app/src/main/java/dev/netherlink/game/ScreenStreamer.java'
        );
        const agentJniCpp = readRepoFile('native/netherlink/src/agent/src/agent_jni.cpp');
        assert.equal(screenStreamerJava.includes('claimAudioSession()'), true);
        assert.equal(screenStreamerJava.includes('releaseAudioSession(audioSessionGen)'), true);
        assert.equal(screenStreamerJava.includes('at.interrupt();'), true);
        assert.equal(agentJniCpp.includes('kCodecImaAdpcm'), true);
        assert.equal(agentJniCpp.includes('queuedAudio_'), true);
        assert.equal(engineBridgeJni.includes('0x198e4940u'), true);
        assert.equal(engineBridgeJni.includes('0x3b60d920u'), false);
        assert.equal(engineBridgeJni.includes('wrapPreResolvedFmodGlobals'), true);
        assert.equal(engineBridgeJni.includes('Java_dev_netherlink_game_EngineBridge_nativeMirrorPcm16'), true);
        const fmodAudioDeviceJava = readRepoFile(
            'native/netherlink/android/app/src/main/java/org/fmod/AudioDevice.java'
        );
        const proguardRules = readRepoFile('native/netherlink/android/app/proguard-rules.pro');
        assert.equal(fmodAudioDeviceJava.includes('EngineBridge.mirrorPcm16('), true);
        assert.equal(proguardRules.includes('-keep class org.fmod.AudioDevice { *; }'), true);
    });
});
