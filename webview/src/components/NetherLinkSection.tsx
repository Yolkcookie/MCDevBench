import React, { useEffect, useMemo, useRef } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { NetherLinkStateSnapshot, NlkDeviceSummary } from '../types';
import { vscode } from '../vscode';

interface Props {
  t: I18nText;
  snapshot: NetherLinkStateSnapshot | null;
  openPairSignal?: number;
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

function sanitizeRefreshOption(value?: number): number {
  return value !== undefined && [-1, 500, 1000, 1500].includes(value) ? value : -1;
}

const QrMatrixSvg: React.FC<{ rows: string[] }> = ({ rows }) => {
  const { totalSize, pathData } = useMemo(() => {
    const size = rows.length;
    const quiet = 3;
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

export const NetherLinkSection: React.FC<Props> = ({ t, snapshot, openPairSignal = 0 }) => {
  const [clusterOpen, setClusterOpen] = usePersistedBoolean('cluster.netherlink', false);
  const lastPairSignalRef = useRef(0);
  const detailsRef = useRef<HTMLDetailsElement>(null);

  const devices = snapshot?.devices ?? [];
  const activeDevice = pickActiveDevice(snapshot);
  const busy = Boolean(snapshot?.busyAction);
  const pairingOpen = Boolean(snapshot?.pairing?.open);
  const fallbackRefresh = sanitizeRefreshOption(snapshot?.autoRefreshMs);

  const sendAction = (action: string, extra: Record<string, unknown> = {}) => {
    vscode.postMessage({ type: 'netherlinkAction', action, ...extra });
  };

  useEffect(() => {
    if (openPairSignal > lastPairSignalRef.current) {
      lastPairSignalRef.current = openPairSignal;
      setClusterOpen(true);
      if (!pairingOpen) {
        sendAction('pair');
      }
      window.requestAnimationFrame(() => {
        detailsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }
  }, [openPairSignal, pairingOpen, setClusterOpen]);

  let statusText = t.netherlinkUnpaired;
  if (pairingOpen) {
    statusText = t.netherlinkPairingBadge;
  } else if (activeDevice) {
    if (activeDevice.online) {
      statusText = activeDevice.route === 'usb' ? t.netherlinkOnlineUsb : t.netherlinkOnlineLan;
    } else {
      statusText = t.netherlinkOffline;
    }
  }

  const subtitleText = activeDevice ? `${activeDevice.name} · ${statusText}` : statusText;

  return (
    <details
      ref={detailsRef}
      className="settings-cluster"
      open={clusterOpen}
      onToggle={(e) => {
        const nextOpen = e.currentTarget.open;
        setClusterOpen(nextOpen);
        if (!nextOpen && pairingOpen) {
          sendAction('closePairing');
        }
      }}
    >
      <summary>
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
                      : t.netherlinkOnlineLan
                    : t.netherlinkOffline;
                  const devRefresh = sanitizeRefreshOption(
                    snapshot?.deviceRefreshMs?.[dev.id] ?? fallbackRefresh,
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
                      <span
                        className={`codicon codicon-device-mobile nl-paired-icon${
                          dev.online ? ' is-online' : ''
                        }`}
                      />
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

                      <select
                        className="nl-device-refresh-select"
                        value={String(devRefresh)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          e.stopPropagation();
                          sendAction('setAutoRefresh', {
                            deviceId: dev.id,
                            intervalMs: Number(e.target.value),
                          });
                        }}
                      >
                        <option value="-1">{t.netherlinkRefreshAuto}</option>
                        <option value="500">{t.netherlinkRefresh05}</option>
                        <option value="1000">{t.netherlinkRefresh10}</option>
                        <option value="1500">{t.netherlinkRefresh15}</option>
                      </select>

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
              !pairingOpen && <div className="nl-hint-card">{t.netherlinkNoDeviceHint}</div>
            )}

            {/* 操作行：添加设备（或取消添加） + 手机端 APK */}
            <div className="nl-sub-actions">
              {pairingOpen ? (
                <button
                  type="button"
                  className="nl-mini-btn is-active"
                  onClick={() => sendAction('closePairing')}
                >
                  <span className="codicon codicon-close"></span>
                  <span>{t.netherlinkPairCancelAddBtn}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="nl-mini-btn"
                  disabled={busy}
                  onClick={() => sendAction('pair')}
                >
                  <span className="codicon codicon-add"></span>
                  <span>{t.netherlinkPairAddDeviceBtn}</span>
                </button>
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
            </div>

            {/* 无弹窗内嵌二维码添加新设备面板 */}
            {pairingOpen && snapshot?.pairing && (
              <div className="nl-pairing-box">
                <div className="nl-qr-panel">
                  {snapshot.pairing.qrRows && snapshot.pairing.qrRows.length > 0 && (
                    <>
                      <div className="nl-qr-wrap">
                        <QrMatrixSvg rows={snapshot.pairing.qrRows} />
                      </div>
                      <div className="nl-pairing-label">{t.netherlinkPairScanQrHint}</div>
                    </>
                  )}

                  {snapshot.pairing.code && (
                    <div className="nl-pairing-code-row">
                      <span className="nl-pairing-label">{t.netherlinkPairCodeLabel}:</span>
                      <strong className="nl-pairing-code-inline">{snapshot.pairing.code}</strong>
                    </div>
                  )}

                  <div className="nl-pairing-addrs">
                    {snapshot.pairing.address && <span>LAN: {snapshot.pairing.address}</span>}
                    <span>{t.netherlinkEmulatorAddrHint}</span>
                  </div>

                  <div className="nl-pairing-usb-row">
                    {snapshot.pairing.viaUsb && (
                      <div className="nl-pairing-usb-ok">
                        <span className="codicon codicon-check"></span>
                        <span>{t.netherlinkPairUsbSentHint}</span>
                      </div>
                    )}
                    <button
                      type="button"
                      className="nl-mini-btn"
                      disabled={busy}
                      onClick={() => sendAction('pair', { usb: true })}
                    >
                      <span className="codicon codicon-plug"></span>
                      <span>{t.netherlinkPairUsbActionBtn}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </details>
  );
};
