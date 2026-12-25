import React, { useEffect, useState } from 'react';
import { I18nText } from '../i18n';
import { McpDeploySnapshot } from '../types';
import { vscode } from '../vscode';

const ASSISTANT_MCP_GITHUB_URL = 'https://github.com/GitHub-Zero123/mcdk-assistant';

interface Props {
  t: I18nText;
  snapshot?: McpDeploySnapshot | null;
  serverIp?: string;
  serverPort?: number;
}

export const AssistantMcpLink: React.FC<Props> = ({
  t,
  snapshot,
  serverIp = 'localhost',
  serverPort = 19133,
}) => {
  const bridgeInstalled = Boolean(snapshot?.bridgeInstalled);
  const busyTarget = snapshot?.busyTarget ?? null;
  const [manageOpen, setManageOpen] = useState<boolean>(false);
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  useEffect(() => {
    if (!bridgeInstalled) {
      setManageOpen(false);
    }
  }, [bridgeInstalled]);

  useEffect(() => {
    if (busyTarget !== null || !snapshot?.lastError) {
      setDismissedError(null);
    }
  }, [busyTarget, snapshot?.lastError]);

  const sendAction = (action: string) => {
    vscode.postMessage({
      type: 'mcpDeployAction',
      action,
      serverHost: serverIp,
      serverPort,
    });
  };

  const openAssistantRepo = () => {
    vscode.postMessage({
      type: 'openExternal',
      url: ASSISTANT_MCP_GITHUB_URL,
    });
  };

  return (
    <div className="assistant-mcp-link-section">
      {/* 1. 跳板 MCP 卡片（安装后右侧变为 ">" 展开图标，下方直接展开四个快捷操作按钮） */}
      <div className={`mcp-deploy-card${manageOpen && bridgeInstalled ? ' is-open' : ''}`}>
        <div
          className={`mcp-deploy-card-head${bridgeInstalled ? ' is-expandable' : ''}`}
          onClick={bridgeInstalled ? () => setManageOpen((v) => !v) : undefined}
        >
          <span className="codicon codicon-plug mcp-deploy-icon" />
          <div className="assistant-mcp-link-text">
            <span className="assistant-mcp-link-title">
              <strong>{t.getMcpBridgeTool}</strong>
            </span>
            <small className="mcp-single-line-desc" title={t.mcpBridgeDescription}>
              {t.mcpBridgeDescription}
            </small>
          </div>
          {bridgeInstalled ? (
            <button
              type="button"
              className="mcp-expand-chevron-btn"
              aria-expanded={manageOpen}
              aria-label={t.mcpManageBtn}
              onClick={(e) => {
                e.stopPropagation();
                setManageOpen((v) => !v);
              }}
            >
              <span className="codicon codicon-chevron-right" />
            </button>
          ) : (
            <button
              type="button"
              className="nl-mini-btn nl-emu-primary-btn mcp-install-btn"
              disabled={busyTarget !== null}
              onClick={(e) => {
                e.stopPropagation();
                sendAction('installBridge');
              }}
            >
              <span>{t.mcpInstallBtn}</span>
            </button>
          )}
        </div>

        {manageOpen && bridgeInstalled && (
          <div className="mcp-inline-actions">
            <button
              type="button"
              className="nl-mini-btn"
              title={t.mcpOpenDirTooltip}
              disabled={busyTarget !== null}
              onClick={() => sendAction('openDir')}
            >
              <span>{t.mcpOpenDirBtn}</span>
            </button>
            <button
              type="button"
              className="nl-mini-btn"
              disabled={busyTarget !== null}
              onClick={() => sendAction('installBridge')}
            >
              <span>{t.mcpUpdateBtn}</span>
            </button>
            <button
              type="button"
              className="nl-mini-btn nl-danger-btn"
              disabled={busyTarget !== null}
              onClick={() => sendAction('uninstallBridge')}
            >
              <span>{t.mcpUninstallBtn}</span>
            </button>
            <button
              type="button"
              className="nl-mini-btn nl-emu-primary-btn"
              disabled={busyTarget !== null}
              onClick={() => sendAction('copyConfig')}
            >
              <span>{t.mcpCopyConfigBtn}</span>
            </button>
          </div>
        )}
      </div>

      {snapshot?.lastError && snapshot.lastError !== dismissedError && (
        <div className="nl-feedback-line is-error is-dismissible" role="alert">
          <span className="nl-feedback-text">{snapshot.lastError}</span>
          <button
            type="button"
            className="nl-feedback-close"
            title={t.dismissNotice}
            aria-label={t.dismissNotice}
            onClick={() => {
              setDismissedError(snapshot.lastError ?? null);
              sendAction('clearError');
            }}
          >
            <span className="codicon codicon-close" />
          </button>
        </div>
      )}

      {/* 2. 原版助理 MCP（知识库与离线文档检索）：仅右侧打开按钮可点击跳转 GitHub 仓库 */}
      <div className="assistant-mcp-link">
        <span className="codicon codicon-book mcp-deploy-icon" />
        <div className="assistant-mcp-link-text">
          <span className="assistant-mcp-link-title">
            <strong>{t.getMcpAssistant}</strong>
          </span>
          <small className="mcp-single-line-desc" title={t.mcpAssistantDescription}>
            {t.mcpAssistantDescription}
          </small>
        </div>
        <button
          type="button"
          className="mcp-trailing-icon-slot"
          aria-label={t.getMcpAssistant}
          onClick={openAssistantRepo}
        >
          <span className="codicon codicon-link-external" />
        </button>
      </div>
    </div>
  );
};
