#include "mcdk_api.h"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <mmreg.h>
#include <objidl.h>
#include <propidl.h>
#include <tlhelp32.h>

#include <mcdevtool/style.h>
#include <mcdevtool/window_input.h>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

    struct CachedPidMapping {
        DWORD                                 gamePid     = 0;
        std::chrono::steady_clock::time_point lastChecked = {};
    };

    std::mutex                                    gPidCacheMutex;
    std::unordered_map<unsigned int, CachedPidMapping> gPidCache;

    bool isProcessStillAlive(DWORD pid) {
        if (pid == 0) {
            return false;
        }
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!h) {
            return false;
        }
        DWORD code = 0;
        const BOOL ok = GetExitCodeProcess(h, &code);
        CloseHandle(h);
        return ok && code == STILL_ACTIVE;
    }

    DWORD resolveTargetGamePid(unsigned int rootOrGamePid) {
        if (rootOrGamePid == 0) {
            return 0;
        }
        const auto now = std::chrono::steady_clock::now();
        {
            std::lock_guard<std::mutex> lock(gPidCacheMutex);
            auto it = gPidCache.find(rootOrGamePid);
            if (it != gPidCache.end() && it->second.gamePid != 0) {
                if ((now - it->second.lastChecked) < std::chrono::milliseconds(800)
                    || isProcessStillAlive(it->second.gamePid)) {
                    it->second.lastChecked = now;
                    return it->second.gamePid;
                }
                gPidCache.erase(it);
            }
        }

        // 先检查传入的 PID 本身是否已经拥有游戏窗口
        if (auto winInfo = MCDevTool::Input::inspect(static_cast<int>(rootOrGamePid)); winInfo.has_value()) {
            std::lock_guard<std::mutex> lock(gPidCacheMutex);
            gPidCache[rootOrGamePid] = {static_cast<DWORD>(rootOrGamePid), now};
            return static_cast<DWORD>(rootOrGamePid);
        }

        HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == INVALID_HANDLE_VALUE) {
            return 0;
        }
        struct Node {
            DWORD        pid;
            DWORD        parent;
            std::wstring exe;
        };
        std::vector<Node> procs;
        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (Process32FirstW(snapshot, &entry)) {
            do {
                procs.push_back({entry.th32ProcessID, entry.th32ParentProcessID, entry.szExeFile});
            } while (Process32NextW(snapshot, &entry));
        }
        CloseHandle(snapshot);

        DWORD foundPid = 0;
        std::vector<DWORD> frontier{static_cast<DWORD>(rootOrGamePid)};
        for (int depth = 0; depth < 3 && !frontier.empty() && foundPid == 0; ++depth) {
            std::vector<DWORD> next;
            for (DWORD parent : frontier) {
                for (const auto& n : procs) {
                    if (n.parent != parent || n.pid == parent) {
                        continue;
                    }
                    if (_wcsicmp(n.exe.c_str(), L"Minecraft.Windows.exe") == 0) {
                        foundPid = n.pid;
                        break;
                    }
                    next.push_back(n.pid);
                }
                if (foundPid != 0) {
                    break;
                }
            }
            frontier = std::move(next);
        }

        if (foundPid != 0) {
            std::lock_guard<std::mutex> lock(gPidCacheMutex);
            gPidCache[rootOrGamePid] = {foundPid, now};
        }
        return foundPid;
    }

    // 解析 JPEG SOF 标记提取真实编码宽高，零解码开销
    bool parseJpegDimensions(const uint8_t* data, std::size_t len, int& outW, int& outH) noexcept {
        if (!data || len < 11 || data[0] != 0xFF || data[1] != 0xD8) {
            return false;
        }
        std::size_t pos = 2;
        while (pos + 9 < len) {
            if (data[pos] != 0xFF) {
                ++pos;
                continue;
            }
            while (pos < len && data[pos] == 0xFF) {
                ++pos;
            }
            if (pos >= len) {
                break;
            }
            const uint8_t marker = data[pos++];
            if (marker == 0xD9 || marker == 0xDA) {
                break;
            }
            if (marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
                continue;
            }
            if (pos + 2 > len) {
                break;
            }
            const std::size_t segLen = (static_cast<std::size_t>(data[pos]) << 8) | data[pos + 1];
            if (segLen < 2 || pos + segLen > len) {
                break;
            }
            if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7)
                || (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
                if (segLen >= 7) {
                    outH = (static_cast<int>(data[pos + 3]) << 8) | data[pos + 4];
                    outW = (static_cast<int>(data[pos + 5]) << 8) | data[pos + 6];
                    return outW > 0 && outH > 0;
                }
            }
            pos += segLen;
        }
        return false;
    }

} // namespace

extern "C" {

MCDK_API_EXPORT int mcdk_api_pc_capture_jpeg(
    unsigned int   game_or_mcdk_pid,
    unsigned int   max_height,
    unsigned char* out_buf,
    size_t         buf_capacity,
    int*           out_dims
) MCDK_API_NOEXCEPT {
    try {
        if (!out_buf || buf_capacity == 0) {
            return -1;
        }
        const DWORD gamePid = resolveTargetGamePid(game_or_mcdk_pid);
        if (gamePid == 0) {
            return 0;
        }

        MCDevTool::Style::CaptureOptions opts;
        opts.maxHeight = std::clamp(max_height, 180u, 2160u);

        auto captured = MCDevTool::Style::captureMinecraftWindowJpeg(static_cast<int>(gamePid), opts);
        if (!captured.has_value() || captured->empty()) {
            return 0;
        }
        if (captured->size() > buf_capacity) {
            return -2;
        }

        std::memcpy(out_buf, captured->data(), captured->size());
        if (out_dims) {
            int frameW = 0;
            int frameH = 0;
            parseJpegDimensions(captured->data(), captured->size(), frameW, frameH);
            int fullW = frameW;
            int fullH = frameH;
            if (auto info = MCDevTool::Input::inspect(static_cast<int>(gamePid)); info.has_value()) {
                if (info->width > 0 && info->height > 0) {
                    fullW = info->width;
                    fullH = info->height;
                }
            }
            out_dims[0] = frameW;
            out_dims[1] = frameH;
            out_dims[2] = fullW;
            out_dims[3] = fullH;
        }
        return static_cast<int>(captured->size());
    } catch (...) {
        return -1;
    }
}

MCDK_API_EXPORT int mcdk_api_pc_post_input_json(
    unsigned int game_or_mcdk_pid,
    const char*  cmd_json_utf8
) MCDK_API_NOEXCEPT {
    try {
        if (!cmd_json_utf8 || *cmd_json_utf8 == '\0') {
            return 0;
        }
        const DWORD gamePid = resolveTargetGamePid(game_or_mcdk_pid);
        if (gamePid == 0) {
            return 0;
        }

        const auto cmd = nlohmann::json::parse(cmd_json_utf8, nullptr, false);
        if (!cmd.is_object()) {
            return 0;
        }
        const std::string op = cmd.value("op", "");

        MCDevTool::Input::Options opts;
        opts.delivery           = MCDevTool::Input::Delivery::Post;
        opts.focus              = MCDevTool::Input::FocusPolicy::Keep;
        opts.ime                = MCDevTool::Input::ImePolicy::Keep;
        opts.restoreCursor      = false;
        opts.restoreIfMinimized = false;
        opts.stepDelayMs        = 0;

        if (op == "touch") {
            const std::string phase = cmd.value("phase", "");
            if (phase == "cancel") {
                const auto res = MCDevTool::Input::releaseHeld(static_cast<int>(gamePid));
                return res.has_value() ? 1 : 0;
            }
            const double x = std::clamp(cmd.value("x", 0.5), 0.0, 1.0);
            const double y = std::clamp(cmd.value("y", 0.5), 0.0, 1.0);
            std::vector<MCDevTool::Input::Step> steps;
            if (phase == "down") {
                opts.leaveHeld = true;
                steps.push_back(MCDevTool::Input::ClickStep{
                    .at     = MCDevTool::Input::Point{x, y},
                    .button = MCDevTool::Input::MouseButton::Left,
                    .action = MCDevTool::Input::PressAction::Down,
                    .holdMs = 0,
                });
            } else if (phase == "move") {
                opts.leaveHeld = true;
                steps.push_back(MCDevTool::Input::MoveStep{
                    .at = MCDevTool::Input::Point{x, y},
                });
            } else if (phase == "up") {
                opts.leaveHeld = false;
                steps.push_back(MCDevTool::Input::ClickStep{
                    .at     = MCDevTool::Input::Point{x, y},
                    .button = MCDevTool::Input::MouseButton::Left,
                    .action = MCDevTool::Input::PressAction::Up,
                    .holdMs = 0,
                });
            } else {
                return 0;
            }
            const auto res = MCDevTool::Input::run(static_cast<int>(gamePid), steps, opts);
            return res.has_value() ? 1 : 0;
        }

        if (op == "text") {
            const std::string text = cmd.value("text", "");
            if (text.empty()) {
                return 1;
            }
            std::vector<MCDevTool::Input::Step> steps{
                MCDevTool::Input::TextStep{
                    .value = text,
                },
            };
            const auto res = MCDevTool::Input::run(static_cast<int>(gamePid), steps, opts);
            return res.has_value() ? 1 : 0;
        }

        if (op == "key") {
            const std::string keyName = cmd.value("key", "");
            const std::string action  = cmd.value("action", "press");
            if (action == "release_all") {
                const auto res = MCDevTool::Input::releaseHeld(static_cast<int>(gamePid));
                return res.has_value() ? 1 : 0;
            }
            const auto keyOpt = MCDevTool::Input::findKey(keyName);
            if (!keyOpt.has_value()) {
                return 0;
            }
            MCDevTool::Input::PressAction act = MCDevTool::Input::PressAction::Press;
            if (action == "down") {
                act            = MCDevTool::Input::PressAction::Down;
                opts.leaveHeld = true;
            } else if (action == "up") {
                act            = MCDevTool::Input::PressAction::Up;
                opts.leaveHeld = true;
            }
            const int holdMs = std::clamp(cmd.value("holdMs", 40), 0, 2000);
            std::vector<MCDevTool::Input::Step> steps{
                MCDevTool::Input::KeyStep{
                    .keys   = {*keyOpt},
                    .action = act,
                    .holdMs = holdMs,
                    .repeat = 1,
                },
            };
            const auto res = MCDevTool::Input::run(static_cast<int>(gamePid), steps, opts);
            return res.has_value() ? 1 : 0;
        }

        return 0;
    } catch (...) {
        return 0;
    }
}

} // extern "C"

namespace {

    // ============================================================================
    // Windows WASAPI 进程级精准环回音频采集（Win10 20348+ / Win11 Process Loopback + 旧版系统环回兜底）
    // 编码输出：自包含块式立体声 4-bit IMA-ADPCM（8 字节预测头 + N 帧 1 字节/立体声帧）
    // ============================================================================

    constexpr int kPcImaStepTable[89] = {
        7,     8,     9,     10,    11,    12,    13,    14,    16,    17,    19,    21,    23,    25,    28,
        31,    34,    37,    41,    45,    50,    55,    60,    66,    73,    80,    88,    97,    107,   118,
        130,   143,   157,   173,   190,   209,   230,   253,   279,   307,   337,   371,   408,   449,   494,
        544,   598,   658,   724,   796,   876,   963,   1060,  1166,  1282,  1411,  1552,  1707,  1878,  2066,
        2272,  2499,  2749,  3024,  3327,  3660,  4026,  4428,  4871,  5358,  5894,  6484,  7132,  7845,  8630,
        9493,  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
    };

    constexpr int kPcImaIndexTable[16] = {-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};

    struct PcImaChannelState {
        int predictor = 0;
        int stepIndex = 0;
    };

    uint8_t encodePcImaNibble(int sample, PcImaChannelState& st) {
        const int step = kPcImaStepTable[st.stepIndex];
        int       diff = sample - st.predictor;
        uint8_t   code = 0;
        if (diff < 0) {
            code = 8;
            diff = -diff;
        }
        int vpdiff = step >> 3;
        if (diff >= step) {
            code |= 4;
            diff -= step;
            vpdiff += step;
        }
        if (diff >= (step >> 1)) {
            code |= 2;
            diff -= (step >> 1);
            vpdiff += (step >> 1);
        }
        if (diff >= (step >> 2)) {
            code |= 1;
            vpdiff += (step >> 2);
        }
        if ((code & 8) != 0) {
            st.predictor -= vpdiff;
        } else {
            st.predictor += vpdiff;
        }
        st.predictor = std::clamp(st.predictor, -32768, 32767);
        st.stepIndex = std::clamp(st.stepIndex + kPcImaIndexTable[code], 0, 88);
        return static_cast<uint8_t>(code & 0x0Fu);
    }

    // 内联标准 Process Loopback 激活参数定义，免除不同 Windows 10 SDK 头文件版本差异
    struct CompatProcessLoopbackParams {
        DWORD TargetProcessId;
        int   ProcessLoopbackMode; // 0 = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
    };

    struct CompatAudioClientActivationParams {
        int                         ActivationType; // 1 = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
        CompatProcessLoopbackParams ProcessLoopbackParams;
    };

    using ActivateAudioInterfaceAsyncFn = HRESULT(STDAPICALLTYPE*)(
        LPCWSTR                                    deviceInterfacePath,
        REFIID                                     riid,
        PROPVARIANT*                               activationParams,
        IActivateAudioInterfaceCompletionHandler*  completionHandler,
        IActivateAudioInterfaceAsyncOperation**    activationOperation
    );

    class AgileLoopbackCompletionHandler final : public IActivateAudioInterfaceCompletionHandler {
    public:
        AgileLoopbackCompletionHandler() : event_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
        ~AgileLoopbackCompletionHandler() {
            if (client_ != nullptr) {
                client_->Release();
            }
            if (event_ != nullptr) {
                CloseHandle(event_);
            }
        }

        ULONG STDMETHODCALLTYPE AddRef() override {
            return static_cast<ULONG>(refCount_.fetch_add(1, std::memory_order_relaxed) + 1);
        }

        ULONG STDMETHODCALLTYPE Release() override {
            const ULONG next = static_cast<ULONG>(refCount_.fetch_sub(1, std::memory_order_acq_rel) - 1);
            if (next == 0) {
                delete this;
            }
            return next;
        }

        HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppvObject) override {
            if (ppvObject == nullptr) {
                return E_POINTER;
            }
            if (riid == __uuidof(IUnknown)
                || riid == __uuidof(IActivateAudioInterfaceCompletionHandler)
                || riid == __uuidof(IAgileObject)) {
                *ppvObject = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
                AddRef();
                return S_OK;
            }
            *ppvObject = nullptr;
            return E_NOINTERFACE;
        }

        HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
            if (operation != nullptr) {
                HRESULT   hrActivate = E_FAIL;
                IUnknown* unk        = nullptr;
                if (SUCCEEDED(operation->GetActivateResult(&hrActivate, &unk)) && SUCCEEDED(hrActivate) && unk != nullptr) {
                    unk->QueryInterface(__uuidof(IAudioClient), reinterpret_cast<void**>(&client_));
                }
                if (unk != nullptr) {
                    unk->Release();
                }
                activateHr_ = hrActivate;
            }
            if (event_ != nullptr) {
                SetEvent(event_);
            }
            return S_OK;
        }

        IAudioClient* waitAndDetachClient(DWORD timeoutMs) {
            if (event_ == nullptr || WaitForSingleObject(event_, timeoutMs) != WAIT_OBJECT_0) {
                return nullptr;
            }
            IAudioClient* out = client_;
            client_           = nullptr;
            return SUCCEEDED(activateHr_) ? out : nullptr;
        }

    private:
        std::atomic<long> refCount_{1};
        HANDLE            event_      = nullptr;
        HRESULT           activateHr_ = E_FAIL;
        IAudioClient*     client_     = nullptr;
    };

    bool isFloatWaveFormat(const WAVEFORMATEX* wfx) {
        if (wfx == nullptr) {
            return false;
        }
        if (wfx->wFormatTag == WAVE_FORMAT_IEEE_FLOAT) {
            return wfx->wBitsPerSample == 32;
        }
        if (wfx->wFormatTag == WAVE_FORMAT_EXTENSIBLE && wfx->cbSize >= 22) {
            const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(wfx);
            // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: 00000003-0000-0010-8000-00aa00389b71
            return ext->SubFormat.Data1 == WAVE_FORMAT_IEEE_FLOAT && wfx->wBitsPerSample == 32;
        }
        return false;
    }

    bool isPcm16WaveFormat(const WAVEFORMATEX* wfx) {
        if (wfx == nullptr) {
            return false;
        }
        if (wfx->wFormatTag == WAVE_FORMAT_PCM) {
            return wfx->wBitsPerSample == 16;
        }
        if (wfx->wFormatTag == WAVE_FORMAT_EXTENSIBLE && wfx->cbSize >= 22) {
            const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(wfx);
            return ext->SubFormat.Data1 == WAVE_FORMAT_PCM && wfx->wBitsPerSample == 16;
        }
        return false;
    }

    IAudioClient* tryOpenProcessLoopbackClient(DWORD targetPid, WAVEFORMATEX& outFormat) {
        HMODULE hMmdev = GetModuleHandleW(L"mmdevapi.dll");
        if (hMmdev == nullptr) {
            hMmdev = LoadLibraryW(L"mmdevapi.dll");
        }
        if (hMmdev == nullptr) {
            return nullptr;
        }
        auto pfnActivate = reinterpret_cast<ActivateAudioInterfaceAsyncFn>(
            GetProcAddress(hMmdev, "ActivateAudioInterfaceAsync")
        );
        if (pfnActivate == nullptr) {
            return nullptr;
        }

        CompatAudioClientActivationParams params{};
        params.ActivationType                            = 1; // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
        params.ProcessLoopbackParams.TargetProcessId     = targetPid;
        params.ProcessLoopbackParams.ProcessLoopbackMode = 0; // INCLUDE_TARGET_PROCESS_TREE

        PROPVARIANT prop{};
        PropVariantInit(&prop);
        prop.vt                    = VT_BLOB;
        prop.blob.cbSize           = sizeof(params);
        prop.blob.pBlobData        = reinterpret_cast<BYTE*>(&params);

        auto* handler                                 = new AgileLoopbackCompletionHandler();
        IActivateAudioInterfaceAsyncOperation* op     = nullptr;
        const HRESULT hr = pfnActivate(L"VAD\\Process_Loopback", __uuidof(IAudioClient), &prop, handler, &op);
        if (op != nullptr) {
            op->Release();
        }
        if (FAILED(hr)) {
            handler->Release();
            return nullptr;
        }

        IAudioClient* client = handler->waitAndDetachClient(1200);
        handler->Release();
        if (client == nullptr) {
            return nullptr;
        }

        WAVEFORMATEX wfx{};
        wfx.wFormatTag      = WAVE_FORMAT_IEEE_FLOAT;
        wfx.nChannels       = 2;
        wfx.nSamplesPerSec  = 48000;
        wfx.wBitsPerSample  = 32;
        wfx.nBlockAlign     = static_cast<WORD>(wfx.nChannels * (wfx.wBitsPerSample / 8));
        wfx.nAvgBytesPerSec = wfx.nSamplesPerSec * wfx.nBlockAlign;
        wfx.cbSize          = 0;

        const HRESULT initHr = client->Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            400000, // 40ms
            0,
            &wfx,
            nullptr
        );
        if (FAILED(initHr)) {
            client->Release();
            return nullptr;
        }
        outFormat = wfx;
        return client;
    }

    IAudioClient* tryOpenSystemEndpointLoopbackClient(WAVEFORMATEX& outFormat) {
        IMMDeviceEnumerator* enumerator = nullptr;
        HRESULT hr = CoCreateInstance(
            __uuidof(MMDeviceEnumerator),
            nullptr,
            CLSCTX_ALL,
            __uuidof(IMMDeviceEnumerator),
            reinterpret_cast<void**>(&enumerator)
        );
        if (FAILED(hr) || enumerator == nullptr) {
            return nullptr;
        }
        IMMDevice* endpoint = nullptr;
        hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &endpoint);
        enumerator->Release();
        if (FAILED(hr) || endpoint == nullptr) {
            return nullptr;
        }
        IAudioClient* client = nullptr;
        hr = endpoint->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client));
        endpoint->Release();
        if (FAILED(hr) || client == nullptr) {
            return nullptr;
        }

        WAVEFORMATEX* mixFmt = nullptr;
        hr = client->GetMixFormat(&mixFmt);
        if (FAILED(hr) || mixFmt == nullptr || (!isFloatWaveFormat(mixFmt) && !isPcm16WaveFormat(mixFmt))) {
            if (mixFmt != nullptr) CoTaskMemFree(mixFmt);
            client->Release();
            return nullptr;
        }

        hr = client->Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            400000,
            0,
            mixFmt,
            nullptr
        );
        outFormat = *mixFmt;
        if (isFloatWaveFormat(mixFmt)) {
            outFormat.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
            outFormat.cbSize     = 0;
        } else if (isPcm16WaveFormat(mixFmt)) {
            outFormat.wFormatTag = WAVE_FORMAT_PCM;
            outFormat.cbSize     = 0;
        }
        CoTaskMemFree(mixFmt);
        if (FAILED(hr)) {
            client->Release();
            return nullptr;
        }
        return client;
    }

    struct EncodedPcAudioPacket {
        std::vector<uint8_t> data;
        int                  sampleRate   = 48000;
        int                  channels     = 2;
        int                  sampleFrames = 0;
    };

    class PcAudioLoopbackSession {
    public:
        explicit PcAudioLoopbackSession(DWORD gamePid)
            : gamePid_(gamePid),
              lastPollTickMs_(GetTickCount64()) {
            stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
            worker_    = std::thread([this] { captureThreadMain(); });
        }

        ~PcAudioLoopbackSession() {
            stop();
        }

        void stop() {
            stopping_.store(true, std::memory_order_release);
            if (stopEvent_ != nullptr) {
                SetEvent(stopEvent_);
            }
            if (worker_.joinable()) {
                if (worker_.get_id() == std::this_thread::get_id()) {
                    worker_.detach();
                } else {
                    worker_.join();
                }
            }
            if (stopEvent_ != nullptr) {
                CloseHandle(stopEvent_);
                stopEvent_ = nullptr;
            }
        }

        bool isFinished() const noexcept {
            return finished_.load(std::memory_order_acquire);
        }

        int pollPacket(unsigned char* outBuf, std::size_t bufCap, int* outMeta) {
            lastPollTickMs_.store(GetTickCount64(), std::memory_order_relaxed);
            std::lock_guard<std::mutex> lock(queueMutex_);
            if (packets_.empty()) {
                return 0;
            }
            const auto& front = packets_.front();
            if (front.data.size() > bufCap) {
                return -2;
            }
            std::memcpy(outBuf, front.data.data(), front.data.size());
            if (outMeta != nullptr) {
                outMeta[0] = front.sampleRate;
                outMeta[1] = front.channels;
                outMeta[2] = front.sampleFrames;
            }
            const int len = static_cast<int>(front.data.size());
            packets_.pop_front();
            return len;
        }

    private:
        static int16_t clampFloatToPcm16(float v) {
            const float c = std::clamp(v, -1.0f, 1.0f);
            return static_cast<int16_t>(std::lrintf(c * 32767.0f));
        }

        void flushChunkToQueue(const std::vector<int16_t>& stereoPcm, int sampleRate) {
            const std::size_t frames = stereoPcm.size() / 2;
            if (frames == 0) {
                return;
            }
            bool allSilent = true;
            for (const int16_t s : stereoPcm) {
                if (s != 0) {
                    allSilent = false;
                    break;
                }
            }
            if (allSilent) {
                if (trailingSilenceCount_ >= 2) {
                    imaLeft_  = {};
                    imaRight_ = {};
                    return;
                }
                ++trailingSilenceCount_;
            } else {
                trailingSilenceCount_ = 0;
            }

            EncodedPcAudioPacket pkt;
            pkt.sampleRate   = sampleRate;
            pkt.channels     = 2;
            pkt.sampleFrames = static_cast<int>(frames);
            pkt.data.resize(8 + frames);

            pkt.data[0] = static_cast<uint8_t>(imaLeft_.predictor & 0xFF);
            pkt.data[1] = static_cast<uint8_t>((imaLeft_.predictor >> 8) & 0xFF);
            pkt.data[2] = static_cast<uint8_t>(imaLeft_.stepIndex & 0xFF);
            pkt.data[3] = 0;
            pkt.data[4] = static_cast<uint8_t>(imaRight_.predictor & 0xFF);
            pkt.data[5] = static_cast<uint8_t>((imaRight_.predictor >> 8) & 0xFF);
            pkt.data[6] = static_cast<uint8_t>(imaRight_.stepIndex & 0xFF);
            pkt.data[7] = 0;

            for (std::size_t i = 0; i < frames; ++i) {
                const uint8_t codeL = encodePcImaNibble(stereoPcm[i * 2], imaLeft_);
                const uint8_t codeR = encodePcImaNibble(stereoPcm[i * 2 + 1], imaRight_);
                pkt.data[8 + i]     = static_cast<uint8_t>(codeL | (codeR << 4));
            }

            std::lock_guard<std::mutex> lock(queueMutex_);
            while (packets_.size() >= 14) {
                packets_.pop_front();
            }
            packets_.push_back(std::move(pkt));
        }

        void captureThreadMain() {
            const HRESULT coHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);

            HANDLE readyEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            while (!stopping_.load(std::memory_order_acquire) && readyEvent != nullptr) {
                const ULONGLONG loopNowMs = GetTickCount64();
                if (loopNowMs - lastPollTickMs_.load(std::memory_order_relaxed) > 2500
                    || !isProcessStillAlive(gamePid_)) {
                    break;
                }

                WAVEFORMATEX  wfx{};
                IAudioClient* client = tryOpenProcessLoopbackClient(gamePid_, wfx);
                if (client == nullptr) {
                    client = tryOpenSystemEndpointLoopbackClient(wfx);
                }

                IAudioCaptureClient* captureClient = nullptr;
                bool                 needReconnect = false;
                bool                 shouldExit    = false;

                if (client != nullptr
                    && SUCCEEDED(client->SetEventHandle(readyEvent))
                    && SUCCEEDED(client->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&captureClient)))
                    && SUCCEEDED(client->Start())) {
                    const int  srcRate     = wfx.nSamplesPerSec > 0 ? static_cast<int>(wfx.nSamplesPerSec) : 48000;
                    const int  srcChannels = wfx.nChannels > 0 ? static_cast<int>(wfx.nChannels) : 2;
                    const bool srcIsFloat  = (wfx.wFormatTag == WAVE_FORMAT_IEEE_FLOAT);

                    int outRate  = srcRate;
                    int decimate = 1;
                    while (outRate > 48000 && (outRate % 2) == 0) {
                        outRate /= 2;
                        decimate *= 2;
                    }
                    if (outRate > 65535) {
                        outRate = 48000;
                    }

                    const std::size_t targetChunkFrames = outRate <= 24000 ? 480 : 960; // ~20ms
                    std::vector<int16_t> accumStereo;
                    accumStereo.reserve(targetChunkFrames * 2);
                    int decimatePhase = 0;

                    HANDLE    waits[2]         = {stopEvent_, readyEvent};
                    ULONGLONG lastAliveCheckMs = GetTickCount64();

                    while (!stopping_.load(std::memory_order_acquire)) {
                        const DWORD waitRes = WaitForMultipleObjects(2, waits, FALSE, 40);
                        if (waitRes == WAIT_OBJECT_0 || stopping_.load(std::memory_order_acquire)) {
                            shouldExit = true;
                            break;
                        }

                        const ULONGLONG nowMs = GetTickCount64();
                        if (nowMs - lastPollTickMs_.load(std::memory_order_relaxed) > 2500) {
                            // 超过 2.5 秒无任何流消费者拉取音频，自动休眠退出释放 WASAPI 句柄
                            shouldExit = true;
                            break;
                        }
                        if (nowMs - lastAliveCheckMs >= 1000) {
                            lastAliveCheckMs = nowMs;
                            if (!isProcessStillAlive(gamePid_)) {
                                shouldExit = true;
                                break;
                            }
                        }

                        for (;;) {
                            UINT32        packetFrames = 0;
                            const HRESULT nextHr       = captureClient->GetNextPacketSize(&packetFrames);
                            if (FAILED(nextHr)) {
                                // 拔插耳机或切换默认输出设备触发 AUDCLNT_E_DEVICE_INVALIDATED 等错误，跳出重建会话
                                needReconnect = true;
                                break;
                            }
                            if (packetFrames == 0) {
                                break;
                            }

                            BYTE*         data      = nullptr;
                            UINT32        numFrames = 0;
                            DWORD         flags     = 0;
                            const HRESULT bufHr     = captureClient->GetBuffer(&data, &numFrames, &flags, nullptr, nullptr);
                            if (bufHr == AUDCLNT_S_BUFFER_EMPTY) {
                                break;
                            }
                            if (FAILED(bufHr)) {
                                needReconnect = true;
                                break;
                            }
                            const bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || data == nullptr;
                            for (UINT32 f = 0; f < numFrames; ++f) {
                                const int curPhase = decimatePhase;
                                decimatePhase      = (decimatePhase + 1) % decimate;
                                if (curPhase != 0) {
                                    continue;
                                }
                                int16_t left  = 0;
                                int16_t right = 0;
                                if (!silent) {
                                    if (srcIsFloat) {
                                        const auto* fp = reinterpret_cast<const float*>(data) + static_cast<std::size_t>(f) * srcChannels;
                                        left           = clampFloatToPcm16(fp[0]);
                                        right          = srcChannels >= 2 ? clampFloatToPcm16(fp[1]) : left;
                                    } else {
                                        const auto* sp = reinterpret_cast<const int16_t*>(data) + static_cast<std::size_t>(f) * srcChannels;
                                        left           = sp[0];
                                        right          = srcChannels >= 2 ? sp[1] : left;
                                    }
                                }
                                accumStereo.push_back(left);
                                accumStereo.push_back(right);
                                if (accumStereo.size() >= targetChunkFrames * 2) {
                                    flushChunkToQueue(accumStereo, outRate);
                                    accumStereo.clear();
                                }
                            }
                            const HRESULT relHr = captureClient->ReleaseBuffer(numFrames);
                            if (FAILED(relHr)) {
                                needReconnect = true;
                                break;
                            }
                        }

                        if (needReconnect) {
                            break;
                        }
                    }

                    client->Stop();
                } else {
                    needReconnect = true;
                }

                if (captureClient != nullptr) {
                    captureClient->Release();
                }
                if (client != nullptr) {
                    client->Release();
                }
                if (shouldExit || stopping_.load(std::memory_order_acquire)) {
                    break;
                }
                if (needReconnect) {
                    // 设备切换或暂不可用时短暂退避再重建 WASAPI 环回会话
                    if (WaitForSingleObject(stopEvent_, 200) == WAIT_OBJECT_0) {
                        break;
                    }
                }
            }

            if (readyEvent != nullptr) {
                CloseHandle(readyEvent);
            }
            if (SUCCEEDED(coHr)) {
                CoUninitialize();
            }
            finished_.store(true, std::memory_order_release);
        }

        DWORD                             gamePid_              = 0;
        HANDLE                            stopEvent_            = nullptr;
        std::atomic<bool>                 stopping_{false};
        std::atomic<bool>                 finished_{false};
        std::atomic<ULONGLONG>            lastPollTickMs_{0};
        std::thread                       worker_;
        std::mutex                        queueMutex_;
        std::deque<EncodedPcAudioPacket>  packets_;
        PcImaChannelState                 imaLeft_{};
        PcImaChannelState                 imaRight_{};
        int                               trailingSilenceCount_ = 0;
    };

    std::mutex                                                      gPcAudioMutex;
    std::unordered_map<DWORD, std::unique_ptr<PcAudioLoopbackSession>> gPcAudioSessions;

} // namespace

extern "C" {

MCDK_API_EXPORT int mcdk_api_pc_capture_audio_adpcm(
    unsigned int   game_or_mcdk_pid,
    unsigned char* out_buf,
    size_t         buf_capacity,
    int*           out_meta
) MCDK_API_NOEXCEPT {
    if (out_buf == nullptr || buf_capacity < 16) {
        return -1;
    }
    try {
        const DWORD gamePid = resolveTargetGamePid(game_or_mcdk_pid);
        if (gamePid == 0) {
            return 0;
        }
        std::lock_guard<std::mutex> lock(gPcAudioMutex);
        for (auto it = gPcAudioSessions.begin(); it != gPcAudioSessions.end();) {
            if (!it->second || it->second->isFinished()) {
                it = gPcAudioSessions.erase(it);
            } else {
                ++it;
            }
        }
        auto& session = gPcAudioSessions[gamePid];
        if (!session) {
            session = std::make_unique<PcAudioLoopbackSession>(gamePid);
        }
        return session->pollPacket(out_buf, buf_capacity, out_meta);
    } catch (...) {
        return -1;
    }
}

MCDK_API_EXPORT void mcdk_api_pc_audio_shutdown(void) MCDK_API_NOEXCEPT {
    try {
        std::unordered_map<DWORD, std::unique_ptr<PcAudioLoopbackSession>> toStop;
        {
            std::lock_guard<std::mutex> lock(gPcAudioMutex);
            toStop.swap(gPcAudioSessions);
        }
        toStop.clear();
    } catch (...) {
    }
}

} // extern "C"

#else

extern "C" {

MCDK_API_EXPORT int mcdk_api_pc_capture_jpeg(
    unsigned int,
    unsigned int,
    unsigned char*,
    size_t,
    int*
) MCDK_API_NOEXCEPT {
    return -1;
}

MCDK_API_EXPORT int mcdk_api_pc_post_input_json(unsigned int, const char*) MCDK_API_NOEXCEPT {
    return 0;
}

MCDK_API_EXPORT int mcdk_api_pc_capture_audio_adpcm(
    unsigned int,
    unsigned char*,
    size_t,
    int*
) MCDK_API_NOEXCEPT {
    return -1;
}

MCDK_API_EXPORT void mcdk_api_pc_audio_shutdown(void) MCDK_API_NOEXCEPT {}

} // extern "C"

#endif
