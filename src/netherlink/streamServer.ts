import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { URL } from 'url';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PACKET_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface NlkDaemonInfo {
    readonly pid: number;
    readonly port: number;
    readonly token: string;
    readonly version: string;
    readonly startedAt?: number;
    readonly streamCapable: boolean;
    readonly keepAliveCapable: boolean;
}

export interface NlkStreamMeta {
    readonly codec: 'h265' | 'h264' | 'mjpeg' | string;
    readonly encoder?: string;
    readonly width: number;
    readonly height: number;
    readonly full_width?: number;
    readonly full_height?: number;
    readonly fps?: number;
}

export interface NlkStreamEndpointInfo {
    readonly wsUrl: string;
    readonly port: number;
    readonly token: string;
}

export type ParsedStreamChunk =
    | { readonly kind: 'meta'; readonly meta: NlkStreamMeta }
    | { readonly kind: 'video'; readonly packet: Buffer }
    | { readonly kind: 'end'; readonly info: Record<string, unknown> };

/**
 * 解析 MCDevBench (MCDB) 根目录（Windows 默认为 %LOCALAPPDATA%\MCDevBench）。
 */
export function resolveMcDevBenchAppDataRoot(env: NodeJS.ProcessEnv = process.env): string {
    if (process.platform === 'win32') {
        const localAppData = (env.LOCALAPPDATA || '').trim();
        if (localAppData) {
            return path.join(localAppData, 'MCDevBench');
        }
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'MCDevBench');
    }
    return path.join(os.homedir(), '.local', 'share', 'mcdevbench');
}

/**
 * 解析跨端连接器独立状态目录路径（默认 %LOCALAPPDATA%\MCDevBench\NetherLink，首次访问自动迁移旧版 %LOCALAPPDATA%\MCDK\NetherLink）。
 */
export function resolveNlkHomeDir(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = (env.NLK_HOME || '').trim();
    if (explicit) {
        return explicit;
    }
    if (process.platform === 'win32') {
        const localAppData = (env.LOCALAPPDATA || '').trim();
        if (localAppData) {
            const modern = path.join(localAppData, 'MCDevBench', 'NetherLink');
            const legacy = path.join(localAppData, 'MCDK', 'NetherLink');
            try {
                if (!fs.existsSync(path.join(modern, 'trusted.json')) && fs.existsSync(legacy)) {
                    fs.mkdirSync(modern, { recursive: true });
                    for (const file of ['trusted.json', 'pc.json', 'usb.json']) {
                        const src = path.join(legacy, file);
                        const dst = path.join(modern, file);
                        if (fs.existsSync(src) && !fs.existsSync(dst)) {
                            fs.copyFileSync(src, dst);
                        }
                    }
                }
            } catch {
                // ignore migration race
            }
            return modern;
        }
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'MCDevBench', 'NetherLink');
    }
    return path.join(os.homedir(), '.local', 'share', 'mcdevbench-netherlink');
}

/**
 * 检查本地 NetherLink 状态目录中是否已有历史配对过的设备记录（trusted.json 非空）。
 * 若尚无任何已配对设备，启动 VS Code 时无需提前拉起 0.0.0.0:47120 守护进程，避免新用户无故触发 Windows 防火墙询问。
 */
export function hasPairedNlkDevices(homeDir = resolveNlkHomeDir()): boolean {
    const file = path.join(homeDir, 'trusted.json');
    try {
        if (!fs.existsSync(file)) {
            return false;
        }
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
        if (Array.isArray(parsed)) {
            return parsed.length > 0;
        }
        if (parsed && typeof parsed === 'object') {
            const devices = (parsed as Record<string, unknown>).devices;
            if (Array.isArray(devices)) {
                return devices.length > 0;
            }
        }
        return false;
    } catch {
        return false;
    }
}

/**
 * 读取本地常驻 nlk daemon 的端口、认证令牌与流能力标志。
 */
export function readNlkDaemonInfo(homeDir = resolveNlkHomeDir()): NlkDaemonInfo | null {
    const file = path.join(homeDir, 'daemon.json');
    try {
        if (!fs.existsSync(file)) {
            return null;
        }
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
        const port = typeof raw.port === 'number' ? raw.port : 0;
        const token = typeof raw.token === 'string' ? raw.token : '';
        if (port <= 0 || port > 65535 || !token) {
            return null;
        }
        return {
            pid: typeof raw.pid === 'number' ? raw.pid : 0,
            port,
            token,
            version: typeof raw.version === 'string' ? raw.version : '',
            startedAt: typeof raw.started_at === 'number' ? raw.started_at : undefined,
            streamCapable: raw.stream === true,
            keepAliveCapable: raw.keep_alive === true,
        };
    } catch {
        return null;
    }
}

export function encodeLengthPrefixedJson(payload: Record<string, unknown>): Buffer {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const frame = Buffer.allocUnsafe(4 + body.length);
    frame.writeUInt32BE(body.length, 0);
    body.copy(frame, 4);
    return frame;
}

/**
 * 封装与 NetherLink 实时流播放器完全同构的 24 字节头 `NLSV` 音视频帧包。
 */
export function encodeNlsvVideoPacket(options: {
    readonly codecId: 1 | 2 | 3 | 4 | 5;
    readonly flags: number;
    readonly width: number;
    readonly height: number;
    readonly fullWidth?: number;
    readonly fullHeight?: number;
    readonly ptsUs: number;
    readonly payload: Buffer;
}): Buffer {
    const packet = Buffer.allocUnsafe(24 + options.payload.length);
    packet[0] = 0x4e; // 'N'
    packet[1] = 0x4c; // 'L'
    packet[2] = 0x53; // 'S'
    packet[3] = 0x56; // 'V'
    packet[4] = options.codecId & 0xff;
    packet[5] = options.flags & 0xff;
    const w = Math.max(1, Math.min(65535, Math.trunc(options.width)));
    const h = Math.max(1, Math.min(65535, Math.trunc(options.height)));
    const fw = Math.max(1, Math.min(65535, Math.trunc(options.fullWidth || w)));
    const fh = Math.max(1, Math.min(65535, Math.trunc(options.fullHeight || h)));
    packet.writeUInt16BE(w, 6);
    packet.writeUInt16BE(h, 8);
    packet.writeUInt16BE(fw, 10);
    packet.writeUInt16BE(fh, 12);
    const pts = Math.max(0, Math.trunc(options.ptsUs));
    const ptsHi = Math.floor(pts / 0x100000000) & 0xffff;
    const ptsLo = pts >>> 0;
    packet.writeUInt16BE(ptsHi, 14);
    packet.writeUInt32BE(ptsLo, 16);
    packet.writeUInt32BE(options.payload.length >>> 0, 20);
    options.payload.copy(packet, 24);
    return packet;
}

export function encodeNlsvAudioPacket(options: {
    readonly codecId?: 4 | 5;
    readonly sampleRate: number;
    readonly channels: number;
    readonly sampleFrames: number;
    readonly ptsUs: number;
    readonly payload: Buffer;
}): Buffer {
    return encodeNlsvVideoPacket({
        codecId: options.codecId ?? 4,
        flags: 0,
        width: options.sampleRate,
        height: options.channels,
        fullWidth: options.sampleFrames,
        fullHeight: 1,
        ptsUs: options.ptsUs,
        payload: options.payload,
    });
}

const IMA_STEP_TABLE = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73,
    80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494,
    544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499,
    2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
    12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
] as const;

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8] as const;

export interface ImaAdpcmStatePair {
    predL: number;
    idxL: number;
    predR: number;
    idxR: number;
}

/**
 * 编码单块自包含双声道 4-bit IMA-ADPCM 载荷（8 字节预测头 + N 字节立体声半字节对）。
 */
export function encodeImaAdpcmStereoBlock(
    interleavedStereoPcm16: Int16Array,
    state: ImaAdpcmStatePair = { predL: 0, idxL: 0, predR: 0, idxR: 0 }
): Buffer {
    const frames = Math.floor(interleavedStereoPcm16.length / 2);
    const out = Buffer.allocUnsafe(8 + frames);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, state.predL | 0)), 0);
    out[2] = Math.max(0, Math.min(88, state.idxL | 0));
    out[3] = 0;
    out.writeInt16LE(Math.max(-32768, Math.min(32767, state.predR | 0)), 4);
    out[6] = Math.max(0, Math.min(88, state.idxR | 0));
    out[7] = 0;

    const encodeOne = (sample: number, isLeft: boolean): number => {
        let pred = isLeft ? state.predL : state.predR;
        let idx = isLeft ? state.idxL : state.idxR;
        const step = IMA_STEP_TABLE[idx];
        let diff = sample - pred;
        let code = 0;
        if (diff < 0) {
            code = 8;
            diff = -diff;
        }
        let vpdiff = step >> 3;
        if (diff >= step) {
            code |= 4;
            diff -= step;
            vpdiff += step;
        }
        if (diff >= step >> 1) {
            code |= 2;
            diff -= step >> 1;
            vpdiff += step >> 1;
        }
        if (diff >= step >> 2) {
            code |= 1;
            vpdiff += step >> 2;
        }
        pred = (code & 8) !== 0 ? pred - vpdiff : pred + vpdiff;
        pred = Math.max(-32768, Math.min(32767, pred));
        idx = Math.max(0, Math.min(88, idx + IMA_INDEX_TABLE[code]));
        if (isLeft) {
            state.predL = pred;
            state.idxL = idx;
        } else {
            state.predR = pred;
            state.idxR = idx;
        }
        return code & 0x0f;
    };

    for (let i = 0; i < frames; i++) {
        const cL = encodeOne(interleavedStereoPcm16[i * 2], true);
        const cR = encodeOne(interleavedStereoPcm16[i * 2 + 1], false);
        out[8 + i] = cL | (cR << 4);
    }
    return out;
}

/**
 * 解码单块自包含双声道 4-bit IMA-ADPCM 载荷为左右声道 `[-1.0, 1.0]` 浮点数组。
 */
export function decodeImaAdpcmStereoBlock(
    payload: Uint8Array,
    expectedFrames?: number
): { left: Float32Array; right: Float32Array } | null {
    if (payload.byteLength <= 8) {
        return null;
    }
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    let predL = view.getInt16(0, true);
    let idxL = Math.max(0, Math.min(88, payload[2]));
    let predR = view.getInt16(4, true);
    let idxR = Math.max(0, Math.min(88, payload[6]));

    const availFrames = payload.byteLength - 8;
    const frames =
        typeof expectedFrames === 'number' && expectedFrames > 0
            ? Math.min(availFrames, expectedFrames)
            : availFrames;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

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

/**
 * 将来自 nlk daemon device.stream 的字节流无损切分为 NLSM（元数据）、NLSV（24字节头+视频载荷）和 NLSE（结束帧）。
 */
export class StreamPacketSplitter {
    private buf: Buffer = Buffer.alloc(0);

    public push(chunk: Buffer): ParsedStreamChunk[] {
        if (chunk.length === 0) {
            return [];
        }
        this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
        const out: ParsedStreamChunk[] = [];

        while (this.buf.length >= 8) {
            const m0 = this.buf[0];
            const m1 = this.buf[1];
            const m2 = this.buf[2];
            const m3 = this.buf[3];
            if (m0 !== 0x4e || m1 !== 0x4c || m2 !== 0x53) {
                throw new Error('Invalid NL stream magic prefix');
            }

            if (m3 === 0x56) {
                // "NLSV": 24 字节头 + u32 BE payloadLen
                if (this.buf.length < 24) {
                    break;
                }
                const payloadLen = this.buf.readUInt32BE(20);
                if (payloadLen === 0 || payloadLen > MAX_PACKET_PAYLOAD_BYTES) {
                    throw new Error(`Invalid NLSV payload size: ${payloadLen}`);
                }
                const totalLen = 24 + payloadLen;
                if (this.buf.length < totalLen) {
                    break;
                }
                const packet = Buffer.from(this.buf.subarray(0, totalLen));
                this.buf = this.buf.subarray(totalLen);
                out.push({ kind: 'video', packet });
            } else if (m3 === 0x4d || m3 === 0x45) {
                // "NLSM" 或 "NLSE": 8 字节头 + UTF-8 JSON
                const jsonLen = this.buf.readUInt32BE(4);
                if (jsonLen > 1024 * 1024) {
                    throw new Error(`Invalid NLS control payload size: ${jsonLen}`);
                }
                const totalLen = 8 + jsonLen;
                if (this.buf.length < totalLen) {
                    break;
                }
                const jsonText = this.buf.subarray(8, totalLen).toString('utf8');
                this.buf = this.buf.subarray(totalLen);
                const parsed = jsonText ? (JSON.parse(jsonText) as Record<string, unknown>) : {};
                if (m3 === 0x4d) {
                    out.push({
                        kind: 'meta',
                        meta: {
                            codec: typeof parsed.codec === 'string' ? parsed.codec : 'mjpeg',
                            encoder: typeof parsed.encoder === 'string' ? parsed.encoder : undefined,
                            width: typeof parsed.width === 'number' ? parsed.width : 960,
                            height: typeof parsed.height === 'number' ? parsed.height : 540,
                            full_width: typeof parsed.full_width === 'number' ? parsed.full_width : undefined,
                            full_height: typeof parsed.full_height === 'number' ? parsed.full_height : undefined,
                            fps: typeof parsed.fps === 'number' ? parsed.fps : undefined,
                        },
                    });
                } else {
                    out.push({ kind: 'end', info: parsed });
                }
            } else {
                throw new Error(`Unknown NL stream packet type: 0x${m3.toString(16)}`);
            }
        }
        return out;
    }

    public reset(): void {
        this.buf = Buffer.alloc(0);
    }
}

interface PendingControlRequest {
    readonly payload: Buffer;
    readonly resolve: (res: DaemonControlReply) => void;
    readonly reject: (err: Error) => void;
    readonly timer: NodeJS.Timeout;
}

export interface DaemonControlReply<T = Record<string, unknown>> {
    readonly ok: boolean;
    readonly result?: T;
    readonly error?: {
        readonly code?: string;
        readonly message?: string;
        readonly hint?: string;
    };
}

/**
 * 与本地 nlk daemon 维持常驻 keep_alive TCP 连接，用于 1ms 级极速转发键鼠触控与高频 RPC，免除每次按键创建子进程。
 */
export class DaemonControlClient {
    private socket?: net.Socket;
    private pendingSocket?: net.Socket;
    private connectedToken?: string;
    private connectedPort?: number;
    private readBuffer: Buffer = Buffer.alloc(0);
    private activeRequest?: PendingControlRequest;
    private readonly queue: PendingControlRequest[] = [];
    private connecting = false;
    private disposed = false;

    constructor(private readonly homeDirProvider: () => string = resolveNlkHomeDir) {}

    public async call<T = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown>,
        timeoutMs = 8_000
    ): Promise<DaemonControlReply<T>> {
        if (this.disposed) {
            throw new Error('DaemonControlClient is disposed');
        }
        const info = readNlkDaemonInfo(this.homeDirProvider());
        if (!info || !info.keepAliveCapable) {
            throw new Error('Persistent daemon control channel is unavailable');
        }

        if (this.socket && (this.connectedPort !== info.port || this.connectedToken !== info.token)) {
            this.dropSocket(new Error('Daemon instance changed'));
        }

        const frame = encodeLengthPrefixedJson({
            token: info.token,
            method,
            params,
            keep_alive: true,
        });

        return new Promise<DaemonControlReply<T>>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.removePendingOnTimeout(req);
                reject(new Error(`Daemon request '${method}' timed out`));
            }, timeoutMs);

            const req: PendingControlRequest = {
                payload: frame,
                resolve: resolve as (res: DaemonControlReply) => void,
                reject,
                timer,
            };
            this.queue.push(req);
            this.pump(info);
        });
    }

    public dispose(): void {
        this.disposed = true;
        this.dropSocket(new Error('Disposed'));
        while (this.queue.length > 0) {
            const item = this.queue.shift()!;
            clearTimeout(item.timer);
            item.reject(new Error('Disposed'));
        }
    }

    private removePendingOnTimeout(target: PendingControlRequest): void {
        const idx = this.queue.indexOf(target);
        if (idx >= 0) {
            this.queue.splice(idx, 1);
            return;
        }
        if (this.activeRequest === target) {
            this.activeRequest = undefined;
            this.dropSocket(new Error('Control socket timed out'));
        }
    }

    private pump(info: NlkDaemonInfo): void {
        if (this.disposed || this.activeRequest || this.queue.length === 0) {
            return;
        }
        if (!this.socket || this.socket.destroyed) {
            if (!this.connecting) {
                this.connectSocket(info);
            }
            return;
        }
        const next = this.queue.shift()!;
        this.activeRequest = next;
        this.socket.write(next.payload, err => {
            if (err) {
                this.dropSocket(err);
            }
        });
    }

    private connectSocket(info: NlkDaemonInfo): void {
        this.connecting = true;
        const sock = net.createConnection({ host: '127.0.0.1', port: info.port });
        this.pendingSocket = sock;
        sock.setNoDelay(true);

        sock.once('connect', () => {
            if (this.pendingSocket === sock) {
                this.pendingSocket = undefined;
            }
            this.connecting = false;
            if (this.disposed) {
                sock.destroy();
                return;
            }
            this.socket = sock;
            this.connectedPort = info.port;
            this.connectedToken = info.token;
            this.readBuffer = Buffer.alloc(0);
            this.pump(info);
        });

        sock.on('data', (chunk: Buffer) => {
            this.readBuffer = this.readBuffer.length === 0 ? chunk : Buffer.concat([this.readBuffer, chunk]);
            while (this.readBuffer.length >= 4) {
                const frameLen = this.readBuffer.readUInt32BE(0);
                if (this.readBuffer.length < 4 + frameLen) {
                    break;
                }
                const jsonText = this.readBuffer.subarray(4, 4 + frameLen).toString('utf8');
                this.readBuffer = this.readBuffer.subarray(4 + frameLen);
                const pending = this.activeRequest;
                this.activeRequest = undefined;
                if (pending) {
                    clearTimeout(pending.timer);
                    try {
                        pending.resolve(JSON.parse(jsonText) as DaemonControlReply);
                    } catch (parseErr) {
                        pending.reject(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
                    }
                }
            }
            const freshInfo = readNlkDaemonInfo(this.homeDirProvider()) ?? info;
            this.pump(freshInfo);
        });

        sock.on('error', err => {
            if (this.pendingSocket === sock) {
                this.pendingSocket = undefined;
            }
            this.connecting = false;
            this.dropSocket(err);
        });

        sock.on('close', () => {
            if (this.pendingSocket === sock) {
                this.pendingSocket = undefined;
            }
            this.connecting = false;
            if (this.socket === sock) {
                this.dropSocket(new Error('Daemon control socket closed'));
            }
        });
    }

    private dropSocket(reason: Error): void {
        this.connecting = false;
        const pendingSock = this.pendingSocket;
        this.pendingSocket = undefined;
        if (pendingSock && !pendingSock.destroyed) {
            pendingSock.destroy();
        }
        const sock = this.socket;
        this.socket = undefined;
        this.readBuffer = Buffer.alloc(0);
        if (sock && !sock.destroyed) {
            sock.destroy();
        }
        if (this.activeRequest) {
            const req = this.activeRequest;
            this.activeRequest = undefined;
            clearTimeout(req.timer);
            req.reject(reason);
        }
        while (this.queue.length > 0) {
            const item = this.queue.shift()!;
            clearTimeout(item.timer);
            item.reject(reason);
        }
    }
}

/**
 * 编码单条服务端 WebSocket 帧（RFC 6455，服务端 -> 客户端无需掩码）。
 */
export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = len;
    } else if (len < 65536) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
}

/**
 * 解码客户端发来的带掩码 WebSocket 帧（处理文本控制消息、Ping 与 Close）。
 */
export class WsClientFrameDecoder {
    private buf: Buffer = Buffer.alloc(0);

    public push(chunk: Buffer): Array<{ readonly opcode: number; readonly payload: Buffer }> {
        this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
        const frames: Array<{ readonly opcode: number; readonly payload: Buffer }> = [];

        while (this.buf.length >= 2) {
            const b0 = this.buf[0];
            const b1 = this.buf[1];
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let payloadLen = b1 & 0x7f;
            let offset = 2;

            if (payloadLen === 126) {
                if (this.buf.length < 4) {
                    break;
                }
                payloadLen = this.buf.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (this.buf.length < 10) {
                    break;
                }
                const bigLen = Number(this.buf.readBigUInt64BE(2));
                if (bigLen > 1024 * 1024) {
                    throw new Error('Client WS frame too large');
                }
                payloadLen = bigLen;
                offset = 10;
            }

            const maskBytes = masked ? 4 : 0;
            if (this.buf.length < offset + maskBytes + payloadLen) {
                break;
            }

            const payload = Buffer.from(this.buf.subarray(offset + maskBytes, offset + maskBytes + payloadLen));
            if (masked) {
                const mask = this.buf.subarray(offset, offset + 4);
                for (let i = 0; i < payload.length; i++) {
                    payload[i] ^= mask[i & 3];
                }
            }
            this.buf = this.buf.subarray(offset + maskBytes + payloadLen);
            frames.push({ opcode, payload });
        }
        return frames;
    }
}

export interface PcStreamCapturedFrame {
    readonly jpeg: Buffer;
    readonly width: number;
    readonly height: number;
    readonly fullWidth: number;
    readonly fullHeight: number;
}

export interface PcStreamCapturedAudio {
    readonly adpcm: Buffer;
    readonly sampleRate: number;
    readonly channels: number;
    readonly sampleFrames: number;
}

export interface StreamServerCallbacks {
    readonly ensureStreamDaemon: () => Promise<NlkDaemonInfo | null>;
    readonly onStreamMeta?: (deviceId: string, meta: NlkStreamMeta) => void;
    readonly onStreamClosed?: (deviceId: string) => void;
    readonly capturePcWindowFrame?: (
        gameOrMcdkPid: number,
        maxHeight: number
    ) => Promise<PcStreamCapturedFrame | null>;
    readonly capturePcWindowAudio?: (
        gameOrMcdkPid: number
    ) => Promise<PcStreamCapturedAudio | null>;
    readonly postPcWindowInput?: (
        gameOrMcdkPid: number,
        command: Record<string, unknown>
    ) => Promise<boolean | void>;
}

/**
 * 仅监听 127.0.0.1 随机端口的本地二进制 WebSocket 视频流网关：
 * 将 nlk daemon 的 device.stream 零 Base64、零落盘直推给 VS Code Webview WebCodecs / Canvas 渲染层。
 */
export type CustomHttpRequestHandler = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedUrl: URL
) => boolean;

export type CustomWsUpgradeHandler = (
    req: http.IncomingMessage,
    wsSocket: net.Socket,
    initialBytes: Buffer,
    parsedUrl: URL
) => boolean;

export class NetherLinkStreamServer {
    private server?: http.Server;
    private port = 0;
    private readonly authToken = crypto.randomBytes(16).toString('hex');
    private readonly activeSockets = new Set<net.Socket>();
    private customHttpHandler?: CustomHttpRequestHandler;
    private customWsHandler?: CustomWsUpgradeHandler;
    private disposed = false;

    constructor(private readonly callbacks: StreamServerCallbacks) {}

    public setPopoutHandlers(
        httpHandler?: CustomHttpRequestHandler,
        wsHandler?: CustomWsUpgradeHandler
    ): void {
        this.customHttpHandler = httpHandler;
        this.customWsHandler = wsHandler;
    }

    public verifyToken(givenToken: string): boolean {
        const tokenBufA = Buffer.from(givenToken || '', 'utf8');
        const tokenBufB = Buffer.from(this.authToken, 'utf8');
        return tokenBufA.length === tokenBufB.length && crypto.timingSafeEqual(tokenBufA, tokenBufB);
    }

    private startPromise?: Promise<NlkStreamEndpointInfo>;

    public async ensureStarted(): Promise<NlkStreamEndpointInfo> {
        if (this.disposed) {
            throw new Error('NetherLinkStreamServer is disposed');
        }
        if (this.server && this.port > 0) {
            return {
                wsUrl: `ws://127.0.0.1:${this.port}`,
                port: this.port,
                token: this.authToken,
            };
        }
        if (this.startPromise) {
            return this.startPromise;
        }

        const task = (async (): Promise<NlkStreamEndpointInfo> => {
            const srv = http.createServer((req, res) => {
                const remote = req.socket?.remoteAddress || '';
                if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1' && remote !== '::1') {
                    res.writeHead(403);
                    res.end();
                    return;
                }
                if (this.customHttpHandler) {
                    try {
                        const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
                        if (this.customHttpHandler(req, res, parsedUrl)) {
                            return;
                        }
                    } catch {
                        // fallthrough
                    }
                }
                res.writeHead(426, { 'Content-Type': 'text/plain' });
                res.end('Upgrade Required');
            });

            srv.on('upgrade', (req, socket, head) => {
                void this.handleUpgrade(req, socket as net.Socket, head);
            });

            await new Promise<void>((resolve, reject) => {
                srv.once('error', reject);
                srv.listen(0, '127.0.0.1', () => {
                    srv.removeListener('error', reject);
                    resolve();
                });
            });

            if (this.disposed) {
                srv.close();
                throw new Error('NetherLinkStreamServer is disposed');
            }

            const addr = srv.address();
            this.port = typeof addr === 'object' && addr ? addr.port : 0;
            this.server = srv;
            return {
                wsUrl: `ws://127.0.0.1:${this.port}`,
                port: this.port,
                token: this.authToken,
            };
        })();

        this.startPromise = task;
        try {
            return await task;
        } finally {
            if (this.startPromise === task) {
                this.startPromise = undefined;
            }
        }
    }

    public dispose(): void {
        this.disposed = true;
        for (const sock of this.activeSockets) {
            sock.destroy();
        }
        this.activeSockets.clear();
        if (this.server) {
            this.server.close();
            this.server = undefined;
        }
    }

    private async handleUpgrade(req: http.IncomingMessage, wsSocket: net.Socket, head: Buffer): Promise<void> {
        try {
            const remote = wsSocket.remoteAddress || '';
            if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1' && remote !== '::1') {
                wsSocket.destroy();
                return;
            }
            const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
            const givenToken = parsedUrl.searchParams.get('token') || '';
            if (!this.verifyToken(givenToken)) {
                wsSocket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                wsSocket.destroy();
                return;
            }

            const wsKey = req.headers['sec-websocket-key'];
            if (typeof wsKey !== 'string' || !wsKey) {
                wsSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
                wsSocket.destroy();
                return;
            }

            const acceptHash = crypto
                .createHash('sha1')
                .update(wsKey + WS_MAGIC_GUID)
                .digest('base64');

            wsSocket.setNoDelay(true);
            wsSocket.write(
                [
                    'HTTP/1.1 101 Switching Protocols',
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    `Sec-WebSocket-Accept: ${acceptHash}`,
                    '\r\n',
                ].join('\r\n')
            );

            this.activeSockets.add(wsSocket);
            wsSocket.once('close', () => this.activeSockets.delete(wsSocket));
            if (this.customWsHandler && this.customWsHandler(req, wsSocket, head, parsedUrl)) {
                return;
            }
            const deviceId = (parsedUrl.searchParams.get('device') || '').trim();
            const codecsRaw = (parsedUrl.searchParams.get('codecs') || 'h265,h264,mjpeg')
                .split(',')
                .map(s => s.trim().toLowerCase())
                .filter(Boolean);
            const fps = Math.max(1, Math.min(60, Number(parsedUrl.searchParams.get('fps')) || 30));
            const maxEdge = Math.max(256, Math.min(3840, Number(parsedUrl.searchParams.get('maxEdge')) || 1920));
            const quality = Math.max(35, Math.min(96, Number(parsedUrl.searchParams.get('quality')) || 88));

            if (deviceId.startsWith('pc:')) {
                const pcPid = Number(deviceId.slice(3)) || 0;
                await this.bridgeWebSocketToPcWindow(wsSocket, head, {
                    deviceId,
                    pcPid,
                    fps,
                    maxEdge,
                });
                return;
            }

            await this.bridgeWebSocketToDaemon(wsSocket, head, {
                deviceId,
                codecs: codecsRaw.length > 0 ? codecsRaw : ['h265', 'h264', 'mjpeg'],
                fps,
                maxEdge,
                quality,
            });
        } catch {
            this.activeSockets.delete(wsSocket);
            wsSocket.destroy();
        }
    }

    private async bridgeWebSocketToDaemon(
        wsSocket: net.Socket,
        initialWsBytes: Buffer,
        options: {
            readonly deviceId: string;
            readonly codecs: readonly string[];
            readonly fps: number;
            readonly maxEdge: number;
            readonly quality: number;
        }
    ): Promise<void> {
        const sendWsJson = (obj: Record<string, unknown>) => {
            if (!wsSocket.destroyed) {
                wsSocket.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(obj), 'utf8')));
            }
        };

        const daemonInfo = await this.callbacks.ensureStreamDaemon();
        if (this.disposed || wsSocket.destroyed || wsSocket.closed) {
            this.activeSockets.delete(wsSocket);
            return;
        }
        if (!daemonInfo || !daemonInfo.streamCapable) {
            sendWsJson({
                type: 'error',
                code: 'daemon_stream_unsupported',
                message: 'Local nlk daemon does not support streaming yet',
            });
            this.activeSockets.delete(wsSocket);
            wsSocket.end(encodeWsFrame(0x08, Buffer.alloc(0)));
            return;
        }

        const daemonSocket = net.createConnection({ host: '127.0.0.1', port: daemonInfo.port });
        daemonSocket.setNoDelay(true);
        this.activeSockets.add(daemonSocket);

        let closed = false;
        const cleanup = () => {
            if (closed) {
                return;
            }
            closed = true;
            this.activeSockets.delete(wsSocket);
            this.activeSockets.delete(daemonSocket);
            if (!daemonSocket.destroyed) {
                daemonSocket.destroy();
            }
            if (!wsSocket.destroyed) {
                wsSocket.destroy();
            }
            if (options.deviceId) {
                this.callbacks.onStreamClosed?.(options.deviceId);
            }
        };

        wsSocket.on('close', cleanup);
        wsSocket.on('error', cleanup);
        daemonSocket.on('close', cleanup);
        daemonSocket.on('error', err => {
            sendWsJson({ type: 'error', code: 'daemon_unavailable', message: err.message });
            cleanup();
        });

        const wsDecoder = new WsClientFrameDecoder();
        const handleClientBytes = (chunk: Buffer) => {
            if (closed || chunk.length === 0) {
                return;
            }
            try {
                const frames = wsDecoder.push(chunk);
                for (const frame of frames) {
                    if (frame.opcode === 0x08) {
                        // 客户端主动关闭 WebSocket
                        if (!daemonSocket.destroyed) {
                            daemonSocket.write(encodeLengthPrefixedJson({ op: 'stop' }));
                        }
                        cleanup();
                        return;
                    }
                    if (frame.opcode === 0x09) {
                        // Ping -> Pong
                        if (!wsSocket.destroyed) {
                            wsSocket.write(encodeWsFrame(0x0a, frame.payload));
                        }
                        continue;
                    }
                    if (frame.opcode === 0x01) {
                        const cmd = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>;
                        if (cmd && typeof cmd.op === 'string' && !daemonSocket.destroyed) {
                            daemonSocket.write(encodeLengthPrefixedJson(cmd));
                        }
                    }
                }
            } catch {
                cleanup();
            }
        };

        if (initialWsBytes.length > 0) {
            handleClientBytes(initialWsBytes);
        }
        wsSocket.on('data', handleClientBytes);

        daemonSocket.once('connect', () => {
            const params: Record<string, unknown> = {
                codecs: options.codecs,
                fps: options.fps,
                max_edge: options.maxEdge,
                quality: options.quality,
            };
            if (options.deviceId) {
                params.device = options.deviceId;
            }
            daemonSocket.write(
                encodeLengthPrefixedJson({
                    token: daemonInfo.token,
                    method: 'device.stream',
                    params,
                })
            );
        });

        let handshakeDone = false;
        let handshakeBuf: Buffer = Buffer.alloc(0);
        const packetSplitter = new StreamPacketSplitter();
        let waitingKeyframe = false;
        let lastKeyframeRequestAt = 0;

        const requestFreshKeyframe = () => {
            const now = Date.now();
            if (!daemonSocket.destroyed && now - lastKeyframeRequestAt >= 200) {
                lastKeyframeRequestAt = now;
                daemonSocket.write(encodeLengthPrefixedJson({ op: 'keyframe' }));
            }
        };

        const forwardStreamChunks = (chunks: readonly ParsedStreamChunk[]) => {
            for (const item of chunks) {
                if (closed) {
                    return;
                }
                if (wsSocket.destroyed) {
                    cleanup();
                    return;
                }
                if (item.kind === 'meta') {
                    waitingKeyframe = false;
                    if (options.deviceId) {
                        this.callbacks.onStreamMeta?.(options.deviceId, item.meta);
                    }
                    sendWsJson({ type: 'meta', meta: item.meta });
                } else if (item.kind === 'video') {
                    const codecId = item.packet.length >= 5 ? item.packet[4] : 0;
                    if (codecId === 4 || codecId === 5) {
                        // 自包含音频块：背压健康时立即低延迟转发，拥塞时静默丢弃单块防积压且不干扰视频 IDR 参考帧状态
                        if (wsSocket.writableLength <= 2 * 1024 * 1024) {
                            wsSocket.write(encodeWsFrame(0x02, item.packet));
                        }
                        continue;
                    }

                    const flags = item.packet.length >= 6 ? item.packet[5] : 0;
                    const isConfig = (flags & 0x02) !== 0;
                    const isKeyframe = (flags & 0x01) !== 0;

                    // 编解码器初始化配置包 (SPS/PPS/VPS) 体积微小且对 WebCodecs 解码器不可或缺，始终无损透传
                    if (isConfig) {
                        wsSocket.write(encodeWsFrame(0x02, item.packet));
                        continue;
                    }

                    // WebSocket 背压保护：若渲染进程瞬时未消费导致缓冲超 3MB，跳过视频帧并等待下一个 IDR 关键帧再恢复，彻底杜绝丢参考帧引起的花屏
                    if (wsSocket.writableLength > 3 * 1024 * 1024) {
                        waitingKeyframe = true;
                        requestFreshKeyframe();
                        continue;
                    }

                    if (waitingKeyframe) {
                        if (!isKeyframe) {
                            requestFreshKeyframe();
                            continue;
                        }
                        waitingKeyframe = false;
                    }
                    wsSocket.write(encodeWsFrame(0x02, item.packet));
                } else if (item.kind === 'end') {
                    sendWsJson({ type: 'end', info: item.info });
                    wsSocket.end(encodeWsFrame(0x08, Buffer.alloc(0)));
                    cleanup();
                    return;
                }
            }
        };

        daemonSocket.on('data', (chunk: Buffer) => {
            if (closed) {
                return;
            }
            try {
                if (!handshakeDone) {
                    handshakeBuf = handshakeBuf.length === 0 ? chunk : Buffer.concat([handshakeBuf, chunk]);
                    if (handshakeBuf.length < 4) {
                        return;
                    }
                    const ackLen = handshakeBuf.readUInt32BE(0);
                    if (handshakeBuf.length < 4 + ackLen) {
                        return;
                    }
                    const ackJsonText = handshakeBuf.subarray(4, 4 + ackLen).toString('utf8');
                    const remainder = handshakeBuf.subarray(4 + ackLen);
                    handshakeBuf = Buffer.alloc(0);
                    const ack = JSON.parse(ackJsonText) as DaemonControlReply;
                    if (!ack.ok) {
                        sendWsJson({
                            type: 'error',
                            code: ack.error?.code || 'stream_rejected',
                            message: ack.error?.message || 'Failed to open device stream',
                        });
                        wsSocket.end(encodeWsFrame(0x08, Buffer.alloc(0)));
                        cleanup();
                        return;
                    }
                    handshakeDone = true;
                    if (remainder.length > 0) {
                        forwardStreamChunks(packetSplitter.push(remainder));
                    }
                    return;
                }

                forwardStreamChunks(packetSplitter.push(chunk));
            } catch (err) {
                sendWsJson({
                    type: 'error',
                    code: 'protocol_error',
                    message: err instanceof Error ? err.message : String(err),
                });
                cleanup();
            }
        });
    }

    /**
     * 按需将本机/远端 PC 游戏后台窗口捕获（WGC/DWM）推流为与 NetherLink 同构的 NLSV MJPEG 流；
     * 无观看者连接时零采集开销，WebSocket 断开时立即释放捕获循环与输入状态。
     */
    private async bridgeWebSocketToPcWindow(
        wsSocket: net.Socket,
        initialWsBytes: Buffer,
        options: {
            readonly deviceId: string;
            readonly pcPid: number;
            readonly fps: number;
            readonly maxEdge: number;
        }
    ): Promise<void> {
        const sendWsJson = (obj: Record<string, unknown>) => {
            if (!wsSocket.destroyed) {
                wsSocket.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(obj), 'utf8')));
            }
        };

        const captureFn = this.callbacks.capturePcWindowFrame;
        if (!captureFn || options.pcPid <= 0) {
            sendWsJson({
                type: 'error',
                code: 'pc_stream_unavailable',
                message: 'PC background window capture is unavailable on this host',
            });
            wsSocket.end(encodeWsFrame(0x08, Buffer.alloc(0)));
            return;
        }

        let targetFps = Math.max(5, Math.min(30, options.fps || 24));
        let maxHeight = Math.max(180, Math.min(2160, Math.round((options.maxEdge * 9) / 16)));
        const startedAtMs = Date.now();
        let lastMetaKey = '';
        let closed = false;
        let captureInFlight = false;
        let audioInFlight = false;
        let timer: NodeJS.Timeout | undefined;
        let audioTimer: NodeJS.Timeout | undefined;
        const captureAudioFn = this.callbacks.capturePcWindowAudio;

        const cleanup = () => {
            if (closed) {
                return;
            }
            closed = true;
            if (timer) {
                clearInterval(timer);
                timer = undefined;
            }
            if (audioTimer) {
                clearInterval(audioTimer);
                audioTimer = undefined;
            }
            this.activeSockets.delete(wsSocket);
            if (!wsSocket.destroyed) {
                wsSocket.destroy();
            }
            void this.callbacks.postPcWindowInput?.(options.pcPid, {
                op: 'touch',
                phase: 'cancel',
            });
            void this.callbacks.postPcWindowInput?.(options.pcPid, {
                op: 'key',
                action: 'release_all',
            });
            this.callbacks.onStreamClosed?.(options.deviceId);
        };

        wsSocket.on('close', cleanup);
        wsSocket.on('error', cleanup);

        const pumpSingleFrame = async () => {
            if (closed || captureInFlight || wsSocket.destroyed) {
                return;
            }
            if (wsSocket.writableLength > 2 * 1024 * 1024) {
                return;
            }
            captureInFlight = true;
            try {
                const frame = await captureFn(options.pcPid, maxHeight);
                if (closed || wsSocket.destroyed || !frame || frame.jpeg.length === 0) {
                    return;
                }
                const metaKey = `${frame.width}x${frame.height}:${frame.fullWidth}x${frame.fullHeight}`;
                if (metaKey !== lastMetaKey) {
                    lastMetaKey = metaKey;
                    const meta: NlkStreamMeta = {
                        codec: 'mjpeg',
                        encoder: 'wgc-wic-mjpeg',
                        width: frame.width,
                        height: frame.height,
                        full_width: frame.fullWidth,
                        full_height: frame.fullHeight,
                        fps: targetFps,
                    };
                    this.callbacks.onStreamMeta?.(options.deviceId, meta);
                    sendWsJson({ type: 'meta', meta });
                }
                const nlsv = encodeNlsvVideoPacket({
                    codecId: 3,
                    flags: 0x01,
                    width: frame.width,
                    height: frame.height,
                    fullWidth: frame.fullWidth,
                    fullHeight: frame.fullHeight,
                    ptsUs: (Date.now() - startedAtMs) * 1000,
                    payload: frame.jpeg,
                });
                wsSocket.write(encodeWsFrame(0x02, nlsv));
            } catch {
                // 窗口尚未创建或切换瞬间的单帧异常静默跳过，等待下一周期恢复
            } finally {
                captureInFlight = false;
            }
        };

        const restartTimer = () => {
            if (timer) {
                clearInterval(timer);
            }
            const intervalMs = Math.max(33, Math.round(1000 / targetFps));
            timer = setInterval(() => {
                void pumpSingleFrame();
            }, intervalMs);
            timer.unref?.();
        };

        const wsDecoder = new WsClientFrameDecoder();
        const handleClientBytes = (chunk: Buffer) => {
            if (closed || chunk.length === 0) {
                return;
            }
            try {
                const frames = wsDecoder.push(chunk);
                for (const frame of frames) {
                    if (frame.opcode === 0x08) {
                        cleanup();
                        return;
                    }
                    if (frame.opcode === 0x09) {
                        if (!wsSocket.destroyed) {
                            wsSocket.write(encodeWsFrame(0x0a, frame.payload));
                        }
                        continue;
                    }
                    if (frame.opcode === 0x01) {
                        const cmd = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>;
                        if (!cmd || typeof cmd.op !== 'string') {
                            continue;
                        }
                        if ((cmd.op === 'fps' || cmd.op === 'update') && typeof cmd.fps === 'number') {
                            targetFps = Math.max(5, Math.min(30, Math.round(cmd.fps)));
                            if (!closed) {
                                restartTimer();
                            }
                        }
                        if (cmd.op === 'update' && typeof cmd.max_edge === 'number') {
                            const nextEdge = Math.max(256, Math.min(3840, Math.round(cmd.max_edge)));
                            maxHeight = Math.max(180, Math.min(2160, Math.round((nextEdge * 9) / 16)));
                            void pumpSingleFrame();
                        } else if (cmd.op === 'keyframe') {
                            void pumpSingleFrame();
                        } else if (cmd.op === 'stop') {
                            cleanup();
                            return;
                        } else if (cmd.op === 'touch' || cmd.op === 'key' || cmd.op === 'text') {
                            void this.callbacks.postPcWindowInput?.(options.pcPid, cmd);
                        }
                    }
                }
            } catch {
                cleanup();
            }
        };

        if (initialWsBytes.length > 0) {
            handleClientBytes(initialWsBytes);
        }
        wsSocket.on('data', handleClientBytes);

        restartTimer();
        void pumpSingleFrame();

        if (captureAudioFn) {
            const pumpAudioBurst = async () => {
                if (closed || audioInFlight || wsSocket.destroyed) {
                    return;
                }
                if (wsSocket.writableLength > 1.5 * 1024 * 1024) {
                    return;
                }
                audioInFlight = true;
                try {
                    for (let burst = 0; burst < 4; burst++) {
                        if (closed || wsSocket.destroyed) {
                            break;
                        }
                        const aud = await captureAudioFn(options.pcPid);
                        if (!aud || aud.adpcm.length <= 8) {
                            break;
                        }
                        const pkt = encodeNlsvAudioPacket({
                            codecId: 4,
                            sampleRate: aud.sampleRate,
                            channels: aud.channels,
                            sampleFrames: aud.sampleFrames,
                            ptsUs: (Date.now() - startedAtMs) * 1000,
                            payload: aud.adpcm,
                        });
                        if (!closed && !wsSocket.destroyed) {
                            wsSocket.write(encodeWsFrame(0x02, pkt));
                        }
                    }
                } catch {
                    // 单次音频捕获瞬时异常静默忽略
                } finally {
                    audioInFlight = false;
                }
            };
            audioTimer = setInterval(() => {
                void pumpAudioBurst();
            }, 14);
            audioTimer.unref?.();
        }
    }
}
