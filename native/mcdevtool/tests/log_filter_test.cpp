#include <mcdk/config.hpp>
#include <mcdk/log_filter.hpp>

#include <cstdlib>
#include <exception>
#include <iostream>
#include <stdexcept>

namespace {
    void require(bool condition, const char* message) {
        if (!condition) {
            throw std::runtime_error(message);
        }
    }

    void testDefaultBuiltinRules() {
        mcdk::LogFilterConfig cfg;
        mcdk::LogFilter       filter(cfg);

        require(filter.enabled(), "enabled by default");
        require(filter.ruleCount() >= 29, "builtin 29 engine noise rules");

        // 最新引擎所有启动与退出垃圾日志均应被隐藏
        require(filter.shouldHide("[Python] [2026-12-23] [ERROR][Engine] get_world_record: None", true), "get_world_record");
        require(filter.shouldHide("[Python] [ERROR][Engine] post_error_dump: Starting error dump", true), "post_error_dump");
        require(filter.shouldHide("[Python] [INFO][Engine] register_event_id Foo", false), "engine info noise");
        require(filter.shouldHide("[2026-12-24 14:39:56,253] [INFO] RN Call: {}", false), "rn call noise");
        require(filter.shouldHide("LAUNCHER show_patch_loading_ui", false), "launcher noise");
        require(filter.shouldHide("[Python] ", false), "empty python line");
        require(filter.shouldHide("[Python] [INFO][Developer] get_cls success!!!", false), "developer info");
        require(
            filter.shouldHide(
                "[Python] [2026-12-24 22:57:33,621] [DEBUG][Developer] get_cls_by_clsstr client.ui.settingsScreenProxy SettingsScreenProxy",
                false
            ),
            "developer debug get_cls_by_clsstr"
        );
        require(filter.shouldHide("[Python] [2026-12-24 22:57:33,622] [DEBUG][Developer] get_cls", false), "developer debug get_cls");
        require(
            filter.shouldHide("[Python] [2026-12-24 22:57:33,622] [DEBUG][Developer] get_cls success!!!", false),
            "developer debug get_cls success"
        );
        require(
            filter.shouldHide(
                "[Python] [2026-12-24 22:57:33,647] [WARNING][Engine] [GlobalAgentRuntime] already started, skip",
                false
            ),
            "engine global agent runtime duplicate start warning"
        );
        require(
            filter.shouldHide("[Python] [2026-12-24 22:57:31,100] [INFO] Start to clean world pack jsons", false),
            "start to clean world pack jsons"
        );
        require(filter.shouldHide("[Python] [2026-12-24 00:23:47,427] [INFO][Developer] [GeneralSetting] _hasCocos=False", false), "developer general setting");
        require(filter.shouldHide("[Python] [INFO] sendWinPlayWorldDCLog: engine_launch game_screen 0 done", false), "dc log");
        require(
            filter.shouldHide(
                "[Python] {'-8589934591': <server.appmgr.vipLogic.e_entity.VipLogicServerEntity.VipLogicServerEntity object at 0x01>}",
                false
            ),
            "vipLogic entity dict"
        );
        require(
            filter.shouldHide("[Python] launch game time:7394.71ms json speed time:11.712ms", false),
            "launch game time"
        );
        require(filter.shouldHide("[Python] OperationHistoryFactory Reset", false), "OperationHistoryFactory Reset");
        require(
            filter.shouldHide("[Python] [2026-12-23 22:35:06,894] [INFO] cpp Call: event:updateResolution()", false),
            "updateResolution"
        );
        require(filter.shouldHide("[Python] PostProcessOperations Call", false), "PostProcessOperations Call");

        // 模组业务日志、[INFO][Developer] 下的真实 UI 警告/错误与 Python 异常堆栈必须完整保留
        require(
            !filter.shouldHide(
                "[Python] [2026-12-24 00:23:51,753] [INFO][Developer] [warning] get_screen_def error!!! uidef is nonestr db1c1006:splash_and_ripple_hud",
                false
            ),
            "developer ui warning visible"
        );
        require(
            !filter.shouldHide(
                "[Python] [2026-12-24 00:23:51,753] [INFO][Developer] [error] ui_def is not a list!!!  <type 'str'>",
                false
            ),
            "developer ui error visible"
        );
        require(!filter.shouldHide("[Python] [suc][AddonTemplate] 服务端注册完成", false), "mod success log visible");
        require(!filter.shouldHide("[Python] Traceback (most recent call last):", true), "traceback header visible");
        require(!filter.shouldHide("[Python] ZeroDivisionError: division by zero", true), "exception visible");
    }

    void testConfigParsing() {
        const auto parsed = mcdk::parseUserConfig(R"({
            "log_filter": {
                "enabled": true,
                "mode": "include",
                "keepError": true,
                "ignoreCase": true,
                "rules": [
                    { "type": "keyword", "pattern": "[MyMod]" }
                ]
            }
        })");

        mcdk::LogFilter filter(parsed.logFilter);
        require(!filter.shouldHide("[Python] [mymod] hello", false), "case-insensitive include match kept");
        require(filter.shouldHide("[Python] unrelated line", false), "non-matching line hidden in include mode");
        require(!filter.shouldHide("[Python] ValueError: boom", true), "error channel kept when keepError=true");
    }
} // namespace

int main() {
    try {
        testDefaultBuiltinRules();
        testConfigParsing();
    } catch (const std::exception& exception) {
        std::cerr << "FAILED: " << exception.what() << '\n';
        return EXIT_FAILURE;
    }
    std::cout << "builtin log filter tests passed\n";
    return EXIT_SUCCESS;
}
