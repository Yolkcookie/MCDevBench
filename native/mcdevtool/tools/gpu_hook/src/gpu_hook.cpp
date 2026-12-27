// gpu_hook.cpp — 注入到 Minecraft / 模拟器渲染进程的 OpenGL GPU 算力模拟 DLL
//
// 采用 MinHook 标准指令重定位 Trampoline Hook wglSwapBuffers（帧内零内存改写、兼容显卡 Overlay），
// 并内置宿主进程存活看门狗：若 VS Code 宿主异常崩溃退出，自动将限流清零恢复正常帧率。

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <MinHook.h>
#include <cstdint>
#include <cwchar>

namespace {

    struct GpuLimitCommand {
        uint32_t pct;
        uint32_t hostPid;
    };

    using PFN_wglSwapBuffers = BOOL(WINAPI*)(HDC hdc);

    volatile LONG      g_limitPct       = 0; // 0=不限制，1..99=保留算力百分比
    volatile LONG      g_hostPid        = 0; // 发起限流的宿主进程 PID
    volatile BOOL      g_running        = TRUE;
    PFN_wglSwapBuffers g_origSwapBuffers = nullptr;
    LONGLONG           g_qpfFreq        = 0;
    LONGLONG           g_lastRenderQpc  = 0;

    void busyWaitUs(LONGLONG waitUs) {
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

    BOOL WINAPI hook_wglSwapBuffers(HDC hdc) {
        const BOOL ret = g_origSwapBuffers ? g_origSwapBuffers(hdc) : FALSE;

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
        if (MH_Initialize() != MH_OK && MH_Initialize() != MH_ERROR_ALREADY_INITIALIZED) {
            return false;
        }
        if (MH_CreateHook(fn, reinterpret_cast<LPVOID>(&hook_wglSwapBuffers), reinterpret_cast<LPVOID*>(&g_origSwapBuffers)) != MH_OK) {
            return false;
        }
        if (MH_EnableHook(fn) != MH_OK) {
            return false;
        }
        return true;
    }

    DWORD WINAPI hostWatchdogThreadProc(LPVOID) {
        while (g_running) {
            Sleep(1000);
            const DWORD hostPid = static_cast<DWORD>(InterlockedCompareExchange(&g_hostPid, 0, 0));
            const LONG  curPct  = InterlockedCompareExchange(&g_limitPct, 0, 0);
            if (hostPid == 0 || curPct <= 0) {
                continue;
            }
            HANDLE hHost = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, hostPid);
            if (!hHost) {
                InterlockedExchange(&g_limitPct, 0);
                InterlockedExchange(&g_hostPid, 0);
                continue;
            }
            const DWORD waitRes = WaitForSingleObject(hHost, 0);
            CloseHandle(hHost);
            if (waitRes == WAIT_OBJECT_0) {
                // 宿主进程已退出：自动解除 GPU 限流
                InterlockedExchange(&g_limitPct, 0);
                InterlockedExchange(&g_hostPid, 0);
            }
        }
        return 0;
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
                32,
                32,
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

            GpuLimitCommand cmd{0, 0};
            DWORD readBytes = 0;
            if (ReadFile(hPipe, &cmd, sizeof(cmd), &readBytes, nullptr) && readBytes >= sizeof(uint32_t)) {
                InterlockedExchange(&g_limitPct, static_cast<LONG>(cmd.pct));
                if (readBytes >= sizeof(GpuLimitCommand) && cmd.hostPid != 0) {
                    InterlockedExchange(&g_hostPid, static_cast<LONG>(cmd.hostPid));
                }
            }
            DisconnectNamedPipe(hPipe);
            CloseHandle(hPipe);
        }
        return 0;
    }

    DWORD WINAPI initThreadProc(LPVOID) {
        for (int attempt = 0; attempt < 20 && g_running; ++attempt) {
            if (installHook()) {
                break;
            }
            Sleep(300);
        }
        HANDLE hPipeThread = CreateThread(nullptr, 0, pipeThreadProc, nullptr, 0, nullptr);
        if (hPipeThread) {
            CloseHandle(hPipeThread);
        }
        HANDLE hWatchThread = CreateThread(nullptr, 0, hostWatchdogThreadProc, nullptr, 0, nullptr);
        if (hWatchThread) {
            CloseHandle(hWatchThread);
        }
        return 0;
    }

} // namespace

BOOL APIENTRY DllMain(HMODULE hMod, DWORD reason, LPVOID lpReserved) {
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(hMod);
        HMODULE pinnedSelf = nullptr;
        GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
            reinterpret_cast<LPCWSTR>(&DllMain),
            &pinnedSelf
        );
        LARGE_INTEGER freq{};
        QueryPerformanceFrequency(&freq);
        g_qpfFreq = freq.QuadPart;

        HANDLE hThread = CreateThread(nullptr, 0, initThreadProc, nullptr, 0, nullptr);
        if (hThread) {
            CloseHandle(hThread);
        }
    } else if (reason == DLL_PROCESS_DETACH) {
        g_running = FALSE;
        InterlockedExchange(&g_limitPct, 0);
        // 进程正在整体终止 (lpReserved != nullptr) 时绝不在 Loader Lock 内执行复杂清理
        if (lpReserved == nullptr) {
            MH_DisableHook(MH_ALL_HOOKS);
        }
    }
    return TRUE;
}
