import React, { useEffect, useState } from 'react';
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

  const extW = windowStyle?.fixed_size?.[0] != null ? String(windowStyle.fixed_size[0]) : '';
  const extH = windowStyle?.fixed_size?.[1] != null ? String(windowStyle.fixed_size[1]) : '';
  const extX = windowStyle?.fixed_position?.[0] != null ? String(windowStyle.fixed_position[0]) : '';
  const extY = windowStyle?.fixed_position?.[1] != null ? String(windowStyle.fixed_position[1]) : '';

  const [sizeWText, setSizeWText] = useState(extW);
  const [sizeHText, setSizeHText] = useState(extH);
  const [posXText, setPosXText] = useState(extX);
  const [posYText, setPosYText] = useState(extY);

  useEffect(() => {
    setSizeWText(extW);
    setSizeHText(extH);
  }, [extW, extH]);

  useEffect(() => {
    setPosXText(extX);
    setPosYText(extY);
  }, [extX, extY]);

  const commitFixedSize = (wRaw: string, hRaw: string) => {
    const wt = wRaw.trim();
    const ht = hRaw.trim();
    if (wt === '' && ht === '') {
      onWindowStyleChange('fixed_size', null);
      return;
    }
    const wn = wt === '' ? null : Number(wt);
    const hn = ht === '' ? null : Number(ht);
    if ((wn !== null && (!Number.isFinite(wn) || wn <= 0)) || (hn !== null && (!Number.isFinite(hn) || hn <= 0))) {
      return;
    }
    if (wn !== null && hn !== null) {
      onWindowStyleChange('fixed_size', [Math.trunc(wn), Math.trunc(hn)]);
    }
  };

  const commitFixedPosition = (xRaw: string, yRaw: string) => {
    const xt = xRaw.trim();
    const yt = yRaw.trim();
    if (xt === '' && yt === '') {
      onWindowStyleChange('fixed_position', null);
      return;
    }
    if (xt === '-' || yt === '-' || xt === '+' || yt === '+') {
      return;
    }
    const xn = xt === '' ? null : Number(xt);
    const yn = yt === '' ? null : Number(yt);
    if ((xn !== null && !Number.isFinite(xn)) || (yn !== null && !Number.isFinite(yn))) {
      return;
    }
    if (xn !== null && yn !== null) {
      onWindowStyleChange('fixed_position', [Math.trunc(xn), Math.trunc(yn)]);
    }
  };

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

  const rawOpacity = windowStyle?.opacity ?? null;
  const opacityEnabled = rawOpacity !== null && rawOpacity !== undefined;
  // 兼容旧配置中的 0..255 字节值，统一转换为 0..100 百分比区间展示与调节
  const normalizedOpacity =
    rawOpacity === null || rawOpacity === undefined
      ? 100
      : rawOpacity > 100
        ? Math.round((Math.min(255, rawOpacity) / 255) * 100)
        : Math.max(0, Math.min(100, Math.round(rawOpacity)));
  const opacityValue = opacityEnabled ? normalizedOpacity : 100;
  const opacityProgress = `${opacityValue}%`;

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
              value={sizeWText}
              onChange={(e) => {
                const val = e.target.value;
                if (val.trim() !== '' && !/^\d{1,5}$/.test(val.trim())) return;
                setSizeWText(val);
                commitFixedSize(val, sizeHText);
              }}
              onBlur={() => {
                if (sizeWText.trim() === '' || sizeHText.trim() === '') {
                  setSizeWText('');
                  setSizeHText('');
                  onWindowStyleChange('fixed_size', null);
                }
              }}
              placeholder={t.width}
            />
            <input
              type="text"
              id="ws_fixed_size_height"
              value={sizeHText}
              onChange={(e) => {
                const val = e.target.value;
                if (val.trim() !== '' && !/^\d{1,5}$/.test(val.trim())) return;
                setSizeHText(val);
                commitFixedSize(sizeWText, val);
              }}
              onBlur={() => {
                if (sizeWText.trim() === '' || sizeHText.trim() === '') {
                  setSizeWText('');
                  setSizeHText('');
                  onWindowStyleChange('fixed_size', null);
                }
              }}
              placeholder={t.height}
            />
            <span
              className="codicon codicon-close clear-btn"
              title={t.clear}
              onClick={() => {
                setSizeWText('');
                setSizeHText('');
                onWindowStyleChange('fixed_size', null);
              }}
            />
          </div>
        </div>

        <div className="control-group">
          <label>{t.fixedPosition}</label>
          <div className="input-row">
            <input
              type="text"
              id="ws_fixed_position_x"
              value={posXText}
              onChange={(e) => {
                const val = e.target.value;
                if (val.trim() !== '' && val.trim() !== '-' && !/^-?\d{1,6}$/.test(val.trim())) return;
                setPosXText(val);
                commitFixedPosition(val, posYText);
              }}
              onBlur={() => {
                const xt = posXText.trim();
                const yt = posYText.trim();
                if (!xt || !yt || xt === '-' || yt === '-') {
                  setPosXText('');
                  setPosYText('');
                  onWindowStyleChange('fixed_position', null);
                }
              }}
              placeholder={t.positionX}
            />
            <input
              type="text"
              id="ws_fixed_position_y"
              value={posYText}
              onChange={(e) => {
                const val = e.target.value;
                if (val.trim() !== '' && val.trim() !== '-' && !/^-?\d{1,6}$/.test(val.trim())) return;
                setPosYText(val);
                commitFixedPosition(posXText, val);
              }}
              onBlur={() => {
                const xt = posXText.trim();
                const yt = posYText.trim();
                if (!xt || !yt || xt === '-' || yt === '-') {
                  setPosXText('');
                  setPosYText('');
                  onWindowStyleChange('fixed_position', null);
                }
              }}
              placeholder={t.positionY}
            />
            <span
              className="codicon codicon-close clear-btn"
              title={t.clear}
              onClick={() => {
                setPosXText('');
                setPosYText('');
                onWindowStyleChange('fixed_position', null);
              }}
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
                  onWindowStyleChange('opacity', e.target.checked ? 100 : null)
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
            } as React.CSSProperties}
          >
            <div className="opacity-range-simple">
              <input
                type="range"
                id="ws_opacity"
                min="0"
                max="100"
                step="1"
                value={opacityValue}
                disabled={!opacityEnabled}
                onChange={(e) => onWindowStyleChange('opacity', Number(e.target.value))}
              />
            </div>
            <output htmlFor="ws_opacity" className="opacity-range-value">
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
