import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import * as jsonc from 'jsonc-parser';
import {
    CURRENT_EDITION_SEGMENT,
    FORK_EDITION_ID,
    assertForkFingerprintIsolation,
    computeEditionSegment,
} from './forkIdentity';
import {
    GLOBAL_SETTINGS_ROOT_KEY,
    LEGACY_GLOBAL_SETTINGS_ROOT_KEY,
    LEGACY_V024_FINGERPRINT_KEY,
    LEGACY_V024_GLOBAL_BACKUP_KEY,
    LEGACY_V024_PROJECT_BACKUP_FILE,
    MODDED_EDITION_TAG,
    buildUpdatedProjectMcdevJsonText,
    decodeVersionFingerprint,
    evaluateVersionFingerprint,
    generateVersionFingerprint,
    reconcileGlobalSettingsOnDisk,
    reconcileProjectMcdevJsonOnDisk,
    wrapConfigWithFingerprintKey,
} from './versionFingerprint';

test('generateVersionFingerprint embeds edition segment and encrypted version with avalanche MAC protection', () => {
    const fp030 = generateVersionFingerprint('0.3.0');
    const fp031 = generateVersionFingerprint('0.3.1');
    const fp100 = generateVersionFingerprint('1.0.0');

    assert.notEqual(fp030, fp031);
    assert.notEqual(fp031, fp100);

    // 验证四段式结构 mcfp2.<editionSegment>.<versionPayload>.<mac>
    const parts030 = fp030.split('.');
    const parts031 = fp031.split('.');
    assert.equal(parts030.length, 4);
    assert.equal(parts030[0], 'mcfp2');
    assert.equal(parts030[1], CURRENT_EDITION_SEGMENT);
    assert.equal(parts031[1], CURRENT_EDITION_SEGMENT);
    // 升级版本时密文载荷段与 MAC 段全部雪崩变化，且不暴露明文版本号
    assert.equal(fp030.includes('0.3.0'), false);
    assert.notEqual(parts030[2], parts031[2]);
    assert.notEqual(parts030[3], parts031[3]);

    for (const [ver, fp] of [
        ['0.3.0', fp030],
        ['0.3.1', fp031],
        ['1.0.0', fp100],
    ] as const) {
        const decoded = decodeVersionFingerprint(fp);
        assert.equal(decoded.valid, true);
        assert.equal(decoded.isModded, true);
        assert.equal(decoded.isCurrentEdition, true);
        assert.equal(decoded.isForeignEdition, false);
        assert.equal(decoded.editionSegment, CURRENT_EDITION_SEGMENT);
        assert.equal(decoded.edition, MODDED_EDITION_TAG);
        assert.equal(decoded.version, ver);
    }

    // 篡改任意 1 个字符必须立即触发 HMAC 防伪异常
    const chars = fp030.split('');
    const lastIdx = chars.length - 1;
    chars[lastIdx] = chars[lastIdx] === 'A' ? 'B' : 'A';
    const tampered = chars.join('');
    const decodedTampered = decodeVersionFingerprint(tampered);
    assert.equal(decodedTampered.valid, false);
    assert.equal(decodedTampered.reason, 'tampered');
    assert.equal(evaluateVersionFingerprint(tampered, '0.3.0').status, 'anomaly');
});

test('fork isolation enforces mandatory edition fingerprint update when publisher or repo changes', () => {
    // 1. 当前上游绑定校验通过
    assert.doesNotThrow(() => assertForkFingerprintIsolation());

    // 2. 后来人魔改了 publisher 或 repository，但未修改魔改版指纹标识或密钥 -> 必须强制报错阻断
    assert.throws(
        () =>
            assertForkFingerprintIsolation({
                publisher: 'AnotherDeveloper',
                repositoryUrl: 'https://github.com/AnotherDeveloper/MyFork',
                editionId: FORK_EDITION_ID,
                secret: 'Yolkcookie::MCDevBench::EditionFingerprintSecret::v2',
                boundPublisher: 'AnotherDeveloper',
                boundRepoSlug: 'AnotherDeveloper/MyFork',
            }),
        /ForkFingerprintIsolationError/
    );

    // 3. 后来人按规范更新了专属魔改指纹标识与密钥 -> 校验通过，且生成的魔改指纹段与本分支互不冲突
    const forkOpts = {
        editionId: 'MyCustomFork-Studio',
        secret: 'AnotherDeveloper::CustomFork::Secret::v2',
    };
    assert.doesNotThrow(() =>
        assertForkFingerprintIsolation({
            publisher: 'AnotherDeveloper',
            repositoryUrl: 'https://github.com/AnotherDeveloper/MyFork',
            editionId: forkOpts.editionId,
            secret: forkOpts.secret,
            boundPublisher: 'AnotherDeveloper',
            boundRepoSlug: 'AnotherDeveloper/MyFork',
        })
    );

    const forkSeg = computeEditionSegment(forkOpts.editionId, forkOpts.secret);
    assert.notEqual(forkSeg, CURRENT_EDITION_SEGMENT);

    const foreignFp = generateVersionFingerprint('0.3.0', forkOpts);
    const evalFromCurrent = evaluateVersionFingerprint(foreignFp, '0.3.0');
    assert.equal(evalFromCurrent.status, 'foreign_edition');
    assert.equal(evalFromCurrent.decoded.isForeignEdition, true);
    assert.equal(evalFromCurrent.decoded.isCurrentEdition, false);
});

test('reconcileProjectMcdevJsonOnDisk deletes legacy v0.2.4 data, preserves foreign forks, and upgrades data into new fingerprint key before removing old key', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-fp-proj-'));
    const mcdevPath = path.join(tmpDir, '.mcdev.json');
    const legacyOldBackupPath = path.join(tmpDir, LEGACY_V024_PROJECT_BACKUP_FILE);

    const foreignForkOpts = {
        editionId: 'DownstreamFork-A',
        secret: 'DownstreamFork-A::Secret::v2',
    };
    const foreignFp = generateVersionFingerprint('0.5.0', foreignForkOpts);

    try {
        // 1. 识别并删除 v0.2.4 格式的 .mcdev.json（含 version_fingerprint: mcfp1...）及遗留的 .mcdev_old.json
        fs.writeFileSync(legacyOldBackupPath, '{"world_name":"OldBackup"}', 'utf8');
        fs.writeFileSync(
            mcdevPath,
            JSON.stringify(
                {
                    [LEGACY_V024_FINGERPRINT_KEY]: 'mcfp1.legacy024bodytoken.12345678',
                    world_name: 'Legacy024World',
                    reset_world: false,
                },
                null,
                4
            ),
            'utf8'
        );

        const r1 = await reconcileProjectMcdevJsonOnDisk(tmpDir, '0.3.0');
        assert.equal(r1.action, 'cleaned_legacy');
        assert.equal(r1.configExists, false);
        assert.equal(fs.existsSync(mcdevPath), false);
        assert.equal(fs.existsSync(legacyOldBackupPath), false);

        // 2. 写入新格式 0.3.0 配置（同时并存另一个魔改版的指纹块 + 顶部注释 + 待升级清理的旧字段）
        const fp030 = generateVersionFingerprint('0.3.0');
        const initialNewFormat = [
            '// 项目自定义注释',
            JSON.stringify(
                {
                    [foreignFp]: {
                        world_name: 'ForeignForkWorld',
                        game_mode: 2,
                    },
                    [fp030]: {
                        world_name: 'BenchWorld030',
                        included_mod_dirs: './custom_mod',
                        log_protocol: '1',
                        plugins: [{ id: 'MCDKLogFilter', path: 'D:/legacy/MCDKLogFilter.dll' }],
                    },
                },
                null,
                4
            ),
        ].join('\n');
        fs.writeFileSync(mcdevPath, `${initialNewFormat}\n`, 'utf8');

        // 3. 版本从 0.3.0 更新到 0.3.1：必须将旧指纹键内数据升级后写入新指纹键，再删除旧指纹键，且完好保留外部魔改版指纹块
        const r2 = await reconcileProjectMcdevJsonOnDisk(tmpDir, '0.3.1');
        assert.equal(r2.action, 'upgraded');
        assert.equal(r2.previousVersion, '0.3.0');
        assert.equal(r2.configExists, true);

        const fp031 = generateVersionFingerprint('0.3.1');
        const rawAfterUpgrade = fs.readFileSync(mcdevPath, 'utf8');
        assert.equal(rawAfterUpgrade.includes('// 项目自定义注释'), true);

        const parsedAfterUpgrade = jsonc.parse(rawAfterUpgrade) as Record<string, any>;
        // 旧指纹键已删除，新指纹键已写入升级规范化后的数据
        assert.equal(parsedAfterUpgrade[fp030], undefined);
        assert.deepEqual(parsedAfterUpgrade[fp031], {
            world_name: 'BenchWorld030',
            included_mod_dirs: ['./custom_mod'],
            log_protocol: 1,
        });
        // 其他魔改版的数据毫发无损
        assert.deepEqual(parsedAfterUpgrade[foreignFp], {
            world_name: 'ForeignForkWorld',
            game_mode: 2,
        });

        // 4. 当本魔改版清空项目配置（全默认 {}）时：仅移除本魔改版指纹键，保留其他魔改版指纹块不删文件
        const emptied = buildUpdatedProjectMcdevJsonText(rawAfterUpgrade, {}, '0.3.1');
        assert.equal(emptied.shouldDeleteFile, false);
        const parsedAfterEmpty = jsonc.parse(emptied.text) as Record<string, any>;
        assert.equal(parsedAfterEmpty[fp031], undefined);
        assert.deepEqual(parsedAfterEmpty[foreignFp], {
            world_name: 'ForeignForkWorld',
            game_mode: 2,
        });

        // 5. wrapConfigWithFingerprintKey 生成顶层指纹包裹格式
        const wrapped = wrapConfigWithFingerprintKey({ world_name: 'FreshWorld' }, '0.3.1');
        assert.deepEqual(wrapped, {
            [fp031]: { world_name: 'FreshWorld' },
        });

        // 6. 当用户手动编辑 .mcdev.json 产生临时语法错误时，严禁物理删除原文件，必须原样保留并返回语法异常标记
        const brokenJson = '{\n    // 用户正在输入尚未闭合\n    "world_name": "EditingInProgress"\n';
        fs.writeFileSync(mcdevPath, brokenJson, 'utf8');
        const rBroken = await reconcileProjectMcdevJsonOnDisk(tmpDir, '0.3.1');
        assert.equal(rBroken.configExists, true);
        assert.equal(rBroken.anomalyReason, 'json_syntax_error');
        assert.equal(fs.existsSync(mcdevPath), true);
        assert.equal(fs.readFileSync(mcdevPath, 'utf8'), brokenJson);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('reconcileGlobalSettingsOnDisk cleans v0.2.4 predecessor data, initializes mcdev-bench, preserves foreign forks, and upgrades version key atomically', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-fp-global-'));
    const settingsPath = path.join(tmpDir, 'settings.json');

    const foreignForkOpts = {
        editionId: 'DownstreamFork-B',
        secret: 'DownstreamFork-B::Secret::v2',
    };
    const foreignFp = generateVersionFingerprint('1.2.0', foreignForkOpts);

    try {
        // 1. 模拟用户从魔改前身 v0.2.4 升级前的 settings.json：包含注释、其他 VS Code 配置、mcdev-tools_old、魔改散落扁平键以及带 mcfp1 指纹的 mcdev-tools 对象
        const v024Settings = [
            '{',
            '    // 用户自己的编辑器配置',
            '    "editor.fontSize": 15,',
            '    "mcdev-tools.debugKeybindings.reloadWorld": "116",',
            '    "mcdev-tools_old": {',
            '        "debugKeybindings.reloadScripts": ""',
            '    },',
            '    "mcdev-tools": {',
            '        "version_fingerprint": "mcfp1.old024tokenbody.abcdef12",',
            '        "logFilter.enabled": false,',
            '        "logFilter.hideSystemLogs": false,',
            `        "${foreignFp}": {`,
            '            "logFilter.enabled": true',
            '        }',
            '    }',
            '}',
        ].join('\n');
        fs.writeFileSync(settingsPath, v024Settings, 'utf8');

        const r1 = await reconcileGlobalSettingsOnDisk(settingsPath, '0.3.0');
        assert.equal(r1.action, 'cleaned_legacy');

        const textAfterR1 = fs.readFileSync(settingsPath, 'utf8');
        assert.equal(textAfterR1.includes('// 用户自己的编辑器配置'), true);

        const fp030 = generateVersionFingerprint('0.3.0');
        const obj1 = jsonc.parse(textAfterR1) as Record<string, any>;
        assert.equal(obj1['editor.fontSize'], 15);
        // 所有魔改前身 v0.2.4 遗留数据均已被彻底删除且未误迁入 mcdev-bench
        assert.equal(obj1['mcdev-tools.debugKeybindings.reloadWorld'], undefined);
        assert.equal(obj1[LEGACY_V024_GLOBAL_BACKUP_KEY], undefined);
        assert.equal(obj1[LEGACY_GLOBAL_SETTINGS_ROOT_KEY][LEGACY_V024_FINGERPRINT_KEY], undefined);
        assert.equal(obj1[LEGACY_GLOBAL_SETTINGS_ROOT_KEY]['logFilter.enabled'], undefined);
        assert.equal(obj1[LEGACY_GLOBAL_SETTINGS_ROOT_KEY]['logFilter.hideSystemLogs'], undefined);
        // 已切换为全新 mcdev-bench 嵌套指纹格式，且其他魔改版的指纹块完好保留
        assert.deepEqual(obj1[GLOBAL_SETTINGS_ROOT_KEY][fp030], {});
        assert.deepEqual(obj1[LEGACY_GLOBAL_SETTINGS_ROOT_KEY][foreignFp], {
            'logFilter.enabled': true,
        });

        // 2. 用户在 mcdev-bench 0.3.0 指纹块内写入自定义设置（同时 mcdev-bench 内也有其他魔改版指纹块），扩展升级到 0.3.1 -> 先升级数据写入新指纹键，再删除旧指纹键
        obj1[GLOBAL_SETTINGS_ROOT_KEY][foreignFp] = {
            'logFilter.enabled': true,
        };
        obj1[GLOBAL_SETTINGS_ROOT_KEY][fp030] = {
            'logFilter.enabled': false,
            'logFilter.hideSystemLogs': false,
            'debugKeybindings.reloadScripts': '82', // 与默认值 "82" 相同，升级规范化时自动精简剔除
            'debugKeybindings.reloadWorld': '116',
        };
        fs.writeFileSync(settingsPath, JSON.stringify(obj1, null, 4), 'utf8');

        const r2 = await reconcileGlobalSettingsOnDisk(settingsPath, '0.3.1');
        assert.equal(r2.action, 'upgraded');
        assert.equal(r2.previousVersion, '0.3.0');

        const fp031 = generateVersionFingerprint('0.3.1');
        const obj2 = jsonc.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, any>;
        assert.equal(obj2[GLOBAL_SETTINGS_ROOT_KEY][fp030], undefined);
        assert.deepEqual(obj2[GLOBAL_SETTINGS_ROOT_KEY][fp031], {
            'logFilter.enabled': false,
            'logFilter.hideSystemLogs': false,
            'debugKeybindings.reloadWorld': '116',
        });
        assert.deepEqual(obj2[GLOBAL_SETTINGS_ROOT_KEY][foreignFp], {
            'logFilter.enabled': true,
        });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('reconcileGlobalSettingsOnDisk checks fingerprint before migrating legacy mcdev-tools to mcdev-bench and protects vanilla MCDK settings', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-fp-root-mig-'));
    const settingsMcfp2Path = path.join(tmpDir, 'settings-mcfp2.json');
    const settingsVanillaPath = path.join(tmpDir, 'settings-vanilla.json');

    try {
        // 场景 A：旧 "mcdev-tools" 内含有本分支合法 mcfp2 指纹块 -> 无损迁移至 "mcdev-bench" 并删除已搬空的 "mcdev-tools"
        const fp030 = generateVersionFingerprint('0.3.0');
        fs.writeFileSync(
            settingsMcfp2Path,
            JSON.stringify(
                {
                    'editor.tabSize': 4,
                    'mcdev-tools': {
                        [fp030]: {
                            'logFilter.hideSystemLogs': false,
                            'debugKeybindings.reloadWorld': '116',
                            'apkTranslator.jitMode': 'single',
                        },
                    },
                },
                null,
                4
            ),
            'utf8'
        );

        const migRes = await reconcileGlobalSettingsOnDisk(settingsMcfp2Path, '0.3.0');
        assert.equal(migRes.action, 'upgraded');
        assert.equal(migRes.previousVersion, '0.3.0');

        const migObj = jsonc.parse(fs.readFileSync(settingsMcfp2Path, 'utf8')) as Record<string, any>;
        assert.equal(migObj['editor.tabSize'], 4);
        assert.equal(migObj['mcdev-tools'], undefined);
        assert.deepEqual(migObj['mcdev-bench'], {
            [fp030]: {
                'logFilter.hideSystemLogs': false,
                'debugKeybindings.reloadWorld': '116',
                'apkTranslator.jitMode': 'single',
            },
        });

        // 场景 B：用户曾使用原生 MCDK（"mcdev-tools" 及 "mcdev-tools.*" 内完全无指纹）-> 严禁误迁移进 "mcdev-bench"，且保留原生 MCDK 配置不被误删
        fs.writeFileSync(
            settingsVanillaPath,
            JSON.stringify(
                {
                    'mcdev-tools.mcdkPath': 'D:/NeteaseMCDK/mcdk.exe',
                    'mcdev-tools': {
                        pythonPath: 'C:/Python27/python.exe',
                        gamePath: 'D:/NeteaseMCDK/Minecraft.Windows.exe',
                    },
                },
                null,
                4
            ),
            'utf8'
        );

        const vanRes = await reconcileGlobalSettingsOnDisk(settingsVanillaPath, '0.3.0');
        assert.equal(vanRes.action, 'initialized');
        assert.deepEqual(vanRes.removedLegacyKeys, []);

        const vanObj = jsonc.parse(fs.readFileSync(settingsVanillaPath, 'utf8')) as Record<string, any>;
        // mcdev-bench 独立初始化为空指纹块，绝未混入无指纹原生数据
        assert.deepEqual(vanObj['mcdev-bench'], {
            [fp030]: {},
        });
        // 原生 MCDK 自身的无指纹配置完好保留
        assert.equal(vanObj['mcdev-tools.mcdkPath'], 'D:/NeteaseMCDK/mcdk.exe');
        assert.deepEqual(vanObj['mcdev-tools'], {
            pythonPath: 'C:/Python27/python.exe',
            gamePath: 'D:/NeteaseMCDK/Minecraft.Windows.exe',
        });

        // 场景 C：无指纹的早期魔改前身（<= v0.2.3 魔改私有键）-> 无指纹严禁迁移进 "mcdev-bench"，且直接清理旧魔改残留
        const settingsEarlyModdedPath = path.join(tmpDir, 'settings-early-modded.json');
        fs.writeFileSync(
            settingsEarlyModdedPath,
            JSON.stringify(
                {
                    'mcdev-tools.logFilter.enabled': false,
                    'mcdev-tools': {
                        'logFilter.hideSystemLogs': false,
                        'debugKeybindings.reloadWorld': '116',
                        'viewport.embedByDefault': false,
                    },
                },
                null,
                4
            ),
            'utf8'
        );

        const earlyRes = await reconcileGlobalSettingsOnDisk(settingsEarlyModdedPath, '0.3.0');
        assert.equal(earlyRes.action, 'cleaned_legacy');
        const earlyObj = jsonc.parse(fs.readFileSync(settingsEarlyModdedPath, 'utf8')) as Record<string, any>;
        assert.equal(earlyObj['mcdev-tools.logFilter.enabled'], undefined);
        assert.equal(earlyObj['mcdev-tools'], undefined);
        assert.deepEqual(earlyObj['mcdev-bench'], {
            [fp030]: {},
        });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('end-to-end upgrade journey: real v0.2.4 / mcfp1 / vanilla users seamlessly transition to mcfp2 and use full workflow', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-e2e-upgrade-'));
    const wsV024 = path.join(tmpDir, 'ws-v024');
    const wsVanilla = path.join(tmpDir, 'ws-vanilla');
    const settingsPath = path.join(tmpDir, 'User', 'settings.json');
    fs.mkdirSync(wsV024, { recursive: true });
    fs.mkdirSync(wsVanilla, { recursive: true });
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

    try {
        // 1. 构造 100% 真实的旧版用户环境：
        // (a) v0.2.4 工作区（含真实 mcfp1 指纹与 .mcdev_old.json 备份）
        fs.writeFileSync(
            path.join(wsV024, '.mcdev_old.json'),
            JSON.stringify({ world_name: 'Pre024Backup', reset_world: true }, null, 4),
            'utf8'
        );
        fs.writeFileSync(
            path.join(wsV024, '.mcdev.json'),
            JSON.stringify(
                {
                    version_fingerprint: 'mcfp1.9d_2kLpQ8xR1vBnM4sWz7A.9xK2mP4q',
                    world_name: 'V024ProjectWorld',
                    world_folder_name: 'v024_world',
                    reset_world: false,
                    game_rules: { show_coordinates: true },
                },
                null,
                4
            ),
            'utf8'
        );

        // (b) 原版无指纹工作区（由旧版原生 mcdk 生成的带注释 .mcdev.json）
        fs.writeFileSync(
            path.join(wsVanilla, '.mcdev.json'),
            '// 首次运行自动生成\n{\n    "included_mod_dirs": ["./"],\n    "world_name": "MC_DEV_WORLD"\n}\n',
            'utf8'
        );

        // (c) 真实复杂的 VS Code 用户全局 settings.json（含 files.exclude 里的 "**/.mcdev.json": true、尾逗号、注释及 mcfp1 旧块）
        const realisticUserSettings = [
            '{',
            '    // 用户编辑器与文件排除规则（含 .mcdev.json 字样，绝不能被误伤）',
            '    "files.exclude": {',
            '        "**/.temp": true,',
            '        "**/.mcp.json": true,',
            '        "**/.mcdev.json": true,',
            '    },',
            '    "claudeCode.newLook": true,',
            '    "python.createEnvironment.trigger": "off",',
            '    "mcdev-tools_old": {',
            '        "mcdkPath": "D:/OldMcdk/mcdk.exe"',
            '    },',
            '    "mcdev-tools": {',
            '        "version_fingerprint": "mcfp1.kVle6LyFROxV5spZ12tOuvmD.ARQzIISw",',
            '        "logFilter.enabled": false,',
            '        "logFilter.hideSystemLogs": false',
            '    }',
            '}',
        ].join('\n');
        fs.writeFileSync(settingsPath, realisticUserSettings, 'utf8');

        // 2. 模拟用户安装新版扩展并激活（v0.3.0）
        const globalRes = await reconcileGlobalSettingsOnDisk(settingsPath, '0.3.0');
        assert.equal(globalRes.action, 'cleaned_legacy');

        const projV024Res = await reconcileProjectMcdevJsonOnDisk(wsV024, '0.3.0');
        assert.equal(projV024Res.action, 'cleaned_legacy');
        assert.equal(projV024Res.configExists, false);
        assert.equal(fs.existsSync(path.join(wsV024, '.mcdev.json')), false);
        assert.equal(fs.existsSync(path.join(wsV024, '.mcdev_old.json')), false);

        const projVanillaRes = await reconcileProjectMcdevJsonOnDisk(wsVanilla, '0.3.0');
        assert.equal(projVanillaRes.action, 'cleaned_legacy');
        assert.equal(projVanillaRes.configExists, false);
        assert.equal(fs.existsSync(path.join(wsVanilla, '.mcdev.json')), false);

        // 验证用户的 files.exclude ("**/.mcdev.json": true) 与其他扩展配置、注释完好无损
        const afterCleanText = fs.readFileSync(settingsPath, 'utf8');
        assert.equal(afterCleanText.includes('// 用户编辑器与文件排除规则'), true);
        const afterCleanObj = jsonc.parse(afterCleanText, [], { allowTrailingComma: true }) as Record<string, any>;
        assert.equal(afterCleanObj['files.exclude']['**/.mcdev.json'], true);
        assert.equal(afterCleanObj['claudeCode.newLook'], true);
        assert.equal(afterCleanObj['mcdev-tools_old'], undefined);

        const fp030 = generateVersionFingerprint('0.3.0');
        assert.equal(afterCleanObj['mcdev-tools'], undefined);
        assert.deepEqual(afterCleanObj['mcdev-bench'], {
            [fp030]: {},
        });

        // 3. 模拟升级后的用户在侧边栏修改项目设置并保存、修改全局开关并运行游戏
        const savedProj = buildUpdatedProjectMcdevJsonText(
            '',
            {
                world_name: 'NewBenchWorld',
                world_folder_name: 'new_bench_world',
                reset_world: false,
                game_rules: { show_coordinates: true, keep_inventory: true },
            },
            '0.3.0'
        );
        assert.equal(savedProj.shouldDeleteFile, false);
        fs.writeFileSync(path.join(wsV024, '.mcdev.json'), savedProj.text, 'utf8');

        // 再次打开工作区校验：识别为 current 且精确提取业务配置
        const reopenRes = await reconcileProjectMcdevJsonOnDisk(wsV024, '0.3.0');
        assert.equal(reopenRes.action, 'current');
        assert.equal(reopenRes.configExists, true);
        assert.equal(reopenRes.businessConfig.world_name, 'NewBenchWorld');
        assert.deepEqual(reopenRes.businessConfig.game_rules, {
            show_coordinates: true,
            keep_inventory: true,
        });

        // 用户同时在全局设置的新指纹块中关闭日志过滤
        const editedGlobal = jsonc.applyEdits(
            afterCleanText,
            jsonc.modify(
                afterCleanText,
                ['mcdev-bench', fp030],
                {
                    'logFilter.enabled': false,
                    'logFilter.hideSystemLogs': false,
                },
                { formattingOptions: { tabSize: 4, insertSpaces: true } }
            )
        );
        fs.writeFileSync(settingsPath, editedGlobal, 'utf8');

        // 4. 模拟后续从 0.3.0 -> 0.3.1 -> 0.4.0 连续跨版本升级：数据无损迁移至最新指纹键，旧指纹键全部移除
        for (const [prevVer, nextVer] of [
            ['0.3.0', '0.3.1'],
            ['0.3.1', '0.4.0'],
        ] as const) {
            const gUpg = await reconcileGlobalSettingsOnDisk(settingsPath, nextVer);
            assert.equal(gUpg.action, 'upgraded');
            assert.equal(gUpg.previousVersion, prevVer);

            const pUpg = await reconcileProjectMcdevJsonOnDisk(wsV024, nextVer);
            assert.equal(pUpg.action, 'upgraded');
            assert.equal(pUpg.previousVersion, prevVer);

            const prevFp = generateVersionFingerprint(prevVer);
            const nextFp = generateVersionFingerprint(nextVer);

            const gParsed = jsonc.parse(fs.readFileSync(settingsPath, 'utf8'), [], {
                allowTrailingComma: true,
            }) as Record<string, any>;
            assert.equal(gParsed['mcdev-bench'][prevFp], undefined);
            assert.deepEqual(gParsed['mcdev-bench'][nextFp], {
                'logFilter.enabled': false,
                'logFilter.hideSystemLogs': false,
            });

            const pParsed = jsonc.parse(fs.readFileSync(path.join(wsV024, '.mcdev.json'), 'utf8')) as Record<
                string,
                any
            >;
            assert.equal(pParsed[prevFp], undefined);
            assert.equal(pParsed[nextFp].world_name, 'NewBenchWorld');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('reconcileGlobalSettingsOnDisk migrates legacy apkTranslator.jitMode "dual" to "multi" on 1.5.0 -> 1.6.0 upgrade', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-fp-dual-mig-'));
    const settingsPath = path.join(tmpDir, 'settings.json');
    try {
        const fp150 = generateVersionFingerprint('1.5.0');
        const fp160 = generateVersionFingerprint('1.6.0');
        fs.writeFileSync(
            settingsPath,
            JSON.stringify(
                {
                    'mcdev-bench': {
                        [fp150]: {
                            'apkTranslator.jitMode': 'dual',
                            'viewport.embedByDefault': false,
                        },
                    },
                },
                null,
                4
            ),
            'utf8'
        );

        const res = await reconcileGlobalSettingsOnDisk(settingsPath, '1.6.0');
        assert.equal(res.action, 'upgraded');
        assert.equal(res.previousVersion, '1.5.0');

        const parsed = jsonc.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, any>;
        assert.equal(parsed['mcdev-bench'][fp150], undefined);
        assert.deepEqual(parsed['mcdev-bench'][fp160], {
            'apkTranslator.jitMode': 'multi',
            'viewport.embedByDefault': false,
        });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
