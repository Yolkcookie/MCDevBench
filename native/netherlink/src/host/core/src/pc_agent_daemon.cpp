#include "netherlink/host/pc_agent_daemon.hpp"

#include "netherlink/agent/mod_store.hpp"
#include "netherlink/agent/pc_link.hpp"
#include "netherlink/common/bytes.hpp"
#include "netherlink/common/file_tree.hpp"
#include "netherlink/host/control.hpp"
#include "netherlink/host/local_machine.hpp"
#include "netherlink/link/endpoint.hpp"
#include "netherlink/link/transport_registry.hpp"

#include <asio.hpp>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <array>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <ctime>
#include <deque>
#include <fstream>
#include <iomanip>
#include <list>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <thread>
#include <utility>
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

namespace nl::host {

namespace {

namespace fs = std::filesystem;
using json   = nlohmann::json;
using Clock  = std::chrono::steady_clock;

constexpr const char* kManagedSessionName = "nlk_remote_pc";
constexpr int         kDefaultHubPort     = 47120;

std::int64_t unixMillis() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch()
    )
        .count();
}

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

std::string urlDecode(std::string_view input) {
    std::string out;
    out.reserve(input.size());
    for (std::size_t i = 0; i < input.size(); ++i) {
        if (input[i] == '%' && i + 2 < input.size()) {
            auto hexVal = [](char c) -> int {
                if (c >= '0' && c <= '9') return c - '0';
                if (c >= 'a' && c <= 'f') return c - 'a' + 10;
                if (c >= 'A' && c <= 'F') return c - 'A' + 10;
                return -1;
            };
            const int hi = hexVal(input[i + 1]);
            const int lo = hexVal(input[i + 2]);
            if (hi >= 0 && lo >= 0) {
                out.push_back(static_cast<char>((hi << 4) | lo));
                i += 2;
                continue;
            }
        } else if (input[i] == '+') {
            out.push_back(' ');
            continue;
        }
        out.push_back(input[i]);
    }
    return out;
}

json readJson(const fs::path& file) {
    std::ifstream in(file, std::ios::binary);
    return in ? json::parse(in, nullptr, false) : json();
}

bool writeJson(const fs::path& file, const json& value) {
    std::error_code ec;
    fs::create_directories(file.parent_path(), ec);
    auto tmp = file;
    tmp += ".tmp";
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        out << value.dump(2);
        if (!out) {
            return false;
        }
    }
    for (int attempt = 0; attempt < 15; ++attempt) {
        fs::rename(tmp, file, ec);
        if (!ec) {
            return true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return false;
}

std::string normalizeHostToEndpointUri(std::string_view rawHost) {
    std::string text = trimAscii(rawHost);
    if (text.empty()) {
        return {};
    }
    if (text.rfind("nl+tcp://", 0) == 0 || text.rfind("nl+relay://", 0) == 0) {
        return text;
    }
    if (text.rfind("tcp://", 0) == 0) {
        text = "nl+" + text;
        return text;
    }
    if (text.rfind("http://", 0) == 0) {
        text = text.substr(7);
    }
    while (!text.empty() && text.back() == '/') {
        text.pop_back();
    }
    // 判断是否已带端口
    bool hasPort = false;
    if (!text.empty() && text.front() == '[') {
        const auto close = text.find(']');
        if (close != std::string::npos && close + 1 < text.size() && text[close + 1] == ':') {
            hasPort = true;
        }
    } else {
        const auto firstColon = text.find(':');
        const auto lastColon  = text.rfind(':');
        if (firstColon != std::string::npos && firstColon == lastColon) {
            hasPort = true;
        }
    }
    if (!hasPort) {
        text += ":" + std::to_string(kDefaultHubPort);
    }
    return "nl+tcp://" + text;
}

#ifdef _WIN32
fs::path currentExecutableDir() {
    wchar_t     buf[4096]{};
    const DWORD len = GetModuleFileNameW(nullptr, buf, static_cast<DWORD>(std::size(buf)));
    if (len > 0 && len < std::size(buf)) {
        return fs::path(buf).parent_path();
    }
    return {};
}

fs::path locateSiblingFile(const fs::path& explicitPath, std::string_view fileName) {
    std::error_code ec;
    if (!explicitPath.empty() && fs::exists(explicitPath, ec)) {
        return explicitPath;
    }
    const fs::path selfDir = currentExecutableDir();
    if (!selfDir.empty()) {
        const fs::path direct = selfDir / pathFromUtf8(std::string(fileName));
        if (fs::exists(direct, ec)) {
            return direct;
        }
        // 兼容开发构建树 native/netherlink/build/... -> bin/native/windows/x64/
        fs::path cur = selfDir;
        for (int i = 0; i < 6 && !cur.empty(); ++i) {
            const fs::path candidate = cur / "bin" / "native" / "windows" / "x64" / pathFromUtf8(std::string(fileName));
            if (fs::exists(candidate, ec)) {
                return candidate;
            }
            const auto parent = cur.parent_path();
            if (parent == cur) {
                break;
            }
            cur = parent;
        }
    }
    return {};
}

bool isWinProcessAlive(std::uint32_t pid) {
    if (pid == 0) {
        return false;
    }
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(pid));
    if (!h) {
        return false;
    }
    DWORD      code = 0;
    const BOOL ok   = GetExitCodeProcess(h, &code);
    CloseHandle(h);
    return ok && code == STILL_ACTIVE;
}

std::wstring quoteWinArg(const std::wstring& arg) {
    if (!arg.empty() && arg.find_first_of(L" \t\n\v\"") == std::wstring::npos) {
        return arg;
    }
    std::wstring out = L"\"";
    for (auto it = arg.begin();; ++it) {
        std::size_t bs = 0;
        while (it != arg.end() && *it == L'\\') {
            ++it;
            ++bs;
        }
        if (it == arg.end()) {
            out.append(bs * 2, L'\\');
            break;
        }
        if (*it == L'"') {
            out.append(bs * 2 + 1, L'\\');
            out.push_back(L'"');
        } else {
            out.append(bs, L'\\');
            out.push_back(*it);
        }
    }
    out.push_back(L'"');
    return out;
}

struct SubprocOut {
    int         exitCode = -1;
    std::string text;
};

SubprocOut runHiddenWinProcess(const fs::path& exe, const std::vector<std::string>& args, DWORD timeoutMs) {
    SubprocOut out;
    if (exe.empty()) {
        out.text = "Executable path is empty";
        return out;
    }
    std::wstring cmd = quoteWinArg(exe.wstring());
    for (const auto& a : args) {
        cmd.push_back(L' ');
        cmd.append(quoteWinArg(pathFromUtf8(a).wstring()));
    }

    SECURITY_ATTRIBUTES sa{};
    sa.nLength        = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE rPipe      = nullptr;
    HANDLE wPipe      = nullptr;
    if (!CreatePipe(&rPipe, &wPipe, &sa, 0)) {
        out.text = "CreatePipe failed";
        return out;
    }
    SetHandleInformation(rPipe, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOEXW siEx{};
    siEx.StartupInfo.cb          = sizeof(STARTUPINFOW);
    siEx.StartupInfo.dwFlags     = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    siEx.StartupInfo.wShowWindow = SW_HIDE;
    siEx.StartupInfo.hStdOutput  = wPipe;
    siEx.StartupInfo.hStdError   = wPipe;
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
                    &wPipe,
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
    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(L'\0');

    const BOOL ok = CreateProcessW(
        exe.c_str(), buf.data(), nullptr, nullptr, TRUE, creationFlags, nullptr, nullptr, &siEx.StartupInfo, &pi
    );
    if (siEx.lpAttributeList) {
        DeleteProcThreadAttributeList(siEx.lpAttributeList);
    }
    CloseHandle(wPipe);
    if (!ok) {
        CloseHandle(rPipe);
        out.text = "CreateProcessW failed";
        return out;
    }

    constexpr std::size_t kMaxCapturedBytes = 4 * 1024 * 1024;
    std::mutex            capMu;
    std::thread           reader([rPipe, &out, &capMu]() {
        char  chunk[4096];
        DWORD nRead = 0;
        while (ReadFile(rPipe, chunk, sizeof(chunk), &nRead, nullptr) && nRead > 0) {
            std::lock_guard lk(capMu);
            if (out.text.size() < kMaxCapturedBytes) {
                const std::size_t room = kMaxCapturedBytes - out.text.size();
                out.text.append(chunk, std::min<std::size_t>(nRead, room));
            }
        }
    });

    if (WaitForSingleObject(pi.hProcess, timeoutMs) == WAIT_TIMEOUT) {
        TerminateProcess(pi.hProcess, 1);
        CancelIoEx(rPipe, nullptr);
        if (reader.joinable()) {
            CancelSynchronousIo(reader.native_handle());
        }
        CloseHandle(rPipe);
        if (reader.joinable()) {
            reader.join();
        }
        out.exitCode = -2;
    } else {
        DWORD code = 1;
        GetExitCodeProcess(pi.hProcess, &code);
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
        CancelIoEx(rPipe, nullptr);
        if (reader.joinable()) {
            CancelSynchronousIo(reader.native_handle());
        }
        CloseHandle(rPipe);
        if (reader.joinable()) {
            reader.join();
        }
        out.exitCode = static_cast<int>(code);
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return out;
}

// 动态加载同目录 mcdk-api.dll 以复用 WGC/DWM 无落盘后台截帧与静默 Post 输入投递
class McdkApiDynamicBridge {
public:
    using CaptureFn       = int (*)(unsigned int, unsigned int, unsigned char*, std::size_t, int*) noexcept;
    using InputFn         = int (*)(unsigned int, const char*) noexcept;
    using CaptureAudioFn  = int (*)(unsigned int, unsigned char*, std::size_t, int*) noexcept;
    using AudioShutdownFn = void (*)() noexcept;

    explicit McdkApiDynamicBridge(const fs::path& dllPath) {
        if (dllPath.empty()) {
            return;
        }
        module_ = LoadLibraryW(dllPath.c_str());
        if (module_) {
            captureFn_      = reinterpret_cast<CaptureFn>(GetProcAddress(module_, "mcdk_api_pc_capture_jpeg"));
            inputFn_        = reinterpret_cast<InputFn>(GetProcAddress(module_, "mcdk_api_pc_post_input_json"));
            captureAudioFn_ = reinterpret_cast<CaptureAudioFn>(
                GetProcAddress(module_, "mcdk_api_pc_capture_audio_adpcm")
            );
            audioShutdownFn_ = reinterpret_cast<AudioShutdownFn>(
                GetProcAddress(module_, "mcdk_api_pc_audio_shutdown")
            );
        }
    }

    ~McdkApiDynamicBridge() {
        if (audioShutdownFn_) {
            // 先回收 mcdk-api 内的 WASAPI 音频线程，再卸载 DLL，避免 DllMain 持有 Loader Lock 时 join 死锁
            audioShutdownFn_();
        }
        if (module_) {
            FreeLibrary(module_);
        }
    }

    McdkApiDynamicBridge(const McdkApiDynamicBridge&)            = delete;
    McdkApiDynamicBridge& operator=(const McdkApiDynamicBridge&) = delete;

    [[nodiscard]] bool available() const noexcept { return captureFn_ != nullptr && inputFn_ != nullptr; }

    struct CapturedJpeg {
        Bytes jpeg;
        int   width      = 0;
        int   height     = 0;
        int   fullWidth  = 0;
        int   fullHeight = 0;
    };

    std::optional<CapturedJpeg> capture(unsigned int pid, unsigned int maxHeight) const {
        if (!captureFn_ || pid == 0) {
            return std::nullopt;
        }
        std::vector<unsigned char> buf(6U * 1024U * 1024U);
        int                        dims[4]{0, 0, 0, 0};
        const int                  len = captureFn_(pid, maxHeight, buf.data(), buf.size(), dims);
        if (len <= 0 || static_cast<std::size_t>(len) > buf.size()) {
            return std::nullopt;
        }
        CapturedJpeg out;
        out.jpeg.assign(buf.begin(), buf.begin() + len);
        out.width      = dims[0] > 0 ? dims[0] : 960;
        out.height     = dims[1] > 0 ? dims[1] : 540;
        out.fullWidth  = dims[2] > 0 ? dims[2] : out.width;
        out.fullHeight = dims[3] > 0 ? dims[3] : out.height;
        return out;
    }

    bool postInput(unsigned int pid, const json& cmd) const {
        if (!inputFn_ || pid == 0) {
            return false;
        }
        const std::string dump = cmd.dump(-1, ' ', false, json::error_handler_t::replace);
        return inputFn_(pid, dump.c_str()) == 1;
    }

    struct CapturedAudioAdpcm {
        Bytes adpcm;
        int   sampleRate   = 48000;
        int   channels     = 2;
        int   sampleFrames = 0;
    };

    std::optional<CapturedAudioAdpcm> captureAudio(unsigned int pid) const {
        if (!captureAudioFn_ || pid == 0) {
            return std::nullopt;
        }
        unsigned char buf[2048]{};
        int           meta[3]{0, 0, 0};
        const int     len = captureAudioFn_(pid, buf, sizeof(buf), meta);
        if (len <= 8 || static_cast<std::size_t>(len) > sizeof(buf)) {
            return std::nullopt;
        }
        CapturedAudioAdpcm out;
        out.adpcm.assign(buf, buf + len);
        out.sampleRate   = meta[0] > 0 ? meta[0] : 48000;
        out.channels     = meta[1] > 0 ? meta[1] : 2;
        out.sampleFrames = meta[2] > 0 ? meta[2] : (len - 8);
        return out;
    }

private:
    HMODULE         module_          = nullptr;
    CaptureFn       captureFn_       = nullptr;
    InputFn         inputFn_         = nullptr;
    CaptureAudioFn  captureAudioFn_  = nullptr;
    AudioShutdownFn audioShutdownFn_ = nullptr;
};
#endif

// 轻量同步本地 Streamable HTTP MCP 客户端（仅连接 127.0.0.1:<mcpPort>/mcp，在工作线程调用，不阻塞 io_context）
class LocalMcpClient {
public:
    Result<json> callTool(
        int                       port,
        const std::string&        authToken,
        const std::string&        toolName,
        const json&               arguments,
        std::chrono::milliseconds timeout
    ) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (port <= 0) {
            return makeError(ErrorCode::game_not_running, "Local mcdk MCP port is not ready");
        }
        if (port != port_ || authToken != authToken_) {
            port_      = port;
            authToken_ = authToken;
            sessionId_.clear();
        }
        if (sessionId_.empty()) {
            if (auto initRes = initializeLocked(timeout); !initRes) {
                return std::move(initRes).error();
            }
        }
        auto res = postToolLocked(toolName, arguments, timeout);
        if (!res && (lastStatus_ == 400 || lastStatus_ == 404 || res.error().code == ErrorCode::device_offline)) {
            sessionId_.clear();
            if (auto initRes = initializeLocked(timeout); !initRes) {
                return std::move(initRes).error();
            }
            res = postToolLocked(toolName, arguments, timeout);
        }
        return res;
    }

    void reset() {
        std::lock_guard<std::mutex> lock(mutex_);
        sessionId_.clear();
        port_ = 0;
    }

private:
    struct HttpReply {
        int                               status = 0;
        std::map<std::string, std::string> headers;
        std::string                       body;
    };

    Result<HttpReply> rawPostLocked(const std::string& body, std::chrono::milliseconds timeout) {
        lastStatus_ = 0;
        try {
            asio::io_context        io;
            asio::ip::tcp::socket   sock(io);
            asio::steady_timer      timer(io);
            bool                    timedOut = false;
            asio::error_code        opEc;

            timer.expires_after(timeout);
            timer.async_wait([&](const asio::error_code& ec) {
                if (!ec) {
                    timedOut = true;
                    asio::error_code ignored;
                    sock.close(ignored);
                }
            });

            const asio::ip::tcp::endpoint ep(asio::ip::address_v4::loopback(), static_cast<std::uint16_t>(port_));
            bool connected = false;
            sock.async_connect(ep, [&](const asio::error_code& ec) {
                opEc      = ec;
                connected = !ec;
            });
            io.run();
            if (timedOut) {
                return makeError(ErrorCode::timeout, "Timed out connecting to local mcdk MCP");
            }
            if (!connected || opEc) {
                return makeError(ErrorCode::game_not_running, "Cannot connect to local mcdk MCP");
            }

            std::ostringstream req;
            req << "POST /mcp HTTP/1.1\r\n"
                << "Host: 127.0.0.1:" << port_ << "\r\n"
                << "Content-Type: application/json\r\n"
                << "Connection: close\r\n";
            if (!authToken_.empty()) {
                req << "Authorization: Bearer " << authToken_ << "\r\n";
            }
            if (!sessionId_.empty()) {
                req << "Mcp-Session-Id: " << sessionId_ << "\r\n";
            }
            req << "Content-Length: " << body.size() << "\r\n\r\n" << body;
            const std::string reqStr = req.str();

            io.restart();
            asio::async_write(sock, asio::buffer(reqStr), [&](const asio::error_code& ec, std::size_t) { opEc = ec; });
            io.run();
            if (timedOut || opEc) {
                return makeError(timedOut ? ErrorCode::timeout : ErrorCode::device_offline, "Failed writing to local mcdk MCP");
            }

            std::string rawResp;
            char        readBuf[8192];
            for (;;) {
                io.restart();
                std::size_t n = 0;
                sock.async_read_some(asio::buffer(readBuf), [&](const asio::error_code& ec, std::size_t bytes) {
                    opEc = ec;
                    n    = bytes;
                });
                io.run();
                if (n > 0) {
                    rawResp.append(readBuf, n);
                }
                if (timedOut) {
                    return makeError(ErrorCode::timeout, "Timed out waiting for local mcdk MCP response");
                }
                if (opEc) {
                    break;
                }
            }
            timer.cancel();

            const auto hdrEnd = rawResp.find("\r\n\r\n");
            if (hdrEnd == std::string::npos) {
                return makeError(ErrorCode::protocol_error, "Malformed HTTP response from local mcdk MCP");
            }

            HttpReply          reply;
            std::istringstream hdrStream(rawResp.substr(0, hdrEnd));
            std::string        statusLine;
            std::getline(hdrStream, statusLine);
            {
                std::istringstream ls(statusLine);
                std::string        httpVer;
                ls >> httpVer >> reply.status;
            }
            for (std::string line; std::getline(hdrStream, line);) {
                if (!line.empty() && line.back() == '\r') {
                    line.pop_back();
                }
                const auto colon = line.find(':');
                if (colon != std::string::npos) {
                    reply.headers[lowerAscii(trimAscii(line.substr(0, colon)))] = trimAscii(line.substr(colon + 1));
                }
            }
            reply.body  = rawResp.substr(hdrEnd + 4);
            lastStatus_ = reply.status;
            return reply;
        } catch (const std::exception& exc) {
            return makeError(ErrorCode::internal_error, exc.what());
        }
    }

    Result<void> initializeLocked(std::chrono::milliseconds timeout) {
        const json initReq = {
            {"jsonrpc", "2.0"},
            {"id", nextId_++},
            {"method", "initialize"},
            {"params",
             {{"protocolVersion", "2025-03-26"},
              {"capabilities", json::object()},
              {"clientInfo", {{"name", "nlk-pc-agent"}, {"version", "1.6.1"}}}}}
        };
        auto res = rawPostLocked(initReq.dump(), timeout);
        if (!res) {
            return std::move(res).error();
        }
        if (res.value().status / 100 != 2) {
            return makeError(ErrorCode::protocol_error, "Local mcdk MCP initialize HTTP " + std::to_string(res.value().status));
        }
        const auto sidIt = res.value().headers.find("mcp-session-id");
        if (sidIt == res.value().headers.end() || sidIt->second.empty()) {
            return makeError(ErrorCode::protocol_error, "Local mcdk MCP returned no Mcp-Session-Id");
        }
        sessionId_ = sidIt->second;
        (void)rawPostLocked(json{{"jsonrpc", "2.0"}, {"method", "notifications/initialized"}}.dump(), timeout);
        return {};
    }

    Result<json> postToolLocked(
        const std::string&        toolName,
        const json&               arguments,
        std::chrono::milliseconds timeout
    ) {
        const json req = {
            {"jsonrpc", "2.0"},
            {"id", nextId_++},
            {"method", "tools/call"},
            {"params", {{"name", toolName}, {"arguments", arguments}}}
        };
        auto res = rawPostLocked(req.dump(-1, ' ', false, json::error_handler_t::replace), timeout);
        if (!res) {
            return std::move(res).error();
        }
        if (res.value().status / 100 != 2) {
            return makeError(ErrorCode::device_offline, "Local mcdk MCP HTTP " + std::to_string(res.value().status));
        }
        const auto parsed = json::parse(res.value().body, nullptr, false);
        if (!parsed.is_object()) {
            return makeError(ErrorCode::protocol_error, "Invalid JSON from local mcdk MCP");
        }
        if (parsed.contains("error") && parsed["error"].is_object()) {
            return makeError(ErrorCode::internal_error, parsed["error"].value("message", "MCP tool error"));
        }
        return parsed.value("result", json::object());
    }

    std::mutex  mutex_;
    int         port_       = 0;
    int         lastStatus_ = 0;
    int         nextId_     = 1;
    std::string authToken_;
    std::string sessionId_;
};

std::string extractFirstMcpText(const json& toolResult) {
    if (toolResult.is_object() && toolResult.contains("content") && toolResult["content"].is_array()
        && !toolResult["content"].empty()) {
        const auto& first = toolResult["content"][0];
        if (first.is_object() && first.contains("text") && first["text"].is_string()) {
            return first["text"].get<std::string>();
        }
    }
    return {};
}

// 构造在游戏 Python 2.7 / 3 环境中执行代码并结构化返回 {ok, value, repr, type, stdout, stderr, exception} 的包装脚本
std::string buildNlkPythonExecWrapper(const std::string& userCode) {
    const std::string codeLiteral = json(userCode).dump();
    std::ostringstream py;
    py << "def __nlk_exec_wrap():\n"
       << "    import sys, json, traceback\n"
       << "    try:\n"
       << "        import StringIO as _sio\n"
       << "    except ImportError:\n"
       << "        import io as _sio\n"
       << "    _code = " << codeLiteral << "\n"
       << "    _out = _sio.StringIO()\n"
       << "    _err = _sio.StringIO()\n"
       << "    _old_out, _old_err = sys.stdout, sys.stderr\n"
       << "    _g = globals()\n"
       << "    _res = {'ok': True, 'value': None, 'repr': 'None', 'type': 'NoneType', 'stdout': '', 'stderr': '', 'exception': None}\n"
       << "    try:\n"
       << "        sys.stdout, sys.stderr = _out, _err\n"
       << "        try:\n"
       << "            _compiled = compile(_code, '<nlk_exec>', 'eval')\n"
       << "            _val = eval(_compiled, _g, _g)\n"
       << "        except SyntaxError:\n"
       << "            _compiled = compile(_code, '<nlk_exec>', 'exec')\n"
       << "            exec(_compiled, _g, _g)\n"
       << "            _val = _g.get('__result__', None)\n"
       << "        _res['repr'] = repr(_val)\n"
       << "        _res['type'] = type(_val).__name__\n"
       << "        try:\n"
       << "            json.dumps(_val)\n"
       << "            _res['value'] = _val\n"
       << "        except Exception:\n"
       << "            _res['value'] = repr(_val)\n"
       << "    except BaseException:\n"
       << "        _ei = sys.exc_info()\n"
       << "        _res['ok'] = False\n"
       << "        _res['exception'] = {\n"
       << "            'type': _ei[0].__name__ if _ei[0] else 'Exception',\n"
       << "            'message': str(_ei[1]),\n"
       << "            'traceback': ''.join(traceback.format_exception(_ei[0], _ei[1], _ei[2]))\n"
       << "        }\n"
       << "    finally:\n"
       << "        sys.stdout, sys.stderr = _old_out, _old_err\n"
       << "        _res['stdout'] = _out.getvalue()\n"
       << "        _res['stderr'] = _err.getvalue()\n"
       << "    return json.dumps(_res)\n"
       << "return __nlk_exec_wrap()\n";
    return py.str();
}

#ifdef _WIN32
// 远程 PC 实时画面推流通道（kind == "screen.stream"）：
// 按协商帧率在独立采集线程调用 WGC/DWM 后台抓帧，经 io 线程和 MuxSession 信用窗口流控零积压发往主开发机。
class PcScreenStreamChannel : public std::enable_shared_from_this<PcScreenStreamChannel> {
public:
    PcScreenStreamChannel(
        asio::io_context&                  io,
        std::weak_ptr<link::MuxSession>    mux,
        std::uint32_t                      channel,
        std::shared_ptr<McdkApiDynamicBridge> api,
        std::function<unsigned int()>      resolveGamePid
    )
        : io_(io),
          mux_(std::move(mux)),
          channel_(channel),
          api_(std::move(api)),
          resolveGamePid_(std::move(resolveGamePid)) {}

    ~PcScreenStreamChannel() { stopWorker(); }

    link::ChannelHandlers handlers(const json& meta) {
        fps_.store(std::clamp(meta.value("fps", 24), 5, 35), std::memory_order_relaxed);
        maxEdge_.store(std::clamp(meta.value("max_edge", 960), 256, 3840), std::memory_order_relaxed);

        auto self = shared_from_this();
        asio::post(io_, [self] { self->startWorker(); });

        link::ChannelHandlers h;
        h.onWritable = [weak = weak_from_this()] {
            if (auto s = weak.lock()) {
                s->pumpOnIo();
            }
        };
        h.onData = [weak = weak_from_this()](Bytes payload) {
            if (auto s = weak.lock()) {
                s->onControlDataOnIo(payload);
            }
        };
        h.onClosed = [self](const json&) { self->onPeerClosedOnIo(); };
        return h;
    }

private:
    void startWorker() {
        if (closed_) {
            return;
        }
        if (!api_ || !api_->available()) {
            failAndCloseOnIo("not_implemented", "mcdk-api.dll window capture is unavailable on remote PC");
            return;
        }
        stopFlag_.store(false, std::memory_order_release);
        auto weak = weak_from_this();
        worker_   = std::thread([weak] {
            const auto startedAt       = Clock::now();
            auto       nextVideoTickAt = startedAt;
            while (true) {
                auto self = weak.lock();
                if (!self || self->stopFlag_.load(std::memory_order_acquire)) {
                    break;
                }
                const int          fps       = std::clamp(self->fps_.load(std::memory_order_relaxed), 5, 35);
                const auto         videoStep = std::chrono::milliseconds(std::max(28, 1000 / fps));
                const auto         now       = Clock::now();
                const unsigned int targetPid = self->resolveGamePid_ ? self->resolveGamePid_() : 0U;

                if (targetPid > 0 && self->api_) {
                    // 高优先级低延迟音频排空（每 ~12ms 轮询排空一次 WASAPI IMA-ADPCM 块）
                    for (int burst = 0; burst < 4; ++burst) {
                        auto aud = self->api_->captureAudio(targetPid);
                        if (!aud) {
                            break;
                        }
                        const auto ptsUs = static_cast<std::uint64_t>(
                            std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - startedAt).count()
                        );
                        Bytes audioNlsv;
                        audioNlsv.reserve(24U + aud->adpcm.size());
                        audioNlsv.push_back('N');
                        audioNlsv.push_back('L');
                        audioNlsv.push_back('S');
                        audioNlsv.push_back('V');
                        audioNlsv.push_back(4); // CODEC_ID_IMA_ADPCM
                        audioNlsv.push_back(0);
                        auto pushU16 = [&](int v) {
                            const auto u = static_cast<std::uint16_t>(std::clamp(v, 1, 65535));
                            audioNlsv.push_back(static_cast<std::uint8_t>((u >> 8) & 0xFF));
                            audioNlsv.push_back(static_cast<std::uint8_t>(u & 0xFF));
                        };
                        pushU16(aud->sampleRate);
                        pushU16(aud->channels);
                        pushU16(aud->sampleFrames);
                        pushU16(1);
                        audioNlsv.push_back(static_cast<std::uint8_t>((ptsUs >> 40) & 0xFF));
                        audioNlsv.push_back(static_cast<std::uint8_t>((ptsUs >> 32) & 0xFF));
                        appendU32BE(audioNlsv, static_cast<std::uint32_t>(ptsUs & 0xFFFF'FFFFULL));
                        appendU32BE(audioNlsv, static_cast<std::uint32_t>(aud->adpcm.size()));
                        audioNlsv.insert(audioNlsv.end(), aud->adpcm.begin(), aud->adpcm.end());

                        asio::post(self->io_, [weak, pkt = std::move(audioNlsv)]() mutable {
                            if (auto s = weak.lock()) {
                                s->onCapturedAudioOnIo(std::move(pkt));
                            }
                        });
                    }

                    if (now >= nextVideoTickAt) {
                        nextVideoTickAt = now + videoStep;
                        const int          maxEdge   = self->maxEdge_.load(std::memory_order_relaxed);
                        const unsigned int maxHeight = static_cast<unsigned int>(std::clamp((maxEdge * 9) / 16, 180, 2160));
                        if (auto cap = self->api_->capture(targetPid, maxHeight)) {
                            const auto ptsUs = static_cast<std::uint64_t>(
                                std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - startedAt).count()
                            );
                            Bytes nlsv;
                            nlsv.reserve(24U + cap->jpeg.size());
                            nlsv.push_back('N');
                            nlsv.push_back('L');
                            nlsv.push_back('S');
                            nlsv.push_back('V');
                            nlsv.push_back(3);    // CODEC_ID_MJPEG
                            nlsv.push_back(0x01); // KEYFRAME
                            auto pushU16 = [&](int v) {
                                const auto u = static_cast<std::uint16_t>(std::clamp(v, 1, 65535));
                                nlsv.push_back(static_cast<std::uint8_t>((u >> 8) & 0xFF));
                                nlsv.push_back(static_cast<std::uint8_t>(u & 0xFF));
                            };
                            pushU16(cap->width);
                            pushU16(cap->height);
                            pushU16(cap->fullWidth);
                            pushU16(cap->fullHeight);
                            nlsv.push_back(static_cast<std::uint8_t>((ptsUs >> 40) & 0xFF));
                            nlsv.push_back(static_cast<std::uint8_t>((ptsUs >> 32) & 0xFF));
                            appendU32BE(nlsv, static_cast<std::uint32_t>(ptsUs & 0xFFFF'FFFFULL));
                            appendU32BE(nlsv, static_cast<std::uint32_t>(cap->jpeg.size()));
                            nlsv.insert(nlsv.end(), cap->jpeg.begin(), cap->jpeg.end());

                            const int w  = cap->width;
                            const int h  = cap->height;
                            const int fw = cap->fullWidth;
                            const int fh = cap->fullHeight;
                            asio::post(self->io_, [weak, frame = std::move(nlsv), w, h, fw, fh, fps]() mutable {
                                if (auto s = weak.lock()) {
                                    s->onCapturedFrameOnIo(std::move(frame), w, h, fw, fh, fps);
                                }
                            });
                        }
                    }
                }
                self.reset();
                const auto afterWork  = Clock::now();
                const auto audioSleep = std::chrono::milliseconds(12);
                const auto untilVideo = nextVideoTickAt > afterWork
                                          ? std::chrono::duration_cast<std::chrono::milliseconds>(nextVideoTickAt - afterWork)
                                          : std::chrono::milliseconds(1);
                std::this_thread::sleep_for(std::max(std::chrono::milliseconds(2), std::min(audioSleep, untilVideo)));
            }
        });
    }

    void stopWorker() {
        stopFlag_.store(true, std::memory_order_release);
        if (worker_.joinable()) {
            if (worker_.get_id() == std::this_thread::get_id()) {
                worker_.detach();
            } else {
                worker_.join();
            }
        }
    }

    void onCapturedFrameOnIo(Bytes nlsv, int w, int h, int fw, int fh, int fps) {
        if (closed_) {
            return;
        }
        const std::string metaKey =
            std::to_string(w) + "x" + std::to_string(h) + ":" + std::to_string(fw) + "x" + std::to_string(fh);
        if (metaKey != lastMetaKey_) {
            lastMetaKey_ = metaKey;
            const std::string metaJson = json{
                {"codec", "mjpeg"},
                {"encoder", "remote-pc-wgc"},
                {"width", w},
                {"height", h},
                {"full_width", fw},
                {"full_height", fh},
                {"fps", fps},
            }
                                             .dump();
            Bytes nlsm;
            nlsm.reserve(8U + metaJson.size());
            nlsm.push_back('N');
            nlsm.push_back('L');
            nlsm.push_back('S');
            nlsm.push_back('M');
            appendU32BE(nlsm, static_cast<std::uint32_t>(metaJson.size()));
            nlsm.insert(nlsm.end(), metaJson.begin(), metaJson.end());
            queuedMeta_ = std::move(nlsm);
        }
        // MJPEG 帧间完全独立：仅保留最新 1 帧，跨网带宽波动时零积压延迟
        queuedFrame_ = std::move(nlsv);
        pumpOnIo();
    }

    void onCapturedAudioOnIo(Bytes audioNlsv) {
        if (closed_) {
            return;
        }
        while (queuedAudio_.size() >= 10) {
            queuedAudio_.pop_front();
        }
        queuedAudio_.push_back(std::move(audioNlsv));
        pumpOnIo();
    }

    void pumpOnIo() {
        if (closed_) {
            return;
        }
        auto mux = mux_.lock();
        if (!mux) {
            closed_ = true;
            stopWorker();
            return;
        }
        constexpr std::size_t kChunkLimit = 64U * 1024U;
        auto sendPacket = [&](Bytes& pkt) -> bool {
            while (sendOffset_ < pkt.size()) {
                const std::size_t credit = mux->credit(channel_);
                if (credit == 0) {
                    return false;
                }
                const std::size_t n = std::min({credit, kChunkLimit, pkt.size() - sendOffset_});
                auto sent = mux->send(channel_, std::span<const std::uint8_t>(pkt.data() + sendOffset_, n));
                if (!sent) {
                    closed_ = true;
                    stopWorker();
                    return false;
                }
                sendOffset_ += n;
            }
            pkt.clear();
            sendOffset_ = 0;
            return true;
        };

        if (!sendingPacket_.empty()) {
            if (!sendPacket(sendingPacket_)) {
                return;
            }
        }
        if (queuedMeta_) {
            sendingPacket_ = std::move(*queuedMeta_);
            queuedMeta_.reset();
            if (!sendPacket(sendingPacket_)) {
                return;
            }
        }
        while (!queuedAudio_.empty()) {
            sendingPacket_ = std::move(queuedAudio_.front());
            queuedAudio_.pop_front();
            if (!sendPacket(sendingPacket_)) {
                return;
            }
        }
        if (queuedFrame_) {
            sendingPacket_ = std::move(*queuedFrame_);
            queuedFrame_.reset();
            if (!sendPacket(sendingPacket_)) {
                return;
            }
        }
    }

    void onControlDataOnIo(const Bytes& payload) {
        if (closed_) {
            return;
        }
        const json cmd = json::parse(asText(payload), nullptr, false);
        if (!cmd.is_object()) {
            return;
        }
        const std::string op = cmd.value("op", "");
        if ((op == "fps" || op == "update") && cmd.contains("fps") && cmd["fps"].is_number_integer()) {
            fps_.store(std::clamp(cmd["fps"].get<int>(), 5, 35), std::memory_order_relaxed);
        }
        if (op == "update" && cmd.contains("max_edge") && cmd["max_edge"].is_number_integer()) {
            maxEdge_.store(std::clamp(cmd["max_edge"].get<int>(), 256, 3840), std::memory_order_relaxed);
        } else if (op == "stop") {
            closed_ = true;
            releaseInput();
            stopWorker();
            if (auto mux = mux_.lock()) {
                mux->closeChannel(channel_, {{"ok", true}});
            }
        } else if ((op == "touch" || op == "key" || op == "text") && api_) {
            const unsigned int pid = resolveGamePid_ ? resolveGamePid_() : 0U;
            if (pid > 0) {
                (void)api_->postInput(pid, cmd);
            }
        }
    }

    void onPeerClosedOnIo() {
        if (closed_) {
            return;
        }
        closed_ = true;
        releaseInput();
        stopWorker();
        if (auto mux = mux_.lock()) {
            mux->closeChannel(channel_, {{"ok", true}});
        }
    }

    void failAndCloseOnIo(const std::string& code, const std::string& message) {
        if (closed_) {
            return;
        }
        closed_ = true;
        stopWorker();
        if (auto mux = mux_.lock()) {
            mux->closeChannel(channel_, {{"code", code}, {"message", message}});
        }
    }

    void releaseInput() {
        if (!api_ || !resolveGamePid_) {
            return;
        }
        const unsigned int pid = resolveGamePid_();
        if (pid > 0) {
            (void)api_->postInput(pid, {{"op", "touch"}, {"phase", "cancel"}});
            (void)api_->postInput(pid, {{"op", "key"}, {"action", "release_all"}});
        }
    }

    asio::io_context&                     io_;
    std::weak_ptr<link::MuxSession>       mux_;
    std::uint32_t                         channel_;
    std::shared_ptr<McdkApiDynamicBridge> api_;
    std::function<unsigned int()>         resolveGamePid_;
    std::atomic<bool>                     stopFlag_{false};
    std::atomic<int>                      fps_{24};
    std::atomic<int>                      maxEdge_{960};
    std::thread                           worker_;
    bool                                  closed_ = false;
    std::string                           lastMetaKey_;
    std::optional<Bytes>                  queuedMeta_;
    std::deque<Bytes>                     queuedAudio_;
    std::optional<Bytes>                  queuedFrame_;
    Bytes                                 sendingPacket_;
    std::size_t                           sendOffset_ = 0;
};
#endif

struct ConnectWaiter {
    std::shared_ptr<asio::steady_timer> timer;
    ControlRespond                      respond;
};

class PcAgentDaemonImpl final : public PcAgentDaemon {
public:
    explicit PcAgentDaemonImpl(PcAgentDaemonOptions options)
        : options_(std::move(options)),
          work_(asio::make_work_guard(io_)),
          pollTimer_(io_),
          idleTimer_(io_),
          registry_(link::makeDefaultTransportRegistry(io_)) {}

    ~PcAgentDaemonImpl() override {
        stopBackgroundWorkers();
    }

    Result<void> start() override {
        std::error_code ec;
        fs::create_directories(options_.home, ec);
        fs::create_directories(storeDir(), ec);
        fs::create_directories(workspaceDir(), ec);

#ifdef _WIN32
        mcdkExe_ = locateSiblingFile(options_.mcdkExecutable, "mcdk.exe");
        const fs::path apiDll = locateSiblingFile(options_.mcdkApiLibrary, "mcdk-api.dll");
        apiBridge_ = std::make_shared<McdkApiDynamicBridge>(apiDll);
#endif

        loadOrInitConfig();
        controlToken_ = randomHex(16);

        buildRpcMethods();

        auto control = ControlServer::start(
            io_,
            options_.controlPort,
            controlToken_,
            [this](const std::string& method, const json& params, ControlRespond respond) {
                lastActivity_ = Clock::now();
                dispatchControl(method, params, std::move(respond));
            }
        );
        if (!control) {
            return std::move(control).error();
        }
        control_      = std::move(control).value();
        startedAt_    = unixMillis();
        lastActivity_ = Clock::now();

        if (!writeJson(
                infoPath(),
                {{"pid", currentProcessId()},
                 {"port", control_->port()},
                 {"token", controlToken_},
                 {"version", options_.version},
                 {"started_at", startedAt_},
                 {"kind", "pc-agent"}}
            )) {
            return makeError(ErrorCode::daemon_unavailable, "Cannot write " + pathToUtf8(infoPath()));
        }

        log("pc-agent started on 127.0.0.1:" + std::to_string(control_->port()) + " as '" + deviceName_ + "'");

        // 若已有历史配对配置，启动后自动回连主开发机
        if (!savedEndpoints_.empty() && !savedToken_.empty()) {
            startPcLink(savedEndpoints_, savedToken_, false);
        }

        scheduleStatePoll();
        scheduleIdleCheck();
        return {};
    }

    void run() override {
        io_.run();
        if (const auto cur = readDaemonInfo(options_.home); cur && cur->token == controlToken_) {
            std::error_code ignored;
            fs::remove(infoPath(), ignored);
        }
        log("pc-agent stopped");
    }

    void stopAsync() override {
        asio::post(io_, [this] { shutdown(); });
    }

    [[nodiscard]] DaemonInfo info() const override {
        return {currentProcessId(), control_ ? control_->port() : std::uint16_t{0}, controlToken_, options_.version};
    }

private:
    fs::path infoPath() const { return options_.home / "daemon.json"; }
    fs::path configPath() const { return options_.home / "config.json"; }
    fs::path storeDir() const { return options_.home / "store"; }
    fs::path workspaceDir() const { return options_.home / "workspace"; }

    void log(const std::string& line) {
        std::ofstream out(options_.home / "agent.log", std::ios::app | std::ios::binary);
        const auto    now = std::time(nullptr);
        std::tm       local{};
#ifdef _WIN32
        localtime_s(&local, &now);
#else
        localtime_r(&now, &local);
#endif
        out << std::put_time(&local, "%Y-%m-%d %H:%M:%S") << " [" << currentProcessId() << "] " << line << '\n';
    }

    void loadOrInitConfig() {
        const json cfg = readJson(configPath());
        if (cfg.is_object()) {
            deviceId_   = cfg.value("device_id", "");
            deviceName_ = cfg.value("device_name", "");
            savedToken_ = cfg.value("token", "");
            if (cfg.contains("paired_pc") && cfg["paired_pc"].is_object()) {
                pairedPc_ = cfg["paired_pc"];
            }
            if (cfg.contains("endpoints") && cfg["endpoints"].is_array()) {
                for (const auto& ep : cfg["endpoints"]) {
                    if (ep.is_string() && !ep.get<std::string>().empty()) {
                        savedEndpoints_.push_back(ep.get<std::string>());
                    }
                }
            }
        }
        if (deviceId_.size() < 8) {
            deviceId_ = "pc-" + randomHex(10);
        }
        if (deviceName_.empty()) {
            deviceName_ = computerName() + " (PC)";
        }
        saveConfig();
    }

    void saveConfig() {
        json eps = json::array();
        for (const auto& e : savedEndpoints_) {
            eps.push_back(e);
        }
        writeJson(
            configPath(),
            {{"device_id", deviceId_},
             {"device_name", deviceName_},
             {"endpoints", std::move(eps)},
             {"token", savedToken_},
             {"paired_pc", pairedPc_}}
        );
    }

    // 在专用工作线程异步运行阻塞任务（如拉起 mcdk.exe 或本地 MCP HTTP 调用），绝不阻塞 io_context 主循环
    void runOffIo(std::function<void()> job) {
        std::lock_guard<std::mutex> lock(workerMutex_);
        if (stoppingWorkers_) {
            return;
        }
        if (!taskThread_.joinable()) {
            taskThread_ = std::thread([this] { workerLoop(); });
        }
        taskQueue_.push_back(std::move(job));
        workerCv_.notify_one();
    }

    void workerLoop() {
        for (;;) {
            std::function<void()> job;
            {
                std::unique_lock<std::mutex> lock(workerMutex_);
                workerCv_.wait(lock, [this] { return stoppingWorkers_ || !taskQueue_.empty(); });
                if (stoppingWorkers_ && taskQueue_.empty()) {
                    return;
                }
                job = std::move(taskQueue_.front());
                taskQueue_.pop_front();
            }
            try {
                if (job) {
                    job();
                }
            } catch (...) {
                // 工作任务内部自行兜底回复错误
            }
        }
    }

    void stopBackgroundWorkers() {
        {
            std::lock_guard<std::mutex> lock(workerMutex_);
            stoppingWorkers_ = true;
        }
        workerCv_.notify_all();
        if (taskThread_.joinable()) {
            taskThread_.join();
        }
    }

    // ---- 构建对主开发机暴露的 RPC 与多路复用通道 ------------------------------

    void buildRpcMethods() {
        auto table = std::make_shared<link::RpcMethodTable>();

        (*table)["agent.status"] = [this](const json&, const link::RpcReply& reply) {
            reply(buildAgentStatusOnIo());
        };

        agent::StoreOptions storeOpts;
        storeOpts.filesDir   = storeDir();
        storeOpts.worldRoots = {storeDir()};
        storeOpts.gameState  = [this] { return currentGameSnapshotOnIo(); };
        auto storeAcceptor   = agent::addStoreMethods(*table, std::move(storeOpts));

        // 拦截 world.reset / world.remove 标记下次启动该存档时令 mcdk 执行 reset_world
        auto origReset  = (*table)["world.reset"];
        auto origRemove = (*table)["world.remove"];
        if (origReset) {
            (*table)["world.reset"] = [this, origReset](const json& params, const link::RpcReply& reply) {
                const std::string wid = params.value("id", "");
                if (!wid.empty()) {
                    worldsNeedingReset_.insert(wid);
                }
                origReset(params, reply);
            };
        }
        if (origRemove) {
            (*table)["world.remove"] = [this, origRemove](const json& params, const link::RpcReply& reply) {
                const std::string wid = params.value("id", "");
                if (!wid.empty()) {
                    worldsNeedingReset_.insert(wid);
                }
                origRemove(params, reply);
            };
        }

        (*table)["game.launch"] = [this](const json& params, const link::RpcReply& reply) {
            handleGameLaunchOnIo(params, reply);
        };
        (*table)["game.stop"] = [this](const json& params, const link::RpcReply& reply) {
            handleGameStopOnIo(params, reply);
        };
        (*table)["game.ping"] = [this](const json& params, const link::RpcReply& reply) {
            handleGamePingOnIo(params, reply);
        };
        (*table)["game.exec"] = [this](const json& params, const link::RpcReply& reply) {
            handleGameExecOnIo(params, reply);
        };
        (*table)["game.reload"] = [this](const json& params, const link::RpcReply& reply) {
            handleGameReloadOnIo(params, reply);
        };
        (*table)["game.shot"] = [this](const json& params, const link::RpcReply& reply) {
            handleGameShotOnIo(params, reply);
        };
        (*table)["game.automation"] = [this](const json& params, const link::RpcReply& reply) {
            handleGameAutomationOnIo(params, reply);
        };
        (*table)["logs"] = [this](const json& params, const link::RpcReply& reply) {
            handleLogsOnIo(params, reply);
        };

        acceptChannel_ = [this, storeAcceptor = std::move(storeAcceptor)](
                             std::weak_ptr<link::MuxSession> mux,
                             std::uint32_t                   channel,
                             const json&                     meta
                         ) -> std::optional<link::ChannelHandlers> {
            if (meta.value("kind", "") == "screen.stream") {
#ifdef _WIN32
                auto stream = std::make_shared<PcScreenStreamChannel>(
                    io_,
                    std::move(mux),
                    channel,
                    apiBridge_,
                    [this]() -> unsigned int { return activeTargetPid_.load(std::memory_order_relaxed); }
                );
                return stream->handlers(meta);
#else
                return std::nullopt;
#endif
            }
            return storeAcceptor ? storeAcceptor(std::move(mux), channel, meta) : std::nullopt;
        };

        methods_ = std::move(table);
    }

    // ---- 游戏生命周期与 MCP 转发实现 ------------------------------------------

    json currentGameSnapshotOnIo() const {
        if (gamePhase_ == "none") {
            return json{{"phase", "none"}};
        }
        return json{
            {"session", activeSessionId_},
            {"world_id", activeWorldId_},
            {"world_name", activeWorldName_},
            {"phase", gamePhase_},
            {"pid", static_cast<int>(activeTargetPid_.load(std::memory_order_relaxed))},
            {"started_at", gameStartedAt_},
            {"world_epoch", worldEpoch_},
            {"mcp_port", activeMcpPort_},
        };
    }

    json buildAgentStatusOnIo() const {
        const bool mcdkReady = !mcdkExe_.empty();
        json       state     = {
            {"game", currentGameSnapshotOnIo()},
            {"runtime",
             {{"confirmed", mcdkReady},
              {"installed", mcdkReady},
              {"usable", mcdkReady},
              {"platform", "windows_pc"}}},
            {"readiness",
             json::array({{{"id", "mcdk_runtime"}, {"required", true}, {"state", mcdkReady ? "ok" : "missing"}}})},
        };
        return json{
            {"version", options_.version},
            {"platform", "windows_pc"},
            {"link", link_ ? link_->status() : json{{"state", "idle"}}},
            {"state", std::move(state)},
        };
    }

    void publishStateOnIo() {
        if (link_) {
            (void)link_->notify("agent.state", buildAgentStatusOnIo().at("state"));
        }
    }

    void handleGameLaunchOnIo(const json& params, const link::RpcReply& reply) {
#ifndef _WIN32
        (void)params;
        reply(makeError(ErrorCode::not_implemented, "Remote PC game launching requires Windows x64"));
#else
        if (mcdkExe_.empty()) {
            reply(makeError(ErrorCode::internal_error, "Cannot locate mcdk.exe beside nlk.exe on remote PC"));
            return;
        }
        const std::string worldId = params.value("world", std::string(agent::kDefaultWorldId));
        const std::string reqWorldName = params.value("world_name", worldId);
        const bool        wantReuse = params.value("reuse", false);
        const bool        needReset = worldsNeedingReset_.erase(worldId) > 0;

        // 读取同步过来的存档配置与激活包列表
        const json worldCfg = readJson(storeDir() / "nl" / "worlds" / (worldId + ".json"));
        const std::string worldName =
            worldCfg.is_object() && worldCfg.contains("name") && worldCfg["name"].is_string()
                ? worldCfg["name"].get<std::string>()
                : reqWorldName;

        int worldTypeInt = 2; // flat
        if (worldCfg.is_object() && worldCfg.contains("type") && worldCfg["type"].is_string()) {
            const std::string t = worldCfg["type"].get<std::string>();
            if (t == "old") worldTypeInt = 0;
            else if (t == "infinite") worldTypeInt = 1;
            else worldTypeInt = 2;
        }
        int gameModeInt = 1; // creative
        if (worldCfg.is_object() && worldCfg.contains("game_mode") && worldCfg["game_mode"].is_string()) {
            const std::string m = worldCfg["game_mode"].get<std::string>();
            if (m == "survival") gameModeInt = 0;
            else if (m == "adventure") gameModeInt = 2;
            else gameModeInt = 1;
        }

        json modDirs = json::array();
        if (worldCfg.is_object()) {
            std::error_code ec;
            for (const auto& [key, folder] :
                 {std::pair{"behavior_packs", "behavior_packs"}, std::pair{"resource_packs", "resource_packs"}}) {
                for (const auto& item : worldCfg.value(key, json::array())) {
                    if (!item.is_string()) continue;
                    const fs::path packPath =
                        storeDir() / "games" / "com.netease" / folder / pathFromUtf8(item.get<std::string>());
                    if (fs::is_directory(packPath, ec)) {
                        modDirs.push_back(pathToUtf8(packPath));
                    }
                }
            }
        }

        json mcdevJson = {
            {"included_mod_dirs", std::move(modDirs)},
            {"world_folder_name", worldId},
            {"world_name", worldName},
            {"world_type", worldTypeInt},
            {"game_mode", gameModeInt},
            {"reset_world", needReset},
            {"auto_join_game", true},
            {"include_debug_mod", true},
            {"enable_cheats", worldCfg.is_object() ? worldCfg.value("cheats", true) : true},
            {"keep_inventory", worldCfg.is_object() ? worldCfg.value("keep_inventory", true) : true},
            {"do_daylight_cycle", worldCfg.is_object() ? worldCfg.value("daylight_cycle", true) : true},
            {"do_weather_cycle", worldCfg.is_object() ? worldCfg.value("weather_cycle", true) : true},
            {"mcp_server_config", {{"enabled", true}, {"server_ip", "127.0.0.1"}, {"server_port", 19133}}},
        };
        if (worldCfg.is_object() && worldCfg.contains("seed") && worldCfg["seed"].is_string()
            && !worldCfg["seed"].get<std::string>().empty()) {
            mcdevJson["world_seed"] = worldCfg["seed"].get<std::string>();
        }

        json fingerprintObj = mcdevJson;
        fingerprintObj.erase("reset_world");
        const std::string nextFingerprint = fingerprintObj.dump();

        const bool currentlyLive = (gamePhase_ == "launching" || gamePhase_ == "loading" || gamePhase_ == "in_world");
        if (wantReuse && !needReset && currentlyLive && activeWorldId_ == worldId
            && nextFingerprint == lastLaunchFingerprint_) {
            reply(json{
                {"session", activeSessionId_},
                {"reused", true},
                {"world_id", activeWorldId_},
                {"world_name", activeWorldName_},
            });
            return;
        }

        const std::string newSessionId = "s-pc-" + std::to_string(unixMillis());
        activeSessionId_       = newSessionId;
        activeWorldId_         = worldId;
        activeWorldName_       = worldName;
        gameStartedAt_         = unixMillis();
        gamePhase_             = "launching";
        worldEpoch_            = 0;
        lastLaunchFingerprint_ = nextFingerprint;
        publishStateOnIo();

        const fs::path mcdkBin = mcdkExe_;
        const fs::path wsDir   = workspaceDir();
        const bool     stopOld = currentlyLive;

        runOffIo([this, mcdkBin, wsDir, mcdevJson = std::move(mcdevJson), newSessionId, worldId, worldName, stopOld, reply]() {
            const std::string wsUtf8 = pathToUtf8(wsDir);
            if (stopOld) {
                (void)runHiddenWinProcess(
                    mcdkBin, {"stop", "--project", wsUtf8, "--session", kManagedSessionName}, 20000
                );
                mcpClient_.reset();
            }
            writeJson(wsDir / ".mcdev.json", mcdevJson);

            const auto runRes = runHiddenWinProcess(
                mcdkBin,
                {"run",
                 "--project",
                 wsUtf8,
                 "--session",
                 kManagedSessionName,
                 "--lane",
                 "worlds",
                 "--detach",
                 "--reuse",
                 "--background",
                 "--idle-timeout",
                 "3600"},
                30000
            );

            asio::post(io_, [this, runRes, newSessionId, worldId, worldName, reply]() {
                if (runRes.exitCode != 0) {
                    gamePhase_ = "exited";
                    publishStateOnIo();
                    reply(makeError(
                        ErrorCode::internal_error,
                        "Remote PC mcdk failed to start (exit " + std::to_string(runRes.exitCode) + "): "
                            + trimAscii(runRes.text)
                    ));
                    return;
                }
                if (gamePhase_ == "launching") {
                    gamePhase_ = "loading";
                    publishStateOnIo();
                }
                refreshMcdkSessionOnIo();
                reply(json{
                    {"session", newSessionId},
                    {"reused", false},
                    {"world_id", worldId},
                    {"world_name", worldName},
                });
            });
        });
#endif
    }

    void handleGameStopOnIo(const json&, const link::RpcReply& reply) {
#ifndef _WIN32
        reply(json{{"stopped", false}});
#else
        const bool        wasLive = (gamePhase_ != "none" && gamePhase_ != "exited");
        const std::string sid     = activeSessionId_;
        if (!wasLive || mcdkExe_.empty()) {
            reply(json{{"stopped", false}});
            return;
        }
        const fs::path mcdkBin = mcdkExe_;
        const fs::path wsDir   = workspaceDir();
        runOffIo([this, mcdkBin, wsDir, sid, reply]() {
            (void)runHiddenWinProcess(
                mcdkBin, {"stop", "--project", pathToUtf8(wsDir), "--session", kManagedSessionName}, 20000
            );
            mcpClient_.reset();
            asio::post(io_, [this, sid, reply]() {
                activeTargetPid_.store(0, std::memory_order_relaxed);
                activeMcpPort_ = 0;
                gamePhase_     = "exited";
                publishStateOnIo();
                reply(json{{"stopped", true}, {"session", sid}});
            });
        });
#endif
    }

    void handleGamePingOnIo(const json&, const link::RpcReply& reply) {
        const int         port = activeMcpPort_;
        const std::string tok  = activeMcpToken_;
        if (port <= 0 || gamePhase_ != "in_world") {
            reply(makeError(ErrorCode::game_not_running, "Game is not running on remote PC"));
            return;
        }
        runOffIo([this, port, tok, reply]() {
            auto res = mcpClient_.callTool(port, tok, "read_logs", json{{"limit", 1}}, std::chrono::seconds(5));
            asio::post(io_, [res = std::move(res), reply]() mutable {
                if (!res) {
                    reply(std::move(res).error());
                } else {
                    reply(json{{"pong", true}});
                }
            });
        });
    }

    void handleGameExecOnIo(const json& params, const link::RpcReply& reply) {
        const std::string side = params.value("side", "client");
        if (side != "client" && side != "server") {
            reply(makeError(ErrorCode::invalid_argument, "side must be client or server"));
            return;
        }
        if (!params.contains("code") || !params["code"].is_string()) {
            reply(makeError(ErrorCode::invalid_argument, "code must be a string"));
            return;
        }
        const int         port = activeMcpPort_;
        const std::string tok  = activeMcpToken_;
        if (port <= 0 || gamePhase_ != "in_world") {
            reply(makeError(ErrorCode::game_not_running, "Game is not in world on remote PC"));
            return;
        }
        const std::string code      = params["code"].get<std::string>();
        const auto        timeoutMs = std::clamp<std::int64_t>(params.value("timeout_ms", 30000), 1000, 120000);
        const std::string wrapped   = buildNlkPythonExecWrapper(code);

        runOffIo([this, port, tok, side, wrapped, timeoutMs, reply]() {
            const auto started = Clock::now();
            auto       res     = mcpClient_.callTool(
                port,
                tok,
                "execute_code",
                json{{"code", wrapped}, {"is_client", side == "client"}, {"direct_return", true}},
                std::chrono::milliseconds(timeoutMs)
            );
            const auto durMs =
                std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - started).count();

            asio::post(io_, [res = std::move(res), side, durMs, reply]() mutable {
                if (!res) {
                    reply(std::move(res).error());
                    return;
                }
                const std::string rawText = extractFirstMcpText(res.value());
                json              parsed  = json::parse(rawText, nullptr, false);
                if (!parsed.is_object()) {
                    // 回退：若 direct_return 外层包裹了引号字符串再解一层
                    if (parsed.is_string()) {
                        parsed = json::parse(parsed.get<std::string>(), nullptr, false);
                    }
                }
                if (!parsed.is_object()) {
                    reply(json{
                        {"side", side},
                        {"ok", !res.value().value("isError", false)},
                        {"value", rawText},
                        {"repr", rawText},
                        {"type", "str"},
                        {"stdout", ""},
                        {"stderr", ""},
                        {"exception", nullptr},
                        {"duration_ms", durMs},
                    });
                    return;
                }
                parsed["side"]        = side;
                parsed["duration_ms"] = durMs;
                reply(std::move(parsed));
            });
        });
    }

    void handleGameReloadOnIo(const json& params, const link::RpcReply& reply) {
        const std::string kind = params.value("kind", "");
        if (kind != "python" && kind != "addons" && kind != "world") {
            reply(makeError(ErrorCode::invalid_argument, "kind must be python, addons or world"));
            return;
        }
        const int         port = activeMcpPort_;
        const std::string tok  = activeMcpToken_;
        if (port <= 0 || gamePhase_ != "in_world") {
            reply(makeError(ErrorCode::game_not_running, "Game is not in world on remote PC"));
            return;
        }
        runOffIo([this, port, tok, kind, reply]() {
            if (kind == "python") {
                auto res = mcpClient_.callTool(port, tok, "reload_scripts", json::object(), std::chrono::seconds(30));
                asio::post(io_, [res = std::move(res), reply]() mutable {
                    if (!res) {
                        reply(std::move(res).error());
                        return;
                    }
                    const std::string txt    = extractFirstMcpText(res.value());
                    json              parsed = json::parse(txt, nullptr, false);
                    if (parsed.is_object() && (parsed.contains("reloaded") || parsed.contains("failed"))) {
                        reply(std::move(parsed));
                        return;
                    }
                    const bool isErr = res.value().value("isError", false);
                    reply(json{
                        {"reloaded", isErr ? json::array() : json::array({"scripts"})},
                        {"failed", isErr ? json::array({txt}) : json::array()},
                        {"message", txt},
                    });
                });
                return;
            }
            auto res = mcpClient_.callTool(
                port, tok, "reload_game", json{{"reload_addons", kind == "addons"}}, std::chrono::seconds(30)
            );
            asio::post(io_, [res = std::move(res), kind, reply]() mutable {
                if (!res) {
                    reply(std::move(res).error());
                    return;
                }
                if (res.value().value("isError", false)) {
                    reply(makeError(ErrorCode::game_world_not_ready, extractFirstMcpText(res.value())));
                    return;
                }
                reply(json{{"ok", true}, {"kind", kind}});
            });
        });
    }

    void handleGameShotOnIo(const json& params, const link::RpcReply& reply) {
#ifndef _WIN32
        (void)params;
        reply(makeError(ErrorCode::not_implemented, "Remote PC screenshot requires Windows x64"));
#else
        const unsigned int pid = activeTargetPid_.load(std::memory_order_relaxed);
        if (pid == 0 || !apiBridge_ || !apiBridge_->available()) {
            reply(makeError(ErrorCode::game_not_running, "Game window is not available on remote PC"));
            return;
        }
        const int          maxEdge   = std::clamp(params.value("max_edge", 960), 120, 3840);
        const unsigned int maxHeight = static_cast<unsigned int>(std::clamp((maxEdge * 9) / 16, 180, 2160));
        const fs::path     outboxDir = storeDir() / "nl" / "outbox";
        const std::string  fileName  = "shot-" + std::to_string(unixMillis()) + "-" + randomHex(4) + ".jpg";
        auto               api       = apiBridge_;

        runOffIo([this, api, pid, maxHeight, outboxDir, fileName, reply]() {
            auto cap = api->capture(pid, maxHeight);
            if (!cap || cap->jpeg.empty()) {
                asio::post(io_, [reply] {
                    reply(makeError(ErrorCode::game_not_running, "Failed to capture remote PC game window"));
                });
                return;
            }
            std::error_code ec;
            fs::create_directories(outboxDir, ec);
            const fs::path outPath = outboxDir / pathFromUtf8(fileName);
            {
                std::ofstream out(outPath, std::ios::binary | std::ios::trunc);
                out.write(reinterpret_cast<const char*>(cap->jpeg.data()), static_cast<std::streamsize>(cap->jpeg.size()));
            }
            const int w  = cap->width;
            const int h  = cap->height;
            const int fw = cap->fullWidth;
            const int fh = cap->fullHeight;
            asio::post(io_, [fileName, w, h, fw, fh, reply]() {
                reply(json{
                    {"name", fileName},
                    {"width", w},
                    {"height", h},
                    {"full_width", fw},
                    {"full_height", fh},
                    {"region_px", {{"x", 0}, {"y", 0}, {"width", fw}, {"height", fh}}},
                });
            });
        });
#endif
    }

    void handleGameAutomationOnIo(const json& params, const link::RpcReply& reply) {
#ifdef _WIN32
        const std::string  op   = params.value("op", "");
        const unsigned int pid  = activeTargetPid_.load(std::memory_order_relaxed);
        const int          port = activeMcpPort_;
        const std::string  tok  = activeMcpToken_;
        auto               api  = apiBridge_;

        if (op == "cancel") {
            if (api && pid > 0) {
                (void)api->postInput(pid, {{"op", "touch"}, {"phase", "cancel"}});
                (void)api->postInput(pid, {{"op", "key"}, {"action", "release_all"}});
            }
            reply(json{{"cancelled", true}});
            return;
        }

        if (port <= 0 || gamePhase_ != "in_world") {
            reply(makeError(ErrorCode::game_not_running, "Game is not in world on remote PC"));
            return;
        }

        if (op == "list" || op == "tree" || op == "find" || op == "inspect") {
            std::string cmd = "/" + op;
            if (op == "list") {
                cmd = "/screens";
            } else {
                if (params.contains("screen") && params["screen"].is_string()) {
                    cmd += " --screen=" + params["screen"].get<std::string>();
                }
                if (params.contains("path") && params["path"].is_string()) {
                    cmd += " --path=" + params["path"].get<std::string>();
                }
                if (params.contains("text") && params["text"].is_string()) {
                    cmd += " --text=" + params["text"].get<std::string>();
                }
            }
            runOffIo([this, port, tok, cmd, reply]() {
                auto res = mcpClient_.callTool(port, tok, "jsonui_debugger", json{{"command", cmd}}, std::chrono::seconds(10));
                asio::post(io_, [res = std::move(res), reply]() mutable {
                    if (!res) {
                        reply(std::move(res).error());
                        return;
                    }
                    const std::string txt    = extractFirstMcpText(res.value());
                    json              parsed = json::parse(txt, nullptr, false);
                    reply(parsed.is_object() ? std::move(parsed) : json{{"raw", txt}});
                });
            });
            return;
        }

        if (op == "observe") {
            runOffIo([this, port, tok, reply]() {
                auto res = mcpClient_.callTool(
                    port, tok, "jsonui_debugger", json{{"command", "/screens"}}, std::chrono::seconds(10)
                );
                asio::post(io_, [this, res = std::move(res), reply]() mutable {
                    json screens = json::array();
                    if (res) {
                        const auto parsed = json::parse(extractFirstMcpText(res.value()), nullptr, false);
                        if (parsed.is_object() && parsed.contains("data")) {
                            screens = parsed["data"];
                        }
                    }
                    reply(json{
                        {"world", activeWorldId_},
                        {"stack", std::move(screens)},
                    });
                });
            });
            return;
        }

        if (op == "act") {
            const json actions = params.value("actions", json::array());
            runOffIo([this, port, tok, actions, reply]() {
                json mcSteps = json::array();
                for (const auto& step : actions) {
                    if (!step.is_object()) continue;
                    const std::string type = step.value("type", "");
                    if (type == "tap" || type == "hold") {
                        mcSteps.push_back(
                            {{"type", "click"},
                             {"at", {{"x", step.value("x", 0.5)}, {"y", step.value("y", 0.5)}}},
                             {"hold_ms", step.value("duration_ms", type == "hold" ? 400 : 50)}}
                        );
                    } else if (type == "swipe") {
                        mcSteps.push_back(
                            {{"type", "drag"},
                             {"from", {{"x", step.value("x", 0.5)}, {"y", step.value("y", 0.5)}}},
                             {"to", {{"x", step.value("to_x", 0.5)}, {"y", step.value("to_y", 0.5)}}},
                             {"hold_ms", step.value("duration_ms", 240)}}
                        );
                    } else if (type == "move") {
                        const std::string dir = step.value("direction", "forward");
                        std::string       k   = "w";
                        if (dir == "back") k = "s";
                        else if (dir == "left") k = "a";
                        else if (dir == "right") k = "d";
                        mcSteps.push_back(
                            {{"type", "key"}, {"keys", json::array({k})}, {"hold_ms", step.value("duration_ms", 380)}}
                        );
                    } else if (type == "jump") {
                        mcSteps.push_back({{"type", "key"}, {"keys", json::array({"space"})}, {"hold_ms", 90}});
                    } else if (type == "back") {
                        mcSteps.push_back({{"type", "key"}, {"keys", json::array({"esc"})}, {"hold_ms", 60}});
                    } else if (type == "key") {
                        std::string k = lowerAscii(step.value("key", ""));
                        if (k == "inventory") k = "e";
                        if (!k.empty()) {
                            mcSteps.push_back(
                                {{"type", "key"}, {"keys", json::array({k})}, {"hold_ms", step.value("duration_ms", 80)}}
                            );
                        }
                    } else if (type == "look") {
                        mcSteps.push_back(
                            {{"type", "turn"},
                             {"pitch", step.value("pitch", 0.0)},
                             {"yaw", step.value("yaw", 0.0)}}
                        );
                    } else if (type == "wait") {
                        mcSteps.push_back({{"type", "wait"}, {"ms", step.value("duration_ms", 100)}});
                    }
                }
                if (mcSteps.empty()) {
                    asio::post(io_, [reply] { reply(json{{"ok", true}, {"executed", 0}}); });
                    return;
                }
                auto res = mcpClient_.callTool(
                    port,
                    tok,
                    "mc_input",
                    json{{"op", "/run"},
                         {"args",
                          {{"delivery", "post"},
                           {"focus", "keep"},
                           {"ime", "keep"},
                           {"restore_cursor", false},
                           {"steps", std::move(mcSteps)}}}},
                    std::chrono::seconds(20)
                );
                asio::post(io_, [res = std::move(res), reply]() mutable {
                    if (!res) {
                        reply(std::move(res).error());
                        return;
                    }
                    reply(json{{"ok", !res.value().value("isError", false)}});
                });
            });
            return;
        }
#else
        (void)params;
#endif
        reply(makeError(ErrorCode::invalid_argument, "Unsupported automation op"));
    }

    void handleLogsOnIo(const json& params, const link::RpcReply& reply) {
        std::uint64_t after = 0;
        if (params.contains("after") && params["after"].is_number_integer() && params["after"].get<std::int64_t>() > 0) {
            after = params["after"].get<std::uint64_t>();
        }
        const std::size_t limit = static_cast<std::size_t>(
            std::clamp<std::int64_t>(params.value("limit", 500), 1, 2000)
        );
        if (params.contains("tail") && params["tail"].is_number_integer()) {
            const auto tail = static_cast<std::uint64_t>(std::max<std::int64_t>(0, params["tail"].get<std::int64_t>()));
            after           = lastLogSeq_ > tail ? lastLogSeq_ - tail : 0;
        }

        json          lines = json::array();
        std::uint64_t next  = lastLogSeq_;
        for (const auto& item : logRing_) {
            if (item.seq <= after) {
                continue;
            }
            lines.push_back(
                {{"seq", item.seq}, {"t", item.timestampMs}, {"level", item.level}, {"session", 1}, {"text", item.text}}
            );
            next = item.seq;
            if (lines.size() >= limit) {
                break;
            }
        }
        const bool alive = (gamePhase_ == "loading" || gamePhase_ == "in_world");
        reply(json{
            {"lines", std::move(lines)},
            {"next", next},
            {"last_seq", lastLogSeq_},
            {"running", alive},
            {"connected", gamePhase_ == "in_world"},
        });
    }

    // ---- 定期同步本地 mcdk 会话状态与增量日志 --------------------------------

    fs::path locateMcdkSessionRecordFile() const {
#ifdef _WIN32
        wchar_t     buf[4096]{};
        const DWORD len = GetEnvironmentVariableW(L"LOCALAPPDATA", buf, static_cast<DWORD>(std::size(buf)));
        if (len == 0 || len >= std::size(buf)) {
            return {};
        }
        const fs::path projectsDir = fs::path(buf) / "MCDevBench" / "projects";
        std::error_code ec;
        if (!fs::is_directory(projectsDir, ec)) {
            return {};
        }
        fs::path       bestFile;
        fs::file_time_type bestTime{};
        for (const auto& entry : fs::directory_iterator(projectsDir, ec)) {
            if (!entry.is_directory(ec)) continue;
            const auto folderName = pathToUtf8(entry.path().filename());
            if (folderName.rfind("workspace-", 0) != 0) continue;
            const fs::path candidate = entry.path() / "sessions" / (std::string(kManagedSessionName) + ".json");
            if (fs::is_regular_file(candidate, ec)) {
                const auto wt = fs::last_write_time(candidate, ec);
                if (bestFile.empty() || wt > bestTime) {
                    bestFile = candidate;
                    bestTime = wt;
                }
            }
        }
        return bestFile;
#else
        return {};
#endif
    }

    void refreshMcdkSessionOnIo() {
#ifdef _WIN32
        if (cachedSessionFile_.empty() || !fs::exists(cachedSessionFile_)) {
            cachedSessionFile_ = locateMcdkSessionRecordFile();
        }
        if (cachedSessionFile_.empty()) {
            return;
        }
        const json rec = readJson(cachedSessionFile_);
        if (!rec.is_object()) {
            return;
        }
        const auto mcdkPid    = rec.value("mcdkPid", std::uint32_t{0});
        const auto gamePid    = rec.value("gamePid", std::uint32_t{0});
        const auto stateStr   = rec.value("state", "");
        const int  mcpPort    = rec.value("mcpPort", 0);
        const auto mcpToken   = rec.value("mcpAuthToken", "");
        const int  readyCount = rec.value("readyCount", 0);
        const bool alive      = isWinProcessAlive(mcdkPid);

        std::string nextPhase = gamePhase_;
        if (!alive) {
            if (gamePhase_ != "none") {
                nextPhase = "exited";
            }
            activeTargetPid_.store(0, std::memory_order_relaxed);
            activeMcpPort_ = 0;
        } else {
            activeTargetPid_.store(gamePid > 0 ? gamePid : mcdkPid, std::memory_order_relaxed);
            activeMcpPort_  = mcpPort;
            activeMcpToken_ = mcpToken;
            if (stateStr == "game_ready") {
                nextPhase = "in_world";
            } else if (gamePhase_ != "launching") {
                nextPhase = "loading";
            }
        }

        const bool changed = (nextPhase != gamePhase_) || (readyCount != worldEpoch_);
        gamePhase_         = nextPhase;
        worldEpoch_        = readyCount;
        if (changed) {
            publishStateOnIo();
        }

        // 游戏就绪期间在后台增量抽水一次 mcdk 日志
        if (alive && activeMcpPort_ > 0 && !logPullInFlight_) {
            logPullInFlight_      = true;
            const int         prt = activeMcpPort_;
            const std::string tok = activeMcpToken_;
            const auto        cur = mcdkLogCursor_;
            runOffIo([this, prt, tok, cur]() {
                json args = {{"limit", 200}};
                if (cur > 0) {
                    args["since"] = cur;
                }
                auto res = mcpClient_.callTool(prt, tok, "read_logs", std::move(args), std::chrono::seconds(4));
                asio::post(io_, [this, res = std::move(res)]() {
                    logPullInFlight_ = false;
                    if (!res) {
                        return;
                    }
                    ingestMcdkReadLogsTextOnIo(extractFirstMcpText(res.value()));
                });
            });
        }
#endif
    }

    void ingestMcdkReadLogsTextOnIo(const std::string& rawText) {
        if (rawText.empty()) {
            return;
        }
        std::istringstream iss(rawText);
        const auto         nowMs = unixMillis();
        for (std::string line; std::getline(iss, line);) {
            if (!line.empty() && line.back() == '\r') {
                line.pop_back();
            }
            if (line.empty()) {
                continue;
            }
            // 识别末尾游标行：[logs] next=123 ...
            if (line.rfind("[logs]", 0) == 0) {
                const auto nextPos = line.find("next=");
                if (nextPos != std::string::npos) {
                    try {
                        mcdkLogCursor_ = std::stoull(line.substr(nextPos + 5));
                    } catch (...) {}
                }
                continue;
            }
            std::string level = "I";
            if (line.find("[ERROR]") != std::string::npos || line.find("Traceback") != std::string::npos
                || line.find("Error:") != std::string::npos) {
                level = "E";
            } else if (line.find("[WARN") != std::string::npos) {
                level = "W";
            }
            logRing_.push_back(LogEntry{++lastLogSeq_, nowMs, std::move(level), std::move(line)});
            while (logRing_.size() > 4000) {
                logRing_.pop_front();
            }
        }
    }

    void scheduleStatePoll() {
        pollTimer_.expires_after(std::chrono::milliseconds(500));
        pollTimer_.async_wait([this](const asio::error_code& ec) {
            if (ec || stopped_) {
                return;
            }
            refreshMcdkSessionOnIo();
            checkConnectWaitersOnIo();
            scheduleStatePoll();
        });
    }

    void scheduleIdleCheck() {
        idleTimer_.expires_after(std::chrono::minutes(5));
        idleTimer_.async_wait([this](const asio::error_code& ec) {
            if (ec || stopped_) {
                return;
            }
            const bool hasPairing = !savedEndpoints_.empty() && !savedToken_.empty();
            if (!hasPairing && connectWaiters_.empty() && (Clock::now() - lastActivity_) > options_.idleExit) {
                shutdown();
                return;
            }
            scheduleIdleCheck();
        });
    }

    // ---- PcLink 连接与配对管理 ------------------------------------------------

    void startPcLink(const std::vector<std::string>& endpointUris, const std::string& token, bool isPairing) {
        std::vector<link::Endpoint> parsedEps;
        for (const auto& u : endpointUris) {
            if (auto ep = link::parseEndpoint(u)) {
                if (std::find(parsedEps.begin(), parsedEps.end(), ep.value()) == parsedEps.end()) {
                    parsedEps.push_back(std::move(ep).value());
                }
            }
        }
        if (parsedEps.empty()) {
            return;
        }
        if (link_) {
            link_->stop();
            link_.reset();
        }
        agent::PcLinkOptions opts;
        opts.endpoints       = std::move(parsedEps);
        opts.token           = token;
        opts.deviceId        = deviceId_;
        opts.deviceName      = deviceName_;
        opts.devicePlatform  = "windows_pc";
        opts.agentVersion    = options_.version;
        opts.helloTimeout    = std::chrono::seconds(6);
        opts.usbProbeInterval = std::chrono::milliseconds::zero();
        if (isPairing) {
            opts.pairingTimeout = std::chrono::seconds(20);
        }
        opts.acceptChannel = acceptChannel_;
        opts.onPaired      = [this](const std::string& issuedToken, const json& pcInfo) {
            savedToken_ = issuedToken;
            pairedPc_   = pcInfo;
            if (link_) {
                const auto st = link_->status();
                if (st.contains("endpoint") && st["endpoint"].is_string()) {
                    savedEndpoints_ = {st["endpoint"].get<std::string>()};
                }
            }
            saveConfig();
            log("paired with master PC: " + pcInfo.value("name", "") + " (" + pcInfo.value("id", "") + ")");
            checkConnectWaitersOnIo();
        };
        opts.onOnline = [this]() {
            if (link_) {
                const auto st = link_->status();
                if (st.contains("pc") && st["pc"].is_object() && !st["pc"].empty()) {
                    pairedPc_ = st["pc"];
                    saveConfig();
                }
            }
            publishStateOnIo();
            checkConnectWaitersOnIo();
        };

        link_ = agent::PcLink::create(io_, registry_, std::move(opts), methods_);
        link_->start();
    }

    void checkConnectWaitersOnIo() {
        if (connectWaiters_.empty() || !link_) {
            return;
        }
        const json        st    = link_->status();
        const std::string state = st.value("state", "idle");
        if (state == "online") {
            auto snapshot = std::move(connectWaiters_);
            connectWaiters_.clear();
            const auto resp = controlOk(buildLocalControlStatusOnIo());
            for (auto& w : snapshot) {
                if (w.timer) w.timer->cancel();
                if (w.respond) w.respond(resp);
            }
        } else if (state == "rejected" || state == "timed_out") {
            auto snapshot = std::move(connectWaiters_);
            connectWaiters_.clear();
            const json errObj = st.value("last_error", json::object());
            const auto code =
                errorCodeFromString(errObj.value("code", "")).value_or(ErrorCode::device_not_paired);
            const std::string msg =
                errObj.is_object() ? errObj.value("message", "Pairing rejected or timed out") : "Pairing failed";
            // 若尚未完成任何有效配对，失败后立即释放临时 PcLink，避免未配对空闲态长期残留旧 last_error
            if (savedToken_.empty()) {
                savedEndpoints_.clear();
                link_->stop();
                link_.reset();
            }
            const auto resp = controlFail(makeError(code, msg), buildLocalControlStatusOnIo());
            for (auto& w : snapshot) {
                if (w.timer) w.timer->cancel();
                if (w.respond) w.respond(resp);
            }
        }
    }

    json buildLocalControlStatusOnIo() const {
        json eps = json::array();
        for (const auto& e : savedEndpoints_) {
            eps.push_back(e);
        }
        return json{
            {"running", true},
            {"pid", currentProcessId()},
            {"version", options_.version},
            {"home", pathToUtf8(options_.home)},
            {"device_id", deviceId_},
            {"device_name", deviceName_},
            {"configured", !savedEndpoints_.empty() && !savedToken_.empty()},
            {"endpoints", std::move(eps)},
            {"paired_pc", pairedPc_},
            {"link", link_ ? link_->status() : json{{"state", "idle"}}},
            {"game", currentGameSnapshotOnIo()},
            {"mcdk_available", !mcdkExe_.empty()},
#ifdef _WIN32
            {"capture_available", apiBridge_ && apiBridge_->available()},
#else
            {"capture_available", false},
#endif
        };
    }

    void dispatchControl(const std::string& method, const json& params, ControlRespond respond) {
        if (method == "daemon.status" || method == "agent.status") {
            respond(controlOk(buildLocalControlStatusOnIo()));
            return;
        }
        if (method == "daemon.stop" || method == "agent.stop") {
            respond(controlOk({{"stopping", true}}));
            asio::post(io_, [this] { shutdown(); });
            return;
        }
        if (method == "agent.reconnect") {
            if (savedEndpoints_.empty() || savedToken_.empty()) {
                respond(controlFail(
                    makeError(ErrorCode::device_not_paired, "Remote PC agent is not paired with any master PC"),
                    buildLocalControlStatusOnIo()
                ));
                return;
            }
            startPcLink(savedEndpoints_, savedToken_, false);
            respond(controlOk(buildLocalControlStatusOnIo()));
            return;
        }
        if (method == "agent.disconnect") {
            if (link_) {
                link_->stop();
                link_.reset();
            }
            savedEndpoints_.clear();
            savedToken_.clear();
            pairedPc_ = json(nullptr);
            saveConfig();
#ifdef _WIN32
            if (gamePhase_ != "none" && gamePhase_ != "exited" && !mcdkExe_.empty()) {
                (void)runHiddenWinProcess(
                    mcdkExe_, {"stop", "--project", pathToUtf8(workspaceDir()), "--session", kManagedSessionName}, 10000
                );
                gamePhase_ = "exited";
            }
#endif
            respond(controlOk(buildLocalControlStatusOnIo()));
            return;
        }
        if (method == "agent.connect") {
            const std::string rawTarget  = params.value("target", "");
            const std::string rawCode    = params.value("code", "");
            const std::string customName = trimAscii(params.value("device_name", ""));
            const int         waitMs     = std::clamp(params.value("wait_ms", 15000), 0, 60000);

            auto parsed = parsePcAgentPairTarget(rawTarget, rawCode);
            if (!parsed) {
                respond(controlFail(std::move(parsed).error()));
                return;
            }
            if (!customName.empty()) {
                deviceName_ = customName;
                saveConfig();
            }
            savedEndpoints_ = parsed.value().endpoints;
            startPcLink(parsed.value().endpoints, parsed.value().token, true);

            if (waitMs <= 0) {
                respond(controlOk(buildLocalControlStatusOnIo()));
                return;
            }

            auto timer = std::make_shared<asio::steady_timer>(io_, std::chrono::milliseconds(waitMs));
            connectWaiters_.push_back(ConnectWaiter{timer, std::move(respond)});
            timer->async_wait([this, timer](const asio::error_code& ec) {
                if (ec) {
                    return;
                }
                for (auto it = connectWaiters_.begin(); it != connectWaiters_.end(); ++it) {
                    if (it->timer == timer) {
                        auto cb = std::move(it->respond);
                        connectWaiters_.erase(it);
                        if (savedToken_.empty() && link_) {
                            savedEndpoints_.clear();
                            link_->stop();
                            link_.reset();
                        }
                        if (cb) {
                            cb(controlFail(
                                makeError(ErrorCode::timeout, "Timed out connecting to master PC (check IP, port 47120 & firewall)"),
                                buildLocalControlStatusOnIo()
                            ));
                        }
                        break;
                    }
                }
            });
            checkConnectWaitersOnIo();
            return;
        }
        respond(controlFail(makeError(ErrorCode::invalid_argument, "Unknown pc-agent control method: " + method)));
    }

    void shutdown() {
        if (stopped_) {
            return;
        }
        stopped_ = true;
        pollTimer_.cancel();
        idleTimer_.cancel();
        if (link_) {
            link_->stop();
            link_.reset();
        }
        for (auto& w : connectWaiters_) {
            if (w.timer) w.timer->cancel();
            if (w.respond) {
                w.respond(controlFail(makeError(ErrorCode::daemon_unavailable, "pc-agent is stopping")));
            }
        }
        connectWaiters_.clear();
#ifdef _WIN32
        if (gamePhase_ != "none" && gamePhase_ != "exited" && !mcdkExe_.empty()) {
            (void)runHiddenWinProcess(
                mcdkExe_, {"stop", "--project", pathToUtf8(workspaceDir()), "--session", kManagedSessionName}, 10000
            );
        }
#endif
        if (control_) {
            control_->stop();
        }
        auto timer = std::make_shared<asio::steady_timer>(io_, std::chrono::milliseconds(120));
        timer->async_wait([this, timer](const asio::error_code&) {
            work_.reset();
            io_.stop();
        });
    }

    struct LogEntry {
        std::uint64_t seq         = 0;
        std::int64_t  timestampMs = 0;
        std::string   level;
        std::string   text;
    };

    PcAgentDaemonOptions                                       options_;
    asio::io_context                                           io_;
    asio::executor_work_guard<asio::io_context::executor_type> work_;
    asio::steady_timer                                         pollTimer_;
    asio::steady_timer                                         idleTimer_;
    link::TransportRegistry                                    registry_;
    std::shared_ptr<ControlServer>                             control_;
    std::string                                                controlToken_;
    std::int64_t                                               startedAt_ = 0;
    Clock::time_point                                          lastActivity_{};
    bool                                                       stopped_ = false;

    std::string              deviceId_;
    std::string              deviceName_;
    std::vector<std::string> savedEndpoints_;
    std::string              savedToken_;
    json                     pairedPc_ = nullptr;

    std::shared_ptr<const link::RpcMethodTable> methods_;
    link::ChannelAcceptor                       acceptChannel_;
    std::shared_ptr<agent::PcLink>              link_;
    std::list<ConnectWaiter>                    connectWaiters_;

    fs::path           mcdkExe_;
    fs::path           cachedSessionFile_;
    LocalMcpClient     mcpClient_;
#ifdef _WIN32
    std::shared_ptr<McdkApiDynamicBridge> apiBridge_;
#endif

    std::string                activeSessionId_;
    std::string                activeWorldId_;
    std::string                activeWorldName_;
    std::string                gamePhase_ = "none";
    std::int64_t               gameStartedAt_ = 0;
    int                        worldEpoch_    = 0;
    int                        activeMcpPort_ = 0;
    std::string                activeMcpToken_;
    std::atomic<unsigned int>  activeTargetPid_{0};
    std::string                lastLaunchFingerprint_;
    std::set<std::string>      worldsNeedingReset_;

    std::deque<LogEntry> logRing_;
    std::uint64_t        lastLogSeq_      = 0;
    std::uint64_t        mcdkLogCursor_   = 0;
    bool                 logPullInFlight_ = false;

    std::mutex                        workerMutex_;
    std::condition_variable           workerCv_;
    std::deque<std::function<void()>> taskQueue_;
    std::thread                       taskThread_;
    bool                              stoppingWorkers_ = false;
};

// ---- 远程配对链接密文认证解密（HMAC-SHA256-CTR + 96-bit HMAC-SHA256 Tag） ----

constexpr std::uint8_t     kPairCipherVersion    = 0x01;
constexpr std::size_t      kPairCipherNonceBytes = 12;
constexpr std::size_t      kPairCipherTagBytes   = 12;
constexpr std::string_view kPairCipherEncKey     = "MCDevBench-PairLink-EncKey-2026!";
constexpr std::string_view kPairCipherMacKey     = "MCDevBench-PairLink-MacKey-2026!";

constexpr std::array<std::uint32_t, 64> kSha256K = {
    0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U, 0x3956c25bU, 0x59f111f1U, 0x923f82a4U, 0xab1c5ed5U,
    0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U, 0x72be5d74U, 0x80deb1feU, 0x9bdc06a7U, 0xc19bf174U,
    0xe49b69c1U, 0xefbe4786U, 0x0fc19dc6U, 0x240ca1ccU, 0x2de92c6fU, 0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU,
    0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U, 0xc6e00bf3U, 0xd5a79147U, 0x06ca6351U, 0x14292967U,
    0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU, 0x53380d13U, 0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U,
    0xa2bfe8a1U, 0xa81a664bU, 0xc24b8b70U, 0xc76c51a3U, 0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U,
    0x19a4c116U, 0x1e376c08U, 0x2748774cU, 0x34b0bcb5U, 0x391c0cb3U, 0x4ed8aa4aU, 0x5b9cca4fU, 0x682e6ff3U,
    0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U, 0x90befffaU, 0xa4506cebU, 0xbef9a3f7U, 0xc67178f2U,
};

constexpr std::uint32_t rotr32(const std::uint32_t x, const unsigned n) noexcept {
    return (x >> n) | (x << (32U - n));
}

std::array<std::uint8_t, 32> sha256Digest(std::span<const std::uint8_t> data) {
    std::array<std::uint32_t, 8> h = {
        0x6a09e667U, 0xbb67ae85U, 0x3c6ef372U, 0xa54ff53aU,
        0x510e527fU, 0x9b05688cU, 0x1f83d9abU, 0x5be0cd19U,
    };

    const std::uint64_t bitLen = static_cast<std::uint64_t>(data.size()) * 8ULL;
    Bytes               padded(data.begin(), data.end());
    padded.push_back(0x80U);
    while ((padded.size() % 64U) != 56U) {
        padded.push_back(0x00U);
    }
    for (int shift = 56; shift >= 0; shift -= 8) {
        padded.push_back(static_cast<std::uint8_t>((bitLen >> shift) & 0xFFU));
    }

    std::array<std::uint32_t, 64> w{};
    for (std::size_t chunk = 0; chunk < padded.size(); chunk += 64U) {
        for (std::size_t i = 0; i < 16U; ++i) {
            const std::size_t p = chunk + i * 4U;
            w[i]                = (static_cast<std::uint32_t>(padded[p]) << 24U)
                 | (static_cast<std::uint32_t>(padded[p + 1]) << 16U)
                 | (static_cast<std::uint32_t>(padded[p + 2]) << 8U)
                 | static_cast<std::uint32_t>(padded[p + 3]);
        }
        for (std::size_t i = 16U; i < 64U; ++i) {
            const std::uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3U);
            const std::uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10U);
            w[i]                   = w[i - 16] + s0 + w[i - 7] + s1;
        }
        std::uint32_t a = h[0], b = h[1], c = h[2], d = h[3];
        std::uint32_t e = h[4], f = h[5], g = h[6], hh = h[7];
        for (std::size_t i = 0; i < 64U; ++i) {
            const std::uint32_t S1   = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
            const std::uint32_t ch   = (e & f) ^ ((~e) & g);
            const std::uint32_t tmp1 = hh + S1 + ch + kSha256K[i] + w[i];
            const std::uint32_t S0   = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
            const std::uint32_t maj  = (a & b) ^ (a & c) ^ (b & c);
            const std::uint32_t tmp2 = S0 + maj;
            hh                       = g;
            g                        = f;
            f                        = e;
            e                        = d + tmp1;
            d                        = c;
            c                        = b;
            b                        = a;
            a                        = tmp1 + tmp2;
        }
        h[0] += a;
        h[1] += b;
        h[2] += c;
        h[3] += d;
        h[4] += e;
        h[5] += f;
        h[6] += g;
        h[7] += hh;
    }

    std::array<std::uint8_t, 32> out{};
    for (std::size_t i = 0; i < 8U; ++i) {
        out[i * 4U]     = static_cast<std::uint8_t>((h[i] >> 24U) & 0xFFU);
        out[i * 4U + 1] = static_cast<std::uint8_t>((h[i] >> 16U) & 0xFFU);
        out[i * 4U + 2] = static_cast<std::uint8_t>((h[i] >> 8U) & 0xFFU);
        out[i * 4U + 3] = static_cast<std::uint8_t>(h[i] & 0xFFU);
    }
    return out;
}

std::array<std::uint8_t, 32> hmacSha256(std::string_view key, std::span<const std::uint8_t> message) {
    std::array<std::uint8_t, 64> keyBlock{};
    if (key.size() > 64U) {
        const auto hashed = sha256Digest(asBytes(key));
        std::copy(hashed.begin(), hashed.end(), keyBlock.begin());
    } else {
        for (std::size_t i = 0; i < key.size(); ++i) {
            keyBlock[i] = static_cast<std::uint8_t>(key[i]);
        }
    }

    Bytes inner;
    inner.reserve(64U + message.size());
    for (std::size_t i = 0; i < 64U; ++i) {
        inner.push_back(static_cast<std::uint8_t>(keyBlock[i] ^ 0x36U));
    }
    inner.insert(inner.end(), message.begin(), message.end());
    const auto innerHash = sha256Digest(inner);

    std::array<std::uint8_t, 96> outer{};
    for (std::size_t i = 0; i < 64U; ++i) {
        outer[i] = static_cast<std::uint8_t>(keyBlock[i] ^ 0x5cU);
    }
    std::copy(innerHash.begin(), innerHash.end(), outer.begin() + 64U);
    return sha256Digest(outer);
}

std::optional<Bytes> decodeBase64UrlNoPad(std::string_view text) {
    if (text.empty()) {
        return std::nullopt;
    }
    std::string stdB64;
    stdB64.reserve(text.size() + 4U);
    for (const char ch : text) {
        if (ch == '-') {
            stdB64.push_back('+');
        } else if (ch == '_') {
            stdB64.push_back('/');
        } else if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
            stdB64.push_back(ch);
        } else {
            return std::nullopt;
        }
    }
    const std::size_t pad = (4U - (stdB64.size() % 4U)) % 4U;
    if (pad == 3U) {
        return std::nullopt;
    }
    stdB64.append(pad, '=');
    return fromBase64(stdB64);
}

std::optional<std::string> decryptPairCipherParam(std::string_view cipherB64Url) {
    const auto packet = decodeBase64UrlNoPad(cipherB64Url);
    constexpr std::size_t kMinLen = 1U + kPairCipherNonceBytes + 1U + kPairCipherTagBytes;
    if (!packet || packet->size() < kMinLen || (*packet)[0] != kPairCipherVersion) {
        return std::nullopt;
    }
    const std::size_t macInputLen = packet->size() - kPairCipherTagBytes;
    const auto expectedMac = hmacSha256(kPairCipherMacKey, std::span<const std::uint8_t>(packet->data(), macInputLen));
    std::uint8_t diff = 0;
    for (std::size_t i = 0; i < kPairCipherTagBytes; ++i) {
        diff |= static_cast<std::uint8_t>((*packet)[macInputLen + i] ^ expectedMac[i]);
    }
    if (diff != 0) {
        return std::nullopt;
    }

    const std::uint8_t* nonce      = packet->data() + 1U;
    const std::uint8_t* cipher     = packet->data() + 1U + kPairCipherNonceBytes;
    const std::size_t   cipherSize = macInputLen - 1U - kPairCipherNonceBytes;
    std::string         plain(cipherSize, '\0');

    std::size_t   offset  = 0;
    std::uint32_t counter = 0;
    while (offset < cipherSize) {
        std::array<std::uint8_t, kPairCipherNonceBytes + 4U> blockInput{};
        std::copy(nonce, nonce + kPairCipherNonceBytes, blockInput.begin());
        blockInput[kPairCipherNonceBytes]     = static_cast<std::uint8_t>((counter >> 24U) & 0xFFU);
        blockInput[kPairCipherNonceBytes + 1] = static_cast<std::uint8_t>((counter >> 16U) & 0xFFU);
        blockInput[kPairCipherNonceBytes + 2] = static_cast<std::uint8_t>((counter >> 8U) & 0xFFU);
        blockInput[kPairCipherNonceBytes + 3] = static_cast<std::uint8_t>(counter & 0xFFU);
        const auto ks    = hmacSha256(kPairCipherEncKey, blockInput);
        const auto chunk = std::min<std::size_t>(32U, cipherSize - offset);
        for (std::size_t i = 0; i < chunk; ++i) {
            plain[offset + i] = static_cast<char>(cipher[offset + i] ^ ks[i]);
        }
        offset += chunk;
        ++counter;
    }
    return plain;
}

} // namespace

Result<ParsedPcPairTarget> parsePcAgentPairTarget(std::string_view hostOrUri, std::string_view explicitCode) {
    const std::string raw  = trimAscii(hostOrUri);
    const std::string code = trimAscii(explicitCode);
    if (raw.empty()) {
        return makeError(
            ErrorCode::invalid_argument,
            "Master PC address or pairing URI is required",
            "Pass --host <ip:47120> --code <6-digit-code> or paste the mcdevbench://pair?... URI"
        );
    }

    // 1. 解析完整配对 URI（支持自动从带前后说明文字的文本中提取 mcdevbench://pair?... 或 netherlink://pair?...）
    std::string extractedUri;
    {
        std::string lowerRaw = raw;
        std::transform(lowerRaw.begin(), lowerRaw.end(), lowerRaw.begin(), [](unsigned char c) {
            return static_cast<char>(std::tolower(c));
        });
        auto uriPos = lowerRaw.find("mcdevbench://pair?");
        if (uriPos == std::string::npos) {
            uriPos = lowerRaw.find("netherlink://pair?");
        }
        if (uriPos == std::string::npos) {
            uriPos = lowerRaw.find("netherlink-mcdk://pair?");
        }
        if (uriPos != std::string::npos) {
            std::size_t endPos = uriPos;
            while (endPos < raw.size()) {
                const unsigned char ch = static_cast<unsigned char>(raw[endPos]);
                if (std::isspace(ch) != 0 || ch == '"' || ch == '\'' || ch == '<' || ch == '>') {
                    break;
                }
                ++endPos;
            }
            extractedUri = raw.substr(uriPos, endPos - uriPos);
        }
    }
    if (!extractedUri.empty()) {
        const auto  qPos = extractedUri.find('?');
        std::string qs   = extractedUri.substr(qPos + 1);
        if (qs.rfind("c=", 0) == 0) {
            const auto        amp    = std::min(qs.find('&'), qs.size());
            const std::string b64Val = qs.substr(2, amp - 2);
            const auto        plain  = decryptPairCipherParam(b64Val);
            if (!plain) {
                return makeError(
                    ErrorCode::invalid_argument,
                    "Encrypted pairing link is invalid or corrupted",
                    "Copy a fresh remote pairing link from the master PC's Device Pairing panel"
                );
            }
            qs = *plain;
        }
        ParsedPcPairTarget out;
        std::size_t        pos = 0;
        while (pos <= qs.size()) {
            const auto amp  = std::min(qs.find('&', pos), qs.size());
            const auto pair = qs.substr(pos, amp - pos);
            pos             = amp + 1;
            const auto eq   = pair.find('=');
            if (eq == std::string::npos) continue;
            const auto key = pair.substr(0, eq);
            const auto val = urlDecode(pair.substr(eq + 1));
            if (key == "ep" && !val.empty()) {
                // 跳过仅对安卓模拟器有效的 10.0.2.2 宿主机别名
                if (val.find("//10.0.2.2:") != std::string::npos) {
                    continue;
                }
                if (link::parseEndpoint(val)) {
                    out.endpoints.push_back(val);
                }
            } else if (key == "ot" && !val.empty()) {
                out.token = val;
            }
        }
        if (!code.empty()) {
            out.token = code;
        }
        if (out.endpoints.empty()) {
            return makeError(ErrorCode::invalid_argument, "Pairing URI contains no valid master PC endpoint");
        }
        if (out.token.empty()) {
            return makeError(ErrorCode::invalid_argument, "Pairing URI contains no token and no --code was given");
        }
        return out;
    }

    // 2. 解析逗号分隔或单个 host[:port] + 6 位配对码
    if (code.empty()) {
        return makeError(
            ErrorCode::invalid_argument,
            "6-digit pairing code is required when connecting by IP/host",
            "Check the 6-digit pairing code in the master PC's MCDevBench Device Pairing panel"
        );
    }
    ParsedPcPairTarget out;
    out.token         = code;
    std::size_t begin = 0;
    while (begin <= raw.size()) {
        const auto        end  = std::min(raw.find(',', begin), raw.size());
        const std::string item = normalizeHostToEndpointUri(raw.substr(begin, end - begin));
        begin                  = end + 1;
        if (item.empty()) continue;
        auto ep = link::parseEndpoint(item);
        if (!ep) {
            return ep.error();
        }
        out.endpoints.push_back(item);
    }
    if (out.endpoints.empty()) {
        return makeError(ErrorCode::invalid_argument, "Invalid master PC address");
    }
    return out;
}

fs::path defaultPcAgentHome(const std::function<std::optional<std::string>(std::string_view)>& env) {
    if (env) {
        if (const auto custom = env("NLK_PC_AGENT_HOME"); custom && !custom->empty()) {
            return pathFromUtf8(*custom);
        }
#ifdef _WIN32
        if (const auto local = env("LOCALAPPDATA"); local && !local->empty()) {
            return pathFromUtf8(*local) / "MCDevBench" / "RemotePcAgent";
        }
#elif defined(__APPLE__)
        if (const auto home = env("HOME"); home && !home->empty()) {
            return pathFromUtf8(*home) / "Library" / "Application Support" / "MCDevBench" / "RemotePcAgent";
        }
#else
        if (const auto home = env("HOME"); home && !home->empty()) {
            return pathFromUtf8(*home) / ".local" / "share" / "mcdevbench-remote-pc-agent";
        }
#endif
    }
    return fs::temp_directory_path() / "MCDevBench-RemotePcAgent";
}

std::unique_ptr<PcAgentDaemon> PcAgentDaemon::create(PcAgentDaemonOptions options) {
    return std::make_unique<PcAgentDaemonImpl>(std::move(options));
}

} // namespace nl::host
