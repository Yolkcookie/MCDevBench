#pragma once

#include "netherlink/cli/spec.hpp"

namespace nl::cli {

// `nlk pc-agent`：把当前 Windows PC 作为远程测试节点配对并接入另一台主开发机的 MCDevBench。
[[nodiscard]] CommandHandler pcAgentCommandHandler();
[[nodiscard]] HumanFormatter pcAgentHumanFormatter();

} // namespace nl::cli
