export type LogLevel = 'info' | 'debug' | 'success' | 'warn' | 'error' | 'system';

export interface ParsedLogLine {
    readonly seq: number;
    readonly time: string;
    readonly level: LogLevel;
    readonly text: string;
    readonly filtered?: boolean;
}

const ANSI_CSI_PATTERN = /\x1b\[([0-9;]*)([a-zA-Z])/g;

function extractAnsiColorHint(raw: string): LogLevel | undefined {
    let hint: LogLevel | undefined;
    let match: RegExpExecArray | null;
    ANSI_CSI_PATTERN.lastIndex = 0;
    while ((match = ANSI_CSI_PATTERN.exec(raw)) !== null) {
        if (match[2] !== 'm') {
            continue;
        }
        const codes = match[1].split(';').map(part => Number.parseInt(part, 10));
        for (const code of codes) {
            if (code === 31 || code === 91) {
                return 'error';
            }
            if (code === 33 || code === 93) {
                hint = hint ?? 'warn';
            } else if (code === 32 || code === 92) {
                hint = hint ?? 'success';
            } else if (code === 36 || code === 96) {
                hint = hint ?? 'debug';
            }
        }
    }
    return hint;
}

export function stripAnsiCodes(raw: string): string {
    return raw
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

export function isSystemLogLine(cleanText: string): boolean {
    const trimmed = cleanText.trim();
    if (!trimmed) {
        return false;
    }

    // 1. MCDB / MCDK / HotReload / Plugin / 动态转译器 / 跨端桥接宿主顶层系统提示（排除真正的错误/警告）
    if (/^\[(?:MCDB|MCDK|HotReload|Plugin|ApkTranslator|NEMC-Dev-Runner|NetherLink)\]/i.test(trimmed)) {
        if (/\[ERROR\]|\[WARN|\bFatal:|\bfailed\b|\berror:/i.test(trimmed)) {
            return false;
        }
        return true;
    }

    // 2. Android / Bionic / GameActivity / JNI 系统宿主与运行时环境初始化日志（系统底层沙盒产生，非网易业务或用户模组日志）
    if (
        /^(?:\[MCPE\]\s*)?\*\*\*\s*setCachedDeviceId\(/.test(trimmed) ||
        /^\[GameActivity\]\s/.test(trimmed) ||
        /^\[Minecraft\]\s+(?:Entering JNI_OnLoad\b|JNI_OnLoad completed\b|android_main starting\.)/.test(trimmed) ||
        /^\[Engine\]\s+Python runtime is ready$/.test(trimmed)
    ) {
        return true;
    }

    // 3. [MCDK] Addons 与 [HotReload] Watchers 的两空格缩进明细子行
    if (/^\s{2,}(?:Debug|Behavior|Resource|World)\s+.*UUID=/.test(cleanText)) {
        return true;
    }
    if (/^\s{2,}(?:Mods|UI|Shaders|Material|Particle|World)\s+\S+/.test(cleanText)) {
        return true;
    }

    // 4. mcdk 世界初始化与部署系统提示（兼容旧版无前缀文本）
    if (
        trimmed === '世界已重置，正在创建新世界...' ||
        trimmed === '已删除旧世界数据，正在创建新世界...' ||
        trimmed === '已从玩法地图源码部署运行时世界数据。' ||
        trimmed === '已更新配置文件中的游戏路径。'
    ) {
        return true;
    }

    // 5. 调试桥注入的脚本加载、整局重载与 IPC 通信通道系统提示（网易游戏引擎内部日志统一交由 logFilterRules 处理）
    const withoutPyPrefix = trimmed.replace(/^\[Python\]\s*/, '');
    if (
        withoutPyPrefix.startsWith('[Script] ') ||
        withoutPyPrefix.startsWith('[RELOAD_GAME]') ||
        withoutPyPrefix.startsWith('LoadWindowsAddonPy:') ||
        withoutPyPrefix.startsWith('[IPCSystem]')
    ) {
        return true;
    }

    return false;
}

export function classifyLogLine(cleanText: string, stream: 'stdout' | 'stderr', ansiHint?: LogLevel): LogLevel {
    const trimmed = cleanText.trim();
    const withoutPyPrefix = trimmed.replace(/^\[Python\]\s*/, '');

    if (
        ansiHint === 'error' ||
        /\[(?:ERROR|ERR)\]/i.test(trimmed) ||
        trimmed.includes('Traceback (most recent call last):') ||
        /^(?:[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception)|SyntaxError|IndentationError|KeyError|ValueError|TypeError|AttributeError|ZeroDivisionError|RuntimeError|ImportError|NameError):/.test(
            withoutPyPrefix
        )
    ) {
        return 'error';
    }

    if (/\[WARN(?:ING)?\]/i.test(trimmed)) {
        return 'warn';
    }

    // 系统日志优先于 ANSI 绿色着色判定（例如 [MCDK] MCP Server 虽为绿色但属于系统启动日志）
    if (isSystemLogLine(cleanText)) {
        return 'system';
    }

    if (/\[suc\]/i.test(trimmed)) {
        return 'success';
    }

    if (/\[debug\]/i.test(trimmed)) {
        return 'debug';
    }

    if (ansiHint) {
        return ansiHint;
    }

    if (stream === 'stderr' && trimmed.length > 0) {
        return 'error';
    }

    return 'info';
}

export function formatShortTime(date = new Date()): string {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
}

export class StreamLineSplitter {
    private remainder = '';

    public push(chunk: string): string[] {
        if (!chunk) {
            return [];
        }
        const combined = this.remainder + chunk;
        const parts = combined.split(/\r?\n/);
        this.remainder = parts.pop() ?? '';
        return parts;
    }

    public flush(): string[] {
        if (!this.remainder) {
            return [];
        }
        const last = this.remainder;
        this.remainder = '';
        return [last];
    }
}

export function parseRawLogLine(
    rawLine: string,
    stream: 'stdout' | 'stderr',
    seq: number,
    time = formatShortTime()
): ParsedLogLine {
    const ansiHint = extractAnsiColorHint(rawLine);
    const text = stripAnsiCodes(rawLine);
    const level = classifyLogLine(text, stream, ansiHint);
    return { seq, time, level, text };
}

/**
 * 为指定模组名计算下一个带 #序号 的实例标签（第一个标签固定从 #1 开始，自动复用已释放的最小正整数序号）
 */
export function computeNextIndexedSessionLabel(
    baseName: string,
    existingLabels: Iterable<string>
): string {
    const cleanBase = (baseName || '').trim() || 'Minecraft';
    const usedIndices = new Set<number>();
    const prefix = `${cleanBase} #`;
    for (const label of existingLabels) {
        if (label.startsWith(prefix)) {
            const rest = label.slice(prefix.length).trim();
            const parsed = Number.parseInt(rest, 10);
            if (Number.isFinite(parsed) && parsed >= 1 && String(parsed) === rest) {
                usedIndices.add(parsed);
            }
        }
    }
    let idx = 1;
    while (usedIndices.has(idx)) {
        idx += 1;
    }
    return `${cleanBase} #${idx}`;
}
