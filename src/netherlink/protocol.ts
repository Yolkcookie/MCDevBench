import { formatShortTime, LogLevel, ParsedLogLine, parseRawLogLine } from '../runtime/logParser';
import {
    NetherLinkPairingOffer,
    NlkDeviceSummary,
    NlkEnvelope,
    NlkExecResult,
    NlkLogRecord,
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
    const stream: 'stdout' | 'stderr' = rawLevel === 'error' ? 'stderr' : 'stdout';
    const sourceText = rawLevel === 'system'
        ? normalizeNlkSystemLogText(record.text ?? '')
        : (record.text ?? '');
    const parsed = parseRawLogLine(sourceText, stream, nextSeq, time);

    let level: LogLevel = parsed.level;
    if (rawLevel === 'error') {
        level = 'error';
    } else if (rawLevel === 'warning' || rawLevel === 'warn') {
        level = level === 'error' ? 'error' : 'warn';
    } else if (rawLevel === 'system') {
        level = 'system';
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

/** 插件随附定制版 NetherLink MCDK 的独立 Android 包名（与官方原版 dev.netherlink 隔离并存） */
export const NETHERLINK_ANDROID_PACKAGE = 'dev.netherlink.mcdk';

/** USB 自动配对唤醒的显式 Activity 组件名 */
export const NETHERLINK_LAUNCHER_COMPONENT = 'dev.netherlink.mcdk/dev.netherlink.app.LauncherActivity';

/** 定制版独立配对 URI 协议前缀 */
export const NETHERLINK_PAIR_URI_PREFIX = 'netherlink-mcdk://pair?v=1';

/** 定制版桌面守护进程独立默认监听端口（与官方原版 47100 隔离） */
export const NETHERLINK_DEFAULT_PORT = 47120;

/** 插件随附定制版 APK 文件名 */
export const BUNDLED_NETHERLINK_APK_NAME = 'NetherLink-MCDK-0.2.4.apk';

/** 插件随附增强版 NetherLink MCDK APK 的 Android versionCode（0.2.4 -> 9） */
export const BUNDLED_NETHERLINK_VERSION_CODE = 9;

/**
 * 检测 adb install 输出是否为签名不一致或版本降级冲突（如设备已装官方原版签名 dev.netherlink）。
 */
export function isApkSignatureConflictError(adbOutput: string): boolean {
    return /INSTALL_FAILED_UPDATE_INCOMPATIBLE|INSTALL_PARSE_FAILED_INCONSISTENT_CERTIFICATES|INSTALL_FAILED_VERSION_DOWNGRADE|signatures do not match/i.test(
        adbOutput
    );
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
