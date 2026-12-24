import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import * as vscode from 'vscode';
import * as jsonc from 'jsonc-parser';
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
import {
    VERSION_FINGERPRINT_KEY,
    evaluateVersionFingerprint,
    generateVersionFingerprint,
    reconcileGlobalSettingsOnDisk
} from './versionFingerprint';

export const MCDEV_ROOT_SETTING_KEY = 'mcdev-tools';
const LOG_FILTER_PREFIX = 'logFilter';
const DEBUG_KEYBINDINGS_PREFIX = 'debugKeybindings';

let boundGlobalSettingsFilePath: string | undefined;
let selfUpdatingGlobalSettings = false;

const DEBUG_KEYBINDING_SETTING_MAP: Readonly<Record<keyof McdevGlobalDebugKeybindings, string>> = Object.freeze({
    reload_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadScripts`,
    reload_world_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadWorld`,
    reload_addon_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadAddons`,
    reload_shaders_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadShaders`,
    reload_cross_platform_key: `${DEBUG_KEYBINDINGS_PREFIX}.reloadCrossPlatform`,
    reload_key_global: `${DEBUG_KEYBINDINGS_PREFIX}.globalScope`,
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 解析当前 VS Code 实例正在使用的用户全局 settings.json 绝对路径。
 */
export function resolveUserGlobalSettingsPath(context: vscode.ExtensionContext): string {
    if (context?.globalStorageUri?.fsPath) {
        // <UserDataDir>/User/globalStorage/<publisher>.<name> -> <UserDataDir>/User/settings.json
        const candidate = path.resolve(context.globalStorageUri.fsPath, '..', '..', 'settings.json');
        const parentDir = path.dirname(candidate);
        if (fs.existsSync(candidate) || fs.existsSync(parentDir)) {
            return candidate;
        }
    }
    if (process.platform === 'win32' && process.env.APPDATA) {
        return path.join(process.env.APPDATA, 'Code', 'User', 'settings.json');
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'settings.json');
    }
    return path.join(os.homedir(), '.config', 'Code', 'User', 'settings.json');
}

/**
 * 启动激活或配置变更时校验 VS Code 用户全局 settings.json 中的版本指纹：
 * 指纹缺失或异常时自动将旧设置重命名归档至 "mcdev-tools_old" 并重置。
 */
export async function verifyAndReconcileGlobalSettingsFingerprint(
    context?: vscode.ExtensionContext
): Promise<boolean> {
    if (selfUpdatingGlobalSettings) {
        return false;
    }
    if (context) {
        boundGlobalSettingsFilePath = resolveUserGlobalSettingsPath(context);
    }
    if (!boundGlobalSettingsFilePath) {
        return false;
    }

    selfUpdatingGlobalSettings = true;
    try {
        const result = await reconcileGlobalSettingsOnDisk(boundGlobalSettingsFilePath);
        if (result.action === 'archived') {
            void vscode.window.showWarningMessage(
                '[MC Dev Tools] 检测到旧版或版本指纹异常的全局设置，已将其归档为 "mcdev-tools_old" 并重置为当前版本默认设置。'
            );
            return true;
        }
        return result.action === 'upgraded' || result.action === 'initialized';
    } catch (err) {
        console.warn('[MCDevTools] 校验全局 settings.json 版本指纹失败:', err);
        return false;
    } finally {
        setTimeout(() => {
            selfUpdatingGlobalSettings = false;
        }, 400).unref?.();
    }
}

/**
 * 读取统一收纳在 "mcdev-tools" 顶层对象内的合法全局配置字典（若指纹异常则自动作废忽略并返回空字典）。
 */
export function getValidatedMcdevSettingsMap(): Record<string, unknown> {
    // 优先直接从已绑定的全局 settings.json 磁盘镜像或 VS Code Configuration 读取，避免文件刚归档后内存缓存滞后
    const rootConfig = vscode.workspace.getConfiguration();
    const inspected = rootConfig.inspect<Record<string, unknown>>(MCDEV_ROOT_SETTING_KEY);
    const candidate = inspected?.workspaceValue ?? inspected?.globalValue;

    if (isPlainObject(candidate)) {
        const evalRes = evaluateVersionFingerprint(candidate[VERSION_FINGERPRINT_KEY]);
        if (evalRes.status !== 'anomaly') {
            return candidate;
        }
    }

    if (boundGlobalSettingsFilePath && fs.existsSync(boundGlobalSettingsFilePath)) {
        try {
            const raw = jsonc.parse(fs.readFileSync(boundGlobalSettingsFilePath, 'utf8'), [], {
                allowTrailingComma: true,
            }) as Record<string, unknown>;
            const diskObj = raw?.[MCDEV_ROOT_SETTING_KEY];
            if (isPlainObject(diskObj)) {
                const evalRes = evaluateVersionFingerprint(diskObj[VERSION_FINGERPRINT_KEY]);
                if (evalRes.status !== 'anomaly') {
                    return diskObj;
                }
            }
        } catch {
            // ignore
        }
    }

    return {};
}

/**
 * 从统一 "mcdev-tools" 对象中读取指定子键（如 "mcdkPath"、"debugKeybindings.reloadScripts"），未配置时返回 defaultValue。
 */
export function getMcdevSetting<T>(subKey: string, defaultValue: T): T {
    const map = getValidatedMcdevSettingsMap();
    if (Object.prototype.hasOwnProperty.call(map, subKey) && map[subKey] !== undefined) {
        return map[subKey] as T;
    }
    return defaultValue;
}

/**
 * 更新统一 "mcdev-tools" 对象内的指定子键，并始终确保顶层带有当前版本的合法 version_fingerprint。
 * 当 value 为 undefined 或与 defaultValue 相同时自动移除该子键，保持 settings.json 精简。
 */
export async function updateMcdevSetting(
    subKey: string,
    value: unknown,
    defaultValue?: unknown
): Promise<void> {
    const currentMap = getValidatedMcdevSettingsMap();
    const nextMap: Record<string, unknown> = {
        [VERSION_FINGERPRINT_KEY]: generateVersionFingerprint(),
    };

    for (const [k, v] of Object.entries(currentMap)) {
        if (k !== VERSION_FINGERPRINT_KEY && k !== subKey && v !== undefined) {
            nextMap[k] = v;
        }
    }

    const shouldOmit =
        value === undefined ||
        (defaultValue !== undefined && isDeepStrictEqual(value, defaultValue));
    if (!shouldOmit) {
        nextMap[subKey] = value;
    }

    selfUpdatingGlobalSettings = true;
    try {
        await vscode.workspace
            .getConfiguration()
            .update(MCDEV_ROOT_SETTING_KEY, nextMap, vscode.ConfigurationTarget.Global);
    } finally {
        setTimeout(() => {
            selfUpdatingGlobalSettings = false;
        }, 400).unref?.();
    }
}

export function isDebugKeybindingField(field: unknown): field is keyof McdevGlobalDebugKeybindings {
    return typeof field === 'string' && Object.prototype.hasOwnProperty.call(DEBUG_KEYBINDING_SETTING_MAP, field);
}

/**
 * 读取保存在 VS Code 用户全局 "mcdev-tools" 对象中的 MCDK 全局日志过滤与调试按键配置
 */
export function getGlobalSettings(): McdevGlobalSettings {
    const map = getValidatedMcdevSettingsMap();
    const raw = {
        enabled: map[`${LOG_FILTER_PREFIX}.enabled`] as boolean | undefined,
        mode: map[`${LOG_FILTER_PREFIX}.mode`] as string | undefined,
        keepError: map[`${LOG_FILTER_PREFIX}.keepError`] as boolean | undefined,
        ignoreCase: map[`${LOG_FILTER_PREFIX}.ignoreCase`] as boolean | undefined,
        rules: map[`${LOG_FILTER_PREFIX}.rules`] as LogFilterRule[] | undefined,
    };

    const hideSystemLogs = typeof map[`${LOG_FILTER_PREFIX}.hideSystemLogs`] === 'boolean'
        ? (map[`${LOG_FILTER_PREFIX}.hideSystemLogs`] as boolean)
        : true;

    const rawKeybindings: Partial<Record<keyof McdevGlobalDebugKeybindings, unknown>> = {};
    for (const [field, settingKey] of Object.entries(DEBUG_KEYBINDING_SETTING_MAP) as [keyof McdevGlobalDebugKeybindings, string][]) {
        if (map[settingKey] !== undefined) {
            rawKeybindings[field] = map[settingKey];
        }
    }

    return {
        logFilter: normalizeGlobalLogFilterConfig(raw, false),
        hideSystemLogs,
        debugKeybindings: normalizeGlobalDebugKeybindings(rawKeybindings),
    };
}

export async function setGlobalHideSystemLogs(hide: boolean): Promise<void> {
    await updateMcdevSetting(`${LOG_FILTER_PREFIX}.hideSystemLogs`, hide, true);
}

export async function setGlobalLogFilterEnabled(enabled: boolean): Promise<void> {
    await updateMcdevSetting(`${LOG_FILTER_PREFIX}.enabled`, enabled, true);
}

/**
 * 将单个调试重载按键或全局生效开关自动持久化到统一 "mcdev-tools" 全局对象
 */
export async function setGlobalDebugKeybinding(
    field: keyof McdevGlobalDebugKeybindings,
    value: unknown
): Promise<void> {
    const settingKey = DEBUG_KEYBINDING_SETTING_MAP[field];
    if (field === 'reload_key_global') {
        const boolVal = value === true;
        await updateMcdevSetting(settingKey, boolVal, DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_key_global);
        return;
    }

    const normalized = normalizeDebugKeyCode(value, '');
    const defaultVal = DEFAULT_GLOBAL_DEBUG_KEYBINDINGS[field];
    await updateMcdevSetting(settingKey, normalized, defaultVal);
}

/**
 * 若项目 .mcdev.json 中曾保存过非空重载按键，且全局设置尚未显式配置该项，则一次性静默迁移到全局设置
 */
export async function migrateLegacyProjectDebugKeybindings(
    projectDebugOptions: unknown
): Promise<boolean> {
    if (!projectDebugOptions || typeof projectDebugOptions !== 'object' || Array.isArray(projectDebugOptions)) {
        return false;
    }
    const record = projectDebugOptions as Record<string, unknown>;
    const map = getValidatedMcdevSettingsMap();
    let migrated = false;

    for (const [field, settingKey] of Object.entries(DEBUG_KEYBINDING_SETTING_MAP) as [keyof McdevGlobalDebugKeybindings, string][]) {
        if (map[settingKey] !== undefined) {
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
 * 自动迁移或清理全局 "mcdev-tools" 对象内残留的旧版内置日志过滤规则快照
 */
export async function migrateLegacyGlobalLogFilterRules(): Promise<boolean> {
    const map = getValidatedMcdevSettingsMap();
    const rulesKey = `${LOG_FILTER_PREFIX}.rules`;
    const globalRules = map[rulesKey];
    if (!Array.isArray(globalRules) || globalRules.length === 0) {
        return false;
    }

    const normalizedExisting = normalizeLogFilterRules(globalRules, false);
    const upgrade = upgradeAndMergeBuiltinLogFilterRules(normalizedExisting);

    if (upgrade.matchedBuiltinCount > 0 && upgrade.changed) {
        await updateMcdevSetting(rulesKey, upgrade.rules);
        return true;
    }

    return false;
}
