#include <SLES/OpenSLES.h>
#include <SLES/OpenSLES_Android.h>
#include <android/log.h>
#include <dlfcn.h>
#include <jni.h>
#include <link.h>
#include <sys/mman.h>
#include <sys/system_properties.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace {

constexpr const char* kTag          = "NetherLink";
constexpr const char* kJsCallSymbol = "Java_com_mojang_minecraftpe_MainActivity_nativeJsCall";

// 与引擎导出函数一致：MainActivity 实例方法 nativeJsCall(String message, Callback callback)
using JsCallFn = void (*)(JNIEnv*, jobject /*activity*/, jstring /*message*/, jobject /*callback*/);

std::atomic<JsCallFn> gJsCall{nullptr};

void throwJava(JNIEnv* env, const char* type, const std::string& message) {
    if (jclass klass = env->FindClass(type)) {
        env->ThrowNew(klass, message.c_str());
    }
}

// ============================================================================
// :game 进程内免权限零延迟 FMOD 音频镜像采集（AAudio 主路径 + OpenSL ES 兜底）与 IMA-ADPCM 编码
// ============================================================================

constexpr int kImaStepTable[89] = {
    7,     8,     9,     10,    11,    12,    13,    14,    16,    17,    19,    21,    23,    25,    28,
    31,    34,    37,    41,    45,    50,    55,    60,    66,    73,    80,    88,    97,    107,   118,
    130,   143,   157,   173,   190,   209,   230,   253,   279,   307,   337,   371,   408,   449,   494,
    544,   598,   658,   724,   796,   876,   963,   1060,  1166,  1282,  1411,  1552,  1707,  1878,  2066,
    2272,  2499,  2749,  3024,  3327,  3660,  4026,  4428,  4871,  5358,  5894,  6484,  7132,  7845,  8630,
    9493,  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
};

constexpr int kImaIndexTable[16] = {-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};

struct ImaChannelState {
    int predictor = 0;
    int stepIndex = 0;
};

uint8_t encodeImaNibble(int sample, ImaChannelState& st) {
    const int step = kImaStepTable[st.stepIndex];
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
    st.stepIndex = std::clamp(st.stepIndex + kImaIndexTable[code], 0, 88);
    return static_cast<uint8_t>(code & 0x0Fu);
}

constexpr std::size_t kAudioRingCapacityFrames = 16384; // ~341ms @ 48kHz
constexpr std::size_t kMaxAdpcmChunkFrames     = 960;   // ~20ms @ 48kHz

std::atomic<bool>      gAudioStreamActive{false};
std::atomic<uintptr_t> gHookedFmodBase{0};
std::atomic<uint64_t>  gAudioResetEpoch{0};
std::atomic_flag       gRingSpinLock = ATOMIC_FLAG_INIT;
std::mutex             gHookInstallMutex;

int16_t         gPcmRing[kAudioRingCapacityFrames * 2]{};
std::size_t     gRingReadPos            = 0;
std::size_t     gRingCount              = 0;
int             gRingSampleRate         = 48000;
uint64_t        gPollSeenResetEpoch     = 0;
ImaChannelState gImaLeft{};
ImaChannelState gImaRight{};
int             gTrailingSilencePackets = 0;

struct SpinGuard {
    SpinGuard() {
        while (gRingSpinLock.test_and_set(std::memory_order_acquire)) {
#if defined(__aarch64__)
            asm volatile("yield" ::: "memory");
#endif
        }
    }
    ~SpinGuard() { gRingSpinLock.clear(std::memory_order_release); }
};

enum class PcmSampleFormat {
    Int16,
    Float32,
    Int32,
};

std::atomic<bool> gLoggedFirstAAudioCapture{false};
std::atomic<bool> gLoggedFirstOpenSlCapture{false};
std::atomic<bool> gLoggedFirstAudioTrackCapture{false};

inline int16_t floatToInt16(float v) {
    const float clamped = std::clamp(v, -1.0f, 1.0f);
    return static_cast<int16_t>(std::lrintf(clamped * 32767.0f));
}

void pushMirroredAudioToRing(
    const void*     data,
    int32_t         frames,
    int             channels,
    int             sampleRate,
    PcmSampleFormat sampleFormat
) {
    if (!gAudioStreamActive.load(std::memory_order_relaxed) || data == nullptr || frames <= 0 || channels <= 0) {
        return;
    }

    int effectiveRate = sampleRate > 0 ? sampleRate : 48000;
    int decimate      = 1;
    while (effectiveRate > 48000 && (effectiveRate % 2) == 0) {
        effectiveRate /= 2;
        decimate *= 2;
    }
    if (effectiveRate > 65535) {
        effectiveRate = 48000;
    }

    const int32_t outFrames = frames / decimate;
    if (outFrames <= 0) {
        return;
    }

    SpinGuard guard;
    if (gRingSampleRate != effectiveRate) {
        gRingSampleRate = effectiveRate;
        gRingReadPos    = 0;
        gRingCount      = 0;
    }

    for (int32_t i = 0; i < outFrames; ++i) {
        const int32_t srcFrame = i * decimate;
        int16_t       left     = 0;
        int16_t       right    = 0;
        if (sampleFormat == PcmSampleFormat::Float32) {
            const auto* fp = static_cast<const float*>(data) + static_cast<std::size_t>(srcFrame) * channels;
            left           = floatToInt16(fp[0]);
            right          = channels >= 2 ? floatToInt16(fp[1]) : left;
        } else if (sampleFormat == PcmSampleFormat::Int32) {
            const auto* ip = static_cast<const int32_t*>(data) + static_cast<std::size_t>(srcFrame) * channels;
            left           = static_cast<int16_t>(ip[0] >> 16);
            right          = channels >= 2 ? static_cast<int16_t>(ip[1] >> 16) : left;
        } else {
            const auto* sp = static_cast<const int16_t*>(data) + static_cast<std::size_t>(srcFrame) * channels;
            left           = sp[0];
            right          = channels >= 2 ? sp[1] : left;
        }

        if (gRingCount >= kAudioRingCapacityFrames) {
            gRingReadPos = (gRingReadPos + 1) % kAudioRingCapacityFrames;
            --gRingCount;
        }
        const std::size_t writeIdx   = (gRingReadPos + gRingCount) % kAudioRingCapacityFrames;
        gPcmRing[writeIdx * 2]       = left;
        gPcmRing[writeIdx * 2 + 1]   = right;
        ++gRingCount;
    }
}

// ---- 1. AAudio 回调包装 ----
using DlsymFn                 = void* (*)(void* handle, const char* symbol);
using AAudioDataCallbackFn    = int32_t (*)(void* stream, void* userData, void* audioData, int32_t numFrames);
using AAudioSetDataCallbackFn = void (*)(void* builder, AAudioDataCallbackFn callback, void* userData);
using AAudioGetInt32Fn        = int32_t (*)(void* stream);

DlsymFn                 gRealDlsym               = nullptr;
AAudioSetDataCallbackFn gRealAAudioSetCallback   = nullptr;
AAudioGetInt32Fn        gAAudioGetSampleRate     = nullptr;
AAudioGetInt32Fn        gAAudioGetChannelCount   = nullptr;
AAudioGetInt32Fn        gAAudioGetFormat         = nullptr;

struct AAudioCallbackSlot {
    void*                builder      = nullptr;
    AAudioDataCallbackFn origCallback = nullptr;
    void*                origUserData = nullptr;
    void*                cachedStream = nullptr;
    int32_t              sampleRate   = 48000;
    int32_t              channels     = 2;
    int32_t              format       = 2; // AAUDIO_FORMAT_PCM_FLOAT = 2, PCM_I16 = 1
};

constexpr std::size_t kMaxAAudioSlots = 8;
AAudioCallbackSlot    gAAudioSlots[kMaxAAudioSlots]{};
std::atomic<uint32_t> gNextAAudioSlot{0};

int32_t wrappedAAudioDataCallback(void* stream, void* userData, void* audioData, int32_t numFrames) {
    auto* slot = static_cast<AAudioCallbackSlot*>(userData);
    if (slot == nullptr || slot->origCallback == nullptr) {
        return 1; // AAUDIO_CALLBACK_RESULT_STOP
    }
    const int32_t res = slot->origCallback(stream, slot->origUserData, audioData, numFrames);
    if (res == 0 && gAudioStreamActive.load(std::memory_order_relaxed) && audioData != nullptr && numFrames > 0) {
        if (slot->cachedStream != stream && stream != nullptr) {
            if (gAAudioGetSampleRate != nullptr) {
                const int32_t sr = gAAudioGetSampleRate(stream);
                if (sr >= 8000 && sr <= 192000) slot->sampleRate = sr;
            }
            if (gAAudioGetChannelCount != nullptr) {
                const int32_t ch = gAAudioGetChannelCount(stream);
                if (ch >= 1 && ch <= 8) slot->channels = ch;
            }
            if (gAAudioGetFormat != nullptr) {
                const int32_t fmt = gAAudioGetFormat(stream);
                if (fmt == 1 || fmt == 2 || fmt == 4) slot->format = fmt;
            }
            slot->cachedStream = stream;
        }
        if (!gLoggedFirstAAudioCapture.exchange(true, std::memory_order_relaxed)) {
            __android_log_print(
                ANDROID_LOG_INFO,
                kTag,
                "FMOD AAudio capture active: sr=%d ch=%d fmt=%d frames=%d",
                slot->sampleRate,
                slot->channels,
                slot->format,
                numFrames
            );
        }
        const PcmSampleFormat pcmFmt =
            slot->format == 1
                ? PcmSampleFormat::Int16
                : (slot->format == 4 ? PcmSampleFormat::Int32 : PcmSampleFormat::Float32);
        pushMirroredAudioToRing(
            audioData,
            numFrames,
            slot->channels,
            slot->sampleRate,
            pcmFmt
        );
    }
    return res;
}

void wrappedAAudioSetDataCallback(void* builder, AAudioDataCallbackFn callback, void* userData) {
    if (gRealAAudioSetCallback == nullptr) {
        return;
    }
    if (callback == nullptr) {
        gRealAAudioSetCallback(builder, nullptr, userData);
        return;
    }
    AAudioCallbackSlot* chosen = nullptr;
    for (auto& s : gAAudioSlots) {
        if (s.builder == builder) {
            chosen = &s;
            break;
        }
    }
    if (chosen == nullptr) {
        for (auto& s : gAAudioSlots) {
            if (s.origCallback == nullptr) {
                chosen = &s;
                break;
            }
        }
    }
    if (chosen == nullptr) {
        const uint32_t idx = gNextAAudioSlot.fetch_add(1, std::memory_order_relaxed) % kMaxAAudioSlots;
        chosen             = &gAAudioSlots[idx];
    }
    chosen->builder      = builder;
    chosen->origCallback = callback;
    chosen->origUserData = userData;
    chosen->cachedStream = nullptr;
    gRealAAudioSetCallback(builder, &wrappedAAudioDataCallback, chosen);
}

// ---- 2. OpenSL ES 回退路径包装 ----
using SlCreateEngineFn = SLresult (*)(
    SLObjectItf*             pEngine,
    SLuint32                 numOptions,
    const SLEngineOption*    pEngineOptions,
    SLuint32                 numInterfaces,
    const SLInterfaceID*     pInterfaceIds,
    const SLboolean*         pInterfaceRequired
);

SlCreateEngineFn gRealSlCreateEngine = nullptr;

struct SlPlayerTrackState {
    SLObjectItf                                        playerObj   = nullptr;
    const SLObjectItf_*                                origObjItf  = nullptr;
    SLObjectItf_                                       hookedObjItf{};
    SLAndroidSimpleBufferQueueItf                      bqSelf      = nullptr;
    const SLAndroidSimpleBufferQueueItf_*              origBqItf   = nullptr;
    SLAndroidSimpleBufferQueueItf_                     hookedBqItf{};
    int                                                sampleRate  = 48000;
    int                                                channels    = 2;
    bool                                               isFloat     = false;
};

constexpr std::size_t kMaxSlPlayers = 4;
SlPlayerTrackState    gSlPlayers[kMaxSlPlayers]{};
std::atomic<uint32_t> gNextSlPlayer{0};

SLObjectItf           gHookedEngineObj = nullptr;
const SLObjectItf_*   gOrigEngineObjItf = nullptr;
SLObjectItf_          gPatchedEngineObjItf{};
const SLEngineItf_*   gOrigEngineItf   = nullptr;
SLEngineItf_          gPatchedEngineItf{};

SLresult SLAPIENTRY hookedSlBqEnqueue(SLAndroidSimpleBufferQueueItf self, const void* pBuffer, SLuint32 size) {
    const SLAndroidSimpleBufferQueueItf_* origItf = nullptr;
    int  sr      = 48000;
    int  ch      = 2;
    bool isFloat = false;
    for (const auto& p : gSlPlayers) {
        if (p.bqSelf == self && p.origBqItf != nullptr) {
            origItf = p.origBqItf;
            sr      = p.sampleRate;
            ch      = p.channels;
            isFloat = p.isFloat;
            break;
        }
    }
    if (gAudioStreamActive.load(std::memory_order_relaxed) && pBuffer != nullptr && size > 0 && ch > 0) {
        const int bytesPerSample = isFloat ? 4 : 2;
        const int frames         = static_cast<int>(size) / (bytesPerSample * ch);
        if (frames > 0) {
            if (!gLoggedFirstOpenSlCapture.exchange(true, std::memory_order_relaxed)) {
                __android_log_print(
                    ANDROID_LOG_INFO,
                    kTag,
                    "FMOD OpenSL ES capture active: sr=%d ch=%d float=%d frames=%d",
                    sr,
                    ch,
                    isFloat ? 1 : 0,
                    frames
                );
            }
            pushMirroredAudioToRing(
                pBuffer,
                frames,
                ch,
                sr,
                isFloat ? PcmSampleFormat::Float32 : PcmSampleFormat::Int16
            );
        }
    }
    return origItf != nullptr ? origItf->Enqueue(self, pBuffer, size) : SL_RESULT_INTERNAL_ERROR;
}

SLresult SLAPIENTRY hookedSlPlayerGetInterface(SLObjectItf self, const SLInterfaceID iid, void* pInterface) {
    SlPlayerTrackState* slot = nullptr;
    for (auto& p : gSlPlayers) {
        if (p.playerObj == self && p.origObjItf != nullptr) {
            slot = &p;
            break;
        }
    }
    if (slot == nullptr) {
        return SL_RESULT_INTERNAL_ERROR;
    }
    const SLresult res = slot->origObjItf->GetInterface(self, iid, pInterface);
    if (res == SL_RESULT_SUCCESS && pInterface != nullptr && iid != nullptr) {
        // 匹配标准 SL_IID_ANDROIDSIMPLEBUFFERQUEUE (198e4940-c5d7-11df-a2a6-0002a5d5c51b)
        if (iid->time_low == 0x198e4940u && iid->time_mid == 0xc5d7u && iid->time_hi_and_version == 0x11dfu) {
            auto* bqPtr = static_cast<SLAndroidSimpleBufferQueueItf*>(pInterface);
            if (*bqPtr != nullptr && **bqPtr != &slot->hookedBqItf) {
                slot->bqSelf              = *bqPtr;
                slot->origBqItf           = **bqPtr;
                slot->hookedBqItf         = *slot->origBqItf;
                slot->hookedBqItf.Enqueue = &hookedSlBqEnqueue;
                *const_cast<const SLAndroidSimpleBufferQueueItf_**>(*bqPtr) = &slot->hookedBqItf;
                __android_log_print(ANDROID_LOG_INFO, kTag, "FMOD OpenSL ES buffer queue tap attached");
            }
        }
    }
    return res;
}

SLresult SLAPIENTRY hookedSlCreateAudioPlayer(
    SLEngineItf             self,
    SLObjectItf*            pPlayer,
    SLDataSource*           pAudioSrc,
    SLDataSink*             pAudioSnk,
    SLuint32                numInterfaces,
    const SLInterfaceID*    pInterfaceIds,
    const SLboolean*        pInterfaceRequired
) {
    if (gOrigEngineItf == nullptr) {
        return SL_RESULT_INTERNAL_ERROR;
    }
    const SLresult res = gOrigEngineItf->CreateAudioPlayer(
        self, pPlayer, pAudioSrc, pAudioSnk, numInterfaces, pInterfaceIds, pInterfaceRequired
    );
    if (res == SL_RESULT_SUCCESS && pPlayer != nullptr && *pPlayer != nullptr) {
        const uint32_t idx  = gNextSlPlayer.fetch_add(1, std::memory_order_relaxed) % kMaxSlPlayers;
        auto&          slot = gSlPlayers[idx];
        slot.playerObj      = *pPlayer;
        slot.origObjItf     = **pPlayer;
        slot.hookedObjItf   = *slot.origObjItf;
        slot.hookedObjItf.GetInterface = &hookedSlPlayerGetInterface;
        slot.sampleRate     = 48000;
        slot.channels       = 2;
        slot.isFloat        = false;
        if (pAudioSrc != nullptr && pAudioSrc->pFormat != nullptr) {
            const auto fmtType = *static_cast<const SLuint32*>(pAudioSrc->pFormat);
            if (fmtType == SL_DATAFORMAT_PCM) {
                const auto* pcm = static_cast<const SLDataFormat_PCM*>(pAudioSrc->pFormat);
                if (pcm->samplesPerSec >= 8000000u) {
                    slot.sampleRate = static_cast<int>(pcm->samplesPerSec / 1000u);
                }
                if (pcm->numChannels >= 1 && pcm->numChannels <= 8) {
                    slot.channels = static_cast<int>(pcm->numChannels);
                }
                slot.isFloat = (pcm->bitsPerSample == 32);
            } else if (fmtType == SL_ANDROID_DATAFORMAT_PCM_EX) {
                const auto* pcmEx = static_cast<const SLAndroidDataFormat_PCM_EX*>(pAudioSrc->pFormat);
                if (pcmEx->sampleRate >= 8000000u) {
                    slot.sampleRate = static_cast<int>(pcmEx->sampleRate / 1000u);
                }
                if (pcmEx->numChannels >= 1 && pcmEx->numChannels <= 8) {
                    slot.channels = static_cast<int>(pcmEx->numChannels);
                }
                slot.isFloat = (pcmEx->representation == SL_ANDROID_PCM_REPRESENTATION_FLOAT);
            }
        }
        *const_cast<const SLObjectItf_**>(*pPlayer) = &slot.hookedObjItf;
    }
    return res;
}

SLresult SLAPIENTRY hookedSlEngineGetInterface(SLObjectItf self, const SLInterfaceID iid, void* pInterface) {
    if (gOrigEngineObjItf == nullptr) {
        return SL_RESULT_INTERNAL_ERROR;
    }
    const SLresult res = gOrigEngineObjItf->GetInterface(self, iid, pInterface);
    if (res == SL_RESULT_SUCCESS && pInterface != nullptr && iid != nullptr) {
        // SL_IID_ENGINE GUID 前缀 0x8d97c260
        const auto* guidWords = reinterpret_cast<const uint32_t*>(iid);
        if (guidWords[0] == 0x8d97c260u) {
            auto* engPtr = static_cast<SLEngineItf*>(pInterface);
            if (*engPtr != nullptr && **engPtr != &gPatchedEngineItf) {
                gOrigEngineItf                      = **engPtr;
                gPatchedEngineItf                   = *gOrigEngineItf;
                gPatchedEngineItf.CreateAudioPlayer = &hookedSlCreateAudioPlayer;
                *const_cast<const SLEngineItf_**>(*engPtr) = &gPatchedEngineItf;
            }
        }
    }
    return res;
}

SLresult hookedSlCreateEngine(
    SLObjectItf*          pEngine,
    SLuint32              numOptions,
    const SLEngineOption* pEngineOptions,
    SLuint32              numInterfaces,
    const SLInterfaceID*  pInterfaceIds,
    const SLboolean*      pInterfaceRequired
) {
    if (gRealSlCreateEngine == nullptr) {
        return SL_RESULT_INTERNAL_ERROR;
    }
    const SLresult res = gRealSlCreateEngine(
        pEngine, numOptions, pEngineOptions, numInterfaces, pInterfaceIds, pInterfaceRequired
    );
    if (res == SL_RESULT_SUCCESS && pEngine != nullptr && *pEngine != nullptr && **pEngine != &gPatchedEngineObjItf) {
        gHookedEngineObj                  = *pEngine;
        gOrigEngineObjItf                 = **pEngine;
        gPatchedEngineObjItf              = *gOrigEngineObjItf;
        gPatchedEngineObjItf.GetInterface = &hookedSlEngineGetInterface;
        *const_cast<const SLObjectItf_**>(*pEngine) = &gPatchedEngineObjItf;
    }
    return res;
}

void* hookedFmodDlsym(void* handle, const char* symbol) {
    DlsymFn fn = gRealDlsym != nullptr ? gRealDlsym : &dlsym;
    void*   resolved = fn(handle, symbol);
    if (symbol == nullptr || resolved == nullptr) {
        return resolved;
    }
    if (std::strcmp(symbol, "AAudioStreamBuilder_setDataCallback") == 0) {
        gRealAAudioSetCallback = reinterpret_cast<AAudioSetDataCallbackFn>(resolved);
        if (gAAudioGetSampleRate == nullptr) {
            gAAudioGetSampleRate = reinterpret_cast<AAudioGetInt32Fn>(fn(handle, "AAudioStream_getSampleRate"));
        }
        if (gAAudioGetChannelCount == nullptr) {
            gAAudioGetChannelCount = reinterpret_cast<AAudioGetInt32Fn>(fn(handle, "AAudioStream_getChannelCount"));
        }
        if (gAAudioGetFormat == nullptr) {
            gAAudioGetFormat = reinterpret_cast<AAudioGetInt32Fn>(fn(handle, "AAudioStream_getFormat"));
        }
        __android_log_print(ANDROID_LOG_INFO, kTag, "FMOD AAudio stream callback tap attached");
        return reinterpret_cast<void*>(&wrappedAAudioSetDataCallback);
    }
    if (std::strcmp(symbol, "AAudioStream_getSampleRate") == 0) {
        gAAudioGetSampleRate = reinterpret_cast<AAudioGetInt32Fn>(resolved);
    } else if (std::strcmp(symbol, "AAudioStream_getChannelCount") == 0) {
        gAAudioGetChannelCount = reinterpret_cast<AAudioGetInt32Fn>(resolved);
    } else if (std::strcmp(symbol, "AAudioStream_getFormat") == 0) {
        gAAudioGetFormat = reinterpret_cast<AAudioGetInt32Fn>(resolved);
    } else if (std::strcmp(symbol, "slCreateEngine") == 0) {
        gRealSlCreateEngine = reinterpret_cast<SlCreateEngineFn>(resolved);
        return reinterpret_cast<void*>(&hookedSlCreateEngine);
    }
    return resolved;
}

bool patchGotSlot(void** slotAddr, void* replacement, void** outOriginal) {
    if (slotAddr == nullptr || replacement == nullptr) {
        return false;
    }
    const long      pageSize = sysconf(_SC_PAGESIZE);
    const uintptr_t pageMask = ~(static_cast<uintptr_t>(pageSize > 0 ? pageSize : 4096) - 1u);
    const uintptr_t pageBase = reinterpret_cast<uintptr_t>(slotAddr) & pageMask;
    if (mprotect(reinterpret_cast<void*>(pageBase), static_cast<std::size_t>(pageSize > 0 ? pageSize : 4096),
                 PROT_READ | PROT_WRITE) != 0) {
        __android_log_print(
            ANDROID_LOG_WARN,
            kTag,
            "patchGotSlot mprotect failed at %p (errno=%d)",
            static_cast<void*>(slotAddr),
            errno
        );
        return false;
    }
    if (outOriginal != nullptr && *outOriginal == nullptr && *slotAddr != replacement) {
        *outOriginal = *slotAddr;
    }
    *slotAddr = replacement;
    return true;
}

void scanRelaTableInFmod(
    ElfW(Addr)        baseAddr,
    uintptr_t         moduleStart,
    uintptr_t         moduleEnd,
    const ElfW(Rela)* rela,
    std::size_t       relaBytes,
    const ElfW(Sym)*  symtab,
    const char*       strtab,
    int&              patchedCount
) {
    if (rela == nullptr || symtab == nullptr || strtab == nullptr || relaBytes < sizeof(ElfW(Rela))) {
        return;
    }
    const std::size_t count = relaBytes / sizeof(ElfW(Rela));
    for (std::size_t i = 0; i < count; ++i) {
#if defined(__LP64__)
        const std::size_t symIdx = ELF64_R_SYM(rela[i].r_info);
#else
        const std::size_t symIdx = ELF32_R_SYM(rela[i].r_info);
#endif
        if (symIdx == 0) {
            continue;
        }
        const char* symName = strtab + symtab[symIdx].st_name;
        if (symName == nullptr || *symName == '\0') {
            continue;
        }
        auto** slot = reinterpret_cast<void**>(baseAddr + rela[i].r_offset);
        if (std::strcmp(symName, "dlsym") == 0) {
            void* orig = nullptr;
            if (patchGotSlot(slot, reinterpret_cast<void*>(&hookedFmodDlsym), &orig)) {
                if (gRealDlsym == nullptr) {
                    const auto origAddr = reinterpret_cast<uintptr_t>(orig);
                    const bool isUnresolvedPltStub =
                        orig == nullptr || (moduleEnd > moduleStart && origAddr >= moduleStart && origAddr < moduleEnd);
                    gRealDlsym = isUnresolvedPltStub ? &dlsym : reinterpret_cast<DlsymFn>(orig);
                }
                ++patchedCount;
            }
        } else if (std::strcmp(symName, "slCreateEngine") == 0) {
            // 先解析真实的 slCreateEngine 符号，避免未解析 PLT stub 导致覆写 GOT 后 gRealSlCreateEngine 保持为空而静音
            SlCreateEngineFn resolvedReal = gRealSlCreateEngine;
            if (resolvedReal == nullptr) {
                void* curSlot = *slot;
                const auto curAddr = reinterpret_cast<uintptr_t>(curSlot);
                const bool isStub =
                    curSlot == nullptr || curSlot == reinterpret_cast<void*>(&hookedSlCreateEngine)
                    || (moduleEnd > moduleStart && curAddr >= moduleStart && curAddr < moduleEnd);
                if (!isStub) {
                    resolvedReal = reinterpret_cast<SlCreateEngineFn>(curSlot);
                } else {
                    void* sym = dlsym(RTLD_DEFAULT, "slCreateEngine");
                    if (sym == nullptr || sym == reinterpret_cast<void*>(&hookedSlCreateEngine)) {
                        if (void* sles = dlopen("libOpenSLES.so", RTLD_NOW | RTLD_NOLOAD)) {
                            sym = dlsym(sles, "slCreateEngine");
                            dlclose(sles);
                        }
                    }
                    if (sym != nullptr && sym != reinterpret_cast<void*>(&hookedSlCreateEngine)) {
                        resolvedReal = reinterpret_cast<SlCreateEngineFn>(sym);
                    }
                }
            }
            if (resolvedReal != nullptr) {
                gRealSlCreateEngine = resolvedReal;
                if (patchGotSlot(slot, reinterpret_cast<void*>(&hookedSlCreateEngine), nullptr)) {
                    ++patchedCount;
                }
            }
        }
    }
}

void wrapPreResolvedFmodGlobals(const char* fmodPath, int& patchedCount) {
    if (fmodPath == nullptr || *fmodPath == '\0') {
        return;
    }
    void* handle = dlopen(fmodPath, RTLD_NOW | RTLD_NOLOAD);
    if (handle == nullptr) {
        return;
    }
    if (auto** srPtr = reinterpret_cast<AAudioGetInt32Fn*>(dlsym(handle, "so_AAudioStream_getSampleRate"));
        srPtr != nullptr && *srPtr != nullptr && gAAudioGetSampleRate == nullptr) {
        gAAudioGetSampleRate = *srPtr;
    }
    if (auto** chPtr = reinterpret_cast<AAudioGetInt32Fn*>(dlsym(handle, "so_AAudioStream_getChannelCount"));
        chPtr != nullptr && *chPtr != nullptr && gAAudioGetChannelCount == nullptr) {
        gAAudioGetChannelCount = *chPtr;
    }
    if (auto** fmtPtr = reinterpret_cast<AAudioGetInt32Fn*>(dlsym(handle, "so_AAudioStream_getFormat"));
        fmtPtr != nullptr && *fmtPtr != nullptr && gAAudioGetFormat == nullptr) {
        gAAudioGetFormat = *fmtPtr;
    }
    if (auto** setCbPtr =
            reinterpret_cast<AAudioSetDataCallbackFn*>(dlsym(handle, "so_AAudioStreamBuilder_setDataCallback"));
        setCbPtr != nullptr && *setCbPtr != nullptr && *setCbPtr != &wrappedAAudioSetDataCallback) {
        gRealAAudioSetCallback = *setCbPtr;
        *setCbPtr              = &wrappedAAudioSetDataCallback;
        ++patchedCount;
        __android_log_print(ANDROID_LOG_INFO, kTag, "FMOD pre-resolved AAudio callback pointer wrapped");
    }
    if (auto** slPtr = reinterpret_cast<SlCreateEngineFn*>(dlsym(handle, "so_slCreateEngine"));
        slPtr != nullptr && *slPtr != nullptr && *slPtr != &hookedSlCreateEngine) {
        gRealSlCreateEngine = *slPtr;
        *slPtr              = &hookedSlCreateEngine;
        ++patchedCount;
        __android_log_print(ANDROID_LOG_INFO, kTag, "FMOD pre-resolved slCreateEngine pointer wrapped");
    }
    dlclose(handle);
}

bool isRunningUnderEmulatorOrTranslation() {
    static std::atomic<int> cached{-1};
    const int cur = cached.load(std::memory_order_relaxed);
    if (cur >= 0) {
        return cur != 0;
    }
    char propBuf[PROP_VALUE_MAX]{};
    bool isEmu = false;
    if (__system_property_get("ro.boot.qemu", propBuf) > 0 && propBuf[0] == '1') {
        isEmu = true;
    } else if (__system_property_get("ro.kernel.qemu", propBuf) > 0 && propBuf[0] == '1') {
        isEmu = true;
    } else if (access("/system/lib64/libndk_translation.so", F_OK) == 0
               || access("/system/lib64/libhoudini.so", F_OK) == 0) {
        isEmu = true;
    }
    cached.store(isEmu ? 1 : 0, std::memory_order_relaxed);
    return isEmu;
}

void installFmodAudioTapIfLoaded() {
    if (isRunningUnderEmulatorOrTranslation()) {
        return;
    }
    std::lock_guard<std::mutex> installLock(gHookInstallMutex);
    dl_iterate_phdr(
        [](struct dl_phdr_info* info, size_t /*size*/, void* /*data*/) -> int {
            if (info == nullptr || info->dlpi_name == nullptr) {
                return 0;
            }
            const char* name = info->dlpi_name;
            const std::size_t len = std::strlen(name);
            constexpr const char* kTargetSuffix = "libfmod.so";
            constexpr std::size_t kSuffixLen    = 10;
            if (len < kSuffixLen || std::strcmp(name + (len - kSuffixLen), kTargetSuffix) != 0) {
                return 0;
            }
            if (len > kSuffixLen && name[len - kSuffixLen - 1] != '/') {
                return 0;
            }

            const uintptr_t base = static_cast<uintptr_t>(info->dlpi_addr);
            if (gHookedFmodBase.load(std::memory_order_acquire) == base && base != 0) {
                int extraWrapped = 0;
                wrapPreResolvedFmodGlobals(name, extraWrapped);
                return 1;
            }

            const ElfW(Dyn)* dynamicSec  = nullptr;
            uintptr_t        moduleStart = UINTPTR_MAX;
            uintptr_t        moduleEnd   = 0;
            for (int i = 0; i < info->dlpi_phnum; ++i) {
                const auto& ph = info->dlpi_phdr[i];
                if (ph.p_type == PT_LOAD) {
                    const uintptr_t segStart = static_cast<uintptr_t>(info->dlpi_addr + ph.p_vaddr);
                    const uintptr_t segEnd   = segStart + static_cast<uintptr_t>(ph.p_memsz);
                    moduleStart              = std::min(moduleStart, segStart);
                    moduleEnd                = std::max(moduleEnd, segEnd);
                } else if (ph.p_type == PT_DYNAMIC) {
                    dynamicSec = reinterpret_cast<const ElfW(Dyn)*>(info->dlpi_addr + ph.p_vaddr);
                }
            }
            if (moduleStart == UINTPTR_MAX) {
                moduleStart = 0;
            }
            if (dynamicSec == nullptr) {
                return 1;
            }

            const ElfW(Sym)*  symtab     = nullptr;
            const char*       strtab     = nullptr;
            const ElfW(Rela)* pltRela    = nullptr;
            std::size_t       pltRelaSz  = 0;
            const ElfW(Rela)* dynRela    = nullptr;
            std::size_t       dynRelaSz  = 0;

            auto resolveDynPtr = [addr = info->dlpi_addr](ElfW(Addr) val) -> uintptr_t {
                return val < addr ? static_cast<uintptr_t>(addr + val) : static_cast<uintptr_t>(val);
            };

            for (const ElfW(Dyn)* d = dynamicSec; d->d_tag != DT_NULL; ++d) {
                switch (d->d_tag) {
                    case DT_SYMTAB:
                        symtab = reinterpret_cast<const ElfW(Sym)*>(resolveDynPtr(d->d_un.d_ptr));
                        break;
                    case DT_STRTAB:
                        strtab = reinterpret_cast<const char*>(resolveDynPtr(d->d_un.d_ptr));
                        break;
                    case DT_JMPREL:
                        pltRela = reinterpret_cast<const ElfW(Rela)*>(resolveDynPtr(d->d_un.d_ptr));
                        break;
                    case DT_PLTRELSZ:
                        pltRelaSz = static_cast<std::size_t>(d->d_un.d_val);
                        break;
                    case DT_RELA:
                        dynRela = reinterpret_cast<const ElfW(Rela)*>(resolveDynPtr(d->d_un.d_ptr));
                        break;
                    case DT_RELASZ:
                        dynRelaSz = static_cast<std::size_t>(d->d_un.d_val);
                        break;
                    default:
                        break;
                }
            }

            int patched = 0;
            scanRelaTableInFmod(info->dlpi_addr, moduleStart, moduleEnd, pltRela, pltRelaSz, symtab, strtab, patched);
            scanRelaTableInFmod(info->dlpi_addr, moduleStart, moduleEnd, dynRela, dynRelaSz, symtab, strtab, patched);
            wrapPreResolvedFmodGlobals(name, patched);
            if (patched > 0) {
                gHookedFmodBase.store(base, std::memory_order_release);
                __android_log_print(ANDROID_LOG_INFO, kTag, "installed %d audio GOT tap(s) in %s", patched, name);
            }
            return 1;
        },
        nullptr
    );
}

} // namespace

// 引擎库已经由 dev 版 MainActivity 的静态初始化加载；这里只做 RTLD_NOLOAD 查找，不会重复加载。
extern "C" JNIEXPORT void JNICALL
Java_dev_netherlink_game_EngineBridge_nativeInitialize(JNIEnv* env, jclass, jstring enginePath) {
    const char* path = env->GetStringUTFChars(enginePath, nullptr);
    void*       handle = dlopen(path, RTLD_NOW | RTLD_NOLOAD);
    std::string pathCopy(path);
    env->ReleaseStringUTFChars(enginePath, path);
    if (handle == nullptr) {
        const char* error = dlerror();
        throwJava(env, "java/lang/UnsatisfiedLinkError",
                  "engine library is not loaded in this namespace: " + pathCopy + " (" + (error ? error : "?") + ")");
        return;
    }
    auto* symbol = reinterpret_cast<JsCallFn>(dlsym(handle, kJsCallSymbol));
    if (symbol == nullptr) {
        const char* error = dlerror();
        throwJava(env, "java/lang/UnsatisfiedLinkError",
                  std::string("engine does not export ") + kJsCallSymbol + " (" + (error ? error : "?") + ")");
        return;
    }
    gJsCall.store(symbol);
    __android_log_print(ANDROID_LOG_INFO, kTag, "engine Python bridge resolved from %s", pathCopy.c_str());
}

extern "C" JNIEXPORT void JNICALL Java_dev_netherlink_game_EngineBridge_nativeJsCall(
    JNIEnv* env, jclass, jobject activity, jstring message, jobject callback) {
    JsCallFn call = gJsCall.load();
    if (call == nullptr) {
        throwJava(env, "java/lang/IllegalStateException", "EngineBridge is not initialized");
        return;
    }
    call(env, activity, message, callback);
}

extern "C" JNIEXPORT void JNICALL Java_dev_netherlink_game_EngineBridge_nativeInstallAudioTap(JNIEnv*, jclass) {
    installFmodAudioTapIfLoaded();
}

extern "C" JNIEXPORT void JNICALL
Java_dev_netherlink_game_EngineBridge_nativeSetAudioStreamActive(JNIEnv*, jclass, jboolean active) {
    if (isRunningUnderEmulatorOrTranslation()) {
        gAudioStreamActive.store(false, std::memory_order_release);
        return;
    }
    const bool enable = (active == JNI_TRUE);
    if (enable) {
        installFmodAudioTapIfLoaded();
        SpinGuard guard;
        gRingReadPos = 0;
        gRingCount   = 0;
        // 通过原子代际号通知拉取线程在单线程内重置 ADPCM 编码器状态，避免跨线程无锁读写 gImaLeft/gImaRight
        gAudioResetEpoch.fetch_add(1, std::memory_order_release);
    }
    gAudioStreamActive.store(enable, std::memory_order_release);
}

extern "C" JNIEXPORT void JNICALL Java_dev_netherlink_game_EngineBridge_nativeMirrorPcm16(
    JNIEnv* env, jclass, jshortArray pcmData, jint numShorts, jint channels, jint sampleRate) {
    if (pcmData == nullptr || numShorts <= 0 || channels <= 0 || !gAudioStreamActive.load(std::memory_order_relaxed)) {
        return;
    }
    const jsize arrLen = env->GetArrayLength(pcmData);
    const jint  validShorts = std::min<jint>(numShorts, arrLen);
    const int32_t frames = static_cast<int32_t>(validShorts / channels);
    if (frames <= 0) {
        return;
    }
    if (!gLoggedFirstAudioTrackCapture.exchange(true, std::memory_order_relaxed)) {
        __android_log_print(
            ANDROID_LOG_INFO,
            kTag,
            "FMOD AudioDevice PCM16 capture active: sr=%d ch=%d frames=%d",
            static_cast<int>(sampleRate),
            static_cast<int>(channels),
            static_cast<int>(frames)
        );
    }
    constexpr jint kStackShorts = 4096;
    if (validShorts <= kStackShorts) {
        jshort stackBuf[kStackShorts];
        env->GetShortArrayRegion(pcmData, 0, validShorts, stackBuf);
        pushMirroredAudioToRing(stackBuf, frames, static_cast<int>(channels), static_cast<int>(sampleRate), PcmSampleFormat::Int16);
    } else {
        std::vector<jshort> heapBuf(static_cast<std::size_t>(validShorts));
        env->GetShortArrayRegion(pcmData, 0, validShorts, heapBuf.data());
        pushMirroredAudioToRing(heapBuf.data(), frames, static_cast<int>(channels), static_cast<int>(sampleRate), PcmSampleFormat::Int16);
    }
}

extern "C" JNIEXPORT jint JNICALL Java_dev_netherlink_game_EngineBridge_nativePollAudioAdpcm(
    JNIEnv* env, jclass, jbyteArray outBuf, jintArray outMeta) {
    if (outBuf == nullptr || outMeta == nullptr || !gAudioStreamActive.load(std::memory_order_relaxed)) {
        return 0;
    }

    int16_t     localPcm[kMaxAdpcmChunkFrames * 2];
    std::size_t popFrames  = 0;
    int         sampleRate = 48000;
    uint64_t    resetEpoch = 0;
    {
        SpinGuard guard;
        resetEpoch = gAudioResetEpoch.load(std::memory_order_acquire);
        sampleRate = gRingSampleRate > 0 ? gRingSampleRate : 48000;
        const std::size_t minFrames = sampleRate <= 24000 ? 480 : kMaxAdpcmChunkFrames;
        if (gRingCount < minFrames) {
            return 0;
        }
        popFrames = std::min<std::size_t>(gRingCount, kMaxAdpcmChunkFrames);
        for (std::size_t i = 0; i < popFrames; ++i) {
            const std::size_t idx = (gRingReadPos + i) % kAudioRingCapacityFrames;
            localPcm[i * 2]       = gPcmRing[idx * 2];
            localPcm[i * 2 + 1]   = gPcmRing[idx * 2 + 1];
        }
        gRingReadPos = (gRingReadPos + popFrames) % kAudioRingCapacityFrames;
        gRingCount -= popFrames;
    }

    if (resetEpoch != gPollSeenResetEpoch) {
        gPollSeenResetEpoch     = resetEpoch;
        gImaLeft                = {};
        gImaRight               = {};
        gTrailingSilencePackets = 0;
    }

    bool allZero = true;
    for (std::size_t i = 0; i < popFrames * 2; ++i) {
        if (localPcm[i] != 0) {
            allZero = false;
            break;
        }
    }
    if (allZero) {
        if (gTrailingSilencePackets >= 2) {
            gImaLeft  = {};
            gImaRight = {};
            return 0;
        }
        ++gTrailingSilencePackets;
    } else {
        gTrailingSilencePackets = 0;
    }

    const jsize neededBytes = static_cast<jsize>(8 + popFrames);
    if (env->GetArrayLength(outBuf) < neededBytes || env->GetArrayLength(outMeta) < 3) {
        return 0;
    }

    uint8_t encoded[8 + kMaxAdpcmChunkFrames];
    encoded[0] = static_cast<uint8_t>(gImaLeft.predictor & 0xFF);
    encoded[1] = static_cast<uint8_t>((gImaLeft.predictor >> 8) & 0xFF);
    encoded[2] = static_cast<uint8_t>(gImaLeft.stepIndex & 0xFF);
    encoded[3] = 0;
    encoded[4] = static_cast<uint8_t>(gImaRight.predictor & 0xFF);
    encoded[5] = static_cast<uint8_t>((gImaRight.predictor >> 8) & 0xFF);
    encoded[6] = static_cast<uint8_t>(gImaRight.stepIndex & 0xFF);
    encoded[7] = 0;

    for (std::size_t i = 0; i < popFrames; ++i) {
        const uint8_t codeL = encodeImaNibble(localPcm[i * 2], gImaLeft);
        const uint8_t codeR = encodeImaNibble(localPcm[i * 2 + 1], gImaRight);
        encoded[8 + i]      = static_cast<uint8_t>(codeL | (codeR << 4));
    }

    env->SetByteArrayRegion(outBuf, 0, neededBytes, reinterpret_cast<const jbyte*>(encoded));
    const jint metaVals[3] = {static_cast<jint>(sampleRate), 2, static_cast<jint>(popFrames)};
    env->SetIntArrayRegion(outMeta, 0, 3, metaVals);
    return neededBytes;
}
