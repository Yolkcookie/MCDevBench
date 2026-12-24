const WINDOWS_RESERVED_NAME_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * 将工作区或世界名称规范化为合法的单层世界文件夹名称
 */
export function sanitizeWorldFolderName(rawName: string | undefined, fallback = 'MC_DEV_WORLD'): string {
    const trimmed = (rawName ?? '').trim();
    if (!trimmed) {
        return fallback;
    }
    let cleaned = trimmed
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/\.{2,}/g, '_')
        .replace(/[. ]+$/g, '')
        .trim();
    if (!cleaned || cleaned === '.' || WINDOWS_RESERVED_NAME_PATTERN.test(cleaned)) {
        cleaned = cleaned ? `_${cleaned}` : fallback;
    }
    return cleaned || fallback;
}
