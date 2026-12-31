/**
 * NetherLink 跨端实时画面流播放器（WebCodecs H.265 / H.264 硬件解码 + createImageBitmap MJPEG 保底）。
 *
 * 消费来自扩展本地二进制 WebSocket 网关的 24 字节头 NLSV 视频包：
 * - codec = 1 (H.265 / HEVC Annex-B) -> Chromium VideoDecoder D3D11VA 硬解
 * - codec = 2 (H.264 / AVC Annex-B)  -> Chromium VideoDecoder 硬解/软解
 * - codec = 3 (MJPEG)                -> createImageBitmap 异步后台硬解
 */

export type StreamCodecName = 'h265' | 'h264' | 'mjpeg';
export type StreamCodecMode = 'auto' | StreamCodecName;

export interface StreamRenderMetrics {
  readonly codec: StreamCodecName;
  readonly encoder?: string;
  readonly width: number;
  readonly height: number;
  readonly fullWidth: number;
  readonly fullHeight: number;
  readonly fps: number;
  readonly renderedFrames: number;
}

export interface StreamPlayerCallbacks {
  readonly onMetrics: (metrics: StreamRenderMetrics) => void;
  readonly onLegacyFallbackRequired: (reason: string) => void;
  readonly onStreamError?: (message: string) => void;
  readonly onTextInputStateChange?: (active: boolean) => void;
}

export interface StreamKeyDispatchOptions {
  readonly holdMs?: number;
  readonly shift?: boolean;
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly suppressChar?: boolean;
}

const CODEC_ID_H265 = 1;
const CODEC_ID_H264 = 2;
const CODEC_ID_MJPEG = 3;
const CODEC_ID_IMA_ADPCM = 4;
const CODEC_ID_PCM_I16LE = 5;

const FLAG_KEYFRAME = 0x01;
const FLAG_CONFIG = 0x02;
const FLAG_TEXT_INPUT = 0x04;

const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73,
  80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494,
  544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499,
  2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
  12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
] as const;

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8] as const;

function decodeImaAdpcmStereoPayload(
  payload: Uint8Array,
  expectedFrames: number,
): { left: Float32Array<ArrayBuffer>; right: Float32Array<ArrayBuffer> } | null {
  if (payload.byteLength <= 8) {
    return null;
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let predL = view.getInt16(0, true);
  let idxL = Math.max(0, Math.min(88, payload[2]));
  let predR = view.getInt16(4, true);
  let idxR = Math.max(0, Math.min(88, payload[6]));

  const availFrames = payload.byteLength - 8;
  const frames = expectedFrames > 0 ? Math.min(availFrames, expectedFrames) : availFrames;
  if (frames <= 0) {
    return null;
  }
  const left: Float32Array<ArrayBuffer> = new Float32Array(frames);
  const right: Float32Array<ArrayBuffer> = new Float32Array(frames);

  for (let i = 0; i < frames; i++) {
    const packed = payload[8 + i];
    const codeL = packed & 0x0f;
    const stepL = IMA_STEP_TABLE[idxL];
    let vpL = stepL >> 3;
    if ((codeL & 4) !== 0) vpL += stepL;
    if ((codeL & 2) !== 0) vpL += stepL >> 1;
    if ((codeL & 1) !== 0) vpL += stepL >> 2;
    predL = Math.max(-32768, Math.min(32767, (codeL & 8) !== 0 ? predL - vpL : predL + vpL));
    idxL = Math.max(0, Math.min(88, idxL + IMA_INDEX_TABLE[codeL]));
    left[i] = predL / 32768;

    const codeR = (packed >>> 4) & 0x0f;
    const stepR = IMA_STEP_TABLE[idxR];
    let vpR = stepR >> 3;
    if ((codeR & 4) !== 0) vpR += stepR;
    if ((codeR & 2) !== 0) vpR += stepR >> 1;
    if ((codeR & 1) !== 0) vpR += stepR >> 2;
    predR = Math.max(-32768, Math.min(32767, (codeR & 8) !== 0 ? predR - vpR : predR + vpR));
    idxR = Math.max(0, Math.min(88, idxR + IMA_INDEX_TABLE[codeR]));
    right[i] = predR / 32768;
  }
  return { left, right };
}

function decodePcm16LePayload(
  payload: Uint8Array,
  channels: number,
  expectedFrames: number,
): { left: Float32Array<ArrayBuffer>; right: Float32Array<ArrayBuffer> } | null {
  const safeCh = Math.max(1, Math.min(8, channels || 2));
  const bytesPerFrame = safeCh * 2;
  const availFrames = Math.floor(payload.byteLength / bytesPerFrame);
  const frames = expectedFrames > 0 ? Math.min(availFrames, expectedFrames) : availFrames;
  if (frames <= 0) {
    return null;
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const left: Float32Array<ArrayBuffer> = new Float32Array(frames);
  const right: Float32Array<ArrayBuffer> = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const base = i * bytesPerFrame;
    const sL = view.getInt16(base, true) / 32768;
    const sR = safeCh >= 2 ? view.getInt16(base + 2, true) / 32768 : sL;
    left[i] = sL;
    right[i] = sR;
  }
  return { left, right };
}

let cachedSupportedCodecsPromise: Promise<StreamCodecName[]> | null = null;

/**
 * 探测当前 VS Code (Electron / Chromium) 环境支持的低延迟视频解码器优先级。
 */
export function probeSupportedStreamCodecs(): Promise<StreamCodecName[]> {
  if (cachedSupportedCodecsPromise) {
    return cachedSupportedCodecsPromise;
  }
  cachedSupportedCodecsPromise = (async () => {
    const result: StreamCodecName[] = [];
    const VideoDecoderCtor = (window as unknown as { VideoDecoder?: typeof VideoDecoder }).VideoDecoder;
    if (typeof VideoDecoderCtor === 'function') {
      // 1. 检测 H.265 (HEVC Annex-B 带内参数集模式：hev1.* 且不带 description)
      const hevcCandidates = ['hev1.1.6.L120.B0', 'hev1.1.6.L123.00', 'hev1.1.6.L93.B0'];
      for (const codecStr of hevcCandidates) {
        try {
          const sup = await VideoDecoderCtor.isConfigSupported({
            codec: codecStr,
            hardwareAcceleration: 'prefer-hardware',
          });
          if (sup?.supported) {
            result.push('h265');
            break;
          }
        } catch {
          // 当前系统未安装 HEVC 硬解扩展时继续尝试下一项
        }
      }

      // 2. 检测 H.264 (AVC Annex-B)
      const avcCandidates = ['avc1.42e01f', 'avc1.42001f', 'avc1.64001f'];
      for (const codecStr of avcCandidates) {
        try {
          const sup = await VideoDecoderCtor.isConfigSupported({
            codec: codecStr,
            hardwareAcceleration: 'prefer-hardware',
          });
          if (sup?.supported) {
            result.push('h264');
            break;
          }
        } catch {
          // 忽略异常
        }
      }
    }
    result.push('mjpeg');
    return result;
  })();
  return cachedSupportedCodecsPromise;
}

function toHex2(byteVal: number): string {
  return (byteVal & 0xff).toString(16).padStart(2, '0');
}

function reverseBits32(val: number): number {
  let x = val >>> 0;
  x = (((x & 0xaaaaaaaa) >>> 1) | ((x & 0x55555555) << 1)) >>> 0;
  x = (((x & 0xcccccccc) >>> 2) | ((x & 0x33333333) << 2)) >>> 0;
  x = (((x & 0xf0f0f0f0) >>> 4) | ((x & 0x0f0f0f0f) << 4)) >>> 0;
  x = (((x & 0xff00ff00) >>> 8) | ((x & 0x00ff00ff) << 8)) >>> 0;
  return ((x >>> 16) | (x << 16)) >>> 0;
}

/**
 * 遍历 Annex-B 字节流中的所有 NALU（跳过 00 00 01 或 00 00 00 01 起始码）。
 */
function extractAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  let i = 0;
  const len = data.length;
  let nalStart = -1;

  while (i < len - 3) {
    if (data[i] === 0 && data[i + 1] === 0) {
      let startCodeLen = 0;
      if (data[i + 2] === 1) {
        startCodeLen = 3;
      } else if (data[i + 2] === 0 && data[i + 3] === 1) {
        startCodeLen = 4;
      }
      if (startCodeLen > 0) {
        if (nalStart >= 0 && i > nalStart) {
          nalus.push(data.subarray(nalStart, i));
        }
        nalStart = i + startCodeLen;
        i = nalStart;
        continue;
      }
    }
    i++;
  }
  if (nalStart >= 0 && nalStart < len) {
    nalus.push(data.subarray(nalStart));
  }
  return nalus;
}

/**
 * 去除 H.265 NALU 前若干字节中的防竞争字节 0x03（00 00 03 -> 00 00），还原 RBSP 头。
 */
function unescapeRbspPrefix(nalu: Uint8Array, maxOutBytes: number): Uint8Array {
  const out = new Uint8Array(maxOutBytes);
  let outIdx = 0;
  let zeroCount = 0;
  for (let i = 0; i < nalu.length && outIdx < maxOutBytes; i++) {
    const b = nalu[i];
    if (zeroCount === 2 && b === 0x03) {
      zeroCount = 0;
      continue;
    }
    out[outIdx++] = b;
    if (b === 0x00) {
      zeroCount++;
    } else {
      zeroCount = 0;
    }
  }
  return out.subarray(0, outIdx);
}

/**
 * 从 H.264 Annex-B SPS NALU 动态提取精确的 avc1.PPCCLL 字符串。
 */
function deriveAvcCodecString(data: Uint8Array): string {
  const nalus = extractAnnexBNalus(data);
  for (const nalu of nalus) {
    if (nalu.length >= 4 && (nalu[0] & 0x1f) === 7) {
      return `avc1.${toHex2(nalu[1])}${toHex2(nalu[2])}${toHex2(nalu[3])}`;
    }
  }
  return 'avc1.42e01f';
}

/**
 * 从 H.265 Annex-B SPS / VPS NALU 动态提取 ISO/IEC 14496-15 hev1.* 字符串。
 */
function deriveHevcCodecString(data: Uint8Array): string {
  const nalus = extractAnnexBNalus(data);
  for (const nalu of nalus) {
    if (nalu.length < 16) {
      continue;
    }
    const nalType = (nalu[0] >>> 1) & 0x3f;
    if (nalType !== 33) {
      continue;
    }
    const rbsp = unescapeRbspPrefix(nalu, 20);
    if (rbsp.length < 15) {
      continue;
    }
    // rbsp[0..1] 为 NALU header，rbsp[2] 为 vps_id/max_sub_layers/nesting，rbsp[3..14] 为 profile_tier_level
    const profileSpace = (rbsp[3] >>> 6) & 0x03;
    const tierFlag = (rbsp[3] >>> 5) & 0x01;
    const profileIdc = rbsp[3] & 0x1f || 1;
    const spacePrefix = ['', 'A', 'B', 'C'][profileSpace] || '';

    const compatRaw =
      ((rbsp[4] << 24) | (rbsp[5] << 16) | (rbsp[6] << 8) | rbsp[7]) >>> 0;
    const compatRev = reverseBits32(compatRaw);
    const compatHex = (compatRev || 0x6).toString(16).toUpperCase();

    const constraints: string[] = [];
    let lastNonZero = -1;
    for (let k = 0; k < 6; k++) {
      if (rbsp[8 + k] !== 0) {
        lastNonZero = k;
      }
    }
    if (lastNonZero < 0) {
      constraints.push('B0');
    } else {
      for (let k = 0; k <= lastNonZero; k++) {
        constraints.push(rbsp[8 + k].toString(16).toUpperCase().padStart(2, '0'));
      }
    }
    const levelIdc = rbsp[14] || 120;
    const tierChar = tierFlag ? 'H' : 'L';
    return `hev1.${spacePrefix}${profileIdc}.${compatHex}.${tierChar}${levelIdc}.${constraints.join('.')}`;
  }
  return 'hev1.1.6.L120.B0';
}

export interface StreamConnectParams {
  readonly wsBaseUrl: string;
  readonly token: string;
  readonly deviceId: string;
  readonly fps: number;
  readonly codecMode?: StreamCodecMode;
  readonly maxEdge?: number;
  readonly quality?: number;
}

export class NetherLinkStreamPlayer {
  private ws: WebSocket | null = null;
  private videoDecoder: VideoDecoder | null = null;
  private readonly canvasCtx: CanvasRenderingContext2D | null;
  private packetChain: Promise<void> = Promise.resolve();
  private configuredCodecKey = '';
  private decoderReadyForDelta = false;
  private readonly disabledCodecs = new Set<StreamCodecName>();
  private activeCodec: StreamCodecName = 'mjpeg';
  private activeEncoderName?: string;
  private lastWidth = 960;
  private lastHeight = 540;
  private lastFullWidth = 1920;
  private lastFullHeight = 1080;

  private jpegBusy = false;
  private pendingJpegPacket: {
    readonly payload: Uint8Array<ArrayBuffer>;
    readonly width: number;
    readonly height: number;
    readonly fullWidth: number;
    readonly fullHeight: number;
  } | null = null;

  private frameCounter = 0;
  private totalRenderedFrames = 0;
  private sessionRenderedFrames = 0;
  private receivedVideoPackets = 0;
  private firstVideoPacketAt = 0;
  private currentMeasuredFps = 0;
  private fpsWindowStartedAt = performance.now();

  private currentParams: StreamConnectParams | null = null;
  private reconnectTimer: number | null = null;
  private pendingViewportSize: { readonly width: number; readonly height: number } | null = null;
  private lastTextInputActive = false;
  private audioCtx: AudioContext | null = null;
  private audioGain: GainNode | null = null;
  private readonly activeAudioSources = new Set<AudioBufferSourceNode>();
  private nextAudioPlayTime = 0;
  private audioMuted = false;
  private audioUnlockHandler: (() => void) | null = null;
  private disposed = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: StreamPlayerCallbacks,
  ) {
    this.canvasCtx = this.canvas.getContext('2d', { alpha: false });
  }

  public get isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  public get isMuted(): boolean {
    return this.audioMuted;
  }

  public setMuted(muted: boolean): void {
    this.audioMuted = Boolean(muted);
    if (this.audioGain && this.audioCtx) {
      this.audioGain.gain.setValueAtTime(this.audioMuted ? 0 : 1, this.audioCtx.currentTime);
    }
    if (this.audioMuted) {
      this.stopScheduledAudioSources();
      this.nextAudioPlayTime = 0;
    } else if (this.audioCtx && this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume().catch(() => undefined);
    }
  }

  public async connect(params: StreamConnectParams): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.clearReconnectTimer();
    this.currentParams = params;
    this.closeTransportOnly();
    this.destroyVideoDecoder();
    this.updateTextInputState(false);
    this.sessionRenderedFrames = 0;
    this.receivedVideoPackets = 0;
    this.firstVideoPacketAt = 0;

    const myConnectSeq = ++this.connectSeq;
    const supported = await probeSupportedStreamCodecs();
    if (this.disposed || myConnectSeq !== this.connectSeq) {
      return;
    }
    const mode: StreamCodecMode = params.codecMode ?? 'auto';
    let preferredOrder: StreamCodecName[];
    if (mode === 'h265') {
      preferredOrder = supported.includes('h265') ? ['h265', 'h264', 'mjpeg'] : supported;
    } else if (mode === 'h264') {
      preferredOrder = supported.includes('h264') ? ['h264', 'mjpeg'] : ['mjpeg'];
    } else if (mode === 'mjpeg') {
      preferredOrder = ['mjpeg'];
    } else {
      preferredOrder = supported;
    }
    const allowed = preferredOrder.filter((c) => !this.disabledCodecs.has(c));
    const codecsToUse: StreamCodecName[] = allowed.length > 0 ? allowed : ['mjpeg'];

    const qs = new URLSearchParams({
      token: params.token,
      device: params.deviceId,
      codecs: codecsToUse.join(','),
      fps: String(Math.max(1, Math.min(60, Math.round(params.fps)))),
      maxEdge: String(params.maxEdge ?? 1920),
    });
    if (typeof params.quality === 'number' && Number.isFinite(params.quality)) {
      qs.set('quality', String(Math.max(35, Math.min(96, Math.round(params.quality)))));
    }

    const wsUrlObj = new URL(params.wsBaseUrl);
    if (!wsUrlObj.pathname || wsUrlObj.pathname === '') {
      wsUrlObj.pathname = '/';
    }
    qs.forEach((value, key) => {
      wsUrlObj.searchParams.set(key, value);
    });
    const ws = new WebSocket(wsUrlObj.toString());
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this.disposed || this.ws !== ws) {
        return;
      }
      if (this.pendingViewportSize) {
        this.sendControl({
          op: 'viewport_size',
          width: this.pendingViewportSize.width,
          height: this.pendingViewportSize.height,
        });
      }
    };

    let receivedAnyData = false;

    ws.onmessage = (evt) => {
      if (this.disposed || this.ws !== ws) {
        return;
      }
      receivedAnyData = true;
      const data = evt.data;
      if (typeof data === 'string') {
        this.handleTextMessage(data);
      } else if (data instanceof ArrayBuffer) {
        // 音频包旁路视频硬解串行链直接解码播放，避免 VideoDecoder 异步配置 IPC 阻塞引发欠载和爆音
        if (this.tryHandleAudioBinaryPacket(data)) {
          return;
        }
        // 严格按序串行处理每一个视频包，杜绝 CONFIG 包与紧随其后的 KEYFRAME 包在异步 isConfigSupported 期间并发互相销毁解码器
        this.packetChain = this.packetChain
          .then(() => {
            if (!this.disposed && this.ws === ws) {
              return this.handleBinaryPacket(data);
            }
          })
          .catch(() => undefined);
      }
    };

    ws.onerror = () => {
      if (this.disposed || this.ws !== ws) {
        return;
      }
      if (!receivedAnyData) {
        this.callbacks.onLegacyFallbackRequired('websocket_unreachable');
      }
    };

    ws.onclose = () => {
      if (this.disposed || this.ws !== ws) {
        return;
      }
      // 连接意外中断时自动延迟重连
      this.scheduleReconnect(900);
    };
  }

  public updateTargetFps(fps: number): void {
    const clamped = Math.max(1, Math.min(60, Math.round(fps)));
    if (this.currentParams) {
      this.currentParams = { ...this.currentParams, fps: clamped };
    }
    this.sendControl({ op: 'update', fps: clamped });
  }

  public updateCodecMode(mode: StreamCodecMode): void {
    if (this.disposed || !this.currentParams) {
      return;
    }
    const prevMode = this.currentParams.codecMode ?? 'auto';
    if (prevMode === mode) {
      return;
    }
    this.disabledCodecs.clear();
    const nextParams: StreamConnectParams = { ...this.currentParams, codecMode: mode };
    this.currentParams = nextParams;
    void this.connect(nextParams);
  }

  public updateResolution(maxEdge: number, quality?: number): void {
    if (this.disposed || !this.currentParams) {
      return;
    }
    const clampedEdge = Math.max(256, Math.min(3840, Math.round(maxEdge)));
    const nextQuality =
      typeof quality === 'number' && Number.isFinite(quality)
        ? Math.max(35, Math.min(96, Math.round(quality)))
        : this.currentParams.quality;
    if (this.currentParams.maxEdge === clampedEdge && this.currentParams.quality === nextQuality) {
      return;
    }
    const nextParams: StreamConnectParams = {
      ...this.currentParams,
      maxEdge: clampedEdge,
      quality: nextQuality,
    };
    this.currentParams = nextParams;
    void this.connect(nextParams);
  }

  public updateDynamicMaxEdge(maxEdge: number, quality?: number): void {
    const clampedEdge = Math.max(256, Math.min(3840, Math.round(maxEdge)));
    const nextQuality =
      typeof quality === 'number' && Number.isFinite(quality)
        ? Math.max(35, Math.min(96, Math.round(quality)))
        : undefined;
    if (this.currentParams) {
      this.currentParams = {
        ...this.currentParams,
        maxEdge: clampedEdge,
        quality: nextQuality ?? this.currentParams.quality,
      };
    }
    this.pendingViewportSize = null;
    const payload: Record<string, unknown> = { op: 'update', max_edge: clampedEdge };
    if (nextQuality !== undefined) {
      payload.quality = nextQuality;
    }
    this.sendControl(payload);
  }

  public sendTouch(phase: 'down' | 'move' | 'up' | 'cancel', x: number, y: number): void {
    this.sendControl({ op: 'touch', phase, x, y });
  }

  public sendKey(
    key: string,
    action: 'press' | 'down' | 'up' | 'release_all' = 'press',
    holdMsOrOptions?: number | StreamKeyDispatchOptions,
  ): void {
    const payload: Record<string, unknown> = { op: 'key', key, action };
    if (typeof holdMsOrOptions === 'number') {
      payload.holdMs = holdMsOrOptions;
    } else if (holdMsOrOptions) {
      if (typeof holdMsOrOptions.holdMs === 'number') {
        payload.holdMs = holdMsOrOptions.holdMs;
      }
      if (holdMsOrOptions.shift) {
        payload.shift = true;
      }
      if (holdMsOrOptions.ctrl) {
        payload.ctrl = true;
      }
      if (holdMsOrOptions.alt) {
        payload.alt = true;
      }
      if (holdMsOrOptions.suppressChar) {
        payload.suppress_char = true;
      }
    }
    this.sendControl(payload);
  }

  public sendText(text: string): void {
    if (!text) {
      return;
    }
    this.sendControl({ op: 'text', text });
  }

  public requestKeyframe(): void {
    this.sendControl({ op: 'keyframe' });
  }

  public sendViewportResize(width: number, height: number): void {
    const safeW = (Math.max(320, Math.min(3840, Math.round(width))) + 1) & ~1;
    const safeH = (Math.max(240, Math.min(2160, Math.round(height))) + 1) & ~1;
    if (
      this.pendingViewportSize &&
      this.pendingViewportSize.width === safeW &&
      this.pendingViewportSize.height === safeH
    ) {
      return;
    }
    this.pendingViewportSize = { width: safeW, height: safeH };
    this.sendControl({ op: 'viewport_size', width: safeW, height: safeH });
  }

  public dispose(): void {
    this.disposed = true;
    this.clearReconnectTimer();
    this.closeTransportOnly();
    this.destroyVideoDecoder();
    this.destroyAudioOutput();
    this.updateTextInputState(false);
  }

  private updateTextInputState(active: boolean): void {
    if (this.lastTextInputActive === active) {
      return;
    }
    this.lastTextInputActive = active;
    this.callbacks.onTextInputStateChange?.(active);
  }

  private sendControl(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(payload));
      } catch {
        // 忽略瞬时发送失败
      }
    }
  }

  private handleTextMessage(rawText: string): void {
    try {
      const msg = JSON.parse(rawText) as Record<string, unknown>;
      if (msg.type === 'meta' && msg.meta && typeof msg.meta === 'object') {
        const meta = msg.meta as Record<string, unknown>;
        const codec = String(meta.codec || 'mjpeg').toLowerCase();
        if (codec === 'h265' || codec === 'h264' || codec === 'mjpeg') {
          this.activeCodec = codec;
        }
        this.activeEncoderName = typeof meta.encoder === 'string' ? meta.encoder : undefined;
        if (typeof meta.width === 'number' && meta.width > 0) {
          this.lastWidth = meta.width;
        }
        if (typeof meta.height === 'number' && meta.height > 0) {
          this.lastHeight = meta.height;
        }
        if (typeof meta.full_width === 'number' && meta.full_width > 0) {
          this.lastFullWidth = meta.full_width;
        }
        if (typeof meta.full_height === 'number' && meta.full_height > 0) {
          this.lastFullHeight = meta.full_height;
        }
        this.emitMetrics();
      } else if (msg.type === 'end') {
        const info = (msg.info as Record<string, unknown>) || {};
        const code = typeof info.code === 'string' ? info.code : '';
        if (code === 'not_implemented') {
          // 手机端为旧版 APK，不支持 screen.stream 通道：无缝回退单帧兼容模式
          this.clearReconnectTimer();
          this.closeTransportOnly();
          this.callbacks.onLegacyFallbackRequired('apk_upgrade_recommended');
        }
      } else if (msg.type === 'error') {
        const code = typeof msg.code === 'string' ? msg.code : '';
        if (code === 'daemon_stream_unsupported' || code === 'not_implemented') {
          this.clearReconnectTimer();
          this.closeTransportOnly();
          this.callbacks.onLegacyFallbackRequired(code);
        } else if (typeof msg.message === 'string') {
          this.callbacks.onStreamError?.(msg.message);
        }
      }
    } catch {
      // 忽略格式异常文本帧
    }
  }

  private tryHandleAudioBinaryPacket(buffer: ArrayBuffer): boolean {
    if (buffer.byteLength <= 24) {
      return false;
    }
    const view = new DataView(buffer);
    if (
      view.getUint8(0) !== 0x4e ||
      view.getUint8(1) !== 0x4c ||
      view.getUint8(2) !== 0x53 ||
      view.getUint8(3) !== 0x56
    ) {
      return false;
    }
    const codecId = view.getUint8(4);
    if (codecId !== CODEC_ID_IMA_ADPCM && codecId !== CODEC_ID_PCM_I16LE) {
      return false;
    }
    const payloadLen = view.getUint32(20, false);
    if (24 + payloadLen > buffer.byteLength) {
      return true;
    }
    const sampleRate = view.getUint16(6, false);
    const channels = view.getUint16(8, false);
    const sampleFrames = view.getUint16(10, false) || sampleRate;
    const payload = new Uint8Array(buffer, 24, payloadLen);
    this.feedAudioPacket(codecId, sampleRate, channels, sampleFrames, payload);
    return true;
  }

  private async handleBinaryPacket(buffer: ArrayBuffer): Promise<void> {
    if (buffer.byteLength <= 24) {
      return;
    }
    const view = new DataView(buffer);
    if (
      view.getUint8(0) !== 0x4e ||
      view.getUint8(1) !== 0x4c ||
      view.getUint8(2) !== 0x53 ||
      view.getUint8(3) !== 0x56
    ) {
      return;
    }

    const codecId = view.getUint8(4);
    const flags = view.getUint8(5);
    const width = view.getUint16(6, false);
    const height = view.getUint16(8, false);
    const fullWidth = view.getUint16(10, false) || width;
    const fullHeight = view.getUint16(12, false) || height;
    const ptsHi = view.getUint16(14, false);
    const ptsLo = view.getUint32(16, false);
    const ptsUs = ptsHi * 0x100000000 + ptsLo;
    const payloadLen = view.getUint32(20, false);

    if (24 + payloadLen > buffer.byteLength) {
      return;
    }

    const payload = new Uint8Array(buffer, 24, payloadLen);

    if (codecId === CODEC_ID_IMA_ADPCM || codecId === CODEC_ID_PCM_I16LE) {
      this.feedAudioPacket(codecId, width, height, fullWidth, payload);
      return;
    }

    if ((flags & FLAG_CONFIG) === 0) {
      this.updateTextInputState((flags & FLAG_TEXT_INPUT) !== 0);
    }

    this.lastWidth = width;
    this.lastHeight = height;
    this.lastFullWidth = fullWidth;
    this.lastFullHeight = fullHeight;

    if (codecId === CODEC_ID_MJPEG) {
      this.activeCodec = 'mjpeg';
      this.enqueueMjpegFrame(payload, width, height, fullWidth, fullHeight);
      return;
    }

    if (codecId === CODEC_ID_H265 || codecId === CODEC_ID_H264) {
      const codecName: StreamCodecName = codecId === CODEC_ID_H265 ? 'h265' : 'h264';
      this.activeCodec = codecName;
      await this.feedHardwareVideoPacket(codecName, flags, width, height, ptsUs, payload);
    }
  }

  private async feedHardwareVideoPacket(
    codecName: StreamCodecName,
    flags: number,
    width: number,
    height: number,
    ptsUs: number,
    payload: Uint8Array,
  ): Promise<void> {
    const isConfig = (flags & FLAG_CONFIG) !== 0;
    const isKey = (flags & FLAG_KEYFRAME) !== 0;
    const targetKey = `${codecName}:${width}x${height}`;

    if (isConfig) {
      await this.configureVideoDecoder(codecName, width, height, payload, targetKey);
      return;
    }

    if (!this.videoDecoder || this.videoDecoder.state !== 'configured' || this.configuredCodecKey !== targetKey) {
      if (!isKey) {
        this.requestKeyframe();
        return;
      }
      const ok = await this.configureVideoDecoder(codecName, width, height, payload, targetKey);
      if (!ok) {
        return;
      }
    }

    // 防止窗口隐藏恢复后的解码队列追帧积压
    if (this.videoDecoder && this.videoDecoder.decodeQueueSize > 4) {
      if (!isKey) {
        this.decoderReadyForDelta = false;
        this.requestKeyframe();
        return;
      }
    }

    if (!isKey && !this.decoderReadyForDelta) {
      this.requestKeyframe();
      return;
    }

    const chunkData = new Uint8Array(payload.length);
    chunkData.set(payload);

    this.receivedVideoPackets++;
    if (this.firstVideoPacketAt === 0) {
      this.firstVideoPacketAt = performance.now();
    } else if (
      this.sessionRenderedFrames === 0 &&
      this.receivedVideoPackets >= 4 &&
      performance.now() - this.firstVideoPacketAt >= 1200
    ) {
      // Windows 硬解无输出看门狗：已收到多包视频流但 1.2s 未产出任何 VideoFrame，自动降级至下一编码（H.265 -> H.264 -> MJPEG）
      this.fallbackFromFailedVideoCodec(codecName);
      return;
    }

    try {
      const chunk = new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: ptsUs,
        data: chunkData,
      });
      this.videoDecoder!.decode(chunk);
      if (isKey) {
        this.decoderReadyForDelta = true;
      }
    } catch {
      this.decoderReadyForDelta = false;
      this.fallbackFromFailedVideoCodec(codecName);
    }
  }

  private async configureVideoDecoder(
    codecName: StreamCodecName,
    width: number,
    height: number,
    parameterSetPayload: Uint8Array,
    targetKey: string,
  ): Promise<boolean> {
    const VideoDecoderCtor = (window as unknown as { VideoDecoder?: typeof VideoDecoder }).VideoDecoder;
    if (typeof VideoDecoderCtor !== 'function') {
      this.fallbackFromFailedVideoCodec(codecName);
      return false;
    }

    const derived =
      codecName === 'h265'
        ? deriveHevcCodecString(parameterSetPayload)
        : deriveAvcCodecString(parameterSetPayload);
    const fallbacks =
      codecName === 'h265'
        ? [derived, 'hev1.1.6.L120.B0', 'hev1.1.6.L123.00']
        : [derived, 'avc1.640028', 'avc1.42e01f', 'avc1.42001f'];

    let chosenConfig: VideoDecoderConfig | null = null;
    for (const candidate of fallbacks) {
      const cfg: VideoDecoderConfig = {
        codec: candidate,
        codedWidth: width,
        codedHeight: height,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
      };
      try {
        const sup = await VideoDecoderCtor.isConfigSupported(cfg);
        if (sup?.supported) {
          chosenConfig = cfg;
          break;
        }
      } catch {
        // 继续尝试回退 profile 字符串
      }
    }

    if (!chosenConfig) {
      this.fallbackFromFailedVideoCodec(codecName);
      return false;
    }

    this.destroyVideoDecoder();
    try {
      const decoder = new VideoDecoderCtor({
        output: (frame: VideoFrame) => {
          try {
            if (!this.disposed) {
              this.drawDrawableToCanvas(frame, frame.displayWidth || width, frame.displayHeight || height);
            }
          } finally {
            frame.close();
          }
        },
        error: () => {
          if (!this.disposed) {
            this.fallbackFromFailedVideoCodec(codecName);
          }
        },
      });
      decoder.configure(chosenConfig);
      this.videoDecoder = decoder;
      this.configuredCodecKey = targetKey;
      this.decoderReadyForDelta = false;
      return true;
    } catch {
      this.fallbackFromFailedVideoCodec(codecName);
      return false;
    }
  }

  private fallbackFromFailedVideoCodec(failedCodec: StreamCodecName): void {
    if (this.disposed || failedCodec === 'mjpeg') {
      return;
    }
    this.disabledCodecs.add(failedCodec);
    this.receivedVideoPackets = 0;
    this.firstVideoPacketAt = 0;
    this.destroyVideoDecoder();
    if (this.currentParams) {
      const params = this.currentParams;
      this.scheduleReconnect(60, params);
    }
  }

  private enqueueMjpegFrame(
    payload: Uint8Array,
    width: number,
    height: number,
    fullWidth: number,
    fullHeight: number,
  ): void {
    // 拷贝一份独立切片（ArrayBuffer 可能在异步解码期间被释放），且始终覆盖未解码旧帧以保持零延迟
    const copy: Uint8Array<ArrayBuffer> = new Uint8Array(payload.length);
    copy.set(payload);
    this.pendingJpegPacket = { payload: copy, width, height, fullWidth, fullHeight };
    if (!this.jpegBusy) {
      void this.drainMjpegLoop();
    }
  }

  private async drainMjpegLoop(): Promise<void> {
    this.jpegBusy = true;
    try {
      while (!this.disposed && this.pendingJpegPacket) {
        const next = this.pendingJpegPacket;
        this.pendingJpegPacket = null;
        try {
          const blob = new Blob([next.payload], { type: 'image/jpeg' });
          const bitmap = await createImageBitmap(blob);
          try {
            if (!this.disposed) {
              this.drawDrawableToCanvas(bitmap, next.width, next.height);
            }
          } finally {
            bitmap.close();
          }
        } catch {
          // 单帧 JPEG 损坏静默跳过，继续处理挂起的最新帧
        }
      }
    } finally {
      this.jpegBusy = false;
    }
  }

  private drawDrawableToCanvas(source: CanvasImageSource, drawW: number, drawH: number): void {
    if (this.canvas.width !== drawW || this.canvas.height !== drawH) {
      this.canvas.width = drawW;
      this.canvas.height = drawH;
    }
    const ctx = this.canvasCtx ?? this.canvas.getContext('2d', { alpha: false });
    if (ctx) {
      ctx.drawImage(source, 0, 0, drawW, drawH);
    }

    this.frameCounter++;
    this.totalRenderedFrames++;
    this.sessionRenderedFrames++;
    const now = performance.now();
    const elapsed = now - this.fpsWindowStartedAt;
    if (elapsed >= 900) {
      this.currentMeasuredFps = Math.round((this.frameCounter * 1000) / elapsed);
      this.frameCounter = 0;
      this.fpsWindowStartedAt = now;
      this.emitMetrics();
    } else if (this.totalRenderedFrames === 1) {
      this.emitMetrics();
    }
  }

  private emitMetrics(): void {
    this.callbacks.onMetrics({
      codec: this.activeCodec,
      encoder: this.activeEncoderName,
      width: this.lastWidth,
      height: this.lastHeight,
      fullWidth: this.lastFullWidth,
      fullHeight: this.lastFullHeight,
      fps: this.currentMeasuredFps,
      renderedFrames: this.totalRenderedFrames,
    });
  }

  private scheduleReconnect(delayMs: number, overrideParams?: StreamConnectParams): void {
    this.clearReconnectTimer();
    if (this.disposed) {
      return;
    }
    const targetParams = overrideParams ?? this.currentParams;
    if (!targetParams) {
      return;
    }
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) {
        void this.connect(targetParams);
      }
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private connectSeq = 0;

  private closeTransportOnly(): void {
    this.connectSeq++;
    this.stopScheduledAudioSources();
    this.nextAudioPlayTime = 0;
    const prev = this.ws;
    this.ws = null;
    this.pendingJpegPacket = null;
    if (prev) {
      prev.onmessage = null;
      prev.onerror = null;
      prev.onclose = null;
      try {
        prev.close();
      } catch {
        // 忽略关闭异常
      }
    }
  }

  private destroyVideoDecoder(): void {
    const dec = this.videoDecoder;
    this.videoDecoder = null;
    this.configuredCodecKey = '';
    this.decoderReadyForDelta = false;
    if (dec) {
      try {
        if (dec.state !== 'closed') {
          dec.close();
        }
      } catch {
        // 忽略释放异常
      }
    }
  }

  private stopScheduledAudioSources(): void {
    for (const src of this.activeAudioSources) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // 忽略已结束节点异常
      }
      try {
        src.disconnect();
      } catch {
        // 忽略断开异常
      }
    }
    this.activeAudioSources.clear();
  }

  private detachAudioUnlockHandler(): void {
    if (this.audioUnlockHandler) {
      window.removeEventListener('pointerdown', this.audioUnlockHandler, true);
      window.removeEventListener('keydown', this.audioUnlockHandler, true);
      this.audioUnlockHandler = null;
    }
  }

  private ensureAudioContext(): AudioContext | null {
    if (this.disposed) {
      return null;
    }
    if (this.audioCtx) {
      if (this.audioCtx.state !== 'closed') {
        return this.audioCtx;
      }
      this.stopScheduledAudioSources();
      this.audioGain = null;
      this.audioCtx = null;
      this.nextAudioPlayTime = 0;
      this.detachAudioUnlockHandler();
    }
    const AudioCtxCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (typeof AudioCtxCtor !== 'function') {
      return null;
    }
    try {
      const ctx = new AudioCtxCtor({ latencyHint: 'interactive' });
      const gain = ctx.createGain();
      gain.gain.value = this.audioMuted ? 0 : 1;
      gain.connect(ctx.destination);
      this.audioCtx = ctx;
      this.audioGain = gain;

      if (ctx.state === 'suspended' && !this.audioUnlockHandler) {
        const unlock = () => {
          const cur = this.audioCtx;
          if (!cur || cur.state === 'closed' || cur.state === 'running') {
            this.detachAudioUnlockHandler();
            return;
          }
          if (!this.audioMuted && cur.state === 'suspended') {
            void cur
              .resume()
              .then(() => {
                if (!this.audioCtx || this.audioCtx.state === 'running') {
                  this.detachAudioUnlockHandler();
                }
              })
              .catch(() => undefined);
          }
        };
        this.audioUnlockHandler = unlock;
        window.addEventListener('pointerdown', unlock, true);
        window.addEventListener('keydown', unlock, true);
        void ctx
          .resume()
          .then(() => {
            if (!this.audioCtx || this.audioCtx.state === 'running') {
              this.detachAudioUnlockHandler();
            }
          })
          .catch(() => undefined);
      }
      return ctx;
    } catch {
      return null;
    }
  }

  private destroyAudioOutput(): void {
    this.detachAudioUnlockHandler();
    this.stopScheduledAudioSources();
    this.nextAudioPlayTime = 0;
    this.audioGain = null;
    const ctx = this.audioCtx;
    this.audioCtx = null;
    if (ctx) {
      void ctx.close().catch(() => undefined);
    }
  }

  private feedAudioPacket(
    codecId: number,
    sampleRate: number,
    channels: number,
    sampleFrames: number,
    payload: Uint8Array,
  ): void {
    if (this.disposed || this.audioMuted) {
      return;
    }
    const ctx = this.ensureAudioContext();
    if (!ctx || !this.audioGain) {
      return;
    }
    // 浏览器挂起音频上下文期间跳过逐包解码与高频 resume，等待首次用户交互回调解锁
    if (ctx.state !== 'running') {
      return;
    }

    const safeRate = Math.max(8000, Math.min(96000, sampleRate || 48000));
    const decoded =
      codecId === CODEC_ID_IMA_ADPCM
        ? decodeImaAdpcmStereoPayload(payload, sampleFrames)
        : decodePcm16LePayload(payload, channels, sampleFrames);
    if (!decoded || decoded.left.length === 0) {
      return;
    }

    try {
      const audioBuf = ctx.createBuffer(2, decoded.left.length, safeRate);
      audioBuf.copyToChannel(decoded.left, 0);
      audioBuf.copyToChannel(decoded.right, 1);

      const now = ctx.currentTime;
      if (this.nextAudioPlayTime < now + 0.004) {
        // 首次开播或短暂欠载：预置 28ms 轻量抗抖动安全垫
        this.nextAudioPlayTime = now + 0.028;
      } else if (this.nextAudioPlayTime - now > 0.14) {
        // 网络突发积压超 140ms：先停掉尚未播完的未来排期源再追帧，防止新旧音频重叠混音爆音
        this.stopScheduledAudioSources();
        this.nextAudioPlayTime = now + 0.038;
      }

      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(this.audioGain);
      this.activeAudioSources.add(src);
      src.onended = () => {
        this.activeAudioSources.delete(src);
        try {
          src.disconnect();
        } catch {
          // 忽略断开异常
        }
      };
      src.start(this.nextAudioPlayTime);
      this.nextAudioPlayTime += audioBuf.duration;
    } catch {
      // 忽略异常采样率单包错误
    }
  }
}
