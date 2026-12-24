import React from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { NumberSelect } from './NumberSelect';
import { McdevData } from '../types';

const WINDOWS_RESERVED_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function sanitizeWorldFolderName(rawName: string | undefined, fallback = 'MC_DEV_WORLD'): string {
  const trimmed = (rawName ?? '').trim();
  if (!trimmed) {
    return fallback;
  }
  let cleaned = trimmed
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || WINDOWS_RESERVED_PATTERN.test(cleaned)) {
    cleaned = cleaned ? `_${cleaned}` : fallback;
  }
  return cleaned || fallback;
}

interface Props {
  t: I18nText;
  data: McdevData;
  workspaceName: string;
  onDataChange: (field: string, value: any) => void;
  onWorldNameChange: (name: string) => void;
  markInitialized?: (componentId: string) => void;
}

const STATIC_DEFAULTS: Partial<McdevData> = {
  world_seed: null,
  world_type: 1,
  game_mode: 1,
  reset_world: true,
  auto_join_game: true,
};

export const WorldSettings: React.FC<Props> = ({
  t,
  data,
  workspaceName,
  onDataChange,
  onWorldNameChange,
}) => {
  const [worldExpanded, setWorldExpanded] = usePersistedBoolean('section.worldSettings', false);
  const defaultWorldName = sanitizeWorldFolderName(workspaceName);
  const displayWorldName = data.world_name ?? data.world_folder_name ?? '';

  return (
    <div className={`section ${worldExpanded ? '' : 'collapsed'}`}>
      <div
        className="section-header"
        onClick={() => setWorldExpanded(!worldExpanded)}
        role="button"
        tabIndex={0}
        aria-expanded={worldExpanded}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setWorldExpanded(!worldExpanded);
          }
        }}
      >
        <span className="section-title">
          <span className="codicon codicon-globe"></span>
          {t.worldSettings}
        </span>
        <span className="codicon codicon-chevron-right section-chevron"></span>
      </div>

      <div className="collapsible-content">
        <div className="control-group">
          <label htmlFor="world_name">{t.worldName}</label>
          <input
            type="text"
            id="world_name"
            value={displayWorldName}
            onChange={(e) => onWorldNameChange(e.target.value)}
            placeholder={defaultWorldName}
          />
        </div>

        <div className="control-group">
          <label htmlFor="world_seed">{t.worldSeed}</label>
          <input
            type="text"
            id="world_seed"
            value={data.world_seed === null || data.world_seed === undefined ? '' : String(data.world_seed)}
            onChange={(e) => {
              const val = e.target.value.trim();
              onDataChange('world_seed', val === '' ? null : Number(val));
            }}
            placeholder={t.worldSeed}
          />
        </div>

        <div className="control-group">
          <label htmlFor="world_type">{t.worldType}</label>
          <NumberSelect
            id="world_type"
            value={data.world_type ?? STATIC_DEFAULTS.world_type ?? 1}
            options={[
              { value: 1, label: t.infinity },
              { value: 2, label: t.flat },
              { value: 0, label: t.old },
            ]}
            onChange={(value) => onDataChange('world_type', value)}
          />
        </div>

        <div className="control-group">
          <label htmlFor="game_mode">{t.gameMode}</label>
          <NumberSelect
            id="game_mode"
            value={data.game_mode ?? STATIC_DEFAULTS.game_mode ?? 1}
            options={[
              { value: 0, label: t.survival },
              { value: 1, label: t.creative },
              { value: 2, label: t.adventure },
              { value: 3, label: t.spectator },
            ]}
            onChange={(value) => onDataChange('game_mode', value)}
          />
        </div>

        <div className="control-group">
          <label>{t.startupOptions}</label>
          <div className="checkbox-grid">
            <div className="checkbox-group">
              <input
                type="checkbox"
                id="reset_world"
                checked={data.reset_world ?? STATIC_DEFAULTS.reset_world ?? true}
                onChange={(e) => onDataChange('reset_world', e.target.checked)}
              />
              <label htmlFor="reset_world" title={t.resetWorld}>
                {t.resetWorld}
              </label>
            </div>

            <div className="checkbox-group">
              <input
                type="checkbox"
                id="auto_join_game"
                checked={data.auto_join_game ?? STATIC_DEFAULTS.auto_join_game ?? true}
                onChange={(e) => onDataChange('auto_join_game', e.target.checked)}
              />
              <label htmlFor="auto_join_game" title={t.autoJoin}>
                {t.autoJoin}
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
