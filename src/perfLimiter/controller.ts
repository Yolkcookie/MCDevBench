import * as vscode from 'vscode';
import {
    removeNativePerfLimit,
    scanNativePerfProcesses,
    setNativePerfLimit,
} from './nativeBinding';
import { PERF_DEVICE_PRESETS, PerfDevicePresetId } from './types';

export class PerfLimiterController {
    private pollTimer?: NodeJS.Timeout;
    private activeWebview?: vscode.Webview;
    private panelVisible = true;
    private pollingWanted = false;
    private scanInFlight = false;
    private disposed = false;

    constructor(private readonly extensionPath: string) {}

    public setPanelVisible(visible: boolean): void {
        this.panelVisible = visible;
        this.reconcilePolling();
        if (visible && this.pollingWanted) {
            void this.pushSnapshot();
        }
    }

    public async handleMessage(webview: vscode.Webview, message: any): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.activeWebview = webview;
        const type = typeof message?.type === 'string' ? message.type : '';

        if (type === 'perfLimiterSubscribe') {
            this.pollingWanted = Boolean(message.active);
            this.reconcilePolling();
            if (this.pollingWanted) {
                await this.pushSnapshot();
            }
            return;
        }

        if (type === 'perfLimiterScan') {
            await this.pushSnapshot();
            return;
        }

        if (type === 'perfLimiterSetLimit') {
            const pid = Number(message.pid) || 0;
            if (pid <= 0) {
                return;
            }
            const res = await setNativePerfLimit(this.extensionPath, {
                pid,
                cpuPercent: typeof message.cpuPercent === 'number' ? message.cpuPercent : undefined,
                gpuPercent: typeof message.gpuPercent === 'number' ? message.gpuPercent : undefined,
                memLimitMB: typeof message.memLimitMB === 'number' ? message.memLimitMB : undefined,
                ioLowPriority: typeof message.ioLowPriority === 'boolean' ? message.ioLowPriority : undefined,
            });
            await webview.postMessage({
                type: 'perfLimiterApplyResult',
                result: res,
            });
            await this.pushSnapshot();
            return;
        }

        if (type === 'perfLimiterRemoveLimit') {
            const pid = Number(message.pid) || 0;
            if (pid <= 0) {
                return;
            }
            await removeNativePerfLimit(this.extensionPath, pid);
            await this.pushSnapshot();
            return;
        }

        if (type === 'perfLimiterApplyPreset') {
            const pid = Number(message.pid) || 0;
            const presetId = String(message.presetId || '') as PerfDevicePresetId;
            if (pid <= 0) {
                return;
            }
            if (presetId === 'reset') {
                await removeNativePerfLimit(this.extensionPath, pid);
                await this.pushSnapshot();
                return;
            }
            const preset = PERF_DEVICE_PRESETS[presetId];
            if (!preset) {
                return;
            }
            const snap = await scanNativePerfProcesses(this.extensionPath);
            const targetProc = snap.processes.find(p => p.pid === pid);
            // GPU Hook 仅对加载了 opengl32.dll 的 PC 游戏进程默认启用预设，避免对非 OpenGL 后端模拟器误报失败
            const applyGpu = snap.gpuHookAvailable && targetProc?.kind === 'pc_game';
            const res = await setNativePerfLimit(this.extensionPath, {
                pid,
                cpuPercent: preset.cpuPercent,
                gpuPercent: applyGpu ? preset.gpuPercent : 0,
                memLimitMB: preset.memLimitMB,
                ioLowPriority: preset.ioLowPriority,
            });
            await webview.postMessage({
                type: 'perfLimiterApplyResult',
                result: res,
            });
            await this.pushSnapshot();
        }
    }

    public async disposeAsync(): Promise<void> {
        this.disposed = true;
        this.pollingWanted = false;
        this.activeWebview = undefined;
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    private reconcilePolling(): void {
        const shouldPoll = !this.disposed && this.pollingWanted && this.panelVisible;
        if (shouldPoll && !this.pollTimer) {
            this.pollTimer = setInterval(() => {
                void this.pushSnapshot();
            }, 1000);
            this.pollTimer.unref?.();
        } else if (!shouldPoll && this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    private async pushSnapshot(): Promise<void> {
        if (this.disposed || this.scanInFlight || !this.activeWebview) {
            return;
        }
        this.scanInFlight = true;
        try {
            const snapshot = await scanNativePerfProcesses(this.extensionPath);
            await this.activeWebview.postMessage({
                type: 'perfLimiterState',
                snapshot,
            });
        } finally {
            this.scanInFlight = false;
        }
    }
}
