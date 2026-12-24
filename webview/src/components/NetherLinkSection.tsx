import React, { useEffect, useMemo, useRef, useState } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import {
  BuiltinEmulatorSnapshot,
  EmulatorDevicePreset,
  NetherLinkStateSnapshot,
  NetherLinkStreamCodecMode,
  NlkDeviceSummary,
} from '../types';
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

const BuiltinEmulatorCard: React.FC<{
  t: I18nText;
  emu: BuiltinEmulatorSnapshot;
}> = ({ t, emu }) => {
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
              <span className="codicon codicon-vm-running nl-emu-icon" />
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
            <select
              className="nl-device-refresh-select nl-emu-preset-select"
              value={emu.preset}
              disabled={busy || isRunning || isTransitioning}
              title={isRunning || isTransitioning ? t.builtinEmuPresetLockedTooltip : undefined}
              onChange={(e) => sendEmu('setPreset', { preset: e.target.value as EmulatorDevicePreset })}
            >
              <option value="low">{t.builtinEmuPresetLow}</option>
              <option value="mid">{t.builtinEmuPresetMid}</option>
              <option value="high">{t.builtinEmuPresetHigh}</option>
            </select>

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
                className={`nl-mini-btn${emu.windowVisible ? ' is-active' : ''}`}
                onClick={() => sendEmu('setWindowVisible', { visible: !emu.windowVisible })}
              >
                <span className={`codicon ${emu.windowVisible ? 'codicon-eye-closed' : 'codicon-window'}`} />
                <span>{emu.windowVisible ? t.builtinEmuHideWindowBtn : t.builtinEmuShowWindowBtn}</span>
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

      {emu.lastError ? (
        <div className="nl-feedback-line is-error">{emu.lastError}</div>
      ) : null}
    </div>
  );
};

export const NetherLinkSection: React.FC<Props> = ({ t, snapshot, openPairSignal = 0 }) => {
  const [clusterOpen, setClusterOpen] = usePersistedBoolean('cluster.netherlink', false);
  const [emulatorPanelOpen, setEmulatorPanelOpen] = useState(false);
  const lastPairSignalRef = useRef(0);
  const detailsRef = useRef<HTMLDetailsElement>(null);

  const devices = snapshot?.devices ?? [];
  const activeDevice = pickActiveDevice(snapshot);
  const busy = Boolean(snapshot?.busyAction);
  const pairingOpen = Boolean(snapshot?.pairing?.open);
  const builtinEmu = snapshot?.builtinEmulator;
  const emuSupported = Boolean(builtinEmu?.supported);
  const fallbackCodecMode = sanitizeCodecMode(snapshot?.streamCodecMode);
  const fallbackFps = sanitizeFpsOption(snapshot?.streamFps);

  const sendAction = (action: string, extra: Record<string, unknown> = {}) => {
    vscode.postMessage({ type: 'netherlinkAction', action, ...extra });
  };

  useEffect(() => {
    if (openPairSignal > lastPairSignalRef.current) {
      lastPairSignalRef.current = openPairSignal;
      setClusterOpen(true);
      setEmulatorPanelOpen(false);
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
        if (!nextOpen) {
          if (pairingOpen) {
            sendAction('closePairing');
          }
          setEmulatorPanelOpen(false);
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
              !pairingOpen && !emulatorPanelOpen && <div className="nl-hint-card">{t.netherlinkNoDeviceHint}</div>
            )}

            {/* 操作行：添加设备（或取消添加） + 添加模拟器（或取消添加） */}
            <div className="nl-sub-actions nl-top-actions">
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
                  onClick={() => {
                    setEmulatorPanelOpen(false);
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
                    <span className="codicon codicon-close"></span>
                    <span>{t.netherlinkCancelAddEmulatorBtn}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="nl-mini-btn"
                    onClick={() => {
                      if (pairingOpen) {
                        sendAction('closePairing');
                      }
                      setEmulatorPanelOpen(true);
                    }}
                  >
                    <span className="codicon codicon-vm"></span>
                    <span>{t.netherlinkAddEmulatorBtn}</span>
                  </button>
                )
              )}
            </div>

            {/* 无弹窗内嵌二维码添加新设备面板（内含手机端 APK 导出与 USB 数据线配对切换） */}
            {pairingOpen && snapshot?.pairing && (
              <div className="nl-pairing-box">
                <div className="nl-qr-panel">
                  {snapshot.pairing.qrRows && snapshot.pairing.qrRows.length > 0 && (
                    <>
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
                        className="nl-mini-btn is-active"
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
                  </div>
                </div>
              </div>
            )}

            {/* 点击“添加模拟器”后展开的内置安卓模拟器部署与管理面板 */}
            {emuSupported && emulatorPanelOpen && builtinEmu && (
              <BuiltinEmulatorCard
                t={t}
                emu={builtinEmu}
              />
            )}
          </>
        )}
      </div>
    </details>
  );
};
