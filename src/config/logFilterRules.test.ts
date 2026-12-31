import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_GLOBAL_DEBUG_KEYBINDINGS,
    DEFAULT_GLOBAL_LOG_FILTER_RULES,
    EnginePseudoTracebackFilter,
    LogFilterRule,
    annotateBatchWithLogFilter,
    findTrailingIncompleteTracebackStart,
    normalizeDebugKeyCode,
    normalizeGlobalDebugKeybindings,
    normalizeGlobalLogFilterConfig,
    resolveEffectiveDebugOptions,
    resolveEffectiveLogFilterConfig,
    shouldHideByLogFilter,
    stripLegacyLogFilterPlugin,
    upgradeAndMergeBuiltinLogFilterRules
} from './logFilterRules';

function matchesLogFilter(line: string, rules: readonly LogFilterRule[], ignoreCase = false): boolean {
    const target = ignoreCase ? line.toLowerCase() : line;
    return rules.some(rule => {
        if (!rule.pattern) {
            return false;
        }
        if (rule.type === 'keyword') {
            const needle = ignoreCase ? rule.pattern.toLowerCase() : rule.pattern;
            return target.includes(needle);
        }
        const flags = ignoreCase ? 'i' : '';
        return new RegExp(rule.pattern, flags).test(line);
    });
}

test('default 12 builtin log filter rules suppress all engine startup and exit noise while keeping mod logs', () => {
    const noisyEngineLines = [
        '[Python] [2026-12-22 20:33:17,150] [INFO] sendWinPlayWorldDCLog: engine_launch gameserver_connect 0 start',
        '[Python] [2026-12-22 20:33:17,805] [INFO][Developer] Starting mobile logger',
        '[Python] [2026-12-22 20:33:17,926] [INFO] CLIENT addon list: [{"path":"C:/..."}]',
        '[Python] ',
        "[Python] ('=======InitState equipped ', '-8589934591', False)",
        '[Python] [2026-12-22 20:33:18,315] [INFO][Developer] get_cls_by_clsstr client.ui.settingsScreenProxy SettingsScreenProxy',
        '[Python] [2026-12-24 22:57:33,621] [DEBUG][Developer] get_cls_by_clsstr client.ui.settingsScreenProxy SettingsScreenProxy',
        '[Python] [2026-12-24 22:57:33,622] [DEBUG][Developer] get_cls',
        '[Python] [2026-12-24 22:57:33,622] [DEBUG][Developer] get_cls success!!!',
        '[Python] [2026-12-24 22:57:41,364] [DEBUG][Developer] get_cls_by_clsstr netease_scripts_1f134184.Module.Screen TerrainTestScreen',
        '[Python] [2026-12-24 22:57:33,647] [WARNING][Engine] [GlobalAgentRuntime] already started, skip',
        '[Python] [2026-12-24 22:57:31,100] [INFO] Start to clean world pack jsons',
        '[Python] [2026-12-22 20:33:18,440] [ERROR][Engine] get_world_record: None',
        '[Python] ecs_framework create entity  VipLogicServerEntity -8589934591',
        "[Python] {'-8589934591': <server.appmgr.vipLogic.e_entity.VipLogicServerEntity.VipLogicServerEntity object at 0x0000016889DB5A58>}",
        '[Python] [_force_enable_graphics_mode_switch] force enable graphics_mode_switch success',
        '[Python] [2026-12-22 20:33:23,134] [INFO] [mcs_log] [MCSSafaia][on_get_nick_name] u_id: -3251976816903084194',
        '[Python] [multiHorseUi]  [Create]  self.mContainerPos:  None',
        '[Python] launch game time:7394.71ms json speed time:11.712ms',
        '[Python] OperationHistoryFactory Reset',
        '[Python] [2026-12-23 22:35:06,894] [INFO] cpp Call: event:updateResolution()',
        '[Python] PostProcessOperations Call',
        '[2026-12-24 14:39:56,253] [INFO] RN Call: {"module_name":"__builtin__","func_name":"eval"}',
        '[2026-12-24 14:39:56,253] [INFO] RN Return: {"ret": {"tick": "notify"}}',
        '[2026-12-24 14:39:57,349] [INFO][Engine] RegisterEngineHandler: Minecraft:Engine:LoadServerAddonScriptsAfter <object>',
        '[2026-12-24 14:39:57,349] [INFO][Engine] register_event_id Minecraft:Engine:LoadServerAddonScriptsAfter',
        '[2026-12-24 14:43:59,494] [INFO][Engine] [ACSDK] setupSDK 7744a70f5a80466d9929578457a9eee3',
        '[2026-12-24 14:43:59,506] [INFO][Engine] [HttpConnection] prepare to send url: /salog ',
        '[2026-12-24 14:39:57,390] [INFO][Engine] [error] You register a undefined engine event!!! Minecraft:Engine:DelServerPlayerServerEvent',
        '[2026-12-24 14:39:59,446] [INFO][Engine] [error] use http tick error ',
        '[2026-12-24 14:40:00,581] [INFO][Engine] [Shader Compile Error] fragmentShader is not valid. shader path: shaders/glsl/netease_selection_dim.fragment',
        '[2026-12-24 14:40:00,698] [ERROR][Engine] post_error_dump: Starting error dump',
        '[2026-12-24 14:40:00,699] [ERROR][Engine] Error dump: None',
        "[2026-12-24 14:39:58,977] [ERROR][Engine] set custom switch error 'NoneType' object has no attribute 'global_chat_mgr'",
        "[2026-12-24 14:40:00,669] [ERROR][Engine] armor hide listener bind failed, defer to UiInitFinished: 'NoneType' object has no attribute 'add'",
        'LAUNCHER show_patch_loading_ui',
        '[LoginState][EngineNotifyHandlerAuto][ev_login_state_changed] cur_login_state:  4',
        '[py_memory_preload][1798094397410] gray_resolve requested=auto',
        '[skin_perf] selected profile=level_2',
        'ecs_framework create entity  VipLogicClientEntity -4294967295',
        '[2026-12-24 14:39:58,944] [INFO] 【1】当前屏幕是否为横屏：False,下一帧是否会设置为横屏:False。',
        "Error get try on info  exception: 'NoneType' object has no attribute 'lottery_mgr_old'",
        'main_type: jank',
        'common_str1: 1',
        'main_type: performance_opt',
        'sub_type: launch_game',
        'operate_type: switch',
        "extra_info: {'graphics_mode': 1, 'statistics': [('0x30000022', 0.57, '', 'server.serverApp', 'InitFramework', [])]}",
        'operate_type: py_event',
        'GetSalogData size 1',
        'gameSysServer WriteSinglePlayerModeSensitiveLog device is offline!',
        'BlockTexture Call',
        "[2026-12-27 00:08:28,829] [WARNING][Engine] PlayerVipMgr _getTryOnInfo failed: 'NoneType' object has no attribute 'lottery_mgr_old'",
        '[red_point] WARNING: func_id=107 重复注册',
        '[2026-12-27 00:09:21,332] [WARNING][Engine] _ShowPetToast skipped, ui_mgr is None, msg: 成功召唤伙伴',
        "[2026-12-27 00:13:22,111] [ERROR][Developer] uimanager _node_remove except :  'NoneType' object has no attribute 'remove'",
        'GetGameTipConfig Failure',
        "[2026-12-27 00:06:00,244] [INFO] [mcs_log] [MCSSafaia] on_world_prepared error 'NoneType' object has no attribute 'send'",
        '[Python] [2026-12-27 00:06:49,434] [INFO] init_graphics_default_level cacheLevel 2, cur user level 3',
        '[Python] [2026-12-27 00:06:49,446] [INFO] [init_graphics_default_level]graphics_default_level:2',
        '[Python] [2026-12-27 00:06:49,446] [INFO] send_event_to_js:setGraphicsLevel(2)',
        '[Python] [2026-12-27 00:06:49,450] [INFO] ClientChunk:Server Set Client Chunk Open State : True',
        'construct shareables definition',
        'entity type str server entity not exists',
        '[MinecraftPE] [-----NativeJSCall-----] Python Return !!!! {"ret": "hud.hud_screen"}',
        '[MinecraftPE] [-----NativeJSCall-----] Python Error Return !!!! -1',
        "[Minecraft] NO LOG FILE! - Opening level '/sdcard/files/minecraftWorlds/netherlink_test/db'",
        '[Minecraft] MinecraftGame::init && MinecraftGame::setSize!',
        '[MCPE] *** setCachedDeviceId(2eae941c-f436-40b2-976a-6dce3111f3be)',
    ];

    for (const line of noisyEngineLines) {
        assert.equal(
            matchesLogFilter(line, DEFAULT_GLOBAL_LOG_FILTER_RULES),
            true,
            `Expected engine noise line to be filtered: ${line}`
        );
    }

    const valuableModAndErrorLines = [
        '[Python] [suc][AddonTemplate] 服务端注册完成',
        '[Python] [suc][AddonTemplate] 主引擎加载完成 (Time: 5.25s)',
        '[Python] [2026-12-24 00:23:51,753] [INFO][Developer] [warning] get_screen_def error!!! uidef is nonestr db1c1006:splash_and_ripple_hud',
        "[Python] [2026-12-24 00:23:51,753] [INFO][Developer] [error] ui_def is not a list!!!  <type 'str'>",
        '[Python] [2026-12-24 22:57:41,365] [DEBUG][Developer] [warning] get_screen_def error!!! uidef is nonestr',
        '[Python] [FAST_RELOAD] Reloaded module successfully: "netease_scripts_1f134184.Module.Screen"',
        '[Python] Traceback (most recent call last):',
        '[Python]   File "mod/common/system/eventBus.py", line 223, in PostEvent',
        '[Python] ZeroDivisionError: division by zero',
        '[2026-12-24 14:40:00,581] [INFO][Engine] [Shader Compile Error] fragmentShader is not valid. shader path: shaders/glsl/my_custom_water.fragment',
        '[2026-12-24 14:40:00,581] [INFO][Engine] [error] You register a undefined engine event!!! MyCustomTypoEvent',
    ];

    for (const line of valuableModAndErrorLines) {
        assert.equal(
            matchesLogFilter(line, DEFAULT_GLOBAL_LOG_FILTER_RULES),
            false,
            `Expected mod/error line to remain visible: ${line}`
        );
    }
});

test('resolveEffectiveLogFilterConfig and stripLegacyLogFilterPlugin replace external plugin with native log_filter', () => {
    const globalCfg = normalizeGlobalLogFilterConfig(undefined);
    const effective = resolveEffectiveLogFilterConfig(undefined, globalCfg);
    assert.equal(effective.enabled, true);
    assert.equal(Array.isArray(effective.rules), true);

    const stripped = stripLegacyLogFilterPlugin([
        { id: 'MCDKLogFilter', path: 'D:/Tools/MCDKLogFilter', enable: true },
        { id: 'OtherPlugin', path: 'D:/Other', enable: true },
    ]);
    assert.deepEqual(stripped, [{ id: 'OtherPlugin', path: 'D:/Other', enable: true }]);
    assert.equal(
        stripLegacyLogFilterPlugin([{ id: 'MCDKLogFilter', path: 'D:/Tools/MCDKLogFilter' }]),
        undefined
    );
});

test('normalizeGlobalDebugKeybindings defaults reload_key to 82 (R) and preserves explicit unbind or custom keys', () => {
    const defaults = normalizeGlobalDebugKeybindings(undefined);
    assert.deepEqual(defaults, DEFAULT_GLOBAL_DEBUG_KEYBINDINGS);
    assert.equal(defaults.reload_key, '82');

    // 用户显式清空默认脚本重载键 R 时必须保留空字符串，不能回弹为 82
    const cleared = normalizeGlobalDebugKeybindings({ reload_key: '' });
    assert.equal(cleared.reload_key, '');

    // 兼容数字虚拟键码与带空格字符串
    const custom = normalizeGlobalDebugKeybindings({
        reload_key: 116,
        reload_world_key: ' 117 ',
        reload_cross_platform_key: '118',
        reload_key_global: true,
    });
    assert.equal(custom.reload_key, '116');
    assert.equal(custom.reload_world_key, '117');
    assert.equal(custom.reload_cross_platform_key, '118');
    assert.equal(custom.reload_key_global, true);
    assert.equal(normalizeDebugKeyCode(0, '82'), '');
});

test('resolveEffectiveDebugOptions injects global reload keys into runtime config and strips UI-only cross-platform key', () => {
    const runtimeDefault = resolveEffectiveDebugOptions(undefined, normalizeGlobalDebugKeybindings(undefined));
    assert.deepEqual(runtimeDefault, { reload_key: '82' });

    // 用户解绑 R 键后，运行时必须显式传空字符串以覆盖内置 Python 脚本的 "82" 默认回退
    const runtimeUnbound = resolveEffectiveDebugOptions(
        { reload_cross_platform_key: '119', custom_flag: 1 },
        normalizeGlobalDebugKeybindings({
            reload_key: '',
            reload_world_key: '116',
            reload_cross_platform_key: '119',
            reload_key_global: true,
        })
    );
    assert.deepEqual(runtimeUnbound, {
        custom_flag: 1,
        reload_key: '',
        reload_world_key: '116',
        reload_key_global: true,
    });
});

test('shouldHideByLogFilter and EnginePseudoTracebackFilter drop offline builtin pseudo tracebacks while keeping real mod tracebacks', () => {
    const cfg = normalizeGlobalLogFilterConfig(undefined);
    assert.equal(
        shouldHideByLogFilter('[2026-12-24 14:39:57,349] [INFO][Engine] register_event_id Foo', false, cfg),
        true
    );
    assert.equal(
        shouldHideByLogFilter('[suc][AddonTemplate] 主引擎加载完成 (Time: 2.95s)', false, cfg),
        false
    );

    const tbFilter = new EnginePseudoTracebackFilter<string>(line => line);
    const mixedLines = [
        '[suc][AddonTemplate] 客户端注册完成',
        // 1. 内置宠物组件离线伪错误（应被整块静默过滤）
        'Traceback (most recent call last):',
        '  File "mod/common/system/eventBus.py", line 242, in PostEvent',
        '  File "mod/common/system/eventHandler.py", line 27, in Call',
        '  File "mod/client/system/petSysClient.py", line 614, in OnSummonPet',
        '  File "mod/client/system/petSysClient.py", line 1894, in _ShowPetToast',
        "AttributeError: 'NoneType' object has no attribute 'show_toast'",
        // 2. 内置 VIP 充值 HTTP 回调前导空格伪错误（应被整块静默过滤）
        ' Traceback (most recent call last):',
        '  File "minecraft/neteaseHttp.py", line 174, in tickUpdate',
        '  File "mod/server/appmgr/playerVipMgr.py", line 581, in callbackBenefit',
        "AttributeError: 'NoneType' object has no attribute 'get'",
        // 3. PC 端带 [Python] 前缀的内置宠物聊天窗口缩放伪错误（验证 [Python] 后 2 空格缩进不被误吞）
        '[Python] Traceback (most recent call last):',
        '[Python]   File "mod/common/utils/timer.py", line 35, in call',
        '[Python]   File "mod/client/ui/petChatHudScreen.py", line 670, in _resize',
        "[Python] TypeError: 'NoneType' object has no attribute '__getitem__'",
        // 3b. PE 3.11 模拟器经过顶层 ogc_api.py 的内置宠物界面离线伪错误（应被整块静默过滤）
        'Traceback (most recent call last):',
        '  File "mod/common/system/eventBus.py", line 272, in PostEvent',
        '  File "mod/common/system/eventHandler.py", line 27, in Call',
        '  File "mod/client/ui/petChatHudScreen.py", line 608, in OnPetRuntimeStateChanged',
        '  File "mod/client/ui/petChatHudScreen.py", line 623, in RefreshByPetRuntimeState',
        '  File "ogc_api.py", line 421, in is_guide_official_ui_visible',
        "AttributeError: 'NoneType' object has no attribute 'guide_official_ui_visible'",
        // 3c. 转译器 postPyErrorDump 包裹的离线内置伪错误（含标准帧与 C++ framework 帧，均应整块过滤不留首尾残行）
        'postPyErrorDump [EngineScript:',
        'Traceback (most recent call last):',
        '  File "mod/common/baseApp.py", line 179, in RegisterSystem',
        '  File "mod/client/system/blockInfoUnlockSysClient.py", line 462, in _CanUnLockBlock',
        "AttributeError: 'NoneType' object has no attribute 'check_switch'",
        ']: DefaultPyErr',
        'postPyErrorDump [Exception exceptions.AttributeError raised.',
        "Value: 'NoneType' object has no attribute 'check_is_realms_game'",
        'EngineScript',
        '\t Traceback:',
        '\t\t error : filename = framework/engine_notify_handler.py: name = launch_game_finish linenum = 1270',
        '\t\t error : filename = framework/log_mgr.py: name = update_game_launch_time linenum = 2260',
        ']: DefaultPyErr',
        // 3d. 经过 nemc_plain_py_loader.py 内部桥接钩子的内置暂停界面离线伪错误（应被整块静默过滤）
        'Traceback (most recent call last):',
        '  File "mod/common/system/eventBus.py", line 330, in Post',
        '  File "mod/common/system/eventHandler.py", line 27, in Call',
        '  File "mod/client/appmgr/pauseScreenMgr.py", line 110, in OnPushScreenEvent',
        '  File "/data/user/0/com.netease.x19/files/nemc_plain_py_loader.py", line 255, in _nemc_create_ps',
        '    _r = _orig(self, *a, **kw)',
        '  File "mod/client/appmgr/pauseScreenMgr.py", line 119, in _createPauseScreenNode',
        '  File "mod/client/ui/pauseScreenUI.py", line 29, in Create',
        "AttributeError: 'NoneType' object has no attribute 'local_game_mgr'",
        // 4. 用户模组自身触发的真实异常堆栈（包含引擎置顶帧 + 用户脚本帧，必须 100% 原样保留）
        'Traceback (most recent call last):',
        '  File "mod/common/system/eventBus.py", line 300, in Post',
        '  File "mod/common/system/eventHandler.py", line 27, in Call',
        '  File "netease_scripts_00000000/Client.py", line 88, in OnTick',
        "AttributeError: 'NoneType' object has no attribute 'get'",
        // 5. PC 端带 [Python] 前缀的用户模组 timer 回调真实异常（即使顶层经过 timer.py 也必须 100% 保留）
        '[Python] Traceback (most recent call last):',
        '[Python]   File "mod/common/utils/timer.py", line 35, in call',
        '[Python]   File "netease_scripts_1f134184/Module/Screen.py", line 42, in _onTimer',
        "[Python] TypeError: 'NoneType' object has no attribute '__getitem__'",
        '[suc][AddonTemplate] 主引擎加载完成 (Time: 2.95s)',
    ];

    const output = tbFilter.pushBatch(mixedLines).concat(tbFilter.flush());
    assert.deepEqual(output, [
        '[suc][AddonTemplate] 客户端注册完成',
        'Traceback (most recent call last):',
        '  File "mod/common/system/eventBus.py", line 300, in Post',
        '  File "mod/common/system/eventHandler.py", line 27, in Call',
        '  File "netease_scripts_00000000/Client.py", line 88, in OnTick',
        "AttributeError: 'NoneType' object has no attribute 'get'",
        '[Python] Traceback (most recent call last):',
        '[Python]   File "mod/common/utils/timer.py", line 35, in call',
        '[Python]   File "netease_scripts_1f134184/Module/Screen.py", line 42, in _onTimer',
        "[Python] TypeError: 'NoneType' object has no attribute '__getitem__'",
        '[suc][AddonTemplate] 主引擎加载完成 (Time: 2.95s)',
    ]);

    // 验证无损打标 annotateBatchWithLogFilter 保留全部原始行并精准标注 filtered（含带 [Python] 前缀的 3.11 实机日志）
    const annotated = annotateBatchWithLogFilter(
        [
            { level: 'system', text: '[MCDK] 已连接游戏' },
            { level: 'info', text: '[Python] [2026-12-24 22:57:33,621] [DEBUG][Developer] get_cls_by_clsstr client.ui.settingsScreenProxy SettingsScreenProxy' },
            { level: 'warn', text: '[Python] [2026-12-24 22:57:33,647] [WARNING][Engine] [GlobalAgentRuntime] already started, skip' },
            { level: 'error', text: '[Python] Traceback (most recent call last):' },
            { level: 'error', text: '[Python]   File "mod/common/utils/timer.py", line 35, in call' },
            { level: 'error', text: '[Python]   File "mod/client/ui/petChatHudScreen.py", line 670, in _resize' },
            { level: 'error', text: "[Python] TypeError: 'NoneType' object has no attribute '__getitem__'" },
            { level: 'success', text: '[Python] [suc][TerrainTest] 服务端加载完成' },
        ],
        cfg
    );
    assert.equal(annotated.length, 8);
    assert.equal(Boolean(annotated[0].filtered), false);
    assert.equal(annotated[1].filtered, true);
    assert.equal(annotated[2].filtered, true);
    assert.equal(annotated[3].filtered, true);
    assert.equal(annotated[4].filtered, true);
    assert.equal(annotated[5].filtered, true);
    assert.equal(annotated[6].filtered, true);
    assert.equal(Boolean(annotated[7].filtered), false);
});

test('legacy global logFilter.rules snapshots auto-upgrade to 3.11 rules while preserving custom rules and incomplete traceback detection works', () => {
    // 1. 纯旧版内置规则残留快照：升级旧正则并补齐 3.11 新增规则，且标记 hasCustomRules = false
    const legacySnapshot: LogFilterRule[] = [
        { type: 'keyword', pattern: '[ERROR][Engine] get_world_record: None' },
        { type: 'regex', pattern: '\\[INFO\\]\\[Developer\\](?!\\s*\\[(?:warning|error|WARNING|ERROR)\\])' },
        { type: 'regex', pattern: '\\[INFO\\]\\[Engine\\](?!\\s*\\[(?:warning|error|WARNING|ERROR|Shader Compile Error)\\])' },
    ];
    const pureUpgrade = upgradeAndMergeBuiltinLogFilterRules(legacySnapshot);
    assert.equal(pureUpgrade.hasCustomRules, false);
    assert.equal(pureUpgrade.changed, true);

    const normalizedFromLegacy = normalizeGlobalLogFilterConfig({
        enabled: true,
        mode: 'exclude',
        rules: legacySnapshot,
    });
    assert.equal(
        shouldHideByLogFilter(
            '[Python] [2026-12-24 22:57:33,621] [DEBUG][Developer] get_cls success!!!',
            false,
            normalizedFromLegacy
        ),
        true
    );
    assert.equal(
        shouldHideByLogFilter(
            '[Python] [2026-12-24 22:57:33,647] [WARNING][Engine] [GlobalAgentRuntime] already started, skip',
            false,
            normalizedFromLegacy
        ),
        true
    );

    // 2. 混有用户自定义规则的快照：升级内置规则并保留自定义规则
    const mixedUpgrade = upgradeAndMergeBuiltinLogFilterRules([
        ...legacySnapshot,
        { type: 'keyword', pattern: '[MyCustomSpam]' },
    ]);
    assert.equal(mixedUpgrade.hasCustomRules, true);
    assert.equal(
        mixedUpgrade.rules.some(r => r.pattern === '[MyCustomSpam]'),
        true
    );

    // 3. 用户完全自建的精简过滤规则：不注入默认内置规则
    const customOnly = normalizeGlobalLogFilterConfig({
        enabled: true,
        mode: 'exclude',
        rules: [{ type: 'keyword', pattern: '[OnlyThisNoise]' }],
    });
    assert.deepEqual(customOnly.rules, [{ type: 'keyword', pattern: '[OnlyThisNoise]' }]);

    // 4. 检测批次末尾未闭合的 Traceback 起始位置（避免跨 50ms 管道分片拆断伪错误堆栈）
    const partialBatch = [
        '[Python] [suc][TerrainTest] 玩家进入客户端',
        '[Python] Traceback (most recent call last):',
        '[Python]   File "mod/common/utils/timer.py", line 35, in call',
    ];
    assert.equal(findTrailingIncompleteTracebackStart(partialBatch, line => line), 1);

    const closedBatch = [
        ...partialBatch,
        '[Python]   File "mod/client/ui/petChatHudScreen.py", line 670, in _resize',
        "[Python] TypeError: 'NoneType' object has no attribute '__getitem__'",
    ];
    assert.equal(findTrailingIncompleteTracebackStart(closedBatch, line => line), -1);
});

test('package.json default logFilter.rules stays strictly in sync with DEFAULT_GLOBAL_LOG_FILTER_RULES and filters full 3.11 TerrainTest session log', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../../package.json') as {
        contributes: {
            configuration: {
                properties: {
                    'mcdev-bench': {
                        patternProperties: Record<
                            string,
                            {
                                properties: {
                                    'logFilter.rules': { default: LogFilterRule[] };
                                };
                            }
                        >;
                    };
                };
            };
        };
    };
    const patternSchemas = Object.values(
        pkg.contributes.configuration.properties['mcdev-bench'].patternProperties
    );
    assert.equal(patternSchemas.length, 1);
    assert.deepEqual(
        patternSchemas[0].properties['logFilter.rules'].default,
        DEFAULT_GLOBAL_LOG_FILTER_RULES
    );

    const realSessionSample = [
        '[Python] [suc][TerrainTest] 服务端注册完成',
        '[Python] [suc][TerrainTest] 服务端联动就绪',
        '[Python] [suc][TerrainTest] 服务端加载完成',
        '[Python] [2026-12-24 22:57:33,621] [DEBUG][Developer] get_cls_by_clsstr client.ui.settingsScreenProxy SettingsScreenProxy',
        '[Python] [2026-12-24 22:57:33,622] [DEBUG][Developer] get_cls',
        '[Python] [2026-12-24 22:57:33,622] [DEBUG][Developer] get_cls success!!!',
        '[Python] [2026-12-24 22:57:33,647] [WARNING][Engine] [GlobalAgentRuntime] already started, skip',
        ' [skin_perf] selected profile=level_2',
        'record_offline_login No JSON object could be decoded Error!',
        '[Python] [2026-12-24 22:57:41,364] [DEBUG][Developer] get_cls_by_clsstr netease_scripts_1f134184.Module.Screen TerrainTestScreen',
        '[Python] [2026-12-24 22:57:41,364] [DEBUG][Developer] get_cls',
        '[Python] [2026-12-24 22:57:41,364] [DEBUG][Developer] get_cls success!!!',
        '[Python] Traceback (most recent call last):',
        '[Python]   File "mod/common/utils/timer.py", line 35, in call',
        '[Python]   File "mod/client/ui/petChatHudScreen.py", line 670, in _resize',
        "[Python] TypeError: 'NoneType' object has no attribute '__getitem__'",
        '[Python] [FAST_RELOAD] Reloaded module successfully: "netease_scripts_1f134184.Module.Screen"',
        '[Python] [suc][TerrainTest] 主引擎加载完成 (Time: 5.5s)',
    ].map(text => ({ level: 'info', text }));

    const annotated = annotateBatchWithLogFilter(realSessionSample, normalizeGlobalLogFilterConfig(undefined));
    const visibleTexts = annotated.filter(item => !item.filtered).map(item => item.text);
    assert.deepEqual(visibleTexts, [
        '[Python] [suc][TerrainTest] 服务端注册完成',
        '[Python] [suc][TerrainTest] 服务端联动就绪',
        '[Python] [suc][TerrainTest] 服务端加载完成',
        '[Python] [FAST_RELOAD] Reloaded module successfully: "netease_scripts_1f134184.Module.Screen"',
        '[Python] [suc][TerrainTest] 主引擎加载完成 (Time: 5.5s)',
    ]);
});
