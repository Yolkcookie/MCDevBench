import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ManagedRuntimeSession,
  NetherLinkSimulatorFrame,
  NetherLinkStateSnapshot,
  NetherLinkStreamCodecMode,
} from './types';
import {
  NetherLinkStreamPlayer,
  StreamRenderMetrics,
} from './utils/netherlinkStreamPlayer';
import { vscode } from './vscode';
import { EmulatorMobileIcon } from './components/PlatformIcons';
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
  if (session.platform === 'emulator') {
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

const PC_STREAM_KEY_MAP: Record<string, string> = {
  KeyW: 'w',
  KeyA: 'a',
  KeyS: 's',
  KeyD: 'd',
  KeyE: 'e',
  KeyQ: 'q',
  KeyF: 'f',
  KeyR: 'r',
  KeyT: 't',
  Space: 'space',
  ShiftLeft: 'lshift',
  ShiftRight: 'rshift',
  ControlLeft: 'lctrl',
  ControlRight: 'rctrl',
  Escape: 'esc',
  Enter: 'enter',
  Backspace: 'backspace',
  Tab: 'tab',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Digit1: '1',
  Digit2: '2',
  Digit3: '3',
  Digit4: '4',
  Digit5: '5',
  Digit6: '6',
  Digit7: '7',
  Digit8: '8',
  Digit9: '9',
  F1: 'f1',
  F2: 'f2',
  F3: 'f3',
  F4: 'f4',
  F5: 'f5',
};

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
  const [legacyFallbackByDevice, setLegacyFallbackByDevice] = useState<Record<string, string>>({});
  const [dismissedApkBanner, setDismissedApkBanner] = useState(false);
  const [actionErrorsByDevice, setActionErrorsByDevice] = useState<Record<string, string>>({});
  const [stageInnerSize, setStageInnerSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const [ripples, setRipples] = useState<TouchRipple[]>([]);

  const anchorRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const streamCanvasRef = useRef<HTMLCanvasElement>(null);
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

  const inWorld = Boolean(
    isPcStreamTab
      ? activeSession?.state === 'running'
      : isCrossPlatformTab &&
          (activeNlkDevice
            ? activeNlkDevice.online && activeNlkDevice.game?.phase === 'in_world'
            : activeSession?.state === 'running'),
  );

  const rawCodecMode = activeNlkDeviceId
    ? (nlkSnapshot?.deviceCodecModes?.[activeNlkDeviceId] ?? 'auto')
    : nlkSnapshot?.streamCodecMode;
  const desiredCodecMode: NetherLinkStreamCodecMode =
    (activeNlkDevice?.isEmulator || activeNlkDevice?.isRemotePc) &&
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

  const lastCaptureElapsedMs = activeFrame?.captureElapsedMs ?? 300;
  const lastFrameAt = activeFrame?.capturedAt ?? 0;

  const desiredStreamFps = useMemo(() => {
    if (selectedFpsOption > 0) {
      return selectedFpsOption;
    }
    if (activeNlkDevice?.route === 'usb') {
      return 50;
    }
    if (activeNlkDevice?.route === 'remote') {
      return 25;
    }
    return 35;
  }, [selectedFpsOption, activeNlkDevice?.route]);
  const desiredStreamFpsRef = useRef(desiredStreamFps);
  desiredStreamFpsRef.current = desiredStreamFps;

  const sendMetrics = useCallback(() => {
    const el = anchorRef.current;
    if (!el) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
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
      fps: isPcStreamTab ? 24 : desiredStreamFpsRef.current,
      codecMode: isPcStreamTab ? 'mjpeg' : desiredCodecModeRef.current,
      maxEdge: isPcStreamTab ? 1280 : activeNlkDevice?.route === 'remote' ? 800 : 960,
    });

    return () => {
      if (streamPlayerRef.current === player) {
        streamPlayerRef.current = null;
      }
      player.dispose();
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
      });
    }, adaptiveDelay);
    const watchdog = window.setInterval(() => {
      vscode.postMessage({
        type: 'netherlinkCapture',
        deviceId: activeNlkDeviceId,
      });
    }, 2200);
    return () => {
      window.clearTimeout(nextTimer);
      window.clearInterval(watchdog);
    };
  }, [isCrossPlatformTab, inWorld, isLegacyStreamFallback, activeNlkDeviceId, lastFrameAt, lastCaptureElapsedMs]);

  // 键盘快捷键与跨端控制（支持多键同按跟踪、失焦自动释放、PC 顶栏焦点热重载转发）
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

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isEditableElement(e.target)) {
        return;
      }

      if (!e.repeat) {
        const keyCodeStr = String(e.keyCode);
        const crossKey = typeof debugKeybindings.reload_cross_platform_key === 'string' ? debugKeybindings.reload_cross_platform_key : '';
        const pyKey = typeof debugKeybindings.reload_key === 'string' ? debugKeybindings.reload_key : '';
        const worldKey = typeof debugKeybindings.reload_world_key === 'string' ? debugKeybindings.reload_world_key : '';
        const addonKey = typeof debugKeybindings.reload_addon_key === 'string' ? debugKeybindings.reload_addon_key : '';
        const shaderKey = typeof debugKeybindings.reload_shaders_key === 'string' ? debugKeybindings.reload_shaders_key : '';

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

        if (matchKind) {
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
          return;
        }
      }

      const isRemotePcLiveStream = Boolean(
        isPcStreamTab ||
          (isCrossPlatformTab &&
            activeNlkDevice?.isRemotePc &&
            streamPlayerRef.current?.isConnected &&
            !isLegacyStreamFallback),
      );
      if (isRemotePcLiveStream && inWorld) {
        const mappedKey = PC_STREAM_KEY_MAP[e.code];
        if (mappedKey) {
          e.preventDefault();
          if (!e.repeat) {
            pressedControlKeysRef.current.add(e.code);
            streamPlayerRef.current?.sendKey(mappedKey, 'down');
          }
        }
        return;
      }

      if (!isCrossPlatformTab || !inWorld) {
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
        case 'Escape':
        case 'Backspace': {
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
      if (isPcStreamTab || (isCrossPlatformTab && activeNlkDevice?.isRemotePc)) {
        const mappedKey = PC_STREAM_KEY_MAP[e.code];
        if (mappedKey && pressedControlKeysRef.current.has(e.code)) {
          e.preventDefault();
          pressedControlKeysRef.current.delete(e.code);
          streamPlayerRef.current?.sendKey(mappedKey, 'up');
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

    const releaseAllKeysOnBlur = () => {
      if (pressedControlKeysRef.current.size > 0) {
        pressedControlKeysRef.current.clear();
        lastKeyDispatchAtRef.current = {};
        if (isPcStreamTab || (isCrossPlatformTab && activeNlkDevice?.isRemotePc)) {
          streamPlayerRef.current?.sendKey('', 'release_all');
        } else if (isCrossPlatformTab && activeNlkDeviceId) {
          vscode.postMessage({ type: 'netherlinkKeyRelease', deviceId: activeNlkDeviceId });
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', releaseAllKeysOnBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', releaseAllKeysOnBlur);
      releaseAllKeysOnBlur();
    };
  }, [
    isCrossPlatformTab,
    isPcStreamTab,
    isLegacyStreamFallback,
    activeNlkDevice?.isRemotePc,
    inWorld,
    activeNlkDeviceId,
    activeSession,
    debugKeybindings,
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
    if (!inWorld || e.button !== 0) {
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

  return (
    <div className="gv-root">
      {/* 统一多实例标签栏 */}
      <div className="gv-bar">
        <div className="gv-tabs" role="tablist">
          {isStandalonePopout ? (
            <div className="gv-tab active" style={{ cursor: 'default', paddingRight: 8 }}>
              {activeSession?.platform === 'emulator' ? (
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
                  {s.platform === 'emulator' ? (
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
                ? '鼠标点击/长按/实时拖动 · WASD 移动 · 方向键视角 · Space 跳跃 · E 背包 · Esc 返回'
                : 'Mouse tap/hold/drag · WASD move · Arrows look · Space jump · E bag · Esc back'}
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

                {(!activeStreamMetrics || activeStreamMetrics.renderedFrames === 0) && (
                  <div className="gv-stream-connecting">
                    <span className="codicon codicon-loading codicon-modifier-spin" />
                    <span>{isZh ? '正在建立实时画面流...' : 'Connecting real-time video stream...'}</span>
                  </div>
                )}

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

                {ripples.map((r) => (
                  <span
                    key={r.id}
                    className={`gv-touch-ripple is-${r.kind}`}
                    style={{ left: `${r.xPct}%`, top: `${r.yPct}%` }}
                  />
                ))}
              </div>
            ) : (
              <div className="gv-placeholder-card">
                <span className="codicon codicon-loading codicon-modifier-spin" />
                <div className="gv-placeholder-title">
                  {inWorld
                    ? isZh
                      ? '正在加载跨端游戏画面...'
                      : 'Streaming cross-platform game screen...'
                    : isZh
                      ? '正在等待跨端测试进入世界...'
                      : 'Waiting for cross-platform game world...'}
                </div>
                <div className="gv-placeholder-desc">
                  {isZh
                    ? '进入世界后将在此直接显示实时画面，可在左侧“设备配对管理”切换视频编码模式与目标帧率。'
                    : 'Real-time video will appear once in world. Switch codec mode and FPS in Device Pairing Management.'}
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
