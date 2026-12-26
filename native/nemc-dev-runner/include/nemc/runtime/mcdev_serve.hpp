// SPDX-License-Identifier: Apache-2.0
// Public L4 options and CLI parser for MCDevBench apk-agent serve control protocol mode.
#pragma once

#include "nemc/common/atomic_file.hpp"
#include "nemc/common/types.hpp"

#include <filesystem>
#include <string>
#include <string_view>
#include <vector>

namespace nemc::runtime {

struct McdevServeOptions {
    std::filesystem::path apk_path;
    std::filesystem::path angle_dir;
    std::filesystem::path data_root;
    std::filesystem::path agent_home;
    std::filesystem::path jit_cache_dir;
    std::string world_id = "mcdev_default";
    bool start_parked = false;
    bool debug_logging = false;
};

// Parses `nemc-dev-runner serve <apk> [--angle <dir>] --data-root <dir> --agent-home <dir> ...`
[[nodiscard]] inline Result<McdevServeOptions> ParseMcdevServeArgs(
    const std::vector<std::string_view>& args) {
    if (args.size() < 3 || args[1] != "serve") {
        return Result<McdevServeOptions>::Err("Expected 'serve <apk>' subcommand");
    }
    if (args[2].empty() || args[2][0] == '-') {
        return Result<McdevServeOptions>::Err("Missing APK path after 'serve'");
    }
    McdevServeOptions opts{};
    opts.apk_path = Utf8ToHostPath(args[2]);

    for (std::size_t i = 3; i < args.size(); ++i) {
        const std::string_view arg = args[i];
        auto need_val = [&]() -> Result<std::string_view> {
            if (i + 1 >= args.size()) {
                return Result<std::string_view>::Err("Missing value for " + std::string(arg));
            }
            return Result<std::string_view>::Ok(args[++i]);
        };
        if (arg == "--angle") {
            auto v = need_val(); if (!v) return Result<McdevServeOptions>::Err(v.error());
            opts.angle_dir = Utf8ToHostPath(v.value());
        } else if (arg == "--data-root") {
            auto v = need_val(); if (!v) return Result<McdevServeOptions>::Err(v.error());
            opts.data_root = Utf8ToHostPath(v.value());
        } else if (arg == "--agent-home") {
            auto v = need_val(); if (!v) return Result<McdevServeOptions>::Err(v.error());
            opts.agent_home = Utf8ToHostPath(v.value());
        } else if (arg == "--world-id") {
            auto v = need_val(); if (!v) return Result<McdevServeOptions>::Err(v.error());
            if (!v.value().empty()) opts.world_id = std::string(v.value());
        } else if (arg == "--jit-cache") {
            auto v = need_val(); if (!v) return Result<McdevServeOptions>::Err(v.error());
            opts.jit_cache_dir = Utf8ToHostPath(v.value());
        } else if (arg == "--hidden") {
            opts.start_parked = true;
        } else if (arg == "--dual-jit") {
            // Accepted for CLI compatibility with nl_apk_host serve launcher.
        } else if (arg == "--debug") {
            opts.debug_logging = true;
        } else {
            return Result<McdevServeOptions>::Err("Unknown serve flag: " + std::string(arg));
        }
    }
    if (opts.data_root.empty()) {
        return Result<McdevServeOptions>::Err("Missing required --data-root for serve mode");
    }
    return Result<McdevServeOptions>::Ok(std::move(opts));
}

} // namespace nemc::runtime
