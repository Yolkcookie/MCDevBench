import React from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';

interface DebugOptions {
  reload_key?: string;
  reload_world_key?: string;
  reload_addon_key?: string;
  reload_shaders_key?: string;
  reload_key_global?: boolean;
}

interface Props {
  t: I18nText;
  debugOptions: DebugOptions | undefined;
  activeKeyListener: string | null;
  setActiveKeyListener: (key: string | null) => void;
  onDebugOptionChange: (field: string, value: any) => void;
  getKeyName: (code?: string) => string;
  markInitialized?: (componentId: string) => void;
}

const DEFAULT_VALUES: DebugOptions = {
  reload_key: '',
  reload_world_key: '',
  reload_addon_key: '',
  reload_shaders_key: '',
  reload_key_global: false,
};

export const DebugKeybindings: React.FC<Props> = ({
  t,
  debugOptions,
  activeKeyListener,
  setActiveKeyListener,
  onDebugOptionChange,
  getKeyName,
}) => {
  const [clusterOpen, setClusterOpen] = usePersistedBoolean('cluster.debugKeybindings', false);

  const boundCount = [
    debugOptions?.reload_key,
    debugOptions?.reload_world_key,
    debugOptions?.reload_addon_key,
    debugOptions?.reload_shaders_key,
  ].filter(v => typeof v === 'string' && v.trim() !== '').length;

  const renderKeybindDisplay = (key: string, label: string) => {
    const keyValue = debugOptions?.[key as keyof DebugOptions] as string | undefined;
    const isListening = activeKeyListener === key;

    return (
      <div className="control-group" key={key}>
        <label>{label}</label>
        <div
          className={`keybind-display ${isListening ? 'listening' : ''}`}
          onClick={() => setActiveKeyListener(key)}
        >
          {isListening ? (
            <span className="keybind-listening-text">
              {t.pressAnyKey}
            </span>
          ) : keyValue ? (
            <>
              <span>{getKeyName(keyValue)}</span>
              <span className="keybind-code">({keyValue})</span>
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
      </div>
    );
  };

  return (
    <details
      className="settings-cluster"
      open={clusterOpen}
      onToggle={(e) => setClusterOpen(e.currentTarget.open)}
    >
      <summary>
        <span className="settings-cluster-leading">
          <span className="settings-cluster-icon">
            <span className="codicon codicon-keyboard"></span>
          </span>
          <span className="settings-cluster-copy">
            <strong>{t.debugKeybindings}</strong>
            <small>
              {boundCount} / 4 {t.keybindingsBoundStatus}
            </small>
          </span>
        </span>
        <span className="settings-cluster-expand">
          <span className="codicon codicon-chevron-right"></span>
        </span>
      </summary>

      <div className="settings-cluster-content settings-cluster-stack">
        {renderKeybindDisplay('reload_key', t.reloadScripts)}
        {renderKeybindDisplay('reload_world_key', t.reloadWorld)}
        {renderKeybindDisplay('reload_addon_key', t.reloadAddons)}
        {renderKeybindDisplay('reload_shaders_key', t.reloadShaders)}

        <div className="checkbox-group keybind-global-option">
          <input
            type="checkbox"
            id="reload_key_global"
            checked={debugOptions?.reload_key_global ?? DEFAULT_VALUES.reload_key_global}
            onChange={(e) => onDebugOptionChange('reload_key_global', e.target.checked)}
          />
          <label htmlFor="reload_key_global">{t.globalReloadKey}</label>
        </div>
      </div>
    </details>
  );
};
