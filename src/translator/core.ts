import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    AngleDiscoveryResult,
    AngleDiscoverySource,
    ApkTranslatorJitMode,
    ApkValidationResult,
} from './types';

export const PE_IMAGE_FILE_MACHINE_AMD64 = 0x8664;

/**
 * 读取 Windows PE 动态库头部 Machine 字段，用于确认 libEGL.dll / libGLESv2.dll 为 x64 (0x8664) 架构。
 */
export function inspectPeMachineType(filePath: string): number | null {
    let fd: number | undefined;
    try {
        if (!filePath || !fs.existsSync(filePath)) {
            return null;
        }
        fd = fs.openSync(filePath, 'r');
        const dosBuf = Buffer.alloc(64);
        if (fs.readSync(fd, dosBuf, 0, 64, 0) < 64) {
            return null;
        }
        // MZ 魔数 "MZ" = 0x5A4D
        if (dosBuf.readUInt16LE(0) !== 0x5a4d) {
            return null;
        }
        const peOffset = dosBuf.readUInt32LE(0x3c);
        if (peOffset < 64 || peOffset > 16 * 1024 * 1024) {
            return null;
        }
        const peBuf = Buffer.alloc(6);
        if (fs.readSync(fd, peBuf, 0, 6, peOffset) < 6) {
            return null;
        }
        // "PE\0\0" = 0x00004550
        if (peBuf.readUInt32LE(0) !== 0x00004550) {
            return null;
        }
        return peBuf.readUInt16LE(4);
    } catch {
        return null;
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // ignore
            }
        }
    }
}

/**
 * 判断给定目录是否包含成对可用的 Windows x64 ANGLE 动态库（libEGL.dll + libGLESv2.dll）。
 */
export function isValidX64AngleDirectory(dirPath: string): boolean {
    if (!dirPath) {
        return false;
    }
    const eglPath = path.join(dirPath, 'libEGL.dll');
    const glesPath = path.join(dirPath, 'libGLESv2.dll');
    return (
        inspectPeMachineType(eglPath) === PE_IMAGE_FILE_MACHINE_AMD64 &&
        inspectPeMachineType(glesPath) === PE_IMAGE_FILE_MACHINE_AMD64
    );
}

export interface DiscoverAngleOptions {
    readonly configuredDir?: string;
    readonly execPath?: string;
    readonly localAppData?: string;
    readonly androidHome?: string;
    readonly programFiles?: string;
    readonly programFilesX86?: string;
}

let cachedDefaultAngleResult: AngleDiscoveryResult | null = null;

function isDefaultDiscoverAngleOptions(options: DiscoverAngleOptions): boolean {
    return (
        options.configuredDir === undefined &&
        options.execPath === undefined &&
        options.localAppData === undefined &&
        options.androidHome === undefined &&
        options.programFiles === undefined &&
        options.programFilesX86 === undefined
    );
}

/**
 * 自动探测本机零下载可用的 Windows x64 ANGLE (OpenGL ES 3.0 -> D3D11) 目录：
 * 优先复用当前 VS Code / Electron 宿主自带的 ANGLE，其次回退安卓模拟器运行时、Android SDK 或 Chromium 浏览器目录。
 */
export function discoverAngleDirectory(options: DiscoverAngleOptions = {}): AngleDiscoveryResult {
    const useDefaultCache = isDefaultDiscoverAngleOptions(options);
    if (useDefaultCache && cachedDefaultAngleResult?.ready && cachedDefaultAngleResult.angleDir) {
        if (
            fs.existsSync(path.join(cachedDefaultAngleResult.angleDir, 'libEGL.dll')) &&
            fs.existsSync(path.join(cachedDefaultAngleResult.angleDir, 'libGLESv2.dll'))
        ) {
            return cachedDefaultAngleResult;
        }
        cachedDefaultAngleResult = null;
    }

    const candidates: Array<{ dir: string; source: AngleDiscoverySource }> = [];
    const pushCandidate = (dir: string | undefined, source: AngleDiscoverySource): void => {
        const trimmed = (dir || '').trim();
        if (!trimmed) {
            return;
        }
        candidates.push({ dir: path.resolve(trimmed), source });
    };

    if (options.configuredDir) {
        pushCandidate(options.configuredDir, 'configured');
    }

    const hostExec = options.execPath ?? process.execPath;
    if (hostExec) {
        const execDir = path.dirname(hostExec);
        pushCandidate(execDir, 'vscode');
        // 兼容 VS Code 新版子目录布局（例如 <VSCodeRoot>/<commitId>/libEGL.dll）
        try {
            if (fs.existsSync(execDir)) {
                for (const entry of fs.readdirSync(execDir, { withFileTypes: true })) {
                    if (entry.isDirectory()) {
                        pushCandidate(path.join(execDir, entry.name), 'vscode');
                    }
                }
            }
        } catch {
            // ignore
        }
        // 若 process.execPath 本身在子目录，同时探测上一级及其兄弟子目录
        const parentDir = path.dirname(execDir);
        if (parentDir && parentDir !== execDir) {
            pushCandidate(parentDir, 'vscode');
        }
    }

    const localAppData =
        options.localAppData ??
        process.env.LOCALAPPDATA ??
        (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Local') : '');
    if (localAppData) {
        pushCandidate(
            path.join(localAppData, 'MCDevBench', 'android-runtime', 'emulator', 'lib64', 'gles_angle'),
            'android_runtime'
        );
        pushCandidate(path.join(localAppData, 'Android', 'Sdk', 'emulator', 'lib64', 'gles_angle'), 'android_sdk');
    }

    const androidHome = options.androidHome ?? (process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '');
    if (androidHome) {
        pushCandidate(path.join(androidHome, 'emulator', 'lib64', 'gles_angle'), 'android_sdk');
    }

    const progFiles = options.programFiles ?? process.env.ProgramFiles ?? 'C:\\Program Files';
    const progFilesX86 = options.programFilesX86 ?? process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    for (const browserBase of [
        path.join(progFilesX86, 'Microsoft', 'Edge', 'Application'),
        path.join(progFiles, 'Microsoft', 'Edge', 'Application'),
        path.join(progFiles, 'Google', 'Chrome', 'Application'),
    ]) {
        try {
            if (fs.existsSync(browserBase)) {
                for (const entry of fs.readdirSync(browserBase, { withFileTypes: true })) {
                    if (entry.isDirectory() && /^\d+\./.test(entry.name)) {
                        pushCandidate(path.join(browserBase, entry.name), 'browser');
                    }
                }
            }
        } catch {
            // ignore
        }
    }

    const visited = new Set<string>();
    for (const item of candidates) {
        const key = process.platform === 'win32' ? item.dir.toLowerCase() : item.dir;
        if (visited.has(key)) {
            continue;
        }
        visited.add(key);
        if (isValidX64AngleDirectory(item.dir)) {
            const found: AngleDiscoveryResult = {
                ready: true,
                angleDir: item.dir,
                source: item.source,
            };
            if (useDefaultCache) {
                cachedDefaultAngleResult = found;
            }
            return found;
        }
    }

    return {
        ready: false,
        angleDir: '',
        source: 'none',
    };
}

interface CachedApkValidationEntry {
    readonly size: number;
    readonly mtimeMs: number;
    readonly result: ApkValidationResult;
}

const apkValidationCache = new Map<string, CachedApkValidationEntry>();
const MAX_APK_VALIDATION_CACHE_ENTRIES = 16;

function normalizeApkCacheKey(apkPath: string): string {
    const resolved = path.resolve(apkPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 在不将整个大体积 APK（1.5GB~2GB+）读入内存的前提下，通过定位 ZIP EOCD / ZIP64 中央目录校验是否包含
 * `lib/arm64-v8a/libminecraftpe.so`。
 */
export function validateDeveloperApkFile(apkPath: string): ApkValidationResult {
    const trimmed = (apkPath || '').trim();
    if (!trimmed || !fs.existsSync(trimmed)) {
        return {
            valid: false,
            apkSizeMB: 0,
            hasArm64Lib: false,
            hasOtherArchLib: false,
            errorCode: 'not_found',
            errorMessageZh: '所选 APK 文件不存在，请重新选择有效的网易《我的世界》开发者 APK',
            errorMessageEn: 'Selected APK file does not exist. Choose a valid NetEase Minecraft developer APK.',
        };
    }

    let fd: number | undefined;
    try {
        const stat = fs.statSync(trimmed);
        if (!stat.isFile()) {
            return {
                valid: false,
                apkSizeMB: 0,
                hasArm64Lib: false,
                hasOtherArchLib: false,
                errorCode: 'not_found',
                errorMessageZh: '所选路径不是有效的文件',
                errorMessageEn: 'Selected path is not a regular file.',
            };
        }

        const cacheKey = normalizeApkCacheKey(trimmed);
        const cached = apkValidationCache.get(cacheKey);
        if (cached && cached.size === stat.size && Math.abs(cached.mtimeMs - stat.mtimeMs) < 2) {
            return cached.result;
        }

        const fileSize = stat.size;
        const apkSizeMB = Math.round((fileSize / (1024 * 1024)) * 10) / 10;
        if (fileSize < 22) {
            return {
                valid: false,
                apkSizeMB,
                hasArm64Lib: false,
                hasOtherArchLib: false,
                errorCode: 'not_zip',
                errorMessageZh: '文件体积过小，不是有效的 APK (ZIP) 归档包',
                errorMessageEn: 'File is too small to be a valid APK (ZIP) archive.',
            };
        }

        fd = fs.openSync(trimmed, 'r');

        // 1. 从末尾最多 65557 字节检索 EOCD 签名 0x06054b50
        const tailLen = Math.min(fileSize, 65557);
        const tailPos = fileSize - tailLen;
        const tailBuf = Buffer.alloc(tailLen);
        if (fs.readSync(fd, tailBuf, 0, tailLen, tailPos) !== tailLen) {
            throw new Error('Failed reading APK EOCD tail');
        }

        let eocdRel = -1;
        for (let i = tailLen - 22; i >= 0; i--) {
            if (tailBuf.readUInt32LE(i) === 0x06054b50) {
                const commentLen = tailBuf.readUInt16LE(i + 20);
                if (i + 22 + commentLen <= tailLen) {
                    eocdRel = i;
                    break;
                }
            }
        }

        if (eocdRel < 0) {
            return {
                valid: false,
                apkSizeMB,
                hasArm64Lib: false,
                hasOtherArchLib: false,
                errorCode: 'not_zip',
                errorMessageZh: '无法解析 APK 归档目录（可能文件下载未完成或已损坏）',
                errorMessageEn: 'Cannot locate APK ZIP directory (file may be incomplete or corrupted).',
            };
        }

        let cdSize = tailBuf.readUInt32LE(eocdRel + 12);
        let cdOffset = tailBuf.readUInt32LE(eocdRel + 16);

        // 兼容 >4GB ZIP64 EOCD Locator (0x07064b50) + Record (0x06064b50)
        if ((cdSize === 0xffffffff || cdOffset === 0xffffffff) && eocdRel >= 20) {
            const locRel = eocdRel - 20;
            if (tailBuf.readUInt32LE(locRel) === 0x07064b50) {
                const zip64EocdOffset = Number(tailBuf.readBigUInt64LE(locRel + 8));
                if (Number.isSafeInteger(zip64EocdOffset) && zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= fileSize) {
                    const z64Buf = Buffer.alloc(56);
                    if (fs.readSync(fd, z64Buf, 0, 56, zip64EocdOffset) === 56 && z64Buf.readUInt32LE(0) === 0x06064b50) {
                        cdSize = Number(z64Buf.readBigUInt64LE(40));
                        cdOffset = Number(z64Buf.readBigUInt64LE(48));
                    }
                }
            }
        }

        if (
            !Number.isFinite(cdOffset) ||
            !Number.isFinite(cdSize) ||
            cdOffset < 0 ||
            cdSize <= 0 ||
            cdOffset + cdSize > fileSize ||
            cdSize > 128 * 1024 * 1024
        ) {
            return {
                valid: false,
                apkSizeMB,
                hasArm64Lib: false,
                hasOtherArchLib: false,
                errorCode: 'not_zip',
                errorMessageZh: 'APK 中央目录偏移非法或归档结构异常',
                errorMessageEn: 'APK central directory bounds are invalid.',
            };
        }

        const cdBuf = Buffer.alloc(cdSize);
        let totalRead = 0;
        while (totalRead < cdSize) {
            const n = fs.readSync(fd, cdBuf, totalRead, cdSize - totalRead, cdOffset + totalRead);
            if (n <= 0) {
                break;
            }
            totalRead += n;
        }
        if (totalRead !== cdSize) {
            throw new Error('Truncated APK central directory read');
        }

        let hasArm64Lib = false;
        let hasOtherArchLib = false;
        let pos = 0;
        while (pos + 46 <= cdSize) {
            if (cdBuf.readUInt32LE(pos) !== 0x02014b50) {
                break;
            }
            const nameLen = cdBuf.readUInt16LE(pos + 28);
            const extraLen = cdBuf.readUInt16LE(pos + 30);
            const commentLen = cdBuf.readUInt16LE(pos + 32);
            const nameStart = pos + 46;
            const nextPos = nameStart + nameLen + extraLen + commentLen;
            if (nameStart + nameLen > cdSize) {
                break;
            }
            if (nameLen >= 20 && nameLen <= 64 && cdBuf[nameStart] === 0x6c /* 'l' */) {
                const entryName = cdBuf.toString('utf8', nameStart, nameStart + nameLen);
                if (entryName === 'lib/arm64-v8a/libminecraftpe.so') {
                    hasArm64Lib = true;
                    break;
                }
                if (
                    entryName === 'lib/armeabi-v7a/libminecraftpe.so' ||
                    entryName === 'lib/x86_64/libminecraftpe.so' ||
                    entryName === 'lib/x86/libminecraftpe.so'
                ) {
                    hasOtherArchLib = true;
                }
            }
            pos = nextPos;
        }

        if (!hasArm64Lib) {
            const invalidRes: ApkValidationResult = {
                valid: false,
                apkSizeMB,
                hasArm64Lib: false,
                hasOtherArchLib,
                errorCode: 'missing_arm64_lib',
                errorMessageZh: hasOtherArchLib
                    ? '该 APK 仅包含 32 位 (armeabi-v7a) 或 x86 原生库，请选择包含 arm64-v8a/libminecraftpe.so 的 64 位开发者 APK'
                    : '该 APK 中未找到 lib/arm64-v8a/libminecraftpe.so（请确认选择的是网易《我的世界》开发者测试启动器 APK，而非连接器 APK）',
                errorMessageEn: hasOtherArchLib
                    ? 'This APK only contains 32-bit or x86 libraries. Select an ARM64 (arm64-v8a) developer APK.'
                    : 'lib/arm64-v8a/libminecraftpe.so not found in this APK. Select a NetEase Minecraft developer launcher APK.',
            };
            if (apkValidationCache.size >= MAX_APK_VALIDATION_CACHE_ENTRIES) {
                const oldestKey = apkValidationCache.keys().next().value;
                if (oldestKey !== undefined) {
                    apkValidationCache.delete(oldestKey);
                }
            }
            apkValidationCache.set(cacheKey, { size: stat.size, mtimeMs: stat.mtimeMs, result: invalidRes });
            return invalidRes;
        }

        const validRes: ApkValidationResult = {
            valid: true,
            apkSizeMB,
            hasArm64Lib: true,
            hasOtherArchLib,
        };
        if (apkValidationCache.size >= MAX_APK_VALIDATION_CACHE_ENTRIES) {
            const oldestKey = apkValidationCache.keys().next().value;
            if (oldestKey !== undefined) {
                apkValidationCache.delete(oldestKey);
            }
        }
        apkValidationCache.set(cacheKey, { size: stat.size, mtimeMs: stat.mtimeMs, result: validRes });
        return validRes;
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
            valid: false,
            apkSizeMB: 0,
            hasArm64Lib: false,
            hasOtherArchLib: false,
            errorCode: 'io_error',
            errorMessageZh: `读取 APK 文件失败：${msg}`,
            errorMessageEn: `Failed reading APK file: ${msg}`,
        };
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // ignore
            }
        }
    }
}

export function normalizeTranslatorJitMode(raw: unknown): ApkTranslatorJitMode {
    if (raw === 'multi' || raw === 'dual') {
        return 'multi';
    }
    if (raw === 'single') {
        return 'single';
    }
    return 'nemc';
}

export interface TranslatorFallbackCheckOptions {
    readonly isTranslatorTarget: boolean;
    readonly jitMode: ApkTranslatorJitMode;
    readonly aborted?: boolean;
    readonly errorMessage?: string;
}

/**
 * 判断动态转译器启动失败时是否应弹出“建议切换为多路并行”通知：
 * 仅当目标为动态转译器、当前处于第一引擎「虚拟内存映射 (nemc)」且非用户中止或缺失 APK / 工作区配置时触发。
 */
export function shouldSuggestMultiLaneFallbackOnLaunchFailure(
    options: TranslatorFallbackCheckOptions
): boolean {
    if (!options.isTranslatorTarget || options.jitMode !== 'nemc' || options.aborted) {
        return false;
    }
    const msg = (options.errorMessage || '').toLowerCase();
    if (
        msg.includes('未打开工作区') ||
        msg.includes('no workspace') ||
        msg.includes('请先选择包含 arm64-v8a') ||
        msg.includes('developer apk path is not configured') ||
        msg.includes('select a netease developer apk')
    ) {
        return false;
    }
    return true;
}

export function resolveDefaultApkTranslatorHomeDir(localAppData?: string): string {
    const base =
        localAppData ??
        process.env.LOCALAPPDATA ??
        (process.platform === 'win32'
            ? path.join(os.homedir(), 'AppData', 'Local')
            : path.join(os.homedir(), '.local', 'share'));
    return path.join(base, 'MCDevBench', 'ApkTranslator');
}

export const MANAGED_TRANSLATOR_APK_DIR_NAME = 'app';
export const MANAGED_TRANSLATOR_APK_FILE_NAME = 'base.apk';
export const MANAGED_TRANSLATOR_APK_META_NAME = 'apk-meta.json';

export interface ManagedTranslatorApkInfo {
    readonly installed: boolean;
    readonly apkPath: string;
    readonly displayFileName: string;
    readonly apkSizeMB: number;
}

export function resolveManagedTranslatorAppDir(runtimeDir: string): string {
    return path.join(runtimeDir, MANAGED_TRANSLATOR_APK_DIR_NAME);
}

export function resolveManagedTranslatorApkPath(runtimeDir: string): string {
    return path.join(runtimeDir, MANAGED_TRANSLATOR_APK_DIR_NAME, MANAGED_TRANSLATOR_APK_FILE_NAME);
}

export function resolveManagedTranslatorApkMetaPath(runtimeDir: string): string {
    return path.join(runtimeDir, MANAGED_TRANSLATOR_APK_DIR_NAME, MANAGED_TRANSLATOR_APK_META_NAME);
}

/**
 * 检测转译器自有存储目录（`<runtimeDir>/app/base.apk`）内已安装的开发者游戏包状态。
 * 优先对比 `apk-meta.json` 中已持久化的 `(sizeBytes, mtimeMs, validatedArm64)` 指纹，命中时零大文件读取直接返回，
 * 避免 VS Code 冷启动与后台轮询在主线程反复读取大体积 APK 的数十 MB ZIP 中央目录。
 */
export function inspectManagedTranslatorApk(runtimeDir: string): ManagedTranslatorApkInfo {
    if (!runtimeDir) {
        return {
            installed: false,
            apkPath: '',
            displayFileName: '',
            apkSizeMB: 0,
        };
    }
    const apkPath = resolveManagedTranslatorApkPath(runtimeDir);
    let apkStat: fs.Stats;
    try {
        apkStat = fs.statSync(apkPath);
        if (!apkStat.isFile() || apkStat.size < 22) {
            return {
                installed: false,
                apkPath,
                displayFileName: '',
                apkSizeMB: 0,
            };
        }
    } catch {
        return {
            installed: false,
            apkPath,
            displayFileName: '',
            apkSizeMB: 0,
        };
    }

    interface RawManagedApkMeta {
        originalFileName?: unknown;
        sizeBytes?: unknown;
        mtimeMs?: unknown;
        validatedArm64?: unknown;
        installedAt?: unknown;
    }

    let displayFileName = MANAGED_TRANSLATOR_APK_FILE_NAME;
    const metaPath = resolveManagedTranslatorApkMetaPath(runtimeDir);
    let parsedMeta: RawManagedApkMeta | null = null;
    try {
        if (fs.existsSync(metaPath)) {
            parsedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as RawManagedApkMeta;
            if (typeof parsedMeta?.originalFileName === 'string' && parsedMeta.originalFileName.trim()) {
                displayFileName = path.basename(parsedMeta.originalFileName.trim());
            }
        }
    } catch {
        parsedMeta = null;
    }

    if (
        parsedMeta &&
        parsedMeta.validatedArm64 === true &&
        typeof parsedMeta.sizeBytes === 'number' &&
        parsedMeta.sizeBytes === apkStat.size &&
        typeof parsedMeta.mtimeMs === 'number' &&
        Math.abs(parsedMeta.mtimeMs - apkStat.mtimeMs) < 2
    ) {
        const apkSizeMB = Math.round((apkStat.size / (1024 * 1024)) * 10) / 10;
        return {
            installed: true,
            apkPath,
            displayFileName,
            apkSizeMB,
        };
    }

    const check = validateDeveloperApkFile(apkPath);
    if (!check.valid) {
        return {
            installed: false,
            apkPath,
            displayFileName: '',
            apkSizeMB: 0,
        };
    }

    // 为旧版本已安装但尚未记录 validatedArm64/mtimeMs 的 apk-meta.json 静默补齐指纹缓存，使下次冷启动秒级命中
    if (parsedMeta) {
        const upgradedMeta = {
            originalFileName: displayFileName,
            sizeBytes: apkStat.size,
            mtimeMs: apkStat.mtimeMs,
            validatedArm64: true,
            installedAt:
                typeof parsedMeta.installedAt === 'number' ? parsedMeta.installedAt : Date.now(),
        };
        void fs.promises
            .writeFile(metaPath, `${JSON.stringify(upgradedMeta, null, 2)}\n`, 'utf8')
            .catch(() => undefined);
    }

    return {
        installed: true,
        apkPath,
        displayFileName,
        apkSizeMB: check.apkSizeMB,
    };
}

/**
 * 将外部选择的网易 ARM64 开发者 APK 原子化导入安装至转译器自有目录 `<runtimeDir>/app/base.apk`：
 * - 先异步复制到临时文件 `.installing` 并二次校验 ZIP 中央目录完整性，再原子替换为 `base.apk`；
 * - 若覆盖了旧版已安装 APK，同步清理 `<runtimeDir>/jit-cache` 以免旧指令偏移冲突；
 * - 安装完成后不依赖外部原文件路径（用户删除下载目录中的原安装包不影响转译器运行）。
 */
export async function installDeveloperApkToRuntimeDir(
    sourceApkPath: string,
    runtimeDir: string,
    displayNameOverride?: string
): Promise<ManagedTranslatorApkInfo> {
    const srcCheck = validateDeveloperApkFile(sourceApkPath);
    if (!srcCheck.valid) {
        throw new Error(srcCheck.errorMessageZh || srcCheck.errorMessageEn || 'Invalid developer APK');
    }

    const appDir = resolveManagedTranslatorAppDir(runtimeDir);
    const targetApkPath = resolveManagedTranslatorApkPath(runtimeDir);
    const metaPath = resolveManagedTranslatorApkMetaPath(runtimeDir);
    const originalFileName = path.basename((displayNameOverride || sourceApkPath).trim()) || MANAGED_TRANSLATOR_APK_FILE_NAME;

    await fs.promises.mkdir(appDir, { recursive: true });

    const resolvedSrc = path.resolve(sourceApkPath);
    const resolvedDst = path.resolve(targetApkPath);
    const isSamePath =
        process.platform === 'win32'
            ? resolvedSrc.toLowerCase() === resolvedDst.toLowerCase()
            : resolvedSrc === resolvedDst;

    if (!isSamePath) {
        const hadExistingApk = fs.existsSync(targetApkPath);
        const stagingPath = `${targetApkPath}.installing-${process.pid}-${Date.now()}`;
        try {
            await fs.promises.copyFile(sourceApkPath, stagingPath);
            const stagedCheck = validateDeveloperApkFile(stagingPath);
            if (!stagedCheck.valid) {
                throw new Error(
                    stagedCheck.errorMessageZh ||
                        stagedCheck.errorMessageEn ||
                        'Copied APK verification failed'
                );
            }
            try {
                await fs.promises.rename(stagingPath, targetApkPath);
            } catch {
                await fs.promises.rm(targetApkPath, { force: true });
                await fs.promises.rename(stagingPath, targetApkPath);
            }
        } finally {
            await fs.promises.rm(stagingPath, { force: true }).catch(() => undefined);
        }

        // 覆盖更换 APK 后自动清理旧版 JIT 与着色器缓存块（同时覆盖 Dynarmic 与默认 nemc 引擎）
        if (hadExistingApk) {
            const jitCacheDir = path.join(runtimeDir, 'jit-cache');
            await fs.promises.rm(jitCacheDir, { recursive: true, force: true }).catch(() => undefined);
            await fs.promises.mkdir(jitCacheDir, { recursive: true }).catch(() => undefined);
            await fs.promises
                .rm(path.join(runtimeDir, 'nemc-cache', 'jit_cache'), { recursive: true, force: true })
                .catch(() => undefined);
            await fs.promises
                .rm(path.join(runtimeDir, 'nemc-cache', 'shader_cache'), { recursive: true, force: true })
                .catch(() => undefined);
        }
    }

    const stat = await fs.promises.stat(targetApkPath);
    const metaPayload = {
        originalFileName,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        validatedArm64: true,
        installedAt: Date.now(),
    };
    await fs.promises.writeFile(metaPath, `${JSON.stringify(metaPayload, null, 2)}\n`, 'utf8');

    return inspectManagedTranslatorApk(runtimeDir);
}
