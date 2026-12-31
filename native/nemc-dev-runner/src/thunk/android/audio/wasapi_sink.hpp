// SPDX-License-Identifier: Apache-2.0
// Multi-device compatible Windows WASAPI shared PCM output sink with 4-tier negotiation:
// (event/polling x autoconvert/native-mix-format software resampler) + default-endpoint tracking.
#pragma once

#include "nemc/common/log.hpp"
#include "thunk/android/audio/aaudio_types.hpp"
#include "thunk/android/audio/pcm_resampler.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <sstream>
#include <string>

#ifdef _WIN32
#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <mmreg.h>
#include <objbase.h>
#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000U
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000U
#endif
#endif

namespace nemc::thunk::android::audio {

enum class WasapiWaitResult : std::uint8_t {
    StopSignaled = 0,
    BufferReady = 1,
    Timeout = 2,
    DeviceLost = 3,
    Error = 4,
};

#ifdef _WIN32

class ScopedComMta {
public:
    ScopedComMta() noexcept {
        const HRESULT hr = ::CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        owned_ = (hr == S_OK || hr == S_FALSE);
        usable_ = owned_ || (hr == RPC_E_CHANGED_MODE);
    }

    ~ScopedComMta() noexcept {
        if (owned_) ::CoUninitialize();
    }

    ScopedComMta(const ScopedComMta&) = delete;
    ScopedComMta& operator=(const ScopedComMta&) = delete;

    [[nodiscard]] bool usable() const noexcept { return usable_; }

private:
    bool owned_ = false;
    bool usable_ = false;
};

class ScopedAudioThreadPriority {
public:
    ScopedAudioThreadPriority() noexcept {
        avrt_dll_ = ::LoadLibraryExW(L"avrt.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (avrt_dll_) {
            using SetCharsFn = HANDLE(WINAPI*)(LPCWSTR, LPDWORD);
            using RevertFn = BOOL(WINAPI*)(HANDLE);
            auto set_fn = reinterpret_cast<SetCharsFn>(
                ::GetProcAddress(avrt_dll_, "AvSetMmThreadCharacteristicsW"));
            revert_fn_ = reinterpret_cast<RevertFn>(
                ::GetProcAddress(avrt_dll_, "AvRevertMmThreadCharacteristics"));
            if (set_fn && revert_fn_) {
                DWORD task_idx = 0;
                mmcss_handle_ = set_fn(L"Pro Audio", &task_idx);
            }
        }
        if (!mmcss_handle_) {
            prev_priority_ = ::GetThreadPriority(::GetCurrentThread());
            if (::SetThreadPriority(::GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL)) {
                boosted_priority_ = true;
            }
        }
    }

    ~ScopedAudioThreadPriority() noexcept {
        if (mmcss_handle_ && revert_fn_) {
            (void)revert_fn_(mmcss_handle_);
            mmcss_handle_ = nullptr;
        }
        if (boosted_priority_) {
            (void)::SetThreadPriority(::GetCurrentThread(), prev_priority_);
        }
        if (avrt_dll_) {
            ::FreeLibrary(avrt_dll_);
            avrt_dll_ = nullptr;
        }
    }

    ScopedAudioThreadPriority(const ScopedAudioThreadPriority&) = delete;
    ScopedAudioThreadPriority& operator=(const ScopedAudioThreadPriority&) = delete;

private:
    using RevertFnType = BOOL(WINAPI*)(HANDLE);
    HMODULE avrt_dll_ = nullptr;
    RevertFnType revert_fn_ = nullptr;
    HANDLE mmcss_handle_ = nullptr;
    int prev_priority_ = THREAD_PRIORITY_NORMAL;
    bool boosted_priority_ = false;
};

class WasapiOutputSink {
public:
    WasapiOutputSink() = default;
    ~WasapiOutputSink() noexcept { Close(); }

    WasapiOutputSink(const WasapiOutputSink&) = delete;
    WasapiOutputSink& operator=(const WasapiOutputSink&) = delete;

    [[nodiscard]] static bool HasAvailableRenderEndpoint() noexcept {
        IMMDeviceEnumerator* enum_ptr = nullptr;
        HRESULT hr = ::CoCreateInstance(
            __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
            __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enum_ptr));
        if (FAILED(hr) || !enum_ptr) return false;
        IMMDevice* dev = nullptr;
        hr = enum_ptr->GetDefaultAudioEndpoint(eRender, eConsole, &dev);
        if (FAILED(hr) || !dev) {
            hr = enum_ptr->GetDefaultAudioEndpoint(eRender, eMultimedia, &dev);
        }
        const bool ok = SUCCEEDED(hr) && dev != nullptr;
        if (dev) dev->Release();
        enum_ptr->Release();
        return ok;
    }

    [[nodiscard]] bool Open(std::int32_t sample_rate,
                            std::int32_t channels,
                            std::int32_t aaudio_format) {
        Close();
        sample_rate_ = ResolveSampleRate(sample_rate);
        channels_ = ResolveChannelCount(channels);
        format_ = ResolveFormat(aaudio_format);

        HRESULT hr = ::CoCreateInstance(
            __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
            __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enumerator_));
        if (FAILED(hr) || !enumerator_) {
            LogFail("CoCreateInstance(MMDeviceEnumerator)", hr);
            Close();
            return false;
        }

        endpoint_role_ = eConsole;
        hr = enumerator_->GetDefaultAudioEndpoint(eRender, eConsole, &device_);
        if (FAILED(hr) || !device_) {
            endpoint_role_ = eMultimedia;
            hr = enumerator_->GetDefaultAudioEndpoint(eRender, eMultimedia, &device_);
        }
        if (FAILED(hr) || !device_) {
            LogFail("GetDefaultAudioEndpoint", hr);
            Close();
            return false;
        }
        active_device_id_ = QueryDeviceId(device_);

        WAVEFORMATEXTENSIBLE req_wfxe{};
        BuildRequestedWaveFormat(req_wfxe);

        // Tier 1: Shared + Event-driven + Windows Audio Engine SRC/channel autoconvert
        // Tier 2: Shared + Polling + Windows Audio Engine SRC/channel autoconvert
        // Tier 3: Shared + Event-driven + Native MixFormat + software resampler/channel mapper
        // Tier 4: Shared + Polling + Native MixFormat + software resampler/channel mapper
        if (!TryInitClient(&req_wfxe.Format, true, true, false) &&
            !TryInitClient(&req_wfxe.Format, false, true, false) &&
            !TryInitMixFormat(true) &&
            !TryInitMixFormat(false)) {
            LogFail("IAudioClient::Initialize(all 4 tiers)", last_init_hr_);
            Close();
            return false;
        }

        hr = client_->GetBufferSize(&buffer_frames_);
        if (FAILED(hr) || buffer_frames_ == 0) {
            LogFail("IAudioClient::GetBufferSize", hr);
            Close();
            return false;
        }

        hr = client_->GetService(__uuidof(IAudioRenderClient),
                                 reinterpret_cast<void**>(&render_client_));
        if (FAILED(hr) || !render_client_) {
            LogFail("IAudioClient::GetService(IAudioRenderClient)", hr);
            Close();
            return false;
        }

        BYTE* prime_ptr = nullptr;
        if (SUCCEEDED(render_client_->GetBuffer(buffer_frames_, &prime_ptr)) && prime_ptr) {
            (void)render_client_->ReleaseBuffer(buffer_frames_, AUDCLNT_BUFFERFLAGS_SILENT);
        }

        hr = client_->Start();
        if (FAILED(hr)) {
            LogFail("IAudioClient::Start", hr);
            Close();
            return false;
        }
        last_endpoint_check_ = std::chrono::steady_clock::now();
        started_ = true;
        return true;
    }

    void Close() noexcept {
        if (started_ && client_) {
            (void)client_->Stop();
        }
        started_ = false;
        event_driven_ = false;
        software_convert_ = false;
        if (render_client_) { render_client_->Release(); render_client_ = nullptr; }
        if (client_) { client_->Release(); client_ = nullptr; }
        if (device_) { device_->Release(); device_ = nullptr; }
        if (enumerator_) { enumerator_->Release(); enumerator_ = nullptr; }
        if (buffer_event_) { ::CloseHandle(buffer_event_); buffer_event_ = nullptr; }
        active_device_id_.clear();
        buffer_frames_ = 0;
    }

    [[nodiscard]] bool is_open() const noexcept { return started_ && client_ && render_client_; }
    [[nodiscard]] std::uint32_t buffer_frames() const noexcept { return buffer_frames_; }
    [[nodiscard]] bool event_driven() const noexcept { return event_driven_; }
    [[nodiscard]] bool software_convert() const noexcept { return software_convert_; }

    [[nodiscard]] WasapiWaitResult WaitForBufferOrStop(HANDLE stop_event,
                                                       std::uint32_t timeout_ms) noexcept {
        if (!is_open()) return WasapiWaitResult::Error;
        if (!event_driven_ || !buffer_event_) {
            const DWORD poll_ms = std::min<DWORD>(timeout_ms, poll_interval_ms_);
            if (stop_event) {
                const DWORD wr = ::WaitForSingleObject(stop_event, poll_ms);
                if (wr == WAIT_OBJECT_0) return WasapiWaitResult::StopSignaled;
            } else {
                ::Sleep(poll_ms);
            }
            return WasapiWaitResult::BufferReady;
        }
        HANDLE handles[2] = {stop_event, buffer_event_};
        const DWORD wr = stop_event
                             ? ::WaitForMultipleObjects(2, handles, FALSE, timeout_ms)
                             : ::WaitForSingleObject(buffer_event_, timeout_ms);
        if (stop_event && wr == WAIT_OBJECT_0) return WasapiWaitResult::StopSignaled;
        if (wr == (stop_event ? (WAIT_OBJECT_0 + 1) : WAIT_OBJECT_0)) return WasapiWaitResult::BufferReady;
        if (wr == WAIT_TIMEOUT) return WasapiWaitResult::Timeout;
        return WasapiWaitResult::Error;
    }

    void SwitchToPollingFallback() noexcept {
        event_driven_ = false;
    }

    // Invokes fill_fn(dst_pcm, num_frames) -> true if rendered audio should play, false to emit silence.
    template <typename FillFn>
    [[nodiscard]] WasapiWaitResult PumpAvailable(FillFn&& fill_fn) {
        if (!is_open()) return WasapiWaitResult::Error;
        if (HasDefaultEndpointChanged()) {
            return WasapiWaitResult::DeviceLost;
        }
        UINT32 padding = 0;
        HRESULT hr = client_->GetCurrentPadding(&padding);
        if (IsDeviceLostHr(hr)) return WasapiWaitResult::DeviceLost;
        if (FAILED(hr)) return WasapiWaitResult::Error;
        if (padding >= buffer_frames_) return WasapiWaitResult::BufferReady;

        const UINT32 avail = buffer_frames_ - padding;
        BYTE* dst = nullptr;
        hr = render_client_->GetBuffer(avail, &dst);
        if (IsDeviceLostHr(hr)) return WasapiWaitResult::DeviceLost;
        if (FAILED(hr) || !dst) return WasapiWaitResult::Error;

        const bool keep_audio = software_convert_
            ? converter_.Render(reinterpret_cast<std::uint8_t*>(dst), static_cast<std::uint32_t>(avail), fill_fn)
            : fill_fn(reinterpret_cast<std::uint8_t*>(dst), static_cast<std::uint32_t>(avail));
        hr = render_client_->ReleaseBuffer(avail, keep_audio ? 0U : AUDCLNT_BUFFERFLAGS_SILENT);
        if (IsDeviceLostHr(hr)) return WasapiWaitResult::DeviceLost;
        return SUCCEEDED(hr) ? WasapiWaitResult::BufferReady : WasapiWaitResult::Error;
    }

private:
    static bool IsDeviceLostHr(HRESULT hr) noexcept {
        return hr == AUDCLNT_E_DEVICE_INVALIDATED ||
               hr == AUDCLNT_E_SERVICE_NOT_RUNNING ||
               hr == AUDCLNT_E_RESOURCES_INVALIDATED ||
               hr == AUDCLNT_E_ENDPOINT_CREATE_FAILED ||
               hr == AUDCLNT_E_UNSUPPORTED_FORMAT;
    }

    static std::wstring QueryDeviceId(IMMDevice* dev) noexcept {
        if (!dev) return {};
        LPWSTR raw_id = nullptr;
        if (FAILED(dev->GetId(&raw_id)) || !raw_id) return {};
        std::wstring out;
        try { out.assign(raw_id); } catch (...) {}
        ::CoTaskMemFree(raw_id);
        return out;
    }

    bool HasDefaultEndpointChanged() noexcept {
        if (!enumerator_ || active_device_id_.empty()) return false;
        const auto now = std::chrono::steady_clock::now();
        if (now - last_endpoint_check_ < std::chrono::milliseconds(1000)) return false;
        last_endpoint_check_ = now;
        IMMDevice* cur = nullptr;
        HRESULT hr = enumerator_->GetDefaultAudioEndpoint(eRender, endpoint_role_, &cur);
        if (FAILED(hr) || !cur) {
            const ERole alt = (endpoint_role_ == eConsole) ? eMultimedia : eConsole;
            hr = enumerator_->GetDefaultAudioEndpoint(eRender, alt, &cur);
        }
        if (FAILED(hr) || !cur) return true;
        const std::wstring cur_id = QueryDeviceId(cur);
        cur->Release();
        return !cur_id.empty() && cur_id != active_device_id_;
    }

    void BuildRequestedWaveFormat(WAVEFORMATEXTENSIBLE& wfxe) const noexcept {
        wfxe = WAVEFORMATEXTENSIBLE{};
        auto& wfx = wfxe.Format;
        wfx.nChannels = static_cast<WORD>(channels_);
        wfx.nSamplesPerSec = static_cast<DWORD>(sample_rate_);
        wfx.wBitsPerSample = static_cast<WORD>(BytesPerSample(format_) * 8U);
        wfx.nBlockAlign = static_cast<WORD>(wfx.nChannels * (wfx.wBitsPerSample / 8U));
        wfx.nAvgBytesPerSec = wfx.nSamplesPerSec * wfx.nBlockAlign;
        if (channels_ > 2) {
            static constexpr GUID kSubFormatPcm = {
                0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};
            static constexpr GUID kSubFormatFloat = {
                0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};
            wfx.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
            wfx.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
            wfxe.Samples.wValidBitsPerSample = wfx.wBitsPerSample;
            wfxe.dwChannelMask = DefaultChannelMask(channels_);
            wfxe.SubFormat = (format_ == kAAudioFormatPcmI16) ? kSubFormatPcm : kSubFormatFloat;
        } else {
            wfx.wFormatTag = (format_ == kAAudioFormatPcmI16) ? WAVE_FORMAT_PCM : WAVE_FORMAT_IEEE_FLOAT;
            wfx.cbSize = 0;
        }
    }

    bool TryInitClient(const WAVEFORMATEX* wfx,
                       bool use_event_callback,
                       bool use_autoconvert,
                       bool enable_sw_convert) {
        if (client_) { client_->Release(); client_ = nullptr; }
        if (buffer_event_) { ::CloseHandle(buffer_event_); buffer_event_ = nullptr; }

        HRESULT hr = device_->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                                       reinterpret_cast<void**>(&client_));
        if (FAILED(hr) || !client_) {
            last_init_hr_ = hr;
            return false;
        }

        REFERENCE_TIME def_period = 0;
        REFERENCE_TIME min_period = 0;
        if (FAILED(client_->GetDevicePeriod(&def_period, &min_period)) || def_period <= 0) {
            def_period = 100'000LL; // 10 ms fallback
        }
        const REFERENCE_TIME buf_duration = std::max<REFERENCE_TIME>(def_period * 4LL, 450'000LL);
        poll_interval_ms_ = static_cast<DWORD>(
            std::clamp<REFERENCE_TIME>(def_period / 20'000LL, 4LL, 10LL));

        DWORD flags = 0U;
        if (use_event_callback) flags |= AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        if (use_autoconvert) {
            flags |= AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        }

        hr = client_->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, buf_duration, 0, wfx, nullptr);
        if (FAILED(hr)) {
            last_init_hr_ = hr;
            client_->Release();
            client_ = nullptr;
            return false;
        }

        if (use_event_callback) {
            buffer_event_ = ::CreateEventW(nullptr, FALSE, FALSE, nullptr);
            if (!buffer_event_ || FAILED(hr = client_->SetEventHandle(buffer_event_))) {
                last_init_hr_ = FAILED(hr) ? hr : E_FAIL;
                if (buffer_event_) { ::CloseHandle(buffer_event_); buffer_event_ = nullptr; }
                client_->Release();
                client_ = nullptr;
                return false;
            }
        }

        event_driven_ = use_event_callback;
        software_convert_ = enable_sw_convert;
        return true;
    }

    bool TryInitMixFormat(bool use_event_callback) {
        IAudioClient* probe = nullptr;
        HRESULT hr = device_->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                                       reinterpret_cast<void**>(&probe));
        if (FAILED(hr) || !probe) {
            last_init_hr_ = hr;
            return false;
        }
        WAVEFORMATEX* mix = nullptr;
        hr = probe->GetMixFormat(&mix);
        probe->Release();
        if (FAILED(hr) || !mix) {
            last_init_hr_ = hr;
            return false;
        }
        const HostPcmSampleKind dst_kind = ParseWaveFormatSampleKind(mix);
        bool ok = false;
        if (dst_kind != HostPcmSampleKind::Unsupported) {
            converter_.Configure(sample_rate_, channels_, format_,
                                 static_cast<std::int32_t>(mix->nSamplesPerSec),
                                 static_cast<std::int32_t>(mix->nChannels), dst_kind);
            const bool same_fmt =
                (static_cast<std::int32_t>(mix->nSamplesPerSec) == sample_rate_) &&
                (static_cast<std::int32_t>(mix->nChannels) == channels_) &&
                ((format_ == kAAudioFormatPcmI16 && dst_kind == HostPcmSampleKind::Pcm16) ||
                 (format_ == kAAudioFormatPcmFloat && dst_kind == HostPcmSampleKind::Float32));
            ok = TryInitClient(mix, use_event_callback, false, !same_fmt);
        } else {
            last_init_hr_ = AUDCLNT_E_UNSUPPORTED_FORMAT;
        }
        ::CoTaskMemFree(mix);
        return ok;
    }

    static DWORD DefaultChannelMask(std::int32_t channels) noexcept {
        switch (channels) {
            case 1: return 0x4U;   // FC
            case 3: return 0x7U;   // FL|FR|FC
            case 4: return 0x33U;  // FL|FR|BL|BR
            case 5: return 0x37U;  // FL|FR|FC|BL|BR
            case 6: return 0x3FU;  // 5.1
            case 7: return 0x13FU; // 6.1
            case 8: return 0x63FU; // 7.1
            default: return 0x3U;  // FL|FR
        }
    }

    static void LogFail(const char* stage, HRESULT hr) noexcept {
        try {
            std::ostringstream oss;
            oss << "WASAPI " << stage << " failed (hr=0x" << std::hex << static_cast<std::uint32_t>(hr)
                << "); falling back to silent null-sink";
            log::Warn("AAudio", oss.str());
        } catch (...) {}
    }

    IMMDeviceEnumerator* enumerator_ = nullptr;
    IMMDevice* device_ = nullptr;
    IAudioClient* client_ = nullptr;
    IAudioRenderClient* render_client_ = nullptr;
    HANDLE buffer_event_ = nullptr;
    ERole endpoint_role_ = eConsole;
    std::wstring active_device_id_;
    std::chrono::steady_clock::time_point last_endpoint_check_{};
    HRESULT last_init_hr_ = E_FAIL;
    DWORD poll_interval_ms_ = 6U;
    std::uint32_t buffer_frames_ = 0;
    std::int32_t sample_rate_ = kDefaultSampleRate;
    std::int32_t channels_ = kDefaultChannelCount;
    std::int32_t format_ = kAAudioFormatPcmFloat;
    bool event_driven_ = false;
    bool software_convert_ = false;
    bool started_ = false;
    AdaptivePcmConverter converter_;
};

#else

class ScopedComMta {
public:
    [[nodiscard]] bool usable() const noexcept { return false; }
};

class ScopedAudioThreadPriority {};

class WasapiOutputSink {
public:
    [[nodiscard]] static bool HasAvailableRenderEndpoint() noexcept { return false; }
    [[nodiscard]] bool Open(std::int32_t, std::int32_t, std::int32_t) { return false; }
    void Close() noexcept {}
    [[nodiscard]] bool is_open() const noexcept { return false; }
    [[nodiscard]] std::uint32_t buffer_frames() const noexcept { return 0; }
};

#endif

} // namespace nemc::thunk::android::audio
