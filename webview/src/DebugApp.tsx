import { ReactNode, useEffect, useState } from 'react';
import { CodeExecutionTool } from './components/debugger/CodeExecutionTool';
import { DebugFunctionsTool } from './components/debugger/DebugFunctionsTool';
import { SessionPicker } from './components/debugger/SessionPicker';
import { UiDebuggerTool } from './components/debugger/UiDebuggerTool';
import { PythonProfilerTool } from './components/debugger/PythonProfilerTool';
import { PythonMemoryProfilerTool } from './components/debugger/PythonMemoryProfilerTool';
import { NativeProfilerTool } from './components/debugger/NativeProfilerTool';
import { PerfLimiterTool } from './components/debugger/PerfLimiterTool';
import { I18nText, i18n } from './i18n';
import { HostBridgeSessionSummary, HostBridgeSnapshot } from './types';
import { vscode } from './vscode';
import './DebugApp.css';

interface DebugToolContext {
  session?: HostBridgeSessionSummary;
  isActive: boolean;
  t: I18nText;
}

interface DebugToolDefinition {
  id: string;
  icon: string;
  label(t: I18nText): string;
  render(context: DebugToolContext): ReactNode;
}

const DEBUG_TOOLS: DebugToolDefinition[] = [
  {
    id: 'code-execution',
    icon: 'codicon-code',
    label: t => t.hostBridgeCodeTab,
    render: ({ session, t }) => <CodeExecutionTool session={session} t={t} />,
  },
  {
    id: 'debug-functions',
    icon: 'codicon-symbol-function',
    label: t => t.debugFunctionsTab,
    render: ({ session, t }) => <DebugFunctionsTool session={session} t={t} />,
  },
  {
    id: 'ui-debugger',
    icon: 'codicon-inspect',
    label: t => t.uiDebuggerTab,
    render: ({ session, isActive, t }) => <UiDebuggerTool session={session} isActive={isActive} t={t} />,
  },
  {
    id: 'python-profiler',
    icon: 'codicon-pulse',
    label: t => t.pythonProfilerTab,
    render: ({ session, t }) => <PythonProfilerTool session={session} t={t} />,
  },
  {
    id: 'python-memory',
    icon: 'codicon-database',
    label: t => t.pythonMemoryTab,
    render: ({ session, t }) => <PythonMemoryProfilerTool session={session} t={t} />,
  },
  {
    id: 'native-profiler',
    icon: 'codicon-dashboard',
    label: t => t.nativeProfilerTab,
    render: ({ session, isActive, t }) => <NativeProfilerTool session={session} isActive={isActive} t={t} />,
  },
  {
    id: 'perf-limiter',
    icon: 'codicon-flame',
    label: t => t.perfLimiterTab,
    render: ({ isActive, t }) => <PerfLimiterTool isActive={isActive} t={t} />,
  },
];

const EMPTY_SNAPSHOT: HostBridgeSnapshot = { status: 'idle', sessions: [] };

function DebugApp() {
  const language = document.documentElement.lang.startsWith('zh') ? 'zh' : 'en';
  const t = i18n[language] || i18n.en;
  const [snapshot, setSnapshot] = useState<HostBridgeSnapshot>(EMPTY_SNAPSHOT);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [activeToolId, setActiveToolId] = useState(DEBUG_TOOLS[0].id);
  const [visitedToolIds, setVisitedToolIds] = useState<Record<string, true>>({
    [DEBUG_TOOLS[0].id]: true,
  });
  const [panelVisible, setPanelVisible] = useState(true);

  const selectTool = (toolId: string) => {
    setActiveToolId(toolId);
    setVisitedToolIds(prev => (prev[toolId] ? prev : { ...prev, [toolId]: true }));
  };

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.data?.type === 'hostBridgeState' && event.data.snapshot) {
        setSnapshot(event.data.snapshot as HostBridgeSnapshot);
      } else if (event.data?.type === 'selectDebugTool' && typeof event.data.toolId === 'string') {
        if (DEBUG_TOOLS.some(tool => tool.id === event.data.toolId)) {
          selectTool(event.data.toolId);
        }
      } else if (event.data?.type === 'debuggerPanelVisibility' && typeof event.data.visible === 'boolean') {
        setPanelVisible(event.data.visible);
      }
    };
    window.addEventListener('message', handleMessage);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  useEffect(() => {
    setSelectedSessionId(previous => {
      if (snapshot.sessions.some(session => session.id === previous)) {
        return previous;
      }
      return snapshot.sessions.find(session => session.connected)?.id
        ?? snapshot.sessions[0]?.id
        ?? '';
    });
  }, [snapshot.sessions]);

  const selectedSession = snapshot.sessions.find(session => session.id === selectedSessionId);
  const activeTool = DEBUG_TOOLS.find(tool => tool.id === activeToolId) ?? DEBUG_TOOLS[0];
  const status = getStatus(selectedSession, snapshot, t);

  return (
    <main className="debug-workbench">
      <header className="debug-workbench-header">
        <div className="debug-workbench-title">
          <span className="codicon codicon-debug-console" />
          <h1>{t.hostBridgeTitle}</h1>
        </div>
        <div className="debug-session-controls">
          <SessionPicker
            sessions={snapshot.sessions}
            selectedId={selectedSessionId}
            onSelect={setSelectedSessionId}
            t={t}
          />
          <div className={`host-bridge-status ${status.tone}`} aria-live="polite">
            <span className="host-bridge-status-dot" />
            <span>{status.label}</span>
          </div>
          <button
            type="button"
            className="btn-icon host-bridge-icon-button"
            onClick={() => vscode.postMessage({ type: 'hostBridgeRefresh' })}
            title={t.hostBridgeRefresh}
            aria-label={t.hostBridgeRefresh}
          >
            <span className="codicon codicon-refresh" />
          </button>
        </div>
      </header>

      <div className="debug-workbench-body">
        <nav className="debug-tool-nav" aria-label={t.hostBridgeTitle}>
          {DEBUG_TOOLS.map(tool => (
            <button
              type="button"
              key={tool.id}
              className={tool.id === activeTool.id ? 'active' : ''}
              aria-current={tool.id === activeTool.id ? 'page' : undefined}
              onClick={() => selectTool(tool.id)}
              title={tool.label(t)}
            >
              <span className={`codicon ${tool.icon}`} />
              <span>{tool.label(t)}</span>
            </button>
          ))}
        </nav>
        <section className="debug-tool-page" aria-label={activeTool.label(t)}>
          {DEBUG_TOOLS.map(tool => {
            if (!visitedToolIds[tool.id]) {
              return null;
            }
            const isToolVisible = tool.id === activeTool.id;
            return (
              <div
                key={tool.id}
                className={`debug-tool-page-content debug-tool-page-content--${tool.id}`}
                hidden={!isToolVisible}
                style={isToolVisible ? undefined : { display: 'none' }}
              >
                {tool.render({ session: selectedSession, isActive: isToolVisible && panelVisible, t })}
              </div>
            );
          })}
        </section>
      </div>
    </main>
  );
}

function getStatus(
  session: HostBridgeSessionSummary | undefined,
  snapshot: HostBridgeSnapshot,
  t: I18nText
): { label: string; tone: 'neutral' | 'warning' | 'success' | 'error' } {
  if (!session) {
    if (snapshot.status === 'error') {
      return { label: snapshot.error || t.hostBridgeError, tone: 'error' };
    }
    return snapshot.status === 'listening'
      ? { label: t.hostBridgeWaiting, tone: 'neutral' }
      : { label: t.hostBridgeIdle, tone: 'neutral' };
  }
  if (session.state === 'starting') {
    return { label: t.hostBridgeStarting, tone: 'warning' };
  }
  switch (session.state) {
    case 'process_started':
      return session.connected
        ? { label: t.hostBridgeProcessStarted, tone: 'warning' }
        : { label: t.hostBridgeDisconnected, tone: 'error' };
    case 'game_ready':
      return session.connected
        ? { label: t.hostBridgeReady, tone: 'success' }
        : { label: t.hostBridgeDisconnected, tone: 'error' };
    case 'game_unavailable':
      return { label: t.hostBridgeUnavailable, tone: 'warning' };
    case 'exiting':
      return { label: t.hostBridgeExiting, tone: 'warning' };
    case 'exited':
      return { label: t.hostBridgeExited, tone: 'neutral' };
  }
}

export default DebugApp;
