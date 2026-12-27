#include "mcdk_api.h"

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <mutex>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <pdh.h>
#include <psapi.h>
#include <tlhelp32.h>
#endif

namespace {

    void appendJsonEscapedStr(std::string& out, const std::string& value) {
        out.push_back('"');
        for (const unsigned char ch : value) {
            switch (ch) {
            case '"':  out.append("\\\""); break;
            case '\\': out.append("\\\\"); break;
            case '\b': out.append("\\b"); break;
            case '\f': out.append("\\f"); break;
            case '\n': out.append("\\n"); break;
            case '\r': out.append("\\r"); break;
            case '\t': out.append("\\t"); break;
            default:
                if (ch < 0x20) {
                    char hexBuf[8];
                    std::snprintf(hexBuf, sizeof(hexBuf), "\\u%04x", static_cast<unsigned int>(ch));
                    out.append(hexBuf);
                } else {
                    out.push_back(static_cast<char>(ch));
                }
                break;
            }
        }
        out.push_back('"');
    }

#ifdef _WIN32

    std::string wideToUtf8(const std::wstring& w) {
        if (w.empty()) {
            return {};
        }
        const int sz = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
        if (sz <= 0) {
            return {};
        }
        std::string s(static_cast<std::size_t>(sz), '\0');
        WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), s.data(), sz, nullptr, nullptr);
        return s;
    }

    std::wstring getSelfModuleDir() {
        HMODULE hSelf = nullptr;
        if (!GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                reinterpret_cast<LPCWSTR>(&getSelfModuleDir),
                &hSelf
            )
            || hSelf == nullptr) {
            return L".";
        }
        wchar_t buf[4096]{};
        const DWORD len = GetModuleFileNameW(hSelf, buf, static_cast<DWORD>(std::size(buf)));
        if (len == 0) {
            return L".";
        }
        std::wstring full(buf, len);
        const auto pos = full.find_last_of(L"\\/");
        return pos != std::wstring::npos ? full.substr(0, pos) : L".";
    }

    std::wstring resolveGpuHookDllPath() {
        const std::wstring selfDir = getSelfModuleDir();
        const std::wstring cand1   = selfDir + L"\\gpu_hook.dll";
        if (GetFileAttributesW(cand1.c_str()) != INVALID_FILE_ATTRIBUTES) {
            return cand1;
        }
        // 回退：检查 CMake 构建期兄弟目录 ../gpu_hook/gpu_hook.dll
        std::error_code ec;
        const auto sibling = std::filesystem::path(selfDir).parent_path() / L"gpu_hook" / L"gpu_hook.dll";
        if (std::filesystem::exists(sibling, ec)) {
            return sibling.wstring();
        }
        return cand1;
    }

    // ─── CPU 核心亲和性限制器 ─────────────────────────────────────────────────
    class CpuLimiter {
    public:
        CpuLimiter() {
            SYSTEM_INFO si{};
            GetSystemInfo(&si);
            totalCores_ = (si.dwNumberOfProcessors > 0 && si.dwNumberOfProcessors < 64u)
                            ? si.dwNumberOfProcessors
                            : (si.dwNumberOfProcessors >= 64u ? 64u : 1u);
        }

        ~CpuLimiter() {
            removeAll();
        }

        bool applyLimit(uint32_t pid, uint32_t percent) {
            percent = std::clamp(percent, 1u, 99u);

            // 若已有旧记录，优先沿用原始亲和性掩码
            DWORD_PTR savedOrigAff = 0;
            auto existingIt        = entries_.find(pid);
            if (existingIt != entries_.end()) {
                savedOrigAff = existingIt->second.origAffinity;
                if (existingIt->second.hProcess && existingIt->second.hProcess != INVALID_HANDLE_VALUE) {
                    CloseHandle(existingIt->second.hProcess);
                }
                entries_.erase(existingIt);
            }

            HANDLE hProcess = OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY_INFORMATION, FALSE, pid);
            if (!hProcess) {
                return false;
            }

            DWORD_PTR procAff = 0, sysAff = 0;
            if (!GetProcessAffinityMask(hProcess, &procAff, &sysAff) || sysAff == 0) {
                CloseHandle(hProcess);
                return false;
            }

            const DWORD_PTR origAffinity = savedOrigAff != 0 ? savedOrigAff : procAff;

            DWORD avail = 0;
            for (DWORD_PTR tmp = sysAff; tmp != 0; tmp >>= 1) {
                if (tmp & 1) {
                    ++avail;
                }
            }
            if (avail == 0) {
                avail = totalCores_;
            }

            const DWORD raw    = static_cast<DWORD>(static_cast<uint64_t>(avail) * percent / 100u);
            const DWORD target = std::clamp<DWORD>(raw, 1, avail);

            DWORD_PTR newAff = 0;
            DWORD     cnt    = 0;
            for (int bit = 0; bit < 64 && cnt < target; ++bit) {
                if (sysAff & (DWORD_PTR(1) << bit)) {
                    newAff |= (DWORD_PTR(1) << bit);
                    ++cnt;
                }
            }

            if (!SetProcessAffinityMask(hProcess, newAff)) {
                CloseHandle(hProcess);
                return false;
            }

            entries_[pid] = Entry{hProcess, percent, origAffinity};
            return true;
        }

        void removeLimit(uint32_t pid, bool processStillAlive = true) {
            auto it = entries_.find(pid);
            if (it == entries_.end()) {
                return;
            }
            if (it->second.hProcess && it->second.hProcess != INVALID_HANDLE_VALUE) {
                if (processStillAlive && it->second.origAffinity != 0) {
                    SetProcessAffinityMask(it->second.hProcess, it->second.origAffinity);
                }
                CloseHandle(it->second.hProcess);
            }
            entries_.erase(it);
        }

        void removeAll() {
            for (auto& [_, e] : entries_) {
                if (e.hProcess && e.hProcess != INVALID_HANDLE_VALUE) {
                    if (e.origAffinity != 0) {
                        SetProcessAffinityMask(e.hProcess, e.origAffinity);
                    }
                    CloseHandle(e.hProcess);
                }
            }
            entries_.clear();
        }

        void pruneDeadPids(const std::unordered_set<uint32_t>& alivePids) {
            std::vector<uint32_t> dead;
            for (const auto& [pid, _] : entries_) {
                if (alivePids.find(pid) == alivePids.end()) {
                    dead.push_back(pid);
                }
            }
            for (const uint32_t pid : dead) {
                removeLimit(pid, false);
            }
        }

        bool hasLimit(uint32_t pid) const {
            return entries_.find(pid) != entries_.end();
        }

        uint32_t getLimit(uint32_t pid) const {
            const auto it = entries_.find(pid);
            return it != entries_.end() ? it->second.limitPct : 0u;
        }

        uint32_t totalCores() const {
            return static_cast<uint32_t>(totalCores_);
        }

    private:
        struct Entry {
            HANDLE    hProcess     = nullptr;
            uint32_t  limitPct     = 0;
            DWORD_PTR origAffinity = 0;
        };
        DWORD                               totalCores_ = 1;
        std::unordered_map<uint32_t, Entry> entries_;
    };

    // ─── Job Object 进程内存限制器 ────────────────────────────────────────────
    class MemoryLimiter {
    public:
        ~MemoryLimiter() {
            removeAll();
        }

        bool applyLimit(uint32_t pid, uint64_t limitBytes) {
            // 若我们已为该进程持有 Job Object，直接就地修改其内存上限（Windows 不允许从已有 Job 移除进程）
            auto existingIt = jobs_.find(pid);
            if (existingIt != jobs_.end() && existingIt->second.hJob != nullptr) {
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
                jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY;
                jeli.ProcessMemoryLimit               = static_cast<SIZE_T>(limitBytes);
                if (SetInformationJobObject(existingIt->second.hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli))) {
                    existingIt->second.limitBytes = limitBytes;
                    existingIt->second.active     = true;
                    return true;
                }
                return false;
            }

            HANDLE hProc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            if (!hProc) {
                return false;
            }

            HANDLE hJob = CreateJobObjectW(nullptr, nullptr);
            if (!hJob) {
                CloseHandle(hProc);
                return false;
            }

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
            jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY;
            jeli.ProcessMemoryLimit               = static_cast<SIZE_T>(limitBytes);

            if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli))) {
                CloseHandle(hJob);
                CloseHandle(hProc);
                return false;
            }

            if (!AssignProcessToJobObject(hJob, hProc)) {
                CloseHandle(hJob);
                CloseHandle(hProc);
                return false;
            }

            CloseHandle(hProc);
            jobs_[pid] = JobEntry{hJob, limitBytes, true};
            return true;
        }

        void removeLimit(uint32_t pid, bool keepHandleForReuse = true) {
            auto it = jobs_.find(pid);
            if (it == jobs_.end()) {
                return;
            }
            if (it->second.hJob) {
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
                jeli.BasicLimitInformation.LimitFlags = 0;
                SetInformationJobObject(it->second.hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
                if (!keepHandleForReuse) {
                    CloseHandle(it->second.hJob);
                    jobs_.erase(it);
                    return;
                }
            }
            it->second.limitBytes = 0;
            it->second.active     = false;
        }

        void removeAll() {
            for (auto& [_, entry] : jobs_) {
                if (entry.hJob) {
                    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
                    jeli.BasicLimitInformation.LimitFlags = 0;
                    SetInformationJobObject(entry.hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
                    CloseHandle(entry.hJob);
                }
            }
            jobs_.clear();
        }

        void pruneDeadPids(const std::unordered_set<uint32_t>& alivePids) {
            std::vector<uint32_t> dead;
            for (const auto& [pid, _] : jobs_) {
                if (alivePids.find(pid) == alivePids.end()) {
                    dead.push_back(pid);
                }
            }
            for (const uint32_t pid : dead) {
                removeLimit(pid, false);
            }
        }

        bool hasLimit(uint32_t pid) const {
            const auto it = jobs_.find(pid);
            return it != jobs_.end() && it->second.active;
        }

        uint64_t getLimit(uint32_t pid) const {
            const auto it = jobs_.find(pid);
            return (it != jobs_.end() && it->second.active) ? it->second.limitBytes : 0ULL;
        }

    private:
        struct JobEntry {
            HANDLE   hJob       = nullptr;
            uint64_t limitBytes = 0;
            bool     active     = false;
        };
        std::unordered_map<uint32_t, JobEntry> jobs_;
    };

    // ─── NtSetInformationProcess 磁盘 IO 优先级限制器 ─────────────────────────
    class IoLimiter {
    public:
        ~IoLimiter() {
            removeAll();
        }

        bool applyLimit(uint32_t pid) {
            auto fn = resolveNtSetInfo();
            if (!fn) {
                return false;
            }
            HANDLE hProc = OpenProcess(PROCESS_SET_INFORMATION, FALSE, pid);
            if (!hProc) {
                return false;
            }
            ULONG priority = 0; // IoPriorityVeryLow
            const LONG st  = fn(hProc, 33 /* ProcessIoPriority */, &priority, sizeof(priority));
            CloseHandle(hProc);
            if (st >= 0) {
                limited_.insert(pid);
                return true;
            }
            return false;
        }

        void removeLimit(uint32_t pid, bool processStillAlive = true) {
            if (limited_.erase(pid) == 0 || !processStillAlive) {
                return;
            }
            if (auto fn = resolveNtSetInfo()) {
                if (HANDLE hProc = OpenProcess(PROCESS_SET_INFORMATION, FALSE, pid)) {
                    ULONG priority = 2; // IoPriorityNormal
                    fn(hProc, 33, &priority, sizeof(priority));
                    CloseHandle(hProc);
                }
            }
        }

        void removeAll() {
            auto fn = resolveNtSetInfo();
            for (const uint32_t pid : limited_) {
                if (fn) {
                    if (HANDLE hProc = OpenProcess(PROCESS_SET_INFORMATION, FALSE, pid)) {
                        ULONG priority = 2;
                        fn(hProc, 33, &priority, sizeof(priority));
                        CloseHandle(hProc);
                    }
                }
            }
            limited_.clear();
        }

        void pruneDeadPids(const std::unordered_set<uint32_t>& alivePids) {
            for (auto it = limited_.begin(); it != limited_.end();) {
                if (alivePids.find(*it) == alivePids.end()) {
                    it = limited_.erase(it);
                } else {
                    ++it;
                }
            }
        }

        bool hasLimit(uint32_t pid) const {
            return limited_.find(pid) != limited_.end();
        }

    private:
        using PFN_NtSetInfo = LONG(NTAPI*)(HANDLE, int, PVOID, ULONG);

        static PFN_NtSetInfo resolveNtSetInfo() {
            static PFN_NtSetInfo sFn = []() -> PFN_NtSetInfo {
                HMODULE hNtdll = GetModuleHandleW(L"ntdll.dll");
                if (!hNtdll) {
                    return nullptr;
                }
                return reinterpret_cast<PFN_NtSetInfo>(GetProcAddress(hNtdll, "NtSetInformationProcess"));
            }();
            return sFn;
        }

        std::unordered_set<uint32_t> limited_;
    };

    // ─── OpenGL SwapBuffers 注入式 GPU 算力限制器 ─────────────────────────────
    class GpuLimiter {
    public:
        ~GpuLimiter() {
            removeAll();
        }

        static bool isHookAvailable() {
            const std::wstring dllPath = resolveGpuHookDllPath();
            return GetFileAttributesW(dllPath.c_str()) != INVALID_FILE_ATTRIBUTES;
        }

        bool applyLimit(uint32_t pid, uint32_t percent) {
            percent = std::clamp(percent, 1u, 99u);
            if (!isHookAvailable()) {
                return false;
            }

            auto it = entries_.find(pid);
            if (it == entries_.end() || !it->second.injected) {
                if (!injectDll(pid)) {
                    return false;
                }
                entries_[pid].injected = true;
                Sleep(150);
            }

            if (!sendPercent(pid, percent)) {
                return false;
            }
            entries_[pid].limitPct = percent;
            entries_[pid].active   = true;
            return true;
        }

        void removeLimit(uint32_t pid, bool processStillAlive = true) {
            auto it = entries_.find(pid);
            if (it == entries_.end()) {
                return;
            }
            if (processStillAlive && it->second.injected) {
                sendPercent(pid, 0);
            }
            if (!processStillAlive) {
                entries_.erase(it);
            } else {
                it->second.limitPct = 0;
                it->second.active   = false;
            }
        }

        void removeAll() {
            for (auto& [pid, entry] : entries_) {
                if (entry.injected && entry.active) {
                    sendPercent(pid, 0);
                }
            }
            entries_.clear();
        }

        void pruneDeadPids(const std::unordered_set<uint32_t>& alivePids) {
            for (auto it = entries_.begin(); it != entries_.end();) {
                if (alivePids.find(it->first) == alivePids.end()) {
                    it = entries_.erase(it);
                } else {
                    ++it;
                }
            }
        }

        bool hasLimit(uint32_t pid) const {
            const auto it = entries_.find(pid);
            return it != entries_.end() && it->second.active;
        }

        uint32_t getLimit(uint32_t pid) const {
            const auto it = entries_.find(pid);
            return (it != entries_.end() && it->second.active) ? it->second.limitPct : 0u;
        }

    private:
        struct Entry {
            uint32_t limitPct = 0;
            bool     injected = false;
            bool     active   = false;
        };

        static bool injectDll(uint32_t pid) {
            const std::wstring dllPath = resolveGpuHookDllPath();
            if (GetFileAttributesW(dllPath.c_str()) == INVALID_FILE_ATTRIBUTES) {
                return false;
            }

            HANDLE hProcess = OpenProcess(
                PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ,
                FALSE,
                pid
            );
            if (!hProcess) {
                return false;
            }

            const std::size_t pathBytes = (dllPath.size() + 1) * sizeof(wchar_t);
            LPVOID remoteMem            = VirtualAllocEx(hProcess, nullptr, pathBytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
            if (!remoteMem) {
                CloseHandle(hProcess);
                return false;
            }

            if (!WriteProcessMemory(hProcess, remoteMem, dllPath.c_str(), pathBytes, nullptr)) {
                VirtualFreeEx(hProcess, remoteMem, 0, MEM_RELEASE);
                CloseHandle(hProcess);
                return false;
            }

            HMODULE hKernel32 = GetModuleHandleW(L"kernel32.dll");
            FARPROC loadLib   = hKernel32 ? GetProcAddress(hKernel32, "LoadLibraryW") : nullptr;
            if (!loadLib) {
                VirtualFreeEx(hProcess, remoteMem, 0, MEM_RELEASE);
                CloseHandle(hProcess);
                return false;
            }

            HANDLE hThread = CreateRemoteThread(
                hProcess,
                nullptr,
                0,
                reinterpret_cast<LPTHREAD_START_ROUTINE>(loadLib),
                remoteMem,
                0,
                nullptr
            );
            if (!hThread) {
                VirtualFreeEx(hProcess, remoteMem, 0, MEM_RELEASE);
                CloseHandle(hProcess);
                return false;
            }

            const DWORD waitRes = WaitForSingleObject(hThread, 5000);
            if (waitRes != WAIT_OBJECT_0) {
                // 远程线程尚未结束：严禁提前释放仍在被 LoadLibraryW 读取的远程路径内存，避免目标游戏进程崩溃
                CloseHandle(hThread);
                CloseHandle(hProcess);
                return false;
            }
            DWORD exitCode = 0;
            const BOOL gotCode = GetExitCodeThread(hThread, &exitCode);
            CloseHandle(hThread);
            VirtualFreeEx(hProcess, remoteMem, 0, MEM_RELEASE);
            CloseHandle(hProcess);
            return gotCode != FALSE && exitCode != 0 && exitCode != STILL_ACTIVE;
        }

        static bool sendPercent(uint32_t pid, uint32_t pct) {
            wchar_t pipeName[64]{};
            swprintf_s(pipeName, L"\\\\.\\pipe\\mcperf_gpu_%u", pid);

            HANDLE hPipe = INVALID_HANDLE_VALUE;
            for (int retry = 0; retry < 25; ++retry) {
                hPipe = CreateFileW(pipeName, GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
                if (hPipe != INVALID_HANDLE_VALUE) {
                    break;
                }
                if (GetLastError() == ERROR_PIPE_BUSY) {
                    WaitNamedPipeW(pipeName, 150);
                } else {
                    Sleep(100);
                }
            }
            if (hPipe == INVALID_HANDLE_VALUE) {
                return false;
            }

            struct GpuLimitCommand {
                uint32_t pct;
                uint32_t hostPid;
            } cmd{pct, GetCurrentProcessId()};
            DWORD written = 0;
            const BOOL ok = WriteFile(hPipe, &cmd, sizeof(cmd), &written, nullptr);
            CloseHandle(hPipe);
            return ok != FALSE && written == sizeof(cmd);
        }

        std::unordered_map<uint32_t, Entry> entries_;
    };

    // ─── 进程性能指标扫描与限制管理器 ─────────────────────────────────────────
    class PerfLimiterManager {
    public:
        static PerfLimiterManager& instance() {
            static PerfLimiterManager mgr;
            return mgr;
        }

        PerfLimiterManager() {
            if (PdhOpenQueryW(nullptr, 0, &pdhQuery_) == ERROR_SUCCESS) {
                if (PdhAddEnglishCounterW(pdhQuery_, L"\\GPU Engine(*)\\Utilization Percentage", 0, &pdhCounter_)
                    == ERROR_SUCCESS) {
                    PdhCollectQueryData(pdhQuery_);
                    pdhValid_ = true;
                }
            }
        }

        ~PerfLimiterManager() {
            shutdown();
            if (pdhQuery_) {
                PdhCloseQuery(pdhQuery_);
                pdhQuery_ = nullptr;
            }
        }

        std::string scanProcessesJson() {
            std::lock_guard lock(mutex_);

            MEMORYSTATUSEX ms{};
            ms.dwLength = sizeof(ms);
            const uint64_t totalMemMB = GlobalMemoryStatusEx(&ms)
                                          ? (ms.ullTotalPhys / (1024ULL * 1024ULL))
                                          : 8192ULL;

            const std::wstring hookPathW = resolveGpuHookDllPath();
            const bool hookAvail         = GetFileAttributesW(hookPathW.c_str()) != INVALID_FILE_ATTRIBUTES;

            // 先一次性采样 PDH GPU 数据，供本次快照内所有目标 PID 共用
            std::unordered_map<uint32_t, double> gpuByPid;
            if (pdhValid_ && PdhCollectQueryData(pdhQuery_) == ERROR_SUCCESS) {
                DWORD bufSize = 0, itemCount = 0;
                PdhGetFormattedCounterArrayW(pdhCounter_, PDH_FMT_DOUBLE, &bufSize, &itemCount, nullptr);
                if (bufSize > 0) {
                    std::vector<BYTE> rawBuf(bufSize);
                    auto* items = reinterpret_cast<PDH_FMT_COUNTERVALUE_ITEM_W*>(rawBuf.data());
                    if (PdhGetFormattedCounterArrayW(pdhCounter_, PDH_FMT_DOUBLE, &bufSize, &itemCount, items)
                        == ERROR_SUCCESS) {
                        for (DWORD i = 0; i < itemCount; ++i) {
                            const wchar_t* pos = std::wcsstr(items[i].szName, L"pid_");
                            if (pos) {
                                wchar_t* endPtr = nullptr;
                                const unsigned long parsedPid = std::wcstoul(pos + 4, &endPtr, 10);
                                if (parsedPid > 0 && endPtr && *endPtr == L'_') {
                                    gpuByPid[static_cast<uint32_t>(parsedPid)] += items[i].FmtValue.doubleValue;
                                }
                            }
                        }
                    }
                }
            }

            struct SampledProc {
                uint32_t    pid;
                std::string name;
                const char* kind;
                std::string exePath;
                double      cpuUsage;
                double      gpuUsage;
                uint64_t    memoryUsage;
                uint64_t    ioReadBytes;
                uint64_t    ioWriteBytes;
            };
            std::vector<SampledProc> procs;
            std::unordered_set<uint32_t> alivePids;

            HANDLE hSnap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (hSnap != INVALID_HANDLE_VALUE) {
                PROCESSENTRY32W pe{};
                pe.dwSize = sizeof(pe);
                if (Process32FirstW(hSnap, &pe)) {
                    do {
                        const char* kind = classifyProcess(pe.szExeFile);
                        if (!kind) {
                            continue;
                        }
                        const uint32_t pid = pe.th32ProcessID;
                        HANDLE hProc       = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
                        if (!hProc) {
                            continue;
                        }

                        alivePids.insert(pid);

                        wchar_t pathBuf[2048]{};
                        DWORD pathLen = static_cast<DWORD>(std::size(pathBuf));
                        std::string exePath;
                        if (QueryFullProcessImageNameW(hProc, 0, pathBuf, &pathLen) && pathLen > 0) {
                            exePath = wideToUtf8(std::wstring(pathBuf, pathLen));
                        }

                        const double cpuUsage      = measureCpuUsageLocked(pid, hProc);
                        const double gpuUsage      = std::min(100.0, gpuByPid[pid]);
                        const uint64_t memUsage    = measureMemoryUsage(hProc);
                        const auto [ioRead, ioWrt] = measureIoRateLocked(pid, hProc);

                        CloseHandle(hProc);

                        procs.push_back(SampledProc{
                            pid,
                            wideToUtf8(pe.szExeFile),
                            kind,
                            std::move(exePath),
                            cpuUsage,
                            gpuUsage,
                            memUsage,
                            ioRead,
                            ioWrt
                        });
                    } while (Process32NextW(hSnap, &pe));
                }
                CloseHandle(hSnap);
            }

            // 清理已退出进程的采样缓存与限流句柄
            for (auto it = cpuPrev_.begin(); it != cpuPrev_.end();) {
                it = (alivePids.find(it->first) == alivePids.end()) ? cpuPrev_.erase(it) : std::next(it);
            }
            for (auto it = ioPrev_.begin(); it != ioPrev_.end();) {
                it = (alivePids.find(it->first) == alivePids.end()) ? ioPrev_.erase(it) : std::next(it);
            }
            cpuLimiter_.pruneDeadPids(alivePids);
            memLimiter_.pruneDeadPids(alivePids);
            ioLimiter_.pruneDeadPids(alivePids);
            gpuLimiter_.pruneDeadPids(alivePids);

            std::string json;
            json.reserve(512 + procs.size() * 320);
            json.append("{\"totalMemoryMB\":");
            json.append(std::to_string(totalMemMB));
            json.append(",\"logicalCores\":");
            json.append(std::to_string(cpuLimiter_.totalCores()));
            json.append(",\"gpuHookAvailable\":");
            json.append(hookAvail ? "true" : "false");
            json.append(",\"gpuHookPath\":");
            appendJsonEscapedStr(json, wideToUtf8(hookPathW));
            json.append(",\"processes\":[");

            char numBuf[64];
            for (std::size_t i = 0; i < procs.size(); ++i) {
                if (i > 0) {
                    json.push_back(',');
                }
                const auto& p = procs[i];
                json.append("{\"pid\":");
                json.append(std::to_string(p.pid));
                json.append(",\"name\":");
                appendJsonEscapedStr(json, p.name);
                json.append(",\"kind\":\"");
                json.append(p.kind);
                json.append("\",\"exePath\":");
                appendJsonEscapedStr(json, p.exePath);

                std::snprintf(numBuf, sizeof(numBuf), "%.2f", p.cpuUsage);
                json.append(",\"cpuUsage\":");
                json.append(numBuf);

                std::snprintf(numBuf, sizeof(numBuf), "%.2f", p.gpuUsage);
                json.append(",\"gpuUsage\":");
                json.append(numBuf);

                json.append(",\"memoryUsage\":");
                json.append(std::to_string(p.memoryUsage));
                json.append(",\"ioReadBytes\":");
                json.append(std::to_string(p.ioReadBytes));
                json.append(",\"ioWriteBytes\":");
                json.append(std::to_string(p.ioWriteBytes));

                json.append(",\"cpuLimited\":");
                json.append(cpuLimiter_.hasLimit(p.pid) ? "true" : "false");
                json.append(",\"gpuLimited\":");
                json.append(gpuLimiter_.hasLimit(p.pid) ? "true" : "false");
                json.append(",\"memLimited\":");
                json.append(memLimiter_.hasLimit(p.pid) ? "true" : "false");
                json.append(",\"ioLimited\":");
                json.append(ioLimiter_.hasLimit(p.pid) ? "true" : "false");

                json.append(",\"cpuLimitPct\":");
                json.append(std::to_string(cpuLimiter_.getLimit(p.pid)));
                json.append(",\"gpuLimitPct\":");
                json.append(std::to_string(gpuLimiter_.getLimit(p.pid)));
                json.append(",\"memLimitBytes\":");
                json.append(std::to_string(memLimiter_.getLimit(p.pid)));
                json.push_back('}');
            }
            json.append("]}");
            return json;
        }

        std::string setLimitJson(uint32_t pid, int cpuPct, int gpuPct, int64_t memMB, int ioLow) {
            if (pid == 0) {
                return "{\"ok\":false,\"error\":\"invalid_pid\"}";
            }
            std::lock_guard lock(mutex_);

            bool cpuOk = true;
            bool gpuOk = true;
            bool memOk = true;
            bool ioOk  = true;

            if (cpuPct >= 1 && cpuPct <= 99) {
                cpuOk = cpuLimiter_.applyLimit(pid, static_cast<uint32_t>(cpuPct));
            } else if (cpuPct == 0) {
                cpuLimiter_.removeLimit(pid);
            }

            if (memMB > 0) {
                const uint64_t bytes = static_cast<uint64_t>(memMB) * 1024ULL * 1024ULL;
                memOk                = memLimiter_.applyLimit(pid, bytes);
            } else if (memMB == 0) {
                memLimiter_.removeLimit(pid);
            }

            if (ioLow == 1) {
                ioOk = ioLimiter_.applyLimit(pid);
            } else if (ioLow == 0) {
                ioLimiter_.removeLimit(pid);
            }

            if (gpuPct >= 1 && gpuPct <= 99) {
                gpuOk = gpuLimiter_.applyLimit(pid, static_cast<uint32_t>(gpuPct));
            } else if (gpuPct == 0) {
                gpuLimiter_.removeLimit(pid);
            }

            const bool allOk = cpuOk && gpuOk && memOk && ioOk;
            std::string out;
            out.reserve(192);
            out.append("{\"ok\":");
            out.append(allOk ? "true" : "false");
            out.append(",\"pid\":");
            out.append(std::to_string(pid));
            out.append(",\"cpuOk\":");
            out.append(cpuOk ? "true" : "false");
            out.append(",\"gpuOk\":");
            out.append(gpuOk ? "true" : "false");
            out.append(",\"memOk\":");
            out.append(memOk ? "true" : "false");
            out.append(",\"ioOk\":");
            out.append(ioOk ? "true" : "false");
            out.push_back('}');
            return out;
        }

        int removeLimit(uint32_t pid) {
            if (pid == 0) {
                return 0;
            }
            std::lock_guard lock(mutex_);
            cpuLimiter_.removeLimit(pid);
            gpuLimiter_.removeLimit(pid);
            memLimiter_.removeLimit(pid);
            ioLimiter_.removeLimit(pid);
            return 1;
        }

        void shutdown() {
            std::lock_guard lock(mutex_);
            cpuLimiter_.removeAll();
            gpuLimiter_.removeAll();
            memLimiter_.removeAll();
            ioLimiter_.removeAll();
        }

    private:
        struct CpuSample {
            ULONGLONG kernelTime = 0;
            ULONGLONG userTime   = 0;
            ULONGLONG wallTime   = 0;
        };
        struct IoSample {
            ULONGLONG readBytes  = 0;
            ULONGLONG writeBytes = 0;
            ULONGLONG wallTime   = 0;
        };

        static const char* classifyProcess(const wchar_t* exeName) {
            if (!exeName) {
                return nullptr;
            }
            if (_wcsicmp(exeName, L"Minecraft.Windows.exe") == 0) {
                return "pc_game";
            }
            if (_wcsicmp(exeName, L"qemu-system-x86_64.exe") == 0
                || _wcsicmp(exeName, L"qemu-system-x86_64-headless.exe") == 0
                || _wcsicmp(exeName, L"qemu-system-aarch64.exe") == 0) {
                return "android_emulator";
            }
            if (_wcsicmp(exeName, L"nl_apk_host.exe") == 0) {
                return "apk_translator";
            }
            return nullptr;
        }

        static ULONGLONG fileTimeToUll(const FILETIME& ft) {
            return (static_cast<ULONGLONG>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime;
        }

        double measureCpuUsageLocked(uint32_t pid, HANDLE hProcess) {
            FILETIME ftCreate{}, ftExit{}, ftKernel{}, ftUser{}, ftNow{};
            if (!GetProcessTimes(hProcess, &ftCreate, &ftExit, &ftKernel, &ftUser)) {
                return 0.0;
            }
            GetSystemTimeAsFileTime(&ftNow);

            const ULONGLONG kernelNow = fileTimeToUll(ftKernel);
            const ULONGLONG userNow   = fileTimeToUll(ftUser);
            const ULONGLONG wallNow   = fileTimeToUll(ftNow);

            auto it = cpuPrev_.find(pid);
            if (it == cpuPrev_.end()) {
                cpuPrev_[pid] = CpuSample{kernelNow, userNow, wallNow};
                return 0.0;
            }

            const ULONGLONG dKernel = kernelNow >= it->second.kernelTime ? (kernelNow - it->second.kernelTime) : 0;
            const ULONGLONG dUser   = userNow >= it->second.userTime ? (userNow - it->second.userTime) : 0;
            const ULONGLONG dWall   = wallNow >= it->second.wallTime ? (wallNow - it->second.wallTime) : 0;
            it->second              = CpuSample{kernelNow, userNow, wallNow};

            if (dWall == 0) {
                return 0.0;
            }
            const double cores = static_cast<double>(std::max<uint32_t>(1u, cpuLimiter_.totalCores()));
            const double usage = static_cast<double>(dKernel + dUser) / static_cast<double>(dWall) * 100.0 / cores;
            return std::clamp(usage, 0.0, 100.0);
        }

        static uint64_t measureMemoryUsage(HANDLE hProcess) {
            PROCESS_MEMORY_COUNTERS_EX pmc{};
            pmc.cb = sizeof(pmc);
            if (!GetProcessMemoryInfo(hProcess, reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&pmc), sizeof(pmc))) {
                return 0;
            }
            return static_cast<uint64_t>(pmc.PrivateUsage);
        }

        std::pair<uint64_t, uint64_t> measureIoRateLocked(uint32_t pid, HANDLE hProcess) {
            IO_COUNTERS ioc{};
            if (!GetProcessIoCounters(hProcess, &ioc)) {
                return {0, 0};
            }
            FILETIME ftNow{};
            GetSystemTimeAsFileTime(&ftNow);
            const ULONGLONG wallNow = fileTimeToUll(ftNow);

            auto it = ioPrev_.find(pid);
            if (it == ioPrev_.end()) {
                ioPrev_[pid] = IoSample{ioc.ReadTransferCount, ioc.WriteTransferCount, wallNow};
                return {0, 0};
            }

            const ULONGLONG dWall = wallNow >= it->second.wallTime ? (wallNow - it->second.wallTime) : 0;
            if (dWall == 0) {
                return {0, 0};
            }
            const double secs      = static_cast<double>(dWall) / 10000000.0;
            const uint64_t dRead   = ioc.ReadTransferCount >= it->second.readBytes
                                       ? (ioc.ReadTransferCount - it->second.readBytes)
                                       : 0;
            const uint64_t dWrite  = ioc.WriteTransferCount >= it->second.writeBytes
                                       ? (ioc.WriteTransferCount - it->second.writeBytes)
                                       : 0;
            it->second             = IoSample{ioc.ReadTransferCount, ioc.WriteTransferCount, wallNow};
            if (secs <= 0.001) {
                return {0, 0};
            }
            return {
                static_cast<uint64_t>(static_cast<double>(dRead) / secs),
                static_cast<uint64_t>(static_cast<double>(dWrite) / secs)
            };
        }

        std::mutex                               mutex_;
        CpuLimiter                               cpuLimiter_;
        MemoryLimiter                            memLimiter_;
        IoLimiter                                ioLimiter_;
        GpuLimiter                               gpuLimiter_;
        std::unordered_map<uint32_t, CpuSample>  cpuPrev_;
        std::unordered_map<uint32_t, IoSample>   ioPrev_;
        PDH_HQUERY                               pdhQuery_   = nullptr;
        PDH_HCOUNTER                             pdhCounter_ = nullptr;
        bool                                     pdhValid_   = false;
    };

#endif

} // namespace

extern "C" const char* mcdk_api_perf_scan_processes_json(void) noexcept {
    thread_local std::string tlsJson;
    try {
#ifdef _WIN32
        tlsJson = PerfLimiterManager::instance().scanProcessesJson();
#else
        tlsJson = "{\"totalMemoryMB\":0,\"logicalCores\":1,\"gpuHookAvailable\":false,\"gpuHookPath\":\"\",\"processes\":[]}";
#endif
    } catch (...) {
        tlsJson = "{\"totalMemoryMB\":0,\"logicalCores\":1,\"gpuHookAvailable\":false,\"gpuHookPath\":\"\",\"processes\":[]}";
    }
    return tlsJson.c_str();
}

extern "C" const char* mcdk_api_perf_set_limit_json(
    unsigned int pid,
    int          cpu_pct,
    int          gpu_pct,
    long long    mem_mb,
    int          io_low
) noexcept {
    thread_local std::string tlsJson;
    try {
#ifdef _WIN32
        tlsJson = PerfLimiterManager::instance().setLimitJson(
            static_cast<uint32_t>(pid),
            cpu_pct,
            gpu_pct,
            static_cast<int64_t>(mem_mb),
            io_low
        );
#else
        (void)pid;
        (void)cpu_pct;
        (void)gpu_pct;
        (void)mem_mb;
        (void)io_low;
        tlsJson = "{\"ok\":false,\"error\":\"unsupported_platform\"}";
#endif
    } catch (...) {
        tlsJson = "{\"ok\":false,\"error\":\"exception\"}";
    }
    return tlsJson.c_str();
}

extern "C" int mcdk_api_perf_remove_limit(unsigned int pid) noexcept {
    try {
#ifdef _WIN32
        return PerfLimiterManager::instance().removeLimit(static_cast<uint32_t>(pid));
#else
        (void)pid;
        return 0;
#endif
    } catch (...) {
        return 0;
    }
}

extern "C" void mcdk_api_perf_shutdown(void) noexcept {
    try {
#ifdef _WIN32
        PerfLimiterManager::instance().shutdown();
#endif
    } catch (...) {
    }
}
