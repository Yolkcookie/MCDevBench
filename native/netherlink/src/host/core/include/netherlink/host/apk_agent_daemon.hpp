#pragma once

#include "netherlink/common/error.hpp"
#include "netherlink/host/daemon.hpp"

#include <chrono>
#include <filesystem>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

namespace nl::host {

// 默认状态目录：环境变量 NLK_APK_AGENT_HOME 优先，Windows 默认 %LOCALAPPDATA%\MCDevBench\ApkTranslator。
[[nodiscard]] std::filesystem::path defaultApkAgentHome(
    const std::function<std::optional<std::string>(std::string_view)>& env
);

struct ApkAgentDaemonOptions {
    std::filesystem::path     home;
    std::uint16_t             controlPort = 0; // 127.0.0.1 本地控制端口，0 由系统自动分配
    std::string               version;
    std::filesystem::path     apkHostExecutable; // 留空时自动在同目录查找 nl_apk_host.exe
    std::filesystem::path     mcdkApiLibrary;    // 留空时自动在同目录查找 mcdk-api.dll
    std::chrono::milliseconds idleExit{std::chrono::hours(24)};
};

class ApkAgentDaemon {
public:
    static std::unique_ptr<ApkAgentDaemon> create(ApkAgentDaemonOptions options);
    virtual ~ApkAgentDaemon() = default;

    // 启动本地控制端口并写入 <home>/daemon.json；若已有本地配对凭据则自动连接主 nlk daemon。
    virtual Result<void> start() = 0;
    // 阻塞运行事件循环直至收到停止请求。
    virtual void run() = 0;
    // 线程安全请求停止守护进程。
    virtual void stopAsync() = 0;

    [[nodiscard]] virtual DaemonInfo info() const = 0;
};

} // namespace nl::host
