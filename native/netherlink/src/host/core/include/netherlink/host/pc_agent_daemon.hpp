#pragma once

#include "netherlink/common/error.hpp"
#include "netherlink/host/daemon.hpp"

#include <nlohmann/json.hpp>

#include <chrono>
#include <filesystem>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

namespace nl::host {

struct ParsedPcPairTarget {
    std::vector<std::string> endpoints; // nl+tcp://host:port
    std::string              token;     // 6 位配对码或 URI 中的 ot 一次性令牌
};

// 解析远程 PC 配对目标：支持粘贴 `mcdevbench://pair?...` URI，或填写 `host[:port]` + 6 位配对码。
[[nodiscard]] Result<ParsedPcPairTarget> parsePcAgentPairTarget(
    std::string_view hostOrUri,
    std::string_view explicitCode = {}
);

// 默认状态目录：环境变量 NLK_PC_AGENT_HOME 优先，Windows 默认 %LOCALAPPDATA%\MCDevBench\RemotePcAgent。
[[nodiscard]] std::filesystem::path defaultPcAgentHome(
    const std::function<std::optional<std::string>(std::string_view)>& env
);

struct PcAgentDaemonOptions {
    std::filesystem::path home;
    std::uint16_t         controlPort = 0; // 127.0.0.1 上的本地控制端口，0 由系统分配
    std::string           version;
    std::filesystem::path mcdkExecutable;  // 留空时自动在同目录查找 mcdk.exe
    std::filesystem::path mcdkApiLibrary;  // 留空时自动在同目录查找 mcdk-api.dll
    std::chrono::milliseconds idleExit{std::chrono::hours(24)};
};

class PcAgentDaemon {
public:
    static std::unique_ptr<PcAgentDaemon> create(PcAgentDaemonOptions options);
    virtual ~PcAgentDaemon() = default;

    // 启动本地控制端口并写入 <home>/daemon.json；若 <home>/config.json 已有配对凭据则自动开始回连主开发机。
    virtual Result<void> start() = 0;
    // 阻塞运行事件循环直到收到停止命令。
    virtual void run() = 0;
    // 线程安全请求停止。
    virtual void stopAsync() = 0;

    [[nodiscard]] virtual DaemonInfo info() const = 0;
};

} // namespace nl::host
