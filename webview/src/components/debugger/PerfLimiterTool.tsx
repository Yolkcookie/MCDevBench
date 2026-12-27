import React, { useEffect, useMemo, useRef, useState } from 'react';
import { I18nText } from '../../i18n';
import { PerfDevicePresetId, PerfProcessInfo, PerfScanSnapshot } from '../../types';
import { vscode } from '../../vscode';
import { EmulatorMobileIcon, TranslatorMobileIcon } from '../PlatformIcons';

interface Props {
  isActive?: boolean;
  t: I18nText;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) {
    return '0 MB';
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  return `${mb.toFixed(0)} MB`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) {
    return '0 B/s';
  }
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  if (bytesPerSec >= 1024) {
    return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  }
  return `${Math.round(bytesPerSec)} B/s`;
}

export const PerfLimiterTool: React.FC<Props> = ({ isActive = true, t }) => {
  const [snapshot, setSnapshot] = useState<PerfScanSnapshot>({
    supported: true,
    totalMemoryMB: 8192,
    logicalCores: 8,
    gpuHookAvailable: true,
    gpuHookPath: '',
    processes: [],
  });
  const [selectedPid, setSelectedPid] = useState<number | null>(null);
  const [applyError, setApplyError] = useState<string>('');

  // 本地滑块草稿值（保证拖动时零延迟丝滑响应）
  const [draftCpu, setDraftCpu] = useState<number>(50);
  const [draftGpu, setDraftGpu] = useState<number>(50);
  const [draftMemMB, setDraftMemMB] = useState<number>(2048);

  const cpuDebounceRef = useRef<number | null>(null);
  const gpuDebounceRef = useRef<number | null>(null);
  const memDebounceRef = useRef<number | null>(null);

  const clearAllDebounceTimers = () => {
    if (cpuDebounceRef.current !== null) {
      window.clearTimeout(cpuDebounceRef.current);
      cpuDebounceRef.current = null;
    }
    if (gpuDebounceRef.current !== null) {
      window.clearTimeout(gpuDebounceRef.current);
      gpuDebounceRef.current = null;
    }
    if (memDebounceRef.current !== null) {
      window.clearTimeout(memDebounceRef.current);
      memDebounceRef.current = null;
    }
  };

  useEffect(() => () => clearAllDebounceTimers(), []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (msg?.type === 'perfLimiterState' && msg.snapshot) {
        setSnapshot(msg.snapshot as PerfScanSnapshot);
      } else if (msg?.type === 'perfLimiterApplyResult' && msg.result) {
        if (msg.result.ok === false) {
          setApplyError(
            typeof msg.result.error === 'string' && msg.result.error.trim()
              ? msg.result.error
              : t.hostBridgeRequestFailed
          );
        } else {
          setApplyError('');
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [t.hostBridgeRequestFailed]);

  useEffect(() => {
    if (!isActive) {
      vscode.postMessage({ type: 'perfLimiterSubscribe', active: false });
      return;
    }
    vscode.postMessage({ type: 'perfLimiterSubscribe', active: true });
    return () => {
      vscode.postMessage({ type: 'perfLimiterSubscribe', active: false });
    };
  }, [isActive]);

  useEffect(() => {
    if (snapshot.processes.length === 0) {
      setSelectedPid(null);
      return;
    }
    if (selectedPid === null || !snapshot.processes.some((p) => p.pid === selectedPid)) {
      setSelectedPid(snapshot.processes[0].pid);
    }
  }, [snapshot.processes, selectedPid]);

  const activeProc: PerfProcessInfo | undefined = useMemo(
    () => snapshot.processes.find((p) => p.pid === selectedPid) ?? snapshot.processes[0],
    [snapshot.processes, selectedPid],
  );

  useEffect(() => {
    clearAllDebounceTimers();
  }, [activeProc?.pid]);

  // 切换选中进程或后端应用预设后同步滑块数值
  useEffect(() => {
    if (!activeProc) {
      return;
    }
    if (activeProc.cpuLimited && activeProc.cpuLimitPct > 0) {
      setDraftCpu(activeProc.cpuLimitPct);
    }
    if (activeProc.gpuLimited && activeProc.gpuLimitPct > 0) {
      setDraftGpu(activeProc.gpuLimitPct);
    }
    if (activeProc.memLimited && activeProc.memLimitBytes > 0) {
      setDraftMemMB(Math.max(512, Math.round(activeProc.memLimitBytes / (1024 * 1024))));
    }
  }, [
    activeProc?.pid,
    activeProc?.cpuLimited,
    activeProc?.cpuLimitPct,
    activeProc?.gpuLimited,
    activeProc?.gpuLimitPct,
    activeProc?.memLimited,
    activeProc?.memLimitBytes,
  ]);

  const sendSetLimit = (payload: {
    pid: number;
    cpuPercent?: number;
    gpuPercent?: number;
    memLimitMB?: number;
    ioLowPriority?: boolean;
  }) => {
    vscode.postMessage({
      type: 'perfLimiterSetLimit',
      ...payload,
    });
  };

  const applyPreset = (presetId: PerfDevicePresetId) => {
    if (!activeProc) {
      return;
    }
    clearAllDebounceTimers();
    vscode.postMessage({
      type: 'perfLimiterApplyPreset',
      pid: activeProc.pid,
      presetId,
    });
  };

  const maxMemSliderMB = Math.max(4096, Math.min(32768, Math.floor((snapshot.totalMemoryMB || 8192) / 256) * 256));
  const gpuSupportedOnTarget = snapshot.gpuHookAvailable && activeProc?.kind === 'pc_game';

  return (
    <div className="perf-limiter-workbench">
      {applyError && (
        <div className="native-profiler-error" role="alert">
          <span className="codicon codicon-error" />
          <span className="debug-error-text">{applyError}</span>
          <button
            type="button"
            className="debug-error-dismiss"
            title={t.dismissNotice}
            aria-label={t.dismissNotice}
            onClick={() => setApplyError('')}
          >
            <span className="codicon codicon-close" />
          </button>
        </div>
      )}
      {/* 顶部进程选择器栏 */}
      <section className="perf-card">
        <div className="perf-card-header">
          <span>{t.perfLimiterProcessListTitle}</span>
          <button
            type="button"
            className="btn-icon perf-refresh-btn"
            title={t.hostBridgeRefresh}
            onClick={() => vscode.postMessage({ type: 'perfLimiterScan' })}
          >
            <span className="codicon codicon-refresh" />
          </button>
        </div>

        {snapshot.processes.length === 0 ? (
          <div className="perf-empty-box">
            <span className="codicon codicon-info" />
            <span>{t.perfLimiterEmptyHint}</span>
          </div>
        ) : (
          <div className="perf-proc-grid">
            {snapshot.processes.map((proc) => {
              const isSelected = activeProc?.pid === proc.pid;
              const isEmu = proc.kind === 'android_emulator';
              const isTranslator = proc.kind === 'apk_translator';
              const anyLimited = proc.cpuLimited || proc.gpuLimited || proc.memLimited || proc.ioLimited;
              const kindLabel = isTranslator
                ? t.perfLimiterKindTranslator
                : isEmu
                  ? t.perfLimiterKindEmulator
                  : t.perfLimiterKindPc;
              return (
                <button
                  key={proc.pid}
                  type="button"
                  className={`perf-proc-item${isSelected ? ' is-selected' : ''}`}
                  onClick={() => setSelectedPid(proc.pid)}
                >
                  {isTranslator ? (
                    <TranslatorMobileIcon className="perf-proc-icon" />
                  ) : isEmu ? (
                    <EmulatorMobileIcon className="perf-proc-icon" />
                  ) : (
                    <span className="codicon codicon-device-desktop perf-proc-icon" />
                  )}
                  <div className="perf-proc-meta">
                    <div className="perf-proc-title-row">
                      <strong>{kindLabel}</strong>
                      <code>PID {proc.pid}</code>
                    </div>
                    <small title={proc.exePath || proc.name}>
                      CPU {proc.cpuUsage.toFixed(1)}% · GPU {proc.gpuUsage.toFixed(1)}% · {formatBytes(proc.memoryUsage)}
                    </small>
                  </div>
                  {anyLimited && (
                    <div className="perf-proc-badges">
                      {proc.cpuLimited && <span className="perf-badge is-cpu">CPU {proc.cpuLimitPct}%</span>}
                      {proc.gpuLimited && <span className="perf-badge is-gpu">GPU {proc.gpuLimitPct}%</span>}
                      {proc.memLimited && (
                        <span className="perf-badge is-mem">{Math.round(proc.memLimitBytes / 1048576)}M</span>
                      )}
                      {proc.ioLimited && <span className="perf-badge is-io">IO</span>}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {activeProc && (
        <>
          {/* 实时资源占用仪表 */}
          <section className="perf-card">
            <div className="perf-card-header">
              <span>{t.perfLimiterLiveMetricsTitle}</span>
              <code className="perf-exe-label" title={activeProc.exePath}>
                {activeProc.name} (PID {activeProc.pid})
              </code>
            </div>

            <div className="perf-bars-stack">
              <div className="perf-bar-row">
                <span className="perf-bar-name">CPU</span>
                <div className="perf-bar-track">
                  <div
                    className="perf-bar-fill is-cpu"
                    style={{ width: `${Math.min(100, Math.max(0, activeProc.cpuUsage))}%` }}
                  />
                </div>
                <span className="perf-bar-val">{activeProc.cpuUsage.toFixed(1)}%</span>
              </div>

              <div className="perf-bar-row">
                <span className="perf-bar-name">GPU</span>
                <div className="perf-bar-track">
                  <div
                    className="perf-bar-fill is-gpu"
                    style={{ width: `${Math.min(100, Math.max(0, activeProc.gpuUsage))}%` }}
                  />
                </div>
                <span className="perf-bar-val">{activeProc.gpuUsage.toFixed(1)}%</span>
              </div>
            </div>

            <div className="perf-stats-row">
              <div className="perf-stat-cell">
                <span>{t.perfLimiterMemUsage}</span>
                <strong>{formatBytes(activeProc.memoryUsage)}</strong>
              </div>
              <div className="perf-stat-cell">
                <span>{t.perfLimiterIoRead}</span>
                <strong>{formatSpeed(activeProc.ioReadBytes)}</strong>
              </div>
              <div className="perf-stat-cell">
                <span>{t.perfLimiterIoWrite}</span>
                <strong>{formatSpeed(activeProc.ioWriteBytes)}</strong>
              </div>
            </div>
          </section>

          {/* 一键模拟低配设备预设 */}
          <section className="perf-card">
            <div className="perf-card-header">
              <span>{t.perfLimiterPresetsTitle}</span>
            </div>
            <div className="perf-preset-grid">
              <button type="button" className="btn-secondary perf-preset-btn" onClick={() => applyPreset('extreme_low')}>
                <span className="codicon codicon-flame" />
                <span>{t.perfLimiterPresetExtremeLow}</span>
              </button>
              <button type="button" className="btn-secondary perf-preset-btn" onClick={() => applyPreset('mobile_2g')}>
                <span className="codicon codicon-device-mobile" />
                <span>{t.perfLimiterPresetMobile2G}</span>
              </button>
              <button type="button" className="btn-secondary perf-preset-btn" onClick={() => applyPreset('mobile_mid')}>
                <span className="codicon codicon-dashboard" />
                <span>{t.perfLimiterPresetMobileMid}</span>
              </button>
              <button
                type="button"
                className="btn-secondary perf-preset-btn is-reset"
                onClick={() => applyPreset('reset')}
              >
                <span className="codicon codicon-clear-all" />
                <span>{t.perfLimiterPresetReset}</span>
              </button>
            </div>
          </section>

          {/* 分项精细限流控制 */}
          <section className="perf-card">
            <div className="perf-card-header">
              <span>{t.perfLimiterControlsTitle}</span>
            </div>

            <div className="perf-controls-stack">
              {/* 1. CPU 限制 */}
              <div className="perf-control-item">
                <div className="perf-control-top">
                  <label className="perf-check-label">
                    <input
                      type="checkbox"
                      checked={activeProc.cpuLimited}
                      onChange={(e) => {
                        if (cpuDebounceRef.current !== null) {
                          window.clearTimeout(cpuDebounceRef.current);
                          cpuDebounceRef.current = null;
                        }
                        const enabled = e.target.checked;
                        sendSetLimit({
                          pid: activeProc.pid,
                          cpuPercent: enabled ? draftCpu : 0,
                        });
                      }}
                    />
                    <strong>{t.perfLimiterCpuLabel}</strong>
                  </label>
                  <div className="perf-slider-group">
                    <input
                      type="range"
                      min={5}
                      max={95}
                      step={5}
                      disabled={!activeProc.cpuLimited}
                      value={draftCpu}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setDraftCpu(val);
                        if (activeProc.cpuLimited) {
                          if (cpuDebounceRef.current) {
                            window.clearTimeout(cpuDebounceRef.current);
                          }
                          cpuDebounceRef.current = window.setTimeout(() => {
                            sendSetLimit({ pid: activeProc.pid, cpuPercent: val });
                          }, 260);
                        }
                      }}
                    />
                    <span className="perf-slider-val">{draftCpu}%</span>
                  </div>
                </div>
                <small className="perf-control-hint">{t.perfLimiterCpuHint}</small>
              </div>

              {/* 2. GPU 限制 */}
              <div className="perf-control-item">
                <div className="perf-control-top">
                  <label className="perf-check-label">
                    <input
                      type="checkbox"
                      disabled={!gpuSupportedOnTarget}
                      checked={activeProc.gpuLimited && gpuSupportedOnTarget}
                      onChange={(e) => {
                        if (gpuDebounceRef.current !== null) {
                          window.clearTimeout(gpuDebounceRef.current);
                          gpuDebounceRef.current = null;
                        }
                        const enabled = e.target.checked;
                        sendSetLimit({
                          pid: activeProc.pid,
                          gpuPercent: enabled ? draftGpu : 0,
                        });
                      }}
                    />
                    <strong>{t.perfLimiterGpuLabel}</strong>
                  </label>
                  <div className="perf-slider-group">
                    <input
                      type="range"
                      min={10}
                      max={95}
                      step={5}
                      disabled={!gpuSupportedOnTarget || !activeProc.gpuLimited}
                      value={draftGpu}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setDraftGpu(val);
                        if (activeProc.gpuLimited && gpuSupportedOnTarget) {
                          if (gpuDebounceRef.current) {
                            window.clearTimeout(gpuDebounceRef.current);
                          }
                          gpuDebounceRef.current = window.setTimeout(() => {
                            sendSetLimit({ pid: activeProc.pid, gpuPercent: val });
                          }, 260);
                        }
                      }}
                    />
                    <span className="perf-slider-val">{draftGpu}%</span>
                  </div>
                </div>
                <small className="perf-control-hint">
                  {!snapshot.gpuHookAvailable
                    ? t.perfLimiterGpuMissingDll
                    : activeProc.kind === 'apk_translator'
                      ? t.perfLimiterGpuTranslatorNote
                      : activeProc.kind === 'android_emulator'
                        ? t.perfLimiterGpuEmulatorNote
                        : `${t.perfLimiterGpuHint} ${t.perfLimiterGpuInWorldWarning}`}
                </small>
              </div>

              {/* 3. 内存限制 */}
              <div className="perf-control-item">
                <div className="perf-control-top">
                  <label className="perf-check-label">
                    <input
                      type="checkbox"
                      checked={activeProc.memLimited}
                      onChange={(e) => {
                        if (memDebounceRef.current !== null) {
                          window.clearTimeout(memDebounceRef.current);
                          memDebounceRef.current = null;
                        }
                        const enabled = e.target.checked;
                        sendSetLimit({
                          pid: activeProc.pid,
                          memLimitMB: enabled ? draftMemMB : 0,
                        });
                      }}
                    />
                    <strong>{t.perfLimiterMemLabel}</strong>
                  </label>
                  <div className="perf-slider-group">
                    <input
                      type="range"
                      min={512}
                      max={maxMemSliderMB}
                      step={256}
                      disabled={!activeProc.memLimited}
                      value={draftMemMB}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setDraftMemMB(val);
                        if (activeProc.memLimited) {
                          if (memDebounceRef.current) {
                            window.clearTimeout(memDebounceRef.current);
                          }
                          memDebounceRef.current = window.setTimeout(() => {
                            sendSetLimit({ pid: activeProc.pid, memLimitMB: val });
                          }, 320);
                        }
                      }}
                    />
                    <span className="perf-slider-val">{draftMemMB} MB</span>
                  </div>
                </div>
                <small className="perf-control-hint">{t.perfLimiterMemHint}</small>
              </div>

              {/* 4. 磁盘 IO 优先级限制 */}
              <div className="perf-control-item">
                <div className="perf-control-top">
                  <label className="perf-check-label">
                    <input
                      type="checkbox"
                      checked={activeProc.ioLimited}
                      onChange={(e) => {
                        sendSetLimit({
                          pid: activeProc.pid,
                          ioLowPriority: e.target.checked,
                        });
                      }}
                    />
                    <strong>{t.perfLimiterIoLabel}</strong>
                  </label>
                </div>
                <small className="perf-control-hint">{t.perfLimiterIoHint}</small>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
};
