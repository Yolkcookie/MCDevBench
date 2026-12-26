#pragma once

#include "graphics.hpp"
#include "runtime.hpp"

#include <filesystem>
#include <string>

namespace apk {

struct ServeOptions {
    std::filesystem::path agentHome;
    std::filesystem::path dataRoot;
    std::string           worldId = "mcdev_default";
    bool                  startParked = false;
};

// 运行 APK 动态转译守护会话：暴露 127.0.0.1 本地 JSON 控制端口并驱动世界加载、热重载、代码执行与日志采集
int runServeSession(Host& host, Graphics& graphics, const ServeOptions& options);

} // namespace apk
