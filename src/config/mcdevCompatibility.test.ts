import assert from 'node:assert/strict';
import * as path from 'node:path';
import test from 'node:test';
import {
    inspectMcdevJsonCompatibility,
    probeMcdkCliCapabilities,
    sanitizeConfigForNativeMcdk,
} from './mcdevCompatibility';
import { wrapConfigWithFingerprintKey } from './versionFingerprint';

test('inspectMcdevJsonCompatibility detects JSON syntax errors with line and column', () => {
    const broken = '{\n  "world_name": "test"\n  "reset_world": true\n}';
    const report = inspectMcdevJsonCompatibility(broken);
    assert.equal(report.hasSyntaxError, true);
    assert.equal(report.issues[0]?.code, 'json_syntax_error');
    assert.equal(report.issues[0]?.line, 3);
});

test('inspectMcdevJsonCompatibility flags native mcdk and nlk field incompatibilities', () => {
    const raw = JSON.stringify({
        included_mod_dirs: './',
        world_folder_name: '中文存档目录',
        log_protocol: 2,
        pack_link_mode: 'invalid_mode',
        world_type: 5,
        game_mode: 'creative',
        world_seed: true,
        game_rules: { show_coordinates: true },
        plugins: [{ id: 'MCDKLogFilter', path: 'D:/old/MCDKLogFilter.dll' }],
    });

    const report = inspectMcdevJsonCompatibility(raw);
    assert.equal(report.hasSyntaxError, false);
    const codes = new Set(report.issues.map(i => i.code));
    assert.equal(codes.has('invalid_mod_dirs'), true);
    assert.equal(codes.has('non_ascii_world_folder'), true);
    assert.equal(codes.has('invalid_log_protocol'), true);
    assert.equal(codes.has('invalid_pack_link_mode'), true);
    assert.equal(codes.has('invalid_world_type'), true);
    assert.equal(codes.has('invalid_game_mode'), true);
    assert.equal(codes.has('invalid_world_seed'), true);
    assert.equal(codes.has('legacy_log_filter_plugin'), true);
    assert.deepEqual(report.extensionOnlyKeys, ['game_rules']);

    // 校验新格式指纹包裹结构下同样准确解包并识别字段兼容性
    const wrappedRaw = JSON.stringify(
        wrapConfigWithFingerprintKey({
            world_folder_name: '中文目录',
            game_rules: { keep_inventory: true },
        })
    );
    const wrappedReport = inspectMcdevJsonCompatibility(wrappedRaw);
    assert.equal(wrappedReport.hasSyntaxError, false);
    assert.equal(wrappedReport.config.world_folder_name, '中文目录');
    assert.equal(wrappedReport.issues.some(i => i.code === 'non_ascii_world_folder'), true);
    assert.deepEqual(wrappedReport.extensionOnlyKeys, ['game_rules']);
});

test('sanitizeConfigForNativeMcdk normalizes malformed fields without losing native keys', () => {
    const sanitized = sanitizeConfigForNativeMcdk({
        included_mod_dirs: './mods' as unknown as string[],
        log_protocol: '1' as unknown as 1,
        world_type: '2' as unknown as number,
        game_mode: 'invalid' as unknown as number,
        world_seed: '987654' as unknown as number,
        pack_link_mode: 'world',
        netease_config: { chat_extension: true },
    });

    assert.deepEqual(sanitized.included_mod_dirs, ['./mods']);
    assert.equal(sanitized.log_protocol, 1);
    assert.equal(sanitized.world_type, 2);
    assert.equal(sanitized.game_mode, undefined);
    assert.equal(sanitized.world_seed, 987654);
    assert.equal(sanitized.pack_link_mode, 'world');
    assert.deepEqual(sanitized.netease_config, { chat_extension: true });
});

test('probeMcdkCliCapabilities recognizes bundled mcdk.exe without spawning a subprocess', async () => {
    const bundled = path.resolve(__dirname, '..', '..', 'bin', 'native', 'windows', 'x64', 'mcdk.exe');
    const caps = await probeMcdkCliCapabilities(bundled, bundled);
    assert.equal(caps.isBundled, true);
    assert.equal(caps.supportsRunSubcommand, true);
    assert.equal(caps.supportsExternalConfig, true);
    assert.equal(caps.supportsSessionLane, true);
});
