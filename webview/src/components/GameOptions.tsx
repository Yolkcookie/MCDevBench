import { memo, useEffect, useRef, type FC } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { vscode } from '../vscode';
import {
  DeviceManagementRevealRequest,
  McdevData,
  McdevDebugKeybindings,
  McpDeploySnapshot,
  ModDir,
  NetherLinkStateSnapshot,
} from '../types';
import { McpServerConfig } from './McpServerConfig';
import { WindowStyle } from './WindowStyle';
import { NumberSelect } from './NumberSelect';
import { CodeReviewBlock } from './CodeReviewBlock';
import { NetherLinkSection } from './NetherLinkSection';

interface DebugOptions {
  reload_key?: string;
  reload_world_key?: string;
  reload_addon_key?: string;
  reload_shaders_key?: string;
  reload_cross_platform_key?: string;
  reload_key_global?: boolean;
}

type ManualHotReloadKind = 'scripts' | 'world' | 'addons' | 'shaders' | 'crossPlatformSync';

interface Props {
  t: I18nText;
  data: McdevData;
  debugOptions?: McdevDebugKeybindings;
  modDirs: ModDir[];
  netherLinkSnapshot: NetherLinkStateSnapshot | null;
  mcpDeploySnapshot?: McpDeploySnapshot | null;
  revealRequest?: DeviceManagementRevealRequest | null;
  crossPlatformAutoSync: boolean;
  onCrossPlatformAutoSyncChange: (enabled: boolean) => void;
  onDataChange: (field: string, value: any) => void;
  onWindowStyleChange: (field: string, value: any) => void;
  onMcpServerConfigChange: (field: string, value: any) => void;
  activeKeyListener: string | null;
  setActiveKeyListener: (key: string | null) => void;
  onDebugOptionChange: (field: string, value: any) => void;
  onLaunchGameDebugger?: () => void;
  onStartBreakpointDebug?: () => void;
  getKeyName: (code?: string) => string;
  markInitialized?: (componentId: string) => void;
}

const DEFAULT_VALUES: Partial<McdevData> = {
  log_protocol: 0,
  include_debug_mod: true,
  auto_hot_reload_mods: true,
  auto_hot_reload_ui: true,
  auto_hot_reload_shaders: true,
  auto_hot_reload_materials: true,
  auto_hot_reload_particles: true,
};

const GameOptionsComponent: FC<Props> = ({
  t,
  data,
  debugOptions: globalDebugOptions,
  modDirs,
  netherLinkSnapshot,
  mcpDeploySnapshot = null,
  revealRequest = null,
  crossPlatformAutoSync,
  onCrossPlatformAutoSyncChange,
  onDataChange,
  onWindowStyleChange,
  onMcpServerConfigChange,
  activeKeyListener,
  setActiveKeyListener,
  onDebugOptionChange,
  onLaunchGameDebugger,
  onStartBreakpointDebug,
  getKeyName,
  markInitialized,
}) => {
  const [expanded, setExpanded] = usePersistedBoolean('section.devDebug', false);
  const [gameDebuggerOpen, setGameDebuggerOpen] = usePersistedBoolean('cluster.gameDebugger', false);
  const [hotReloadOpen, setHotReloadOpen] = usePersistedBoolean('cluster.hotReload', false);
  const lastRevealSeqRef = useRef(0);

  useEffect(() => {
    if (revealRequest && revealRequest.seq > lastRevealSeqRef.current) {
      lastRevealSeqRef.current = revealRequest.seq;
      setExpanded(true);
    }
  }, [revealRequest, setExpanded]);

  const enabledHotReloadCount = [
    data.auto_hot_reload_mods ?? DEFAULT_VALUES.auto_hot_reload_mods,
    data.auto_hot_reload_ui ?? DEFAULT_VALUES.auto_hot_reload_ui,
    data.auto_hot_reload_shaders ?? DEFAULT_VALUES.auto_hot_reload_shaders,
    data.auto_hot_reload_materials ?? DEFAULT_VALUES.auto_hot_reload_materials,
    data.auto_hot_reload_particles ?? DEFAULT_VALUES.auto_hot_reload_particles,
    crossPlatformAutoSync,
  ].filter(Boolean).length;

  const debugOptions = globalDebugOptions ?? data.debug_options;
  const boundKeyCount = [
    debugOptions?.reload_key,
    debugOptions?.reload_world_key,
    debugOptions?.reload_addon_key,
    debugOptions?.reload_shaders_key,
    debugOptions?.reload_cross_platform_key,
  ].filter((v) => typeof v === 'string' && v.trim() !== '').length;

  const logProtocol = data.log_protocol === 1 ? 1 : 0;

  const renderKeybindDisplay = (
    key: keyof DebugOptions,
    label: string,
    manualKind: ManualHotReloadKind,
  ) => {
    const keyValue = debugOptions?.[key] as string | undefined;
    const isListening = activeKeyListener === key;

    return (
      <div className="control-group" key={key}>
        <label>{label}</label>
        <div className="keybind-row">
          <div
            className={`keybind-display ${isListening ? 'listening' : ''}`}
            onClick={() => setActiveKeyListener(isListening ? null : key)}
          >
            {isListening ? (
              <span className="keybind-listening-text">{t.pressAnyKey}</span>
            ) : keyValue ? (
              <>
                <span className="keybind-value-group">
                  <span className="keybind-name">{getKeyName(keyValue)}</span>
                </span>
                <span
                  className="codicon codicon-close clear-btn"
                  title={t.clear}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDebugOptionChange(key, '');
                  }}
                ></span>
              </>
            ) : (
              <span className="keybind-empty">{t.clickToSet}</span>
            )}
          </div>

          <button
            type="button"
            className="btn-secondary keybind-manual-btn"
            title={`${t.manualHotReloadTooltip}: ${label}`}
            onClick={() => vscode.postMessage({ type: 'manualHotReload', kind: manualKind })}
          >
            <span className="codicon codicon-sync"></span>
            <span>{t.manualHotReloadBtn}</span>
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className={`section ${expanded ? '' : 'collapsed'}`}>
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
          <span className="codicon codicon-debug-alt"></span>
          {t.devAndDebugOptions}
        </span>
        <span className="codicon codicon-chevron-right section-chevron"></span>
      </div>

      <div className="collapsible-content">
      <details
        className="settings-cluster"
        open={gameDebuggerOpen}
        onToggle={(e) => setGameDebuggerOpen(e.currentTarget.open)}
      >
        <summary>
          <span className="settings-cluster-leading">
            <span className="settings-cluster-icon">
              <span className="codicon codicon-debug-console"></span>
            </span>
            <span className="settings-cluster-copy">
              <strong>{t.hostBridgeTitle}</strong>
              <small>{t.gameDebuggerSubtitle}</small>
            </span>
          </span>
          <span className="settings-cluster-expand">
            <span className="codicon codicon-chevron-right"></span>
          </span>
        </summary>

        <div className="settings-cluster-content settings-cluster-stack">
          <div className="control-group">
            <label htmlFor="log_protocol">{t.logProtocol}</label>
            <NumberSelect
              id="log_protocol"
              value={logProtocol}
              options={[
                {
                  value: 0,
                  label: t.logProtocolDefault,
                  title: t.logProtocolDefaultTooltip,
                },
                {
                  value: 1,
                  label: t.logProtocolSaf,
                  title: t.logProtocolSafTooltip,
                },
              ]}
              onChange={(val) => onDataChange('log_protocol', val as 0 | 1)}
            />
          </div>

          <div className="cluster-action-group">
            <button
              type="button"
              className="btn-secondary cluster-action-btn"
              onClick={() => (onLaunchGameDebugger ? onLaunchGameDebugger() : vscode.postMessage({ type: 'launchGameDebugger' }))}
              title={t.launchGameDebuggerTooltip}
            >
              <span className="codicon codicon-debug-console"></span>
              <span>{t.launchGameDebugger}</span>
            </button>

            <button
              type="button"
              className="btn-secondary cluster-action-btn"
              onClick={() => (onStartBreakpointDebug ? onStartBreakpointDebug() : vscode.postMessage({ type: 'startDebug' }))}
              title={t.startDebugTooltip}
            >
              <span className="codicon codicon-debug-alt"></span>
              <span>{t.startBreakpointDebug}</span>
            </button>

            <CodeReviewBlock t={t} modDirs={modDirs} />
          </div>
        </div>
      </details>

      <NetherLinkSection t={t} snapshot={netherLinkSnapshot} revealRequest={revealRequest} />

      <details
        className="settings-cluster"
        open={hotReloadOpen}
        onToggle={(e) => setHotReloadOpen(e.currentTarget.open)}
      >
        <summary>
          <span className="settings-cluster-leading">
            <span className="settings-cluster-icon">
              <span className="codicon codicon-sync"></span>
            </span>
            <span className="settings-cluster-copy">
              <strong>{t.hotReloadAndKeybindings}</strong>
              <small>
                {enabledHotReloadCount} / 6 {t.enabled} · {boundKeyCount} / 5 {t.keybindingsBoundStatus}
              </small>
            </span>
          </span>
          <span className="settings-cluster-expand">
            <span className="codicon codicon-chevron-right"></span>
          </span>
        </summary>

        <div className="settings-cluster-content settings-cluster-stack">
          <div className="game-rules-group-title cluster-inner-group-title">
            {t.autoHotReloadGroup}
          </div>
          <div className="checkbox-grid">
            <div className="checkbox-group">
              <input
                type="checkbox"
                id="auto_hot_reload_mods"
                checked={
                  data.auto_hot_reload_mods ?? DEFAULT_VALUES.auto_hot_reload_mods
                }
                onChange={(e) =>
                  onDataChange('auto_hot_reload_mods', e.target.checked)
                }
              />
              <label htmlFor="auto_hot_reload_mods" title={t.autoHotReload}>
                {t.autoHotReload}
              </label>
            </div>

            <div className="checkbox-group">
              <input
                type="checkbox"
                id="auto_hot_reload_ui"
                checked={
                  data.auto_hot_reload_ui ?? DEFAULT_VALUES.auto_hot_reload_ui
                }
                onChange={(e) =>
                  onDataChange('auto_hot_reload_ui', e.target.checked)
                }
              />
              <label htmlFor="auto_hot_reload_ui" title={t.autoHotReloadUi}>
                {t.autoHotReloadUi}
              </label>
            </div>

            <div className="checkbox-group">
              <input
                type="checkbox"
                id="auto_hot_reload_shaders"
                checked={
                  data.auto_hot_reload_shaders ??
                  DEFAULT_VALUES.auto_hot_reload_shaders
                }
                onChange={(e) =>
                  onDataChange('auto_hot_reload_shaders', e.target.checked)
                }
              />
              <label
                htmlFor="auto_hot_reload_shaders"
                title={t.autoHotReloadShaders}
              >
                {t.autoHotReloadShaders}
              </label>
            </div>

            <div className="checkbox-group">
              <input
                type="checkbox"
                id="auto_hot_reload_materials"
                checked={
                  data.auto_hot_reload_materials ??
                  DEFAULT_VALUES.auto_hot_reload_materials
                }
                onChange={(e) =>
                  onDataChange('auto_hot_reload_materials', e.target.checked)
                }
              />
              <label
                htmlFor="auto_hot_reload_materials"
                title={t.autoHotReloadMaterials}
              >
                {t.autoHotReloadMaterials}
              </label>
            </div>

            <div className="checkbox-group">
              <input
                type="checkbox"
                id="auto_hot_reload_particles"
                checked={
                  data.auto_hot_reload_particles ??
                  DEFAULT_VALUES.auto_hot_reload_particles
                }
                onChange={(e) =>
                  onDataChange('auto_hot_reload_particles', e.target.checked)
                }
              />
              <label
                htmlFor="auto_hot_reload_particles"
                title={t.autoHotReloadParticles}
              >
                {t.autoHotReloadParticles}
              </label>
            </div>

            <div className="checkbox-group">
              <input
                type="checkbox"
                id="cross_platform_auto_sync"
                checked={crossPlatformAutoSync}
                onChange={(e) => onCrossPlatformAutoSyncChange(e.target.checked)}
              />
              <label
                htmlFor="cross_platform_auto_sync"
                title={t.crossPlatformSyncHotReload}
              >
                {t.autoHotReloadCrossPlatform}
              </label>
            </div>
          </div>

          <div className="game-rules-group-title">
            {t.debugKeybindings}
          </div>
          {renderKeybindDisplay('reload_key', t.reloadScripts, 'scripts')}
          {renderKeybindDisplay('reload_world_key', t.reloadWorld, 'world')}
          {renderKeybindDisplay('reload_addon_key', t.reloadAddons, 'addons')}
          {renderKeybindDisplay('reload_shaders_key', t.reloadShaders, 'shaders')}
          {renderKeybindDisplay('reload_cross_platform_key', t.crossPlatformSyncHotReload, 'crossPlatformSync')}

          <div className="checkbox-group keybind-global-option">
            <input
              type="checkbox"
              id="reload_key_global"
              checked={debugOptions?.reload_key_global ?? false}
              onChange={(e) => onDebugOptionChange('reload_key_global', e.target.checked)}
            />
            <label htmlFor="reload_key_global">{t.globalReloadKey}</label>
          </div>
        </div>
      </details>

      <McpServerConfig
        t={t}
        mcpServerConfig={data.mcp_server_config}
        mcpDeploySnapshot={mcpDeploySnapshot}
        onMcpServerConfigChange={onMcpServerConfigChange}
        markInitialized={markInitialized}
      />

      <WindowStyle
        t={t}
        windowStyle={data.window_style}
        onWindowStyleChange={onWindowStyleChange}
        markInitialized={markInitialized}
      />
      </div>
    </div>
  );
};

export const GameOptions = memo(GameOptionsComponent);
