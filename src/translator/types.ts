export type ApkTranslatorJitMode = 'nemc' | 'multi' | 'single';

export type AngleDiscoverySource = 'configured' | 'vscode' | 'android_runtime' | 'android_sdk' | 'browser' | 'none';

export interface AngleDiscoveryResult {
    readonly ready: boolean;
    readonly angleDir: string;
    readonly source: AngleDiscoverySource;
}

export interface ApkValidationResult {
    readonly valid: boolean;
    readonly apkSizeMB: number;
    readonly hasArm64Lib: boolean;
    readonly hasOtherArchLib: boolean;
    readonly errorCode?: 'not_found' | 'not_zip' | 'missing_arm64_lib' | 'io_error';
    readonly errorMessageZh?: string;
    readonly errorMessageEn?: string;
}

export interface ApkTranslatorSnapshot {
    readonly supported: boolean;
    readonly hostBinaryReady: boolean;
    readonly angleReady: boolean;
    readonly angleDir: string;
    readonly angleSource: AngleDiscoverySource;
    readonly apkPath: string;
    readonly apkValid: boolean;
    readonly apkFileName: string;
    readonly apkSizeMB: number;
    readonly runtimeDir: string;
    readonly jitMode: ApkTranslatorJitMode;
    readonly daemonRunning: boolean;
    readonly pid: number;
    readonly paired: boolean;
    readonly online: boolean;
    readonly deviceId: string;
    readonly deviceName: string;
    readonly gamePhase: string;
    readonly gameRunning: boolean;
    readonly windowVisible: boolean;
    readonly engineVersion?: string;
    readonly gameSemVer?: string;
    readonly busyAction: string | null;
    readonly lastMessage?: string;
    readonly lastError?: string;
}
