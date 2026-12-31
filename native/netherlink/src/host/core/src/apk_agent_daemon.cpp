#include "netherlink/host/apk_agent_daemon.hpp"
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
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <ctime>
#include <deque>
#include <fstream>
#include <iomanip>
#include <list>
#include <mutex>
#include <optional>
#include <set>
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

std::int64_t unixMillisNow() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch()
    )
        .count();
}

std::string trimAsciiText(std::string_view s) {
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front()))) {
        s.remove_prefix(1);
    }
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) {
        s.remove_suffix(1);
    }
    return std::string(s);
}

// 统一归一化转译引擎模式，并将历史配置值 "dual" 无缝升迁为 "multi"
std::string normalizeApkJitMode(std::string_view raw) {
    if (raw == "multi" || raw == "dual") {
        return "multi";
    }
    if (raw == "single") {
        return "single";
    }
    return "nemc";
}

json readJsonFile(const fs::path& file) {
    std::ifstream in(file, std::ios::binary);
    return in ? json::parse(in, nullptr, false) : json();
}

bool writeJsonFile(const fs::path& file, const json& value) {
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

#ifdef _WIN32
fs::path currentExeDir() {
    wchar_t     buf[4096]{};
    const DWORD len = GetModuleFileNameW(nullptr, buf, static_cast<DWORD>(std::size(buf)));
    if (len > 0 && len < std::size(buf)) {
        return fs::path(buf).parent_path();
    }
    return {};
}

fs::path findSiblingBinary(const fs::path& explicitPath, std::string_view fileName) {
    std::error_code ec;
    if (!explicitPath.empty() && fs::exists(explicitPath, ec)) {
        return explicitPath;
    }
    const fs::path selfDir = currentExeDir();
    if (!selfDir.empty()) {
        const fs::path direct = selfDir / pathFromUtf8(std::string(fileName));
        if (fs::exists(direct, ec)) {
            return direct;
        }
        // 兼容开发构建树目录结构查找构建产物与 bin/native/windows/x64
        const fs::path buildApkHost = selfDir.parent_path().parent_path() / "apk_host" / pathFromUtf8(std::string(fileName));
        if (fs::exists(buildApkHost, ec)) {
            return buildApkHost;
        }
        fs::path cur = selfDir;
        for (int i = 0; i < 6 && !cur.empty(); ++i) {
            const fs::path candidate = cur / "bin" / "native" / "windows" / "x64" / pathFromUtf8(std::string(fileName));
            if (fs::exists(candidate, ec)) {
                return candidate;
            }
            const fs::path devNemcCandidate = cur / "native" / "nemc-dev-runner" / "build" / "x64-msvc-release" / pathFromUtf8(std::string(fileName));
            if (fs::exists(devNemcCandidate, ec)) {
                return devNemcCandidate;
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

bool isProcessAliveWin(std::uint32_t pid) {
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

void terminateProcessWin(std::uint32_t pid) {
    if (pid == 0) {
        return;
    }
    HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
    if (!h) {
        return;
    }
    TerminateProcess(h, 0);
    WaitForSingleObject(h, 2000);
    CloseHandle(h);
}

std::wstring quoteCommandArg(const std::wstring& arg) {
    if (!arg.empty() && arg.find_first_of(L" \t\n\v\"") == std::wstring::npos) {
        return arg;
    }
    std::wstring out = L"\"";
    for (auto it = arg.begin();; ++it) {
        std::size_t slashCount = 0;
        while (it != arg.end() && *it == L'\\') {
            ++it;
            ++slashCount;
        }
        if (it == arg.end()) {
            out.append(slashCount * 2, L'\\');
            break;
        }
        if (*it == L'"') {
            out.append(slashCount * 2 + 1, L'\\');
            out.push_back(L'"');
        } else {
            out.append(slashCount, L'\\');
            out.push_back(*it);
        }
    }
    out.push_back(L'"');
    return out;
}

std::uint32_t spawnDetachedApkHost(const fs::path& exe, const std::vector<std::wstring>& argList, bool allowForeground) {
    if (exe.empty()) {
        return 0;
    }
    std::wstring cmd = quoteCommandArg(exe.wstring());
    for (const auto& item : argList) {
        cmd.push_back(L' ');
        cmd.append(quoteCommandArg(item));
    }
    std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
    cmdBuf.push_back(L'\0');

    // 不设置 STARTF_USESHOWWINDOW + SW_HIDE，防止 Windows 内核将子进程首次 ShowWindow 强制覆盖为隐藏
    STARTUPINFOW si{};
    si.cb = sizeof(si);

    PROCESS_INFORMATION pi{};
    const fs::path      workDir = exe.parent_path();
    const BOOL          ok      = CreateProcessW(
        exe.c_str(),
        cmdBuf.data(),
        nullptr,
        nullptr,
        FALSE,
        CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
        nullptr,
        workDir.empty() ? nullptr : workDir.c_str(),
        &si,
        &pi
    );
    if (!ok) {
        return 0;
    }
    const auto pid = static_cast<std::uint32_t>(pi.dwProcessId);
    if (allowForeground && pid > 0) {
        AllowSetForegroundWindow(static_cast<DWORD>(pid));
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return pid;
}

// 动态加载 mcdk-api.dll 复用 WGC/DWM 无落盘实时抓帧与静默窗口输入投递
class McdkApiBridge {
public:
    using CaptureFn = int (*)(unsigned int, unsigned int, unsigned char*, std::size_t, int*) noexcept;
    using InputFn   = int (*)(unsigned int, const char*) noexcept;

    explicit McdkApiBridge(const fs::path& dllPath) {
        if (dllPath.empty()) {
            return;
        }
        module_ = LoadLibraryW(dllPath.c_str());
        if (module_) {
            captureFn_ = reinterpret_cast<CaptureFn>(GetProcAddress(module_, "mcdk_api_pc_capture_jpeg"));
            inputFn_   = reinterpret_cast<InputFn>(GetProcAddress(module_, "mcdk_api_pc_post_input_json"));
        }
    }

    ~McdkApiBridge() {
        if (module_) {
            FreeLibrary(module_);
        }
    }

    McdkApiBridge(const McdkApiBridge&)            = delete;
    McdkApiBridge& operator=(const McdkApiBridge&) = delete;

    [[nodiscard]] bool available() const noexcept { return captureFn_ != nullptr && inputFn_ != nullptr; }

    struct CapturedFrame {
        Bytes         jpeg;
        int           width      = 0;
        int           height     = 0;
        int           fullWidth  = 0;
        int           fullHeight = 0;
        std::uint64_t seq        = 0;
        bool          textInput  = false;
    };

    std::optional<CapturedFrame> capture(unsigned int pid, unsigned int maxHeight) const {
        if (!captureFn_ || pid == 0) {
            return std::nullopt;
        }
        std::vector<unsigned char> buf(2U * 1024U * 1024U);
        int                        dimInfo[4]{0, 0, 0, 0};
        const int                  byteLen = captureFn_(pid, maxHeight, buf.data(), buf.size(), dimInfo);
        if (byteLen <= 0 || static_cast<std::size_t>(byteLen) > buf.size()) {
            return std::nullopt;
        }
        CapturedFrame out;
        out.jpeg.assign(buf.begin(), buf.begin() + byteLen);
        out.width      = dimInfo[0] > 0 ? dimInfo[0] : 960;
        out.height     = dimInfo[1] > 0 ? dimInfo[1] : 540;
        out.fullWidth  = dimInfo[2] > 0 ? dimInfo[2] : out.width;
        out.fullHeight = dimInfo[3] > 0 ? dimInfo[3] : out.height;
        return out;
    }

    bool postInput(unsigned int pid, const json& cmd) const {
        if (!inputFn_ || pid == 0) {
            return false;
        }
        const std::string dump = cmd.dump(-1, ' ', false, json::error_handler_t::replace);
        return inputFn_(pid, dump.c_str()) == 1;
    }

private:
    HMODULE   module_    = nullptr;
    CaptureFn captureFn_ = nullptr;
    InputFn   inputFn_   = nullptr;
};

// 解码标准 Base64 字符串为原始字节流
Bytes decodeBase64Bytes(std::string_view input) {
    static constexpr auto decodeChar = [](unsigned char c) -> int {
        if (c >= 'A' && c <= 'Z') return c - 'A';
        if (c >= 'a' && c <= 'z') return c - 'a' + 26;
        if (c >= '0' && c <= '9') return c - '0' + 52;
        if (c == '+') return 62;
        if (c == '/') return 63;
        return -1;
    };
    Bytes out;
    out.reserve((input.size() * 3) / 4);
    std::uint32_t acc  = 0;
    int           bits = 0;
    for (unsigned char ch : input) {
        if (ch == '=') break;
        const int val = decodeChar(ch);
        if (val < 0) continue;
        acc = (acc << 6) | static_cast<std::uint32_t>(val);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push_back(static_cast<std::uint8_t>((acc >> bits) & 0xFF));
        }
    }
    return out;
}

// 持久复用 127.0.0.1 本地控制连接的轻量同步客户端（用于高频 host.input 与 host.capture）
class PersistentHostClient {
public:
    PersistentHostClient() : sock_(io_) {}
    ~PersistentHostClient() { closeSocket(); }

    PersistentHostClient(const PersistentHostClient&)            = delete;
    PersistentHostClient& operator=(const PersistentHostClient&) = delete;

    void abort() noexcept {
        aborted_.store(true, std::memory_order_release);
        std::lock_guard lk(nativeMu_);
        if (nativeSock_ != INVALID_SOCKET) {
            ::shutdown(nativeSock_, SD_BOTH);
        }
    }

    std::optional<json> call(std::uint16_t port, const std::string& token, std::string_view method, const json& params) {
        if (port == 0 || token.empty() || aborted_.load(std::memory_order_acquire)) {
            closeSocket();
            return std::nullopt;
        }
        for (int attempt = 0; attempt < 2 && !aborted_.load(std::memory_order_acquire); ++attempt) {
            if (!ensureConnected(port)) {
                return std::nullopt;
            }
            const std::string body = json{
                {"token", token},
                {"keep_alive", true},
                {"method", method},
                {"params", params},
            }
                                         .dump(-1, ' ', false, json::error_handler_t::replace);
            const auto n = static_cast<std::uint32_t>(body.size());
            const std::array<std::uint8_t, 4> hdr{
                static_cast<std::uint8_t>((n >> 24) & 0xFF),
                static_cast<std::uint8_t>((n >> 16) & 0xFF),
                static_cast<std::uint8_t>((n >> 8) & 0xFF),
                static_cast<std::uint8_t>(n & 0xFF),
            };
            asio::error_code ec;
            const std::array<asio::const_buffer, 2> outBufs{asio::buffer(hdr), asio::buffer(body)};
            asio::write(sock_, outBufs, ec);
            if (ec) {
                closeSocket();
                continue;
            }
            std::array<std::uint8_t, 4> respHdr{};
            asio::read(sock_, asio::buffer(respHdr), ec);
            if (ec) {
                closeSocket();
                continue;
            }
            const std::uint32_t respLen = (std::uint32_t{respHdr[0]} << 24) | (std::uint32_t{respHdr[1]} << 16)
                                        | (std::uint32_t{respHdr[2]} << 8) | std::uint32_t{respHdr[3]};
            if (respLen == 0 || respLen > 16U * 1024U * 1024U) {
                closeSocket();
                return std::nullopt;
            }
            std::string respBody(respLen, '\0');
            asio::read(sock_, asio::buffer(respBody), ec);
            if (ec) {
                closeSocket();
                continue;
            }
            const json parsed = json::parse(respBody, nullptr, false);
            if (!parsed.is_object()) {
                return std::nullopt;
            }
            return parsed;
        }
        return std::nullopt;
    }

private:
    bool ensureConnected(std::uint16_t port) {
        if (aborted_.load(std::memory_order_acquire)) {
            return false;
        }
        if (sock_.is_open() && connectedPort_ == port) {
            return true;
        }
        closeSocket();
        asio::error_code ec;
        sock_.open(asio::ip::tcp::v4(), ec);
        if (ec) {
            return false;
        }
        sock_.set_option(asio::ip::tcp::no_delay(true), ec);
        const DWORD timeoutMs = 2500;
        ::setsockopt(sock_.native_handle(), SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeoutMs), sizeof(timeoutMs));
        ::setsockopt(sock_.native_handle(), SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&timeoutMs), sizeof(timeoutMs));
        {
            std::lock_guard lk(nativeMu_);
            nativeSock_ = sock_.native_handle();
            if (aborted_.load(std::memory_order_acquire)) {
                ::shutdown(nativeSock_, SD_BOTH);
            }
        }
        sock_.connect(asio::ip::tcp::endpoint(asio::ip::address_v4::loopback(), port), ec);
        if (ec || aborted_.load(std::memory_order_acquire)) {
            closeSocket();
            return false;
        }
        connectedPort_ = port;
        return true;
    }

    void closeSocket() {
        {
            std::lock_guard lk(nativeMu_);
            nativeSock_ = INVALID_SOCKET;
        }
        if (sock_.is_open()) {
            asio::error_code ignored;
            sock_.shutdown(asio::ip::tcp::socket::shutdown_both, ignored);
            sock_.close(ignored);
        }
        connectedPort_ = 0;
    }

    asio::io_context      io_;
    asio::ip::tcp::socket sock_;
    std::uint16_t         connectedPort_ = 0;
    std::atomic<bool>     aborted_{false};
    std::mutex            nativeMu_;
    SOCKET                nativeSock_ = INVALID_SOCKET;
};

std::optional<McdkApiBridge::CapturedFrame> decodeCapturedFrameReply(const json& resultObj) {
    if (!resultObj.is_object()) {
        return std::nullopt;
    }
    const std::string b64 = resultObj.value("jpeg_base64", "");
    if (b64.empty()) {
        return std::nullopt;
    }
    McdkApiBridge::CapturedFrame frame;
    frame.jpeg = decodeBase64Bytes(b64);
    if (frame.jpeg.empty()) {
        return std::nullopt;
    }
    frame.seq        = resultObj.value("seq", std::uint64_t(0));
    frame.width      = resultObj.value("width", 960);
    frame.height     = resultObj.value("height", 540);
    frame.fullWidth  = resultObj.value("full_width", frame.width);
    frame.fullHeight = resultObj.value("full_height", frame.height);
    frame.textInput  = resultObj.value("text_input", false);
    return frame;
}

std::optional<McdkApiBridge::CapturedFrame> captureApkHostGlFrame(
    std::uint16_t       hostPort,
    const std::string&  hostToken,
    unsigned int        maxHeight,
    std::uint64_t       afterSeq,
    std::uint32_t       waitMs
) {
    if (hostPort == 0 || hostToken.empty()) {
        return std::nullopt;
    }
    auto resp = controlCall(
        hostPort,
        hostToken,
        "host.capture",
        json{
            {"max_height", static_cast<int>(maxHeight)},
            {"after_seq", afterSeq},
            {"timeout_ms", static_cast<int>(waitMs)},
        },
        std::chrono::milliseconds(waitMs + 2500)
    );
    if (!resp.ok) {
        return std::nullopt;
    }
    return decodeCapturedFrameReply(resp.result);
}

// APK 转译器实时画面推流通道（kind == "screen.stream"）
class ApkScreenStreamChannel : public std::enable_shared_from_this<ApkScreenStreamChannel> {
public:
    using HostEndpointQuery = std::function<std::pair<std::uint16_t, std::string>()>;

    ApkScreenStreamChannel(
        asio::io_context&              io,
        std::weak_ptr<link::MuxSession> mux,
        std::uint32_t                  channel,
        std::shared_ptr<McdkApiBridge> api,
        std::function<unsigned int()>  resolveGamePid,
        HostEndpointQuery              resolveHostEndpoint
    )
        : io_(io),
          mux_(std::move(mux)),
          channel_(channel),
          api_(std::move(api)),
          resolveGamePid_(std::move(resolveGamePid)),
          resolveHostEndpoint_(std::move(resolveHostEndpoint)) {}

    ~ApkScreenStreamChannel() { stopWorker(); }

    link::ChannelHandlers handlers(const json& meta) {
        fps_.store(std::clamp(meta.value("fps", 35), 5, 60), std::memory_order_relaxed);
        maxEdge_.store(std::clamp(meta.value("max_edge", 1920), 256, 3840), std::memory_order_relaxed);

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
        stopFlag_.store(false, std::memory_order_release);
        inputClient_   = std::make_shared<PersistentHostClient>();
        captureClient_ = std::make_shared<PersistentHostClient>();
        auto weak      = weak_from_this();
        inputWorker_   = std::thread([weak, inputClient = inputClient_] {
            for (;;) {
                json cmd;
                std::shared_ptr<ApkScreenStreamChannel> self;
                {
                    auto locked = weak.lock();
                    if (!locked) {
                        break;
                    }
                    std::unique_lock lk(locked->inputMutex_);
                    locked->inputCv_.wait(lk, [&] {
                        return locked->stopFlag_.load(std::memory_order_acquire) || !locked->inputQueue_.empty();
                    });
                    if (locked->inputQueue_.empty() && locked->stopFlag_.load(std::memory_order_acquire)) {
                        break;
                    }
                    cmd  = std::move(locked->inputQueue_.front());
                    locked->inputQueue_.pop_front();
                    self = locked;
                }
                const auto ep = self->resolveHostEndpoint_
                                  ? self->resolveHostEndpoint_()
                                  : std::pair<std::uint16_t, std::string>{0, {}};
                bool delivered = false;
                if (ep.first > 0 && !ep.second.empty()) {
                    auto resp = inputClient->call(ep.first, ep.second, "host.input", cmd);
                    delivered = resp.has_value() && resp->value("ok", false);
                }
                if (!delivered && self->api_ && self->resolveGamePid_) {
                    const unsigned int pid = self->resolveGamePid_();
                    if (pid > 0) {
                        (void)self->api_->postInput(pid, cmd);
                    }
                }
            }
        });

        worker_ = std::thread([weak, captureClient = captureClient_] {
            const auto           startedAt = Clock::now();
            std::uint64_t        lastSeq   = 0;
            while (true) {
                auto self = weak.lock();
                if (!self || self->stopFlag_.load(std::memory_order_acquire)) {
                    break;
                }
                const int          fps       = std::clamp(self->fps_.load(std::memory_order_relaxed), 5, 60);
                const auto         interval  = std::chrono::milliseconds(std::max(15, 1000 / fps));
                const auto         tickStart = Clock::now();
                const unsigned int targetPid = self->resolveGamePid_ ? self->resolveGamePid_() : 0U;
                const int          maxEdge   = self->maxEdge_.load(std::memory_order_relaxed);
                const int          vpHeight  = self->viewportHeight_.load(std::memory_order_relaxed);
                const unsigned int maxHeight = static_cast<unsigned int>(
                    vpHeight > 0
                        ? std::clamp(vpHeight, 180, 2160)
                        : std::clamp((maxEdge * 9) / 16, 180, 2160)
                );
                const auto         ep        = self->resolveHostEndpoint_
                                                 ? self->resolveHostEndpoint_()
                                                 : std::pair<std::uint16_t, std::string>{0, {}};

                std::optional<McdkApiBridge::CapturedFrame> cap;
                if (ep.first > 0 && !ep.second.empty()) {
                    auto resp = captureClient->call(
                        ep.first,
                        ep.second,
                        "host.capture",
                        json{
                            {"max_height", static_cast<int>(maxHeight)},
                            {"after_seq", lastSeq},
                            {"timeout_ms", 120},
                        }
                    );
                    if (resp && resp->value("ok", false) && resp->contains("result")) {
                        cap = decodeCapturedFrameReply((*resp)["result"]);
                    }
                    if (cap && cap->seq > 0) {
                        if (cap->seq == lastSeq) {
                            cap.reset();
                        } else {
                            lastSeq = cap->seq;
                        }
                    }
                } else if (targetPid > 0 && self->api_) {
                    cap = self->api_->capture(targetPid, maxHeight);
                }

                if (cap && !cap->jpeg.empty()) {
                    {
                        const auto ptsUs = static_cast<std::uint64_t>(
                            std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - startedAt).count()
                        );
                        Bytes nlsv;
                        nlsv.reserve(24U + cap->jpeg.size());
                        nlsv.push_back('N');
                        nlsv.push_back('L');
                        nlsv.push_back('S');
                        nlsv.push_back('V');
                        nlsv.push_back(3);
                        nlsv.push_back(static_cast<std::uint8_t>(0x01 | (cap->textInput ? 0x04 : 0x00)));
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
                self.reset();
                const auto elapsed = Clock::now() - tickStart;
                if (elapsed < interval) {
                    std::this_thread::sleep_for(interval - elapsed);
                }
            }
        });
    }

    void stopWorker() {
        stopFlag_.store(true, std::memory_order_release);
        if (inputClient_) {
            inputClient_->abort();
        }
        if (captureClient_) {
            captureClient_->abort();
        }
        inputCv_.notify_all();
        if (inputWorker_.joinable()) {
            if (inputWorker_.get_id() == std::this_thread::get_id()) {
                inputWorker_.detach();
            } else {
                inputWorker_.join();
            }
        }
        if (worker_.joinable()) {
            if (worker_.get_id() == std::this_thread::get_id()) {
                worker_.detach();
            } else {
                worker_.join();
            }
        }
        inputClient_.reset();
        captureClient_.reset();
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
                {"encoder", "apk-translator-wgc"},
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
        queuedFrame_ = std::move(nlsv);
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

        if (!sendingPacket_.empty() && !sendPacket(sendingPacket_)) {
            return;
        }
        if (queuedMeta_) {
            sendingPacket_ = std::move(*queuedMeta_);
            queuedMeta_.reset();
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
            fps_.store(std::clamp(cmd["fps"].get<int>(), 5, 60), std::memory_order_relaxed);
        }
        if (op == "update" && cmd.contains("max_edge") && cmd["max_edge"].is_number_integer()) {
            maxEdge_.store(std::clamp(cmd["max_edge"].get<int>(), 256, 3840), std::memory_order_relaxed);
            viewportHeight_.store(0, std::memory_order_relaxed);
        }
        if (op == "viewport_size") {
            const int w = std::clamp(cmd.value("width", 1280), 320, 3840);
            const int h = std::clamp(cmd.value("height", 720), 240, 2160);
            viewportHeight_.store(h, std::memory_order_relaxed);
            maxEdge_.store(std::max(w, h), std::memory_order_relaxed);
            enqueueInputCommand({{"op", "viewport_size"}, {"width", w}, {"height", h}});
        } else if (op == "stop") {
            closed_ = true;
            releaseInput();
            stopWorker();
            if (auto mux = mux_.lock()) {
                mux->closeChannel(channel_, {{"ok", true}});
            }
        } else if (op == "touch" || op == "key" || op == "text") {
            enqueueInputCommand(cmd);
        }
    }

    void enqueueInputCommand(json cmd) {
        {
            std::lock_guard lk(inputMutex_);
            if (!inputQueue_.empty()) {
                auto& back = inputQueue_.back();
                if ((cmd.value("op", "") == "touch" && cmd.value("phase", "") == "move"
                     && back.value("op", "") == "touch" && back.value("phase", "") == "move")
                    || (cmd.value("op", "") == "viewport_size" && back.value("op", "") == "viewport_size")) {
                    back = std::move(cmd);
                    return;
                }
            }
            if (inputQueue_.size() >= 256) {
                inputQueue_.clear();
                inputQueue_.push_back({{"op", "touch"}, {"phase", "cancel"}});
                inputQueue_.push_back({{"op", "key"}, {"action", "release_all"}});
            }
            inputQueue_.push_back(std::move(cmd));
        }
        inputCv_.notify_one();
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
        enqueueInputCommand({{"op", "touch"}, {"phase", "cancel"}});
        enqueueInputCommand({{"op", "key"}, {"action", "release_all"}});
    }

    asio::io_context&               io_;
    std::weak_ptr<link::MuxSession> mux_;
    std::uint32_t                   channel_;
    std::shared_ptr<McdkApiBridge>  api_;
    std::function<unsigned int()>   resolveGamePid_;
    HostEndpointQuery               resolveHostEndpoint_;
    std::atomic<bool>               stopFlag_{false};
    std::atomic<int>                fps_{35};
    std::atomic<int>                maxEdge_{1920};
    std::atomic<int>                viewportHeight_{0};
    std::thread                             worker_;
    std::thread                             inputWorker_;
    std::shared_ptr<PersistentHostClient>   inputClient_;
    std::shared_ptr<PersistentHostClient>   captureClient_;
    std::mutex                      inputMutex_;
    std::condition_variable         inputCv_;
    std::deque<json>                inputQueue_;
    bool                            closed_ = false;
    std::string                     lastMetaKey_;
    std::optional<Bytes>            queuedMeta_;
    std::optional<Bytes>            queuedFrame_;
    Bytes                           sendingPacket_;
    std::size_t                     sendOffset_ = 0;
};
#endif

struct ConnectWaiterEntry {
    std::shared_ptr<asio::steady_timer> timer;
    ControlRespond                      respond;
};

class ApkAgentDaemonImpl final : public ApkAgentDaemon {
public:
    explicit ApkAgentDaemonImpl(ApkAgentDaemonOptions options)
        : options_(std::move(options)),
          work_(asio::make_work_guard(io_)),
          pollTimer_(io_),
          idleTimer_(io_),
          registry_(link::makeDefaultTransportRegistry(io_)) {}

    ~ApkAgentDaemonImpl() override {
        stopWorkerThread();
#ifdef _WIN32
        releaseSingleInstanceMutex();
#endif
    }

    Result<void> start() override {
        std::error_code ec;
        fs::create_directories(options_.home, ec);

#ifdef _WIN32
        if (!acquireSingleInstanceMutex()) {
            return makeError(
                ErrorCode::daemon_unavailable,
                "Another apk-agent instance is already running for " + pathToUtf8(options_.home)
            );
        }
        apkHostExe_           = findSiblingBinary(options_.apkHostExecutable, "nl_apk_host.exe");
        nemcRunnerExe_        = findSiblingBinary({}, "nemc-dev-runner.exe");
        const fs::path apiDll = findSiblingBinary(options_.mcdkApiLibrary, "mcdk-api.dll");
        apiBridge_            = std::make_shared<McdkApiBridge>(apiDll);
#endif

        loadOrInitConfig();
        ensureRuntimeDirectories();
        controlToken_ = randomHex(16);

        rebuildRpcMethodTableOnIo();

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
        startedAt_    = unixMillisNow();
        lastActivity_ = Clock::now();

        if (!writeJsonFile(
                infoPath(),
                {{"pid", currentProcessId()},
                 {"port", control_->port()},
                 {"token", controlToken_},
                 {"version", options_.version},
                 {"started_at", startedAt_},
                 {"kind", "apk-agent"}}
            )) {
            return makeError(ErrorCode::daemon_unavailable, "Cannot write " + pathToUtf8(infoPath()));
        }

        writeAgentLog("apk-agent started on 127.0.0.1:" + std::to_string(control_->port()) + " as '" + deviceName_ + "'");

        if (!savedEndpointList_.empty() && !savedToken_.empty()) {
            startPcLinkOnIo(savedEndpointList_, savedToken_, false);
        }

        scheduleHostPoll();
        scheduleIdleCheck();
        return {};
    }

    void run() override {
        io_.run();
        if (const auto cur = readDaemonInfo(options_.home); cur && cur->token == controlToken_) {
            std::error_code ignored;
            fs::remove(infoPath(), ignored);
        }
        writeAgentLog("apk-agent stopped");
#ifdef _WIN32
        releaseSingleInstanceMutex();
#endif
    }

    void stopAsync() override {
        asio::post(io_, [this] { shutdownOnIo(); });
    }

    [[nodiscard]] DaemonInfo info() const override {
        return {currentProcessId(), control_ ? control_->port() : std::uint16_t{0}, controlToken_, options_.version};
    }

private:
    fs::path infoPath() const { return options_.home / "daemon.json"; }
    fs::path configPath() const { return options_.home / "config.json"; }
    fs::path hostRecordPath() const { return options_.home / "apk_host.json"; }
    fs::path effectiveRuntimeDir() const {
        return runtimeDir_.empty() ? (options_.home / "runtime") : runtimeDir_;
    }
    fs::path defaultManagedApkPath() const { return effectiveRuntimeDir() / "app" / "base.apk"; }
    fs::path effectiveApkPath() const {
        std::error_code ec;
        const fs::path  managed = defaultManagedApkPath();
        if (fs::is_regular_file(managed, ec)) {
            return managed;
        }
        if (!apkPath_.empty() && fs::is_regular_file(apkPath_, ec)) {
            return apkPath_;
        }
        return apkPath_.empty() ? managed : apkPath_;
    }
    fs::path rootfsDir() const { return effectiveRuntimeDir() / "rootfs"; }
    fs::path filesDir() const { return rootfsDir() / "data" / "files"; }
    fs::path sdcardFilesDir() const { return rootfsDir() / "sdcard" / "files"; }
    fs::path jitCacheDir() const { return effectiveRuntimeDir() / "jit-cache"; }

    void ensureRuntimeDirectories() const {
        std::error_code ec;
        fs::create_directories(filesDir(), ec);
        fs::create_directories(sdcardFilesDir(), ec);
        fs::create_directories(rootfsDir() / "data" / "cache", ec);
        fs::create_directories(jitCacheDir(), ec);
    }

    void writeAgentLog(const std::string& line) {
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

    void appendSystemLogOnIo(const std::string& level, std::string text) {
        logRing_.push_back(LogItem{++lastLogSeq_, unixMillisNow(), level, std::move(text)});
        while (logRing_.size() > 4000) {
            logRing_.pop_front();
        }
    }

    void loadOrInitConfig() {
        const json cfg = readJsonFile(configPath());
        if (cfg.is_object()) {
            deviceId_      = cfg.value("device_id", "");
            deviceName_    = cfg.value("device_name", "");
            savedToken_    = cfg.value("token", "");
            apkPath_       = pathFromUtf8(cfg.value("apk_path", ""));
            angleDir_      = pathFromUtf8(cfg.value("angle_dir", ""));
            runtimeDir_    = pathFromUtf8(cfg.value("runtime_dir", ""));
            jitMode_       = cfg.value("jit_mode", "nemc");
            windowVisible_ = cfg.value("window_visible", false);
            if (cfg.contains("paired_pc") && cfg["paired_pc"].is_object()) {
                pairedPc_ = cfg["paired_pc"];
            }
            if (cfg.contains("endpoints") && cfg["endpoints"].is_array()) {
                for (const auto& ep : cfg["endpoints"]) {
                    if (ep.is_string() && !ep.get<std::string>().empty()) {
                        savedEndpointList_.push_back(ep.get<std::string>());
                    }
                }
            }
        }
        if (deviceId_.size() < 8) {
            deviceId_ = "apk-" + randomHex(10);
        }
        if (deviceName_.empty() || deviceName_ == "APK 动态转译器") {
            deviceName_ = "APK Translator";
        }
        jitMode_ = normalizeApkJitMode(jitMode_);
        saveConfig();
    }

    void saveConfig() {
        json epJson = json::array();
        for (const auto& ep : savedEndpointList_) {
            epJson.push_back(ep);
        }
        writeJsonFile(
            configPath(),
            {{"device_id", deviceId_},
             {"device_name", deviceName_},
             {"apk_path", pathToUtf8(apkPath_)},
             {"angle_dir", pathToUtf8(angleDir_)},
             {"runtime_dir", pathToUtf8(runtimeDir_)},
             {"jit_mode", jitMode_},
             {"window_visible", windowVisible_},
             {"endpoints", std::move(epJson)},
             {"token", savedToken_},
             {"paired_pc", pairedPc_}}
        );
    }

    void runOffIo(std::function<void()> job) {
        std::lock_guard<std::mutex> lock(workerMutex_);
        if (stoppingWorker_) {
            return;
        }
        if (!workerThread_.joinable()) {
            workerThread_ = std::thread([this] { workerLoop(); });
        }
        jobQueue_.push_back(std::move(job));
        workerCv_.notify_one();
    }

    void workerLoop() {
        for (;;) {
            std::function<void()> job;
            {
                std::unique_lock<std::mutex> lock(workerMutex_);
                workerCv_.wait(lock, [this] { return stoppingWorker_ || !jobQueue_.empty(); });
                if (stoppingWorker_ && jobQueue_.empty()) {
                    return;
                }
                job = std::move(jobQueue_.front());
                jobQueue_.pop_front();
            }
            try {
                if (job) {
                    job();
                }
            } catch (...) {}
        }
    }

    void stopWorkerThread() {
        {
            std::lock_guard<std::mutex> lock(workerMutex_);
            stoppingWorker_ = true;
        }
        workerCv_.notify_all();
        if (workerThread_.joinable()) {
            workerThread_.join();
        }
    }

    // ---- 构建对主 nlk daemon 暴露的 RPC 与传输通道 ----------------------------

    void rebuildRpcMethodTableOnIo() {
        ensureRuntimeDirectories();
        auto table = std::make_shared<link::RpcMethodTable>();

        (*table)["agent.status"] = [this](const json&, const link::RpcReply& reply) {
            reply(buildAgentStatusOnIo());
        };

        agent::StoreOptions storeOpts;
        storeOpts.filesDir   = filesDir();
        storeOpts.worldRoots = {sdcardFilesDir(), filesDir()};
        storeOpts.gameState  = [this] { return currentGameSnapshotOnIo(); };
        auto storeAcceptor   = agent::addStoreMethods(*table, std::move(storeOpts));

        auto origReset  = (*table)["world.reset"];
        auto origRemove = (*table)["world.remove"];
        if (origReset) {
            (*table)["world.reset"] = [this, origReset](const json& params, const link::RpcReply& reply) {
                const std::string wid = params.value("id", "");
                if (!wid.empty()) {
                    resetWorldSet_.insert(wid);
                }
                origReset(params, reply);
            };
        }
        if (origRemove) {
            (*table)["world.remove"] = [this, origRemove](const json& params, const link::RpcReply& reply) {
                const std::string wid = params.value("id", "");
                if (!wid.empty()) {
                    resetWorldSet_.insert(wid);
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
                auto stream = std::make_shared<ApkScreenStreamChannel>(
                    io_,
                    std::move(mux),
                    channel,
                    apiBridge_,
                    [this]() -> unsigned int { return activeHostPid_.load(std::memory_order_relaxed); },
                    [this]() -> std::pair<std::uint16_t, std::string> {
                        std::lock_guard lk(hostEndpointMutex_);
                        return {sharedHostPort_, sharedHostToken_};
                    }
                );
                return stream->handlers(meta);
#else
                return std::nullopt;
#endif
            }
            return storeAcceptor ? storeAcceptor(std::move(mux), channel, meta) : std::nullopt;
        };

        methods_ = std::move(table);

        // 若当前连接在线，重连一次以立即绑定新的方法表
        if (link_ && !savedEndpointList_.empty() && !savedToken_.empty()) {
            startPcLinkOnIo(savedEndpointList_, savedToken_, false);
        }
    }

    bool isApkValidOnDisk() const {
        std::error_code ec;
        const fs::path  resolved = effectiveApkPath();
        return !resolved.empty() && fs::is_regular_file(resolved, ec);
    }

    bool isAngleValidOnDisk() const {
        std::error_code ec;
        return !angleDir_.empty() && fs::is_regular_file(angleDir_ / "libEGL.dll", ec)
            && fs::is_regular_file(angleDir_ / "libGLESv2.dll", ec);
    }

    json currentGameSnapshotOnIo() const {
        if (gamePhase_ == "none") {
            return json{{"phase", "none"}};
        }
        return json{
            {"session", activeSessionId_},
            {"world_id", activeWorldId_},
            {"world_name", activeWorldName_},
            {"phase", gamePhase_},
            {"boot_stage", bootStage_},
            {"pid", static_cast<int>(activeHostPid_.load(std::memory_order_relaxed))},
            {"started_at", gameStartedAt_},
            {"world_epoch", worldEpoch_},
            {"window_visible", windowVisible_},
            {"engine_version", engineVersion_},
            {"game_semver", gameSemVer_},
        };
    }

    bool isHostBinaryAvailableForCurrentMode() const {
        if (jitMode_ == "nemc") {
            return !nemcRunnerExe_.empty();
        }
        return !apkHostExe_.empty();
    }

    json buildAgentStatusOnIo() const {
        const bool isNemcMode   = (jitMode_ == "nemc");
        const bool hostBinReady = isHostBinaryAvailableForCurrentMode();
        const bool apkReady     = isApkValidOnDisk();
        const bool angleReady   = isAngleValidOnDisk();
        const bool allReady     = hostBinReady && apkReady && (isNemcMode || angleReady);
        json       state        = {
            {"game", currentGameSnapshotOnIo()},
            {"runtime",
             {{"confirmed", allReady},
              {"installed", allReady},
              {"usable", allReady},
              {"platform", "win64_apk"},
              {"apk_path", pathToUtf8(effectiveApkPath())},
              {"jit_mode", jitMode_},
              {"window_visible", windowVisible_}}},
            {"readiness",
             json::array(
                 {{{"id", "apk_host_binary"}, {"required", true}, {"state", hostBinReady ? "ok" : "missing"}},
                  {{"id", "dev_apk"}, {"required", true}, {"state", apkReady ? "ok" : "missing"}},
                  {{"id", "angle_d3d11"}, {"required", !isNemcMode}, {"state", angleReady ? "ok" : (isNemcMode ? "optional" : "missing")}}}
             )},
        };
        return json{
            {"version", options_.version},
            {"platform", "win64_apk"},
            {"link", link_ ? link_->status() : json{{"state", "idle"}}},
            {"state", std::move(state)},
        };
    }

    void publishStateOnIo() {
        if (link_) {
            (void)link_->notify("agent.state", buildAgentStatusOnIo().at("state"));
        }
    }

    // ---- 游戏生命周期与调试转发 -----------------------------------------------

    void stopApkHostBlocking(std::uint32_t pid, std::uint16_t port, const std::string& token) {
#ifdef _WIN32
        if (port > 0 && !token.empty()) {
            (void)controlCall(port, token, "host.stop", json::object(), std::chrono::seconds(3));
        }
        if (pid > 0) {
            for (int i = 0; i < 40; ++i) {
                if (!isProcessAliveWin(pid)) {
                    break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
            }
            if (isProcessAliveWin(pid)) {
                terminateProcessWin(pid);
            }
        }
#else
        (void)pid;
        (void)port;
        (void)token;
#endif
    }

    void handleGameLaunchOnIo(const json& params, const link::RpcReply& reply) {
#ifndef _WIN32
        (void)params;
        reply(makeError(ErrorCode::not_implemented, "APK translator requires Windows x64"));
#else
        const bool        useNemcRunner = (jitMode_ == "nemc");
        const fs::path    selectedExe   = useNemcRunner ? nemcRunnerExe_ : apkHostExe_;
        const std::string hostExeLabel  = useNemcRunner ? "nemc-dev-runner.exe" : "nl_apk_host.exe";
        if (selectedExe.empty()) {
            reply(makeError(ErrorCode::internal_error, "Cannot locate " + hostExeLabel + " beside nlk.exe"));
            return;
        }
        if (!isApkValidOnDisk()) {
            reply(makeError(
                ErrorCode::invalid_argument,
                "Developer APK path is not configured or does not exist",
                "Select a valid NetEase developer APK in the APK Translator panel"
            ));
            return;
        }
        const bool angleValid = isAngleValidOnDisk();
        if (!useNemcRunner && !angleValid) {
            reply(makeError(
                ErrorCode::internal_error,
                "ANGLE D3D11 runtime (libEGL.dll / libGLESv2.dll) was not found"
            ));
            return;
        }

        const std::string worldId      = params.value("world", std::string(agent::kDefaultWorldId));
        const std::string reqWorldName = params.value("world_name", worldId);
        const bool        wantReuse    = params.value("reuse", false);
        const json        worldCfg  = readJsonFile(filesDir() / "nl" / "worlds" / (worldId + ".json"));
        const bool        needReset = resetWorldSet_.erase(worldId) > 0
                                   || (worldCfg.is_object() && worldCfg.value("_pending_reset", false));
        const std::string worldName = worldCfg.is_object() && worldCfg.contains("name") && worldCfg["name"].is_string()
                                        ? worldCfg["name"].get<std::string>()
                                        : reqWorldName;

        const auto curPid        = activeHostPid_.load(std::memory_order_relaxed);
        const bool currentlyLive = curPid > 0 && isProcessAliveWin(curPid)
                                && (gamePhase_ == "launching" || gamePhase_ == "loading" || gamePhase_ == "in_world");
        if (wantReuse && !needReset && currentlyLive && activeWorldId_ == worldId
            && activeJitMode_ == jitMode_ && activeHostPort_ > 0) {
            const auto        prt         = activeHostPort_;
            const std::string tok         = activeHostToken_;
            const std::string sid         = activeSessionId_;
            const std::string wid         = activeWorldId_;
            const std::string wnm         = activeWorldName_;
            const bool        desiredVis  = windowVisible_;
            runOffIo([this, prt, tok, sid, wid, wnm, desiredVis, reply]() {
                (void)controlCall(prt, tok, "host.window", json{{"visible", desiredVis}}, std::chrono::seconds(3));
                (void)controlCall(prt, tok, "host.reload", json{{"kind", "python"}}, std::chrono::seconds(15));
                asio::post(io_, [sid, wid, wnm, reply]() {
                    reply(json{
                        {"session", sid},
                        {"reused", true},
                        {"world_id", wid},
                        {"world_name", wnm},
                    });
                });
            });
            return;
        }

        const auto        oldPid  = curPid;
        const auto        oldPort = activeHostPort_;
        const std::string oldTok  = activeHostToken_;

        const std::string newSessionId = "s-apk-" + std::to_string(unixMillisNow());
        activeSessionId_               = newSessionId;
        activeWorldId_                 = worldId;
        activeWorldName_               = worldName;
        activeJitMode_                 = jitMode_;
        gameStartedAt_                 = unixMillisNow();
        gamePhase_                     = "launching";
        bootStage_                     = "mounting_apk";
        worldEpoch_                    = 0;
        activeHostPid_.store(0, std::memory_order_relaxed);
        setActiveHostEndpointOnIo(0, {});
        hostLogCursor_ = 0;
        const fs::path exeBin     = selectedExe;
        const fs::path apkFile    = effectiveApkPath();
        const fs::path anglePath  = angleValid ? angleDir_ : fs::path{};
        appendSystemLogOnIo(
            "I",
            std::string(useNemcRunner ? "[NEMC-Dev-Runner]" : "[ApkTranslator]")
                + " Launching developer APK (" + pathToUtf8(apkFile.filename()) + ")..."
        );
        publishStateOnIo();

        ensureRuntimeDirectories();
        const fs::path rootfsPath = rootfsDir();
        const fs::path homePath   = options_.home;
        const fs::path cachePath  = jitCacheDir();
        const fs::path recPath    = hostRecordPath();
        const fs::path sdFiles   = sdcardFilesDir();
        const fs::path intFiles  = filesDir();
        const bool     multiJit  = (jitMode_ == "multi" || jitMode_ == "dual");
        const bool     hideWin   = !windowVisible_;

        runOffIo([this,
                  oldPid,
                  oldPort,
                  oldTok,
                  needReset,
                  sdFiles,
                  intFiles,
                  exeBin,
                  hostExeLabel,
                  apkFile,
                  anglePath,
                  rootfsPath,
                  homePath,
                  cachePath,
                  recPath,
                  worldId,
                  worldName,
                  newSessionId,
                  multiJit,
                  hideWin,
                  reply]() {
            if (oldPid > 0 || oldPort > 0) {
                stopApkHostBlocking(oldPid, oldPort, oldTok);
            }
            std::error_code ec;
            if (needReset) {
                const fs::path wLeaf = pathFromUtf8(worldId);
                for (const auto& base : {sdFiles, intFiles}) {
                    fs::remove_all(base / "minecraftWorlds" / wLeaf, ec);
                    fs::remove_all(base / "games" / "com.netease" / "minecraftWorlds" / wLeaf, ec);
                    fs::remove_all(base / "sharing" / "minecraftWorlds" / wLeaf, ec);
                }
            }
            fs::remove(recPath, ec);

            std::vector<std::wstring> args = {
                L"serve",
                apkFile.wstring(),
            };
            if (!anglePath.empty()) {
                args.push_back(L"--angle");
                args.push_back(anglePath.wstring());
            }
            args.insert(args.end(), {
                L"--data-root",
                rootfsPath.wstring(),
                L"--agent-home",
                homePath.wstring(),
                L"--world-id",
                pathFromUtf8(worldId).wstring(),
                L"--jit-cache",
                cachePath.wstring(),
            });
            if (multiJit) {
                args.push_back(L"--multi-jit");
            }
            if (hideWin) {
                args.push_back(L"--hidden");
            }

            const std::uint32_t spawnedPid = spawnDetachedApkHost(exeBin, args, !hideWin);
            if (spawnedPid == 0) {
                asio::post(io_, [this, hostExeLabel, reply]() {
                    gamePhase_ = "exited";
                    publishStateOnIo();
                    reply(makeError(ErrorCode::internal_error, "Failed to spawn " + hostExeLabel));
                });
                return;
            }

            // 等待转译宿主进程写入 apk_host.json（通常 < 300ms）
            std::uint16_t foundPort = 0;
            std::string   foundTok;
            for (int i = 0; i < 120; ++i) {
                if (!isProcessAliveWin(spawnedPid)) {
                    break;
                }
                const json rec = readJsonFile(recPath);
                if (rec.is_object() && rec.value("pid", 0U) == spawnedPid && rec.value("port", 0) > 0) {
                    foundPort = static_cast<std::uint16_t>(rec.value("port", 0));
                    foundTok  = rec.value("token", "");
                    if (!foundTok.empty()) {
                        break;
                    }
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(100));
            }

            asio::post(io_, [this, spawnedPid, foundPort, foundTok, hostExeLabel, newSessionId, worldId, worldName, reply]() {
                if (foundPort == 0 || foundTok.empty() || !isProcessAliveWin(spawnedPid)) {
                    terminateProcessWin(spawnedPid);
                    gamePhase_ = "exited";
                    appendSystemLogOnIo("E", "[ApkTranslator] " + hostExeLabel + " exited during startup handshake");
                    publishStateOnIo();
                    reply(makeError(
                        ErrorCode::internal_error,
                        hostExeLabel + " failed to initialize (verify the APK contains arm64-v8a libminecraftpe.so)"
                    ));
                    return;
                }
                activeHostPid_.store(spawnedPid, std::memory_order_relaxed);
                setActiveHostEndpointOnIo(foundPort, foundTok);
                if (gamePhase_ == "launching") {
                    gamePhase_ = "loading";
                    if (bootStage_.empty() || bootStage_ == "mounting_apk") {
                        bootStage_ = "translating_engine";
                    }
                    publishStateOnIo();
                }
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
        const auto        pid     = activeHostPid_.load(std::memory_order_relaxed);
        const auto        prt     = activeHostPort_;
        const std::string tok     = activeHostToken_;
        const std::string sid     = activeSessionId_;
        const bool        wasLive = (gamePhase_ != "none" && gamePhase_ != "exited") || pid > 0;
        if (!wasLive) {
            reply(json{{"stopped", false}});
            return;
        }
        runOffIo([this, pid, prt, tok, sid, reply]() {
            stopApkHostBlocking(pid, prt, tok);
            asio::post(io_, [this, sid, reply]() {
                activeHostPid_.store(0, std::memory_order_relaxed);
                setActiveHostEndpointOnIo(0, {});
                gamePhase_     = "exited";
                windowVisible_ = false;
                saveConfig();
                appendSystemLogOnIo("I", "[ApkTranslator] Game session stopped");
                publishStateOnIo();
                reply(json{{"stopped", true}, {"session", sid}});
            });
        });
#endif
    }

    void handleGamePingOnIo(const json&, const link::RpcReply& reply) {
        const auto        prt = activeHostPort_;
        const std::string tok = activeHostToken_;
        if (prt == 0 || gamePhase_ != "in_world") {
            reply(makeError(ErrorCode::game_not_running, "Game is not running in APK translator"));
            return;
        }
        runOffIo([this, prt, tok, reply]() {
            auto resp = controlCall(prt, tok, "host.status", json::object(), std::chrono::seconds(4));
            asio::post(io_, [resp = std::move(resp), reply]() {
                if (!resp.ok || resp.result.value("phase", "") != "in_world") {
                    reply(makeError(ErrorCode::game_not_running, "Game is not ready in APK translator"));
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
        const auto        prt = activeHostPort_;
        const std::string tok = activeHostToken_;
        if (prt == 0 || gamePhase_ != "in_world") {
            reply(makeError(ErrorCode::game_not_running, "Game is not in world in APK translator"));
            return;
        }
        const auto timeoutMs = std::clamp<std::int64_t>(params.value("timeout_ms", 30000), 1000, 120000);
        runOffIo([this, prt, tok, params, timeoutMs, reply]() {
            auto resp = controlCall(
                prt,
                tok,
                "host.exec",
                params,
                std::chrono::milliseconds(timeoutMs + 3000)
            );
            asio::post(io_, [resp = std::move(resp), reply]() mutable {
                if (!resp.ok) {
                    reply(std::move(resp.failure.error));
                } else {
                    reply(std::move(resp.result));
                }
            });
        });
    }

    void handleGameReloadOnIo(const json& params, const link::RpcReply& reply) {
        const std::string kind = params.value("kind", "");
        if (kind != "python" && kind != "addons" && kind != "world") {
            reply(makeError(ErrorCode::invalid_argument, "kind must be python, addons or world"));
            return;
        }
        const auto        prt = activeHostPort_;
        const std::string tok = activeHostToken_;
        if (prt == 0 || gamePhase_ != "in_world") {
            reply(makeError(ErrorCode::game_not_running, "Game is not in world in APK translator"));
            return;
        }
        if (kind == "world" || kind == "addons") {
            gamePhase_ = "loading";
            bootStage_ = "reloading_world";
            publishStateOnIo();
        }
        runOffIo([this, prt, tok, params, reply]() {
            auto resp = controlCall(prt, tok, "host.reload", params, std::chrono::seconds(45));
            asio::post(io_, [resp = std::move(resp), reply]() mutable {
                if (!resp.ok) {
                    reply(std::move(resp.failure.error));
                } else {
                    reply(std::move(resp.result));
                }
            });
        });
    }

    void handleGameShotOnIo(const json& params, const link::RpcReply& reply) {
#ifndef _WIN32
        (void)params;
        reply(makeError(ErrorCode::not_implemented, "APK translator screenshot requires Windows x64"));
#else
        const unsigned int pid = activeHostPid_.load(std::memory_order_relaxed);
        const auto         prt = activeHostPort_;
        const std::string  tok = activeHostToken_;
        if (pid == 0 && prt == 0) {
            reply(makeError(ErrorCode::game_not_running, "APK translator game window is not available"));
            return;
        }
        const int          maxEdge   = std::clamp(params.value("max_edge", 1920), 120, 3840);
        const unsigned int maxHeight = static_cast<unsigned int>(std::clamp((maxEdge * 9) / 16, 180, 2160));
        const fs::path     outboxDir = filesDir() / "nl" / "outbox";
        const std::string  fileName  = "shot-" + std::to_string(unixMillisNow()) + "-" + randomHex(4) + ".jpg";
        auto               api       = apiBridge_;

        runOffIo([this, api, pid, prt, tok, maxHeight, outboxDir, fileName, reply]() {
            auto cap = captureApkHostGlFrame(prt, tok, maxHeight, 0, 800);
            if ((!cap || cap->jpeg.empty()) && api && pid > 0) {
                cap = api->capture(pid, maxHeight);
            }
            if (!cap || cap->jpeg.empty()) {
                asio::post(io_, [reply] {
                    reply(makeError(ErrorCode::game_not_running, "Failed to capture APK translator game window"));
                });
                return;
            }
            std::error_code ec;
            fs::create_directories(outboxDir, ec);
            const fs::path outPath = outboxDir / pathFromUtf8(fileName);
            {
                std::ofstream out(outPath, std::ios::binary | std::ios::trunc);
                out.write(
                    reinterpret_cast<const char*>(cap->jpeg.data()),
                    static_cast<std::streamsize>(cap->jpeg.size())
                );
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
        const std::string  op  = params.value("op", "");
        const unsigned int pid = activeHostPid_.load(std::memory_order_relaxed);
        const auto         prt = activeHostPort_;
        const std::string  tok = activeHostToken_;
        auto               api = apiBridge_;

        if (op == "cancel") {
            if (prt > 0 && !tok.empty()) {
                runOffIo([this, prt, tok, reply]() {
                    (void)controlCall(prt, tok, "host.input", json{{"op", "touch"}, {"phase", "cancel"}}, std::chrono::seconds(2));
                    (void)controlCall(prt, tok, "host.input", json{{"op", "key"}, {"action", "release_all"}}, std::chrono::seconds(2));
                    asio::post(io_, [reply]() { reply(json{{"cancelled", true}}); });
                });
                return;
            }
            if (api && pid > 0) {
                (void)api->postInput(pid, {{"op", "touch"}, {"phase", "cancel"}});
                (void)api->postInput(pid, {{"op", "key"}, {"action", "release_all"}});
            }
        }
        if (prt == 0 || gamePhase_ != "in_world") {
            if (op == "cancel") {
                reply(json{{"cancelled", false}});
                return;
            }
            reply(makeError(ErrorCode::game_not_running, "Game is not in world in APK translator"));
            return;
        }
        if (op == "act") {
            const json actionList = params.value("actions", json::array());
            bool       allNative  = actionList.is_array() && !actionList.empty();
            for (const auto& step : actionList) {
                if (!step.is_object()) {
                    allNative = false;
                    break;
                }
                const std::string tp = step.value("type", "");
                if (tp != "tap" && tp != "hold" && tp != "swipe" && tp != "move" && tp != "jump"
                    && tp != "back" && tp != "key" && tp != "text" && tp != "wait") {
                    allNative = false;
                    break;
                }
            }
            if (allNative) {
                runOffIo([this, prt, tok, actionList, reply]() {
                    PersistentHostClient client;
                    int                  executedCount = 0;
                    for (const auto& step : actionList) {
                        const std::string tp = step.value("type", "");
                        if (tp == "tap" || tp == "hold") {
                            const double x      = step.value("x", 0.5);
                            const double y      = step.value("y", 0.5);
                            const int    holdMs = std::clamp(step.value("duration_ms", tp == "hold" ? 450 : 60), 20, 10000);
                            (void)client.call(prt, tok, "host.input", json{{"op", "touch"}, {"phase", "down"}, {"x", x}, {"y", y}});
                            std::this_thread::sleep_for(std::chrono::milliseconds(holdMs));
                            (void)client.call(prt, tok, "host.input", json{{"op", "touch"}, {"phase", "up"}, {"x", x}, {"y", y}});
                            ++executedCount;
                        } else if (tp == "swipe") {
                            const double x1    = step.value("x", 0.5);
                            const double y1    = step.value("y", 0.5);
                            const double x2    = step.value("to_x", x1);
                            const double y2    = step.value("to_y", y1);
                            const int    durMs = std::clamp(step.value("duration_ms", 240), 40, 5000);
                            const int    stepCount = std::clamp(durMs / 16, 4, 120);
                            (void)client.call(prt, tok, "host.input", json{{"op", "touch"}, {"phase", "down"}, {"x", x1}, {"y", y1}});
                            for (int i = 1; i <= stepCount; ++i) {
                                std::this_thread::sleep_for(std::chrono::milliseconds(std::max(8, durMs / stepCount)));
                                const double t  = static_cast<double>(i) / static_cast<double>(stepCount);
                                const double cx = x1 + (x2 - x1) * t;
                                const double cy = y1 + (y2 - y1) * t;
                                (void)client.call(prt, tok, "host.input", json{{"op", "touch"}, {"phase", "move"}, {"x", cx}, {"y", cy}});
                            }
                            (void)client.call(prt, tok, "host.input", json{{"op", "touch"}, {"phase", "up"}, {"x", x2}, {"y", y2}});
                            ++executedCount;
                        } else if (tp == "move" || tp == "jump" || tp == "back" || tp == "key") {
                            std::string k = "w";
                            int         holdMs = 80;
                            if (tp == "move") {
                                const std::string dir = step.value("direction", "forward");
                                if (dir == "back") k = "s";
                                else if (dir == "left") k = "a";
                                else if (dir == "right") k = "d";
                                holdMs = std::clamp(step.value("duration_ms", 380), 20, 10000);
                            } else if (tp == "jump") {
                                k      = "space";
                                holdMs = 90;
                            } else if (tp == "back") {
                                k      = "esc";
                                holdMs = 60;
                            } else {
                                k      = step.value("key", step.value("name", ""));
                                holdMs = std::clamp(step.value("duration_ms", 80), 20, 5000);
                            }
                            if (!k.empty()) {
                                (void)client.call(prt, tok, "host.input", json{{"op", "key"}, {"key", k}, {"action", "down"}});
                                std::this_thread::sleep_for(std::chrono::milliseconds(holdMs));
                                (void)client.call(prt, tok, "host.input", json{{"op", "key"}, {"key", k}, {"action", "up"}});
                                ++executedCount;
                            }
                        } else if (tp == "text") {
                            const std::string txt = step.value("text", step.value("value", ""));
                            if (!txt.empty()) {
                                (void)client.call(prt, tok, "host.input", json{{"op", "text"}, {"text", txt}});
                            }
                            ++executedCount;
                        } else if (tp == "wait") {
                            const int waitMs = std::clamp(step.value("duration_ms", 100), 1, 10000);
                            std::this_thread::sleep_for(std::chrono::milliseconds(waitMs));
                            ++executedCount;
                        }
                    }
                    asio::post(io_, [executedCount, reply]() {
                        reply(json{{"ok", true}, {"executed", executedCount}});
                    });
                });
                return;
            }
        }
        const auto timeoutMs = std::clamp<std::int64_t>(params.value("timeout_ms", 20000), 1000, 65000);
        runOffIo([this, prt, tok, params, timeoutMs, reply]() {
            auto resp = controlCall(
                prt,
                tok,
                "host.automation",
                params,
                std::chrono::milliseconds(timeoutMs + 3000)
            );
            asio::post(io_, [resp = std::move(resp), reply]() mutable {
                if (!resp.ok) {
                    reply(std::move(resp.failure.error));
                } else {
                    reply(std::move(resp.result));
                }
            });
        });
#else
        (void)params;
        reply(makeError(ErrorCode::not_implemented, "Unsupported platform"));
#endif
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

        json          lineList = json::array();
        std::uint64_t next     = lastLogSeq_;
        for (const auto& item : logRing_) {
            if (item.seq <= after) {
                continue;
            }
            lineList.push_back(
                {{"seq", item.seq}, {"t", item.timestampMs}, {"level", item.level}, {"session", 1}, {"text", item.text}}
            );
            next = item.seq;
            if (lineList.size() >= limit) {
                break;
            }
        }
        const bool alive = (gamePhase_ == "loading" || gamePhase_ == "in_world");
        reply(json{
            {"lines", std::move(lineList)},
            {"next", next},
            {"last_seq", lastLogSeq_},
            {"running", alive},
            {"connected", gamePhase_ == "in_world"},
        });
    }

    // ---- 定期同步 nl_apk_host 状态与增量日志 ----------------------------------

    void refreshApkHostSessionOnIo() {
#ifdef _WIN32
        const auto pid = activeHostPid_.load(std::memory_order_relaxed);
        if (pid == 0) {
            return;
        }
        if (!isProcessAliveWin(pid)) {
            activeHostPid_.store(0, std::memory_order_relaxed);
            setActiveHostEndpointOnIo(0, {});
            if (gamePhase_ != "none" && gamePhase_ != "exited") {
                gamePhase_     = "exited";
                windowVisible_ = false;
                saveConfig();
                appendSystemLogOnIo("I", "[ApkTranslator] Game window closed");
                publishStateOnIo();
            }
            return;
        }
        if (activeHostPort_ == 0 || hostPollInFlight_) {
            return;
        }
        hostPollInFlight_      = true;
        const auto        prt  = activeHostPort_;
        const std::string tok  = activeHostToken_;
        const auto        cur  = hostLogCursor_;

        runOffIo([this, prt, tok, cur]() {
            auto stResp  = controlCall(prt, tok, "host.status", json::object(), std::chrono::seconds(2));
            auto logResp = controlCall(prt, tok, "host.logs", json{{"after", cur}, {"limit", 300}}, std::chrono::seconds(2));
            asio::post(io_, [this, stResp = std::move(stResp), logResp = std::move(logResp)]() {
                hostPollInFlight_ = false;
                if (stResp.ok && stResp.result.is_object()) {
                    const std::string nextPhase = stResp.result.value("phase", gamePhase_);
                    const std::string nextBoot  = stResp.result.value("boot_stage", bootStage_);
                    const int         nextEpoch = stResp.result.value("world_epoch", worldEpoch_);
                    const bool        vis       = stResp.result.value("window_visible", windowVisible_);
                    engineVersion_              = stResp.result.value("engine_version", engineVersion_);
                    gameSemVer_                 = stResp.result.value("game_semver", gameSemVer_);
                    const bool changed =
                        (nextPhase != gamePhase_) || (nextBoot != bootStage_) || (nextEpoch != worldEpoch_) || (vis != windowVisible_);
                    gamePhase_     = nextPhase;
                    bootStage_     = nextBoot;
                    worldEpoch_    = nextEpoch;
                    windowVisible_ = vis;
                    if (changed) {
                        publishStateOnIo();
                    }
                }
                if (logResp.ok && logResp.result.is_object()) {
                    hostLogCursor_ = logResp.result.value("next", hostLogCursor_);
                    for (const auto& lineObj : logResp.result.value("lines", json::array())) {
                        if (!lineObj.is_object()) continue;
                        logRing_.push_back(LogItem{
                            ++lastLogSeq_,
                            lineObj.value("t", unixMillisNow()),
                            lineObj.value("level", "I"),
                            lineObj.value("text", ""),
                        });
                        while (logRing_.size() > 4000) {
                            logRing_.pop_front();
                        }
                    }
                }
            });
        });
#endif
    }

    void scheduleHostPoll() {
        pollTimer_.expires_after(std::chrono::milliseconds(400));
        pollTimer_.async_wait([this](const asio::error_code& ec) {
            if (ec || stopped_) {
                return;
            }
            refreshApkHostSessionOnIo();
            checkConnectWaitersOnIo();
            scheduleHostPoll();
        });
    }

    void scheduleIdleCheck() {
        idleTimer_.expires_after(std::chrono::minutes(5));
        idleTimer_.async_wait([this](const asio::error_code& ec) {
            if (ec || stopped_) {
                return;
            }
            const bool hasPairing = !savedEndpointList_.empty() && !savedToken_.empty();
            if (!hasPairing && waiterList_.empty() && (Clock::now() - lastActivity_) > options_.idleExit) {
                shutdownOnIo();
                return;
            }
            scheduleIdleCheck();
        });
    }

    // ---- 本地 PcLink 连接与配对 ----------------------------------------------

    void startPcLinkOnIo(const std::vector<std::string>& endpointUris, const std::string& token, bool isPairing) {
        std::vector<link::Endpoint> parsedList;
        for (const auto& u : endpointUris) {
            if (auto ep = link::parseEndpoint(u)) {
                if (std::find(parsedList.begin(), parsedList.end(), ep.value()) == parsedList.end()) {
                    parsedList.push_back(std::move(ep).value());
                }
            }
        }
        if (parsedList.empty()) {
            return;
        }
        if (link_) {
            link_->stop();
            link_.reset();
        }
        agent::PcLinkOptions opts;
        opts.endpoints        = std::move(parsedList);
        opts.token            = token;
        opts.deviceId         = deviceId_;
        opts.deviceName       = deviceName_;
        opts.devicePlatform   = "win64_apk";
        opts.agentVersion     = options_.version;
        opts.helloTimeout     = std::chrono::seconds(6);
        opts.usbProbeInterval = std::chrono::milliseconds::zero();
        if (isPairing) {
            opts.pairingTimeout = std::chrono::seconds(15);
        }
        opts.acceptChannel = acceptChannel_;
        opts.onPaired      = [this](const std::string& issuedToken, const json& pcInfo) {
            savedToken_ = issuedToken;
            pairedPc_   = pcInfo;
            if (link_) {
                const auto st = link_->status();
                if (st.contains("endpoint") && st["endpoint"].is_string()) {
                    savedEndpointList_ = {st["endpoint"].get<std::string>()};
                }
            }
            saveConfig();
            writeAgentLog("paired with local MCDevBench hub: " + pcInfo.value("name", ""));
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
        if (waiterList_.empty() || !link_) {
            return;
        }
        const json        st    = link_->status();
        const std::string state = st.value("state", "idle");
        if (state == "online") {
            auto snapshot = std::move(waiterList_);
            waiterList_.clear();
            const auto resp = controlOk(buildLocalControlStatusOnIo());
            for (auto& w : snapshot) {
                if (w.timer) w.timer->cancel();
                if (w.respond) w.respond(resp);
            }
        } else if (state == "rejected" || state == "timed_out") {
            auto snapshot = std::move(waiterList_);
            waiterList_.clear();
            const json errObj = st.value("last_error", json::object());
            const auto code =
                errorCodeFromString(errObj.value("code", "")).value_or(ErrorCode::device_not_paired);
            const std::string msg =
                errObj.is_object() ? errObj.value("message", "Pairing rejected or timed out") : "Pairing failed";
            if (savedToken_.empty()) {
                savedEndpointList_.clear();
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
        json epJson = json::array();
        for (const auto& e : savedEndpointList_) {
            epJson.push_back(e);
        }
        return json{
            {"running", true},
            {"pid", currentProcessId()},
            {"version", options_.version},
            {"home", pathToUtf8(options_.home)},
            {"device_id", deviceId_},
            {"device_name", deviceName_},
            {"configured", !savedEndpointList_.empty() && !savedToken_.empty()},
            {"apk_path", pathToUtf8(effectiveApkPath())},
            {"angle_dir", pathToUtf8(angleDir_)},
            {"runtime_dir", pathToUtf8(effectiveRuntimeDir())},
            {"jit_mode", jitMode_},
            {"window_visible", windowVisible_},
            {"endpoints", std::move(epJson)},
            {"paired_pc", pairedPc_},
            {"link", link_ ? link_->status() : json{{"state", "idle"}}},
            {"game", currentGameSnapshotOnIo()},
            {"host_available", isHostBinaryAvailableForCurrentMode()},
#ifdef _WIN32
            {"capture_available", apiBridge_ && apiBridge_->available()},
#else
            {"capture_available", false},
#endif
        };
    }

    bool applyConfigFieldsOnIo(const json& params, bool& outRuntimeDirChanged) {
        outRuntimeDirChanged = false;
        bool changed         = false;
        if (params.contains("device_name") && params["device_name"].is_string()) {
            auto nm = trimAsciiText(params["device_name"].get<std::string>());
            if (nm == "APK 动态转译器") {
                nm = "APK Translator";
            }
            if (!nm.empty() && nm != deviceName_) {
                deviceName_ = nm;
                changed     = true;
            }
        }
        if (params.contains("apk_path") && params["apk_path"].is_string()) {
            const fs::path next = pathFromUtf8(trimAsciiText(params["apk_path"].get<std::string>()));
            if (next != apkPath_) {
                apkPath_ = next;
                changed  = true;
            }
        }
        if (params.contains("angle_dir") && params["angle_dir"].is_string()) {
            const fs::path next = pathFromUtf8(trimAsciiText(params["angle_dir"].get<std::string>()));
            if (next != angleDir_) {
                angleDir_ = next;
                changed   = true;
            }
        }
        if (params.contains("runtime_dir") && params["runtime_dir"].is_string()) {
            const fs::path next = pathFromUtf8(trimAsciiText(params["runtime_dir"].get<std::string>()));
            if (next != runtimeDir_) {
                runtimeDir_          = next;
                outRuntimeDirChanged = true;
                changed              = true;
            }
        }
        if (params.contains("jit_mode") && params["jit_mode"].is_string()) {
            const std::string rawMode = params["jit_mode"].get<std::string>();
            if (rawMode == "multi" || rawMode == "dual" || rawMode == "single" || rawMode == "nemc") {
                const std::string normalized = normalizeApkJitMode(rawMode);
                if (normalized != jitMode_) {
                    jitMode_ = normalized;
                    changed  = true;
                }
            }
        }
        if (params.contains("window_visible") && params["window_visible"].is_boolean()) {
            const bool v = params["window_visible"].get<bool>();
            if (v != windowVisible_) {
                windowVisible_ = v;
                changed        = true;
            }
        }
        if (changed) {
            saveConfig();
        }
        return changed;
    }

    void dispatchControl(const std::string& method, const json& params, ControlRespond respond) {
        if (method == "daemon.status" || method == "agent.status") {
            respond(controlOk(buildLocalControlStatusOnIo()));
            return;
        }
        if (method == "daemon.stop" || method == "agent.stop") {
            respond(controlOk({{"stopping", true}}));
            asio::post(io_, [this] { shutdownOnIo(); });
            return;
        }
        if (method == "agent.configure") {
            bool runtimeDirChanged = false;
            const bool changed     = applyConfigFieldsOnIo(params, runtimeDirChanged);
            if (runtimeDirChanged && activeHostPid_.load(std::memory_order_relaxed) == 0) {
                rebuildRpcMethodTableOnIo();
            } else if (changed) {
                publishStateOnIo();
            }
            respond(controlOk(buildLocalControlStatusOnIo()));
            return;
        }
        if (method == "agent.window") {
            const bool visible = params.value("visible", !windowVisible_);
            windowVisible_     = visible;
            saveConfig();
#ifdef _WIN32
            if (visible) {
                const auto hostPid = activeHostPid_.load(std::memory_order_relaxed);
                if (hostPid > 0) {
                    AllowSetForegroundWindow(static_cast<DWORD>(hostPid));
                }
            }
#endif
            const auto        prt = activeHostPort_;
            const std::string tok = activeHostToken_;
            if (prt > 0 && !tok.empty()) {
                runOffIo([this, prt, tok, visible, respond = std::move(respond)]() mutable {
                    (void)controlCall(prt, tok, "host.window", json{{"visible", visible}}, std::chrono::seconds(3));
                    asio::post(io_, [this, respond = std::move(respond)]() mutable {
                        publishStateOnIo();
                        respond(controlOk(buildLocalControlStatusOnIo()));
                    });
                });
                return;
            }
            publishStateOnIo();
            respond(controlOk(buildLocalControlStatusOnIo()));
            return;
        }
        if (method == "agent.stop_game") {
            handleGameStopOnIo(json::object(), [this, respond = std::move(respond)](Result<json>) mutable {
                respond(controlOk(buildLocalControlStatusOnIo()));
            });
            return;
        }
        if (method == "agent.clear_cache") {
            if (activeHostPid_.load(std::memory_order_relaxed) > 0) {
                respond(controlFail(
                    makeError(ErrorCode::game_world_not_ready, "Stop the running game before clearing JIT cache"),
                    buildLocalControlStatusOnIo()
                ));
                return;
            }
            std::error_code   ec;
            const fs::path    cacheDir     = jitCacheDir();
            const fs::path    nemcShader   = effectiveRuntimeDir() / "nemc-cache" / "shader_cache";
            const fs::path    nemcJit      = effectiveRuntimeDir() / "nemc-cache" / "jit_cache";
            std::uintmax_t    removedCount = 0;
            if (fs::exists(cacheDir, ec)) {
                removedCount += fs::remove_all(cacheDir, ec);
            }
            if (fs::exists(nemcShader, ec)) {
                removedCount += fs::remove_all(nemcShader, ec);
            }
            if (fs::exists(nemcJit, ec)) {
                removedCount += fs::remove_all(nemcJit, ec);
            }
            fs::create_directories(cacheDir, ec);
            auto statusObj               = buildLocalControlStatusOnIo();
            statusObj["cleared_entries"] = static_cast<std::uint64_t>(removedCount);
            respond(controlOk(std::move(statusObj)));
            return;
        }
        if (method == "agent.reconnect") {
            if (savedEndpointList_.empty() || savedToken_.empty()) {
                respond(controlFail(
                    makeError(ErrorCode::device_not_paired, "APK translator is not paired with local MCDevBench hub"),
                    buildLocalControlStatusOnIo()
                ));
                return;
            }
            startPcLinkOnIo(savedEndpointList_, savedToken_, false);
            respond(controlOk(buildLocalControlStatusOnIo()));
            return;
        }
        if (method == "agent.disconnect") {
            if (link_) {
                link_->stop();
                link_.reset();
            }
            savedEndpointList_.clear();
            savedToken_.clear();
            pairedPc_ = json(nullptr);
            saveConfig();
            const auto        pid = activeHostPid_.load(std::memory_order_relaxed);
            const auto        prt = activeHostPort_;
            const std::string tok = activeHostToken_;
            if (pid > 0 || prt > 0) {
                runOffIo([this, pid, prt, tok, respond = std::move(respond)]() mutable {
                    stopApkHostBlocking(pid, prt, tok);
                    asio::post(io_, [this, respond = std::move(respond)]() mutable {
                        activeHostPid_.store(0, std::memory_order_relaxed);
                        setActiveHostEndpointOnIo(0, {});
                        gamePhase_ = "exited";
                        respond(controlOk(buildLocalControlStatusOnIo()));
                    });
                });
                return;
            }
            respond(controlOk(buildLocalControlStatusOnIo()));
            return;
        }
        if (method == "agent.connect") {
            bool runtimeDirChanged = false;
            (void)applyConfigFieldsOnIo(params, runtimeDirChanged);
            if (runtimeDirChanged && activeHostPid_.load(std::memory_order_relaxed) == 0) {
                rebuildRpcMethodTableOnIo();
            }
            const std::string rawTarget = params.value("target", "");
            const std::string rawCode   = params.value("code", "");
            const int         waitMs    = std::clamp(params.value("wait_ms", 10000), 0, 60000);

            auto parsed = parsePcAgentPairTarget(rawTarget, rawCode);
            if (!parsed) {
                respond(controlFail(std::move(parsed).error()));
                return;
            }
            savedEndpointList_ = parsed.value().endpoints;
            startPcLinkOnIo(parsed.value().endpoints, parsed.value().token, true);

            if (waitMs <= 0) {
                respond(controlOk(buildLocalControlStatusOnIo()));
                return;
            }

            auto timer = std::make_shared<asio::steady_timer>(io_, std::chrono::milliseconds(waitMs));
            waiterList_.push_back(ConnectWaiterEntry{timer, std::move(respond)});
            timer->async_wait([this, timer](const asio::error_code& ec) {
                if (ec) {
                    return;
                }
                for (auto it = waiterList_.begin(); it != waiterList_.end(); ++it) {
                    if (it->timer == timer) {
                        auto cb = std::move(it->respond);
                        waiterList_.erase(it);
                        if (savedToken_.empty() && link_) {
                            savedEndpointList_.clear();
                            link_->stop();
                            link_.reset();
                        }
                        if (cb) {
                            cb(controlFail(
                                makeError(ErrorCode::timeout, "Timed out pairing APK translator with local MCDevBench hub"),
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
        respond(controlFail(makeError(ErrorCode::invalid_argument, "Unknown apk-agent control method: " + method)));
    }

    void shutdownOnIo() {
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
        for (auto& w : waiterList_) {
            if (w.timer) w.timer->cancel();
            if (w.respond) {
                w.respond(controlFail(makeError(ErrorCode::daemon_unavailable, "apk-agent is stopping")));
            }
        }
        waiterList_.clear();

        const auto        pid = activeHostPid_.exchange(0, std::memory_order_relaxed);
        const auto        prt = activeHostPort_;
        const std::string tok = activeHostToken_;
        setActiveHostEndpointOnIo(0, {});
        if (pid > 0 || prt > 0) {
            stopApkHostBlocking(pid, prt, tok);
        }

        if (control_) {
            control_->stop();
        }
        auto timer = std::make_shared<asio::steady_timer>(io_, std::chrono::milliseconds(80));
        timer->async_wait([this, timer](const asio::error_code&) {
            work_.reset();
            io_.stop();
        });
    }

    void setActiveHostEndpointOnIo(std::uint16_t port, std::string token) {
        activeHostPort_  = port;
        activeHostToken_ = token;
        std::lock_guard lk(hostEndpointMutex_);
        sharedHostPort_  = port;
        sharedHostToken_ = std::move(token);
    }

    struct LogItem {
        std::uint64_t seq         = 0;
        std::int64_t  timestampMs = 0;
        std::string   level;
        std::string   text;
    };

    ApkAgentDaemonOptions                                      options_;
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
    fs::path                 apkPath_;
    fs::path                 angleDir_;
    fs::path                 runtimeDir_;
    std::string              jitMode_       = "nemc";
    bool                     windowVisible_ = false;
    std::vector<std::string> savedEndpointList_;
    std::string              savedToken_;
    json                     pairedPc_ = nullptr;

    std::shared_ptr<const link::RpcMethodTable> methods_;
    link::ChannelAcceptor                       acceptChannel_;
    std::shared_ptr<agent::PcLink>              link_;
    std::list<ConnectWaiterEntry>               waiterList_;

    fs::path apkHostExe_;
    fs::path nemcRunnerExe_;
#ifdef _WIN32
    bool acquireSingleInstanceMutex() {
        if (singleInstanceMutex_ != nullptr) {
            return true;
        }
        std::error_code ec;
        std::wstring    normHome = fs::weakly_canonical(options_.home, ec).wstring();
        if (normHome.empty()) {
            normHome = options_.home.wstring();
        }
        std::uint64_t hash = 14695981039346656037ULL;
        for (wchar_t ch : normHome) {
            const wchar_t lower = (ch >= L'A' && ch <= L'Z') ? static_cast<wchar_t>(ch - L'A' + L'a') : ch;
            const wchar_t norm  = (lower == L'/') ? L'\\' : lower;
            hash ^= static_cast<std::uint64_t>(norm);
            hash *= 1099511628211ULL;
        }
        wchar_t nameBuf[96]{};
        swprintf_s(nameBuf, L"Local\\MCDevBench_ApkAgent_%016llx", static_cast<unsigned long long>(hash));
        HANDLE h = CreateMutexW(nullptr, FALSE, nameBuf);
        if (h == nullptr) {
            return false;
        }
        const DWORD waitRes = WaitForSingleObject(h, 0);
        if (waitRes != WAIT_OBJECT_0 && waitRes != WAIT_ABANDONED) {
            CloseHandle(h);
            return false;
        }
        singleInstanceMutex_ = h;
        singleInstanceOwned_ = true;
        return true;
    }

    void releaseSingleInstanceMutex() {
        if (singleInstanceMutex_ != nullptr) {
            if (singleInstanceOwned_) {
                ReleaseMutex(singleInstanceMutex_);
                singleInstanceOwned_ = false;
            }
            CloseHandle(singleInstanceMutex_);
            singleInstanceMutex_ = nullptr;
        }
    }

    HANDLE                         singleInstanceMutex_ = nullptr;
    bool                           singleInstanceOwned_ = false;
    std::shared_ptr<McdkApiBridge> apiBridge_;
#endif

    std::string               activeSessionId_;
    std::string               activeWorldId_;
    std::string               activeWorldName_;
    std::string               activeJitMode_;
    std::string               gamePhase_     = "none";
    std::string               bootStage_;
    std::int64_t              gameStartedAt_ = 0;
    int                       worldEpoch_    = 0;
    std::string               engineVersion_;
    std::string               gameSemVer_;
    std::uint16_t             activeHostPort_ = 0;
    std::string               activeHostToken_;
    std::mutex                hostEndpointMutex_;
    std::uint16_t             sharedHostPort_ = 0;
    std::string               sharedHostToken_;
    std::atomic<unsigned int> activeHostPid_{0};
    std::set<std::string>     resetWorldSet_;

    std::deque<LogItem> logRing_;
    std::uint64_t       lastLogSeq_       = 0;
    std::uint64_t       hostLogCursor_    = 0;
    bool                hostPollInFlight_ = false;

    std::mutex                        workerMutex_;
    std::condition_variable           workerCv_;
    std::deque<std::function<void()>> jobQueue_;
    std::thread                       workerThread_;
    bool                              stoppingWorker_ = false;
};

} // namespace

fs::path defaultApkAgentHome(const std::function<std::optional<std::string>(std::string_view)>& env) {
    if (env) {
        if (const auto custom = env("NLK_APK_AGENT_HOME"); custom && !custom->empty()) {
            return pathFromUtf8(*custom);
        }
#ifdef _WIN32
        if (const auto local = env("LOCALAPPDATA"); local && !local->empty()) {
            return pathFromUtf8(*local) / "MCDevBench" / "ApkTranslator";
        }
#elif defined(__APPLE__)
        if (const auto home = env("HOME"); home && !home->empty()) {
            return pathFromUtf8(*home) / "Library" / "Application Support" / "MCDevBench" / "ApkTranslator";
        }
#else
        if (const auto home = env("HOME"); home && !home->empty()) {
            return pathFromUtf8(*home) / ".local" / "share" / "mcdevbench-apk-translator";
        }
#endif
    }
    return fs::temp_directory_path() / "MCDevBench-ApkTranslator";
}

std::unique_ptr<ApkAgentDaemon> ApkAgentDaemon::create(ApkAgentDaemonOptions options) {
    return std::make_unique<ApkAgentDaemonImpl>(std::move(options));
}

} // namespace nl::host
