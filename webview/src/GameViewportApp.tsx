import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ManagedRuntimeSession,
  NetherLinkLaunchProgress,
  NetherLinkLaunchStepItem,
  NetherLinkSimulatorFrame,
  NetherLinkStateSnapshot,
  NetherLinkStreamCodecMode,
  NlkDeviceSummary,
  RuntimeSessionPlatform,
} from './types';
import {
  NetherLinkStreamPlayer,
  StreamRenderMetrics,
} from './utils/netherlinkStreamPlayer';
import { vscode } from './vscode';
import { EmulatorMobileIcon, TranslatorMobileIcon } from './components/PlatformIcons';
import './GameViewportApp.css';

interface TouchRipple {
  id: number;
  xPct: number;
  yPct: number;
  kind: 'tap' | 'hold';
}

interface LiveTouchSession {
  pointerId: number;
  startX: number;
  startY: number;
  startClientX: number;
  startClientY: number;
  curX: number;
  curY: number;
  startedAt: number;
  exceededSlop: boolean;
  isLiveStreamTouch: boolean;
  rafId: number | null;
  pendingMove: boolean;
  keepAliveTimer: number | null;
}

const TOUCH_SLOP_PX = 5;
const LIVE_TOUCH_KEEPALIVE_MS = 3000;
const LIVE_TOUCH_MAX_HOLD_MS = 60_000;
const NETHERLINK_PREFIX = 'netherlink-';
const FIDUCIAL_PATTERN_32 = 0xb4d296e1 >>> 0;

interface RandomFiducialPalette {
  hue0: number;
  rgb0: number;
  rgb1: number;
  css0: string;
  css1: string;
}

function hslToRgb24(hDeg: number, s: number, l: number): [number, number, number] {
  const h = ((hDeg % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) {
    r1 = c;
    g1 = x;
  } else if (h < 120) {
    r1 = x;
    g1 = c;
  } else if (h < 180) {
    g1 = c;
    b1 = x;
  } else if (h < 240) {
    g1 = x;
    b1 = c;
  } else if (h < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  return [
    Math.max(0, Math.min(255, Math.round((r1 + m) * 255))),
    Math.max(0, Math.min(255, Math.round((g1 + m) * 255))),
    Math.max(0, Math.min(255, Math.round((b1 + m) * 255))),
  ];
}

function packRgb24(rgb: [number, number, number]): number {
  return ((rgb[0] & 0xff) << 16) | ((rgb[1] & 0xff) << 8) | (rgb[2] & 0xff);
}

function toCssHex(rgb24: number): string {
  return `#${(rgb24 >>> 0).toString(16).padStart(6, '0')}`;
}

/**
 * 生成高区分度随机互补双色标尺调色板：
 * 若上次检测失败传入 prevHue，强制旋转色相角 80°~280° 以彻底错开用户自定义 VS Code 背景壁纸颜色。
 */
function generateRandomFiducialPalette(prevHue?: number): RandomFiducialPalette {
  const hue0 =
    typeof prevHue === 'number' && Number.isFinite(prevHue)
      ? (prevHue + 80 + Math.random() * 200) % 360
      : Math.random() * 360;
  const hue1 = (hue0 + 155 + Math.random() * 50) % 360;
  const swapBright = Math.random() >= 0.5;
  const c0Tuple = hslToRgb24(
    hue0,
    0.72 + Math.random() * 0.2,
    swapBright ? 0.6 + Math.random() * 0.14 : 0.2 + Math.random() * 0.1,
  );
  const c1Tuple = hslToRgb24(
    hue1,
    0.76 + Math.random() * 0.2,
    swapBright ? 0.2 + Math.random() * 0.1 : 0.6 + Math.random() * 0.14,
  );
  const rgb0 = packRgb24(c0Tuple);
  const rgb1 = packRgb24(c1Tuple);
  return {
    hue0,
    rgb0,
    rgb1,
    css0: toCssHex(rgb0),
    css1: toCssHex(rgb1),
  };
}

/**
 * 在视口顶边 3px 保护带内按整数物理像素绘制 36 格随机双色标尺（左 2 格 rgb0 + 32 格 0xB4D296E1 + 右 2 格 rgb0），
 * 自带左右保护色块，不依赖外部背景色；定位完成后立即隐藏。
 */
function drawOpticalFiducialBarcode(
  canvas: HTMLCanvasElement,
  dpr: number,
  palette: RandomFiducialPalette,
): number {
  const safeDpr = dpr > 0.25 ? dpr : 1;
  const cellPhysW = Math.max(3, Math.round(3 * safeDpr));
  const availTopPhysH = Math.max(2, Math.floor(3 * safeDpr));
  const physH = Math.max(2, availTopPhysH - (availTopPhysH >= 4 ? 1 : 0));
  const totalCells = 36;
  const totalPhysW = totalCells * cellPhysW;

  if (canvas.width !== totalPhysW || canvas.height !== physH) {
    canvas.width = totalPhysW;
    canvas.height = physH;
  }
  canvas.style.width = `${totalPhysW / safeDpr}px`;
  canvas.style.height = `${physH / safeDpr}px`;

  const ctx = canvas.getContext('2d', { alpha: false });
  if (ctx) {
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = palette.css0;
    ctx.fillRect(0, 0, totalPhysW, physH);
    ctx.fillStyle = palette.css1;
    for (let b = 0; b < 32; b++) {
      if (((FIDUCIAL_PATTERN_32 >>> (31 - b)) & 1) === 1) {
        ctx.fillRect((b + 2) * cellPhysW, 0, cellPhysW, physH);
      }
    }
  }
  return cellPhysW;
}

function extractDeviceId(sessionId?: string | null): string | null {
  if (typeof sessionId === 'string' && sessionId.startsWith(NETHERLINK_PREFIX)) {
    return sessionId.slice(NETHERLINK_PREFIX.length) || null;
  }
  return null;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function getSessionPlatformIcon(session: ManagedRuntimeSession): string {
  if (session.platform === 'emulator' || session.platform === 'apk_translator') {
    return 'codicon-vm';
  }
  if (session.platform === 'remote_pc' || session.platform === 'pc') {
    return 'codicon-device-desktop';
  }
  if (session.platform === 'phone' || Boolean(extractDeviceId(session.id))) {
    return 'codicon-device-mobile';
  }
  return 'codicon-device-desktop';
}

function formatElapsedDuration(elapsedMs: number, isZh: boolean): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) {
    return isZh ? `已用时 ${totalSec}s` : `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const padSec = String(secs).padStart(2, '0');
  return isZh ? `已用时 ${mins}m ${padSec}s` : `${mins}m ${padSec}s`;
}

function formatTranslatorBadgeLabel(
  baseName: string | undefined,
  jitMode: 'multi' | 'dual' | 'single' | 'nemc' | undefined,
  isZh: boolean,
): string {
  const cleanBase = (baseName || '').trim() || 'APK Translator';
  const engineLabel =
    jitMode === 'single'
      ? isZh
        ? '单路兼容'
        : 'Single-Lane Compatible'
      : jitMode === 'nemc'
        ? isZh
          ? '虚拟内存映射'
          : 'Virtual Memory Mapping'
        : isZh
          ? '多路并行'
          : 'Multi-Lane Parallel';
  const suffix = ` · ${engineLabel}`;
  return cleanBase.endsWith(suffix) ? cleanBase : `${cleanBase}${suffix}`;
}

function buildFallbackLaunchProgress(options: {
  session: ManagedRuntimeSession | null;
  device?: NlkDeviceSummary;
  snapshot: NetherLinkStateSnapshot | null;
  hasStreamFrame: boolean;
  isZh: boolean;
}): NetherLinkLaunchProgress {
  const { session, device, snapshot, hasStreamFrame, isZh } = options;
  const rawPlatform: RuntimeSessionPlatform =
    session?.platform ||
    (device?.isApkTranslator
      ? 'apk_translator'
      : device?.isEmulator
        ? 'emulator'
        : device?.isRemotePc
          ? 'remote_pc'
          : 'phone');
  const platform: NetherLinkLaunchProgress['platform'] =
    rawPlatform === 'apk_translator' || rawPlatform === 'emulator' || rawPlatform === 'remote_pc'
      ? rawPlatform
      : 'phone';
  const phase = device?.game?.phase || 'none';
  const bootStage = device?.game?.boot_stage || '';
  const startedAtMs = session?.startedAt && session.startedAt > 0 ? session.startedAt : Date.now();

  if (platform === 'apk_translator') {
    const transOnline = Boolean(device?.online ?? snapshot?.apkTranslator?.online);
    let activeIdx = 0;
    let title = isZh ? '正在启动动态转译器...' : 'Starting APK dynamic translator...';
    let detail = isZh
      ? '正在拉起转译器守护进程并与本地设备中心建立连接...'
      : 'Launching translator daemon and connecting to local hub...';

    if (phase === 'in_world') {
      activeIdx = 4;
      title = isZh ? '正在建立实时画面流...' : 'Connecting real-time video stream...';
      detail = isZh ? '已成功进入测试世界，正在连接高清实时游戏画面...' : 'World ready. Attaching video stream...';
    } else if (phase === 'loading') {
      if (bootStage === 'starting_world' || bootStage === 'loading_world' || bootStage === 'waiting_hud') {
        activeIdx = 3;
        title =
          bootStage === 'waiting_hud'
            ? isZh
              ? '正在渲染世界画面并等待游戏界面就绪...'
              : 'Waiting for in-game HUD to render...'
            : isZh
              ? '正在加载测试存档与模组脚本...'
              : 'Loading test world & ModSDK scripts...';
        detail = isZh
          ? '游戏引擎已就绪，正在注入调试桥、加载附加包并进入测试世界...'
          : 'Engine ready. Loading add-ons, scripts, and entering test world...';
      } else {
        activeIdx = 2;
        title = isZh
          ? '正在通过 ARM64→x64 动态转译加载游戏引擎...'
          : 'Translating & loading Minecraft engine (ARM64→x64)...';
        detail = isZh
          ? '正在挂载 APK、编译 JIT 指令块并初始化 ANGLE D3D11（首次启动或清空缓存后耗时较久，请稍候）...'
          : 'Mounting APK, compiling JIT blocks, and initializing ANGLE D3D11...';
      }
    } else if (phase === 'launching') {
      activeIdx = 2;
      title = isZh ? '正在启动动态转译器引擎宿主...' : 'Spawning dynamic translator engine host...';
      detail = isZh ? '正在拉起 nl_apk_host 进程并初始化图形后端...' : 'Launching nl_apk_host process...';
    } else if (transOnline) {
      activeIdx = 1;
      title = isZh ? '正在同步模组与世界配置...' : 'Syncing mods & world settings...';
      detail = isZh
        ? '正在将项目行为包、资源包与脚本写入转译器沙盒...'
        : 'Writing project add-ons and world config into translator sandbox...';
    }

    const labels = isZh
      ? [
          '启动动态转译器',
          '同步模组与世界配置',
          '挂载 APK 与转译游戏引擎',
          '加载测试存档并进入世界',
          '建立实时画面流',
        ]
      : [
          'Start dynamic translator',
          'Sync mods & world settings',
          'Mount APK & translate engine',
          'Load world & enter game',
          'Connect live video stream',
        ];
    const ids: NetherLinkLaunchStepItem['id'][] = [
      'boot_device',
      'sync_mods',
      'boot_engine',
      'enter_world',
      'connect_stream',
    ];
    return {
      sessionId: session?.id || '',
      deviceId: device?.id || '',
      deviceName: formatTranslatorBadgeLabel(
        device?.name || 'APK Translator',
        snapshot?.apkTranslator?.jitMode,
        isZh,
      ),
      platform,
      title,
      detail,
      startedAtMs,
      stepIndex: activeIdx + 1,
      totalSteps: 5,
      steps: ids.map((id, idx) => ({
        id,
        label: labels[idx],
        state: idx < activeIdx ? 'done' : idx === activeIdx && !hasStreamFrame ? 'active' : idx === activeIdx ? 'done' : 'pending',
      })),
    };
  }

  if (platform === 'emulator') {
    const emuSnap = snapshot?.builtinEmulator;
    const vmRunning = Boolean(device?.emulatorRunning || emuSnap?.vmState === 'running');
    const devOnline = Boolean(device?.online);
    let activeIdx = 0;
    let title = isZh ? '正在启动安卓模拟器...' : 'Booting Android emulator...';
    let detail =
      emuSnap?.vmState === 'starting' && emuSnap.lastMessage
        ? emuSnap.lastMessage
        : isZh
          ? '正在引导 Android 系统内核（快照恢复约 10~25 秒，首次冷启动约 35~90 秒）...'
          : 'Starting Android system image...';

    if (phase === 'in_world') {
      activeIdx = 4;
      title = isZh ? '正在建立实时画面流...' : 'Connecting real-time video stream...';
      detail = isZh ? '已成功进入测试世界，正在连接模拟器实时画面...' : 'World ready. Attaching video stream...';
    } else if (phase === 'launching' || phase === 'loading') {
      activeIdx = 3;
      title =
        phase === 'launching'
          ? isZh
            ? '正在安卓模拟器中启动 Minecraft...'
            : 'Launching Minecraft in Android emulator...'
          : isZh
            ? '正在加载测试存档并进入世界...'
            : 'Loading test world in Android emulator...';
      detail = isZh
        ? '游戏已在安卓模拟器中运行，正在加载附加包资源、编译着色器并进入世界...'
        : 'Minecraft is running in emulator. Loading add-ons and world terrain...';
    } else if (devOnline) {
      activeIdx = 2;
      title = isZh ? '正在同步模组与世界配置...' : 'Syncing mods & world settings...';
      detail = isZh
        ? '正在扫描项目行为包、资源包与脚本并增量同步至安卓模拟器...'
        : 'Incrementally syncing project add-ons and scripts to Android emulator...';
    } else if (vmRunning) {
      activeIdx = 1;
      title = isZh ? '正在启动模拟器的连接器...' : 'Starting emulator connector...';
      detail = isZh
        ? 'Android 系统已就绪，正在后台唤醒 MCDevBench 连接器并建立通信隧道...'
        : 'Android ready. Waking MCDevBench connector and establishing tunnel...';
    }

    const labels = isZh
      ? [
          '启动安卓模拟器',
          '启动连接器并建立连接',
          '同步模组与世界配置',
          '启动 Minecraft 并进入世界',
          '建立实时画面流',
        ]
      : [
          'Boot Android emulator',
          'Start connector & establish tunnel',
          'Sync mods & world settings',
          'Launch Minecraft & enter world',
          'Connect live video stream',
        ];
    const ids: NetherLinkLaunchStepItem['id'][] = [
      'boot_device',
      'start_connector',
      'sync_mods',
      'enter_world',
      'connect_stream',
    ];
    return {
      sessionId: session?.id || '',
      deviceId: device?.id || '',
      deviceName: device?.name || 'Android 15',
      platform,
      title,
      detail,
      startedAtMs,
      stepIndex: activeIdx + 1,
      totalSteps: 5,
      steps: ids.map((id, idx) => ({
        id,
        label: labels[idx],
        state: idx < activeIdx ? 'done' : idx === activeIdx ? 'active' : 'pending',
      })),
    };
  }

  let activeIdx = 0;
  let title = isZh ? '正在同步模组与世界配置...' : 'Syncing mods & world settings...';
  let detail = isZh
    ? '正在扫描项目行为包、资源包与脚本并增量同步至目标设备...'
    : 'Incrementally syncing project add-ons and scripts to target device...';
  if (phase === 'in_world') {
    activeIdx = 2;
    title = isZh ? '正在建立实时画面流...' : 'Connecting real-time video stream...';
    detail = isZh ? '已进入测试世界，正在连接高清实时游戏画面...' : 'World ready. Attaching video stream...';
  } else if (phase === 'launching' || phase === 'loading') {
    activeIdx = 1;
    title = isZh ? '正在启动 Minecraft 并加载测试世界...' : 'Launching Minecraft & loading test world...';
    detail = isZh
      ? '目标设备已启动游戏，正在初始化运行时并进入测试世界...'
      : 'Game started on device. Entering test world...';
  }

  const labels = isZh
    ? ['同步模组与世界配置', '启动 Minecraft 并进入世界', '建立实时画面流']
    : ['Sync mods & world settings', 'Launch Minecraft & enter world', 'Connect live video stream'];
  const ids: NetherLinkLaunchStepItem['id'][] = ['sync_mods', 'enter_world', 'connect_stream'];
  return {
    sessionId: session?.id || '',
    deviceId: device?.id || '',
    deviceName: device?.name,
    platform,
    title,
    detail,
    startedAtMs,
    stepIndex: activeIdx + 1,
    totalSteps: 3,
    steps: ids.map((id, idx) => ({
      id,
      label: labels[idx],
      state: idx < activeIdx ? 'done' : idx === activeIdx ? 'active' : 'pending',
    })),
  };
}

/**
 * Auto 分辨率模式：根据内嵌视口窗口的实际物理像素显示尺寸（含系统 DPI 缩放及画面等比贴合区域）计算最匹配的长边分辨率档位。
 */
function computeAutoMaxEdgeFromViewport(
  stageW: number,
  stageH: number,
  dpr: number,
  sourceFullW?: number,
  sourceFullH?: number,
): number {
  if (stageW < 120 || stageH < 120) {
    return 1280;
  }
  const safeDpr = Math.min(3, Math.max(1, dpr || 1));
  const physStageW = stageW * safeDpr;
  const physStageH = stageH * safeDpr;

  let displayLongEdge: number;
  if (sourceFullW && sourceFullH && sourceFullW > 0 && sourceFullH > 0) {
    const fitScale = Math.min(physStageW / sourceFullW, physStageH / sourceFullH);
    displayLongEdge = Math.max(sourceFullW, sourceFullH) * fitScale;
  } else {
    displayLongEdge = Math.max(physStageW, physStageH);
  }

  if (displayLongEdge <= 680) {
    return 640;
  }
  if (displayLongEdge <= 1020) {
    return 960;
  }
  if (displayLongEdge <= 1400) {
    return 1280;
  }
  if (displayLongEdge <= 2048) {
    return 1920;
  }
  if (displayLongEdge <= 2640) {
    return 2560;
  }
  return 3840;
}

const PC_STREAM_KEY_MAP: Record<string, string> = {
  KeyA: 'a',
  KeyB: 'b',
  KeyC: 'c',
  KeyD: 'd',
  KeyE: 'e',
  KeyF: 'f',
  KeyG: 'g',
  KeyH: 'h',
  KeyI: 'i',
  KeyJ: 'j',
  KeyK: 'k',
  KeyL: 'l',
  KeyM: 'm',
  KeyN: 'n',
  KeyO: 'o',
  KeyP: 'p',
  KeyQ: 'q',
  KeyR: 'r',
  KeyS: 's',
  KeyT: 't',
  KeyU: 'u',
  KeyV: 'v',
  KeyW: 'w',
  KeyX: 'x',
  KeyY: 'y',
  KeyZ: 'z',
  Space: 'space',
  ShiftLeft: 'lshift',
  ShiftRight: 'rshift',
  ControlLeft: 'lctrl',
  ControlRight: 'rctrl',
  AltLeft: 'lalt',
  AltRight: 'ralt',
  Escape: 'esc',
  Enter: 'enter',
  NumpadEnter: 'enter',
  Backspace: 'backspace',
  Tab: 'tab',
  Insert: 'insert',
  Delete: 'delete',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  Slash: 'slash',
  NumpadDivide: 'slash',
  Minus: 'minus',
  NumpadSubtract: 'minus',
  Equal: 'equals',
  NumpadAdd: 'equals',
  Comma: 'comma',
  Period: 'period',
  NumpadDecimal: 'period',
  Semicolon: 'semicolon',
  Quote: 'apostrophe',
  Backquote: 'grave',
  BracketLeft: 'lbracket',
  BracketRight: 'rbracket',
  Backslash: 'backslash',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Digit0: '0',
  Digit1: '1',
  Digit2: '2',
  Digit3: '3',
  Digit4: '4',
  Digit5: '5',
  Digit6: '6',
  Digit7: '7',
  Digit8: '8',
  Digit9: '9',
  Numpad0: '0',
  Numpad1: '1',
  Numpad2: '2',
  Numpad3: '3',
  Numpad4: '4',
  Numpad5: '5',
  Numpad6: '6',
  Numpad7: '7',
  Numpad8: '8',
  Numpad9: '9',
  F1: 'f1',
  F2: 'f2',
  F3: 'f3',
  F4: 'f4',
  F5: 'f5',
  F6: 'f6',
  F7: 'f7',
  F8: 'f8',
  F9: 'f9',
  F10: 'f10',
  F11: 'f11',
  F12: 'f12',
};

const IME_PASSTHROUGH_KEY_CODES = new Set<string>([
  'Enter',
  'NumpadEnter',
  'Escape',
  'Backspace',
  'Delete',
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

export default function GameViewportApp() {
  const isZh = document.documentElement.lang.toLowerCase().startsWith('zh');
  const standaloneSessionId = document.body.dataset.standaloneSession || '';
  const isStandalonePopout = Boolean(standaloneSessionId);

  const [sessions, setSessions] = useState<ManagedRuntimeSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [pcStreamingFallback, setPcStreamingFallback] = useState<boolean>(false);
  const [nativeDockedCrossPlatform, setNativeDockedCrossPlatform] = useState<boolean>(false);
  const [pendingPcLaunch, setPendingPcLaunch] = useState<boolean>(false);
  const [nlkSnapshot, setNlkSnapshot] = useState<NetherLinkStateSnapshot | null>(null);
  const [framesByDevice, setFramesByDevice] = useState<Record<string, NetherLinkSimulatorFrame>>({});
  const [debugKeybindings, setDebugKeybindings] = useState<Record<string, unknown>>({});
  const [streamEndpoint, setStreamEndpoint] = useState<{ wsUrl: string; token: string } | null>(null);
  const [streamMetricsByDevice, setStreamMetricsByDevice] = useState<Record<string, StreamRenderMetrics>>({});
  const [textInputByDevice, setTextInputByDevice] = useState<Record<string, boolean>>({});
  const [legacyFallbackByDevice, setLegacyFallbackByDevice] = useState<Record<string, string>>({});
  const [dismissedApkBanner, setDismissedApkBanner] = useState(false);
  const [actionErrorsByDevice, setActionErrorsByDevice] = useState<Record<string, string>>({});
  const [stageInnerSize, setStageInnerSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [committedStageSize, setCommittedStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [isHostResizeDragging, setIsHostResizeDragging] = useState<boolean>(false);
  const [stageDpr, setStageDpr] = useState<number>(() => window.devicePixelRatio || 1);

  const [ripples, setRipples] = useState<TouchRipple[]>([]);
  const [streamMutedByTarget, setStreamMutedByTarget] = useState<Record<string, boolean>>({});
  const streamMutedRef = useRef<boolean>(false);

  const anchorRef = useRef<HTMLDivElement>(null);
  const fiducialCanvasRef = useRef<HTMLCanvasElement>(null);
  const fiducialPaletteRef = useRef<RandomFiducialPalette>(generateRandomFiducialPalette());
  const fiducialVisibleRef = useRef<boolean>(false);
  const fiducialPaintedRef = useRef<boolean>(false);
  const fiducialCellPhysWRef = useRef<number>(0);
  const fiducialEpochRef = useRef<number>(0);
  const fiducialAutoHideWatchdogRef = useRef<number | null>(null);
  const [fiducialVisible, setFiducialVisible] = useState<boolean>(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const streamCanvasRef = useRef<HTMLCanvasElement>(null);
  const imeInputRef = useRef<HTMLTextAreaElement>(null);
  const imeComposingRef = useRef<boolean>(false);
  const streamPlayerRef = useRef<NetherLinkStreamPlayer | null>(null);
  const liveTouchRef = useRef<LiveTouchSession | null>(null);
  const rippleSeqRef = useRef(1);
  const lastKeyDispatchAtRef = useRef<Record<string, number>>({});
  const pressedControlKeysRef = useRef<Set<string>>(new Set());

  const visibleSessions = useMemo(() => {
    if (isStandalonePopout) {
      return sessions.filter((s) => s.id === standaloneSessionId && s.state === 'running');
    }
    return sessions.filter((s) => s.state === 'running' && s.docked);
  }, [sessions, isStandalonePopout, standaloneSessionId]);

  const activeSession: ManagedRuntimeSession | null = useMemo(() => {
    if (isStandalonePopout) {
      const fallbackSession: ManagedRuntimeSession = {
        id: standaloneSessionId,
        label: document.title || 'Mobile',
        mcdkPid: 0,
        platform: 'phone',
        state: 'running',
        exitCode: null,
        startedAt: 0,
        docked: false,
        isDebug: false,
        lineCount: 0,
      };
      return sessions.find((s) => s.id === standaloneSessionId) ?? fallbackSession;
    }
    return (
      visibleSessions.find((s) => s.id === activeSessionId) ??
      visibleSessions[visibleSessions.length - 1] ??
      null
    );
  }, [isStandalonePopout, standaloneSessionId, sessions, visibleSessions, activeSessionId]);

  const activeNlkDeviceId = useMemo(
    () => extractDeviceId(activeSession?.id),
    [activeSession],
  );
  const activeNlkDeviceIdRef = useRef<string | null>(activeNlkDeviceId);
  activeNlkDeviceIdRef.current = activeNlkDeviceId;

  const isCrossPlatformTab = Boolean(activeNlkDeviceId);
  const activeNlkDevice = useMemo(() => {
    if (!nlkSnapshot || !activeNlkDeviceId) {
      return undefined;
    }
    return nlkSnapshot.devices.find((d) => d.id === activeNlkDeviceId);
  }, [nlkSnapshot, activeNlkDeviceId]);

  const isBootPlaceholderDevice =
    activeNlkDeviceId === '__booting_emulator__' ||
    activeNlkDeviceId === '__booting_translator__';

  // 本机 Windows 直连下，仅受管动态转译器与受管安卓模拟器采用 Win32 原生窗口定位内嵌；第三方非受管模拟器（usesNativeWindow === false）保持实时视频流
  const isNativeDockedCrossTab = Boolean(
    !isStandalonePopout &&
      nativeDockedCrossPlatform &&
      isCrossPlatformTab &&
      activeNlkDevice?.usesNativeWindow !== false &&
      (isBootPlaceholderDevice ||
        activeSession?.platform === 'apk_translator' ||
        activeSession?.platform === 'emulator' ||
        activeNlkDevice?.isApkTranslator ||
        activeNlkDevice?.isEmulator),
  );
  const isNativeCrossInWorld = Boolean(
    isNativeDockedCrossTab &&
      !isBootPlaceholderDevice &&
      ((activeNlkDevice?.online && activeNlkDevice.game?.phase === 'in_world') ||
        (activeSession?.platform === 'apk_translator' &&
          nlkSnapshot?.apkTranslator?.online &&
          nlkSnapshot.apkTranslator.gamePhase === 'in_world')),
  );

  const activePcStreamDeviceId = useMemo(() => {
    if (isCrossPlatformTab || !activeSession || activeSession.state !== 'running' || activeSession.mcdkPid <= 0) {
      return null;
    }
    if (pcStreamingFallback || isStandalonePopout) {
      return `pc:${activeSession.mcdkPid}`;
    }
    return null;
  }, [isCrossPlatformTab, activeSession, pcStreamingFallback, isStandalonePopout]);
  const isPcStreamTab = Boolean(activePcStreamDeviceId);
  const activeStreamTargetId = isNativeDockedCrossTab ? null : (activeNlkDeviceId ?? activePcStreamDeviceId);
  const isLiveStreamSurface = (isCrossPlatformTab && !isNativeDockedCrossTab) || isPcStreamTab;
  const streamMuted = Boolean(activeStreamTargetId && streamMutedByTarget[activeStreamTargetId]);
  streamMutedRef.current = streamMuted;

  const activeFrame = activeStreamTargetId ? framesByDevice[activeStreamTargetId] ?? null : null;
  const activeStreamMetrics = activeStreamTargetId ? streamMetricsByDevice[activeStreamTargetId] ?? null : null;
  const isRemoteTextInputActive = Boolean(activeStreamTargetId && textInputByDevice[activeStreamTargetId]);
  const isRemoteTextInputActiveRef = useRef<boolean>(isRemoteTextInputActive);
  isRemoteTextInputActiveRef.current = isRemoteTextInputActive;
  const legacyReason = activeStreamTargetId ? legacyFallbackByDevice[activeStreamTargetId] ?? '' : '';
  const isLegacyStreamFallback = Boolean(legacyReason);
  const actionError = activeNlkDeviceId ? actionErrorsByDevice[activeNlkDeviceId] ?? null : null;

  const clearCurrentActionError = useCallback(() => {
    const devId = activeNlkDeviceIdRef.current;
    if (!devId) {
      return;
    }
    setActionErrorsByDevice((prev) => {
      if (!(devId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[devId];
      return next;
    });
  }, []);

  const inWorld = Boolean(
    isPcStreamTab
      ? activeSession?.state === 'running'
      : isCrossPlatformTab &&
          !isBootPlaceholderDevice &&
          (activeNlkDevice
            ? activeNlkDevice.online &&
              (activeNlkDevice.game?.phase === 'in_world' ||
                (activeNlkDevice.isApkTranslator && activeNlkDevice.game?.phase === 'loading'))
            : !nlkSnapshot && activeSession?.state === 'running'),
  );

  const hasRenderedLiveFrame = Boolean(
    (activeStreamMetrics && activeStreamMetrics.renderedFrames > 0) || activeFrame,
  );
  const isFullyInWorld = Boolean(
    isPcStreamTab
      ? hasRenderedLiveFrame
      : isCrossPlatformTab &&
          activeNlkDevice?.online &&
          activeNlkDevice.game?.phase === 'in_world' &&
          hasRenderedLiveFrame,
  );

  const [loadingClockMs, setLoadingClockMs] = useState<number>(() => Date.now());
  useEffect(() => {
    const needLoadingClock =
      (isLiveStreamSurface && !isFullyInWorld) ||
      (isNativeDockedCrossTab && !isNativeCrossInWorld);
    if (!needLoadingClock) {
      return;
    }
    setLoadingClockMs(Date.now());
    const timer = window.setInterval(() => {
      setLoadingClockMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [
    isLiveStreamSurface,
    isFullyInWorld,
    isNativeDockedCrossTab,
    isNativeCrossInWorld,
    activeSession?.id,
  ]);

  const activeLaunchProgress: NetherLinkLaunchProgress | null = useMemo(() => {
    if (!isCrossPlatformTab) {
      return null;
    }
    const map = nlkSnapshot?.launchProgressBySession;
    const bySession = activeSession?.id && map ? map[activeSession.id] : undefined;
    if (bySession) {
      return bySession;
    }
    if (map && activeNlkDeviceId) {
      const byDev = Object.values(map).find((item) => item.deviceId === activeNlkDeviceId);
      if (byDev) {
        return byDev;
      }
    }
    return buildFallbackLaunchProgress({
      session: activeSession,
      device: activeNlkDevice,
      snapshot: nlkSnapshot,
      hasStreamFrame: hasRenderedLiveFrame,
      isZh,
    });
  }, [
    isCrossPlatformTab,
    nlkSnapshot,
    activeSession,
    activeNlkDeviceId,
    activeNlkDevice,
    hasRenderedLiveFrame,
    isZh,
  ]);

  const rawCodecMode = activeNlkDeviceId
    ? (nlkSnapshot?.deviceCodecModes?.[activeNlkDeviceId] ?? 'auto')
    : nlkSnapshot?.streamCodecMode;
  const desiredCodecMode: NetherLinkStreamCodecMode =
    (activeNlkDevice?.isEmulator ||
      activeNlkDevice?.isRemotePc ||
      activeNlkDevice?.isApkTranslator) &&
    (rawCodecMode === 'h265' || rawCodecMode === 'h264')
      ? 'mjpeg'
      : rawCodecMode === 'h265' || rawCodecMode === 'h264' || rawCodecMode === 'mjpeg'
        ? rawCodecMode
        : 'auto';
  const desiredCodecModeRef = useRef(desiredCodecMode);
  desiredCodecModeRef.current = desiredCodecMode;

  const rawSelectedFps = activeNlkDeviceId
    ? (nlkSnapshot?.deviceStreamFps?.[activeNlkDeviceId] ?? 0)
    : nlkSnapshot?.streamFps;
  const selectedFpsOption =
    rawSelectedFps !== undefined && [0, 15, 24, 30, 60].includes(rawSelectedFps) ? rawSelectedFps : 0;

  const rawSelectedMaxEdge = activeNlkDeviceId
    ? nlkSnapshot?.deviceStreamMaxEdge?.[activeNlkDeviceId]
    : nlkSnapshot?.streamMaxEdge;
  const selectedMaxEdgeOption =
    rawSelectedMaxEdge !== undefined &&
    [0, 640, 960, 1280, 1920, 2560, 3840].includes(rawSelectedMaxEdge)
      ? rawSelectedMaxEdge
      : 0;

  const sourceFullW = activeStreamMetrics?.fullWidth || activeFrame?.fullWidth || 0;
  const sourceFullH = activeStreamMetrics?.fullHeight || activeFrame?.fullHeight || 0;
  const [autoViewportMaxEdge, setAutoViewportMaxEdge] = useState<number>(1280);

  // 拖拽拉伸窗口期间冻结 committedStageSize 不修改，待鼠标松开（isHostResizeDragging === false）且尺寸停稳后才一次性应用新窗口尺寸
  useEffect(() => {
    if (stageInnerSize.width <= 0 || stageInnerSize.height <= 0) {
      return;
    }
    if (committedStageSize.width === 0 || committedStageSize.height === 0) {
      setCommittedStageSize(stageInnerSize);
      return;
    }
    if (isHostResizeDragging) {
      return;
    }
    const timer = window.setTimeout(() => {
      setCommittedStageSize((prev) =>
        Math.abs(prev.width - stageInnerSize.width) < 0.5 &&
        Math.abs(prev.height - stageInnerSize.height) < 0.5
          ? prev
          : stageInnerSize,
      );
    }, 65);
    return () => window.clearTimeout(timer);
  }, [stageInnerSize, isHostResizeDragging, committedStageSize.width, committedStageSize.height]);

  useEffect(() => {
    const nextAutoEdge = computeAutoMaxEdgeFromViewport(
      committedStageSize.width,
      committedStageSize.height,
      stageDpr,
      sourceFullW,
      sourceFullH,
    );
    const timer = window.setTimeout(() => {
      setAutoViewportMaxEdge((prev) => (prev === nextAutoEdge ? prev : nextAutoEdge));
    }, 120);
    return () => window.clearTimeout(timer);
  }, [committedStageSize.width, committedStageSize.height, stageDpr, sourceFullW, sourceFullH]);

  const lastCaptureElapsedMs = activeFrame?.captureElapsedMs ?? 300;
  const lastFrameAt = activeFrame?.capturedAt ?? 0;

  const desiredStreamFps = useMemo(() => {
    if (selectedFpsOption > 0) {
      return selectedFpsOption;
    }
    if (
      activeNlkDevice?.isApkTranslator ||
      activeNlkDevice?.isEmulator ||
      activeNlkDevice?.route === 'usb'
    ) {
      return 50;
    }
    if (activeNlkDevice?.route === 'remote') {
      return 25;
    }
    return 35;
  }, [
    selectedFpsOption,
    activeNlkDevice?.isApkTranslator,
    activeNlkDevice?.isEmulator,
    activeNlkDevice?.route,
  ]);
  const desiredStreamFpsRef = useRef(desiredStreamFps);
  desiredStreamFpsRef.current = desiredStreamFps;

  const isTranslatorDevice = Boolean(isCrossPlatformTab && activeNlkDevice?.isApkTranslator);

  const desiredStreamMaxEdge = useMemo(() => {
    const rawTarget =
      selectedMaxEdgeOption > 0 && !isPcStreamTab
        ? selectedMaxEdgeOption
        : isTranslatorDevice
          ? 2560
          : autoViewportMaxEdge;
    // 若所选分辨率高于设备原生最高分辨率，默认以设备最高分辨率为准（只缩不放）
    const sourceLongEdge =
      sourceFullW > 0 && sourceFullH > 0 ? Math.max(sourceFullW, sourceFullH) : 0;
    return sourceLongEdge > 0 ? Math.min(rawTarget, sourceLongEdge) : rawTarget;
  }, [
    isPcStreamTab,
    selectedMaxEdgeOption,
    isTranslatorDevice,
    autoViewportMaxEdge,
    sourceFullW,
    sourceFullH,
  ]);
  const desiredStreamMaxEdgeRef = useRef(desiredStreamMaxEdge);
  desiredStreamMaxEdgeRef.current = desiredStreamMaxEdge;

  const desiredStreamQuality = useMemo(() => {
    if (isPcStreamTab) {
      return 92;
    }
    const targetEdge = isTranslatorDevice && selectedMaxEdgeOption === 0 ? 2560 : desiredStreamMaxEdge;
    if (targetEdge >= 3840) {
      return 94;
    }
    if (targetEdge >= 2560) {
      return isTranslatorDevice ? 94 : 92;
    }
    if (targetEdge >= 1920) {
      return isTranslatorDevice ? 94 : 90;
    }
    if (targetEdge >= 1280) {
      return isTranslatorDevice ? 92 : 85;
    }
    if (targetEdge >= 960) {
      return isTranslatorDevice ? 90 : 80;
    }
    return isTranslatorDevice ? 86 : 75;
  }, [
    isPcStreamTab,
    isTranslatorDevice,
    selectedMaxEdgeOption,
    desiredStreamMaxEdge,
  ]);
  const desiredStreamQualityRef = useRef(desiredStreamQuality);
  desiredStreamQualityRef.current = desiredStreamQuality;

  const sendMetrics = useCallback(() => {
    const el = anchorRef.current;
    if (!el) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    setStageDpr((prev) => (Math.abs(prev - dpr) < 0.01 ? prev : dpr));
    setStageInnerSize((prev) => {
      const innerW = Math.max(0, rect.width - 16);
      const innerH = Math.max(0, rect.height - 16);
      if (Math.abs(prev.width - innerW) < 0.5 && Math.abs(prev.height - innerH) < 0.5) {
        return prev;
      }
      return { width: innerW, height: innerH };
    });

    const tooSmall = rect.width < 32 || rect.height < 32;
    const isFidReadyToScan =
      fiducialVisibleRef.current && fiducialPaintedRef.current && !tooSmall;
    let fiducialLeft: number | undefined;
    let fiducialTop: number | undefined;
    let fiducialCellPhysW: number | undefined;
    let fiducialRgb0: number | undefined;
    let fiducialRgb1: number | undefined;
    const fidEl = fiducialCanvasRef.current;
    if (fidEl && isFidReadyToScan) {
      const pal = fiducialPaletteRef.current;
      const cellW =
        fiducialCellPhysWRef.current > 0
          ? fiducialCellPhysWRef.current
          : drawOpticalFiducialBarcode(fidEl, dpr, pal);
      const fidRect = fidEl.getBoundingClientRect();
      if (fidRect.width >= 32 && fidRect.height >= 1) {
        fiducialCellPhysW = cellW;
        fiducialLeft = fidRect.left;
        fiducialTop = fidRect.top;
        fiducialRgb0 = pal.rgb0;
        fiducialRgb1 = pal.rgb1;
      }
    }

    vscode.postMessage({
      type: 'metrics',
      anchorLeft: tooSmall ? 0 : rect.left,
      anchorTop: tooSmall ? 0 : rect.top,
      anchorWidth: tooSmall ? 0 : rect.width,
      anchorHeight: tooSmall ? 0 : rect.height,
      webviewWidth: window.innerWidth,
      webviewHeight: window.innerHeight,
      dpr,
      fiducialVisible: Boolean(isFidReadyToScan && fiducialCellPhysW),
      fiducialEpoch: fiducialEpochRef.current,
      fiducialLeft,
      fiducialTop,
      fiducialCellPhysW,
      fiducialRgb0,
      fiducialRgb1,
    });
  }, []);

  // 订阅宿主消息
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg.type !== 'string') {
        return;
      }
      switch (msg.type) {
        case 'sessionsState': {
          const nextSessions = Array.isArray(msg.sessions)
            ? (msg.sessions as ManagedRuntimeSession[])
            : [];
          const nextFallback =
            typeof msg.pcStreamingFallback === 'boolean' ? msg.pcStreamingFallback : false;
          const nextPendingPc =
            typeof msg.pendingPcLaunch === 'boolean' ? msg.pendingPcLaunch : false;
          setSessions(nextSessions);
          setActiveSessionId(typeof msg.activeSessionId === 'string' ? msg.activeSessionId : null);
          if (typeof msg.pcStreamingFallback === 'boolean') {
            setPcStreamingFallback(nextFallback);
          }
          if (typeof msg.nativeDockedCrossPlatform === 'boolean') {
            setNativeDockedCrossPlatform(msg.nativeDockedCrossPlatform);
          }
          if (typeof msg.pendingPcLaunch === 'boolean') {
            setPendingPcLaunch(nextPendingPc);
          }
          window.requestAnimationFrame(() => sendMetrics());
          break;
        }
        case 'requestMetrics':
          sendMetrics();
          break;
        case 'fiducialReseedAndShow': {
          if (isStandalonePopout) {
            break;
          }
          const incomingEpoch =
            typeof msg.epoch === 'number' && Number.isFinite(msg.epoch)
              ? Math.round(msg.epoch)
              : fiducialEpochRef.current + 1;
          // 严格忽略晚于最新 fiducialHide 的滞后重开消息，彻底杜绝启动期并发消息把已隐藏的标尺重新亮出
          if (incomingEpoch < fiducialEpochRef.current) {
            break;
          }
          fiducialEpochRef.current = incomingEpoch;
          fiducialPaletteRef.current = generateRandomFiducialPalette(fiducialPaletteRef.current.hue0);
          fiducialVisibleRef.current = true;
          fiducialPaintedRef.current = false;
          setFiducialVisible(true);
          const fidEl = fiducialCanvasRef.current;
          if (fidEl) {
            fidEl.style.display = 'block';
            fiducialCellPhysWRef.current = drawOpticalFiducialBarcode(
              fidEl,
              window.devicePixelRatio || 1,
              fiducialPaletteRef.current,
            );
          }
          if (fiducialAutoHideWatchdogRef.current !== null) {
            window.clearTimeout(fiducialAutoHideWatchdogRef.current);
          }
          fiducialAutoHideWatchdogRef.current = window.setTimeout(() => {
            fiducialAutoHideWatchdogRef.current = null;
            if (fiducialVisibleRef.current) {
              fiducialVisibleRef.current = false;
              fiducialPaintedRef.current = false;
              setFiducialVisible(false);
              if (fiducialCanvasRef.current) {
                fiducialCanvasRef.current.style.display = 'none';
              }
            }
          }, 1500);
          // 等待双 rAF 确保新随机色标尺已由 Chromium 渲染并经 DWM 合成上屏后再标记可采样并通知宿主
          window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
              if (fiducialEpochRef.current === incomingEpoch && fiducialVisibleRef.current) {
                fiducialPaintedRef.current = true;
                sendMetrics();
              }
            });
          });
          break;
        }
        case 'fiducialHide': {
          const hideEpoch =
            typeof msg.epoch === 'number' && Number.isFinite(msg.epoch)
              ? Math.round(msg.epoch)
              : fiducialEpochRef.current;
          if (hideEpoch >= fiducialEpochRef.current) {
            fiducialEpochRef.current = hideEpoch;
          }
          if (fiducialAutoHideWatchdogRef.current !== null) {
            window.clearTimeout(fiducialAutoHideWatchdogRef.current);
            fiducialAutoHideWatchdogRef.current = null;
          }
          fiducialVisibleRef.current = false;
          fiducialPaintedRef.current = false;
          setFiducialVisible(false);
          if (fiducialCanvasRef.current) {
            fiducialCanvasRef.current.style.display = 'none';
          }
          break;
        }
        case 'hostResizeDragState':
          setIsHostResizeDragging(Boolean(msg.dragging));
          break;
        case 'netherlinkState':
          if (msg.snapshot) {
            setNlkSnapshot(msg.snapshot as NetherLinkStateSnapshot);
          }
          break;
        case 'netherlinkFrame':
          if (msg.frame) {
            const devId = typeof msg.deviceId === 'string' && msg.deviceId ? msg.deviceId : 'default';
            setFramesByDevice((prev) => ({
              ...prev,
              [devId]: msg.frame as NetherLinkSimulatorFrame,
            }));
          }
          break;
        case 'netherlinkActionError': {
          const devId =
            (typeof msg.deviceId === 'string' && msg.deviceId) ||
            activeNlkDeviceIdRef.current ||
            'default';
          const errText = typeof msg.error === 'string' ? msg.error : 'Operation failed';
          setActionErrorsByDevice((prev) => ({ ...prev, [devId]: errText }));
          break;
        }
        case 'debugKeybindings':
          if (msg.debugOptions && typeof msg.debugOptions === 'object') {
            setDebugKeybindings(msg.debugOptions as Record<string, unknown>);
          }
          break;
        case 'netherlinkStreamEndpoint':
          if (msg.endpoint && typeof msg.endpoint.wsUrl === 'string' && typeof msg.endpoint.token === 'string') {
            setStreamEndpoint({
              wsUrl: msg.endpoint.wsUrl,
              token: msg.endpoint.token,
            });
          }
          break;
        case 'netherlinkForceKeyframe':
          if (!msg.deviceId || msg.deviceId === activeNlkDeviceIdRef.current) {
            streamPlayerRef.current?.requestKeyframe();
          }
          break;
      }
    };

    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'ready' });
    return () => {
      window.removeEventListener('message', onMessage);
      if (fiducialAutoHideWatchdogRef.current !== null) {
        window.clearTimeout(fiducialAutoHideWatchdogRef.current);
        fiducialAutoHideWatchdogRef.current = null;
      }
    };
  }, [sendMetrics]);

  // 监听主视口几何与跨显示器 DPI 变化以对齐本地 PC 内嵌窗口
  useEffect(() => {
    const el = anchorRef.current;
    if (!el) {
      return;
    }
    const ro = new ResizeObserver(() => {
      sendMetrics();
    });
    ro.observe(el);
    ro.observe(document.documentElement);

    let mqCleanup: (() => void) | undefined;
    const watchDpr = () => {
      mqCleanup?.();
      if (typeof window.matchMedia !== 'function') {
        return;
      }
      const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      const onDprChange = () => {
        sendMetrics();
        watchDpr();
      };
      mq.addEventListener('change', onDprChange);
      mqCleanup = () => mq.removeEventListener('change', onDprChange);
    };
    watchDpr();
    window.addEventListener('resize', sendMetrics);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', sendMetrics);

    sendMetrics();
    const t1 = window.setTimeout(sendMetrics, 60);
    const t2 = window.setTimeout(sendMetrics, 200);
    return () => {
      ro.disconnect();
      mqCleanup?.();
      window.removeEventListener('resize', sendMetrics);
      vv?.removeEventListener('resize', sendMetrics);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [sendMetrics, isCrossPlatformTab]);

  // 建立 H.265 -> H.264 -> MJPEG 自适应实时画面流（含 Remote-SSH 下 PC 后台窗口 MJPEG 流回退）
  useEffect(() => {
    if (
      !isLiveStreamSurface ||
      !inWorld ||
      !activeStreamTargetId ||
      !streamEndpoint ||
      isLegacyStreamFallback
    ) {
      return;
    }
    const canvasEl = streamCanvasRef.current;
    if (!canvasEl) {
      return;
    }

    const devId = activeStreamTargetId;
    const player = new NetherLinkStreamPlayer(canvasEl, {
      onMetrics: (metrics) => {
        setStreamMetricsByDevice((prev) => ({ ...prev, [devId]: metrics }));
      },
      onTextInputStateChange: (active) => {
        setTextInputByDevice((prev) => (prev[devId] === active ? prev : { ...prev, [devId]: active }));
      },
      onLegacyFallbackRequired: (reason) => {
        setLegacyFallbackByDevice((prev) => ({ ...prev, [devId]: reason || 'legacy' }));
        if (isCrossPlatformTab) {
          vscode.postMessage({
            type: 'netherlinkStreamStatus',
            deviceId: devId,
            active: false,
            fallbackCapture: true,
          });
        }
      },
    });

    player.setMuted(streamMutedRef.current);
    streamPlayerRef.current = player;
    if (isCrossPlatformTab) {
      vscode.postMessage({
        type: 'netherlinkStreamStatus',
        deviceId: devId,
        active: true,
      });
    }
    void player.connect({
      wsBaseUrl: streamEndpoint.wsUrl,
      token: streamEndpoint.token,
      deviceId: devId,
      fps: isPcStreamTab ? 30 : desiredStreamFpsRef.current,
      codecMode: isPcStreamTab ? 'mjpeg' : desiredCodecModeRef.current,
      maxEdge: desiredStreamMaxEdgeRef.current,
      quality: desiredStreamQualityRef.current,
    });

    return () => {
      if (streamPlayerRef.current === player) {
        streamPlayerRef.current = null;
      }
      player.dispose();
      setTextInputByDevice((prev) => (prev[devId] ? { ...prev, [devId]: false } : prev));
      if (isCrossPlatformTab) {
        vscode.postMessage({
          type: 'netherlinkStreamStatus',
          deviceId: devId,
          active: false,
        });
      }
    };
  }, [
    isLiveStreamSurface,
    isCrossPlatformTab,
    isPcStreamTab,
    inWorld,
    activeStreamTargetId,
    streamEndpoint,
    isLegacyStreamFallback,
  ]);

  useEffect(() => {
    streamPlayerRef.current?.setMuted(streamMuted);
    // 仅在存在流式静音开关的实时流标签页同步设备音频静音态，避免原生内嵌安卓模拟器标签被其他标签的静音状态误静音
    if (isLiveStreamSurface && !isNativeDockedCrossTab && isCrossPlatformTab && activeNlkDeviceId) {
      vscode.postMessage({
        type: 'netherlinkSetAudioMuted',
        deviceId: activeNlkDeviceId,
        muted: streamMuted,
      });
    }
  }, [streamMuted, isLiveStreamSurface, isNativeDockedCrossTab, isCrossPlatformTab, activeNlkDeviceId]);

  useEffect(() => {
    streamPlayerRef.current?.updateTargetFps(desiredStreamFps);
  }, [desiredStreamFps]);

  useEffect(() => {
    streamPlayerRef.current?.updateCodecMode(desiredCodecMode);
  }, [desiredCodecMode]);

  useEffect(() => {
    if (!isLiveStreamSurface) {
      return;
    }
    if (
      isPcStreamTab ||
      activeNlkDevice?.isApkTranslator ||
      activeNlkDevice?.isEmulator ||
      activeNlkDevice?.isRemotePc
    ) {
      streamPlayerRef.current?.updateDynamicMaxEdge(desiredStreamMaxEdge, desiredStreamQuality);
      return;
    }
    streamPlayerRef.current?.updateResolution(desiredStreamMaxEdge, desiredStreamQuality);
  }, [
    isLiveStreamSurface,
    isPcStreamTab,
    activeNlkDevice?.isApkTranslator,
    activeNlkDevice?.isEmulator,
    activeNlkDevice?.isRemotePc,
    selectedMaxEdgeOption,
    desiredStreamMaxEdge,
    desiredStreamQuality,
  ]);

  // 动态转译器内嵌标签页：拉伸拖拽期间不修改底层渲染尺寸，待鼠标松开（committedStageSize 更新）后一次性重绘新窗口尺寸
  useEffect(() => {
    if (
      isHostResizeDragging ||
      !isCrossPlatformTab ||
      !activeNlkDevice?.isApkTranslator ||
      !inWorld ||
      isLegacyStreamFallback ||
      committedStageSize.width < 120 ||
      committedStageSize.height < 120
    ) {
      return;
    }
    let physW: number;
    let physH: number;
    if (selectedMaxEdgeOption > 0) {
      const maxStageSide = Math.max(committedStageSize.width, committedStageSize.height, 1);
      const scale = selectedMaxEdgeOption / maxStageSide;
      physW = Math.max(320, Math.min(3840, Math.round(committedStageSize.width * scale)));
      physH = Math.max(240, Math.min(2160, Math.round(committedStageSize.height * scale)));
    } else {
      const dpr = Math.min(3, Math.max(1, stageDpr || window.devicePixelRatio || 1));
      physW = committedStageSize.width * dpr;
      physH = committedStageSize.height * dpr;
      const scaleDown = Math.min(1, 2560 / Math.max(physW, 1), 1600 / Math.max(physH, 1));
      physW = Math.max(640, Math.round(physW * scaleDown));
      physH = Math.max(360, Math.round(physH * scaleDown));
    }
    streamPlayerRef.current?.sendViewportResize(physW, physH);
  }, [
    isHostResizeDragging,
    isCrossPlatformTab,
    activeNlkDevice?.isApkTranslator,
    inWorld,
    isLegacyStreamFallback,
    committedStageSize.width,
    committedStageSize.height,
    stageDpr,
    selectedMaxEdgeOption,
    activeStreamTargetId,
  ]);

  // 旧版 APK 兼容保底：仅当实时流不可用时启用单帧轮询
  useEffect(() => {
    if (!isCrossPlatformTab || !inWorld || !isLegacyStreamFallback) {
      return;
    }

    const adaptiveDelay = lastFrameAt === 0
      ? 80
      : Math.max(200, Math.min(800, Math.round(lastCaptureElapsedMs * 0.55)));
    const nextTimer = window.setTimeout(() => {
      vscode.postMessage({
        type: 'netherlinkCapture',
        deviceId: activeNlkDeviceId,
        maxEdge: desiredStreamMaxEdgeRef.current,
      });
    }, adaptiveDelay);
    const watchdog = window.setInterval(() => {
      vscode.postMessage({
        type: 'netherlinkCapture',
        deviceId: activeNlkDeviceId,
        maxEdge: desiredStreamMaxEdgeRef.current,
      });
    }, 2200);
    return () => {
      window.clearTimeout(nextTimer);
      window.clearInterval(watchdog);
    };
  }, [isCrossPlatformTab, inWorld, isLegacyStreamFallback, activeNlkDeviceId, lastFrameAt, lastCaptureElapsedMs]);

  // 远端游戏进入/退出文本输入态（聊天窗口、命令方块、搜索框、告示牌等）时自动切换隐藏 IME 输入框焦点
  useEffect(() => {
    const imeEl = imeInputRef.current;
    if (isRemoteTextInputActive && isLiveStreamSurface && inWorld && !isLegacyStreamFallback) {
      if (pressedControlKeysRef.current.size > 0) {
        pressedControlKeysRef.current.clear();
        lastKeyDispatchAtRef.current = {};
        streamPlayerRef.current?.sendKey('', 'release_all');
      }
      if (imeEl) {
        imeComposingRef.current = false;
        imeEl.value = '';
        imeEl.focus({ preventScroll: true });
      }
      return;
    }
    imeComposingRef.current = false;
    if (imeEl) {
      imeEl.value = '';
      if (document.activeElement === imeEl) {
        imeEl.blur();
      }
    }
  }, [isRemoteTextInputActive, isLiveStreamSurface, inWorld, isLegacyStreamFallback, activeStreamTargetId]);

  const tryTriggerHotReloadShortcut = useCallback(
    (e: { keyCode: number; code: string; preventDefault: () => void }, allowSingleLetter: boolean): boolean => {
      if (!allowSingleLetter && !/^F(?:[1-9]|1[0-2])$/.test(e.code)) {
        return false;
      }
      const keyCodeStr = String(e.keyCode);
      const crossKey =
        typeof debugKeybindings.reload_cross_platform_key === 'string'
          ? debugKeybindings.reload_cross_platform_key
          : '';
      const pyKey = typeof debugKeybindings.reload_key === 'string' ? debugKeybindings.reload_key : '';
      const worldKey =
        typeof debugKeybindings.reload_world_key === 'string' ? debugKeybindings.reload_world_key : '';
      const addonKey =
        typeof debugKeybindings.reload_addon_key === 'string' ? debugKeybindings.reload_addon_key : '';
      const shaderKey =
        typeof debugKeybindings.reload_shaders_key === 'string' ? debugKeybindings.reload_shaders_key : '';

      const matchKind =
        crossKey && keyCodeStr === crossKey
          ? 'crossPlatformSync'
          : pyKey && keyCodeStr === pyKey
            ? 'scripts'
            : worldKey && keyCodeStr === worldKey
              ? 'world'
              : addonKey && keyCodeStr === addonKey
                ? 'addons'
                : shaderKey && keyCodeStr === shaderKey
                  ? 'shaders'
                  : null;
      if (!matchKind) {
        return false;
      }
      e.preventDefault();
      if (isCrossPlatformTab) {
        vscode.postMessage({
          type: 'netherlinkHotReloadShortcut',
          deviceId: activeNlkDeviceId,
          kind: matchKind,
        });
      } else if (activeSession) {
        vscode.postMessage({
          type: 'pcHotReloadShortcut',
          sessionId: activeSession.id,
          kind: matchKind,
        });
      }
      return true;
    },
    [debugKeybindings, isCrossPlatformTab, activeNlkDeviceId, activeSession],
  );

  const handleImeCompositionStart = useCallback(() => {
    imeComposingRef.current = true;
  }, []);

  const handleImeCompositionEnd = useCallback((e: React.CompositionEvent<HTMLTextAreaElement>) => {
    imeComposingRef.current = false;
    const el = e.currentTarget;
    const committed = el.value.replace(/\r\n|\r|\n/g, '');
    el.value = '';
    if (committed) {
      streamPlayerRef.current?.sendText(committed);
    }
  }, []);

  const handleImeInput = useCallback((e: React.FormEvent<HTMLTextAreaElement>) => {
    const nativeEvt = e.nativeEvent as InputEvent | undefined;
    if (imeComposingRef.current || nativeEvt?.isComposing) {
      return;
    }
    const el = e.currentTarget;
    const text = el.value.replace(/\r\n|\r|\n/g, '');
    el.value = '';
    if (text) {
      streamPlayerRef.current?.sendText(text);
    }
  }, []);

  const handleImePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const pasted = e.clipboardData?.getData('text/plain') ?? '';
    if (pasted) {
      streamPlayerRef.current?.sendText(pasted.replace(/\r\n/g, '\n'));
    }
  }, []);

  const handleImeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      e.stopPropagation();
      if (imeComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
        return;
      }

      if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (tryTriggerHotReloadShortcut(e, false)) {
          return;
        }
      }

      const hasCtrl = e.ctrlKey || e.metaKey;
      if (hasCtrl && !e.altKey) {
        if (e.code === 'KeyV') {
          // 交由紧随其后的 onPaste 读取本机剪贴板并经 sendText 跨端粘贴
          return;
        }
        if (e.code === 'KeyA' || e.code === 'KeyC' || e.code === 'KeyX') {
          e.preventDefault();
          const mapped = PC_STREAM_KEY_MAP[e.code];
          if (mapped) {
            streamPlayerRef.current?.sendKey(mapped, 'press', {
              ctrl: true,
              shift: e.shiftKey,
              suppressChar: true,
            });
          }
          return;
        }
      }

      if (IME_PASSTHROUGH_KEY_CODES.has(e.code)) {
        e.preventDefault();
        const mapped = PC_STREAM_KEY_MAP[e.code];
        if (mapped) {
          if (!e.repeat) {
            pressedControlKeysRef.current.add(e.code);
            streamPlayerRef.current?.sendKey(mapped, 'down', {
              shift: e.shiftKey,
              ctrl: hasCtrl,
              alt: e.altKey,
              suppressChar: true,
            });
          } else if (
            e.code === 'Backspace' ||
            e.code === 'Delete' ||
            e.code === 'ArrowLeft' ||
            e.code === 'ArrowRight' ||
            e.code === 'ArrowUp' ||
            e.code === 'ArrowDown'
          ) {
            streamPlayerRef.current?.sendKey(mapped, 'press', {
              shift: e.shiftKey,
              ctrl: hasCtrl,
              alt: e.altKey,
              suppressChar: true,
            });
          }
        }
      }
    },
    [tryTriggerHotReloadShortcut],
  );

  const handleImeKeyUp = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (IME_PASSTHROUGH_KEY_CODES.has(e.code)) {
      const mapped = PC_STREAM_KEY_MAP[e.code];
      if (mapped && pressedControlKeysRef.current.has(e.code)) {
        e.preventDefault();
        pressedControlKeysRef.current.delete(e.code);
        streamPlayerRef.current?.sendKey(mapped, 'up', {
          shift: e.shiftKey,
          ctrl: e.ctrlKey || e.metaKey,
          alt: e.altKey,
          suppressChar: true,
        });
      }
    }
  }, []);

  // 键盘快捷键与跨端控制（支持多键同按跟踪、失焦自动释放、PC 顶栏焦点热重载转发及全端实时流键盘直通）
  useEffect(() => {
    const shouldThrottle = (code: string, minIntervalMs: number): boolean => {
      const now = Date.now();
      const prev = lastKeyDispatchAtRef.current[code] ?? 0;
      if (now - prev < minIntervalMs) {
        return true;
      }
      lastKeyDispatchAtRef.current[code] = now;
      return false;
    };

    const isDirectKeyLiveStreamActive = (): boolean =>
      Boolean(isLiveStreamSurface && streamPlayerRef.current?.isConnected && !isLegacyStreamFallback);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) {
        return;
      }

      const isModifierOnly =
        e.code === 'ControlLeft' ||
        e.code === 'ControlRight' ||
        e.code === 'ShiftLeft' ||
        e.code === 'ShiftRight' ||
        e.code === 'AltLeft' ||
        e.code === 'AltRight';
      const hasCtrl = e.ctrlKey || e.metaKey;

      if (!e.repeat && !hasCtrl && !e.altKey) {
        if (tryTriggerHotReloadShortcut(e, !isRemoteTextInputActiveRef.current)) {
          return;
        }
      }

      if (isDirectKeyLiveStreamActive() && inWorld) {
        if (hasCtrl && !isModifierOnly && !e.altKey) {
          if (e.code === 'KeyV') {
            return;
          }
          if (e.code === 'KeyA' || e.code === 'KeyC' || e.code === 'KeyX') {
            const mappedShortcut = PC_STREAM_KEY_MAP[e.code];
            if (mappedShortcut) {
              e.preventDefault();
              streamPlayerRef.current?.sendKey(mappedShortcut, 'press', {
                ctrl: true,
                shift: e.shiftKey,
              });
            }
          }
          return;
        }
        if (e.metaKey && !isModifierOnly) {
          return;
        }

        const mappedKey = PC_STREAM_KEY_MAP[e.code];
        if (mappedKey) {
          e.preventDefault();
          if (!e.repeat) {
            pressedControlKeysRef.current.add(e.code);
            streamPlayerRef.current?.sendKey(mappedKey, 'down', {
              shift: e.shiftKey,
              ctrl: e.ctrlKey,
              alt: e.altKey,
            });
          }
        }
        return;
      }

      // 当动态转译器原生窗口内嵌在标签页、但键盘焦点尚在外层视口 Webview 时，按下裸 Alt 同样转发切换键鼠/触控模式
      if (
        isNativeDockedCrossTab &&
        inWorld &&
        !e.repeat &&
        !hasCtrl &&
        !e.shiftKey &&
        (e.code === 'AltLeft' || e.code === 'AltRight') &&
        (activeSession?.platform === 'apk_translator' || activeNlkDevice?.isApkTranslator)
      ) {
        e.preventDefault();
        vscode.postMessage({
          type: 'netherlinkKeyControl',
          deviceId: activeNlkDeviceId,
          kind: 'key',
          keyName: e.code === 'AltRight' ? 'ralt' : 'lalt',
          durationMs: 40,
        });
        return;
      }

      if (hasCtrl || e.altKey || !isCrossPlatformTab || !inWorld) {
        return;
      }

      switch (e.code) {
        case 'KeyW':
        case 'KeyA':
        case 'KeyS':
        case 'KeyD': {
          e.preventDefault();
          pressedControlKeysRef.current.add(e.code);
          if (e.repeat && shouldThrottle(e.code, 420)) {
            return;
          }
          const dirMap: Record<string, 'forward' | 'left' | 'back' | 'right'> = {
            KeyW: 'forward',
            KeyA: 'left',
            KeyS: 'back',
            KeyD: 'right',
          };
          vscode.postMessage({
            type: 'netherlinkKeyControl',
            deviceId: activeNlkDeviceId,
            kind: 'move',
            direction: dirMap[e.code],
            durationMs: 1200,
          });
          break;
        }
        case 'Space': {
          e.preventDefault();
          if (e.repeat && shouldThrottle(e.code, 380)) {
            return;
          }
          vscode.postMessage({
            type: 'netherlinkKeyControl',
            deviceId: activeNlkDeviceId,
            kind: 'jump',
          });
          break;
        }
        case 'ArrowUp':
        case 'ArrowDown':
        case 'ArrowLeft':
        case 'ArrowRight': {
          e.preventDefault();
          pressedControlKeysRef.current.add(e.code);
          if (e.repeat && shouldThrottle(e.code, 180)) {
            return;
          }
          const deltaMap: Record<string, [number, number]> = {
            ArrowUp: [-14, 0],
            ArrowDown: [14, 0],
            ArrowLeft: [0, -22],
            ArrowRight: [0, 22],
          };
          const [dPitch, dYaw] = deltaMap[e.code];
          vscode.postMessage({
            type: 'netherlinkKeyControl',
            deviceId: activeNlkDeviceId,
            kind: 'lookDelta',
            dPitch,
            dYaw,
          });
          break;
        }
        case 'KeyE': {
          if (!e.repeat) {
            e.preventDefault();
            vscode.postMessage({
              type: 'netherlinkKeyControl',
              deviceId: activeNlkDeviceId,
              kind: 'key',
              keyName: 'inventory',
              durationMs: 80,
            });
          }
          break;
        }
        case 'Escape': {
          if (!e.repeat) {
            e.preventDefault();
            vscode.postMessage({
              type: 'netherlinkKeyControl',
              deviceId: activeNlkDeviceId,
              kind: 'back',
            });
          }
          break;
        }
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (isDirectKeyLiveStreamActive()) {
        const mappedKey = PC_STREAM_KEY_MAP[e.code];
        if (mappedKey && pressedControlKeysRef.current.has(e.code)) {
          e.preventDefault();
          pressedControlKeysRef.current.delete(e.code);
          streamPlayerRef.current?.sendKey(mappedKey, 'up', {
            shift: e.shiftKey,
            ctrl: e.ctrlKey,
            alt: e.altKey,
          });
        }
        return;
      }
      if (
        e.code === 'KeyW' ||
        e.code === 'KeyA' ||
        e.code === 'KeyS' ||
        e.code === 'KeyD' ||
        e.code === 'ArrowUp' ||
        e.code === 'ArrowDown' ||
        e.code === 'ArrowLeft' ||
        e.code === 'ArrowRight'
      ) {
        delete lastKeyDispatchAtRef.current[e.code];
        pressedControlKeysRef.current.delete(e.code);
        if (isCrossPlatformTab && pressedControlKeysRef.current.size === 0) {
          vscode.postMessage({ type: 'netherlinkKeyRelease', deviceId: activeNlkDeviceId });
        }
      }
    };

    const handleWindowPaste = (e: ClipboardEvent) => {
      if (isEditableElement(e.target) || !isDirectKeyLiveStreamActive() || !inWorld) {
        return;
      }
      const pasted = e.clipboardData?.getData('text/plain') ?? '';
      if (pasted) {
        e.preventDefault();
        streamPlayerRef.current?.sendText(pasted.replace(/\r\n/g, '\n'));
      }
    };

    const releaseAllKeysOnBlur = () => {
      if (pressedControlKeysRef.current.size > 0) {
        pressedControlKeysRef.current.clear();
        lastKeyDispatchAtRef.current = {};
        if (isLiveStreamSurface && !isLegacyStreamFallback) {
          streamPlayerRef.current?.sendKey('', 'release_all');
        } else if (isCrossPlatformTab && activeNlkDeviceId) {
          vscode.postMessage({ type: 'netherlinkKeyRelease', deviceId: activeNlkDeviceId });
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('paste', handleWindowPaste);
    window.addEventListener('blur', releaseAllKeysOnBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('paste', handleWindowPaste);
      window.removeEventListener('blur', releaseAllKeysOnBlur);
      releaseAllKeysOnBlur();
    };
  }, [
    isLiveStreamSurface,
    isCrossPlatformTab,
    isLegacyStreamFallback,
    inWorld,
    activeNlkDeviceId,
    tryTriggerHotReloadShortcut,
  ]);

  const spawnRipple = useCallback((x: number, y: number, kind: 'tap' | 'hold') => {
    const id = rippleSeqRef.current++;
    setRipples((prev) => [...prev.slice(-4), { id, xPct: x * 100, yPct: y * 100, kind }]);
    window.setTimeout(() => {
      setRipples((prev) => prev.filter((item) => item.id !== id));
    }, 620);
  }, []);

  // 计算精确贴合画面宽高比的外层画布尺寸（消除 width: 100% 造成的左右黑边偏移）
  const liveVideoAspect = useMemo(() => {
    const w = activeStreamMetrics?.fullWidth || activeStreamMetrics?.width || activeFrame?.width || 16;
    const h = activeStreamMetrics?.fullHeight || activeStreamMetrics?.height || activeFrame?.height || 9;
    return w > 0 && h > 0 ? w / h : 16 / 9;
  }, [activeStreamMetrics, activeFrame]);

  const fittedCanvasBoxStyle = useMemo((): React.CSSProperties => {
    const availW = committedStageSize.width;
    const availH = committedStageSize.height;
    if (isTranslatorDevice) {
      // 动态转译器在拖拽拉伸期间保持松手前的锁定尺寸，鼠标松开后再一次性切换至新舞台尺寸
      if (availW > 16 && availH > 16) {
        return {
          width: `${Math.max(1, Math.floor(availW))}px`,
          height: `${Math.max(1, Math.floor(availH))}px`,
        };
      }
      return {
        width: '100%',
        height: '100%',
      };
    }
    if (availW > 16 && availH > 16) {
      let fitW = availW;
      let fitH = fitW / liveVideoAspect;
      if (fitH > availH) {
        fitH = availH;
        fitW = fitH * liveVideoAspect;
      }
      return {
        width: `${Math.max(1, Math.floor(fitW))}px`,
        height: `${Math.max(1, Math.floor(fitH))}px`,
      };
    }
    return {
      aspectRatio: `${liveVideoAspect}`,
    };
  }, [isTranslatorDevice, committedStageSize, liveVideoAspect]);

  const toNormalizedPoint = (clientX: number, clientY: number, clampOutside = false): [number, number] | null => {
    const el = canvasRef.current;
    if (!el) {
      return null;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }

    // 二次校验内部真实渲染内容矩形（动态转译器使用 object-fit: fill 铺满容器，无需按旧帧比例缩进）
    let contentLeft = rect.left;
    let contentTop = rect.top;
    let contentW = rect.width;
    let contentH = rect.height;

    if (!isTranslatorDevice) {
      const canvasEl = streamCanvasRef.current;
      const mediaW = canvasEl && canvasEl.width > 0 ? canvasEl.width : activeFrame?.width ?? 0;
      const mediaH = canvasEl && canvasEl.height > 0 ? canvasEl.height : activeFrame?.height ?? 0;
      if (mediaW > 0 && mediaH > 0) {
        const mediaAspect = mediaW / mediaH;
        const boxAspect = rect.width / rect.height;
        if (Math.abs(boxAspect - mediaAspect) > 0.01) {
          if (boxAspect > mediaAspect) {
            contentW = rect.height * mediaAspect;
            contentLeft = rect.left + (rect.width - contentW) / 2;
          } else {
            contentH = rect.width / mediaAspect;
            contentTop = rect.top + (rect.height - contentH) / 2;
          }
        }
      }
    }

    const rawX = (clientX - contentLeft) / contentW;
    const rawY = (clientY - contentTop) / contentH;
    if (!clampOutside && (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1)) {
      return null;
    }
    const x = Math.min(0.999, Math.max(0.001, rawX));
    const y = Math.min(0.999, Math.max(0.001, rawY));
    return [x, y];
  };

  const cleanupLiveTouchSession = useCallback((sendCancel: boolean) => {
    const session = liveTouchRef.current;
    if (!session) {
      return;
    }
    liveTouchRef.current = null;
    if (session.rafId !== null) {
      window.cancelAnimationFrame(session.rafId);
      session.rafId = null;
    }
    if (session.keepAliveTimer !== null) {
      window.clearInterval(session.keepAliveTimer);
      session.keepAliveTimer = null;
    }
    if (sendCancel && session.isLiveStreamTouch) {
      streamPlayerRef.current?.sendTouch('cancel', session.curX, session.curY);
    }
  }, []);

  // 切换窗口、隐藏标签页或失焦时立即释放触控，防止 3s 保活定时器使游戏内触控永久卡死
  useEffect(() => {
    const onBlur = () => cleanupLiveTouchSession(true);
    const onVisChange = () => {
      if (document.hidden) {
        cleanupLiveTouchSession(true);
      }
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisChange);
      cleanupLiveTouchSession(true);
    };
  }, [cleanupLiveTouchSession, activeNlkDeviceId, inWorld]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!inWorld || !isFullyInWorld || e.button !== 0) {
      return;
    }
    // 单指实时触控通道：若已有主触控指按下，忽略第二指抢占避免第一指断触
    if (liveTouchRef.current && liveTouchRef.current.pointerId !== e.pointerId) {
      return;
    }
    const pt = toNormalizedPoint(e.clientX, e.clientY, false);
    if (!pt) {
      return;
    }
    cleanupLiveTouchSession(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    clearCurrentActionError();

    const player = streamPlayerRef.current;
    const isLiveStreamTouch = Boolean(player && player.isConnected && !isLegacyStreamFallback);

    const session: LiveTouchSession = {
      pointerId: e.pointerId,
      startX: pt[0],
      startY: pt[1],
      startClientX: e.clientX,
      startClientY: e.clientY,
      curX: pt[0],
      curY: pt[1],
      startedAt: Date.now(),
      exceededSlop: false,
      isLiveStreamTouch,
      rafId: null,
      pendingMove: false,
      keepAliveTimer: null,
    };
    liveTouchRef.current = session;

    if (isLiveStreamTouch) {
      player!.sendTouch('down', pt[0], pt[1]);
      session.keepAliveTimer = window.setInterval(() => {
        if (liveTouchRef.current === session) {
          if (Date.now() - session.startedAt >= LIVE_TOUCH_MAX_HOLD_MS) {
            cleanupLiveTouchSession(true);
            return;
          }
          streamPlayerRef.current?.sendTouch('move', session.curX, session.curY);
        }
      }, LIVE_TOUCH_KEEPALIVE_MS);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = liveTouchRef.current;
    if (!session || session.pointerId !== e.pointerId) {
      return;
    }
    const pt = toNormalizedPoint(e.clientX, e.clientY, true);
    if (!pt) {
      return;
    }
    session.curX = pt[0];
    session.curY = pt[1];

    if (!session.exceededSlop) {
      const movedPx = Math.hypot(e.clientX - session.startClientX, e.clientY - session.startClientY);
      if (movedPx < TOUCH_SLOP_PX) {
        return;
      }
      session.exceededSlop = true;
    }

    if (session.isLiveStreamTouch) {
      session.pendingMove = true;
      if (session.rafId === null) {
        session.rafId = window.requestAnimationFrame(() => {
          session.rafId = null;
          if (liveTouchRef.current === session && session.pendingMove) {
            session.pendingMove = false;
            streamPlayerRef.current?.sendTouch('move', session.curX, session.curY);
          }
        });
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = liveTouchRef.current;
    if (!session || session.pointerId !== e.pointerId) {
      return;
    }
    const pt = toNormalizedPoint(e.clientX, e.clientY, true) ?? [session.curX, session.curY];
    const heldMs = Date.now() - session.startedAt;
    cleanupLiveTouchSession(false);

    if (session.isLiveStreamTouch) {
      const finalX = session.exceededSlop ? pt[0] : session.startX;
      const finalY = session.exceededSlop ? pt[1] : session.startY;
      if (session.exceededSlop) {
        streamPlayerRef.current?.sendTouch('move', finalX, finalY);
      } else if (heldMs < 380) {
        spawnRipple(finalX, finalY, 'tap');
      }
      streamPlayerRef.current?.sendTouch('up', finalX, finalY);
      if (isRemoteTextInputActiveRef.current) {
        window.requestAnimationFrame(() => {
          if (isRemoteTextInputActiveRef.current) {
            imeInputRef.current?.focus({ preventScroll: true });
          }
        });
      }
      return;
    }

    const dist = Math.hypot(pt[0] - session.startX, pt[1] - session.startY);
    if (dist >= 0.035) {
      vscode.postMessage({
        type: 'netherlinkSwipe',
        deviceId: activeNlkDeviceId,
        x1: session.startX,
        y1: session.startY,
        x2: pt[0],
        y2: pt[1],
        durationMs: Math.min(1800, Math.max(160, heldMs)),
      });
    } else {
      const isHold = heldMs >= 450;
      spawnRipple(pt[0], pt[1], isHold ? 'hold' : 'tap');
      vscode.postMessage({
        type: 'netherlinkTap',
        deviceId: activeNlkDeviceId,
        x: pt[0],
        y: pt[1],
        holdMs: isHold ? Math.max(600, heldMs) : undefined,
      });
    }
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = liveTouchRef.current;
    if (!session || session.pointerId !== e.pointerId) {
      return;
    }
    cleanupLiveTouchSession(true);
  };

  const renderCrossPlatformLoadingCard = (overlayMode: boolean) => {
    if (!isCrossPlatformTab || !activeLaunchProgress) {
      return (
        <div className={overlayMode ? 'gv-stream-connecting' : 'gv-placeholder-card'}>
          <span className="codicon codicon-loading codicon-modifier-spin" />
          <span>{isZh ? '正在建立实时画面流...' : 'Connecting real-time video stream...'}</span>
        </div>
      );
    }
    const elapsedText = formatElapsedDuration(
      Math.max(0, loadingClockMs - activeLaunchProgress.startedAtMs),
      isZh,
    );
    const pct = Math.min(
      96,
      Math.max(
        10,
        Math.round(
          ((activeLaunchProgress.stepIndex - 0.35) /
            Math.max(1, activeLaunchProgress.totalSteps)) *
            100,
        ),
      ),
    );
    const rawDevBadge =
      activeLaunchProgress.deviceName ||
      activeNlkDevice?.name ||
      (activeLaunchProgress.platform === 'apk_translator'
        ? 'APK Translator'
        : activeLaunchProgress.platform === 'emulator'
          ? 'Android 15'
          : activeSession?.label || '');
    const devBadge =
      activeLaunchProgress.platform === 'apk_translator'
        ? formatTranslatorBadgeLabel(rawDevBadge, nlkSnapshot?.apkTranslator?.jitMode, isZh)
        : rawDevBadge;

    return (
      <div
        className={`gv-launch-progress-wrap${overlayMode ? ' is-overlay' : ''}`}
        role="status"
        aria-live="polite"
      >
        <div className="gv-launch-progress-card">
          <div className="gv-launch-card-top">
            <span className="gv-launch-device-pill">
              {activeLaunchProgress.platform === 'apk_translator' ? (
                <TranslatorMobileIcon className="gv-launch-device-icon" />
              ) : activeLaunchProgress.platform === 'emulator' ? (
                <EmulatorMobileIcon className="gv-launch-device-icon" />
              ) : (
                <span
                  className={`codicon ${
                    activeLaunchProgress.platform === 'remote_pc'
                      ? 'codicon-device-desktop'
                      : 'codicon-device-mobile'
                  } gv-launch-device-icon`}
                />
              )}
              <span>{devBadge}</span>
            </span>
            <span className="gv-launch-meta-group">
              <span className="gv-launch-step-badge">
                {isZh
                  ? `阶段 ${activeLaunchProgress.stepIndex}/${activeLaunchProgress.totalSteps}`
                  : `Step ${activeLaunchProgress.stepIndex}/${activeLaunchProgress.totalSteps}`}
              </span>
              <span className="gv-launch-elapsed-badge">{elapsedText}</span>
            </span>
          </div>

          <div className="gv-launch-title-row">
            <span className="codicon codicon-loading codicon-modifier-spin gv-launch-spinner" />
            <div className="gv-launch-title-text">{activeLaunchProgress.title}</div>
          </div>

          <div className="gv-launch-detail-text">{activeLaunchProgress.detail}</div>

          <div className="gv-launch-bar-track">
            <div className="gv-launch-bar-fill" style={{ width: `${pct}%` }} />
          </div>

          <div className="gv-launch-step-list">
            {activeLaunchProgress.steps.map((step, idx) => {
              const displayLabel =
                isNativeDockedCrossTab && step.id === 'connect_stream'
                  ? isZh
                    ? '嵌入原生游戏窗口'
                    : 'Embed native game window'
                  : step.label;
              return (
                <div key={step.id} className={`gv-launch-step-item is-${step.state}`}>
                  <span className="gv-launch-step-indicator">
                    {step.state === 'done' ? (
                      <span className="codicon codicon-pass-filled" />
                    ) : step.state === 'active' ? (
                      <span className="codicon codicon-loading codicon-modifier-spin" />
                    ) : (
                      <span className="gv-launch-step-num">{idx + 1}</span>
                    )}
                  </span>
                  <span className="gv-launch-step-label">{displayLabel}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="gv-root">
      {/* 统一多实例标签栏 */}
      <div className="gv-bar">
        <div className="gv-tabs" role="tablist">
          {isStandalonePopout ? (
            <div className="gv-tab active" style={{ cursor: 'default', paddingRight: 8 }}>
              {activeSession?.platform === 'apk_translator' ? (
                <TranslatorMobileIcon className="gv-tab-platform-icon" />
              ) : activeSession?.platform === 'emulator' ? (
                <EmulatorMobileIcon className="gv-tab-platform-icon" />
              ) : (
                <span className={`codicon ${activeSession ? getSessionPlatformIcon(activeSession) : 'codicon-device-mobile'} gv-tab-platform-icon`} />
              )}
              <span>{activeSession?.label || 'Mobile'}</span>
              {activeNlkDevice?.name ? <span>· {activeNlkDevice.name}</span> : null}
            </div>
          ) : visibleSessions.length === 0 ? (
            <div className="gv-idle-label">
              <span className={`gv-dot${pendingPcLaunch ? '' : ' idle'}`} />
              <span>
                {pendingPcLaunch
                  ? isZh
                    ? '正在启动并准备内嵌视口...'
                    : 'Preparing Embedded Viewport...'
                  : isZh
                    ? '暂无内嵌中的游戏实例'
                    : 'No Docked Game Instance'}
              </span>
            </div>
          ) : (
            visibleSessions.map((s) => {
              const isActive = activeSession?.id === s.id;
              return (
                <div
                  key={s.id}
                  role="tab"
                  tabIndex={0}
                  aria-selected={isActive}
                  className={`gv-tab${isActive ? ' active' : ''}`}
                  onClick={() => vscode.postMessage({ type: 'selectSession', sessionId: s.id })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      vscode.postMessage({ type: 'selectSession', sessionId: s.id });
                    }
                  }}
                >
                  {s.platform === 'apk_translator' ? (
                    <TranslatorMobileIcon className="gv-tab-platform-icon" />
                  ) : s.platform === 'emulator' ? (
                    <EmulatorMobileIcon className="gv-tab-platform-icon" />
                  ) : (
                    <span
                      className={`codicon ${getSessionPlatformIcon(s)} gv-tab-platform-icon`}
                    />
                  )}
                  <span>{s.label}</span>
                  <button
                    type="button"
                    className="gv-tab-close"
                    title={isZh ? '关闭此游戏实例' : 'Close this game instance'}
                    onClick={(e) => {
                      e.stopPropagation();
                      vscode.postMessage({ type: 'stopSession', sessionId: s.id });
                    }}
                  >
                    <span className="codicon codicon-close" />
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="gv-bar-right">
          {isLiveStreamSurface ? (
            <span className="gv-hint">
              {isZh
                ? '鼠标点击/拖动 · WASD 移动 · Space 跳跃 · T / 聊天与指令 · E 背包 · Esc 返回'
                : 'Mouse tap/drag · WASD move · Space jump · T / chat & cmd · E bag · Esc back'}
            </span>
          ) : (
            <span className="gv-hint">{isZh ? '游戏内按 Esc 可释放鼠标光标' : 'Press Esc in-game to release cursor'}</span>
          )}
          {isLiveStreamSurface && !isLegacyStreamFallback && (
            <button
              type="button"
              className={`gv-audio-toggle${streamMuted ? ' is-muted' : ''}`}
              title={
                streamMuted
                  ? isZh
                    ? '取消静音（开启游戏声音串流）'
                    : 'Unmute streamed game audio'
                  : isZh
                    ? '静音串流游戏声音'
                    : 'Mute streamed game audio'
              }
              onClick={() => {
                if (!activeStreamTargetId) {
                  return;
                }
                setStreamMutedByTarget((prev) => ({
                  ...prev,
                  [activeStreamTargetId]: !prev[activeStreamTargetId],
                }));
              }}
            >
              <span className={`codicon ${streamMuted ? 'codicon-mute' : 'codicon-unmute'}`} />
            </button>
          )}
          {isStandalonePopout && (
            <div className="gv-popout-actions">
              <button
                type="button"
                className="gv-popout-btn is-reload"
                disabled={isCrossPlatformTab && !inWorld}
                title={isZh ? '重新进入当前测试存档' : 'Reload current test world'}
                onClick={() => {
                  if (isCrossPlatformTab) {
                    vscode.postMessage({
                      type: 'netherlinkHotReloadShortcut',
                      deviceId: activeNlkDeviceId,
                      kind: 'world',
                    });
                  } else if (activeSession) {
                    vscode.postMessage({
                      type: 'pcHotReloadShortcut',
                      sessionId: activeSession.id,
                      kind: 'world',
                    });
                  }
                }}
              >
                <span className="codicon codicon-refresh" />
                <span>{isZh ? '重进存档' : 'Reload World'}</span>
              </button>
              <button
                type="button"
                className="gv-popout-btn is-dock"
                title={isZh ? '收回并内嵌到 VS Code 右侧游戏标签页' : 'Dock back into VS Code viewport tab'}
                onClick={() => {
                  vscode.postMessage({
                    type: 'dockSelfToTab',
                    sessionId: standaloneSessionId,
                  });
                }}
              >
                <span className="codicon codicon-layout-panel-right" />
                <span>{isZh ? '内嵌回标签页' : 'Dock to Tab'}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {isCrossPlatformTab && legacyReason === 'apk_upgrade_recommended' && !dismissedApkBanner && (
        <div className="gv-info-banner">
          <span className="codicon codicon-info" />
          <span>
            {isZh
              ? '当前手机端连接器为旧版本，更新至新版 MCDevBench 连接器即可启用 H.265 / H.264 实时流画面。'
              : 'Update the mobile MCDevBench connector APK to unlock H.265 / H.264 real-time streaming.'}
          </span>
          <button
            type="button"
            className="gv-banner-action"
            onClick={() => vscode.postMessage({ type: 'netherlinkInstallApk', deviceId: activeNlkDeviceId })}
          >
            {isZh ? '更新连接器' : 'Update Connector'}
          </button>
          <button type="button" onClick={() => setDismissedApkBanner(true)}>
            <span className="codicon codicon-close" />
          </button>
        </div>
      )}

      {isCrossPlatformTab && actionError && (
        <div className="gv-error-banner">
          <span className="codicon codicon-warning" />
          <span>{actionError}</span>
          <button type="button" onClick={clearCurrentActionError}>
            <span className="codicon codicon-close" />
          </button>
        </div>
      )}

      {/* 主视口区 */}
      <div className="gv-body">
        {!isStandalonePopout && (
          <canvas
            ref={fiducialCanvasRef}
            className="gv-fiducial-bar"
            style={{ display: fiducialVisible ? 'block' : 'none' }}
            aria-hidden="true"
          />
        )}
        <div
          id="mcdk-viewport-anchor"
          ref={anchorRef}
          className="gv-stage"
          role="region"
          aria-label="MCDK_VIEWPORT_ANCHOR"
        >
          {isLiveStreamSurface ? (
            inWorld && streamEndpoint && !isLegacyStreamFallback ? (
              <div
                ref={canvasRef}
                className={`gv-nlk-canvas is-live-stream${isTranslatorDevice ? ' is-translator-fill' : ''}`}
                style={fittedCanvasBoxStyle}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerCancel}
                onLostPointerCapture={handlePointerCancel}
              >
                <canvas ref={streamCanvasRef} className="gv-stream-canvas" />
                <textarea
                  ref={imeInputRef}
                  className="gv-ime-input"
                  tabIndex={-1}
                  aria-hidden="true"
                  autoCapitalize="off"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onCompositionStart={handleImeCompositionStart}
                  onCompositionEnd={handleImeCompositionEnd}
                  onInput={handleImeInput}
                  onPaste={handleImePaste}
                  onKeyDown={handleImeKeyDown}
                  onKeyUp={handleImeKeyUp}
                />

                {!isFullyInWorld && renderCrossPlatformLoadingCard(true)}

                {ripples.map((r) => (
                  <span
                    key={r.id}
                    className={`gv-touch-ripple is-${r.kind}`}
                    style={{ left: `${r.xPct}%`, top: `${r.yPct}%` }}
                  />
                ))}
              </div>
            ) : activeFrame ? (
              <div
                ref={canvasRef}
                className="gv-nlk-canvas"
                style={fittedCanvasBoxStyle}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerCancel}
                onLostPointerCapture={handlePointerCancel}
              >
                <img src={activeFrame.imageDataUrl} alt="Cross-Platform Game Screen" draggable={false} />

                {!isFullyInWorld && renderCrossPlatformLoadingCard(true)}

                {ripples.map((r) => (
                  <span
                    key={r.id}
                    className={`gv-touch-ripple is-${r.kind}`}
                    style={{ left: `${r.xPct}%`, top: `${r.yPct}%` }}
                  />
                ))}
              </div>
            ) : isCrossPlatformTab ? (
              renderCrossPlatformLoadingCard(false)
            ) : (
              <div className="gv-placeholder-card">
                <span className="codicon codicon-loading codicon-modifier-spin" />
                <div className="gv-placeholder-title">
                  {isZh ? '正在建立实时画面流...' : 'Connecting real-time video stream...'}
                </div>
              </div>
            )
          ) : isNativeDockedCrossTab && !isNativeCrossInWorld ? (
            renderCrossPlatformLoadingCard(false)
          ) : visibleSessions.length === 0 && !pendingPcLaunch ? (
            <div className="gv-placeholder-card">
              <span className="codicon codicon-vm" />
              <div className="gv-placeholder-title">
                {isZh ? '当前没有内嵌中的游戏实例' : 'No Docked Game Instance'}
              </div>
              <div className="gv-placeholder-desc">
                {isZh
                  ? '在左侧 MCDevBench 面板点击“运行游戏 (PC)”或“运行游戏 (PE)”后，画面将自动在此标签页中展示。'
                  : 'Launch a PC game or Cross-Platform Test from the MCDevBench sidebar to view it here.'}
              </div>
            </div>
          ) : (
            <div className="gv-placeholder-card">
              <span className="codicon codicon-loading codicon-modifier-spin" />
              <div className="gv-placeholder-title">
                {isZh ? '正在加载并嵌入 Minecraft 窗口...' : 'Embedding Minecraft Window...'}
              </div>
              <div className="gv-placeholder-desc">
                {isZh
                  ? '游戏窗口出现后会自动贴合此区域；切换到代码或跨端标签时本地窗口会自动隐藏。'
                  : 'The native game window will dock into this region automatically.'}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
