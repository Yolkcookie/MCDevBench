export type EmulatorDevicePreset = 'low' | 'mid' | 'high';

export type EmulatorGpuMode = 'auto' | 'host' | 'swangle_indirect' | 'swiftshader_indirect';

export type EmulatorProvisionState =
    | 'not_installed'
    | 'checking'
    | 'provisioning'
    | 'ready'
    | 'error';

export type EmulatorVmState = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';

export interface EmulatorPreflightReport {
    vtState: 'ok' | 'off' | 'unknown';
    whpxAvailable: boolean;
    aehdInstalled: boolean;
    accelReady: boolean;
    accelKind: 'whpx' | 'aehd' | 'none';
    cpuName: string;
    logicalCores: number;
    totalMemoryMB: number;
    freeDiskMB: number;
    fileSystem: string;
    gpuName: string;
    gpuVendor: 'nvidia' | 'amd' | 'intel' | 'unknown';
}

export interface EmulatorProvisionProgress {
    stage: 'resolve' | 'download' | 'extract' | 'slim' | 'done';
    component: 'platform-tools' | 'emulator' | 'system-image' | 'aehd';
    percent: number;
    downloadedBytes: number;
    totalBytes: number;
    speedBps: number;
    message: string;
}

export interface EmulatorComponentStatus {
    adbReady: boolean;
    emulatorReady: boolean;
    systemImageReady: boolean;
    adbPath?: string;
    emulatorPath?: string;
    emulatorVersion?: string;
    systemImageDir?: string;
    systemImageApi?: number;
    systemImageTag?: string;
}

export interface BuiltinEmulatorSnapshot {
    supported: boolean;
    runtimeDir: string;
    provisionState: EmulatorProvisionState;
    components: EmulatorComponentStatus;
    progress: EmulatorProvisionProgress | null;
    preflight: EmulatorPreflightReport | null;
    vmState: EmulatorVmState;
    serial: string;
    qemuPid: number;
    windowVisible: boolean;
    preset: EmulatorDevicePreset;
    cores: number;
    memoryMB: number;
    dataPartitionMB: number;
    gpuMode: EmulatorGpuMode;
    netherLinkInstalled: boolean;
    mcTestInstalled: boolean;
    gameRunning?: boolean;
    busyAction: string | null;
    lastMessage?: string;
    lastError?: string;
}

export interface EmulatorPresetSpec {
    cores: number;
    memoryMB: number;
    lcdWidth: number;
    lcdHeight: number;
    lcdDensity: number;
}

export const EMULATOR_PRESET_SPECS: Record<EmulatorDevicePreset, EmulatorPresetSpec> = {
    low: {
        cores: 2,
        memoryMB: 3072,
        lcdWidth: 720,
        lcdHeight: 1280,
        lcdDensity: 320,
    },
    mid: {
        cores: 4,
        memoryMB: 4096,
        lcdWidth: 1080,
        lcdHeight: 1920,
        lcdDensity: 420,
    },
    high: {
        cores: 6,
        memoryMB: 6144,
        lcdWidth: 1080,
        lcdHeight: 1920,
        lcdDensity: 420,
    },
};
