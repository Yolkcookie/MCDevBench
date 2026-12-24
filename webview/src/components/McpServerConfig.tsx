import React from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { AssistantMcpLink } from './AssistantMcpLink';

interface McpServerConfigData {
  enabled?: boolean;
  server_ip?: string;
  server_port?: number;
}

interface Props {
  t: I18nText;
  mcpServerConfig?: McpServerConfigData;
  onMcpServerConfigChange: (field: string, value: any) => void;
  markInitialized?: (componentId: string) => void;
}

const DEFAULT_VALUES: McpServerConfigData = {
  enabled: true,
  server_ip: 'localhost',
  server_port: 19133,
};

export const McpServerConfig: React.FC<Props> = ({
  t,
  mcpServerConfig,
  onMcpServerConfigChange,
}) => {
  const [clusterOpen, setClusterOpen] = usePersistedBoolean('cluster.mcpServer', false);

  const handlePortChange = (value: string) => {
    const port = Number.parseInt(value, 10);
    onMcpServerConfigChange('server_port', Number.isNaN(port) ? DEFAULT_VALUES.server_port : port);
  };

  const isEnabled = mcpServerConfig?.enabled ?? DEFAULT_VALUES.enabled;
  const ip = mcpServerConfig?.server_ip ?? DEFAULT_VALUES.server_ip;
  const port = mcpServerConfig?.server_port ?? DEFAULT_VALUES.server_port;

  return (
    <details
      className="settings-cluster"
      open={clusterOpen}
      onToggle={(e) => setClusterOpen(e.currentTarget.open)}
    >
      <summary>
        <span className="settings-cluster-leading">
          <span className="settings-cluster-icon">
            <span className="codicon codicon-server"></span>
          </span>
          <span className="settings-cluster-copy">
            <strong>{t.mcpServerConfig}</strong>
            <small>
              {isEnabled ? `${ip}:${port}` : t.mcpServerDisabledStatus}
            </small>
          </span>
        </span>
        <span className="settings-cluster-expand">
          <span className="codicon codicon-chevron-right"></span>
        </span>
      </summary>

      <div className="settings-cluster-content settings-cluster-stack">
        <div className="section-description mcp-cluster-desc">
          {t.mcpServerDescription}
        </div>

        <div className="checkbox-group">
          <input
            type="checkbox"
            id="mcp_server_enabled"
            checked={isEnabled}
            onChange={(e) => onMcpServerConfigChange('enabled', e.target.checked)}
          />
          <label htmlFor="mcp_server_enabled">{t.mcpServerEnabled}</label>
        </div>

        <div className="mcp-config-grid">
          <div className="control-group">
            <label htmlFor="mcp_server_ip">{t.mcpServerIp}</label>
            <input
              type="text"
              id="mcp_server_ip"
              value={ip}
              onChange={(e) => onMcpServerConfigChange('server_ip', e.target.value)}
              placeholder="localhost"
            />
          </div>

          <div className="control-group">
            <label htmlFor="mcp_server_port">{t.mcpServerPort}</label>
            <input
              type="number"
              id="mcp_server_port"
              min={1}
              max={65535}
              value={port}
              onChange={(e) => handlePortChange(e.target.value)}
              placeholder="19133"
            />
          </div>
        </div>

        <AssistantMcpLink t={t} />
      </div>
    </details>
  );
};
