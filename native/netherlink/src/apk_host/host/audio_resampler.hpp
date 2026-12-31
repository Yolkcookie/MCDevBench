#pragma once

#include "apk.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <unordered_set>
#include <vector>

namespace apk::audio_detail {

inline constexpr int32_t kFormatPcmI16   = 1;
inline constexpr int32_t kFormatPcmFloat = 2;

enum class HostSampleKind : uint8_t {
    Unsupported = 0,
    Float32     = 1,
    Pcm16       = 2,
    Pcm24       = 3,
    Pcm32       = 4,
};

inline uint32_t bytesPerGuestSample(int32_t fmt) noexcept {
    return (fmt == kFormatPcmI16) ? 2U : 4U;
}

inline int32_t resolveFormat(int32_t fmt) noexcept {
    return (fmt == kFormatPcmI16) ? kFormatPcmI16 : kFormatPcmFloat;
}

inline uint32_t hostSampleBytes(HostSampleKind kind) noexcept {
    switch (kind) {
    case HostSampleKind::Float32: return 4U;
    case HostSampleKind::Pcm16: return 2U;
    case HostSampleKind::Pcm24: return 3U;
    case HostSampleKind::Pcm32: return 4U;
    default: return 0U;
    }
}

inline bool isAAudioSymbolName(string_view name) noexcept {
    if (name.starts_with("__nl_aaudio_")) return true;
    static const std::unordered_set<string_view> kSymbols = {
        "AAudio_createStreamBuilder",
        "AAudio_convertResultToText",
        "AAudio_convertStreamStateToText",
        "AAudioStreamBuilder_delete",
        "AAudioStreamBuilder_setDeviceId",
        "AAudioStreamBuilder_setSampleRate",
        "AAudioStreamBuilder_setChannelCount",
        "AAudioStreamBuilder_setSamplesPerFrame",
        "AAudioStreamBuilder_setFormat",
        "AAudioStreamBuilder_setSharingMode",
        "AAudioStreamBuilder_setDirection",
        "AAudioStreamBuilder_setBufferCapacityInFrames",
        "AAudioStreamBuilder_setFramesPerDataCallback",
        "AAudioStreamBuilder_setPerformanceMode",
        "AAudioStreamBuilder_setUsage",
        "AAudioStreamBuilder_setContentType",
        "AAudioStreamBuilder_setInputPreset",
        "AAudioStreamBuilder_setAllowedCapturePolicy",
        "AAudioStreamBuilder_setSessionId",
        "AAudioStreamBuilder_setPrivacySensitive",
        "AAudioStreamBuilder_setDataCallback",
        "AAudioStreamBuilder_setErrorCallback",
        "AAudioStreamBuilder_openStream",
        "AAudioStream_close",
        "AAudioStream_requestStart",
        "AAudioStream_requestPause",
        "AAudioStream_requestFlush",
        "AAudioStream_requestStop",
        "AAudioStream_getState",
        "AAudioStream_waitForStateChange",
        "AAudioStream_read",
        "AAudioStream_write",
        "AAudioStream_setBufferSizeInFrames",
        "AAudioStream_getBufferSizeInFrames",
        "AAudioStream_getFramesPerBurst",
        "AAudioStream_getBufferCapacityInFrames",
        "AAudioStream_getFramesPerDataCallback",
        "AAudioStream_getXRunCount",
        "AAudioStream_getSampleRate",
        "AAudioStream_getChannelCount",
        "AAudioStream_getSamplesPerFrame",
        "AAudioStream_getDeviceId",
        "AAudioStream_getFormat",
        "AAudioStream_getSharingMode",
        "AAudioStream_getPerformanceMode",
        "AAudioStream_getDirection",
        "AAudioStream_getFramesWritten",
        "AAudioStream_getFramesRead",
        "AAudioStream_getUsage",
        "AAudioStream_getContentType",
        "AAudioStream_getInputPreset",
        "AAudioStream_getAllowedCapturePolicy",
        "AAudioStream_getSessionId",
        "AAudioStream_isPrivacySensitive",
        "AAudioStream_getTimestamp",
    };
    return kSymbols.contains(name);
}

// 连续相位线性重采样与多声道/多位深自适应转换器（兼容不支持系统重采样或特殊采样率/声道的声卡端点）
class AdaptiveResampler {
public:
    static constexpr size_t kMaxSrcCh = 8U;

    void configure(
        int32_t        srcRate,
        int32_t        srcChannels,
        int32_t        srcFormat,
        int32_t        dstRate,
        int32_t        dstChannels,
        HostSampleKind dstKind
    ) noexcept {
        srcRate_        = std::clamp(srcRate, 8000, 192000);
        srcChannels_    = std::clamp(srcChannels, 1, int32_t(kMaxSrcCh));
        srcFormat_      = resolveFormat(srcFormat);
        dstRate_        = std::clamp(dstRate, 8000, 384000);
        dstChannels_    = std::clamp(dstChannels, 1, 16);
        dstKind_        = dstKind;
        step_           = double(srcRate_) / double(dstRate_);
        phase_          = 0.0;
        fifo_.clear();
        fifoReadFrames_ = 0;
        fifoFrames_     = 0;
    }

    template <typename PullFn>
    bool render(uint8_t* dstBytes, uint32_t dstFrames, PullFn&& pullFn) {
        if (!dstBytes || dstFrames == 0 || dstKind_ == HostSampleKind::Unsupported) return false;
        const uint32_t dstFrameBytes = uint32_t(dstChannels_) * hostSampleBytes(dstKind_);

        // 计算本次线性插值所需的最大源帧索引，确保 FIFO 始终保留未消费尾部帧实现零丢帧连续重采样
        const double   lastPos        = phase_ + double(dstFrames - 1U) * step_;
        const uint32_t requiredFrames = uint32_t(std::floor(lastPos)) + 2U;
        bool           pulledNonZero  = false;
        if (fifoFrames_ < requiredFrames) {
            const uint32_t toPull = requiredFrames - uint32_t(fifoFrames_);
            pulledNonZero         = pullAndAppend(toPull, pullFn);
        }

        std::array<float, kMaxSrcCh> f0{}, f1{}, cur{};
        double                       pos           = phase_;
        bool                         outputNonZero = false;
        for (uint32_t i = 0; i < dstFrames; ++i) {
            const uint32_t idx  = uint32_t(std::floor(pos));
            const float    frac = float(pos - double(idx));
            const uint32_t u0   = std::min<uint32_t>(idx, uint32_t(fifoFrames_ - 1U));
            const uint32_t u1   = std::min<uint32_t>(idx + 1U, uint32_t(fifoFrames_ - 1U));
            readFifoFrame(u0, f0);
            readFifoFrame(u1, f1);
            for (int c = 0; c < srcChannels_; ++c) {
                const float v = f0[size_t(c)] + (f1[size_t(c)] - f0[size_t(c)]) * frac;
                cur[size_t(c)] = v;
                if (std::fabs(v) > 1e-7f) outputNonZero = true;
            }
            encodeFrame(cur, dstBytes + size_t(i) * dstFrameBytes);
            pos += step_;
        }

        const double nextPos  = phase_ + double(dstFrames) * step_;
        const size_t consumed = std::min<size_t>(size_t(std::floor(nextPos)), fifoFrames_);
        fifoReadFrames_ += consumed;
        fifoFrames_ -= consumed;
        phase_ = nextPos - double(consumed);
        compactFifoIfNeeded();

        if (!pulledNonZero && !outputNonZero) {
            std::memset(dstBytes, 0, size_t(dstFrames) * dstFrameBytes);
            return false;
        }
        return true;
    }

private:
    template <typename PullFn>
    bool pullAndAppend(uint32_t frames, PullFn&& pullFn) {
        const size_t bytes = size_t(frames) * size_t(srcChannels_) * bytesPerGuestSample(srcFormat_);
        if (scratch_.size() < bytes) scratch_.resize(bytes);
        std::memset(scratch_.data(), 0, bytes);
        const bool nonZero = pullFn(scratch_.data(), frames);

        const size_t ch          = size_t(srcChannels_);
        const size_t writeOffset = (fifoReadFrames_ + fifoFrames_) * ch;
        const size_t needSamples = writeOffset + size_t(frames) * ch;
        if (fifo_.size() < needSamples) fifo_.resize(needSamples);

        std::array<float, kMaxSrcCh> tmp{};
        for (uint32_t i = 0; i < frames; ++i) {
            decodeFrame(i, tmp);
            std::memcpy(fifo_.data() + writeOffset + size_t(i) * ch, tmp.data(), ch * sizeof(float));
        }
        fifoFrames_ += frames;
        return nonZero;
    }

    void readFifoFrame(uint32_t relFrame, std::array<float, kMaxSrcCh>& out) const noexcept {
        const size_t ch   = size_t(srcChannels_);
        const size_t base = (fifoReadFrames_ + size_t(relFrame)) * ch;
        std::memcpy(out.data(), fifo_.data() + base, ch * sizeof(float));
    }

    void compactFifoIfNeeded() noexcept {
        if (fifoFrames_ == 0) {
            fifoReadFrames_ = 0;
            return;
        }
        if (fifoReadFrames_ >= 512U) {
            const size_t ch = size_t(srcChannels_);
            std::memmove(fifo_.data(), fifo_.data() + fifoReadFrames_ * ch, fifoFrames_ * ch * sizeof(float));
            fifoReadFrames_ = 0;
        }
    }

    void decodeFrame(uint32_t frameIdx, std::array<float, kMaxSrcCh>& out) const noexcept {
        const size_t base = size_t(frameIdx) * size_t(srcChannels_);
        if (srcFormat_ == kFormatPcmI16) {
            for (int c = 0; c < srcChannels_; ++c) {
                int16_t s = 0;
                std::memcpy(&s, scratch_.data() + (base + size_t(c)) * 2U, 2U);
                out[size_t(c)] = float(s) * (1.0f / 32768.0f);
            }
        } else {
            for (int c = 0; c < srcChannels_; ++c) {
                float s = 0.0f;
                std::memcpy(&s, scratch_.data() + (base + size_t(c)) * 4U, 4U);
                out[size_t(c)] = std::isfinite(s) ? std::clamp(s, -1.0f, 1.0f) : 0.0f;
            }
        }
    }

    float mapChannel(const std::array<float, kMaxSrcCh>& src, int dstCh) const noexcept {
        if (srcChannels_ == dstChannels_) return (dstCh < srcChannels_) ? src[size_t(dstCh)] : 0.0f;
        if (dstChannels_ == 1) return (srcChannels_ >= 2) ? 0.5f * (src[0] + src[1]) : src[0];
        if (srcChannels_ == 1) return (dstCh < 2) ? src[0] : 0.0f;
        if (srcChannels_ == 2 && dstChannels_ > 2) return (dstCh == 0) ? src[0] : (dstCh == 1 ? src[1] : 0.0f);
        return (dstCh < srcChannels_) ? src[size_t(dstCh)] : 0.0f;
    }

    static void writeSample(uint8_t* dst, HostSampleKind kind, float val) noexcept {
        const float clamped = std::isfinite(val) ? std::clamp(val, -1.0f, 1.0f) : 0.0f;
        switch (kind) {
        case HostSampleKind::Float32:
            std::memcpy(dst, &clamped, 4U);
            break;
        case HostSampleKind::Pcm16: {
            const auto v = int32_t(std::lrintf(clamped * 32767.0f));
            const auto s = int16_t(std::clamp(v, -32768, 32767));
            std::memcpy(dst, &s, 2U);
            break;
        }
        case HostSampleKind::Pcm24: {
            const auto v = std::clamp<int32_t>(int32_t(std::lrintf(clamped * 8388607.0f)), -8388608, 8388607);
            dst[0]       = uint8_t(v & 0xFF);
            dst[1]       = uint8_t((v >> 8) & 0xFF);
            dst[2]       = uint8_t((v >> 16) & 0xFF);
            break;
        }
        case HostSampleKind::Pcm32: {
            const auto v =
                int32_t(std::clamp<int64_t>(std::llround(double(clamped) * 2147483647.0), -2147483648LL, 2147483647LL));
            std::memcpy(dst, &v, 4U);
            break;
        }
        default:
            break;
        }
    }

    void encodeFrame(const std::array<float, kMaxSrcCh>& src, uint8_t* dst) const noexcept {
        const uint32_t sb = hostSampleBytes(dstKind_);
        for (int c = 0; c < dstChannels_; ++c) {
            writeSample(dst + size_t(c) * sb, dstKind_, mapChannel(src, c));
        }
    }

    int32_t                      srcRate_     = 48000;
    int32_t                      srcChannels_ = 2;
    int32_t                      srcFormat_   = kFormatPcmFloat;
    int32_t                      dstRate_     = 48000;
    int32_t                      dstChannels_ = 2;
    HostSampleKind               dstKind_     = HostSampleKind::Float32;
    double                       step_           = 1.0;
    double                       phase_          = 0.0;
    std::vector<float>           fifo_;
    size_t                       fifoReadFrames_ = 0;
    size_t                       fifoFrames_     = 0;
    std::vector<uint8_t>         scratch_;
};

inline bool convertPcmPreview(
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
    if (!srcBytes || srcFrames == 0 || !dstBytes || dstFrames == 0) return false;
    AdaptiveResampler conv;
    conv.configure(srcRate, srcChannels, srcFormat, dstRate, dstChannels, HostSampleKind(dstKind));
    const size_t srcFrameBytes = size_t(std::clamp(srcChannels, 1, 8)) * bytesPerGuestSample(resolveFormat(srcFormat));
    uint32_t     cursor        = 0;
    return conv.render(dstBytes, dstFrames, [&](uint8_t* out, uint32_t needFrames) {
        for (uint32_t i = 0; i < needFrames; ++i) {
            const uint32_t idx = cursor++ % srcFrames;
            std::memcpy(out + size_t(i) * srcFrameBytes, srcBytes + size_t(idx) * srcFrameBytes, srcFrameBytes);
        }
        return true;
    });
}

} // namespace apk::audio_detail
