#include "runtime.hpp"
#include "daemon_bridge.hpp"
#include "silent_packs.hpp"
#include "graphics.hpp"
#include "window.hpp"
#include <iostream>
#include <thread>
#include <windows.h>

namespace {
    // 开启 1ms 系统高精度定时器分辨率，防止协作式调度器短睡眠被默认 15.6ms 时钟粒度放大
    class ScopedHighResTimer {
    public:
        ScopedHighResTimer() noexcept {
            winmm_ = LoadLibraryExW(L"winmm.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
            if (winmm_) {
                beginFn_ = reinterpret_cast<PeriodFn>(GetProcAddress(winmm_, "timeBeginPeriod"));
                endFn_   = reinterpret_cast<PeriodFn>(GetProcAddress(winmm_, "timeEndPeriod"));
                if (beginFn_ && endFn_ && beginFn_(1U) == 0U) {
                    active_ = true;
                }
            }
        }
        ~ScopedHighResTimer() noexcept {
            if (active_ && endFn_) (void)endFn_(1U);
            if (winmm_) FreeLibrary(winmm_);
        }
        ScopedHighResTimer(const ScopedHighResTimer&)            = delete;
        ScopedHighResTimer& operator=(const ScopedHighResTimer&) = delete;

    private:
        using PeriodFn  = UINT(WINAPI*)(UINT);
        HMODULE  winmm_ = nullptr;
        PeriodFn beginFn_ = nullptr;
        PeriodFn endFn_   = nullptr;
        bool     active_  = false;
    };

    // Only the guest lanes opt in. Leave ANGLE and JIT compilers alone.
    apk::PerformancePool preferPerformanceCores() {
        THREAD_POWER_THROTTLING_STATE qos{
            THREAD_POWER_THROTTLING_CURRENT_VERSION,
            THREAD_POWER_THROTTLING_EXECUTION_SPEED,
            0
        };
        if (SetThreadInformation(GetCurrentThread(), ThreadPowerThrottling, &qos, sizeof(qos)))
            std::cout << "guest_thread=HighQoS" << std::endl;
        ULONG count{};
        if (!GetThreadSelectedCpuSets(GetCurrentThread(), nullptr, 0, &count) || count) return {};
        if (!GetProcessDefaultCpuSets(GetCurrentProcess(), nullptr, 0, &count) || count) return {};
        ULONG bytes{};
        GetSystemCpuSetInformation(nullptr, 0, &bytes, GetCurrentProcess(), 0);
        if (!bytes) return {};
        std::vector<BYTE> buffer(bytes);
        if (!GetSystemCpuSetInformation(
                reinterpret_cast<PSYSTEM_CPU_SET_INFORMATION>(buffer.data()),
                bytes,
                &bytes,
                GetCurrentProcess(),
                0
            ))
            return {};
        unsigned                                   best = 0, lowest = UINT_MAX;
        std::vector<apk::PerformancePool::Logical> cores;
        for (ULONG pos = 0; pos < bytes;) {
            auto info = reinterpret_cast<PSYSTEM_CPU_SET_INFORMATION>(buffer.data() + pos);
            if (!info->Size) return {};
            pos += info->Size;
            if (info->Type != CpuSetInformation) continue;
            auto& spec = info->CpuSet;
            if (spec.Allocated && !spec.AllocatedToTargetProcess) continue;
            auto tier = unsigned(spec.EfficiencyClass);
            lowest    = std::min(lowest, tier);
            if (tier > best) {
                cores.clear();
                best = tier;
            }
            if (tier == best) cores.push_back({spec.Id, spec.Group, spec.CoreIndex});
        }
        if (best <= lowest || cores.empty()) return {};
        auto pool = apk::PerformancePool::from(std::move(cores));
        if (!SetThreadSelectedCpuSets(GetCurrentThread(), pool.ids.data(), ULONG(pool.ids.size()))) return {};
        std::cout << "preferred_cpus=" << pool.ids.size() << std::endl;
        return pool;
    }

    unsigned resolveAdaptiveParallelLanes() noexcept {
        const unsigned hw = std::thread::hardware_concurrency();
        if (hw >= 4u) return nldyn::maxLanes; // 3 路并行（渲染 + 服务端 + 区块/音频）
        return 2u;
    }

    void saveBitmap(const std::filesystem::path& path, apk::Bytes pixels, int w, int h, bool bottomUp) {
        if (pixels.size() != size_t(w) * h * 4) throw std::runtime_error("no frame captured");
        for (size_t i = 0; i < pixels.size(); i += 4) std::swap(pixels[i], pixels[i + 2]);
        BITMAPINFOHEADER info{};
        info.biSize      = sizeof(info);
        info.biWidth     = w;
        info.biHeight    = bottomUp ? h : -h;
        info.biPlanes    = 1;
        info.biBitCount  = 32;
        info.biSizeImage = DWORD(pixels.size());
        BITMAPFILEHEADER header{};
        header.bfType    = 0x4d42;
        header.bfOffBits = sizeof(header) + sizeof(info);
        header.bfSize    = header.bfOffBits + info.biSizeImage;
        auto file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file == INVALID_HANDLE_VALUE) throw std::runtime_error("cannot create new frame file");
        auto emit = [&](const void* bytes, DWORD size) {
            DWORD written = 0;
            return WriteFile(file, bytes, size, &written, nullptr) && written == size;
        };
        bool ok = emit(&header, sizeof(header)) && emit(&info, sizeof(info)) && emit(pixels.data(), info.biSizeImage);
        CloseHandle(file);
        if (!ok) throw std::runtime_error("cannot write frame");
    }
} // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc < 3) {
        std::cerr
            << "usage: nl_apk_host engine APK [--activity | --angle DIR [--window] [--hidden] "
               "[--multi-jit | --dual-jit | --jit-lanes 1..3] [--pair-relock] [--native-readers] "
               "[--native-weak-lock] [--pgo train|warm|use] [--swap-interval 0|1] [--data-root DIR] "
               "[--ticks N | --until-rpc | --until-world | --until-hud [--bench-frames N [--profile-jit]]]] "
               "[--jit-cache DIR] [--jit-workers 1..4] [--frame FILE.bmp] | "
               "serve APK --angle DIR --data-root DIR --agent-home DIR [--world-id ID] [--jit-cache DIR] "
               "[--multi-jit | --dual-jit | --jit-lanes 1..3] [--jit-workers 1..4] [--pair-relock] "
               "[--native-weak-lock] [--native-readers] [--no-audio] [--hidden] [--swap-interval 0|1] | "
               "smoke APK [--frame FILE.bmp]\n";
        return 2;
    }
    bool live = false;
    try {
        const std::wstring_view profile  = argv[1];
        bool                    activity = false, hasTicks = false;
        std::filesystem::path   angle, frame, dataRoot, agentHome;
        std::string             worldId = "mcdev_default";
        bool                    windowed = false, hiddenWindow = false, noAudio = false;
        bool                    profileJit = false, nativeReaders = false, weakLock = false, pairRelock = false;
        bool                    pairRelockExplicit = false, weakLockExplicit = false;
        apk::PgoMode            pgo      = apk::PgoMode::off;
        int                     interval = -1;
        unsigned                lanes = 0, workers = 0, ticks = 32, samples = 0;
        std::string             goal;
        const wchar_t*          cache = nullptr;
        auto wideToUtf8 = [](std::wstring_view w) -> std::string {
            if (w.empty()) return {};
            const int sz = WideCharToMultiByte(CP_UTF8, 0, w.data(), int(w.size()), nullptr, 0, nullptr, nullptr);
            if (sz <= 0) return {};
            std::string s(size_t(sz), '\0');
            WideCharToMultiByte(CP_UTF8, 0, w.data(), int(w.size()), s.data(), sz, nullptr, nullptr);
            return s;
        };
        for (int i = 3; i < argc; i++) {
            std::wstring_view arg = argv[i];
            if (arg == L"--window") windowed = true;
            else if (arg == L"--hidden") hiddenWindow = true;
            else if (arg == L"--no-audio") noAudio = true;
            else if (arg == L"--profile-jit") profileJit = true;
            else if (arg == L"--native-readers") nativeReaders = true;
            else if (arg == L"--native-weak-lock") {
                weakLock         = true;
                weakLockExplicit = true;
            } else if (arg == L"--pair-relock") {
                pairRelock         = true;
                pairRelockExplicit = true;
            } else if (arg == L"--pgo") {
                if (++i >= argc || pgo != apk::PgoMode::off) throw std::runtime_error("expected --pgo train|warm|use once");
                std::wstring_view mode = argv[i];
                if (mode == L"train") pgo = apk::PgoMode::train;
                else if (mode == L"warm") pgo = apk::PgoMode::warm;
                else if (mode == L"use") pgo = apk::PgoMode::use;
                else throw std::runtime_error("expected --pgo train|warm|use");
            } else if (arg == L"--multi-jit" || arg == L"--dual-jit" || arg == L"--jit-lanes") {
                if (lanes) throw std::runtime_error("specify the execution lane count only once");
                if (arg == L"--multi-jit") lanes = resolveAdaptiveParallelLanes();
                else if (arg == L"--dual-jit") lanes = 2;
                else {
                    if (++i >= argc) throw std::runtime_error("missing --jit-lanes value");
                    std::wstring_view value = argv[i];
                    if (value.size() != 1 || value[0] < L'1' || value[0] > wchar_t(L'0' + nldyn::maxLanes))
                        throw std::runtime_error("expected --jit-lanes 1..3");
                    lanes = unsigned(value[0] - L'0');
                }
            } else if (arg == L"--jit-workers" && i + 1 < argc) {
                std::wstring_view value = argv[++i];
                if (workers || value.size() != 1 || value[0] < L'1' || value[0] > L'4')
                    throw std::runtime_error("expected --jit-workers 1..4 once");
                workers = unsigned(value[0] - L'0');
            } else if (arg == L"--swap-interval" && i + 1 < argc) {
                std::wstring_view value = argv[++i];
                if (interval != -1 || (value != L"0" && value != L"1"))
                    throw std::runtime_error("expected --swap-interval 0 or 1");
                interval = value == L"0" ? 0 : 1;
            } else if (arg == L"--activity") activity = true;
            else if (arg == L"--jit-cache" && i + 1 < argc) cache = argv[++i];
            else if (arg == L"--data-root" && i + 1 < argc) dataRoot = argv[++i];
            else if (arg == L"--agent-home" && i + 1 < argc) agentHome = argv[++i];
            else if (arg == L"--world-id" && i + 1 < argc) worldId = wideToUtf8(argv[++i]);
            else if (arg == L"--until-rpc" || arg == L"--until-world" || arg == L"--until-hud") {
                if (!goal.empty()) throw std::runtime_error("specify only one --until option");
                goal = arg == L"--until-rpc" ? "rpc" : arg == L"--until-world" ? "world" : "hud";
            } else if (arg == L"--angle" && i + 1 < argc) angle = argv[++i];
            else if (arg == L"--frame" && i + 1 < argc) frame = argv[++i];
            else if (arg == L"--bench-frames" && i + 1 < argc) {
                std::wstring_view value = argv[++i];
                if (samples || value.empty() || value.find_first_not_of(L"0123456789") != value.npos)
                    throw std::runtime_error("invalid --bench-frames");
                samples = std::stoul(argv[i]);
                if (!samples || samples > 2400) throw std::runtime_error("frame budget must be 1..2400");
            } else if (arg == L"--ticks" && i + 1 < argc) {
                std::wstring_view number = argv[++i];
                if (hasTicks || number.empty() || number.find_first_not_of(L"0123456789") != number.npos)
                    throw std::runtime_error("invalid --ticks");
                ticks    = std::stoul(argv[i]);
                hasTicks = true;
            } else throw std::runtime_error("unexpected option");
        }
        if (!lanes) lanes = 1;
        if (profile == L"serve") {
            if (angle.empty() || dataRoot.empty() || agentHome.empty())
                throw std::runtime_error("serve requires --angle DIR --data-root DIR --agent-home DIR");
            // 多路并行默认启用 2 个后台 JIT 编译线程与 pairRelock，全模式默认启用弱指针提升快路径（校验 SHA-256 精确匹配才生效）
            if (!workers) workers = (lanes >= 2 && std::thread::hardware_concurrency() >= 4u) ? 2u : 1u;
            if (!pairRelockExplicit) pairRelock = (lanes >= 2);
            if (!weakLockExplicit) weakLock = true;
            ScopedHighResTimer highResTimer;
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            if (cache) std::filesystem::create_directories(cache);
            std::filesystem::create_directories(dataRoot);
            std::filesystem::create_directories(agentHome);
            apk::Graphics graphics(angle, false, 0, true, interval, cache, hiddenWindow);
            if (auto* w = graphics.nativeWindow()) {
                w->setLaneCount(lanes);
                w->setLoadingStage(
                    L"\x9636\x6bb5 1/4",
                    L"\x6b63\x5728\x89e3\x6790\x5e76\x6302\x8f7d\x5f00\x53d1\x8005 APK \x8d44\x6e90\x5305...",
                    L"\x6b63\x5728\x8bfb\x53d6 APK \x5f52\x6863\x76ee\x5f55\x7d22\x5f15\x4e0e\x51c6\x5907\x8d44\x6e90\x5c42...",
                    1,
                    4
                );
            }
            apk::Archive     archive(argv[2]);
            apk::SilentPacks silent(archive);
            apk::Source&     serveSource = noAudio ? static_cast<apk::Source&>(silent) : static_cast<apk::Source&>(archive);
            if (auto* w = graphics.nativeWindow()) {
                w->setLoadingStage(
                    L"\x9636\x6bb5 2/4",
                    L"\x6b63\x5728\x901a\x8fc7 ARM64\x2192x64 \x52a8\x6001\x8f6c\x8bd1\x52a0\x8f7d\x6e38\x620f\x5f15\x64ce...",
                    L"\x6b63\x5728\x8f7d\x5165 libminecraftpe.so \x5e76\x521d\x59cb\x5316 Dynarmic JIT \x8f6c\x8bd1\x5668\x4e0e\x6307\x4ee4\x7f13\x5b58\uff08\x9996\x6b21\x542f\x52a8\x8017\x65f6\x8f83\x4e45\uff09...",
                    2,
                    4
                );
            }
            apk::Host host(serveSource, cache, lanes, workers, weakLock, noAudio);
            host.pairRelock = pairRelock;
            if (auto* w = graphics.nativeWindow()) {
                w->setLoadingStage(
                    L"\x9636\x6bb5 2/4",
                    L"\x6b63\x5728\x6302\x8f7d\x8f6c\x8bd1\x5668\x6c99\x76d2\x6587\x4ef6\x7cfb\x7edf...",
                    L"\x6b63\x5728\x7ed1\x5b9a\x9879\x76ee\x884c\x4e3a\x5305\u3001\x8d44\x6e90\x5305\u3001\x811a\x672c\x4e0e\x672c\x5730\x5b58\x6863\x76ee\x5f55...",
                    2,
                    4
                );
            }
            host.mount(apk::diskStorage(serveSource, dataRoot, noAudio));
            host.performancePool = preferPerformanceCores();
            apk::ServeOptions serveOpts;
            serveOpts.agentHome   = agentHome;
            serveOpts.dataRoot    = dataRoot;
            serveOpts.worldId     = worldId;
            serveOpts.startParked = hiddenWindow;
            return apk::runServeSession(host, graphics, serveOpts);
        }
        if (profile != L"engine" && profile != L"smoke") throw std::runtime_error("unknown profile");
        if (profile == L"smoke" && (activity || !angle.empty()))
            throw std::runtime_error("smoke uses its own software surface");
        if (angle.empty()
            && (windowed || interval >= 0 || hasTicks || !goal.empty() || (profile == L"engine" && !frame.empty())))
            throw std::runtime_error("rendering requires --angle DIR");
        if ((activity && !angle.empty()) || (hasTicks && !goal.empty()))
            throw std::runtime_error("conflicting run targets");
        if (pgo != apk::PgoMode::off && (angle.empty() || !cache || profileJit))
            throw std::runtime_error("--pgo requires --angle and --jit-cache and cannot be combined with --profile-jit");
        if (windowed && !hasTicks && goal.empty()) {
            live = !samples;
            goal = live ? "live" : "hud";
        }
        if (pgo == apk::PgoMode::train && !samples) throw std::runtime_error("--pgo train requires --bench-frames");
        if (profileJit && !samples) throw std::runtime_error("--profile-jit requires --bench-frames");
        if (pairRelock && lanes < 2) throw std::runtime_error("--pair-relock requires at least two JIT lanes");
        if (lanes > 1 && goal != "hud" && !live)
            throw std::runtime_error("parallel execution needs --until-hud or live window");
        if (live && !frame.empty()) throw std::runtime_error("use --until-hud or --ticks N for a window screenshot");
        if (samples && goal != "hud") throw std::runtime_error("--bench-frames requires --until-hud");
        if (!goal.empty()) ticks = 4096;
        if (!ticks || ticks > 4096) throw std::runtime_error("bad tick limit");
        if (!workers) workers = 1;
        if (windowed) SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        ScopedHighResTimer    highResTimer;
        std::filesystem::path codeCache;
        if (cache) {
            std::filesystem::create_directories(cache);
            if (pgo == apk::PgoMode::warm || pgo == apk::PgoMode::use) {
                codeCache = std::filesystem::path(cache) / (pgo == apk::PgoMode::use ? L"pgo-use" : L"pgo-warm");
                std::filesystem::create_directories(codeCache);
            }
        }
        auto             start = std::chrono::steady_clock::now();
        apk::Archive     archive(argv[2]);
        apk::SilentPacks silent(archive);
        const bool       muteEngineAudio = noAudio || !windowed;
        apk::Source&     source          = (profile == L"engine" && muteEngineAudio) ? static_cast<apk::Source&>(silent)
                                                                                     : static_cast<apk::Source&>(archive);
        apk::Host        host(source, codeCache.empty() ? cache : codeCache.c_str(), lanes, workers, weakLock, muteEngineAudio);
        host.pairRelock = pairRelock;
        if (profileJit) host.hotspots = std::make_unique<apk::Hotspots>();
        if (pgo != apk::PgoMode::off) host.pgo = std::make_unique<apk::PgoSession>(pgo, cache);
        if (!dataRoot.empty()) {
            std::filesystem::create_directories(dataRoot);
            host.mount(apk::diskStorage(source, dataRoot, muteEngineAudio));
        }
        auto graphics = angle.empty()
                          ? nullptr
                          : std::make_unique<apk::Graphics>(
                                angle, !frame.empty(), samples, windowed, interval, cache, hiddenWindow
                            );
        if (graphics) {
            if (auto* w = graphics->nativeWindow()) w->setLaneCount(lanes);
            host.performancePool = preferPerformanceCores();
            std::cout << "jit_workers=" << workers << " jit_lanes=" << lanes << std::endl;
        }
        if (profile == L"engine") host.engine(activity, graphics.get(), ticks, goal, nativeReaders);
        else {
            host.render();
            std::cout << "frame=" << apk::smokeWidth << "x" << apk::smokeHeight << " bytes=" << host.frame.size()
                      << "\n";
            if (host.frame[2] != 100 || host.frame.back() != 255 || host.frame[host.frame.size() - 4] != 255)
                throw std::runtime_error("unexpected software frame");
        }
        if (!frame.empty()) {
            if (graphics)
                saveBitmap(frame, std::move(graphics->rgba), graphics->capturedWidth, graphics->capturedHeight, true);
            else saveBitmap(frame, std::move(host.frame), apk::smokeWidth, apk::smokeHeight, false);
        }
        if (samples) graphics->report();
        if (host.hotspots) host.reportHotspots();
        if (host.pgo && host.pgo->sampler) host.saveTraining();
        auto stats = host.stats();
        std::cout << "compiled=" << stats[0] << " optimized=" << stats[1] << " restored=" << stats[2]
                  << " cache_errors=" << stats[4]
                  << " seconds=" << std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count()
                  << '\n';
        return 0;
    } catch (const apk::WindowClosed&) {
        std::cout << (live ? "window closed" : "run interrupted by window close") << std::endl;
        return live ? 0 : 1;
    } catch (const std::exception& e) {
        std::cerr << "blocked: " << e.what() << "\n";
        return 1;
    }
}
