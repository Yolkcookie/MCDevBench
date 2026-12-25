import React, { useState } from 'react';
import { vscode } from '../vscode';
import { I18nText } from '../i18n';
import { ModDir } from '../types';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';

interface Props {
  t: I18nText;
  modDirs: ModDir[];
  setModDirs: (dirs: ModDir[]) => void;
  setHasChanges: (changed: boolean) => void;
}

const COLLAPSED_MOD_LIMIT = 3;

export const ModDirectories: React.FC<Props> = ({
  t,
  modDirs,
  setModDirs,
  setHasChanges,
}) => {
  const [listExpanded, setListExpanded] = usePersistedBoolean('section.modDirectories', false);
  const [showAllModDirs, setShowAllModDirs] = useState(false);

  const hasOverflowingModDirs = modDirs.length > COLLAPSED_MOD_LIMIT;
  const visibleModDirs = hasOverflowingModDirs && !showAllModDirs
    ? modDirs.slice(0, COLLAPSED_MOD_LIMIT)
    : modDirs;

  const removeDir = (index: number) => {
    setModDirs(modDirs.filter((_, i) => i !== index));
    setHasChanges(true);
  };

  const updatePath = (index: number, path: string) => {
    const newDirs = [...modDirs];
    newDirs[index].path = path;
    setModDirs(newDirs);
    setHasChanges(true);
  };

  const toggleHotReload = (index: number) => {
    const newDirs = [...modDirs];
    newDirs[index].hot_reload = !newDirs[index].hot_reload;
    setModDirs(newDirs);
    setHasChanges(true);
  };

  const toggleEnabled = (index: number) => {
    const newDirs = [...modDirs];
    newDirs[index].enabled = !newDirs[index].enabled;
    setModDirs(newDirs);
    setHasChanges(true);
  };

  return (
    <div className={`section mod-directories-section ${listExpanded ? '' : 'collapsed'}`}>
      <div
        className="section-header"
        onClick={() => setListExpanded((current) => !current)}
        role="button"
        tabIndex={0}
        aria-expanded={listExpanded}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setListExpanded((current) => !current);
          }
        }}
      >
        <span className="section-title">
          <span className="section-title-icon-box" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M8 1.9L13.3 4.95V11.05L8 14.1L2.7 11.05V4.95L8 1.9Z"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinejoin="round"
              />
              <path
                d="M2.7 4.95L8 8L13.3 4.95M8 8V14.1"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          {t.modDirectories}
          {hasOverflowingModDirs && (
            <span className="mod-directory-count">{modDirs.length}</span>
          )}
        </span>
        <span className="codicon codicon-chevron-right section-chevron"></span>
      </div>

      <div className="collapsible-content">
        <div className="mod-list">
          {modDirs.length === 0 ? (
            <div className="mod-empty-state">
              <span className="codicon codicon-folder"></span>
              {t.noModDirs}
            </div>
          ) : (
            visibleModDirs.map((dir, idx) => {
              const normalizedPath = dir.path.trim().replace(/[\\/]+$/, '');
              const folderName = normalizedPath && normalizedPath !== '.'
                ? normalizedPath.split(/[\\/]/).pop() || normalizedPath
                : '';
              return (
                <div key={idx} className="mod-item">
                  {folderName && (
                    <div className="mod-folder-name" title={dir.path}>
                      <span className="codicon codicon-symbol-folder"></span>
                      {folderName}
                    </div>
                  )}
                  <div className="mod-row">
                    <input
                      type="text"
                      className="mod-path"
                      value={dir.path}
                      onChange={(e) => updatePath(idx, e.target.value)}
                      placeholder="./ or D:/Mods"
                    />
                    <button
                      type="button"
                      className="btn-icon browse"
                      onClick={() => vscode.postMessage({ type: 'browseFolder', index: idx })}
                      title={t.browse}
                    >
                      <span className="codicon codicon-folder-opened"></span>
                    </button>
                  </div>
                  <div className="mod-options">
                    <label className="checkbox-group">
                      <input
                        type="checkbox"
                        className="mod-enabled"
                        checked={dir.enabled}
                        onChange={() => toggleEnabled(idx)}
                      />
                      <span>{t.enabled}</span>
                    </label>
                    <label className="checkbox-group">
                      <input
                        type="checkbox"
                        className="mod-hotreload"
                        checked={dir.hot_reload}
                        onChange={() => toggleHotReload(idx)}
                      />
                      <span>{t.hotReload}</span>
                    </label>
                    <button
                      type="button"
                      className="btn-icon delete"
                      onClick={() => removeDir(idx)}
                      title={t.remove}
                    >
                      <span className="codicon codicon-trash"></span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {hasOverflowingModDirs && (
          <button
            type="button"
            className="mod-list-overflow-toggle"
            aria-expanded={showAllModDirs}
            onClick={() => setShowAllModDirs((current) => !current)}
          >
            <span
              className={`codicon ${showAllModDirs ? 'codicon-chevron-up' : 'codicon-chevron-down'}`}
              aria-hidden="true"
            ></span>
            {showAllModDirs ? t.showFewerModDirectories : t.showAllModDirectories}
          </button>
        )}

        <div className="mod-add-action mod-action-bar">
          <button
            type="button"
            className="btn-secondary mod-add-btn"
            onClick={() => {
              setShowAllModDirs(true);
              vscode.postMessage({ type: 'browseFolder', index: -1 });
            }}
          >
            <span className="codicon codicon-folder-opened"></span> {t.addModDirectory}
          </button>
        </div>
      </div>
    </div>
  );
};
