import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as jsonc from 'jsonc-parser';
import {
    CURRENT_EDITION_SEGMENT,
    FINGERPRINT_SCHEME_PREFIX,
    FORK_EDITION_ID,
    FORK_FINGERPRINT_SECRET,
    assertForkFingerprintIsolation,
    computeEditionSegment,
} from './forkIdentity';
import {
    DEFAULT_GLOBAL_DEBUG_KEYBINDINGS,
    cloneDefaultLogFilterRules,
    normalizeDebugKeyCode,
    normalizeLogFilterRules,
    stripLegacyLogFilterPlugin,
    upgradeAndMergeBuiltinLogFilterRules,
} from './logFilterRules';

/** 旧版 v0.2.4 遗留的扁平版本指纹字段名（仅用于识别并彻底删除旧版数据） */
export const LEGACY_V024_FINGERPRINT_KEY = 'version_fingerprint';

/** 旧版 v0.2.4 遗留的指纹前缀（仅用于识别并彻底删除旧版数据） */
export const LEGACY_V024_SCHEME_PREFIX = 'mcfp1';

/** 旧版 v0.2.4 遗留的工作区备份文件名（识别后直接删除） */
export const LEGACY_V024_PROJECT_BACKUP_FILE = '.mcdev_old.json';

/** 旧版 v0.2.4 遗留的全局设置备份键名（识别后直接删除） */
export const LEGACY_V024_GLOBAL_BACKUP_KEY = 'mcdev-tools_old';

/** 当前魔改版标识导出别名 */
export const MODDED_EDITION_TAG = FORK_EDITION_ID;

/**
 * 允许在 mcfp2 新格式内自动升级保留数据的最低版本号。
 * 任何 <= 0.2.4 的旧版本数据一律识别为旧版数据并彻底删除，不迁移至新格式。
 */
export const MIN_COMPATIBLE_MOD_VERSION = '0.3.0';

const NONCE_BYTES = 4;
const MAC_BYTES = 6;
const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const MCFP2_STRUCTURAL_REGEX = /^mcfp2\.([A-Za-z0-9_-]{8})\.([A-Za-z0-9_-]{8,})\.([A-Za-z0-9_-]{8})$/;

let cachedExtensionVersion: string | undefined;
let forkAssertionChecked = false;

export interface FingerprintCryptoOptions {
    readonly editionId?: string;
    readonly secret?: string;
}

export interface DecodedVersionFingerprint {
    readonly valid: boolean;
    readonly isModded: boolean;
    /** 是否属于当前魔改版（editionSegment 与密钥均匹配） */
    readonly isCurrentEdition: boolean;
    /** 是否属于其他后来人魔改版的合法隔离指纹键（editionSegment 不同，需原样保留防覆盖） */
    readonly isForeignEdition: boolean;
    /** 是否为旧版 v0.2.4（mcfp1 等）遗留指纹 */
    readonly isLegacyV024?: boolean;
    readonly editionSegment?: string;
    readonly edition?: string;
    readonly version?: string;
    readonly reason?:
        | 'missing'
        | 'legacy_v024'
        | 'malformed'
        | 'tampered'
        | 'not_modded'
        | 'invalid_version';
}

export type FingerprintEvalStatus =
    | 'current'
    | 'upgraded'
    | 'foreign_edition'
    | 'legacy_v024'
    | 'anomaly';

export interface FingerprintEvaluation {
    readonly status: FingerprintEvalStatus;
    readonly currentVersion: string;
    readonly expectedFingerprint: string;
    readonly decoded: DecodedVersionFingerprint;
    readonly anomalyReason?: string;
}

export interface ProjectFingerprintReconcileResult {
    readonly action: 'none' | 'current' | 'upgraded' | 'cleaned_legacy';
    /** 当前魔改版在 .mcdev.json 中是否拥有非空有效配置块 */
    readonly configExists: boolean;
    /** 磁盘上最新的 .mcdev.json 原始文本（若文件不存在或已被清理删除则为空字符串） */
    readonly rawText: string;
    /** 当前魔改版解包后的纯业务配置对象 */
    readonly businessConfig: Record<string, unknown>;
    readonly previousVersion?: string;
    readonly removedLegacyV024?: boolean;
    readonly anomalyReason?: string;
}

export interface GlobalSettingsReconcileResult {
    readonly action: 'none' | 'initialized' | 'current' | 'upgraded' | 'cleaned_legacy';
    readonly removedLegacyKeys: readonly string[];
    readonly previousVersion?: string;
    readonly anomalyReason?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ensureForkIdentityVerified(): void {
    if (forkAssertionChecked) {
        return;
    }
    assertForkFingerprintIsolation();
    forkAssertionChecked = true;
}

/**
 * 原子覆写文本文件：优先写入同目录临时文件后 rename，Windows 偶发文件句柄锁定时回退直接写入并清理临时文件。
 */
async function writeFileAtomically(targetPath: string, content: string): Promise<void> {
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    const tmpPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`);
    try {
        await fs.promises.writeFile(tmpPath, content, 'utf8');
        await fs.promises.rename(tmpPath, targetPath);
    } catch {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
        await fs.promises.writeFile(targetPath, content, 'utf8');
    }
}

/**
 * 动态读取当前扩展版本号（源自扩展根目录 package.json 的 version 字段）。
 */
export function getCurrentExtensionVersion(): string {
    if (cachedExtensionVersion) {
        return cachedExtensionVersion;
    }
    try {
        const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
        if (typeof pkg.version === 'string' && SEMVER_REGEX.test(pkg.version.trim())) {
            cachedExtensionVersion = pkg.version.trim();
            return cachedExtensionVersion;
        }
    } catch {
        // fallback below
    }
    return '0.3.0';
}

/**
 * 比较两个语义化版本号：a < b 返回 -1，a === b 返回 0，a > b 返回 1；格式非法返回 null。
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
    const ma = SEMVER_REGEX.exec(a.trim());
    const mb = SEMVER_REGEX.exec(b.trim());
    if (!ma || !mb) {
        return null;
    }
    for (let i = 1; i <= 3; i++) {
        const na = Number(ma[i]);
        const nb = Number(mb[i]);
        if (na < nb) {
            return -1;
        }
        if (na > nb) {
            return 1;
        }
    }
    const pa = ma[4] ?? '';
    const pb = mb[4] ?? '';
    if (pa === pb) {
        return 0;
    }
    if (!pa && pb) {
        return 1;
    }
    if (pa && !pb) {
        return -1;
    }
    const segsA = pa.split('.');
    const segsB = pb.split('.');
    const len = Math.max(segsA.length, segsB.length);
    for (let i = 0; i < len; i++) {
        if (i >= segsA.length) {
            return -1;
        }
        if (i >= segsB.length) {
            return 1;
        }
        const sa = segsA[i];
        const sb = segsB[i];
        if (sa === sb) {
            continue;
        }
        const numA = /^\d+$/.test(sa);
        const numB = /^\d+$/.test(sb);
        if (numA && numB) {
            const diff = Number(sa) - Number(sb);
            if (diff !== 0) {
                return diff < 0 ? -1 : 1;
            }
            continue;
        }
        if (numA !== numB) {
            return numA ? -1 : 1;
        }
        return sa < sb ? -1 : 1;
    }
    return 0;
}

function deriveKeystream(secret: string, editionSegment: string, nonce: Buffer, length: number): Buffer {
    const nonceHex = nonce.toString('hex');
    const chunks: Buffer[] = [];
    let produced = 0;
    let blockIndex = 0;
    while (produced < length) {
        const block = crypto
            .createHash('sha256')
            .update(`STREAM|mcfp2|${secret}|${editionSegment}|${nonceHex}|${blockIndex}`, 'utf8')
            .digest();
        chunks.push(block);
        produced += block.length;
        blockIndex += 1;
    }
    return Buffer.concat(chunks, produced).subarray(0, length);
}

function computeFingerprintMac(secret: string, editionSegment: string, nonce: Buffer, payload: Buffer): Buffer {
    return crypto
        .createHmac('sha256', secret)
        .update(`MAC|${FINGERPRINT_SCHEME_PREFIX}|${editionSegment}|`, 'utf8')
        .update(nonce)
        .update('|', 'utf8')
        .update(payload)
        .digest()
        .subarray(0, MAC_BYTES);
}

/**
 * 生成包含「魔改版本指纹段 + 加密版本号载荷 + 防伪签名」的版本指纹键：
 * 格式：`mcfp2.<editionSegment>.<versionPayload>.<mac>`
 * - `<editionSegment>` 标识具体魔改分支；后来人魔改更新 `forkIdentity.ts` 后该段自动改变，不同魔改版在同一配置文件内互不覆盖；
 * - 每次版本号更新时，版本派生盐使 `<versionPayload>` 与 `<mac>` 全部雪崩更新，且可无损解码出魔改版标识与旧版本号。
 */
export function generateVersionFingerprint(
    version = getCurrentExtensionVersion(),
    cryptoOpts?: FingerprintCryptoOptions
): string {
    if (!cryptoOpts) {
        ensureForkIdentityVerified();
    }
    const normalized = version.trim();
    if (!SEMVER_REGEX.test(normalized)) {
        throw new Error(`Invalid semantic version for fingerprint: ${version}`);
    }
    const editionId = (cryptoOpts?.editionId ?? FORK_EDITION_ID).trim();
    const secret = (cryptoOpts?.secret ?? FORK_FINGERPRINT_SECRET).trim();
    const editionSegment = cryptoOpts
        ? computeEditionSegment(editionId, secret)
        : CURRENT_EDITION_SEGMENT;

    const nonce = crypto
        .createHash('sha256')
        .update(`NONCE|${FINGERPRINT_SCHEME_PREFIX}|${secret}|${editionId}|${normalized}`, 'utf8')
        .digest()
        .subarray(0, NONCE_BYTES);

    const payload = Buffer.from(`${editionId}|${normalized}`, 'utf8');
    const stream = deriveKeystream(secret, editionSegment, nonce, payload.length);
    const cipher = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i++) {
        cipher[i] = payload[i] ^ stream[i];
    }

    const mac = computeFingerprintMac(secret, editionSegment, nonce, payload);
    const bodyB64 = Buffer.concat([nonce, cipher]).toString('base64url');
    const macB64 = mac.toString('base64url');
    return `${FINGERPRINT_SCHEME_PREFIX}.${editionSegment}.${bodyB64}.${macB64}`;
}

/**
 * 判断字符串是否为符合 mcfp2 协议结构格式的指纹键（包含本魔改版与其他魔改版）。
 */
export function isMcfp2KeyStructure(key: unknown): key is string {
    return typeof key === 'string' && MCFP2_STRUCTURAL_REGEX.test(key.trim());
}

/**
 * 判断某个键或指纹值是否属于旧版 v0.2.4（mcfp1 或 version_fingerprint）。
 */
export function isLegacyV024ArtifactKeyOrValue(candidate: unknown): boolean {
    if (typeof candidate !== 'string') {
        return false;
    }
    const trimmed = candidate.trim();
    return (
        trimmed === LEGACY_V024_FINGERPRINT_KEY ||
        trimmed.startsWith(`${LEGACY_V024_SCHEME_PREFIX}.`)
    );
}

/**
 * 验证并解码版本指纹：
 * - 若为旧版 `mcfp1.*` 或 `version_fingerprint`，标记 `isLegacyV024: true`；
 * - 若符合 `mcfp2.<editionSegment>.<body>.<mac>` 但 `<editionSegment>` 属于其他魔改版，标记 `isForeignEdition: true`；
 * - 若 `<editionSegment>` 匹配本魔改版，校验 HMAC 并逆向提取魔改版标识与精确版本号。
 */
export function decodeVersionFingerprint(
    fingerprint: unknown,
    cryptoOpts?: FingerprintCryptoOptions
): DecodedVersionFingerprint {
    if (!cryptoOpts) {
        ensureForkIdentityVerified();
    }
    if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
        return {
            valid: false,
            isModded: false,
            isCurrentEdition: false,
            isForeignEdition: false,
            reason: 'missing',
        };
    }

    const trimmed = fingerprint.trim();
    if (isLegacyV024ArtifactKeyOrValue(trimmed)) {
        return {
            valid: false,
            isModded: false,
            isCurrentEdition: false,
            isForeignEdition: false,
            isLegacyV024: true,
            reason: 'legacy_v024',
        };
    }

    const match = MCFP2_STRUCTURAL_REGEX.exec(trimmed);
    if (!match) {
        return {
            valid: false,
            isModded: false,
            isCurrentEdition: false,
            isForeignEdition: false,
            reason: 'malformed',
        };
    }

    const [, editionSegment, bodyB64, macB64] = match;
    const expectedEditionId = (cryptoOpts?.editionId ?? FORK_EDITION_ID).trim();
    const secret = (cryptoOpts?.secret ?? FORK_FINGERPRINT_SECRET).trim();
    const expectedSegment = cryptoOpts
        ? computeEditionSegment(expectedEditionId, secret)
        : CURRENT_EDITION_SEGMENT;

    if (editionSegment !== expectedSegment) {
        // 合法的其他魔改版专属指纹段：识别为外部魔改版空间，互不干扰
        return {
            valid: true,
            isModded: true,
            isCurrentEdition: false,
            isForeignEdition: true,
            editionSegment,
        };
    }

    let bodyBuf: Buffer;
    let macBuf: Buffer;
    try {
        bodyBuf = Buffer.from(bodyB64, 'base64url');
        macBuf = Buffer.from(macB64, 'base64url');
    } catch {
        return {
            valid: false,
            isModded: false,
            isCurrentEdition: false,
            isForeignEdition: false,
            editionSegment,
            reason: 'malformed',
        };
    }

    if (bodyBuf.length <= NONCE_BYTES + expectedEditionId.length + 1 || macBuf.length !== MAC_BYTES) {
        return {
            valid: false,
            isModded: false,
            isCurrentEdition: false,
            isForeignEdition: false,
            editionSegment,
            reason: 'malformed',
        };
    }

    const nonce = bodyBuf.subarray(0, NONCE_BYTES);
    const cipher = bodyBuf.subarray(NONCE_BYTES);
    const stream = deriveKeystream(secret, editionSegment, nonce, cipher.length);
    const plain = Buffer.allocUnsafe(cipher.length);
    for (let i = 0; i < cipher.length; i++) {
        plain[i] = cipher[i] ^ stream[i];
    }

    const expectedMac = computeFingerprintMac(secret, editionSegment, nonce, plain);
    if (!crypto.timingSafeEqual(macBuf, expectedMac)) {
        return {
            valid: false,
            isModded: false,
            isCurrentEdition: false,
            isForeignEdition: false,
            editionSegment,
            reason: 'tampered',
        };
    }

    const payloadText = plain.toString('utf8');
    const sepIdx = payloadText.indexOf('|');
    if (sepIdx <= 0) {
        return {
            valid: false,
            isModded: false,
            isCurrentEdition: false,
            isForeignEdition: false,
            editionSegment,
            reason: 'malformed',
        };
    }

    const edition = payloadText.slice(0, sepIdx);
    const version = payloadText.slice(sepIdx + 1);
    if (edition !== expectedEditionId) {
        return {
            valid: false,
            isModded: false,
            isCurrentEdition: false,
            isForeignEdition: false,
            editionSegment,
            edition,
            reason: 'not_modded',
        };
    }
    if (!SEMVER_REGEX.test(version)) {
        return {
            valid: false,
            isModded: true,
            isCurrentEdition: true,
            isForeignEdition: false,
            editionSegment,
            edition,
            reason: 'invalid_version',
        };
    }

    return {
        valid: true,
        isModded: true,
        isCurrentEdition: true,
        isForeignEdition: false,
        editionSegment,
        edition,
        version,
    };
}

/**
 * 评估某个配置指纹键相对于当前魔改版与当前扩展版本的状态：
 * - `current`：本魔改版且版本号与当前一致；
 * - `upgraded`：本魔改版较低兼容版本（>= 0.3.0），需升级数据写入新指纹键后再删除旧键；
 * - `foreign_edition`：其他魔改版（不同魔改指纹段）的合法指纹键，必须原样保留以防覆盖冲突；
 * - `legacy_v024`：旧版 v0.2.4（mcfp1 / <= 0.2.4）数据，需识别并删除；
 * - `anomaly`：非指纹扁平旧键、伪造篡改签名或版本倒挂，需清理。
 */
export function evaluateVersionFingerprint(
    fingerprint: unknown,
    currentVersion = getCurrentExtensionVersion(),
    cryptoOpts?: FingerprintCryptoOptions
): FingerprintEvaluation {
    const expectedFingerprint = generateVersionFingerprint(currentVersion, cryptoOpts);
    const decoded = decodeVersionFingerprint(fingerprint, cryptoOpts);

    if (decoded.isLegacyV024) {
        return {
            status: 'legacy_v024',
            currentVersion,
            expectedFingerprint,
            decoded,
            anomalyReason: 'legacy_v024',
        };
    }

    if (decoded.valid && decoded.isForeignEdition) {
        return {
            status: 'foreign_edition',
            currentVersion,
            expectedFingerprint,
            decoded,
        };
    }

    if (!decoded.valid || !decoded.isCurrentEdition || !decoded.version) {
        return {
            status: 'anomaly',
            currentVersion,
            expectedFingerprint,
            decoded,
            anomalyReason: decoded.reason || 'invalid',
        };
    }

    const cmpCurrent = compareSemver(decoded.version, currentVersion);
    const cmpMin = compareSemver(decoded.version, MIN_COMPATIBLE_MOD_VERSION);
    if (cmpCurrent === null || cmpMin === null) {
        return {
            status: 'anomaly',
            currentVersion,
            expectedFingerprint,
            decoded,
            anomalyReason: 'invalid_version',
        };
    }

    // 任何低于 0.3.0（例如 <= 0.2.4）的历史版本均按旧版数据识别删除
    if (cmpMin < 0) {
        return {
            status: 'legacy_v024',
            currentVersion,
            expectedFingerprint,
            decoded,
            anomalyReason: 'legacy_v024_version',
        };
    }

    if (cmpCurrent === 0) {
        if (String(fingerprint).trim() !== expectedFingerprint) {
            return {
                status: 'anomaly',
                currentVersion,
                expectedFingerprint,
                decoded,
                anomalyReason: 'tampered',
            };
        }
        return {
            status: 'current',
            currentVersion,
            expectedFingerprint,
            decoded,
        };
    }

    if (cmpCurrent < 0) {
        return {
            status: 'upgraded',
            currentVersion,
            expectedFingerprint,
            decoded,
        };
    }

    return {
        status: 'anomaly',
        currentVersion,
        expectedFingerprint,
        decoded,
        anomalyReason: 'version_downgrade',
    };
}

/**
 * 将项目业务配置升级至目标版本的数据结构（清理废弃字段、规范化松散类型、不填充多余默认值）。
 */
export function upgradeProjectConfigData(
    oldData: Record<string, unknown>,
    _fromVersion: string,
    _toVersion: string
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(oldData)) {
        if (k === LEGACY_V024_FINGERPRINT_KEY || v === undefined) {
            continue;
        }
        out[k] = v;
    }

    // 1. 移除旧版残留的外部 MCDKLogFilter 插件声明
    if (Array.isArray(out.plugins)) {
        const cleanedPlugins = stripLegacyLogFilterPlugin(out.plugins);
        if (cleanedPlugins && cleanedPlugins.length > 0) {
            out.plugins = cleanedPlugins;
        } else {
            delete out.plugins;
        }
    }

    // 2. 规范化松散历史字段类型（仅在字段已存在时转换，绝不凭空注入默认项）
    if (typeof out.included_mod_dirs === 'string') {
        const trimmed = out.included_mod_dirs.trim();
        out.included_mod_dirs = [trimmed || './'];
    }
    if (out.log_protocol === '0') {
        out.log_protocol = 0;
    } else if (out.log_protocol === '1') {
        out.log_protocol = 1;
    }
    if (typeof out.world_type === 'string' && /^[012]$/.test(out.world_type.trim())) {
        out.world_type = Number(out.world_type.trim());
    }
    if (typeof out.game_mode === 'string' && /^[012]$/.test(out.game_mode.trim())) {
        out.game_mode = Number(out.game_mode.trim());
    }

    // 3. 清理已迁往全局设置的空 debug_options
    if (isPlainObject(out.debug_options) && Object.keys(out.debug_options).length === 0) {
        delete out.debug_options;
    }

    // 4. 清理空 mcdev_tools 扩展块
    if (isPlainObject(out.mcdev_tools) && Object.keys(out.mcdev_tools).length === 0) {
        delete out.mcdev_tools;
    }

    return out;
}

/**
 * 将全局 "mcdev-tools" 指纹块内的设置升级至目标版本的数据结构（升级内置日志过滤规则、规范化按键码等）。
 */
export function upgradeGlobalSettingsData(
    oldData: Record<string, unknown>,
    _fromVersion: string,
    _toVersion: string
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(oldData)) {
        if (k === LEGACY_V024_FINGERPRINT_KEY || v === undefined) {
            continue;
        }
        out[k] = v;
    }

    // 1. 升级并合并自定义日志过滤规则中的内置规则快照
    if (Array.isArray(out['logFilter.rules'])) {
        const normalized = normalizeLogFilterRules(out['logFilter.rules'], false);
        const upgraded = upgradeAndMergeBuiltinLogFilterRules(normalized);
        const nextRules = upgraded.matchedBuiltinCount > 0 && upgraded.changed ? upgraded.rules : normalized;
        if (JSON.stringify(nextRules) === JSON.stringify(cloneDefaultLogFilterRules())) {
            delete out['logFilter.rules'];
        } else {
            out['logFilter.rules'] = nextRules;
        }
    }

    // 2. 规范化调试重载快捷键键码并剔除与默认值相同的冗余项
    const keybindingDefaultBySettingKey: Readonly<Record<string, string>> = {
        'debugKeybindings.reloadScripts': DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_key,
        'debugKeybindings.reloadWorld': DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_world_key,
        'debugKeybindings.reloadAddons': DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_addon_key,
        'debugKeybindings.reloadShaders': DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_shaders_key,
        'debugKeybindings.reloadCrossPlatform': DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_cross_platform_key,
    };
    for (const [settingKey, defaultCode] of Object.entries(keybindingDefaultBySettingKey)) {
        if (Object.prototype.hasOwnProperty.call(out, settingKey)) {
            const norm = normalizeDebugKeyCode(out[settingKey], '');
            if (norm === defaultCode) {
                delete out[settingKey];
            } else {
                out[settingKey] = norm;
            }
        }
    }
    if (out['debugKeybindings.globalScope'] === DEFAULT_GLOBAL_DEBUG_KEYBINDINGS.reload_key_global) {
        delete out['debugKeybindings.globalScope'];
    }

    // 3. 校验枚举型字段合法性
    if (
        out['logFilter.mode'] !== undefined &&
        out['logFilter.mode'] !== 'exclude' &&
        out['logFilter.mode'] !== 'include'
    ) {
        delete out['logFilter.mode'];
    }

    return out;
}

/**
 * 将纯业务配置包装为全新格式的顶层指纹键值对象：`{ "<当前版本指纹>": { ...businessConfig } }`。
 */
export function wrapConfigWithFingerprintKey(
    config: Record<string, unknown>,
    currentVersion = getCurrentExtensionVersion(),
    cryptoOpts?: FingerprintCryptoOptions
): Record<string, Record<string, unknown>> {
    const cleanBusiness = stripFingerprintWrapperOrField(config, currentVersion, cryptoOpts);
    const fp = generateVersionFingerprint(currentVersion, cryptoOpts);
    return {
        [fp]: cleanBusiness,
    };
}

/**
 * 从可能已包裹在指纹键下（或直接为纯业务键值）的对象中提取当前魔改版的纯业务配置字典。
 */
export function extractProjectBusinessConfig(
    parsedRoot: unknown,
    currentVersion = getCurrentExtensionVersion(),
    cryptoOpts?: FingerprintCryptoOptions
): {
    readonly foundCurrentEdition: boolean;
    readonly businessConfig: Record<string, unknown>;
    readonly matchedFingerprintKey?: string;
    readonly matchedVersion?: string;
} {
    if (!isPlainObject(parsedRoot)) {
        return { foundCurrentEdition: false, businessConfig: {} };
    }

    // 优先匹配当前版本指纹键，其次匹配同魔改版最高兼容低版本指纹键
    const expectedFp = generateVersionFingerprint(currentVersion, cryptoOpts);
    if (isPlainObject(parsedRoot[expectedFp])) {
        const clean = { ...(parsedRoot[expectedFp] as Record<string, unknown>) };
        delete clean[LEGACY_V024_FINGERPRINT_KEY];
        return {
            foundCurrentEdition: true,
            businessConfig: clean,
            matchedFingerprintKey: expectedFp,
            matchedVersion: currentVersion,
        };
    }

    let bestUpgradeKey: string | undefined;
    let bestUpgradeVer: string | undefined;
    let bestUpgradeVal: Record<string, unknown> | undefined;

    for (const [key, val] of Object.entries(parsedRoot)) {
        const ev = evaluateVersionFingerprint(key, currentVersion, cryptoOpts);
        if (ev.status === 'upgraded' && ev.decoded.version && isPlainObject(val)) {
            if (!bestUpgradeVer || compareSemver(ev.decoded.version, bestUpgradeVer) === 1) {
                bestUpgradeKey = key;
                bestUpgradeVer = ev.decoded.version;
                bestUpgradeVal = val;
            }
        }
    }

    if (bestUpgradeKey && bestUpgradeVer && bestUpgradeVal) {
        return {
            foundCurrentEdition: true,
            businessConfig: upgradeProjectConfigData(bestUpgradeVal, bestUpgradeVer, currentVersion),
            matchedFingerprintKey: bestUpgradeKey,
            matchedVersion: bestUpgradeVer,
        };
    }

    return { foundCurrentEdition: false, businessConfig: {} };
}

/**
 * 剥离外层当前魔改版指纹包裹或遗留的 version_fingerprint 字段，返回干净的纯业务配置字典。
 * 用于前端保存或构建传给原生引擎的运行时配置。
 */
export function stripFingerprintWrapperOrField(
    config: Record<string, unknown>,
    currentVersion = getCurrentExtensionVersion(),
    cryptoOpts?: FingerprintCryptoOptions
): Record<string, unknown> {
    const extracted = extractProjectBusinessConfig(config, currentVersion, cryptoOpts);
    if (extracted.foundCurrentEdition) {
        return extracted.businessConfig;
    }

    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(config)) {
        if (
            k === LEGACY_V024_FINGERPRINT_KEY ||
            isLegacyV024ArtifactKeyOrValue(k) ||
            isMcfp2KeyStructure(k) ||
            v === undefined
        ) {
            continue;
        }
        copy[k] = v;
    }
    return copy;
}

/** 兼容旧调用名的别名导出 */
export const stampConfigWithFingerprint = wrapConfigWithFingerprintKey;
export const stripVersionFingerprint = stripFingerprintWrapperOrField;

/**
 * 将本魔改版的业务配置写入（或从）已有的 `.mcdev.json` 原始 JSONC 文本中，保留文件注释与其他魔改版指纹块：
 * - 当 `businessConfig` 非空时，将其写入 `[expectedFp]`，并顺带清理本魔改版旧指纹键与任何遗留旧版键；
 * - 当 `businessConfig` 为空时，仅删除本魔改版指纹键；若删除后文件内已无其他魔改版指纹键，返回 `shouldDeleteFile: true`。
 */
export function buildUpdatedProjectMcdevJsonText(
    existingRawText: string,
    businessConfig: Record<string, unknown>,
    currentVersion = getCurrentExtensionVersion(),
    cryptoOpts?: FingerprintCryptoOptions
): { readonly shouldDeleteFile: boolean; readonly text: string; readonly stampedRoot: Record<string, unknown> } {
    const expectedFp = generateVersionFingerprint(currentVersion, cryptoOpts);
    const cleanBusiness = stripFingerprintWrapperOrField(businessConfig, currentVersion, cryptoOpts);
    const hasBusinessEntries = Object.keys(cleanBusiness).length > 0;
    const fmtOpts: jsonc.ModificationOptions = {
        formattingOptions: { tabSize: 4, insertSpaces: true },
    };

    const parseErrors: jsonc.ParseError[] = [];
    const parsed: unknown = existingRawText.trim()
        ? jsonc.parse(existingRawText, parseErrors, { allowTrailingComma: true, disallowComments: false })
        : {};
    const baseIsValidObject = parseErrors.length === 0 && isPlainObject(parsed);
    let workingText = baseIsValidObject && existingRawText.trim() ? existingRawText : '{}\n';
    const rootObj: Record<string, unknown> = baseIsValidObject
        ? { ...(parsed as Record<string, unknown>) }
        : {};

    // 1. 若有业务配置，先写入当前新指纹键
    if (hasBusinessEntries) {
        workingText = jsonc.applyEdits(
            workingText,
            jsonc.modify(workingText, [expectedFp], cleanBusiness, fmtOpts)
        );
        rootObj[expectedFp] = cleanBusiness;
    }

    // 2. 再删除非外部分支的所有旧指纹键、旧版扁平键（以及当业务配置为空时本魔改版自身的指纹键）
    for (const key of Object.keys(rootObj)) {
        if (key === expectedFp && hasBusinessEntries) {
            continue;
        }
        const ev = evaluateVersionFingerprint(key, currentVersion, cryptoOpts);
        if (ev.status === 'foreign_edition' && isPlainObject(rootObj[key])) {
            continue;
        }
        workingText = jsonc.applyEdits(
            workingText,
            jsonc.modify(workingText, [key], undefined, fmtOpts)
        );
        delete rootObj[key];
    }

    if (Object.keys(rootObj).length === 0) {
        return { shouldDeleteFile: true, text: '', stampedRoot: {} };
    }

    if (!workingText.endsWith('\n')) {
        workingText += '\n';
    }
    return { shouldDeleteFile: false, text: workingText, stampedRoot: rootObj };
}

/**
 * 在磁盘上校验、升级与清理工作区 `.mcdev.json`（及旧版 `.mcdev_old.json`）：
 * 1. 自动识别并删除旧版 v0.2.4 遗留的 `.mcdev_old.json` 备份及 `.mcdev.json` 中的 `version_fingerprint` / `mcfp1.*` / 无指纹旧扁平数据；
 * 2. 完整保留其他魔改版（不同 `<editionSegment>`）的 `mcfp2.*` 配置块，互不覆盖；
 * 3. 检测到本魔改版较低版本（`>= 0.3.0`）的指纹键时：先将旧数据升级为新数据并写进新指纹键里，校验成功后再删除旧指纹键。
 */
export async function reconcileProjectMcdevJsonOnDisk(
    workspacePath: string,
    currentVersion = getCurrentExtensionVersion(),
    cryptoOpts?: FingerprintCryptoOptions
): Promise<ProjectFingerprintReconcileResult> {
    const expectedFp = generateVersionFingerprint(currentVersion, cryptoOpts);
    const configPath = path.join(workspacePath, '.mcdev.json');
    const legacyBackupPath = path.join(workspacePath, LEGACY_V024_PROJECT_BACKUP_FILE);

    // 顺带识别并彻底删除旧版 v0.2.4 遗留的 .mcdev_old.json 备份文件
    let removedOldBackupFile = false;
    try {
        await fs.promises.access(legacyBackupPath);
        await fs.promises.rm(legacyBackupPath, { force: true });
        removedOldBackupFile = true;
    } catch {
        // 不存在则跳过
    }

    let rawText: string;
    try {
        rawText = await fs.promises.readFile(configPath, 'utf8');
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return {
                action: removedOldBackupFile ? 'cleaned_legacy' : 'none',
                configExists: false,
                rawText: '',
                businessConfig: {},
                removedLegacyV024: removedOldBackupFile,
            };
        }
        throw err;
    }

    if (!rawText.trim()) {
        await fs.promises.rm(configPath, { force: true }).catch(() => undefined);
        return {
            action: removedOldBackupFile ? 'cleaned_legacy' : 'none',
            configExists: false,
            rawText: '',
            businessConfig: {},
            removedLegacyV024: removedOldBackupFile,
        };
    }

    const parseErrors: jsonc.ParseError[] = [];
    const parsed: unknown = jsonc.parse(rawText, parseErrors, {
        allowTrailingComma: true,
        disallowComments: false,
    });

    if (parseErrors.length > 0 || !isPlainObject(parsed)) {
        await fs.promises.rm(configPath, { force: true }).catch(() => undefined);
        return {
            action: 'cleaned_legacy',
            configExists: false,
            rawText: '',
            businessConfig: {},
            removedLegacyV024: true,
            anomalyReason: 'json_syntax_error',
        };
    }

    const entries = Object.entries(parsed);
    if (entries.length === 0) {
        await fs.promises.rm(configPath, { force: true }).catch(() => undefined);
        return {
            action: removedOldBackupFile ? 'cleaned_legacy' : 'none',
            configExists: false,
            rawText: '',
            businessConfig: {},
            removedLegacyV024: removedOldBackupFile,
        };
    }

    const fmtOpts: jsonc.ModificationOptions = {
        formattingOptions: { tabSize: 4, insertSpaces: true },
    };

    let currentKeyExists = false;
    let currentData: Record<string, unknown> = {};
    const upgradeCandidates: { key: string; version: string; data: Record<string, unknown> }[] = [];
    const keysToDeleteAfterWrite: string[] = [];
    let foreignKeyCount = 0;
    let sawLegacyV024 = removedOldBackupFile;
    let firstAnomalyReason: string | undefined;

    for (const [key, val] of entries) {
        if (
            isLegacyV024ArtifactKeyOrValue(key) ||
            (key === LEGACY_V024_FINGERPRINT_KEY && isLegacyV024ArtifactKeyOrValue(val))
        ) {
            sawLegacyV024 = true;
            keysToDeleteAfterWrite.push(key);
            firstAnomalyReason ??= 'legacy_v024';
            continue;
        }

        const ev = evaluateVersionFingerprint(key, currentVersion, cryptoOpts);
        if (ev.status === 'foreign_edition') {
            if (isPlainObject(val)) {
                foreignKeyCount += 1;
            } else {
                keysToDeleteAfterWrite.push(key);
                firstAnomalyReason ??= 'malformed_foreign_value';
            }
            continue;
        }

        if (ev.status === 'current') {
            if (isPlainObject(val)) {
                const cleaned = { ...val };
                delete cleaned[LEGACY_V024_FINGERPRINT_KEY];
                if (Object.keys(cleaned).length > 0) {
                    currentKeyExists = true;
                    currentData = cleaned;
                } else {
                    // 空指纹对象自动回收
                    keysToDeleteAfterWrite.push(key);
                }
            } else {
                keysToDeleteAfterWrite.push(key);
                firstAnomalyReason ??= 'current_value_not_object';
            }
            continue;
        }

        if (ev.status === 'upgraded' && ev.decoded.version) {
            if (isPlainObject(val)) {
                upgradeCandidates.push({
                    key,
                    version: ev.decoded.version,
                    data: val,
                });
            } else {
                keysToDeleteAfterWrite.push(key);
                firstAnomalyReason ??= 'upgraded_value_not_object';
            }
            continue;
        }

        if (ev.status === 'legacy_v024') {
            sawLegacyV024 = true;
        }
        firstAnomalyReason ??= ev.anomalyReason || 'legacy_or_unfingerprinted_key';
        keysToDeleteAfterWrite.push(key);
    }

    let workingText = rawText;
    let didUpgrade = false;
    let upgradedFromVersion: string | undefined;

    // 核心顺序：当存在本魔改版旧版本指纹键时 -> 1) 升级旧数据 -> 2) 写进新的指纹键值里 -> 3) 校验新键就位后才删除旧指纹键
    if (upgradeCandidates.length > 0) {
        upgradeCandidates.sort((a, b) => compareSemver(b.version, a.version) ?? 0);
        const newestOld = upgradeCandidates[0];
        upgradedFromVersion = newestOld.version;
        const upgradedPayload = upgradeProjectConfigData(newestOld.data, newestOld.version, currentVersion);

        if (!currentKeyExists && Object.keys(upgradedPayload).length > 0) {
            // 步骤 A：先写入新的指纹键值
            workingText = jsonc.applyEdits(
                workingText,
                jsonc.modify(workingText, [expectedFp], upgradedPayload, fmtOpts)
            );
            // 步骤 B：验证新指纹键值已完整写入 JSON 树中
            const verifyParsed = jsonc.parse(workingText, [], { allowTrailingComma: true }) as Record<string, unknown>;
            if (!isPlainObject(verifyParsed?.[expectedFp])) {
                throw new Error('升级 .mcdev.json 新版本指纹键校验失败，已中止删除旧指纹键以保护配置数据');
            }
            currentKeyExists = true;
            currentData = upgradedPayload;
            didUpgrade = true;
        } else if (currentKeyExists) {
            didUpgrade = true;
        }

        // 步骤 C：新指纹键已确认写入成功后，才把旧版本指纹键加入待删除列表
        for (const cand of upgradeCandidates) {
            keysToDeleteAfterWrite.push(cand.key);
        }
    }

    if (keysToDeleteAfterWrite.length > 0) {
        for (const obsoleteKey of keysToDeleteAfterWrite) {
            if (obsoleteKey === expectedFp && currentKeyExists) {
                continue;
            }
            workingText = jsonc.applyEdits(
                workingText,
                jsonc.modify(workingText, [obsoleteKey], undefined, fmtOpts)
            );
        }
    }

    // 若既没有本魔改版的非空有效配置块，也没有其他魔改版的配置块 -> 直接删除空文件
    if (!currentKeyExists && foreignKeyCount === 0) {
        await fs.promises.rm(configPath, { force: true }).catch(() => undefined);
        return {
            action: sawLegacyV024 || keysToDeleteAfterWrite.length > 0 ? 'cleaned_legacy' : 'none',
            configExists: false,
            rawText: '',
            businessConfig: {},
            previousVersion: upgradedFromVersion,
            removedLegacyV024: sawLegacyV024 || keysToDeleteAfterWrite.length > 0,
            anomalyReason: firstAnomalyReason,
        };
    }

    if (workingText !== rawText) {
        if (!workingText.endsWith('\n')) {
            workingText += '\n';
        }
        await writeFileAtomically(configPath, workingText);
    }

    if (didUpgrade) {
        return {
            action: 'upgraded',
            configExists: currentKeyExists,
            rawText: workingText,
            businessConfig: currentData,
            previousVersion: upgradedFromVersion,
            removedLegacyV024: sawLegacyV024,
        };
    }

    if (keysToDeleteAfterWrite.length > 0 || removedOldBackupFile) {
        return {
            action: 'cleaned_legacy',
            configExists: currentKeyExists,
            rawText: workingText,
            businessConfig: currentData,
            removedLegacyV024: true,
            anomalyReason: firstAnomalyReason,
        };
    }

    return {
        action: currentKeyExists ? 'current' : 'none',
        configExists: currentKeyExists,
        rawText: workingText,
        businessConfig: currentData,
        previousVersion: currentKeyExists ? currentVersion : undefined,
    };
}

/**
 * 在磁盘上校验、升级与清理 VS Code 用户全局 `settings.json` 中的 `"mcdev-tools"` 配置块：
 * 1. 全新格式为 `"mcdev-tools": { "<当前魔改版指纹>": { ...设置项 } }`；
 * 2. 自动识别并彻底删除旧版 v0.2.4 数据（顶层 `"mcdev-tools_old"`、`"mcdev-tools.*"` 散落扁平键、以及 `"mcdev-tools"` 内的 `"version_fingerprint"` / `mcfp1.*` / 旧扁平子键）；
 * 3. 完整保留 `"mcdev-tools"` 内其他魔改版（不同 `<editionSegment>`）的 `mcfp2.*` 配置块，防止跨魔改覆盖冲突；
 * 4. 当本魔改版版本号更新时：先将旧指纹键内的数据升级为新数据，写进新的指纹键值里，校验成功后再删除旧的指纹键。
 */
export async function reconcileGlobalSettingsOnDisk(
    settingsFilePath: string,
    currentVersion = getCurrentExtensionVersion(),
    cryptoOpts?: FingerprintCryptoOptions
): Promise<GlobalSettingsReconcileResult> {
    const expectedFp = generateVersionFingerprint(currentVersion, cryptoOpts);
    let rawText = '';
    let fileExists = true;
    try {
        rawText = await fs.promises.readFile(settingsFilePath, 'utf8');
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            fileExists = false;
        } else {
            throw err;
        }
    }

    if (!fileExists || !rawText.trim()) {
        await fs.promises.mkdir(path.dirname(settingsFilePath), { recursive: true });
        const initialContent =
            JSON.stringify(
                {
                    'mcdev-tools': {
                        [expectedFp]: {},
                    },
                },
                null,
                4
            ) + '\n';
        await writeFileAtomically(settingsFilePath, initialContent);
        return { action: 'initialized', removedLegacyKeys: [] };
    }

    const parseErrors: jsonc.ParseError[] = [];
    const root: unknown = jsonc.parse(rawText, parseErrors, {
        allowTrailingComma: true,
        disallowComments: false,
    });
    if (parseErrors.length > 0 || !isPlainObject(root)) {
        // 用户全局 settings.json 存在其他插件手改导致的整体语法错误时不强行覆写，避免损伤其他扩展配置
        return { action: 'none', removedLegacyKeys: [] };
    }

    const fmtOpts: jsonc.ModificationOptions = {
        formattingOptions: { tabSize: 4, insertSpaces: true },
    };

    // 识别顶层所有旧版 v0.2.4 遗留键（"mcdev-tools_old"、"mcdev-tools.*" 等）
    const topLevelLegacyKeys = Object.keys(root).filter(
        k =>
            k === LEGACY_V024_GLOBAL_BACKUP_KEY ||
            k.startsWith('mcdev-tools.') ||
            (k.startsWith('mcdev-tools_') && k !== 'mcdev-tools')
    );

    const hasMainObjectKey = Object.prototype.hasOwnProperty.call(root, 'mcdev-tools');
    const rawMainVal = root['mcdev-tools'];

    // 全新环境：没有任何 mcdev-tools 相关键 -> 初始化全新嵌套指纹结构
    if (!hasMainObjectKey && topLevelLegacyKeys.length === 0) {
        const edits = jsonc.modify(rawText, ['mcdev-tools'], { [expectedFp]: {} }, fmtOpts);
        await writeFileAtomically(settingsFilePath, jsonc.applyEdits(rawText, edits));
        return { action: 'initialized', removedLegacyKeys: [] };
    }

    let workingText = rawText;
    const removedLegacyKeys: string[] = [];
    let firstAnomalyReason: string | undefined;

    // 1. 删除顶层遗留的 "mcdev-tools_old" 与散落扁平键 "mcdev-tools.*"
    for (const topKey of topLevelLegacyKeys) {
        removedLegacyKeys.push(topKey);
        firstAnomalyReason ??= topKey === LEGACY_V024_GLOBAL_BACKUP_KEY ? 'legacy_v024_backup' : 'legacy_flat_keys';
        workingText = jsonc.applyEdits(
            workingText,
            jsonc.modify(workingText, [topKey], undefined, fmtOpts)
        );
    }

    // 2. 若 "mcdev-tools" 不存在或不是对象 -> 直接覆盖为全新格式 { "<expectedFp>": {} }
    if (!isPlainObject(rawMainVal)) {
        if (hasMainObjectKey) {
            removedLegacyKeys.push('mcdev-tools');
            firstAnomalyReason ??= 'not_object';
        }
        workingText = jsonc.applyEdits(
            workingText,
            jsonc.modify(workingText, ['mcdev-tools'], { [expectedFp]: {} }, fmtOpts)
        );
        await writeFileAtomically(settingsFilePath, workingText);
        return {
            action: removedLegacyKeys.length > 0 ? 'cleaned_legacy' : 'initialized',
            removedLegacyKeys,
            anomalyReason: firstAnomalyReason,
        };
    }

    // 3. 扫描 "mcdev-tools" 内部子键：区分当前指纹键、待升级旧指纹键、其他魔改版指纹键、以及旧版 v0.2.4 扁平数据
    let hasValidCurrentKey = false;
    const upgradeCandidates: { key: string; version: string; data: Record<string, unknown> }[] = [];
    const innerKeysToDelete: string[] = [];

    for (const [subKey, subVal] of Object.entries(rawMainVal)) {
        if (
            isLegacyV024ArtifactKeyOrValue(subKey) ||
            (subKey === LEGACY_V024_FINGERPRINT_KEY && isLegacyV024ArtifactKeyOrValue(subVal))
        ) {
            innerKeysToDelete.push(subKey);
            removedLegacyKeys.push(`mcdev-tools.${subKey}`);
            firstAnomalyReason ??= 'legacy_v024';
            continue;
        }

        const ev = evaluateVersionFingerprint(subKey, currentVersion, cryptoOpts);
        if (ev.status === 'foreign_edition') {
            if (!isPlainObject(subVal)) {
                innerKeysToDelete.push(subKey);
                removedLegacyKeys.push(`mcdev-tools.${subKey}`);
                firstAnomalyReason ??= 'malformed_foreign_value';
            }
            // 合法的其他魔改版指纹子对象原样保留
            continue;
        }

        if (ev.status === 'current') {
            if (isPlainObject(subVal)) {
                hasValidCurrentKey = true;
                if (Object.prototype.hasOwnProperty.call(subVal, LEGACY_V024_FINGERPRINT_KEY)) {
                    workingText = jsonc.applyEdits(
                        workingText,
                        jsonc.modify(
                            workingText,
                            ['mcdev-tools', expectedFp, LEGACY_V024_FINGERPRINT_KEY],
                            undefined,
                            fmtOpts
                        )
                    );
                }
            } else {
                innerKeysToDelete.push(subKey);
                removedLegacyKeys.push(`mcdev-tools.${subKey}`);
                firstAnomalyReason ??= 'current_value_not_object';
            }
            continue;
        }

        if (ev.status === 'upgraded' && ev.decoded.version) {
            if (isPlainObject(subVal)) {
                upgradeCandidates.push({
                    key: subKey,
                    version: ev.decoded.version,
                    data: subVal,
                });
            } else {
                innerKeysToDelete.push(subKey);
                removedLegacyKeys.push(`mcdev-tools.${subKey}`);
                firstAnomalyReason ??= 'upgraded_value_not_object';
            }
            continue;
        }

        // 旧版 v0.2.4 顶层直接存放的扁平子键（如 "logFilter.enabled"）或损坏伪造指纹键 -> 全部识别并删除
        innerKeysToDelete.push(subKey);
        removedLegacyKeys.push(`mcdev-tools.${subKey}`);
        firstAnomalyReason ??= ev.status === 'legacy_v024' ? 'legacy_v024' : (ev.anomalyReason || 'legacy_v024_flat_subkey');
    }

    let didUpgrade = false;
    let upgradedFromVersion: string | undefined;

    // 4. 版本号更新迁移：1) 升级旧数据 -> 2) 写进新的指纹键值里 -> 3) 校验新键就位后才删除旧指纹键
    if (upgradeCandidates.length > 0) {
        upgradeCandidates.sort((a, b) => compareSemver(b.version, a.version) ?? 0);
        const newestOld = upgradeCandidates[0];
        upgradedFromVersion = newestOld.version;
        const upgradedSettings = upgradeGlobalSettingsData(newestOld.data, newestOld.version, currentVersion);

        if (!hasValidCurrentKey) {
            // 步骤 A：先写入新指纹键值
            workingText = jsonc.applyEdits(
                workingText,
                jsonc.modify(workingText, ['mcdev-tools', expectedFp], upgradedSettings, fmtOpts)
            );
            // 步骤 B：校验新指纹键值已在 JSON 树中落位
            const verifyRoot = jsonc.parse(workingText, [], { allowTrailingComma: true }) as Record<string, unknown>;
            const verifyMcdev = isPlainObject(verifyRoot?.['mcdev-tools'])
                ? (verifyRoot['mcdev-tools'] as Record<string, unknown>)
                : undefined;
            if (!isPlainObject(verifyMcdev?.[expectedFp])) {
                throw new Error('升级全局 settings.json 新版本指纹键校验失败，已中止删除旧指纹键以保护配置数据');
            }
            hasValidCurrentKey = true;
            didUpgrade = true;
        } else {
            didUpgrade = true;
        }

        // 步骤 C：新指纹键确认就位后，才将旧指纹键列入删除清单
        for (const cand of upgradeCandidates) {
            innerKeysToDelete.push(cand.key);
        }
    }

    // 5. 删除所有旧指纹键与旧版 v0.2.4 数据
    for (const delKey of innerKeysToDelete) {
        if (delKey === expectedFp && hasValidCurrentKey) {
            continue;
        }
        workingText = jsonc.applyEdits(
            workingText,
            jsonc.modify(workingText, ['mcdev-tools', delKey], undefined, fmtOpts)
        );
    }

    // 6. 若清理完旧版 v0.2.4 数据后尚无当前版本的指纹键，补齐全新空指纹键 { "<expectedFp>": {} }
    if (!hasValidCurrentKey) {
        workingText = jsonc.applyEdits(
            workingText,
            jsonc.modify(workingText, ['mcdev-tools', expectedFp], {}, fmtOpts)
        );
    }

    if (workingText !== rawText) {
        await writeFileAtomically(settingsFilePath, workingText);
    }

    if (didUpgrade) {
        return {
            action: 'upgraded',
            removedLegacyKeys,
            previousVersion: upgradedFromVersion,
        };
    }

    if (removedLegacyKeys.length > 0) {
        return {
            action: 'cleaned_legacy',
            removedLegacyKeys,
            anomalyReason: firstAnomalyReason,
        };
    }

    if (workingText !== rawText) {
        return {
            action: 'initialized',
            removedLegacyKeys: [],
        };
    }

    return {
        action: 'current',
        removedLegacyKeys: [],
        previousVersion: currentVersion,
    };
}
