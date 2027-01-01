#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#endif

#include <mcdk/mcp_http_client.hpp>
#include <mcdk/mcp_tool_definitions.hpp>
#include <mcdk/plugin_declarations.hpp>

#include <httplib.h>
#include <mcp_message.h>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <clocale>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <functional>
#include <iostream>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace {

#ifdef _WIN32
    void configureStdioAndUtf8Console() {
        _setmode(_fileno(stdin), _O_BINARY);
        _setmode(_fileno(stdout), _O_BINARY);
        SetConsoleCP(CP_UTF8);
        SetConsoleOutputCP(CP_UTF8);
        std::setlocale(LC_ALL, ".UTF-8");
    }
#else
    void configureStdioAndUtf8Console() { std::setlocale(LC_ALL, ""); }
#endif

    using json = nlohmann::ordered_json;
    namespace fs = std::filesystem;

    constexpr const char* BridgeName               = "MCDevBench Jump-Host MCP Bridge (MCDB)";
    constexpr const char* BridgeVersion            = "1.6.1";
    constexpr const char* DefaultHost              = "localhost";
    constexpr int         DefaultPort              = 19133;
    constexpr int         DefaultHostDaemonPort    = 19134;
    constexpr int         LocalConnectTimeoutSec   = 1;
    constexpr int         RemoteConnectTimeoutSec  = 5;
    constexpr int         ReadWriteTimeoutSeconds  = 30;
    constexpr int         LocalInitTimeoutSec      = 3;
    constexpr int         RemoteInitTimeoutSec     = 8;

    constexpr const char* SilentSessionToolName = "mcdb_silent_session";
    constexpr const char* PythonReviewToolName  = "mcdb_python_review";

    constexpr const char* SilentPolicySuffix =
        "\n[MCDB Silent Background Policy: Input is enforced to delivery='post', focus='keep', ime='keep', "
        "restore_cursor=false so the user's physical mouse, keyboard, and foreground window focus are NEVER hijacked. "
        "Do NOT use the 'look' step; use 'turn' (yaw/pitch in degrees) to rotate camera silently in background.]";

    constexpr const char* BridgeSelfGuidingInstructions =
        "MCDevBench (MCDB) Jump-Host MCP — Zero-Skill Self-Guided Silent Testing & Code Diagnostics Protocol:\n"
        "1. STATIC CODE DIAGNOSTICS (OFFLINE, NO GAME REQUIRED): After writing or modifying Minecraft Python ModSDK "
        "code, call `mcdb_python_review` (`{\"path\":\"<workspace_or_behavior_pack_path>\"}`) to detect swallowed "
        "exceptions, mutable default args, global rebinding, unimplemented/shallow stubs, large functions/files, "
        "duplicate functions, and NetEase Python2 ModSDK pitfalls (QuModLibs & ModSDK public APIs are whitelisted).\n"
        "2. SILENT LAUNCH & REUSE (NO FOCUS HIJACK): If no game session is connected, call `mcdb_silent_session` with "
        "`{\"op\":\"start\",\"project\":\"<addon_workspace_path>\"}` to launch or reuse an isolated background game "
        "session (`--background --detach --reuse`). Its window stays beneath other windows without stealing the user's "
        "mouse or keyboard focus, and this bridge automatically binds to the session's MCP port.\n"
        "3. TESTING PRIORITY: Prefer `execute_code` (client/server Python), `jsonui_debugger` (UI node tree), and "
        "`read_logs` (incremental cursor logs) over blind clicking or screenshots.\n"
        "4. HOT RELOAD: After editing Python files, call `reload_scripts` synchronously. If cross-module reload order "
        "causes transient errors, call `reload_game` (pass `reload_addons=true` when JSON/UI/textures changed).\n"
        "5. NON-INTRUSIVE INPUT & SCREENSHOT: `mc_input` is locked to silent `post` delivery (`focus='keep'`); use "
        "`turn` (degrees) instead of `look` to rotate view without moving the user's cursor. `capture_game_window` "
        "captures via DWM/WGC even while the game window is occluded in the background.\n"
        "6. CLEANUP & PE/ANDROID CLI: When all tests finish, call `mcdb_silent_session` with `{\"op\":\"stop\"}`. "
        "Call `mcdb_silent_session` with `{\"op\":\"guide\"}` anytime for full `mcdk` (PC) and `nlk` (Android/Emulator) "
        "silent CLI command references.";

    struct BridgeConfig {
        std::string           host        = DefaultHost;
        int                   port        = DefaultPort;
        int                   daemonPort  = DefaultHostDaemonPort;
        std::string           authToken;
        std::optional<int>    connectTimeoutSec;
        std::optional<int>    requestTimeoutSec;
        bool                  silentInput = true;
        std::vector<fs::path> projectRoots;
    };

    bool isLoopbackBridgeHost(std::string_view host) noexcept {
        while (!host.empty() && std::isspace(static_cast<unsigned char>(host.front()))) {
            host.remove_prefix(1);
        }
        while (!host.empty() && std::isspace(static_cast<unsigned char>(host.back()))) {
            host.remove_suffix(1);
        }
        if (host.size() >= 2 && host.front() == '[' && host.back() == ']') {
            host.remove_prefix(1);
            host.remove_suffix(1);
        }
        if (host.empty()) {
            return true;
        }
        std::string lower;
        lower.reserve(host.size());
        for (unsigned char ch : host) {
            lower.push_back(static_cast<char>(std::tolower(ch)));
        }
        return lower == "localhost" || lower == "::1" || lower == "127.0.0.1" || lower.rfind("127.", 0) == 0;
    }

    std::string trim(std::string_view value) {
        auto begin = value.begin();
        auto end   = value.end();
        while (begin != end && std::isspace(static_cast<unsigned char>(*begin))) {
            ++begin;
        }
        while (begin != end && std::isspace(static_cast<unsigned char>(*(end - 1)))) {
            --end;
        }
        return std::string(begin, end);
    }

    bool parseInteger(const std::string& value, int& out) {
        try {
            size_t index = 0;
            int    port  = std::stoi(value, &index);
            if (index != value.size() || port <= 0 || port > 65535) {
                return false;
            }
            out = port;
            return true;
        } catch (...) {
            return false;
        }
    }

    BridgeConfig parseArgs(int argc, char** argv) {
        BridgeConfig config;
        if (const char* envToken = std::getenv("MCDK_MCP_TOKEN"); envToken && *envToken) {
            config.authToken = trim(envToken);
        }
        for (int i = 1; i < argc; ++i) {
            std::string arg      = argv[i] ? argv[i] : "";
            auto        readNext = [&](std::string& target) {
                if (i + 1 < argc) {
                    target = argv[++i] ? argv[i] : "";
                }
            };

            if (arg == "--host" || arg == "-h") {
                readNext(config.host);
            } else if (arg.rfind("--host=", 0) == 0) {
                config.host = arg.substr(7);
            } else if (arg == "--port" || arg == "-p") {
                std::string portText;
                readNext(portText);
                int parsedPort = config.port;
                if (parseInteger(portText, parsedPort)) {
                    config.port = parsedPort;
                }
            } else if (arg.rfind("--port=", 0) == 0) {
                int parsedPort = config.port;
                if (parseInteger(arg.substr(7), parsedPort)) {
                    config.port = parsedPort;
                }
            } else if (arg == "--daemon-port") {
                std::string val;
                readNext(val);
                int parsedPort = config.daemonPort;
                if (parseInteger(val, parsedPort)) {
                    config.daemonPort = parsedPort;
                }
            } else if (arg.rfind("--daemon-port=", 0) == 0) {
                int parsedPort = config.daemonPort;
                if (parseInteger(arg.substr(14), parsedPort)) {
                    config.daemonPort = parsedPort;
                }
            } else if (arg == "--token" || arg == "-t") {
                std::string tok;
                readNext(tok);
                config.authToken = trim(tok);
            } else if (arg.rfind("--token=", 0) == 0) {
                config.authToken = trim(arg.substr(8));
            } else if (arg == "--connect-timeout") {
                std::string val;
                readNext(val);
                int sec = 0;
                if (parseInteger(val, sec)) {
                    config.connectTimeoutSec = std::clamp(sec, 1, 120);
                }
            } else if (arg.rfind("--connect-timeout=", 0) == 0) {
                int sec = 0;
                if (parseInteger(arg.substr(18), sec)) {
                    config.connectTimeoutSec = std::clamp(sec, 1, 120);
                }
            } else if (arg == "--request-timeout") {
                std::string val;
                readNext(val);
                int sec = 0;
                if (parseInteger(val, sec)) {
                    config.requestTimeoutSec = std::clamp(sec, 1, 600);
                }
            } else if (arg.rfind("--request-timeout=", 0) == 0) {
                int sec = 0;
                if (parseInteger(arg.substr(18), sec)) {
                    config.requestTimeoutSec = std::clamp(sec, 1, 600);
                }
            } else if (arg == "--project") {
                std::string projectText;
                readNext(projectText);
                if (!projectText.empty()) {
                    config.projectRoots.push_back(fs::u8path(projectText));
                }
            } else if (arg.rfind("--project=", 0) == 0) {
                if (arg.size() > 10) {
                    config.projectRoots.push_back(fs::u8path(arg.substr(10)));
                }
            } else if (arg == "--allow-foreground-input") {
                config.silentInput = false;
            } else if (arg == "--silent-input") {
                config.silentInput = true;
            } else {
                int parsedPort = config.port;
                if (parseInteger(arg, parsedPort)) {
                    config.port = parsedPort;
                }
            }
        }
        if (config.host.empty()) {
            config.host = DefaultHost;
        }
        return config;
    }

    fs::path currentExecutableDir() {
#ifdef _WIN32
        wchar_t buffer[4096]{};
        const DWORD len = GetModuleFileNameW(nullptr, buffer, static_cast<DWORD>(std::size(buffer)));
        if (len > 0 && len < std::size(buffer)) {
            return fs::path(buffer).parent_path();
        }
#endif
        std::error_code ec;
        return fs::current_path(ec);
    }

    std::string pathToUtf8String(const fs::path& p) {
        const auto u8 = p.u8string();
        return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
    }

    fs::path locateSiblingBinary(std::string_view exeName) {
        const fs::path dir = currentExecutableDir();
        const fs::path direct = dir / fs::u8path(exeName);
        std::error_code ec;
        if (fs::exists(direct, ec)) {
            return direct;
        }
        // 兼容开发树布局 bin/native/windows/x64/ -> bin/<exeName>
        const fs::path devRootBin = dir.parent_path().parent_path().parent_path() / fs::u8path(exeName);
        if (fs::exists(devRootBin, ec)) {
            return devRootBin;
        }
        return {};
    }

    bool directoryContainsPythonFiles(const fs::path& dir, int maxDepth = 4) {
        std::error_code ec;
        if (!fs::exists(dir, ec) || !fs::is_directory(dir, ec)) {
            return false;
        }
        fs::recursive_directory_iterator it(dir, fs::directory_options::skip_permission_denied, ec);
        fs::recursive_directory_iterator end;
        for (; it != end && !ec; it.increment(ec)) {
            if (it.depth() > maxDepth) {
                it.disable_recursion_pending();
                continue;
            }
            const auto name = it->path().filename().u8string();
            if (!name.empty() && name[0] == u8'.') {
                if (it->is_directory(ec)) {
                    it.disable_recursion_pending();
                }
                continue;
            }
            if (it->is_regular_file(ec) && it->path().extension() == ".py") {
                return true;
            }
        }
        return false;
    }

    bool looksLikeBehaviorPackRoot(const fs::path& dir) {
        std::error_code ec;
        if (!fs::exists(dir, ec) || !fs::is_directory(dir, ec)) {
            return false;
        }
        const bool hasManifest =
            fs::exists(dir / "manifest.json", ec) || fs::exists(dir / "pack_manifest.json", ec);
        if (hasManifest && directoryContainsPythonFiles(dir, 5)) {
            return true;
        }
        // 兼容直接传入 Python 包目录或含 modMain.py 的目录
        for (fs::directory_iterator it(dir, ec), end; it != end && !ec; it.increment(ec)) {
            if (it->is_regular_file(ec) && it->path().extension() == ".py") {
                return true;
            }
            if (it->is_directory(ec) && fs::exists(it->path() / "modMain.py", ec)) {
                return true;
            }
        }
        return false;
    }

    std::vector<fs::path> discoverBehaviorPacksUnder(const fs::path& target) {
        std::vector<fs::path> packs;
        std::error_code       ec;
        if (!fs::exists(target, ec)) {
            return packs;
        }
        const fs::path base = fs::is_regular_file(target, ec) ? target.parent_path() : target;
        if (looksLikeBehaviorPackRoot(base)) {
            packs.push_back(base);
            return packs;
        }
        // 扫描工作区下的一级与二级子目录寻找行为包
        fs::recursive_directory_iterator it(base, fs::directory_options::skip_permission_denied, ec);
        fs::recursive_directory_iterator end;
        for (; it != end && !ec; it.increment(ec)) {
            if (it.depth() > 2) {
                it.disable_recursion_pending();
                continue;
            }
            if (!it->is_directory(ec)) {
                continue;
            }
            const auto nameStr = pathToUtf8String(it->path().filename());
            if (!nameStr.empty() && (nameStr[0] == '.' || nameStr == "node_modules" || nameStr == "__pycache__")) {
                it.disable_recursion_pending();
                continue;
            }
            if (looksLikeBehaviorPackRoot(it->path())) {
                packs.push_back(it->path());
                it.disable_recursion_pending();
            }
        }
        if (packs.empty() && fs::is_directory(base, ec)) {
            packs.push_back(base);
        }
        return packs;
    }

#ifdef _WIN32
    std::wstring utf8ToWide(std::string_view utf8) {
        if (utf8.empty()) {
            return {};
        }
        const int needed = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
        if (needed <= 0) {
            return {};
        }
        std::wstring out(static_cast<std::size_t>(needed), L'\0');
        MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), out.data(), needed);
        return out;
    }

    std::wstring quoteWinArg(std::wstring_view arg) {
        if (!arg.empty() && arg.find_first_of(L" \t\n\v\"") == std::wstring_view::npos) {
            return std::wstring(arg);
        }
        std::wstring out = L"\"";
        for (auto it = arg.begin();; ++it) {
            unsigned backslashes = 0;
            while (it != arg.end() && *it == L'\\') {
                ++it;
                ++backslashes;
            }
            if (it == arg.end()) {
                out.append(backslashes * 2, L'\\');
                break;
            }
            if (*it == L'"') {
                out.append(backslashes * 2 + 1, L'\\');
                out.push_back(L'"');
            } else {
                out.append(backslashes, L'\\');
                out.push_back(*it);
            }
        }
        out.push_back(L'"');
        return out;
    }

    struct SubprocessOutput {
        int         exitCode = -1;
        std::string stdoutText;
        std::string stderrText;
    };

    SubprocessOutput runHiddenProcess(
        const fs::path&                 executable,
        const std::vector<std::string>& args,
        int                             timeoutMs
    ) {
        SubprocessOutput result;
        SECURITY_ATTRIBUTES sa{};
        sa.nLength              = sizeof(sa);
        sa.bInheritHandle       = TRUE;
        sa.lpSecurityDescriptor = nullptr;

        HANDLE outRead = nullptr, outWrite = nullptr;
        HANDLE errRead = nullptr, errWrite = nullptr;
        if (!CreatePipe(&outRead, &outWrite, &sa, 0)) {
            result.stderrText = "CreatePipe(stdout) failed";
            return result;
        }
        SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
        if (!CreatePipe(&errRead, &errWrite, &sa, 0)) {
            CloseHandle(outRead);
            CloseHandle(outWrite);
            result.stderrText = "CreatePipe(stderr) failed";
            return result;
        }
        SetHandleInformation(errRead, HANDLE_FLAG_INHERIT, 0);

        HANDLE nulInput = CreateFileW(
            L"NUL",
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &sa,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            nullptr
        );

        std::wstring cmdLine = quoteWinArg(executable.wstring());
        for (const auto& a : args) {
            cmdLine.push_back(L' ');
            cmdLine.append(quoteWinArg(utf8ToWide(a)));
        }

        STARTUPINFOW si{};
        si.cb          = sizeof(si);
        si.dwFlags     = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_HIDE;
        si.hStdInput   = nulInput != INVALID_HANDLE_VALUE ? nulInput : nullptr;
        si.hStdOutput  = outWrite;
        si.hStdError   = errWrite;

        PROCESS_INFORMATION pi{};
        const BOOL ok = CreateProcessW(
            executable.c_str(),
            cmdLine.data(),
            nullptr,
            nullptr,
            TRUE,
            CREATE_NO_WINDOW,
            nullptr,
            nullptr,
            &si,
            &pi
        );
        if (nulInput != INVALID_HANDLE_VALUE) {
            CloseHandle(nulInput);
        }
        CloseHandle(outWrite);
        CloseHandle(errWrite);

        if (!ok) {
            CloseHandle(outRead);
            CloseHandle(errRead);
            result.stderrText = "CreateProcessW failed (win32 error " + std::to_string(GetLastError()) + ")";
            return result;
        }

        auto drainPipe = [](HANDLE pipe, std::string& target) {
            char  chunk[4096];
            DWORD readBytes = 0;
            while (ReadFile(pipe, chunk, sizeof(chunk), &readBytes, nullptr) && readBytes > 0) {
                if (target.size() < 512 * 1024) {
                    target.append(chunk, readBytes);
                }
            }
        };

        std::string capturedOut;
        std::string capturedErr;
        std::thread outReader([&]() { drainPipe(outRead, capturedOut); });
        std::thread errReader([&]() { drainPipe(errRead, capturedErr); });

        const DWORD waitRes = WaitForSingleObject(pi.hProcess, timeoutMs > 0 ? static_cast<DWORD>(timeoutMs) : INFINITE);
        if (waitRes == WAIT_TIMEOUT) {
            TerminateProcess(pi.hProcess, 124);
            WaitForSingleObject(pi.hProcess, 2000);
            result.exitCode   = 124;
            result.stderrText = "Process timed out";
        } else {
            DWORD code = 0;
            GetExitCodeProcess(pi.hProcess, &code);
            result.exitCode = static_cast<int>(code);
        }

        outReader.join();
        errReader.join();

        result.stdoutText = std::move(capturedOut);
        if (result.stderrText.empty()) {
            result.stderrText = std::move(capturedErr);
        } else if (!capturedErr.empty()) {
            result.stderrText += "\n" + capturedErr;
        }

        CloseHandle(outRead);
        CloseHandle(errRead);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return result;
    }
#endif

    json makeTextContent(const std::string& text) { return json::array({{{"type", "text"}, {"text", text}}}); }

    std::string firstTextOf(const json& result) {
        const auto content = result.find("content");
        if (content == result.end() || !content->is_array() || content->empty()) {
            return {};
        }
        return content->front().value("text", std::string{});
    }

    json makeToolSuccessResult(const std::string& text) {
        return json{{"isError", false}, {"content", makeTextContent(text)}};
    }

    json makeToolErrorResult(const std::string& text) {
        return json{{"isError", true}, {"content", makeTextContent(text)}};
    }

    json makeBackendErrorResult(
        std::string_view   toolName,
        const json&        arguments,
        std::string_view   code,
        const std::string& message,
        bool               retryable
    ) {
        if (toolName != "mc_input" && toolName != "mc_profiler") {
            return makeToolErrorResult(message);
        }
        const auto op = arguments.is_object() && arguments.contains("op") && arguments["op"].is_string()
                          ? arguments["op"].get<std::string>()
                          : std::string{};
        json       error{{"code", code}, {"message", message}, {"retryable", retryable}};
        error[toolName == "mc_input" ? "progress" : "details"] =
            toolName == "mc_input" ? json(nullptr) : json::object();
        json body{
            {"ok", false},
            {"op", op},
            {"data", nullptr},
            {"error", std::move(error)},
            {"warnings", json::array()},
            {"next_calls", json::array()},
        };
        if (toolName == "mc_profiler") {
            body["job"] = nullptr;
        }
        return json{
            {"isError", true},
            {"content", makeTextContent(message)},
            {"structuredContent", std::move(body)},
        };
    }

    json makeErrorResponse(const json& id, mcp::error_code code, const std::string& message) {
        return json{
            {"jsonrpc", "2.0"},
            {"id", id},
            {"error", {{"code", static_cast<int>(code)}, {"message", message}}}
        };
    }

    json makeSuccessResponse(const json& id, const json& result) {
        return json{{"jsonrpc", "2.0"}, {"id", id}, {"result", result}};
    }

    std::string dumpJsonReplacingInvalidUtf8(const json& value) {
        return value.dump(-1, ' ', false, json::error_handler_t::replace);
    }

    json buildPythonReviewToolJson() {
        return json{
            {"name", PythonReviewToolName},
            {"description",
             "Offline static code diagnostics & structural review for Minecraft Python2 Addon/ModSDK projects "
             "(powered by mcdk-python-review; works anytime WITHOUT starting the game).\n"
             "Detects swallowed try/except blocks, mutated default arguments, global rebinding, unimplemented/shallow "
             "stubs, bare Python2 unicode encoding hazards, restricted sandbox modules, internal engine API misuse, "
             "eval/exec reflection bypass, oversized functions/files, excessive parameters, and cross-module duplicate "
             "functions (QuModLibs & NetEase ModSDK public APIs are whitelisted against false positives)."},
            {"inputSchema",
             {{"type", "object"},
              {"properties",
               {{"path",
                 {{"type", "string"},
                  {"description",
                   "Absolute path to the behavior pack root directory OR addon workspace folder (auto-discovers "
                   "behavior packs inside). Optional if `--project` was configured."}}},
                {"scope",
                 {{"type", "string"},
                  {"description",
                   "Optional sub-package or module filter (e.g. 'myMod/server' or 'pkgA,pkgB/sub') to narrow review."}}},
                {"format",
                 {{"type", "string"},
                  {"enum", json::array({"summary", "markdown", "json"})},
                  {"description", "Report format: 'markdown' (default), 'summary' (compact overview), or 'json'."}}},
                {"max_per_rule",
                 {{"type", "integer"},
                  {"minimum", 0},
                  {"maximum", 200},
                  {"description", "Max findings listed per rule (default: 10 to save context; 0 = unlimited)."}}},
                {"include_third_party",
                 {{"type", "boolean"},
                  {"description", "Also review third-party libs like QuModLibs (default: false)."}}},
                {"dump_config",
                 {{"type", "boolean"},
                  {"description", "If true, print default mcdk-review.toml configuration & thresholds template."}}}}}}},
        };
    }

    json buildSilentSessionToolJson() {
        return json{
            {"name", SilentSessionToolName},
            {"description",
             "Manages non-intrusive background Minecraft test sessions (PC via mcdk --background) and provides "
             "complete self-guided CLI/MCP testing instructions without requiring any external Skill.\n"
             "Operations (`op`):\n"
             "- `start`: Launch or reuse an isolated background game session (`--background --detach --reuse`) that "
             "NEVER steals the user's mouse or window focus, wait until the player enters the world, and automatically "
             "bind this MCP bridge to the session's MCP port.\n"
             "- `status`: Query active mcdk sessions for the project and current bridge endpoint.\n"
             "- `stop`: Cleanly stop the background test session.\n"
             "- `guide`: Print full PC (`mcdk`) & Android PE (`nlk`) silent automation CLI reference and paths."},
            {"inputSchema",
             {{"type", "object"},
              {"required", json::array({"op"})},
              {"properties",
               {{"op",
                 {{"type", "string"},
                  {"enum", json::array({"start", "status", "stop", "guide"})},
                  {"description", "Lifecycle or self-guidance operation to execute."}}},
                {"project",
                 {{"type", "string"},
                  {"description",
                   "Absolute path to the addon workspace folder (containing behavior/resource packs or .mcdev.json). "
                   "Optional if `--project` was configured when starting the bridge."}}},
                {"session",
                 {{"type", "string"},
                  {"description", "Isolated session name (default: 'mcdb_ai')."}}},
                {"lane",
                 {{"type", "string"},
                  {"enum", json::array({"worlds", "full", "addons"})},
                  {"description", "Isolation lane level (default: 'worlds')."}}},
                {"wait_timeout_sec",
                 {{"type", "integer"},
                  {"minimum", 10},
                  {"maximum", 300},
                  {"description", "Seconds to wait for world entry during `start` (default: 90)."}}}}}}},
        };
    }

    class StdioTransport {
    public:
        static constexpr size_t MaxMessageBytes = 32 * 1024 * 1024;

        std::optional<json> readMessage() {
            std::string firstLine;
            while (true) {
                if (!std::getline(std::cin, firstLine)) {
                    return std::nullopt;
                }
                if (!firstLine.empty() && firstLine.back() == '\r') {
                    firstLine.pop_back();
                }
                if (!firstLine.empty()) {
                    break;
                }
                // 跳过消息之间的空行，避免上游客户端尾随 CRLF 导致整个 Bridge 进程退出
            }

            std::string headerKey = firstLine.substr(0, firstLine.find(':'));
            for (auto& c : headerKey) {
                c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
            }

            if (headerKey == "content-length") {
                useContentLengthFraming_ = true;
                auto colon = firstLine.find(':');
                if (colon == std::string::npos) {
                    return std::nullopt;
                }

                size_t contentLength = 0;
                try {
                    contentLength =
                        static_cast<size_t>(std::stoull(trim(std::string_view(firstLine).substr(colon + 1))));
                } catch (...) {
                    return std::nullopt;
                }
                if (contentLength > MaxMessageBytes) {
                    return std::nullopt;
                }

                std::string headerLine;
                while (std::getline(std::cin, headerLine)) {
                    if (!headerLine.empty() && headerLine.back() == '\r') {
                        headerLine.pop_back();
                    }
                    if (headerLine.empty()) {
                        break;
                    }
                }

                std::string body(contentLength, '\0');
                std::cin.read(body.data(), static_cast<std::streamsize>(contentLength));
                if (std::cin.gcount() != static_cast<std::streamsize>(contentLength)) {
                    return std::nullopt;
                }
                return json::parse(body, nullptr, false);
            }

            return json::parse(firstLine, nullptr, false);
        }

        void writeMessage(const json& message) {
            std::lock_guard<std::mutex> lock(writeMutex_);
            const std::string payload = dumpJsonReplacingInvalidUtf8(message);
            if (useContentLengthFraming_) {
                std::cout << "Content-Length: " << payload.size() << "\r\n\r\n" << payload;
            } else {
                std::cout << payload << '\n';
            }
            std::cout.flush();
        }

    private:
        std::mutex        writeMutex_;
        std::atomic<bool> useContentLengthFraming_{false};
    };

    class GameMcpClient {
    public:
        using NotificationCallback = std::function<void(const json&)>;

        explicit GameMcpClient(const BridgeConfig& config)
            : host_(config.host),
              port_(config.port),
              authToken_(config.authToken),
              explicitConnectTimeoutSec_(config.connectTimeoutSec),
              explicitRequestTimeoutSec_(config.requestTimeoutSec) {
            rebuildClient();
        }

        ~GameMcpClient() {
            stopEventStreamListener();
            if (client_) {
                client_->close();
            }
        }

        void setNotificationCallback(NotificationCallback cb) { notificationCallback_ = std::move(cb); }

        void stopNotifications() {
            stopEventStreamListener(false);
            notificationCallback_ = nullptr;
        }

        void retarget(const std::string& host, int port, const std::string& authToken = {}) {
            if (port <= 0 || port > 65535) {
                return;
            }
            std::string nextHost = host.empty() ? DefaultHost : host;
            if (nextHost == "0.0.0.0") {
                nextHost = "127.0.0.1";
            } else if (nextHost == "::" || nextHost == "[::]") {
                nextHost = "::1";
            }
            const std::string nextToken = authToken.empty() ? authToken_ : authToken;
            if (nextHost == host_ && port == port_ && nextToken == authToken_) {
                return;
            }
            host_      = nextHost;
            port_      = port;
            authToken_ = nextToken;
            rebuildClient();
        }

        std::string currentEndpoint() const {
            return client_ ? client_->endpointUrl() : ("http://" + host_ + ":" + std::to_string(port_) + "/mcp");
        }

        int                currentPort() const { return port_; }
        const std::string& currentHost() const { return host_; }
        const std::string& currentAuthToken() const { return authToken_; }
        bool               isRemoteTarget() const { return !isLoopbackBridgeHost(host_); }

        bool probeAlive() {
            std::string err;
            if (!client_->connected()) {
                if (client_->initialize(err)) {
                    startEventStreamListener();
                    return true;
                }
                return false;
            }
            if (client_->ping()) {
                return true;
            }
            stopEventStreamListener();
            client_->disconnect();
            if (client_->initialize(err)) {
                startEventStreamListener();
                return true;
            }
            return false;
        }

        json callTool(
            const std::string& name,
            const json&        arguments,
            const std::string& defaultProjectHint,
            const json&        requestMeta = nullptr
        ) {
            std::string error;
            if (!client_->connected() && !initializeFresh(error, defaultProjectHint)) {
                return makeToolErrorResult(error);
            }

            json       response;
            const bool firstOk = postToolCall(name, arguments, requestMeta, response, error, defaultProjectHint);
            if (!firstOk || isStaleSessionJsonRpcError(response)) {
                const int httpStatus = client_->lastHttpStatus();
                // 401 / 403 为鉴权或来源拒绝，无需盲目重连重试
                if (httpStatus == 401 || httpStatus == 403) {
                    stopEventStreamListener();
                    client_->disconnect();
                    return makeToolErrorResult(error);
                }
                // 会话失效（远端重启游戏 / 会话回收返回 400/404 或 JSON-RPC Session not found）或传输层闪断：透明重建会话并重试一次
                stopEventStreamListener();
                client_->disconnect();
                if (!initializeFresh(error, defaultProjectHint)) {
                    return makeToolErrorResult(error);
                }
                response = json();
                if (!postToolCall(name, arguments, requestMeta, response, error, defaultProjectHint)) {
                    stopEventStreamListener();
                    client_->disconnect();
                    return makeToolErrorResult(error);
                }
            }

            if (response.contains("error")) {
                const auto& err     = response["error"];
                const auto  message = err.value("message", dumpJsonReplacingInvalidUtf8(response));
                if ((name == "mc_profiler" || name == "mc_input")
                    && message.find("Tool not found") != std::string::npos) {
                    return makeBackendErrorResult(
                        name,
                        arguments,
                        "BACKEND_TOOL_UNAVAILABLE",
                        "The running MCDB backend does not expose " + name
                            + ". Update mcdk and mcdk_stdio_bridge as a matched pair.",
                        false
                    );
                }
                return makeToolErrorResult("MCDB game MCP returned an error: " + message);
            }
            if (!response.contains("result")) {
                return makeToolErrorResult(
                    "MCDB game MCP returned an invalid response: " + dumpJsonReplacingInvalidUtf8(response)
                );
            }
            return response["result"];
        }

    private:
        static bool isStaleSessionJsonRpcError(const json& response) {
            if (!response.is_object() || !response.contains("error") || !response["error"].is_object()) {
                return false;
            }
            const std::string msg = response["error"].value("message", "");
            return msg.find("Session not found") != std::string::npos
                || msg.find("Session not initialized") != std::string::npos
                || msg.find("Missing Mcp-Session-Id") != std::string::npos;
        }

        void rebuildClient() {
            stopEventStreamListener(true);
            const bool isLoopback = isLoopbackBridgeHost(host_);
            const int  connectSec = explicitConnectTimeoutSec_.value_or(
                isLoopback ? LocalConnectTimeoutSec : RemoteConnectTimeoutSec
            );
            const int  initSec    = std::max(
                isLoopback ? LocalInitTimeoutSec : RemoteInitTimeoutSec,
                connectSec + 2
            );
            const int  reqSec     = explicitRequestTimeoutSec_.value_or(ReadWriteTimeoutSeconds);

            client_ = std::make_unique<mcdk::McpHttpClient>(mcdk::McpHttpClient::Options{
                .host                     = host_,
                .port                     = port_,
                .authToken                = authToken_,
                .clientName               = "MCDBStdioBridge",
                .clientVersion            = BridgeVersion,
                .connectTimeoutSeconds    = connectSec,
                .initializeTimeoutSeconds = initSec,
                .requestTimeoutSeconds    = reqSec,
            });
        }

        void startEventStreamListener() {
            if (!notificationCallback_ || !client_ || !client_->connected()) {
                return;
            }
            stopEventStreamListener(false);
            sseStopRequested_.store(false, std::memory_order_release);
            mcdk::McpHttpClient* rawClient = client_.get();
            auto                 cb        = notificationCallback_;
            sseThread_                     = std::thread([this, rawClient, cb]() {
                rawClient->listenEventStream(
                    [cb](const mcdk::McpHttpClient::Json& notif) {
                        if (cb) {
                            cb(notif);
                        }
                    },
                    sseStopRequested_
                );
            });
        }

        void stopEventStreamListener(bool closeSession = false) {
            sseStopRequested_.store(true, std::memory_order_release);
            if (closeSession && client_) {
                client_->close();
            }
            if (sseThread_.joinable()) {
                sseThread_.join();
            }
        }

        bool initializeFresh(std::string& error, const std::string& projectHint = {}) {
            stopEventStreamListener(false);
            client_->disconnect();
            if (client_->initialize(error)) {
                startEventStreamListener();
                return true;
            }
            if (client_->lastHttpStatus() == 401 || client_->lastHttpStatus() == 403) {
                return false;
            }
            error = notReadyMessage(error, projectHint);
            return false;
        }

        bool postToolCall(
            const std::string& name,
            const json&        arguments,
            const json&        requestMeta,
            json&              response,
            std::string&       error,
            const std::string& projectHint
        ) {
            json params = {{"name", name}, {"arguments", arguments}};
            if (requestMeta.is_object() && !requestMeta.empty()) {
                params["_meta"] = requestMeta;
            }
            const json req = {
                {"jsonrpc", "2.0"},
                {"id", client_->nextId()},
                {"method", "tools/call"},
                {"params", std::move(params)}
            };
            if (client_->post(req, response, error)) {
                return true;
            }
            if (client_->lastHttpStatus() != 401 && client_->lastHttpStatus() != 403) {
                error = notReadyMessage(error, projectHint);
            }
            return false;
        }

        std::string notReadyMessage(const std::string& detail, const std::string& projectHint) const {
            const std::string projExample = projectHint.empty() ? "<your_addon_workspace_path>" : projectHint;
            const fs::path    mcdkExe     = locateSiblingBinary("mcdk.exe");
            std::ostringstream oss;
            oss << "No active Minecraft MCP session is reachable at " << currentEndpoint() << " (" << detail << ").\n"
                << "[Self-Guided Action — No External Skill Required]:\n"
                << "1. Recommended (via MCP): Call `" << SilentSessionToolName
                << "` with `{\"op\":\"start\",\"project\":\"" << projExample
                << "\"}` to silently launch/reuse an isolated background game session without stealing the user's "
                << "mouse or window focus, and automatically bind this bridge to its MCP port.\n";
            if (!mcdkExe.empty()) {
                oss << "2. Alternative (via CLI): Run `\"" << pathToUtf8String(mcdkExe) << "\" run --project \""
                    << projExample << "\" --session mcdb_ai --detach --reuse --background` then `\""
                    << pathToUtf8String(mcdkExe) << "\" wait --project \"" << projExample << "\" --session mcdb_ai`.\n";
            }
            oss << "3. Or call `" << SilentSessionToolName
                << "` with `{\"op\":\"guide\"}` for full PC & Android PE silent testing instructions.";
            return oss.str();
        }

        std::string                          host_;
        int                                  port_;
        std::string                          authToken_;
        std::optional<int>                   explicitConnectTimeoutSec_;
        std::optional<int>                   explicitRequestTimeoutSec_;
        std::unique_ptr<mcdk::McpHttpClient> client_;
        NotificationCallback                 notificationCallback_;
        std::atomic<bool>                    sseStopRequested_{false};
        std::thread                          sseThread_;
    };

    class BridgeServer {
    public:
        explicit BridgeServer(BridgeConfig config)
            : silentInput_(config.silentInput),
              daemonPort_(config.daemonPort),
              initialHost_(config.host),
              projectRoots_(config.projectRoots),
              gameClient_(config) {}

        void run() {
            StdioTransport transport;
            struct NotificationGuard {
                GameMcpClient& client;
                ~NotificationGuard() { client.stopNotifications(); }
            } guard{gameClient_};

            gameClient_.setNotificationCallback([&transport](const json& notif) {
                transport.writeMessage(notif);
            });
            while (true) {
                auto message = transport.readMessage();
                if (!message.has_value()) {
                    break;
                }
                if (message->is_discarded()) {
                    transport.writeMessage(json{
                        {"jsonrpc", "2.0"},
                        {"id", nullptr},
                        {"error", {{"code", -32700}, {"message", "Parse error"}}},
                    });
                    continue;
                }
                auto response = handleMessage(*message);
                if (response.has_value()) {
                    transport.writeMessage(*response);
                }
            }
        }

    private:
        std::string defaultProjectString() const {
            if (!projectRoots_.empty()) {
                return pathToUtf8String(projectRoots_.front());
            }
            return {};
        }

        std::optional<std::string> enforceSilentMcInputPolicy(json& arguments) const {
            if (!silentInput_ || !arguments.is_object()) {
                return std::nullopt;
            }
            const std::string op = arguments.value("op", "");
            if (op == "/help" || op == "/state") {
                return std::nullopt;
            }
            if (!arguments.contains("args") || !arguments["args"].is_object()) {
                arguments["args"] = json::object();
            }
            auto& argsObj = arguments["args"];
            if (argsObj.contains("steps") && argsObj["steps"].is_array()) {
                for (const auto& step : argsObj["steps"]) {
                    if (step.is_object() && step.value("type", "") == "look") {
                        return "MCDB Silent Background Policy blocked 'look' step because it requires foreground "
                               "mouse capture (`sendinput`). Use the 'turn' step (`yaw` / `pitch` in degrees) instead, "
                               "which rotates the camera silently in background `post` mode without touching the user's cursor.";
                    }
                }
            }
            // 强制锁定后台无感消息投递，绝不抢夺前台焦点、物理鼠标或输入法状态
            argsObj["delivery"]       = "post";
            argsObj["focus"]          = "keep";
            argsObj["ime"]            = "keep";
            argsObj["restore_cursor"] = false;
            return std::nullopt;
        }

        json handleSilentSessionTool(const json& arguments) {
            const std::string op = arguments.is_object() ? arguments.value("op", "guide") : "guide";
            std::string project = arguments.is_object() ? trim(arguments.value("project", "")) : "";
            if (project.empty()) {
                project = defaultProjectString();
            }
            std::string sessionName = arguments.is_object() ? trim(arguments.value("session", "mcdb_ai")) : "mcdb_ai";
            if (sessionName.empty()) {
                sessionName = "mcdb_ai";
            }
            std::string lane = arguments.is_object() ? trim(arguments.value("lane", "worlds")) : "worlds";
            if (lane != "worlds" && lane != "full" && lane != "addons") {
                lane = "worlds";
            }
            int waitTimeoutSec = 90;
            if (arguments.is_object() && arguments.contains("wait_timeout_sec") && arguments["wait_timeout_sec"].is_number_integer()) {
                waitTimeoutSec = std::clamp(arguments["wait_timeout_sec"].get<int>(), 10, 300);
            }

            const fs::path mcdkExe = locateSiblingBinary("mcdk.exe");
            const fs::path nlkExe  = locateSiblingBinary("nlk.exe");

            if (op == "guide") {
                std::ostringstream guide;
                guide << "=== MCDevBench (MCDB) Zero-Skill Silent AI Testing Guide ===\n\n"
                      << "Bridge Endpoint: " << gameClient_.currentEndpoint()
                      << " (Silent Post Input Policy: " << (silentInput_ ? "ENABLED" : "DISABLED") << ")\n";
                if (!mcdkExe.empty()) {
                    guide << "PC CLI (`mcdk.exe`): " << pathToUtf8String(mcdkExe) << "\n";
                }
                if (!nlkExe.empty()) {
                    guide << "Android/Emulator CLI (`nlk.exe`): " << pathToUtf8String(nlkExe) << "\n";
                }
                guide << "\n[0. Offline Python Mod Code Diagnostics (No Game Needed)]\n"
                      << "  - `mcdb_python_review` -> `{\"path\":\"<workspace_or_bp_dir>\",\"format\":\"markdown\"}`\n";
                guide << "\n[1. PC Silent Background Workflow (Via MCP)]\n"
                      << "  a) Start/Reuse silent background game (no focus or mouse steal):\n"
                      << "     `mcdb_silent_session` -> `{\"op\":\"start\",\"project\":\"<workspace_dir>\"}`\n"
                      << "  b) Execute client/server Python assertions or inspect UI:\n"
                      << "     `execute_code` -> `{\"code\":\"...\",\"is_client\":true}`\n"
                      << "     `jsonui_debugger` -> inspect UI hierarchy, visibility, bindings\n"
                      << "     `read_logs` -> incremental log reading via `since` cursor\n"
                      << "  c) Hot-reload after editing code:\n"
                      << "     `reload_scripts` (Python edits) or `reload_game` (`reload_addons=true` for JSON/assets)\n"
                      << "  d) Non-intrusive input & background occluded screenshot:\n"
                      << "     `mc_input` -> clicks, keys, and `turn` (yaw/pitch degrees; NEVER use `look`)\n"
                      << "     `capture_game_window` -> captures clean frame via DWM/WGC even behind other windows\n"
                      << "  e) Stop background session when finished:\n"
                      << "     `mcdb_silent_session` -> `{\"op\":\"stop\",\"project\":\"<workspace_dir>\"}`\n";
                if (!nlkExe.empty()) {
                    const std::string nlkStr = pathToUtf8String(nlkExe);
                    guide << "\n[2. Android Phone & Emulator Silent Workflow (Via `nlk.exe` CLI)]\n"
                          << "  - List paired devices: `\"" << nlkStr << "\" devices --json`\n"
                          << "  - Sync & launch on PE: `\"" << nlkStr << "\" launch --project \"<workspace_dir>\" --json`\n"
                          << "  - Hot-reload PE mods:  `\"" << nlkStr << "\" sync --project \"<workspace_dir>\" --json`\n"
                          << "  - Execute Python on PE:`\"" << nlkStr << "\" exec --side client --code \"...\" --json`\n"
                          << "  - Query UI / Tap / Shot:`\"" << nlkStr << "\" ui --json`, `\"" << nlkStr
                          << "\" tap 0.5 0.5 --json`, `\"" << nlkStr << "\" shot --out shot.jpg --json`\n";
                }
                return makeToolSuccessResult(guide.str());
            }

            // 远端模式（--host 非回环地址）：将静默会话启停路由至远端 mcdk host-daemon 控制面
            if (!isLoopbackBridgeHost(initialHost_)) {
                return handleRemoteSilentSessionTool(op, project, sessionName, lane, waitTimeoutSec, arguments);
            }

#ifdef _WIN32
            if (mcdkExe.empty()) {
                return makeToolErrorResult(
                    "Cannot locate sibling `mcdk.exe` next to `mcdk_stdio_bridge.exe`. Re-deploy Jump-Host MCP from "
                    "the MCDevBench sidebar (`MCP 服务器 -> 跳板 MCP`)."
                );
            }
            if (project.empty()) {
                return makeToolErrorResult(
                    "Parameter `project` (absolute path to the addon workspace folder) is required when `--project` "
                    "was not pre-configured in MCP args."
                );
            }

            auto tryRebindFromPs = [&](json& parsedOut) -> bool {
                const auto psOut = runHiddenProcess(mcdkExe, {"ps", "--project", project, "--json"}, 10000);
                if (psOut.exitCode != 0 || psOut.stdoutText.empty()) {
                    return false;
                }
                parsedOut = json::parse(psOut.stdoutText, nullptr, false);
                if (parsedOut.is_discarded()) {
                    return false;
                }
                const json* sessionsArr = nullptr;
                if (parsedOut.is_array()) {
                    sessionsArr = &parsedOut;
                } else if (parsedOut.is_object() && parsedOut.contains("sessions") && parsedOut["sessions"].is_array()) {
                    sessionsArr = &parsedOut["sessions"];
                }
                if (!sessionsArr) {
                    return false;
                }
                for (const auto& item : *sessionsArr) {
                    if (!item.is_object()) {
                        continue;
                    }
                    if (item.value("name", "") == sessionName) {
                        const int         mcpPort  = item.value("mcpPort", 0);
                        const std::string mcpHost  = item.value("mcpHost", std::string(DefaultHost));
                        const std::string mcpToken = item.value("mcpAuthToken", "");
                        if (mcpPort > 0) {
                            gameClient_.retarget(mcpHost, mcpPort, mcpToken);
                            return true;
                        }
                    }
                }
                return false;
            };

            if (op == "status") {
                json psJson;
                tryRebindFromPs(psJson);
                json report = {
                    {"bridge_endpoint", gameClient_.currentEndpoint()},
                    {"bridge_connected", gameClient_.probeAlive()},
                    {"silent_input_enforced", silentInput_},
                    {"project", project},
                    {"sessions", psJson.is_discarded() ? json::array() : psJson},
                };
                return makeToolSuccessResult(report.dump(2));
            }

            if (op == "start") {
                const auto runRes = runHiddenProcess(
                    mcdkExe,
                    {
                        "run",
                        "--project",
                        project,
                        "--session",
                        sessionName,
                        "--lane",
                        lane,
                        "--detach",
                        "--reuse",
                        "--background",
                    },
                    30000
                );
                if (runRes.exitCode != 0) {
                    return makeToolErrorResult(
                        "Failed to start silent background session (exit " + std::to_string(runRes.exitCode) + "):\n"
                        + (runRes.stderrText.empty() ? runRes.stdoutText : runRes.stderrText)
                    );
                }

                const auto waitRes = runHiddenProcess(
                    mcdkExe,
                    {
                        "wait",
                        "--project",
                        project,
                        "--session",
                        sessionName,
                        "--timeout",
                        std::to_string(waitTimeoutSec),
                    },
                    (waitTimeoutSec + 10) * 1000
                );

                json psJson;
                const bool rebound = tryRebindFromPs(psJson);
                const bool alive   = gameClient_.probeAlive();

                if (waitRes.exitCode != 0 && !alive) {
                    return makeToolErrorResult(
                        "Background session started, but waiting for world entry timed out or failed (exit "
                        + std::to_string(waitRes.exitCode) + "):\n"
                        + (waitRes.stderrText.empty() ? waitRes.stdoutText : waitRes.stderrText)
                    );
                }

                json summary = {
                    {"ok", true},
                    {"session", sessionName},
                    {"project", project},
                    {"lane", lane},
                    {"background_silent", true},
                    {"rebound_to_session_port", rebound},
                    {"mcp_endpoint", gameClient_.currentEndpoint()},
                    {"mcp_ready", alive},
                    {"note",
                     "Game is running silently in the background without stealing window focus or mouse cursor. "
                     "You can now call execute_code, read_logs, jsonui_debugger, reload_scripts, mc_input, and capture_game_window."},
                };
                return makeToolSuccessResult(summary.dump(2));
            }

            if (op == "stop") {
                const auto stopRes = runHiddenProcess(
                    mcdkExe,
                    {"stop", "--project", project, "--session", sessionName},
                    20000
                );
                json summary = {
                    {"ok", stopRes.exitCode == 0},
                    {"session", sessionName},
                    {"project", project},
                    {"exit_code", stopRes.exitCode},
                    {"output", trim(stopRes.stderrText.empty() ? stopRes.stdoutText : stopRes.stderrText)},
                };
                return stopRes.exitCode == 0 ? makeToolSuccessResult(summary.dump(2))
                                             : makeToolErrorResult(summary.dump(2));
            }
#endif
            return makeToolErrorResult("Unsupported `op`: " + op + " (expected start, status, stop, or guide).");
        }

        json handlePythonReviewTool(const json& arguments) {
#ifdef _WIN32
            const fs::path reviewExe = locateSiblingBinary("mcdk-python-review.exe");
            if (reviewExe.empty()) {
                return makeToolErrorResult(
                    "Cannot locate `mcdk-python-review.exe` next to `mcdk_stdio_bridge.exe`. Re-sync Jump-Host MCP "
                    "from the MCDevBench sidebar (`MCP 服务器 -> 跳板 MCP -> 管理 -> 同步更新`)."
                );
            }

            const bool dumpConfig = arguments.is_object() && arguments.value("dump_config", false);
            if (dumpConfig) {
                const auto res = runHiddenProcess(reviewExe, {"--dump-config"}, 15000);
                if (res.exitCode != 0) {
                    return makeToolErrorResult(
                        "mcdk-python-review --dump-config failed:\n"
                        + (res.stderrText.empty() ? res.stdoutText : res.stderrText)
                    );
                }
                return makeToolSuccessResult(res.stdoutText);
            }

            std::string rawPath = arguments.is_object() ? trim(arguments.value("path", "")) : "";
            if (rawPath.empty() && arguments.is_object()) {
                rawPath = trim(arguments.value("behavior_pack_path", ""));
            }
            if (rawPath.empty() && arguments.is_object()) {
                rawPath = trim(arguments.value("project", ""));
            }
            if (rawPath.empty()) {
                rawPath = defaultProjectString();
            }
            if (rawPath.empty()) {
                return makeToolErrorResult(
                    "Parameter `path` (absolute path to the behavior pack or addon workspace folder) is required."
                );
            }

            const fs::path targetFsPath = fs::u8path(rawPath);
            std::error_code ec;
            if (!fs::exists(targetFsPath, ec)) {
                return makeToolErrorResult("Target path does not exist: " + rawPath);
            }

            std::string format = arguments.is_object() ? trim(arguments.value("format", "markdown")) : "markdown";
            if (format != "summary" && format != "markdown" && format != "json") {
                format = "markdown";
            }
            const std::string scope = arguments.is_object() ? trim(arguments.value("scope", "")) : "";
            const bool includeThirdParty = arguments.is_object() && arguments.value("include_third_party", false);
            int maxPerRule = 10;
            if (arguments.is_object() && arguments.contains("max_per_rule") && arguments["max_per_rule"].is_number_integer()) {
                maxPerRule = std::clamp(arguments["max_per_rule"].get<int>(), 0, 500);
            }

            const auto packs = discoverBehaviorPacksUnder(targetFsPath);
            if (packs.empty()) {
                return makeToolErrorResult("No behavior pack directory found at: " + rawPath);
            }

            if (format == "json" && packs.size() > 1) {
                json combined = json::array();
                for (const auto& bp : packs) {
                    std::vector<std::string> cliArgs = {
                        pathToUtf8String(bp),
                        "--format",
                        "json",
                        "--max-per-rule",
                        std::to_string(maxPerRule),
                    };
                    if (!scope.empty()) {
                        cliArgs.push_back("--scope");
                        cliArgs.push_back(scope);
                    }
                    if (includeThirdParty) {
                        cliArgs.push_back("--include-third-party");
                    }
                    const auto res = runHiddenProcess(reviewExe, cliArgs, 60000);
                    json parsed = json::parse(res.stdoutText, nullptr, false);
                    combined.push_back(json{
                        {"behavior_pack", pathToUtf8String(bp)},
                        {"exit_code", res.exitCode},
                        {"report", parsed.is_discarded() ? json(res.stdoutText) : std::move(parsed)},
                        {"stderr", trim(res.stderrText)},
                    });
                }
                return makeToolSuccessResult(combined.dump(2));
            }

            std::ostringstream combinedOut;
            bool anyFailed = false;
            for (std::size_t idx = 0; idx < packs.size(); ++idx) {
                const auto& bp = packs[idx];
                std::vector<std::string> cliArgs = {
                    pathToUtf8String(bp),
                    "--format",
                    format,
                    "--max-per-rule",
                    std::to_string(maxPerRule),
                };
                if (!scope.empty()) {
                    cliArgs.push_back("--scope");
                    cliArgs.push_back(scope);
                }
                if (includeThirdParty) {
                    cliArgs.push_back("--include-third-party");
                }
                const auto res = runHiddenProcess(reviewExe, cliArgs, 60000);
                if (packs.size() > 1) {
                    if (idx > 0) {
                        combinedOut << "\n\n---\n\n";
                    }
                    combinedOut << "## Behavior Pack: `" << pathToUtf8String(bp) << "`\n\n";
                }
                if (res.exitCode != 0) {
                    anyFailed = true;
                    combinedOut << "[Error exit " << res.exitCode << "] "
                                << (res.stderrText.empty() ? res.stdoutText : res.stderrText);
                } else {
                    combinedOut << res.stdoutText;
                }
            }
            return anyFailed && packs.size() == 1 ? makeToolErrorResult(combinedOut.str())
                                                  : makeToolSuccessResult(combinedOut.str());
#else
            (void)arguments;
            return makeToolErrorResult("mcdb_python_review is currently supported on Windows x64.");
#endif
        }

        std::optional<json> handleMessage(const json& message) {
            if (!message.is_object() || !message.contains("method")) {
                json id = message.is_object() && message.contains("id") ? message["id"] : nullptr;
                return makeErrorResponse(id, mcp::error_code::invalid_request, "Invalid JSON-RPC request");
            }

            const bool  isNotification = !message.contains("id") || message["id"].is_null();
            json        id             = isNotification ? nullptr : message["id"];
            std::string method         = message.value("method", "");
            json        params         = message.value("params", json::object());

            if (isNotification) {
                return std::nullopt;
            }

            if (method == "initialize") {
                return makeSuccessResponse(
                    id,
                    json{
                        {"protocolVersion", mcp::MCP_VERSION},
                        {"capabilities", {{"tools", json::object()}}},
                        {"serverInfo", {{"name", BridgeName}, {"version", BridgeVersion}}},
                        {"instructions", BridgeSelfGuidingInstructions},
                    }
                );
            }
            if (method == "ping") {
                return makeSuccessResponse(id, json::object());
            }
            if (method == "tools/list") {
                json                     tools = json::array();
                std::vector<std::string> seen;

                // 置顶暴露免 Skill 自引导与后台静默会话管理工具、离线 Python 代码诊断工具
                seen.push_back(SilentSessionToolName);
                tools.push_back(buildSilentSessionToolJson());
                seen.push_back(PythonReviewToolName);
                tools.push_back(buildPythonReviewToolJson());

                for (const auto& tool : mcdk::mcp_tool_definitions::buildAllTools()) {
                    seen.push_back(tool.name);
                    json toolJson = tool.to_json();
                    if (silentInput_ && tool.name == "mc_input" && toolJson.contains("description")
                        && toolJson["description"].is_string()) {
                        toolJson["description"] = toolJson["description"].get<std::string>() + SilentPolicySuffix;
                    }
                    tools.push_back(std::move(toolJson));
                }
                for (const auto& root : projectRoots_) {
                    std::vector<std::string> problems;
                    const auto               declared = mcdk::plugin_host::detail::declaredMcpTools(root, &problems);
                    for (const auto& problem : problems) {
                        std::cerr << "[mcdb_stdio_bridge] 插件工具未列出：" << problem << std::endl;
                    }
                    for (const auto& tool : declared) {
                        if (std::find(seen.begin(), seen.end(), tool.name) == seen.end()) {
                            seen.push_back(tool.name);
                            tools.push_back(tool.to_json());
                        }
                    }
                }
                return makeSuccessResponse(id, json{{"tools", tools}});
            }
            if (method == "tools/call") {
                if (!params.is_object() || !params.contains("name")) {
                    return makeErrorResponse(id, mcp::error_code::invalid_params, "Missing 'name' parameter");
                }
                std::string toolName  = params.value("name", "");
                json        arguments = params.value("arguments", json::object());

                if (toolName == SilentSessionToolName) {
                    return makeSuccessResponse(id, handleSilentSessionTool(arguments));
                }
                if (toolName == PythonReviewToolName) {
                    return makeSuccessResponse(id, handlePythonReviewTool(arguments));
                }

                if (toolName == "mc_input") {
                    if (const auto blockedReason = enforceSilentMcInputPolicy(arguments); blockedReason.has_value()) {
                        return makeSuccessResponse(
                            id,
                            makeBackendErrorResult(toolName, arguments, "SILENT_POLICY_BLOCKED", *blockedReason, false)
                        );
                    }
                }

                const json requestMeta = params.contains("_meta") && params["_meta"].is_object()
                                           ? params["_meta"]
                                           : json(nullptr);
                auto result = gameClient_.callTool(toolName, arguments, defaultProjectString(), requestMeta);
                if (result.value("isError", false) && !result.contains("structuredContent")) {
                    result =
                        makeBackendErrorResult(toolName, arguments, "BACKEND_UNAVAILABLE", firstTextOf(result), true);
                }
                return makeSuccessResponse(id, std::move(result));
            }
            if (method == "resources/list") {
                return makeSuccessResponse(id, json{{"resources", json::array()}});
            }
            if (method == "resources/templates/list") {
                return makeSuccessResponse(id, json{{"resourceTemplates", json::array()}});
            }
            if (method == "prompts/list") {
                return makeSuccessResponse(id, json{{"prompts", json::array()}});
            }

            return makeErrorResponse(id, mcp::error_code::method_not_found, "Method not found: " + method);
        }

        json handleRemoteSilentSessionTool(
            const std::string& op,
            const std::string& project,
            const std::string& sessionName,
            const std::string& lane,
            int                waitTimeoutSec,
            const json&        arguments
        ) {
            if (op != "start" && op != "status" && op != "stop") {
                return makeToolErrorResult("Unsupported `op`: " + op + " (expected start, status, stop, or guide).");
            }
            if (project.empty()) {
                return makeToolErrorResult(
                    "Parameter `project` (remote host workspace path allowed by `mcdk host-daemon --allow-root`) is "
                    "required in remote bridge mode."
                );
            }
            int daemonPort = daemonPort_;
            if (arguments.is_object() && arguments.contains("daemon_port") && arguments["daemon_port"].is_number_integer()) {
                const int p = arguments["daemon_port"].get<int>();
                if (p > 0 && p <= 65535) {
                    daemonPort = p;
                }
            }

            const std::string baseUrl = "http://" + initialHost_ + ":" + std::to_string(daemonPort);
            httplib::Client   cli(baseUrl);
            cli.set_connection_timeout(RemoteConnectTimeoutSec, 0);
            const int readSec = (op == "start") ? std::max(30, waitTimeoutSec + 15) : 30;
            cli.set_read_timeout(readSec, 0);
            cli.set_write_timeout(RemoteConnectTimeoutSec, 0);

            httplib::Headers headers;
            if (!gameClient_.currentAuthToken().empty()) {
                headers.emplace("Authorization", "Bearer " + gameClient_.currentAuthToken());
            }

            const json reqBody = {
                {"project", project},
                {"session", sessionName},
                {"lane", lane},
                {"wait_timeout_sec", waitTimeoutSec},
            };

            const std::string endpointPath = "/session/" + op;
            const auto        res          = cli.Post(endpointPath, headers, reqBody.dump(), "application/json");
            if (!res) {
                return makeToolErrorResult(
                    "Cannot reach remote `mcdk host-daemon` at " + baseUrl + endpointPath
                    + ". Start `mcdk.exe host-daemon --host 0.0.0.0 --port " + std::to_string(daemonPort)
                    + " --allow-root \"<remote_workspace_parent>\" --token <token>` on the remote Windows machine."
                );
            }

            json parsed = json::parse(res->body, nullptr, false);
            if (res->status / 100 != 2 || !parsed.is_object() || !parsed.value("ok", false)) {
                const std::string detail = parsed.is_object() ? parsed.dump(2) : res->body;
                return makeToolErrorResult(
                    "Remote `mcdk host-daemon` returned HTTP " + std::to_string(res->status) + ":\n" + detail
                );
            }

            const int         remoteMcpPort  = parsed.value("mcp_port", 0);
            const std::string remoteMcpToken = parsed.value("mcp_auth_token", "");
            if (remoteMcpPort > 0 && (op == "start" || op == "status")) {
                gameClient_.retarget(initialHost_, remoteMcpPort, remoteMcpToken);
            }

            parsed["bridge_endpoint"] = gameClient_.currentEndpoint();
            if (op == "start" || op == "status") {
                parsed["bridge_connected"] = gameClient_.probeAlive();
            }
            return makeToolSuccessResult(parsed.dump(2));
        }

        bool                  silentInput_;
        int                   daemonPort_;
        std::string           initialHost_;
        std::vector<fs::path> projectRoots_;
        GameMcpClient         gameClient_;
    };

} // namespace

int main(int argc, char** argv) {
    configureStdioAndUtf8Console();
    BridgeServer server(parseArgs(argc, argv));
    server.run();
    return 0;
}
