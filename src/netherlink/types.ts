import type { BuiltinEmulatorSnapshot } from '../emulator/types';
import type { ApkTranslatorSnapshot } from '../translator/types';

export interface NlkErrorPayload {
    readonly code: string;
    readonly message: string;
    readonly hint?: string;
    readonly then?: string;
    readonly user_steps?: readonly string[];
    readonly retryable?: boolean;
    readonly needs_user_action?: boolean;
}

export interface NlkEnvelope<T = Record<string, unknown>> {
    readonly ok: boolean;
    readonly command?: string;
    readonly data?: T;
    readonly error?: NlkErrorPayload;
    readonly elapsed_ms?: number;
}

export interface NlkDeviceGameSummary {
    readonly phase: string;
    readonly stage?: string;
    readonly boot_stage?: string;
    readonly session?: string | null;
    readonly pid?: number;
    readonly started_at?: number;
    readonly world_id?: string | null;
    readonly world_name?: string | null;
    readonly world_epoch?: number;
}

export interface NlkDeviceSummary {
    readonly id: string;
    readonly name: string;
    readonly online: boolean;
    readonly paired: boolean;
    readonly paired_at?: number;
    readonly platform?: 'windows_pc' | 'win64_apk' | 'android' | string;
    readonly isRemotePc?: boolean;
    readonly isApkTranslator?: boolean;
    readonly isEmulator?: boolean;
    readonly emulatorRunning?: boolean;
    readonly usesNativeWindow?: boolean;
    readonly agent_version?: string;
    readonly agent_version_code?: number;
    readonly agentOutdated?: boolean;
    readonly remote?: string;
    readonly rtt_ms?: number | null;
    readonly route?: 'usb' | 'lan' | 'remote' | string | null;
    readonly game?: NlkDeviceGameSummary;
}

export interface NlkUsbDeviceItem {
    readonly serial: string;
    readonly state: string;
    readonly reverse: boolean;
    readonly error?: string;
}

export interface NlkUsbStatus {
    readonly enabled: boolean;
    readonly running: boolean;
    readonly adb: string | null;
    readonly devices: readonly NlkUsbDeviceItem[];
    readonly last_error: string | null;
}

export interface NlkExecException {
    readonly type: string;
    readonly message: string;
    readonly traceback: string;
}

export interface NlkExecResult {
    readonly side: 'client' | 'server';
    readonly ok: boolean;
    readonly value: unknown;
    readonly repr: string;
    readonly type: string;
    readonly stdout: string;
    readonly stderr: string;
    readonly output_truncated?: boolean;
    readonly exception: NlkExecException | null;
    readonly duration_ms?: number;
    readonly queued_ms?: number;
}

export interface NlkLogRecord {
    readonly seq: number;
    readonly t?: number;
    readonly level?: string;
    readonly session?: number;
    readonly text: string;
}

export interface NlkLogsPayload {
    readonly lines?: readonly NlkLogRecord[];
    readonly next?: number;
    readonly last_seq?: number;
    readonly connected?: boolean;
    readonly dropped?: number;
    readonly file?: string;
    readonly count?: number;
}

export interface NlkShotPayload {
    readonly path: string;
    readonly width: number;
    readonly height: number;
    readonly format: string;
    readonly bytes: number;
    readonly full_width: number;
    readonly full_height: number;
}

export interface NlkPlayerObservation {
    readonly id?: string;
    readonly position?: readonly [number, number, number] | null;
    readonly rotation?: readonly [number, number] | null;
    readonly health?: number | null;
    readonly dimension?: number | null;
    readonly mode?: number | null;
}

export interface NlkObservation {
    readonly world?: string | null;
    readonly screen?: string | null;
    readonly stack?: readonly string[];
    readonly canvas?: readonly [number, number];
    readonly pixels?: readonly [number, number];
    readonly player?: NlkPlayerObservation;
    readonly input?: readonly string[];
}

export interface NlkUiControl {
    readonly path: string;
    readonly type: string;
    readonly depth: number;
    readonly text?: string;
    readonly checked?: boolean | null;
    readonly box?: readonly [number, number, number, number];
    readonly center?: readonly [number, number];
}

export interface NlkUiQueryResult {
    readonly screen: string;
    readonly canvas: readonly [number, number];
    readonly count: number;
    readonly controls: readonly NlkUiControl[];
    readonly next?: number | null;
    readonly truncated?: boolean;
}

export type NetherLinkPairingAddressKind = 'lan' | 'remote_vpn' | 'public' | 'emulator';

export interface NetherLinkPairingAddressItem {
    readonly address: string;
    readonly ip: string;
    readonly kind: NetherLinkPairingAddressKind;
    readonly adapter?: string;
}

export interface NetherLinkPairingOffer {
    readonly open: boolean;
    readonly code?: string;
    readonly uri?: string;
    readonly shareUri?: string;
    readonly qrRows?: readonly string[];
    readonly address?: string;
    readonly addresses?: readonly string[];
    readonly addressItems?: readonly NetherLinkPairingAddressItem[];
    readonly pcName?: string;
    readonly expiresInSec?: number;
    readonly viaUsb?: boolean;
    readonly userSteps?: readonly string[];
}

export type NetherLinkStreamCodecMode = 'auto' | 'h265' | 'h264' | 'mjpeg';

export interface RemotePcAgentStatus {
    readonly running: boolean;
    readonly configured: boolean;
    readonly deviceId: string;
    readonly deviceName: string;
    readonly linkState: string;
    readonly endpoint?: string | null;
    readonly pairedPcName?: string | null;
    readonly rttMs?: number | null;
    readonly gamePhase: string;
    readonly worldName?: string | null;
    readonly mcdkAvailable?: boolean;
    readonly captureAvailable?: boolean;
    readonly lastError?: string | null;
}

export type NetherLinkLaunchStepId =
    | 'boot_device'
    | 'start_connector'
    | 'sync_mods'
    | 'boot_engine'
    | 'enter_world'
    | 'connect_stream';

export interface NetherLinkLaunchStepItem {
    readonly id: NetherLinkLaunchStepId;
    readonly label: string;
    readonly state: 'pending' | 'active' | 'done';
}

export interface NetherLinkLaunchProgress {
    readonly sessionId: string;
    readonly deviceId: string;
    readonly deviceName?: string;
    readonly platform: 'apk_translator' | 'emulator' | 'phone' | 'remote_pc';
    readonly title: string;
    readonly detail: string;
    readonly startedAtMs: number;
    readonly stepIndex: number;
    readonly totalSteps: number;
    readonly steps: readonly NetherLinkLaunchStepItem[];
}

export interface NetherLinkStateSnapshot {
    readonly available: boolean;
    readonly nlkPath: string;
    readonly version?: string;
    readonly apkAvailable: boolean;
    readonly apkPath: string;
    readonly nativeViewportSupported?: boolean;
    readonly daemonRunning: boolean;
    readonly listenEndpoint?: string;
    readonly devices: readonly NlkDeviceSummary[];
    readonly selectedDeviceId: string;
    readonly usb: NlkUsbStatus | null;
    readonly usbAutoTunnel: boolean;
    readonly autoSyncOnSave: boolean;
    readonly autoRefreshMs: number;
    readonly deviceRefreshMs: Readonly<Record<string, number>>;
    readonly streamCodecMode: NetherLinkStreamCodecMode;
    readonly deviceCodecModes: Readonly<Record<string, NetherLinkStreamCodecMode>>;
    readonly streamFps: number;
    readonly deviceStreamFps: Readonly<Record<string, number>>;
    readonly streamMaxEdge: number;
    readonly deviceStreamMaxEdge: Readonly<Record<string, number>>;
    readonly streamCodecs?: Readonly<Record<string, string>>;
    readonly pairing: NetherLinkPairingOffer | null;
    readonly busyAction: string | null;
    readonly lastSyncSummary?: string;
    readonly lastMessage?: string;
    readonly lastError?: string;
    readonly localDeviceName?: string;
    readonly builtinEmulator?: BuiltinEmulatorSnapshot;
    readonly apkTranslator?: ApkTranslatorSnapshot;
    readonly remotePcAgent?: RemotePcAgentStatus | null;
    readonly launchProgressBySession?: Readonly<Record<string, NetherLinkLaunchProgress>>;
}

export interface NetherLinkSimulatorFrame {
    readonly imageDataUrl: string;
    readonly width: number;
    readonly height: number;
    readonly fullWidth: number;
    readonly fullHeight: number;
    readonly capturedAt: number;
    readonly captureElapsedMs?: number;
}
