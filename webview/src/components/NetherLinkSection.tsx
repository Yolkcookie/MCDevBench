import React, { useEffect, useMemo, useRef, useState } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import {
  BuiltinEmulatorSnapshot,
  DeviceManagementRevealRequest,
  EmulatorDevicePreset,
  NetherLinkPairingAddressItem,
  NetherLinkStateSnapshot,
  NetherLinkStreamCodecMode,
  NlkDeviceSummary,
  RemotePcAgentStatus,
} from '../types';
import { vscode } from '../vscode';
import { NumberSelect } from './NumberSelect';
import { EmulatorMobileIcon } from './PlatformIcons';

interface Props {
  t: I18nText;
  snapshot: NetherLinkStateSnapshot | null;
  revealRequest?: DeviceManagementRevealRequest | null;
}

function isLivePhase(phase?: string): boolean {
  return phase === 'launching' || phase === 'loading' || phase === 'in_world' || phase === 'reattaching';
}

function pickActiveDevice(snapshot: NetherLinkStateSnapshot | null): NlkDeviceSummary | undefined {
  if (!snapshot || snapshot.devices.length === 0) {
    return undefined;
  }
  const byId = snapshot.devices.find((d) => d.id === snapshot.selectedDeviceId);
  if (byId) {
    return byId;
  }
  return snapshot.devices.find((d) => d.online) ?? snapshot.devices[0];
}

function sanitizeCodecMode(value?: string): NetherLinkStreamCodecMode {
  return value === 'h265' || value === 'h264' || value === 'mjpeg' ? value : 'auto';
}

function sanitizeFpsOption(value?: number): number {
  return value !== undefined && [0, 60, 45, 30, 15].includes(value) ? value : 0;
}

const QrMatrixSvg: React.FC<{ rows: string[] }> = ({ rows }) => {
  const { totalSize, pathData } = useMemo(() => {
    const size = rows.length;
    const quiet = 1;
    const total = size + quiet * 2;
    const cmds: string[] = [];
    for (let y = 0; y < size; y++) {
      const row = rows[y];
      let x = 0;
      while (x < row.length) {
        if (row[x] === '1') {
          const start = x;
          while (x < row.length && row[x] === '1') {
            x++;
          }
          const run = x - start;
          cmds.push(`M${start + quiet} ${y + quiet}h${run}v1h-${run}z`);
        } else {
          x++;
        }
      }
    }
    return { totalSize: total, pathData: cmds.join('') };
  }, [rows]);

  return (
    <svg
      className="nl-qr-svg"
      viewBox={`0 0 ${totalSize} ${totalSize}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="NetherLink Pairing QR Code"
    >
      <rect width={totalSize} height={totalSize} rx="1.6" fill="#ffffff" />
      <path d={pathData} fill="#111111" />
    </svg>
  );
};

const BuiltinEmulatorCard: React.FC<{
  t: I18nText;
  emu: BuiltinEmulatorSnapshot;
}> = ({ t, emu }) => {
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  useEffect(() => {
    if (emu.busyAction || !emu.lastError) {
      setDismissedError(null);
    }
  }, [emu.busyAction, emu.lastError]);

  const sendEmu = (action: string, extra: Record<string, unknown> = {}) => {
    vscode.postMessage({ type: 'emulatorAction', action, ...extra });
  };

  const isProvisioning = emu.provisionState === 'provisioning';
  const isReady = emu.provisionState === 'ready';
  const isRunning = emu.vmState === 'running';
  const isTransitioning = emu.vmState === 'starting' || emu.vmState === 'stopping';
  const busy = Boolean(emu.busyAction);

  let stateBadge = t.builtinEmuStateNotInstalled;
  let stateTone: 'neutral' | 'ok' | 'warn' | 'err' = 'neutral';
  if (isProvisioning) {
    stateBadge = `${t.builtinEmuStateProvisioning} ${emu.progress?.percent ?? 0}%`;
    stateTone = 'warn';
  } else if (emu.provisionState === 'checking') {
    stateBadge = t.builtinEmuStateChecking;
  } else if (emu.provisionState === 'error' || emu.vmState === 'error') {
    stateBadge = t.builtinEmuStateError;
    stateTone = 'err';
  } else if (isRunning) {
    stateBadge = emu.qemuPid > 0 ? `${t.builtinEmuStateRunning} · PID ${emu.qemuPid}` : t.builtinEmuStateRunning;
    stateTone = 'ok';
  } else if (emu.vmState === 'starting') {
    stateBadge = t.builtinEmuStateStarting;
    stateTone = 'warn';
  } else if (emu.vmState === 'stopping') {
    stateBadge = t.builtinEmuStateStopping;
    stateTone = 'warn';
  } else if (isReady) {
    stateBadge = t.builtinEmuStateStopped;
  }

  const speedText =
    emu.progress && emu.progress.speedBps > 0
      ? ` · ${(emu.progress.speedBps / 1048576).toFixed(1)} MB/s`
      : '';

  return (
    <div className="nl-emu-card">
      <div className="nl-emu-header">
        <div className="nl-emu-title-group">
          <div className="nl-emu-title-line">
            <span className="nl-emu-title-main">
              <EmulatorMobileIcon className="nl-emu-icon" />
              <strong>{t.builtinEmuTitle}</strong>
            </span>

            <span className="nl-emu-badge-group">
              {emu.preflight && (
                emu.preflight.accelReady ? (
                  <span
                    className="nl-emu-badge tone-ok"
                    title={`${emu.preflight.accelKind.toUpperCase()}: ${t.builtinEmuAccelReadyTooltip}`}
                  >
                    {emu.preflight.accelKind.toUpperCase()}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="nl-emu-badge tone-warn is-clickable"
                    disabled={busy}
                    onClick={() => sendEmu('setupAccel')}
                  >
                    <span className="codicon codicon-zap" />
                    <span>{t.builtinEmuAccelSetupBtn}</span>
                  </button>
                )
              )}

              <span className={`nl-emu-badge tone-${stateTone}`}>{stateBadge}</span>

              {isRunning && (
                <span className={`nl-emu-badge ${emu.mcTestInstalled ? 'tone-ok' : 'tone-warn'}`}>
                  {emu.mcTestInstalled ? t.builtinEmuMcReadyBadge : t.builtinEmuMcMissingBadge}
                </span>
              )}
            </span>
          </div>
          <small className="nl-emu-subtitle">{t.builtinEmuSubtitle}</small>
        </div>
      </div>

      {/* 存储目录行（尽量完整显示，超出宽度时由 CSS 在末尾显示 ...） */}
      <div className="nl-emu-dir-row">
        <span className="nl-emu-dir-text" title={emu.runtimeDir}>
          {t.builtinEmuDirLabel}: {emu.runtimeDir}
        </span>
        <button
          type="button"
          className="nl-emu-link-btn"
          disabled={busy || isRunning || isTransitioning}
          title={t.builtinEmuChangeDirTooltip}
          onClick={() => sendEmu('browseDir')}
        >
          {t.builtinEmuChangeDirBtn}
        </button>
      </div>

      {/* 部署进度条或一键部署按钮 */}
      {isProvisioning && emu.progress ? (
        <div className="nl-emu-progress-box">
          <div className="nl-emu-progress-bar">
            <div
              className="nl-emu-progress-fill"
              style={{ width: `${Math.min(100, Math.max(2, emu.progress.percent))}%` }}
            />
          </div>
          <div className="nl-emu-progress-meta">
            <span>
              {emu.progress.message}
              {speedText}
            </span>
            <button
              type="button"
              className="nl-emu-link-btn is-danger"
              onClick={() => sendEmu('cancelProvision')}
            >
              {t.builtinEmuCancelDeployBtn}
            </button>
          </div>
        </div>
      ) : !isReady ? (
        <button
          type="button"
          className="nl-mini-btn nl-emu-primary-btn"
          disabled={busy || emu.provisionState === 'checking'}
          onClick={() => sendEmu('provision')}
        >
          <span className="codicon codicon-cloud-download" />
          <span>{t.builtinEmuDeployBtn}</span>
        </button>
      ) : (
        <>
          {/* 已部署：机型硬件档位 + 右侧启动/停止模拟器按钮 */}
          <div className="nl-emu-spec-row">
            <label className="nl-emu-spec-label">{t.builtinEmuPresetLabel}</label>
            <NumberSelect<EmulatorDevicePreset>
              id="nl-emu-preset-select"
              className="nl-compact-select nl-emu-preset-dropdown"
              value={emu.preset}
              disabled={busy || isRunning || isTransitioning}
              title={isRunning || isTransitioning ? t.builtinEmuPresetLockedTooltip : undefined}
              options={[
                { value: 'low', label: t.builtinEmuPresetLow },
                { value: 'mid', label: t.builtinEmuPresetMid },
                { value: 'high', label: t.builtinEmuPresetHigh },
              ]}
              onChange={(nextPreset) => sendEmu('setPreset', { preset: nextPreset })}
            />

            {isRunning || emu.vmState === 'stopping' ? (
              <button
                type="button"
                className="nl-mini-btn nl-danger-btn nl-emu-launch-btn"
                disabled={busy}
                onClick={() => sendEmu('stop')}
              >
                <span className="codicon codicon-debug-stop" />
                <span>{t.builtinEmuStopBtn}</span>
              </button>
            ) : (
              <button
                type="button"
                className="nl-mini-btn nl-emu-primary-btn nl-emu-launch-btn"
                disabled={busy || isTransitioning}
                onClick={() => sendEmu('start')}
              >
                <span
                  className={`codicon ${
                    emu.vmState === 'starting' ? 'codicon-loading codicon-modifier-spin' : 'codicon-play'
                  }`}
                />
                <span>{t.builtinEmuStartBtn}</span>
              </button>
            )}
          </div>

          {/* 运行中辅助操作组 */}
          {isRunning && (
            <div className="nl-sub-actions">
              <button
                type="button"
                className="nl-mini-btn"
                title={emu.windowVisible && emu.gameRunning ? t.runtimeLogsOpenViewport : undefined}
                onClick={() => sendEmu('setWindowVisible', { visible: !emu.windowVisible })}
              >
                <span
                  className={`codicon ${
                    emu.windowVisible
                      ? emu.gameRunning
                        ? 'codicon-window'
                        : 'codicon-eye-closed'
                      : 'codicon-window'
                  }`}
                />
                <span>
                  {emu.windowVisible
                    ? emu.gameRunning
                      ? t.builtinEmuDockToTabBtn
                      : t.builtinEmuHideWindowBtn
                    : t.builtinEmuShowWindowBtn}
                </span>
              </button>

              <button
                type="button"
                className="nl-mini-btn"
                disabled={busy}
                title={t.builtinEmuInstallApkTooltip}
                onClick={() => sendEmu('installApk')}
              >
                <span className="codicon codicon-desktop-download" />
                <span>{t.builtinEmuInstallApkBtn}</span>
              </button>

              <button
                type="button"
                className="nl-mini-btn"
                disabled={busy}
                title={t.builtinEmuInstallConnectorTooltip}
                onClick={() => sendEmu('installConnector')}
              >
                <span className="codicon codicon-package" />
                <span>{t.builtinEmuInstallConnectorBtn}</span>
              </button>
            </div>
          )}
        </>
      )}

      {emu.lastError && emu.lastError !== dismissedError ? (
        <div className="nl-feedback-line is-error is-dismissible" role="alert">
          <span className="nl-feedback-text">{emu.lastError}</span>
          <button
            type="button"
            className="nl-feedback-close"
            title={t.dismissNotice}
            aria-label={t.dismissNotice}
            onClick={() => {
              setDismissedError(emu.lastError ?? null);
              sendEmu('clearError');
            }}
          >
            <span className="codicon codicon-close" />
          </button>
        </div>
      ) : null}
    </div>
  );
};

function extractEmbeddedPairUri(text: string): string | null {
  const match = /(?:mcdevbench|netherlink(?:-mcdk)?):\/\/pair\?[^\s"'<>]+/i.exec(text || '');
  return match ? match[0] : null;
}

function formatPairingAddressLabel(t: I18nText, item: NetherLinkPairingAddressItem): string {
  switch (item.kind) {
    case 'lan':
      return t.netherlinkAddrKindLan;
    case 'remote_vpn':
      return t.netherlinkAddrKindRemoteVpn;
    case 'public':
      return t.netherlinkAddrKindPublic;
    case 'emulator':
      return t.netherlinkAddrKindEmulator;
  }
}

function buildDisplayPairingAddressRows(
  pairing: NetherLinkStateSnapshot['pairing'],
): Array<NetherLinkPairingAddressItem & { rowKey: string }> {
  const source: NetherLinkPairingAddressItem[] =
    pairing?.addressItems && pairing.addressItems.length > 0
      ? pairing.addressItems
      : [
          ...(pairing?.address
            ? [
                {
                  address: pairing.address,
                  ip: pairing.address,
                  kind: 'lan' as const,
                },
              ]
            : []),
          {
            address: '10.0.2.2:47120',
            ip: '10.0.2.2',
            kind: 'emulator' as const,
          },
        ];

  const rows: Array<NetherLinkPairingAddressItem & { rowKey: string }> = [];

  const lanList = source.filter((item) => item.kind === 'lan');
  if (lanList.length > 0) {
    lanList.forEach((item, idx) => rows.push({ ...item, rowKey: `lan-${idx}-${item.address}` }));
  } else {
    rows.push({ rowKey: 'lan-empty', address: '', ip: '', kind: 'lan' });
  }

  const remoteList = source.filter((item) => item.kind === 'remote_vpn');
  if (remoteList.length > 0) {
    remoteList.forEach((item, idx) =>
      rows.push({ ...item, rowKey: `remote-${idx}-${item.address}` }),
    );
  } else {
    // 异地组网未启动时保留显示该行，中间地址框留空
    rows.push({ rowKey: 'remote-empty', address: '', ip: '', kind: 'remote_vpn' });
  }

  const publicList = source.filter((item) => item.kind === 'public');
  publicList.forEach((item, idx) =>
    rows.push({ ...item, rowKey: `public-${idx}-${item.address}` }),
  );

  const emuList = source.filter((item) => item.kind === 'emulator');
  if (emuList.length > 0) {
    emuList.forEach((item, idx) => rows.push({ ...item, rowKey: `emu-${idx}-${item.address}` }));
  } else {
    rows.push({
      rowKey: 'emu-default',
      address: '10.0.2.2:47120',
      ip: '10.0.2.2',
      kind: 'emulator',
    });
  }

  return rows;
}

const RemotePcNodeCard: React.FC<{
  t: I18nText;
  status: RemotePcAgentStatus | null | undefined;
  localDeviceName: string;
  busy: boolean;
  busyAction: string | null;
  onSendAction: (action: string, extra?: Record<string, unknown>) => void;
}> = ({ t, status, localDeviceName, busy, busyAction, onSendAction }) => {
  const [hostInput, setHostInput] = useState('');
  const [codeInput, setCodeInput] = useState('');
  const [nameInput, setNameInput] = useState(localDeviceName);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const nameFocusedRef = useRef(false);

  const configured = Boolean(status?.configured);
  const isOnline = configured && status?.linkState === 'online';
  const embeddedUri = extractEmbeddedPairUri(hostInput);
  const isUriInput = Boolean(embeddedUri);

  useEffect(() => {
    if (busyAction === 'pair-remote-pc' || busyAction === 'reconnect-remote-pc' || !status?.lastError) {
      setDismissedError(null);
    }
  }, [busyAction, status?.lastError]);

  // 未处于手动编辑焦点时，跟随全局设置中的本机名称同步显示
  useEffect(() => {
    if (!nameFocusedRef.current && localDeviceName) {
      setNameInput(localDeviceName);
    }
  }, [localDeviceName]);

  // 展开未接入卡片时，请求宿主自动检测系统剪贴板中是否有远程配对链接
  useEffect(() => {
    if (configured) {
      return;
    }
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (msg?.type === 'netherlinkClipboardPairUri' && typeof msg.uri === 'string' && msg.uri) {
        setHostInput((prev) => (prev.trim().length === 0 || msg.manual ? msg.uri : prev));
      }
    };
    window.addEventListener('message', onMessage);
    onSendAction('inspectClipboardPairingUri', { manual: false });
    return () => window.removeEventListener('message', onMessage);
  }, [configured]);

  const commitDeviceNameIfChanged = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setNameInput(localDeviceName);
      onSendAction('setRemoteDeviceName', { deviceName: '' });
      return;
    }
    if (trimmed !== localDeviceName) {
      onSendAction('setRemoteDeviceName', { deviceName: trimmed });
    }
  };

  let badgeLabel = t.remotePcStateOffline;
  let badgeTone: 'neutral' | 'ok' | 'warn' | 'err' = 'neutral';
  if (isOnline) {
    badgeLabel =
      typeof status?.rttMs === 'number'
        ? `${t.remotePcStateOnline} · ${status.rttMs}ms`
        : t.remotePcStateOnline;
    badgeTone = 'ok';
  } else if (configured) {
    badgeLabel = t.remotePcStateConnecting;
    badgeTone = 'warn';
  }

  const canSubmit =
    !busy &&
    hostInput.trim().length > 0 &&
    (isUriInput || codeInput.trim().length >= 4);

  const submitPair = () => {
    if (!canSubmit) {
      return;
    }
    const finalName = nameInput.trim() || localDeviceName;
    if (finalName && finalName !== localDeviceName) {
      onSendAction('setRemoteDeviceName', { deviceName: finalName });
    }
    onSendAction('pairRemotePc', {
      host: embeddedUri ?? hostInput.trim(),
      code: isUriInput ? undefined : codeInput.trim(),
      deviceName: finalName || undefined,
    });
  };

  return (
    <div className="nl-emu-card nl-remote-pc-card">
      <div className="nl-emu-header">
        <div className="nl-emu-title-group">
          <div className="nl-emu-title-line">
            <span className="nl-emu-title-main">
              <span className="codicon codicon-device-desktop nl-emu-icon" />
              <strong>{t.remotePcCardTitle}</strong>
            </span>
            <span className="nl-emu-badge-group">
              <span className={`nl-emu-badge tone-${badgeTone}`}>{badgeLabel}</span>
              {configured && isLivePhase(status?.gamePhase) && (
                <span className="nl-emu-badge tone-ok">
                  {status?.gamePhase === 'in_world' ? t.netherlinkInWorld : t.netherlinkLoadingWorld}
                  {status?.worldName ? ` · ${status.worldName}` : ''}
                </span>
              )}
            </span>
          </div>
          <small className="nl-emu-subtitle">{t.remotePcCardSubtitle}</small>
        </div>
      </div>

      {configured ? (
        <>
          <div className="nl-remote-pc-grid">
            <label className="nl-remote-pc-label" htmlFor="nl-remote-local-name">
              {t.remotePcLocalNameLabel}
            </label>
            <input
              id="nl-remote-local-name"
              type="text"
              className="nl-remote-pc-input"
              placeholder={t.remotePcNamePlaceholder}
              value={nameInput}
              disabled={busy}
              onFocus={() => {
                nameFocusedRef.current = true;
              }}
              onChange={(e) => setNameInput(e.target.value)}
              onBlur={(e) => {
                nameFocusedRef.current = false;
                commitDeviceNameIfChanged(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitDeviceNameIfChanged(nameInput);
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />
          </div>

          <div className="nl-remote-pc-meta">
            {status?.pairedPcName && (
              <div className="nl-emu-dir-row">
                <span className="nl-emu-dir-text">
                  {t.remotePcPairedMasterLabel}: {status.pairedPcName}
                  {status.endpoint ? ` (${status.endpoint.replace(/^nl\+tcp:\/\//i, '')})` : ''}
                </span>
              </div>
            )}
          </div>

          <div className="nl-sub-actions">
            {!isOnline && (
              <button
                type="button"
                className="nl-mini-btn nl-emu-primary-btn"
                disabled={busy}
                onClick={() => onSendAction('reconnectRemotePc')}
              >
                <span
                  className={`codicon ${
                    busyAction === 'reconnect-remote-pc'
                      ? 'codicon-loading codicon-modifier-spin'
                      : 'codicon-refresh'
                  }`}
                />
                <span>{t.remotePcReconnectBtn}</span>
              </button>
            )}
            <button
              type="button"
              className="nl-mini-btn nl-danger-btn"
              disabled={busy}
              onClick={() => onSendAction('disconnectRemotePc')}
            >
              <span className="codicon codicon-debug-disconnect" />
              <span>{t.remotePcDisconnectBtn}</span>
            </button>
          </div>
        </>
      ) : (
        <div className="nl-remote-pc-form">
          <div className="nl-remote-pc-grid">
            <label className="nl-remote-pc-label" htmlFor="nl-remote-local-name">
              {t.remotePcLocalNameLabel}
            </label>
            <input
              id="nl-remote-local-name"
              type="text"
              className="nl-remote-pc-input"
              placeholder={t.remotePcNamePlaceholder}
              value={nameInput}
              disabled={busy}
              onFocus={() => {
                nameFocusedRef.current = true;
              }}
              onChange={(e) => setNameInput(e.target.value)}
              onBlur={(e) => {
                nameFocusedRef.current = false;
                commitDeviceNameIfChanged(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitDeviceNameIfChanged(nameInput);
                  if (canSubmit) {
                    submitPair();
                  } else {
                    (e.target as HTMLInputElement).blur();
                  }
                }
              }}
            />

            <label className="nl-remote-pc-label" htmlFor="nl-remote-host-input">
              {t.remotePcHostLabel}
            </label>
            <input
              id="nl-remote-host-input"
              type="text"
              className="nl-remote-pc-input"
              placeholder={t.remotePcHostPlaceholder}
              value={hostInput}
              disabled={busy}
              onChange={(e) => setHostInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitPair();
                }
              }}
            />

            <label className="nl-remote-pc-label" htmlFor="nl-remote-code-input">
              {t.remotePcCodeLabel}
            </label>
            {isUriInput ? (
              <div className="nl-remote-pc-uri-hint">
                <span className="codicon codicon-check" />
                <span>{t.remotePcAutoDetectedLinkHint}</span>
              </div>
            ) : (
              <input
                id="nl-remote-code-input"
                type="text"
                className="nl-remote-pc-input nl-remote-pc-code-full"
                placeholder={t.remotePcCodePlaceholder}
                maxLength={16}
                value={codeInput}
                disabled={busy}
                onChange={(e) => setCodeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    submitPair();
                  }
                }}
              />
            )}
          </div>

          <button
            type="button"
            className="nl-mini-btn nl-emu-primary-btn"
            disabled={!canSubmit}
            onClick={submitPair}
          >
            <span
              className={`codicon ${
                busyAction === 'pair-remote-pc'
                  ? 'codicon-loading codicon-modifier-spin'
                  : 'codicon-plug'
              }`}
            />
            <span>{t.remotePcConnectBtn}</span>
          </button>
        </div>
      )}

      {status?.lastError &&
      !isOnline &&
      status.lastError !== dismissedError &&
      (configured || hostInput.trim().length > 0 || codeInput.trim().length > 0) ? (
        <div className="nl-feedback-line is-error is-dismissible" role="alert">
          <span className="nl-feedback-text">{status.lastError}</span>
          <button
            type="button"
            className="nl-feedback-close"
            title={t.dismissNotice}
            aria-label={t.dismissNotice}
            onClick={() => {
              setDismissedError(status.lastError ?? null);
              onSendAction('clearError');
            }}
          >
            <span className="codicon codicon-close" />
          </button>
        </div>
      ) : null}
    </div>
  );
};

export const NetherLinkSection: React.FC<Props> = ({ t, snapshot, revealRequest = null }) => {
  const [clusterOpen, setClusterOpen] = usePersistedBoolean('cluster.netherlink', false);
  const [emulatorPanelOpen, setEmulatorPanelOpen] = useState(false);
  const [remotePcPanelOpen, setRemotePcPanelOpen] = useState(false);
  const [copiedPairUri, setCopiedPairUri] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const lastRevealSeqRef = useRef(0);
  const detailsRef = useRef<HTMLDetailsElement>(null);

  const devices = snapshot?.devices ?? [];
  const activeDevice = pickActiveDevice(snapshot);
  const busy = Boolean(snapshot?.busyAction);
  const pairingOpen = Boolean(snapshot?.pairing?.open);
  const builtinEmu = snapshot?.builtinEmulator;
  const emuSupported = Boolean(builtinEmu?.supported);
  const remotePcStatus = snapshot?.remotePcAgent;
  const localDeviceName = snapshot?.localDeviceName || remotePcStatus?.deviceName || 'PC';

  // 三个子页面严格互斥：当宿主侧配对面板打开时，自动收起模拟器与远程设备接入面板
  useEffect(() => {
    if (pairingOpen) {
      setEmulatorPanelOpen(false);
      setRemotePcPanelOpen(false);
    }
  }, [pairingOpen]);

  const sendAction = (action: string, extra: Record<string, unknown> = {}) => {
    vscode.postMessage({ type: 'netherlinkAction', action, ...extra });
  };

  useEffect(() => {
    if (revealRequest && revealRequest.seq > lastRevealSeqRef.current) {
      lastRevealSeqRef.current = revealRequest.seq;
      setClusterOpen(true);
      if (revealRequest.mode === 'emulator' && emuSupported) {
        if (pairingOpen) {
          sendAction('closePairing');
        }
        setRemotePcPanelOpen(false);
        setEmulatorPanelOpen(true);
      } else if (revealRequest.mode === 'pair') {
        setEmulatorPanelOpen(false);
        setRemotePcPanelOpen(false);
        if (!pairingOpen) {
          sendAction('pair');
        }
      }
      const scrollTarget = () => {
        detailsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
      window.requestAnimationFrame(scrollTarget);
      const timer = window.setTimeout(scrollTarget, 240);
      return () => window.clearTimeout(timer);
    }
  }, [revealRequest, emuSupported, pairingOpen, setClusterOpen]);

  let statusText = t.netherlinkUnpaired;
  if (pairingOpen) {
    statusText = t.netherlinkPairingBadge;
  } else if (activeDevice) {
    if (activeDevice.online) {
      statusText =
        activeDevice.route === 'usb'
          ? t.netherlinkOnlineUsb
          : activeDevice.route === 'remote'
            ? t.netherlinkOnlineRemote
            : t.netherlinkOnlineLan;
    } else {
      statusText = t.netherlinkOffline;
    }
  }

  const onlineCount = devices.filter((d) => d.online).length;
  const extraOnlineSuffix = activeDevice && activeDevice.online && onlineCount > 1
    ? ` (+${onlineCount - 1})`
    : '';
  const subtitleText = activeDevice
    ? `${activeDevice.name}${extraOnlineSuffix} · ${statusText}`
    : statusText;

  return (
    <details
      ref={detailsRef}
      className="settings-cluster"
      open={clusterOpen}
      onToggle={(e) => {
        const nextOpen = e.currentTarget.open;
        setClusterOpen(nextOpen);
      }}
    >
      <summary
        onClick={() => {
          if (clusterOpen) {
            if (pairingOpen) {
              sendAction('closePairing');
            }
            setEmulatorPanelOpen(false);
            setRemotePcPanelOpen(false);
          }
        }}
      >
        <span className="settings-cluster-leading">
          <span className="settings-cluster-icon">
            <span className="codicon codicon-device-mobile"></span>
          </span>
          <span className="settings-cluster-copy">
            <strong>{t.netherlinkTitle}</strong>
            <small>{subtitleText}</small>
          </span>
        </span>
        <span className="settings-cluster-expand">
          <span className="codicon codicon-chevron-right"></span>
        </span>
      </summary>

      <div className="settings-cluster-content settings-cluster-stack nl-sidebar-body">
        {snapshot && !snapshot.available ? (
          <div className="nl-hint-card">{t.netherlinkMissingBinaryHint}</div>
        ) : (
          <>
            {/* 已配对设备列表（右侧直接调整画面刷新率或删除设备） */}
            {devices.length > 0 ? (
              <div className="nl-paired-list">
                {devices.map((dev) => {
                  const isSelected = activeDevice?.id === dev.id;
                  const devPhase = dev.game?.phase ?? 'none';
                  const devLive = dev.online && isLivePhase(devPhase);
                  const routeLabel = dev.online
                    ? dev.route === 'usb'
                      ? t.netherlinkOnlineUsb
                      : dev.route === 'remote'
                        ? t.netherlinkOnlineRemote
                        : t.netherlinkOnlineLan
                    : t.netherlinkOffline;
                  const rawDevCodecMode = sanitizeCodecMode(
                    snapshot?.deviceCodecModes?.[dev.id] ?? 'auto',
                  );
                  // 安卓模拟器与远程 Windows PC 节点均采用零延迟 MJPEG 帧流，不展示无效手机硬编选项
                  const isMjpegOnlyDevice = Boolean(dev.isEmulator || dev.isRemotePc);
                  const devCodecMode: NetherLinkStreamCodecMode =
                    isMjpegOnlyDevice && (rawDevCodecMode === 'h265' || rawDevCodecMode === 'h264')
                      ? 'mjpeg'
                      : rawDevCodecMode;
                  const codecOptions: Array<{ value: NetherLinkStreamCodecMode; label: string }> =
                    isMjpegOnlyDevice
                      ? [
                          { value: 'auto', label: t.netherlinkCodecAuto },
                          { value: 'mjpeg', label: 'MJPEG' },
                        ]
                      : [
                          { value: 'auto', label: t.netherlinkCodecAuto },
                          { value: 'h265', label: 'H.265' },
                          { value: 'h264', label: 'H.264' },
                          { value: 'mjpeg', label: 'MJPEG' },
                        ];
                  const devFps = sanitizeFpsOption(
                    snapshot?.deviceStreamFps?.[dev.id] ?? 0,
                  );
                  const activeStreamCodec = snapshot?.streamCodecs?.[dev.id];
                  const streamCodecBadge =
                    activeStreamCodec === 'h265'
                      ? 'H.265'
                      : activeStreamCodec === 'h264'
                        ? 'H.264'
                        : activeStreamCodec === 'mjpeg'
                          ? 'MJPEG'
                          : '';
                  return (
                    <div
                      key={dev.id}
                      role="radio"
                      tabIndex={0}
                      aria-checked={isSelected}
                      className={`nl-paired-item${isSelected ? ' is-selected' : ''}`}
                      onClick={() => sendAction('selectDevice', { deviceId: dev.id })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          sendAction('selectDevice', { deviceId: dev.id });
                        }
                      }}
                    >
                      <span className="nl-paired-radio" aria-hidden="true" />
                      {dev.isEmulator ? (
                        <EmulatorMobileIcon
                          className={`nl-paired-icon${dev.online ? ' is-online' : ''}`}
                        />
                      ) : (
                        <span
                          className={`codicon ${
                            dev.isRemotePc ? 'codicon-device-desktop' : 'codicon-device-mobile'
                          } nl-paired-icon${dev.online ? ' is-online' : ''}`}
                        />
                      )}
                      <div className="nl-paired-meta">
                        <span className="nl-paired-name" title={dev.name}>
                          {dev.name}
                        </span>
                        <small className={`nl-paired-sub${dev.online ? ' is-online' : ''}`}>
                          {routeLabel}
                          {devLive
                            ? ` · ${devPhase === 'in_world' ? t.netherlinkInWorld : t.netherlinkLoadingWorld}`
                            : ''}
                          {devLive && streamCodecBadge ? ` · ${streamCodecBadge}` : ''}
                        </small>
                      </div>

                      <div className="nl-device-stream-controls" onClick={(e) => e.stopPropagation()}>
                        {dev.agentOutdated && (
                          <button
                            type="button"
                            className="nl-connector-update-pill"
                            title={t.netherlinkConnectorUpdateTooltip}
                            onClick={(e) => {
                              e.stopPropagation();
                              sendAction('updateConnector', { deviceId: dev.id });
                            }}
                          >
                            <span className="codicon codicon-cloud-download" />
                            <span>{t.netherlinkConnectorUpdateBadge}</span>
                          </button>
                        )}

                        <NumberSelect<NetherLinkStreamCodecMode>
                          id={`nl-codec-${dev.id}`}
                          className="nl-compact-select nl-stream-mini-dropdown"
                          title={t.netherlinkCodecTooltip}
                          value={devCodecMode}
                          options={codecOptions}
                          onChange={(nextCodec) => {
                            sendAction('setStreamConfig', {
                              deviceId: dev.id,
                              codecMode: nextCodec,
                            });
                          }}
                        />

                        <NumberSelect<number>
                          id={`nl-fps-${dev.id}`}
                          className="nl-compact-select nl-stream-mini-dropdown"
                          title={t.netherlinkFpsTooltip}
                          value={devFps}
                          options={[
                            { value: 0, label: t.netherlinkFpsAuto },
                            { value: 60, label: '60 FPS' },
                            { value: 45, label: '45 FPS' },
                            { value: 30, label: '30 FPS' },
                            { value: 15, label: '15 FPS' },
                          ]}
                          onChange={(nextFps) => {
                            sendAction('setStreamConfig', {
                              deviceId: dev.id,
                              fps: nextFps,
                            });
                          }}
                        />
                      </div>

                      <button
                        type="button"
                        className="nl-paired-delete"
                        disabled={busy}
                        title={t.netherlinkPairRemoveDeviceTooltip}
                        onClick={(e) => {
                          e.stopPropagation();
                          sendAction('removeDevice', { deviceId: dev.id });
                        }}
                      >
                        <span className="codicon codicon-trash"></span>
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="nl-hint-card">{t.netherlinkNoDeviceHint}</div>
            )}

            {/* 同行三选一操作栏：添加设备 / 添加模拟器 / 作为远程设备接入（同时仅展开 1 个，展开后均显示“收起”） */}
            <div className={`nl-sub-actions nl-top-actions${emuSupported ? ' is-three' : ''}`}>
              {pairingOpen ? (
                <button
                  type="button"
                  className="nl-mini-btn is-active"
                  onClick={() => sendAction('closePairing')}
                >
                  <span className="codicon codicon-chevron-up"></span>
                  <span>{t.netherlinkPairCancelAddBtn}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="nl-mini-btn"
                  disabled={busy}
                  title={t.netherlinkPairAddDeviceBtn}
                  onClick={() => {
                    setEmulatorPanelOpen(false);
                    setRemotePcPanelOpen(false);
                    setCopiedPairUri(false);
                    sendAction('pair');
                  }}
                >
                  <span className="codicon codicon-add"></span>
                  <span>{t.netherlinkPairAddDeviceBtn}</span>
                </button>
              )}

              {emuSupported && (
                emulatorPanelOpen ? (
                  <button
                    type="button"
                    className="nl-mini-btn is-active"
                    onClick={() => setEmulatorPanelOpen(false)}
                  >
                    <span className="codicon codicon-chevron-up"></span>
                    <span>{t.netherlinkCancelAddEmulatorBtn}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="nl-mini-btn"
                    title={t.netherlinkAddEmulatorBtn}
                    onClick={() => {
                      if (pairingOpen) {
                        sendAction('closePairing');
                      }
                      setRemotePcPanelOpen(false);
                      setEmulatorPanelOpen(true);
                    }}
                  >
                    <span className="codicon codicon-add"></span>
                    <span>{t.netherlinkAddEmulatorBtn}</span>
                  </button>
                )
              )}

              {remotePcPanelOpen ? (
                <button
                  type="button"
                  className="nl-mini-btn is-active"
                  onClick={() => setRemotePcPanelOpen(false)}
                >
                  <span className="codicon codicon-chevron-up"></span>
                  <span>{t.netherlinkCancelRemotePcBtn}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="nl-mini-btn"
                  title={t.netherlinkRemotePcBtn}
                  onClick={() => {
                    if (pairingOpen) {
                      sendAction('closePairing');
                    }
                    setEmulatorPanelOpen(false);
                    setRemotePcPanelOpen(true);
                  }}
                >
                  <span
                    className={`codicon codicon-device-desktop${
                      remotePcStatus?.configured && remotePcStatus.linkState === 'online'
                        ? ' nl-btn-online-icon'
                        : ''
                    }`}
                  />
                  <span>{t.netherlinkRemotePcBtn}</span>
                </button>
              )}
            </div>

            {/* 1. 添加新设备配对面板（左二维码 + 右配对码与带独立复制按钮的分类 IP 栏 + 底部 APK/USB/远程配对链接） */}
            {pairingOpen && snapshot?.pairing && (
              <div className="nl-pairing-box">
                <div className="nl-qr-panel">
                  <div className="nl-pairing-hero">
                    {snapshot.pairing.qrRows && snapshot.pairing.qrRows.length > 0 && (
                      <div className="nl-pairing-qr-col">
                        <div className="nl-qr-wrap">
                          <QrMatrixSvg rows={snapshot.pairing.qrRows} />
                          <button
                            type="button"
                            className={`nl-qr-refresh-overlay${
                              snapshot.busyAction === 'pair' ? ' is-spinning' : ''
                            }`}
                            disabled={busy}
                            title={t.netherlinkRefreshQrTooltip}
                            aria-label={t.netherlinkRefreshQrTooltip}
                            onClick={() => sendAction('refreshQr')}
                          >
                            <span
                              className={`codicon ${
                                snapshot.busyAction === 'pair'
                                  ? 'codicon-loading codicon-modifier-spin'
                                  : 'codicon-refresh'
                              }`}
                            />
                          </button>
                        </div>
                        <div className="nl-pairing-qr-caption">{t.netherlinkPairScanQrHint}</div>
                      </div>
                    )}

                    <div className="nl-pairing-info-col">
                      <div className="nl-pairing-kv-grid">
                        {snapshot.pairing.code && (
                          <>
                            <span className="nl-pairing-kv-label">
                              {t.netherlinkPairCodeShortLabel}
                            </span>
                            <div className="nl-pairing-kv-box is-code">
                              {snapshot.pairing.code}
                            </div>
                            <button
                              type="button"
                              className="nl-pairing-kv-btn"
                              disabled={busy}
                              title={t.netherlinkRefreshQrTooltip}
                              aria-label={t.netherlinkRefreshQrTooltip}
                              onClick={() => sendAction('refreshQr')}
                            >
                              <span
                                className={`codicon ${
                                  snapshot.busyAction === 'pair'
                                    ? 'codicon-loading codicon-modifier-spin'
                                    : 'codicon-refresh'
                                }`}
                              />
                            </button>
                          </>
                        )}

                        {buildDisplayPairingAddressRows(snapshot.pairing).map((item) => {
                          const hasAddr = item.address.length > 0;
                          const isCopied = hasAddr && copiedAddr === item.address;
                          return (
                            <React.Fragment key={item.rowKey}>
                              <span className="nl-pairing-kv-label">
                                {formatPairingAddressLabel(t, item)}
                              </span>
                              <div
                                className={`nl-pairing-kv-box${hasAddr ? '' : ' is-empty'}`}
                                title={hasAddr ? item.address : undefined}
                              >
                                {item.address}
                              </div>
                              <button
                                type="button"
                                className="nl-pairing-kv-btn"
                                disabled={!hasAddr}
                                title={
                                  !hasAddr
                                    ? undefined
                                    : isCopied
                                      ? t.netherlinkAddrCopiedHint
                                      : `${t.netherlinkAddrCopyTooltip} (${item.address})`
                                }
                                aria-label={
                                  hasAddr
                                    ? `${t.netherlinkAddrCopyTooltip} ${item.address}`
                                    : formatPairingAddressLabel(t, item)
                                }
                                onClick={() => {
                                  if (!hasAddr) {
                                    return;
                                  }
                                  sendAction('copyText', { text: item.address });
                                  setCopiedAddr(item.address);
                                  window.setTimeout(() => {
                                    setCopiedAddr((cur) => (cur === item.address ? null : cur));
                                  }, 1500);
                                }}
                              >
                                <span
                                  className={`codicon ${isCopied ? 'codicon-check' : 'codicon-copy'}`}
                                />
                              </button>
                            </React.Fragment>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  <div className="nl-pairing-usb-row">
                    {snapshot.pairing.viaUsb && (
                      <div className="nl-pairing-usb-ok">
                        <span className="codicon codicon-check"></span>
                        <span>{t.netherlinkPairUsbSentHint}</span>
                      </div>
                    )}

                    {snapshot?.apkAvailable && (
                      <button
                        type="button"
                        className="nl-mini-btn"
                        disabled={busy}
                        onClick={() => sendAction('apk')}
                      >
                        <span className="codicon codicon-package"></span>
                        <span>{t.netherlinkApkBtn}</span>
                      </button>
                    )}

                    {snapshot.pairing.viaUsb ? (
                      <button
                        type="button"
                        className="nl-mini-btn"
                        disabled={busy}
                        onClick={() => sendAction('cancelUsbPair')}
                      >
                        <span className="codicon codicon-close"></span>
                        <span>{t.netherlinkPairUsbCancelBtn}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="nl-mini-btn"
                        disabled={busy}
                        onClick={() => sendAction('startUsbPair')}
                      >
                        <span className="codicon codicon-plug"></span>
                        <span>{t.netherlinkPairUsbActionBtn}</span>
                      </button>
                    )}

                    {(snapshot.pairing.shareUri || snapshot.pairing.uri) && (
                      <button
                        type="button"
                        className="nl-mini-btn"
                        disabled={busy}
                        title={t.netherlinkCopyPairUriTooltip}
                        onClick={() => {
                          sendAction('copyText', {
                            text: snapshot.pairing?.shareUri || snapshot.pairing?.uri,
                          });
                          setCopiedPairUri(true);
                          window.setTimeout(() => setCopiedPairUri(false), 2000);
                        }}
                      >
                        <span className={`codicon ${copiedPairUri ? 'codicon-check' : 'codicon-copy'}`} />
                        <span>{copiedPairUri ? t.netherlinkCopyPairUriDone : t.netherlinkCopyPairUriBtn}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* 2. 安卓模拟器部署与管理面板（与另外两个面板严格互斥） */}
            {!pairingOpen && emuSupported && emulatorPanelOpen && builtinEmu && (
              <BuiltinEmulatorCard
                t={t}
                emu={builtinEmu}
              />
            )}

            {/* 3. 作为远程设备接入面板（与另外两个面板严格互斥） */}
            {!pairingOpen && !emulatorPanelOpen && remotePcPanelOpen && (
              <RemotePcNodeCard
                t={t}
                status={remotePcStatus}
                localDeviceName={localDeviceName}
                busy={busy}
                busyAction={snapshot?.busyAction ?? null}
                onSendAction={sendAction}
              />
            )}
          </>
        )}
      </div>
    </details>
  );
};
