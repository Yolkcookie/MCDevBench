#include <winsock2.h>
#include <ws2tcpip.h>

#include "daemon_bridge.hpp"
#include "graphics.hpp"
#include "launch.hpp"
#include "window.hpp"

#include <nlohmann/json.hpp>

#include <windows.h>
#include <bcrypt.h>
#include <objbase.h>
#include <oleauto.h>
#include <wincodec.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <fstream>
#include <future>
#include <iostream>
#include <mutex>
#include <optional>
#include <thread>
#include <unordered_set>
#include <vector>

namespace apk {
namespace {

using Json  = nlohmann::json;
using Clock = std::chrono::steady_clock;
namespace fs = std::filesystem;

constexpr uint32_t kMaxControlFrame = 16U * 1024U * 1024U;
constexpr auto     kSessionDir      = "/data/files/nl/win64";
constexpr auto     kWorldScriptPath = "/data/files/nl/win64/start_world.py";
constexpr auto     kBridgePath      = "/data/files/nl/win64/nl_apk_bridge.py";
constexpr auto     kAutoScriptPath  = "/data/files/nl/win64/nl_automation.py";

constexpr auto kLevelQuery =
    "((lambda s: s is not None and s.setVisible(False))(getattr(__import__('sys').modules.get('launcher.launcher'),'base_scene',None)), "
    "__import__('clientlevel').get_level_id() not in (None, -1, '-1', ''))[1]";
constexpr auto kSceneQuery =
    "(lambda s: s is not None and s.getName()=='launcher_scene' and s.setVisible(False) is "
    "None)(getattr(__import__('sys').modules.get('launcher.launcher'),'base_scene',None))";
constexpr auto kHudQuery =
    "[__import__('clientlevel').get_level_id(), "
    "__import__('mod.client.extraClientApi',fromlist=['GetTopUI']).GetTopUI(), "
    "any((s == 'hud_screen' or s.endswith('.hud_screen') or s == 'in_game_play_screen' or s.endswith('.in_game_play_screen')) "
    "for s in (__import__('_gui').get_all_screen_fullnames() or []))]";
constexpr auto kTopUiQuery =
    "[__import__('clientlevel').get_level_id(), "
    "(lambda s: s[-1] if s else __import__('mod.client.extraClientApi',fromlist=['GetTopUI']).GetTopUI())"
    "(__import__('_gui').get_all_screen_fullnames())]";

struct MappedKeyPair {
    int androidCode = 0;
    int linuxScan   = 0;
};

// 将视口流键名映射为 Android KeyEvent 键码与 Linux evdev 扫描码
MappedKeyPair resolveNamedKey(string_view rawName) {
    string k;
    k.reserve(rawName.size());
    for (unsigned char ch : rawName) {
        if (ch >= 'A' && ch <= 'Z') k.push_back(char(ch - 'A' + 'a'));
        else if (ch != ' ' && ch != '_' && ch != '-') k.push_back(char(ch));
    }
    if (k.empty()) return {};
    if (k == "inventory") k = "e";
    else if (k == "chat") k = "t";
    else if (k == "drop") k = "q";
    else if (k == "jump") k = "space";
    else if (k == "sneak" || k == "shift" || k == "shiftleft") k = "lshift";
    else if (k == "shiftright") k = "rshift";
    else if (k == "sprint" || k == "ctrl" || k == "control" || k == "controlleft") k = "lctrl";
    else if (k == "controlright") k = "rctrl";

    if (k.size() == 1 && k[0] >= 'a' && k[0] <= 'z') {
        static constexpr int kLetterScan[26] = {
            30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50,
            49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44,
        };
        const int idx = k[0] - 'a';
        return {29 + idx, kLetterScan[idx]};
    }
    if (k.size() == 1 && k[0] >= '0' && k[0] <= '9') {
        const int d = k[0] - '0';
        return {7 + d, d == 0 ? 11 : (1 + d)};
    }
    if (k.size() >= 2 && k[0] == 'f') {
        int fn = 0;
        bool allDigit = true;
        for (size_t i = 1; i < k.size(); ++i) {
            if (k[i] < '0' || k[i] > '9') {
                allDigit = false;
                break;
            }
            fn = fn * 10 + (k[i] - '0');
        }
        if (allDigit && fn >= 1 && fn <= 12) {
            const int scan = (fn <= 10) ? (58 + fn) : (fn == 11 ? 87 : 88);
            return {130 + fn, scan};
        }
    }
    if (k == "space") return {62, 57};
    if (k == "esc" || k == "escape" || k == "back") return {111, 1};
    if (k == "enter" || k == "return") return {66, 28};
    if (k == "backspace") return {67, 14};
    if (k == "tab") return {61, 15};
    if (k == "lshift") return {59, 42};
    if (k == "rshift") return {60, 54};
    if (k == "lctrl") return {113, 29};
    if (k == "rctrl") return {114, 97};
    if (k == "alt" || k == "lalt" || k == "altleft") return {57, 56};
    if (k == "ralt" || k == "altright") return {58, 100};
    if (k == "up" || k == "arrowup") return {19, 103};
    if (k == "down" || k == "arrowdown") return {20, 108};
    if (k == "left" || k == "arrowleft") return {21, 105};
    if (k == "right" || k == "arrowright") return {22, 106};
    if (k == "delete" || k == "del") return {112, 111};
    if (k == "home") return {122, 102};
    if (k == "end") return {123, 107};
    if (k == "pageup" || k == "prior") return {92, 104};
    if (k == "pagedown" || k == "next") return {93, 109};
    if (k == "slash" || k == "/") return {76, 53};
    if (k == "minus" || k == "-") return {69, 12};
    if (k == "equals" || k == "equal" || k == "=") return {70, 13};
    if (k == "comma" || k == ",") return {55, 51};
    if (k == "period" || k == ".") return {56, 52};
    if (k == "semicolon" || k == ";") return {74, 39};
    if (k == "apostrophe" || k == "quote" || k == "'") return {75, 40};
    if (k == "grave" || k == "backquote" || k == "`") return {68, 41};
    if (k == "lbracket" || k == "[") return {71, 26};
    if (k == "rbracket" || k == "]") return {72, 27};
    if (k == "backslash" || k == "\\") return {73, 43};
    return {};
}

int64_t unixMillisNow() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch()
    )
        .count();
}

string randomHexToken(size_t bytesCount) {
    std::vector<uint8_t> buf(bytesCount);
    if (BCryptGenRandom(nullptr, buf.data(), ULONG(buf.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) {
        throw std::runtime_error("BCryptGenRandom failed");
    }
    static constexpr char kHex[] = "0123456789abcdef";
    string out;
    out.reserve(bytesCount * 2);
    for (uint8_t b : buf) {
        out.push_back(kHex[(b >> 4) & 0x0F]);
        out.push_back(kHex[b & 0x0F]);
    }
    return out;
}

bool atomicWriteJson(const fs::path& file, const Json& value) {
    std::error_code ec;
    fs::create_directories(file.parent_path(), ec);
    fs::path tmp = file;
    tmp += L".tmp";
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        out << value.dump(2);
        if (!out) return false;
    }
    for (int i = 0; i < 15; ++i) {
        fs::rename(tmp, file, ec);
        if (!ec) return true;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return false;
}

bool recvExact(SOCKET s, void* dst, size_t len) {
    auto* ptr = static_cast<char*>(dst);
    size_t got = 0;
    while (got < len) {
        const int r = recv(s, ptr + got, int(std::min<size_t>(len - got, 65536)), 0);
        if (r <= 0) return false;
        got += size_t(r);
    }
    return true;
}

bool sendExact(SOCKET s, const void* src, size_t len) {
    const auto* ptr = static_cast<const char*>(src);
    size_t sent = 0;
    while (sent < len) {
        const int r = send(s, ptr + sent, int(std::min<size_t>(len - sent, 65536)), 0);
        if (r <= 0) return false;
        sent += size_t(r);
    }
    return true;
}

bool sendControlFrame(SOCKET s, const Json& payload) {
    const string body = payload.dump(-1, ' ', false, Json::error_handler_t::replace);
    const uint32_t n  = uint32_t(body.size());
    const uint8_t hdr[4]{
        uint8_t((n >> 24) & 0xFF),
        uint8_t((n >> 16) & 0xFF),
        uint8_t((n >> 8) & 0xFF),
        uint8_t(n & 0xFF),
    };
    return sendExact(s, hdr, 4) && sendExact(s, body.data(), body.size());
}

Json makeOkReply(Json result) {
    return Json{{"ok", true}, {"result", std::move(result)}};
}

Json makeErrReply(const string& code, const string& message) {
    return Json{{"ok", false}, {"error", {{"code", code}, {"message", message}, {"retryable", false}}}};
}

template <typename T>
struct ComPtr {
    T* ptr = nullptr;
    ~ComPtr() {
        if (ptr) ptr->Release();
    }
    T** put() { return &ptr; }
    T*  get() const { return ptr; }
    T*  operator->() const { return ptr; }
    explicit operator bool() const { return ptr != nullptr; }
};

string base64Encode(const uint8_t* data, size_t len) {
    static constexpr char kTable[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    string out;
    out.reserve(((len + 2) / 3) * 4);
    for (size_t i = 0; i < len; i += 3) {
        const uint32_t b0 = data[i];
        const uint32_t b1 = (i + 1 < len) ? data[i + 1] : 0;
        const uint32_t b2 = (i + 2 < len) ? data[i + 2] : 0;
        const uint32_t triple = (b0 << 16) | (b1 << 8) | b2;
        out.push_back(kTable[(triple >> 18) & 0x3F]);
        out.push_back(kTable[(triple >> 12) & 0x3F]);
        out.push_back((i + 1 < len) ? kTable[(triple >> 6) & 0x3F] : '=');
        out.push_back((i + 2 < len) ? kTable[triple & 0x3F] : '=');
    }
    return out;
}

bool encodeGlFrameJpeg(const Graphics::RawGlFrame& raw, int maxHeight, Bytes& outJpeg, int& outW, int& outH) {
    if (raw.width <= 0 || raw.height <= 0
        || raw.rgbaBottomUp.size() != size_t(raw.width) * size_t(raw.height) * 4) {
        return false;
    }
    const HRESULT coHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    struct CoGuard {
        bool shouldUninit;
        ~CoGuard() {
            if (shouldUninit) CoUninitialize();
        }
    } coGuard{SUCCEEDED(coHr)};

    const int    srcW     = raw.width;
    const int    srcH     = raw.height;
    const size_t rowBytes = size_t(srcW) * 4;
    Bytes        bgra(size_t(srcH) * rowBytes);
    for (int y = 0; y < srcH; ++y) {
        const uint8_t* srcRow = raw.rgbaBottomUp.data() + size_t(srcH - 1 - y) * rowBytes;
        uint8_t*       dstRow = bgra.data() + size_t(y) * rowBytes;
        for (int x = 0; x < srcW; ++x) {
            dstRow[x * 4 + 0] = srcRow[x * 4 + 2];
            dstRow[x * 4 + 1] = srcRow[x * 4 + 1];
            dstRow[x * 4 + 2] = srcRow[x * 4 + 0];
            dstRow[x * 4 + 3] = 255;
        }
    }

    outH = (std::min)(srcH, (std::max)(180, maxHeight));
    outW = (std::max)(1, int((int64_t(srcW) * outH + srcH / 2) / srcH));

    ComPtr<IWICImagingFactory> factory;
    if (FAILED(CoCreateInstance(
            CLSID_WICImagingFactory,
            nullptr,
            CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(factory.put())
        ))) {
        return false;
    }

    ComPtr<IWICBitmap> srcBitmap;
    if (FAILED(factory->CreateBitmapFromMemory(
            UINT(srcW),
            UINT(srcH),
            GUID_WICPixelFormat32bppBGRA,
            UINT(rowBytes),
            UINT(bgra.size()),
            bgra.data(),
            srcBitmap.put()
        ))) {
        return false;
    }

    ComPtr<IWICBitmapScaler> scaler;
    IWICBitmapSource*        pixelSource = srcBitmap.get();
    if (outW != srcW || outH != srcH) {
        if (FAILED(factory->CreateBitmapScaler(scaler.put()))
            || FAILED(scaler->Initialize(srcBitmap.get(), UINT(outW), UINT(outH), WICBitmapInterpolationModeFant))) {
            return false;
        }
        pixelSource = scaler.get();
    }

    ComPtr<IWICFormatConverter> converter;
    if (FAILED(factory->CreateFormatConverter(converter.put()))
        || FAILED(converter->Initialize(
            pixelSource,
            GUID_WICPixelFormat24bppBGR,
            WICBitmapDitherTypeNone,
            nullptr,
            0.0,
            WICBitmapPaletteTypeCustom
        ))) {
        return false;
    }

    ComPtr<IStream> stream;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, stream.put()))) {
        return false;
    }

    ComPtr<IWICBitmapEncoder> encoder;
    if (FAILED(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, encoder.put()))
        || FAILED(encoder->Initialize(stream.get(), WICBitmapEncoderNoCache))) {
        return false;
    }

    ComPtr<IWICBitmapFrameEncode> frame;
    ComPtr<IPropertyBag2>         props;
    if (FAILED(encoder->CreateNewFrame(frame.put(), props.put()))) {
        return false;
    }
    PROPBAG2 opt{};
    opt.pstrName = const_cast<wchar_t*>(L"ImageQuality");
    VARIANT qual{};
    qual.vt     = VT_R4;
    qual.fltVal = 0.94f;
    (void)props->Write(1, &opt, &qual);

    WICPixelFormatGUID pixFmt = GUID_WICPixelFormat24bppBGR;
    if (FAILED(frame->Initialize(props.get())) || FAILED(frame->SetSize(UINT(outW), UINT(outH)))
        || FAILED(frame->SetPixelFormat(&pixFmt)) || FAILED(frame->WriteSource(converter.get(), nullptr))
        || FAILED(frame->Commit()) || FAILED(encoder->Commit())) {
        return false;
    }

    STATSTG st{};
    if (FAILED(stream->Stat(&st, STATFLAG_NONAME)) || st.cbSize.QuadPart == 0
        || st.cbSize.QuadPart > (16ull << 20)) {
        return false;
    }
    outJpeg.resize(size_t(st.cbSize.QuadPart));
    LARGE_INTEGER zero{};
    if (FAILED(stream->Seek(zero, STREAM_SEEK_SET, nullptr))) {
        return false;
    }
    ULONG got = 0;
    if (FAILED(stream->Read(outJpeg.data(), ULONG(outJpeg.size()), &got)) || got != outJpeg.size()) {
        return false;
    }
    return true;
}

struct LogLine {
    uint64_t seq = 0;
    int64_t  timestampMs = 0;
    string   level;
    string   text;
};

struct PendingRpcCommand {
    uint64_t              id = 0;
    string                method; // host.exec | host.reload | host.automation
    Json                  params;
    std::promise<Json>    promise;
    // 多阶段状态
    enum Phase { queued, waitingClient, waitingServerPoll, waitingAutoTick, waitingWorldReload } phase = queued;
    string                serverReqId;
    Json                  partialData;
};

class ServeController {
public:
    ServeController(Host& host, Graphics& graphics, ServeOptions opts)
        : host_(host),
          graphics_(graphics),
          opts_(std::move(opts)),
          worldId_(opts_.worldId.empty() ? "mcdev_default" : opts_.worldId),
          token_(randomHexToken(16)),
          windowVisibleSnap_(!opts_.startParked) {}

    ~ServeController() {
        shutdownServer();
    }

    bool startControlServer() {
        WSADATA wsa{};
        if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return false;
        wsaStarted_ = true;

        listenSock_ = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (listenSock_ == INVALID_SOCKET) return false;

        sockaddr_in addr{};
        addr.sin_family      = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port        = 0;
        if (bind(listenSock_, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) return false;
        if (listen(listenSock_, SOMAXCONN) != 0) return false;

        int len = sizeof(addr);
        if (getsockname(listenSock_, reinterpret_cast<sockaddr*>(&addr), &len) != 0) return false;
        port_ = ntohs(addr.sin_port);

        if (!opts_.agentHome.empty()) {
            const Json info = {
                {"pid", int(GetCurrentProcessId())},
                {"port", int(port_)},
                {"token", token_},
                {"world_id", worldId_},
                {"started_at", unixMillisNow()},
                {"kind", "apk-host"},
            };
            if (!atomicWriteJson(opts_.agentHome / "apk_host.json", info)) return false;
        }

        acceptThread_ = std::thread([this] { acceptLoop(); });
        return true;
    }

    void shutdownServer() {
        stopRequested_.store(true, std::memory_order_release);
        if (listenSock_ != INVALID_SOCKET) {
            closesocket(listenSock_);
            listenSock_ = INVALID_SOCKET;
        }
        if (acceptThread_.joinable()) {
            acceptThread_.join();
        }
        {
            std::lock_guard lock(cmdMutex_);
            for (auto& cmd : cmdQueue_) {
                try {
                    cmd->promise.set_value(makeErrReply("game_not_running", "APK translator session stopped"));
                } catch (...) {}
            }
            cmdQueue_.clear();
            if (activeCmd_) {
                try {
                    activeCmd_->promise.set_value(makeErrReply("game_not_running", "APK translator session stopped"));
                } catch (...) {}
                activeCmd_.reset();
            }
        }
        {
            std::unique_lock lk(clientsMutex_);
            for (SOCKET s : activeClients_) {
                shutdown(s, SD_BOTH);
            }
            clientsCv_.wait(lk, [this] { return activeClientThreads_ == 0; });
        }
        if (!opts_.agentHome.empty()) {
            std::error_code ignored;
            fs::remove(opts_.agentHome / "apk_host.json", ignored);
        }
        if (wsaStarted_) {
            WSACleanup();
            wsaStarted_ = false;
        }
    }

    void pushLog(string_view level, string_view text) {
        std::lock_guard lock(stateMutex_);
        logRing_.push_back(LogLine{++lastLogSeq_, unixMillisNow(), string(level), string(text)});
        while (logRing_.size() > 4000) {
            logRing_.pop_front();
        }
    }

    bool shouldContinueStep() {
        if (stopRequested_.load(std::memory_order_acquire)) return false;
        const bool engineReady = host_.isEngineReady();
        const auto curTicks    = host_.tickCount();
        const auto curSwaps    = graphics_.swaps;
        {
            std::lock_guard lock(stateMutex_);
            ticksSnap_     = curTicks;
            screenSnap_    = host_.topScreen();
            swapsSnap_     = curSwaps;
            engineVerSnap_ = host_.engineVersion;
            gameSemVerSnap_= host_.gameSemVer;
            if (auto* win = graphics_.nativeWindow()) {
                windowVisibleSnap_ = !win->isParked();
            }
            if (!engineReady && bootStage_ != BootStage::inWorld) {
                bootStageName_ = (curTicks > 0 || curSwaps > 0) ? "initializing_engine" : "translating_engine";
            }
        }
        if (!engineReady && bootStage_ != BootStage::inWorld) {
            if (auto* win = graphics_.nativeWindow()) {
                if (curTicks > 0 || curSwaps > 0) {
                    win->setLoadingStage(
                        L"\x9636\x6bb5 2/4",
                        L"\x6b63\x5728\x521d\x59cb\x5316 Minecraft \x6e38\x620f\x5f15\x64ce\x4e0e\x6e32\x67d3\x7ba1\x7ebf...",
                        L"ARM64\x2192x64 \x6838\x5fc3\x6307\x4ee4\x5df2\x8fd0\x884c\uff0c\x6b63\x5728\x521d\x59cb\x5316\x6e38\x620f\x5b50\x7cfb\x7edf\x4e0e ANGLE D3D11 \x7740\x8272\x5668...",
                        2,
                        4
                    );
                } else {
                    win->setLoadingStage(
                        L"\x9636\x6bb5 2/4",
                        L"\x6b63\x5728\x901a\x8fc7 ARM64\x2192x64 \x52a8\x6001\x8f6c\x8bd1\x521d\x59cb\x5316\x6e38\x620f\x5f15\x64ce...",
                        L"\x6b63\x5728\x7f16\x8bd1 JIT \x6307\x4ee4\x5757\x5e76\x542f\x52a8 NativeActivity\uff08\x9996\x6b21\x8fd0\x884c\x6216\x6e05\x7a7a\x7f13\x5b58\x540e\x8017\x65f6\x8f83\x4e45\uff0c\x8bf7\x7a0d\x5019\uff09...",
                        2,
                        4
                    );
                }
            }
        }
        return true;
    }

    Addr onGuestTick(Host& h) {
        const uint32_t curTicks = h.advanceTickCounter();
        {
            std::lock_guard lock(stateMutex_);
            ticksSnap_  = curTicks;
            screenSnap_ = h.topScreen();
            swapsSnap_  = graphics_.swaps;
        }

        if (!h.isEngineReady() || activeCallback_ != 0 || h.nowGameNs() < nextRetryNs_) {
            return 0;
        }

        // 1. 世界启动引导状态机（首次启动及 world/addons 热重载共用）
        if (bootStage_ != BootStage::inWorld) {
            return driveBootStage(h);
        }

        // 2. 已在世界中：驱动外部排队的 exec / reload / automation 命令
        if (!activeCmd_) {
            std::lock_guard lock(cmdMutex_);
            if (!cmdQueue_.empty()) {
                activeCmd_ = std::move(cmdQueue_.front());
                cmdQueue_.pop_front();
            }
        }
        if (!activeCmd_) {
            // 空闲游玩期使用零开销原生 C++ nativeIsInGame 检测是否仍在存档内（顶层屏幕名由 setRuntimeMsg 实时推送），
            // 避免每 280ms 注入 Python eval 触发 RN Call / RN Return 刷屏、磁盘写日志与 GIL 抢占掉帧
            if (h.hasNativeIsInGame()) {
                if ((curTicks % 16U) == 0U && !h.queryNativeIsInGame()) {
                    if (h.nowGameNs() >= nextTopUiCheckNs_) {
                        topUiPollActive_  = true;
                        nextTopUiCheckNs_ = h.nowGameNs() + 350'000'000ULL;
                        return issueJsCall(h, "__builtin__", "eval", Json::array({kTopUiQuery}));
                    }
                } else if ((curTicks % 16U) == 0U) {
                    leftWorldPollCount_ = 0;
                }
                return 0;
            }
            if (h.nowGameNs() >= nextTopUiCheckNs_) {
                topUiPollActive_  = true;
                nextTopUiCheckNs_ = h.nowGameNs() + 1'500'000'000ULL;
                return issueJsCall(h, "__builtin__", "eval", Json::array({kTopUiQuery}));
            }
            return 0;
        }
        return driveActiveCommand(h);
    }

    bool onGuestReply(Host& h, Addr receiver, const Method& m, Addr va) {
        if (!activeCallback_ || receiver != activeCallback_) {
            return false;
        }
        int32_t code = 0;
        string  rawPayload;
        if (!h.decodeJsReply(receiver, m, va, code, rawPayload)) {
            return false;
        }
        activeCallback_ = 0;

        if (m.name == "Reject" || code != 0) {
            if (topUiPollActive_) {
                topUiPollActive_ = false;
                return true;
            }
            handleRpcRejected(h, code);
            return true;
        }

        const auto outer = Json::parse(rawPayload, nullptr, false);
        const Json ret   = (outer.is_object() && outer.contains("ret")) ? outer["ret"] : Json();

        if (topUiPollActive_) {
            topUiPollActive_ = false;
            if (ret.is_array() && ret.size() == 2) {
                if (ret[1].is_string()) {
                    h.updateTopScreen(ret[1].get<string>());
                }
                const auto& lvl = ret[0];
                const bool leftWorld = lvl.is_null()
                    || (lvl.is_number_integer() && lvl.get<int64_t>() == -1)
                    || (lvl.is_string() && (lvl.get<string>().empty() || lvl.get<string>() == "-1"));
                if (bootStage_ == BootStage::inWorld && !activeCmd_) {
                    if (leftWorld) {
                        if (++leftWorldPollCount_ >= 2) {
                            stopRequested_.store(true, std::memory_order_release);
                        }
                    } else {
                        leftWorldPollCount_ = 0;
                    }
                }
            } else if (ret.is_string()) {
                h.updateTopScreen(ret.get<string>());
            }
            return true;
        }

        if (bootStage_ != BootStage::inWorld) {
            handleBootReply(h, ret);
            return true;
        }
        if (activeCmd_) {
            handleCommandReply(h, ret);
        }
        return true;
    }

private:
    enum class BootStage {
        quitWorld,
        waitLeftWorld,
        refreshAddons,
        bootstrapBridge,
        startWorld,
        checkPlayWorld,
        waitLevel,
        hideLauncher,
        waitHud,
        inWorld
    };

    void writeGuestScriptFile(Host& h, const char* guestPath, const char* content, size_t len) {
        for (auto dir : {"/data/files/nl", kSessionDir, "/data/files/nl/worlds"}) {
            if (!h.volume().find(dir)) {
                (void)h.volume().create(dir, true);
            }
        }
        auto f = h.volume().find(guestPath);
        if (!f) f = h.volume().create(guestPath, false);
        if (!f || f->directory) {
            throw std::runtime_error(string("cannot materialize guest script: ") + guestPath);
        }
        f->asset.clear();
        f->data.clear();
        f->data.reserve(len);
        for (size_t i = 0; i < len; ++i) {
            if (content[i] != '\r') {
                f->data.push_back(static_cast<uint8_t>(content[i]));
            }
        }
        f->loaded = true;
        f->dirty  = true;
        f->flush();
    }

    Addr issueJsCall(Host& h, const string& moduleName, const string& funcName, Json args) {
        const Json msg = {
            {"module_name", moduleName},
            {"func_name", funcName},
            {"args", std::move(args)},
            {"use_instance", false},
        };
        return h.beginJsCall(msg.dump(-1, ' ', false, Json::error_handler_t::replace), activeCallback_);
    }

    Addr driveBootStage(Host& h) {
        ++bootAttempts_;
        auto syncWinBootCopy = [this](const char* stageKey, const wchar_t* badge, const wchar_t* title, const wchar_t* detail, int idx) {
            bool isReloadingExistingWorld = false;
            {
                std::lock_guard lock(stateMutex_);
                isReloadingExistingWorld = (worldEpoch_ > 0);
                bootStageName_           = isReloadingExistingWorld ? "reloading_world" : stageKey;
            }
            if (!isReloadingExistingWorld) {
                if (auto* win = graphics_.nativeWindow()) {
                    win->setLoadingStage(badge, title, detail, idx, 4);
                }
            }
        };
        if (bootStage_ == BootStage::quitWorld) {
            syncWinBootCopy(
                "starting_world",
                L"\x9636\x6bb5 3/4",
                L"\x6b63\x5728\x9000\x51fa\x5f53\x524d\x5b58\x6863\x4ee5\x91cd\x65b0\x52a0\x8f7d...",
                L"\x6b63\x5728\x4fdd\x5b58\x5e76\x91ca\x653e\x5f53\x524d\x4e16\x754c\x4f1a\x8bdd...",
                3
            );
            return issueJsCall(h, "__builtin__", "eval", Json::array({"__import__('clientlevel').quit_local_game()"}));
        }
        if (bootStage_ == BootStage::waitLeftWorld) {
            return issueJsCall(
                h,
                "__builtin__",
                "eval",
                Json::array({
                    "[__import__('clientlevel').get_level_id() in (None, -1, '-1', ''), "
                    "not any(('saving' in s or s == 'hud_screen' or s.endswith('.hud_screen') "
                    "or s == 'in_game_play_screen' or s.endswith('.in_game_play_screen') or 'pause_screen' in s) "
                    "for s in (__import__('_gui').get_all_screen_fullnames() or []))]"
                })
            );
        }
        if (bootStage_ == BootStage::refreshAddons) {
            syncWinBootCopy(
                "starting_world",
                L"\x9636\x6bb5 3/4",
                L"\x6b63\x5728\x5237\x65b0\x9644\x52a0\x5305\x8d44\x6e90...",
                L"\x6b63\x5728\x91cd\x65b0\x626b\x63cf\x884c\x4e3a\x5305\x4e0e\x8d44\x6e90\x5305...",
                3
            );
            return issueJsCall(
                h,
                "__builtin__",
                "eval",
                Json::array({"getattr(__import__('clientlevel'), 'refresh_addons', lambda: None)()"})
            );
        }
        if (bootStage_ == BootStage::bootstrapBridge) {
            syncWinBootCopy(
                "starting_world",
                L"\x9636\x6bb5 3/4",
                L"\x6b63\x5728\x6ce8\x5165 ModSDK \x8c03\x8bd5\x6865\x63a5\x5e76\x51c6\x5907\x5b58\x6863...",
                L"\x6e38\x620f\x5f15\x64ce\x5df2\x5c31\x7eea\uff0c\x6b63\x5728\x521d\x59cb\x5316\x811a\x672c\x901a\x4fe1\x6865\x4e0e\x6d4b\x8bd5\x4e16\x754c\x914d\x7f6e...",
                3
            );
            writeGuestScriptFile(h, kAutoScriptPath, automationScript, sizeof(automationScript) - 1);
            writeGuestScriptFile(h, kBridgePath, bridgeScript, sizeof(bridgeScript) - 1);
            writeGuestScriptFile(h, kWorldScriptPath, worldScript, sizeof(worldScript) - 1);
            return issueJsCall(h, "__builtin__", "execfile", Json::array({kBridgePath, Json::object()}));
        }
        if (bootStage_ == BootStage::startWorld) {
            syncWinBootCopy(
                "starting_world",
                L"\x9636\x6bb5 3/4",
                L"\x6b63\x5728\x521b\x5efa\x6216\x6253\x5f00\x6d4b\x8bd5\x5b58\x6863...",
                L"\x6b63\x5728\x6302\x8f7d\x9879\x76ee\x9644\x52a0\x5305\x5e76\x542f\x52a8\x672c\x5730\x6d4b\x8bd5\x4e16\x754c...",
                3
            );
            string worldName;
            {
                std::lock_guard lock(stateMutex_);
                worldName = worldId_;
            }
            // 读取同步落盘的世界配置以同步名称快照
            const auto worldCfgFile = opts_.dataRoot / "data" / "files" / "nl" / "worlds" / (worldName + ".json");
            std::ifstream in(worldCfgFile, std::ios::binary);
            if (in) {
                const auto cfg = Json::parse(in, nullptr, false);
                if (cfg.is_object() && cfg.contains("name") && cfg["name"].is_string()) {
                    std::lock_guard lock(stateMutex_);
                    worldNameSnap_ = cfg["name"].get<string>();
                }
            }
            const Json nlCfg = {
                {"world_id", worldName},
                {"world_name", worldNameSnap_.empty() ? worldName : worldNameSnap_},
                {"behavior_packs", Json::array()},
                {"resource_packs", Json::array()},
            };
            const Json globalsArg = {
                {"DATA_ROOTS", {"/sdcard/files", "/data/files"}},
                {"SESSION_DIR", kSessionDir},
                {"WORLDS_DIR", "/data/files/nl/worlds"},
                {"ALLOW_PLAY_RETRY", true},
                {"IS_PLAY_RETRY_ATTEMPT", playWorldRetries_ > 0},
                {"NL_CONFIG", nlCfg},
            };
            return issueJsCall(h, "__builtin__", "execfile", Json::array({kWorldScriptPath, globalsArg}));
        }
        if (bootStage_ == BootStage::checkPlayWorld) {
            return issueJsCall(
                h,
                "__builtin__",
                "eval",
                Json::array({"bool(getattr(__import__('sys'), '_nl_last_play_world_ok', False))"})
            );
        }
        if (bootStage_ == BootStage::waitLevel) {
            syncWinBootCopy(
                "loading_world",
                L"\x9636\x6bb5 3/4",
                L"\x6b63\x5728\x52a0\x8f7d\x6d4b\x8bd5\x5b58\x6863\x4e0e\x6a21\x7ec4\x811a\x672c...",
                L"\x6b63\x5728\x52a0\x8f7d\x4e16\x754c\x5730\x5f62\u3001\x884c\x4e3a\x5305\x4e0e\x8d44\x6e90\x5305\uff0c\x8bf7\x7a0d\x5019...",
                3
            );
            return issueJsCall(h, "__builtin__", "eval", Json::array({kLevelQuery}));
        }
        if (bootStage_ == BootStage::hideLauncher) {
            return issueJsCall(h, "__builtin__", "eval", Json::array({kSceneQuery}));
        }
        if (bootStage_ == BootStage::waitHud) {
            syncWinBootCopy(
                "waiting_hud",
                L"\x9636\x6bb5 4/4",
                L"\x6b63\x5728\x6e32\x67d3\x4e16\x754c\x753b\x9762\x5e76\x7b49\x5f85\x6e38\x620f\x754c\x9762\x5c31\x7eea...",
                L"\x6d4b\x8bd5\x5b58\x6863\x5df2\x8f7d\x5165\uff0c\x6b63\x5728\x5b8c\x6210\x573a\x666f\x7ed8\x5236\x4e0e HUD \x4e3b\x754c\x9762\x521d\x59cb\x5316...",
                4
            );
            return issueJsCall(h, "__builtin__", "eval", Json::array({kHudQuery}));
        }
        return 0;
    }

    void resetBootAttemptClock() {
        bootAttempts_       = 0;
        bootStageWallStart_ = Clock::now();
    }

    void scheduleBootRetry(Host& h, uint64_t delayNs = 500'000'000ULL) {
        // 非实时加载态下虚拟时钟在线程睡眠时会快进，必须同时满足真实墙钟满 150 秒才判定进入世界超时，避免全新生成无限地形时被虚拟时钟提前中断
        const auto wallElapsed = Clock::now() - bootStageWallStart_;
        if (bootAttempts_ > 360 && wallElapsed > std::chrono::seconds(150)) {
            throw std::runtime_error("APK translator timed out entering world");
        }
        nextRetryNs_ = h.nowGameNs() + delayNs;
    }

    void handleBootReply(Host& h, const Json& ret) {
        if (bootStage_ == BootStage::quitWorld) {
            bootStage_ = BootStage::waitLeftWorld;
            resetBootAttemptClock();
            nextRetryNs_ = h.nowGameNs() + 1'500'000'000ULL;
            return;
        }
        if (bootStage_ == BootStage::waitLeftWorld) {
            const bool lvlCleared = ret.is_array() && ret.size() >= 1 && ret[0].is_boolean() && ret[0].get<bool>();
            const bool uiCleared  = ret.is_array() && ret.size() >= 2 && ret[1].is_boolean() && ret[1].get<bool>();
            if (!lvlCleared || (!uiCleared && bootAttempts_ < 8)) {
                scheduleBootRetry(h, 300'000'000ULL);
                return;
            }
            playWorldRetries_ = 0;
            bootStage_        = reloadRefreshAddons_ ? BootStage::refreshAddons : BootStage::bootstrapBridge;
            resetBootAttemptClock();
            nextRetryNs_ = h.nowGameNs() + 600'000'000ULL;
            return;
        }
        if (bootStage_ == BootStage::refreshAddons) {
            reloadRefreshAddons_ = false;
            bootStage_           = BootStage::bootstrapBridge;
            resetBootAttemptClock();
            nextRetryNs_ = 0;
            return;
        }
        if (bootStage_ == BootStage::bootstrapBridge) {
            playWorldRetries_ = 0;
            bootStage_        = BootStage::startWorld;
            resetBootAttemptClock();
            nextRetryNs_ = 0;
            return;
        }
        if (bootStage_ == BootStage::startWorld) {
            bootStage_ = BootStage::checkPlayWorld;
            resetBootAttemptClock();
            nextRetryNs_ = 0;
            return;
        }
        if (bootStage_ == BootStage::checkPlayWorld) {
            if (ret.is_boolean() && ret.get<bool>()) {
                playWorldRetries_ = 0;
                bootStage_        = BootStage::waitLevel;
                resetBootAttemptClock();
                nextRetryNs_ = 0;
                return;
            }
            if (++playWorldRetries_ > 40) {
                pushLog("E", "[ApkTranslator] world.play_world returned False after 40 retries");
                playWorldRetries_ = 0;
            }
            bootStage_ = BootStage::startWorld;
            resetBootAttemptClock();
            nextRetryNs_ = h.nowGameNs() + 600'000'000ULL;
            return;
        }
        if (bootStage_ == BootStage::waitLevel) {
            if (!ret.is_boolean() || !ret.get<bool>()) {
                scheduleBootRetry(h);
                return;
            }
            bootStage_ = BootStage::hideLauncher;
            resetBootAttemptClock();
            nextRetryNs_ = 0;
            return;
        }
        if (bootStage_ == BootStage::hideLauncher) {
            bootStage_ = BootStage::waitHud;
            resetBootAttemptClock();
            nextRetryNs_ = 0;
            return;
        }
        if (bootStage_ == BootStage::waitHud) {
            if (!ret.is_array() || ret.size() < 2) {
                scheduleBootRetry(h);
                return;
            }
            const auto& lvl = ret[0];
            const bool validLvl = !lvl.is_null()
                && !(lvl.is_number_integer() && lvl.get<int64_t>() == -1)
                && !(lvl.is_string() && (lvl.get<string>().empty() || lvl.get<string>() == "-1"));
            if (!validLvl) {
                scheduleBootRetry(h);
                return;
            }
            const string topUi  = ret[1].is_string() ? ret[1].get<string>() : string{};
            const auto   dotPos = topUi.rfind('.');
            const string leaf   = dotPos == string::npos ? topUi : topUi.substr(dotPos + 1);
            const bool   hasHud = (ret.size() >= 3 && ret[2].is_boolean() && ret[2].get<bool>());
            const bool   hudReady = (leaf == "hud_screen" || leaf == "in_game_play_screen")
                || (hasHud && leaf.find("progress_screen") == string::npos && leaf.find("saving") == string::npos);
            if (!hudReady) {
                scheduleBootRetry(h);
                return;
            }
            if (auto* win = graphics_.nativeWindow()) {
                win->markInWorld();
            }
            h.enterRealtimeMode();
            h.updateTopScreen((leaf == "hud_screen" || leaf == "in_game_play_screen") ? topUi : string("hud_screen"));
            bootStage_        = BootStage::inWorld;
            bootAttempts_     = 0;
            leftWorldPollCount_ = 0;
            nextRetryNs_      = 0;
            nextTopUiCheckNs_ = h.nowGameNs() + 280'000'000ULL;
            {
                std::lock_guard lock(stateMutex_);
                phase_         = "in_world";
                bootStageName_ = "in_world";
                ++worldEpoch_;
            }
            pushLog("I", "[ApkTranslator] World ready (" + worldId_ + ")");

            if (activeCmd_ && activeCmd_->phase == PendingRpcCommand::waitingWorldReload) {
                auto done = std::move(activeCmd_);
                activeCmd_.reset();
                try {
                    done->promise.set_value(makeOkReply(Json{{"ok", true}, {"world_id", worldId_}}));
                } catch (...) {}
            }
        }
    }

    Addr driveActiveCommand(Host& h) {
        auto& cmd = *activeCmd_;
        if (cmd.method == "host.exec") {
            const string side = cmd.params.value("side", "client");
            const string code = cmd.params.value("code", "");
            if (side == "client") {
                cmd.phase = PendingRpcCommand::waitingClient;
                return issueJsCall(h, "_nl_win64_bridge", "exec_client", Json::array({code}));
            }
            if (cmd.phase == PendingRpcCommand::queued) {
                cmd.serverReqId = "srv-" + std::to_string(cmd.id);
                cmd.phase       = PendingRpcCommand::waitingClient;
                return issueJsCall(h, "_nl_win64_bridge", "submit_server", Json::array({cmd.serverReqId, code}));
            }
            if (cmd.phase == PendingRpcCommand::waitingServerPoll) {
                return issueJsCall(h, "_nl_win64_bridge", "poll_server", Json::array({cmd.serverReqId}));
            }
        } else if (cmd.method == "host.reload") {
            const string kind = cmd.params.value("kind", "python");
            if (kind == "python") {
                if (cmd.phase == PendingRpcCommand::queued) {
                    cmd.serverReqId       = "rel-" + std::to_string(cmd.id);
                    cmd.phase             = PendingRpcCommand::waitingClient;
                    const Json modulesArr = cmd.params.value("modules", Json::array());
                    return issueJsCall(
                        h,
                        "_nl_win64_bridge",
                        "reload_python",
                        Json::array({cmd.serverReqId, modulesArr.dump(-1, ' ', false, Json::error_handler_t::replace)})
                    );
                }
                if (cmd.phase == PendingRpcCommand::waitingServerPoll) {
                    return issueJsCall(h, "_nl_win64_bridge", "poll_server", Json::array({cmd.serverReqId}));
                }
            } else {
                // addons 或 world 重载：异步退档并重进存档，保持转译器进程与多路线程池常驻原地切换世界
                {
                    std::lock_guard lock(stateMutex_);
                    phase_         = "loading";
                    bootStageName_ = "reloading_world";
                }
                reloadRefreshAddons_ = (kind == "addons");
                if (auto* win = graphics_.nativeWindow()) {
                    win->markOutOfWorld();
                }
                h.leaveRealtimeMode();
                bootStage_           = BootStage::quitWorld;
                leftWorldPollCount_  = 0;
                playWorldRetries_    = 0;
                resetBootAttemptClock();
                nextRetryNs_         = 0;
                finishActiveCommand(makeOkReply(Json{
                    {"kind", kind},
                    {"restarting", true},
                    {"level_id", worldId_},
                }));
                return driveBootStage(h);
            }
        } else if (cmd.method == "host.automation") {
            if (cmd.phase == PendingRpcCommand::queued) {
                cmd.phase = PendingRpcCommand::waitingClient;
                return issueJsCall(
                    h,
                    "_nl_win64_bridge",
                    "automation_call",
                    Json::array({cmd.params.dump(-1, ' ', false, Json::error_handler_t::replace)})
                );
            }
            if (cmd.phase == PendingRpcCommand::waitingAutoTick) {
                return issueJsCall(h, "_nl_win64_bridge", "automation_tick", Json::array());
            }
        }
        return 0;
    }

    void finishActiveCommand(Json replyObj) {
        if (!activeCmd_) return;
        auto done = std::move(activeCmd_);
        activeCmd_.reset();
        try {
            done->promise.set_value(std::move(replyObj));
        } catch (...) {}
    }

    void handleCommandReply(Host& h, const Json& ret) {
        auto& cmd         = *activeCmd_;
        const string text = ret.is_string() ? ret.get<string>() : string{};

        if (cmd.method == "host.exec") {
            const string side = cmd.params.value("side", "client");
            if (side == "client") {
                const auto parsed = Json::parse(text, nullptr, false);
                if (!parsed.is_object()) {
                    finishActiveCommand(makeErrReply("internal_error", "Malformed exec_client response"));
                    return;
                }
                finishActiveCommand(makeOkReply(parsed));
                return;
            }
            if (cmd.phase == PendingRpcCommand::waitingClient) {
                cmd.phase = PendingRpcCommand::waitingServerPoll;
                return;
            }
            if (cmd.phase == PendingRpcCommand::waitingServerPoll) {
                if (text.empty()) {
                    nextRetryNs_ = h.nowGameNs() + 15'000'000ULL;
                    return;
                }
                const auto parsed = Json::parse(text, nullptr, false);
                if (!parsed.is_object()) {
                    finishActiveCommand(makeErrReply("internal_error", "Malformed server exec response"));
                    return;
                }
                finishActiveCommand(makeOkReply(parsed));
                return;
            }
        } else if (cmd.method == "host.reload") {
            if (cmd.phase == PendingRpcCommand::waitingClient) {
                cmd.partialData = Json::parse(text, nullptr, false);
                cmd.phase       = PendingRpcCommand::waitingServerPoll;
                return;
            }
            if (cmd.phase == PendingRpcCommand::waitingServerPoll) {
                if (text.empty()) {
                    nextRetryNs_ = h.nowGameNs() + 15'000'000ULL;
                    return;
                }
                const auto srv = Json::parse(text, nullptr, false);
                Json updated   = Json::array();
                Json reloaded  = Json::array();
                Json failed    = Json::array();
                Json notLoaded = Json::array();
                string engine  = "xupdate";

                auto mergeSide = [&](const Json& sideObj) {
                    if (!sideObj.is_object()) return;
                    if (sideObj.contains("engine") && sideObj["engine"].is_string()) {
                        engine = sideObj["engine"].get<string>();
                    }
                    for (const auto& item : sideObj.value("updated", Json::array())) {
                        const string modName = item.is_object() ? item.value("module", "") : (item.is_string() ? item.get<string>() : "");
                        if (modName.empty()) continue;
                        bool exists = false;
                        for (const auto& r : reloaded) {
                            if (r.is_string() && r.get<string>() == modName) {
                                exists = true;
                                break;
                            }
                        }
                        if (!exists) {
                            updated.push_back(item);
                            reloaded.push_back(modName);
                        }
                    }
                    for (const auto& f : sideObj.value("failed", Json::array())) {
                        failed.push_back(f);
                    }
                    for (const auto& nl : sideObj.value("not_loaded", Json::array())) {
                        notLoaded.push_back(nl);
                    }
                };
                mergeSide(cmd.partialData);
                mergeSide(srv);

                const Json reqMods = cmd.params.value("modules", Json::array());
                finishActiveCommand(makeOkReply(Json{
                    {"kind", "python"},
                    {"mode", (!reqMods.is_array() || reqMods.empty()) ? "changed" : "modules"},
                    {"ok", failed.empty()},
                    {"engine", engine},
                    {"updated", std::move(updated)},
                    {"reloaded", std::move(reloaded)},
                    {"failed", std::move(failed)},
                    {"not_loaded", std::move(notLoaded)},
                }));
                return;
            }
        } else if (cmd.method == "host.automation") {
            if (cmd.phase == PendingRpcCommand::waitingAutoTick && text.empty()) {
                return;
            }
            const auto parsed = Json::parse(text, nullptr, false);
            if (!parsed.is_object()) {
                finishActiveCommand(makeErrReply("internal_error", "Malformed automation response"));
                return;
            }
            if (parsed.value("pending", false)) {
                cmd.phase = PendingRpcCommand::waitingAutoTick;
                return;
            }
            if (parsed.value("ok", false)) {
                finishActiveCommand(makeOkReply(parsed.value("data", Json::object())));
            } else {
                const auto err = parsed.value("error", Json::object());
                finishActiveCommand(makeErrReply(
                    err.value("code", "internal_error"),
                    err.value("message", "Automation failed")
                ));
            }
        }
    }

    void handleRpcRejected(Host& h, int32_t code) {
        if (bootStage_ != BootStage::inWorld) {
            scheduleBootRetry(h, 800'000'000ULL);
            return;
        }
        if (activeCmd_) {
            finishActiveCommand(makeErrReply("game_world_not_ready", "Guest nativeJsCall rejected (" + std::to_string(code) + ")"));
        }
    }

    void acceptLoop() {
        while (!stopRequested_.load(std::memory_order_acquire)) {
            SOCKET client = accept(listenSock_, nullptr, nullptr);
            if (client == INVALID_SOCKET) {
                break;
            }
            {
                std::lock_guard lk(clientsMutex_);
                if (stopRequested_.load(std::memory_order_acquire)) {
                    closesocket(client);
                    break;
                }
                activeClients_.insert(client);
                ++activeClientThreads_;
            }
            std::thread([this, client] { handleClientSocket(client); }).detach();
        }
    }

    void handleClientSocket(SOCKET client) {
        BOOL noDelay = TRUE;
        setsockopt(client, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&noDelay), sizeof(noDelay));

        for (; !stopRequested_.load(std::memory_order_acquire);) {
            uint8_t hdr[4]{};
            if (!recvExact(client, hdr, 4)) break;
            const uint32_t len =
                (uint32_t(hdr[0]) << 24) | (uint32_t(hdr[1]) << 16) | (uint32_t(hdr[2]) << 8) | uint32_t(hdr[3]);
            if (len == 0 || len > kMaxControlFrame) break;
            string body(len, '\0');
            if (!recvExact(client, body.data(), len)) break;

            const auto req = Json::parse(body, nullptr, false);
            if (!req.is_object() || !req.value("method", Json()).is_string()) {
                (void)sendControlFrame(client, makeErrReply("protocol_error", "Malformed control request"));
                break;
            }
            if (req.value("token", "") != token_) {
                (void)sendControlFrame(client, makeErrReply("daemon_unavailable", "Control token rejected"));
                break;
            }
            const bool keepAlive = req.value("keep_alive", false);
            const string method  = req["method"].get<string>();
            const Json params    = req.value("params", Json::object());

            const Json resp = dispatchControlRequest(method, params);
            if (!sendControlFrame(client, resp)) break;
            if (!keepAlive) break;
        }
        shutdown(client, SD_BOTH);
        closesocket(client);
        {
            std::lock_guard lk(clientsMutex_);
            activeClients_.erase(client);
            if (activeClientThreads_ > 0) --activeClientThreads_;
        }
        clientsCv_.notify_all();
    }

    Json dispatchControlRequest(const string& method, const Json& params) {
        if (method == "host.status") {
            std::lock_guard  lock(stateMutex_);
            const AudioStats astats = host_.audioStats();
            auto*            win    = graphics_.nativeWindow();
            return makeOkReply(Json{
                {"pid", int(GetCurrentProcessId())},
                {"phase", phase_},
                {"boot_stage", bootStageName_},
                {"world_id", worldId_},
                {"world_name", worldNameSnap_.empty() ? worldId_ : worldNameSnap_},
                {"world_epoch", worldEpoch_},
                {"ticks", ticksSnap_},
                {"screen", screenSnap_},
                {"swaps", swapsSnap_},
                {"window_visible", windowVisibleSnap_},
                {"text_input", host_.isTextInputActive()},
                {"alt_touch_mode", win ? win->isAltTouchMode() : false},
                {"pointer_captured", win ? win->isPointerCaptured() : false},
                {"engine_version", engineVerSnap_},
                {"game_semver", gameSemVerSnap_},
                {"audio_streams", astats.streamsStarted},
                {"audio_callbacks", astats.callbacksInvoked},
                {"audio_nonzero_callbacks", astats.nonZeroCallbacks},
                {"audio_frames", astats.framesRendered},
                {"audio_wasapi_streams", astats.wasapiStreamsStarted},
                {"audio_peak", astats.peakAmplitude},
            });
        }

        if (method == "host.logs") {
            std::lock_guard lock(stateMutex_);
            uint64_t after = 0;
            if (params.contains("after") && params["after"].is_number_integer() && params["after"].get<int64_t>() > 0) {
                after = params["after"].get<uint64_t>();
            }
            const size_t limit = size_t(std::clamp<int64_t>(params.value("limit", 500), 1, 2000));
            if (params.contains("tail") && params["tail"].is_number_integer()) {
                const auto tail = uint64_t((std::max)(int64_t(0), params["tail"].get<int64_t>()));
                after           = lastLogSeq_ > tail ? lastLogSeq_ - tail : 0;
            }
            Json lines    = Json::array();
            uint64_t next = lastLogSeq_;
            for (const auto& item : logRing_) {
                if (item.seq <= after) continue;
                lines.push_back({
                    {"seq", item.seq},
                    {"t", item.timestampMs},
                    {"level", item.level},
                    {"session", 1},
                    {"text", item.text},
                });
                next = item.seq;
                if (lines.size() >= limit) break;
            }
            return makeOkReply(Json{
                {"lines", std::move(lines)},
                {"next", next},
                {"last_seq", lastLogSeq_},
                {"running", phase_ == "loading" || phase_ == "in_world"},
                {"connected", phase_ == "in_world"},
            });
        }

        if (method == "host.window") {
            const bool visible = params.value("visible", true);
            if (auto* win = graphics_.nativeWindow()) {
                win->setParked(!visible);
            }
            {
                std::lock_guard lock(stateMutex_);
                windowVisibleSnap_ = visible;
            }
            return makeOkReply(Json{{"window_visible", visible}});
        }

        if (method == "host.resize") {
            const int w = std::clamp<int>(params.value("width", 1280), 320, 3840);
            const int h = std::clamp<int>(params.value("height", 720), 240, 2160);
            if (auto* win = graphics_.nativeWindow(); win && win->isParked()) {
                win->resizeParked(w, h);
            }
            return makeOkReply(Json{{"width", w}, {"height", h}});
        }

        if (method == "host.stop") {
            stopRequested_.store(true, std::memory_order_release);
            return makeOkReply(Json{{"stopping", true}});
        }

        if (method == "host.input") {
            auto* win = graphics_.nativeWindow();
            if (!win) {
                return makeErrReply("game_not_running", "APK translator input window is not initialized");
            }
            const string op    = params.value("op", "");
            const int    surfW = (std::max)(1, graphics_.layout.width);
            const int    surfH = (std::max)(1, graphics_.layout.height);
            auto normToPx      = [&](double nx, double ny) -> std::pair<float, float> {
                const double cx = std::clamp(nx, 0.0, 1.0);
                const double cy = std::clamp(ny, 0.0, 1.0);
                return {
                    float(cx * double((std::max)(1, surfW - 1))),
                    float(cy * double((std::max)(1, surfH - 1))),
                };
            };

            if (op == "touch") {
                const string phase      = params.value("phase", "");
                int          actionCode = -1;
                if (phase == "down") actionCode = 0;
                else if (phase == "up") actionCode = 1;
                else if (phase == "move") actionCode = 2;
                else if (phase == "cancel") actionCode = 3;
                else return makeErrReply("invalid_argument", "Unknown touch phase: " + phase);

                const auto [px, py] = normToPx(params.value("x", 0.5), params.value("y", 0.5));
                win->input.push(Input{
                    Input::touch,
                    actionCode,
                    0,
                    actionCode == 0 || actionCode == 2,
                    false,
                    px,
                    py,
                    0.f,
                });
                return makeOkReply(Json{{"accepted", true}});
            }

            if (op == "text") {
                const string rawText = params.value("text", "");
                if (!rawText.empty()) {
                    const std::wstring wide = utf16(rawText);
                    for (wchar_t ch : wide) {
                        win->input.push(Input{Input::character, int(uint16_t(ch))});
                    }
                }
                return makeOkReply(Json{{"accepted", true}});
            }

            if (op == "key") {
                const string action = params.value("action", "press");
                if (action == "release_all") {
                    win->input.push(Input{Input::release});
                    return makeOkReply(Json{{"accepted", true}});
                }
                const auto mapped = resolveNamedKey(params.value("key", ""));
                if (mapped.androidCode <= 0) {
                    return makeOkReply(Json{{"accepted", false}, {"reason", "unmapped_key"}});
                }
                if ((mapped.androidCode == 57 || mapped.androidCode == 58) && !host_.isTextInputActive()) {
                    bool isInWorldNow = false;
                    {
                        std::lock_guard lock(stateMutex_);
                        isInWorldNow = (phase_ == "in_world");
                    }
                    if (isInWorldNow) {
                        if (action == "down" || action == "press") {
                            win->toggleAltTouchMode();
                        }
                        return makeOkReply(Json{{"accepted", true}, {"alt_touch_toggle", true}});
                    }
                }
                const bool     suppressChar = params.value("suppress_char", false);
                const unsigned explicitMeta = (params.value("shift", false) ? 0x41u : 0u)
                                            | (params.value("ctrl", false) ? 0x3000u : 0u);
                auto makeKeyEv = [&](bool down) {
                    Input kev{Input::key, mapped.androidCode, mapped.linuxScan, down};
                    kev.remoteKey    = true;
                    kev.suppressChar = suppressChar;
                    kev.explicitMeta = explicitMeta;
                    return kev;
                };
                if (action == "down") {
                    win->input.push(makeKeyEv(true));
                } else if (action == "up") {
                    win->input.push(makeKeyEv(false));
                } else if (action == "press") {
                    win->input.push(makeKeyEv(true));
                    win->input.push(makeKeyEv(false));
                } else {
                    return makeErrReply("invalid_argument", "Unknown key action: " + action);
                }
                return makeOkReply(Json{{"accepted", true}});
            }

            if (op == "mouse_move") {
                const bool relative = params.value("relative", false);
                if (relative) {
                    const float dx = float(params.value("dx", params.value("x", 0.0)));
                    const float dy = float(params.value("dy", params.value("y", 0.0)));
                    win->input.push(Input{Input::move, 0, 0, false, true, dx, dy, 0.f});
                } else {
                    const auto [px, py] = normToPx(params.value("x", 0.5), params.value("y", 0.5));
                    win->input.push(Input{Input::move, 0, 0, false, false, px, py, 0.f});
                }
                return makeOkReply(Json{{"accepted", true}});
            }

            if (op == "mouse_button") {
                const string btn     = params.value("button", "left");
                const int    btnMask = (btn == "right") ? 2 : (btn == "middle" ? 4 : 1);
                const bool   down    = params.value("down", true);
                const auto [px, py]  = normToPx(params.value("x", 0.5), params.value("y", 0.5));
                if (!params.value("relative", false)) {
                    win->input.push(Input{Input::move, 0, 0, false, false, px, py, 0.f});
                }
                win->input.push(Input{Input::button, btnMask, 0, down, false, px, py, 0.f});
                return makeOkReply(Json{{"accepted", true}});
            }

            if (op == "wheel") {
                const float delta   = float(params.value("delta", 0.0));
                const auto [px, py] = normToPx(params.value("x", 0.5), params.value("y", 0.5));
                win->input.push(Input{Input::wheel, 0, 0, false, false, px, py, delta});
                return makeOkReply(Json{{"accepted", true}});
            }

            if (op == "viewport_size") {
                const int w = std::clamp<int>(params.value("width", 1280), 480, 3840);
                const int h = std::clamp<int>(params.value("height", 720), 320, 2160);
                if (win->isParked()) {
                    win->resizeParked(w, h);
                }
                return makeOkReply(Json{{"accepted", true}});
            }

            return makeErrReply("invalid_argument", "Unknown host.input op: " + op);
        }

        if (method == "host.capture") {
            const int      maxHeight = std::clamp<int>(params.value("max_height", 1080), 180, 2160);
            const uint64_t afterSeq  = params.value("after_seq", uint64_t(0));
            const uint32_t timeoutMs = uint32_t(std::clamp<int>(params.value("timeout_ms", 650), 20, 3000));

            Graphics::RawGlFrame raw;
            bool                 captured = false;
            uint32_t             waited   = 0;
            while (!stopRequested_.load(std::memory_order_acquire)) {
                const uint32_t slice = (std::min)(uint32_t(150), timeoutMs - waited);
                if (graphics_.requestLiveFrame(raw, afterSeq, (std::max)(uint32_t(20), slice))) {
                    captured = true;
                    break;
                }
                waited += (std::max)(uint32_t(20), slice);
                if (waited >= timeoutMs) break;
            }
            if (!captured) {
                return makeErrReply("game_not_running", "No OpenGL ES frame rendered yet in APK translator");
            }
            Bytes jpeg;
            int   outW = 0, outH = 0;
            if (!encodeGlFrameJpeg(raw, maxHeight, jpeg, outW, outH) || jpeg.empty()) {
                return makeErrReply("internal_error", "Failed to encode APK translator OpenGL frame to JPEG");
            }
            return makeOkReply(Json{
                {"seq", raw.seq},
                {"width", outW},
                {"height", outH},
                {"full_width", raw.width},
                {"full_height", raw.height},
                {"text_input", host_.isTextInputActive()},
                {"jpeg_base64", base64Encode(jpeg.data(), jpeg.size())},
            });
        }

        if (method == "host.exec" || method == "host.reload" || method == "host.automation") {
            {
                std::lock_guard lock(stateMutex_);
                if (phase_ != "in_world") {
                    return makeErrReply("game_world_not_ready", "Game world is still loading in APK translator");
                }
            }
            const auto timeoutMs = std::clamp<int64_t>(params.value("timeout_ms", 30000), 1000, 120000);
            auto cmd             = std::make_shared<PendingRpcCommand>();
            cmd->method          = method;
            cmd->params          = params;
            auto fut             = cmd->promise.get_future();
            {
                std::lock_guard lock(cmdMutex_);
                cmd->id = ++nextCmdId_;
                cmdQueue_.push_back(cmd);
            }
            if (fut.wait_for(std::chrono::milliseconds(timeoutMs)) != std::future_status::ready) {
                return makeErrReply("timeout", "Timed out waiting for APK translator guest tick response");
            }
            return fut.get();
        }

        return makeErrReply("invalid_argument", "Unknown apk-host control method: " + method);
    }

    Host&        host_;
    Graphics&    graphics_;
    ServeOptions opts_;
    string       worldId_;
    string       token_;

    bool           wsaStarted_ = false;
    SOCKET         listenSock_ = INVALID_SOCKET;
    uint16_t       port_       = 0;
    std::thread    acceptThread_;
    std::atomic<bool> stopRequested_{false};

    std::mutex           stateMutex_;
    string               phase_         = "loading";
    string               bootStageName_ = "translating_engine";
    string               worldNameSnap_;
    int                  worldEpoch_        = 0;
    uint32_t             ticksSnap_         = 0;
    string               screenSnap_;
    unsigned             swapsSnap_         = 0;
    bool                 windowVisibleSnap_ = true;
    string               engineVerSnap_;
    string               gameSemVerSnap_;
    std::deque<LogLine>  logRing_;
    uint64_t             lastLogSeq_ = 0;

    BootStage bootStage_           = BootStage::bootstrapBridge;
    bool      reloadRefreshAddons_ = false;
    bool      topUiPollActive_     = false;
    int       leftWorldPollCount_  = 0;
    int       playWorldRetries_    = 0;
    unsigned  bootAttempts_        = 0;
    Clock::time_point bootStageWallStart_ = Clock::now();
    Addr      activeCallback_      = 0;
    uint64_t  nextRetryNs_         = 0;
    uint64_t  nextTopUiCheckNs_    = 0;

    std::mutex                                     cmdMutex_;
    uint64_t                                       nextCmdId_ = 0;
    std::deque<std::shared_ptr<PendingRpcCommand>> cmdQueue_;
    std::shared_ptr<PendingRpcCommand>             activeCmd_;

    std::mutex                  clientsMutex_;
    std::condition_variable     clientsCv_;
    std::unordered_set<SOCKET>  activeClients_;
    std::size_t                 activeClientThreads_ = 0;
};

} // namespace

int runServeSession(Host& host, Graphics& graphics, const ServeOptions& options) {
    ServeController controller(host, graphics, options);
    if (!controller.startControlServer()) {
        std::cerr << "blocked: cannot start local control server for APK translator\n";
        return 1;
    }
    host.setIgnoreActivityQuit(true);
    host.logSink = [&controller](string_view level, string_view text) {
        controller.pushLog(level, text);
    };
    host.serveTick = [&controller](Host& h) -> Addr {
        return controller.onGuestTick(h);
    };
    host.serveReply = [&controller](Host& h, Addr receiver, const Method& m, Addr va) -> bool {
        return controller.onGuestReply(h, receiver, m, va);
    };

    try {
        host.serve(graphics, [&controller](Host&) { return controller.shouldContinueStep(); });
        controller.shutdownServer();
        return 0;
    } catch (const WindowClosed&) {
        controller.shutdownServer();
        return 0;
    } catch (const std::exception& exc) {
        controller.pushLog("E", string("[ApkTranslator] Fatal: ") + exc.what());
        controller.shutdownServer();
        std::cerr << "blocked: " << exc.what() << "\n";
        return 1;
    }
}

} // namespace apk
