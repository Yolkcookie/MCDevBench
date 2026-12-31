import { useState, useEffect, useCallback, useRef } from 'react';
import { vscode } from './vscode';
import { i18n } from './i18n';
import {
  DeviceManagementRevealRequest,
  InlineLogLine,
  ModDir,
  McdevData,
  McdevDebugKeybindings,
  McdevGameRules,
  ManagedRuntimeSession,
  McpDeploySnapshot,
  NetherLinkStateSnapshot,
  PcDevpackUpdateUiState,
} from './types';
import { ModDirectories } from './components/ModDirectories';
import { LauncherSettings } from './components/LauncherSettings';
import { MobileDevicePicker } from './components/MobileDevicePicker';
import { WorldSettings, isValidCrossPlatformWorldId, sanitizeWorldFolderName } from './components/WorldSettings';
import { GameRules } from './components/GameRules';
import { GameOptions } from './components/GameOptions';
import { SkinOptions } from './components/SkinOptions';
import { InlineLogPanel } from './components/InlineLogPanel';
import { pruneDefaultConfig } from './utils/pruneConfig';
import './App.css';

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) {
        sorted[key] = canonicalizeValue(child);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalizeConfig(config: McdevData): string {
  return JSON.stringify(canonicalizeValue(config));
}

interface SavedBaselineSnapshot {
  rawData: McdevData;
  skinPreviewUri: string | null;
  wsName: string;
}

const DEFAULT_DEBUG_KEYBINDINGS: McdevDebugKeybindings = {
  reload_key: '82',
  reload_world_key: '',
  reload_addon_key: '',
  reload_shaders_key: '',
  reload_cross_platform_key: '',
  reload_key_global: false,
};

function normalizeUiDebugKeybindings(raw: unknown): McdevDebugKeybindings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_DEBUG_KEYBINDINGS };
  }
  const obj = raw as Record<string, unknown>;
  const normKey = (val: unknown, fallback: string): string => {
    if (val === undefined || val === null) return fallback;
    if (typeof val === 'number' && Number.isFinite(val)) {
      const code = Math.trunc(val);
      return code > 0 ? String(code) : '';
    }
    if (typeof val === 'string') return val.trim();
    return fallback;
  };
  return {
    reload_key: normKey(obj.reload_key, '82'),
    reload_world_key: normKey(obj.reload_world_key, ''),
    reload_addon_key: normKey(obj.reload_addon_key, ''),
    reload_shaders_key: normKey(obj.reload_shaders_key, ''),
    reload_cross_platform_key: normKey(obj.reload_cross_platform_key, ''),
    reload_key_global: typeof obj.reload_key_global === 'boolean' ? obj.reload_key_global : false,
  };
}

function App() {
  const [lang, setLang] = useState<string>('en');
  const t = i18n[lang] || i18n.en;
  const [data, setData] = useState<McdevData>({});
  const [debugKeybindings, setDebugKeybindings] = useState<McdevDebugKeybindings>(() => ({
    ...DEFAULT_DEBUG_KEYBINDINGS,
  }));
  const [modDirs, setModDirs] = useState<ModDir[]>([{ path: './', hot_reload: true, enabled: true }]);
  const [hasChanges, setHasChanges] = useState(false);
  const [activeKeyListener, setActiveKeyListener] = useState<string | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [hasWorkspace, setHasWorkspace] = useState(true);
  const [workspaceName, setWorkspaceName] = useState('');
  const [skinPreviewUrl, setSkinPreviewUrl] = useState<string | null>(null);
  const [gameExecutableDiscoverySupported, setGameExecutableDiscoverySupported] = useState(false);
  const [gameExecutableDiscoveryLoaded, setGameExecutableDiscoveryLoaded] = useState(false);
  const [gameExecutablePaths, setGameExecutablePaths] = useState<string[]>([]);
  const [runningGameCount, setRunningGameCount] = useState<number>(0);
  const [runtimeSessions, setRuntimeSessions] = useState<ManagedRuntimeSession[]>([]);
  const [initialLogsSnapshot, setInitialLogsSnapshot] = useState<{
    seq: number;
    logs: Record<string, InlineLogLine[]>;
  } | null>(null);
  const [activeLogSessionId, setActiveLogSessionId] = useState<string | null>(null);
  const [logAutoExpandSignal, setLogAutoExpandSignal] = useState(0);
  const [hideSystemLogs, setHideSystemLogs] = useState<boolean>(true);
  const [logFilterEnabled, setLogFilterEnabled] = useState<boolean>(true);
  const [netherLinkSnapshot, setNetherLinkSnapshot] = useState<NetherLinkStateSnapshot | null>(null);
  const [mcpDeploySnapshot, setMcpDeploySnapshot] = useState<McpDeploySnapshot | null>(null);
  const [pcDevpackUpdate, setPcDevpackUpdate] = useState<PcDevpackUpdateUiState | null>(null);
  const [revealRequest, setRevealRequest] = useState<DeviceManagementRevealRequest | null>(null);
  const savedBaselineRef = useRef<SavedBaselineSnapshot>({
    rawData: {},
    skinPreviewUri: null,
    wsName: '',
  });
  const pendingSaveRef = useRef<SavedBaselineSnapshot | null>(null);

  // Handle messages from extension
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const msg = event.data;
      switch (msg.type) {
        case 'init': {
          if (msg.language) {
            setLang(msg.language.startsWith('zh') ? 'zh' : 'en');
          }
          const parsedData = JSON.parse(msg.content || '{}');
          if (typeof msg.gameExecutableDiscoverySupported === 'boolean') {
            const discoverySupported = msg.gameExecutableDiscoverySupported;
            setGameExecutableDiscoverySupported(discoverySupported);
            if (!discoverySupported) {
              setGameExecutableDiscoveryLoaded(false);
              setGameExecutablePaths([]);
            }
          }

          const exists = msg.configExists === true;
          if (typeof msg.hideSystemLogs === 'boolean') {
            setHideSystemLogs(msg.hideSystemLogs);
          }
          if (typeof msg.logFilterEnabled === 'boolean') {
            setLogFilterEnabled(msg.logFilterEnabled);
          }
          if (msg.debugKeybindings && typeof msg.debugKeybindings === 'object') {
            setDebugKeybindings(normalizeUiDebugKeybindings(msg.debugKeybindings));
          }
          const wsName = typeof msg.workspaceName === 'string' ? msg.workspaceName : '';
          setHasWorkspace(msg.hasWorkspace !== false);
          setWorkspaceName(wsName);
          setConfigLoaded(true);

          const baselineData = exists
            ? pruneDefaultConfig(parsedData, sanitizeWorldFolderName(wsName))
            : {};
          savedBaselineRef.current = {
            rawData: baselineData,
            skinPreviewUri: exists ? (msg.skinPreviewUri || null) : null,
            wsName,
          };
          pendingSaveRef.current = null;

          if (exists) {
            loadData(parsedData, msg.skinPreviewUri, wsName);
          } else {
            setData({});
            setModDirs([{ path: './', hot_reload: true, enabled: true }]);
            setSkinPreviewUrl(null);
          }

          setHasChanges(false);
          break;
        }
        case 'saved':
          if (pendingSaveRef.current) {
            savedBaselineRef.current = pendingSaveRef.current;
            pendingSaveRef.current = null;
          }
          setHasChanges(false);
          break;
        case 'folderSelected':
          handleFolderSelected(msg.index, msg.path);
          break;
        case 'skinSelected':
          setData(prev => ({
            ...prev,
            skin_info: {
              slim: prev.skin_info?.slim ?? false,
              skin: msg.path,
            },
          }));
          setSkinPreviewUrl(msg.previewUri || null);
          setHasChanges(true);
          break;
        case 'skinPreview':
          setSkinPreviewUrl(msg.previewUri || null);
          break;
        case 'gameExecutableSelected':
          setData(prev => ({
            ...prev,
            game_executable_path: msg.path,
          }));
          setHasChanges(true);
          break;
        case 'gameExecutablePaths':
          setGameExecutablePaths(Array.isArray(msg.paths)
            ? msg.paths.filter((value: unknown): value is string => typeof value === 'string')
            : []);
          setGameExecutableDiscoveryLoaded(true);
          break;
        case 'runningGameCount':
          setRunningGameCount(
            typeof msg.count === 'number' && msg.count > 0 ? Math.floor(msg.count) : 0,
          );
          break;
        case 'runtimeSessions': {
          const nextSessions: ManagedRuntimeSession[] = Array.isArray(msg.sessions)
            ? msg.sessions
            : [];
          setRuntimeSessions(nextSessions);
          if (msg.initialLogs && typeof msg.initialLogs === 'object') {
            setInitialLogsSnapshot((prev) => ({
              seq: (prev?.seq ?? 0) + 1,
              logs: msg.initialLogs as Record<string, InlineLogLine[]>,
            }));
          }
          if (typeof msg.selectSessionId === 'string') {
            setActiveLogSessionId(msg.selectSessionId);
          } else {
            setActiveLogSessionId((prev) => {
              if (prev && nextSessions.some((s) => s.id === prev)) {
                return prev;
              }
              const running = nextSessions.filter((s) => s.state === 'running');
              return (running[running.length - 1] ?? nextSessions[nextSessions.length - 1])?.id ?? null;
            });
          }
          if (msg.autoExpand) {
            setLogAutoExpandSignal((n) => n + 1);
          }
          break;
        }
        case 'hideSystemLogsChanged': {
          if (typeof msg.hideSystemLogs === 'boolean') {
            setHideSystemLogs(msg.hideSystemLogs);
          }
          break;
        }
        case 'logFilterEnabledChanged': {
          if (typeof msg.logFilterEnabled === 'boolean') {
            setLogFilterEnabled(msg.logFilterEnabled);
          }
          break;
        }
        case 'debugKeybindingsChanged': {
          if (msg.debugKeybindings && typeof msg.debugKeybindings === 'object') {
            setDebugKeybindings(normalizeUiDebugKeybindings(msg.debugKeybindings));
          }
          break;
        }
        case 'selectRuntimeSessionFromViewport': {
          if (typeof msg.sessionId === 'string') {
            setActiveLogSessionId(msg.sessionId);
          }
          break;
        }
        case 'netherlinkState': {
          if (msg.snapshot) {
            setNetherLinkSnapshot(msg.snapshot as NetherLinkStateSnapshot);
          }
          break;
        }
        case 'mcpDeployState': {
          if (msg.snapshot) {
            setMcpDeploySnapshot(msg.snapshot as McpDeploySnapshot);
          }
          break;
        }
        case 'pcDevpackUpdateState': {
          if (msg.state && typeof msg.state === 'object') {
            setPcDevpackUpdate(msg.state as PcDevpackUpdateUiState);
          }
          break;
        }
        case 'revealDeviceManagement': {
          const mode =
            msg.mode === 'translator' || msg.mode === 'emulator' || msg.mode === 'pair'
              ? msg.mode
              : 'devices';
          setRevealRequest((prev) => ({
            seq: (prev?.seq ?? 0) + 1,
            mode,
          }));
          break;
        }
      }
    };

    window.addEventListener('message', handleMessage);
    vscode.postMessage({ type: 'ready' });

    return () => window.removeEventListener('message', handleMessage);
  }, []);

  const loadData = (newData: McdevData, skinPreviewUri?: string, wsName = '') => {
    const defaultWorld = sanitizeWorldFolderName(wsName);
    const normalized: McdevData = { ...newData };
    if (normalized.world_name === defaultWorld) {
      delete normalized.world_name;
    }
    if (normalized.world_folder_name === defaultWorld) {
      delete normalized.world_folder_name;
    }
    setData(normalized);
    const dirs = parseModDirs(newData.included_mod_dirs);
    setModDirs(dirs);
    setSkinPreviewUrl(skinPreviewUri || null);
  };

  const parseModDirs = (dirs?: (string | ModDir)[]): ModDir[] => {
    if (!dirs || !Array.isArray(dirs)) return [{ path: './', hot_reload: true, enabled: true }];
    return dirs.map(item => {
      if (typeof item === 'string') return { path: item, hot_reload: true, enabled: true };
      if (item && typeof item === 'object') return { path: item.path || './', hot_reload: item.hot_reload !== false, enabled: item.enabled !== false };
      return { path: './', hot_reload: true, enabled: true };
    });
  };

  const collectData = useCallback((): McdevData => {
    const allDefault = modDirs.every(d => d.hot_reload && d.enabled);
    const includedModDirs = allDefault
      ? modDirs.map(d => d.path)
      : modDirs.map(d => {
          const obj: any = { path: d.path };
          if (!d.hot_reload) obj.hot_reload = false;
          if (!d.enabled) obj.enabled = false;
          return Object.keys(obj).length === 1 ? d.path : obj;
        });

    const fallbackWorldName = sanitizeWorldFolderName(workspaceName);
    const rawWorldName = (data.world_name ?? data.world_folder_name ?? '').trim();
    const existingFolder = typeof data.world_folder_name === 'string' ? data.world_folder_name.trim() : '';
    const resolvedFolder = rawWorldName
      ? (isValidCrossPlatformWorldId(existingFolder) ? existingFolder : sanitizeWorldFolderName(rawWorldName, fallbackWorldName))
      : '';

    return pruneDefaultConfig(
      {
        ...data,
        included_mod_dirs: includedModDirs,
        world_name: rawWorldName,
        world_folder_name: resolvedFolder,
      },
      fallbackWorldName,
    );
  }, [data, modDirs, workspaceName]);

  const markInitialized = useCallback((_componentId: string) => {
    // 保留空回调以兼容子组件接口
  }, []);

  const handleSave = useCallback(() => {
    const saveData = collectData();
    setActiveKeyListener(null);
    if (canonicalizeConfig(saveData) === canonicalizeConfig(savedBaselineRef.current.rawData)) {
      const baseline = savedBaselineRef.current;
      loadData(baseline.rawData, baseline.skinPreviewUri ?? undefined, baseline.wsName);
      setHasChanges(false);
      return;
    }
    pendingSaveRef.current = {
      rawData: saveData,
      skinPreviewUri: skinPreviewUrl,
      wsName: workspaceName,
    };
    vscode.postMessage({ type: 'save', content: JSON.stringify(saveData, null, 4) });
  }, [collectData, skinPreviewUrl, workspaceName]);

  const handleCancel = useCallback(() => {
    setActiveKeyListener(null);
    pendingSaveRef.current = null;
    const baseline = savedBaselineRef.current;
    loadData(baseline.rawData, baseline.skinPreviewUri ?? undefined, baseline.wsName);
    setHasChanges(false);
    vscode.postMessage({ type: 'reloadConfig' });
  }, []);

  const handleFolderSelected = (index: number, path: string) => {
    if (index === -1) {
      setModDirs(prev => [...prev, { path, hot_reload: true, enabled: true }]);
    } else if (index >= 0) {
      setModDirs(prev => {
        if (index < prev.length) {
          const newDirs = [...prev];
          newDirs[index].path = path;
          return newDirs;
        }
        return prev;
      });
    }
    setHasChanges(true);
  };

  const handleKeyCapture = useCallback((key: string, keyCode: string) => {
    setDebugKeybindings(prev => ({
      ...prev,
      [key]: keyCode,
    }));
    setActiveKeyListener(null);
    vscode.postMessage({ type: 'setDebugKeybinding', field: key, value: keyCode });
  }, []);

  // Global keyboard shortcuts & click-outside cancel for keybinding recorder
  useEffect(() => {
    const handlePointerDownOutside = (e: PointerEvent) => {
      if (!activeKeyListener) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (!target || !target.closest('.keybind-display')) {
        setActiveKeyListener(null);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (activeKeyListener) {
        e.preventDefault();
        if (e.keyCode === 27) { // ESC
          setActiveKeyListener(null);
          return;
        }
        handleKeyCapture(activeKeyListener, String(e.keyCode));
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (hasChanges) {
          handleSave();
        }
        return;
      }

      const target = e.target as HTMLElement | null;
      const isEditingInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'BUTTON' ||
          target.getAttribute('role') === 'slider' ||
          target.getAttribute('role') === 'listbox' ||
          target.isContentEditable);
      if (!isEditingInput && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
        const codeStr = String(e.keyCode);
        const dbg = debugKeybindings;
        if (dbg?.reload_cross_platform_key && codeStr === dbg.reload_cross_platform_key) {
          e.preventDefault();
          vscode.postMessage({ type: 'manualHotReload', kind: 'crossPlatformSync' });
        } else if (dbg?.reload_key && codeStr === dbg.reload_key) {
          e.preventDefault();
          vscode.postMessage({ type: 'manualHotReload', kind: 'scripts' });
        } else if (dbg?.reload_world_key && codeStr === dbg.reload_world_key) {
          e.preventDefault();
          vscode.postMessage({ type: 'manualHotReload', kind: 'world' });
        } else if (dbg?.reload_addon_key && codeStr === dbg.reload_addon_key) {
          e.preventDefault();
          vscode.postMessage({ type: 'manualHotReload', kind: 'addons' });
        } else if (dbg?.reload_shaders_key && codeStr === dbg.reload_shaders_key) {
          e.preventDefault();
          vscode.postMessage({ type: 'manualHotReload', kind: 'shaders' });
        }
      }
    };

    document.addEventListener('pointerdown', handlePointerDownOutside, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDownOutside, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [activeKeyListener, hasChanges, handleSave, handleKeyCapture, debugKeybindings]);

  const getKeyName = (code?: string): string => {
    if (!code) return '';
    const num = parseInt(code, 10);
    if (Number.isNaN(num)) return code;
    const map: Record<number, string> = {
      8: 'Backspace', 9: 'Tab', 13: 'Enter', 16: 'Shift', 17: 'Ctrl', 18: 'Alt', 19: 'Pause',
      20: 'CapsLock', 27: 'Esc', 32: 'Space', 33: 'PageUp', 34: 'PageDown', 35: 'End', 36: 'Home',
      37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down', 45: 'Insert', 46: 'Del',
      96: 'Num0', 97: 'Num1', 98: 'Num2', 99: 'Num3', 100: 'Num4',
      101: 'Num5', 102: 'Num6', 103: 'Num7', 104: 'Num8', 105: 'Num9',
      106: 'Num*', 107: 'Num+', 109: 'Num-', 110: 'Num.', 111: 'Num/',
      112: 'F1', 113: 'F2', 114: 'F3', 115: 'F4', 116: 'F5', 117: 'F6',
      118: 'F7', 119: 'F8', 120: 'F9', 121: 'F10', 122: 'F11', 123: 'F12',
      186: ';', 187: '=', 188: ',', 189: '-', 190: '.', 191: '/', 192: '`',
      219: '[', 220: '\\', 221: ']', 222: "'",
    };
    if (map[num]) return map[num];
    if (num >= 65 && num <= 90) return String.fromCharCode(num);
    if (num >= 48 && num <= 57) return String.fromCharCode(num);
    return 'Key' + num;
  };

  const handleDataChange = useCallback((field: string, value: any) => {
    setData(prev => ({ ...prev, [field]: value }));
    setHasChanges(true);
  }, []);

  const handleWorldNameChange = useCallback((name: string) => {
    const fallback = sanitizeWorldFolderName(workspaceName);
    const folderName = name.trim() ? sanitizeWorldFolderName(name, fallback) : '';
    setData(prev => ({
      ...prev,
      world_name: name,
      world_folder_name: folderName,
    }));
    setHasChanges(true);
  }, [workspaceName]);

  const handleGameRuleChange = useCallback((field: keyof McdevGameRules, value: boolean | number) => {
    setData(prev => ({
      ...prev,
      game_rules: {
        ...prev.game_rules,
        [field]: value,
      },
    }));
    setHasChanges(true);
  }, []);

  const handleWindowStyleChange = useCallback((field: string, value: any) => {
    setData(prev => ({
      ...prev,
      window_style: {
        ...prev.window_style,
        [field]: value,
      },
    }));
    setHasChanges(true);
  }, []);

  const handleSkinInfoChange = useCallback((field: string, value: any) => {
    setData(prev => ({
      ...prev,
      skin_info: {
        slim: prev.skin_info?.slim ?? false,
        skin: prev.skin_info?.skin ?? '',
        [field]: value,
      },
    }));
    if (field === 'skin') {
      const text = (value || '').trim();
      if (!text) {
        setSkinPreviewUrl(null);
      } else {
        vscode.postMessage({ type: 'updateSkinPreview', path: value });
      }
    }
    setHasChanges(true);
  }, []);

  const handleExperimentChange = useCallback((field: string, checked: boolean) => {
    setData(prev => ({
      ...prev,
      experiment_options: {
        ...prev.experiment_options,
        [field]: checked,
      },
    }));
    setHasChanges(true);
  }, []);

  const handleDebugOptionChange = useCallback((field: string, value: any) => {
    setDebugKeybindings(prev => ({
      ...prev,
      [field]: value,
    }));
    vscode.postMessage({ type: 'setDebugKeybinding', field, value });
  }, []);

  const handleMcpServerConfigChange = useCallback((field: string, value: any) => {
    setData(prev => ({
      ...prev,
      mcp_server_config: {
        ...prev.mcp_server_config,
        [field]: value,
      },
    }));
    setHasChanges(true);
  }, []);

  const dispatchLaunchWithPendingSave = useCallback((messageType: 'runGame' | 'runCrossPlatform' | 'launchGameDebugger' | 'startDebug') => {
    if (hasChanges) {
      const saveData = collectData();
      pendingSaveRef.current = {
        rawData: saveData,
        skinPreviewUri: skinPreviewUrl,
        wsName: workspaceName,
      };
      vscode.postMessage({
        type: messageType,
        pendingContent: JSON.stringify(saveData, null, 4),
      });
      return;
    }
    vscode.postMessage({ type: messageType });
  }, [hasChanges, collectData, skinPreviewUrl, workspaceName]);

  if (!configLoaded) {
    return <div className="container" />;
  }

  if (!hasWorkspace) {
    return (
      <div className="container empty-config-container">
        <div className="empty-config-card">
          <div className="empty-config-icon">
            <span className="codicon codicon-folder-opened"></span>
          </div>
          <div className="empty-config-title">{t.noWorkspaceTitle}</div>
          <div className="empty-config-desc">{t.noWorkspaceDesc}</div>
        </div>
      </div>
    );
  }

  const runningCrossPlatformCount = runtimeSessions.filter(
    (s) => s.state === 'running' && s.id.startsWith('netherlink-'),
  ).length;
  const isLaunchingCrossPlatform = netherLinkSnapshot?.busyAction === 'launch';

  const handleRunPcGame = () => {
    dispatchLaunchWithPendingSave('runGame');
  };

  const handleRunCrossPlatform = () => {
    dispatchLaunchWithPendingSave('runCrossPlatform');
  };

  const handleJumpToAddDevice = () => {
    setRevealRequest((prev) => ({
      seq: (prev?.seq ?? 0) + 1,
      mode: 'pair',
    }));
  };

  const handleClickPcUpdateNewBadge = () => {
    setPcDevpackUpdate((prev) =>
      prev
        ? {
            ...prev,
            showNewBadge: false,
            showMessageBanner: true,
          }
        : prev,
    );
    vscode.postMessage({ type: 'pcDevpackUpdateAction', action: 'clickNewBadge' });
  };

  const handleDismissPcUpdateBanner = () => {
    setPcDevpackUpdate((prev) =>
      prev
        ? {
            ...prev,
            showNewBadge: false,
            showMessageBanner: false,
          }
        : prev,
    );
    vscode.postMessage({ type: 'pcDevpackUpdateAction', action: 'dismissBanner' });
  };

  return (
    <div className={`container${hasChanges ? ' has-floating-save' : ''}`}>
      {/* Toolbar: 第一行 [启动路径下拉框 + 运行游戏 (PC)] · 第二行 [设备选择下拉框 + 运行游戏 (PE)] */}
      <div className="toolbar">
        <div className="toolbar-launch-row">
          <LauncherSettings
            t={t}
            gameExecutablePath={data.game_executable_path || ''}
            onGameExecutablePathChange={(nextPath) => {
              setData((prev) => ({
                ...prev,
                game_executable_path: nextPath || undefined,
              }));
              setHasChanges(true);
            }}
            discoverySupported={gameExecutableDiscoverySupported}
            discoveryLoaded={gameExecutableDiscoveryLoaded}
            discoveredPaths={gameExecutablePaths}
            showUpdateNewBadge={Boolean(pcDevpackUpdate?.hasUpdate && pcDevpackUpdate.showNewBadge)}
            updateNewBadgeTooltip={
              pcDevpackUpdate?.latestVersion
                ? `${t.pcUpdateNewBadgeTooltip} (${pcDevpackUpdate.latestVersion})`
                : t.pcUpdateNewBadgeTooltip
            }
            onUpdateNewBadgeClick={handleClickPcUpdateNewBadge}
            isCheckingUpdate={Boolean(pcDevpackUpdate?.checking)}
            onCheckUpdate={() =>
              vscode.postMessage({ type: 'pcDevpackUpdateAction', action: 'checkNow' })
            }
            embedded
            hideLabel
          />

          <button
            type="button"
            className="btn-primary btn-run"
            onClick={handleRunPcGame}
            title={t.runGameTooltip}
          >
            <span className="btn-run-main">
              <span className="codicon codicon-device-desktop"></span>
              <span>{t.runGame}</span>
            </span>
            {runningGameCount > 0 && (
              <span
                className="btn-run-count"
                title={`${t.runningGamesCountTooltip}: ${runningGameCount}`}
              >
                {runningGameCount}
              </span>
            )}
          </button>
        </div>

        <div className="toolbar-launch-row">
          <MobileDevicePicker
            t={t}
            snapshot={netherLinkSnapshot}
            onSelectDevice={(deviceId) =>
              vscode.postMessage({ type: 'netherlinkAction', action: 'selectDevice', deviceId })
            }
            onAddDevice={handleJumpToAddDevice}
            onStopTranslator={() =>
              vscode.postMessage({ type: 'translatorAction', action: 'disconnect' })
            }
            onChangeTranslatorJit={(jitMode) =>
              vscode.postMessage({ type: 'translatorAction', action: 'setJitMode', jitMode })
            }
            onStopEmulator={() =>
              vscode.postMessage({ type: 'emulatorAction', action: 'stop' })
            }
          />

          <button
            type="button"
            className="btn-primary btn-run btn-run-mobile"
            disabled={Boolean(netherLinkSnapshot?.busyAction)}
            onClick={handleRunCrossPlatform}
            title={t.runCrossPlatformTooltip}
          >
            <span className="btn-run-main">
              <span
                className={`codicon ${
                  isLaunchingCrossPlatform ? 'codicon-loading codicon-modifier-spin' : 'codicon-device-mobile'
                }`}
              ></span>
              <span>{t.runCrossPlatform}</span>
            </span>
            {runningCrossPlatformCount > 0 && (
              <span className="btn-run-count">{runningCrossPlatformCount}</span>
            )}
          </button>
        </div>

        {pcDevpackUpdate?.hasUpdate &&
          pcDevpackUpdate.showMessageBanner &&
          Boolean(pcDevpackUpdate.latestVersion) && (
            <div
              className="nl-feedback-line is-success is-dismissible pc-update-banner"
              role="status"
            >
              <span className="nl-feedback-text">
                {t.pcUpdateBannerMessage.replace('{latest}', pcDevpackUpdate.latestVersion || '')}
              </span>
              <button
                type="button"
                className="nl-feedback-close"
                title={t.pcUpdateDismissTooltip}
                aria-label={t.pcUpdateDismissTooltip}
                onClick={handleDismissPcUpdateBanner}
              >
                <span className="codicon codicon-close" aria-hidden="true" />
              </button>
            </div>
          )}
      </div>

      {/* 0. 插件内建运行日志面板（替代 VS Code 终端） */}
      <InlineLogPanel
        t={t}
        sessions={runtimeSessions}
        initialLogsSnapshot={initialLogsSnapshot}
        activeSessionId={activeLogSessionId}
        autoExpandSignal={logAutoExpandSignal}
        hideSystemLogs={hideSystemLogs}
        logFilterEnabled={logFilterEnabled}
        onToggleHideSystemLogs={(next) => {
          setHideSystemLogs(next);
          vscode.postMessage({ type: 'setHideSystemLogs', hide: next });
        }}
        onToggleLogFilter={(next) => {
          setLogFilterEnabled(next);
          vscode.postMessage({ type: 'setLogFilterEnabled', enabled: next });
        }}
        onSelectSession={(sid) => {
          setActiveLogSessionId(sid);
          vscode.postMessage({ type: 'selectRuntimeSession', sessionId: sid });
        }}
      />

      {/* 1. 模组目录 */}
      <ModDirectories
        t={t}
        modDirs={modDirs}
        setModDirs={setModDirs}
        setHasChanges={setHasChanges}
      />

      {/* 2. 世界设置 */}
      <WorldSettings
        t={t}
        data={data}
        workspaceName={workspaceName}
        onDataChange={handleDataChange}
        onWorldNameChange={handleWorldNameChange}
        markInitialized={markInitialized}
      />

      {/* 3. 世界规则（含实验性选项） */}
      <GameRules
        t={t}
        data={data}
        onDataChange={handleDataChange}
        onGameRuleChange={handleGameRuleChange}
        onExperimentChange={handleExperimentChange}
        markInitialized={markInitialized}
      />

      {/* 4. 玩家设置 */}
      <SkinOptions
        t={t}
        userName={data.user_name || ''}
        onUserNameChange={(name) => handleDataChange('user_name', name)}
        skinInfo={data.skin_info}
        previewUrl={skinPreviewUrl}
        onSkinInfoChange={handleSkinInfoChange}
        markInitialized={markInitialized}
      />

      {/* 5. 开发调试（含游戏与代码调试、跨端测试、热重载与按键绑定、MCP 服务器、窗口样式） */}
      <GameOptions
        t={t}
        data={data}
        debugOptions={debugKeybindings}
        modDirs={modDirs}
        netherLinkSnapshot={netherLinkSnapshot}
        mcpDeploySnapshot={mcpDeploySnapshot}
        revealRequest={revealRequest}
        crossPlatformAutoSync={netherLinkSnapshot?.autoSyncOnSave ?? true}
        onCrossPlatformAutoSyncChange={(enabled) =>
          vscode.postMessage({ type: 'netherlinkAction', action: 'setAutoSync', enabled })
        }
        onDataChange={handleDataChange}
        onWindowStyleChange={handleWindowStyleChange}
        onMcpServerConfigChange={handleMcpServerConfigChange}
        activeKeyListener={activeKeyListener}
        setActiveKeyListener={setActiveKeyListener}
        onDebugOptionChange={handleDebugOptionChange}
        onLaunchGameDebugger={() => dispatchLaunchWithPendingSave('launchGameDebugger')}
        onStartBreakpointDebug={() => dispatchLaunchWithPendingSave('startDebug')}
        getKeyName={getKeyName}
        markInitialized={markInitialized}
      />

      {/* Floating Cancel & Save Buttons */}
      {hasChanges && (
        <div className="floating-save-container">
          <div className="floating-save-actions">
            <button type="button" className="btn-secondary" onClick={handleCancel}>
              {t.cancelChanges}
            </button>
            <button type="button" className="btn-primary" onClick={handleSave}>
              <span className="codicon codicon-save"></span>
              {t.saveChanges}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
