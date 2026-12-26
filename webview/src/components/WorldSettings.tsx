import React, { useEffect, useState } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { NumberSelect } from './NumberSelect';
import { McdevData } from '../types';

const WINDOWS_RESERVED_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function isValidCrossPlatformWorldId(folderName: string | undefined): boolean {
  if (!folderName) {
    return false;
  }
  return (
    folderName.length <= 64 &&
    !folderName.startsWith('.') &&
    /^[A-Za-z0-9_.-]+$/.test(folderName) &&
    !WINDOWS_RESERVED_PATTERN.test(folderName)
  );
}

export function sanitizeWorldFolderName(rawName: string | undefined, fallback = 'MC_DEV_WORLD'): string {
  const safeFallback = isValidCrossPlatformWorldId(fallback) ? fallback : 'MC_DEV_WORLD';
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  if (!trimmed) {
    return safeFallback;
  }
  if (isValidCrossPlatformWorldId(trimmed)) {
    return trimmed;
  }

  const hasNonAscii = /[^\x20-\x7E]/.test(trimmed);
  const asciiSlug = trimmed
    .replace(/[^\x20-\x7E]+/g, '_')
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');

  if (!hasNonAscii && asciiSlug) {
    let candidate = asciiSlug.slice(0, 64).replace(/[._-]+$/g, '');
    if (!candidate || WINDOWS_RESERVED_PATTERN.test(candidate)) {
      candidate = `w_${candidate || 'world'}`.slice(0, 64);
    }
    return isValidCrossPlatformWorldId(candidate) ? candidate : safeFallback;
  }

  const hash = fnv1aHex(trimmed);
  const prefix = asciiSlug ? asciiSlug.slice(0, 48).replace(/[._-]+$/g, '') : 'world';
  const candidate = `${prefix || 'world'}_${hash}`.slice(0, 64);
  return isValidCrossPlatformWorldId(candidate) ? candidate : `world_${hash}`;
}

export function parseWorldSeedValue(rawInput: string): number | string | null | 'incomplete' | 'invalid' {
  const trimmed = rawInput.trim();
  if (trimmed === '') {
    return null;
  }
  if (trimmed === '-' || trimmed === '+') {
    return 'incomplete';
  }
  if (!/^[+-]?\d{1,20}$/.test(trimmed)) {
    return 'invalid';
  }
  try {
    const big = BigInt(trimmed);
    if (big < BigInt('-9223372036854775808') || big > BigInt('9223372036854775807')) {
      return 'invalid';
    }
    const asNumber = Number(big);
    return Number.isSafeInteger(asNumber) ? asNumber : big.toString();
  } catch {
    return 'invalid';
  }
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
  world_type: 2,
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
  const externalSeedText =
    data.world_seed === null || data.world_seed === undefined ? '' : String(data.world_seed);
  const [seedDraft, setSeedDraft] = useState<string>(externalSeedText);

  useEffect(() => {
    setSeedDraft(externalSeedText);
  }, [externalSeedText]);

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
            value={seedDraft}
            onChange={(e) => {
              const next = e.target.value;
              const parsed = parseWorldSeedValue(next);
              if (parsed === 'invalid') {
                return;
              }
              setSeedDraft(next);
              if (parsed !== 'incomplete') {
                onDataChange('world_seed', parsed);
              }
            }}
            onBlur={() => {
              const parsed = parseWorldSeedValue(seedDraft);
              if (parsed === 'incomplete' || parsed === 'invalid' || parsed === null) {
                setSeedDraft('');
                onDataChange('world_seed', null);
              } else {
                setSeedDraft(String(parsed));
              }
            }}
            placeholder={t.worldSeed}
          />
        </div>

        <div className="control-group">
          <label htmlFor="world_type">{t.worldType}</label>
          <NumberSelect
            id="world_type"
            value={data.world_type ?? STATIC_DEFAULTS.world_type ?? 2}
            options={[
              { value: 2, label: t.flat },
              { value: 1, label: t.infinity },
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
