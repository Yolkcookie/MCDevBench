export type LogFilterRuleType = 'keyword' | 'regex';
export type LogFilterMode = 'exclude' | 'include';

export interface LogFilterRule {
    type: LogFilterRuleType;
    pattern: string;
}

export interface McdevGlobalLogFilterConfig {
    enabled: boolean;
    mode: LogFilterMode;
    keepError: boolean;
    ignoreCase: boolean;
    rules: LogFilterRule[];
}

export interface McdevGlobalDebugKeybindings {
    reload_key: string;
    reload_world_key: string;
    reload_addon_key: string;
    reload_shaders_key: string;
    reload_cross_platform_key: string;
    reload_key_global: boolean;
}

export interface McdevGlobalSettings {
    logFilter: McdevGlobalLogFilterConfig;
    hideSystemLogs: boolean;
    debugKeybindings: McdevGlobalDebugKeybindings;
}

export const DEFAULT_GLOBAL_DEBUG_KEYBINDINGS: Readonly<McdevGlobalDebugKeybindings> = Object.freeze({
    reload_key: '82',
    reload_world_key: '',
    reload_addon_key: '',
    reload_shaders_key: '',
    reload_cross_platform_key: '',
    reload_key_global: false,
});

/**
 * 适配最新 PC 与 PE 引擎（3.10 / 3.11+）的全局默认日志过滤规则（同时由 mcdk.exe 与跨端日志桥执行）：
 * 覆盖双端启动期、运行期与退出期的引擎内部刷屏噪声，同时精准放行 [INFO/DEBUG][Developer] / [INFO/DEBUG][Engine] 下的真实模组诊断警告、错误与自定义着色器编译错误
 */
export const DEFAULT_GLOBAL_LOG_FILTER_RULES: readonly LogFilterRule[] = Object.freeze([
    {
        type: 'keyword',
        pattern: '[ERROR][Engine] get_world_record: None'
    },
    {
        type: 'keyword',
        pattern: '[ERROR][Engine] post_error_dump: Starting error dump'
    },
    {
        type: 'keyword',
        pattern: '[ERROR][Engine] Error dump: None'
    },
    {
        type: 'keyword',
        pattern: "[ERROR][Engine] set custom switch error 'NoneType' object has no attribute 'global_chat_mgr'"
    },
    {
        type: 'keyword',
        pattern: '[ERROR][Engine] armor hide listener bind failed, defer to UiInitFinished:'
    },
    {
        type: 'regex',
        pattern: '^\\[Python\\]\\s*$'
    },
    {
        type: 'regex',
        pattern: '\\[(?:INFO|DEBUG)\\]\\[Developer\\](?!\\s*\\[(?:warning|error|WARNING|ERROR)\\])'
    },
    {
        type: 'regex',
        pattern: '\\[(?:INFO|DEBUG)\\]\\[Engine\\](?!\\s*\\[(?:warning|error|WARNING|ERROR|Shader Compile Error)\\])'
    },
    {
        type: 'keyword',
        pattern: '[WARNING][Engine] [GlobalAgentRuntime] already started, skip'
    },
    {
        type: 'keyword',
        pattern: '[INFO] Start to clean world pack jsons'
    },
    {
        type: 'regex',
        pattern: 'You register a undefined engine event!!! Minecraft:Engine:(?:Add|Del)ServerPlayerServerEvent'
    },
    {
        type: 'keyword',
        pattern: '[INFO][Engine] [error] use http tick error'
    },
    {
        type: 'keyword',
        pattern: 'shader path: shaders/glsl/netease_selection_dim.fragment'
    },
    {
        type: 'regex',
        pattern: '\\[INFO\\] RN (?:Call|Return): '
    },
    {
        type: 'keyword',
        pattern: 'sendWinPlayWorldDCLog: engine_launch '
    },
    {
        type: 'regex',
        pattern: '\\[INFO\\] (?:CLIENT|SERVER) addon list:'
    },
    {
        type: 'keyword',
        pattern: '=======InitState '
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?ecs_framework '
    },
    {
        type: 'keyword',
        pattern: 'vipLogic.e_entity.VipLogic'
    },
    {
        type: 'regex',
        pattern: '\\[multiHorseUi\\]\\s+\\[Create\\]\\s+self\\.mContainerPos:'
    },
    {
        type: 'keyword',
        pattern: '[_force_enable_graphics_mode_switch] force enable graphics_mode_switch success'
    },
    {
        type: 'keyword',
        pattern: '[INFO] [mcs_log] [MCSSafaia]'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?launch game time:'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?OperationHistoryFactory Reset$'
    },
    {
        type: 'keyword',
        pattern: '[INFO] cpp Call: '
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?(?:PostProcessOperations|BlockTexture) Call$'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?LAUNCHER '
    },
    {
        type: 'keyword',
        pattern: '[EngineNotifyHandlerAuto]'
    },
    {
        type: 'regex',
        pattern: '^\\s*(?:\\[Python\\]\\s*)?\\[(?:py_memory_preload|skin_perf)\\]'
    },
    {
        type: 'keyword',
        pattern: '当前屏幕是否为横屏：'
    },
    {
        type: 'regex',
        pattern: "(?:Error get try on info\\s+exception:|PlayerVipMgr _getTryOnInfo failed:)\\s*'NoneType' object has no attribute 'lottery_mgr_old'"
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?common_str\\d+:\\s*'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?main_type:\\s*(?:jank|fps|performance_opt)\\b'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?sub_type:\\s*launch_game\\b'
    },
    {
        type: 'regex',
        pattern: "^(?:\\[Python\\]\\s*)?extra_info:\\s*\\{'graphics_mode':"
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?operate_type:\\s*(?:py_event|switch)\\b'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?GetSalogData size \\d+'
    },
    {
        type: 'keyword',
        pattern: 'WriteSinglePlayerModeSensitiveLog device is offline!'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?\\[red_point\\]\\s+WARNING:\\s+func_id=\\d+\\s+重复注册'
    },
    {
        type: 'keyword',
        pattern: '[WARNING][Engine] _ShowPetToast skipped, ui_mgr is None'
    },
    {
        type: 'keyword',
        pattern: "[ERROR][Developer] uimanager _node_remove except :  'NoneType' object has no attribute 'remove'"
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?GetGameTipConfig Failure$'
    },
    {
        type: 'keyword',
        pattern: '[INFO] init_graphics_default_level cacheLevel '
    },
    {
        type: 'keyword',
        pattern: '[INFO] [init_graphics_default_level]graphics_default_level:'
    },
    {
        type: 'keyword',
        pattern: '[INFO] send_event_to_js:setGraphicsLevel('
    },
    {
        type: 'keyword',
        pattern: '[INFO] ClientChunk:Server Set Client Chunk Open State :'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?construct shareables definition$'
    },
    {
        type: 'regex',
        pattern: '^(?:\\[Python\\]\\s*)?entity type str server entity not exists$'
    },
    {
        type: 'keyword',
        pattern: '[MinecraftPE] [-----NativeJSCall-----]'
    },
    {
        type: 'keyword',
        pattern: '[Minecraft] NO LOG FILE! - '
    },
    {
        type: 'keyword',
        pattern: '[Minecraft] MinecraftGame::init && MinecraftGame::setSize!'
    },
    {
        type: 'keyword',
        pattern: 'record_offline_login No JSON object could be decoded Error!'
    },
    {
        type: 'keyword',
        pattern: '[MCPE] *** setCachedDeviceId('
    }
]);

export function cloneDefaultLogFilterRules(): LogFilterRule[] {
    return DEFAULT_GLOBAL_LOG_FILTER_RULES.map(rule => ({ ...rule }));
}

export function normalizeLogFilterRules(rawRules: unknown, preserveEmpty = false): LogFilterRule[] {
    if (!Array.isArray(rawRules)) {
        return cloneDefaultLogFilterRules();
    }

    const result: LogFilterRule[] = [];
    for (const entry of rawRules) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const record = entry as Record<string, unknown>;
        const type: LogFilterRuleType = record.type === 'regex' ? 'regex' : 'keyword';
        const pattern = typeof record.pattern === 'string' ? record.pattern : '';
        if (!preserveEmpty && pattern.length === 0) {
            continue;
        }
        result.push({ type, pattern });
    }
    return result;
}

function buildLogFilterRuleKey(rule: LogFilterRule): string {
    return `${rule.type}:${rule.pattern}`;
}

const CURRENT_DEFAULT_RULE_KEY_SET: ReadonlySet<string> = new Set(
    DEFAULT_GLOBAL_LOG_FILTER_RULES.map(buildLogFilterRuleKey)
);

/**
 * 历史版本曾内置、现已升级替换的旧默认规则映射表（用于无缝升级用户 settings.json 中残留的旧快照）
 */
const LEGACY_BUILTIN_RULE_UPGRADES: ReadonlyMap<string, LogFilterRule> = new Map<string, LogFilterRule>([
    [
        'regex:\\[INFO\\]\\[Developer\\](?!\\s*\\[(?:warning|error|WARNING|ERROR)\\])',
        {
            type: 'regex',
            pattern: '\\[(?:INFO|DEBUG)\\]\\[Developer\\](?!\\s*\\[(?:warning|error|WARNING|ERROR)\\])',
        },
    ],
    [
        'regex:\\[INFO\\]\\[Engine\\](?!\\s*\\[(?:warning|error|WARNING|ERROR|Shader Compile Error)\\])',
        {
            type: 'regex',
            pattern: '\\[(?:INFO|DEBUG)\\]\\[Engine\\](?!\\s*\\[(?:warning|error|WARNING|ERROR|Shader Compile Error)\\])',
        },
    ],
    [
        'keyword:[INFO] [mcs_log] [MCSSafaia][on_get_nick_name]',
        {
            type: 'keyword',
            pattern: '[INFO] [mcs_log] [MCSSafaia]',
        },
    ],
    [
        'regex:^(?:\\[Python\\]\\s*)?PostProcessOperations Call$',
        {
            type: 'regex',
            pattern: '^(?:\\[Python\\]\\s*)?(?:PostProcessOperations|BlockTexture) Call$',
        },
    ],
    [
        "keyword:Error get try on info  exception: 'NoneType' object has no attribute 'lottery_mgr_old'",
        {
            type: 'regex',
            pattern: "(?:Error get try on info\\s+exception:|PlayerVipMgr _getTryOnInfo failed:)\\s*'NoneType' object has no attribute 'lottery_mgr_old'",
        },
    ],
    [
        'regex:^(?:\\[Python\\]\\s*)?main_type:\\s*(?:jank|fps)\\b',
        {
            type: 'regex',
            pattern: '^(?:\\[Python\\]\\s*)?main_type:\\s*(?:jank|fps|performance_opt)\\b',
        },
    ],
    [
        'regex:^(?:\\[Python\\]\\s*)?operate_type:\\s*py_event\\b',
        {
            type: 'regex',
            pattern: '^(?:\\[Python\\]\\s*)?operate_type:\\s*(?:py_event|switch)\\b',
        },
    ],
    [
        'regex:^(?:\\[Python\\]\\s*)?\\[(?:py_memory_preload|skin_perf)\\]',
        {
            type: 'regex',
            pattern: '^\\s*(?:\\[Python\\]\\s*)?\\[(?:py_memory_preload|skin_perf)\\]',
        },
    ],
]);

export interface BuiltinLogFilterRulesUpgradeResult {
    rules: LogFilterRule[];
    matchedBuiltinCount: number;
    hasCustomRules: boolean;
    changed: boolean;
}

/**
 * 升级并补齐基于内置默认规则派生的规则列表：
 * - 将旧版单 INFO 内置正则升级为 3.11+ 的 INFO|DEBUG 版本；
 * - 若列表中包含内置规则快照（matchedBuiltinCount > 0），自动去重补齐新版新增的默认规则，同时完整保留用户自定义规则；
 * - 若列表完全由用户自建（matchedBuiltinCount === 0），原样保留不注入默认规则。
 */
export function upgradeAndMergeBuiltinLogFilterRules(
    inputRules: readonly LogFilterRule[]
): BuiltinLogFilterRulesUpgradeResult {
    const upgradedList: LogFilterRule[] = [];
    const seenKeys = new Set<string>();
    let matchedBuiltinCount = 0;
    let hasCustomRules = false;
    let changed = false;

    for (const rule of inputRules) {
        const origKey = buildLogFilterRuleKey(rule);
        const upgraded = LEGACY_BUILTIN_RULE_UPGRADES.get(origKey);
        if (upgraded) {
            matchedBuiltinCount += 1;
            changed = true;
            const upgradedKey = buildLogFilterRuleKey(upgraded);
            if (!seenKeys.has(upgradedKey)) {
                seenKeys.add(upgradedKey);
                upgradedList.push({ ...upgraded });
            }
            continue;
        }
        if (CURRENT_DEFAULT_RULE_KEY_SET.has(origKey)) {
            matchedBuiltinCount += 1;
        } else {
            hasCustomRules = true;
        }
        if (!seenKeys.has(origKey)) {
            seenKeys.add(origKey);
            upgradedList.push({ ...rule });
        } else {
            changed = true;
        }
    }

    if (matchedBuiltinCount > 0) {
        for (const builtin of DEFAULT_GLOBAL_LOG_FILTER_RULES) {
            const key = buildLogFilterRuleKey(builtin);
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                upgradedList.push({ ...builtin });
                changed = true;
            }
        }
    }

    return {
        rules: upgradedList,
        matchedBuiltinCount,
        hasCustomRules,
        changed,
    };
}

export function normalizeGlobalLogFilterConfig(
    raw: Partial<Record<keyof McdevGlobalLogFilterConfig, unknown>> | undefined,
    preserveEmptyRules = false
): McdevGlobalLogFilterConfig {
    const mode: LogFilterMode = raw?.mode === 'include' ? 'include' : 'exclude';
    let rules = raw?.rules === undefined
        ? cloneDefaultLogFilterRules()
        : normalizeLogFilterRules(raw.rules, preserveEmptyRules);
    if (raw?.rules !== undefined && mode === 'exclude' && !preserveEmptyRules && rules.length > 0) {
        rules = upgradeAndMergeBuiltinLogFilterRules(rules).rules;
    }
    return {
        enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : true,
        mode,
        keepError: typeof raw?.keepError === 'boolean' ? raw.keepError : false,
        ignoreCase: typeof raw?.ignoreCase === 'boolean' ? raw.ignoreCase : false,
        rules,
    };
}

/**
 * 构建传给 mcdk.exe 原生内置日志过滤器的 log_filter 配置对象（若项目 .mcdev.json 已自定义 log_filter 则优先保留项目配置）
 */
export function resolveEffectiveLogFilterConfig(
    projectLogFilter: unknown,
    globalLogFilter: McdevGlobalLogFilterConfig
): Record<string, unknown> {
    if (projectLogFilter && typeof projectLogFilter === 'object' && !Array.isArray(projectLogFilter)) {
        return projectLogFilter as Record<string, unknown>;
    }
    return {
        enabled: globalLogFilter.enabled,
        mode: globalLogFilter.mode,
        keepError: globalLogFilter.keepError,
        ignoreCase: globalLogFilter.ignoreCase,
        rules: normalizeLogFilterRules(globalLogFilter.rules, false),
    };
}

/**
 * 清理旧版项目 .mcdev.json 中残留的外部 MCDKLogFilter 插件项
 */
export function stripLegacyLogFilterPlugin(existingPlugins: unknown): unknown[] | undefined {
    if (!Array.isArray(existingPlugins)) {
        return undefined;
    }
    const filtered = existingPlugins.filter(item => {
        if (!item || typeof item !== 'object') {
            return true;
        }
        const record = item as Record<string, unknown>;
        if (record.id === 'MCDKLogFilter') {
            return false;
        }
        if (typeof record.path === 'string' && record.path.includes('MCDKLogFilter')) {
            return false;
        }
        return true;
    });
    return filtered.length > 0 ? filtered : undefined;
}

/**
 * 规范化单个快捷键虚拟键码：保留用户显式清空的空字符串，未设置时回退到默认值，并兼容数字键码
 */
export function normalizeDebugKeyCode(raw: unknown, fallback = ''): string {
    if (raw === undefined || raw === null) {
        return fallback;
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const code = Math.trunc(raw);
        return code > 0 ? String(code) : '';
    }
    if (typeof raw === 'string') {
        return raw.trim();
    }
    return fallback;
}

/**
 * 规范化全局调试按键绑定配置（默认脚本重载键为 "82" 即 R 键）
 */
export function normalizeGlobalDebugKeybindings(
    raw: Partial<Record<keyof McdevGlobalDebugKeybindings, unknown>> | undefined
): McdevGlobalDebugKeybindings {
    return {
        reload_key: normalizeDebugKeyCode(
            raw?.reload_key,
            DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_key
        ),
        reload_world_key: normalizeDebugKeyCode(
            raw?.reload_world_key,
            DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_world_key
        ),
        reload_addon_key: normalizeDebugKeyCode(
            raw?.reload_addon_key,
            DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_addon_key
        ),
        reload_shaders_key: normalizeDebugKeyCode(
            raw?.reload_shaders_key,
            DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_shaders_key
        ),
        reload_cross_platform_key: normalizeDebugKeyCode(
            raw?.reload_cross_platform_key,
            DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_cross_platform_key
        ),
        reload_key_global: typeof raw?.reload_key_global === 'boolean'
            ? raw.reload_key_global
            : DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_key_global,
    };
}

/**
 * 构建注入到 mcdk.exe 运行时配置中的 debug_options（同步全局保存的重载按键，保留项目中可能存在的其他自定义透传字段）
 */
export function resolveEffectiveDebugOptions(
    projectDebugOptions: unknown,
    globalKeybindings: McdevGlobalDebugKeybindings
): Record<string, unknown> {
    const base: Record<string, unknown> =
        projectDebugOptions && typeof projectDebugOptions === 'object' && !Array.isArray(projectDebugOptions)
            ? { ...(projectDebugOptions as Record<string, unknown>) }
            : {};

    delete base.reload_cross_platform_key;

    // reload_key 始终显式写入（包括空字符串 ""），确保用户清除默认 R 键后覆盖内置脚本的 "82" 回退值
    base.reload_key = globalKeybindings.reload_key;

    if (globalKeybindings.reload_world_key) {
        base.reload_world_key = globalKeybindings.reload_world_key;
    } else {
        delete base.reload_world_key;
    }

    if (globalKeybindings.reload_addon_key) {
        base.reload_addon_key = globalKeybindings.reload_addon_key;
    } else {
        delete base.reload_addon_key;
    }

    if (globalKeybindings.reload_shaders_key) {
        base.reload_shaders_key = globalKeybindings.reload_shaders_key;
    } else {
        delete base.reload_shaders_key;
    }

    if (globalKeybindings.reload_key_global) {
        base.reload_key_global = true;
    } else {
        delete base.reload_key_global;
    }

    return base;
}

/**
 * 在扩展宿主侧执行与 mcdk.exe 原生 LogFilter 完全一致的单行日志过滤判断（供跨端 PE 日志流等复用）
 */
export function shouldHideByLogFilter(
    text: string,
    isError: boolean,
    config: McdevGlobalLogFilterConfig
): boolean {
    if (!config.enabled || (isError && config.keepError) || config.rules.length === 0) {
        return false;
    }
    const target = config.ignoreCase ? text.toLowerCase() : text;
    let matched = false;
    for (const rule of config.rules) {
        if (!rule.pattern) {
            continue;
        }
        try {
            if (rule.type === 'keyword') {
                const needle = config.ignoreCase ? rule.pattern.toLowerCase() : rule.pattern;
                if (target.includes(needle)) {
                    matched = true;
                    break;
                }
            } else {
                const re = new RegExp(rule.pattern, config.ignoreCase ? 'i' : '');
                if (re.test(text)) {
                    matched = true;
                    break;
                }
            }
        } catch {
            // 忽略用户手写的无效正则表达式
        }
    }
    return config.mode === 'include' ? !matched : matched;
}

const KNOWN_ENGINE_OFFLINE_PSEUDO_MODULES = [
    'mod/client/system/blockInfoUnlockSysClient.py',
    'mod/client/system/blockMineCountSysClient.py',
    'mod/client/system/petSysClient.py',
    'mod/client/ui/petChatHudScreen.py',
    'mod/client/ui/buttonDragController.py',
    'mod/client/ui/vip_enter_screen.py',
    'mod/client/appmgr/pauseScreenMgr.py',
    'mod/client/ui/pauseScreenUI.py',
    'mod/client/gameChatExtension/chatExtensionClose.py',
    'mod/server/appmgr/playerVipMgr.py',
    'mod/server/appmgr/vipLogic/',
    'framework/engine_notify_handler.py',
    'framework/log_mgr.py',
] as const;

const TRACEBACK_FILE_FRAME_RE = /^\s+File\s+"([^"]+)"/;
const CPP_PY_ERROR_DUMP_FRAME_RE = /^\s*error\s*:\s*filename\s*=\s*([^:\s]+):/;
const MAX_BUFFERED_TRACEBACK_LINES = 36;

const INTERNAL_BRIDGE_HOOK_FILENAMES = [
    'nemc_plain_py_loader.py',
    'nemc_runtime_hooks.py',
    'nemc_reveal_world.py',
    'nl_apk_bridge.py',
    'nl_runtime.py',
    'nl_automation.py',
    '_netherlink.py',
] as const;

function isBuiltinEngineFramePath(filePath: string): boolean {
    if (
        filePath.startsWith('mod/') ||
        filePath.startsWith('minecraft/') ||
        filePath.startsWith('framework/') ||
        filePath === 'ogc_api.py' ||
        filePath.endsWith('/ogc_api.py')
    ) {
        return true;
    }
    return INTERNAL_BRIDGE_HOOK_FILENAMES.some(
        hookName => filePath === hookName || filePath.endsWith(`/${hookName}`)
    );
}

/**
 * 剥离 PC 端日志行首的 `[Python]` 标签及其后至多 1 个分隔空格，必须保留堆栈帧原有的 2 空格缩进
 */
function stripLeadingPythonPrefix(lineText: string): string {
    return lineText.replace(/^\[Python\] ?/, '');
}

function isTracebackChainSeparatorLine(trimmedLine: string): boolean {
    return (
        trimmedLine === 'During handling of the above exception, another exception occurred:' ||
        trimmedLine === 'The above exception was the direct cause of the following exception:'
    );
}

function isPostPyErrorDumpOpenLine(trimmedLine: string): boolean {
    return trimmedLine.startsWith('postPyErrorDump [') && !trimmedLine.includes(']: ');
}

function isPostPyErrorDumpCloseLine(trimmedLine: string): boolean {
    return trimmedLine.startsWith(']: ');
}

/**
 * 检测日志批次末尾是否存在尚未闭合（未收到异常结尾行）的 Python Traceback 起始索引；若已闭合或无 Traceback 则返回 -1
 */
export function findTrailingIncompleteTracebackStart<T>(
    items: readonly T[],
    getText: (item: T) => string
): number {
    let activeStart = -1;
    let inDumpWrapper = false;
    for (let idx = 0; idx < items.length; idx++) {
        const raw = stripLeadingPythonPrefix(getText(items[idx]));
        const trimmed = raw.trim();
        if (activeStart === -1) {
            if (isPostPyErrorDumpOpenLine(trimmed)) {
                activeStart = idx;
                inDumpWrapper = true;
            } else if (trimmed === 'Traceback (most recent call last):') {
                activeStart = idx;
                inDumpWrapper = false;
            }
            continue;
        }
        if (inDumpWrapper) {
            if (isPostPyErrorDumpCloseLine(trimmed) || idx - activeStart + 1 >= MAX_BUFFERED_TRACEBACK_LINES) {
                activeStart = -1;
                inDumpWrapper = false;
            }
            continue;
        }
        if (/^[ \t]/.test(raw) || isTracebackChainSeparatorLine(trimmed)) {
            if (idx - activeStart + 1 >= MAX_BUFFERED_TRACEBACK_LINES) {
                activeStart = -1;
            }
            continue;
        }
        activeStart = trimmed === 'Traceback (most recent call last):' ? idx : -1;
    }
    return activeStart;
}

/**
 * 判断完整缓冲的一段 Python Traceback（或 postPyErrorDump 转储块）是否 100% 属于网易内置大厅/宠物/会员/统计组件在离线测试模式下的无害伪错误：
 * 只要堆栈中出现任何一帧非引擎内置路径（用户模组代码）或不属于已知离线伪错误模块，一律返回 false 完整保留
 */
export function isEngineOfflinePseudoTraceback(lines: readonly string[]): boolean {
    const frameFiles: string[] = [];
    let hitKnownPseudoModule = false;

    for (const rawLine of lines) {
        const clean = stripLeadingPythonPrefix(rawLine);
        const match = TRACEBACK_FILE_FRAME_RE.exec(clean) ?? CPP_PY_ERROR_DUMP_FRAME_RE.exec(clean);
        if (!match) {
            continue;
        }
        const filePath = match[1].replace(/\\/g, '/');
        frameFiles.push(filePath);
        if (KNOWN_ENGINE_OFFLINE_PSEUDO_MODULES.some(mod => filePath.includes(mod))) {
            hitKnownPseudoModule = true;
        }
    }

    if (frameFiles.length === 0 || !hitKnownPseudoModule) {
        return false;
    }

    return frameFiles.every(isBuiltinEngineFramePath);
}

/**
 * 流式整块过滤引擎内置组件的离线伪 Traceback 与 postPyErrorDump 转储块，完整保留用户模组引发的任何真实异常堆栈
 */
export class EnginePseudoTracebackFilter<T> {
    private buffer: T[] = [];
    private inDumpWrapper = false;

    constructor(private readonly getText: (item: T) => string) {}

    public get hasPending(): boolean {
        return this.buffer.length > 0;
    }

    public push(item: T): T[] {
        const raw = stripLeadingPythonPrefix(this.getText(item));
        const trimmed = raw.trim();
        if (this.buffer.length === 0) {
            if (isPostPyErrorDumpOpenLine(trimmed)) {
                this.inDumpWrapper = true;
                this.buffer.push(item);
                return [];
            }
            if (trimmed === 'Traceback (most recent call last):') {
                this.inDumpWrapper = false;
                this.buffer.push(item);
                return [];
            }
            return [item];
        }

        if (this.inDumpWrapper) {
            this.buffer.push(item);
            if (isPostPyErrorDumpCloseLine(trimmed)) {
                const block = this.buffer;
                this.buffer = [];
                this.inDumpWrapper = false;
                if (isEngineOfflinePseudoTraceback(block.map(entry => this.getText(entry)))) {
                    return [];
                }
                return block;
            }
            if (this.buffer.length >= MAX_BUFFERED_TRACEBACK_LINES) {
                return this.flush();
            }
            return [];
        }

        if (/^[ \t]/.test(raw) || isTracebackChainSeparatorLine(trimmed)) {
            this.buffer.push(item);
            if (this.buffer.length >= MAX_BUFFERED_TRACEBACK_LINES) {
                return this.flush();
            }
            return [];
        }

        // 遇到非缩进的异常结尾行（如 AttributeError: ...）或下一条普通日志
        const looksLikeExceptionTail = /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Warning|Interrupt|Exit)\b/.test(
            trimmed
        );
        if (looksLikeExceptionTail) {
            this.buffer.push(item);
            const block = this.buffer;
            this.buffer = [];
            if (isEngineOfflinePseudoTraceback(block.map(entry => this.getText(entry)))) {
                return [];
            }
            return block;
        }

        const flushed = this.flush();
        if (isPostPyErrorDumpOpenLine(trimmed)) {
            this.inDumpWrapper = true;
            this.buffer.push(item);
            return flushed;
        }
        if (trimmed === 'Traceback (most recent call last):') {
            this.inDumpWrapper = false;
            this.buffer.push(item);
            return flushed;
        }
        flushed.push(item);
        return flushed;
    }

    public pushBatch(items: readonly T[]): T[] {
        const out: T[] = [];
        for (const item of items) {
            const emitted = this.push(item);
            if (emitted.length > 0) {
                out.push(...emitted);
            }
        }
        return out;
    }

    public flush(): T[] {
        if (this.buffer.length === 0) {
            return [];
        }
        const pending = this.buffer;
        this.buffer = [];
        this.inDumpWrapper = false;
        if (isEngineOfflinePseudoTraceback(pending.map(entry => this.getText(entry)))) {
            return [];
        }
        return pending;
    }

    public reset(): void {
        this.buffer = [];
        this.inDumpWrapper = false;
    }
}

export interface FilterAnnotatableLogItem {
    readonly text: string;
    readonly level: string;
    readonly filtered?: boolean;
}

/**
 * 为一批日志无损标注 filtered 标记（不丢弃原始行，以便在运行日志面板中无需重启游戏即可实时开关日志过滤器）
 */
export function annotateBatchWithLogFilter<T extends FilterAnnotatableLogItem>(
    items: readonly T[],
    config: McdevGlobalLogFilterConfig
): Array<T & { readonly filtered?: boolean }> {
    if (items.length === 0) {
        return [];
    }
    const evalConfig: McdevGlobalLogFilterConfig = {
        ...config,
        enabled: true,
    };
    if (evalConfig.rules.length === 0 && evalConfig.mode === 'exclude' && evalConfig.keepError) {
        return items.map(item => (item.filtered ? { ...item, filtered: false } : item));
    }

    const hiddenIndices = new Set<number>();
    const survivors: Array<{ idx: number; item: T }> = [];

    for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        if (item.level === 'system') {
            continue;
        }
        if (shouldHideByLogFilter(item.text, item.level === 'error', evalConfig)) {
            hiddenIndices.add(idx);
        } else {
            survivors.push({ idx, item });
        }
    }

    if (!evalConfig.keepError && evalConfig.mode === 'exclude' && survivors.length > 0) {
        const tbFilter = new EnginePseudoTracebackFilter<{ idx: number; item: T }>(entry => entry.item.text);
        const kept = tbFilter.pushBatch(survivors).concat(tbFilter.flush());
        const keptSet = new Set(kept.map(entry => entry.idx));
        for (const entry of survivors) {
            if (!keptSet.has(entry.idx)) {
                hiddenIndices.add(entry.idx);
            }
        }
    }

    return items.map((item, idx) => {
        const nextFiltered = hiddenIndices.has(idx);
        if (Boolean(item.filtered) === nextFiltered) {
            return item;
        }
        return {
            ...item,
            filtered: nextFiltered || undefined,
        };
    });
}
