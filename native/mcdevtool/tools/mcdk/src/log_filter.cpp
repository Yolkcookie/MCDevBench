#include <mcdk/log_filter.hpp>

#include <algorithm>
#include <iostream>
#include <locale>

namespace mcdk {
    namespace {
        constexpr char foldAscii(char value) noexcept {
            return (value >= 'A' && value <= 'Z') ? static_cast<char>(value + ('a' - 'A')) : value;
        }
    } // namespace

    std::vector<LogFilterRule> LogFilterConfig::defaultRules() {
        return {
            {.isRegex = false, .pattern = "[ERROR][Engine] get_world_record: None"},
            {.isRegex = false, .pattern = "[ERROR][Engine] post_error_dump: Starting error dump"},
            {.isRegex = false, .pattern = "[ERROR][Engine] Error dump: None"},
            {.isRegex = false, .pattern = "[ERROR][Engine] set custom switch error 'NoneType' object has no attribute 'global_chat_mgr'"},
            {.isRegex = false, .pattern = "[ERROR][Engine] armor hide listener bind failed, defer to UiInitFinished:"},
            {.isRegex = true, .pattern = "^\\[Python\\]\\s*$"},
            {.isRegex = true, .pattern = "\\[(?:INFO|DEBUG)\\]\\[Developer\\](?!\\s*\\[(?:warning|error|WARNING|ERROR)\\])"},
            {.isRegex = true, .pattern = "\\[(?:INFO|DEBUG)\\]\\[Engine\\](?!\\s*\\[(?:warning|error|WARNING|ERROR|Shader Compile Error)\\])"},
            {.isRegex = false, .pattern = "[WARNING][Engine] [GlobalAgentRuntime] already started, skip"},
            {.isRegex = false, .pattern = "[INFO] Start to clean world pack jsons"},
            {.isRegex = true, .pattern = "You register a undefined engine event!!! Minecraft:Engine:(?:Add|Del)ServerPlayerServerEvent"},
            {.isRegex = false, .pattern = "[INFO][Engine] [error] use http tick error"},
            {.isRegex = false, .pattern = "shader path: shaders/glsl/netease_selection_dim.fragment"},
            {.isRegex = true, .pattern = "\\[INFO\\] RN (?:Call|Return): "},
            {.isRegex = false, .pattern = "sendWinPlayWorldDCLog: engine_launch "},
            {.isRegex = true, .pattern = "\\[INFO\\] (?:CLIENT|SERVER) addon list:"},
            {.isRegex = false, .pattern = "=======InitState "},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?ecs_framework "},
            {.isRegex = false, .pattern = "vipLogic.e_entity.VipLogic"},
            {.isRegex = true, .pattern = "\\[multiHorseUi\\]\\s+\\[Create\\]\\s+self\\.mContainerPos:"},
            {.isRegex = false, .pattern = "[_force_enable_graphics_mode_switch] force enable graphics_mode_switch success"},
            {.isRegex = false, .pattern = "[INFO] [mcs_log] [MCSSafaia]"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?launch game time:"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?OperationHistoryFactory Reset$"},
            {.isRegex = false, .pattern = "[INFO] cpp Call: "},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?(?:PostProcessOperations|BlockTexture) Call$"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?LAUNCHER "},
            {.isRegex = false, .pattern = "[EngineNotifyHandlerAuto]"},
            {.isRegex = true, .pattern = "^\\s*(?:\\[Python\\]\\s*)?\\[(?:py_memory_preload|skin_perf)\\]"},
            {.isRegex = false, .pattern = "当前屏幕是否为横屏："},
            {.isRegex = true, .pattern = "(?:Error get try on info\\s+exception:|PlayerVipMgr _getTryOnInfo failed:)\\s*'NoneType' object has no attribute 'lottery_mgr_old'"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?common_str\\d+:\\s*"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?main_type:\\s*(?:jank|fps|performance_opt)\\b"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?sub_type:\\s*launch_game\\b"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?extra_info:\\s*\\{'graphics_mode':"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?operate_type:\\s*(?:py_event|switch)\\b"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?GetSalogData size \\d+"},
            {.isRegex = false, .pattern = "WriteSinglePlayerModeSensitiveLog device is offline!"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?\\[red_point\\]\\s+WARNING:\\s+func_id=\\d+\\s+重复注册"},
            {.isRegex = false, .pattern = "[WARNING][Engine] _ShowPetToast skipped, ui_mgr is None"},
            {.isRegex = false, .pattern = "[ERROR][Developer] uimanager _node_remove except :  'NoneType' object has no attribute 'remove'"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?GetGameTipConfig Failure$"},
            {.isRegex = false, .pattern = "[INFO] init_graphics_default_level cacheLevel "},
            {.isRegex = false, .pattern = "[INFO] [init_graphics_default_level]graphics_default_level:"},
            {.isRegex = false, .pattern = "[INFO] send_event_to_js:setGraphicsLevel("},
            {.isRegex = false, .pattern = "[INFO] ClientChunk:Server Set Client Chunk Open State :"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?construct shareables definition$"},
            {.isRegex = true, .pattern = "^(?:\\[Python\\]\\s*)?entity type str server entity not exists$"},
            {.isRegex = false, .pattern = "[MinecraftPE] [-----NativeJSCall-----]"},
            {.isRegex = false, .pattern = "[Minecraft] NO LOG FILE! - "},
            {.isRegex = false, .pattern = "[Minecraft] MinecraftGame::init && MinecraftGame::setSize!"},
            {.isRegex = false, .pattern = "record_offline_login No JSON object could be decoded Error!"},
            {.isRegex = false, .pattern = "[MCPE] *** setCachedDeviceId("},
        };
    }

    LogFilter::LogFilter(const LogFilterConfig& config)
    : mEnabled(config.enabled),
      mExclude(config.mode != "include"),
      mKeepError(config.keepError),
      mIgnoreCase(config.ignoreCase) {
        if (!mEnabled) {
            return;
        }
        mRules.reserve(config.rules.size());
        for (const auto& entry : config.rules) {
            if (entry.pattern.empty()) {
                continue;
            }
            CompiledRule item;
            item.isRegex = entry.isRegex;
            item.pattern = entry.pattern;
            if (item.isRegex) {
                try {
                    auto flag = std::regex::ECMAScript | std::regex::optimize;
                    if (mIgnoreCase) {
                        flag |= std::regex::icase;
                    }
                    item.expression.imbue(std::locale::classic());
                    item.expression.assign(item.pattern, flag);
                } catch (const std::exception& error) {
                    std::cerr << "[MCDK] 忽略无效的日志过滤正则 \"" << item.pattern << "\": " << error.what() << '\n';
                    continue;
                }
            }
            mRules.push_back(std::move(item));
        }
    }

    bool LogFilter::shouldHide(std::string_view text, bool isError) const noexcept {
        if (!mEnabled || (isError && mKeepError) || mRules.empty()) {
            return false;
        }
        try {
            bool matched = false;
            for (const auto& item : mRules) {
                if (item.isRegex) {
                    matched = std::regex_search(text.begin(), text.end(), item.expression);
                } else if (mIgnoreCase) {
                    matched = std::search(
                                  text.begin(),
                                  text.end(),
                                  item.pattern.begin(),
                                  item.pattern.end(),
                                  [](char left, char right) { return foldAscii(left) == foldAscii(right); }
                              )
                           != text.end();
                } else {
                    matched = text.find(item.pattern) != std::string_view::npos;
                }
                if (matched) {
                    break;
                }
            }
            return mExclude ? matched : !matched;
        } catch (...) {
            return false;
        }
    }

} // namespace mcdk
