#include "apk_agent_commands.hpp"

#include "number.hpp"

#include "netherlink/host/apk_agent_daemon.hpp"
#include "netherlink/host/control.hpp"
#include "netherlink/host/daemon.hpp"
#include "netherlink/host/pc_agent_daemon.hpp"

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <thread>

#ifdef _WIN32
#include <windows.h>
#else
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

std::optional<std::string> envValue(const Context& context, const std::string_view name) {
    return context.environment != nullptr && context.environment->get ? context.environment->get(name) : std::nullopt;
}

fs::path apkAgentHomeFor(const Context& context) {
    return host::defaultApkAgentHome([&context](std::string_view name) { return envValue(context, name); });
}

std::string pathToUtf8Str(const fs::path& p) {
    const auto u8 = p.u8string();
    return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
}

#ifdef _WIN32
bool hasProcessExited(const int pid) {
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

bool isProcessInAnyJob(const HANDLE process, const bool fallback) {
    BOOL inJob = FALSE;
    if (!IsProcessInJob(process, nullptr, &inJob)) {
        return fallback;
    }
    return inJob != FALSE;
}
#endif

fs::path currentExecutablePath() {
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

bool isRunningAsNlk(const fs::path& executable) {
#ifdef _WIN32
    return _wcsicmp(executable.stem().c_str(), L"nlk") == 0;
#else
    return executable.filename() == "nlk";
#endif
}

struct ApkAgentConnection {
    fs::path         home;
    host::DaemonInfo info;
    bool             ephemeral = false;
};

bool isApkAgentAlive(const fs::path& home, host::DaemonInfo& info) {
    const auto current = host::readDaemonInfo(home);
    if (!current) {
        return false;
    }
#ifdef _WIN32
    if (hasProcessExited(current->pid)) {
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

struct SpawnedApkAgent {
    int  pid       = 0;
    bool ephemeral = false;
};

Result<SpawnedApkAgent> spawnApkAgentDaemon(const fs::path& executable) {
#ifdef _WIN32
    const auto&  exe     = executable.native();
    std::wstring command = L"\"" + exe + L"\" apk-agent run";
    STARTUPINFOW startup{};
    startup.cb = sizeof startup;
    PROCESS_INFORMATION process{};
    DWORD flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT
                | CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW;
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
            "Cannot start the nlk apk-agent daemon (error " + std::to_string(GetLastError()) + ")"
        );
    }
    const bool ephemeral = isProcessInAnyJob(process.hProcess, breakawayDenied);
    const int  pid       = static_cast<int>(process.dwProcessId);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return SpawnedApkAgent{pid, ephemeral};
#else
    (void)executable;
    return makeError(ErrorCode::not_implemented, "Background apk-agent autostart is only supported on Windows");
#endif
}

Result<ApkAgentConnection> ensureApkAgent(const Context& context, const bool autostart) {
    ApkAgentConnection conn;
    conn.home = apkAgentHomeFor(context);
    if (isApkAgentAlive(conn.home, conn.info)) {
        if (conn.info.version == NETHERLINK_VERSION || !autostart) {
            return conn;
        }
        const int oldPid = conn.info.pid;
        (void)host::controlCall(conn.info.port, conn.info.token, "agent.stop", json::object(), kProbeTimeout);
        for (int i = 0; i < 60; ++i) {
            const bool infoGone = !host::readDaemonInfo(conn.home).has_value();
#ifdef _WIN32
            const bool procGone = oldPid <= 0 || hasProcessExited(oldPid);
#else
            const bool procGone = true;
#endif
            if (infoGone && procGone) {
                break;
            }
            std::this_thread::sleep_for(100ms);
        }
    }
    const auto exe = currentExecutablePath();
    if (!autostart || !isRunningAsNlk(exe)) {
        return makeError(ErrorCode::daemon_unavailable, "The nlk apk-agent daemon is not running", "Run `nlk apk-agent start`");
    }
    auto spawned = spawnApkAgentDaemon(exe);
    if (!spawned) {
        return std::move(spawned).error();
    }
    const auto deadline   = std::chrono::steady_clock::now() + kStartTimeout;
    int        exitedSeen = 0;
    while (std::chrono::steady_clock::now() < deadline) {
        std::this_thread::sleep_for(100ms);
        if (isApkAgentAlive(conn.home, conn.info)) {
            conn.ephemeral =
                spawned.value().ephemeral && (spawned.value().pid <= 0 || conn.info.pid == spawned.value().pid);
            return conn;
        }
#ifdef _WIN32
        if (spawned.value().pid > 0 && hasProcessExited(spawned.value().pid)) {
            // 若因并行启动的兄弟实例抢先持有了单实例互斥锁而立即退出，继续宽限等待胜出实例写出 daemon.json
            if (isApkAgentAlive(conn.home, conn.info)) {
                conn.ephemeral = false;
                return conn;
            }
            if (++exitedSeen >= 25) {
                break;
            }
        }
#endif
    }
    return makeError(
        ErrorCode::daemon_unavailable,
        "The nlk apk-agent daemon did not start",
        "Check agent.log in " + pathToUtf8Str(conn.home)
    );
}

json readOfflineApkAgentStatus(const fs::path& home) {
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
    const json        eps        = cfg.contains("endpoints") && cfg["endpoints"].is_array() ? cfg["endpoints"] : json::array();
    const std::string token      = cfg.value("token", "");
    const bool        configured = !eps.empty() && !token.empty();
    const std::string rtDir      = cfg.value("runtime_dir", "");
    const std::string rawJit = cfg.value("jit_mode", "nemc");
    const std::string jitVal = (rawJit == "multi" || rawJit == "dual")
                                 ? "multi"
                                 : (rawJit == "single" ? "single" : "nemc");
    return json{
        {"running", false},
        {"version", NETHERLINK_VERSION},
        {"home", pathToUtf8Str(home)},
        {"device_id", cfg.value("device_id", "")},
        {"device_name", cfg.value("device_name", "APK 动态转译器")},
        {"configured", configured},
        {"apk_path", cfg.value("apk_path", "")},
        {"angle_dir", cfg.value("angle_dir", "")},
        {"runtime_dir", rtDir.empty() ? pathToUtf8Str(home / "runtime") : rtDir},
        {"jit_mode", jitVal},
        {"window_visible", cfg.value("window_visible", false)},
        {"endpoints", eps},
        {"paired_pc", cfg.value("paired_pc", json(nullptr))},
        {"link", {{"state", "stopped"}}},
        {"game", {{"phase", "none"}}},
    };
}

int runApkAgentForeground(const Context& context, std::ostream& out, std::ostream& err) {
#ifndef _WIN32
    umask(0077);
#endif
    host::ApkAgentDaemonOptions opts;
    opts.home    = apkAgentHomeFor(context);
    opts.version = NETHERLINK_VERSION;

    host::DaemonInfo existing;
    if (isApkAgentAlive(opts.home, existing)) {
        out << json{{"ok", true}, {"running", true}, {"pid", existing.pid}, {"note", "apk-agent is already running"}}.dump() << '\n';
        return 0;
    }

    auto daemon = host::ApkAgentDaemon::create(std::move(opts));
    if (auto started = daemon->start(); !started) {
        const auto& error = started.error();
        err << "nlk apk-agent: " << error.message << (error.hint.empty() ? "" : " (" + error.hint + ")") << '\n';
        return 3;
    }
    if (context.json) {
        out << json{{"ok", true}, {"event", "started"}, {"pid", daemon->info().pid}, {"port", daemon->info().port}}.dump() << '\n';
        out.flush();
    }
    daemon->run();
    return 0;
}

CommandOutcome failedControlOutcome(const host::ControlResponse& response) {
    CommandOutcome outcome;
    outcome.failure           = response.failure.error;
    outcome.details.then      = response.failure.then;
    outcome.details.userSteps = response.failure.userSteps;
    outcome.details.data      = response.failure.data;
    return outcome;
}

json collectConfigParams(const ParsedArgs& args) {
    json params = json::object();
    if (auto v = args.value("apk")) params["apk_path"] = *v;
    if (auto v = args.value("angle")) params["angle_dir"] = *v;
    if (auto v = args.value("runtime-dir")) params["runtime_dir"] = *v;
    if (auto v = args.value("jit")) params["jit_mode"] = *v;
    if (auto v = args.value("name")) params["device_name"] = *v;
    if (args.has("show-window")) params["window_visible"] = true;
    else if (args.has("hide-window")) params["window_visible"] = false;
    return params;
}

} // namespace

CommandHandler apkAgentCommandHandler() {
    return [](const ParsedArgs& args, Context& context) -> Result<CommandOutcome> {
        const std::string action = args.positionals.empty() ? std::string("status") : args.positionals.front();
        CommandOutcome    outcome;

        if (action == "run") {
            outcome.exitCode = runApkAgentForeground(context, std::cout, std::cerr);
            outcome.data     = {{"stopped", true}};
            return outcome;
        }

        if (action == "status") {
            auto conn = ensureApkAgent(context, false);
            if (!conn) {
                outcome.data = readOfflineApkAgentStatus(apkAgentHomeFor(context));
                return outcome;
            }
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.status", json::object(), 5s);
            if (!resp.ok) {
                return failedControlOutcome(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "start") {
            auto conn = ensureApkAgent(context, true);
            if (!conn) {
                return std::move(conn).error();
            }
            const json cfgParams = collectConfigParams(args);
            const auto resp      = host::controlCall(
                conn.value().info.port,
                conn.value().info.token,
                cfgParams.empty() ? "agent.status" : "agent.configure",
                cfgParams,
                5s
            );
            if (!resp.ok) {
                return failedControlOutcome(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "configure") {
            auto conn = ensureApkAgent(context, true);
            if (!conn) {
                return std::move(conn).error();
            }
            const auto resp = host::controlCall(
                conn.value().info.port,
                conn.value().info.token,
                "agent.configure",
                collectConfigParams(args),
                5s
            );
            if (!resp.ok) {
                return failedControlOutcome(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "pair") {
            const std::string hostArg = args.value("host").value_or("127.0.0.1:47120");
            const std::string codeArg = args.value("code").value_or("");
            if (auto check = host::parsePcAgentPairTarget(hostArg, codeArg); !check) {
                return std::move(check).error();
            }
            auto conn = ensureApkAgent(context, true);
            if (!conn) {
                return std::move(conn).error();
            }
            json params        = collectConfigParams(args);
            params["target"]   = hostArg;
            params["code"]     = codeArg;
            params["wait_ms"]  = 12000;
            const auto resp    = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.connect", params, 16s);
            if (!resp.ok) {
                return failedControlOutcome(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "reconnect") {
            auto conn = ensureApkAgent(context, true);
            if (!conn) {
                return std::move(conn).error();
            }
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.reconnect", json::object(), 5s);
            if (!resp.ok) {
                return failedControlOutcome(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "window") {
            auto conn = ensureApkAgent(context, false);
            if (!conn) {
                return std::move(conn).error();
            }
            json params = json::object();
            if (args.has("show-window")) params["visible"] = true;
            else if (args.has("hide-window")) params["visible"] = false;
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.window", params, 5s);
            if (!resp.ok) {
                return failedControlOutcome(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "stop-game") {
            auto conn = ensureApkAgent(context, false);
            if (!conn) {
                outcome.data = readOfflineApkAgentStatus(apkAgentHomeFor(context));
                return outcome;
            }
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.stop_game", json::object(), 10s);
            if (!resp.ok) {
                return failedControlOutcome(resp);
            }
            outcome.data = resp.result;
            return outcome;
        }

        if (action == "clear-cache") {
            auto conn = ensureApkAgent(context, false);
            if (conn) {
                const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.clear_cache", json::object(), 10s);
                if (!resp.ok) {
                    return failedControlOutcome(resp);
                }
                outcome.data = resp.result;
                return outcome;
            }
            const fs::path    home         = apkAgentHomeFor(context);
            const json        offline      = readOfflineApkAgentStatus(home);
            const fs::path    cacheDir     = fs::path(offline.value("runtime_dir", "")) / "jit-cache";
            std::error_code   ec;
            std::uintmax_t    removedCount = 0;
            if (fs::exists(cacheDir, ec)) {
                removedCount = fs::remove_all(cacheDir, ec);
            }
            fs::create_directories(cacheDir, ec);
            outcome.data                    = offline;
            outcome.data["cleared_entries"] = static_cast<std::uint64_t>(removedCount);
            return outcome;
        }

        if (action == "stop") {
            auto conn = ensureApkAgent(context, false);
            if (!conn) {
                outcome.data            = readOfflineApkAgentStatus(apkAgentHomeFor(context));
                outcome.data["stopped"] = true;
                return outcome;
            }
            const auto resp = host::controlCall(conn.value().info.port, conn.value().info.token, "agent.stop", json::object(), 8s);
            if (!resp.ok) {
                return failedControlOutcome(resp);
            }
            outcome.data            = readOfflineApkAgentStatus(conn.value().home);
            outcome.data["running"] = false;
            outcome.data["stopped"] = true;
            return outcome;
        }

        if (action == "disconnect") {
            auto conn = ensureApkAgent(context, false);
            if (conn) {
                const auto resp =
                    host::controlCall(conn.value().info.port, conn.value().info.token, "agent.disconnect", json::object(), 12s);
                (void)host::controlCall(conn.value().info.port, conn.value().info.token, "agent.stop", json::object(), 3s);
                if (!resp.ok) {
                    return failedControlOutcome(resp);
                }
                outcome.data                 = resp.result;
                outcome.data["running"]      = false;
                outcome.data["disconnected"] = true;
                return outcome;
            }
            const fs::path  home    = apkAgentHomeFor(context);
            const fs::path  cfgPath = home / "config.json";
            std::error_code ec;
            if (fs::exists(cfgPath, ec)) {
                json cfg = json::object();
                {
                    std::ifstream in(cfgPath, std::ios::binary);
                    if (in) cfg = json::parse(in, nullptr, false);
                }
                if (cfg.is_object()) {
                    cfg["endpoints"] = json::array();
                    cfg["token"]     = "";
                    cfg["paired_pc"] = nullptr;
                    std::ofstream out(cfgPath, std::ios::binary | std::ios::trunc);
                    if (out) out << cfg.dump(2) << '\n';
                }
            }
            outcome.data                 = readOfflineApkAgentStatus(home);
            outcome.data["disconnected"] = true;
            return outcome;
        }

        return makeError(ErrorCode::invalid_argument, "Unknown apk-agent action '" + action + "'");
    };
}

HumanFormatter apkAgentHumanFormatter() {
    return [](const json& data, std::ostream& out) {
        const bool        running   = data.value("running", false);
        const std::string devName   = data.value("device_name", "APK Translator");
        const json        link      = data.value("link", json::object());
        const std::string linkState = link.is_object() ? link.value("state", "idle") : "idle";
        out << "APK Translator: " << devName << " (" << (running ? "daemon running" : "daemon stopped") << ")\n";
        out << "  APK path   : " << data.value("apk_path", "(unconfigured)") << '\n';
        out << "  JIT mode   : " << data.value("jit_mode", "nemc") << '\n';
        out << "  Link state : " << linkState << '\n';
        const json game = data.value("game", json::object());
        if (game.is_object()) {
            out << "  Game phase : " << game.value("phase", "none") << '\n';
        }
    };
}

} // namespace nl::cli
