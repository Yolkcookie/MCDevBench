import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { InlineLogLine, ManagedRuntimeSession, RuntimeSessionPlatform } from '../types';
import { vscode } from '../vscode';
import { EmulatorMobileIcon, TranslatorMobileIcon } from './PlatformIcons';

interface Props {
  t: I18nText;
  sessions: ManagedRuntimeSession[];
  initialLogsSnapshot?: { seq: number; logs: Record<string, InlineLogLine[]> } | null;
  activeSessionId: string | null;
  autoExpandSignal: number;
  hideSystemLogs: boolean;
  logFilterEnabled: boolean;
  onToggleHideSystemLogs: (next: boolean) => void;
  onToggleLogFilter: (next: boolean) => void;
  onSelectSession: (sessionId: string) => void;
}

const HEIGHT_STORAGE_KEY = 'mcdev.inlineLogCustomHeight.v2';
const MIN_HEIGHT = 160;
const MAX_HEIGHT = 2000;
const VIEWPORT_BOTTOM_GAP = 16;

function trimFrontendLogBuffer(lines: InlineLogLine[], maxLines = 5000): InlineLogLine[] {
  if (lines.length <= maxLines) {
    return lines;
  }
  let excess = lines.length - maxLines;
  const kept: InlineLogLine[] = [];
  for (const line of lines) {
    if (excess > 0 && line.filtered) {
      excess -= 1;
      continue;
    }
    kept.push(line);
  }
  return kept.length > maxLines ? kept.slice(kept.length - maxLines) : kept;
}

function resolveSessionPlatform(session: ManagedRuntimeSession): RuntimeSessionPlatform {
  if (
    session.platform === 'apk_translator' ||
    session.platform === 'emulator' ||
    session.platform === 'phone' ||
    session.platform === 'remote_pc' ||
    session.platform === 'pc'
  ) {
    return session.platform;
  }
  return session.id.startsWith('netherlink-') ? 'phone' : 'pc';
}

function getPlatformIconClass(platform: RuntimeSessionPlatform): string {
  if (platform === 'emulator' || platform === 'apk_translator') {
    return 'codicon-vm';
  }
  if (platform === 'phone') {
    return 'codicon-device-mobile';
  }
  return 'codicon-device-desktop';
}

function readInitialCustomHeight(): number | null {
  try {
    const raw = window.localStorage.getItem(HEIGHT_STORAGE_KEY);
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= MIN_HEIGHT && parsed <= MAX_HEIGHT) {
        return parsed;
      }
    }
  } catch {
    // 忽略存储读取限制
  }
  return null;
}

const InlineLogPanelComponent: React.FC<Props> = ({
  t,
  sessions,
  initialLogsSnapshot = null,
  activeSessionId,
  autoExpandSignal,
  hideSystemLogs,
  logFilterEnabled,
  onToggleHideSystemLogs,
  onToggleLogFilter,
  onSelectSession,
}) => {
  const [expanded, setExpanded] = usePersistedBoolean('section.inlineRuntimeLogs', false);
  const [customHeight, setCustomHeight] = useState<number | null>(readInitialCustomHeight);
  const [searchQuery, setSearchQuery] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(false);
  // 自动滚动到底部默认始终开启，无日志或新启动时保持常亮
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [copied, setCopied] = useState(false);
  const [autoFillHeight, setAutoFillHeight] = useState<number | null>(null);
  const [logVersion, setLogVersion] = useState(0);

  const logsStoreRef = useRef<Record<string, InlineLogLine[]>>({});
  const rafFlushRef = useRef<number | null>(null);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  const boxRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const lastSignalRef = useRef(0);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const scheduleLogRender = useCallback(() => {
    if (!expandedRef.current) {
      return;
    }
    if (rafFlushRef.current !== null) {
      return;
    }
    rafFlushRef.current = window.requestAnimationFrame(() => {
      rafFlushRef.current = null;
      setLogVersion((v) => v + 1);
    });
  }, []);

  useEffect(() => {
    if (initialLogsSnapshot?.logs) {
      logsStoreRef.current = { ...initialLogsSnapshot.logs };
      scheduleLogRender();
    }
  }, [initialLogsSnapshot, scheduleLogRender]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? sessions[sessions.length - 1] ?? null,
    [sessions, activeSessionId],
  );
  const activeSessionIdRef = useRef<string | null>(activeSession?.id ?? null);
  activeSessionIdRef.current = activeSession?.id ?? null;

  // 独立在运行日志组件内部消费高频日志消息，彻底隔离顶层配置面板重渲染
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg.type !== 'string') {
        return;
      }
      if (msg.type === 'runtimeSessions') {
        if (msg.initialLogs && typeof msg.initialLogs === 'object') {
          logsStoreRef.current = { ...(msg.initialLogs as Record<string, InlineLogLine[]>) };
          scheduleLogRender();
        }
        return;
      }
      if (msg.type === 'runtimeLogAppend') {
        const sid = msg.sessionId;
        const appended: InlineLogLine[] = Array.isArray(msg.lines) ? msg.lines : [];
        if (typeof sid === 'string' && appended.length > 0) {
          const existing = logsStoreRef.current[sid] ?? [];
          let novel = appended;
          if (existing.length > 0) {
            const lastSeq = existing[existing.length - 1].seq;
            if (appended[0].seq <= lastSeq) {
              const seen = new Set(existing.map((l) => l.seq));
              novel = appended.filter((l) => !seen.has(l.seq));
            }
          }
          if (novel.length > 0) {
            logsStoreRef.current[sid] = trimFrontendLogBuffer(existing.concat(novel), 5000);
            if (sid === activeSessionIdRef.current) {
              scheduleLogRender();
            }
          }
        }
        return;
      }
      if (msg.type === 'runtimeSessionRebound') {
        const oldSid = msg.oldSessionId;
        const newSid = msg.newSessionId;
        if (typeof oldSid === 'string' && typeof newSid === 'string' && oldSid !== newSid) {
          const oldLogs = logsStoreRef.current[oldSid];
          if (oldLogs && oldLogs.length > 0) {
            const curNewLogs = logsStoreRef.current[newSid] ?? [];
            const seen = new Set(oldLogs.map((l) => l.seq));
            const merged = oldLogs.concat(curNewLogs.filter((l) => !seen.has(l.seq)));
            logsStoreRef.current[newSid] = trimFrontendLogBuffer(merged, 5000);
            delete logsStoreRef.current[oldSid];
            scheduleLogRender();
          }
        }
        return;
      }
      if (msg.type === 'runtimeLogCleared') {
        const sid = msg.sessionId;
        if (typeof sid === 'string') {
          delete logsStoreRef.current[sid];
          if (sid === activeSessionIdRef.current) {
            scheduleLogRender();
          }
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (rafFlushRef.current !== null) {
        window.cancelAnimationFrame(rafFlushRef.current);
        rafFlushRef.current = null;
      }
    };
  }, [scheduleLogRender]);

  // 展开面板或切换会话时立即同步最新缓存日志
  useEffect(() => {
    if (expanded) {
      setLogVersion((v) => v + 1);
    }
  }, [expanded, activeSession?.id]);

  const recomputeAutoFillHeight = useCallback(() => {
    const boxEl = boxRef.current;
    const vpEl = viewportRef.current;
    if (!boxEl || !vpEl) {
      return;
    }
    const boxRect = boxEl.getBoundingClientRect();
    if (boxRect.height === 0 && boxRect.width === 0) {
      return;
    }
    const docTop = boxRect.top + window.scrollY;
    const extraChrome = Math.max(11, boxEl.offsetHeight - vpEl.offsetHeight);
    const nextHeight = Math.max(
      MIN_HEIGHT,
      Math.floor(window.innerHeight - docTop - VIEWPORT_BOTTOM_GAP - extraChrome),
    );
    setAutoFillHeight((prev) => (prev === nextHeight ? prev : nextHeight));
  }, []);

  useLayoutEffect(() => {
    if (!expanded || customHeight !== null) {
      return;
    }
    recomputeAutoFillHeight();
    const rafId = window.requestAnimationFrame(recomputeAutoFillHeight);
    window.addEventListener('resize', recomputeAutoFillHeight);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver === 'function' && tabsRef.current) {
      ro = new ResizeObserver(() => {
        recomputeAutoFillHeight();
      });
      ro.observe(tabsRef.current);
    }
    return () => {
      ro?.disconnect();
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', recomputeAutoFillHeight);
    };
  }, [expanded, customHeight, sessions.length, recomputeAutoFillHeight]);

  useEffect(() => {
    if (autoExpandSignal > lastSignalRef.current) {
      lastSignalRef.current = autoExpandSignal;
      setExpanded(true);
    }
  }, [autoExpandSignal, setExpanded]);

  const activePlatform: RuntimeSessionPlatform = activeSession
    ? resolveSessionPlatform(activeSession)
    : 'pc';
  const isRunningSession = activeSession?.state === 'running';
  const isCurrentDocked = Boolean(isRunningSession && activeSession?.docked);

  const rawLines = useMemo(() => {
    void logVersion;
    if (!expanded || !activeSession) {
      return [];
    }
    return logsStoreRef.current[activeSession.id] ?? [];
  }, [expanded, activeSession, logVersion]);

  const filteredLines = useMemo(() => {
    if (!expanded || rawLines.length === 0) {
      return rawLines;
    }
    const needle = searchQuery.trim().toLowerCase();
    if (!needle && !errorsOnly && !hideSystemLogs && !logFilterEnabled) {
      return rawLines;
    }
    return rawLines.filter((line) => {
      if (logFilterEnabled && line.filtered) {
        return false;
      }
      if (errorsOnly && line.level !== 'error') {
        return false;
      }
      if (hideSystemLogs && line.level === 'system') {
        return false;
      }
      if (needle && !line.text.toLowerCase().includes(needle)) {
        return false;
      }
      return true;
    });
  }, [expanded, rawLines, searchQuery, errorsOnly, hideSystemLogs, logFilterEnabled]);

  useEffect(() => {
    if (!expanded || !autoScroll) {
      return;
    }
    const el = viewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [filteredLines, expanded, autoScroll]);

  const handleScroll = () => {
    if (filteredLines.length === 0) {
      return;
    }
    const el = viewportRef.current;
    if (!el || el.scrollHeight <= el.clientHeight + 6) {
      return;
    }
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    if (atBottom !== autoScroll) {
      setAutoScroll(atBottom);
    }
  };

  const handleCopy = async () => {
    const content = filteredLines.map((l) => `[${l.time}] ${l.text}`).join('\n');
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // 忽略剪贴板权限异常
    }
  };

  const handleClear = () => {
    if (!activeSession) {
      return;
    }
    if (filteredLines.length > 0 && !autoScroll) {
      setAutoScroll(true);
    }
    vscode.postMessage({
      type: 'clearRuntimeLogs',
      sessionId: activeSession.id,
      removeIfExited: activeSession.state === 'exited',
    });
  };

  const handleResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startY = e.clientY;
    const startH = viewportRef.current?.getBoundingClientRect().height ?? 420;

    const onMove = (moveEvt: PointerEvent) => {
      const next = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, startH + (moveEvt.clientY - startY)));
      setCustomHeight(next);
      try {
        window.localStorage.setItem(HEIGHT_STORAGE_KEY, String(Math.round(next)));
      } catch {
        // ignore
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      if (resizeCleanupRef.current === onUp) {
        resizeCleanupRef.current = null;
      }
    };

    resizeCleanupRef.current = onUp;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  };

  const handleResetFillHeight = () => {
    setCustomHeight(null);
    try {
      window.localStorage.removeItem(HEIGHT_STORAGE_KEY);
    } catch {
      // ignore
    }
  };

  const popOutTooltip =
    activePlatform === 'apk_translator'
      ? t.runtimeLogsPopOutTranslatorViewport
      : activePlatform === 'emulator'
        ? t.runtimeLogsPopOutEmulatorViewport
        : activePlatform === 'phone'
          ? t.runtimeLogsPopOutPhoneViewport
          : t.runtimeLogsPopOutViewport;

  return (
    <div className={`section inline-log-section ${expanded ? '' : 'collapsed'}`}>
      <div
        className="section-header"
        onClick={() => setExpanded(!expanded)}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded(!expanded);
          }
        }}
      >
        <span className="section-title">
          <span className="codicon codicon-output"></span>
          <span>{t.runtimeLogsTitle}</span>
        </span>
        <span className="codicon codicon-chevron-right section-chevron"></span>
      </div>

      <div className="collapsible-content">
        {sessions.length > 0 && (
          <div ref={tabsRef} className="inline-log-session-tabs" role="tablist">
            {sessions.map((s) => {
              const sPlatform = resolveSessionPlatform(s);
              return (
                <div
                  key={s.id}
                  role="tab"
                  tabIndex={0}
                  aria-selected={activeSession?.id === s.id}
                  className={`inline-log-session-tab ${activeSession?.id === s.id ? 'active' : ''}`}
                  onClick={() => onSelectSession(s.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectSession(s.id);
                    }
                  }}
                >
                  {sPlatform === 'apk_translator' ? (
                    <TranslatorMobileIcon
                      className={`inline-log-platform-icon ${
                        s.state === 'running' ? 'running' : 'exited'
                      }`}
                    />
                  ) : sPlatform === 'emulator' ? (
                    <EmulatorMobileIcon
                      className={`inline-log-platform-icon ${
                        s.state === 'running' ? 'running' : 'exited'
                      }`}
                    />
                  ) : (
                    <span
                      className={`codicon ${getPlatformIconClass(sPlatform)} inline-log-platform-icon ${
                        s.state === 'running' ? 'running' : 'exited'
                      }`}
                    />
                  )}
                  <span className="inline-log-tab-label">{s.label}</span>
                  <button
                    type="button"
                    className="inline-log-tab-close"
                    title={s.state === 'running' ? t.runtimeLogsCloseTab : t.runtimeLogsRemoveExitedTab}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (s.state === 'running') {
                        vscode.postMessage({
                          type: 'stopRuntimeSession',
                          sessionId: s.id,
                        });
                      } else {
                        vscode.postMessage({
                          type: 'clearRuntimeLogs',
                          sessionId: s.id,
                          removeIfExited: true,
                        });
                      }
                    }}
                  >
                    <span
                      className={`codicon ${s.state === 'running' ? 'codicon-close' : 'codicon-trash'}`}
                    ></span>
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className="inline-log-toolbar">
          <div className="inline-log-search">
            <span className="codicon codicon-search"></span>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t.runtimeLogsSearchPlaceholder}
            />
            {searchQuery && (
              <button
                type="button"
                className="inline-log-search-clear"
                onClick={() => setSearchQuery('')}
                aria-label="Clear filter"
              >
                <span className="codicon codicon-close"></span>
              </button>
            )}
          </div>

          <div className="inline-log-actions">
            <button
              type="button"
              className={`btn-icon inline-log-tool-btn ${autoScroll ? 'is-active' : ''}`}
              onClick={() => {
                const next = !autoScroll;
                setAutoScroll(next);
                if (next && viewportRef.current) {
                  viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
                }
              }}
              title={autoScroll ? t.runtimeLogsAutoScrollEnabled : t.runtimeLogsAutoScrollDisabled}
              aria-pressed={autoScroll}
            >
              {autoScroll ? (
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M6.2 2H9.8V6.6H12.7L8 11.5L3.3 6.6H6.2V2Z"
                    fill="currentColor"
                  />
                  <rect x="3" y="13" width="10" height="1.6" rx="0.7" fill="currentColor" />
                </svg>
              ) : (
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M6.35 2.35H9.65V6.75H12.3L8 11.2L3.7 6.75H6.35V2.35Z"
                    stroke="currentColor"
                    strokeWidth="1.15"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M3.3 13.75H12.7"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                  />
                </svg>
              )}
            </button>

            <button
              type="button"
              className={`btn-icon inline-log-tool-btn ${hideSystemLogs ? 'is-active' : ''}`}
              onClick={() => onToggleHideSystemLogs(!hideSystemLogs)}
              title={hideSystemLogs ? t.runtimeLogsHideSystem : t.runtimeLogsShowSystem}
              aria-pressed={hideSystemLogs}
            >
              {hideSystemLogs ? (
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    fillRule="evenodd"
                    clipRule="evenodd"
                    d="M4.5 2.5H12.9A1.6 1.6 0 0 1 14.5 4.1V12.5L4.5 2.5ZM8.3 4.7H12.5V5.9H8.3V4.7ZM10.5 7.0H12.5V8.2H10.5V7.0ZM1.5 3.5L11.5 13.5H3.1A1.6 1.6 0 0 1 1.5 11.9V3.5ZM3.5 6.9L6.3 9.2L3.5 11.5L2.7 10.6L4.4 9.2L2.7 7.8L3.5 6.9Z"
                    fill="currentColor"
                  />
                  <path
                    d="M2.1 2.1L13.9 13.9"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                </svg>
              ) : (
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <rect
                    x="1.5"
                    y="2.5"
                    width="13"
                    height="11"
                    rx="1.6"
                    stroke="currentColor"
                    strokeWidth="1.25"
                  />
                  <path
                    d="M4.1 6.4L6.3 8.1L4.1 9.8M7.9 6.5H11.9M7.9 9.6H11.9"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </button>

            <button
              type="button"
              className={`btn-icon inline-log-tool-btn ${logFilterEnabled ? 'is-active' : ''}`}
              onClick={() => onToggleLogFilter(!logFilterEnabled)}
              title={logFilterEnabled ? t.runtimeLogsFilterEnabled : t.runtimeLogsFilterDisabled}
            >
              <span className={`codicon ${logFilterEnabled ? 'codicon-filter-filled' : 'codicon-filter'}`}></span>
            </button>

            <button
              type="button"
              className={`btn-icon inline-log-tool-btn ${errorsOnly ? 'is-active' : ''}`}
              onClick={() => setErrorsOnly((v) => !v)}
              title={errorsOnly ? t.runtimeLogsErrorsOnlyEnabled : t.runtimeLogsErrorsOnly}
              aria-pressed={errorsOnly}
            >
              {errorsOnly ? (
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    fillRule="evenodd"
                    clipRule="evenodd"
                    d="M8 1.4A6.6 6.6 0 1 1 8 14.6A6.6 6.6 0 1 1 8 1.4ZM8 7.04L9.85 5.19L10.81 6.15L8.96 8L10.81 9.85L9.85 10.81L8 8.96L6.15 10.81L5.19 9.85L7.04 8L5.19 6.15L6.15 5.19L8 7.04Z"
                    fill="currentColor"
                  />
                </svg>
              ) : (
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <circle
                    cx="8"
                    cy="8"
                    r="6.25"
                    stroke="currentColor"
                    strokeWidth="1.25"
                  />
                  <path
                    d="M5.75 5.75L10.25 10.25M10.25 5.75L5.75 10.25"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeLinecap="round"
                  />
                </svg>
              )}
            </button>

            <button
              type="button"
              className="btn-icon inline-log-tool-btn"
              onClick={handleCopy}
              title={copied ? t.runtimeLogsCopied : t.runtimeLogsCopy}
              disabled={filteredLines.length === 0}
            >
              <span className={`codicon ${copied ? 'codicon-check' : 'codicon-copy'}`}></span>
            </button>

            <button
              type="button"
              className="btn-icon inline-log-tool-btn"
              onClick={handleClear}
              title={t.runtimeLogsClear}
              disabled={!activeSession}
            >
              <span className="codicon codicon-clear-all"></span>
            </button>

            {isCurrentDocked ? (
              <button
                type="button"
                className="btn-icon inline-log-tool-btn is-blue"
                onClick={() => {
                  if (activeSession) {
                    vscode.postMessage({
                      type: 'popOutGameSession',
                      sessionId: activeSession.id,
                    });
                  }
                }}
                title={popOutTooltip}
              >
                <span className="codicon codicon-link-external"></span>
              </button>
            ) : (
              <button
                type="button"
                className="btn-icon inline-log-tool-btn is-blue"
                disabled={!isRunningSession}
                onClick={() => {
                  if (activeSession && isRunningSession) {
                    vscode.postMessage({
                      type: 'dockGameSession',
                      sessionId: activeSession.id,
                    });
                  }
                }}
                title={t.runtimeLogsOpenViewport}
              >
                <span className="codicon codicon-window"></span>
              </button>
            )}

            <button
              type="button"
              className="btn-icon inline-log-tool-btn is-blue"
              disabled={!activeSession || !isRunningSession}
              onClick={() => {
                if (activeSession) {
                  vscode.postMessage({
                    type: 'manualHotReload',
                    kind: 'world',
                    sessionId: activeSession.id,
                  });
                }
              }}
              title={t.runtimeLogsReloadWorld}
            >
              <span className="codicon codicon-sign-in"></span>
            </button>
          </div>
        </div>

        <div ref={boxRef} className="inline-log-box">
          <div
            ref={viewportRef}
            className={`inline-log-viewport ${customHeight === null ? 'is-fill' : ''}`}
            style={
              customHeight !== null
                ? { height: `${customHeight}px` }
                : autoFillHeight !== null
                  ? { height: `${autoFillHeight}px` }
                  : undefined
            }
            onScroll={handleScroll}
          >
            {filteredLines.length === 0 ? (
              <div className="inline-log-empty">
                {rawLines.length > 0
                  ? searchQuery.trim()
                    ? t.runtimeLogsFilteredBySearch.replace('{count}', String(rawLines.length))
                    : errorsOnly
                      ? t.runtimeLogsFilteredByErrorsOnly.replace('{count}', String(rawLines.length))
                      : (hideSystemLogs || logFilterEnabled)
                        ? t.runtimeLogsHiddenSystemHint.replace('{count}', String(rawLines.length))
                        : t.runtimeLogsEmpty
                  : t.runtimeLogsEmpty}
              </div>
            ) : (
              filteredLines.map((line) => (
                <div key={line.seq} className={`inline-log-line level-${line.level}`}>
                  <span className="inline-log-time">{line.time}</span>
                  <span className="inline-log-text">{line.text}</span>
                </div>
              ))
            )}
          </div>
          <div
            className="inline-log-resizer"
            onPointerDown={handleResizeStart}
            onDoubleClick={handleResetFillHeight}
            title={t.runtimeLogsResizeHint}
          >
            <span className="inline-log-resizer-grip" />
          </div>
        </div>
      </div>
    </div>
  );
};

export const InlineLogPanel = memo(InlineLogPanelComponent);
