import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import {
    evaluateAutoOpenChangelogOnActivate,
    parseChangelogMarkdown,
    selectCurrentVersionChangelogEntry,
    selectVisibleChangelogEntries,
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

    // 验证 CHANGELOG.md 保留往期多版本记录时，面板筛选器默认展示当前版本，跨版本升级时展示 (updatedFromVersion, currentVersion] 区间全部未读版本
    const multiReleaseMarkdown = [
        '# MCDevBench 更新日志',
        '',
        '## [1.3.1] - 2027-02-10',
        '### 优化与修复',
        '- **补丁修复**：修复模拟器连接隧道稳定性。',
        '',
        '## [1.3.0] - 2027-02-05',
        '### 新增功能',
        '- **中间版本特性**：新增模拟器隐藏窗口与转译器引擎标识。',
        '',
        '## [1.2.0] - 2027-02-01',
        '### 新增功能',
        '- **旧版已读特性**：全端键盘操控。',
        '',
        '## [1.1.0] - 2026-12-27',
        '### 新增功能',
        '- **更早往期特性**：保留在 CHANGELOG.md 文件中但不在面板显示。',
    ].join('\n');
    const multiEntries = parseChangelogMarkdown(multiReleaseMarkdown);
    assert.equal(multiEntries.length, 4);
    const selectedCurrent = selectCurrentVersionChangelogEntry(multiEntries, '1.3.1');
    assert.ok(selectedCurrent);
    assert.equal(selectedCurrent.version, '1.3.1');
    assert.equal(selectCurrentVersionChangelogEntry(multiEntries, 'v1.3.1')?.version, '1.3.1');
    assert.equal(selectCurrentVersionChangelogEntry(multiEntries, '9.9.9'), undefined);

    // 1) 无旧版本（全新安装）或相邻单版本升级（1.3.0 -> 1.3.1）：仅展示 1.3.1 单条
    assert.deepEqual(
        selectVisibleChangelogEntries(multiEntries, '1.3.1').map(e => e.version),
        ['1.3.1']
    );
    assert.deepEqual(
        selectVisibleChangelogEntries(multiEntries, '1.3.1', '1.3.0').map(e => e.version),
        ['1.3.1']
    );

    // 2) 跨版本跳级升级（1.2.0 -> 1.3.1）：完整展示中间跳过的 1.3.0 与最新的 1.3.1，且不展示已读的 1.2.0 / 1.1.0
    assert.deepEqual(
        selectVisibleChangelogEntries(multiEntries, '1.3.1', '1.2.0').map(e => e.version),
        ['1.3.1', '1.3.0']
    );
    assert.deepEqual(
        selectVisibleChangelogEntries(multiEntries, 'v1.3.1', 'v1.1.0').map(e => e.version),
        ['1.3.1', '1.3.0', '1.2.0']
    );

    // 3) 异常或相同版本号兜底：安全回退为仅展示当前版本单条
    assert.deepEqual(
        selectVisibleChangelogEntries(multiEntries, '1.3.1', '1.3.1').map(e => e.version),
        ['1.3.1']
    );
    assert.deepEqual(
        selectVisibleChangelogEntries(multiEntries, '1.3.0', '1.3.1').map(e => e.version),
        ['1.3.0']
    );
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

test('enforces all cross-stack version sync points and bundled connector APK consistency', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string };
    const ver = pkg.version;
    assert.match(ver, /^\d+\.\d+\.\d+$/, 'package.json version must be valid SemVer');

    // 1. package-lock.json
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8')) as {
        version?: string;
        packages?: Record<string, { version?: string }>;
    };
    assert.equal(lock.version, ver, 'package-lock.json root version must match package.json');
    assert.equal(lock.packages?.['']?.version, ver, 'package-lock.json packages[""] version must match package.json');

    // 2. CHANGELOG.md 顶部版本
    const changelogEntries = parseChangelogMarkdown(fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8'));
    assert.equal(changelogEntries[0]?.version, ver, 'CHANGELOG.md top entry must match package.json');

    // 3. src/config/versionFingerprint.ts fallback 版本号
    const fpSrc = fs.readFileSync(path.join(repoRoot, 'src', 'config', 'versionFingerprint.ts'), 'utf8');
    assert.equal(
        fpSrc.includes(`return '${ver}';`),
        true,
        `src/config/versionFingerprint.ts fallback version must be '${ver}'`
    );

    // 4. src/netherlink/protocol.ts 连接器文件名、最低版本与 versionCode
    const protoSrc = fs.readFileSync(path.join(repoRoot, 'src', 'netherlink', 'protocol.ts'), 'utf8');
    const expectedApkName = `MCDevBench-${ver}.apk`;
    assert.equal(
        protoSrc.includes(`BUNDLED_NETHERLINK_APK_NAME = '${expectedApkName}'`),
        true,
        `protocol.ts BUNDLED_NETHERLINK_APK_NAME must be '${expectedApkName}'`
    );
    assert.equal(
        protoSrc.includes(`BUNDLED_NETHERLINK_MIN_AGENT_VERSION = '${ver}'`),
        true,
        `protocol.ts BUNDLED_NETHERLINK_MIN_AGENT_VERSION must be '${ver}'`
    );
    const protoVcMatch = /BUNDLED_NETHERLINK_VERSION_CODE\s*=\s*(\d+)/.exec(protoSrc);
    assert.ok(protoVcMatch, 'protocol.ts must define BUNDLED_NETHERLINK_VERSION_CODE');
    const expectedVersionCode = protoVcMatch[1];

    // 5. native/mcdevtool/tools/mcdk_stdio_bridge/main.cpp
    const bridgeSrc = fs.readFileSync(
        path.join(repoRoot, 'native', 'mcdevtool', 'tools', 'mcdk_stdio_bridge', 'main.cpp'),
        'utf8'
    );
    const bridgeVerMatch = /BridgeVersion\s*=\s*"([^"]+)"/.exec(bridgeSrc);
    assert.equal(bridgeVerMatch?.[1], ver, 'mcdk_stdio_bridge BridgeVersion must match package.json');

    // 6. native/netherlink/CMakeLists.txt
    const nlkCmake = fs.readFileSync(path.join(repoRoot, 'native', 'netherlink', 'CMakeLists.txt'), 'utf8');
    const nlkCmakeMatch = /project\(\s*NetherLink\s+VERSION\s+([^\s)]+)/.exec(nlkCmake);
    assert.equal(nlkCmakeMatch?.[1], ver, 'native/netherlink/CMakeLists.txt VERSION must match package.json');

    // 7. native/netherlink/src/host/core/src/pc_agent_daemon.cpp
    const pcAgentSrc = fs.readFileSync(
        path.join(repoRoot, 'native', 'netherlink', 'src', 'host', 'core', 'src', 'pc_agent_daemon.cpp'),
        'utf8'
    );
    const pcAgentMatch = /\{"name",\s*"nlk-pc-agent"\},\s*\{"version",\s*"([^"]+)"\}/.exec(pcAgentSrc);
    assert.equal(pcAgentMatch?.[1], ver, 'pc_agent_daemon.cpp nlk-pc-agent version must match package.json');

    // 8. native/netherlink/android/app/build.gradle.kts
    const gradleSrc = fs.readFileSync(
        path.join(repoRoot, 'native', 'netherlink', 'android', 'app', 'build.gradle.kts'),
        'utf8'
    );
    const gradleVcMatch = /versionCode\s*=\s*(\d+)/.exec(gradleSrc);
    const gradleVnMatch = /versionName\s*=\s*"([^"]+)"/.exec(gradleSrc);
    assert.equal(
        gradleVcMatch?.[1],
        expectedVersionCode,
        'build.gradle.kts versionCode must match BUNDLED_NETHERLINK_VERSION_CODE'
    );
    assert.equal(gradleVnMatch?.[1], ver, 'build.gradle.kts versionName must match package.json');

    // 9. 文档与工作区规范文件存在性及 APK 路径引用一致性
    for (const docRel of [
        'AGENTS.md',
        'CLAUDE.md',
        '.github/copilot-instructions.md',
        'README.md',
        'THIRD_PARTY_NOTICES.md',
        'docs/development-workflow.md',
    ]) {
        assert.equal(
            fs.existsSync(path.join(repoRoot, docRel)),
            true,
            `Required workflow/documentation file ${docRel} must exist`
        );
    }
    for (const apkRefDoc of ['AGENTS.md', 'README.md', 'THIRD_PARTY_NOTICES.md']) {
        const docText = fs.readFileSync(path.join(repoRoot, apkRefDoc), 'utf8');
        assert.equal(
            docText.includes(`bin/android/${expectedApkName}`),
            true,
            `${apkRefDoc} must reference bin/android/${expectedApkName}`
        );
    }

    // 10. bin/android/ 编译产物存在且无旧版本 APK 残留
    const binAndroidDir = path.join(repoRoot, 'bin', 'android');
    const apks = fs.existsSync(binAndroidDir)
        ? fs.readdirSync(binAndroidDir).filter(name => /\.apk$/i.test(name))
        : [];
    assert.deepEqual(
        apks,
        [expectedApkName],
        `bin/android must contain exactly [${expectedApkName}] without stale APKs`
    );
});
