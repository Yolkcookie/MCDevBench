#pragma once

#include <regex>
#include <string>
#include <string_view>
#include <vector>

namespace mcdk {

    struct LogFilterRule {
        bool        isRegex = false;
        std::string pattern;
    };

    struct LogFilterConfig {
        bool                       enabled    = true;
        std::string                mode       = "exclude";
        bool                       keepError  = false;
        bool                       ignoreCase = false;
        std::vector<LogFilterRule> rules      = defaultRules();

        [[nodiscard]] static std::vector<LogFilterRule> defaultRules();
    };

    class LogFilter {
    public:
        LogFilter() = default;
        explicit LogFilter(const LogFilterConfig& config);

        [[nodiscard]] bool        shouldHide(std::string_view text, bool isError) const noexcept;
        [[nodiscard]] bool        enabled() const noexcept { return mEnabled; }
        [[nodiscard]] std::size_t ruleCount() const noexcept { return mRules.size(); }

    private:
        struct CompiledRule {
            bool        isRegex = false;
            std::string pattern;
            std::regex  expression;
        };

        bool                      mEnabled    = true;
        bool                      mExclude    = true;
        bool                      mKeepError  = false;
        bool                      mIgnoreCase = false;
        std::vector<CompiledRule> mRules;
    };

} // namespace mcdk
