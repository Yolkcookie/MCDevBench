import React, { useEffect, useMemo, useRef, useState } from 'react';
import { I18nText } from '../i18n';
import { vscode } from '../vscode';

interface Props {
  t: I18nText;
  gameExecutablePath: string;
  onGameExecutablePathChange: (path: string) => void;
  discoverySupported: boolean;
  discoveryLoaded: boolean;
  discoveredPaths: string[];
  showUpdateNewBadge?: boolean;
  updateNewBadgeTooltip?: string;
  onUpdateNewBadgeClick?: () => void;
  isCheckingUpdate?: boolean;
  onCheckUpdate?: () => void;
  embedded?: boolean;
  hideLabel?: boolean;
}

const getGamePathLabel = (candidate: string): string => {
  const segments = candidate.replace(/\\/g, '/').split('/').filter(Boolean);
  const executableName = segments.at(-1) || candidate;
  const parentName = segments.at(-2);
  return parentName && /^\d+(?:\.\d+)+/.test(parentName)
    ? `Minecraft ${parentName}`
    : executableName;
};

export const LauncherSettings: React.FC<Props> = ({
  t,
  gameExecutablePath,
  onGameExecutablePathChange,
  discoverySupported,
  discoveryLoaded,
  discoveredPaths,
  showUpdateNewBadge = false,
  updateNewBadgeTooltip,
  onUpdateNewBadgeClick,
  isCheckingUpdate = false,
  onCheckUpdate,
  embedded = false,
  hideLabel = false,
}) => {
  const discoveryRequested = useRef(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    if (!discoverySupported) {
      discoveryRequested.current = false;
      return;
    }
    if (!discoveryRequested.current) {
      discoveryRequested.current = true;
      vscode.postMessage({ type: 'getGameExecutablePaths' });
    }
  }, [discoverySupported]);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, []);

  const requestDiscoveredPaths = () => {
    if (!discoverySupported || discoveryRequested.current) {
      return;
    }
    discoveryRequested.current = true;
    vscode.postMessage({ type: 'getGameExecutablePaths' });
  };

  const toggleOpen = () => {
    if (isOpen) {
      setIsOpen(false);
    } else {
      requestDiscoveredPaths();
      setIsOpen(true);
    }
  };

  const trimmedCurrent = gameExecutablePath.trim();
  const isAutoDetect = trimmedCurrent === '';

  const mergedPaths = useMemo(() => {
    const list: { path: string; isCustom: boolean; isLatest: boolean }[] = [];
    const seen = new Set<string>();
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();

    discoveredPaths.forEach((candidate, idx) => {
      const key = norm(candidate);
      if (!seen.has(key)) {
        seen.add(key);
        list.push({ path: candidate, isCustom: false, isLatest: idx === 0 });
      }
    });

    if (trimmedCurrent && !seen.has(norm(trimmedCurrent))) {
      list.unshift({ path: trimmedCurrent, isCustom: true, isLatest: false });
    }
    return list;
  }, [discoveredPaths, trimmedCurrent]);

  const currentDisplayLabel = isAutoDetect
    ? t.launcherAutoDetect
    : getGamePathLabel(trimmedCurrent);

  const selectPath = (nextPath: string) => {
    onGameExecutablePathChange(nextPath);
    setIsOpen(false);
  };

  const handleBrowse = () => {
    setIsOpen(false);
    vscode.postMessage({ type: 'browseGameExecutable', currentPath: gameExecutablePath });
  };

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus();
    } else if ((event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') && !isOpen) {
      event.preventDefault();
      requestDiscoveredPaths();
      setIsOpen(true);
    }
  };

  const control = (
    <div className={`control-group${embedded ? ' launcher-inline-group' : ''}`}>
      {!hideLabel && <label>{t.launcherPath}</label>}
      <div className={`game-path-picker${isOpen ? ' open' : ''}`} ref={pickerRef}>
        <button
          ref={triggerRef}
          type="button"
          className={`toolbar-select-trigger${isOpen ? ' is-open' : ''}`}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-label={t.launcherPath}
          title={isAutoDetect ? `${t.launcherPath}: ${t.launcherAutoDetect}` : trimmedCurrent}
          onClick={toggleOpen}
          onKeyDown={handleTriggerKeyDown}
        >
          <span className="codicon codicon-device-desktop toolbar-select-leading-icon" aria-hidden="true" />
          <span className="toolbar-select-text">{currentDisplayLabel}</span>
          {showUpdateNewBadge && (
            <span
              role="button"
              tabIndex={0}
              className="launcher-update-new-badge"
              title={updateNewBadgeTooltip || t.pcUpdateNewBadgeTooltip}
              aria-label={updateNewBadgeTooltip || t.pcUpdateNewBadgeTooltip}
              onMouseDown={(event) => {
                event.stopPropagation();
              }}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onUpdateNewBadgeClick?.();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  event.stopPropagation();
                  onUpdateNewBadgeClick?.();
                }
              }}
            >
              New
            </span>
          )}
          <span className="codicon codicon-chevron-down toolbar-select-chevron" aria-hidden="true" />
        </button>

        {isOpen && (
          <div className="game-path-menu" role="listbox" aria-label={t.launcherPath}>
            {/* 首选项：自动检测游戏路径 */}
            <button
              type="button"
              role="option"
              aria-selected={isAutoDetect}
              className={`game-path-option is-compact${isAutoDetect ? ' selected' : ''}`}
              onClick={() => selectPath('')}
            >
              <span className="codicon codicon-device-desktop" />
              <span className="game-path-option-content">
                <span className="game-path-option-title">{t.launcherAutoDetect}</span>
              </span>
            </button>

            {/* 中间项：检测到的游戏路径 + 手动选择的路径 */}
            {discoverySupported && !discoveryLoaded && mergedPaths.length === 0 ? (
              <div className="game-path-menu-state" aria-live="polite">
                <span className="codicon codicon-loading codicon-modifier-spin" />
              </div>
            ) : (
              mergedPaths.map((item) => {
                const selected =
                  !isAutoDetect &&
                  item.path.replace(/\\/g, '/').toLowerCase() ===
                    trimmedCurrent.replace(/\\/g, '/').toLowerCase();
                return (
                  <button
                    type="button"
                    key={item.path}
                    role="option"
                    aria-selected={selected}
                    className={`game-path-option${selected ? ' selected' : ''}`}
                    onClick={() => selectPath(item.path)}
                    title={item.path}
                  >
                    <span className="codicon codicon-device-desktop" />
                    <span className="game-path-option-content">
                      <span className="game-path-option-heading">
                        <span className="game-path-option-title">{getGamePathLabel(item.path)}</span>
                        {item.isLatest && (
                          <span className="game-path-latest-badge">{t.launcherLatest}</span>
                        )}
                      </span>
                      <span className="game-path-option-path">{item.path}</span>
                    </span>
                  </button>
                );
              })
            )}

            <div className="game-path-divider" role="separator" />

            {/* 底部操作：浏览... / 检查更新 */}
            <button
              type="button"
              role="option"
              aria-selected={false}
              className="game-path-option is-compact is-action"
              onClick={handleBrowse}
            >
              <span className="codicon codicon-folder-opened" />
              <span className="game-path-option-content">
                <span className="game-path-option-title">{t.launcherBrowseItem}</span>
              </span>
            </button>

            {onCheckUpdate && (
              <button
                type="button"
                role="option"
                aria-selected={false}
                disabled={isCheckingUpdate}
                className="game-path-option is-compact is-action"
                onClick={() => {
                  setIsOpen(false);
                  onCheckUpdate();
                }}
              >
                <span
                  className={`codicon codicon-sync${
                    isCheckingUpdate ? ' codicon-modifier-spin' : ''
                  }`}
                />
                <span className="game-path-option-content">
                  <span className="game-path-option-title">
                    {isCheckingUpdate ? t.launcherCheckingUpdateItem : t.launcherCheckUpdateItem}
                  </span>
                </span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );

  if (embedded) {
    return control;
  }

  return (
    <div className="section">
      <div className="section-header-plain">
        <span className="section-title">
          <span className="codicon codicon-rocket" />
          {t.launcherSettings}
        </span>
      </div>
      {control}
    </div>
  );
};
