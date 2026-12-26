export type PerfProcessKind = 'pc_game' | 'android_emulator' | 'apk_translator';

export interface PerfProcessInfo {
    pid: number;
    name: string;
    kind: PerfProcessKind;
    exePath: string;
    cpuUsage: number;
    gpuUsage: number;
    memoryUsage: number;
    ioReadBytes: number;
    ioWriteBytes: number;
    cpuLimited: boolean;
    gpuLimited: boolean;
    memLimited: boolean;
    ioLimited: boolean;
    cpuLimitPct: number;
    gpuLimitPct: number;
    memLimitBytes: number;
}

export interface PerfScanSnapshot {
    supported: boolean;
    totalMemoryMB: number;
    logicalCores: number;
    gpuHookAvailable: boolean;
    gpuHookPath: string;
    processes: PerfProcessInfo[];
}

export interface PerfLimitUpdateInput {
    pid: number;
    cpuPercent?: number; // -1 不修改，0 解除，1..99 限制百分比
    gpuPercent?: number; // -1 不修改，0 解除，1..99 限制百分比
    memLimitMB?: number; // -1 不修改，0 解除，>0 限制 MB
    ioLowPriority?: boolean;
}

export interface PerfLimitApplyResult {
    ok: boolean;
    pid: number;
    cpuOk: boolean;
    gpuOk: boolean;
    memOk: boolean;
    ioOk: boolean;
    error?: string;
}

export type PerfDevicePresetId = 'extreme_low' | 'mobile_2g' | 'mobile_mid' | 'reset';

export interface PerfDevicePresetDefinition {
    id: PerfDevicePresetId;
    cpuPercent: number;
    gpuPercent: number;
    memLimitMB: number;
    ioLowPriority: boolean;
}

export const PERF_DEVICE_PRESETS: Record<Exclude<PerfDevicePresetId, 'reset'>, PerfDevicePresetDefinition> = {
    extreme_low: {
        id: 'extreme_low',
        cpuPercent: 25,
        gpuPercent: 25,
        memLimitMB: 1536,
        ioLowPriority: true,
    },
    mobile_2g: {
        id: 'mobile_2g',
        cpuPercent: 35,
        gpuPercent: 40,
        memLimitMB: 2048,
        ioLowPriority: true,
    },
    mobile_mid: {
        id: 'mobile_mid',
        cpuPercent: 50,
        gpuPercent: 65,
        memLimitMB: 3072,
        ioLowPriority: false,
    },
};
