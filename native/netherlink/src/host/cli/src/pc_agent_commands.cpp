#include "pc_agent_commands.hpp"

#include "number.hpp"

#include "netherlink/host/control.hpp"
#include "netherlink/host/daemon.hpp"
#include "netherlink/host/pc_agent_daemon.hpp"

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <thread>

#ifdef _WIN32
#include <windows.h>
#else
#include "netherlink/host/posix_process.hpp"
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
#endif

namespace nl::cli {

namespace {

using json = nlohmann::json;
using namespace std::chrono_literals;
namespace fs = std::filesystem;

constexpr auto kProbeTimeout = 2s;
constexpr auto kStartTimeout = 10s;

std::optional<std::string> env(const Context& context, const std::string_view name) {
    return context.environment != nullptr && context.environment->get ? context.environment->get(name) : std::nullopt;
}

fs::path pcAgentHomeFor(const Context& context) {
    return host::defaultPcAgentHome([&context](std::string_view name) { return env(context, name); });
}

std::string pathToUtf8(const fs::path& p) {
    const auto u8 = p.u8string();
    return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
}

#ifdef _WIN32
bool processExited(const int pid) {
    if (pid <= 0) {
        return false;
    }
    const HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
    if (process == nullptr) {
        return GetLastError() == ERROR_INVALID_PARAMETER;
    }
    const bool exited = WaitForSingleObject(process, 0) == WAIT_OBJECT_0;
    CloseHandle(process);
    return exited;
}

bool processInAnyJob(const HANDLE process, const bool fallback) {
    BOOL inJob = FALSE;
    if (!IsProcessInJob(process, nullptr, &inJob)) {
        return fallback;
    }
    return inJob != FALSE;
}
#endif

fs::path executablePath() {
#ifdef _WIN32
    std::wstring exe(MAX_PATH, L'\0');
    for (;;) {
        const DWORD length = GetModuleFileNameW(nullptr, exe.data(), static_cast<DWORD>(exe.size()));
        if (length == 0) return {};
        if (length < exe.size()) {
            exe.resize(length);
            return exe;
        }
        exe.resize(exe.size() * 2);
    }
#elif defined(__APPLE__)
    std::uint32_t size = 1024;
    std::string   exe(size, '\0');
    if (_NSGetExecutablePath(exe.data(), &size) != 0) {
        exe.resize(size);
        if (_NSGetExecutablePath(exe.data(), &size) != 0) return {};
    }
    std::error_code error;
    return fs::canonical(exe.c_str(), error);
#else
    std::error_code error;
    return fs::read_symlink("/proc/self/exe", error);
#endif
}

bool runningAsNlk(const fs::path& executable) {
#ifdef _WIN32
    return _wcsicmp(executable.stem().c_str(), L"nlk") == 0;
#else
    return executable.filename() == "nlk";
#endif
}

struct PcAgentConnection {
    fs::path         home;
    host::DaemonInfo info;
    bool             ephemeral = false;
};

bool pcAgentAlive(const fs::path& home, host::DaemonInfo& info) {
    const auto current = host::readDaemonInfo(home);
    if (!current) {
        return false;
    }
#ifdef _WIN32
    if (processExited(current->pid)) {
        return false;
    }
#endif
    const auto response = host::controlCall(current->port, current->token, "agent.status", json::object(), kProbeTimeout);
    if (!response.ok) {
        return false;
    }
    info = *current;
    return true;
}

struct SpawnedPcAgent {
    int  pid       = 0;
    bool ephemeral = false;
};

Result<SpawnedPcAgent> spawnPcAgentDaemon(const fs::path& executable) {
#ifdef _WIN32
    const auto&  exe     = executable.native();
    std::wstring command = L"\"" + exe + L"\" pc-agent run";
    STARTUPINFOW startup{};
    startup.cb = sizeof startup;
    PROCESS_INFORMATION process{};
    DWORD flags =
        DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT | CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW;
    BOOL created         = CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, flags, nullptr, nullptr, &startup, &process);
    bool breakawayDenied = false;
    if (!created && GetLastError() == ERROR_ACCESS_DENIED) {
        breakawayDenied = true;
        flags &= ~static_cast<DWORD>(CREATE_BREAKAWAY_FROM_JOB);
        created = CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, flags, nullptr, nullptr, &startup, &process);
    }
    if (!created) {
        return makeError(
            ErrorCode::daemon_unavailable,
            "Cannot start the nlk pc-agent daemon (error " + std::to_string(GetLastError()) + ")"
        );
    }
    const bool ephemeral = processInAnyJob(process.hProcess, breakawayDenied);
    const int  pid       = static_cast<int>(process.dwProcessId);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return SpawnedPcAgent{pid, ephemeral};
#else
    (void)executable;
    return makeError(ErrorCode::not_implemented, "Background pc-agent autostart is only supported on Windows");
#endif
}

Result<PcAgentConnection> ensurePcAgent(const Context& context, const bool autostart) {
    PcAgentConnection conn;
    conn.home = pcAgentHomeFor(context);
    if (pcAgentAlive(conn.home, conn.info)) {
        if (conn.info.version == NETHERLINK_VERSION || !autostart) {
            return conn;
        }
        (void)host::controlCall(conn.info.port, conn.info.token, "agent.stop", json::object(), kProbeTimeout);
        for (int i = 0; i < 50 && host::readDaemonInfo(conn.home); ++i) {
            std::this_thread::sleep_for(100ms);
        }
    }
    const auto exe = executablePath();
    if (!autostart || !runningAsNlk(exe)) {
        return makeError(ErrorCode::daemon_unavailable, "The nlk pc-agent daemon is not running", "Run `nlk pc-agent start`");
    }
    auto spawned = spawnPcAgentDaemon(exe);
    if (!spawned) {
        return std::move(spawned).error();
    }
    const auto deadline = std::chrono::steady_clock::now() + kStartTimeout;
    while (std::chrono::steady_clock::now() < deadline) {
        std::this_thread::sleep_for(100ms);
        if (pcAgentAlive(conn.home, conn.info)) {
            conn.ephemeral =
                spawned.value().ephemeral && (spawned.value().pid <= 0 || conn.info.pid == spawned.value().pid);
            return conn;
        }
#ifdef _WIN32
        if (spawned.value().pid > 0 && processExited(spawned.value().pid)) {
            if (pcAgentAlive(conn.home, conn.info)) {
                conn.ephemeral = false;
                return conn;
            }
            break;
        }
#endif
    }
    return makeError(
        ErrorCode::daemon_unavailable,
        "The nlk pc-agent daemon did not start",
        "Check daemon.log in " + pathToUtf8(conn.home)
    );
}

void stopEphemeralPcAgent(const PcAgentConnection& conn) {
    if (!conn.ephemeral) {
        return;
    }
    (void)host::controlCall(conn.info.port, conn.info.token, "agent.stop", json::object(), 3s);
#ifdef _WIN32
    if (conn.info.pid > 0) {
        const auto deadline = std::chrono::steady_clock::now() + 2s;
        while (std::chrono::steady_clock::now() < deadline && !processExited(conn.info.pid)) {
            std::this_thread::sleep_for(25ms);
        }
    }
#endif
}

// 守护进程未运行时，从磁盘 config.json 构造静态离线状态快照
json readOfflinePcAgentStatus(const fs::path& home) {
    json cfg = json::object();
    {
        std::ifstream in(home / "config.json", std::ios::binary);
        if (in) {
            cfg = json::parse(in, nullptr, false);
            if (!cfg.is_object()) {
                cfg = json::object();
            }
        }
    }
    const json        eps   = cfg.contains("endpoints") && cfg["endpoints"].is_array() ? cfg["endpoints"] : json::array();
    const std::string token = cfg.value("token", "");
    const bool        configured = !eps.empty() && !token.empty();
    return json{
        {"running", false},
        {"version", NETHERLINK_VERSION},
        {"home", pathToUtf8(home)},
        {"device_id", cfg.value("device_id", "")},
        {"device_name", cfg.value("device_name", "")},
        {"configured", configured},
        {"endpoints", eps},
        {"paired_pc", cfg.value("paired_pc", json(nullptr))},
        {"link", {{"state", "stopped"}}},
        {"game", {{"phase", "none"}}},
    };
}

int runPcAgentForeground(const Context& context, std::ostream& out, std::ostream& err) {
#ifndef _WIN32
    umask(0077);
#endif
    host::PcAgentDaemonOptions opts;
    opts.home    = pcAgentHomeFor(context);
    opts.version = NETHERLINK_VERSION;

    host::DaemonInfo existing;
    if (pcAgentAlive(opts.home, existing)) {
        out << json{{"ok", true}, {"running", true}, {"pid", existing.pid}, {"note", "pc-agent is already running"}}.dump() << '\n';
        return 0;
    }

    auto daemon = host::PcAgentDaemon::create(std::move(opts));
    if (auto started = daemon->start(); !started) {
        const auto& error = started.error();
        err << "nlk pc-agent: " << error.message << (error.hint.empty() ? "" : " (" + error.hint + ")") << '\n';
        return 3;
    }
    if (context.json) {
        out << json{{"ok", true}, {"event", "started"}, {"pid", daemon->info().pid}, {"port", daemon->info().port}}.dump() << '\n';
        out.flush();
    }
    daemon->run();
    return 0;
}

CommandOutcome failedResponse(const host::ControlResponse& response) {
    CommandOutcome outcome;
    outcome.failure           = response.failure.error;
    outcome.details.then      = response.failure.then;
    outcome.details.userSteps = response.failure.userSteps;
    outcome.details.data      = response.failure.data;
    return outcome;
}

Result<int> parseTimeoutMs(const ParsedArgs& args, const int defaultSeconds) {
    const auto text = args.value("timeout");
    if (!text) {
        return defaultSeconds * 1000;
    }
    double seconds = 0;
    if (!parseNumber(*text, seconds) || seconds <= 1 || seconds > 300) {
        return makeError(ErrorCode::invalid_argument, "--timeout must be between 1 and 300 seconds");
    }
    return static_cast<int>(seconds * 1000.0);
}

} // namespace

CommandHandler pcAgentCommandHandler() {
    return [](const ParsedArgs& args, Context& context) -> Result<CommandOutcome> {
        const std::string action = args.positionals.empty() ? std::string("status") : args.positionals.front();
        CommandOutcome    outcome;

        if (action == "run") {
            outcome.exitCode = runPcAgentForeground(context, std::cout, std::cerr);
            outcome.data     = {{"stopped", true}};
            return outcome;
        }

        if (action == "status") {
            auto conn = ensurePcAgent(context, false);
            if (!conn) {
                outcome.data = readOfflinePcAgentStatus(pcAgentHomeFor(context));
                return outcome;
            }
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.status", json::object(), 5s);
            if (!resp.ok) {
                return failedResponse(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "start") {
            auto conn = ensurePcAgent(context, true);
            if (!conn) {
                return std::move(conn).error();
            }
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.status", json::object(), 5s);
            if (!resp.ok) {
                stopEphemeralPcAgent(conn.value());
                return failedResponse(resp);
            }
            outcome.data              = resp.result;
            outcome.data["ephemeral"] = conn.value().ephemeral;
            return outcome;
        }

        if (action == "stop") {
            auto conn = ensurePcAgent(context, false);
            if (!conn) {
                // 进程已退出但残留僵死 daemon.json 时顺带清理，防止外部轮询持续误判旧进程仍在运行
                const fs::path home = pcAgentHomeFor(context);
                std::error_code ec;
                fs::remove(home / "daemon.json", ec);
                outcome.data            = readOfflinePcAgentStatus(home);
                outcome.data["stopped"] = true;
                return outcome;
            }
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.stop", json::object(), 5s);
            if (!resp.ok) {
                return failedResponse(resp);
            }
            outcome.data            = readOfflinePcAgentStatus(conn.value().home);
            outcome.data["running"] = false;
            outcome.data["stopped"] = true;
            return outcome;
        }

        if (action == "reconnect") {
            auto conn = ensurePcAgent(context, true);
            if (!conn) {
                return std::move(conn).error();
            }
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.reconnect", json::object(), 5s);
            if (!resp.ok) {
                stopEphemeralPcAgent(conn.value());
                return failedResponse(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "disconnect") {
            auto conn = ensurePcAgent(context, false);
            if (conn) {
                const auto resp =
                    host::controlCall(conn.value().info.port, conn.value().info.token, "agent.disconnect", json::object(), 12s);
                (void)host::controlCall(conn.value().info.port, conn.value().info.token, "agent.stop", json::object(), 3s);
                if (!resp.ok) {
                    return failedResponse(resp);
                }
                outcome.data                 = resp.result;
                outcome.data["running"]      = false;
                outcome.data["disconnected"] = true;
                return outcome;
            }
            // 未运行时直接擦除磁盘上的配对凭据
            const fs::path home    = pcAgentHomeFor(context);
            const fs::path cfgPath = home / "config.json";
            std::error_code ec;
            if (fs::exists(cfgPath, ec)) {
                json cfg = json::object();
                {
                    std::ifstream in(cfgPath, std::ios::binary);
                    if (in) {
                        cfg = json::parse(in, nullptr, false);
                    }
                }
                if (cfg.is_object()) {
                    cfg["endpoints"] = json::array();
                    cfg["token"]     = "";
                    cfg["paired_pc"] = nullptr;
                    std::ofstream out(cfgPath, std::ios::binary | std::ios::trunc);
                    if (out) {
                        out << cfg.dump(2) << '\n';
                    }
                }
            }
            outcome.data                 = readOfflinePcAgentStatus(home);
            outcome.data["disconnected"] = true;
            return outcome;
        }

        if (action == "pair") {
            const std::string hostArg = args.value("host").value_or("");
            const std::string codeArg = args.value("code").value_or("");
            const std::string nameArg = args.value("name").value_or("");
            auto              waitMs  = parseTimeoutMs(args, 20);
            if (!waitMs) {
                return waitMs.error();
            }
            // 先校验参数格式，避免无效输入时白拉起后台进程
            if (auto check = host::parsePcAgentPairTarget(hostArg, codeArg); !check) {
                return std::move(check).error();
            }

            auto conn = ensurePcAgent(context, true);
            if (!conn) {
                return std::move(conn).error();
            }
            const json params{
                {"target", hostArg},
                {"code", codeArg},
                {"device_name", nameArg},
                {"wait_ms", waitMs.value()},
            };
            const auto resp = host::controlCall(
                conn.value().info.port,
                conn.value().info.token,
                "agent.connect",
                params,
                std::chrono::milliseconds(waitMs.value() + 5000)
            );
            if (!resp.ok) {
                stopEphemeralPcAgent(conn.value());
                return failedResponse(resp);
            }
            outcome.data              = resp.result;
            outcome.data["ephemeral"] = conn.value().ephemeral;
            return outcome;
        }

        return makeError(ErrorCode::invalid_argument, "Unknown pc-agent action '" + action + "'");
    };
}

HumanFormatter pcAgentHumanFormatter() {
    return [](const json& data, std::ostream& out) {
        const bool        running    = data.value("running", false);
        const bool        configured = data.value("configured", false);
        const std::string devName    = data.value("device_name", "(unnamed PC)");
        const json        link       = data.value("link", json::object());
        const std::string linkState  = link.is_object() ? link.value("state", "idle") : "idle";

        out << "Remote PC Node: " << devName << " (" << (running ? "daemon running" : "daemon stopped") << ")\n";
        out << "  Link state : " << linkState;
        if (link.is_object() && link.contains("endpoint") && link["endpoint"].is_string()) {
            out << " @ " << link["endpoint"].get<std::string>();
        }
        if (link.is_object() && link.contains("rtt_ms") && link["rtt_ms"].is_number_integer()) {
            out << " (" << link["rtt_ms"].get<int>() << " ms)";
        }
        out << '\n';
        if (configured && data.contains("paired_pc") && data["paired_pc"].is_object()) {
            out << "  Master PC  : " << data["paired_pc"].value("name", "") << '\n';
        }
        const json game = data.value("game", json::object());
        if (game.is_object()) {
            out << "  Game phase : " << game.value("phase", "none");
            if (game.contains("world_name") && game["world_name"].is_string()) {
                out << " (" << game["world_name"].get<std::string>() << ")";
            }
            out << '\n';
        }
    };
}

} // namespace nl::cli
