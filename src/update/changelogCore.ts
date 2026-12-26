import { compareSemver } from '../config/versionFingerprint';

/** 全局设置键：开启后在新版本更新完成时不再自动打开更新日志页面 */
export const HIDE_CHANGELOG_ON_UPDATE_SETTING_KEY = 'update.hideChangelogOnUpdate';

/** globalState 持久化键：记录上一次已确认/已运行过的扩展版本号，用于识别新版本更新完成 */
export const LAST_SEEN_CHANGELOG_VERSION_KEY = 'mcdevbench.lastSeenChangelogVersion';

export interface ChangelogSection {
    readonly heading: string;
    readonly items: readonly string[];
}

export interface ChangelogEntryItem {
    readonly label?: string;
    readonly text: string;
}

export interface StructuredChangelogSection {
    readonly heading: string;
    readonly items: readonly ChangelogEntryItem[];
}

export interface ChangelogReleaseEntry {
    readonly version: string;
    readonly date?: string;
    readonly sections: readonly StructuredChangelogSection[];
}

/**
 * 解析标准 Keep-a-Changelog 风格的 `CHANGELOG.md` 文本为结构化版本列表（去除 Markdown 原始标记符号）。
 */
export function parseChangelogMarkdown(markdown: string): ChangelogReleaseEntry[] {
    if (typeof markdown !== 'string' || !markdown.trim()) {
        return [];
    }

    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const entries: {
        version: string;
        date?: string;
        sections: { heading: string; items: ChangelogEntryItem[] }[];
    }[] = [];

    let currentEntry: (typeof entries)[number] | undefined;
    let currentSection: { heading: string; items: ChangelogEntryItem[] } | undefined;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            continue;
        }

        // 匹配版本标题，例如: ## [1.0.0] - 2026-12-26 或 ## v1.0.0 (2026-12-26)
        const verMatch = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*[-–—(]\s*([0-9]{4}-[0-9]{2}-[0-9]{2})\)?)?/i.exec(
            line
        );
        if (verMatch) {
            currentEntry = {
                version: verMatch[1],
                date: verMatch[2],
                sections: [],
            };
            entries.push(currentEntry);
            currentSection = undefined;
            continue;
        }

        if (!currentEntry) {
            continue;
        }

        // 匹配分类子标题，例如: ### 新增功能
        const secMatch = /^###\s+(.+)$/.exec(line);
        if (secMatch) {
            currentSection = {
                heading: stripInlineMarkdown(secMatch[1]),
                items: [],
            };
            currentEntry.sections.push(currentSection);
            continue;
        }

        // 匹配条目，例如: - **标题**：简洁说明
        const bulletMatch = /^[-*]\s+(.+)$/.exec(line);
        if (bulletMatch) {
            if (!currentSection) {
                currentSection = {
                    heading: '更新内容',
                    items: [],
                };
                currentEntry.sections.push(currentSection);
            }
            currentSection.items.push(parseBulletItem(bulletMatch[1]));
        }
    }

    return entries.filter(e => e.sections.some(s => s.items.length > 0));
}

/**
 * 从解析后的完整更新日志列表中仅提取与当前扩展版本匹配的单条记录，使可视化面板只展示当前版本而不显示往期记录。
 */
export function selectCurrentVersionChangelogEntry(
    entries: readonly ChangelogReleaseEntry[],
    currentVersion: string
): ChangelogReleaseEntry | undefined {
    if (!Array.isArray(entries) || entries.length === 0) {
        return undefined;
    }
    const normalizedTarget = currentVersion.trim().replace(/^v/i, '');
    if (!normalizedTarget) {
        return undefined;
    }
    return entries.find(entry => entry.version === normalizedTarget);
}

function parseBulletItem(rawBullet: string): ChangelogEntryItem {
    const boldPrefixMatch = /^\*\*(.+?)\*\*\s*[：:]\s*(.+)$/.exec(rawBullet.trim());
    if (boldPrefixMatch) {
        return {
            label: stripInlineMarkdown(boldPrefixMatch[1]),
            text: stripInlineMarkdown(boldPrefixMatch[2]),
        };
    }
    return {
        text: stripInlineMarkdown(rawBullet),
    };
}

function stripInlineMarkdown(text: string): string {
    return text
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .trim();
}

export interface ChangelogAutoOpenDecision {
    readonly shouldOpen: boolean;
    readonly previousVersion?: string;
}

/**
 * 判定扩展启动时是否刚完成新版本升级、是否应自动打开更新日志页面：
 * - 若用户已开启 `update.hideChangelogOnUpdate`（关闭自动打开更新日志），始终返回 `shouldOpen: false`；
 * - 若 `lastSeenVersion` 存在且低于 `currentVersion`，判定为新版本更新完成，触发自动打开；
 * - 若尚无 `lastSeenVersion`（例如从无更新日志记录的旧版升级而来），回退参考配置指纹升级前版本或旧品牌通知记录；
 * - 全新首次安装（无任何低版本痕迹）不自动弹出，仅记录当前版本基线，待下次更新至更高版本时触发。
 */
export function evaluateAutoOpenChangelogOnActivate(params: {
    readonly currentVersion: string;
    readonly autoOpenDisabled?: boolean;
    readonly lastSeenVersion?: string;
    readonly reconciledPreviousVersion?: string;
    readonly reconcileAction?: string;
    readonly previousBrandNotifiedVersion?: string;
}): ChangelogAutoOpenDecision {
    const {
        currentVersion,
        autoOpenDisabled,
        lastSeenVersion,
        reconciledPreviousVersion,
        reconcileAction,
        previousBrandNotifiedVersion,
    } = params;

    const candidatePrev =
        (lastSeenVersion && lastSeenVersion.trim()) ||
        (reconciledPreviousVersion && reconciledPreviousVersion.trim()) ||
        (previousBrandNotifiedVersion && previousBrandNotifiedVersion.trim()) ||
        undefined;

    let isUpgraded = false;
    let resolvedPreviousVersion: string | undefined;

    if (candidatePrev) {
        const cmp = compareSemver(candidatePrev, currentVersion);
        if (cmp === -1) {
            isUpgraded = true;
            resolvedPreviousVersion = candidatePrev;
        }
    } else if (reconcileAction === 'upgraded' || reconcileAction === 'cleaned_legacy') {
        isUpgraded = true;
    }

    if (!isUpgraded || autoOpenDisabled) {
        return {
            shouldOpen: false,
            previousVersion: resolvedPreviousVersion,
        };
    }

    return {
        shouldOpen: true,
        previousVersion: resolvedPreviousVersion,
    };
}
