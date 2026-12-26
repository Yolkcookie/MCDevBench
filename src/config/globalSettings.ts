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
    GLOBAL_SETTINGS_ROOT_KEY,
    LEGACY_GLOBAL_SETTINGS_ROOT_KEY,
    LEGACY_V024_FINGERPRINT_KEY,
    compareSemver,
    evaluateVersionFingerprint,
    generateVersionFingerprint,
    getCurrentExtensionVersion,
    reconcileGlobalSettingsOnDisk,
    upgradeGlobalSettingsData
} from './versionFingerprint';

export const MCDEV_ROOT_SETTING_KEY = GLOBAL_SETTINGS_ROOT_KEY;
const LOG_FILTER_PREFIX = 'logFilter';
const DEBUG_KEYBINDINGS_PREFIX = 'debugKeybindings';

let boundGlobalSettingsFilePath: string | undefined;
let selfUpdateActiveCount = 0;
let selfUpdateReleaseTimer: NodeJS.Timeout | undefined;

function beginSelfGlobalUpdate(): void {
    selfUpdateActiveCount += 1;
    if (selfUpdateReleaseTimer) {
        clearTimeout(selfUpdateReleaseTimer);
        selfUpdateReleaseTimer = undefined;
    }
}

function endSelfGlobalUpdate(): void {
    selfUpdateActiveCount = Math.max(0, selfUpdateActiveCount - 1);
    if (selfUpdateActiveCount === 0) {
        if (selfUpdateReleaseTimer) {
            clearTimeout(selfUpdateReleaseTimer);
        }
        selfUpdateReleaseTimer = setTimeout(() => {
            selfUpdateReleaseTimer = undefined;
        }, 400);
        selfUpdateReleaseTimer.unref?.();
    }
}

function isSelfUpdatingGlobalSettings(): boolean {
    return selfUpdateActiveCount > 0 || selfUpdateReleaseTimer !== undefined;
}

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
 * 启动激活或配置变更时校验 VS Code 用户全局 settings.json 中的 `"mcdev-bench"` 版本指纹键结构：
 * - 对旧 `"mcdev-tools"` 先校验是否存在本分支合法 `mcfp2` 指纹，仅在存在合法 `mcfp2` 指纹时无损迁移至 `"mcdev-bench"`；
 * - 无指纹的原生 MCDK 配置绝不误迁移或误删；带 `mcfp1` / `version_fingerprint` / `_old` 的魔改前身旧数据直接识别清理；
 * - 本魔改版版本号更新时将旧指纹键内数据升级后写入新指纹键，再删除旧指纹键，并完整保留其他魔改版的独立指纹块。
 */
export async function verifyAndReconcileGlobalSettingsFingerprint(
    context?: vscode.ExtensionContext
): Promise<{ changed: boolean; previousVersion?: string; action: string }> {
    if (isSelfUpdatingGlobalSettings()) {
        return { changed: false, action: 'none' };
    }
    if (context) {
        boundGlobalSettingsFilePath = resolveUserGlobalSettingsPath(context);
    }
    if (!boundGlobalSettingsFilePath) {
        return { changed: false, action: 'none' };
    }

    beginSelfGlobalUpdate();
    try {
        const result = await reconcileGlobalSettingsOnDisk(boundGlobalSettingsFilePath);
        if (result.action === 'cleaned_legacy') {
            void vscode.window.showInformationMessage(
                '[MCDevBench] 已识别并清理旧版魔改全局配置数据，现已启用 mcdev-bench 版本指纹隔离格式。'
            );
            return { changed: true, previousVersion: result.previousVersion, action: result.action };
        }
        return {
            changed: result.action === 'upgraded' || result.action === 'initialized',
            previousVersion: result.previousVersion,
            action: result.action,
        };
    } catch (err) {
        console.warn('[MCDevBench] 校验全局 settings.json 版本指纹失败:', err);
        return { changed: false, action: 'none' };
    } finally {
        endSelfGlobalUpdate();
    }
}

/**
 * 从给定的 "mcdev-bench"（或待迁移的旧 "mcdev-tools"）根对象中提取当前魔改版合法 mcfp2 指纹键下的子配置字典。
 */
function extractCurrentEditionMapFromRoot(rootCandidate: unknown): Record<string, unknown> | undefined {
    if (!isPlainObject(rootCandidate)) {
        return undefined;
    }
    const currentVer = getCurrentExtensionVersion();
    const expectedFp = generateVersionFingerprint(currentVer);
    const exactBlock = rootCandidate[expectedFp];
    if (isPlainObject(exactBlock)) {
        const copy = { ...exactBlock };
        delete copy[LEGACY_V024_FINGERPRINT_KEY];
        return copy;
    }

    let bestVer: string | undefined;
    let bestData: Record<string, unknown> | undefined;
    for (const [k, v] of Object.entries(rootCandidate)) {
        if (!isPlainObject(v)) {
            continue;
        }
        const ev = evaluateVersionFingerprint(k, currentVer);
        if (ev.status === 'upgraded' && ev.decoded.version) {
            if (!bestVer || compareSemver(ev.decoded.version, bestVer) === 1) {
                bestVer = ev.decoded.version;
                bestData = v;
            }
        }
    }
    if (bestVer && bestData) {
        return upgradeGlobalSettingsData(bestData, bestVer, currentVer);
    }
    return undefined;
}

/**
 * 提取全局 "mcdev-bench" 对象中属于其他后来人魔改版的合法指纹块，确保写盘时绝不覆盖其他魔改版数据。
 */
function collectForeignEditionBlocks(): Record<string, Record<string, unknown>> {
    const foreign: Record<string, Record<string, unknown>> = {};
    const currentVer = getCurrentExtensionVersion();

    const collectFrom = (rootCandidate: unknown): void => {
        if (!isPlainObject(rootCandidate)) {
            return;
        }
        for (const [k, v] of Object.entries(rootCandidate)) {
            if (!isPlainObject(v)) {
                continue;
            }
            const ev = evaluateVersionFingerprint(k, currentVer);
            if (ev.status === 'foreign_edition') {
                foreign[k] = v;
            }
        }
    };

    if (boundGlobalSettingsFilePath && fs.existsSync(boundGlobalSettingsFilePath)) {
        try {
            const raw = jsonc.parse(fs.readFileSync(boundGlobalSettingsFilePath, 'utf8'), [], {
                allowTrailingComma: true,
            }) as Record<string, unknown>;
            collectFrom(raw?.[MCDEV_ROOT_SETTING_KEY]);
        } catch {
            // ignore
        }
    }

    const inspected = vscode.workspace.getConfiguration().inspect<Record<string, unknown>>(MCDEV_ROOT_SETTING_KEY);
    collectFrom(inspected?.globalValue);
    return foreign;
}

/**
 * 将 VS Code 用户全局 "mcdev-bench" 中本魔改版的配置恢复为出厂默认空对象（完整保留其他魔改版的独立指纹块）。
 */
export async function resetGlobalMcdevSettingsToDefault(): Promise<void> {
    const expectedFp = generateVersionFingerprint();
    const foreignBlocks = collectForeignEditionBlocks();
    const cleanRoot: Record<string, unknown> = {
        ...foreignBlocks,
        [expectedFp]: {},
    };
    beginSelfGlobalUpdate();
    try {
        await vscode.workspace
            .getConfiguration()
            .update(MCDEV_ROOT_SETTING_KEY, cleanRoot, vscode.ConfigurationTarget.Global);
    } finally {
        endSelfGlobalUpdate();
    }
}

/**
 * 读取收纳在用户全局 `"mcdev-bench": { "<当前魔改指纹>": { ... } }` 内的合法配置字典
 * （application 作用域，仅读取 globalValue，避免工作区配置遮蔽导致写盘失效）。
 */
export function getValidatedMcdevSettingsMap(): Record<string, unknown> {
    const currentVer = getCurrentExtensionVersion();
    const expectedFp = generateVersionFingerprint(currentVer);
    const rootConfig = vscode.workspace.getConfiguration();
    const inspected = rootConfig.inspect<Record<string, unknown>>(MCDEV_ROOT_SETTING_KEY);
    const apiGlobal = inspected?.globalValue;

    // 1. 若 VS Code 内存配置模型已同步到当前版本的精确指纹键，零 IO 直接返回
    if (isPlainObject(apiGlobal) && isPlainObject(apiGlobal[expectedFp])) {
        const copy = { ...(apiGlobal[expectedFp] as Record<string, unknown>) };
        delete copy[LEGACY_V024_FINGERPRINT_KEY];
        return copy;
    }

    // 2. 若刚刚在磁盘完成迁移/跨版本升级而 VS Code 文件监视器尚未刷新内存缓存，优先从磁盘已对齐的 settings.json 读取
    if (boundGlobalSettingsFilePath && fs.existsSync(boundGlobalSettingsFilePath)) {
        try {
            const raw = jsonc.parse(fs.readFileSync(boundGlobalSettingsFilePath, 'utf8'), [], {
                allowTrailingComma: true,
            }) as Record<string, unknown>;
            const fromDisk = extractCurrentEditionMapFromRoot(raw?.[MCDEV_ROOT_SETTING_KEY]);
            if (fromDisk) {
                return fromDisk;
            }
            // 启动瞬态只读兜底：仅当旧 "mcdev-tools" 中明确存在本分支合法 mcfp2 指纹时读取（无指纹原生数据或 mcfp1 均返回 undefined）
            const fromLegacyMcfp2 = extractCurrentEditionMapFromRoot(raw?.[LEGACY_GLOBAL_SETTINGS_ROOT_KEY]);
            if (fromLegacyMcfp2) {
                return fromLegacyMcfp2;
            }
        } catch {
            // ignore
        }
    }

    // 3. 兜底：无磁盘路径绑定时尝试从内存对象提取兼容低版本并即时升级
    const fromApi = extractCurrentEditionMapFromRoot(apiGlobal);
    if (fromApi) {
        return fromApi;
    }

    return {};
}

/**
 * 从当前魔改版全局指纹块中读取指定子键（如 "mcdkPath"、"debugKeybindings.reloadScripts"），未配置时返回 defaultValue。
 */
export function getMcdevSetting<T>(subKey: string, defaultValue: T): T {
    const map = getValidatedMcdevSettingsMap();
    if (Object.prototype.hasOwnProperty.call(map, subKey) && map[subKey] !== undefined) {
        return map[subKey] as T;
    }
    return defaultValue;
}

/**
 * 更新 `"mcdev-bench"` 内当前魔改版指纹块下的指定子键（保留其他魔改版指纹块不变）。
 * 当 value 为 undefined 或与 defaultValue 相同时自动移除该子键，保持 settings.json 精简。
 */
export async function updateMcdevSetting(
    subKey: string,
    value: unknown,
    defaultValue?: unknown
): Promise<void> {
    const expectedFp = generateVersionFingerprint();
    const currentInnerMap = getValidatedMcdevSettingsMap();
    const nextInnerMap: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(currentInnerMap)) {
        if (k !== LEGACY_V024_FINGERPRINT_KEY && k !== subKey && v !== undefined) {
            nextInnerMap[k] = v;
        }
    }

    const shouldOmit =
        value === undefined ||
        (defaultValue !== undefined && isDeepStrictEqual(value, defaultValue));
    if (!shouldOmit) {
        nextInnerMap[subKey] = value;
    }

    const foreignBlocks = collectForeignEditionBlocks();
    const nextRoot: Record<string, unknown> = {
        ...foreignBlocks,
        [expectedFp]: nextInnerMap,
    };

    beginSelfGlobalUpdate();
    try {
        await vscode.workspace
            .getConfiguration()
            .update(MCDEV_ROOT_SETTING_KEY, nextRoot, vscode.ConfigurationTarget.Global);
    } finally {
        endSelfGlobalUpdate();
    }
}

export function isDebugKeybindingField(field: unknown): field is keyof McdevGlobalDebugKeybindings {
    return typeof field === 'string' && Object.prototype.hasOwnProperty.call(DEBUG_KEYBINDING_SETTING_MAP, field);
}

/**
 * 读取保存在 VS Code 用户全局 "mcdev-bench" 当前魔改指纹块中的日志过滤与调试按键配置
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
 * 将单个调试重载按键或全局生效开关自动持久化到全局 "mcdev-bench" 当前魔改指纹块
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
 * 自动升级全局 "mcdev-bench" 当前魔改指纹块内保存的内置日志过滤规则快照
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
