#include <mcdk/host_daemon.hpp>

#include <mcdk/mcp_server.hpp>
#include <mcdk/session_file.hpp>

#include <httplib.h>
#include <mcdevtool/utils.h>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <iomanip>
#include <iostream>
#include <random>
#include <sstream>
#include <string>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace mcdk {
    namespace {
        namespace fs = std::filesystem;
        using Json   = nlohmann::ordered_json;

        std::string trimAscii(std::string_view s) {
            while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front()))) {
                s.remove_prefix(1);
            }
            while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) {
                s.remove_suffix(1);
            }
            return std::string(s);
        }

        std::string lowerAscii(std::string s) {
            for (char& ch : s) {
                ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
            }
            return s;
        }

        bool constantTimeEquals(std::string_view a, std::string_view b) noexcept {
            if (b.empty()) {
                return false;
            }
            unsigned char     diff   = a.size() == b.size() ? 0 : 1;
            const std::size_t maxLen = std::max(a.size(), b.size());
            for (std::size_t i = 0; i < maxLen; ++i) {
                const unsigned char ca = i < a.size() ? static_cast<unsigned char>(a[i]) : 0;
                const unsigned char cb = i < b.size() ? static_cast<unsigned char>(b[i]) : 0;
                diff |= static_cast<unsigned char>(ca ^ cb);
            }
            return diff == 0;
        }

        std::string generateRandomHex(std::size_t byteCount = 24) {
            std::random_device rd;
            std::ostringstream oss;
            oss << std::hex << std::setfill('0');
            std::size_t produced = 0;
            while (produced < byteCount) {
                const unsigned int val = rd();
                for (int shift = 0; shift < 32 && produced < byteCount; shift += 8, ++produced) {
                    oss << std::setw(2) << ((val >> shift) & 0xffu);
                }
            }
            return oss.str();
        }

        std::string extractBearer(const httplib::Request& req) {
            auto it = req.headers.find("Authorization");
            if (it == req.headers.end()) {
                return {};
            }
            const std::string val = trimAscii(it->second);
            if (val.size() >= 7 && lowerAscii(val.substr(0, 7)) == "bearer ") {
                return trimAscii(val.substr(7));
            }
            return {};
        }

        fs::path currentSelfExecutable() {
#ifdef _WIN32
            wchar_t     buf[4096]{};
            const DWORD len = GetModuleFileNameW(nullptr, buf, static_cast<DWORD>(std::size(buf)));
            if (len > 0 && len < std::size(buf)) {
                return fs::path(buf);
            }
#endif
            return {};
        }

#ifdef _WIN32
        std::wstring quoteWindowsArg(const std::wstring& arg) {
            if (!arg.empty() && arg.find_first_of(L" \t\n\v\"") == std::wstring::npos) {
                return arg;
            }
            std::wstring out = L"\"";
            for (auto it = arg.begin();; ++it) {
                std::size_t backslashes = 0;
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

        struct SubprocessResult {
            int         exitCode = -1;
            std::string output;
        };

        SubprocessResult invokeSelfSubcommand(const std::vector<std::string>& args, DWORD timeoutMs) {
            SubprocessResult res;
            const fs::path   selfExe = currentSelfExecutable();
            if (selfExe.empty()) {
                res.output = "Cannot resolve mcdk executable path";
                return res;
            }

            std::wstring cmdLine = quoteWindowsArg(selfExe.wstring());
            for (const auto& a : args) {
                cmdLine.push_back(L' ');
                cmdLine.append(quoteWindowsArg(fs::u8path(a).wstring()));
            }

            SECURITY_ATTRIBUTES sa{};
            sa.nLength              = sizeof(sa);
            sa.bInheritHandle       = TRUE;
            HANDLE readPipe         = nullptr;
            HANDLE writePipe        = nullptr;
            if (!CreatePipe(&readPipe, &writePipe, &sa, 0)) {
                res.output = "CreatePipe failed";
                return res;
            }
            SetHandleInformation(readPipe, HANDLE_FLAG_INHERIT, 0);

            STARTUPINFOEXW siEx{};
            siEx.StartupInfo.cb          = sizeof(STARTUPINFOW);
            siEx.StartupInfo.dwFlags     = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
            siEx.StartupInfo.wShowWindow = SW_HIDE;
            siEx.StartupInfo.hStdOutput  = writePipe;
            siEx.StartupInfo.hStdError   = writePipe;
            siEx.StartupInfo.hStdInput   = INVALID_HANDLE_VALUE;

            std::vector<BYTE> attrBuf;
            DWORD             creationFlags = CREATE_NO_WINDOW;
            SIZE_T            attrSize      = 0;
            InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
            if (attrSize > 0) {
                attrBuf.resize(attrSize);
                siEx.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuf.data());
                if (InitializeProcThreadAttributeList(siEx.lpAttributeList, 1, 0, &attrSize)) {
                    if (UpdateProcThreadAttribute(
                            siEx.lpAttributeList,
                            0,
                            PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                            &writePipe,
                            sizeof(HANDLE),
                            nullptr,
                            nullptr
                        )) {
                        siEx.StartupInfo.cb = sizeof(STARTUPINFOEXW);
                        creationFlags |= EXTENDED_STARTUPINFO_PRESENT;
                    } else {
                        DeleteProcThreadAttributeList(siEx.lpAttributeList);
                        siEx.lpAttributeList = nullptr;
                    }
                } else {
                    siEx.lpAttributeList = nullptr;
                }
            }

            PROCESS_INFORMATION  pi{};
            std::vector<wchar_t> mutableCmd(cmdLine.begin(), cmdLine.end());
            mutableCmd.push_back(L'\0');

            const BOOL ok = CreateProcessW(
                selfExe.c_str(),
                mutableCmd.data(),
                nullptr,
                nullptr,
                TRUE,
                creationFlags,
                nullptr,
                nullptr,
                &siEx.StartupInfo,
                &pi
            );
            if (siEx.lpAttributeList) {
                DeleteProcThreadAttributeList(siEx.lpAttributeList);
            }
            CloseHandle(writePipe);
            if (!ok) {
                CloseHandle(readPipe);
                res.output = "CreateProcessW failed";
                return res;
            }

            constexpr std::size_t kMaxCapturedBytes = 4 * 1024 * 1024;
            std::string           captured;
            std::mutex            capMu;
            std::thread           reader([readPipe, &captured, &capMu]() {
                char  chunk[4096];
                DWORD bytesRead = 0;
                while (ReadFile(readPipe, chunk, sizeof(chunk), &bytesRead, nullptr) && bytesRead > 0) {
                    std::lock_guard lk(capMu);
                    if (captured.size() < kMaxCapturedBytes) {
                        const std::size_t room = kMaxCapturedBytes - captured.size();
                        captured.append(chunk, std::min<std::size_t>(bytesRead, room));
                    }
                }
            });

            const DWORD waitState = WaitForSingleObject(pi.hProcess, timeoutMs);
            if (waitState == WAIT_TIMEOUT) {
                TerminateProcess(pi.hProcess, 1);
                CancelIoEx(readPipe, nullptr);
                if (reader.joinable()) {
                    CancelSynchronousIo(reader.native_handle());
                }
                CloseHandle(readPipe);
                if (reader.joinable()) {
                    reader.join();
                }
                std::lock_guard lk(capMu);
                res.exitCode = -2;
                res.output   = "Subcommand timed out\n" + captured;
            } else {
                DWORD code = 1;
                GetExitCodeProcess(pi.hProcess, &code);
                // 子进程已退出，若仍有分离的孙进程残留写端句柄，最多等待 150ms 排空尾随输出即打断读取
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
                CancelIoEx(readPipe, nullptr);
                if (reader.joinable()) {
                    CancelSynchronousIo(reader.native_handle());
                }
                CloseHandle(readPipe);
                if (reader.joinable()) {
                    reader.join();
                }
                std::lock_guard lk(capMu);
                res.exitCode = static_cast<int>(code);
                res.output   = std::move(captured);
            }
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            return res;
        }
#endif
    } // namespace

    bool isProjectWithinAllowedRoots(
        const fs::path&              projectPath,
        const std::vector<fs::path>& allowedRoots
    ) {
        if (projectPath.empty() || allowedRoots.empty()) {
            return false;
        }
        std::error_code ec;
        fs::path        normTarget = fs::weakly_canonical(fs::absolute(projectPath, ec), ec);
        if (ec || normTarget.empty()) {
            return false;
        }
        normTarget = normTarget.lexically_normal();

        auto normalizePart = [](const fs::path& p) -> std::string {
            auto s = MCDevTool::Utils::pathToGenericUtf8(p);
#ifdef _WIN32
            s = lowerAscii(std::move(s));
#endif
            return s;
        };

        std::vector<std::string> targetParts;
        for (const auto& part : normTarget) {
            const auto seg = normalizePart(part);
            if (!seg.empty() && seg != "/" && seg != ".") {
                targetParts.push_back(seg);
            }
        }
        if (targetParts.empty()) {
            return false;
        }

        for (const auto& root : allowedRoots) {
            if (root.empty()) {
                continue;
            }
            std::error_code rootEc;
            fs::path        normRoot = fs::weakly_canonical(fs::absolute(root, rootEc), rootEc);
            if (rootEc || normRoot.empty()) {
                continue;
            }
            normRoot = normRoot.lexically_normal();
            std::vector<std::string> rootParts;
            for (const auto& part : normRoot) {
                const auto seg = normalizePart(part);
                if (!seg.empty() && seg != "/" && seg != ".") {
                    rootParts.push_back(seg);
                }
            }
            if (rootParts.empty() || rootParts.size() > targetParts.size()) {
                continue;
            }
            bool prefixMatch = true;
            for (std::size_t i = 0; i < rootParts.size(); ++i) {
                if (rootParts[i] != targetParts[i]) {
                    prefixMatch = false;
                    break;
                }
            }
            if (prefixMatch) {
                return true;
            }
        }
        return false;
    }

    int runHostDaemon(const HostDaemonOptions& options) {
#ifndef _WIN32
        (void)options;
        std::cerr << "mcdk host-daemon currently requires Windows x64.\n";
        return 1;
#else
        std::vector<fs::path> allowed = options.allowedRoots;
        if (allowed.empty()) {
            std::error_code ec;
            allowed.push_back(fs::current_path(ec));
        }

        std::string effectiveToken = trimAscii(options.authToken);
        if (effectiveToken.empty()) {
            if (const char* envTok = std::getenv("MCDK_MCP_TOKEN"); envTok && *envTok) {
                effectiveToken = trimAscii(envTok);
            }
        }
        const bool isLoopback = isLoopbackMcpHost(options.host);
        bool       autoToken  = false;
        if (effectiveToken.empty() && !isLoopback) {
            effectiveToken = generateRandomHex();
            autoToken      = true;
        }

        httplib::Server srv;

        auto verifyAuthAndOrigin = [&](const httplib::Request& req, httplib::Response& res) -> bool {
            if (auto orig = req.headers.find("Origin"); orig != req.headers.end() && !orig->second.empty()) {
                res.status = 403;
                res.set_content("{\"ok\":false,\"error\":\"Forbidden browser Origin\"}", "application/json");
                return false;
            }
            if (!effectiveToken.empty()) {
                const std::string given = extractBearer(req);
                if (!constantTimeEquals(given, effectiveToken)) {
                    res.status = 401;
                    res.set_header("WWW-Authenticate", "Bearer");
                    res.set_content("{\"ok\":false,\"error\":\"Unauthorized\"}", "application/json");
                    return false;
                }
            }
            return true;
        };

        auto validateProjectParam = [&](const Json& body, fs::path& outProject, httplib::Response& res) -> bool {
            const std::string rawProj = body.is_object() ? trimAscii(body.value("project", "")) : "";
            if (rawProj.empty()) {
                res.status = 400;
                res.set_content("{\"ok\":false,\"error\":\"Missing 'project' path\"}", "application/json");
                return false;
            }
            const fs::path candidate = fs::u8path(rawProj);
            std::error_code ec;
            if (!fs::exists(candidate, ec) || !fs::is_directory(candidate, ec)) {
                res.status = 404;
                res.set_content(
                    Json{{"ok", false}, {"error", "Project directory does not exist on remote host: " + rawProj}}.dump(),
                    "application/json"
                );
                return false;
            }
            if (!isProjectWithinAllowedRoots(candidate, allowed)) {
                res.status = 403;
                res.set_content(
                    Json{{"ok", false}, {"error", "Project path is outside host-daemon --allow-root whitelist"}}.dump(),
                    "application/json"
                );
                return false;
            }
            outProject = fs::weakly_canonical(candidate, ec);
            return true;
        };

        auto collectSessionsJson = [](const fs::path& projectPath, const std::string& targetSession) -> Json {
            Json arr = Json::array();
            for (const auto& rec : listSessionRecords(projectPath)) {
                Json item          = sessionRecordToJson(rec);
                item["alive"]      = isSessionAlive(rec);
                item["effectiveState"] = effectiveSessionState(rec);
                if (targetSession.empty() || rec.name == targetSession) {
                    arr.push_back(std::move(item));
                }
            }
            return arr;
        };

        srv.Get("/health", [&](const httplib::Request& req, httplib::Response& res) {
            if (!verifyAuthAndOrigin(req, res)) {
                return;
            }
            res.status = 200;
            res.set_content(
                Json{{"ok", true}, {"service", "mcdk-host-daemon"}, {"auth_enabled", !effectiveToken.empty()}}.dump(),
                "application/json"
            );
        });

        srv.Post("/session/list", [&](const httplib::Request& req, httplib::Response& res) {
            if (!verifyAuthAndOrigin(req, res)) {
                return;
            }
            const auto body = Json::parse(req.body.empty() ? "{}" : req.body, nullptr, false);
            fs::path   projectPath;
            if (!validateProjectParam(body, projectPath, res)) {
                return;
            }
            res.status = 200;
            res.set_content(
                Json{{"ok", true},
                     {"project", MCDevTool::Utils::pathToGenericUtf8(projectPath)},
                     {"sessions", collectSessionsJson(projectPath, "")}}
                    .dump(2),
                "application/json"
            );
        });

        srv.Post("/session/status", [&](const httplib::Request& req, httplib::Response& res) {
            if (!verifyAuthAndOrigin(req, res)) {
                return;
            }
            const auto body = Json::parse(req.body.empty() ? "{}" : req.body, nullptr, false);
            fs::path   projectPath;
            if (!validateProjectParam(body, projectPath, res)) {
                return;
            }
            const std::string sessionName = body.is_object() ? trimAscii(body.value("session", "mcdb_ai")) : "mcdb_ai";
            const auto        recOpt      = readSessionRecord(sessionRecordPath(projectPath, sessionName));
            Json              out         = {
                {"ok", true},
                {"project", MCDevTool::Utils::pathToGenericUtf8(projectPath)},
                {"session", sessionName},
                {"sessions", collectSessionsJson(projectPath, "")},
            };
            if (recOpt && isSessionAlive(*recOpt)) {
                out["alive"]          = true;
                out["state"]          = effectiveSessionState(*recOpt);
                out["mcp_port"]       = recOpt->mcpPort;
                out["mcp_auth_token"] = recOpt->mcpAuthToken;
            } else {
                out["alive"] = false;
            }
            res.status = 200;
            res.set_content(out.dump(2), "application/json");
        });

        srv.Post("/session/start", [&](const httplib::Request& req, httplib::Response& res) {
            if (!verifyAuthAndOrigin(req, res)) {
                return;
            }
            const auto body = Json::parse(req.body.empty() ? "{}" : req.body, nullptr, false);
            fs::path   projectPath;
            if (!validateProjectParam(body, projectPath, res)) {
                return;
            }
            std::string sessionName = body.is_object() ? trimAscii(body.value("session", "mcdb_ai")) : "mcdb_ai";
            if (!isValidSessionName(sessionName)) {
                res.status = 400;
                res.set_content("{\"ok\":false,\"error\":\"Invalid session name\"}", "application/json");
                return;
            }
            std::string lane = body.is_object() ? trimAscii(body.value("lane", "worlds")) : "worlds";
            if (lane != "worlds" && lane != "full" && lane != "addons") {
                lane = "worlds";
            }
            int waitTimeoutSec = 90;
            if (body.is_object() && body.contains("wait_timeout_sec") && body["wait_timeout_sec"].is_number_integer()) {
                waitTimeoutSec = std::clamp(body["wait_timeout_sec"].get<int>(), 10, 300);
            }
            const int idleSec = std::max(0, options.defaultIdleTimeout);

            const std::string projUtf8 = MCDevTool::Utils::pathToUtf8(projectPath);
            std::vector<std::string> runArgs = {
                "run",
                "--project",
                projUtf8,
                "--session",
                sessionName,
                "--lane",
                lane,
                "--detach",
                "--reuse",
                "--background",
            };
            if (idleSec > 0) {
                runArgs.push_back("--idle-timeout");
                runArgs.push_back(std::to_string(idleSec));
            }
            if (!isLoopback) {
                runArgs.push_back("--set");
                runArgs.push_back("mcp_server_config.server_ip=0.0.0.0");
            }
            if (!effectiveToken.empty()) {
                runArgs.push_back("--set");
                runArgs.push_back("mcp_server_config.auth_token=" + effectiveToken);
            }

            const auto runOut = invokeSelfSubcommand(runArgs, 30000);
            if (runOut.exitCode != 0) {
                res.status = 500;
                res.set_content(
                    Json{{"ok", false},
                         {"error", "Failed to start remote background session"},
                         {"exit_code", runOut.exitCode},
                         {"output", trimAscii(runOut.output)}}
                        .dump(2),
                    "application/json"
                );
                return;
            }

            const auto waitOut = invokeSelfSubcommand(
                {"wait", "--project", projUtf8, "--session", sessionName, "--timeout", std::to_string(waitTimeoutSec)},
                static_cast<DWORD>((waitTimeoutSec + 10) * 1000)
            );

            const auto recOpt = readSessionRecord(sessionRecordPath(projectPath, sessionName));
            const bool alive  = recOpt.has_value() && isSessionAlive(*recOpt);
            if (waitOut.exitCode != 0 && !alive) {
                res.status = 504;
                res.set_content(
                    Json{{"ok", false},
                         {"error", "Remote session started but waiting for world entry timed out"},
                         {"exit_code", waitOut.exitCode},
                         {"output", trimAscii(waitOut.output)}}
                        .dump(2),
                    "application/json"
                );
                return;
            }

            res.status = 200;
            res.set_content(
                Json{
                    {"ok", true},
                    {"session", sessionName},
                    {"project", MCDevTool::Utils::pathToGenericUtf8(projectPath)},
                    {"lane", lane},
                    {"alive", alive},
                    {"state", recOpt ? effectiveSessionState(*recOpt) : "unknown"},
                    {"mcp_port", recOpt ? recOpt->mcpPort : 0},
                    {"mcp_auth_token", recOpt ? recOpt->mcpAuthToken : effectiveToken},
                    {"ready_count", recOpt ? recOpt->readyCount : 0},
                }
                    .dump(2),
                "application/json"
            );
        });

        srv.Post("/session/stop", [&](const httplib::Request& req, httplib::Response& res) {
            if (!verifyAuthAndOrigin(req, res)) {
                return;
            }
            const auto body = Json::parse(req.body.empty() ? "{}" : req.body, nullptr, false);
            fs::path   projectPath;
            if (!validateProjectParam(body, projectPath, res)) {
                return;
            }
            const std::string sessionName = body.is_object() ? trimAscii(body.value("session", "mcdb_ai")) : "mcdb_ai";
            const std::string projUtf8    = MCDevTool::Utils::pathToUtf8(projectPath);
            const auto        stopOut =
                invokeSelfSubcommand({"stop", "--project", projUtf8, "--session", sessionName}, 25000);
            res.status = stopOut.exitCode == 0 ? 200 : 500;
            res.set_content(
                Json{
                    {"ok", stopOut.exitCode == 0},
                    {"session", sessionName},
                    {"project", MCDevTool::Utils::pathToGenericUtf8(projectPath)},
                    {"exit_code", stopOut.exitCode},
                    {"output", trimAscii(stopOut.output)},
                }
                    .dump(2),
                "application/json"
            );
        });

        std::cout << "[MCDK] [HostDaemon] Listening on " << options.host << ":" << options.port << "\n";
        for (const auto& r : allowed) {
            std::cout << "[MCDK] [HostDaemon] Allowed root: " << MCDevTool::Utils::pathToGenericUtf8(r) << "\n";
        }
        if (autoToken) {
            std::cout << "[MCDK] [HostDaemon] Auto-generated Bearer token: " << effectiveToken << "\n";
        } else if (!effectiveToken.empty()) {
            std::cout << "[MCDK] [HostDaemon] Bearer token authentication enabled\n";
        }
        std::cout.flush();

        if (!srv.listen(options.host.c_str(), options.port)) {
            std::cerr << "[MCDK] [HostDaemon] Failed to bind " << options.host << ":" << options.port << "\n";
            return 1;
        }
        return 0;
#endif
    }

} // namespace mcdk
