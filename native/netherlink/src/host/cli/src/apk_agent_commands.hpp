#pragma once

#include "netherlink/cli/spec.hpp"

namespace nl::cli {

// `nlk apk-agent`：管理本机 Win64 ARM64->x64 APK 动态转译器守护进程并接入本地 MCDevBench 设备中心。
[[nodiscard]] CommandHandler apkAgentCommandHandler();
[[nodiscard]] HumanFormatter apkAgentHumanFormatter();

} // namespace nl::cli
