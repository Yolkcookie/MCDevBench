import React from 'react';
import { I18nText } from '../i18n';
import { vscode } from '../vscode';

const MCP_BRIDGE_URL = 'https://github.com/GitHub-Zero123/MCDevTool/tree/main/tools/mcdk_stdio_bridge';
const MCP_ASSISTANT_URL = 'https://github.com/GitHub-Zero123/mcdk-assistant';

interface Props {
  t: I18nText;
}

export const AssistantMcpLink: React.FC<Props> = ({ t }) => {
  const handleOpenBridge = () => {
    vscode.postMessage({ type: 'openExternal', url: MCP_BRIDGE_URL });
  };

  const handleOpenAssistant = () => {
    vscode.postMessage({ type: 'openExternal', url: MCP_ASSISTANT_URL });
  };

  return (
    <div className="assistant-mcp-link-section">
      <button
        type="button"
        className="assistant-mcp-link"
        onClick={handleOpenBridge}
        title={t.mcpBridgeDescription}
      >
        <span className="codicon codicon-plug"></span>
        <span className="assistant-mcp-link-text">
          <span className="assistant-mcp-link-title">
            {t.getMcpBridgeTool}
            <em>{t.mcpBridgeBadge}</em>
          </span>
          <small>{t.mcpBridgeDescription}</small>
        </span>
        <span className="codicon codicon-link-external"></span>
      </button>

      <button
        type="button"
        className="assistant-mcp-link"
        onClick={handleOpenAssistant}
        title={t.mcpAssistantDescription}
      >
        <span className="codicon codicon-book"></span>
        <span className="assistant-mcp-link-text">
          <span className="assistant-mcp-link-title">
            {t.getMcpAssistant}
            <em>{t.mcpAssistantBadge}</em>
          </span>
          <small>{t.mcpAssistantDescription}</small>
        </span>
        <span className="codicon codicon-link-external"></span>
      </button>
    </div>
  );
};
