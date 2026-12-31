#include "runtime.hpp"
#include "graphics.hpp"
#include "window.hpp"
#include <windows.h>
#include <bcrypt.h>
#include <algorithm>
#include <bit>
#include <cctype>
#include <cmath>
#include <cstring>
#include <format>
#include <iostream>
#include <thread>

namespace apk {
    namespace {
        using guest::Operation;
        const std::unordered_map<string, Operation> fast{
            {"memcpy", Operation::copy},
            {"memmove", Operation::copy},
            {"memset", Operation::fill},
            {"memcmp", Operation::compare},
            {"memchr", Operation::find},
            {"strlen", Operation::length},
            {"strcmp", Operation::strings},
            {"strncmp", Operation::prefix},
            {"strcpy", Operation::string_copy},
            {"strncpy", Operation::padded_copy},
            {"strrchr", Operation::last_char},
            {"atof", Operation::parse_double},
            {"__strlen_chk", Operation::checked_length},
            {"__memcpy_chk", Operation::checked_copy},
            {"__memmove_chk", Operation::checked_copy},
            {"__memset_chk", Operation::checked_fill},
            {"fmodf", Operation::remainder_float},
            {"sincosf", Operation::sincos_float},
            {"atan2f", Operation::atan2_float},
            {"sinf", Operation::sin_float},
            {"cosf", Operation::cos_float},
            {"asinf", Operation::asin_float},
            {"acosf", Operation::acos_float},
            {"tanf", Operation::tan_float},
            {"atanf", Operation::atan_float},
            {"powf", Operation::pow_float},
            {"ldexpf", Operation::scale_float},
            {"expf", Operation::exp_float},
            {"exp2f", Operation::exp2_float},
            {"logf", Operation::log_float},
            {"log2f", Operation::log2_float},
            {"log10f", Operation::log10_float},
            {"sqrtf", Operation::sqrt_float},
            {"floorf", Operation::floor_float},
            {"ceilf", Operation::ceil_float},
            {"fabsf", Operation::fabs_float},
            {"modff", Operation::modf_float},
            {"frexpf", Operation::frexp_float},
            {"fmod", Operation::remainder_double},
            {"sincos", Operation::sincos_double},
            {"atan2", Operation::atan2_double},
            {"sin", Operation::sin_double},
            {"cos", Operation::cos_double},
            {"asin", Operation::asin_double},
            {"acos", Operation::acos_double},
            {"tan", Operation::tan_double},
            {"atan", Operation::atan_double},
            {"pow", Operation::pow_double},
            {"ldexp", Operation::scale_double},
            {"exp", Operation::exp_double},
            {"exp2", Operation::exp2_double},
            {"log", Operation::log_double},
            {"log2", Operation::log2_double},
            {"log10", Operation::log10_double},
            {"sqrt", Operation::sqrt_double},
            {"floor", Operation::floor_double},
            {"ceil", Operation::ceil_double},
            {"fabs", Operation::fabs_double},
            {"modf", Operation::modf_double},
            {"frexp", Operation::frexp_double}
        };
        enum class Native : uint32_t {
            self = 1,
            specific,
            lock,
            unlock,
            tryLock,
            ndkTryLock,
            duplicateString,
            alignedAllocation,
            reallocate,
            semWait,
            semPost,
            getEnv,
            jniIdentity,
            jniZero,
            steadyClock,
            systemClock,
            allocate,
            release,
            profiler,
            disconnected,
            errLocation,
            clock,
            timeOfDay,
            broadcast,
            signal,
            caret,
            timeSeconds,
            findChar,
            readLock,
            readUnlock,
        };
        const std::unordered_map<string, Native> nativeImports{
            {"gettid", Native::self},
            {"pthread_self", Native::self},
            {"pthread_getspecific", Native::specific},
            {"pthread_mutex_lock", Native::lock},
            {"pthread_mutex_unlock", Native::unlock},
            {"pthread_mutex_trylock", Native::tryLock},
            {"strdup", Native::duplicateString},
            {"posix_memalign", Native::alignedAllocation},
            {"realloc", Native::reallocate},
            {"sem_post", Native::semPost},
            {"vm:6", Native::getEnv},
            {"jni:15", Native::jniZero},
            {"jni:19", Native::jniZero},
            {"jni:20", Native::jniIdentity},
            {"jni:50", Native::caret},
            {"time", Native::timeSeconds},
            {"strchr", Native::findChar},
            {"sem_wait", Native::semWait},
            {"sem_trywait", Native::semWait},
            {"ndk:try_lock", Native::ndkTryLock},
            {"ndk:read_lock", Native::readLock},
            {"ndk:read_unlock", Native::readUnlock},
            {"ndk:steady_clock", Native::steadyClock},
            {"ndk:system_clock", Native::systemClock},
            {"malloc", Native::allocate},
            {"free", Native::release},
            {"__errno", Native::errLocation},
            {"_ZN5tracy11GetProfilerEv", Native::profiler},
            {"___tracy_connected", Native::disconnected},
            {"clock_gettime", Native::clock},
            {"gettimeofday", Native::timeOfDay},
            {"pthread_cond_broadcast", Native::broadcast},
            {"pthread_cond_signal", Native::signal}
        };
        using GLScalar = Graphics::Scalar;
        const std::unordered_map<string, GLScalar> graphicsImports{
            {"glBindTexture", GLScalar::texture},
            {"glBindBuffer", GLScalar::buffer},
            {"glTexParameteri", GLScalar::parameter},
            {"glUniform1i", GLScalar::uniform},
            {"glActiveTexture", GLScalar::active},
            {"glUseProgram", GLScalar::program},
            {"glEnable", GLScalar::enable},
            {"glDisable", GLScalar::disable},
            {"glBindVertexArray", GLScalar::vao},
            {"glEnableVertexAttribArray", GLScalar::enableAttrib},
            {"glDisableVertexAttribArray", GLScalar::disableAttrib},
            {"glBlendFunc", GLScalar::blendFunc},
            {"glBlendEquationSeparate", GLScalar::blendEqSeparate},
            {"glFrontFace", GLScalar::frontFace},
            {"glBindRenderbuffer", GLScalar::bindRenderbuffer},
            {"glStencilMaskSeparate", GLScalar::stencilMaskSeparate}
        };
        // 注意：故意不包含 pthread_setname_np，确保捕获 Guest 线程名以识别本地 Server Thread 并赋予高优先级
        bool isNoopZeroPthread(string_view n) noexcept {
            return n == "pthread_mutex_init" || n == "pthread_mutex_destroy" || n == "pthread_cond_init"
                || n == "pthread_cond_destroy" || n == "pthread_mutexattr_init" || n == "pthread_mutexattr_settype"
                || n == "pthread_mutexattr_destroy" || n == "pthread_condattr_init" || n == "pthread_condattr_setclock"
                || n == "pthread_condattr_destroy" || n == "pthread_attr_init" || n == "pthread_attr_destroy"
                || n == "pthread_attr_setdetachstate" || n == "pthread_attr_setstacksize" || n == "pthread_detach"
                || n == "pthread_rwlock_init" || n == "pthread_rwlock_rdlock" || n == "pthread_rwlock_wrlock"
                || n == "pthread_rwlock_tryrdlock" || n == "pthread_rwlock_trywrlock" || n == "pthread_rwlock_unlock"
                || n == "pthread_rwlock_destroy";
        }
        bool containsIgnoreCase(string_view hay, string_view needle) noexcept {
            if (needle.empty() || hay.size() < needle.size()) return false;
            for (size_t i = 0; i + needle.size() <= hay.size(); ++i) {
                bool ok = true;
                for (size_t j = 0; j < needle.size(); ++j) {
                    if (std::tolower(static_cast<unsigned char>(hay[i + j]))
                        != std::tolower(static_cast<unsigned char>(needle[j]))) {
                        ok = false;
                        break;
                    }
                }
                if (ok) return true;
            }
            return false;
        }
        // 与 NEMC-Dev-Runner 对齐的基岩版服务端线程命名识别规则
        bool isServerThreadName(string_view raw) noexcept {
            if (raw.empty()) return false;
            if (raw.size() == 6 && containsIgnoreCase(raw, "server")) return true;
            return containsIgnoreCase(raw, "serverinst") || containsIgnoreCase(raw, "server thread")
                || containsIgnoreCase(raw, "serverthread") || containsIgnoreCase(raw, "server_thread")
                || containsIgnoreCase(raw, "mc_server") || containsIgnoreCase(raw, "mcserver");
        }
        uint64_t capacity(size_t size) {
            auto step = size <= 4096 ? 16ull : 1ull << (std::bit_width(size) - 5);
            return (std::max<size_t>(size, 1) + step - 1) & ~(step - 1);
        }
    } // namespace

    Host::Host(Source& apk, const wchar_t* cache, unsigned lanes, unsigned workers, bool weakLock, bool muteAudio)
    : nativeWeakLock(weakLock),
      laneLimit(lanes),
      slots((stop - traps) / 8),
      bridge{traps, slots.size(), slots.data(), nullptr, nullptr},
      cpu(nldyn::nl_dyn_create_with_workers(&bridge, stop, cache, workers), nldyn::nl_dyn_destroy),
      silentAudio(muteAudio),
      audio(std::make_unique<AudioEngine>(muteAudio)),
      source(apk),
      caching(cache != nullptr) {
        if (!cpu) throw std::runtime_error("cannot create ARM64 CPU");
        if (!lanes || lanes > nldyn::maxLanes) throw std::runtime_error("invalid guest lane count");
        // The native host never reads per-import counts. Keeping the slot
        // table read-only avoids bouncing its cache lines between JIT lanes.
        nl_dyn_count_imports(cpu.get(), false);
        nl_dyn_set_fast_call(cpu.get(), this, fastImport);
        using namespace std::chrono;
        start    = gameTime.read();
        epoch    = duration_cast<nanoseconds>(system_clock::now().time_since_epoch()).count() - start;
        storage  = memoryStorage(source);
        profiler = alloc(page);
        map(traps, stop - traps + page, 5);
        put<uint32_t>(stop, 0xd4000021);
        // 严格保留前 4 槽与第 5 槽固定地址布局，匹配 thread_queries.inc 零退出内联机器码
        static_assert(traps == nldyn::queryBase);
        for (size_t i = 0; i < nldyn::queryNames.size(); ++i)
            if (trap(nldyn::queryNames[i]) != traps + 8 * i)
                throw std::runtime_error("invalid thread query stub layout");
        if (nativeWeakLock && trap("ndk:weak_lock") != nldyn::weakLockPc)
            throw std::runtime_error("invalid weak promotion stub layout");
        threads.emplace_back();
        map(0x1000000, 8 << 20, 3);
        state().tls            = alloc(page);
        thread().queries.id    = 1;
        thread().queries.error = alloc(4);
        vm                     = table("vm:", 8);
        env                    = table("jni:", 233);
        activity               = object(string(activityClass));
        assets                 = object("android/content/res/AssetManager");
        config                 = object("android/content/res/Configuration");
        classLoader            = object("java/lang/ClassLoader");
        window                 = alloc(8);
        auto standard          = alloc(page);
        dataSymbols["__sF"]    = standard;
        for (auto [key, p] : std::initializer_list<std::pair<string, Addr>>{
                 {"stdin", standard},
                 {"stdout", standard + 152},
                 {"stderr", standard + 304},
                 {"environ", alloc(8)}
             }) {
            auto ref = alloc(8);
            put(ref, p);
            dataSymbols[key] = ref;
        }
    }
    Host::~Host() {
        if (audio) audio->stopAll();
    }
    void Host::check(int result) const {
        if (result < 0) throw std::runtime_error(nl_dyn_error(activeCpu()));
    }
    void Host::map(Addr addr, size_t size, unsigned mode) { check(nl_dyn_map(cpu.get(), addr, size, mode, 0)); }
    void Host::read(Addr addr, void* out, size_t n) const {
        if (n) check(nl_dyn_copy(activeCpu(), addr, out, n, false));
    }
    void Host::write(Addr addr, const void* in, size_t n) {
        if (n) check(nl_dyn_copy(activeCpu(), addr, const_cast<void*>(in), n, true));
    }
    string Host::text(Addr addr, size_t max) const {
        string result;
        char   buf[256];
        while (result.size() < max && result.size() < (1 << 20)) {
            auto n = std::min<size_t>({sizeof(buf), page - addr % page, max - result.size()});
            read(addr, buf, n);
            auto at = std::find(buf, buf + n, 0);
            result.append(buf, at);
            if (at != buf + n) return result;
            addr += n;
        }
        if (result.size() == max) return result;
        throw std::runtime_error("unterminated guest string");
    }
    Addr Host::alloc(size_t n, size_t align) {
        constexpr auto ceiling = heapBase + (2560ull << 20);
        if (!std::has_single_bit(align) || align > (1 << 30)) throw std::runtime_error("bad alignment");
        auto ptr = (top + align - 1) & ~(align - 1);
        if (ptr >= ceiling || n > ceiling - ptr) throw std::runtime_error("guest heap exhausted");
        top = ptr + std::max<size_t>(n, 1);
        if (top > end) {
            constexpr Addr chunk = 16 << 20;
            auto           next  = (top + chunk - 1) & ~(chunk - 1);
            map(end, next - end, 3);
            end = next;
        }
        return ptr;
    }
    Addr Host::allocate(size_t n, size_t align, bool clear) {
        if (n > 2560ull << 20) throw std::runtime_error("oversized allocation");
        auto  cap  = capacity(n);
        auto& pool = freeLists[cap];
        if (!pool.empty() && align <= 16) {
            auto&      record = pool.back();
            const auto ptr    = record.key();
            if (clear) write(ptr, Bytes(n).data(), n);
            record.mapped() = n;
            if (!sizes.insert(std::move(record)).inserted) throw std::runtime_error("duplicate allocation");
            pool.pop_back();
            return ptr;
        }
        auto ptr = alloc(cap, std::max<size_t>(align, 16));
        starts.push_back(ptr);
        sizes.emplace(ptr, n);
        return ptr;
    }
    void Host::release(Addr p) {
        if (!p) return;
        auto found = sizes.find(p);
        if (found == sizes.end()) throw std::runtime_error("invalid guest free");
        auto& pool = freeLists.at(capacity(found->second));
        pool.push_back(sizes.extract(found));
    }
    Addr Host::cstring(const string& s) {
        auto ref = alloc(s.size() + 1);
        write(ref, s.c_str(), s.size() + 1);
        return ref;
    }
    nldyn::FastResult Host::fastImport(void* context, uint32_t code, const uint64_t* args, uint64_t* out) noexcept {
        auto& host = *static_cast<Host*>(context);
        return host.invokeFast(host.current, code, args, out);
    }
    nldyn::FastResult Host::workerImport(void* context, uint32_t code, const uint64_t* args, uint64_t* out) noexcept {
        // 副车道无 EGL 上下文，图形调用全部退回主线程汇合点分发
        if (code >= uint32_t(GLScalar::texture)) return nldyn::FastResult::defer;
        auto& lane = *static_cast<Lane*>(context);
        return lane.host.invokeFast(lane.tid, code, args, out);
    }
    void Host::enableWorkers() {
        if (worker || laneLimit <= 1) return;
        auto attach = [&](unsigned index) {
            auto* lane = nldyn::nl_dyn_peer_at(cpu.get(), index);
            if (!lane) throw std::runtime_error(std::string("cannot attach worker: ") + nl_dyn_error(cpu.get()));
            return lane;
        };
        auto* second = attach(1);
        // 三路并行时先创建第三条执行车道，再将主/次车道切分至高性能核心池
        if (laneLimit >= 3) {
            extra.emplace(*this, attach(2), PerformancePool{});
            nldyn::nl_dyn_set_fast_call(extra->executor.cpu, &*extra, workerImport);
        }
        worker.emplace(*this, second, performancePool);
        nldyn::nl_dyn_set_fast_call(second, &*worker, workerImport);
    }
    nldyn::FastResult Host::invokeFast(size_t tid, uint32_t code, const uint64_t* args, uint64_t* out) noexcept {
        // 互斥锁走 512 独立缓存行分槽自旋，不再多核争抢同一把全局 callbackMutex
        switch (Native(code)) {
        case Native::lock:
        case Native::tryLock:
        case Native::ndkTryLock:
        case Native::unlock: {
            using Result  = GuestMutexes::Result;
            const auto op = Native(code);
            const auto rc = locks.fast(args[0], unsigned(tid), op == Native::unlock, worker && worker->tid);
            if (rc == Result::defer || (rc == Result::busy && op == Native::lock)) return nldyn::FastResult::defer;
            if (op == Native::ndkTryLock) *out = rc == Result::success;
            else *out = rc == Result::busy ? 16 : 0;
            break;
        }
        case Native::readLock:
        case Native::readUnlock: {
            const bool release = Native(code) == Native::readUnlock;
            const Addr address = args[0];
            if (!readers.lock || !locks.whileIdle(address, worker && worker->tid, [&]() noexcept {
                    return NdkReaders::adjust(activeCpu(), address, release);
                }))
                return nldyn::FastResult::defer;
            *out = 0;
            break;
        }
        case Native::caret: {
            auto i = ids.find(args[2]);
            if (args[0] != env || args[1] != activity || i == ids.end() || i->second.type != activityClass
                || i->second.name != "getCaretPosition" || i->second.signature != "()I")
                return nldyn::FastResult::defer;
            *out = editor.caret();
            break;
        }
        case Native::timeSeconds:
            if (args[0]) return nldyn::FastResult::defer;
            *out = (gameTime.read() + epoch) / 1000000000;
            break;
        case Native::self:
            *out = tid + 1;
            break;
        case Native::specific:
            *out = threads[tid].specific(args[0]);
            break;
        case Native::errLocation:
            *out = threads[tid].queries.error;
            break;
        case Native::steadyClock:
            *out = gameTime.read();
            break;
        case Native::systemClock:
            *out = (gameTime.read() + epoch) / 1000;
            break;
        default:
            return invokeShared(tid, code, args, out);
        }
        return nldyn::FastResult::handled;
    }
    std::unique_lock<std::mutex> Host::lockWhilePaired(std::mutex& mutex) {
        if (!worker || !worker->tid) return {};
        if (!worker->executor.busy() && (!extra || !extra->executor.busy())) return {};
        std::unique_lock lock(mutex, std::defer_lock);
        for (int i = 0; i < 16; ++i) {
            if (lock.try_lock()) return lock;
            YieldProcessor();
        }
        lock.lock();
        return lock;
    }

    nldyn::FastResult Host::invokeShared(size_t tid, uint32_t code, const uint64_t* args, uint64_t* out) noexcept {
        using Result    = nldyn::FastResult;
        auto&      host = *this;
        const Addr a    = args[0];
        try {
            if (code >= uint32_t(GLScalar::texture)) {
                if (!host.graphics || tid != 1) return Result::defer;
                if (code >= Graphics::streamBase) {
                    const auto&                  name = host.names.at(code - Graphics::streamBase);
                    std::unique_lock<std::mutex> lock;
                    if (name == "glVertexAttribPointer") lock = lockWhilePaired(heapMutex);
                    *out = host.graphics->stream(host, name, args);
                } else host.graphics->scalar(GLScalar(code), args);
                return Result::handled;
            }
            const auto op = Native(code);
            std::unique_lock<std::mutex> lock;
            switch (op) {
            case Native::allocate:
            case Native::alignedAllocation:
            case Native::duplicateString:
            case Native::release:
            case Native::reallocate:
                lock = lockWhilePaired(heapMutex);
                break;
            case Native::findChar:
            case Native::getEnv:
            case Native::jniZero:
            case Native::jniIdentity:
            case Native::timeOfDay:
            case Native::clock:
            case Native::profiler:
            case Native::disconnected:
                break;
            default:
                lock = lockWhilePaired(callbackMutex);
                break;
            }
            switch (op) {
            case Native::findChar:
            case Native::duplicateString: {
                char       value[256];
                const auto count = std::min<size_t>(sizeof(value), page - a % page);
                host.read(a, value, count);
                auto endOfText = static_cast<const char*>(std::memchr(value, 0, count));
                if (!endOfText) return Result::defer;
                if (op == Native::findChar) {
                    const auto* at =
                        static_cast<const char*>(std::memchr(value, int(args[1] & 255), size_t(endOfText - value) + 1));
                    *out = at ? a + (at - value) : 0;
                    break;
                }
                const auto bytes = size_t(endOfText - value) + 1;
                if (capacity(bytes) + 16 > host.end - host.top) return Result::defer;
                *out = host.allocate(bytes);
                host.write(*out, value, bytes);
                break;
            }
            case Native::semPost:
                if (!host.postSemaphore(a)) return Result::defer;
                if (host.yield.load(std::memory_order_relaxed)) return Result::reschedule;
                break;
            case Native::getEnv:
                if (a != host.vm || args[1] < 0x1000000 || args[1] > heapBase - sizeof(Addr)) return Result::defer;
                host.put(args[1], host.env);
                break;
            case Native::jniIdentity:
            case Native::jniZero:
                if (a != host.env) return Result::defer;
                if (op == Native::jniIdentity) *out = args[1];
                break;
            case Native::semWait: {
                auto it = host.semaphores.find(a);
                if (it == host.semaphores.end() || it->second == 0) return Result::defer;
                --it->second;
                break;
            }
            case Native::alignedAllocation: {
                const Addr alignment = args[1], size = args[2];
                const bool validOut =
                    (a >= 0x1000000 && a <= heapBase - sizeof(Addr))
                    || (a >= heapBase && a + sizeof(Addr) <= host.top)
                    || (a >= 0x20000000ull && a < 0x1800000000ull);
                if (!validOut || alignment < sizeof(Addr) || !std::has_single_bit(alignment) || alignment > page
                    || size > imageLimit || capacity(size) + std::max<Addr>(alignment, 16) + 32 > host.end - host.top)
                    return Result::defer;
                host.put(a, host.allocate(size, alignment));
                *out = 0;
                break;
            }
            case Native::reallocate: {
                const Addr newSz = args[1];
                if (!a || !newSz || newSz > 65536) return Result::defer;
                auto found = host.sizes.find(a);
                if (found == host.sizes.end()) return Result::defer;
                const size_t oldSz = found->second;
                if (capacity(oldSz) == capacity(newSz)) {
                    found->second = newSz;
                    *out          = a;
                    break;
                }
                if (capacity(newSz) + 32 > host.end - host.top) return Result::defer;
                const Addr   ptr    = host.allocate(newSz);
                const size_t copySz = std::min<size_t>(oldSz, newSz);
                if (copySz <= page) {
                    uint8_t tmp[page];
                    host.read(a, tmp, copySz);
                    host.write(ptr, tmp, copySz);
                } else {
                    thread_local Bytes tmp;
                    if (tmp.size() < copySz) tmp.resize(copySz);
                    host.read(a, tmp.data(), copySz);
                    host.write(ptr, tmp.data(), copySz);
                }
                host.release(a);
                *out = ptr;
                break;
            }
            case Native::allocate:
                if (a > imageLimit || capacity(a) + 16 > host.end - host.top) return Result::defer;
                *out = host.allocate(a);
                break;
            case Native::release:
                host.release(a);
                break;
            case Native::profiler:
                *out = host.profiler;
                break;
            case Native::disconnected:
                break;
            case Native::broadcast:
            case Native::signal:
                host.notifyCondition(a, op == Native::broadcast);
                if (host.yield.load(std::memory_order_relaxed)) return Result::reschedule;
                break;
            case Native::timeOfDay:
            case Native::clock: {
                const bool timeval = op == Native::timeOfDay;
                if (timeval && args[1]) return Result::defer;
                const auto ptr = timeval ? a : args[1];
                if (ptr >= heapBase || ptr < 0x1000000 || ptr > heapBase - 16) return Result::defer;
                auto                stamp = host.gameTime.read() + (timeval || !a ? host.epoch : 0);
                std::array<Addr, 2> time{stamp / 1000000000, stamp % 1000000000};
                if (timeval) time[1] /= 1000;
                host.write(ptr, time.data(), sizeof time);
                break;
            }
            default:
                return Result::defer;
            }
            return Result::handled;
        } catch (...) {
            std::lock_guard lock(callbackMutex);
            host.fastError = std::current_exception();
            return Result::failed;
        }
    }
    Addr Host::trap(const string& name) {
        if (auto i = trapsByName.find(name); i != trapsByName.end()) return i->second;
        if (names.size() == slots.size()) throw std::runtime_error("too many imports");
        auto addr = traps + 8 * names.size();
        if (auto op = fast.find(name); op != fast.end()) slots[names.size()].op = op->second;
        if (auto i = nativeImports.find(name); i != nativeImports.end())
            slots[names.size()].reserved = uint32_t(i->second);
        else if (isTracyGetProfiler(name))
            slots[names.size()].reserved = uint32_t(Native::profiler);
        else if (isTracyOfflineZero(name))
            slots[names.size()].reserved = uint32_t(Native::disconnected);
        if (auto gl = graphicsImports.find(name); gl != graphicsImports.end())
            slots[names.size()].reserved = uint32_t(gl->second);
        else if (Graphics::isStream(name)) slots[names.size()].reserved = Graphics::streamBase + uint32_t(names.size());
        names.push_back(name);
        trapsByName.emplace(name, addr);
        uint32_t first = 0xd4000001; // SVC #0
        if (isTracyOfflineZero(name) || isNoopZeroPthread(name)) first = 0xd2800000;
        if (isTracyGetProfiler(name) && !(profiler & ~0xffff0000ull))
            first = 0xd2a00000 | (uint32_t(profiler >> 16) << 5);
        put<uint64_t>(addr, 0xd65f03c000000000ull | first);
        return addr;
    }

    string Host::imageDigest(View data) {
        unsigned char digest[32];
        if (BCryptHash(
                BCRYPT_SHA256_ALG_HANDLE,
                nullptr,
                0,
                const_cast<PUCHAR>(data.data()),
                static_cast<ULONG>(data.size()),
                digest,
                sizeof digest
            )
            < 0)
            throw std::runtime_error("cache identity unavailable");
        string hex;
        for (auto v : digest) hex += std::format("{:02x}", v);
        return hex;
    }
    void Host::registerImage(const string& name, Addr base, View data) {
        string key = std::format("native:{}:{:x}:{}", name, base, imageDigest(data));
        if (pgo) {
            pgo->profile.images.push_back({base, data.size(), std::move(key)});
            return;
        }
        check(nl_dyn_register(cpu.get(), key.c_str(), base, data.size()));
    }
    void Host::prepareTraces() {
        auto&  profile = pgo->profile;
        string manifest;
        for (const auto& r : profile.images) manifest += r.key + "\n";
        profile.identity = imageDigest({reinterpret_cast<const uint8_t*>(manifest.data()), manifest.size()});
        string suffix;
        if (!pgo->sampler) {
            if (!profile.load(pgo->file))
                throw std::runtime_error("PGO profile missing, damaged or for another image; run --pgo train");
            suffix = (pgo->mode == PgoMode::use ? ":guided:" : ":warm:") + imageDigest(profile.bytes());
        }
        for (const auto& r : profile.images)
            check(nl_dyn_register(cpu.get(), (r.key + suffix).c_str(), r.base, r.size));
        if (pgo->sampler) return;
        std::vector<nldyn::TraceRequest> requests;
        for (const auto& s : profile.seeds)
            requests.push_back({s.pc, s.fpcr, pgo->mode == PgoMode::use && s.preferTaken() ? s.branch : 0});
        nldyn::PrimeStats result{};
        const auto        begin = std::chrono::steady_clock::now();
        check(nl_dyn_prime(cpu.get(), requests.data(), requests.size(), &result));
        const auto ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - begin).count();
        std::cout << std::format(
            "pgo={} seeds={} submitted={} compiled={} restored={} guided={} pending={} prepare_ms={:.2f}",
            pgo->mode == PgoMode::use ? "use" : "warm",
            requests.size(),
            result.submitted,
            result.compiled,
            result.restored,
            result.guided,
            result.pending,
            ms
        ) << std::endl;
    }

    void Host::saveTraining() {
        auto& profile = pgo->profile;
        pgo->sampler->collect(profile, [&](Addr pc) { return get<uint32_t>(pc); });
        if (!profile.save(pgo->file)) throw std::runtime_error("could not save PGO profile or no usable samples");
        auto preferred =
            std::count_if(profile.seeds.begin(), profile.seeds.end(), [](const auto& s) { return s.preferTaken(); });
        std::cout << "pgo=train samples=" << pgo->sampler->size() << " seeds=" << profile.seeds.size()
                  << " preferred=" << preferred << " (instrumented run; not a performance baseline)" << std::endl;
    }

    std::array<uint64_t, 6> Host::stats() {
        std::array<uint64_t, 6> out{};
        check(nl_dyn_stats(cpu.get(), out.data()));
        return out;
    }

    void Host::tagGuestThreadName(size_t tidIndex, string_view rawName) {
        if (tidIndex >= threads.size() || rawName.empty()) return;
        auto& t       = threads[tidIndex];
        t.threadName  = string(rawName);
        t.isServer    = isServerThreadName(rawName);
    }

    bool Host::hasReadyServerThread() const noexcept {
        for (size_t i = 2; i < threads.size(); ++i) {
            if (threads[i].isServer && threads[i].wait == Thread::ready) return true;
        }
        return false;
    }

    void Host::yieldForServerIfSingleLane() noexcept {
        if (!parallelGameplay() && hasReadyServerThread()) {
            yield.store(true, std::memory_order_relaxed);
        }
    }

    size_t Host::spawn(Addr entry, Addr arg) {
        auto isJoinTarget = [&](size_t tid1Based) {
            for (const auto& w : threads)
                if (w.wait == Thread::joining && w.key == tid1Based) return true;
            return false;
        };
        for (size_t i = 2; i < threads.size(); ++i) {
            auto& slot = threads[i];
            if (slot.wait == Thread::finished && slot.stackBase != 0 && !isJoinTarget(i + 1)) {
                const Addr reuseStack = slot.stackBase;
                const Addr reuseTls   = slot.state.tls ? slot.state.tls : alloc(page);
                const Addr reuseErr   = slot.queries.error ? slot.queries.error : alloc(4);
                slot                  = Thread{};
                slot.stackBase        = reuseStack;
                slot.state.sp         = reuseStack + (4 << 20) - 256;
                slot.state.pc         = entry;
                slot.state.x[30]      = stop;
                slot.state.tls        = reuseTls;
                slot.state.x[0]       = arg;
                slot.queries.id       = i + 1;
                slot.queries.error    = reuseErr;
                put<uint32_t>(reuseErr, 0);
                return i + 1;
            }
        }
        if (threads.size() >= 96) throw std::runtime_error("guest thread limit");
        auto&        t     = threads.emplace_back();
        const size_t idx   = threads.size();
        const Addr   stack = (idx <= 31) ? (0x20000000ull + idx * 0x800000ull)
                                         : (0x1600000000ull + (idx - 31) * 0x800000ull);
        map(stack, 4 << 20, 3);
        t.stackBase     = stack;
        t.state.sp      = stack + (4 << 20) - 256;
        t.state.pc      = entry;
        t.state.x[30]   = stop;
        t.state.tls     = alloc(page);
        t.state.x[0]    = arg;
        t.queries.id    = idx;
        t.queries.error = alloc(4);
        return idx;
    }

    void Host::wakeJoiners(Addr finishedTid) {
        for (auto& t : threads) {
            if (t.wait == Thread::joining && t.key == finishedTid) {
                t.key = 0;
                wake(t);
            }
        }
    }

    void Host::sleepCurrentThreadAndJump(uint64_t delayNs, Addr nextPc) {
        thread().wait     = Thread::sleeping;
        thread().deadline = gameTime.read() + std::max<uint64_t>(1, delayNs);
        state().pc        = nextPc;
    }

    void Host::terminateCurrentThread() {
        state().pc    = stop;
        thread().wait = Thread::finished;
        wakeJoiners(current + 1);
    }

    bool Host::lock(Addr id, bool queue) { return locks.acquire(id, unsigned(current), queue); }
    void Host::wake(Thread& t) {
        t.wait = Thread::ready;
        // UI 线程、被唤醒且未处于并行执行的服务端线程，或空闲可配对的主渲染切片均立即触发重新调度，
        // 消除放置/挖掘方块后客户端唤醒本地 Server Thread 仍需空等当前渲染切片耗尽的延迟
        const bool serverNeedsDispatch = t.isServer && gameTime.realtime()
            && (!worker || (worker->tid != size_t(t.queries.id - 1)
                            && (!extra || extra->tid != size_t(t.queries.id - 1))));
        if (&t == &threads[0] || serverNeedsDispatch
            || (worker && !worker->tid && (current == 1 || &t == &threads[1]) && parallelGameplay())) {
            yield.store(true, std::memory_order_relaxed);
        }
    }
    void Host::unlock(Addr id, size_t owner) {
        if (auto waiter = locks.release(id, unsigned(owner))) wake(threads[*waiter]);
    }
    bool Host::postSemaphore(Addr id) {
        auto it = semaphores.find(id);
        if (it == semaphores.end()) return false;
        for (auto& t : threads)
            if (t.wait == Thread::semaphore && t.key == id) {
                wake(t);
                return true;
            }
        if (it->second == INT32_MAX) return false;
        ++it->second;
        return true;
    }
    void Host::notifyCondition(Addr key, bool all) {
        for (auto& t : threads)
            if (t.wait == Thread::condition && t.key == key) {
                t.deadline = 0;
                wake(t);
                if (!all) break;
            }
    }
    void Host::noteInteractiveInput() noexcept {
        if (!gameTime.realtime()) return;
        interactionBoostUntilNs_ = gameTime.read() + 250'000'000ULL;
        if (framePacerSleep_ && threads.size() > 1 && threads[1].wait == Thread::sleeping) {
            framePacerSleep_    = false;
            threads[1].deadline = 0;
            threads[1].wait     = Thread::ready;
        }
    }

    void Host::schedule() {
        if (pendingUi) {
            if (!uiEntry || threads[0].wait != Thread::parked) throw std::runtime_error("UI thread unavailable");
            current       = 0;
            thread().wait = Thread::ready;
            state().pc    = uiEntry;
            state().x[30] = stop;
            state().x[0]  = env;
            state().x[1]  = activity;
            state().x[2]  = *pendingUi;
            pendingUi.reset();
            return;
        }
        for (;;) {
            if (framePacerSleep_ && threads.size() > 1 && threads[1].wait == Thread::sleeping && graphics
                && graphics->nativeWindow() && graphics->nativeWindow()->input.hasPending()) {
                framePacerSleep_    = false;
                threads[1].deadline = 0;
                threads[1].wait     = Thread::ready;
            }
            const auto now  = gameTime.read();
            Addr       next = UINT64_MAX;
            for (size_t idx = 0; idx < threads.size(); ++idx) {
                auto& t = threads[idx];
                if (t.deadline) {
                    if (t.deadline <= now) {
                        if (idx == 1) framePacerSleep_ = false;
                        if (t.wait == Thread::condition) t.state.x[0] = 110;
                        t.deadline = 0;
                        t.wait     = Thread::ready;
                    } else next = std::min(next, t.deadline);
                }
            }
            const auto count    = threads.size();
            const auto previous = current;
            auto       tryPick  = [&](size_t j) -> bool {
                auto& t = threads[j];
                if (t.wait != Thread::ready) return false;
                current = j;
                if (!locks.reacquire(t.relock, unsigned(j), true)) {
                    t.wait = Thread::mutex;
                    t.key  = t.relock;
                    return false;
                }
                return true;
            };
            if (count > 0 && tryPick(0)) return;
            if (gameTime.realtime() && count > 2) {
                const bool parallelActive = parallelGameplay();
                if (!parallelActive) {
                    // 单路兼容（或菜单过渡态）：服务端线程具备最高后台优先级，防止在 ~27 条区块线程后排队饥饿；
                    // 常规渲染与非服务端后台按 1:1 均衡交替，消除原先 88.9% 渲染独占导致方块交互延迟
                    const bool prevWasServer = (previous >= 2 && previous < count && threads[previous].isServer);
                    if (!prevWasServer) {
                        for (size_t idx = 2; idx < count; ++idx) {
                            if (threads[idx].isServer && tryPick(idx)) {
                                singleFgStreak_ = 0;
                                return;
                            }
                        }
                    }
                    if (singleFgStreak_ < 1 && tryPick(1)) {
                        ++singleFgStreak_;
                        return;
                    }
                    const size_t bgSpan = count - 2;
                    if (bgRoundRobinCursor_ < 2 || bgRoundRobinCursor_ >= count) bgRoundRobinCursor_ = 2;
                    for (size_t s = 0; s < bgSpan; ++s) {
                        const size_t idx = 2 + ((bgRoundRobinCursor_ - 2 + s) % bgSpan);
                        if (tryPick(idx)) {
                            bgRoundRobinCursor_ = 2 + ((idx - 2 + 1) % bgSpan);
                            singleFgStreak_     = 0;
                            return;
                        }
                    }
                    if (tryPick(1)) {
                        singleFgStreak_ = 0;
                        return;
                    }
                } else {
                    // 多路并行实时态：主渲染跑 Lane 0、服务端优先直上 Lane 1、其余后台线程轮转上 Lane 2；
                    // 若存在未获配对且带锁/阻塞待推进的服务端线程，立刻由主核接管而不空等连发渲染
                    for (size_t idx = 2; idx < count; ++idx) {
                        if (threads[idx].isServer && threads[idx].wait == Thread::ready && !threads[idx].canPair()
                            && tryPick(idx)) {
                            parallelFgStreak_ = 0;
                            return;
                        }
                    }
                    if (parallelFgStreak_ < 2 && tryPick(1)) {
                        ++parallelFgStreak_;
                        return;
                    }
                    const size_t bgSpan = count - 2;
                    if (bgRoundRobinCursor_ < 2 || bgRoundRobinCursor_ >= count) bgRoundRobinCursor_ = 2;
                    for (size_t s = 0; s < bgSpan; ++s) {
                        const size_t idx = 2 + ((bgRoundRobinCursor_ - 2 + s) % bgSpan);
                        if (threads[idx].wait == Thread::ready && !threads[idx].canPair() && tryPick(idx)) {
                            bgRoundRobinCursor_ = 2 + ((idx - 2 + 1) % bgSpan);
                            parallelFgStreak_   = 0;
                            return;
                        }
                    }
                    for (size_t s = 0; s < bgSpan; ++s) {
                        const size_t idx = 2 + ((bgRoundRobinCursor_ - 2 + s) % bgSpan);
                        if (tryPick(idx)) {
                            bgRoundRobinCursor_ = 2 + ((idx - 2 + 1) % bgSpan);
                            parallelFgStreak_   = 0;
                            return;
                        }
                    }
                    if (tryPick(1)) {
                        parallelFgStreak_ = 0;
                        return;
                    }
                }
            } else {
                for (size_t i = 1; i <= count; ++i) {
                    const size_t j = (previous + i) % count;
                    if (tryPick(j)) return;
                }
            }
            if (next == UINT64_MAX) throw std::runtime_error("guest deadlock");
            if (!gameTime.realtime()) gameTime.advanceTo(next);
            else {
                if (graphics) graphics->checkWindow();
                const Addr remNs = next - now;
                if (remNs <= 350'000ULL) {
                    YieldProcessor();
                } else {
                    std::this_thread::sleep_for(std::chrono::nanoseconds(std::min<Addr>(remNs, 1'000'000ULL)));
                }
            }
        }
    }

    void Host::dispatchTrap() {
        if (state().pc < traps + 4 || state().pc > stop) throw std::runtime_error("unexpected guest trap");
        const auto& name = names.at((state().pc - traps - 4) / 8);
        try {
            state().x[0] = dispatch(name);
        } catch (const std::exception& e) {
            throw std::runtime_error(
                std::format(
                    "{} (tick={}, tid={}, LR={:#x}, args={:#x},{:#x},{:#x}) : {}",
                    name,
                    ticks,
                    current + 1,
                    state().x[30],
                    state().x[0],
                    state().x[1],
                    state().x[2],
                    e.what()
                )
            );
        }
    }

    bool Host::parallelGameplay() const {
        return worker && !pairingPaused_ && gameTime.realtime() && !uiCaller && !pendingUi && !editor.visible
            && graphics && controls.canPair(graphics->swaps)
            && (screen == "hud_screen" || screen == "in_game_play_screen");
    }

    bool Host::resumeForPair(size_t id) {
        auto& t = threads[id];
        if (t.wait != Thread::ready || !t.relock || !locks.reacquire(t.relock, unsigned(id), false)) return false;
        if (graphics && graphics->measuring) ++graphics->pairedRelocks;
        return true;
    }

    size_t Host::backgroundPartner(size_t skipA, size_t skipB, bool allowRelock) {
        const size_t n = threads.size();
        if (n <= 2) return 0;
        const auto isSkipped = [skipA, skipB](size_t tid) noexcept { return tid == skipA || tid == skipB; };
        // 1. 最高优先级：优先将就绪的本地 Server Thread（含可通过 pairRelock 立即拿锁的）送入并行副车道
        for (size_t i = 2; i < n; ++i) {
            if (!isSkipped(i) && threads[i].isServer && threads[i].canPair()) return i;
        }
        if (allowRelock) {
            for (size_t i = 2; i < n; ++i) {
                if (!isSkipped(i) && threads[i].isServer && resumeForPair(i)) return i;
            }
        }
        // 2. 公平轮转其他后台线程（区块生成、网格重建、FMOD 音频混音等），避免高编号线程饥饿
        const size_t span = n - 2;
        if (partnerCursor_ < 2 || partnerCursor_ >= n) partnerCursor_ = 2;
        for (size_t step = 0; step < span; ++step) {
            const size_t idx = 2 + ((partnerCursor_ - 2 + step) % span);
            if (!isSkipped(idx) && threads[idx].canPair()) {
                partnerCursor_ = 2 + ((idx - 2 + 1) % span);
                return idx;
            }
        }
        if (allowRelock) {
            for (size_t step = 0; step < span; ++step) {
                const size_t idx = 2 + ((partnerCursor_ - 2 + step) % span);
                if (!isSkipped(idx) && resumeForPair(idx)) {
                    partnerCursor_ = 2 + ((idx - 2 + 1) % span);
                    return idx;
                }
            }
        }
        return 0;
    }

    size_t Host::partner(bool allowRelock) {
        if (!current || !parallelGameplay() || !threads[current].canPair()) return 0;
        if (current == 1) return backgroundPartner(0, 0, allowRelock);
        if (threads[1].canPair() || (allowRelock && resumeForPair(1))) return current;
        // 主渲染处于睡眠/等待态时，允许两条后台线程直接配对并行推进（如服务端 + 区块）
        return backgroundPartner(current, 0, allowRelock);
    }

    void Host::completeSlice(Lane& lane, Slice& slice, size_t fgTid) {
        auto& bg = threads[slice.tid];
        if (slice.event < 0) throw std::runtime_error(nl_dyn_error(lane.executor.cpu));
        if (bg.state.pc == stop) {
            bg.wait = Thread::finished;
            wakeJoiners(slice.tid + 1);
        } else if (slice.event == 1) {
            current = slice.tid;
            dispatchTrap();
            if (bg.wait != Thread::ready) slice.budget = 0;
            current = fgTid;
        } else if (slice.event == nldyn::rescheduleEvent) slice.budget = 0;
        else if (slice.event != 0 && slice.event != 3) throw std::runtime_error("unexpected worker event");
    }

    int Host::runPrimary(nldyn::State& regs, uint64_t& budget, bool switched) noexcept {
        if (pgo && pgo->sampler && current == 1 && graphics && graphics->measuring)
            return pgo->sampler->run(cpu.get(), regs, budget, switched);
        if (hotspots && current == 1 && graphics && graphics->measuring)
            return hotspots->run(cpu.get(), regs, budget, switched);
        return nl_dyn_run(cpu.get(), &regs, &budget, switched);
    }

    void Host::reportHotspots() const {
        if (!hotspots) return;
        std::cout << "profile=jit primary_samples=" << hotspots->pcs.size() << " dropped=" << hotspots->dropped
                  << " (instrumented run; not a performance baseline)\n";
        using Hit = std::pair<uint64_t, Addr>;
        std::vector<Hit> hits;
        auto             print = [&](std::string_view label, bool imports) {
            const auto n = std::min<size_t>(hits.size(), 16);
            std::partial_sort(hits.begin(), hits.begin() + n, hits.end(), std::greater<Hit>{});
            for (size_t i = 0; i < n; ++i) {
                const auto [count, at] = hits[i];
                if (imports) std::cout << label << '=' << names.at(at) << " calls=" << count << '\n';
                else std::cout << std::format("{}={:#x} samples={}\n", label, at, count);
            }
            hits.clear();
        };
        for (Addr mask : {~Addr(0), ~(page - 1)}) {
            std::unordered_map<Addr, uint64_t> counts;
            for (Addr pc : hotspots->pcs) ++counts[pc & mask];
            for (auto [pc, count] : counts) hits.emplace_back(count, pc);
            print(mask == ~Addr(0) ? "guest_pc" : "guest_page", false);
        }
        for (size_t i = 0; i < names.size(); ++i)
            if (slots[i].calls) hits.emplace_back(slots[i].calls, i);
        print("fast_import", true);
    }

    int Host::runParallel(uint64_t& budget, Slice& second, Slice& third, bool switched) {
        const size_t fgTid      = current;
        auto&        foreground = state();
        auto&        primary    = worker->executor;
        const bool   triple     = extra && third.tid && third.budget && threads[third.tid].canPair();
        const auto   initial    = second.budget;
        const auto   initial3   = third.budget;
        const bool   measure    = graphics && graphics->measuring;
        const auto   before     = FrameMeter::Clock::now();
        worker->tid             = second.tid;
        if (triple) extra->tid = third.tid;
        ++runs;
        primary.start(threads[second.tid].state, second.budget, switched);
        if (triple) {
            ++runs;
            extra->executor.start(threads[third.tid].state, third.budget, switched);
        }
        const auto begin = FrameMeter::Clock::now();
        int        event = runPrimary(foreground, budget, switched);
        try {
            while (fgTid == 1 && event == 1 && budget && (primary.busy() || (triple && extra->executor.busy()))
                   && foreground.pc >= traps + 4 && foreground.pc <= stop) {
                const auto& name = names.at((foreground.pc - traps - 4) / 8);
                if (!graphics->registerCommand(name, foreground)) break;
                foreground.x[0] = 0;
                ++runs;
                event = runPrimary(foreground, budget, false);
            }
        } catch (...) {
            std::lock_guard lock(callbackMutex);
            fastError = std::current_exception();
        }
        const auto                  mainEnd = FrameMeter::Clock::now();
        FrameMeter::Clock::duration overlap{};
        if (triple) extra->executor.requestYield();
        second.event = primary.finish(second.budget, begin, mainEnd, overlap, true);
        if (triple) {
            FrameMeter::Clock::duration ignored{};
            third.event = extra->executor.finish(third.budget, begin, mainEnd, ignored, true);
            extra->tid  = 0;
        }
        worker->tid = 0;
        if (measure) {
            const auto joined      = FrameMeter::Clock::now();
            graphics->cpuTime     += joined - before;
            graphics->joinTime    += joined - mainEnd;
            graphics->overlapTime += overlap;
            ++graphics->pairedRuns;
            graphics->workerInsns += initial - second.budget;
            if (triple) {
                ++graphics->tripleRuns;
                graphics->thirdInsns += initial3 - third.budget;
            }
        }
        if (fastError) std::rethrow_exception(fastError);
        check(event);
        completeSlice(*worker, second, fgTid);
        if (triple) completeSlice(*extra, third, fgTid);
        return event;
    }

    void Host::run() {
        paused = false;
        for (unsigned slice = 0; slice < 32768; ++slice) {
            if (graphics) graphics->checkWindow();
            const auto scheduled      = current;
            const bool isRealtime     = gameTime.realtime();
            const bool parallelActive = parallelGameplay();
            const bool allowRelock    = pairRelock && isRealtime;
            const auto other          = partner(allowRelock);
            if (other && threads[1].canPair()) current = 1;
            const bool inBoostWindow  = isRealtime && (gameTime.read() < interactionBoostUntilNs_);
            const bool renderSleeping = isRealtime && threads.size() > 1 && !threads[1].canPair();

            // 多路并行实时态：使用 1,000,000 大配对切片并在 3 路模式下同时拉起第 3 条执行车道（例如渲染 + 服务端 + 区块）
            const uint64_t pairedBudget = (other && isRealtime) ? (inBoostWindow ? 1'200'000ULL : 1'000'000ULL) : 500'000ULL;
            uint64_t       budget       = (other && isRealtime) ? pairedBudget
                                        : (current == 1 && isRealtime) ? (laneLimit == 1 ? 550'000ULL : 800'000ULL)
                                                                       : 500'000ULL;
            Slice          second{other, pairedBudget};
            Slice          third{
                (other && isRealtime && extra && parallelActive)
                    ? backgroundPartner(current, other, allowRelock)
                    : 0,
                pairedBudget
            };
            if (third.tid == current || third.tid == other) third.tid = 0;

            // 每次调度切片前绑定每条活跃车道的 ThreadQueries，供 thread_queries.inc 零退出内联读取
            auto bind = [&](nldyn::Cpu* lane, size_t id) {
                auto& t = threads[id];
                nldyn::nl_dyn_bind_queries(lane, &t.state, &t.queries);
            };
            bind(cpu.get(), current);
            if (other) bind(worker->executor.cpu, other);
            if (third.tid) bind(extra->executor.cpu, third.tid);

            // 非实时加载/退档态保持 8,000,000 批量大预算；实时游玩态服务端独跑给 600,000~1,000,000 充足连续片，
            // 普通后台线程按单/多路合理分片，绝不在菜单界面退化回 8,000,000 卡死 UI
            if (current > 1 && ticks >= 180) {
                if (!isRealtime) {
                    budget = 8'000'000ULL;
                } else if (threads[current].isServer) {
                    budget = renderSleeping ? 1'200'000ULL : (inBoostWindow ? 900'000ULL : 650'000ULL);
                } else if (parallelActive) {
                    budget = renderSleeping ? 1'000'000ULL : (inBoostWindow ? 800'000ULL : 450'000ULL);
                } else {
                    budget = renderSleeping ? 900'000ULL : (inBoostWindow ? 450'000ULL : 300'000ULL);
                }
            }
            gameTime.slice();
            yield.store(false, std::memory_order_relaxed);
            bool switched = true;
            while (budget && !yield.load(std::memory_order_relaxed) && thread().wait == Thread::ready) {
                ++runs;
                int event;
                if (other && second.budget && threads[other].canPair() && parallelGameplay()) {
                    event = runParallel(budget, second, third, switched);
                } else {
                    const bool measure = graphics && graphics->measuring;
                    auto       before  = measure ? FrameMeter::Clock::now() : FrameMeter::Clock::time_point{};
                    event              = runPrimary(state(), budget, switched);
                    if (measure) graphics->cpuTime += FrameMeter::Clock::now() - before;
                }
                switched = false;
                if (fastError) std::rethrow_exception(fastError);
                check(event);
                if (event == nldyn::rescheduleEvent) break;
                if (state().pc == stop) {
                    if (!current) {
                        thread().wait = Thread::parked;
                        if (!uiCaller) return;
                        current       = std::exchange(uiCaller, 0);
                        thread().wait = Thread::ready;
                        break;
                    }
                    thread().wait = Thread::finished;
                    wakeJoiners(current + 1);
                    break;
                }
                if (event == 3) continue;
                if (!event) break;
                if (event != 1) throw std::runtime_error("unknown guest event");
                dispatchTrap();
                if (current > 1 && !other && isRealtime && threads.size() > 1) {
                    if (threads[1].wait == Thread::sleeping && threads[1].deadline
                        && gameTime.read() >= threads[1].deadline) {
                        break;
                    }
                    if (framePacerSleep_ && graphics && graphics->nativeWindow()
                        && graphics->nativeWindow()->input.hasPending()) {
                        break;
                    }
                }
            }
            if (other) current = scheduled;
            if (paused) {
                cursor  = current;
                current = 0;
                return;
            }
            schedule();
        }
        throw std::runtime_error("guest scheduling budget reached");
    }
    void Host::resume() {
        current = cursor;
        schedule();
        run();
    }
    Addr Host::call(Addr address, std::initializer_list<Addr> args, std::initializer_list<float> floats) {
        if (!address || args.size() > 32 || floats.size() > 8) throw std::runtime_error("invalid guest call");
        current       = 0;
        thread().wait = Thread::ready;
        state().sp    = 0x1800000 - 256;
        state().pc    = address;
        state().x[30] = stop;
        std::copy_n(args.begin(), std::min<size_t>(8, args.size()), state().x.begin());
        if (args.size() > 8) write(state().sp, args.begin() + 8, (args.size() - 8) * sizeof(Addr));
        unsigned i = 0;
        for (float f : floats) state().v[i++] = {std::bit_cast<uint32_t>(f), 0};
        run();
        return state().x[0];
    }
    Addr Host::pthreadCall(const string& name) {
        auto& x = state().x;
        Addr  a = x[0], b = x[1], c = x[2];
        if (name == "pthread_self" || name == "gettid") return current + 1;
        if (name == "pthread_equal") return a == b;
        if (name == "pthread_gettid_np") return a;
        if (name == "pthread_setname_np") {
            if (a >= 1 && a <= threads.size() && b) {
                tagGuestThreadName(size_t(a - 1), text(b, 64));
            }
            return 0;
        }
        if (name == "pthread_attr_destroy" || name == "pthread_attr_setstacksize") return 0;
        if (name == "pthread_key_delete") {
            for (auto& t : threads) t.setSpecific(a, 0);
            return 0;
        }
        if (name == "pthread_create") {
            const size_t tid1Based = spawn(x[2], x[3]);
            put<Addr>(a, tid1Based);
            return 0;
        }
        if (name == "pthread_once") {
            if (!get<uint32_t>(a)) {
                put<uint32_t>(a, 2);
                thread().returns.push_back(x[30]);
                x[30]      = trap("pthread_once_done");
                state().pc = b;
            }
            return 0;
        }
        if (name == "pthread_once_done") {
            if (thread().returns.empty()) throw std::runtime_error("unexpected pthread_once return");
            x[30] = thread().returns.back();
            thread().returns.pop_back();
            return 0;
        }
        if (name == "pthread_key_create") {
            put(a, nextKey++);
            return 0;
        }
        if (name == "pthread_setspecific") {
            thread().setSpecific(a, b);
            return 0;
        }
        if (name == "pthread_getspecific") return thread().specific(a);
        if (name == "pthread_mutex_lock" || name == "pthread_mutex_trylock") {
            if (!lock(a, name == "pthread_mutex_lock")) {
                if (name == "pthread_mutex_trylock") return 16;
                thread().wait = Thread::mutex;
                thread().key = thread().relock = a;
            }
            return 0;
        }
        if (name == "pthread_mutex_unlock") {
            unlock(a, current);
            return 0;
        }
        if (name == "pthread_join") {
            if (a == 0 || a > threads.size() || a == current + 1) return 22;
            if (b) put<Addr>(b, 0);
            if (threads[a - 1].wait != Thread::finished) {
                thread().wait = Thread::joining;
                thread().key  = a;
            }
            return 0;
        }
        if (name == "pthread_getschedparam") {
            if (b) put<int32_t>(b, 0);
            if (c) put<int32_t>(c, 0);
            return 0;
        }
        if (name == "pthread_attr_getschedpolicy" || name == "pthread_attr_getschedparam") {
            if (b) put<int32_t>(b, 0);
            return 0;
        }
        if (name == "pthread_attr_getstack") {
            const Addr base = thread().stackBase ? thread().stackBase : 0x1000000ull;
            if (b) put<Addr>(b, base);
            if (c) put<Addr>(c, 4ull << 20);
            return 0;
        }
        if (name == "pthread_detach" || name == "pthread_condattr_init" || name == "pthread_condattr_destroy"
            || name == "pthread_condattr_setclock" || name == "pthread_cond_destroy"
            || name == "pthread_setschedparam" || name == "pthread_setschedprio"
            || name == "pthread_attr_setschedpolicy" || name == "pthread_attr_setschedparam"
            || name == "pthread_attr_setinheritsched" || name == "pthread_getattr_np")
            return 0;
        if (name == "pthread_cond_wait" || name == "pthread_cond_timedwait") {
            if (name == "pthread_cond_timedwait") {
                auto tm           = get<std::array<Addr, 2>>(x[2]);
                Addr target       = tm[0] * 1000000000 + tm[1];
                thread().deadline = std::max<Addr>(1, target > epoch ? target - epoch : target);
            }
            unlock(b, current);
            thread().wait   = Thread::condition;
            thread().key    = a;
            thread().relock = b;
            return 0;
        }
        if (name == "pthread_cond_broadcast" || name == "pthread_cond_signal") {
            notifyCondition(a, name == "pthread_cond_broadcast");
            return 0;
        }
        if (name == "pthread_mutex_init" || name == "pthread_mutex_destroy" || name == "pthread_cond_init"
            || name == "pthread_mutexattr_init" || name == "pthread_mutexattr_settype"
            || name == "pthread_mutexattr_destroy" || name == "pthread_attr_init"
            || name == "pthread_attr_setdetachstate" || name == "pthread_rwlock_init" || name == "pthread_rwlock_rdlock"
            || name == "pthread_rwlock_wrlock" || name == "pthread_rwlock_tryrdlock"
            || name == "pthread_rwlock_trywrlock" || name == "pthread_rwlock_unlock"
            || name == "pthread_rwlock_destroy")
            return 0;
        throw std::runtime_error("unsupported pthread call");
    }
    Addr Host::dispatch(const string& n) {
        auto& x = state().x;
        Addr  a = x[0], b = x[1], c = x[2], d = x[3];
        if (AudioEngine::isAAudioSymbol(n)) {
            return audio ? audio->dispatch(*this, n) : Addr(-890);
        }
        if (n == "dlsym") {
            const auto sym = b ? text(b) : string{};
            if (AudioEngine::isAAudioSymbol(sym)) return trap(sym);
            if (!graphics || a) return 0;
            return graphics->dispatch(*this, n);
        }
        if (n.starts_with("gl") || n.starts_with("egl")) {
            if (!graphics) throw std::runtime_error("missing graphics backend");
            if (auto it = graphicsImports.find(n); it != graphicsImports.end()) {
                graphics->scalar(it->second, x.data());
                return 0;
            }
            if (Graphics::isStream(n)) return graphics->stream(*this, n, x.data());
            return graphics->dispatch(*this, n);
        }
        if (n.starts_with("jni:") || n.starts_with("vm:")) return java(n);
        if (n == "ndk:weak_lock" && guestWeakLock) {
            state().pc = guestWeakLock;
            return a;
        }
        if (n == "ndk:read_lock" || n == "ndk:read_unlock") {
            const Addr target = n == "ndk:read_lock" ? readers.lock : readers.unlock;
            if (!target) throw std::runtime_error("unbound NDK reader adapter");
            state().pc = target;
            return a;
        }
        if (n == "ndk:try_lock") return lock(a, false);
        if (n.starts_with("pthread_") || n == "gettid") return pthreadCall(n);
        if (n == "memalign") return allocate(b, a);
        if (n == "malloc") return allocate(a);
        if (n == "free") {
            release(a);
            return 0;
        }
        if (n == "calloc") {
            if (a && b > imageLimit / a) throw std::runtime_error("calloc overflow");
            return allocate(a * b, 16, true);
        }
        if (n == "realloc") {
            if (!a) return allocate(b);
            if (!b) {
                release(a);
                return 0;
            }
            size_t old = sizes.at(a);
            if (capacity(old) == capacity(b)) {
                sizes[a] = b;
                return a;
            }
            auto  ptr = allocate(b);
            Bytes temp(std::min(b, old));
            read(a, temp.data(), temp.size());
            write(ptr, temp.data(), temp.size());
            release(a);
            return ptr;
        }
        if (n == "posix_memalign") {
            put(a, allocate(c, b));
            return 0;
        }
        if (n == "newlocale") return alloc(256);
        if (n == "uselocale") return UINT64_MAX;
        if (n == "__ctype_get_mb_cur_max") return 1;
        if (n == "mbtowc" || n == "mbrtowc") {
            if (!b) return 0;
            auto ch = get<uint8_t>(b);
            if (!c || ch > 127) return UINT64_MAX;
            if (a) put<uint32_t>(a, ch);
            return ch != 0;
        }
        if (n == "getauxval") return a == 6 ? page : a == 16 ? 3 : 0;
        if (n == "__system_property_get") {
            put<uint8_t>(b, 0);
            return 0;
        }
        if (n == "dl_iterate_phdr" || n == "phdr_next") return iterateHeaders(n == "dl_iterate_phdr");
        if (n == "syscall" && a == 270) {
            if (b != 1) return error(3);
            if (d != 1 || x[5] != 1 || x[6]) return error(22);
            std::vector<std::array<Addr, 3>> regions(nl_dyn_regions(cpu.get(), nullptr, 0));
            if (regions.empty()) return error(14);
            nl_dyn_regions(cpu.get(), regions.front().data(), regions.size());
            auto allowed = [&](Addr ptr, Addr len, unsigned mode) {
                for (const auto& [lo, hi, access] : regions)
                    if ((access & mode) && lo <= ptr && ptr <= hi && len - 1 <= hi - ptr) return true;
                return false;
            };
            using IoVec = std::array<Addr, 2>;
            if (!allowed(c, sizeof(IoVec), 1) || !allowed(x[4], sizeof(IoVec), 1)) return error(14);
            auto [dest, capacityBytes] = get<IoVec>(c);
            auto [src, length]         = get<IoVec>(x[4]);
            auto amount                = std::min(length, capacityBytes);
            if (!amount) return 0;
            if (amount > 1 << 20) return error(22);
            if (!allowed(src, amount, 1) || !allowed(dest, amount, 2)) return error(14);
            Bytes buf(amount);
            read(src, buf.data(), amount);
            write(dest, buf.data(), amount);
            return amount;
        }
        if (n == "syscall") {
            if (a == 178) return current + 1;                                    // SYS_gettid
            if (a == 172 || a == 173) return 1;                                  // SYS_getpid / SYS_getppid
            if (a >= 174 && a <= 177) return 10000;                              // SYS_getuid/euid/gid/egid
            if (a == 124) {                                                      // SYS_sched_yield
                yield.store(true, std::memory_order_relaxed);
                return 0;
            }
            if (a == 101) {                                                      // SYS_nanosleep(req, rem)
                if (!b) return error(14);
                thread().wait     = Thread::sleeping;
                thread().deadline = gameTime.read() + get<Addr>(b) * 1000000000 + get<Addr>(b + 8);
                return 0;
            }
            if (a == 113) {                                                      // SYS_clock_gettime(clk_id, tp)
                if (!c) return error(14);
                Addr stamp = gameTime.read() + (b ? 0 : epoch);
                put<Addr>(c, stamp / 1000000000);
                put<Addr>(c + 8, stamp % 1000000000);
                return 0;
            }
            if (a == 114) {                                                      // SYS_clock_getres(clk_id, res)
                if (c) {
                    put<Addr>(c, 0);
                    put<Addr>(c + 8, 1);
                }
                return 0;
            }
            if (a == 169) {                                                      // SYS_gettimeofday(tv, tz)
                auto stamp = (gameTime.read() + epoch) / 1000;
                if (b) {
                    put<Addr>(b, stamp / 1000000);
                    put<Addr>(b + 8, stamp % 1000000);
                }
                if (c) put<Addr>(c, 0);
                return 0;
            }
            if (a == 167) {                                                      // SYS_prctl
                if (b == 15 && c) tagGuestThreadName(current, text(c, 64));      // PR_SET_NAME
                return 0;
            }
            if (a == 130 || a == 131) return 0;                                  // SYS_tkill / tgkill
            if (a == 278) {                                                      // SYS_getrandom(buf, len, flags)
                if (d & ~3ull) return error(22);
                Bytes buf(std::min<Addr>(c, 65536));
                if (!buf.empty()
                    && BCryptGenRandom(nullptr, buf.data(), ULONG(buf.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
                    throw std::runtime_error("entropy unavailable");
                write(b, buf.data(), buf.size());
                return buf.size();
            }
            return error(38);
        }
        if (n == "getpagesize") return page;
        if (n == "getpid") return 1;
        if (n == "dlopen") {
            if (!a) return 0xAA0D1000ull;
            const auto raw   = text(a);
            const auto slash = raw.rfind('/');
            const auto base  = slash == string::npos ? string_view(raw) : string_view(raw).substr(slash + 1);
            if (base == "libaaudio.so") return 0xAA0D1001ull;
            if (base == "libandroid.so" || base == "libc.so" || base == "libm.so" || base == "libdl.so"
                || base == "liblog.so" || base == "libEGL.so" || base == "libGLESv2.so" || base == "libGLESv3.so")
                return 0xAA0D1002ull;
            linkError = cstring("dynamic loading unavailable: " + string(base));
            return 0;
        }
        if (n == "dlclose") return 0;
        if (n == "dlerror") return std::exchange(linkError, 0);
        if (n == "__errno") return thread().queries.error;
        if (n == "clock_gettime") {
            Addr stamp = gameTime.read() + (a ? 0 : epoch);
            put<Addr>(b, stamp / 1000000000);
            put<Addr>(b + 8, stamp % 1000000000);
            return 0;
        }
        if (n == "time") {
            Addr stamp = (gameTime.read() + epoch) / 1000000000;
            if (a) put(a, stamp);
            return stamp;
        }
        if (n == "srand") {
            random.seed(uint32_t(a));
            return 0;
        }
        if (n == "rand") return random() & 0x7fffffff;
        if (n == "__cxa_atexit" || n == "sigaction" || n == "freelocale") return 0;
        if (n == "localeconv") {
            if (!locale) {
                locale   = alloc(96);
                auto dot = cstring(".");
                for (int i = 0; i < 10; i++) put(locale + 8 * i, dot + (i ? 1 : 0));
                write(locale + 80, Bytes(14, 127).data(), 14);
            }
            return locale;
        }
        if (n.starts_with("sem_")) {
            if (n == "sem_init") {
                if (b || c > INT32_MAX) return error(22);
                semaphores[a] = uint32_t(c);
                return 0;
            }
            if (!semaphores.contains(a)) return error(22);
            auto& count = semaphores.at(a);
            if (n == "sem_post") return postSemaphore(a) ? 0 : error(75);
            if (n == "sem_destroy") {
                semaphores.erase(a);
                return 0;
            }
            if (n == "sem_wait" || n == "sem_trywait") {
                if (count) {
                    --count;
                    return 0;
                }
                if (n == "sem_trywait") return error(11);
                thread().wait = Thread::semaphore;
                thread().key  = a;
                return 0;
            }
        }
        if (n == "__android_log_vprint" || n == "__android_log_print" || n == "__android_log_write") {
            if (logSink) {
                const auto prio = uint32_t(a);
                const auto tag = b ? text(b, 256) : string{};
                const bool isPyTag = (tag == "Python" || tag == "python");
                if (isPyTag || prio >= 6) {
                    const string_view lvl = prio >= 6 ? "E" : prio == 5 ? "W" : prio <= 3 ? "D" : "I";
                    string body;
                    if (n == "__android_log_write") body = c ? text(c, 65536) : string{};
                    else if (n == "__android_log_print") body = formatGuestLog(c, 0, 3);
                    else body = formatGuestLog(c, d, 3);
                    emitLog(lvl, tag.empty() ? body : ("[" + tag + "] " + body));
                }
            }
            return 1;
        }
        if (n == "sincos") {
            auto dval = std::bit_cast<double>(state().v[0][0]);
            if (a) put<double>(a, std::sin(dval));
            if (b) put<double>(b, std::cos(dval));
            return 0;
        }
        if (n == "nextafter") {
            auto p          = std::bit_cast<double>(state().v[0][0]);
            auto q          = std::bit_cast<double>(state().v[1][0]);
            state().v[0][0] = std::bit_cast<uint64_t>(std::nextafter(p, q));
            return 0;
        }
        if (n == "sinf" || n == "cosf" || n == "sincosf" || n == "nextafterf") {
            auto f = std::bit_cast<float>(uint32_t(state().v[0][0]));
            if (n == "sincosf") {
                put<float>(a, std::sin(f));
                put<float>(b, std::cos(f));
                return 0;
            }
            auto result     = n == "sinf" ? std::sin(f)
                            : n == "cosf" ? std::cos(f)
                                          : std::nextafter(f, std::bit_cast<float>(uint32_t(state().v[1][0])));
            state().v[0][0] = std::bit_cast<uint32_t>(result);
            return 0;
        }
        if (n == "__strncpy_chk2" || n == "__strncpy_chk" || n == "strncpy") {
            if (c > 65536 || (n != "strncpy" && c > d)) throw std::runtime_error("strncpy bound");
            auto str = text(b, c);
            str.resize(c);
            write(a, str.data(), c);
            return a;
        }
        if (n == "strrchr" || n == "strchr") {
            auto s = text(a);
            s.push_back(0);
            auto at = n == "strrchr" ? s.rfind(char(b)) : s.find(char(b));
            return at == string::npos ? 0 : a + at;
        }
        if (n == "strlen" || n == "__strlen_chk") {
            auto len = text(a).size();
            if (n == "__strlen_chk" && len >= b) throw std::runtime_error("strlen bound");
            return len;
        }
        if (n == "strcmp" || n == "strncmp") {
            auto limit = n == "strncmp" ? c : 1 << 20;
            return text(a, limit).compare(text(b, limit));
        }
        if (n == "memcpy" || n == "memmove" || n == "memset" || n == "memcmp" || n == "memchr" || n == "__memcpy_chk"
            || n == "__memmove_chk" || n == "__memset_chk") {
            if (c > 128 << 20 || (n.starts_with("__") && c > d)) throw std::runtime_error("memory transfer bound");
            Bytes buf(c);
            if (n == "memcmp" || n == "memchr") {
                read(a, buf.data(), c);
                if (n == "memchr") {
                    auto i = std::find(buf.begin(), buf.end(), uint8_t(b));
                    return i == buf.end() ? 0 : a + (i - buf.begin());
                }
                Bytes second(c);
                read(b, second.data(), c);
                return std::memcmp(buf.data(), second.data(), c);
            }
            if (n.find("memset") != string::npos) std::fill(buf.begin(), buf.end(), uint8_t(b));
            else read(b, buf.data(), c);
            write(a, buf.data(), c);
            return a;
        }
        if (n == "open" || n == "__open_2") {
            auto   path = text(a);
            string data;
            if (path == "/proc/cpuinfo")
                data = "processor\t: 0\nFeatures\t: fp asimd\nCPU implementer\t: 0x41\nCPU architecture: 8\nCPU "
                       "variant\t: 0x0\nCPU part\t: 0xd03\nCPU revision\t: 0\n\n";
            else if (
                path == "/sys/devices/system/cpu/online" || path == "/sys/devices/system/cpu/possible"
                || path == "/sys/devices/system/cpu/present"
            )
                data = "0\n";
            else if (path != "/dev/urandom") return ioCall(n);
            auto fd   = nextFd++;
            files[fd] = Bytes(data.begin(), data.end());
            if (path == "/dev/urandom") entropy.insert(fd);
            return fd;
        }
        if ((n == "read" || n == "__read_chk") && files.contains(int(a))) {
            if (n == "__read_chk" && c > d) throw std::runtime_error("read bound");
            if (entropy.contains(a)) {
                Bytes buf(std::min<Addr>(c, 65536));
                if (!buf.empty()
                    && BCryptGenRandom(nullptr, buf.data(), ULONG(buf.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
                    throw std::runtime_error("entropy unavailable");
                write(b, buf.data(), buf.size());
                return buf.size();
            }
            auto& f    = files.at(int(a));
            auto  size = std::min(c, f.size());
            write(b, f.data(), size);
            f.erase(f.begin(), f.begin() + size);
            return size;
        }
        if (n == "close" && files.erase(int(a))) {
            entropy.erase(a);
            return 0;
        }
        if ((n == "stat" && text(a) == "/dev/urandom") || (n == "fstat" && entropy.contains(a))) {
            std::array<Addr, 16> st{2, 9, 0x1000021b6ull, 0, 0x109, 0, 0, 4096};
            write(b, st.data(), 128);
            return 0;
        }
        if (n == "pipe") {
            pipes[nextFd] = {};
            put(a, nextFd++);
            put(a + 4, nextFd++);
            return 0;
        }
        if (n == "ALooper_prepare" || n == "ALooper_forThread") return thread().state.tls + 1024;
        if (n == "ALooper_acquire" || n == "fcntl") return 0;
        if (n == "ALooper_addFd") {
            sources[b] = {a, c, d, x[4], x[5]};
            return 1;
        }
        if (n == "AConfiguration_new") return alloc(256);
        if (n == "AConfiguration_fromAssetManager") return 0;
        if (n == "AConfiguration_getLanguage" || n == "AConfiguration_getCountry") {
            write(b, n.ends_with("Language") ? "zh" : "CN", 2);
            return 0;
        }
        if (n == "AAssetManager_fromJava" && b == assets) return assets;
        if (n == "ANativeWindow_getFormat" && a == window) return 1;
        if (n == "ANativeWindow_getWidth" && a == window) return probing ? graphics->layout.width : smokeWidth;
        if (n == "ANativeWindow_getHeight" && a == window) return probing ? graphics->layout.height : smokeHeight;
        if (n == "ANativeWindow_lock" && a == window && !locked && !c) {
            if (!pixels) pixels = alloc(smokeWidth * smokeHeight * 4);
            std::array<uint32_t, 4> meta{smokeWidth, smokeHeight, smokeWidth, 1};
            write(b, meta.data(), 16);
            put(b + 16, pixels);
            locked = true;
            return 0;
        }
        if (n == "ANativeWindow_unlockAndPost" && a == window && locked) {
            frame.resize(smokeWidth * smokeHeight * 4);
            read(pixels, frame.data(), frame.size());
            locked = false;
            return 0;
        }
        if (n.starts_with("A") || n.starts_with("_ZN5tracy") || n.starts_with("___tracy")) return android(n);
        return libc(n);
    }

    void Host::emitLog(string_view level, string_view rawText) {
        if (!logSink || rawText.empty()) return;
        size_t pos = 0;
        while (pos < rawText.size()) {
            auto nl = rawText.find('\n', pos);
            auto piece = nl == string_view::npos ? rawText.substr(pos) : rawText.substr(pos, nl - pos);
            if (!piece.empty() && piece.back() == '\r') piece.remove_suffix(1);
            if (!piece.empty()) logSink(level, piece);
            if (nl == string_view::npos) break;
            pos = nl + 1;
        }
    }

    void Host::emitGuestOut(bool isErr, string_view chunk) {
        if (!logSink || chunk.empty()) return;
        auto& buf = isErr ? stderrBuf : stdoutBuf;
        buf.append(chunk.data(), chunk.size());
        if (buf.size() > 65536) {
            emitLog(isErr ? "E" : "I", buf);
            buf.clear();
            return;
        }
        size_t startPos = 0;
        for (;;) {
            auto nl = buf.find('\n', startPos);
            if (nl == string::npos) break;
            string_view line(buf.data() + startPos, nl - startPos);
            if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
            if (!line.empty()) logSink(isErr ? "E" : "I", line);
            startPos = nl + 1;
        }
        if (startPos > 0) buf.erase(0, startPos);
    }

    bool Host::queryNativeIsInGame() {
        if (!nativeIsInGameEntry) return true;
        if (current != 0 || threads.empty() || threads[0].wait != Thread::parked || uiCaller || pendingUi) {
            return true;
        }
        return call(nativeIsInGameEntry, {env, activity}) != 0;
    }

    void Host::updateTopScreen(string_view topUi) {
        const auto   dotPos = topUi.rfind('.');
        const string leaf(dotPos == string_view::npos ? topUi : topUi.substr(dotPos + 1));
        if (leaf.empty()) return;
        const bool isHud = (leaf == "hud_screen" || leaf == "in_game_play_screen");
        if (leaf != screen) {
            screen = leaf;
        }
        if (isHud) {
            if (!controls.inGame && gameTime.realtime() && !editor.visible) {
                setGameplay(true);
            }
        } else if (controls.inGame) {
            setGameplay(false);
        }
    }

    void Host::enterRealtimeMode() {
        stage          = Stage::frame;
        pairingPaused_ = false;
        if (!gameTime.realtime()) {
            gameTime.startRealtime();
            if (!realtimeInitialized_) {
                realtimeInitialized_ = true;
                nl_dyn_realtime(cpu.get());
            }
            if (laneLimit > 1 && !worker) enableWorkers();
            if (graphics) graphics->beginHud();
        }
        if ((screen == "hud_screen" || screen == "in_game_play_screen") && !editor.visible) {
            setGameplay(true);
        }
    }

    void Host::leaveRealtimeMode() {
        stage          = Stage::startWorld;
        pairingPaused_ = true;
        setGameplay(false);
        gameTime.pauseRealtime();
    }

    Addr Host::beginJsCall(const string& payloadJson, Addr& outCallback) {
        auto& x     = state().x;
        x[1]        = activity;
        x[2]        = makeString(payloadJson);
        outCallback = object("com/facebook/react/bridge/Callback");
        x[3]        = outCallback;
        state().pc  = rpcEntry;
        return env;
    }

    bool Host::decodeJsReply(
        Addr receiver,
        const Method& m,
        Addr va,
        int32_t& outCode,
        string& outJson
    ) const {
        if (receiver == 0) return false;
        int off = get<int>(va + 24);
        Addr firstArg = get<Addr>(off < 0 ? get<Addr>(va + 8) + off : get<Addr>(va));
        outCode = int32_t(firstArg);
        if (m.name == "Reject" && m.signature == "(I)V") {
            outJson.clear();
            return true;
        }
        if (m.name == "Result" && m.signature == "(ILjava/lang/String;)V") {
            int curOff = off;
            Addr stackPtr = get<Addr>(va);
            Addr gpPtr = get<Addr>(va + 8);
            auto stepArg = [&]() -> Addr {
                if (curOff < 0) {
                    Addr v = get<Addr>(gpPtr + curOff);
                    curOff += 8;
                    return v;
                }
                Addr v = get<Addr>(stackPtr);
                stackPtr += 8;
                return v;
            };
            (void)stepArg();
            Addr strHandle = stepArg();
            auto it = strings.find(strHandle);
            outJson = it != strings.end() ? it->second : string{};
            return true;
        }
        return false;
    }
} // namespace apk
