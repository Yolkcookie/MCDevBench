import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as jsonc from 'jsonc-parser';
import { McdevConfig, ModDirConfig } from '../types';
import { extractProjectBusinessConfig, isMcfp2KeyStructure } from './versionFingerprint';

export type McdevCompatSeverity = 'error' | 'warning' | 'info';

export type McdevCompatIssueCode =
    | 'json_syntax_error'
    | 'root_not_object'
    | 'invalid_mod_dirs'
    | 'non_ascii_world_folder'
    | 'invalid_log_protocol'
    | 'invalid_pack_link_mode'
    | 'invalid_world_type'
    | 'invalid_game_mode'
    | 'invalid_world_seed'
    | 'legacy_log_filter_plugin'
    | 'missing_plugin_path';

export interface McdevCompatIssue {
    readonly code: McdevCompatIssueCode;
    readonly severity: McdevCompatSeverity;
    readonly field?: string;
    readonly message: string;
    readonly line?: number;
    readonly column?: number;
}

export interface McdevCompatReport {
    readonly hasSyntaxError: boolean;
    readonly config: McdevConfig;
    readonly issues: readonly McdevCompatIssue[];
    readonly extensionOnlyKeys: readonly string[];
}

export interface McdkCliCapabilities {
    readonly isBundled: boolean;
    readonly supportsRunSubcommand: boolean;
    readonly supportsExternalConfig: boolean;
    readonly supportsSessionLane: boolean;
}

const EXTENSION_ONLY_TOP_KEYS = ['game_rules', 'mcdev_tools'] as const;
const cliCapCache = new Map<string, McdkCliCapabilities>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
    const clamped = Math.max(0, Math.min(text.length, offset));
    let line = 1;
    let lastNewline = -1;
    for (let i = 0; i < clamped; i++) {
        if (text.charCodeAt(i) === 10) {
            line += 1;
            lastNewline = i;
        }
    }
    return { line, column: clamped - lastNewline };
}

/**
 * 检测 .mcdev.json 的语法完整性及与原生 mcdk / nlk CLI 的字段兼容性。
 */
export function inspectMcdevJsonCompatibility(
    rawText: string,
    workspacePath?: string
): McdevCompatReport {
    const trimmed = rawText.trim();
    if (!trimmed) {
        return {
            hasSyntaxError: false,
            config: {},
            issues: [],
            extensionOnlyKeys: [],
        };
    }

    const parseErrors: jsonc.ParseError[] = [];
    const parsed: unknown = jsonc.parse(rawText, parseErrors, {
        allowTrailingComma: true,
        disallowComments: false,
    });

    const issues: McdevCompatIssue[] = [];
    if (parseErrors.length > 0) {
        const first = parseErrors[0];
        const pos = offsetToLineColumn(rawText, first.offset);
        const errName = jsonc.printParseErrorCode(first.error);
        issues.push({
            code: 'json_syntax_error',
            severity: 'error',
            message: `.mcdev.json 存在 JSON 语法错误 (${errName}，第 ${pos.line} 行第 ${pos.column} 列)，原生 mcdk 将无法解析。`,
            line: pos.line,
            column: pos.column,
        });
        return {
            hasSyntaxError: true,
            config: isPlainObject(parsed) ? (parsed as McdevConfig) : {},
            issues,
            extensionOnlyKeys: [],
        };
    }

    if (!isPlainObject(parsed)) {
        issues.push({
            code: 'root_not_object',
            severity: 'error',
            message: '.mcdev.json 根节点必须是 JSON 对象（如 {}），否则原生 mcdk 与 nlk 会直接报错退出。',
        });
        return {
            hasSyntaxError: true,
            config: {},
            issues,
            extensionOnlyKeys: [],
        };
    }

    const rawRoot = parsed as Record<string, unknown>;
    const extracted = extractProjectBusinessConfig(rawRoot);
    const rootKeys = Object.keys(rawRoot);
    const isAllMcfp2Namespace = rootKeys.length > 0 && rootKeys.every(k => isMcfp2KeyStructure(k));
    const root: Record<string, unknown> = extracted.foundCurrentEdition
        ? extracted.businessConfig
        : isAllMcfp2Namespace
          ? {}
          : rawRoot;

    // 1. included_mod_dirs：原生 mcdk 与 nlk 强制要求数组
    if (root.included_mod_dirs !== undefined) {
        if (!Array.isArray(root.included_mod_dirs)) {
            issues.push({
                code: 'invalid_mod_dirs',
                severity: 'error',
                field: 'included_mod_dirs',
                message: 'included_mod_dirs 必须是数组（如 ["./"]），单字符串或非数组会导致原生 mcdk 与 nlk 抛异常退出。',
            });
        } else {
            const hasInvalidItem = root.included_mod_dirs.some(item => {
                if (typeof item === 'string') {
                    return false;
                }
                if (isPlainObject(item)) {
                    return item.path !== undefined && typeof item.path !== 'string';
                }
                return true;
            });
            if (hasInvalidItem) {
                issues.push({
                    code: 'invalid_mod_dirs',
                    severity: 'error',
                    field: 'included_mod_dirs',
                    message: 'included_mod_dirs 数组元素必须为路径字符串或包含字符串 path 的对象。',
                });
            }
        }
    }

    // 2. world_folder_name：原生 nlk 严格要求 ASCII [A-Za-z0-9_.-] 且不以 '.' 开头、长度 <= 64
    if (root.world_folder_name !== undefined) {
        if (typeof root.world_folder_name !== 'string') {
            issues.push({
                code: 'non_ascii_world_folder',
                severity: 'error',
                field: 'world_folder_name',
                message: 'world_folder_name 必须为字符串。',
            });
        } else if (
            root.world_folder_name.length > 0 &&
            (!/^[A-Za-z0-9_.-]{1,64}$/.test(root.world_folder_name) || root.world_folder_name.startsWith('.'))
        ) {
            issues.push({
                code: 'non_ascii_world_folder',
                severity: 'warning',
                field: 'world_folder_name',
                message: 'world_folder_name 含中文、空格或特殊字符，跨端 nlk 会拒绝启动；存档目录名建议仅用英文/数字/下划线，中文显示名请写在 world_name。',
            });
        }
    }

    // 3. log_protocol：原生 mcdk 仅接受整数 0 或 1
    if (root.log_protocol !== undefined && root.log_protocol !== 0 && root.log_protocol !== 1) {
        issues.push({
            code: 'invalid_log_protocol',
            severity: 'error',
            field: 'log_protocol',
            message: 'log_protocol 必须为整数 0 (Stdio) 或 1 (Safaia)，否则原生 mcdk 会抛异常退出。',
        });
    }

    // 4. pack_link_mode：原生 mcdk 仅接受 "global" 或 "world"
    if (
        root.pack_link_mode !== undefined &&
        root.pack_link_mode !== 'global' &&
        root.pack_link_mode !== 'world'
    ) {
        issues.push({
            code: 'invalid_pack_link_mode',
            severity: 'error',
            field: 'pack_link_mode',
            message: 'pack_link_mode 必须为 "global" 或 "world"。',
        });
    }

    // 5. world_type 与 game_mode：原生 mcdk / nlk 仅接受整数 0..2
    if (
        root.world_type !== undefined &&
        !(typeof root.world_type === 'number' && Number.isInteger(root.world_type) && root.world_type >= 0 && root.world_type <= 2)
    ) {
        issues.push({
            code: 'invalid_world_type',
            severity: 'error',
            field: 'world_type',
            message: 'world_type 必须为整数 0（旧世界）、1（无限）或 2（平坦）。',
        });
    }

    if (
        root.game_mode !== undefined &&
        !(typeof root.game_mode === 'number' && Number.isInteger(root.game_mode) && root.game_mode >= 0 && root.game_mode <= 2)
    ) {
        issues.push({
            code: 'invalid_game_mode',
            severity: 'error',
            field: 'game_mode',
            message: 'game_mode 必须为整数 0（生存）、1（创造）或 2（冒险）。',
        });
    }

    // 6. world_seed：支持有符号 64 位整数（数字或整数字符串）或 null
    if (
        root.world_seed !== undefined &&
        root.world_seed !== null &&
        !(typeof root.world_seed === 'number' && Number.isFinite(root.world_seed) && Number.isInteger(root.world_seed)) &&
        !(typeof root.world_seed === 'string' && /^-?\d{1,20}$/.test(root.world_seed.trim()))
    ) {
        issues.push({
            code: 'invalid_world_seed',
            severity: 'error',
            field: 'world_seed',
            message: 'world_seed 必须为 64 位整数或 null。',
        });
    }

    // 7. plugins：检测旧版外部 MCDKLogFilter 残留或失效插件路径
    if (Array.isArray(root.plugins)) {
        for (const item of root.plugins) {
            if (!isPlainObject(item)) {
                continue;
            }
            const id = typeof item.id === 'string' ? item.id : '';
            const pluginPath = typeof item.path === 'string' ? item.path.trim() : '';
            if (id === 'MCDKLogFilter' || pluginPath.includes('MCDKLogFilter')) {
                issues.push({
                    code: 'legacy_log_filter_plugin',
                    severity: 'info',
                    field: 'plugins',
                    message: '检测到旧版外部 MCDKLogFilter 插件声明（本扩展已原生内置日志过滤并自动忽略，但命令行直接运行旧版原生 mcdk 时若该 DLL 缺失会报错）。',
                });
                continue;
            }
            if (workspacePath && pluginPath) {
                const resolved = path.isAbsolute(pluginPath)
                    ? pluginPath
                    : path.resolve(workspacePath, pluginPath);
                if (!fs.existsSync(resolved)) {
                    issues.push({
                        code: 'missing_plugin_path',
                        severity: 'warning',
                        field: 'plugins',
                        message: `原生 mcdk 插件路径不存在: ${pluginPath}`,
                    });
                }
            }
        }
    }

    const extensionOnlyKeys = EXTENSION_ONLY_TOP_KEYS.filter(k => root[k] !== undefined);

    return {
        hasSyntaxError: false,
        config: root as McdevConfig,
        issues,
        extensionOnlyKeys,
    };
}

/**
 * 在生成传给 mcdk.exe 的外部 runtime 配置前，对易引发原生 C++ 解析崩溃的畸形字段做无损类型兜底。
 */
export function sanitizeConfigForNativeMcdk(
    config: McdevConfig,
    options?: { readonly preserveExplicitEmptyModDirs?: boolean }
): McdevConfig {
    const out: Record<string, unknown> = { ...config };

    if (typeof out.included_mod_dirs === 'string') {
        const trimmed = out.included_mod_dirs.trim();
        out.included_mod_dirs = [trimmed || './'];
    } else if (Array.isArray(out.included_mod_dirs)) {
        if (out.included_mod_dirs.length === 0 && options?.preserveExplicitEmptyModDirs) {
            out.included_mod_dirs = [];
        } else {
            const validDirs = out.included_mod_dirs.filter(
                (item): item is string | ModDirConfig =>
                    typeof item === 'string' || (isPlainObject(item) && (item.path === undefined || typeof item.path === 'string'))
            );
            out.included_mod_dirs = validDirs.length > 0 ? validDirs : ['./'];
        }
    } else if (out.included_mod_dirs !== undefined) {
        delete out.included_mod_dirs;
    }

    if (out.log_protocol !== undefined && out.log_protocol !== 0 && out.log_protocol !== 1) {
        if (out.log_protocol === '0') {
            out.log_protocol = 0;
        } else if (out.log_protocol === '1') {
            out.log_protocol = 1;
        } else {
            delete out.log_protocol;
        }
    }

    if (out.pack_link_mode !== undefined && out.pack_link_mode !== 'global' && out.pack_link_mode !== 'world') {
        delete out.pack_link_mode;
    }

    if (out.world_type !== undefined) {
        const n = typeof out.world_type === 'string' ? Number(out.world_type) : out.world_type;
        if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 2) {
            out.world_type = n;
        } else {
            delete out.world_type;
        }
    }

    if (out.game_mode !== undefined) {
        const n = typeof out.game_mode === 'string' ? Number(out.game_mode) : out.game_mode;
        if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 2) {
            out.game_mode = n;
        } else {
            delete out.game_mode;
        }
    }

    if (out.world_seed !== undefined && out.world_seed !== null) {
        if (typeof out.world_seed === 'string' && /^-?\d+$/.test(out.world_seed.trim())) {
            try {
                const big = BigInt(out.world_seed.trim());
                if (big >= BigInt('-9223372036854775808') && big <= BigInt('9223372036854775807')) {
                    const num = Number(big);
                    out.world_seed = Number.isSafeInteger(num) ? num : big.toString();
                } else {
                    out.world_seed = null;
                }
            } catch {
                out.world_seed = null;
            }
        } else if (typeof out.world_seed === 'number' && Number.isFinite(out.world_seed) && Number.isInteger(out.world_seed)) {
            out.world_seed = out.world_seed;
        } else {
            out.world_seed = null;
        }
    }

    if (isPlainObject(out.window_style)) {
        const ws: Record<string, unknown> = { ...out.window_style };
        if (Array.isArray(ws.fixed_size)) {
            const w = Number(ws.fixed_size[0]);
            const h = Number(ws.fixed_size[1]);
            if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
                ws.fixed_size = [Math.trunc(w), Math.trunc(h)];
            } else {
                ws.fixed_size = null;
            }
        } else if (ws.fixed_size !== undefined && ws.fixed_size !== null) {
            ws.fixed_size = null;
        }
        if (Array.isArray(ws.fixed_position)) {
            const x = Number(ws.fixed_position[0]);
            const y = Number(ws.fixed_position[1]);
            if (Number.isFinite(x) && Number.isFinite(y)) {
                ws.fixed_position = [Math.trunc(x), Math.trunc(y)];
            } else {
                ws.fixed_position = null;
            }
        } else if (ws.fixed_position !== undefined && ws.fixed_position !== null) {
            ws.fixed_position = null;
        }
        out.window_style = ws;
    }

    return out as McdevConfig;
}

/**
 * 探测指定 mcdk.exe 的 CLI 子命令能力（区分扩展内置引擎与用户通过 mcdkPath 指向的外部旧版原生 mcdk.exe）。
 */
export async function probeMcdkCliCapabilities(
    mcdkPath: string,
    bundledMcdkPath: string
): Promise<McdkCliCapabilities> {
    const normTarget = path.resolve(mcdkPath);
    const normBundled = path.resolve(bundledMcdkPath);
    const isSame =
        process.platform === 'win32'
            ? normTarget.toLowerCase() === normBundled.toLowerCase()
            : normTarget === normBundled;

    if (isSame) {
        return {
            isBundled: true,
            supportsRunSubcommand: true,
            supportsExternalConfig: true,
            supportsSessionLane: true,
        };
    }

    let cacheKey = normTarget;
    try {
        const st = await fs.promises.stat(normTarget);
        cacheKey = `${normTarget}:${Math.trunc(st.mtimeMs)}`;
    } catch {
        // ignore
    }

    const cached = cliCapCache.get(cacheKey);
    if (cached) {
        return cached;
    }

    const helpText = await new Promise<string>(resolve => {
        try {
            const child = cp.spawn(normTarget, ['--help'], {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let out = '';
            const timer = setTimeout(() => {
                child.kill();
                resolve(out);
            }, 3000);
            timer.unref?.();
            child.stdout?.on('data', (c: Buffer) => {
                if (out.length < 16384) {
                    out += c.toString('utf8');
                }
            });
            child.stderr?.on('data', (c: Buffer) => {
                if (out.length < 16384) {
                    out += c.toString('utf8');
                }
            });
            child.once('error', () => {
                clearTimeout(timer);
                resolve(out);
            });
            child.once('close', () => {
                clearTimeout(timer);
                resolve(out);
            });
        } catch {
            resolve('');
        }
    });

    const supportsExternalConfig = /--config\b/.test(helpText);
    const supportsRunSubcommand = /\brun\b/.test(helpText) && supportsExternalConfig;
    const supportsSessionLane = /--lane\b/.test(helpText);

    const caps: McdkCliCapabilities = {
        isBundled: false,
        supportsRunSubcommand,
        supportsExternalConfig,
        supportsSessionLane,
    };
    cliCapCache.set(cacheKey, caps);
    return caps;
}
