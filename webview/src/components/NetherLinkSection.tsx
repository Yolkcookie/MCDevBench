import React, { useEffect, useMemo, useRef, useState } from 'react';
import { I18nText } from '../i18n';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import {
  ApkTranslatorJitMode,
  ApkTranslatorSnapshot,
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
import { formatNlkDeviceRouteLabel } from '../utils/netherlinkDeviceStatus';
import { NumberSelect } from './NumberSelect';
import {
  DragGripIcon,
  EmulatorMobileIcon,
  PackageCubeIcon,
  PowerOffIcon,
  TranslatorMobileIcon,
} from './PlatformIcons';

interface Props {
  t: I18nText;
  snapshot: NetherLinkStateSnapshot | null;
  revealRequest?: DeviceManagementRevealRequest | null;
}

function isLivePhase(phase?: string): boolean {
  return phase === 'launching' || phase === 'loading' || phase === 'in_world' || phase === 'reattaching';
}

function pickActiveDevice(
  devices: readonly NlkDeviceSummary[],
  selectedDeviceId?: string,
): NlkDeviceSummary | undefined {
  if (devices.length === 0) {
    return undefined;
  }
  const byId = devices.find((d) => d.id === selectedDeviceId);
  if (byId) {
    return byId;
  }
  return devices.find((d) => d.online) ?? devices[0];
}

function sanitizeCodecMode(value?: string): NetherLinkStreamCodecMode {
  return value === 'mjpeg' || value === 'h264' || value === 'h265' ? value : 'auto';
}

function sanitizeFpsOption(value?: number): number {
  return value !== undefined && [0, 15, 24, 30, 60].includes(value) ? value : 0;
}

function sanitizeMaxEdgeOption(value?: number): number {
  return value !== undefined && [0, 640, 960, 1280, 1920, 2560, 3840].includes(value) ? value : 0;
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

const ApkTranslatorCard: React.FC<{
  t: I18nText;
  trans: ApkTranslatorSnapshot;
}> = ({ t, trans }) => {
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  useEffect(() => {
    if (trans.busyAction || !trans.lastError) {
      setDismissedError(null);
    }
  }, [trans.busyAction, trans.lastError]);

  const sendTrans = (action: string, extra: Record<string, unknown> = {}) => {
    vscode.postMessage({ type: 'translatorAction', action, ...extra });
  };

  const busy = Boolean(trans.busyAction);
  const isEnabled = trans.daemonRunning || trans.online;
  const jitHelpBtnRef = useRef<HTMLButtonElement>(null);
  const jitHelpPopRef = useRef<HTMLDivElement>(null);
  const [jitHelpPos, setJitHelpPos] = useState<{
    top?: number;
    bottom?: number;
    right: number;
    width: number;
  } | null>(null);

  const updateJitHelpPosition = () => {
    const btnEl = jitHelpBtnRef.current;
    if (!btnEl) {
      return;
    }
    const btnRect = btnEl.getBoundingClientRect();
    const viewportW = document.documentElement.clientWidth || window.innerWidth;
    const viewportH = document.documentElement.clientHeight || window.innerHeight;
    const margin = 8;
    const right = Math.max(margin, Math.round(viewportW - btnRect.right));
    const maxAvailWidth = Math.max(168, Math.round(viewportW - right - margin));
    const width = Math.min(268, maxAvailWidth);
    const estHeight = jitHelpPopRef.current?.offsetHeight || 320;
    const spaceBelow = viewportH - btnRect.bottom;
    if (spaceBelow >= estHeight + 10 || btnRect.top < spaceBelow) {
      setJitHelpPos({ top: Math.round(btnRect.bottom + 6), right, width });
    } else {
      setJitHelpPos({
        bottom: Math.round(viewportH - btnRect.top + 6),
        right,
        width,
      });
    }
  };

  useEffect(() => {
    if (!jitHelpPos) {
      return;
    }
    const raf = requestAnimationFrame(() => updateJitHelpPosition());
    const handleViewportChange = () => updateJitHelpPosition();
    window.addEventListener('scroll', handleViewportChange, true);
    window.addEventListener('resize', handleViewportChange);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('scroll', handleViewportChange, true);
      window.removeEventListener('resize', handleViewportChange);
    };
  }, [Boolean(jitHelpPos)]);

  let stateBadge = t.builtinEmuStateStopped;
  let stateTone: 'neutral' | 'ok' | 'warn' | 'err' = 'neutral';
  if (!trans.hostBinaryReady) {
    stateBadge = t.apkTranslatorStateBinaryMissing;
    stateTone = 'err';
  } else if (trans.online) {
    stateBadge =
      trans.pid > 0
        ? `${t.builtinEmuStateRunning} · PID ${trans.pid}`
        : t.builtinEmuStateRunning;
    stateTone = 'ok';
  } else if (trans.daemonRunning || trans.busyAction === 'connect') {
    stateBadge = t.apkTranslatorStateConnecting;
    stateTone = 'warn';
  }

  return (
    <div className="nl-emu-card nl-translator-card">
      <div className="nl-emu-header">
        <div className="nl-emu-title-group">
          <div className="nl-emu-title-line">
            <span className="nl-emu-title-main">
              <TranslatorMobileIcon className="nl-emu-icon" />
              <strong>{t.apkTranslatorTitle}</strong>
            </span>

            <span className="nl-emu-badge-group">
              <span
                className={`nl-emu-badge ${trans.angleReady || trans.jitMode === 'nemc' ? 'tone-ok' : 'tone-warn'}`}
                title={
                  trans.angleReady
                    ? `${t.apkTranslatorAngleTooltip} (${trans.angleDir})`
                    : trans.jitMode === 'nemc'
                      ? t.apkTranslatorWglReadyTooltip
                      : undefined
                }
              >
                {trans.angleReady
                  ? t.apkTranslatorAngleReadyBadge
                  : trans.jitMode === 'nemc'
                    ? t.apkTranslatorWglReadyBadge
                    : t.apkTranslatorAngleMissingBadge}
              </span>

              <span className={`nl-emu-badge tone-${stateTone}`}>{stateBadge}</span>

              <span
                className={`nl-emu-badge ${trans.apkValid ? 'tone-ok' : 'tone-warn'}`}
                title={trans.apkValid ? trans.apkFileName : undefined}
              >
                {trans.apkValid ? t.builtinEmuMcReadyBadge : t.builtinEmuMcMissingBadge}
              </span>
            </span>
          </div>
          <small className="nl-emu-subtitle">{t.apkTranslatorSubtitle}</small>
        </div>
      </div>

      {/* 沙盒运行数据与 JIT 缓存目录行 */}
      <div className="nl-emu-dir-row">
        <span className="nl-emu-dir-text" title={trans.runtimeDir}>
          {t.builtinEmuDirLabel}: {trans.runtimeDir}
        </span>
        <button
          type="button"
          className="nl-emu-link-btn"
          disabled={busy || isEnabled || trans.gameRunning}
          title={t.apkTranslatorChangeDirTooltip}
          onClick={() => sendTrans('browseDir')}
        >
          {t.apkTranslatorChangeDirBtn}
        </button>
      </div>

      <div className="nl-emu-spec-row">
        <label className="nl-emu-spec-label">{t.apkTranslatorJitLabel}</label>
        <NumberSelect<ApkTranslatorJitMode>
          id="nl-translator-jit-select"
          className="nl-compact-select nl-emu-preset-dropdown"
          value={trans.jitMode}
          disabled={busy}
          title={trans.gameRunning ? t.apkTranslatorJitLockedTooltip : undefined}
          options={[
            { value: 'nemc', label: t.apkTranslatorJitNemc },
            { value: 'multi', label: t.apkTranslatorJitMulti },
            { value: 'single', label: t.apkTranslatorJitSingle },
          ]}
          onChange={(nextMode) => sendTrans('setJitMode', { jitMode: nextMode })}
        />
        <button
          ref={jitHelpBtnRef}
          type="button"
          className={`nl-jit-help-btn ${jitHelpPos ? 'is-active' : ''}`}
          aria-label={t.apkTranslatorJitHelpAria}
          onMouseEnter={updateJitHelpPosition}
          onMouseLeave={() => setJitHelpPos(null)}
          onFocus={updateJitHelpPosition}
          onBlur={() => setJitHelpPos(null)}
        >
          <span className="codicon codicon-question" />
        </button>
        {jitHelpPos && (
          <div
            ref={jitHelpPopRef}
            className="nl-jit-help-popover"
            role="tooltip"
            style={{
              right: `${jitHelpPos.right}px`,
              width: `${jitHelpPos.width}px`,
              ...(jitHelpPos.top !== undefined
                ? { top: `${jitHelpPos.top}px` }
                : { bottom: `${jitHelpPos.bottom}px` }),
            }}
          >
            <div className={`nl-jit-help-item ${trans.jitMode === 'nemc' ? 'is-current' : ''}`}>
              <div className="nl-jit-help-head">
                <strong>{t.apkTranslatorJitNemc}</strong>
                <span className="nl-jit-help-tag tone-fast">{t.apkTranslatorJitNemcTag}</span>
              </div>
              <div className="nl-jit-help-metrics">{t.apkTranslatorJitNemcMetrics}</div>
              <div className="nl-jit-help-desc">{t.apkTranslatorJitNemcDesc}</div>
            </div>

            <div className={`nl-jit-help-item ${trans.jitMode === 'multi' ? 'is-current' : ''}`}>
              <div className="nl-jit-help-head">
                <strong>{t.apkTranslatorJitMulti}</strong>
                <span className="nl-jit-help-tag tone-balanced">{t.apkTranslatorJitMultiTag}</span>
              </div>
              <div className="nl-jit-help-metrics">{t.apkTranslatorJitMultiMetrics}</div>
              <div className="nl-jit-help-desc">{t.apkTranslatorJitMultiDesc}</div>
            </div>

            <div className={`nl-jit-help-item ${trans.jitMode === 'single' ? 'is-current' : ''}`}>
              <div className="nl-jit-help-head">
                <strong>{t.apkTranslatorJitSingle}</strong>
                <span className="nl-jit-help-tag tone-safe">{t.apkTranslatorJitSingleTag}</span>
              </div>
              <div className="nl-jit-help-metrics">{t.apkTranslatorJitSingleMetrics}</div>
              <div className="nl-jit-help-desc">{t.apkTranslatorJitSingleDesc}</div>
            </div>

            <div className="nl-jit-help-footer">{t.apkTranslatorJitHelpFooter}</div>
          </div>
        )}

        {isEnabled ? (
          <button
            type="button"
            className="nl-mini-btn nl-danger-btn nl-emu-launch-btn"
            disabled={busy}
            onClick={() => sendTrans('disconnect')}
          >
            {trans.busyAction === 'disconnect' ? (
              <span className="codicon codicon-loading codicon-modifier-spin" />
            ) : (
              <PowerOffIcon size={12} />
            )}
            <span>{t.apkTranslatorDisableBtn}</span>
          </button>
        ) : (
          <button
            type="button"
            className="nl-mini-btn nl-emu-primary-btn nl-emu-launch-btn"
            disabled={
              busy ||
              !trans.apkValid ||
              !trans.hostBinaryReady ||
              (!trans.angleReady && trans.jitMode !== 'nemc')
            }
            title={!trans.apkValid ? t.apkTranslatorInstallGameTooltip : undefined}
            onClick={() => sendTrans('connect')}
          >
            <span
              className={`codicon ${
                trans.busyAction === 'connect'
                  ? 'codicon-loading codicon-modifier-spin'
                  : 'codicon-play'
              }`}
            />
            <span>{t.apkTranslatorEnableBtn}</span>
          </button>
        )}
      </div>

      <div className="nl-sub-actions">
        <button
          type="button"
          className="nl-mini-btn"
          disabled={busy || trans.gameRunning}
          title={t.apkTranslatorInstallGameTooltip}
          onClick={() => sendTrans('browseApk')}
        >
          <span
            className={`codicon ${
              trans.busyAction === 'installGame'
                ? 'codicon-loading codicon-modifier-spin'
                : 'codicon-desktop-download'
            }`}
          />
          <span>{t.apkTranslatorInstallGameBtn}</span>
        </button>

        <button
          type="button"
          className="nl-mini-btn"
          disabled={busy || trans.gameRunning}
          title={t.apkTranslatorClearCacheTooltip}
          onClick={() => sendTrans('clearCache')}
        >
          <span
            className={`codicon ${
              trans.busyAction === 'clearCache'
                ? 'codicon-loading codicon-modifier-spin'
                : 'codicon-clear-all'
            }`}
          />
          <span>{t.apkTranslatorClearCacheBtn}</span>
        </button>
      </div>

      {trans.lastError && trans.lastError !== dismissedError ? (
        <div className="nl-feedback-line is-error is-dismissible" role="alert">
          <span className="nl-feedback-text">{trans.lastError}</span>
          <button
            type="button"
            className="nl-feedback-close"
            title={t.dismissNotice}
            aria-label={t.dismissNotice}
            onClick={() => {
              setDismissedError(trans.lastError ?? null);
              sendTrans('clearError');
            }}
          >
            <span className="codicon codicon-close" />
          </button>
        </div>
      ) : null}
    </div>
  );
};

const BuiltinEmulatorCard: React.FC<{
  t: I18nText;
  emu: BuiltinEmulatorSnapshot;
}> = ({ t, emu }) => {
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<'start' | 'stop' | null>(null);

  useEffect(() => {
    vscode.postMessage({ type: 'emulatorAction', action: 'ensurePreflight' });
  }, []);

  useEffect(() => {
    if (emu.busyAction || !emu.lastError) {
      setDismissedError(null);
    }
  }, [emu.busyAction, emu.lastError]);

  useEffect(() => {
    setPendingConfirmAction(null);
  }, [emu.vmState, emu.busyAction]);

  useEffect(() => {
    if (!pendingConfirmAction) {
      return;
    }
    const timer = window.setTimeout(() => {
      setPendingConfirmAction(null);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [pendingConfirmAction]);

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
                className={`nl-mini-btn nl-danger-btn nl-emu-launch-btn${
                  pendingConfirmAction === 'stop' ? ' is-confirming' : ''
                }`}
                disabled={busy || emu.vmState === 'stopping'}
                onClick={() => {
                  if (pendingConfirmAction !== 'stop') {
                    setPendingConfirmAction('stop');
                    return;
                  }
                  setPendingConfirmAction(null);
                  sendEmu('stop');
                }}
              >
                {emu.vmState === 'stopping' || emu.busyAction === 'stop' ? (
                  <span className="codicon codicon-loading codicon-modifier-spin" />
                ) : (
                  <PowerOffIcon size={12} />
                )}
                <span>
                  {pendingConfirmAction === 'stop'
                    ? t.builtinEmuConfirmActionBtn
                    : t.builtinEmuStopBtn}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className={`nl-mini-btn nl-emu-primary-btn nl-emu-launch-btn${
                  pendingConfirmAction === 'start' ? ' is-confirming' : ''
                }`}
                disabled={busy || isTransitioning}
                onClick={() => {
                  if (pendingConfirmAction !== 'start') {
                    setPendingConfirmAction('start');
                    return;
                  }
                  setPendingConfirmAction(null);
                  sendEmu('start');
                }}
              >
                <span
                  className={`codicon ${
                    emu.vmState === 'starting' ? 'codicon-loading codicon-modifier-spin' : 'codicon-play'
                  }`}
                />
                <span>
                  {pendingConfirmAction === 'start'
                    ? t.builtinEmuConfirmActionBtn
                    : t.builtinEmuStartBtn}
                </span>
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
                <PackageCubeIcon size={12} />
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
  const [translatorPanelOpen, setTranslatorPanelOpen] = useState(false);
  const [emulatorPanelOpen, setEmulatorPanelOpen] = useState(false);
  const [remotePcPanelOpen, setRemotePcPanelOpen] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const [dragOrderedIds, setDragOrderedIds] = useState<string[] | null>(null);
  const [draggingDeviceId, setDraggingDeviceId] = useState<string | null>(null);
  const pairedListRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickUntilRef = useRef(0);
  const dragSessionRef = useRef<{
    pointerId: number;
    deviceId: string;
    startY: number;
    active: boolean;
    initialOrder: string[];
    currentOrder: string[];
  } | null>(null);
  const lastRevealSeqRef = useRef(0);
  const detailsRef = useRef<HTMLDetailsElement>(null);

  const rawDevices = snapshot?.devices ?? [];
  const devices = useMemo(() => {
    if (!dragOrderedIds || dragOrderedIds.length === 0 || rawDevices.length <= 1) {
      return rawDevices;
    }
    const byId = new Map(rawDevices.map((d) => [d.id, d]));
    const ordered: NlkDeviceSummary[] = [];
    for (const id of dragOrderedIds) {
      const matched = byId.get(id);
      if (matched) {
        ordered.push(matched);
        byId.delete(id);
      }
    }
    for (const rest of byId.values()) {
      ordered.push(rest);
    }
    return ordered;
  }, [rawDevices, dragOrderedIds]);

  useEffect(() => {
    if (!dragOrderedIds || dragSessionRef.current?.active) {
      return;
    }
    const incomingKey = rawDevices.map((d) => d.id).join('\0');
    const localKey = dragOrderedIds.join('\0');
    if (incomingKey === localKey || rawDevices.length !== dragOrderedIds.length) {
      setDragOrderedIds(null);
    }
  }, [rawDevices, dragOrderedIds]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const activeDevice = pickActiveDevice(devices, snapshot?.selectedDeviceId);
  const busy = Boolean(snapshot?.busyAction);
  const pairingOpen = Boolean(snapshot?.pairing?.open);
  const apkTranslator = snapshot?.apkTranslator;
  const translatorSupported = Boolean(apkTranslator?.supported);
  const translatorReady = Boolean(
    apkTranslator &&
      apkTranslator.hostBinaryReady &&
      apkTranslator.apkValid &&
      (apkTranslator.angleReady || apkTranslator.jitMode === 'nemc'),
  );
  const builtinEmu = snapshot?.builtinEmulator;
  const emuSupported = Boolean(builtinEmu?.supported);
  const emuReady = builtinEmu?.provisionState === 'ready';
  const remotePcStatus = snapshot?.remotePcAgent;
  const localDeviceName = snapshot?.localDeviceName || remotePcStatus?.deviceName || 'PC';
  const topActionCount = 2 + (translatorSupported ? 1 : 0) + (emuSupported ? 1 : 0);
  const topActionGridClass =
    topActionCount === 4 ? ' is-four' : topActionCount === 3 ? ' is-three' : '';

  // 四个子页面严格互斥：当宿主侧配对面板打开时，自动收起转译器、安卓模拟器与远程设备接入面板
  useEffect(() => {
    if (pairingOpen) {
      setTranslatorPanelOpen(false);
      setEmulatorPanelOpen(false);
      setRemotePcPanelOpen(false);
    }
  }, [pairingOpen]);

  const sendAction = (action: string, extra: Record<string, unknown> = {}) => {
    vscode.postMessage({ type: 'netherlinkAction', action, ...extra });
  };

  const handleDevicePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    deviceId: string,
  ) => {
    if (devices.length <= 1 || e.button !== 0 || busy) {
      return;
    }
    const targetEl = e.target as HTMLElement | null;
    if (
      targetEl?.closest(
        'button, select, input, .nl-device-stream-controls, .nl-paired-delete',
      )
    ) {
      return;
    }

    dragCleanupRef.current?.();
    const initialOrder = devices.map((d) => d.id);
    const session = {
      pointerId: e.pointerId,
      deviceId,
      startY: e.clientY,
      active: false,
      initialOrder,
      currentOrder: [...initialOrder],
    };
    dragSessionRef.current = session;

    const onPointerMove = (ev: PointerEvent) => {
      const cur = dragSessionRef.current;
      if (!cur || ev.pointerId !== cur.pointerId) {
        return;
      }
      if (!cur.active) {
        if (Math.abs(ev.clientY - cur.startY) < 5) {
          return;
        }
        cur.active = true;
        setDraggingDeviceId(cur.deviceId);
        setDragOrderedIds([...cur.currentOrder]);
      }
      ev.preventDefault();

      const container = pairedListRef.current;
      if (!container) {
        return;
      }
      const dragIdx = cur.currentOrder.indexOf(cur.deviceId);
      if (dragIdx < 0) {
        return;
      }
      const itemNodes = container.querySelectorAll<HTMLElement>('[data-device-id]');
      for (const node of itemNodes) {
        const overId = node.dataset.deviceId;
        if (!overId || overId === cur.deviceId) {
          continue;
        }
        const overIdx = cur.currentOrder.indexOf(overId);
        if (overIdx < 0) {
          continue;
        }
        const rect = node.getBoundingClientRect();
        const midY = rect.top + rect.height * 0.5;
        if (
          (dragIdx < overIdx && ev.clientY > midY) ||
          (dragIdx > overIdx && ev.clientY < midY)
        ) {
          const nextOrder = [...cur.currentOrder];
          nextOrder.splice(dragIdx, 1);
          nextOrder.splice(overIdx, 0, cur.deviceId);
          cur.currentOrder = nextOrder;
          setDragOrderedIds(nextOrder);
          break;
        }
      }
    };

    const onPointerEnd = (ev: PointerEvent) => {
      const cur = dragSessionRef.current;
      if (!cur || ev.pointerId !== cur.pointerId) {
        return;
      }
      cleanupListeners();
      dragSessionRef.current = null;
      if (cur.active) {
        suppressClickUntilRef.current = Date.now() + 260;
        setDraggingDeviceId(null);
        if (cur.currentOrder.join('\0') !== cur.initialOrder.join('\0')) {
          setDragOrderedIds([...cur.currentOrder]);
          sendAction('reorderDevices', { deviceIds: cur.currentOrder });
        } else {
          setDragOrderedIds(null);
        }
      }
    };

    const cleanupListeners = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      if (dragCleanupRef.current === cleanupListeners) {
        dragCleanupRef.current = null;
      }
    };

    dragCleanupRef.current = cleanupListeners;
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
  };

  useEffect(() => {
    if (revealRequest && revealRequest.seq > lastRevealSeqRef.current) {
      lastRevealSeqRef.current = revealRequest.seq;
      setClusterOpen(true);
      if (revealRequest.mode === 'translator' && translatorSupported) {
        if (pairingOpen) {
          sendAction('closePairing');
        }
        setEmulatorPanelOpen(false);
        setRemotePcPanelOpen(false);
        setTranslatorPanelOpen(true);
      } else if (revealRequest.mode === 'emulator' && emuSupported) {
        if (pairingOpen) {
          sendAction('closePairing');
        }
        setTranslatorPanelOpen(false);
        setRemotePcPanelOpen(false);
        setEmulatorPanelOpen(true);
      } else if (revealRequest.mode === 'pair') {
        setTranslatorPanelOpen(false);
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
  }, [revealRequest, translatorSupported, emuSupported, pairingOpen, setClusterOpen]);

  let statusText = t.netherlinkUnpaired;
  if (pairingOpen) {
    statusText = t.netherlinkPairingBadge;
  } else if (activeDevice) {
    statusText = formatNlkDeviceRouteLabel(activeDevice, snapshot, t);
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
            setTranslatorPanelOpen(false);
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
            {/* 已配对设备列表（支持按住上下拖拽排序，右侧直接调整画面刷新率或删除设备） */}
            {devices.length > 0 ? (
              <div
                ref={pairedListRef}
                className={`nl-paired-list${draggingDeviceId ? ' is-reordering' : ''}`}
              >
                {devices.map((dev) => {
                  const isSelected = activeDevice?.id === dev.id;
                  const isDragging = draggingDeviceId === dev.id;
                  const isDraggable = devices.length > 1 && !busy;
                  const devPhase = dev.game?.phase ?? 'none';
                  const devLive = dev.online && isLivePhase(devPhase);
                  const routeLabel = formatNlkDeviceRouteLabel(dev, snapshot, t);
                  const rawDevCodecMode = sanitizeCodecMode(
                    snapshot?.deviceCodecModes?.[dev.id] ?? 'auto',
                  );
                  // APK 动态转译器、安卓模拟器与远程 Windows PC 节点均采用零延迟 MJPEG 帧流，不展示无效手机硬编选项
                  const isMjpegOnlyDevice = Boolean(
                    dev.isEmulator || dev.isRemotePc || dev.isApkTranslator,
                  );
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
                          { value: 'mjpeg', label: 'MJPEG' },
                          { value: 'h264', label: 'H.264' },
                          { value: 'h265', label: 'H.265' },
                        ];
                  const devFps = sanitizeFpsOption(
                    snapshot?.deviceStreamFps?.[dev.id] ?? 0,
                  );
                  const devMaxEdge = sanitizeMaxEdgeOption(
                    snapshot?.deviceStreamMaxEdge?.[dev.id] ?? 0,
                  );
                  const activeStreamCodec = snapshot?.streamCodecs?.[dev.id];
                  const usesNativeWindow =
                    dev.usesNativeWindow ??
                    Boolean(
                      (snapshot?.nativeViewportSupported ?? true) &&
                        (dev.isApkTranslator || dev.isEmulator),
                    );
                  const showStreamDropdowns = !usesNativeWindow;
                  const streamCodecBadge = !showStreamDropdowns
                    ? ''
                    : activeStreamCodec === 'h265'
                      ? 'H.265'
                      : activeStreamCodec === 'h264'
                        ? 'H.264'
                        : activeStreamCodec === 'mjpeg'
                          ? 'MJPEG'
                          : '';
                  return (
                    <div
                      key={dev.id}
                      data-device-id={dev.id}
                      role="radio"
                      tabIndex={0}
                      aria-checked={isSelected}
                      className={`nl-paired-item${isSelected ? ' is-selected' : ''}${
                        isDraggable ? ' is-draggable' : ''
                      }${isDragging ? ' is-dragging' : ''}`}
                      onPointerDown={(e) => handleDevicePointerDown(e, dev.id)}
                      onClick={(e) => {
                        if (Date.now() < suppressClickUntilRef.current) {
                          e.preventDefault();
                          e.stopPropagation();
                          return;
                        }
                        sendAction('selectDevice', { deviceId: dev.id });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          sendAction('selectDevice', { deviceId: dev.id });
                        }
                      }}
                    >
                      <span
                        className={`nl-paired-grip${isDraggable ? '' : ' is-disabled'}`}
                        aria-hidden="true"
                      >
                        <DragGripIcon />
                      </span>
                      {dev.isApkTranslator ? (
                        <TranslatorMobileIcon
                          className={`nl-paired-icon${dev.online ? ' is-online' : ''}`}
                        />
                      ) : dev.isEmulator ? (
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

                      {(Boolean(dev.agentOutdated) || showStreamDropdowns) && (
                        <div
                          className={`nl-device-stream-controls${
                            showStreamDropdowns ? '' : ' is-update-only'
                          }`}
                          onClick={(e) => e.stopPropagation()}
                        >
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

                          {showStreamDropdowns && (
                            <>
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
                                  { value: 15, label: '15FPS' },
                                  { value: 24, label: '24FPS' },
                                  { value: 30, label: '30FPS' },
                                  { value: 60, label: '60FPS' },
                                ]}
                                onChange={(nextFps) => {
                                  sendAction('setStreamConfig', {
                                    deviceId: dev.id,
                                    fps: nextFps,
                                  });
                                }}
                              />

                              <NumberSelect<number>
                                id={`nl-res-${dev.id}`}
                                className="nl-compact-select nl-stream-mini-dropdown is-res-dropdown"
                                title={t.netherlinkResolutionTooltip}
                                value={devMaxEdge}
                                options={[
                                  { value: 0, label: t.netherlinkResolutionAuto },
                                  { value: 640, label: '360P' },
                                  { value: 960, label: '540P' },
                                  { value: 1280, label: '720P' },
                                  { value: 1920, label: '1080P' },
                                  { value: 2560, label: '1440P-2K' },
                                  { value: 3840, label: '2160P-4K' },
                                ]}
                                onChange={(nextMaxEdge) => {
                                  sendAction('setStreamConfig', {
                                    deviceId: dev.id,
                                    maxEdge: nextMaxEdge,
                                  });
                                }}
                              />
                            </>
                          )}
                        </div>
                      )}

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

            {/* 同行四等宽互斥操作栏：添加设备 / 添加转译器 / 添加模拟器 / 作为远程设备接入（同时仅展开 1 个，展开后均显示“收起”） */}
            <div className={`nl-sub-actions nl-top-actions${topActionGridClass}`}>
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
                    setTranslatorPanelOpen(false);
                    setEmulatorPanelOpen(false);
                    setRemotePcPanelOpen(false);
                    sendAction('pair');
                  }}
                >
                  <span className="codicon codicon-add"></span>
                  <span>{t.netherlinkPairAddDeviceBtn}</span>
                </button>
              )}

              {translatorSupported && (
                translatorPanelOpen ? (
                  <button
                    type="button"
                    className="nl-mini-btn is-active"
                    onClick={() => setTranslatorPanelOpen(false)}
                  >
                    <span className="codicon codicon-chevron-up"></span>
                    <span>{t.netherlinkCancelAddTranslatorBtn}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="nl-mini-btn"
                    title={translatorReady ? t.netherlinkManageTranslatorBtn : t.netherlinkAddTranslatorBtn}
                    onClick={() => {
                      if (pairingOpen) {
                        sendAction('closePairing');
                      }
                      setEmulatorPanelOpen(false);
                      setRemotePcPanelOpen(false);
                      setTranslatorPanelOpen(true);
                    }}
                  >
                    <span className={`codicon ${translatorReady ? 'codicon-settings-gear' : 'codicon-add'}`}></span>
                    <span>{translatorReady ? t.netherlinkManageTranslatorBtn : t.netherlinkAddTranslatorBtn}</span>
                  </button>
                )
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
                    title={emuReady ? t.netherlinkManageEmulatorBtn : t.netherlinkAddEmulatorBtn}
                    onClick={() => {
                      if (pairingOpen) {
                        sendAction('closePairing');
                      }
                      setTranslatorPanelOpen(false);
                      setRemotePcPanelOpen(false);
                      setEmulatorPanelOpen(true);
                    }}
                  >
                    <span className={`codicon ${emuReady ? 'codicon-settings-gear' : 'codicon-add'}`}></span>
                    <span>{emuReady ? t.netherlinkManageEmulatorBtn : t.netherlinkAddEmulatorBtn}</span>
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
                    setTranslatorPanelOpen(false);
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
                        <PackageCubeIcon size={12} />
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
                            notify: t.netherlinkCopyPairUriDone,
                          });
                        }}
                      >
                        <span className="codicon codicon-copy" />
                        <span>{t.netherlinkCopyPairUriBtn}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* 2. APK 动态转译器配置与管理面板（与另外三个面板严格互斥） */}
            {!pairingOpen && translatorSupported && translatorPanelOpen && apkTranslator && (
              <ApkTranslatorCard
                t={t}
                trans={apkTranslator}
              />
            )}

            {/* 3. 安卓模拟器部署与管理面板（与另外三个面板严格互斥） */}
            {!pairingOpen && !translatorPanelOpen && emuSupported && emulatorPanelOpen && builtinEmu && (
              <BuiltinEmulatorCard
                t={t}
                emu={builtinEmu}
              />
            )}

            {/* 4. 作为远程设备接入面板（与另外三个面板严格互斥） */}
            {!pairingOpen && !translatorPanelOpen && !emulatorPanelOpen && remotePcPanelOpen && (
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
