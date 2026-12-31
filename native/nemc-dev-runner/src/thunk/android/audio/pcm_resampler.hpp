// SPDX-License-Identifier: Apache-2.0
// Zero-dependency fractional linear PCM resampler, channel mapper, and bit-depth converter.
// Enables fallback playback on WASAPI devices whose native mix format differs from guest audio.
#pragma once

#include "thunk/android/audio/aaudio_types.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <mmreg.h>
#endif

namespace nemc::thunk::android::audio {

enum class HostPcmSampleKind : std::uint8_t {
    Unsupported = 0,
    Float32 = 1,
    Pcm16 = 2,
    Pcm24 = 3,
    Pcm32 = 4,
};

[[nodiscard]] inline std::uint32_t HostSampleBytes(HostPcmSampleKind kind) noexcept {
    switch (kind) {
        case HostPcmSampleKind::Float32: return 4U;
        case HostPcmSampleKind::Pcm16: return 2U;
        case HostPcmSampleKind::Pcm24: return 3U;
        case HostPcmSampleKind::Pcm32: return 4U;
        default: return 0U;
    }
}

#ifdef _WIN32
[[nodiscard]] inline HostPcmSampleKind ParseWaveFormatSampleKind(const WAVEFORMATEX* wfx) noexcept {
    if (!wfx || wfx->nChannels < 1 || wfx->nChannels > 16 ||
        wfx->nSamplesPerSec < 8000 || wfx->nSamplesPerSec > 384000) {
        return HostPcmSampleKind::Unsupported;
    }
    WORD tag = wfx->wFormatTag;
    if (tag == WAVE_FORMAT_EXTENSIBLE) {
        if (wfx->cbSize < (sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX))) {
            return HostPcmSampleKind::Unsupported;
        }
        const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(wfx);
        static constexpr GUID kGuidPcm = {
            0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};
        static constexpr GUID kGuidFloat = {
            0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};
        if (std::memcmp(&ext->SubFormat, &kGuidFloat, sizeof(GUID)) == 0) {
            tag = WAVE_FORMAT_IEEE_FLOAT;
        } else if (std::memcmp(&ext->SubFormat, &kGuidPcm, sizeof(GUID)) == 0) {
            tag = WAVE_FORMAT_PCM;
        } else {
            return HostPcmSampleKind::Unsupported;
        }
    }
    if (tag == WAVE_FORMAT_IEEE_FLOAT && wfx->wBitsPerSample == 32) {
        return (wfx->nBlockAlign == wfx->nChannels * 4U)
                   ? HostPcmSampleKind::Float32
                   : HostPcmSampleKind::Unsupported;
    }
    if (tag == WAVE_FORMAT_PCM) {
        if (wfx->wBitsPerSample == 16 && wfx->nBlockAlign == wfx->nChannels * 2U) {
            return HostPcmSampleKind::Pcm16;
        }
        if (wfx->wBitsPerSample == 24 && wfx->nBlockAlign == wfx->nChannels * 3U) {
            return HostPcmSampleKind::Pcm24;
        }
        if (wfx->wBitsPerSample == 32 && wfx->nBlockAlign == wfx->nChannels * 4U) {
            return HostPcmSampleKind::Pcm32;
        }
    }
    return HostPcmSampleKind::Unsupported;
}
#endif

class AdaptivePcmConverter {
public:
    static constexpr std::size_t kMaxSrcChannels = 8U;

    void Configure(std::int32_t src_rate,
                   std::int32_t src_channels,
                   std::int32_t src_aaudio_format,
                   std::int32_t dst_rate,
                   std::int32_t dst_channels,
                   HostPcmSampleKind dst_kind) noexcept {
        src_rate_ = std::clamp(src_rate, 8000, 192000);
        src_channels_ = std::clamp(src_channels, 1, static_cast<std::int32_t>(kMaxSrcChannels));
        src_format_ = ResolveFormat(src_aaudio_format);
        dst_rate_ = std::clamp(dst_rate, 8000, 384000);
        dst_channels_ = std::clamp(dst_channels, 1, 16);
        dst_kind_ = dst_kind;
        step_ = static_cast<double>(src_rate_) / static_cast<double>(dst_rate_);
        phase_ = 0.0;
        fifo_.clear();
        fifo_read_frames_ = 0;
        fifo_frames_ = 0;
    }

    // Pulls the required source frames via pull_src_fn(uint8_t* src_buf, uint32_t src_frames) -> bool
    // and writes converted/resampled frames into dst_bytes (dst_frames * dst_channels * dst_sample_bytes).
    template <typename PullSrcFn>
    [[nodiscard]] bool Render(std::uint8_t* dst_bytes,
                              std::uint32_t dst_frames,
                              PullSrcFn&& pull_src_fn) {
        if (!dst_bytes || dst_frames == 0 || dst_kind_ == HostPcmSampleKind::Unsupported) {
            return false;
        }
        const std::uint32_t dst_frame_bytes =
            static_cast<std::uint32_t>(dst_channels_) * HostSampleBytes(dst_kind_);

        // 始终按真实步进量拉取完整源帧并缓存在持久化 FIFO 中，杜绝首帧静音减速及多抽尾部帧丢失
        const double last_pos = phase_ + static_cast<double>(dst_frames - 1U) * step_;
        const auto required_frames = static_cast<std::uint32_t>(std::floor(last_pos)) + 2U;
        bool pulled_nonzero = false;
        if (fifo_frames_ < required_frames) {
            const auto to_pull = required_frames - static_cast<std::uint32_t>(fifo_frames_);
            pulled_nonzero = PullAndAppend(to_pull, pull_src_fn);
        }

        std::array<float, kMaxSrcChannels> f0{};
        std::array<float, kMaxSrcChannels> f1{};
        std::array<float, kMaxSrcChannels> interp{};
        double pos = phase_;
        bool output_nonzero = false;

        for (std::uint32_t i = 0; i < dst_frames; ++i) {
            const auto idx = static_cast<std::uint32_t>(std::floor(pos));
            const float frac = static_cast<float>(pos - static_cast<double>(idx));
            const auto u0 = std::min<std::uint32_t>(idx, static_cast<std::uint32_t>(fifo_frames_ - 1U));
            const auto u1 = std::min<std::uint32_t>(idx + 1U, static_cast<std::uint32_t>(fifo_frames_ - 1U));
            ReadFifoFrame(u0, f0);
            ReadFifoFrame(u1, f1);
            for (int c = 0; c < src_channels_; ++c) {
                const float v =
                    f0[static_cast<std::size_t>(c)] +
                    (f1[static_cast<std::size_t>(c)] - f0[static_cast<std::size_t>(c)]) * frac;
                interp[static_cast<std::size_t>(c)] = v;
                if (std::fabs(v) > 1e-7f) output_nonzero = true;
            }
            EncodeDstFrame(interp, dst_bytes + static_cast<std::size_t>(i) * dst_frame_bytes);
            pos += step_;
        }

        const double next_pos = phase_ + static_cast<double>(dst_frames) * step_;
        const auto consumed = std::min<std::size_t>(
            static_cast<std::size_t>(std::floor(next_pos)), fifo_frames_);
        fifo_read_frames_ += consumed;
        fifo_frames_ -= consumed;
        phase_ = next_pos - static_cast<double>(consumed);
        CompactFifoIfNeeded();

        if (!pulled_nonzero && !output_nonzero) {
            std::memset(dst_bytes, 0, static_cast<std::size_t>(dst_frames) * dst_frame_bytes);
            return false;
        }
        return true;
    }

private:
    template <typename PullSrcFn>
    bool PullAndAppend(std::uint32_t frames, PullSrcFn&& pull_src_fn) {
        const std::size_t bytes = static_cast<std::size_t>(frames) *
                                  static_cast<std::size_t>(src_channels_) *
                                  BytesPerSample(src_format_);
        if (scratch_.size() < bytes) scratch_.resize(bytes);
        std::memset(scratch_.data(), 0, bytes);
        const bool any_nonzero = pull_src_fn(scratch_.data(), frames);

        const auto ch = static_cast<std::size_t>(src_channels_);
        const std::size_t write_offset = (fifo_read_frames_ + fifo_frames_) * ch;
        const std::size_t need_samples = write_offset + static_cast<std::size_t>(frames) * ch;
        if (fifo_.size() < need_samples) fifo_.resize(need_samples);

        std::array<float, kMaxSrcChannels> tmp{};
        for (std::uint32_t i = 0; i < frames; ++i) {
            DecodeSrcFrame(i, tmp);
            std::memcpy(fifo_.data() + write_offset + static_cast<std::size_t>(i) * ch,
                        tmp.data(), ch * sizeof(float));
        }
        fifo_frames_ += frames;
        return any_nonzero;
    }

    void ReadFifoFrame(std::uint32_t rel_frame,
                       std::array<float, kMaxSrcChannels>& out) const noexcept {
        const auto ch = static_cast<std::size_t>(src_channels_);
        const std::size_t base = (fifo_read_frames_ + static_cast<std::size_t>(rel_frame)) * ch;
        std::memcpy(out.data(), fifo_.data() + base, ch * sizeof(float));
    }

    void CompactFifoIfNeeded() noexcept {
        if (fifo_frames_ == 0) {
            fifo_read_frames_ = 0;
            return;
        }
        if (fifo_read_frames_ >= 512U) {
            const auto ch = static_cast<std::size_t>(src_channels_);
            std::memmove(fifo_.data(), fifo_.data() + fifo_read_frames_ * ch,
                         fifo_frames_ * ch * sizeof(float));
            fifo_read_frames_ = 0;
        }
    }

    void DecodeSrcFrame(std::uint32_t frame_idx,
                        std::array<float, kMaxSrcChannels>& out) const noexcept {
        const std::size_t base =
            static_cast<std::size_t>(frame_idx) * static_cast<std::size_t>(src_channels_);
        if (src_format_ == kAAudioFormatPcmI16) {
            for (int c = 0; c < src_channels_; ++c) {
                std::int16_t s = 0;
                std::memcpy(&s, scratch_.data() + (base + static_cast<std::size_t>(c)) * 2U, 2U);
                out[static_cast<std::size_t>(c)] = static_cast<float>(s) * (1.0f / 32768.0f);
            }
        } else {
            for (int c = 0; c < src_channels_; ++c) {
                float s = 0.0f;
                std::memcpy(&s, scratch_.data() + (base + static_cast<std::size_t>(c)) * 4U, 4U);
                out[static_cast<std::size_t>(c)] = std::isfinite(s) ? std::clamp(s, -1.0f, 1.0f) : 0.0f;
            }
        }
    }

    [[nodiscard]] float MapChannel(const std::array<float, kMaxSrcChannels>& src,
                                   int dst_ch) const noexcept {
        if (src_channels_ == dst_channels_) {
            return (dst_ch < src_channels_) ? src[static_cast<std::size_t>(dst_ch)] : 0.0f;
        }
        if (dst_channels_ == 1) {
            if (src_channels_ >= 2) return 0.5f * (src[0] + src[1]);
            return src[0];
        }
        if (src_channels_ == 1) {
            return (dst_ch < 2) ? src[0] : 0.0f;
        }
        if (src_channels_ == 2 && dst_channels_ > 2) {
            if (dst_ch == 0) return src[0];
            if (dst_ch == 1) return src[1];
            return 0.0f;
        }
        if (dst_ch < src_channels_) return src[static_cast<std::size_t>(dst_ch)];
        return 0.0f;
    }

    static void WriteSample(std::uint8_t* dst, HostPcmSampleKind kind, float val) noexcept {
        const float clamped = std::isfinite(val) ? std::clamp(val, -1.0f, 1.0f) : 0.0f;
        switch (kind) {
            case HostPcmSampleKind::Float32: {
                std::memcpy(dst, &clamped, 4U);
                break;
            }
            case HostPcmSampleKind::Pcm16: {
                const auto v = static_cast<std::int32_t>(std::lrintf(clamped * 32767.0f));
                const auto s = static_cast<std::int16_t>(std::clamp(v, -32768, 32767));
                std::memcpy(dst, &s, 2U);
                break;
            }
            case HostPcmSampleKind::Pcm24: {
                const auto v = std::clamp<std::int32_t>(
                    static_cast<std::int32_t>(std::lrintf(clamped * 8388607.0f)),
                    -8388608, 8388607);
                dst[0] = static_cast<std::uint8_t>(v & 0xFF);
                dst[1] = static_cast<std::uint8_t>((v >> 8) & 0xFF);
                dst[2] = static_cast<std::uint8_t>((v >> 16) & 0xFF);
                break;
            }
            case HostPcmSampleKind::Pcm32: {
                const double scaled = static_cast<double>(clamped) * 2147483647.0;
                const auto v = static_cast<std::int32_t>(
                    std::clamp<std::int64_t>(std::llround(scaled), -2147483648LL, 2147483647LL));
                std::memcpy(dst, &v, 4U);
                break;
            }
            default:
                break;
        }
    }

    void EncodeDstFrame(const std::array<float, kMaxSrcChannels>& src,
                        std::uint8_t* dst) const noexcept {
        const std::uint32_t sb = HostSampleBytes(dst_kind_);
        for (int c = 0; c < dst_channels_; ++c) {
            WriteSample(dst + static_cast<std::size_t>(c) * sb, dst_kind_, MapChannel(src, c));
        }
    }

    std::int32_t src_rate_ = kDefaultSampleRate;
    std::int32_t src_channels_ = kDefaultChannelCount;
    std::int32_t src_format_ = kAAudioFormatPcmFloat;
    std::int32_t dst_rate_ = kDefaultSampleRate;
    std::int32_t dst_channels_ = kDefaultChannelCount;
    HostPcmSampleKind dst_kind_ = HostPcmSampleKind::Float32;
    double step_ = 1.0;
    double phase_ = 0.0;
    std::vector<float> fifo_;
    std::size_t fifo_read_frames_ = 0;
    std::size_t fifo_frames_ = 0;
    std::vector<std::uint8_t> scratch_;
};

} // namespace nemc::thunk::android::audio
