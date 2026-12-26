import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import {
    evaluateAutoOpenChangelogOnActivate,
    parseChangelogMarkdown,
    selectCurrentVersionChangelogEntry,
} from './changelogCore';

test('parseChangelogMarkdown parses repository CHANGELOG.md matching package.json version and sample release notes cleanly', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
    const pkgPath = path.join(repoRoot, 'package.json');
    assert.equal(fs.existsSync(changelogPath), true, 'CHANGELOG.md must exist at repository root');

    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string };
    const repoRaw = fs.readFileSync(changelogPath, 'utf8');
    const repoEntries = parseChangelogMarkdown(repoRaw);
    assert.equal(repoEntries.length >= 1, true, 'CHANGELOG.md should contain at least one release entry');
    assert.equal(repoEntries[0].version, pkg.version, 'Top CHANGELOG.md entry must match package.json version');
    assert.equal(parseChangelogMarkdown('# MCDevBench 更新日志\n').length, 0);

    const sampleMarkdown = [
        '# MCDevBench 更新日志',
        '',
        '## [1.1.0] - 2027-01-15',
        '',
        '### 新增功能',
        '- **示例特性**：支持 `示例配置` 快速切换。',
        '',
        '### 优化与修复',
        '- 修复跨端同步边界条件。',
    ].join('\n');

    const entries = parseChangelogMarkdown(sampleMarkdown);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].version, '1.1.0');
    assert.equal(entries[0].date, '2027-01-15');
    assert.equal(entries[0].sections.length, 2);
    assert.equal(entries[0].sections[0].heading, '新增功能');
    assert.equal(entries[0].sections[0].items[0].label, '示例特性');
    assert.equal(entries[0].sections[0].items[0].text, '支持 示例配置 快速切换。');
    assert.equal(entries[0].sections[1].items[0].label, undefined);
    assert.equal(entries[0].sections[1].items[0].text, '修复跨端同步边界条件。');

    // 验证 CHANGELOG.md 保留往期多版本记录时，面板筛选器严格只提取当前版本单条日志
    const multiReleaseMarkdown = [
        '# MCDevBench 更新日志',
        '',
        '## [1.2.0] - 2027-02-01',
        '### 新增功能',
        '- **当前版本特性**：仅展示本版本日志。',
        '',
        '## [1.1.0] - 2026-12-27',
        '### 新增功能',
        '- **往期版本特性**：保留在 CHANGELOG.md 文件中但不在面板显示。',
    ].join('\n');
    const multiEntries = parseChangelogMarkdown(multiReleaseMarkdown);
    assert.equal(multiEntries.length, 2);
    const selectedCurrent = selectCurrentVersionChangelogEntry(multiEntries, '1.2.0');
    assert.ok(selectedCurrent);
    assert.equal(selectedCurrent.version, '1.2.0');
    assert.equal(selectCurrentVersionChangelogEntry(multiEntries, 'v1.2.0')?.version, '1.2.0');
    assert.equal(selectCurrentVersionChangelogEntry(multiEntries, '9.9.9'), undefined);
});

test('evaluateAutoOpenChangelogOnActivate opens only after version upgrade and respects hide setting', () => {
    // 1. 常规跨版本更新（如 1.0.0 -> 1.1.0）：自动打开
    const upgraded = evaluateAutoOpenChangelogOnActivate({
        currentVersion: '1.1.0',
        lastSeenVersion: '1.0.0',
    });
    assert.equal(upgraded.shouldOpen, true);
    assert.equal(upgraded.previousVersion, '1.0.0');

    // 2. 同版本日常启动（1.0.0 -> 1.0.0）：不打开
    const sameVersion = evaluateAutoOpenChangelogOnActivate({
        currentVersion: '1.0.0',
        lastSeenVersion: '1.0.0',
    });
    assert.equal(sameVersion.shouldOpen, false);

    // 3. 全新首次安装（无历史记录）：不打开
    const freshInstall = evaluateAutoOpenChangelogOnActivate({
        currentVersion: '1.0.0',
        reconcileAction: 'initialized',
    });
    assert.equal(freshInstall.shouldOpen, false);

    // 4. 存量旧版用户升级（尚无 lastSeenVersion，但配置指纹升级记录了旧版本 0.3.0 -> 1.0.0）：返回 true（由面板层结合是否有对应版本日志决定展示）
    const legacyUpgraded = evaluateAutoOpenChangelogOnActivate({
        currentVersion: '1.0.0',
        reconciledPreviousVersion: '0.3.0',
        reconcileAction: 'upgraded',
    });
    assert.equal(legacyUpgraded.shouldOpen, true);
    assert.equal(legacyUpgraded.previousVersion, '0.3.0');

    // 5. 用户开启“更新后不自动打开更新日志”：即使版本升级也不自动打开
    const disabledBySetting = evaluateAutoOpenChangelogOnActivate({
        currentVersion: '1.1.0',
        lastSeenVersion: '1.0.0',
        autoOpenDisabled: true,
    });
    assert.equal(disabledBySetting.shouldOpen, false);
    assert.equal(disabledBySetting.previousVersion, '1.0.0');
});
