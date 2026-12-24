import React, { useEffect, useMemo, useRef } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { NetherLinkStateSnapshot, NetherLinkStreamCodecMode, NlkDeviceSummary } from '../types';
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

function sanitizeCodecMode(value?: string): NetherLinkStreamCodecMode {
  return value === 'h265' || value === 'h264' || value === 'mjpeg' ? value : 'auto';
}

function sanitizeFpsOption(value?: number): number {
  return value !== undefined && [0, 60, 45, 30, 15].includes(value) ? value : 0;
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
  const fallbackCodecMode = sanitizeCodecMode(snapshot?.streamCodecMode);
  const fallbackFps = sanitizeFpsOption(snapshot?.streamFps);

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
                  const devCodecMode = sanitizeCodecMode(
                    snapshot?.deviceCodecModes?.[dev.id] ?? fallbackCodecMode,
                  );
                  const devFps = sanitizeFpsOption(
                    snapshot?.deviceStreamFps?.[dev.id] ?? fallbackFps,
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

                      <div className="nl-device-stream-controls" onClick={(e) => e.stopPropagation()}>
                        <select
                          className="nl-device-refresh-select"
                          title={t.netherlinkCodecTooltip}
                          value={devCodecMode}
                          onChange={(e) => {
                            e.stopPropagation();
                            sendAction('setStreamConfig', {
                              deviceId: dev.id,
                              codecMode: e.target.value,
                            });
                          }}
                        >
                          <option value="auto">{t.netherlinkCodecAuto}</option>
                          <option value="h265">H.265</option>
                          <option value="h264">H.264</option>
                          <option value="mjpeg">MJPEG</option>
                        </select>

                        <select
                          className="nl-device-refresh-select"
                          title={t.netherlinkFpsTooltip}
                          value={String(devFps)}
                          onChange={(e) => {
                            e.stopPropagation();
                            sendAction('setStreamConfig', {
                              deviceId: dev.id,
                              fps: Number(e.target.value),
                            });
                          }}
                        >
                          <option value="0">{t.netherlinkFpsAuto}</option>
                          <option value="60">60 FPS</option>
                          <option value="45">45 FPS</option>
                          <option value="30">30 FPS</option>
                          <option value="15">15 FPS</option>
                        </select>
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
