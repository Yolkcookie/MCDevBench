#pragma once

#include "apk.hpp"

#include <cstdint>
#include <memory>

namespace apk {

class Host;

// 动态转译器音频运行状态统计（供单元测试与运行诊断读取）
struct AudioStats {
    uint64_t streamsOpened        = 0;
    uint64_t streamsStarted       = 0;
    uint64_t callbacksInvoked     = 0;
    uint64_t nonZeroCallbacks     = 0;
    uint64_t framesRendered       = 0;
    uint64_t wasapiStreamsStarted = 0;
    float    peakAmplitude        = 0.0f;
    bool     silentSink           = false;
};

// Android AAudio (libaaudio.so) + FMOD AudioDevice -> Windows WASAPI 多设备自适应音频输出引擎
class AudioEngine {
public:
    explicit AudioEngine(bool silentSink = false);
    ~AudioEngine();

    AudioEngine(const AudioEngine&)            = delete;
    AudioEngine& operator=(const AudioEngine&) = delete;

    // 判断符号是否属于 libaaudio.so 导出的 C ABI 或内部音频泵跳板
    static bool isAAudioSymbol(string_view name) noexcept;

    // 分发 AAudio NDK 函数与协作式 Guest 音频泵跳板
    Addr dispatch(Host& host, const string& name);

    // org/fmod/AudioDevice JNI 推流通道管理
    bool openPcmTrack(Addr receiver, int32_t channels, int32_t sampleRate);
    void writePcmTrackI16(Host& host, Addr receiver, const int16_t* samples, uint32_t frameCount);
    void closePcmTrack(Addr receiver) noexcept;

    // 停止并排空所有活跃音频流与宿主机 WASAPI 工作线程
    void stopAll() noexcept;

    AudioStats stats() const noexcept;

    // 独立暴露软件自适应重采样/多声道/多位深转换器供单元测试校验（dstKind: 1=Float32, 2=Pcm16, 3=Pcm24, 4=Pcm32）
    static bool convertPcmForTest(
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
    );

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace apk
