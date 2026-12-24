import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as jsonc from 'jsonc-parser';

/** .mcdev.json 与 VS Code 全局 "mcdev-tools" 对象内共用的版本指纹字段名 */
export const VERSION_FINGERPRINT_KEY = 'version_fingerprint';

/** 识别魔改版身份的内部载荷魔数前缀 */
export const MODDED_EDITION_TAG = 'MCDK-MOD';

/** 允许平滑升级保留配置的最低魔改版基线版本号 */
export const MIN_COMPATIBLE_MOD_VERSION = '0.2.0';

const FINGERPRINT_SCHEME_PREFIX = 'mcfp1';
const FINGERPRINT_MASTER_KEY = 'Yolkcookie::MCDK-Enhanced::VersionFingerprint::v1';
const NONCE_BYTES = 4;
const MAC_BYTES = 6;
const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

let cachedExtensionVersion: string | undefined;

export interface DecodedVersionFingerprint {
    readonly valid: boolean;
    readonly isModded: boolean;
    readonly edition?: string;
    readonly version?: string;
    readonly reason?: 'missing' | 'malformed' | 'tampered' | 'not_modded' | 'invalid_version';
}

export type FingerprintEvalStatus = 'current' | 'upgraded' | 'anomaly';

export interface FingerprintEvaluation {
    readonly status: FingerprintEvalStatus;
    readonly currentVersion: string;
    readonly expectedFingerprint: string;
    readonly decoded: DecodedVersionFingerprint;
    readonly anomalyReason?: string;
}

export interface ProjectFingerprintReconcileResult {
    readonly action: 'none' | 'current' | 'upgraded' | 'archived';
    readonly configExists: boolean;
    readonly rawText: string;
    readonly archivedToPath?: string;
    readonly previousVersion?: string;
    readonly anomalyReason?: string;
}

export interface GlobalSettingsReconcileResult {
    readonly action: 'none' | 'initialized' | 'current' | 'upgraded' | 'archived';
    readonly archivedKeys: readonly string[];
    readonly previousVersion?: string;
    readonly anomalyReason?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    return '0.2.4';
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
    // 正式版高于同号预发布版（如 0.2.3 > 0.2.3-beta.1）
    if (!pa && pb) {
        return 1;
    }
    if (pa && !pb) {
        return -1;
    }
    return pa < pb ? -1 : 1;
}

function deriveKeystream(nonce: Buffer, length: number): Buffer {
    const nonceHex = nonce.toString('hex');
    const chunks: Buffer[] = [];
    let produced = 0;
    let blockIndex = 0;
    while (produced < length) {
        const block = crypto
            .createHash('sha256')
            .update(`STREAM|${FINGERPRINT_MASTER_KEY}|${nonceHex}|${blockIndex}`, 'utf8')
            .digest();
        chunks.push(block);
        produced += block.length;
        blockIndex += 1;
    }
    return Buffer.concat(chunks, produced).subarray(0, length);
}

function computeFingerprintMac(nonce: Buffer, payload: Buffer): Buffer {
    return crypto
        .createHmac('sha256', FINGERPRINT_MASTER_KEY)
        .update('MAC|v1|', 'utf8')
        .update(nonce)
        .update('|', 'utf8')
        .update(payload)
        .digest()
        .subarray(0, MAC_BYTES);
}

/**
 * 生成魔改版专属版本指纹：
 * - 每次版本号升级时，由版本派生的雪崩盐会使整串密文与 HMAC 标签全部改变；
 * - 给定任意合法指纹均可无损逆向解码出魔改版标识（MCDK-MOD）与精确版本号，并验证防伪签名。
 */
export function generateVersionFingerprint(version = getCurrentExtensionVersion()): string {
    const normalized = version.trim();
    if (!SEMVER_REGEX.test(normalized)) {
        throw new Error(`Invalid semantic version for fingerprint: ${version}`);
    }
    const nonce = crypto
        .createHash('sha256')
        .update(`NONCE|${FINGERPRINT_MASTER_KEY}|${normalized}`, 'utf8')
        .digest()
        .subarray(0, NONCE_BYTES);

    const payload = Buffer.from(`${MODDED_EDITION_TAG}|${normalized}`, 'utf8');
    const stream = deriveKeystream(nonce, payload.length);
    const cipher = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i++) {
        cipher[i] = payload[i] ^ stream[i];
    }

    const mac = computeFingerprintMac(nonce, payload);
    const bodyB64 = Buffer.concat([nonce, cipher]).toString('base64url');
    const macB64 = mac.toString('base64url');
    return `${FINGERPRINT_SCHEME_PREFIX}.${bodyB64}.${macB64}`;
}

/**
 * 验证并解码版本指纹，识别是否为本魔改版配置并提取其创建时的版本号。
 */
export function decodeVersionFingerprint(fingerprint: unknown): DecodedVersionFingerprint {
    if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
        return { valid: false, isModded: false, reason: 'missing' };
    }
    const parts = fingerprint.trim().split('.');
    if (parts.length !== 3 || parts[0] !== FINGERPRINT_SCHEME_PREFIX) {
        return { valid: false, isModded: false, reason: 'malformed' };
    }
    const [, bodyB64, macB64] = parts;
    if (!/^[A-Za-z0-9_-]+$/.test(bodyB64) || !/^[A-Za-z0-9_-]+$/.test(macB64)) {
        return { valid: false, isModded: false, reason: 'malformed' };
    }

    let bodyBuf: Buffer;
    let macBuf: Buffer;
    try {
        bodyBuf = Buffer.from(bodyB64, 'base64url');
        macBuf = Buffer.from(macB64, 'base64url');
    } catch {
        return { valid: false, isModded: false, reason: 'malformed' };
    }

    if (bodyBuf.length <= NONCE_BYTES + MODDED_EDITION_TAG.length + 1 || macBuf.length !== MAC_BYTES) {
        return { valid: false, isModded: false, reason: 'malformed' };
    }

    const nonce = bodyBuf.subarray(0, NONCE_BYTES);
    const cipher = bodyBuf.subarray(NONCE_BYTES);
    const stream = deriveKeystream(nonce, cipher.length);
    const plain = Buffer.allocUnsafe(cipher.length);
    for (let i = 0; i < cipher.length; i++) {
        plain[i] = cipher[i] ^ stream[i];
    }

    const expectedMac = computeFingerprintMac(nonce, plain);
    if (!crypto.timingSafeEqual(macBuf, expectedMac)) {
        return { valid: false, isModded: false, reason: 'tampered' };
    }

    const payloadText = plain.toString('utf8');
    const sepIdx = payloadText.indexOf('|');
    if (sepIdx <= 0) {
        return { valid: false, isModded: false, reason: 'malformed' };
    }
    const edition = payloadText.slice(0, sepIdx);
    const version = payloadText.slice(sepIdx + 1);
    if (edition !== MODDED_EDITION_TAG) {
        return { valid: false, isModded: false, edition, reason: 'not_modded' };
    }
    if (!SEMVER_REGEX.test(version)) {
        return { valid: false, isModded: true, edition, reason: 'invalid_version' };
    }

    return {
        valid: true,
        isModded: true,
        edition,
        version,
    };
}

/**
 * 对比给定指纹与当前扩展版本：
 * - current：合法魔改版指纹且版本与当前一致；
 * - upgraded：合法魔改版指纹且来自较低兼容版本（自动刷新为新版本指纹）；
 * - anomaly：缺失指纹（如原版配置）、签名伪造/损坏、或版本倒挂不兼容（需作废并重命名为 _old）。
 */
export function evaluateVersionFingerprint(
    fingerprint: unknown,
    currentVersion = getCurrentExtensionVersion()
): FingerprintEvaluation {
    const expectedFingerprint = generateVersionFingerprint(currentVersion);
    const decoded = decodeVersionFingerprint(fingerprint);
    if (!decoded.valid || !decoded.isModded || !decoded.version) {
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

    if (cmpCurrent === 0) {
        // 二次一致性校验：同一版本号重新计算的确定性指纹必须完全一致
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

    if (cmpCurrent < 0 && cmpMin >= 0) {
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
        anomalyReason: cmpCurrent > 0 ? 'version_downgrade' : 'version_too_old',
    };
}

/**
 * 为待写入 .mcdev.json 的业务配置对象注入置顶的 version_fingerprint 字段。
 */
export function stampConfigWithFingerprint(
    config: Record<string, unknown>,
    currentVersion = getCurrentExtensionVersion()
): Record<string, unknown> {
    const copy: Record<string, unknown> = {};
    copy[VERSION_FINGERPRINT_KEY] = generateVersionFingerprint(currentVersion);
    for (const [key, val] of Object.entries(config)) {
        if (key !== VERSION_FINGERPRINT_KEY && val !== undefined) {
            copy[key] = val;
        }
    }
    return copy;
}

/**
 * 从配置对象中移除 version_fingerprint，返回纯业务配置键集合。
 */
export function stripVersionFingerprint<T extends Record<string, unknown>>(config: T): Omit<T, 'version_fingerprint'> {
    const copy: Record<string, unknown> = { ...config };
    delete copy[VERSION_FINGERPRINT_KEY];
    return copy as Omit<T, 'version_fingerprint'>;
}

/**
 * 在磁盘上校验工作区 .mcdev.json 的版本指纹：
 * - 指纹异常（无指纹、原版配置、伪造篡改、语法损坏或版本倒挂）时，自动将 .mcdev.json 重命名为 .mcdev_old.json 并作废旧配置；
 * - 合法魔改版旧版本升级时，无损保留注释原地刷新为当前新版本指纹。
 */
export async function reconcileProjectMcdevJsonOnDisk(
    workspacePath: string,
    currentVersion = getCurrentExtensionVersion()
): Promise<ProjectFingerprintReconcileResult> {
    const configPath = path.join(workspacePath, '.mcdev.json');
    let rawText: string;
    try {
        rawText = await fs.promises.readFile(configPath, 'utf8');
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return { action: 'none', configExists: false, rawText: '' };
        }
        throw err;
    }

    const archiveToOld = async (reason: string, prevVer?: string): Promise<ProjectFingerprintReconcileResult> => {
        const oldPath = path.join(workspacePath, '.mcdev_old.json');
        await fs.promises.rm(oldPath, { force: true }).catch(() => undefined);
        await fs.promises.rename(configPath, oldPath);
        return {
            action: 'archived',
            configExists: false,
            rawText: '',
            archivedToPath: oldPath,
            previousVersion: prevVer,
            anomalyReason: reason,
        };
    };

    if (!rawText.trim()) {
        await fs.promises.rm(configPath, { force: true }).catch(() => undefined);
        return { action: 'none', configExists: false, rawText: '' };
    }

    const parseErrors: jsonc.ParseError[] = [];
    const parsed: unknown = jsonc.parse(rawText, parseErrors, {
        allowTrailingComma: true,
        disallowComments: false,
    });

    if (parseErrors.length > 0 || !isPlainObject(parsed)) {
        return archiveToOld('json_syntax_error');
    }

    // 纯空对象 {} 视为无配置残留，直接移除不产生多余 _old 文件
    if (Object.keys(parsed).length === 0) {
        await fs.promises.rm(configPath, { force: true }).catch(() => undefined);
        return { action: 'none', configExists: false, rawText: '' };
    }

    const evalRes = evaluateVersionFingerprint(parsed[VERSION_FINGERPRINT_KEY], currentVersion);
    if (evalRes.status === 'anomaly') {
        return archiveToOld(evalRes.anomalyReason || 'fingerprint_anomaly', evalRes.decoded.version);
    }

    if (evalRes.status === 'upgraded') {
        const edits = jsonc.modify(
            rawText,
            [VERSION_FINGERPRINT_KEY],
            evalRes.expectedFingerprint,
            { formattingOptions: { tabSize: 4, insertSpaces: true } }
        );
        const updatedText = jsonc.applyEdits(rawText, edits);
        await fs.promises.writeFile(configPath, updatedText, 'utf8');
        return {
            action: 'upgraded',
            configExists: true,
            rawText: updatedText,
            previousVersion: evalRes.decoded.version,
        };
    }

    return {
        action: 'current',
        configExists: true,
        rawText,
        previousVersion: evalRes.decoded.version,
    };
}

/**
 * 在磁盘上校验 VS Code 用户全局 settings.json 中的 "mcdev-tools" 统一配置块及版本指纹：
 * - 将所有设置统一收纳在顶层 "mcdev-tools": { "version_fingerprint": "...", ... } 键下；
 * - 若检测到旧版散落的 "mcdev-tools.*" 扁平键，或 "mcdev-tools" 对象内指纹缺失/异常，
 *   自动将旧设置归档重命名为 "mcdev-tools_old" 并重置生成全新的带当前版本指纹的 "mcdev-tools" 对象；
 * - 若识别为合法魔改版低版本升级，则保留用户所有子配置并原地刷新 "version_fingerprint"。
 */
export async function reconcileGlobalSettingsOnDisk(
    settingsFilePath: string,
    currentVersion = getCurrentExtensionVersion()
): Promise<GlobalSettingsReconcileResult> {
    const expectedFp = generateVersionFingerprint(currentVersion);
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
        const initialContent = JSON.stringify(
            {
                'mcdev-tools': {
                    [VERSION_FINGERPRINT_KEY]: expectedFp,
                },
            },
            null,
            4
        ) + '\n';
        await fs.promises.writeFile(settingsFilePath, initialContent, 'utf8');
        return { action: 'initialized', archivedKeys: [] };
    }

    const parseErrors: jsonc.ParseError[] = [];
    const root: unknown = jsonc.parse(rawText, parseErrors, {
        allowTrailingComma: true,
        disallowComments: false,
    });
    if (parseErrors.length > 0 || !isPlainObject(root)) {
        // 用户全局 settings.json 存在其他插件手改导致的整体语法错误时不强行覆写，避免损伤其他扩展配置
        return { action: 'none', archivedKeys: [] };
    }

    const fmtOpts: jsonc.ModificationOptions = {
        formattingOptions: { tabSize: 4, insertSpaces: true },
    };

    const legacyDottedKeys = Object.keys(root).filter(
        k => k.startsWith('mcdev-tools.') && !k.endsWith('_old')
    );
    const hasMainObjectKey = Object.prototype.hasOwnProperty.call(root, 'mcdev-tools');
    const rawMainVal = root['mcdev-tools'];

    // 情况 1：全新环境，没有任何 mcdev-tools 或 mcdev-tools.* 键
    if (!hasMainObjectKey && legacyDottedKeys.length === 0) {
        const edits = jsonc.modify(
            rawText,
            ['mcdev-tools'],
            { [VERSION_FINGERPRINT_KEY]: expectedFp },
            fmtOpts
        );
        await fs.promises.writeFile(settingsFilePath, jsonc.applyEdits(rawText, edits), 'utf8');
        return { action: 'initialized', archivedKeys: [] };
    }

    // 检查 "mcdev-tools" 主对象指纹合法性
    const mainIsObject = isPlainObject(rawMainVal);
    const mainEval = mainIsObject
        ? evaluateVersionFingerprint((rawMainVal as Record<string, unknown>)[VERSION_FINGERPRINT_KEY], currentVersion)
        : {
              status: 'anomaly' as const,
              currentVersion,
              expectedFingerprint: expectedFp,
              decoded: { valid: false, isModded: false, reason: 'missing' as const },
              anomalyReason: hasMainObjectKey ? 'not_object' : 'legacy_flat_keys',
          };

    // 情况 2：存在旧版散落扁平键，或主对象 "mcdev-tools" 指纹异常 -> 归档至 "mcdev-tools_old" 并重置
    if (mainEval.status === 'anomaly' || legacyDottedKeys.length > 0) {
        let workingText = rawText;
        const archivedKeys: string[] = [];

        if (mainEval.status === 'anomaly') {
            const archivePayload: Record<string, unknown> = {};
            if (hasMainObjectKey) {
                archivedKeys.push('mcdev-tools');
                if (mainIsObject) {
                    Object.assign(archivePayload, rawMainVal as Record<string, unknown>);
                } else {
                    archivePayload._raw = rawMainVal;
                }
            }
            for (const dottedKey of legacyDottedKeys) {
                archivedKeys.push(dottedKey);
                const subKey = dottedKey.slice('mcdev-tools.'.length);
                archivePayload[subKey] = root[dottedKey];
            }

            // 1) 写入 "mcdev-tools_old" 归档备份
            workingText = jsonc.applyEdits(
                workingText,
                jsonc.modify(workingText, ['mcdev-tools_old'], archivePayload, fmtOpts)
            );
            // 2) 移除所有旧散落扁平键 "mcdev-tools.*"
            for (const dottedKey of legacyDottedKeys) {
                workingText = jsonc.applyEdits(
                    workingText,
                    jsonc.modify(workingText, [dottedKey], undefined, fmtOpts)
                );
            }
            // 3) 重置 "mcdev-tools" 为仅含当前合法版本指纹的全新对象
            workingText = jsonc.applyEdits(
                workingText,
                jsonc.modify(
                    workingText,
                    ['mcdev-tools'],
                    { [VERSION_FINGERPRINT_KEY]: expectedFp },
                    fmtOpts
                )
            );
            await fs.promises.writeFile(settingsFilePath, workingText, 'utf8');
            return {
                action: 'archived',
                archivedKeys,
                previousVersion: mainEval.decoded.version,
                anomalyReason: mainEval.anomalyReason || 'fingerprint_anomaly',
            };
        }

        // 主对象 "mcdev-tools" 本身已经有合法指纹，但旁边被人额外手写了旧格式的 "mcdev-tools.xxx" 扁平键：将散落扁平键归档为 *_old 并清理
        const prevOld = isPlainObject(root['mcdev-tools_old'])
            ? { ...(root['mcdev-tools_old'] as Record<string, unknown>) }
            : {};
        for (const dottedKey of legacyDottedKeys) {
            archivedKeys.push(dottedKey);
            prevOld[dottedKey.slice('mcdev-tools.'.length)] = root[dottedKey];
            workingText = jsonc.applyEdits(
                workingText,
                jsonc.modify(workingText, [dottedKey], undefined, fmtOpts)
            );
        }
        workingText = jsonc.applyEdits(
            workingText,
            jsonc.modify(workingText, ['mcdev-tools_old'], prevOld, fmtOpts)
        );
        if (mainEval.status === 'upgraded') {
            workingText = jsonc.applyEdits(
                workingText,
                jsonc.modify(workingText, ['mcdev-tools', VERSION_FINGERPRINT_KEY], expectedFp, fmtOpts)
            );
        }
        await fs.promises.writeFile(settingsFilePath, workingText, 'utf8');
        return {
            action: 'archived',
            archivedKeys,
            previousVersion: mainEval.decoded.version,
            anomalyReason: 'legacy_flat_keys',
        };
    }

    // 情况 3：合法魔改版旧版本升级 -> 保留所有子设置，仅刷新 version_fingerprint
    if (mainEval.status === 'upgraded') {
        const edits = jsonc.modify(
            rawText,
            ['mcdev-tools', VERSION_FINGERPRINT_KEY],
            expectedFp,
            fmtOpts
        );
        await fs.promises.writeFile(settingsFilePath, jsonc.applyEdits(rawText, edits), 'utf8');
        return {
            action: 'upgraded',
            archivedKeys: [],
            previousVersion: mainEval.decoded.version,
        };
    }

    // 情况 4：当前版本指纹完全匹配
    return {
        action: 'current',
        archivedKeys: [],
        previousVersion: mainEval.decoded.version,
    };
}
