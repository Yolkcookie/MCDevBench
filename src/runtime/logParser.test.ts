import test from 'node:test';
import assert from 'node:assert/strict';
import {
    StreamLineSplitter,
    computeNextIndexedSessionLabel,
    parseRawLogLine,
    stripAnsiCodes
} from './logParser';

test('StreamLineSplitter splits chunked CRLF and LF lines cleanly and flushes remainder', () => {
    const splitter = new StreamLineSplitter();
    assert.deepEqual(splitter.push('[MCDK] Addons\r\n  Behavior '), ['[MCDK] Addons']);
    assert.deepEqual(splitter.push('"behavior_1"\n[Python] Ready'), ['  Behavior "behavior_1"']);
    assert.deepEqual(splitter.flush(), ['[Python] Ready']);
    assert.deepEqual(splitter.flush(), []);
});

test('parseRawLogLine classifies all MCDK/HotReload/IPCSystem/engine startup lines as system logs', () => {
    const systemSamples = [
        '[MCDK] [Addons] [Debug] debug_c329b06f',
        '[MCDK] [Addons] [Behavior] behavior_db1c1006',
        '[MCDK] [Addons] [Resource] resource_db1c1006',
        '[MCDK] [Game] 世界已重置，正在创建新世界...',
        '\x1b[32m[MCDK] [MCP] [Server] localhost:19133\x1b[0m',
        '\x1b[32m[MCDK] [IPC] [Bridge] localhost:57669\x1b[0m',
        '[MCDK] [HotReload] Mods, Shaders, Material, Particle',
        '[MCDK] [Lane] addons：C:/Users/Dev/AppData/Local/mcdk/lanes/sub（入口 C:/Users/Dev/.mcdk-lanes/0）',
        '[Python] [Script] netease_scripts_db1c1006.modMain',
        '[MCDK] [Game] 已结束进程',
        '[Plugin] CustomPlugin 已加载',
        '[ApkTranslator] World ready (netherlink_test)',
        '[ApkTranslator] Game session stopped',
        '[NEMC-Dev-Runner] World ready (netherlink_test)',
        '*** setCachedDeviceId(222226d3-ad8e-412a-90cd-ab8b5d203602)',
        '[MCPE] *** setCachedDeviceId(5aae15ca-f825-400a-a081-d34a50c8da7a)',
        '[GameActivity] GameActivity_register',
        '[GameActivity] SDK version: 0',
        "[Minecraft] android_main starting. internalDataPath is '/data/files', externalDataPath is '/sdcard/obb'",
        '[Minecraft] Entering JNI_OnLoad 0x1',
        '[Minecraft] JNI_OnLoad completed',
        '[Engine] Python runtime is ready',
    ];

    for (const sample of systemSamples) {
        const parsed = parseRawLogLine(sample, 'stdout', 1, '21:37:22');
        assert.equal(parsed.level, 'system', `Expected system classification for: ${sample}`);
    }

    // 宿主/转译器真实故障必须保留为 error 而非被吞入 system，网易引擎内部日志不混入 system
    assert.equal(parseRawLogLine('[ApkTranslator] Fatal: guest crash', 'stderr', 10, '21:37:23').level, 'error');
    assert.equal(parseRawLogLine('[NEMC-Dev-Runner] Boot failed: bad apk', 'stderr', 11, '21:37:23').level, 'error');
    assert.notEqual(parseRawLogLine('PostProcessOperations Call', 'stdout', 12, '21:37:23').level, 'system');
    assert.notEqual(parseRawLogLine('launch game time:7394.71ms json speed time:11.712ms', 'stdout', 13, '21:37:23').level, 'system');
    assert.notEqual(parseRawLogLine('[2026-12-27 00:12:18,744] [INFO] cpp Call: event:updateResolution()', 'stdout', 14, '21:37:23').level, 'system');

    const modSuccess = parseRawLogLine('[Python] [suc][AddonTemplate] 服务端加载完成', 'stdout', 2, '21:37:37');
    assert.equal(modSuccess.level, 'success');

    const modDebug = parseRawLogLine('\x1b[36m[Python] [debug][AddonTemplate] 调试坐标输出\x1b[0m', 'stdout', 7, '21:37:37');
    assert.equal(modDebug.level, 'debug');

    const pyTraceback = parseRawLogLine('[Python] ZeroDivisionError: division by zero', 'stdout', 3, '21:37:38');
    assert.equal(pyTraceback.level, 'error');

    const devUiError = parseRawLogLine(
        "\x1b[90m[Python] [2026-12-24 00:23:51,753] [INFO][Developer] [error] ui_def is not a list!!!  <type 'str'>\x1b[0m",
        'stdout',
        4,
        '00:23:51'
    );
    assert.equal(devUiError.level, 'error');

    const devUiWarn = parseRawLogLine(
        '\x1b[90m[Python] [2026-12-24 00:23:51,753] [INFO][Developer] [warning] get_screen_def error!!! uidef is nonestr db1c1006:splash_and_ripple_hud\x1b[0m',
        'stdout',
        5,
        '00:23:51'
    );
    assert.equal(devUiWarn.level, 'warn');

    const warnLine = parseRawLogLine('[WARN] 配置项回退默认值', 'stdout', 6, '21:37:39');
    assert.equal(warnLine.level, 'warn');

    assert.equal(stripAnsiCodes('\x1b[36mHello\x1b[0m'), 'Hello');
});

test('computeNextIndexedSessionLabel always starts at #1 and reuses lowest released index', () => {
    assert.equal(computeNextIndexedSessionLabel('MyMod', []), 'MyMod #1');
    assert.equal(computeNextIndexedSessionLabel('MyMod', ['MyMod #1']), 'MyMod #2');
    assert.equal(computeNextIndexedSessionLabel('MyMod', ['MyMod #2']), 'MyMod #1');
    assert.equal(computeNextIndexedSessionLabel('MyMod', ['MyMod #1', 'MyMod #3']), 'MyMod #2');
});
