import * as crypto from 'crypto';
import * as jsonc from 'jsonc-parser';
import { compareSemver, stripFingerprintWrapperOrField } from '../config/versionFingerprint';
import { formatShortTime, isSystemLogLine, LogLevel, ParsedLogLine, parseRawLogLine } from '../runtime/logParser';
import {
    NetherLinkPairingAddressItem,
    NetherLinkPairingOffer,
    NlkDeviceSummary,
    NlkEnvelope,
    NlkExecResult,
    NlkLogRecord,
    RemotePcAgentStatus,
} from './types';

/**
 * 解析 nlk --json 标准输出（自动兼容前置空行或回退多行末段 JSON）
 */
export function parseNlkJsonOutput<T = Record<string, unknown>>(stdout: string): NlkEnvelope<T> | null {
    const trimmed = stdout.trim();
    if (!trimmed) {
        return null;
    }

    try {
        const direct = JSON.parse(trimmed) as unknown;
        if (direct && typeof direct === 'object' && 'ok' in direct) {
            return direct as NlkEnvelope<T>;
        }
    } catch {
        // 若存在多行输出（例如 daemon 前台消息），尝试解析最后一个合法 JSON 行
    }

    const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.startsWith('{') || !line.endsWith('}')) {
            continue;
        }
        try {
            const parsed = JSON.parse(line) as unknown;
            if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
                return parsed as NlkEnvelope<T>;
            }
        } catch {
            // 继续向上查找
        }
    }
    return null;
}

/**
 * 将相对屏幕坐标约束到 [0.001, 0.999] 安全范围，避免触及视口右/下开区间边界被引擎拒绝
 */
export function clampRelativeCoord(value: number): number {
    if (!Number.isFinite(value)) {
        return 0.5;
    }
    const clamped = Math.min(0.999, Math.max(0.001, value));
    return Math.round(clamped * 10000) / 10000;
}

/**
 * 判断设备游戏会话是否处于活跃状态
 */
export function isNlkGamePhaseLive(phase: string | undefined | null): boolean {
    return phase === 'launching' || phase === 'loading' || phase === 'in_world' || phase === 'reattaching';
}

function extractIpFromRemoteEndpoint(remote?: string | null): string {
    const text = (remote || '').trim();
    if (!text) {
        return '';
    }
    if (text.startsWith('[')) {
        const close = text.indexOf(']');
        return close > 1 ? text.slice(1, close) : text;
    }
    const firstColon = text.indexOf(':');
    const lastColon = text.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
        return text.slice(0, firstColon);
    }
    return text;
}

function isLocalOrPrivateLanIp(rawIp: string): boolean {
    let ip = rawIp.trim().toLowerCase();
    if (!ip || ip === 'localhost' || ip === '::1') {
        return true;
    }
    if (ip.startsWith('::ffff:')) {
        ip = ip.slice('::ffff:'.length);
    }
    const v4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
    if (v4Match) {
        const a = Number(v4Match[1]);
        const b = Number(v4Match[2]);
        if (a === 127 || (a === 169 && b === 254)) {
            return true;
        }
        // RFC1918 私网局域网段
        if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
            return true;
        }
        // 100.64.0.0/10 (Tailscale / CGNAT) 及其他公网地址均归为跨网远程
        return false;
    }
    if (ip.startsWith('fe80:')) {
        return true;
    }
    // Tailscale IPv6 ULA 专用网段 fd7a:115c:a1e0::/48
    if (ip.startsWith('fd7a:115c:')) {
        return false;
    }
    if (ip.startsWith('fc') || ip.startsWith('fd')) {
        return true;
    }
    return false;
}

/**
 * 归一化设备连接路由类型：区分 USB 数据线、同网段局域网（LAN）与跨网远程（Tailscale / 公网）。
 */
export function classifyNlkDeviceRoute(
    rawRoute?: string | null,
    remoteEndpoint?: string | null,
    isEmulator = false
): 'usb' | 'lan' | 'remote' {
    if (rawRoute === 'usb') {
        return 'usb';
    }
    if (isEmulator) {
        return 'lan';
    }
    if (rawRoute === 'remote') {
        return 'remote';
    }
    const peerIp = extractIpFromRemoteEndpoint(remoteEndpoint);
    if (peerIp && !isLocalOrPrivateLanIp(peerIp)) {
        return 'remote';
    }
    return 'lan';
}

/**
 * 结合本机网卡名称与 IP 段规则，将配对候选地址分类为“局域网 / 异地组网 (Tailscale 等) / 公网 / 本机模拟器”，
 * 并过滤掉 Clash/Meta 代理 TUN 及无意义的本机内部虚拟桥接网卡噪音。
 */
export function classifyPairingAddresses(
    rawAddresses: readonly string[] | undefined,
    defaultPort = NETHERLINK_DEFAULT_PORT,
    ipToAdapterMap: Readonly<Record<string, string>> = {}
): NetherLinkPairingAddressItem[] {
    if (!rawAddresses || rawAddresses.length === 0) {
        return [];
    }

    interface Candidate extends NetherLinkPairingAddressItem {
        readonly isVirtualBridge: boolean;
    }

    const seenIps = new Set<string>();
    const candidates: Candidate[] = [];

    for (const rawItem of rawAddresses) {
        const trimmed = (rawItem || '').trim().replace(/^nl\+tcp:\/\//i, '');
        if (!trimmed) {
            continue;
        }
        let ip = trimmed;
        let port = defaultPort;
        if (trimmed.startsWith('[')) {
            const close = trimmed.indexOf(']');
            if (close > 1) {
                ip = trimmed.slice(1, close);
                const after = trimmed.slice(close + 1);
                if (after.startsWith(':')) {
                    const p = Number(after.slice(1));
                    if (Number.isFinite(p) && p > 0) {
                        port = p;
                    }
                }
            }
        } else {
            const firstColon = trimmed.indexOf(':');
            const lastColon = trimmed.lastIndexOf(':');
            if (firstColon > 0 && firstColon === lastColon) {
                ip = trimmed.slice(0, firstColon);
                const p = Number(trimmed.slice(firstColon + 1));
                if (Number.isFinite(p) && p > 0) {
                    port = p;
                }
            }
        }

        const normIp = ip.trim();
        if (!normIp || seenIps.has(normIp.toLowerCase())) {
            continue;
        }
        seenIps.add(normIp.toLowerCase());

        const formattedAddr = normIp.includes(':') ? `[${normIp}]:${port}` : `${normIp}:${port}`;

        if (normIp === '10.0.2.2') {
            candidates.push({
                address: formattedAddr,
                ip: normIp,
                kind: 'emulator',
                isVirtualBridge: false,
            });
            continue;
        }

        const rawAdapter = (ipToAdapterMap[normIp] || ipToAdapterMap[normIp.toLowerCase()] || '').trim();
        // 过滤回环、链路本地及透明代理虚拟网卡（198.18.0.0/15, Clash/Meta/Mihomo/Sing-box）
        const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normIp);
        if (v4) {
            const a = Number(v4[1]);
            const b = Number(v4[2]);
            if (a === 127 || (a === 169 && b === 254) || (a === 198 && (b === 18 || b === 19))) {
                continue;
            }
        }
        if (/^(?:meta|clash|mihomo|sing-box|nekobox|tun\d*|utun\d*)\b/i.test(rawAdapter)) {
            continue;
        }

        // 识别各类异地组网 / VPN 软件网卡（Tailscale / ZeroTier / EasyTier / Radmin / WireGuard / 蒲公英 / OpenVPN 等通用）
        const vpnMatch =
            /\b(Tailscale|ZeroTier|WireGuard|Radmin|Hamachi|EasyTier|Nebula|NetBird|OpenVPN|SoftEther|Wintun|Oray|PGY|PgyVisitor|TAP-Windows)\b/i.exec(
                rawAdapter
            ) || (/\bVPN\b/i.test(rawAdapter) ? [rawAdapter, rawAdapter] : null);
        const isCgnatTailscale = Boolean(v4 && Number(v4[1]) === 100 && Number(v4[2]) >= 64 && Number(v4[2]) <= 127);
        const isTailscaleV6 = normIp.toLowerCase().startsWith('fd7a:115c:');
        if (vpnMatch || isCgnatTailscale || isTailscaleV6) {
            const vpnName = vpnMatch
                ? vpnMatch[1]
                : rawAdapter || (isCgnatTailscale || isTailscaleV6 ? 'Tailscale' : undefined);
            candidates.push({
                address: formattedAddr,
                ip: normIp,
                kind: 'remote_vpn',
                adapter: vpnName,
                isVirtualBridge: false,
            });
            continue;
        }

        const isVirtualBridge = /\b(?:vEthernet|WSL|Hyper-V|Docker|VMware|VirtualBox|vboxnet)\b/i.test(rawAdapter);
        if (isLocalOrPrivateLanIp(normIp)) {
            candidates.push({
                address: formattedAddr,
                ip: normIp,
                kind: 'lan',
                adapter: rawAdapter || undefined,
                isVirtualBridge,
            });
        } else {
            candidates.push({
                address: formattedAddr,
                ip: normIp,
                kind: 'public',
                adapter: rawAdapter || undefined,
                isVirtualBridge: false,
            });
        }
    }

    const hasRealNetwork = candidates.some(
        c => !c.isVirtualBridge && (c.kind === 'lan' || c.kind === 'remote_vpn' || c.kind === 'public')
    );
    const filtered = candidates.filter(c => !(hasRealNetwork && c.isVirtualBridge));

    const orderWeight: Record<NetherLinkPairingAddressItem['kind'], number> = {
        lan: 1,
        remote_vpn: 2,
        public: 3,
        emulator: 4,
    };
    filtered.sort((a, b) => orderWeight[a.kind] - orderWeight[b.kind]);

    return filtered.map(({ address, ip, kind, adapter }) => ({
        address,
        ip,
        kind,
        ...(adapter ? { adapter } : {}),
    }));
}

const PAIR_LINK_CIPHER_VERSION = 0x01;
const PAIR_LINK_NONCE_BYTES = 12;
const PAIR_LINK_TAG_BYTES = 12;
const PAIR_LINK_ENC_KEY = Buffer.from('MCDevBench-PairLink-EncKey-2026!', 'utf8');
const PAIR_LINK_MAC_KEY = Buffer.from('MCDevBench-PairLink-MacKey-2026!', 'utf8');

function toBase64UrlNoPad(buf: Buffer): string {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64UrlNoPad(text: string): Buffer | null {
    const cleaned = text.trim();
    if (!cleaned || !/^[A-Za-z0-9\-_]+$/.test(cleaned)) {
        return null;
    }
    const std = cleaned.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (std.length % 4)) % 4;
    if (padLen === 3) {
        return null;
    }
    const decoded = Buffer.from(std + '='.repeat(padLen), 'base64');
    if (toBase64UrlNoPad(decoded) !== cleaned) {
        return null;
    }
    return decoded;
}

function xorPairLinkKeystream(input: Buffer, nonce: Buffer): Buffer {
    const out = Buffer.allocUnsafe(input.length);
    let offset = 0;
    let counter = 0;
    while (offset < input.length) {
        const counterBuf = Buffer.allocUnsafe(4);
        counterBuf.writeUInt32BE(counter >>> 0, 0);
        const block = crypto
            .createHmac('sha256', PAIR_LINK_ENC_KEY)
            .update(nonce)
            .update(counterBuf)
            .digest();
        const chunk = Math.min(32, input.length - offset);
        for (let i = 0; i < chunk; i++) {
            out[offset + i] = input[offset + i] ^ block[i];
        }
        offset += chunk;
        counter += 1;
    }
    return out;
}

/**
 * 将明文配对链接（`mcdevbench://pair?v=1&...`）加密为不含任何明文 IP / 电脑名 / 令牌的认证密文链接：
 * `mcdevbench://pair?c=<Base64URL>`（HMAC-SHA256-CTR + 96-bit HMAC-SHA256 Tag）。
 */
export function encryptPairingUri(plainUri: string, fixedNonce?: Buffer): string {
    const trimmed = (plainUri || '').trim();
    const qIdx = trimmed.indexOf('?');
    if (qIdx < 0 || qIdx === trimmed.length - 1) {
        return trimmed;
    }
    const queryStr = trimmed.slice(qIdx + 1);
    if (queryStr.startsWith('c=')) {
        return trimmed;
    }
    const nonce =
        fixedNonce && fixedNonce.length === PAIR_LINK_NONCE_BYTES
            ? Buffer.from(fixedNonce)
            : crypto.randomBytes(PAIR_LINK_NONCE_BYTES);
    const plainBytes = Buffer.from(queryStr, 'utf8');
    const cipherBytes = xorPairLinkKeystream(plainBytes, nonce);
    const verBuf = Buffer.from([PAIR_LINK_CIPHER_VERSION]);
    const tag = crypto
        .createHmac('sha256', PAIR_LINK_MAC_KEY)
        .update(verBuf)
        .update(nonce)
        .update(cipherBytes)
        .digest()
        .subarray(0, PAIR_LINK_TAG_BYTES);
    const packet = Buffer.concat([verBuf, nonce, cipherBytes, tag]);
    return `mcdevbench://pair?c=${toBase64UrlNoPad(packet)}`;
}

/**
 * 解密 `mcdevbench://pair?c=<Base64URL>` 密文配对链接，还原为明文 `mcdevbench://pair?v=1&...`（若本就是明文则原样返回；验签失败返回 null）。
 */
export function decryptPairingUri(cipherOrPlainUri: string): string | null {
    const match = /(?:mcdevbench|netherlink(?:-mcdk)?):\/\/pair\?[^\s"'<>]+/i.exec(cipherOrPlainUri || '');
    if (!match) {
        return null;
    }
    const extracted = match[0];
    const qIdx = extracted.indexOf('?');
    if (qIdx < 0) {
        return null;
    }
    const qs = extracted.slice(qIdx + 1);
    if (!qs.startsWith('c=')) {
        return extracted;
    }
    const rawB64 = qs.slice(2).split('&')[0];
    const packet = fromBase64UrlNoPad(rawB64);
    const minLen = 1 + PAIR_LINK_NONCE_BYTES + 1 + PAIR_LINK_TAG_BYTES;
    if (!packet || packet.length < minLen || packet[0] !== PAIR_LINK_CIPHER_VERSION) {
        return null;
    }
    const verBuf = packet.subarray(0, 1);
    const nonce = packet.subarray(1, 1 + PAIR_LINK_NONCE_BYTES);
    const cipherBytes = packet.subarray(1 + PAIR_LINK_NONCE_BYTES, packet.length - PAIR_LINK_TAG_BYTES);
    const givenTag = packet.subarray(packet.length - PAIR_LINK_TAG_BYTES);
    const expectedTag = crypto
        .createHmac('sha256', PAIR_LINK_MAC_KEY)
        .update(verBuf)
        .update(nonce)
        .update(cipherBytes)
        .digest()
        .subarray(0, PAIR_LINK_TAG_BYTES);
    if (!crypto.timingSafeEqual(givenTag, expectedTag)) {
        return null;
    }
    const plainBytes = xorPairLinkKeystream(cipherBytes, nonce);
    return `mcdevbench://pair?${plainBytes.toString('utf8')}`;
}

/**
 * 构建供“复制远程配对链接”使用的加密通用配对 URI（PE 手机连接器与远程 Windows PC 均可自动解密识别）：
 * 自动附带主开发机名称并剔除仅本机有效的模拟器回环别名，输出 `mcdevbench://pair?c=<密文>`。
 */
export function buildShareablePairingUri(
    baseUri: string | undefined,
    pcName?: string,
    fixedNonce?: Buffer
): string | undefined {
    const trimmed = (baseUri || '').trim();
    if (!trimmed) {
        return undefined;
    }
    const qIdx = trimmed.indexOf('?');
    if (qIdx < 0) {
        return trimmed;
    }
    const prefix = trimmed.slice(0, qIdx + 1);
    const parts = trimmed.slice(qIdx + 1).split('&').filter(Boolean);
    const epParts = parts.filter(p => p.startsWith('ep='));
    const hasNonEmulatorEp = epParts.some(p => !decodeURIComponent(p).includes('//10.0.2.2:'));
    const cleanedParts = hasNonEmulatorEp
        ? parts.filter(p => !(p.startsWith('ep=') && decodeURIComponent(p).includes('//10.0.2.2:')))
        : parts;
    let normalized = `${prefix}${cleanedParts.join('&')}`;
    if (pcName && pcName.trim() && !/[?&]pc=/i.test(normalized)) {
        normalized += `&pc=${encodeURIComponent(pcName.trim())}`;
    }
    return encryptPairingUri(normalized, fixedNonce);
}

/**
 * 从 nlk pair 返回结果（通常为退出码 10 needs_user_action + data）提取配对信息
 */
export function extractPairingOffer(
    envelope: NlkEnvelope<Record<string, unknown>> | null,
    viaUsb = false
): NetherLinkPairingOffer | null {
    if (!envelope) {
        return null;
    }
    const rawData = (envelope.data && typeof envelope.data === 'object'
        ? envelope.data
        : undefined) as Record<string, unknown> | undefined;
    const code = typeof rawData?.code === 'string' ? rawData.code : undefined;
    const uri = typeof rawData?.uri === 'string' ? rawData.uri : undefined;
    const qrRows = Array.isArray(rawData?.qr_rows)
        ? rawData.qr_rows.filter((row): row is string => typeof row === 'string' && /^[01]+$/.test(row))
        : undefined;
    const address = typeof rawData?.address === 'string' ? rawData.address : undefined;
    const addresses = Array.isArray(rawData?.addresses)
        ? rawData.addresses.filter((item): item is string => typeof item === 'string')
        : undefined;
    const pcName = typeof rawData?.pc_name === 'string' ? rawData.pc_name : undefined;
    const expiresInSec = typeof rawData?.expires_in_s === 'number' ? rawData.expires_in_s : undefined;
    const userSteps = Array.isArray(envelope.error?.user_steps)
        ? envelope.error.user_steps.filter((s): s is string => typeof s === 'string')
        : undefined;

    if (!code && !address && (!userSteps || userSteps.length === 0)) {
        return null;
    }

    return {
        open: Boolean(code || address),
        code,
        uri,
        shareUri: buildShareablePairingUri(uri, pcName),
        qrRows: qrRows && qrRows.length > 0 ? qrRows : undefined,
        address,
        addresses,
        pcName,
        expiresInSec,
        viaUsb,
        userSteps,
    };
}

/**
 * 格式化 nlk sync 输出摘要（支持中英文展示）
 */
export function summarizeSyncResult(data: Record<string, unknown> | undefined, isZh = true): string {
    if (!data) {
        return isZh ? '同步已完成' : 'Sync completed';
    }
    const uploadFiles = typeof data.upload_files === 'number' ? data.upload_files : 0;
    const transfer = data.transfer as Record<string, unknown> | undefined;
    const elapsedMs = typeof transfer?.ms === 'number' ? transfer.ms : undefined;
    const reload = data.reload as Record<string, unknown> | undefined;
    const reloadKind = typeof reload?.kind === 'string' ? reload.kind : 'none';
    const skipped = reload?.skipped === true;

    const parts: string[] = [];
    if (uploadFiles > 0) {
        parts.push(isZh ? `上传 ${uploadFiles} 个文件` : `Uploaded ${uploadFiles} file(s)`);
    } else {
        parts.push(isZh ? '文件无变更' : 'No file changes');
    }

    if (skipped) {
        parts.push(isZh ? '已跳过重载（进入存档后生效）' : 'Reload skipped (applies on next world entry)');
    } else if (reloadKind === 'python') {
        const updated = Array.isArray(reload?.updated) ? reload.updated.length : 0;
        const failed = Array.isArray(reload?.failed) ? reload.failed.length : 0;
        if (failed > 0) {
            parts.push(isZh ? `热更 Python (${updated} 成功, ${failed} 失败)` : `Hot-reloaded Python (${updated} ok, ${failed} failed)`);
        } else {
            parts.push(isZh ? `热更 ${updated} 个 Python 模块` : `Hot-reloaded ${updated} Python module(s)`);
        }
    } else if (reloadKind === 'addons' || reloadKind === 'world') {
        parts.push(isZh ? `已重载存档 (${reloadKind})` : `Reloaded ${reloadKind}`);
    }

    if (elapsedMs !== undefined) {
        parts.push(`${elapsedMs} ms`);
    }

    return parts.join(' · ');
}

function normalizeNlkSystemLogText(rawText: string): string {
    const trimmed = rawText.trim().replace(/[（(]\s*NetherLink\s*[)）]/gi, '').trim();
    if (!trimmed) {
        return '[MCDK] [Game] 状态已更新';
    }
    if (/^\[(?:MCDK|HotReload|Plugin)\]/i.test(trimmed)) {
        return trimmed;
    }
    return `[MCDK] [Game] ${trimmed}`;
}

/**
 * 将 NetherLink Safaia 日志记录转换为侧边栏 InlineLogPanel 统一使用的 ParsedLogLine
 */
export function convertNlkLogRecord(record: NlkLogRecord, nextSeq: number): ParsedLogLine {
    const time = typeof record.t === 'number' && record.t > 0
        ? formatShortTime(new Date(record.t))
        : formatShortTime();
    const rawLevel = (record.level ?? '').toLowerCase();
    const isRawError = rawLevel === 'error' || rawLevel === 'e';
    const isRawWarn = rawLevel === 'warning' || rawLevel === 'warn' || rawLevel === 'w';
    const isRawSystem = rawLevel === 'system';
    const stream: 'stdout' | 'stderr' = isRawError ? 'stderr' : 'stdout';
    const sourceText = isRawSystem
        ? normalizeNlkSystemLogText(record.text ?? '')
        : (record.text ?? '');
    const parsed = parseRawLogLine(sourceText, stream, nextSeq, time);

    let level: LogLevel = parsed.level;
    if (isRawSystem || isSystemLogLine(parsed.text)) {
        level = 'system';
    } else if (isRawError) {
        level = 'error';
    } else if (isRawWarn) {
        level = level === 'error' ? 'error' : 'warn';
    } else if ((rawLevel === 'debug' || rawLevel === 'd') && level === 'info') {
        level = 'debug';
    }

    return {
        seq: nextSeq,
        time: parsed.time,
        level,
        text: parsed.text,
    };
}

/**
 * 选择当前活动目标设备：优先匹配用户已选设备，否则优先唯一在线设备，最后回退首台已配对设备
 */
export function pickTargetDevice(
    devices: readonly NlkDeviceSummary[],
    preferredId: string
): NlkDeviceSummary | undefined {
    if (preferredId) {
        const matched = devices.find(d => d.id === preferredId || d.name === preferredId);
        if (matched) {
            return matched;
        }
    }
    const online = devices.filter(d => d.online);
    if (online.length > 0) {
        return online[0];
    }
    return devices[0];
}

/**
 * 清洗并去重用户设备排序 ID 列表。
 */
export function normalizeDeviceOrderIds(rawIds: readonly unknown[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of rawIds) {
        if (typeof item !== 'string') {
            continue;
        }
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) {
            continue;
        }
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

/**
 * 按用户保存的拖拽顺序重排设备列表：
 * - 已记录在 orderedIds 中的设备严格按用户顺序排列；
 * - 新配对尚未记录顺序的设备保持相对原始顺序追加在末尾。
 */
export function applyDeviceOrder(
    devices: readonly NlkDeviceSummary[],
    orderedIds: readonly string[]
): NlkDeviceSummary[] {
    if (devices.length <= 1 || orderedIds.length === 0) {
        return [...devices];
    }
    const rankById = new Map<string, number>();
    let rank = 0;
    for (const id of orderedIds) {
        if (id && !rankById.has(id)) {
            rankById.set(id, rank++);
        }
    }
    if (rankById.size === 0) {
        return [...devices];
    }
    return devices
        .map((dev, origIdx) => ({
            dev,
            origIdx,
            rank: rankById.get(dev.id),
        }))
        .sort((a, b) => {
            if (a.rank !== undefined && b.rank !== undefined) {
                return a.rank - b.rank;
            }
            if (a.rank !== undefined) {
                return -1;
            }
            if (b.rank !== undefined) {
                return 1;
            }
            return a.origIdx - b.origIdx;
        })
        .map(entry => entry.dev);
}

/**
 * 判定内嵌配对二维码面板是否应当自动收起：
 * - 忽略打开配对前就已经在线的设备（baselineOnlineIds），避免已有在线设备导致二维码刚打开就被误关闭；
 * - 仅当检测到新设备配对上线，或 daemon 明确报告配对口已关闭（消费令牌/超时/取消）时才收起。
 */
export function resolvePairingCompletion(options: {
    readonly daemonPairingOpen?: boolean;
    readonly devices: readonly NlkDeviceSummary[];
    readonly baselineOnlineIds: ReadonlySet<string>;
}): {
    readonly shouldDismiss: boolean;
    readonly newlyOnlineDevice?: NlkDeviceSummary;
} {
    const newlyOnlineDevice = options.devices.find(
        d => d.online && !options.baselineOnlineIds.has(d.id)
    );
    if (newlyOnlineDevice) {
        return {
            shouldDismiss: true,
            newlyOnlineDevice,
        };
    }
    if (options.daemonPairingOpen === false) {
        return {
            shouldDismiss: true,
        };
    }
    return {
        shouldDismiss: false,
    };
}

/**
 * 选择点击“运行游戏（跨端）”时的目标设备：
 * - 若用户显式选中的设备离线或未运行游戏，直接以该设备为目标；
 * - 若当前选中设备已在运行游戏，且列表中存在其他在线但尚未运行游戏的空闲设备，自动调度到下一台空闲在线设备以支持多设备连续启动；
 * - 若所有在线设备均已在运行游戏，则复用当前选中设备。
 */
export function pickLaunchTargetDevice(
    devices: readonly NlkDeviceSummary[],
    preferredId: string
): NlkDeviceSummary | undefined {
    if (devices.length === 0) {
        return undefined;
    }
    const explicitSelected = preferredId
        ? devices.find(d => d.id === preferredId || d.name === preferredId)
        : undefined;
    const primary = explicitSelected ?? pickTargetDevice(devices, '');
    if (!primary || !primary.online) {
        return primary;
    }
    if (!isNlkGamePhaseLive(primary.game?.phase)) {
        return primary;
    }
    const nextIdleOnline = devices.find(
        d => d.online && d.id !== primary.id && !isNlkGamePhaseLive(d.game?.phase)
    );
    return nextIdleOnline ?? primary;
}

/**
 * 选择代码保存同步或全局热重载时的目标设备列表：
 * - 指定了单台 deviceIdOverride 时，仅返回该设备；
 * - 未指定时，优先返回全部“在线且正在运行游戏”的设备（支持多台真机/模拟器同时热重载），若无运行中设备则回退到当前选中的在线设备。
 */
export function pickSyncTargetDevices(
    devices: readonly NlkDeviceSummary[],
    preferredId: string,
    deviceIdOverride?: string
): NlkDeviceSummary[] {
    if (deviceIdOverride) {
        const matched = devices.find(
            d => d.id === deviceIdOverride || d.name === deviceIdOverride
        );
        return matched ? [matched] : [];
    }
    const liveOnline = devices.filter(
        d => d.online && isNlkGamePhaseLive(d.game?.phase)
    );
    if (liveOnline.length > 0) {
        return liveOnline;
    }
    const single = pickTargetDevice(devices, preferredId);
    return single && single.online ? [single] : [];
}

/**
 * 将 nlk exec 的结果格式化为便于阅读的多段文本
 */
export function formatNlkExecOutput(result: NlkExecResult): string {
    const sections: string[] = [];
    if (result.stdout && result.stdout.trim()) {
        sections.push(result.stdout.replace(/\r?\n$/, ''));
    }
    if (result.stderr && result.stderr.trim()) {
        sections.push(`[stderr]\n${result.stderr.replace(/\r?\n$/, '')}`);
    }
    if (result.exception) {
        sections.push(result.exception.traceback || `${result.exception.type}: ${result.exception.message}`);
    } else if (result.value !== null && result.value !== undefined) {
        sections.push(`=> ${result.repr ?? JSON.stringify(result.value)}`);
    } else if (sections.length === 0) {
        sections.push('=> None');
    }
    return sections.join('\n');
}

/** 插件随附 MCDevBench 连接器的全新独立 Android 包名（与官方原版 dev.netherlink 及旧版 dev.netherlink.mcdk 彻底隔离并存） */
export const NETHERLINK_ANDROID_PACKAGE = 'dev.mcdevbench.app';

/** 旧版 v0.2.x 定制连接器 Android 包名（同样监听 47120，升级至 0.3.0 时应自动清理以避免双连接器同时抢占守护进程） */
export const LEGACY_MCDK_ANDROID_PACKAGE = 'dev.netherlink.mcdk';

/** USB 自动配对唤醒的显式 Activity 组件名 */
export const NETHERLINK_LAUNCHER_COMPONENT = 'dev.mcdevbench.app/dev.netherlink.app.LauncherActivity';

/** 连接器开机与更新自启 BroadcastReceiver 组件名 */
export const NETHERLINK_BOOT_RECEIVER_COMPONENT = 'dev.mcdevbench.app/dev.netherlink.agent.BootReceiver';

/** 连接器无界面纯后台 ADB 控制 BroadcastReceiver 组件名 */
export const NETHERLINK_ADB_CONTROL_RECEIVER_COMPONENT =
    'dev.mcdevbench.app/dev.netherlink.agent.AdbControlReceiver';

/** 经 ADB 纯后台唤醒连接器并触发立即重连的广播 Action */
export const NETHERLINK_ADB_WAKE_ACTION = 'dev.netherlink.agent.ADB_WAKE';

/** 经 ADB 纯后台静默配对（免启动 Activity、零跳屏）的广播 Action */
export const NETHERLINK_ADB_PAIR_ACTION = 'dev.netherlink.agent.ADB_PAIR';

/** MCDevBench 独立配对 URI 协议前缀 */
export const NETHERLINK_PAIR_URI_PREFIX = 'mcdevbench://pair?v=1';

/** 定制版桌面守护进程独立默认监听端口（与官方原版 47100 隔离） */
export const NETHERLINK_DEFAULT_PORT = 47120;

/** 跨端实时流编码选项顺序（默认 Auto） */
export const VALID_STREAM_CODEC_MODES = ['auto', 'mjpeg', 'h264', 'h265'] as const;

/** 跨端实时流帧率选项顺序（0 表示 Auto） */
export const VALID_STREAM_FPS_VALUES = [0, 15, 24, 30, 60] as const;

/** 跨端实时流分辨率长边选项顺序（0 表示 Auto，640=360P .. 3840=2160P-4K） */
export const VALID_STREAM_MAX_EDGE_VALUES = [0, 640, 960, 1280, 1920, 2560, 3840] as const;

/**
 * 按设备原生最高分辨率钳制目标长边：当所选分辨率高于设备自身分辨率时，默认以设备最高分辨率为准（只缩不放）。
 */
export function clampStreamMaxEdgeToDevice(
    requestedMaxEdge: number,
    deviceFullWidth?: number,
    deviceFullHeight?: number
): number {
    const safeReq = Math.max(256, Math.min(3840, Math.round(requestedMaxEdge || 1920)));
    if (
        typeof deviceFullWidth === 'number' &&
        typeof deviceFullHeight === 'number' &&
        Number.isFinite(deviceFullWidth) &&
        Number.isFinite(deviceFullHeight) &&
        deviceFullWidth > 0 &&
        deviceFullHeight > 0
    ) {
        const deviceMaxEdge = Math.max(Math.round(deviceFullWidth), Math.round(deviceFullHeight));
        return Math.max(256, Math.min(safeReq, deviceMaxEdge));
    }
    return safeReq;
}

/** 插件随附定制版连接器 APK 文件名 */
export const BUNDLED_NETHERLINK_APK_NAME = 'MCDevBench-1.6.0.apk';

/** 插件随附定制版 MCDevBench 连接器 APK 的 Android versionCode（1.6.0 加固真机音频 OpenSL/AudioDevice 与建图重试 -> 44） */
export const BUNDLED_NETHERLINK_VERSION_CODE = 44;

/** 当前桌面端配套的最新手机端连接器语义化版本号（低于此版本时提示更新至新版 MCDevBench 连接器） */
export const BUNDLED_NETHERLINK_MIN_AGENT_VERSION = '1.6.0';

/**
 * 判断设备上报的 agent_version（及可选的 agent_version_code）是否为旧版连接器：
 * - 语义化版本低于 minVersion（如 < 1.6.0）时判定为过期；
 * - 语义化版本相同时，若上报了正整数 agentVersionCode 且低于 minVersionCode，同样判定为过期。
 */
export function isConnectorAgentOutdated(
    agentVersion: string | undefined | null,
    minVersion = BUNDLED_NETHERLINK_MIN_AGENT_VERSION,
    agentVersionCode?: number | null,
    minVersionCode = BUNDLED_NETHERLINK_VERSION_CODE
): boolean {
    if (typeof agentVersion !== 'string') {
        return false;
    }
    const cleaned = agentVersion.trim().replace(/^v/i, '');
    if (!cleaned) {
        return false;
    }
    const cmp = compareSemver(cleaned, minVersion);
    if (cmp === null) {
        return false;
    }
    if (cmp < 0) {
        return true;
    }
    if (
        cmp === 0 &&
        typeof agentVersionCode === 'number' &&
        Number.isFinite(agentVersionCode) &&
        agentVersionCode > 0 &&
        agentVersionCode < minVersionCode
    ) {
        return true;
    }
    return false;
}

/**
 * 解析删除设备时应通过 ADB 卸载的连接器 Android 包名：
 * 仅对旧版前身（< 0.3.0）卸载旧包名 dev.netherlink.mcdk，其余一律卸载当前包名 dev.mcdevbench.app。
 */
export function resolveUninstallConnectorPackage(agentVersion?: string | null): string {
    if (typeof agentVersion === 'string') {
        const cleaned = agentVersion.trim().replace(/^v/i, '');
        if (cleaned) {
            const cmp = compareSemver(cleaned, '0.3.0');
            if (cmp !== null && cmp < 0) {
                return LEGACY_MCDK_ANDROID_PACKAGE;
            }
        }
    }
    return NETHERLINK_ANDROID_PACKAGE;
}

export interface NlkDaemonOutdatedCheckOptions {
    readonly runningVersion?: string | null;
    readonly expectedVersion: string;
    readonly daemonStartedAtMs?: number | null;
    readonly binaryMtimeMs?: number | null;
}

/**
 * 判断后台常驻 nlk 进程（主 daemon 或 pc-agent）是否落后于当前扩展版本或本地重编二进制。
 */
export function isNlkDaemonOutdated(options: NlkDaemonOutdatedCheckOptions): boolean {
    const running = (options.runningVersion || '').trim().replace(/^v/i, '');
    const expected = (options.expectedVersion || '').trim().replace(/^v/i, '');
    if (running && expected) {
        const cmp = compareSemver(running, expected);
        if (cmp !== null) {
            if (cmp !== 0) {
                return true;
            }
        } else if (running !== expected) {
            return true;
        }
    }
    const startedAt = typeof options.daemonStartedAtMs === 'number' ? options.daemonStartedAtMs : 0;
    const binaryMtime = typeof options.binaryMtimeMs === 'number' ? options.binaryMtimeMs : 0;
    if (startedAt > 0 && binaryMtime > startedAt + 1000) {
        return true;
    }
    return false;
}

/**
 * 检测 adb install 输出是否为签名不一致或版本降级冲突（如设备已装官方原版签名 dev.netherlink）。
 */
export function isApkSignatureConflictError(adbOutput: string): boolean {
    return /INSTALL_FAILED_UPDATE_INCOMPATIBLE|INSTALL_PARSE_FAILED_INCONSISTENT_CERTIFICATES|INSTALL_FAILED_VERSION_DOWNGRADE|signatures do not match/i.test(
        adbOutput
    );
}

/**
 * 判断设备是否为 PE（Android 真机或安卓模拟器）设备（排除远程 Windows PC 与本机 APK 动态转译器）。
 */
export function isPeAndroidDevice(
    dev: Pick<NlkDeviceSummary, 'id' | 'platform' | 'isRemotePc' | 'isApkTranslator'> | undefined | null
): boolean {
    if (!dev) {
        return false;
    }
    return !isRemoteWindowsPcDevice(dev) && !isApkTranslatorDevice(dev);
}

/**
 * 解析点击「更新连接器」时当前处于在线连接状态的 PE 设备：
 * - 指定了 explicitDeviceId 时，仅在该指定设备为在线 PE 设备时返回它（若已离线或非 PE 设备则返回 undefined）；
 * - 未指定 explicitDeviceId 时，优先返回当前选中且在线的旧版/任意 PE 设备，否则返回首台在线旧版 PE 设备或首台在线 PE 设备。
 */
export function resolveConnectedPeConnectorTarget(
    devices: readonly NlkDeviceSummary[],
    explicitDeviceId?: string,
    selectedDeviceId?: string
): NlkDeviceSummary | undefined {
    const trimmedExplicit = (explicitDeviceId || '').trim();
    if (trimmedExplicit) {
        const matched = devices.find(d => d.id === trimmedExplicit || d.name === trimmedExplicit);
        return matched && matched.online && isPeAndroidDevice(matched) ? matched : undefined;
    }
    const onlinePeDevices = devices.filter(d => d.online && isPeAndroidDevice(d));
    if (onlinePeDevices.length === 0) {
        return undefined;
    }
    const trimmedSelected = (selectedDeviceId || '').trim();
    if (trimmedSelected) {
        const selectedOutdated = onlinePeDevices.find(
            d => (d.id === trimmedSelected || d.name === trimmedSelected) && d.agentOutdated
        );
        if (selectedOutdated) {
            return selectedOutdated;
        }
        const selectedAny = onlinePeDevices.find(
            d => d.id === trimmedSelected || d.name === trimmedSelected
        );
        if (selectedAny) {
            return selectedAny;
        }
    }
    return onlinePeDevices.find(d => d.agentOutdated) ?? onlinePeDevices[0];
}

/**
 * 判断 `device.push_apk` 返回的错误是否源于手机端连接的旧版连接器尚未内置 `apk.push` / `agent.install_apk` 无线更新协议。
 */
export function isUnsupportedWirelessApkPushError(
    errorCode?: string | null,
    errorMessage?: string | null
): boolean {
    const code = (errorCode || '').trim().toLowerCase();
    const msg = (errorMessage || '').trim();
    if (code === 'not_implemented') {
        return true;
    }
    return /channel kind is not supported|未知方法\s*agent\.install_apk|unknown method\s*['"]?agent\.install_apk/i.test(
        msg
    );
}

/**
 * 判断设备是否为通过 `nlk pc-agent` 接入的远程 Windows PC 节点。
 */
export function isRemoteWindowsPcDevice(
    dev: Pick<NlkDeviceSummary, 'platform' | 'isRemotePc'> | undefined | null
): boolean {
    return Boolean(dev && (dev.isRemotePc === true || dev.platform === 'windows_pc'));
}

/**
 * 判断设备是否为通过 `nlk apk-agent` 接入的本机 Win64 ARM64->x64 APK 动态转译器。
 */
export function isApkTranslatorDevice(
    dev: Pick<NlkDeviceSummary, 'platform' | 'isApkTranslator'> | undefined | null
): boolean {
    return Boolean(dev && (dev.isApkTranslator === true || dev.platform === 'win64_apk'));
}

/**
 * 将远程设备链路底层返回的英文错误消息本地化为用户易读提示。
 */
export function localizeRemotePcLinkError(
    rawError: string | undefined | null,
    isZh = true
): string | null {
    const text = (rawError || '').trim();
    if (!text) {
        return null;
    }
    if (!isZh) {
        return text;
    }
    if (/link token was not accepted/i.test(text)) {
        return '配对码或配对链接无效或已过期（主开发机可能已刷新配对码或解除了配对），请核对后重试';
    }
    if (/Timed out connecting to master PC/i.test(text)) {
        return '连接主开发机超时，请检查主开发机 IP 地址、47120 端口与防火墙/异地组网状态';
    }
    if (/Encrypted pairing link is invalid or corrupted/i.test(text)) {
        return '密文配对链接无效或已损坏，请在主开发机重新点击“复制本机的配对链接”';
    }
    if (/Pairing rejected or timed out/i.test(text)) {
        return '配对请求被拒绝或已超时，请在主开发机刷新配对码后重试';
    }
    return text;
}

/**
 * 将 `nlk pc-agent status --json` 返回的 data 归一化为前端与宿主共享的 RemotePcAgentStatus。
 */
export function parseRemotePcAgentStatus(
    data: Record<string, unknown> | undefined | null
): RemotePcAgentStatus | null {
    if (!data || typeof data !== 'object') {
        return null;
    }
    const link = (data.link && typeof data.link === 'object' ? data.link : {}) as Record<string, unknown>;
    const game = (data.game && typeof data.game === 'object' ? data.game : {}) as Record<string, unknown>;
    const pairedPc = (data.paired_pc && typeof data.paired_pc === 'object'
        ? data.paired_pc
        : null) as Record<string, unknown> | null;
    const rawLastErr = link.last_error as Record<string, unknown> | string | undefined;
    const lastError =
        typeof rawLastErr === 'string'
            ? rawLastErr
            : rawLastErr && typeof rawLastErr.message === 'string'
              ? rawLastErr.message
              : null;
    const eps = Array.isArray(data.endpoints)
        ? data.endpoints.filter((item): item is string => typeof item === 'string')
        : [];
    const endpoint =
        typeof link.endpoint === 'string' && link.endpoint
            ? link.endpoint
            : eps.length > 0
              ? eps[0]
              : null;

    return {
        running: data.running === true,
        configured: data.configured === true,
        deviceId: typeof data.device_id === 'string' ? data.device_id : '',
        deviceName: typeof data.device_name === 'string' ? data.device_name : '',
        linkState: typeof link.state === 'string' ? link.state : data.running === true ? 'idle' : 'stopped',
        endpoint,
        pairedPcName: pairedPc && typeof pairedPc.name === 'string' ? pairedPc.name : null,
        rttMs: typeof link.rtt_ms === 'number' ? link.rtt_ms : null,
        gamePhase: typeof game.phase === 'string' ? game.phase : 'none',
        worldName: typeof game.world_name === 'string' ? game.world_name : null,
        mcdkAvailable: typeof data.mcdk_available === 'boolean' ? data.mcdk_available : undefined,
        captureAvailable: typeof data.capture_available === 'boolean' ? data.capture_available : undefined,
        lastError,
    };
}

/** 安卓模拟器运行无限世界时隐藏卡顿提示弹窗的全局配置子键 */
export const EMULATOR_HIDE_INFINITE_WORLD_WARNING_SETTING_KEY =
    'androidEmulator.hideInfiniteWorldWarning';

/**
 * 解析工作区 `.mcdev.json` 原始文本对应的生效 `world_type`（0=旧世界, 1=无限世界, 2=超平坦世界；缺省为 2 超平坦世界）。
 */
export function resolveProjectEffectiveWorldType(
    rawMcdevJsonText: string | undefined | null
): number {
    if (typeof rawMcdevJsonText !== 'string' || !rawMcdevJsonText.trim()) {
        return 2;
    }
    try {
        const parsed = jsonc.parse(rawMcdevJsonText, [], { allowTrailingComma: true }) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return 2;
        }
        const business = stripFingerprintWrapperOrField(parsed as Record<string, unknown>);
        const rawType = business.world_type;
        if (typeof rawType === 'number' && (rawType === 0 || rawType === 1 || rawType === 2)) {
            return rawType;
        }
        if (typeof rawType === 'string' && /^[012]$/.test(rawType.trim())) {
            return Number(rawType.trim());
        }
        return 2;
    } catch {
        return 2;
    }
}

/**
 * 判断跨端运行游戏时是否应当弹出安卓模拟器无限世界卡顿提示窗口。
 */
export function shouldPromptEmulatorInfiniteWorldWarning(options: {
    readonly platform: string;
    readonly hideWarning: boolean;
    readonly rawMcdevJsonText?: string | null;
    readonly promptInFlight?: boolean;
}): boolean {
    if (options.platform !== 'emulator' || options.hideWarning || options.promptInFlight) {
        return false;
    }
    return resolveProjectEffectiveWorldType(options.rawMcdevJsonText) === 1;
}

/**
 * 从 `adb shell dumpsys package dev.netherlink` 输出中解析已安装的 versionCode。
 */
export function parseDumpsysPackageVersionCode(dumpsysOutput: string): number | null {
    const match = /\bversionCode=(\d+)\b/.exec(dumpsysOutput);
    if (!match) {
        return null;
    }
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export interface EvaluateGameLeftWorldOptions {
    readonly deviceOnline: boolean;
    readonly gamePhase: string | undefined | null;
    readonly bootStage?: string | null;
    readonly worldEpoch: number | undefined | null;
    readonly enteredWorldObserved: boolean;
    readonly pendingLaunch: boolean;
    readonly busyOperation?: string | null;
    readonly stopping: boolean;
}

/**
 * 判定玩家是否已在跨端游戏内点击「保存并退出」离开测试存档回到主界面：
 * - 设备离线、正在停止（stopping）或 phase 非 'loading' 时返回 false；
 * - 正在执行模组/存档同步或存档/附加包重载（sync / reload-world / reload-addons）期间，引擎会短暂退回 loading 再重进世界，不视为玩家退出；
 * - 新启动尚未首次进入世界（pendingLaunch && !enteredWorldObserved）期间属于首次进档加载，返回 false；
 * - 只要当前会话已进入过世界（enteredWorldObserved 为真，或非启动/忙碌期 world_epoch >= 1 —— 退回主菜单后 stage 会立即被引擎覆盖为 'screen'，不能依赖瞬态 'world_left'），
 *   一旦 phase 退回 'loading'，即使后台 launch 子进程尚未退出，也立即判定玩家已在游戏内离开存档。
 */
export function hasCrossPlatformGameLeftWorld(options: EvaluateGameLeftWorldOptions): boolean {
    if (!options.deviceOnline || options.stopping || options.gamePhase !== 'loading') {
        return false;
    }
    if (options.bootStage === 'reloading_world') {
        return false;
    }
    const op = options.busyOperation || '';
    if (op === 'sync' || op === 'reload-world' || op === 'reload-addons') {
        return false;
    }
    if (options.pendingLaunch && !options.enteredWorldObserved) {
        return false;
    }
    return (
        options.enteredWorldObserved ||
        (!options.pendingLaunch && !op && (options.worldEpoch ?? 0) >= 1)
    );
}

/**
 * 判定已配对设备列表中是否应显示视频流「编码 / 帧率 / 分辨率」三个下拉框：
 * - 本机 Windows x64 直连模式下（nativeViewportSupported === true），受管「动态转译器」与「安卓模拟器」走原生 Win32 窗口定位零拷贝直出，隐藏这三个无效下拉框；
 * - 移动设备（PE 真机）、远程 PC，以及 Remote-SSH / Tunnel 等不支持本机原生窗口内嵌的回退视频流环境，保留显示这三个下拉框。
 */
export function shouldShowDeviceStreamDropdowns(options: {
    readonly nativeViewportSupported: boolean;
    readonly isManagedApkTranslator: boolean;
    readonly isManagedBuiltinEmulator: boolean;
}): boolean {
    if (!options.nativeViewportSupported) {
        return true;
    }
    return !(options.isManagedApkTranslator || options.isManagedBuiltinEmulator);
}

/**
 * 判断设备原始名称与平台是否属于本机唯一受管安卓模拟器（sdk_gphone / mcdk_android_*）。
 */
export function isManagedBuiltinSdkEmulatorName(rawName: string | undefined, platform?: string): boolean {
    if (platform === 'win64_apk' || platform === 'windows_pc' || platform === 'win32_pc') {
        return false;
    }
    const trimmed = (rawName || '').trim();
    if (!trimmed) {
        return false;
    }
    return /\bsdk_gphone/i.test(trimmed) || /^mcdk_android_\d+$/i.test(trimmed);
}

/**
 * 对已配对设备列表中的本机受管安卓模拟器（sdk_gphone）进行单例去重：
 * - 普通手机、远程 PC 与动态转译器保持原样不合并；
 * - 若存在多条受管安卓模拟器记录：
 *   1. 至少有 1 条在线时，保留全部在线模拟器（不隐藏多开在线实例），并移除全部离线冗余项；
 *   2. 全部离线且携带 `paired_at` 时，按 `paired_at` 最大值保留最新配对项，并移除其余较早离线项；
 *   3. 全部离线且均缺少 `paired_at`（例如尚未重启的旧版 daemon 按 device_id 字典序返回）时，
 *      不凭随机 ID 顺序盲目删新留旧，保留全部项等待上线或新版 daemon 接管后再精确清理。
 */
export function deduplicateManagedBuiltinEmulatorDevices<
    T extends {
        readonly id: string;
        readonly name: string;
        readonly online: boolean;
        readonly paired_at?: number;
        readonly platform?: string;
        readonly isRemotePc?: boolean;
        readonly isApkTranslator?: boolean;
    }
>(
    devices: readonly T[],
    rawNamesById?: ReadonlyMap<string, string>,
    preferredDeviceId?: string
): {
    readonly devices: T[];
    readonly keptEmulatorId?: string;
    readonly duplicateIdsToRemove: string[];
} {
    const emuIndices: number[] = [];
    for (let i = 0; i < devices.length; i++) {
        const dev = devices[i];
        if (dev.isRemotePc || dev.isApkTranslator) {
            continue;
        }
        const rawName = rawNamesById?.get(dev.id) ?? dev.name;
        if (isManagedBuiltinSdkEmulatorName(rawName, dev.platform)) {
            emuIndices.push(i);
        }
    }
    if (emuIndices.length <= 1) {
        return {
            devices: [...devices],
            keptEmulatorId: emuIndices.length === 1 ? devices[emuIndices[0]].id : undefined,
            duplicateIdsToRemove: [],
        };
    }

    const getPairedAt = (dev: T): number =>
        typeof dev.paired_at === 'number' && Number.isFinite(dev.paired_at) && dev.paired_at > 0 ? dev.paired_at : 0;

    const pickBestIndex = (candidates: readonly number[]): number => {
        let bestIdx = candidates[0];
        let bestPairedAt = getPairedAt(devices[bestIdx]);
        for (let k = 1; k < candidates.length; k++) {
            const idx = candidates[k];
            const curPairedAt = getPairedAt(devices[idx]);
            if (curPairedAt > bestPairedAt) {
                bestIdx = idx;
                bestPairedAt = curPairedAt;
            } else if (curPairedAt === bestPairedAt) {
                const bestPreferred = Boolean(preferredDeviceId && devices[bestIdx].id === preferredDeviceId);
                if (!bestPreferred) {
                    bestIdx = idx;
                }
            }
        }
        return bestIdx;
    };

    const onlineIndices = emuIndices.filter(idx => devices[idx].online);
    if (onlineIndices.length > 0) {
        const keepIdx = pickBestIndex(onlineIndices);
        const keptId = devices[keepIdx].id;
        const duplicateIdsToRemove: string[] = [];
        const filtered: T[] = [];
        const emuIndexSet = new Set(emuIndices);
        for (let i = 0; i < devices.length; i++) {
            if (emuIndexSet.has(i) && !devices[i].online) {
                duplicateIdsToRemove.push(devices[i].id);
                continue;
            }
            filtered.push(devices[i]);
        }
        return {
            devices: filtered,
            keptEmulatorId: keptId,
            duplicateIdsToRemove,
        };
    }

    const hasTimestamp = emuIndices.some(idx => getPairedAt(devices[idx]) > 0);
    if (!hasTimestamp) {
        const preferredIdx = preferredDeviceId
            ? emuIndices.find(idx => devices[idx].id === preferredDeviceId)
            : undefined;
        return {
            devices: [...devices],
            keptEmulatorId:
                preferredIdx !== undefined ? devices[preferredIdx].id : devices[emuIndices[emuIndices.length - 1]].id,
            duplicateIdsToRemove: [],
        };
    }

    const keepIdx = pickBestIndex(emuIndices);
    const keptId = devices[keepIdx].id;
    const duplicateIdsToRemove: string[] = [];
    const filtered: T[] = [];
    const emuIndexSet = new Set(emuIndices);
    for (let i = 0; i < devices.length; i++) {
        if (emuIndexSet.has(i) && i !== keepIdx) {
            duplicateIdsToRemove.push(devices[i].id);
            continue;
        }
        filtered.push(devices[i]);
    }
    return {
        devices: filtered,
        keptEmulatorId: keptId,
        duplicateIdsToRemove,
    };
}

function sanitizeSerialMap(raw: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== 'object') {
        return out;
    }
    for (const [devId, serial] of Object.entries(raw as Record<string, unknown>)) {
        if (devId && typeof serial === 'string' && serial.trim()) {
            out[devId] = serial.trim();
        }
    }
    return out;
}

/**
 * 初始化 `deviceAdbSerials` 映射：
 * - 以 `globalState` 为全局唯一真源；
 * - 若当前工作区 `workspaceState` 仍残留旧版未迁移条目，将全局尚缺失的键一次性合并进全局并通知清除该工作区旧键，
 *   配合 `pruneStaleDeviceAdbSerials()` 既保证多工作区升级零丢数据，又避免已删设备永久复活。
 */
export function reconcileDeviceAdbSerialMapOnInit(
    globalRaw: unknown,
    workspaceRaw: unknown
): {
    readonly serials: Record<string, string>;
    readonly shouldUpdateGlobal: boolean;
    readonly shouldClearWorkspace: boolean;
} {
    const globalClean = sanitizeSerialMap(globalRaw);
    const workspaceClean = sanitizeSerialMap(workspaceRaw);
    const serials: Record<string, string> = { ...globalClean };
    let addedFromWorkspace = false;
    for (const [devId, serial] of Object.entries(workspaceClean)) {
        if (serials[devId] === undefined) {
            serials[devId] = serial;
            addedFromWorkspace = true;
        }
    }
    const shouldClearWorkspace = workspaceRaw !== undefined;
    const shouldUpdateGlobal = addedFromWorkspace || (globalRaw === undefined && Object.keys(serials).length > 0);
    return {
        serials,
        shouldUpdateGlobal,
        shouldClearWorkspace,
    };
}

/**
 * 为指定设备记录 ADB 序列号，同时排他性清除指向同一物理序列号的旧设备 ID 映射，避免重装/重配对后旧 ID 占坑。
 */
export function assignDeviceAdbSerial(
    current: Readonly<Record<string, string>>,
    deviceId: string,
    serial: string
): {
    readonly serials: Record<string, string>;
    readonly changed: boolean;
} {
    const trimmedId = (deviceId || '').trim();
    const trimmedSerial = (serial || '').trim();
    if (!trimmedId || !trimmedSerial) {
        return { serials: { ...current }, changed: false };
    }
    let changed = current[trimmedId] !== trimmedSerial;
    const next: Record<string, string> = {};
    for (const [id, existingSerial] of Object.entries(current)) {
        if (id !== trimmedId && existingSerial === trimmedSerial) {
            changed = true;
            continue;
        }
        next[id] = existingSerial;
    }
    next[trimmedId] = trimmedSerial;
    return { serials: next, changed };
}

/**
 * 根据 `daemon` 返回的权威已配对设备 ID 集合，清理已不存在（如被 `daemon` 自动去重或外部 CLI 删除）的幽灵 ADB 序列号映射。
 */
export function pruneStaleDeviceAdbSerials(
    current: Readonly<Record<string, string>>,
    activeDeviceIds: ReadonlySet<string>
): {
    readonly serials: Record<string, string>;
    readonly changed: boolean;
} {
    let changed = false;
    const next: Record<string, string> = {};
    for (const [id, serial] of Object.entries(current)) {
        if (!activeDeviceIds.has(id)) {
            changed = true;
            continue;
        }
        next[id] = serial;
    }
    return { serials: next, changed };
}
