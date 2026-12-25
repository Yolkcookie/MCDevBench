import React, { useEffect, useState } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { McdevData } from '../types';
import { vscode } from '../vscode';
import { NumberSelect } from './NumberSelect';

interface Props {
  t: I18nText;
  userName: string;
  onUserNameChange: (name: string) => void;
  skinInfo: McdevData['skin_info'];
  previewUrl: string | null;
  onSkinInfoChange: (field: string, value: any) => void;
  markInitialized?: (componentId: string) => void;
}

interface SkinInfoDefaults {
  slim: boolean;
  skin: string;
}

const DEFAULT_VALUES: SkinInfoDefaults = {
  slim: false,
  skin: '',
};

export const SkinOptions: React.FC<Props> = ({
  t,
  userName,
  onUserNameChange,
  skinInfo,
  previewUrl,
  onSkinInfoChange,
}) => {
  const [expanded, setExpanded] = usePersistedBoolean('section.userSettings', false);
  const [imgBroken, setImgBroken] = useState(false);

  useEffect(() => {
    setImgBroken(false);
  }, [previewUrl]);

  const effectiveSkin = skinInfo?.skin ?? DEFAULT_VALUES.skin;
  const effectiveSlim = skinInfo?.slim ?? DEFAULT_VALUES.slim;

  const handleBrowse = () => {
    vscode.postMessage({ type: 'browseSkin' });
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
          <span className="codicon codicon-account"></span>
          {t.userSettings}
        </span>
        <span className="codicon codicon-chevron-right section-chevron"></span>
      </div>

      <div className="collapsible-content">
        <div className="control-group">
          <label htmlFor="user_name">{t.userName}</label>
          <input
            type="text"
            id="user_name"
            value={userName}
            onChange={(e) => onUserNameChange(e.target.value)}
            placeholder="developer"
          />
        </div>

        <div className="control-group">
          <label htmlFor="skin_slim">{t.skinModel}</label>
          <NumberSelect
            id="skin_slim"
            value={effectiveSlim ? 1 : 0}
            options={[
              { value: 0, label: t.skinDefault },
              { value: 1, label: t.skinSlim },
            ]}
            onChange={(val) => onSkinInfoChange('slim', val === 1)}
          />
        </div>

        <div className="control-group">
          <label htmlFor="skin_path">{t.skinPath}</label>
          <div className="input-row">
            <input
              type="text"
              id="skin_path"
              value={effectiveSkin}
              onChange={(e) => onSkinInfoChange('skin', e.target.value)}
              placeholder="default"
            />
            <button
              type="button"
              className="btn-icon browse"
              onClick={handleBrowse}
              title={t.browseSkin}
            >
              <span className="codicon codicon-file"></span>
            </button>
          </div>
        </div>

        {previewUrl && !imgBroken && (
          <div className="control-group">
            <label>{t.currentSkin}</label>
            <div className="skin-preview-container">
              <img
                className="skin-preview"
                src={previewUrl}
                alt={t.skinPath}
                onError={() => setImgBroken(true)}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
