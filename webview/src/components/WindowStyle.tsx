import React from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { ColorPicker } from './ColorPicker';
import { NumberSelect } from './NumberSelect';

interface WindowStyleData {
  always_on_top?: boolean;
  hide_title_bar?: boolean;
  hide_taskbar_icon?: boolean;
  title_bar_color?: number[] | null;
  fixed_size?: number[] | null;
  fixed_position?: number[] | null;
  lock_corner?: number | null;
  opacity?: number | null;
}

interface Props {
  t: I18nText;
  windowStyle: WindowStyleData | undefined;
  onWindowStyleChange: (field: string, value: any) => void;
  markInitialized?: (componentId: string) => void;
}

const DEFAULT_VALUES: WindowStyleData = {
  always_on_top: false,
  hide_title_bar: false,
  hide_taskbar_icon: false,
  title_bar_color: null,
  fixed_size: null,
  fixed_position: null,
  lock_corner: null,
  opacity: null,
};

export const WindowStyle: React.FC<Props> = ({
  t,
  windowStyle,
  onWindowStyleChange,
}) => {
  const [clusterOpen, setClusterOpen] = usePersistedBoolean('cluster.windowStyle', false);

  const configuredCount = [
    Boolean(windowStyle?.fixed_size),
    Boolean(windowStyle?.fixed_position),
    Boolean(windowStyle?.lock_corner),
    Boolean(windowStyle?.title_bar_color),
    windowStyle?.opacity !== null && windowStyle?.opacity !== undefined,
    windowStyle?.always_on_top === true,
    windowStyle?.hide_title_bar === true,
    windowStyle?.hide_taskbar_icon === true,
  ].filter(Boolean).length;

  const opacity = windowStyle?.opacity ?? null;
  const opacityEnabled = opacity !== null;
  const opacityValue = opacity ?? 255;
  const opacityProgress = `${(opacityValue / 255) * 100}%`;
  const opacityStageColor = opacityValue < 64
    ? '#89919d'
    : opacityValue < 128
      ? '#8296b0'
      : opacityValue < 192
        ? '#739bc4'
        : '#62a3df';

  return (
    <details
      className="settings-cluster"
      open={clusterOpen}
      onToggle={(e) => setClusterOpen(e.currentTarget.open)}
    >
      <summary>
        <span className="settings-cluster-leading">
          <span className="settings-cluster-icon">
            <span className="codicon codicon-window"></span>
          </span>
          <span className="settings-cluster-copy">
            <strong>{t.windowStyle}</strong>
            <small>
              {configuredCount > 0
                ? `${configuredCount} ${t.windowStyleConfiguredStatus}`
                : t.windowStyleDefaultStatus}
            </small>
          </span>
        </span>
        <span className="settings-cluster-expand">
          <span className="codicon codicon-chevron-right"></span>
        </span>
      </summary>

      <div className="settings-cluster-content settings-cluster-stack">
        <div className="control-group">
          <label>{t.fixedSize}</label>
          <div className="input-row">
            <input
              type="text"
              id="ws_fixed_size_width"
              value={windowStyle?.fixed_size?.[0] ?? ''}
              onChange={(e) => {
                const val = e.target.value.trim();
                const width = val === '' ? null : Number(val);
                if (val !== '' && (isNaN(width!) || width! < 0)) return;
                const height = windowStyle?.fixed_size?.[1] ?? null;
                onWindowStyleChange('fixed_size', width !== null || height !== null ? [width ?? 0, height ?? 0] : null);
              }}
              placeholder={t.width}
            />
            <input
              type="text"
              id="ws_fixed_size_height"
              value={windowStyle?.fixed_size?.[1] ?? ''}
              onChange={(e) => {
                const val = e.target.value.trim();
                const height = val === '' ? null : Number(val);
                if (val !== '' && (isNaN(height!) || height! < 0)) return;
                const width = windowStyle?.fixed_size?.[0] ?? null;
                onWindowStyleChange('fixed_size', width !== null || height !== null ? [width ?? 0, height ?? 0] : null);
              }}
              placeholder={t.height}
            />
            <span
              className="codicon codicon-close clear-btn"
              title={t.clear}
              onClick={() => onWindowStyleChange('fixed_size', null)}
            />
          </div>
          <div className="nl-preset-chips">
            {[
              { label: t.windowPresetPhone195, size: [1170, 540] },
              { label: t.windowPresetPhone20, size: [1200, 540] },
              { label: t.windowPreset720p, size: [1280, 720] },
              { label: t.windowPreset1080p, size: [1920, 1080] },
            ].map((preset) => {
              const active =
                windowStyle?.fixed_size?.[0] === preset.size[0] &&
                windowStyle?.fixed_size?.[1] === preset.size[1];
              return (
                <button
                  key={preset.label}
                  type="button"
                  className={`nl-preset-chip${active ? ' active' : ''}`}
                  onClick={() => onWindowStyleChange('fixed_size', preset.size)}
                  title={`${preset.size[0]} × ${preset.size[1]}`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="control-group">
          <label>{t.fixedPosition}</label>
          <div className="input-row">
            <input
              type="text"
              id="ws_fixed_position_x"
              value={windowStyle?.fixed_position?.[0] ?? ''}
              onChange={(e) => {
                const val = e.target.value.trim();
                const x = val === '' ? null : Number(val);
                if (val !== '' && isNaN(x!)) return;
                const y = windowStyle?.fixed_position?.[1] ?? null;
                onWindowStyleChange('fixed_position', x !== null || y !== null ? [x ?? 0, y ?? 0] : null);
              }}
              placeholder={t.positionX}
            />
            <input
              type="text"
              id="ws_fixed_position_y"
              value={windowStyle?.fixed_position?.[1] ?? ''}
              onChange={(e) => {
                const val = e.target.value.trim();
                const y = val === '' ? null : Number(val);
                if (val !== '' && isNaN(y!)) return;
                const x = windowStyle?.fixed_position?.[0] ?? null;
                onWindowStyleChange('fixed_position', x !== null || y !== null ? [x ?? 0, y ?? 0] : null);
              }}
              placeholder={t.positionY}
            />
            <span
              className="codicon codicon-close clear-btn"
              title={t.clear}
              onClick={() => onWindowStyleChange('fixed_position', null)}
            />
          </div>
        </div>

        <div className="control-group">
          <label htmlFor="ws_lock_corner">{t.lockCorner}</label>
          <NumberSelect
            id="ws_lock_corner"
            value={windowStyle?.lock_corner ?? 0}
            options={[
              { value: 0, label: t.cornerNone },
              { value: 1, label: t.cornerTopLeft },
              { value: 2, label: t.cornerTopRight },
              { value: 3, label: t.cornerBottomLeft },
              { value: 4, label: t.cornerBottomRight },
            ]}
            onChange={(value) =>
              onWindowStyleChange('lock_corner', value === 0 ? null : value)
            }
          />
        </div>

        <div className="control-group">
          <label>{t.titleBarColor}</label>
          <ColorPicker
            id="ws_title_bar_color_picker"
            value={windowStyle?.title_bar_color ?? null}
            label={t.titleBarColor}
            clearLabel={t.clear}
            notSetLabel={t.colorNotSet}
            onChange={(value) => onWindowStyleChange('title_bar_color', value)}
          />
        </div>

        <div className="control-group opacity-control">
          <div className="opacity-control-header">
            <label htmlFor="ws_opacity">{t.windowOpacity}</label>
            <label className="toggle-switch" title={t.windowOpacity}>
              <input
                type="checkbox"
                checked={opacityEnabled}
                onChange={(e) =>
                  onWindowStyleChange('opacity', e.target.checked ? 255 : null)
                }
                aria-label={t.windowOpacity}
              />
              <span className="toggle-switch-track" aria-hidden="true">
                <span className="toggle-switch-thumb" />
              </span>
            </label>
          </div>
          <div
            className={`opacity-slider-row${opacityEnabled ? '' : ' disabled'}`}
            style={{
              '--range-progress': opacityProgress,
              '--range-color': opacityStageColor,
            } as React.CSSProperties}
          >
            <div className="opacity-range-control">
              <input
                type="range"
                id="ws_opacity"
                min="0"
                max="255"
                step="1"
                value={opacityValue}
                disabled={!opacityEnabled}
                onChange={(e) => onWindowStyleChange('opacity', Number(e.target.value))}
              />
              <div className="opacity-range-visual" aria-hidden="true">
                <div className="opacity-range-track">
                  <span className="opacity-range-fill" />
                  <span className="opacity-range-marker marker-25" />
                  <span className="opacity-range-marker marker-50" />
                  <span className="opacity-range-marker marker-75" />
                </div>
                <span className="opacity-range-thumb" />
              </div>
            </div>
            <output htmlFor="ws_opacity">
              {opacityEnabled ? opacityValue : t.opacityNotSet}
            </output>
          </div>
        </div>

        <div className="checkbox-grid">
          <div className="checkbox-group">
            <input
              type="checkbox"
              id="ws_always_on_top"
              checked={windowStyle?.always_on_top ?? DEFAULT_VALUES.always_on_top}
              onChange={(e) => onWindowStyleChange('always_on_top', e.target.checked)}
            />
            <label htmlFor="ws_always_on_top">{t.alwaysOnTop}</label>
          </div>

          <div className="checkbox-group">
            <input
              type="checkbox"
              id="ws_hide_title_bar"
              checked={windowStyle?.hide_title_bar ?? DEFAULT_VALUES.hide_title_bar}
              onChange={(e) => onWindowStyleChange('hide_title_bar', e.target.checked)}
            />
            <label htmlFor="ws_hide_title_bar">{t.hideTitleBar}</label>
          </div>

          <div className="checkbox-group">
            <input
              type="checkbox"
              id="ws_hide_taskbar_icon"
              checked={
                windowStyle?.hide_taskbar_icon ?? DEFAULT_VALUES.hide_taskbar_icon
              }
              onChange={(e) =>
                onWindowStyleChange('hide_taskbar_icon', e.target.checked)
              }
            />
            <label htmlFor="ws_hide_taskbar_icon">{t.hideTaskbarIcon}</label>
          </div>
        </div>
      </div>
    </details>
  );
};
