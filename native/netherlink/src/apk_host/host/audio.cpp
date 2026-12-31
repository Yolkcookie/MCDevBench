#include "audio.hpp"
#include "audio_resampler.hpp"
#include "runtime.hpp"

#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <mmreg.h>
#include <objbase.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000U
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000U
#endif

namespace apk {
namespace {

constexpr int32_t kAAudioOk                   = 0;
constexpr int32_t kAAudioErrorIllegalArgument = -898;
constexpr int32_t kAAudioErrorInvalidState    = -895;
constexpr int32_t kAAudioErrorInvalidHandle   = -892;
constexpr int32_t kAAudioErrorNoMemory        = -887;
constexpr int32_t kAAudioErrorNull            = -886;

constexpr int32_t kAAudioDirectionOutput = 0;
constexpr int32_t kAAudioDirectionInput  = 1;

constexpr int32_t kAAudioFormatPcmI16   = 1;
constexpr int32_t kAAudioFormatPcmFloat = 2;

constexpr int32_t kAAudioSharingModeShared = 1;

constexpr int32_t kAAudioStateOpen     = 2;
constexpr int32_t kAAudioStateStarted  = 4;
constexpr int32_t kAAudioStatePaused   = 6;
constexpr int32_t kAAudioStateFlushed  = 8;
constexpr int32_t kAAudioStateStopping = 9;
constexpr int32_t kAAudioStateStopped  = 10;
constexpr int32_t kAAudioStateClosing  = 11;
constexpr int32_t kAAudioStateClosed   = 12;

constexpr int32_t kAAudioCallbackContinue = 0;
constexpr int32_t kAAudioCallbackStop     = 1;

constexpr int32_t kDefaultSampleRate    = 48000;
constexpr int32_t kDefaultChannels      = 2;
constexpr int32_t kDefaultBurstFrames   = 480;
constexpr int32_t kDefaultCapacity      = 1920;
constexpr int32_t kDefaultDeviceId      = 1;
constexpr size_t  kGuestPcmScratchBytes = 64U * 1024U;

constexpr Addr kBuilderHandleBase = 0xA0F10000ULL;
constexpr Addr kStreamHandleBase  = 0xA0F20000ULL;

uint32_t bytesPerSample(int32_t fmt) noexcept {
    return (fmt == kAAudioFormatPcmI16) ? 2U : 4U;
}

int32_t resolveSampleRate(int32_t rate) noexcept {
    return (rate >= 8000 && rate <= 192000) ? rate : kDefaultSampleRate;
}

int32_t resolveChannels(int32_t ch) noexcept {
    return (ch >= 1 && ch <= 8) ? ch : kDefaultChannels;
}

int32_t resolveFormat(int32_t fmt) noexcept {
    return (fmt == kAAudioFormatPcmI16) ? kAAudioFormatPcmI16 : kAAudioFormatPcmFloat;
}

struct PcmEnergy {
    bool  hasNonZero = false;
    float peakAbs    = 0.0f;
};

PcmEnergy measureEnergy(const uint8_t* data, uint32_t frames, int32_t channels, int32_t fmt) noexcept {
    PcmEnergy out{};
    if (!data || frames == 0 || channels <= 0) return out;
    const size_t count = size_t(frames) * size_t(channels);
    if (fmt == kAAudioFormatPcmI16) {
        int32_t maxAbs = 0;
        for (size_t i = 0; i < count; ++i) {
            int16_t s = 0;
            std::memcpy(&s, data + i * 2U, 2U);
            const int32_t a = (s == -32768) ? 32768 : (s < 0 ? -s : s);
            if (a > maxAbs) maxAbs = a;
        }
        out.hasNonZero = (maxAbs > 0);
        out.peakAbs    = float(maxAbs) / 32768.0f;
        return out;
    }
    float peak = 0.0f;
    for (size_t i = 0; i < count; ++i) {
        float s = 0.0f;
        std::memcpy(&s, data + i * 4U, 4U);
        if (std::isfinite(s)) {
            const float a = std::fabs(s);
            if (a > peak) peak = a;
        }
    }
    out.hasNonZero = (peak > 1e-6f);
    out.peakAbs    = peak;
    return out;
}

void updateAtomicPeak(std::atomic<uint32_t>& dst, float peak) noexcept {
    const auto milli = uint32_t(std::clamp(peak * 1000.0f, 0.0f, 100000.0f));
    uint32_t   cur   = dst.load(std::memory_order_relaxed);
    while (milli > cur && !dst.compare_exchange_weak(cur, milli, std::memory_order_relaxed)) {}
}

using audio_detail::AdaptiveResampler;
using audio_detail::HostSampleKind;
using audio_detail::hostSampleBytes;

HostSampleKind parseWaveFormatKind(const WAVEFORMATEX* wfx) noexcept {
    if (!wfx || wfx->nChannels < 1 || wfx->nChannels > 16 || wfx->nSamplesPerSec < 8000
        || wfx->nSamplesPerSec > 384000) {
        return HostSampleKind::Unsupported;
    }
    WORD tag = wfx->wFormatTag;
    if (tag == WAVE_FORMAT_EXTENSIBLE) {
        if (wfx->cbSize < (sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX))) return HostSampleKind::Unsupported;
        const auto*           ext       = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(wfx);
        static constexpr GUID kGuidPcm  = {0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};
        static constexpr GUID kGuidFlt  = {0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};
        if (std::memcmp(&ext->SubFormat, &kGuidFlt, sizeof(GUID)) == 0) tag = WAVE_FORMAT_IEEE_FLOAT;
        else if (std::memcmp(&ext->SubFormat, &kGuidPcm, sizeof(GUID)) == 0) tag = WAVE_FORMAT_PCM;
        else return HostSampleKind::Unsupported;
    }
    if (tag == WAVE_FORMAT_IEEE_FLOAT && wfx->wBitsPerSample == 32 && wfx->nBlockAlign == wfx->nChannels * 4U)
        return HostSampleKind::Float32;
    if (tag == WAVE_FORMAT_PCM) {
        if (wfx->wBitsPerSample == 16 && wfx->nBlockAlign == wfx->nChannels * 2U) return HostSampleKind::Pcm16;
        if (wfx->wBitsPerSample == 24 && wfx->nBlockAlign == wfx->nChannels * 3U) return HostSampleKind::Pcm24;
        if (wfx->wBitsPerSample == 32 && wfx->nBlockAlign == wfx->nChannels * 4U) return HostSampleKind::Pcm32;
    }
    return HostSampleKind::Unsupported;
}

class ScopedComMta {
public:
    ScopedComMta() noexcept {
        const HRESULT hr = ::CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        owned_           = (hr == S_OK || hr == S_FALSE);
        usable_          = owned_ || (hr == RPC_E_CHANGED_MODE);
    }
    ~ScopedComMta() noexcept {
        if (owned_) ::CoUninitialize();
    }
    bool usable() const noexcept { return usable_; }

private:
    bool owned_  = false;
    bool usable_ = false;
};

class ScopedMmcssAudio {
public:
    ScopedMmcssAudio() noexcept {
        avrt_ = ::LoadLibraryExW(L"avrt.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (avrt_) {
            using SetFn    = HANDLE(WINAPI*)(LPCWSTR, LPDWORD);
            using RevertFn = BOOL(WINAPI*)(HANDLE);
            auto setFn     = reinterpret_cast<SetFn>(::GetProcAddress(avrt_, "AvSetMmThreadCharacteristicsW"));
            revertFn_      = reinterpret_cast<RevertFn>(::GetProcAddress(avrt_, "AvRevertMmThreadCharacteristics"));
            if (setFn && revertFn_) {
                DWORD idx = 0;
                task_     = setFn(L"Pro Audio", &idx);
            }
        }
        if (!task_) {
            prevPrio_ = ::GetThreadPriority(::GetCurrentThread());
            boosted_  = (::SetThreadPriority(::GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL) != FALSE);
        }
    }
    ~ScopedMmcssAudio() noexcept {
        if (task_ && revertFn_) (void)revertFn_(task_);
        if (boosted_) (void)::SetThreadPriority(::GetCurrentThread(), prevPrio_);
        if (avrt_) ::FreeLibrary(avrt_);
    }

private:
    using RevertFnType      = BOOL(WINAPI*)(HANDLE);
    HMODULE      avrt_      = nullptr;
    RevertFnType revertFn_  = nullptr;
    HANDLE       task_      = nullptr;
    int          prevPrio_  = THREAD_PRIORITY_NORMAL;
    bool         boosted_   = false;
};

enum class SinkResult : uint8_t {
    StopSignaled = 0,
    BufferReady  = 1,
    Timeout      = 2,
    DeviceLost   = 3,
    Error        = 4,
};

// 四级渐进协商 Windows WASAPI 共享输出器（事件/轮询 x 系统转换/原生 MixFormat 软件重采样 + 默认端点热跟随）
class WasapiSink {
public:
    WasapiSink() = default;
    ~WasapiSink() noexcept { close(); }

    static bool hasAvailableEndpoint() noexcept {
        IMMDeviceEnumerator* en = nullptr;
        HRESULT hr = ::CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&en));
        if (FAILED(hr) || !en) return false;
        IMMDevice* dev = nullptr;
        hr             = en->GetDefaultAudioEndpoint(eRender, eConsole, &dev);
        if (FAILED(hr) || !dev) hr = en->GetDefaultAudioEndpoint(eRender, eMultimedia, &dev);
        const bool ok = SUCCEEDED(hr) && dev != nullptr;
        if (dev) dev->Release();
        en->Release();
        return ok;
    }

    bool open(int32_t rate, int32_t channels, int32_t fmt) {
        close();
        rate_     = resolveSampleRate(rate);
        channels_ = resolveChannels(channels);
        format_   = resolveFormat(fmt);

        HRESULT hr = ::CoCreateInstance(
            __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enumerator_)
        );
        if (FAILED(hr) || !enumerator_) {
            close();
            return false;
        }
        role_ = eConsole;
        hr    = enumerator_->GetDefaultAudioEndpoint(eRender, eConsole, &device_);
        if (FAILED(hr) || !device_) {
            role_ = eMultimedia;
            hr    = enumerator_->GetDefaultAudioEndpoint(eRender, eMultimedia, &device_);
        }
        if (FAILED(hr) || !device_) {
            close();
            return false;
        }
        deviceId_ = queryDeviceId(device_);

        WAVEFORMATEXTENSIBLE req{};
        buildWaveFormat(req);
        if (!tryInit(&req.Format, true, true, false) && !tryInit(&req.Format, false, true, false)
            && !tryInitMixFormat(true) && !tryInitMixFormat(false)) {
            close();
            return false;
        }
        if (FAILED(client_->GetBufferSize(&bufferFrames_)) || bufferFrames_ == 0) {
            close();
            return false;
        }
        if (FAILED(client_->GetService(__uuidof(IAudioRenderClient), reinterpret_cast<void**>(&render_))) || !render_) {
            close();
            return false;
        }
        BYTE* prime = nullptr;
        if (SUCCEEDED(render_->GetBuffer(bufferFrames_, &prime)) && prime) {
            (void)render_->ReleaseBuffer(bufferFrames_, AUDCLNT_BUFFERFLAGS_SILENT);
        }
        if (FAILED(client_->Start())) {
            close();
            return false;
        }
        lastEndpointCheck_ = std::chrono::steady_clock::now();
        started_           = true;
        return true;
    }

    void close() noexcept {
        if (started_ && client_) (void)client_->Stop();
        started_         = false;
        eventDriven_     = false;
        softwareConvert_ = false;
        if (render_) {
            render_->Release();
            render_ = nullptr;
        }
        if (client_) {
            client_->Release();
            client_ = nullptr;
        }
        if (device_) {
            device_->Release();
            device_ = nullptr;
        }
        if (enumerator_) {
            enumerator_->Release();
            enumerator_ = nullptr;
        }
        if (event_) {
            ::CloseHandle(event_);
            event_ = nullptr;
        }
        deviceId_.clear();
        bufferFrames_ = 0;
    }

    bool isOpen() const noexcept { return started_ && client_ && render_; }
    void switchToPolling() noexcept { eventDriven_ = false; }

    SinkResult wait(HANDLE stopEvent, uint32_t timeoutMs) noexcept {
        if (!isOpen()) return SinkResult::Error;
        if (!eventDriven_ || !event_) {
            const DWORD pollMs = std::min<DWORD>(timeoutMs, pollMs_);
            if (stopEvent) {
                if (::WaitForSingleObject(stopEvent, pollMs) == WAIT_OBJECT_0) return SinkResult::StopSignaled;
            } else {
                ::Sleep(pollMs);
            }
            return SinkResult::BufferReady;
        }
        HANDLE      handles[2] = {stopEvent, event_};
        const DWORD wr         = stopEvent ? ::WaitForMultipleObjects(2, handles, FALSE, timeoutMs)
                                           : ::WaitForSingleObject(event_, timeoutMs);
        if (stopEvent && wr == WAIT_OBJECT_0) return SinkResult::StopSignaled;
        if (wr == (stopEvent ? (WAIT_OBJECT_0 + 1) : WAIT_OBJECT_0)) return SinkResult::BufferReady;
        if (wr == WAIT_TIMEOUT) return SinkResult::Timeout;
        return SinkResult::Error;
    }

    template <typename FillFn>
    SinkResult pump(FillFn&& fillFn) {
        if (!isOpen()) return SinkResult::Error;
        if (defaultEndpointChanged()) return SinkResult::DeviceLost;
        UINT32  padding = 0;
        HRESULT hr      = client_->GetCurrentPadding(&padding);
        if (isDeviceLost(hr)) return SinkResult::DeviceLost;
        if (FAILED(hr)) return SinkResult::Error;
        if (padding >= bufferFrames_) return SinkResult::BufferReady;

        const UINT32 avail = bufferFrames_ - padding;
        BYTE*        dst   = nullptr;
        hr                 = render_->GetBuffer(avail, &dst);
        if (isDeviceLost(hr)) return SinkResult::DeviceLost;
        if (FAILED(hr) || !dst) return SinkResult::Error;

        const bool keep = softwareConvert_ ? resampler_.render(reinterpret_cast<uint8_t*>(dst), uint32_t(avail), fillFn)
                                           : fillFn(reinterpret_cast<uint8_t*>(dst), uint32_t(avail));
        hr              = render_->ReleaseBuffer(avail, keep ? 0U : AUDCLNT_BUFFERFLAGS_SILENT);
        if (isDeviceLost(hr)) return SinkResult::DeviceLost;
        return SUCCEEDED(hr) ? SinkResult::BufferReady : SinkResult::Error;
    }

private:
    static bool isDeviceLost(HRESULT hr) noexcept {
        return hr == AUDCLNT_E_DEVICE_INVALIDATED || hr == AUDCLNT_E_SERVICE_NOT_RUNNING
            || hr == AUDCLNT_E_RESOURCES_INVALIDATED || hr == AUDCLNT_E_ENDPOINT_CREATE_FAILED
            || hr == AUDCLNT_E_UNSUPPORTED_FORMAT;
    }

    static std::wstring queryDeviceId(IMMDevice* dev) noexcept {
        if (!dev) return {};
        LPWSTR raw = nullptr;
        if (FAILED(dev->GetId(&raw)) || !raw) return {};
        std::wstring out;
        try {
            out.assign(raw);
        } catch (...) {}
        ::CoTaskMemFree(raw);
        return out;
    }

    bool defaultEndpointChanged() noexcept {
        if (!enumerator_ || deviceId_.empty()) return false;
        const auto now = std::chrono::steady_clock::now();
        if (now - lastEndpointCheck_ < std::chrono::milliseconds(1000)) return false;
        lastEndpointCheck_ = now;
        IMMDevice* cur     = nullptr;
        HRESULT    hr      = enumerator_->GetDefaultAudioEndpoint(eRender, role_, &cur);
        if (FAILED(hr) || !cur) {
            hr = enumerator_->GetDefaultAudioEndpoint(eRender, role_ == eConsole ? eMultimedia : eConsole, &cur);
        }
        if (FAILED(hr) || !cur) return true;
        const std::wstring curId = queryDeviceId(cur);
        cur->Release();
        return !curId.empty() && curId != deviceId_;
    }

    static DWORD channelMask(int32_t ch) noexcept {
        switch (ch) {
        case 1: return 0x4U;
        case 3: return 0x7U;
        case 4: return 0x33U;
        case 5: return 0x37U;
        case 6: return 0x3FU;
        case 7: return 0x13FU;
        case 8: return 0x63FU;
        default: return 0x3U;
        }
    }

    void buildWaveFormat(WAVEFORMATEXTENSIBLE& wfxe) const noexcept {
        wfxe               = WAVEFORMATEXTENSIBLE{};
        auto& wfx          = wfxe.Format;
        wfx.nChannels      = WORD(channels_);
        wfx.nSamplesPerSec = DWORD(rate_);
        wfx.wBitsPerSample = WORD(bytesPerSample(format_) * 8U);
        wfx.nBlockAlign    = WORD(wfx.nChannels * (wfx.wBitsPerSample / 8U));
        wfx.nAvgBytesPerSec = wfx.nSamplesPerSec * wfx.nBlockAlign;
        if (channels_ > 2) {
            static constexpr GUID kPcm = {0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};
            static constexpr GUID kFlt = {0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};
            wfx.wFormatTag                 = WAVE_FORMAT_EXTENSIBLE;
            wfx.cbSize                     = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
            wfxe.Samples.wValidBitsPerSample = wfx.wBitsPerSample;
            wfxe.dwChannelMask             = channelMask(channels_);
            wfxe.SubFormat                 = (format_ == kAAudioFormatPcmI16) ? kPcm : kFlt;
        } else {
            wfx.wFormatTag = (format_ == kAAudioFormatPcmI16) ? WAVE_FORMAT_PCM : WAVE_FORMAT_IEEE_FLOAT;
            wfx.cbSize     = 0;
        }
    }

    bool tryInit(const WAVEFORMATEX* wfx, bool useEvent, bool useAutoConvert, bool swConvert) {
        if (client_) {
            client_->Release();
            client_ = nullptr;
        }
        if (event_) {
            ::CloseHandle(event_);
            event_ = nullptr;
        }
        if (FAILED(device_->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client_)))
            || !client_) {
            return false;
        }
        REFERENCE_TIME defPeriod = 0, minPeriod = 0;
        if (FAILED(client_->GetDevicePeriod(&defPeriod, &minPeriod)) || defPeriod <= 0) defPeriod = 100'000LL;
        const REFERENCE_TIME bufDur = std::max<REFERENCE_TIME>(defPeriod * 4LL, 450'000LL);
        pollMs_                     = DWORD(std::clamp<REFERENCE_TIME>(defPeriod / 20'000LL, 4LL, 10LL));

        DWORD flags = 0U;
        if (useEvent) flags |= AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        if (useAutoConvert) flags |= AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        if (FAILED(client_->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, bufDur, 0, wfx, nullptr))) {
            client_->Release();
            client_ = nullptr;
            return false;
        }
        if (useEvent) {
            event_ = ::CreateEventW(nullptr, FALSE, FALSE, nullptr);
            if (!event_ || FAILED(client_->SetEventHandle(event_))) {
                if (event_) {
                    ::CloseHandle(event_);
                    event_ = nullptr;
                }
                client_->Release();
                client_ = nullptr;
                return false;
            }
        }
        eventDriven_     = useEvent;
        softwareConvert_ = swConvert;
        return true;
    }

    bool tryInitMixFormat(bool useEvent) {
        IAudioClient* probe = nullptr;
        if (FAILED(device_->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&probe)))
            || !probe)
            return false;
        WAVEFORMATEX*  mix = nullptr;
        const HRESULT  hr  = probe->GetMixFormat(&mix);
        probe->Release();
        if (FAILED(hr) || !mix) return false;
        const HostSampleKind kind = parseWaveFormatKind(mix);
        bool                 ok   = false;
        if (kind != HostSampleKind::Unsupported) {
            resampler_.configure(rate_, channels_, format_, int32_t(mix->nSamplesPerSec), int32_t(mix->nChannels), kind);
            const bool same = (int32_t(mix->nSamplesPerSec) == rate_) && (int32_t(mix->nChannels) == channels_)
                           && ((format_ == kAAudioFormatPcmI16 && kind == HostSampleKind::Pcm16)
                               || (format_ == kAAudioFormatPcmFloat && kind == HostSampleKind::Float32));
            ok = tryInit(mix, useEvent, false, !same);
        }
        ::CoTaskMemFree(mix);
        return ok;
    }

    IMMDeviceEnumerator*                  enumerator_ = nullptr;
    IMMDevice*                            device_     = nullptr;
    IAudioClient*                         client_     = nullptr;
    IAudioRenderClient*                   render_     = nullptr;
    HANDLE                                event_      = nullptr;
    ERole                                 role_       = eConsole;
    std::wstring                          deviceId_;
    std::chrono::steady_clock::time_point lastEndpointCheck_{};
    DWORD                                 pollMs_          = 6U;
    uint32_t                              bufferFrames_    = 0;
    int32_t                               rate_            = kDefaultSampleRate;
    int32_t                               channels_        = kDefaultChannels;
    int32_t                               format_          = kAAudioFormatPcmFloat;
    bool                                  eventDriven_     = false;
    bool                                  softwareConvert_ = false;
    bool                                  started_         = false;
    AdaptiveResampler                     resampler_;
};

// 独立宿主机音频播放工作器：解耦 Guest 协作调度与 Windows WASAPI 硬件时钟（零跨线程模拟器状态访问）
class AsyncPcmRingPlayer {
public:
    AsyncPcmRingPlayer(
        int32_t                sampleRate,
        int32_t                channels,
        int32_t                format,
        bool                   silentSink,
        std::atomic<uint64_t>& wasapiStartedCounter
    )
    : rate_(resolveSampleRate(sampleRate)),
      channels_(resolveChannels(channels)),
      format_(resolveFormat(format)),
      frameBytes_(uint32_t(channels_) * bytesPerSample(format_)),
      silentSink_(silentSink),
      wasapiStartedCounter_(wasapiStartedCounter) {
        // 150 ms 环形缓冲容量，吸收窗口拖动或 JIT 编译突发抖动
        capacityFrames_ = uint32_t(std::max<int64_t>(4096LL, (int64_t(rate_) * 150LL) / 1000LL));
        ring_.resize(size_t(capacityFrames_) * frameBytes_, 0);
        stopEvent_ = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!silentSink_) {
            worker_ = std::thread([this]() { runLoop(); });
        }
    }

    ~AsyncPcmRingPlayer() noexcept { stop(); }

    void stop() noexcept {
        stopRequested_.store(true, std::memory_order_release);
        if (stopEvent_) ::SetEvent(stopEvent_);
        cv_.notify_all();
        if (worker_.joinable()) {
            try {
                worker_.join();
            } catch (...) {}
        }
        if (stopEvent_) {
            ::CloseHandle(stopEvent_);
            stopEvent_ = nullptr;
        }
    }

    int32_t  sampleRate() const noexcept { return rate_; }
    uint32_t queuedFrames() const noexcept { return queuedFrames_.load(std::memory_order_acquire); }
    bool     wasapiActive() const noexcept { return wasapiActive_.load(std::memory_order_acquire); }

    // 非阻塞推入 PCM 帧（满时丢弃最旧未播帧以避免阻塞协作式 Guest 渲染主循环）
    void pushFrames(const uint8_t* src, uint32_t frames) noexcept {
        if (!src || frames == 0 || stopRequested_.load(std::memory_order_acquire)) return;
        if (silentSink_ || !wasapiActive_.load(std::memory_order_acquire)) return;
        std::lock_guard lk(mu_);
        if (frames >= capacityFrames_) {
            src += size_t(frames - capacityFrames_) * frameBytes_;
            frames      = capacityFrames_;
            readFrame_  = 0;
            writeFrame_ = 0;
            count_      = 0;
        }
        const uint32_t freeFrames = capacityFrames_ - count_;
        if (frames > freeFrames) {
            const uint32_t drop = frames - freeFrames;
            readFrame_          = (readFrame_ + drop) % capacityFrames_;
            count_ -= drop;
        }
        const uint32_t first = std::min(frames, capacityFrames_ - writeFrame_);
        std::memcpy(ring_.data() + size_t(writeFrame_) * frameBytes_, src, size_t(first) * frameBytes_);
        if (frames > first) {
            std::memcpy(ring_.data(), src + size_t(first) * frameBytes_, size_t(frames - first) * frameBytes_);
        }
        writeFrame_ = (writeFrame_ + frames) % capacityFrames_;
        count_ += frames;
        queuedFrames_.store(count_, std::memory_order_release);
    }

private:
    bool waitStopMs(uint32_t ms) const noexcept {
        if (stopRequested_.load(std::memory_order_acquire)) return true;
        if (stopEvent_) return ::WaitForSingleObject(stopEvent_, ms) == WAIT_OBJECT_0;
        ::Sleep(ms);
        return stopRequested_.load(std::memory_order_acquire);
    }

    void runLoop() {
        ScopedComMta     com;
        ScopedMmcssAudio prio;
        if (!com.usable()) return;

        auto fillFn = [&](uint8_t* dst, uint32_t needFrames) -> bool {
            uint32_t got = 0;
            {
                std::lock_guard lk(mu_);
                got = std::min(needFrames, count_);
                if (got > 0) {
                    const uint32_t first = std::min(got, capacityFrames_ - readFrame_);
                    std::memcpy(dst, ring_.data() + size_t(readFrame_) * frameBytes_, size_t(first) * frameBytes_);
                    if (got > first) {
                        std::memcpy(
                            dst + size_t(first) * frameBytes_, ring_.data(), size_t(got - first) * frameBytes_
                        );
                    }
                    readFrame_ = (readFrame_ + got) % capacityFrames_;
                    count_ -= got;
                    queuedFrames_.store(count_, std::memory_order_release);
                }
            }
            if (got < needFrames) {
                std::memset(dst + size_t(got) * frameBytes_, 0, size_t(needFrames - got) * frameBytes_);
            }
            return got > 0;
        };

        while (!stopRequested_.load(std::memory_order_acquire)) {
            WasapiSink sink;
            if (!sink.open(rate_, channels_, format_)) {
                wasapiActive_.store(false, std::memory_order_release);
                while (!stopRequested_.load(std::memory_order_acquire)) {
                    if (waitStopMs(1500U)) break;
                    if (WasapiSink::hasAvailableEndpoint()) break;
                }
                continue;
            }
            {
                std::lock_guard lk(mu_);
                readFrame_  = 0;
                writeFrame_ = 0;
                count_      = 0;
                queuedFrames_.store(0, std::memory_order_release);
            }
            wasapiActive_.store(true, std::memory_order_release);
            wasapiStartedCounter_.fetch_add(1, std::memory_order_relaxed);

            uint32_t timeouts = 0;
            while (!stopRequested_.load(std::memory_order_acquire)) {
                const SinkResult wr = sink.wait(stopEvent_, 25U);
                if (wr == SinkResult::StopSignaled) break;
                if (wr == SinkResult::Timeout) {
                    if (++timeouts >= 4U) {
                        sink.switchToPolling();
                        timeouts = 0;
                    }
                } else if (wr == SinkResult::BufferReady) {
                    timeouts = 0;
                } else {
                    break;
                }
                const SinkResult pr = sink.pump(fillFn);
                if (pr == SinkResult::DeviceLost) {
                    sink.close();
                    if (!stopRequested_.load(std::memory_order_acquire) && !waitStopMs(50U)
                        && sink.open(rate_, channels_, format_)) {
                        timeouts = 0;
                        continue;
                    }
                    break;
                }
                if (pr != SinkResult::BufferReady) break;
            }
            sink.close();
            wasapiActive_.store(false, std::memory_order_release);
        }
    }

    int32_t                rate_;
    int32_t                channels_;
    int32_t                format_;
    uint32_t               frameBytes_;
    uint32_t               capacityFrames_ = 0;
    bool                   silentSink_     = false;
    std::atomic<uint64_t>& wasapiStartedCounter_;

    mutable std::mutex      mu_;
    std::condition_variable cv_;
    std::vector<uint8_t>    ring_;
    uint32_t                readFrame_  = 0;
    uint32_t                writeFrame_ = 0;
    uint32_t                count_      = 0;
    std::atomic<uint32_t>   queuedFrames_{0};
    std::atomic<bool>       wasapiActive_{false};
    std::atomic<bool>       stopRequested_{false};
    HANDLE                  stopEvent_ = nullptr;
    std::thread             worker_;
};

struct BuilderConfig {
    int32_t deviceId        = 0;
    int32_t sampleRate      = 0;
    int32_t channelCount    = 0;
    int32_t format          = 0;
    int32_t sharingMode     = kAAudioSharingModeShared;
    int32_t direction       = kAAudioDirectionOutput;
    int32_t bufferCapacity  = 0;
    int32_t framesPerCb     = 0;
    int32_t performanceMode = 0;
    int32_t usage           = 0;
    int32_t contentType     = 0;
    int32_t inputPreset     = 0;
    Addr    dataCallback    = 0;
    Addr    dataUserData    = 0;
    Addr    errorCallback   = 0;
    Addr    errorUserData   = 0;
};

struct StreamState {
    Addr                                handle         = 0;
    BuilderConfig                       cfg{};
    int32_t                             sampleRate     = kDefaultSampleRate;
    int32_t                             channelCount   = kDefaultChannels;
    int32_t                             format         = kAAudioFormatPcmFloat;
    int32_t                             framesPerBurst = kDefaultBurstFrames;
    int32_t                             bufferCapacity = kDefaultCapacity;
    int32_t                             bufferSize     = 960;
    int32_t                             deviceId       = kDefaultDeviceId;
    int32_t                             direction      = kAAudioDirectionOutput;
    int32_t                             state          = kAAudioStateOpen;
    Addr                                guestPcmVa          = 0;
    bool                                pumpRunning         = false;
    bool                                batchRefilling      = false;
    bool                                guestScratchCleared = false;
    uint32_t                            burstsThisWake      = 0;
    uint64_t                            pumpGeneration      = 0;
    uint64_t                            framesWritten  = 0;
    uint64_t                            nextNullDueNs  = 0;
    std::unique_ptr<AsyncPcmRingPlayer> player;
    std::vector<uint8_t>                hostCopyBuf;
};

struct ActivePumpContext {
    Addr     streamHandle = 0;
    uint64_t generation   = 0;
    uint32_t burstFrames  = 0;
};

} // namespace

struct AudioEngine::Impl {
    explicit Impl(bool silent) : silentSink(silent) {}

    bool                                                       silentSink = false;
    bool                                                       shutdown   = false;
    uint64_t                                                   nextBuilderId = 1;
    uint64_t                                                   nextStreamId  = 1;
    std::unordered_map<Addr, BuilderConfig>                    builders;
    std::unordered_map<Addr, std::shared_ptr<StreamState>>     streams;
    std::unordered_map<Addr, std::unique_ptr<AsyncPcmRingPlayer>> pcmTracks;
    std::unordered_map<Addr, int32_t>                          pcmTrackChannels;
    std::unordered_map<size_t, ActivePumpContext>              threadPumps;
    std::vector<Addr>                                          freeGuestPcmBuffers;

    std::atomic<uint64_t> streamsOpened{0};
    std::atomic<uint64_t> streamsStarted{0};
    std::atomic<uint64_t> callbacksInvoked{0};
    std::atomic<uint64_t> nonZeroCallbacks{0};
    std::atomic<uint64_t> framesRendered{0};
    std::atomic<uint64_t> wasapiStreamsStarted{0};
    std::atomic<uint32_t> peakMilli{0};
};

AudioEngine::AudioEngine(bool silentSink) : impl_(std::make_unique<Impl>(silentSink)) {}

AudioEngine::~AudioEngine() { stopAll(); }

bool AudioEngine::isAAudioSymbol(string_view name) noexcept {
    return audio_detail::isAAudioSymbolName(name);
}

void AudioEngine::stopAll() noexcept {
    if (!impl_) return;
    impl_->shutdown = true;
    for (auto& [h, s] : impl_->streams) {
        if (s) {
            s->pumpRunning = false;
            ++s->pumpGeneration;
            if (s->player) s->player->stop();
        }
    }
    impl_->streams.clear();
    for (auto& [id, p] : impl_->pcmTracks) {
        if (p) p->stop();
    }
    impl_->pcmTracks.clear();
    impl_->pcmTrackChannels.clear();
    impl_->threadPumps.clear();
}

AudioStats AudioEngine::stats() const noexcept {
    AudioStats out{};
    if (!impl_) return out;
    out.streamsOpened        = impl_->streamsOpened.load(std::memory_order_relaxed);
    out.streamsStarted       = impl_->streamsStarted.load(std::memory_order_relaxed);
    out.callbacksInvoked     = impl_->callbacksInvoked.load(std::memory_order_relaxed);
    out.nonZeroCallbacks     = impl_->nonZeroCallbacks.load(std::memory_order_relaxed);
    out.framesRendered       = impl_->framesRendered.load(std::memory_order_relaxed);
    out.wasapiStreamsStarted = impl_->wasapiStreamsStarted.load(std::memory_order_relaxed);
    out.peakAmplitude        = float(impl_->peakMilli.load(std::memory_order_relaxed)) / 1000.0f;
    out.silentSink           = impl_->silentSink;
    return out;
}

bool AudioEngine::openPcmTrack(Addr receiver, int32_t channels, int32_t sampleRate) {
    if (!impl_ || impl_->shutdown || receiver == 0) return false;
    closePcmTrack(receiver);
    const int32_t ch   = resolveChannels(channels);
    const int32_t rate = resolveSampleRate(sampleRate);
    impl_->pcmTracks[receiver] = std::make_unique<AsyncPcmRingPlayer>(
        rate, ch, kAAudioFormatPcmI16, impl_->silentSink, impl_->wasapiStreamsStarted
    );
    impl_->pcmTrackChannels[receiver] = ch;
    impl_->streamsOpened.fetch_add(1, std::memory_order_relaxed);
    impl_->streamsStarted.fetch_add(1, std::memory_order_relaxed);
    return true;
}

namespace {

uint64_t computeAudioPeriodNs(int32_t sampleRate, uint32_t frames) noexcept {
    return std::clamp<uint64_t>(
        (uint64_t(std::max<uint32_t>(1U, frames)) * 1'000'000'000ULL) / uint64_t(std::max(1, sampleRate)),
        1'000'000ULL,
        100'000'000ULL
    );
}

void paceRealtimeAudioWrite(Host& host, const AsyncPcmRingPlayer* player, int32_t sampleRate, uint32_t frames) {
    const uint64_t periodNs = computeAudioPeriodNs(sampleRate, frames);
    if (player && player->wasapiActive()) {
        const uint32_t targetFill =
            std::max<uint32_t>(frames * 3U, uint32_t((int64_t(std::max(1, sampleRate)) * 45LL) / 1000LL));
        const uint32_t queued = player->queuedFrames();
        if (queued >= targetFill) {
            const uint64_t sleepNs = (queued > targetFill + frames * 2U) ? periodNs : ((periodNs * 7ULL) / 8ULL);
            host.sleepCurrentThread(sleepNs);
        }
        return;
    }
    host.sleepCurrentThread(periodNs);
}

} // namespace

void AudioEngine::writePcmTrackI16(Host& host, Addr receiver, const int16_t* samples, uint32_t frameCount) {
    if (!impl_ || impl_->shutdown || !samples || frameCount == 0) return;
    auto it = impl_->pcmTracks.find(receiver);
    if (it == impl_->pcmTracks.end() || !it->second) return;
    const int32_t rate = it->second->sampleRate();
    if (!host.isRealtimeMode()) {
        host.sleepCurrentThread(computeAudioPeriodNs(rate, frameCount));
        return;
    }
    const int32_t ch = impl_->pcmTrackChannels[receiver];
    const auto    en = measureEnergy(reinterpret_cast<const uint8_t*>(samples), frameCount, ch, kAAudioFormatPcmI16);
    impl_->callbacksInvoked.fetch_add(1, std::memory_order_relaxed);
    impl_->framesRendered.fetch_add(frameCount, std::memory_order_relaxed);
    if (en.hasNonZero) {
        impl_->nonZeroCallbacks.fetch_add(1, std::memory_order_relaxed);
        updateAtomicPeak(impl_->peakMilli, en.peakAbs);
    }
    it->second->pushFrames(reinterpret_cast<const uint8_t*>(samples), frameCount);
    paceRealtimeAudioWrite(host, it->second.get(), rate, frameCount);
}

void AudioEngine::closePcmTrack(Addr receiver) noexcept {
    if (!impl_ || receiver == 0) return;
    if (auto it = impl_->pcmTracks.find(receiver); it != impl_->pcmTracks.end()) {
        if (it->second) it->second->stop();
        impl_->pcmTracks.erase(it);
    }
    impl_->pcmTrackChannels.erase(receiver);
}

Addr AudioEngine::dispatch(Host& host, const string& n) {
    auto&      x = host.currentRegs();
    const Addr a = x[0], b = x[1], c = x[2], d = x[3];
    auto       retI32 = [](int32_t v) -> Addr { return Addr(int64_t(v)); };

    // 协作式 Guest 音频泵循环入口（无递归进入 CPU，与单路兼容和多路并行调度器无缝协同）
    if (n == "__nl_aaudio_pump_loop") {
        host.markCurrentThreadAudioPump(true);
        const size_t tid = host.currentThreadIndex();
        Addr         sh  = a;
        if (auto pit = impl_->threadPumps.find(tid); pit != impl_->threadPumps.end() && pit->second.streamHandle != 0) {
            sh = pit->second.streamHandle;
        }
        auto sit = impl_->streams.find(sh);
        if (impl_->shutdown || sit == impl_->streams.end() || !sit->second || !sit->second->pumpRunning
            || sit->second->state != kAAudioStateStarted || sit->second->cfg.dataCallback == 0) {
            impl_->threadPumps.erase(tid);
            host.markCurrentThreadAudioPump(false);
            host.terminateCurrentThread();
            return 0;
        }
        auto& s = *sit->second;
        if (auto pit = impl_->threadPumps.find(tid);
            pit != impl_->threadPumps.end() && pit->second.generation != s.pumpGeneration) {
            impl_->threadPumps.erase(pit);
            host.markCurrentThreadAudioPump(false);
            host.terminateCurrentThread();
            return 0;
        }

        // 启动快进阶段（尚未进入实时模式）不驱动混音回调，睡眠 16ms 虚拟时钟让路给存档加载
        if (!host.isRealtimeMode()) {
            host.sleepCurrentThreadAndJump(16'000'000ULL, host.trap("__nl_aaudio_pump_loop"));
            return sh;
        }

        const uint32_t burst = uint32_t(std::clamp(s.framesPerBurst, 64, 2048));
        // 平滑双水位泵送：低于 32ms 低水位时补水至 56ms 高水位，但单次唤醒最多连续混音 2 个 burst 即短睡让路，
        // 彻底避免单帧连跑 5~7 次 FMOD 全通道混音回调造成的周期性微顿挫，且允许混音回调在多路副核上与主渲染并行
        const uint32_t highWaterFrames =
            uint32_t(std::max<int64_t>(int64_t(burst) * 4LL, (int64_t(s.sampleRate) * 56LL) / 1000LL));
        const uint32_t lowWaterFrames =
            uint32_t(std::max<int64_t>(int64_t(burst) * 2LL, (int64_t(s.sampleRate) * 32LL) / 1000LL));
        if (s.player && s.player->wasapiActive()) {
            const uint32_t queued = s.player->queuedFrames();
            const uint32_t stopThreshold = s.batchRefilling ? highWaterFrames : lowWaterFrames;
            if (queued >= stopThreshold) {
                s.batchRefilling = false;
                s.burstsThisWake = 0;
                const uint32_t surplusFrames = (queued > lowWaterFrames) ? (queued - lowWaterFrames) : burst;
                const uint64_t sleepNs = std::clamp<uint64_t>(
                    (uint64_t(surplusFrames) * 1'000'000'000ULL) / uint64_t(std::max(1, s.sampleRate)),
                    8'000'000ULL,
                    18'000'000ULL
                );
                host.sleepCurrentThreadAndJump(sleepNs, host.trap("__nl_aaudio_pump_loop"));
                return sh;
            }
            if (s.burstsThisWake >= 2 && queued >= burst * 2U) {
                s.burstsThisWake = 0;
                host.sleepCurrentThreadAndJump(6'500'000ULL, host.trap("__nl_aaudio_pump_loop"));
                return sh;
            }
            s.batchRefilling = true;
            ++s.burstsThisWake;
        } else {
            const uint64_t nowNs    = host.nowGameNs();
            const uint64_t periodNs = std::clamp<uint64_t>(
                (uint64_t(burst) * 1'000'000'000ULL) / uint64_t(std::max(1, s.sampleRate)), 8'000'000ULL, 100'000'000ULL
            );
            if (s.nextNullDueNs > nowNs) {
                host.sleepCurrentThreadAndJump(s.nextNullDueNs - nowNs, host.trap("__nl_aaudio_pump_loop"));
                return sh;
            }
            s.nextNullDueNs = (nowNs > s.nextNullDueNs + 50'000'000ULL) ? (nowNs + periodNs) : (s.nextNullDueNs + periodNs);
        }

        const size_t burstBytes = size_t(burst) * size_t(s.channelCount) * bytesPerSample(s.format);
        if (burstBytes > kGuestPcmScratchBytes || s.guestPcmVa == 0) {
            s.pumpRunning = false;
            impl_->threadPumps.erase(tid);
            host.markCurrentThreadAudioPump(false);
            host.terminateCurrentThread();
            return 0;
        }
        if (!s.guestScratchCleared) {
            if (s.hostCopyBuf.size() < burstBytes) s.hostCopyBuf.resize(burstBytes);
            std::memset(s.hostCopyBuf.data(), 0, burstBytes);
            host.write(s.guestPcmVa, s.hostCopyBuf.data(), burstBytes);
            s.guestScratchCleared = true;
        }

        impl_->threadPumps[tid] = ActivePumpContext{sh, s.pumpGeneration, burst};
        x[1]                    = s.cfg.dataUserData;
        x[2]                    = s.guestPcmVa;
        x[3]                    = burst;
        x[30]                   = host.trap("__nl_aaudio_pump_done");
        host.setCurrentPc(s.cfg.dataCallback);
        return sh;
    }

    if (n == "__nl_aaudio_pump_done") {
        const size_t tid = host.currentThreadIndex();
        auto         pit = impl_->threadPumps.find(tid);
        if (pit == impl_->threadPumps.end()) {
            host.terminateCurrentThread();
            return 0;
        }
        const ActivePumpContext ctx      = pit->second;
        const auto              cbResult = int32_t(a);
        auto                    sit      = impl_->streams.find(ctx.streamHandle);
        if (impl_->shutdown || sit == impl_->streams.end() || !sit->second || !sit->second->pumpRunning
            || sit->second->pumpGeneration != ctx.generation) {
            impl_->threadPumps.erase(pit);
            host.terminateCurrentThread();
            return 0;
        }
        auto&        s          = *sit->second;
        const size_t burstBytes = size_t(ctx.burstFrames) * size_t(s.channelCount) * bytesPerSample(s.format);
        if (s.hostCopyBuf.size() < burstBytes) s.hostCopyBuf.resize(burstBytes);
        host.read(s.guestPcmVa, s.hostCopyBuf.data(), burstBytes);

        const PcmEnergy en = measureEnergy(s.hostCopyBuf.data(), ctx.burstFrames, s.channelCount, s.format);
        s.framesWritten += ctx.burstFrames;
        impl_->callbacksInvoked.fetch_add(1, std::memory_order_relaxed);
        impl_->framesRendered.fetch_add(ctx.burstFrames, std::memory_order_relaxed);
        if (en.hasNonZero) {
            impl_->nonZeroCallbacks.fetch_add(1, std::memory_order_relaxed);
            updateAtomicPeak(impl_->peakMilli, en.peakAbs);
        }
        if (s.player) s.player->pushFrames(s.hostCopyBuf.data(), ctx.burstFrames);

        if (cbResult == kAAudioCallbackStop) {
            s.pumpRunning = false;
            s.state       = kAAudioStateStopped;
            impl_->threadPumps.erase(pit);
            host.terminateCurrentThread();
            return 0;
        }
        host.setCurrentPc(host.trap("__nl_aaudio_pump_loop"));
        return ctx.streamHandle;
    }

    if (n == "AAudio_convertResultToText" || n == "AAudio_convertStreamStateToText") {
        return host.cstring("AAUDIO_OK");
    }
    if (n == "AAudio_createStreamBuilder") {
        if (!a) return retI32(kAAudioErrorNull);
        const Addr h       = kBuilderHandleBase + impl_->nextBuilderId++;
        impl_->builders[h] = BuilderConfig{};
        host.put<Addr>(a, h);
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStreamBuilder_delete") {
        if (!a) return retI32(kAAudioErrorNull);
        return retI32(impl_->builders.erase(a) ? kAAudioOk : kAAudioErrorInvalidHandle);
    }
    if (n.starts_with("AAudioStreamBuilder_set")) {
        auto it = impl_->builders.find(a);
        if (it == impl_->builders.end()) return retI32(kAAudioErrorInvalidHandle);
        auto& cfg = it->second;
        if (n == "AAudioStreamBuilder_setDeviceId") cfg.deviceId = int32_t(b);
        else if (n == "AAudioStreamBuilder_setSampleRate") cfg.sampleRate = int32_t(b);
        else if (n == "AAudioStreamBuilder_setChannelCount" || n == "AAudioStreamBuilder_setSamplesPerFrame")
            cfg.channelCount = int32_t(b);
        else if (n == "AAudioStreamBuilder_setFormat") cfg.format = int32_t(b);
        else if (n == "AAudioStreamBuilder_setSharingMode") cfg.sharingMode = int32_t(b);
        else if (n == "AAudioStreamBuilder_setDirection") cfg.direction = int32_t(b);
        else if (n == "AAudioStreamBuilder_setBufferCapacityInFrames") cfg.bufferCapacity = int32_t(b);
        else if (n == "AAudioStreamBuilder_setFramesPerDataCallback") cfg.framesPerCb = int32_t(b);
        else if (n == "AAudioStreamBuilder_setPerformanceMode") cfg.performanceMode = int32_t(b);
        else if (n == "AAudioStreamBuilder_setUsage") cfg.usage = int32_t(b);
        else if (n == "AAudioStreamBuilder_setContentType") cfg.contentType = int32_t(b);
        else if (n == "AAudioStreamBuilder_setInputPreset") cfg.inputPreset = int32_t(b);
        else if (n == "AAudioStreamBuilder_setDataCallback") {
            cfg.dataCallback = b;
            cfg.dataUserData = c;
        } else if (n == "AAudioStreamBuilder_setErrorCallback") {
            cfg.errorCallback = b;
            cfg.errorUserData = c;
        }
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStreamBuilder_openStream") {
        if (!b) return retI32(kAAudioErrorNull);
        auto bit = impl_->builders.find(a);
        if (bit == impl_->builders.end()) return retI32(kAAudioErrorInvalidHandle);
        auto s            = std::make_shared<StreamState>();
        s->cfg            = bit->second;
        s->sampleRate     = resolveSampleRate(s->cfg.sampleRate);
        s->channelCount   = resolveChannels(s->cfg.channelCount);
        s->format         = resolveFormat(s->cfg.format);
        s->direction      = (s->cfg.direction == kAAudioDirectionInput) ? kAAudioDirectionInput : kAAudioDirectionOutput;
        s->deviceId       = (s->cfg.deviceId > 0) ? s->cfg.deviceId : kDefaultDeviceId;
        s->framesPerBurst = (s->cfg.framesPerCb >= 64 && s->cfg.framesPerCb <= 2048) ? s->cfg.framesPerCb : kDefaultBurstFrames;
        const int32_t minCap = s->framesPerBurst * 2;
        s->bufferCapacity    = (s->cfg.bufferCapacity >= minCap) ? std::min(s->cfg.bufferCapacity, 8192)
                                                                 : std::max(kDefaultCapacity, minCap);
        s->bufferSize        = std::clamp(s->framesPerBurst * 2, s->framesPerBurst, s->bufferCapacity);
        if (!impl_->freeGuestPcmBuffers.empty()) {
            s->guestPcmVa = impl_->freeGuestPcmBuffers.back();
            impl_->freeGuestPcmBuffers.pop_back();
        } else {
            s->guestPcmVa = host.alloc(kGuestPcmScratchBytes, 16);
        }
        if (!s->guestPcmVa) return retI32(kAAudioErrorNoMemory);
        if (s->direction == kAAudioDirectionOutput) {
            s->player = std::make_unique<AsyncPcmRingPlayer>(
                s->sampleRate, s->channelCount, s->format, impl_->silentSink, impl_->wasapiStreamsStarted
            );
        }
        s->handle                 = kStreamHandleBase + impl_->nextStreamId++;
        impl_->streams[s->handle] = s;
        impl_->streamsOpened.fetch_add(1, std::memory_order_relaxed);
        host.put<Addr>(b, s->handle);
        return retI32(kAAudioOk);
    }

    auto sit = impl_->streams.find(a);
    if (sit == impl_->streams.end() || !sit->second) return retI32(kAAudioErrorInvalidHandle);
    auto stream = sit->second;

    if (n == "AAudioStream_requestStart") {
        if (impl_->shutdown) return retI32(kAAudioErrorInvalidState);
        if (stream->state == kAAudioStateStarted && stream->pumpRunning) return retI32(kAAudioOk);
        stream->state          = kAAudioStateStarted;
        stream->nextNullDueNs  = 0;
        ++stream->pumpGeneration;
        impl_->streamsStarted.fetch_add(1, std::memory_order_relaxed);
        if (stream->cfg.dataCallback != 0 && stream->direction == kAAudioDirectionOutput) {
            stream->pumpRunning = true;
            host.spawnGuestThread(host.trap("__nl_aaudio_pump_loop"), stream->handle);
        }
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStream_requestStop") {
        stream->state       = kAAudioStateStopping;
        stream->pumpRunning = false;
        ++stream->pumpGeneration;
        stream->state = kAAudioStateStopped;
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStream_requestPause") {
        stream->pumpRunning = false;
        ++stream->pumpGeneration;
        stream->state = kAAudioStatePaused;
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStream_requestFlush") {
        stream->state = kAAudioStateFlushed;
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStream_close") {
        stream->state       = kAAudioStateClosing;
        stream->pumpRunning = false;
        ++stream->pumpGeneration;
        if (stream->player) stream->player->stop();
        if (stream->guestPcmVa != 0 && impl_->freeGuestPcmBuffers.size() < 8U) {
            impl_->freeGuestPcmBuffers.push_back(stream->guestPcmVa);
            stream->guestPcmVa = 0;
        }
        stream->state = kAAudioStateClosed;
        impl_->streams.erase(sit);
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStream_getSampleRate") return retI32(stream->sampleRate);
    if (n == "AAudioStream_getChannelCount" || n == "AAudioStream_getSamplesPerFrame")
        return retI32(stream->channelCount);
    if (n == "AAudioStream_getFormat") return retI32(stream->format);
    if (n == "AAudioStream_getFramesPerBurst") return retI32(stream->framesPerBurst);
    if (n == "AAudioStream_getFramesPerDataCallback") return retI32(stream->cfg.framesPerCb);
    if (n == "AAudioStream_getBufferCapacityInFrames") return retI32(stream->bufferCapacity);
    if (n == "AAudioStream_getBufferSizeInFrames") return retI32(stream->bufferSize);
    if (n == "AAudioStream_setBufferSizeInFrames") {
        stream->bufferSize = std::clamp(int32_t(b), stream->framesPerBurst, stream->bufferCapacity);
        return retI32(stream->bufferSize);
    }
    if (n == "AAudioStream_getState") return retI32(stream->state);
    if (n == "AAudioStream_getXRunCount") return 0;
    if (n == "AAudioStream_getDeviceId") return retI32(stream->deviceId);
    if (n == "AAudioStream_getDirection") return retI32(stream->direction);
    if (n == "AAudioStream_getSharingMode") return retI32(stream->cfg.sharingMode);
    if (n == "AAudioStream_getPerformanceMode") return retI32(stream->cfg.performanceMode);
    if (n == "AAudioStream_getUsage") return retI32(stream->cfg.usage);
    if (n == "AAudioStream_getContentType") return retI32(stream->cfg.contentType);
    if (n == "AAudioStream_getInputPreset") return retI32(stream->cfg.inputPreset);
    if (n == "AAudioStream_getAllowedCapturePolicy") return 1;
    if (n == "AAudioStream_getSessionId") return retI32(-1);
    if (n == "AAudioStream_isPrivacySensitive") return 0;
    if (n == "AAudioStream_getFramesWritten") return stream->framesWritten;
    if (n == "AAudioStream_getFramesRead") {
        const uint64_t inFlight = (stream->player && stream->player->wasapiActive()) ? stream->player->queuedFrames() : 0ULL;
        return stream->framesWritten - std::min<uint64_t>(stream->framesWritten, inFlight);
    }
    if (n == "AAudioStream_waitForStateChange") {
        if (c) host.put<int32_t>(c, stream->state);
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStream_getTimestamp") {
        if (c) host.put<int64_t>(c, int64_t(stream->framesWritten));
        if (d) host.put<int64_t>(d, int64_t(host.nowGameNs()));
        return retI32(kAAudioOk);
    }
    if (n == "AAudioStream_read") {
        const auto frames = int32_t(c);
        if (frames < 0) return retI32(kAAudioErrorIllegalArgument);
        const size_t bytes = size_t(frames) * size_t(stream->channelCount) * bytesPerSample(stream->format);
        if (bytes > 0) {
            if (!b) return retI32(kAAudioErrorNull);
            Bytes zeros(bytes, 0);
            host.write(b, zeros.data(), bytes);
            host.sleepCurrentThread(computeAudioPeriodNs(stream->sampleRate, uint32_t(frames)));
        }
        return retI32(frames);
    }
    if (n == "AAudioStream_write") {
        const auto frames = int32_t(c);
        if (frames < 0) return retI32(kAAudioErrorIllegalArgument);
        const size_t bytes = size_t(frames) * size_t(stream->channelCount) * bytesPerSample(stream->format);
        if (bytes > 0) {
            if (!b) return retI32(kAAudioErrorNull);
            if (!host.isRealtimeMode()) {
                stream->framesWritten += uint32_t(frames);
                host.sleepCurrentThread(computeAudioPeriodNs(stream->sampleRate, uint32_t(frames)));
                return retI32(frames);
            }
            if (stream->hostCopyBuf.size() < bytes) stream->hostCopyBuf.resize(bytes);
            host.read(b, stream->hostCopyBuf.data(), bytes);
            const PcmEnergy en = measureEnergy(stream->hostCopyBuf.data(), uint32_t(frames), stream->channelCount, stream->format);
            stream->framesWritten += uint32_t(frames);
            impl_->callbacksInvoked.fetch_add(1, std::memory_order_relaxed);
            impl_->framesRendered.fetch_add(uint32_t(frames), std::memory_order_relaxed);
            if (en.hasNonZero) {
                impl_->nonZeroCallbacks.fetch_add(1, std::memory_order_relaxed);
                updateAtomicPeak(impl_->peakMilli, en.peakAbs);
            }
            if (stream->player) stream->player->pushFrames(stream->hostCopyBuf.data(), uint32_t(frames));
            paceRealtimeAudioWrite(host, stream->player.get(), stream->sampleRate, uint32_t(frames));
        }
        return retI32(frames);
    }
    return retI32(kAAudioOk);
}

bool AudioEngine::convertPcmForTest(
    int32_t        srcRate,
    int32_t        srcChannels,
    int32_t        srcFormat,
    const uint8_t* srcBytes,
    uint32_t       srcFrames,
    int32_t        dstRate,
    int32_t        dstChannels,
    uint8_t        dstKind,
    uint8_t*       dstBytes,
    uint32_t       dstFrames
) {
    return audio_detail::convertPcmPreview(
        srcRate, srcChannels, srcFormat, srcBytes, srcFrames, dstRate, dstChannels, dstKind, dstBytes, dstFrames
    );
}

} // namespace apk
