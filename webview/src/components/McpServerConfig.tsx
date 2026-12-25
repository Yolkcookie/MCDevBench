import React from 'react';
import { I18nText } from '../i18n';
import { McpDeploySnapshot } from '../types';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { AssistantMcpLink } from './AssistantMcpLink';

interface Props {
  t: I18nText;
  mcpServerConfig?: {
    enabled?: boolean;
    server_ip?: string;
    server_port?: number;
  };
  mcpDeploySnapshot?: McpDeploySnapshot | null;
  onMcpServerConfigChange?: (field: string, value: any) => void;
  markInitialized?: (componentId: string) => void;
}

export const McpServerConfig: React.FC<Props> = ({
  t,
  mcpDeploySnapshot,
}) => {
  const [clusterOpen, setClusterOpen] = usePersistedBoolean('cluster.mcpServer', false);
  const bridgeReady = Boolean(mcpDeploySnapshot?.bridgeInstalled);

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
              {bridgeReady ? t.mcpClusterReadySubtitle : t.mcpClusterDefaultSubtitle}
            </small>
          </span>
        </span>
        <span className="settings-cluster-expand">
          <span className="codicon codicon-chevron-right"></span>
        </span>
      </summary>

      <div className="settings-cluster-content settings-cluster-stack">
        <AssistantMcpLink
          t={t}
          snapshot={mcpDeploySnapshot}
        />
      </div>
    </details>
  );
};
