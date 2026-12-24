import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { i18n } from './i18n';
import {
  ManagedRuntimeSession,
  NetherLinkSimulatorFrame,
  NetherLinkStateSnapshot,
  NlkExecResult,
  NlkUiControl,
  NlkUiQueryResult,
} from './types';
import {
  NetherLinkStreamPlayer,
  StreamRenderMetrics,
} from './utils/netherlinkStreamPlayer';
import { vscode } from './vscode';
import './GameViewportApp.css';

interface TouchRipple {
  id: number;
  xPct: number;
  yPct: number;
  kind: 'tap' | 'hold';
}

interface DragVector {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  startedAt: number;
}

const NETHERLINK_PREFIX = 'netherlink-';

const CODE_TEMPLATES: Array<{ labelZh: string; labelEn: string; side: 'client' | 'server'; code: string }> = [
  {
    labelZh: '服务端世界与玩家列表',
    labelEn: 'Server Level & Players',
    side: 'server',
    code: 'import mod.server.extraServerApi as s\n_result = {"level": s.GetLevelId(), "players": s.GetPlayerList()}',
  },
  {
    labelZh: '客户端顶层 UI 与本地玩家',
    labelEn: 'Client Top UI & Player',
    side: 'client',
    code: 'import mod.client.extraClientApi as c\n_result = {"top_ui": c.GetTopUI(), "player": c.GetLocalPlayerId()}',
  },
  {
    labelZh: '本地玩家脚下坐标',
    labelEn: 'Local Player Position',
    side: 'client',
    code: 'import mod.client.extraClientApi as c\ncomp = c.GetEngineCompFactory().CreatePos(c.GetLocalPlayerId())\n_result = comp.GetFootPos()',
  },
];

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

export default function GameViewportApp() {
  const isZh = document.documentElement.lang.toLowerCase().startsWith('zh');
  const t = i18n[isZh ? 'zh' : 'en'] || i18n.en;

  const [sessions, setSessions] = useState<ManagedRuntimeSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [nlkSnapshot, setNlkSnapshot] = useState<NetherLinkStateSnapshot | null>(null);
  const [framesByDevice, setFramesByDevice] = useState<Record<string, NetherLinkSimulatorFrame>>({});
  const [debugKeybindings, setDebugKeybindings] = useState<Record<string, unknown>>({});
  const [streamEndpoint, setStreamEndpoint] = useState<{ wsUrl: string; token: string } | null>(null);
  const [streamMetricsByDevice, setStreamMetricsByDevice] = useState<Record<string, StreamRenderMetrics>>({});
  const [legacyFallbackByDevice, setLegacyFallbackByDevice] = useState<Record<string, string>>({});
  const [dismissedApkBanner, setDismissedApkBanner] = useState(false);

  // 右侧可选调试抽屉（默认收起，保持和本地电脑运行视口一致的纯净全画面）
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'ui' | 'exec'>('ui');
  const [uiTree, setUiTree] = useState<NlkUiQueryResult | null>(null);
  const [hoveredControl, setHoveredControl] = useState<NlkUiControl | null>(null);
  const [uiSearchText, setUiSearchText] = useState('');
  const [uiShowAll, setUiShowAll] = useState(false);

  const [execSide, setExecSide] = useState<'client' | 'server'>('client');
  const [execCode, setExecCode] = useState(CODE_TEMPLATES[0].code);
  const [execOutput, setExecOutput] = useState('');
  const [execResultMeta, setExecResultMeta] = useState<NlkExecResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [ripples, setRipples] = useState<TouchRipple[]>([]);
  const [dragVec, setDragVec] = useState<DragVector | null>(null);

  const anchorRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const streamCanvasRef = useRef<HTMLCanvasElement>(null);
  const streamPlayerRef = useRef<NetherLinkStreamPlayer | null>(null);
  const rippleSeqRef = useRef(1);
  const lastKeyDispatchAtRef = useRef<Record<string, number>>({});

  const runningSessions = useMemo(
    () => sessions.filter((s) => s.state === 'running'),
    [sessions],
  );

  const activeSession = useMemo(
    () =>
      runningSessions.find((s) => s.id === activeSessionId) ??
      runningSessions[runningSessions.length - 1] ??
      null,
    [runningSessions, activeSessionId],
  );

  const activeNlkDeviceId = useMemo(
    () => extractDeviceId(activeSession?.id),
    [activeSession],
  );

  const isCrossPlatformTab = Boolean(activeNlkDeviceId);
  const activeFrame = activeNlkDeviceId ? framesByDevice[activeNlkDeviceId] ?? null : null;
  const activeStreamMetrics = activeNlkDeviceId ? streamMetricsByDevice[activeNlkDeviceId] ?? null : null;
  const legacyReason = activeNlkDeviceId ? legacyFallbackByDevice[activeNlkDeviceId] ?? '' : '';
  const isLegacyStreamFallback = Boolean(legacyReason);

  const activeNlkDevice = useMemo(() => {
    if (!nlkSnapshot || !activeNlkDeviceId) {
      return undefined;
    }
    return nlkSnapshot.devices.find((d) => d.id === activeNlkDeviceId);
  }, [nlkSnapshot, activeNlkDeviceId]);

  const inWorld = Boolean(
    isCrossPlatformTab &&
      (activeNlkDevice ? activeNlkDevice.online && activeNlkDevice.game?.phase === 'in_world' : activeSession?.state === 'running'),
  );

  const rawRefreshMs =
    activeNlkDeviceId && nlkSnapshot?.deviceRefreshMs?.[activeNlkDeviceId] !== undefined
      ? nlkSnapshot.deviceRefreshMs[activeNlkDeviceId]
      : nlkSnapshot?.autoRefreshMs;
  const autoRefreshMs =
    rawRefreshMs !== undefined && [-1, 500, 1000, 1500].includes(rawRefreshMs) ? rawRefreshMs : -1;
  const lastCaptureElapsedMs = activeFrame?.captureElapsedMs ?? 300;
  const lastFrameAt = activeFrame?.capturedAt ?? 0;

  const desiredStreamFps = useMemo(() => {
    if (autoRefreshMs === 500) {
      return 2;
    }
    if (autoRefreshMs === 1000 || autoRefreshMs === 1500) {
      return 1;
    }
    return activeNlkDevice?.route === 'usb' ? 50 : 35;
  }, [autoRefreshMs, activeNlkDevice?.route]);
  const desiredStreamFpsRef = useRef(desiredStreamFps);
  desiredStreamFpsRef.current = desiredStreamFps;

  const sendMetrics = useCallback(() => {
    const el = anchorRef.current;
    if (!el) {
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width >= 32 && rect.height >= 32) {
      vscode.postMessage({
        type: 'metrics',
        anchorLeft: rect.left,
        anchorTop: rect.top,
        anchorWidth: rect.width,
        anchorHeight: rect.height,
        webviewWidth: window.innerWidth,
        webviewHeight: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      });
    }
  }, []);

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
        case 'netherlinkUiTree':
          setUiTree(msg.data as NlkUiQueryResult);
          break;
        case 'netherlinkExecResult':
          setExecResultMeta(msg.result as NlkExecResult);
          setExecOutput(typeof msg.formatted === 'string' ? msg.formatted : '');
          break;
        case 'netherlinkActionError':
          setActionError(typeof msg.error === 'string' ? msg.error : 'Operation failed');
          break;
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
          streamPlayerRef.current?.requestKeyframe();
          break;
      }
    };

    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, [sendMetrics]);

  // 监听主视口几何变化以对齐本地 PC 内嵌窗口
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

    sendMetrics();
    const t1 = window.setTimeout(sendMetrics, 60);
    const t2 = window.setTimeout(sendMetrics, 200);
    return () => {
      ro.disconnect();
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [sendMetrics, drawerOpen, isCrossPlatformTab]);

  // 建立 H.265 -> H.264 -> MJPEG 自适应实时画面流（仅在旧版 APK 不支持实时流时自动回退下方单帧轮询）
  useEffect(() => {
    if (
      !isCrossPlatformTab ||
      !inWorld ||
      !activeNlkDeviceId ||
      !streamEndpoint ||
      isLegacyStreamFallback
    ) {
      return;
    }
    const canvasEl = streamCanvasRef.current;
    if (!canvasEl) {
      return;
    }

    const devId = activeNlkDeviceId;
    const player = new NetherLinkStreamPlayer(canvasEl, {
      onMetrics: (metrics) => {
        setStreamMetricsByDevice((prev) => ({ ...prev, [devId]: metrics }));
      },
      onLegacyFallbackRequired: (reason) => {
        setLegacyFallbackByDevice((prev) => ({ ...prev, [devId]: reason || 'legacy' }));
        vscode.postMessage({
          type: 'netherlinkStreamStatus',
          deviceId: devId,
          active: false,
          fallbackCapture: true,
        });
      },
    });

    streamPlayerRef.current = player;
    vscode.postMessage({
      type: 'netherlinkStreamStatus',
      deviceId: devId,
      active: true,
    });
    void player.connect({
      wsBaseUrl: streamEndpoint.wsUrl,
      token: streamEndpoint.token,
      deviceId: devId,
      fps: desiredStreamFpsRef.current,
      maxEdge: 960,
    });

    return () => {
      if (streamPlayerRef.current === player) {
        streamPlayerRef.current = null;
      }
      player.dispose();
      vscode.postMessage({
        type: 'netherlinkStreamStatus',
        deviceId: devId,
        active: false,
      });
    };
  }, [isCrossPlatformTab, inWorld, activeNlkDeviceId, streamEndpoint, isLegacyStreamFallback]);

  // 左侧面板切换刷新档位时，动态热更新流帧率而不中断视频流
  useEffect(() => {
    streamPlayerRef.current?.updateTargetFps(desiredStreamFps);
  }, [desiredStreamFps]);

  // 旧版 APK 兼容保底：仅当实时流不可用（isLegacyStreamFallback）时启用单帧轮询
  useEffect(() => {
    if (!isCrossPlatformTab || !inWorld || !isLegacyStreamFallback) {
      return;
    }

    if (autoRefreshMs === -1) {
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
    }

    const timer = window.setInterval(() => {
      vscode.postMessage({
        type: 'netherlinkCapture',
        deviceId: activeNlkDeviceId,
      });
    }, autoRefreshMs);
    return () => window.clearInterval(timer);
  }, [isCrossPlatformTab, inWorld, isLegacyStreamFallback, autoRefreshMs, activeNlkDeviceId, lastFrameAt, lastCaptureElapsedMs]);

  // 跨端测试标签激活时：支持键盘直接控制（WASD 移动、空格跳跃、方向键转视角、E 背包、Esc/Backspace 返回）
  useEffect(() => {
    if (!isCrossPlatformTab || !inWorld) {
      return;
    }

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

        if (crossKey && keyCodeStr === crossKey) {
          e.preventDefault();
          vscode.postMessage({ type: 'netherlinkHotReloadShortcut', deviceId: activeNlkDeviceId, kind: 'crossPlatformSync' });
          return;
        }
        if (pyKey && keyCodeStr === pyKey) {
          e.preventDefault();
          vscode.postMessage({ type: 'netherlinkHotReloadShortcut', deviceId: activeNlkDeviceId, kind: 'scripts' });
          return;
        }
        if (worldKey && keyCodeStr === worldKey) {
          e.preventDefault();
          vscode.postMessage({ type: 'netherlinkHotReloadShortcut', deviceId: activeNlkDeviceId, kind: 'world' });
          return;
        }
        if (addonKey && keyCodeStr === addonKey) {
          e.preventDefault();
          vscode.postMessage({ type: 'netherlinkHotReloadShortcut', deviceId: activeNlkDeviceId, kind: 'addons' });
          return;
        }
      }

      switch (e.code) {
        case 'KeyW':
        case 'KeyA':
        case 'KeyS':
        case 'KeyD': {
          e.preventDefault();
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
      if (isEditableElement(e.target)) {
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
        vscode.postMessage({ type: 'netherlinkKeyRelease', deviceId: activeNlkDeviceId });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [isCrossPlatformTab, inWorld, activeNlkDeviceId, debugKeybindings]);

  const spawnRipple = useCallback((x: number, y: number, kind: 'tap' | 'hold') => {
    const id = rippleSeqRef.current++;
    setRipples((prev) => [...prev.slice(-4), { id, xPct: x * 100, yPct: y * 100, kind }]);
    window.setTimeout(() => {
      setRipples((prev) => prev.filter((item) => item.id !== id));
    }, 620);
  }, []);

  const toNormalizedPoint = (clientX: number, clientY: number): [number, number] | null => {
    const el = canvasRef.current;
    if (!el) {
      return null;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    const x = Math.min(0.999, Math.max(0.001, (clientX - rect.left) / rect.width));
    const y = Math.min(0.999, Math.max(0.001, (clientY - rect.top) / rect.height));
    return [x, y];
  };

  // 自然鼠标触控：轻点=点击(tap)，原地按住≥450ms=长按(hold)，按住拖动=滑动(swipe)
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!inWorld || e.button !== 0) {
      return;
    }
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    if (!pt) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setActionError(null);
    setDragVec({
      startX: pt[0],
      startY: pt[1],
      curX: pt[0],
      curY: pt[1],
      startedAt: Date.now(),
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragVec) {
      return;
    }
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    if (!pt) {
      return;
    }
    setDragVec((prev) => (prev ? { ...prev, curX: pt[0], curY: pt[1] } : null));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragVec) {
      return;
    }
    const pt = toNormalizedPoint(e.clientX, e.clientY) ?? [dragVec.curX, dragVec.curY];
    const dist = Math.hypot(pt[0] - dragVec.startX, pt[1] - dragVec.startY);
    const heldMs = Date.now() - dragVec.startedAt;
    setDragVec(null);

    if (dist >= 0.035) {
      vscode.postMessage({
        type: 'netherlinkSwipe',
        deviceId: activeNlkDeviceId,
        x1: dragVec.startX,
        y1: dragVec.startY,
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

  const queryUi = (overrideText?: string, overrideAll?: boolean) => {
    setActionError(null);
    vscode.postMessage({
      type: 'netherlinkQueryUi',
      deviceId: activeNlkDeviceId,
      text: overrideText !== undefined ? overrideText : uiSearchText,
      all: overrideAll !== undefined ? overrideAll : uiShowAll,
      limit: 80,
    });
  };

  const runExec = () => {
    if (!execCode.trim()) {
      return;
    }
    setActionError(null);
    vscode.postMessage({
      type: 'netherlinkExec',
      deviceId: activeNlkDeviceId,
      side: execSide,
      code: execCode,
    });
  };

  const highlightStyle = useMemo((): React.CSSProperties | null => {
    const canvas = uiTree?.canvas;
    const box = hoveredControl?.box;
    if (!canvas || !box || canvas[0] <= 0 || canvas[1] <= 0) {
      return null;
    }
    return {
      left: `${(box[0] / canvas[0]) * 100}%`,
      top: `${(box[1] / canvas[1]) * 100}%`,
      width: `${(box[2] / canvas[0]) * 100}%`,
      height: `${(box[3] / canvas[1]) * 100}%`,
    };
  }, [hoveredControl, uiTree]);

  return (
    <div className="gv-root">
      {/* 统一多实例标签栏（同时容纳电脑本地运行实例与跨端测试实例） */}
      <div className="gv-bar">
        <div className="gv-tabs" role="tablist">
          {runningSessions.length === 0 ? (
            <div className="gv-idle-label">
              <span className="gv-dot idle" />
              <span>{isZh ? '游戏未在运行' : 'No Running Game'}</span>
            </div>
          ) : (
            runningSessions.map((s) => {
              const isNlk = Boolean(extractDeviceId(s.id));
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
                  <span
                    className={`codicon ${
                      isNlk ? 'codicon-device-mobile' : 'codicon-device-desktop'
                    } gv-tab-platform-icon`}
                  />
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
          {isCrossPlatformTab ? (
            <>
              {!isLegacyStreamFallback && activeStreamMetrics && (
                <span
                  className="gv-codec-pill"
                  title={`${activeStreamMetrics.codec.toUpperCase()}${
                    activeStreamMetrics.encoder ? ` (${activeStreamMetrics.encoder})` : ''
                  }${activeStreamMetrics.fps > 0 ? ` · ${activeStreamMetrics.fps} FPS` : ''}`}
                >
                  {activeStreamMetrics.codec === 'h265'
                    ? 'H.265'
                    : activeStreamMetrics.codec === 'h264'
                      ? 'H.264'
                      : 'MJPEG'}
                </span>
              )}
              <span className="gv-hint">
                {isZh
                  ? '鼠标点击/长按/拖拽触控 · WASD 移动 · 方向键视角 · Space 跳跃 · E 背包 · Esc 返回'
                  : 'Mouse tap/hold/drag · WASD move · Arrows look · Space jump · E bag · Esc back'}
              </span>
              <button
                type="button"
                className={`gv-drawer-toggle${drawerOpen ? ' active' : ''}`}
                title={isZh ? '展开 / 收起跨端 UI 控件树与 Python 控制台' : 'Toggle Mobile UI Tree & Python Console'}
                onClick={() => setDrawerOpen((v) => !v)}
              >
                <span className="codicon codicon-layout-sidebar-right" />
              </button>
            </>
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
              ? '当前手机端 NetherLink 为旧版本，覆盖安装新版手机端 APK 即可启用 H.265 / H.264 实时流画面。'
              : 'Update the mobile NetherLink APK to unlock H.265 / H.264 real-time streaming.'}
          </span>
          <button
            type="button"
            className="gv-banner-action"
            onClick={() => vscode.postMessage({ type: 'netherlinkInstallApk' })}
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
          <button type="button" onClick={() => setActionError(null)}>
            <span className="codicon codicon-close" />
          </button>
        </div>
      )}

      {/* 主视口区 */}
      <div className="gv-body">
        <div
          id="mcdk-viewport-anchor"
          ref={anchorRef}
          className="gv-stage"
          role="region"
          aria-label="MCDK_VIEWPORT_ANCHOR"
        >
          {isCrossPlatformTab ? (
            inWorld && streamEndpoint && !isLegacyStreamFallback ? (
              <div
                ref={canvasRef}
                className="gv-nlk-canvas is-live-stream"
                style={{
                  aspectRatio: `${activeStreamMetrics?.fullWidth || activeStreamMetrics?.width || 16} / ${
                    activeStreamMetrics?.fullHeight || activeStreamMetrics?.height || 9
                  }`,
                }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
              >
                <canvas ref={streamCanvasRef} className="gv-stream-canvas" />

                {(!activeStreamMetrics || activeStreamMetrics.renderedFrames === 0) && (
                  <div className="gv-stream-connecting">
                    <span className="codicon codicon-loading codicon-modifier-spin" />
                    <span>{isZh ? '正在建立实时画面流...' : 'Connecting real-time video stream...'}</span>
                  </div>
                )}

                {highlightStyle && (
                  <div className="gv-ui-highlight" style={highlightStyle}>
                    <span>{hoveredControl?.text || hoveredControl?.path}</span>
                  </div>
                )}

                {dragVec && (
                  <svg className="gv-drag-overlay" viewBox="0 0 1000 1000" preserveAspectRatio="none">
                    <line
                      x1={dragVec.startX * 1000}
                      y1={dragVec.startY * 1000}
                      x2={dragVec.curX * 1000}
                      y2={dragVec.curY * 1000}
                      stroke="#4fc1ff"
                      strokeWidth="6"
                      strokeLinecap="round"
                    />
                    <circle cx={dragVec.curX * 1000} cy={dragVec.curY * 1000} r="14" fill="#4fc1ff" />
                  </svg>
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
                style={{ aspectRatio: `${activeFrame.width} / ${activeFrame.height}` }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
              >
                <img src={activeFrame.imageDataUrl} alt="Cross-Platform Game Screen" draggable={false} />

                {highlightStyle && (
                  <div className="gv-ui-highlight" style={highlightStyle}>
                    <span>{hoveredControl?.text || hoveredControl?.path}</span>
                  </div>
                )}

                {dragVec && (
                  <svg className="gv-drag-overlay" viewBox="0 0 1000 1000" preserveAspectRatio="none">
                    <line
                      x1={dragVec.startX * 1000}
                      y1={dragVec.startY * 1000}
                      x2={dragVec.curX * 1000}
                      y2={dragVec.curY * 1000}
                      stroke="#4fc1ff"
                      strokeWidth="6"
                      strokeLinecap="round"
                    />
                    <circle cx={dragVec.curX * 1000} cy={dragVec.curY * 1000} r="14" fill="#4fc1ff" />
                  </svg>
                )}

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
                    ? '进入世界后将在此直接显示画面，可在左侧“跨端测试”面板调整刷新率或点击“刷新画面”。'
                    : 'Screen frames will appear once in world. Adjust refresh rate in the left Cross-Platform Test panel.'}
                </div>
              </div>
            )
          ) : runningSessions.length === 0 ? (
            <div className="gv-placeholder-card">
              <span className="codicon codicon-vm" />
              <div className="gv-placeholder-title">
                {isZh ? '当前没有正在运行的游戏实例' : 'No Running Game Instance'}
              </div>
              <div className="gv-placeholder-desc">
                {isZh
                  ? '在左侧 MCDK 面板点击“运行游戏”或“跨端测试 → 启动测试”后，画面将自动在此标签页中展示。'
                  : 'Launch a PC game or Cross-Platform Test from the MCDK sidebar to view it here.'}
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

        {/* 可选折叠调试抽屉：手机 UI 控件树 & 双端 Python 执行 */}
        {isCrossPlatformTab && drawerOpen && (
          <aside className="gv-drawer">
            <div className="gv-drawer-tabs">
              <button
                type="button"
                className={drawerTab === 'ui' ? 'active' : ''}
                onClick={() => setDrawerTab('ui')}
              >
                <span className="codicon codicon-inspect" />
                <span>{isZh ? 'UI 控件树' : 'UI Tree'}</span>
              </button>
              <button
                type="button"
                className={drawerTab === 'exec' ? 'active' : ''}
                onClick={() => setDrawerTab('exec')}
              >
                <span className="codicon codicon-code" />
                <span>{isZh ? 'Python 执行' : 'Python'}</span>
              </button>
            </div>

            {drawerTab === 'ui' ? (
              <div className="gv-drawer-pane">
                <div className="gv-ui-search-row">
                  <input
                    type="text"
                    value={uiSearchText}
                    onChange={(e) => setUiSearchText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && inWorld) {
                        queryUi();
                      }
                    }}
                    placeholder={isZh ? '按文字过滤控件...' : 'Filter controls...'}
                  />
                  <button type="button" className="btn-primary" disabled={!inWorld} onClick={() => queryUi()}>
                    <span className="codicon codicon-refresh" />
                  </button>
                </div>

                <div className="gv-ui-filter-bar">
                  <label className="gv-inline-check">
                    <input
                      type="checkbox"
                      checked={uiShowAll}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setUiShowAll(next);
                        if (inWorld) {
                          queryUi(uiSearchText, next);
                        }
                      }}
                    />
                    <span>{isZh ? '包含非交互节点' : 'Include non-interactive'}</span>
                  </label>
                  {uiTree && (
                    <small>
                      {uiTree.controls.length} / {uiTree.count}
                    </small>
                  )}
                </div>

                <div className="gv-ui-list">
                  {!uiTree ? (
                    <div className="gv-pane-empty">
                      {isZh
                        ? '点击右上角刷新枚举当前可见控件，悬停可在画面高亮触控边界。'
                        : 'Click refresh to inspect visible controls and highlight bounds.'}
                    </div>
                  ) : uiTree.controls.length === 0 ? (
                    <div className="gv-pane-empty">
                      {isZh ? '未找到匹配的可见控件' : 'No matching visible controls'}
                    </div>
                  ) : (
                    uiTree.controls.map((ctrl) => (
                      <div
                        key={ctrl.path}
                        className="gv-ui-item"
                        onMouseEnter={() => setHoveredControl(ctrl)}
                        onMouseLeave={() => setHoveredControl((prev) => (prev?.path === ctrl.path ? null : prev))}
                      >
                        <div className="gv-ui-item-head">
                          <span className="gv-ui-type">{ctrl.type}</span>
                          {ctrl.text && <strong className="gv-ui-text">{ctrl.text}</strong>}
                          <button
                            type="button"
                            className="gv-ui-click-btn"
                            disabled={!inWorld}
                            onClick={() =>
                              vscode.postMessage({
                                type: 'netherlinkClickUi',
                                deviceId: activeNlkDeviceId,
                                path: ctrl.path,
                                screen: uiTree.screen,
                                all: uiShowAll,
                              })
                            }
                          >
                            {isZh ? '点击' : 'Click'}
                          </button>
                        </div>
                        <div className="gv-ui-path" title={ctrl.path}>
                          {ctrl.path}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <div className="gv-drawer-pane">
                <div className="gv-segmented">
                  <button
                    type="button"
                    className={execSide === 'client' ? 'active' : ''}
                    onClick={() => setExecSide('client')}
                  >
                    {t.hostBridgeClient}
                  </button>
                  <button
                    type="button"
                    className={execSide === 'server' ? 'active' : ''}
                    onClick={() => setExecSide('server')}
                  >
                    {t.hostBridgeServer}
                  </button>
                </div>

                <div className="gv-template-chips">
                  {CODE_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.labelEn}
                      type="button"
                      className="nl-preset-chip"
                      onClick={() => {
                        setExecSide(tpl.side);
                        setExecCode(tpl.code);
                      }}
                    >
                      {isZh ? tpl.labelZh : tpl.labelEn}
                    </button>
                  ))}
                </div>

                <textarea
                  className="gv-code-editor"
                  value={execCode}
                  onChange={(e) => setExecCode(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && inWorld) {
                      e.preventDefault();
                      runExec();
                    }
                  }}
                  placeholder={isZh ? '输入 Python 2 代码（赋值给 _result 可取回返回值）' : 'Enter Python code...'}
                />

                <div className="gv-exec-actions">
                  <small>Ctrl+Enter</small>
                  <button type="button" className="btn-primary" disabled={!inWorld} onClick={runExec}>
                    <span className="codicon codicon-play" />
                    <span>{t.hostBridgeExecute}</span>
                  </button>
                </div>

                <div className="gv-exec-output">
                  <div className="gv-exec-output-head">
                    <span>
                      {t.hostBridgeResult}
                      {execResultMeta?.duration_ms !== undefined ? ` (${execResultMeta.duration_ms} ms)` : ''}
                    </span>
                    {execOutput && (
                      <button type="button" className="btn-icon" onClick={() => setExecOutput('')}>
                        <span className="codicon codicon-clear-all" />
                      </button>
                    )}
                  </div>
                  <pre className={execResultMeta?.exception ? 'has-error' : ''}>
                    {execOutput || t.hostBridgeNoResult}
                  </pre>
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
