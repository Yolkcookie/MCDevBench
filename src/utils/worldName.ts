const WINDOWS_RESERVED_NAME_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function fnv1aHex(input: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

export function isValidCrossPlatformWorldId(folderName: string | undefined): boolean {
    if (!folderName) {
        return false;
    }
    return (
        folderName.length <= 64 &&
        !folderName.startsWith('.') &&
        /^[A-Za-z0-9_.-]+$/.test(folderName) &&
        !WINDOWS_RESERVED_NAME_PATTERN.test(folderName)
    );
}

/**
 * 将工作区或世界名称规范化为同时满足 Windows PC 与跨端 PE (nlk isWorldId: [A-Za-z0-9_.-]{1,64}) 的安全单层文件夹名
 */
export function sanitizeWorldFolderName(rawName: string | undefined, fallback = 'MC_DEV_WORLD'): string {
    const safeFallback = isValidCrossPlatformWorldId(fallback) ? fallback : 'MC_DEV_WORLD';
    const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
    if (!trimmed) {
        return safeFallback;
    }

    if (isValidCrossPlatformWorldId(trimmed)) {
        return trimmed;
    }

    const hasNonAscii = /[^\x20-\x7E]/.test(trimmed);
    const asciiSlug = trimmed
        .replace(/[^\x20-\x7E]+/g, '_')
        .replace(/[^A-Za-z0-9_.-]+/g, '_')
        .replace(/\.{2,}/g, '_')
        .replace(/_{2,}/g, '_')
        .replace(/^[._-]+|[._-]+$/g, '');

    if (!hasNonAscii && asciiSlug) {
        let candidate = asciiSlug.slice(0, 64).replace(/[._-]+$/g, '');
        if (!candidate || WINDOWS_RESERVED_NAME_PATTERN.test(candidate)) {
            candidate = `w_${candidate || 'world'}`.slice(0, 64);
        }
        return isValidCrossPlatformWorldId(candidate) ? candidate : safeFallback;
    }

    // 含中文等非 ASCII 字符时，提取可用 ASCII 前缀并附加确定性 8 位哈希，保证不同中文世界互不冲突且 PE 100% 可启动
    const hash = fnv1aHex(trimmed);
    const prefix = asciiSlug ? asciiSlug.slice(0, 48).replace(/[._-]+$/g, '') : 'world';
    const candidate = `${prefix || 'world'}_${hash}`.slice(0, 64);
    return isValidCrossPlatformWorldId(candidate) ? candidate : `world_${hash}`;
}
