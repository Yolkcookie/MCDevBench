#include "mcdk_api.h"

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cwctype>
#include <mutex>
#include <string>
#include <unordered_map>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <objidl.h>
#include <shobjidl.h>
#include <tlhelp32.h>
#endif

namespace {

#ifdef _WIN32

    std::wstring utf8ToWideLowerNormalized(const char* utf8) {
        if (!utf8 || *utf8 == '\0') {
            return {};
        }
        const int needed = MultiByteToWideChar(CP_UTF8, 0, utf8, -1, nullptr, 0);
        if (needed <= 1) {
            return {};
        }
        std::wstring w(static_cast<std::size_t>(needed - 1), L'\0');
        MultiByteToWideChar(CP_UTF8, 0, utf8, -1, w.data(), needed);

        wchar_t fullBuf[4096]{};
        const DWORD fullLen = GetFullPathNameW(w.c_str(), static_cast<DWORD>(std::size(fullBuf)), fullBuf, nullptr);
        std::wstring norm   = (fullLen > 0 && fullLen < std::size(fullBuf)) ? std::wstring(fullBuf, fullLen) : w;
        for (wchar_t& ch : norm) {
            if (ch == L'/') {
                ch = L'\\';
            } else {
                ch = static_cast<wchar_t>(std::towlower(ch));
            }
        }
        while (!norm.empty() && norm.back() == L'\\') {
            norm.pop_back();
        }
        if (!norm.empty()) {
            norm.push_back(L'\\');
        }
        return norm;
    }

    std::wstring toLowerPath(std::wstring s) {
        for (wchar_t& ch : s) {
            if (ch == L'/') {
                ch = L'\\';
            } else {
                ch = static_cast<wchar_t>(std::towlower(ch));
            }
        }
        return s;
    }

    struct ProcRecord {
        DWORD        pid       = 0;
        DWORD        parentPid = 0;
        std::wstring pathLower;
    };

    std::unordered_map<DWORD, ProcRecord> buildProcessTable() {
        std::unordered_map<DWORD, ProcRecord> table;
        HANDLE hSnap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (hSnap == INVALID_HANDLE_VALUE) {
            return table;
        }
        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof(pe);
        if (Process32FirstW(hSnap, &pe)) {
            do {
                ProcRecord rec{};
                rec.pid       = pe.th32ProcessID;
                rec.parentPid = pe.th32ParentProcessID;
                if (HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID)) {
                    wchar_t buf[2048]{};
                    DWORD len = static_cast<DWORD>(std::size(buf));
                    if (QueryFullProcessImageNameW(hProc, 0, buf, &len) && len > 0) {
                        rec.pathLower = toLowerPath(std::wstring(buf, len));
                    }
                    CloseHandle(hProc);
                }
                table[rec.pid] = std::move(rec);
            } while (Process32NextW(hSnap, &pe));
        }
        CloseHandle(hSnap);
        return table;
    }

    bool isDirectlyInScope(const std::unordered_map<DWORD, ProcRecord>& table, DWORD pid, const std::wstring& scopePrefix) {
        if (pid == 0 || scopePrefix.empty()) {
            return false;
        }
        const auto it = table.find(pid);
        if (it == table.end() || it->second.pathLower.empty()) {
            return false;
        }
        return it->second.pathLower.rfind(scopePrefix, 0) == 0;
    }

    bool isOwnedOrParentInScope(
        const std::unordered_map<DWORD, ProcRecord>& table,
        DWORD                                        pid,
        const std::wstring&                          scopePrefix
    ) {
        DWORD cur = pid;
        for (int depth = 0; depth < 4 && cur != 0; ++depth) {
            if (isDirectlyInScope(table, cur, scopePrefix)) {
                return true;
            }
            const auto it = table.find(cur);
            if (it == table.end() || it->second.parentPid == cur) {
                break;
            }
            cur = it->second.parentPid;
        }
        return false;
    }

    std::wstring getWindowClass(HWND hwnd) {
        wchar_t buf[256]{};
        const int len = GetClassNameW(hwnd, buf, static_cast<int>(std::size(buf)));
        return len > 0 ? std::wstring(buf, static_cast<std::size_t>(len)) : std::wstring{};
    }

    std::wstring getWindowTitle(HWND hwnd) {
        wchar_t buf[512]{};
        const int len = GetWindowTextW(hwnd, buf, static_cast<int>(std::size(buf)));
        return len > 0 ? std::wstring(buf, static_cast<std::size_t>(len)) : std::wstring{};
    }

    class EmulatorWindowController {
    public:
        static EmulatorWindowController& instance() {
            static EmulatorWindowController inst;
            return inst;
        }

        std::string manageWindowsJson(const char* runtimeRootUtf8, bool hideMainWindow) {
            const std::wstring scopePrefix = utf8ToWideLowerNormalized(runtimeRootUtf8);
            if (scopePrefix.empty()) {
                return "{\"ok\":false,\"error\":\"empty_scope\"}";
            }

            std::lock_guard lock(mutex_);

            const auto prevDpi = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            struct RestoreDpi {
                DPI_AWARENESS_CONTEXT prev;
                ~RestoreDpi() {
                    if (prev != nullptr) {
                        SetThreadDpiAwarenessContext(prev);
                    }
                }
            } restoreDpi{prevDpi};

            const HRESULT coHr  = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
            ITaskbarList* taskbar = nullptr;
            CoCreateInstance(CLSID_TaskbarList, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&taskbar));
            if (taskbar != nullptr && FAILED(taskbar->HrInit())) {
                taskbar->Release();
                taskbar = nullptr;
            }

            const auto procTable = buildProcessTable();

            struct EnumCtx {
                const std::unordered_map<DWORD, ProcRecord>* procTable;
                std::wstring                                 scopePrefix;
                HWND                                         bestEmuHwnd    = nullptr;
                DWORD                                        bestEmuPid     = 0;
                long long                                    bestArea       = 0;
                int                                          hiddenConsoles = 0;
                int                                          hiddenTools    = 0;
            } ctx{&procTable, scopePrefix};

            EnumWindows(
                [](HWND hwnd, LPARAM lParam) -> BOOL {
                    auto& c = *reinterpret_cast<EnumCtx*>(lParam);
                    DWORD winPid = 0;
                    GetWindowThreadProcessId(hwnd, &winPid);
                    if (winPid == 0) {
                        return TRUE;
                    }

                    const std::wstring cls = getWindowClass(hwnd);

                    // 1. 压制属于内置运行时的控制台黑窗（conhost / WindowsTerminal）
                    if (cls.find(L"ConsoleWindowClass") != std::wstring::npos
                        || cls.find(L"CASCADIA_HOSTING_WINDOW_CLASS") != std::wstring::npos) {
                        if (IsWindowVisible(hwnd)) {
                            bool ours = isOwnedOrParentInScope(*c.procTable, winPid, c.scopePrefix);
                            if (!ours) {
                                const std::wstring titleLower = toLowerPath(getWindowTitle(hwnd));
                                if (!titleLower.empty() && titleLower.find(c.scopePrefix) != std::wstring::npos) {
                                    ours = true;
                                }
                            }
                            if (ours) {
                                ShowWindow(hwnd, SW_HIDE);
                                ++c.hiddenConsoles;
                            }
                        }
                        return TRUE;
                    }

                    // 其余 Qt 窗口严格要求所属进程位于内置运行时目录内，绝不触碰微信等其他 Qt 应用
                    if (!isDirectlyInScope(*c.procTable, winPid, c.scopePrefix)) {
                        return TRUE;
                    }

                    RECT rc{};
                    if (!GetWindowRect(hwnd, &rc)) {
                        return TRUE;
                    }
                    const int w = rc.right - rc.left;
                    const int h = rc.bottom - rc.top;

                    // 2. 隐藏模拟器侧边悬浮工具栏（QWindowTool* 小窄窗）
                    if (cls.find(L"QWindowTool") != std::wstring::npos && w > 0 && w <= 220) {
                        if (IsWindowVisible(hwnd)) {
                            ShowWindow(hwnd, SW_HIDE);
                            ++c.hiddenTools;
                        }
                        return TRUE;
                    }

                    // 3. 识别模拟器主渲染窗口（QWindowIcon）
                    if (cls.find(L"QWindowIcon") != std::wstring::npos && w >= 200 && h >= 200) {
                        const long long area  = static_cast<long long>(w) * static_cast<long long>(h);
                        const long long score = area + (IsWindowVisible(hwnd) ? 1000000000LL : 0LL);
                        if (score > c.bestArea) {
                            c.bestArea    = score;
                            c.bestEmuHwnd = hwnd;
                            c.bestEmuPid  = winPid;
                        }
                    }
                    return TRUE;
                },
                reinterpret_cast<LPARAM>(&ctx)
            );

            bool parkedNow = false;
            if (ctx.bestEmuHwnd != nullptr && IsWindow(ctx.bestEmuHwnd)) {
                HWND emuHwnd = ctx.bestEmuHwnd;
                const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
                const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
                const int vw = std::max(800, GetSystemMetrics(SM_CXVIRTUALSCREEN));

                RECT curRect{};
                GetWindowRect(emuHwnd, &curRect);
                const int curW = std::max<int>(360, static_cast<int>(curRect.right - curRect.left));
                const int curH = std::max<int>(640, static_cast<int>(curRect.bottom - curRect.top));
                const bool currentlyOffscreen = curRect.left >= (vx + vw + 40);

                if (!currentlyOffscreen && !IsIconic(emuHwnd) && curW >= 240 && curH >= 240) {
                    savedWidth_  = curW;
                    savedHeight_ = curH;
                }

                if (hideMainWindow) {
                    // 后台轻量化驻留：保持窗口非最小化与 WS_VISIBLE（确保 Qt / ANGLE 持续输出 VSYNC 帧），
                    // 摘除任务栏图标并停放到虚拟桌面可视边界右侧之外。
                    if (IsIconic(emuHwnd)) {
                        ShowWindow(emuHwnd, SW_SHOWNOACTIVATE);
                    }
                    LONG_PTR exStyle = GetWindowLongPtrW(emuHwnd, GWL_EXSTYLE);
                    const LONG_PTR targetEx = (exStyle & ~static_cast<LONG_PTR>(WS_EX_APPWINDOW))
                                            | static_cast<LONG_PTR>(WS_EX_TOOLWINDOW);
                    if (exStyle != targetEx) {
                        SetWindowLongPtrW(emuHwnd, GWL_EXSTYLE, targetEx);
                    }
                    if (taskbar != nullptr) {
                        taskbar->DeleteTab(emuHwnd);
                    }
                    if (!currentlyOffscreen || !IsWindowVisible(emuHwnd)) {
                        SetWindowPos(
                            emuHwnd,
                            HWND_BOTTOM,
                            vx + vw + 160,
                            vy + 80,
                            curW,
                            curH,
                            SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW
                        );
                    }
                    parkedNow = true;
                } else {
                    // 恢复显示模拟器桌面窗口并居中激活
                    LONG_PTR exStyle = GetWindowLongPtrW(emuHwnd, GWL_EXSTYLE);
                    const LONG_PTR targetEx = (exStyle & ~static_cast<LONG_PTR>(WS_EX_TOOLWINDOW))
                                            | static_cast<LONG_PTR>(WS_EX_APPWINDOW);
                    if (exStyle != targetEx) {
                        SetWindowLongPtrW(emuHwnd, GWL_EXSTYLE, targetEx);
                    }
                    if (taskbar != nullptr) {
                        taskbar->AddTab(emuHwnd);
                    }
                    if (IsIconic(emuHwnd)) {
                        ShowWindow(emuHwnd, SW_RESTORE);
                    }
                    if (currentlyOffscreen || !IsWindowVisible(emuHwnd)) {
                        RECT workArea{0, 0, 1920, 1040};
                        SystemParametersInfoW(SPI_GETWORKAREA, 0, &workArea, 0);
                        const int targetW = savedWidth_ > 240 ? savedWidth_ : curW;
                        const int targetH = savedHeight_ > 240 ? savedHeight_ : curH;
                        const int workW   = static_cast<int>(workArea.right - workArea.left);
                        const int workH   = static_cast<int>(workArea.bottom - workArea.top);
                        const int centerX = static_cast<int>(workArea.left) + std::max<int>(0, (workW - targetW) / 2);
                        const int centerY = static_cast<int>(workArea.top) + std::max<int>(0, (workH - targetH) / 2);
                        ShowWindow(emuHwnd, SW_SHOWNORMAL);
                        SetWindowPos(
                            emuHwnd,
                            HWND_TOP,
                            centerX,
                            centerY,
                            targetW,
                            targetH,
                            SWP_FRAMECHANGED | SWP_SHOWWINDOW
                        );
                        SetForegroundWindow(emuHwnd);
                    }
                    parkedNow = false;
                }
            }

            if (taskbar != nullptr) {
                taskbar->Release();
            }
            if (SUCCEEDED(coHr)) {
                CoUninitialize();
            }

            std::string json;
            json.reserve(160);
            json.append("{\"ok\":true,\"emuHwnd\":");
            json.append(std::to_string(reinterpret_cast<uintptr_t>(ctx.bestEmuHwnd)));
            json.append(",\"qemuPid\":");
            json.append(std::to_string(ctx.bestEmuPid));
            json.append(",\"hiddenConsoles\":");
            json.append(std::to_string(ctx.hiddenConsoles));
            json.append(",\"hiddenTools\":");
            json.append(std::to_string(ctx.hiddenTools));
            json.append(",\"parked\":");
            json.append(parkedNow ? "true" : "false");
            json.push_back('}');
            return json;
        }

    private:
        std::mutex mutex_;
        int        savedWidth_  = 0;
        int        savedHeight_ = 0;
    };

#endif

} // namespace

extern "C" const char* mcdk_api_emu_manage_windows_json(
    const char* runtime_root_utf8,
    int         hide_main_window
) noexcept {
    thread_local std::string tlsJson;
    try {
#ifdef _WIN32
        tlsJson = EmulatorWindowController::instance().manageWindowsJson(
            runtime_root_utf8,
            hide_main_window != 0
        );
#else
        (void)runtime_root_utf8;
        (void)hide_main_window;
        tlsJson = "{\"ok\":false,\"error\":\"unsupported_platform\"}";
#endif
    } catch (...) {
        tlsJson = "{\"ok\":false,\"error\":\"exception\"}";
    }
    return tlsJson.c_str();
}
