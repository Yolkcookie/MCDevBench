import * as vscode from 'vscode';
import {
    DEFAULT_GLOBAL_DEBUG_KEYBINDINGS,
    LogFilterRule,
    McdevGlobalDebugKeybindings,
    McdevGlobalSettings,
    normalizeDebugKeyCode,
    normalizeGlobalDebugKeybindings,
    normalizeGlobalLogFilterConfig,
    normalizeLogFilterRules,
    upgradeAndMergeBuiltinLogFilterRules
} from './logFilterRules';

const CONFIG_SECTION = 'mcdev-tools';
const LOG_FILTER_PREFIX = 'logFilter';
const DEBUG_KEYBINDINGS_PREFIX = 'debugKeybindings';

const DEBUG_KEYBINDING_SETTING_MAP: Readonly<Record<keyof McdevGlobalDebugKeybindings, string>> = Object.freeze({
    reload_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadScripts`,
    reload_world_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadWorld`,
    reload_addon_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadAddons`,
    reload_shaders_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadShaders`,
    reload_cross_platform_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadCrossPlatform`,
    reload_key_global: `${DEBUG_KEYBINDINGS_PREFIX}.globalScope`,
});

function inspectGlobalValue<T>(
    config: vscode.WorkspaceConfiguration,
    key: string
): T | undefined {
    const inspected = config.inspect<T>(key);
    return inspected?.globalValue;
}

export function isDebugKeybindingField(field: unknown): field is keyof McdevGlobalDebugKeybindings {
    return typeof field === 'string' && Object.prototype.hasOwnProperty.call(DEBUG_KEYBINDING_SETTING_MAP, field);
}

/**
 * 读取保存在 VS Code 用户全局设置中的 MCDK 全局配置
 */
export function getGlobalSettings(): McdevGlobalSettings {
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const raw = {
        enabled: inspectGlobalValue<boolean>(config, `${LOG_FILTER_PREFIX}.enabled`)
            ?? config.get<boolean>(`${LOG_FILTER_PREFIX}.enabled`),
        mode: inspectGlobalValue<string>(config, `${LOG_FILTER_PREFIX}.mode`)
            ?? config.get<string>(`${LOG_FILTER_PREFIX}.mode`),
        keepError: inspectGlobalValue<boolean>(config, `${LOG_FILTER_PREFIX}.keepError`)
            ?? config.get<boolean>(`${LOG_FILTER_PREFIX}.keepError`),
        ignoreCase: inspectGlobalValue<boolean>(config, `${LOG_FILTER_PREFIX}.ignoreCase`)
            ?? config.get<boolean>(`${LOG_FILTER_PREFIX}.ignoreCase`),
        rules: inspectGlobalValue<LogFilterRule[]>(config, `${LOG_FILTER_PREFIX}.rules`)
            ?? config.get<LogFilterRule[]>(`${LOG_FILTER_PREFIX}.rules`)
    };

    const hideSystemLogs = inspectGlobalValue<boolean>(config, `${LOG_FILTER_PREFIX}.hideSystemLogs`)
        ?? config.get<boolean>(`${LOG_FILTER_PREFIX}.hideSystemLogs`, true);

    const rawKeybindings: Partial<Record<keyof McdevGlobalDebugKeybindings, unknown>> = {};
    for (const [field, settingKey] of Object.entries(DEBUG_KEYBINDING_SETTING_MAP) as [keyof McdevGlobalDebugKeybindings, string][]) {
        const globalVal = inspectGlobalValue<unknown>(config, settingKey);
        rawKeybindings[field] = globalVal !== undefined ? globalVal : config.get<unknown>(settingKey);
    }

    return {
        logFilter: normalizeGlobalLogFilterConfig(raw, false),
        hideSystemLogs,
        debugKeybindings: normalizeGlobalDebugKeybindings(rawKeybindings),
    };
}

export async function setGlobalHideSystemLogs(hide: boolean): Promise<void> {
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    await config.update(
        `${LOG_FILTER_PREFIX}.hideSystemLogs`,
        hide === true ? undefined : false,
        vscode.ConfigurationTarget.Global
    );
}

export async function setGlobalLogFilterEnabled(enabled: boolean): Promise<void> {
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    await config.update(
        `${LOG_FILTER_PREFIX}.enabled`,
        enabled === true ? undefined : false,
        vscode.ConfigurationTarget.Global
    );
}

/**
 * 将单个调试重载按键或全局生效开关自动持久化到 VS Code 用户全局设置（与默认值一致时自动清理保持 settings.json 精简）
 */
export async function setGlobalDebugKeybinding(
    field: keyof McdevGlobalDebugKeybindings,
    value: unknown
): Promise<void> {
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const settingKey = DEBUG_KEYBINDING_SETTING_MAP[field];
    if (field === 'reload_key_global') {
        const boolVal = value === true;
        await config.update(
            settingKey,
            boolVal === DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_key_global ? undefined : boolVal,
            vscode.ConfigurationTarget.Global
        );
        return;
    }

    const normalized = normalizeDebugKeyCode(value, '');
    const defaultVal = DEFAULT_GLOBAL_DEBUG_KEYBINDINGS[field];
    await config.update(
        settingKey,
        normalized === defaultVal ? undefined : normalized,
        vscode.ConfigurationTarget.Global
    );
}

/**
 * 若旧项目 .mcdev.json 中曾保存过非空重载按键，且全局设置尚未显式配置该项，则一次性静默迁移到全局设置
 */
export async function migrateLegacyProjectDebugKeybindings(
    projectDebugOptions: unknown
): Promise<boolean> {
    if (!projectDebugOptions || typeof projectDebugOptions !== 'object' || Array.isArray(projectDebugOptions)) {
        return false;
    }
    const record = projectDebugOptions as Record<string, unknown>;
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    let migrated = false;

    for (const [field, settingKey] of Object.entries(DEBUG_KEYBINDING_SETTING_MAP) as [keyof McdevGlobalDebugKeybindings, string][]) {
        if (inspectGlobalValue<unknown>(config, settingKey) !== undefined) {
            continue;
        }
        if (field === 'reload_key_global') {
            if (record.reload_key_global === true) {
                await setGlobalDebugKeybinding('reload_key_global', true);
                migrated = true;
            }
            continue;
        }
        const candidate = normalizeDebugKeyCode(record[field], '');
        if (candidate && candidate !== DEFAULT_GLOBAL_DEBUG_KEYBINDINGS[field]) {
            await setGlobalDebugKeybinding(field, candidate);
            migrated = true;
        }
    }
    return migrated;
}

/**
 * 自动迁移或清理 VS Code 用户全局 settings.json 中残留的旧版内置日志过滤规则快照：
 * - 若全局 rules 仅包含历史/当前内置规则（无任何用户自定义规则），自动重置为 undefined 以干净跟随插件最新默认规则；
 * - 若同时包含用户自定义规则与旧版内置规则，则原地升级旧版内置项并补齐新增默认项，完整保留用户自定义规则。
 */
export async function migrateLegacyGlobalLogFilterRules(): Promise<boolean> {
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const globalRules = inspectGlobalValue<unknown>(config, `${LOG_FILTER_PREFIX}.rules`);
    if (!Array.isArray(globalRules) || globalRules.length === 0) {
        return false;
    }
    const mode = inspectGlobalValue<string>(config, `${LOG_FILTER_PREFIX}.mode`)
        ?? config.get<string>(`${LOG_FILTER_PREFIX}.mode`);
    if (mode === 'include') {
        return false;
    }
    const normalized = normalizeLogFilterRules(globalRules, false);
    if (normalized.length === 0) {
        return false;
    }
    const result = upgradeAndMergeBuiltinLogFilterRules(normalized);
    if (result.matchedBuiltinCount === 0) {
        return false;
    }
    if (!result.hasCustomRules) {
        await config.update(`${LOG_FILTER_PREFIX}.rules`, undefined, vscode.ConfigurationTarget.Global);
        return true;
    }
    if (result.changed) {
        await config.update(`${LOG_FILTER_PREFIX}.rules`, result.rules, vscode.ConfigurationTarget.Global);
        return true;
    }
    return false;
}
