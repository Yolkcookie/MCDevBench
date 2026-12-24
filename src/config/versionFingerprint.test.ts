import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import * as jsonc from 'jsonc-parser';
import {
    MODDED_EDITION_TAG,
    VERSION_FINGERPRINT_KEY,
    decodeVersionFingerprint,
    evaluateVersionFingerprint,
    generateVersionFingerprint,
    reconcileGlobalSettingsOnDisk,
    reconcileProjectMcdevJsonOnDisk,
    stampConfigWithFingerprint,
} from './versionFingerprint';

test('generateVersionFingerprint changes completely on version upgrade while always decoding modded flag and version', () => {
    const fp023 = generateVersionFingerprint('0.2.3');
    const fp024 = generateVersionFingerprint('0.2.4');
    const fp100 = generateVersionFingerprint('1.0.0');

    assert.notEqual(fp023, fp024);
    assert.notEqual(fp024, fp100);
    // 确认密文段与 MAC 段在版本升级时全部雪崩改变，且不直接暴露明文版本号
    assert.equal(fp023.includes('0.2.3'), false);
    assert.notEqual(fp023.split('.')[1], fp024.split('.')[1]);
    assert.notEqual(fp023.split('.')[2], fp024.split('.')[2]);

    for (const [ver, fp] of [
        ['0.2.3', fp023],
        ['0.2.4', fp024],
        ['1.0.0', fp100],
    ] as const) {
        const decoded = decodeVersionFingerprint(fp);
        assert.equal(decoded.valid, true);
        assert.equal(decoded.isModded, true);
        assert.equal(decoded.edition, MODDED_EDITION_TAG);
        assert.equal(decoded.version, ver);
    }

    // 篡改任意 1 个字符必须立即触发 HMAC 防伪异常
    const chars = fp023.split('');
    const lastIdx = chars.length - 1;
    chars[lastIdx] = chars[lastIdx] === 'A' ? 'B' : 'A';
    const tampered = chars.join('');
    const decodedTampered = decodeVersionFingerprint(tampered);
    assert.equal(decodedTampered.valid, false);
    assert.equal(decodedTampered.reason, 'tampered');
    assert.equal(evaluateVersionFingerprint(tampered, '0.2.3').status, 'anomaly');
    assert.equal(evaluateVersionFingerprint(undefined, '0.2.3').status, 'anomaly');
});

test('reconcileProjectMcdevJsonOnDisk archives anomaly .mcdev.json to .mcdev_old.json and upgrades valid older modded versions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-fp-proj-'));
    const mcdevPath = path.join(tmpDir, '.mcdev.json');
    const oldPath = path.join(tmpDir, '.mcdev_old.json');

    try {
        // 1. 原版或旧版未带指纹的 .mcdev.json -> 作废并重命名为 .mcdev_old.json
        const legacyContent = JSON.stringify({ world_name: 'LegacyVanillaWorld', reset_world: false }, null, 4);
        fs.writeFileSync(mcdevPath, legacyContent, 'utf8');

        const res1 = await reconcileProjectMcdevJsonOnDisk(tmpDir, '0.2.3');
        assert.equal(res1.action, 'archived');
        assert.equal(res1.configExists, false);
        assert.equal(fs.existsSync(mcdevPath), false);
        assert.equal(fs.existsSync(oldPath), true);
        assert.equal(fs.readFileSync(oldPath, 'utf8'), legacyContent);

        // 2. 带有魔改版 0.2.3 合法指纹的 .mcdev.json，当插件升级到 0.2.4 时 -> 识别魔改版与旧版本号，无损刷新为 0.2.4 指纹
        const stamped023 = stampConfigWithFingerprint({ world_name: 'ModdedWorld' }, '0.2.3');
        fs.writeFileSync(mcdevPath, `// 保留注释\n${JSON.stringify(stamped023, null, 4)}\n`, 'utf8');

        const res2 = await reconcileProjectMcdevJsonOnDisk(tmpDir, '0.2.4');
        assert.equal(res2.action, 'upgraded');
        assert.equal(res2.previousVersion, '0.2.3');
        assert.equal(fs.existsSync(mcdevPath), true);
        const upgradedRaw = fs.readFileSync(mcdevPath, 'utf8');
        assert.equal(upgradedRaw.includes('// 保留注释'), true);
        const parsedUpgraded = jsonc.parse(upgradedRaw) as Record<string, unknown>;
        assert.equal(parsedUpgraded.world_name, 'ModdedWorld');
        assert.equal(parsedUpgraded[VERSION_FINGERPRINT_KEY], generateVersionFingerprint('0.2.4'));

        // 3. 手动篡改指纹 -> 再次触发异常归档至 .mcdev_old.json
        parsedUpgraded[VERSION_FINGERPRINT_KEY] = 'mcfp1.invalid_forged_token.12345678';
        fs.writeFileSync(mcdevPath, JSON.stringify(parsedUpgraded, null, 4), 'utf8');
        const res3 = await reconcileProjectMcdevJsonOnDisk(tmpDir, '0.2.4');
        assert.equal(res3.action, 'archived');
        assert.equal(fs.existsSync(mcdevPath), false);
        assert.equal(
            (JSON.parse(fs.readFileSync(oldPath, 'utf8')) as Record<string, unknown>).world_name,
            'ModdedWorld'
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('reconcileGlobalSettingsOnDisk consolidates into single "mcdev-tools" object and archives anomalies to "mcdev-tools_old"', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-fp-global-'));
    const settingsPath = path.join(tmpDir, 'settings.json');

    try {
        // 1. 模拟用户现有 settings.json（含其他插件设置、注释以及旧版散落的 mcdev-tools.* 扁平键）
        const initialSettings = [
            '{',
            '    // 用户自己的编辑器配置',
            '    "editor.fontSize": 15,',
            '    "mcdev-tools.debugKeybindings.reloadScripts": "",',
            '    "mcdev-tools.logFilter.rules": [{"type": "keyword", "pattern": "spam"}]',
            '}',
        ].join('\n');
        fs.writeFileSync(settingsPath, initialSettings, 'utf8');

        const r1 = await reconcileGlobalSettingsOnDisk(settingsPath, '0.2.3');
        assert.equal(r1.action, 'archived');

        const textAfterR1 = fs.readFileSync(settingsPath, 'utf8');
        assert.equal(textAfterR1.includes('// 用户自己的编辑器配置'), true);
        const obj1 = jsonc.parse(textAfterR1) as Record<string, any>;
        assert.equal(obj1['editor.fontSize'], 15);
        // 旧散落扁平键已移除并完整归档至 "mcdev-tools_old"
        assert.equal(obj1['mcdev-tools.debugKeybindings.reloadScripts'], undefined);
        assert.equal(obj1['mcdev-tools.logFilter.rules'], undefined);
        assert.deepEqual(obj1['mcdev-tools_old'], {
            'debugKeybindings.reloadScripts': '',
            'logFilter.rules': [{ type: 'keyword', pattern: 'spam' }],
        });
        // 新统一对象 "mcdev-tools" 已写入 0.2.3 版本指纹
        assert.deepEqual(obj1['mcdev-tools'], {
            [VERSION_FINGERPRINT_KEY]: generateVersionFingerprint('0.2.3'),
        });

        // 2. 用户在 "mcdev-tools" 对象内新增自定义设置后，插件从 0.2.3 升级到 0.2.4 -> 保留设置并更新指纹
        (obj1['mcdev-tools'] as Record<string, unknown>)['debugKeybindings.reloadScripts'] = '116';
        fs.writeFileSync(settingsPath, JSON.stringify(obj1, null, 4), 'utf8');

        const r2 = await reconcileGlobalSettingsOnDisk(settingsPath, '0.2.4');
        assert.equal(r2.action, 'upgraded');
        assert.equal(r2.previousVersion, '0.2.3');
        const obj2 = jsonc.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, any>;
        assert.equal(obj2['mcdev-tools']['debugKeybindings.reloadScripts'], '116');
        assert.equal(obj2['mcdev-tools'][VERSION_FINGERPRINT_KEY], generateVersionFingerprint('0.2.4'));

        // 3. 当 "mcdev-tools" 内的指纹被破坏/缺失时 -> 整个 "mcdev-tools" 重命名为 "mcdev-tools_old" 并重置
        delete obj2['mcdev-tools'][VERSION_FINGERPRINT_KEY];
        fs.writeFileSync(settingsPath, JSON.stringify(obj2, null, 4), 'utf8');

        const r3 = await reconcileGlobalSettingsOnDisk(settingsPath, '0.2.4');
        assert.equal(r3.action, 'archived');
        const obj3 = jsonc.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, any>;
        assert.equal(obj3['mcdev-tools_old']['debugKeybindings.reloadScripts'], '116');
        assert.deepEqual(obj3['mcdev-tools'], {
            [VERSION_FINGERPRINT_KEY]: generateVersionFingerprint('0.2.4'),
        });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
