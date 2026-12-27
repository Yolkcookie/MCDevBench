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
      deviceName: device?.name || 'APK Translator',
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
  return 2560;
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
  const [stageDpr, setStageDpr] = useState<number>(() => window.devicePixelRatio || 1);

  const [ripples, setRipples] = useState<TouchRipple[]>([]);

  const anchorRef = useRef<HTMLDivElement>(null);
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
  const activeStreamTargetId = activeNlkDeviceId ?? activePcStreamDeviceId;
  const isLiveStreamSurface = isCrossPlatformTab || isPcStreamTab;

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

  const activeNlkDevice = useMemo(() => {
    if (!nlkSnapshot || !activeNlkDeviceId) {
      return undefined;
    }
    return nlkSnapshot.devices.find((d) => d.id === activeNlkDeviceId);
  }, [nlkSnapshot, activeNlkDeviceId]);

  const isBootPlaceholderDevice =
    activeNlkDeviceId === '__booting_emulator__' ||
    activeNlkDeviceId === '__booting_translator__';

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
    if (!isLiveStreamSurface || isFullyInWorld) {
      return;
    }
    setLoadingClockMs(Date.now());
    const timer = window.setInterval(() => {
      setLoadingClockMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isLiveStreamSurface, isFullyInWorld, activeSession?.id]);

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
    rawSelectedFps !== undefined && [0, 60, 45, 30, 15].includes(rawSelectedFps) ? rawSelectedFps : 0;

  const rawSelectedMaxEdge = activeNlkDeviceId
    ? nlkSnapshot?.deviceStreamMaxEdge?.[activeNlkDeviceId]
    : nlkSnapshot?.streamMaxEdge;
  const defaultMaxEdgeOption = activeNlkDevice?.isEmulator ? 1280 : 0;
  const selectedMaxEdgeOption =
    rawSelectedMaxEdge !== undefined &&
    [0, 2560, 1920, 1280, 960, 640].includes(rawSelectedMaxEdge)
      ? rawSelectedMaxEdge
      : defaultMaxEdgeOption;

  const sourceFullW = activeStreamMetrics?.fullWidth || activeFrame?.fullWidth || 0;
  const sourceFullH = activeStreamMetrics?.fullHeight || activeFrame?.fullHeight || 0;
  const [autoViewportMaxEdge, setAutoViewportMaxEdge] = useState<number>(1280);

  useEffect(() => {
    const nextAutoEdge = computeAutoMaxEdgeFromViewport(
      stageInnerSize.width,
      stageInnerSize.height,
      stageDpr,
      sourceFullW,
      sourceFullH,
    );
    const timer = window.setTimeout(() => {
      setAutoViewportMaxEdge((prev) => (prev === nextAutoEdge ? prev : nextAutoEdge));
    }, 240);
    return () => window.clearTimeout(timer);
  }, [stageInnerSize.width, stageInnerSize.height, stageDpr, sourceFullW, sourceFullH]);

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
    if (selectedMaxEdgeOption > 0 && !isPcStreamTab) {
      return selectedMaxEdgeOption;
    }
    if (isTranslatorDevice) {
      return 2560;
    }
    return autoViewportMaxEdge;
  }, [
    isPcStreamTab,
    selectedMaxEdgeOption,
    isTranslatorDevice,
    autoViewportMaxEdge,
  ]);
  const desiredStreamMaxEdgeRef = useRef(desiredStreamMaxEdge);
  desiredStreamMaxEdgeRef.current = desiredStreamMaxEdge;

  const desiredStreamQuality = useMemo(() => {
    if (isPcStreamTab) {
      return 92;
    }
    const targetEdge = isTranslatorDevice && selectedMaxEdgeOption === 0 ? 2560 : desiredStreamMaxEdge;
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
    vscode.postMessage({
      type: 'metrics',
      anchorLeft: tooSmall ? 0 : rect.left,
      anchorTop: tooSmall ? 0 : rect.top,
      anchorWidth: tooSmall ? 0 : rect.width,
      anchorHeight: tooSmall ? 0 : rect.height,
      webviewWidth: window.innerWidth,
      webviewHeight: window.innerHeight,
      dpr,
    });
  }, []);

  // 指针经过主视口时顺带触发宿主光标坐标校准（彻底解决开启右侧栏/底部终端/左分屏时的偏移）
  const handleStagePointerCalibrate = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (isStandalonePopout) {
      return;
    }
    vscode.postMessage({
      type: 'pointerCalibrate',
      clientX: e.clientX,
      clientY: e.clientY,
      dpr: window.devicePixelRatio || 1,
    });
  }, [isStandalonePopout]);

  // 订阅宿主消息
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg.type !== 'string') {
        return;
      }
      switch (msg.type) {
        case 'sessionsState':
          setSessions(Array.isArray(msg.sessions) ? (msg.sessions as ManagedRuntimeSession[]) : []);
          setActiveSessionId(typeof msg.activeSessionId === 'string' ? msg.activeSessionId : null);
          if (typeof msg.pcStreamingFallback === 'boolean') {
            setPcStreamingFallback(msg.pcStreamingFallback);
          }
          window.requestAnimationFrame(() => sendMetrics());
          break;
        case 'requestMetrics':
          sendMetrics();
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
    return () => window.removeEventListener('message', onMessage);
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

    sendMetrics();
    const t1 = window.setTimeout(sendMetrics, 60);
    const t2 = window.setTimeout(sendMetrics, 200);
    return () => {
      ro.disconnect();
      mqCleanup?.();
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

  // 动态转译器内嵌标签页拉伸或切换分辨率档位时，将目标像素尺寸实时同步给底层 ANGLE 渲染面高清重绘
  useEffect(() => {
    if (
      !isCrossPlatformTab ||
      !activeNlkDevice?.isApkTranslator ||
      !inWorld ||
      isLegacyStreamFallback ||
      stageInnerSize.width < 120 ||
      stageInnerSize.height < 120
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      let physW: number;
      let physH: number;
      if (selectedMaxEdgeOption > 0) {
        const maxStageSide = Math.max(stageInnerSize.width, stageInnerSize.height, 1);
        const scale = selectedMaxEdgeOption / maxStageSide;
        physW = Math.max(320, Math.min(3840, Math.round(stageInnerSize.width * scale)));
        physH = Math.max(240, Math.min(2160, Math.round(stageInnerSize.height * scale)));
      } else {
        const dpr = Math.min(3, Math.max(1, stageDpr || window.devicePixelRatio || 1));
        physW = stageInnerSize.width * dpr;
        physH = stageInnerSize.height * dpr;
        const scaleDown = Math.min(1, 2560 / Math.max(physW, 1), 1600 / Math.max(physH, 1));
        physW = Math.max(640, Math.round(physW * scaleDown));
        physH = Math.max(360, Math.round(physH * scaleDown));
      }
      streamPlayerRef.current?.sendViewportResize(physW, physH);
    }, 80);
    return () => window.clearTimeout(timer);
  }, [
    isCrossPlatformTab,
    activeNlkDevice?.isApkTranslator,
    inWorld,
    isLegacyStreamFallback,
    stageInnerSize.width,
    stageInnerSize.height,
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
    const availW = stageInnerSize.width;
    const availH = stageInnerSize.height;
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
  }, [stageInnerSize, liveVideoAspect]);

  const toNormalizedPoint = (clientX: number, clientY: number, clampOutside = false): [number, number] | null => {
    const el = canvasRef.current;
    if (!el) {
      return null;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }

    // 二次校验内部真实渲染内容矩形（处理首帧尚未更新 Metrics 时的 object-fit: contain 留边）
    let contentLeft = rect.left;
    let contentTop = rect.top;
    let contentW = rect.width;
    let contentH = rect.height;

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
    const devBadge =
      activeLaunchProgress.deviceName ||
      activeNlkDevice?.name ||
      (activeLaunchProgress.platform === 'apk_translator'
        ? 'APK Translator'
        : activeLaunchProgress.platform === 'emulator'
          ? 'Android 15'
          : activeSession?.label || '');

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
            {activeLaunchProgress.steps.map((step, idx) => (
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
                <span className="gv-launch-step-label">{step.label}</span>
              </div>
            ))}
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
              <span className="gv-dot idle" />
              <span>{isZh ? '暂无内嵌中的游戏实例' : 'No Docked Game Instance'}</span>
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
            {isZh ? '安装/导出新版 APK' : 'Update APK'}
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
      <div className="gv-body" onPointerEnter={handleStagePointerCalibrate}>
        <div
          id="mcdk-viewport-anchor"
          ref={anchorRef}
          className="gv-stage"
          role="region"
          aria-label="MCDK_VIEWPORT_ANCHOR"
          onPointerMove={
            !isLiveStreamSurface
              ? handleStagePointerCalibrate
              : undefined
          }
        >
          {isLiveStreamSurface ? (
            inWorld && streamEndpoint && !isLegacyStreamFallback ? (
              <div
                ref={canvasRef}
                className="gv-nlk-canvas is-live-stream"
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
          ) : visibleSessions.length === 0 ? (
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
