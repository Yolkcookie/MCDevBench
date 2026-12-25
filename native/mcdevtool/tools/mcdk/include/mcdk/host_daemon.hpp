#pragma once

#include <filesystem>
#include <string>
#include <vector>

namespace mcdk {

    struct HostDaemonOptions {
        std::string                        host               = "127.0.0.1";
        int                                port               = 19134;
        std::string                        authToken;
        std::vector<std::filesystem::path> allowedRoots;
        int                                defaultIdleTimeout = 1800;
    };

    // 启动受 Bearer Token 与工作区白名单保护的远端静默会话守护服务（阻塞运行至进程终止）。
    int runHostDaemon(const HostDaemonOptions& options);

    // 校验目标 project 路径是否严格位于白名单根目录（或其子目录）之内。
    [[nodiscard]] bool isProjectWithinAllowedRoots(
        const std::filesystem::path&              projectPath,
        const std::vector<std::filesystem::path>& allowedRoots
    );

} // namespace mcdk
