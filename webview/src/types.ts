export interface ModDir {
  path: string;
  hot_reload: boolean;
  enabled: boolean;
}

export interface McdevGameRules {
  bonus_chest?: boolean;
  start_with_map?: boolean;
  do_fire_tick?: boolean;
  do_tile_drops?: boolean;
  do_entity_drops?: boolean;
  tnt_explodes?: boolean;
  tnt_explosion_drop_decay?: boolean;
  respawn_blocks_explode?: boolean;
  do_mob_spawning?: boolean;
  do_mob_loot?: boolean;
  mob_griefing?: boolean;
  do_insomnia?: boolean;
  projectiles_can_break_blocks?: boolean;
  pvp?: boolean;
  natural_regeneration?: boolean;
  do_immediate_respawn?: boolean;
  fall_damage?: boolean;
  fire_damage?: boolean;
  drowning_damage?: boolean;
  freeze_damage?: boolean;
  recipes_unlock?: boolean;
  do_limited_crafting?: boolean;
  show_coordinates?: boolean;
  show_days_played?: boolean;
  show_death_messages?: boolean;
  show_recipe_messages?: boolean;
  show_tags?: boolean;
  show_border_effect?: boolean;
  locator_bar?: boolean;
  command_blocks_enabled?: boolean;
  command_block_output?: boolean;
  send_command_feedback?: boolean;
  random_tick_speed?: number;
  spawn_radius?: number;
  players_sleeping_percentage?: number;
  max_command_chain_length?: number;
  function_command_limit?: number;
}

export interface McdevData {
  game_executable_path?: string;
  log_protocol?: 0 | 1;
  world_name?: string;
  world_folder_name?: string;
  world_seed?: number | string | null;
  world_type?: number;
  game_mode?: number;
  reset_world?: boolean;
  auto_join_game?: boolean;
  include_debug_mod?: boolean;
  enable_cheats?: boolean;
  keep_inventory?: boolean;
  auto_hot_reload_mods?: boolean;
  auto_hot_reload_ui?: boolean;
  auto_hot_reload_shaders?: boolean;
  auto_hot_reload_materials?: boolean;
  auto_hot_reload_particles?: boolean;
  do_daylight_cycle?: boolean;
  do_weather_cycle?: boolean;
  game_rules?: McdevGameRules;
  user_name?: string;
  skin_info?: {
    slim: boolean;
    skin: string;
  };
  included_mod_dirs?: (string | ModDir)[];
  window_style?: {
    always_on_top?: boolean;
    hide_title_bar?: boolean;
    hide_taskbar_icon?: boolean;
    title_bar_color?: number[] | null;
    fixed_size?: number[] | null;
    fixed_position?: number[] | null;
    lock_corner?: number | null;
    opacity?: number | null;
  };
  debug_options?: McdevDebugKeybindings;
  mcp_server_config?: {
    enabled?: boolean;
    server_ip?: string;
    server_port?: number;
  };
  mcdev_tools?: {
    game_debugger?: {
      enabled?: boolean;
      close_log_on_exit?: boolean;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  experiment_options?: {
    data_driven_biomes?: boolean;
    upcoming_creator_features?: boolean;
    experimental_creator_cameras?: boolean;
    gametest?: boolean;
    deferred_technical_preview?: boolean;
  };
}

export interface McdevDebugKeybindings {
  reload_key?: string;
  reload_world_key?: string;
  reload_addon_key?: string;
  reload_shaders_key?: string;
  reload_cross_platform_key?: string;
  reload_key_global?: boolean;
}

export type InlineLogLevel = 'info' | 'debug' | 'success' | 'warn' | 'error' | 'system';

export interface InlineLogLine {
  seq: number;
  time: string;
  level: InlineLogLevel;
  text: string;
  filtered?: boolean;
}

export type RuntimeSessionPlatform = 'pc' | 'phone' | 'emulator' | 'apk_translator' | 'remote_pc';

export interface ManagedRuntimeSession {
  id: string;
  label: string;
  mcdkPid: number;
  platform?: RuntimeSessionPlatform;
  state: 'running' | 'exited';
  exitCode: number | null;
  startedAt: number;
  docked: boolean;
  isDebug: boolean;
  lineCount: number;
}

export interface HostBridgeMethodDescriptor {
  name: string;
  modes: string[];
  gameAvailability: string;
}

export interface HostBridgeSessionSummary {
  id: string;
  registrationId: string;
  platform?: RuntimeSessionPlatform;
  deviceLabel?: string;
  connected: boolean;
  state: 'starting' | 'process_started' | 'game_ready' | 'game_unavailable' | 'exiting' | 'exited';
  stateSequence: number;
  connectionGeneration: number;
  startedAt?: string;
  mcdkPid?: number;
  minecraftPid?: number;
  projectRoot: string;
  worldName?: string;
  worldFolderName?: string;
  gameIpcConnected: boolean;
  debugCapabilityEnabled: boolean;
  methods?: HostBridgeMethodDescriptor[];
}

export interface HostBridgeSnapshot {
  status: 'idle' | 'listening' | 'error';
  port?: number;
  error?: string;
  sessions: HostBridgeSessionSummary[];
}

export type PythonProfilerTarget = 'client' | 'server' | 'all';
export type PythonProfilerClock = 'CPU' | 'WALL';

export interface PythonProfilerFunction {
  id: number;
  target: Exclude<PythonProfilerTarget, 'all'>;
  module: string;
  line: number;
  name: string;
  calls: number;
  actualCalls: number;
  selfTime: number;
  totalTime: number;
  contextId: number;
  contextName: string;
}

export interface PythonProfilerCall {
  callerId: number;
  calleeId: number;
  calls: number;
  selfTime: number;
  totalTime: number;
}

export interface PythonProfilerResult {
  clock: PythonProfilerClock;
  elapsedSeconds: number;
  totalFunctions: number;
  truncated: boolean;
  functions: PythonProfilerFunction[];
  calls: PythonProfilerCall[];
}

export interface PythonProfilerCompletedState {
  target: PythonProfilerTarget;
  clock: PythonProfilerClock;
  capturedAt: string;
  result: PythonProfilerResult;
  report?: {
    markdownPath: string;
    svgPath: string;
  };
  reportError?: string;
}

export interface PythonProfilerTargetState {
  target: PythonProfilerTarget;
  status: 'idle' | 'running' | 'collecting';
  clock: PythonProfilerClock;
  durationSeconds?: number;
  startedAt?: string;
  completed?: PythonProfilerCompletedState;
}

export interface PythonMemoryFrame {
  file: string;
  line: number;
}

export interface PythonMemoryAllocation {
  id: number;
  sizeDiff: number;
  countDiff: number;
  currentSize: number;
  currentCount: number;
  traceback: PythonMemoryFrame[];
}

export interface PythonMemoryResult {
  elapsedSeconds: number;
  tracebackDepth: number;
  netSizeDiff: number;
  netCountDiff: number;
  currentSize: number;
  currentCount: number;
  totalAllocations: number;
  truncated: boolean;
  allocations: PythonMemoryAllocation[];
}

export interface PythonMemoryCompletedState {
  capturedAt: string;
  result: PythonMemoryResult;
  report?: {
    markdownPath: string;
    svgPath: string;
  };
  reportError?: string;
}

export interface PythonMemoryState {
  status: 'idle' | 'running' | 'collecting';
  tracebackDepth: number;
  startedAt?: string;
  completed?: PythonMemoryCompletedState;
}

export interface NativeProfilerEndpoint {
  pid: number;
  port: number;
}

export interface NativeProfilerZoneMetrics {
  id: number;
  name: string;
  sourceFile: string;
  sourceLine: number;
  calls: number;
  totalNanoseconds: number;
  selfNanoseconds: number;
  meanNanoseconds: number;
  maximumNanoseconds: number;
}

export interface NativeProfilerZone extends NativeProfilerZoneMetrics {
  threadId: string;
  threadName: string;
}

export interface NativeProfilerCallNode extends NativeProfilerZoneMetrics {
  children: NativeProfilerCallNode[];
}

export interface NativeProfilerThread {
  id: string;
  name: string;
  calls: number;
  totalNanoseconds: number;
  roots: NativeProfilerCallNode[];
}

export interface NativeProfilerResult {
  capturedSeconds: number;
  totalZones: number;
  truncated: boolean;
  callTreeTruncated: boolean;
  zones: NativeProfilerZone[];
  threads: NativeProfilerThread[];
}

export interface NativeProfilerCompletedState {
  pid: number;
  port: number;
  capturedAt: string;
  result: NativeProfilerResult;
  report?: {
    tracePath: string;
    markdownPath: string;
    svgPath: string;
  };
  reportError?: string;
}

export interface NativeProfilerState {
  endpoint?: NativeProfilerEndpoint;
  status: 'idle' | 'capturing' | 'analyzing';
  maximumSeconds?: number;
  startedAt?: string;
  completed?: NativeProfilerCompletedState;
}

export type DebugFunctionTarget = 'client' | 'server';
export type DebugFunctionParameterKind = 'value' | 'varargs' | 'kwargs';
export type DebugFunctionArgumentMode = 'fixed' | 'optional' | 'required';

export interface DebugFunctionParameter {
  name: string;
  kind: DebugFunctionParameterKind;
  required: boolean;
  defaultValue?: string;
}

export interface DebugFunctionArgumentConfig {
  mode: DebugFunctionArgumentMode;
  value: string;
}

export interface DiscoveredDebugFunction {
  key: string;
  modulePath: string;
  functionName: string;
  relativeFilePath: string;
  line: number;
  parameters: DebugFunctionParameter[];
}

export interface SavedDebugFunction extends DiscoveredDebugFunction {
  id: string;
  label: string;
  target: DebugFunctionTarget;
  argumentConfigs: Record<string, DebugFunctionArgumentConfig>;
}

export interface NlkDeviceGameSummary {
  phase: string;
  boot_stage?: string;
  session?: string | null;
  world_id?: string | null;
  world_name?: string | null;
  world_epoch?: number;
}

export interface NlkDeviceSummary {
  id: string;
  name: string;
  online: boolean;
  paired: boolean;
  platform?: 'windows_pc' | 'win64_apk' | 'android' | string;
  isRemotePc?: boolean;
  isApkTranslator?: boolean;
  isEmulator?: boolean;
  emulatorRunning?: boolean;
  usesNativeWindow?: boolean;
  agent_version?: string;
  agentOutdated?: boolean;
  remote?: string;
  rtt_ms?: number | null;
  route?: 'usb' | 'lan' | 'remote' | string | null;
  game?: NlkDeviceGameSummary;
}

export interface DeviceManagementRevealRequest {
  seq: number;
  mode: 'devices' | 'pair' | 'translator' | 'emulator';
}

export interface NlkUsbDeviceItem {
  serial: string;
  state: string;
  reverse: boolean;
  error?: string;
}

export interface NlkUsbStatus {
  enabled: boolean;
  running: boolean;
  adb: string | null;
  devices: NlkUsbDeviceItem[];
  last_error: string | null;
}

export type NetherLinkPairingAddressKind = 'lan' | 'remote_vpn' | 'public' | 'emulator';

export interface NetherLinkPairingAddressItem {
  address: string;
  ip: string;
  kind: NetherLinkPairingAddressKind;
  adapter?: string;
}

export interface NetherLinkPairingOffer {
  open: boolean;
  code?: string;
  uri?: string;
  shareUri?: string;
  qrRows?: string[];
  address?: string;
  addresses?: string[];
  addressItems?: NetherLinkPairingAddressItem[];
  pcName?: string;
  expiresInSec?: number;
  viaUsb?: boolean;
  userSteps?: string[];
}

export type NetherLinkStreamCodecMode = 'auto' | 'h265' | 'h264' | 'mjpeg';

export interface RemotePcAgentStatus {
  running: boolean;
  configured: boolean;
  deviceId: string;
  deviceName: string;
  linkState: string;
  endpoint?: string | null;
  pairedPcName?: string | null;
  rttMs?: number | null;
  gamePhase: string;
  worldName?: string | null;
  mcdkAvailable?: boolean;
  captureAvailable?: boolean;
  lastError?: string | null;
}

export type NetherLinkLaunchStepId =
  | 'boot_device'
  | 'start_connector'
  | 'sync_mods'
  | 'boot_engine'
  | 'enter_world'
  | 'connect_stream';

export interface NetherLinkLaunchStepItem {
  id: NetherLinkLaunchStepId;
  label: string;
  state: 'pending' | 'active' | 'done';
}

export interface NetherLinkLaunchProgress {
  sessionId: string;
  deviceId: string;
  deviceName?: string;
  platform: 'apk_translator' | 'emulator' | 'phone' | 'remote_pc';
  title: string;
  detail: string;
  startedAtMs: number;
  stepIndex: number;
  totalSteps: number;
  steps: NetherLinkLaunchStepItem[];
}

export interface NetherLinkStateSnapshot {
  available: boolean;
  nlkPath: string;
  version?: string;
  apkAvailable: boolean;
  apkPath: string;
  nativeViewportSupported?: boolean;
  daemonRunning: boolean;
  listenEndpoint?: string;
  devices: NlkDeviceSummary[];
  selectedDeviceId: string;
  usb: NlkUsbStatus | null;
  usbAutoTunnel: boolean;
  autoSyncOnSave: boolean;
  autoRefreshMs: number;
  deviceRefreshMs: Record<string, number>;
  streamCodecMode?: NetherLinkStreamCodecMode;
  deviceCodecModes?: Record<string, NetherLinkStreamCodecMode>;
  streamFps?: number;
  deviceStreamFps?: Record<string, number>;
  streamMaxEdge?: number;
  deviceStreamMaxEdge?: Record<string, number>;
  streamCodecs?: Record<string, string>;
  pairing: NetherLinkPairingOffer | null;
  busyAction: string | null;
  lastSyncSummary?: string;
  lastMessage?: string;
  lastError?: string;
  localDeviceName?: string;
  builtinEmulator?: BuiltinEmulatorSnapshot;
  apkTranslator?: ApkTranslatorSnapshot;
  remotePcAgent?: RemotePcAgentStatus | null;
  launchProgressBySession?: Record<string, NetherLinkLaunchProgress>;
}

export type ApkTranslatorJitMode = 'nemc' | 'multi' | 'single';
export type AngleDiscoverySource = 'configured' | 'vscode' | 'android_runtime' | 'android_sdk' | 'browser' | 'none';

export interface ApkTranslatorSnapshot {
  supported: boolean;
  hostBinaryReady: boolean;
  angleReady: boolean;
  angleDir: string;
  angleSource: AngleDiscoverySource;
  apkPath: string;
  apkValid: boolean;
  apkFileName: string;
  apkSizeMB: number;
  runtimeDir: string;
  jitMode: ApkTranslatorJitMode;
  daemonRunning: boolean;
  pid: number;
  paired: boolean;
  online: boolean;
  deviceId: string;
  deviceName: string;
  gamePhase: string;
  gameRunning: boolean;
  windowVisible: boolean;
  engineVersion?: string;
  gameSemVer?: string;
  busyAction: string | null;
  lastMessage?: string;
  lastError?: string;
}

export type EmulatorDevicePreset = 'low' | 'mid' | 'high';
export type EmulatorGpuMode = 'auto' | 'host' | 'swangle_indirect' | 'swiftshader_indirect';
export type EmulatorProvisionState = 'not_installed' | 'checking' | 'provisioning' | 'ready' | 'error';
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

export interface McpDeploySnapshot {
  mcpRootDir: string;
  bridgeInstalled: boolean;
  bridgeExePath: string;
  busyTarget: 'bridge' | null;
  configJsonPreview: string;
  lastError?: string;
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

export type PerfDevicePresetId = 'extreme_low' | 'mobile_2g' | 'mobile_mid' | 'reset';

export interface NetherLinkSimulatorFrame {
  imageDataUrl: string;
  width: number;
  height: number;
  fullWidth: number;
  fullHeight: number;
  capturedAt: number;
  captureElapsedMs?: number;
}

export interface NlkObservation {
  world?: string | null;
  screen?: string | null;
  stack?: string[];
  canvas?: [number, number];
  pixels?: [number, number];
  player?: {
    id?: string;
    position?: [number, number, number] | null;
    rotation?: [number, number] | null;
    health?: number | null;
    dimension?: number | null;
    mode?: number | null;
  };
  input?: string[];
}

export interface NlkUiControl {
  path: string;
  type: string;
  depth: number;
  text?: string;
  checked?: boolean | null;
  box?: [number, number, number, number];
  center?: [number, number];
}

export interface NlkUiQueryResult {
  screen: string;
  canvas: [number, number];
  count: number;
  controls: NlkUiControl[];
  next?: number | null;
  truncated?: boolean;
}

export interface NlkExecResult {
  side: 'client' | 'server';
  ok: boolean;
  value: unknown;
  repr: string;
  type: string;
  stdout: string;
  stderr: string;
  output_truncated?: boolean;
  exception: {
    type: string;
    message: string;
    traceback: string;
  } | null;
  duration_ms?: number;
}

export interface PcDevpackUpdateUiState {
  hasUpdate: boolean;
  latestVersion?: string;
  localVersion?: string;
  showNewBadge: boolean;
  showMessageBanner: boolean;
  checking?: boolean;
}
