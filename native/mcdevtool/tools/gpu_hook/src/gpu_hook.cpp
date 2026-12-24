// gpu_hook.cpp — 注入到 Minecraft / 模拟器渲染进程的 OpenGL GPU 算力模拟 DLL
//
// 目的：模拟低端移动设备 GPU 渲染耗时（每帧 SwapBuffers 后按纯渲染耗时比例 QPC 自旋忙等）
// 注意：严禁使用 Sleep()，Sleep 会使渲染线程进入内核等待并触发 Minecraft 看门狗崩溃。

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <cstdint>
#include <cstring>
#include <cwchar>

namespace {

    volatile LONG g_limitPct    = 0; // 0=不限制，1..99=保留算力百分比
    volatile BOOL g_running     = TRUE;
    void*         g_hookTarget  = nullptr;
    void*         g_relayStub   = nullptr;
    BYTE          g_origBytes5[5]{};
    BOOL          g_hookInstalled = FALSE;
    CRITICAL_SECTION g_cs{};
    BOOL          g_csInited     = FALSE;
    LONGLONG      g_qpfFreq      = 0;
    LONGLONG      g_lastRenderQpc = 0;

    using PFN_wglSwapBuffers = BOOL(WINAPI*)(HDC hdc);

    void busyWaitUs(LONGLONG waitUs) {
        // 安全上限 50ms，避免触发游戏渲染线程看门狗
        if (waitUs <= 0 || waitUs > 50000LL || g_qpfFreq <= 0) {
            return;
        }
        LARGE_INTEGER start{}, now{};
        QueryPerformanceCounter(&start);
        const LONGLONG targetTicks = start.QuadPart + (waitUs * g_qpfFreq) / 1000000LL;
        do {
            YieldProcessor();
            QueryPerformanceCounter(&now);
        } while (now.QuadPart < targetTicks);
    }

    void throttleGpu(int pct) {
        LARGE_INTEGER swapTime{};
        QueryPerformanceCounter(&swapTime);

        if (g_lastRenderQpc > 0 && g_qpfFreq > 0) {
            const LONGLONG elapsed = swapTime.QuadPart - g_lastRenderQpc;
            const double renderUs  = static_cast<double>(elapsed) * 1000000.0 / static_cast<double>(g_qpfFreq);
            if (renderUs > 100.0 && renderUs < 100000.0) {
                double waitUs = renderUs * (100.0 - static_cast<double>(pct)) / static_cast<double>(pct);
                if (waitUs > 50000.0) {
                    waitUs = 50000.0;
                }
                if (waitUs > 100.0) {
                    busyWaitUs(static_cast<LONGLONG>(waitUs));
                }
            }
        }

        QueryPerformanceCounter(&swapTime);
        g_lastRenderQpc = swapTime.QuadPart;
    }

    void* allocateNearbyRelay(void* origin, void* destination) {
        SYSTEM_INFO si{};
        GetSystemInfo(&si);
        const uintptr_t gran   = si.dwAllocationGranularity ? si.dwAllocationGranularity : 0x10000;
        const uintptr_t center = reinterpret_cast<uintptr_t>(origin);
        const uintptr_t maxOff = 0x70000000ULL; // ±1.75 GB，确保在 rel32 范围内

        for (uintptr_t offset = gran; offset < maxOff; offset += gran) {
            if (center > offset) {
                const uintptr_t addr = (center - offset) & ~(gran - 1);
                if (void* mem = VirtualAlloc(reinterpret_cast<void*>(addr), 64, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE)) {
                    // FF 25 00 00 00 00 [8-byte absolute target]
                    auto* p = static_cast<uint8_t*>(mem);
                    p[0]    = 0xFF;
                    p[1]    = 0x25;
                    p[2]    = 0x00;
                    p[3]    = 0x00;
                    p[4]    = 0x00;
                    p[5]    = 0x00;
                    const uint64_t dst = reinterpret_cast<uint64_t>(destination);
                    std::memcpy(p + 6, &dst, sizeof(dst));
                    FlushInstructionCache(GetCurrentProcess(), mem, 14);
                    return mem;
                }
            }
            {
                const uintptr_t addr = (center + offset) & ~(gran - 1);
                if (void* mem = VirtualAlloc(reinterpret_cast<void*>(addr), 64, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE)) {
                    auto* p = static_cast<uint8_t*>(mem);
                    p[0]    = 0xFF;
                    p[1]    = 0x25;
                    p[2]    = 0x00;
                    p[3]    = 0x00;
                    p[4]    = 0x00;
                    p[5]    = 0x00;
                    const uint64_t dst = reinterpret_cast<uint64_t>(destination);
                    std::memcpy(p + 6, &dst, sizeof(dst));
                    FlushInstructionCache(GetCurrentProcess(), mem, 14);
                    return mem;
                }
            }
        }
        return nullptr;
    }

    void writeJmp5(void* from, void* to) {
        BYTE jmp[5];
        jmp[0]             = 0xE9;
        const LONGLONG rel = reinterpret_cast<LONGLONG>(to) - reinterpret_cast<LONGLONG>(from) - 5;
        const INT32 rel32  = static_cast<INT32>(rel);
        std::memcpy(&jmp[1], &rel32, sizeof(rel32));

        DWORD oldProt = 0;
        if (VirtualProtect(from, 5, PAGE_EXECUTE_READWRITE, &oldProt)) {
            std::memcpy(from, jmp, 5);
            VirtualProtect(from, 5, oldProt, &oldProt);
            FlushInstructionCache(GetCurrentProcess(), from, 5);
        }
    }

    void restoreOrig(void* target) {
        DWORD oldProt = 0;
        if (VirtualProtect(target, 5, PAGE_EXECUTE_READWRITE, &oldProt)) {
            std::memcpy(target, g_origBytes5, 5);
            VirtualProtect(target, 5, oldProt, &oldProt);
            FlushInstructionCache(GetCurrentProcess(), target, 5);
        }
    }

    BOOL WINAPI hook_wglSwapBuffers(HDC hdc) {
        void* jmpDest = g_relayStub ? g_relayStub : reinterpret_cast<void*>(&hook_wglSwapBuffers);
        EnterCriticalSection(&g_cs);
        restoreOrig(g_hookTarget);
        const BOOL ret = reinterpret_cast<PFN_wglSwapBuffers>(g_hookTarget)(hdc);
        writeJmp5(g_hookTarget, jmpDest);
        LeaveCriticalSection(&g_cs);

        const int pct = static_cast<int>(InterlockedCompareExchange(&g_limitPct, 0, 0));
        if (pct > 0 && pct < 100) {
            throttleGpu(pct);
        } else {
            LARGE_INTEGER now{};
            QueryPerformanceCounter(&now);
            g_lastRenderQpc = now.QuadPart;
        }
        return ret;
    }

    bool installHook() {
        HMODULE hOgl = GetModuleHandleW(L"opengl32.dll");
        if (!hOgl) {
            return false;
        }
        void* fn = reinterpret_cast<void*>(GetProcAddress(hOgl, "wglSwapBuffers"));
        if (!fn) {
            return false;
        }

        void* jmpDest      = reinterpret_cast<void*>(&hook_wglSwapBuffers);
        const LONGLONG rel = reinterpret_cast<LONGLONG>(jmpDest) - reinterpret_cast<LONGLONG>(fn) - 5;
        if (rel > 0x7FFFFFFFLL || rel < -0x80000000LL) {
            g_relayStub = allocateNearbyRelay(fn, jmpDest);
            if (!g_relayStub) {
                return false;
            }
            jmpDest = g_relayStub;
        }

        g_hookTarget = fn;
        std::memcpy(g_origBytes5, fn, 5);
        writeJmp5(fn, jmpDest);
        g_hookInstalled = TRUE;
        return true;
    }

    DWORD WINAPI pipeThreadProc(LPVOID) {
        const DWORD myPid = GetCurrentProcessId();
        wchar_t pipeName[64]{};
        swprintf_s(pipeName, L"\\\\.\\pipe\\mcperf_gpu_%u", myPid);

        while (g_running) {
            HANDLE hPipe = CreateNamedPipeW(
                pipeName,
                PIPE_ACCESS_INBOUND,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                PIPE_UNLIMITED_INSTANCES,
                16,
                16,
                0,
                nullptr
            );
            if (hPipe == INVALID_HANDLE_VALUE) {
                Sleep(300);
                continue;
            }

            const BOOL connected = ConnectNamedPipe(hPipe, nullptr);
            const DWORD err      = GetLastError();
            if (!connected && err != ERROR_PIPE_CONNECTED) {
                CloseHandle(hPipe);
                continue;
            }

            uint32_t pct = 0;
            DWORD readBytes = 0;
            if (ReadFile(hPipe, &pct, sizeof(pct), &readBytes, nullptr) && readBytes == sizeof(pct)) {
                InterlockedExchange(&g_limitPct, static_cast<LONG>(pct));
            }
            DisconnectNamedPipe(hPipe);
            CloseHandle(hPipe);
        }
        return 0;
    }

    DWORD WINAPI initThreadProc(LPVOID) {
        // 等待 OpenGL 上下文加载（最多重试 15 次 × 300ms）
        for (int attempt = 0; attempt < 15 && g_running; ++attempt) {
            if (installHook()) {
                break;
            }
            Sleep(300);
        }
        HANDLE hPipeThread = CreateThread(nullptr, 0, pipeThreadProc, nullptr, 0, nullptr);
        if (hPipeThread) {
            CloseHandle(hPipeThread);
        }
        return 0;
    }

} // namespace

BOOL APIENTRY DllMain(HMODULE hMod, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(hMod);
        LARGE_INTEGER freq{};
        QueryPerformanceFrequency(&freq);
        g_qpfFreq = freq.QuadPart;

        InitializeCriticalSection(&g_cs);
        g_csInited = TRUE;

        HANDLE hThread = CreateThread(nullptr, 0, initThreadProc, nullptr, 0, nullptr);
        if (hThread) {
            CloseHandle(hThread);
        }
    } else if (reason == DLL_PROCESS_DETACH) {
        g_running = FALSE;
        if (g_hookInstalled && g_hookTarget && g_csInited) {
            EnterCriticalSection(&g_cs);
            restoreOrig(g_hookTarget);
            LeaveCriticalSection(&g_cs);
        }
        if (g_relayStub) {
            VirtualFree(g_relayStub, 0, MEM_RELEASE);
            g_relayStub = nullptr;
        }
        if (g_csInited) {
            DeleteCriticalSection(&g_cs);
            g_csInited = FALSE;
        }
    }
    return TRUE;
}
