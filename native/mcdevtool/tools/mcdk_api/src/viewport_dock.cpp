#include "mcdk_api.h"

#ifdef _WIN32
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dwmapi.h>
#include <objidl.h>
#include <shobjidl.h>
#include <tlhelp32.h>
#include <uiautomation.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

    constexpr DWORD kDwmwaCloaked                = 14;
    constexpr DWORD kDwmwaWindowCornerPreference = 33;
    constexpr DWORD kDwmwcpDefault               = 0;
    constexpr DWORD kDwmwcpDoNotRound            = 1;

    enum class DockMode : int {
        Standalone   = 0,
        DockedActive = 1,
        DockedHidden = 2,
    };

    struct ViewportLayout {
        std::wstring hostTitleMarker;
        int          relX                = 0;
        int          relY                = 0;
        int          width               = 0;
        int          height              = 0;
        int          webviewW            = 0;
        int          webviewH            = 0;
        double       dpr                 = 1.0;
        bool         useFallbackGeometry = true;
        bool         visible             = false;
    };

    struct TrackedGameWindow {
        DWORD     inputPid               = 0;
        DWORD     resolvedGamePid        = 0;
        HWND      hwnd                   = nullptr;
        DockMode  desiredMode            = DockMode::DockedActive;
        bool      currentlyDocked        = false;
        bool      hasValidStandaloneRect = false;
        DWORD     originalStyle          = 0;
        DWORD     originalExStyle        = 0;
        RECT      originalRect{0, 0, 0, 0};
    };

    bool isPlausibleStandaloneWindow(HWND hwnd, DWORD style, const RECT& rect) {
        if (hwnd == nullptr || IsIconic(hwnd)) {
            return false;
        }
        // 必须已经是带标题栏与可缩放边框的标准非 Popup 独立窗口，排除游戏刚 CreateWindow 瞬间的无边框/左上角初始小窗口
        if ((style & WS_CAPTION) == 0 || (style & WS_THICKFRAME) == 0 || (style & WS_POPUP) != 0) {
            return false;
        }
        const int w = rect.right - rect.left;
        const int h = rect.bottom - rect.top;
        if (w < 640 || h < 400) {
            return false;
        }
        if (rect.left == 0 && rect.top == 0 && w < 800 && h < 600) {
            return false;
        }
        return true;
    }

    std::wstring utf8ToWide(const char* text) {
        if (text == nullptr || *text == '\0') {
            return {};
        }
        const int needed = MultiByteToWideChar(CP_UTF8, 0, text, -1, nullptr, 0);
        if (needed <= 1) {
            return {};
        }
        std::wstring result(static_cast<std::size_t>(needed - 1), L'\0');
        MultiByteToWideChar(CP_UTF8, 0, text, -1, result.data(), needed);
        return result;
    }

    HWND findHostWindowByMarker(std::wstring_view marker) {
        if (marker.empty()) {
            return nullptr;
        }
        struct SearchCtx {
            std::wstring_view marker;
            HWND              found = nullptr;
        } ctx{marker, nullptr};

        EnumWindows(
            [](HWND hwnd, LPARAM lParam) -> BOOL {
                auto& c = *reinterpret_cast<SearchCtx*>(lParam);
                if (!IsWindowVisible(hwnd)) {
                    return TRUE;
                }
                wchar_t title[1024];
                const int len = GetWindowTextW(hwnd, title, static_cast<int>(std::size(title)));
                if (len <= 0) {
                    return TRUE;
                }
                if (std::wstring_view{title, static_cast<std::size_t>(len)}.find(c.marker) != std::wstring_view::npos) {
                    c.found = hwnd;
                    return FALSE;
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&ctx)
        );
        return ctx.found;
    }

    HWND findTopLevelMinecraftWindowForPid(DWORD pid) {
        if (pid == 0) {
            return nullptr;
        }
        struct SearchCtx {
            DWORD pid;
            HWND  found = nullptr;
        } ctx{pid, nullptr};

        EnumWindows(
            [](HWND hwnd, LPARAM lParam) -> BOOL {
                auto& c = *reinterpret_cast<SearchCtx*>(lParam);
                if (GetWindow(hwnd, GW_OWNER) != nullptr && (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) == 0) {
                    // 注意：被我们设置过 GWLP_HWNDPARENT 的停靠窗口带有 WS_EX_TOOLWINDOW，仍允许匹配
                }
                DWORD winPid = 0;
                GetWindowThreadProcessId(hwnd, &winPid);
                if (winPid != c.pid) {
                    return TRUE;
                }
                wchar_t title[512];
                const int len = GetWindowTextW(hwnd, title, static_cast<int>(std::size(title)));
                if (len <= 0) {
                    return TRUE;
                }
                if (std::wstring_view{title, static_cast<std::size_t>(len)}.find(L"Minecraft")
                    == std::wstring_view::npos) {
                    return TRUE;
                }
                c.found = hwnd;
                return FALSE;
            },
            reinterpret_cast<LPARAM>(&ctx)
        );
        return ctx.found;
    }

    // 既支持直接传入 Minecraft.Windows.exe 的 PID，也支持传入父进程 mcdk.exe 的 PID（自动递归查找子进程中的 Minecraft.Windows.exe）
    DWORD resolveMinecraftProcessId(DWORD rootPid) {
        if (rootPid == 0) {
            return 0;
        }
        if (findTopLevelMinecraftWindowForPid(rootPid) != nullptr) {
            return rootPid;
        }

        HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == INVALID_HANDLE_VALUE) {
            return 0;
        }

        struct ProcNode {
            DWORD        pid;
            DWORD        parentPid;
            std::wstring exe;
        };
        std::vector<ProcNode> procs;
        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (Process32FirstW(snapshot, &entry)) {
            do {
                procs.push_back({entry.th32ProcessID, entry.th32ParentProcessID, entry.szExeFile});
            } while (Process32NextW(snapshot, &entry));
        }
        CloseHandle(snapshot);

        // 最多向下展开 3 层子进程寻找 Minecraft.Windows.exe
        std::vector<DWORD> frontier{rootPid};
        for (int depth = 0; depth < 3 && !frontier.empty(); ++depth) {
            std::vector<DWORD> next;
            for (const DWORD parent : frontier) {
                for (const auto& node : procs) {
                    if (node.parentPid != parent || node.pid == parent) {
                        continue;
                    }
                    if (_wcsicmp(node.exe.c_str(), L"Minecraft.Windows.exe") == 0) {
                        return node.pid;
                    }
                    next.push_back(node.pid);
                }
            }
            frontier = std::move(next);
        }
        return 0;
    }

    bool isRealNonTopmostVisibleWindow(HWND hwnd) {
        if (hwnd == nullptr || !IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) {
            return false;
        }
        const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        if ((exStyle & WS_EX_TOPMOST) != 0) {
            // 严格跳过 Topmost 置顶层窗口：将 Topmost HWND 传给 SetWindowPos 的 hWndInsertAfter 会把普通窗口传染进 Topmost 层
            return false;
        }
        DWORD cloaked = 0;
        if (SUCCEEDED(DwmGetWindowAttribute(hwnd, kDwmwaCloaked, &cloaked, sizeof(cloaked))) && cloaked != 0) {
            return false;
        }
        RECT rc{};
        if (!GetWindowRect(hwnd, &rc)) {
            return false;
        }
        if ((rc.right - rc.left) <= 1 || (rc.bottom - rc.top) <= 1) {
            return false;
        }
        return true;
    }

    // 查找紧挨着 hostHwnd 上方第 +1 层的普通（非 Topmost）真实可见窗口
    HWND findImmediateVisibleWindowAboveHost(HWND hostHwnd) {
        if (hostHwnd == nullptr) {
            return nullptr;
        }
        for (HWND cur = GetWindow(hostHwnd, GW_HWNDPREV); cur != nullptr; cur = GetWindow(cur, GW_HWNDPREV)) {
            if (isRealNonTopmostVisibleWindow(cur)) {
                return cur;
            }
        }
        return nullptr;
    }

    void setTaskbarTabVisible(ITaskbarList* taskbar, HWND hwnd, bool visible) {
        if (taskbar == nullptr || hwnd == nullptr) {
            return;
        }
        if (visible) {
            taskbar->AddTab(hwnd);
        } else {
            taskbar->DeleteTab(hwnd);
        }
    }

    // 尝试用 Windows UIAutomation 直接读取 Webview 中 aria-label="MCDK_VIEWPORT_ANCHOR" 的精确物理屏幕矩形
    bool tryQueryUiaAnchorRect(IUIAutomation* uia, HWND hostHwnd, RECT& outScreenRect) {
        if (uia == nullptr || hostHwnd == nullptr || !IsWindow(hostHwnd)) {
            return false;
        }
        IUIAutomationElement* root = nullptr;
        if (FAILED(uia->ElementFromHandle(hostHwnd, &root)) || root == nullptr) {
            return false;
        }

        VARIANT varName{};
        varName.vt      = VT_BSTR;
        varName.bstrVal = SysAllocString(L"MCDK_VIEWPORT_ANCHOR");
        if (varName.bstrVal == nullptr) {
            root->Release();
            return false;
        }

        IUIAutomationCondition* condition = nullptr;
        HRESULT hr = uia->CreatePropertyCondition(UIA_NamePropertyId, varName, &condition);
        SysFreeString(varName.bstrVal);
        if (FAILED(hr) || condition == nullptr) {
            root->Release();
            return false;
        }

        IUIAutomationElement* found = nullptr;
        hr = root->FindFirst(TreeScope_Descendants, condition, &found);
        condition->Release();
        root->Release();

        if (FAILED(hr) || found == nullptr) {
            return false;
        }

        RECT bounds{};
        hr = found->get_CurrentBoundingRectangle(&bounds);
        found->Release();
        if (FAILED(hr) || (bounds.right - bounds.left) < 64 || (bounds.bottom - bounds.top) < 64) {
            return false;
        }
        outScreenRect = bounds;
        return true;
    }

    class ViewportDockManager {
    public:
        static ViewportDockManager& instance() {
            static ViewportDockManager mgr;
            return mgr;
        }

        int updateLayout(
            const char* hostTitleMarker,
            int         relX,
            int         relY,
            int         width,
            int         height,
            int         webviewW,
            int         webviewH,
            double      dpr,
            bool        useFallback,
            bool        visible
        ) {
            {
                std::lock_guard lock(mMutex);
                const bool becameVisible = !mLayout.visible && visible;
                auto marker = utf8ToWide(hostTitleMarker);
                if (!marker.empty()) {
                    mLayout.hostTitleMarker = std::move(marker);
                }
                mLayout.relX                = relX;
                mLayout.relY                = relY;
                mLayout.width               = std::max(0, width);
                mLayout.height              = std::max(0, height);
                mLayout.webviewW            = std::max(0, webviewW);
                mLayout.webviewH            = std::max(0, webviewH);
                mLayout.dpr                 = dpr > 0.25 ? dpr : 1.0;
                mLayout.useFallbackGeometry = useFallback;
                mLayout.visible             = visible;
                if (!useFallback || becameVisible || !visible) {
                    mHasUiaOffset = false;
                }
                ensureWorkerLocked();
            }
            mCv.notify_all();
            return 1;
        }

        int setGameMode(DWORD pid, int rawMode) {
            if (pid == 0) {
                return 0;
            }
            const DockMode mode = rawMode == 0 ? DockMode::Standalone
                                : rawMode == 2 ? DockMode::DockedHidden
                                               : DockMode::DockedActive;
            {
                std::lock_guard lock(mMutex);
                auto& entry       = mGames[pid];
                entry.inputPid    = pid;
                entry.desiredMode = mode;

                // 将某个实例设为 DockedActive 时，其余仍处于 DockedActive 的实例自动切为后台隐藏 DockedHidden
                if (mode == DockMode::DockedActive) {
                    for (auto& [otherPid, other] : mGames) {
                        if (otherPid != pid && other.desiredMode == DockMode::DockedActive) {
                            other.desiredMode = DockMode::DockedHidden;
                        }
                    }
                }
                ensureWorkerLocked();
            }
            mCv.notify_all();
            return 1;
        }

        int forceResync() {
            {
                std::lock_guard lock(mMutex);
                mHostHwnd     = nullptr;
                mHasUiaOffset = false;
                for (auto& [_, game] : mGames) {
                    if (game.desiredMode != DockMode::Standalone) {
                        game.currentlyDocked = false;
                    }
                }
                ensureWorkerLocked();
            }
            mCv.notify_all();
            return 1;
        }

        void removeGame(DWORD pid) {
            {
                std::lock_guard lock(mMutex);
                mGames.erase(pid);
            }
            mCv.notify_all();
        }

        int closeGame(DWORD pid) {
            if (pid == 0) {
                return 0;
            }
            HWND targetHwnd = nullptr;
            {
                std::lock_guard lock(mMutex);
                const auto found = mGames.find(pid);
                if (found != mGames.end()) {
                    targetHwnd = found->second.hwnd;
                    mGames.erase(found);
                }
            }
            mCv.notify_all();

            if (targetHwnd == nullptr || !IsWindow(targetHwnd)) {
                const DWORD gamePid = resolveMinecraftProcessId(pid);
                if (gamePid != 0) {
                    targetHwnd = findTopLevelMinecraftWindowForPid(gamePid);
                }
            }
            if (targetHwnd == nullptr || !IsWindow(targetHwnd)) {
                return 0;
            }

            // 立即解除 Owner 并隐藏窗口（避免残影或弹出闪烁），再投递 WM_CLOSE 驱动游戏与 mcdk 完整走完退出日志流程
            SetWindowLongPtrW(targetHwnd, GWLP_HWNDPARENT, 0);
            ShowWindow(targetHwnd, SW_HIDE);
            return PostMessageW(targetHwnd, WM_CLOSE, 0, 0) != FALSE ? 1 : 0;
        }

        int queryCalibration(const char* hostTitleMarker, int* outCoords) {
            if (outCoords == nullptr) {
                return 0;
            }
            const auto prevDpi = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            struct RestoreDpi {
                DPI_AWARENESS_CONTEXT prev;
                ~RestoreDpi() {
                    if (prev != nullptr) {
                        SetThreadDpiAwarenessContext(prev);
                    }
                }
            } restore{prevDpi};

            HWND hostHwnd = nullptr;
            {
                std::lock_guard lock(mMutex);
                if (mHostHwnd != nullptr && IsWindow(mHostHwnd)) {
                    hostHwnd = mHostHwnd;
                }
            }
            if (hostHwnd == nullptr) {
                const auto marker = utf8ToWide(hostTitleMarker);
                hostHwnd          = findHostWindowByMarker(marker);
                if (hostHwnd != nullptr) {
                    std::lock_guard lock(mMutex);
                    mHostHwnd = hostHwnd;
                }
            }
            if (hostHwnd == nullptr || !IsWindow(hostHwnd)) {
                return 0;
            }

            POINT cursor{};
            RECT  hostRect{};
            if (!GetCursorPos(&cursor) || !GetWindowRect(hostHwnd, &hostRect)) {
                return 0;
            }

            outCoords[0] = cursor.x;
            outCoords[1] = cursor.y;
            outCoords[2] = hostRect.left;
            outCoords[3] = hostRect.top;
            return 1;
        }

        void shutdown() {
            std::thread workerToJoin;
            {
                std::lock_guard lock(mMutex);
                if (!mWorkerRunning) {
                    return;
                }
                mStopping = true;
                workerToJoin = std::move(mWorker);
                mWorkerRunning = false;
            }
            mCv.notify_all();
            if (workerToJoin.joinable()) {
                workerToJoin.join();
            }
        }

    private:
        ViewportDockManager() = default;

        void ensureWorkerLocked() {
            if (mWorkerRunning) {
                return;
            }
            mStopping      = false;
            mWorkerRunning = true;
            mWorker        = std::thread([this] { workerLoop(); });
        }

        RECT computeStandaloneRestoreRect(
            const TrackedGameWindow& game,
            DWORD                    targetStyle,
            DWORD                    targetExStyle,
            int                      cascadeIndex
        ) const {
            if (game.hasValidStandaloneRect) {
                const int w = game.originalRect.right - game.originalRect.left;
                const int h = game.originalRect.bottom - game.originalRect.top;
                if (w >= 640 && h >= 400) {
                    return game.originalRect;
                }
            }

            // 游戏从启动起就直接内嵌在标签页中，从未在桌面独立展示过：
            // 在宿主 VS Code 所在显示器工作区内按标准 1280x720 客户区计算含标题栏边框的居中窗口矩形
            HWND refHwnd = (mHostHwnd != nullptr && IsWindow(mHostHwnd)) ? mHostHwnd : game.hwnd;
            HMONITOR monitor = MonitorFromWindow(refHwnd, MONITOR_DEFAULTTONEAREST);
            MONITORINFO mi{};
            mi.cbSize = sizeof(mi);

            RECT workArea{100, 100, 1920, 1040};
            if (monitor != nullptr && GetMonitorInfoW(monitor, &mi)) {
                workArea = mi.rcWork;
            }

            const int workW = std::max<int>(800, workArea.right - workArea.left);
            const int workH = std::max<int>(600, workArea.bottom - workArea.top);

            const UINT dpi = GetDpiForWindow(game.hwnd);
            const double scale = dpi > 0 ? (static_cast<double>(dpi) / 96.0) : 1.0;

            // 默认 1280x720 逻辑客户区（高分屏下按 DPI 等比放大，且不超过显示器可用工作区的 82%）
            int desiredClientW = std::min<int>(
                static_cast<int>(std::lround(1280.0 * scale)),
                static_cast<int>(workW * 0.82)
            );
            int desiredClientH = std::min<int>(
                static_cast<int>(std::lround(720.0 * scale)),
                static_cast<int>(workH * 0.82)
            );
            desiredClientW = std::max<int>(800, desiredClientW);
            desiredClientH = std::max<int>(480, desiredClientH);

            RECT frameRect{0, 0, desiredClientW, desiredClientH};
            if (!AdjustWindowRectExForDpi(&frameRect, targetStyle, FALSE, targetExStyle, dpi > 0 ? dpi : 96)) {
                AdjustWindowRectEx(&frameRect, targetStyle, FALSE, targetExStyle);
            }

            const int winW = std::min<int>(workW, frameRect.right - frameRect.left);
            const int winH = std::min<int>(workH, frameRect.bottom - frameRect.top);

            const int cascadeOffset = (cascadeIndex % 6) * static_cast<int>(std::lround(28.0 * scale));
            int left = workArea.left + (workW - winW) / 2 + cascadeOffset;
            int top  = workArea.top + (workH - winH) / 2 + cascadeOffset;

            if (left + winW > workArea.right) {
                left = std::max<int>(workArea.left, workArea.right - winW);
            }
            if (top + winH > workArea.bottom) {
                top = std::max<int>(workArea.top, workArea.bottom - winH);
            }

            return RECT{left, top, left + winW, top + winH};
        }

        void restoreStandaloneWindow(ITaskbarList* taskbar, TrackedGameWindow& game, int cascadeIndex = 0) {
            if (!game.currentlyDocked || game.hwnd == nullptr || !IsWindow(game.hwnd)) {
                game.currentlyDocked = false;
                return;
            }

            // 1. 解除对宿主 VS Code 窗口的 Owner 绑定
            SetWindowLongPtrW(game.hwnd, GWLP_HWNDPARENT, 0);

            // 2. 使用 32 位无符号掩码显式清除 WS_POPUP / WS_CHILD，并强制恢复完整标准窗口样式
            //    （包含标题栏拖动 WS_CAPTION、系统菜单 WS_SYSMENU、四周拖拽缩放 WS_THICKFRAME、最小化与最大化按钮）
            DWORD style32 = game.originalStyle != 0
                              ? game.originalStyle
                              : static_cast<DWORD>(GetWindowLongPtrW(game.hwnd, GWL_STYLE));
            style32 &= ~static_cast<DWORD>(WS_POPUP | WS_CHILD);
            style32 |= static_cast<DWORD>(
                WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | WS_VISIBLE
            );
            SetWindowLongPtrW(game.hwnd, GWL_STYLE, static_cast<LONG_PTR>(style32));

            // 3. 恢复标准顶层独立窗口扩展样式，移除工具窗口标记
            DWORD exStyle32 = game.originalExStyle != 0
                                ? game.originalExStyle
                                : static_cast<DWORD>(GetWindowLongPtrW(game.hwnd, GWL_EXSTYLE));
            exStyle32 &= ~static_cast<DWORD>(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE);
            exStyle32 |= static_cast<DWORD>(WS_EX_APPWINDOW | WS_EX_WINDOWEDGE);
            SetWindowLongPtrW(game.hwnd, GWL_EXSTYLE, static_cast<LONG_PTR>(exStyle32));

            // 4. 恢复系统默认窗口圆角与任务栏图标
            const DWORD cornerPref = kDwmwcpDefault;
            DwmSetWindowAttribute(game.hwnd, kDwmwaWindowCornerPreference, &cornerPref, sizeof(cornerPref));
            setTaskbarTabVisible(taskbar, game.hwnd, true);

            // 5. 计算居中或历史独立窗口矩形并刷新非客户区边框
            const RECT targetRect = computeStandaloneRestoreRect(game, style32, exStyle32, cascadeIndex);
            const int  w          = targetRect.right - targetRect.left;
            const int  h          = targetRect.bottom - targetRect.top;

            ShowWindow(game.hwnd, SW_SHOWNORMAL);
            SetWindowPos(
                game.hwnd,
                HWND_NOTOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
            );
            SetWindowPos(
                game.hwnd,
                HWND_TOP,
                targetRect.left,
                targetRect.top,
                w,
                h,
                SWP_FRAMECHANGED | SWP_SHOWWINDOW
            );
            RedrawWindow(
                game.hwnd,
                nullptr,
                nullptr,
                RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN
            );
            game.currentlyDocked = false;
        }

        RECT computeTargetScreenRect(
            HWND                  hostHwnd,
            const RECT&           hostWindowRect,
            const ViewportLayout& layout
        ) {
            const int w = std::max(64, layout.width);
            const int h = std::max(64, layout.height);

            if (!layout.useFallbackGeometry) {
                return RECT{
                    hostWindowRect.left + layout.relX,
                    hostWindowRect.top + layout.relY,
                    hostWindowRect.left + layout.relX + w,
                    hostWindowRect.top + layout.relY + h,
                };
            }

            if (mHasUiaOffset) {
                return RECT{
                    hostWindowRect.left + mUiaRelX,
                    hostWindowRect.top + mUiaRelY,
                    hostWindowRect.left + mUiaRelX + (mUiaWidth > 64 ? mUiaWidth : w),
                    hostWindowRect.top + mUiaRelY + (mUiaHeight > 64 ? mUiaHeight : h),
                };
            }

            // 首帧零延迟几何推算：利用宿主客户区右下边缘与 Webview iframe 自身尺寸对齐
            RECT clientRect{};
            POINT clientTopLeft{0, 0};
            if (GetClientRect(hostHwnd, &clientRect) && ClientToScreen(hostHwnd, &clientTopLeft)) {
                const int clientW      = clientRect.right - clientRect.left;
                const int clientH      = clientRect.bottom - clientRect.top;
                const int statusBarH   = static_cast<int>(std::lround(22.0 * layout.dpr));
                const int minTopHeader = static_cast<int>(std::lround(35.0 * layout.dpr));
                const int wvW          = layout.webviewW > 0 ? layout.webviewW : w;
                const int wvH          = layout.webviewH > 0 ? layout.webviewH : h;

                const int webviewLeft = clientTopLeft.x + std::max(0, clientW - wvW);
                const int webviewTop  = clientTopLeft.y + std::max(minTopHeader, clientH - statusBarH - wvH);
                const int targetLeft  = webviewLeft + layout.relX;
                const int targetTop   = webviewTop + layout.relY;
                return RECT{targetLeft, targetTop, targetLeft + w, targetTop + h};
            }

            return RECT{
                hostWindowRect.left + 300,
                hostWindowRect.top + 80,
                hostWindowRect.left + 300 + w,
                hostWindowRect.top + 80 + h,
            };
        }

        void workerLoop() {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            const HRESULT coHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

            ITaskbarList* taskbar = nullptr;
            CoCreateInstance(CLSID_TaskbarList, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&taskbar));
            if (taskbar != nullptr && FAILED(taskbar->HrInit())) {
                taskbar->Release();
                taskbar = nullptr;
            }

            IUIAutomation* uia = nullptr;
            CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&uia));

            auto lastPidResolveTick = std::chrono::steady_clock::time_point{};
            auto lastUiaQueryTick   = std::chrono::steady_clock::time_point{};

            while (true) {
                ViewportLayout layoutSnapshot;
                HWND           cachedHost = nullptr;
                bool           hasGames   = false;

                {
                    std::unique_lock lock(mMutex);
                    if (mStopping) {
                        for (auto& [_, game] : mGames) {
                            restoreStandaloneWindow(taskbar, game);
                        }
                        mGames.clear();
                        break;
                    }
                    const auto waitDuration = mGames.empty()
                                                ? std::chrono::milliseconds(250)
                                                : std::chrono::milliseconds(14);
                    mCv.wait_for(lock, waitDuration);
                    if (mStopping) {
                        for (auto& [_, game] : mGames) {
                            restoreStandaloneWindow(taskbar, game);
                        }
                        mGames.clear();
                        break;
                    }

                    layoutSnapshot = mLayout;
                    cachedHost     = mHostHwnd;
                    hasGames       = !mGames.empty();
                }

                if (!hasGames && layoutSnapshot.hostTitleMarker.empty()) {
                    continue;
                }

                // 1. 解析或验证宿主 VS Code HWND
                if (cachedHost == nullptr || !IsWindow(cachedHost)) {
                    cachedHost = findHostWindowByMarker(layoutSnapshot.hostTitleMarker);
                    if (cachedHost != nullptr) {
                        std::lock_guard lock(mMutex);
                        mHostHwnd = cachedHost;
                    }
                }

                const auto now = std::chrono::steady_clock::now();

                // 2. 若前端尚未完成鼠标指针校准，低频尝试通过 UIAutomation 获取精确 DOM 视口矩形
                if (cachedHost != nullptr && layoutSnapshot.visible && layoutSnapshot.useFallbackGeometry
                    && (now - lastUiaQueryTick) > std::chrono::milliseconds(400)) {
                    lastUiaQueryTick = now;
                    RECT uiaScreenRect{};
                    RECT hostWinRect{};
                    if (GetWindowRect(cachedHost, &hostWinRect)
                        && tryQueryUiaAnchorRect(uia, cachedHost, uiaScreenRect)) {
                        std::lock_guard lock(mMutex);
                        mUiaRelX      = uiaScreenRect.left - hostWinRect.left;
                        mUiaRelY      = uiaScreenRect.top - hostWinRect.top;
                        mUiaWidth     = uiaScreenRect.right - uiaScreenRect.left;
                        mUiaHeight    = uiaScreenRect.bottom - uiaScreenRect.top;
                        mHasUiaOffset = true;
                    }
                }

                const bool allowResolveProcs = (now - lastPidResolveTick) > std::chrono::milliseconds(180);
                if (allowResolveProcs) {
                    lastPidResolveTick = now;
                }

                // 3. 同步所有被追踪的游戏窗口
                std::lock_guard lock(mMutex);
                RECT hostWindowRect{};
                const bool hostValid = cachedHost != nullptr && IsWindow(cachedHost)
                                    && GetWindowRect(cachedHost, &hostWindowRect);
                const bool hostMinimized = hostValid && (IsIconic(cachedHost) || !IsWindowVisible(cachedHost));

                int standaloneRestoreIdx = 0;
                for (auto it = mGames.begin(); it != mGames.end();) {
                    auto& game = it->second;

                    if (game.hwnd != nullptr && !IsWindow(game.hwnd)) {
                        game.hwnd = nullptr;
                        // 如果曾经抓到过窗口但现在窗口已销毁，检查进程是否已退出
                        if (game.resolvedGamePid != 0) {
                            HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, game.resolvedGamePid);
                            bool   alive = false;
                            if (hProc != nullptr) {
                                DWORD code = 0;
                                alive      = GetExitCodeProcess(hProc, &code) && code == STILL_ACTIVE;
                                CloseHandle(hProc);
                            }
                            if (!alive) {
                                it = mGames.erase(it);
                                continue;
                            }
                        }
                    }

                    if (game.hwnd == nullptr && allowResolveProcs) {
                        if (game.resolvedGamePid == 0) {
                            game.resolvedGamePid = resolveMinecraftProcessId(game.inputPid);
                        }
                        if (game.resolvedGamePid != 0) {
                            game.hwnd = findTopLevelMinecraftWindowForPid(game.resolvedGamePid);
                        }
                    }

                    if (game.hwnd == nullptr) {
                        ++it;
                        continue;
                    }

                    if (game.desiredMode == DockMode::Standalone) {
                        if (game.currentlyDocked) {
                            restoreStandaloneWindow(taskbar, game, standaloneRestoreIdx++);
                        }
                        ++it;
                        continue;
                    }

                    // 进入内嵌停靠状态：首次接管或被外部样式重置时备份真实独立窗口状态并切换为无边框 Owned 视口窗口
                    bool styleChanged = false;
                    const DWORD currentStyle32   = static_cast<DWORD>(GetWindowLongPtrW(game.hwnd, GWL_STYLE));
                    const DWORD currentExStyle32 = static_cast<DWORD>(GetWindowLongPtrW(game.hwnd, GWL_EXSTYLE));
                    const bool  hasBorderStyles  = (currentStyle32 & (WS_CAPTION | WS_THICKFRAME)) != 0;
                    if (!game.currentlyDocked || hasBorderStyles) {
                        RECT currentWinRect{};
                        if (GetWindowRect(game.hwnd, &currentWinRect)
                            && isPlausibleStandaloneWindow(game.hwnd, currentStyle32, currentWinRect)) {
                            game.originalStyle          = currentStyle32;
                            game.originalExStyle        = currentExStyle32;
                            game.originalRect           = currentWinRect;
                            game.hasValidStandaloneRect = true;
                        }

                        DWORD newStyle = currentStyle32
                                       & ~static_cast<DWORD>(
                                           WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU
                                       );
                        newStyle |= static_cast<DWORD>(WS_POPUP | WS_CLIPCHILDREN | WS_CLIPSIBLINGS);
                        SetWindowLongPtrW(game.hwnd, GWL_STYLE, static_cast<LONG_PTR>(newStyle));

                        DWORD newExStyle = (currentExStyle32
                                            & ~static_cast<DWORD>(
                                                WS_EX_APPWINDOW | WS_EX_WINDOWEDGE | WS_EX_DLGMODALFRAME | WS_EX_CLIENTEDGE
                                            ))
                                         | static_cast<DWORD>(WS_EX_TOOLWINDOW);
                        SetWindowLongPtrW(game.hwnd, GWL_EXSTYLE, static_cast<LONG_PTR>(newExStyle));

                        const DWORD cornerPref = kDwmwcpDoNotRound;
                        DwmSetWindowAttribute(
                            game.hwnd,
                            kDwmwaWindowCornerPreference,
                            &cornerPref,
                            sizeof(cornerPref)
                        );
                        setTaskbarTabVisible(taskbar, game.hwnd, false);

                        game.currentlyDocked = true;
                        styleChanged         = true;
                    }

                    // 若窗口意外带有 WS_EX_TOPMOST（例如曾被外部样式置顶），立即解除置顶回到普通窗口层，避免遮挡其他软件
                    if ((GetWindowLongPtrW(game.hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) {
                        SetWindowPos(
                            game.hwnd,
                            HWND_NOTOPMOST,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
                        );
                    }

                    if (hostValid) {
                        // 注意：顶层非 WS_CHILD 窗口必须通过 GetWindow(GW_OWNER) 读取真实 Owner，
                        // GetWindowLongPtrW(GWLP_HWNDPARENT) 会返回 0 导致每帧误判重复改写
                        const HWND currentOwner = GetWindow(game.hwnd, GW_OWNER);
                        if (currentOwner != cachedHost) {
                            SetWindowLongPtrW(
                                game.hwnd,
                                GWLP_HWNDPARENT,
                                reinterpret_cast<LONG_PTR>(cachedHost)
                            );
                            styleChanged = true;
                        }
                    }

                    const bool shouldShow = hostValid && !hostMinimized && mLayout.visible
                                         && game.desiredMode == DockMode::DockedActive
                                         && mLayout.width >= 64 && mLayout.height >= 64;

                    if (!shouldShow) {
                        if (IsWindowVisible(game.hwnd)) {
                            ShowWindow(game.hwnd, SW_HIDE);
                        }
                        ++it;
                        continue;
                    }

                    if (IsIconic(game.hwnd)) {
                        ShowWindow(game.hwnd, SW_RESTORE);
                    }

                    const RECT target = computeTargetScreenRect(cachedHost, hostWindowRect, mLayout);
                    const int  targetW = target.right - target.left;
                    const int  targetH = target.bottom - target.top;

                    RECT currentRect{};
                    const bool currentlyVisible = IsWindowVisible(game.hwnd) != FALSE;
                    const bool sameRect = GetWindowRect(game.hwnd, &currentRect)
                                       && currentRect.left == target.left
                                       && currentRect.top == target.top
                                       && (currentRect.right - currentRect.left) == targetW
                                       && (currentRect.bottom - currentRect.top) == targetH;

                    // Z-Order 黄金不变量：game.hwnd 始终紧贴在 cachedHost 正上方第 +1 层，中间不夹任何其他窗口
                    HWND immediateAbove = findImmediateVisibleWindowAboveHost(cachedHost);
                    bool needZOrderSync = (immediateAbove != game.hwnd);
                    if (needZOrderSync && currentlyVisible && GetForegroundWindow() == game.hwnd) {
                        // 用户正在点击操作内嵌游戏本身时，将宿主 VS Code 同步提到游戏正下方一层，使二者作为整体置于前台
                        SetWindowPos(
                            cachedHost,
                            game.hwnd,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
                        );
                        immediateAbove = findImmediateVisibleWindowAboveHost(cachedHost);
                        needZOrderSync = (immediateAbove != game.hwnd);
                    }

                    if (!sameRect || !currentlyVisible || styleChanged || needZOrderSync) {
                        HWND insertAfter = nullptr;
                        UINT flags       = SWP_NOACTIVATE;
                        if (styleChanged || !currentlyVisible || needZOrderSync) {
                            // 若 VS Code 上方已有其他普通窗口 immediateAbove，插在其正下方（即紧贴 VS Code 正上方 +1 层，低于所有其他窗口）
                            insertAfter = (immediateAbove != nullptr && immediateAbove != game.hwnd)
                                            ? immediateAbove
                                            : HWND_TOP;
                        } else {
                            flags |= SWP_NOZORDER;
                        }
                        if (styleChanged) {
                            flags |= SWP_FRAMECHANGED;
                        }
                        if (!currentlyVisible) {
                            ShowWindow(game.hwnd, SW_SHOWNOACTIVATE);
                            flags |= SWP_SHOWWINDOW;
                        }
                        SetWindowPos(game.hwnd, insertAfter, target.left, target.top, targetW, targetH, flags);
                    }

                    ++it;
                }
            }

            if (uia != nullptr) {
                uia->Release();
            }
            if (taskbar != nullptr) {
                taskbar->Release();
            }
            if (SUCCEEDED(coHr)) {
                CoUninitialize();
            }
        }

        std::mutex                                     mMutex;
        std::condition_variable                        mCv;
        std::thread                                    mWorker;
        bool                                           mWorkerRunning = false;
        bool                                           mStopping      = false;
        HWND                                           mHostHwnd      = nullptr;
        ViewportLayout                                 mLayout;
        bool                                           mHasUiaOffset = false;
        int                                            mUiaRelX      = 0;
        int                                            mUiaRelY      = 0;
        int                                            mUiaWidth     = 0;
        int                                            mUiaHeight    = 0;
        std::unordered_map<DWORD, TrackedGameWindow>   mGames;
    };

} // namespace

extern "C" int mcdk_api_viewport_update_layout(
    const char* host_title_marker,
    int         rel_x,
    int         rel_y,
    int         width,
    int         height,
    int         webview_w,
    int         webview_h,
    double      dpr,
    int         use_fallback_geometry,
    int         visible
) noexcept {
    try {
        return ViewportDockManager::instance().updateLayout(
            host_title_marker,
            rel_x,
            rel_y,
            width,
            height,
            webview_w,
            webview_h,
            dpr,
            use_fallback_geometry != 0,
            visible != 0
        );
    } catch (...) {
        return 0;
    }
}

extern "C" int mcdk_api_viewport_set_game_mode(unsigned int game_or_mcdk_pid, int mode) noexcept {
    try {
        return ViewportDockManager::instance().setGameMode(static_cast<DWORD>(game_or_mcdk_pid), mode);
    } catch (...) {
        return 0;
    }
}

extern "C" int mcdk_api_viewport_query_calibration(const char* host_title_marker, int* out_coords) noexcept {
    try {
        return ViewportDockManager::instance().queryCalibration(host_title_marker, out_coords);
    } catch (...) {
        return 0;
    }
}

extern "C" int mcdk_api_viewport_force_resync(void) noexcept {
    try {
        return ViewportDockManager::instance().forceResync();
    } catch (...) {
        return 0;
    }
}

extern "C" int mcdk_api_viewport_close_game(unsigned int game_or_mcdk_pid) noexcept {
    try {
        return ViewportDockManager::instance().closeGame(static_cast<DWORD>(game_or_mcdk_pid));
    } catch (...) {
        return 0;
    }
}

extern "C" void mcdk_api_viewport_remove_game(unsigned int game_or_mcdk_pid) noexcept {
    try {
        ViewportDockManager::instance().removeGame(static_cast<DWORD>(game_or_mcdk_pid));
    } catch (...) {
    }
}

extern "C" void mcdk_api_viewport_shutdown(void) noexcept {
    try {
        ViewportDockManager::instance().shutdown();
    } catch (...) {
    }
}

#else

extern "C" int mcdk_api_viewport_update_layout(
    const char*, int, int, int, int, int, int, double, int, int
) noexcept {
    return 0;
}
extern "C" int  mcdk_api_viewport_set_game_mode(unsigned int, int) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_query_calibration(const char*, int*) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_force_resync(void) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_close_game(unsigned int) noexcept { return 0; }
extern "C" void mcdk_api_viewport_remove_game(unsigned int) noexcept {}
extern "C" void mcdk_api_viewport_shutdown(void) noexcept {}

#endif
