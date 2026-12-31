import {
    NetherLinkLaunchProgress,
    NetherLinkLaunchStepId,
    NetherLinkLaunchStepItem,
    NlkDeviceSummary,
} from './types';

export type CrossPlatformTargetKind = 'apk_translator' | 'emulator' | 'phone' | 'remote_pc';
export type TranslatorEngineKind = 'multi' | 'single' | 'nemc';

export function formatTranslatorEngineLabel(
    jitMode: TranslatorEngineKind | 'dual' | undefined,
    isZh: boolean
): string {
    switch (jitMode) {
        case 'single':
            return isZh ? '单路兼容' : 'Single-Lane Compatible';
        case 'nemc':
            return isZh ? '虚拟内存映射' : 'Virtual Memory Mapping';
        case 'multi':
        case 'dual':
        default:
            return isZh ? '多路并行' : 'Multi-Lane Parallel';
    }
}

export function formatTranslatorLaunchBadgeName(
    baseName: string | undefined,
    jitMode: TranslatorEngineKind | 'dual' | undefined,
    isZh: boolean
): string {
    const cleanBase = (baseName || '').trim() || 'APK Translator';
    if (!jitMode) {
        return cleanBase;
    }
    const engineLabel = formatTranslatorEngineLabel(jitMode, isZh);
    const suffix = ` · ${engineLabel}`;
    if (cleanBase.endsWith(suffix)) {
        return cleanBase;
    }
    return `${cleanBase}${suffix}`;
}

interface StepTemplate {
    readonly id: NetherLinkLaunchStepId;
    readonly zh: string;
    readonly en: string;
}

const TRANSLATOR_STEPS: readonly StepTemplate[] = [
    { id: 'boot_device', zh: '启动动态转译器', en: 'Start dynamic translator' },
    { id: 'sync_mods', zh: '同步模组与世界配置', en: 'Sync mods & world settings' },
    { id: 'boot_engine', zh: '挂载 APK 与转译游戏引擎', en: 'Mount APK & translate engine' },
    { id: 'enter_world', zh: '加载测试存档并进入世界', en: 'Load world & enter game' },
    { id: 'connect_stream', zh: '建立实时画面流', en: 'Connect live video stream' },
];

const EMULATOR_STEPS: readonly StepTemplate[] = [
    { id: 'boot_device', zh: '启动安卓模拟器', en: 'Boot Android emulator' },
    { id: 'start_connector', zh: '启动连接器并建立连接', en: 'Start connector & establish tunnel' },
    { id: 'sync_mods', zh: '同步模组与世界配置', en: 'Sync mods & world settings' },
    { id: 'enter_world', zh: '启动 Minecraft 并进入世界', en: 'Launch Minecraft & enter world' },
    { id: 'connect_stream', zh: '建立实时画面流', en: 'Connect live video stream' },
];

const DIRECT_DEVICE_STEPS: readonly StepTemplate[] = [
    { id: 'sync_mods', zh: '同步模组与世界配置', en: 'Sync mods & world settings' },
    { id: 'enter_world', zh: '启动 Minecraft 并进入世界', en: 'Launch Minecraft & enter world' },
    { id: 'connect_stream', zh: '建立实时画面流', en: 'Connect live video stream' },
];

function getStepTemplates(platform: CrossPlatformTargetKind): readonly StepTemplate[] {
    if (platform === 'apk_translator') {
        return TRANSLATOR_STEPS;
    }
    if (platform === 'emulator') {
        return EMULATOR_STEPS;
    }
    return DIRECT_DEVICE_STEPS;
}

export interface BuildLaunchProgressOptions {
    readonly sessionId: string;
    readonly deviceId: string;
    readonly deviceName?: string;
    readonly translatorJitMode?: TranslatorEngineKind;
    readonly platform: CrossPlatformTargetKind;
    readonly activeStep: NetherLinkLaunchStepId;
    readonly startedAtMs: number;
    readonly isZh: boolean;
    readonly title?: string;
    readonly detail?: string;
}

function defaultStageCopy(
    platform: CrossPlatformTargetKind,
    activeStep: NetherLinkLaunchStepId,
    isZh: boolean
): { title: string; detail: string } {
    switch (activeStep) {
        case 'boot_device':
            if (platform === 'apk_translator') {
                return isZh
                    ? {
                          title: '正在启动动态转译器...',
                          detail: '正在拉起转译器守护进程并与本地 MCDevBench 设备中心建立连接...',
                      }
                    : {
                          title: 'Starting APK dynamic translator...',
                          detail: 'Launching translator agent and pairing with local MCDevBench hub...',
                      };
            }
            return isZh
                ? {
                      title: '正在启动安卓模拟器...',
                      detail: '正在引导 Android 系统内核（快照恢复约 10~25 秒，首次冷启动约 35~90 秒）...',
                  }
                : {
                      title: 'Booting Android emulator...',
                      detail: 'Starting Android system image (quickboot ~15s, cold boot ~45-90s)...',
                  };
        case 'start_connector':
            return isZh
                ? {
                      title: '正在启动模拟器的连接器...',
                      detail: 'Android 系统已就绪，正在后台唤醒 MCDevBench 连接器并建立高速通信隧道...',
                  }
                : {
                      title: 'Starting emulator connector...',
                      detail: 'Android system ready. Waking MCDevBench connector and establishing ADB tunnel...',
                  };
        case 'sync_mods':
            if (platform === 'apk_translator') {
                return isZh
                    ? {
                          title: '正在同步模组与世界配置...',
                          detail: '正在扫描项目行为包、资源包与 Python 脚本并写入转译器沙盒...',
                      }
                    : {
                          title: 'Syncing mods & world settings...',
                          detail: 'Writing behavior packs, resource packs, scripts, and world config into translator sandbox...',
                      };
            }
            return isZh
                ? {
                      title: '正在同步模组与世界配置...',
                      detail: '正在扫描项目行为包、资源包与 Python 脚本并增量同步至目标设备...',
                  }
                : {
                      title: 'Syncing mods & world settings...',
                      detail: 'Incrementally syncing behavior packs, resource packs, and scripts to target device...',
                  };
        case 'boot_engine':
            return isZh
                ? {
                      title: '正在通过 ARM64→x64 动态转译加载游戏引擎...',
                      detail: '正在挂载开发者 APK、编译 JIT 指令块并初始化 ANGLE D3D11（首次启动或清空缓存后耗时较久，请稍候）...',
                  }
                : {
                      title: 'Translating & initializing Minecraft engine (ARM64→x64)...',
                      detail: 'Mounting APK, compiling JIT blocks, and initializing ANGLE D3D11 (first run takes longer)...',
                  };
        case 'enter_world':
            return isZh
                ? {
                      title: '正在加载测试存档并进入世界...',
                      detail: '正在初始化游戏运行时、加载附加包资源并生成测试世界地形...',
                  }
                : {
                      title: 'Loading test world...',
                      detail: 'Initializing runtime, loading add-ons, and entering test world...',
                  };
        case 'connect_stream':
            return isZh
                ? {
                      title: '正在建立实时画面流...',
                      detail: '已成功进入测试世界，正在连接高清实时游戏画面...',
                  }
                : {
                      title: 'Connecting real-time video stream...',
                      detail: 'Entered test world. Attaching live video stream...',
                  };
    }
}

export function buildCrossPlatformLaunchProgress(
    options: BuildLaunchProgressOptions
): NetherLinkLaunchProgress {
    const templates = getStepTemplates(options.platform);
    let activeIdx = templates.findIndex(item => item.id === options.activeStep);
    if (activeIdx < 0) {
        activeIdx = 0;
    }

    const steps: NetherLinkLaunchStepItem[] = templates.map((item, idx) => ({
        id: item.id,
        label: options.isZh ? item.zh : item.en,
        state: idx < activeIdx ? 'done' : idx === activeIdx ? 'active' : 'pending',
    }));

    const fallback = defaultStageCopy(options.platform, templates[activeIdx].id, options.isZh);
    const resolvedDeviceName =
        options.platform === 'apk_translator' && options.translatorJitMode
            ? formatTranslatorLaunchBadgeName(options.deviceName, options.translatorJitMode, options.isZh)
            : options.deviceName;
    return {
        sessionId: options.sessionId,
        deviceId: options.deviceId,
        ...(resolvedDeviceName ? { deviceName: resolvedDeviceName } : {}),
        platform: options.platform,
        title: options.title?.trim() || fallback.title,
        detail: options.detail?.trim() || fallback.detail,
        startedAtMs: options.startedAtMs,
        stepIndex: activeIdx + 1,
        totalSteps: templates.length,
        steps,
    };
}

/**
 * 在 `nlk launch` 执行期间，根据目标设备实时上报的 `game.phase` 与 `game.boot_stage` 推断当前具体加载阶段。
 */
export function deriveLiveLaunchProgressFromDevice(options: {
    readonly sessionId: string;
    readonly deviceId: string;
    readonly deviceName?: string;
    readonly translatorJitMode?: TranslatorEngineKind;
    readonly platform: CrossPlatformTargetKind;
    readonly device?: NlkDeviceSummary;
    readonly startedAtMs: number;
    readonly isZh: boolean;
}): NetherLinkLaunchProgress {
    const phase = options.device?.game?.phase || 'none';
    const bootStage = options.device?.game?.boot_stage || '';
    const { isZh, platform } = options;

    if (phase === 'in_world') {
        return buildCrossPlatformLaunchProgress({
            ...options,
            activeStep: 'connect_stream',
        });
    }

    if (platform === 'apk_translator') {
        if (phase === 'loading') {
            if (bootStage === 'waiting_hud') {
                return buildCrossPlatformLaunchProgress({
                    ...options,
                    activeStep: 'enter_world',
                    title: isZh ? '正在渲染世界画面并等待游戏界面就绪...' : 'Waiting for in-game HUD to render...',
                    detail: isZh
                        ? '测试存档已载入，正在完成场景绘制与游戏主界面初始化...'
                        : 'World level loaded. Finalizing scene rendering and HUD screen...',
                });
            }
            if (bootStage === 'starting_world' || bootStage === 'loading_world') {
                return buildCrossPlatformLaunchProgress({
                    ...options,
                    activeStep: 'enter_world',
                    title: isZh ? '正在加载测试存档与模组脚本...' : 'Loading test world & ModSDK scripts...',
                    detail: isZh
                        ? '游戏引擎已就绪，正在注入 ModSDK 调试桥、加载附加包并生成世界地形...'
                        : 'Engine ready. Injecting ModSDK bridge, loading add-ons, and opening level...',
                });
            }
            if (bootStage === 'initializing_engine') {
                return buildCrossPlatformLaunchProgress({
                    ...options,
                    activeStep: 'boot_engine',
                    title: isZh ? '正在初始化 Minecraft 游戏引擎与渲染管线...' : 'Initializing Minecraft engine & shaders...',
                    detail: isZh
                        ? 'ARM64→x64 核心指令已加载，正在启动游戏主循环与 ANGLE D3D11 着色器...'
                        : 'Core ARM64→x64 blocks ready. Running native game startup & ANGLE D3D11 shaders...',
                });
            }
            if (bootStage === 'mounting_apk' || bootStage === 'translating_engine') {
                return buildCrossPlatformLaunchProgress({
                    ...options,
                    activeStep: 'boot_engine',
                    title:
                        bootStage === 'translating_engine'
                            ? isZh
                                ? '正在挂载 APK 并编译 ARM64→x64 核心指令...'
                                : 'Mounting APK & translating ARM64→x64 core modules...'
                            : isZh
                              ? '正在挂载开发者 APK 与沙盒文件系统...'
                              : 'Mounting developer APK & sandbox storage...',
                    detail: isZh
                        ? '正在解析 APK 资源包、初始化虚拟内存与 ANGLE Direct3D 11 渲染后端...'
                        : 'Opening APK archive, mapping guest memory, and initializing ANGLE Direct3D 11...',
                });
            }
            return buildCrossPlatformLaunchProgress({
                ...options,
                activeStep: 'boot_engine',
            });
        }
        if (phase === 'launching') {
            return buildCrossPlatformLaunchProgress({
                ...options,
                activeStep: 'boot_engine',
                title: isZh ? '正在启动动态转译器引擎宿主...' : 'Spawning dynamic translator engine host...',
                detail: isZh
                    ? '模组与存档配置已同步，正在拉起 nl_apk_host 进程并初始化图形后端...'
                    : 'Mods synced. Launching nl_apk_host process and ANGLE graphics backend...',
            });
        }
        return buildCrossPlatformLaunchProgress({
            ...options,
            activeStep: 'sync_mods',
        });
    }

    if (platform === 'emulator') {
        if (phase === 'loading') {
            return buildCrossPlatformLaunchProgress({
                ...options,
                activeStep: 'enter_world',
                title: isZh ? '正在加载测试存档并进入世界...' : 'Loading test world in Android emulator...',
                detail: isZh
                    ? 'Minecraft 已在模拟器中启动，正在加载附加包资源、编译着色器并进入存档...'
                    : 'Minecraft is running in emulator. Loading add-ons and entering test world...',
            });
        }
        if (phase === 'launching') {
            return buildCrossPlatformLaunchProgress({
                ...options,
                activeStep: 'enter_world',
                title: isZh ? '正在安卓模拟器中启动 Minecraft...' : 'Launching Minecraft in Android emulator...',
                detail: isZh
                    ? '已拉起网易《我的世界测试版》，正在初始化游戏引擎与 Python 运行时...'
                    : 'Started NetEase Minecraft Dev in emulator. Initializing game engine...',
            });
        }
        return buildCrossPlatformLaunchProgress({
            ...options,
            activeStep: 'sync_mods',
        });
    }

    // 真机或远程 PC
    if (phase === 'launching' || phase === 'loading') {
        return buildCrossPlatformLaunchProgress({
            ...options,
            activeStep: 'enter_world',
            title:
                phase === 'launching'
                    ? isZh
                        ? '正在目标设备上启动 Minecraft...'
                        : 'Launching Minecraft on target device...'
                    : isZh
                      ? '正在加载测试存档并进入世界...'
                      : 'Loading test world on target device...',
        });
    }

    return buildCrossPlatformLaunchProgress({
        ...options,
        activeStep: 'sync_mods',
    });
}
