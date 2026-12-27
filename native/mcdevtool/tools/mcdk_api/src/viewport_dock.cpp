#include "mcdk_api.h"

#ifdef _WIN32
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dwmapi.h>
#include <objidl.h>
#include <shobjidl.h>
#include <tlhelp32.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

    constexpr DWORD         kDwmwaCloaked                = 14;
    constexpr DWORD         kDwmwaWindowCornerPreference = 33;
    constexpr DWORD         kDwmwcpDefault               = 0;
    constexpr DWORD         kDwmwcpDoNotRound            = 1;
    constexpr std::uint32_t kFiducialPattern32           = 0xB4D296E1u;

    enum class DockMode : int {
        Standalone   = 0,
        DockedActive = 1,
        DockedHidden = 2,
    };

    enum class TargetKind : int {
        LocalPc         = 0,
        ApkTranslator   = 1,
        AndroidEmulator = 2,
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
        DWORD      inputPid                 = 0;
        DWORD      resolvedGamePid          = 0;
        TargetKind kind                     = TargetKind::LocalPc;
        HWND       hwnd                     = nullptr;
        DockMode   desiredMode              = DockMode::DockedActive;
        bool       currentlyDocked          = false;
        bool       currentlyParkedOffscreen = false;
        bool       hasCompletedInitialEmbed = false;
        bool       hasAppliedClipRgn        = false;
        int        clippedW                 = 0;
        int        clippedH                 = 0;
        bool       hasValidStandaloneRect   = false;
        DWORD      originalStyle            = 0;
        DWORD      originalExStyle          = 0;
        RECT       originalRect{0, 0, 0, 0};
        RECT       lastAppliedTarget{0, 0, 0, 0};
    };

    bool isWindowParkedOffscreen(HWND hwnd) {
        if (hwnd == nullptr || !IsWindow(hwnd)) {
            return true;
        }
        RECT rc{};
        if (!GetWindowRect(hwnd, &rc)) {
            return true;
        }
        const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        const int vw = std::max(800, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        return rc.left >= (vx + vw + 40);
    }

    bool isPlausibleStandaloneWindow(HWND hwnd, DWORD style, const RECT& rect, TargetKind kind) {
        if (hwnd == nullptr || IsIconic(hwnd) || isWindowParkedOffscreen(hwnd)) {
            return false;
        }
        // 必须已经是带标题栏与可缩放边框的标准非 Popup 独立窗口，排除游戏刚 CreateWindow 瞬间的无边框/左上角初始小窗口
        if ((style & WS_CAPTION) == 0 || (style & WS_THICKFRAME) == 0 || (style & WS_POPUP) != 0) {
            return false;
        }
        const int w = rect.right - rect.left;
        const int h = rect.bottom - rect.top;
        if (kind == TargetKind::AndroidEmulator) {
            return w >= 240 && h >= 240;
        }
        if (w < 480 || h < 320) {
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

    HWND findHostWindowByParentChain() {
        HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == INVALID_HANDLE_VALUE) {
            return nullptr;
        }
        std::unordered_map<DWORD, DWORD> parentMap;
        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (Process32FirstW(snapshot, &entry)) {
            do {
                parentMap[entry.th32ProcessID] = entry.th32ParentProcessID;
            } while (Process32NextW(snapshot, &entry));
        }
        CloseHandle(snapshot);

        std::vector<DWORD> ancestorPids;
        DWORD cur = GetCurrentProcessId();
        for (int depth = 0; depth < 6 && cur != 0; ++depth) {
            const auto it = parentMap.find(cur);
            if (it == parentMap.end() || it->second == 0 || it->second == cur) {
                break;
            }
            ancestorPids.push_back(it->second);
            cur = it->second;
        }
        if (ancestorPids.empty()) {
            return nullptr;
        }

        struct AncestorCtx {
            const std::vector<DWORD>* pids;
            HWND                      foreground;
            HWND                      best = nullptr;
            long long                 bestScore = 0;
        } ctx{&ancestorPids, GetForegroundWindow(), nullptr, 0};

        EnumWindows(
            [](HWND hwnd, LPARAM lParam) -> BOOL {
                auto& c = *reinterpret_cast<AncestorCtx*>(lParam);
                if (!IsWindowVisible(hwnd) || GetWindow(hwnd, GW_OWNER) != nullptr) {
                    return TRUE;
                }
                DWORD winPid = 0;
                GetWindowThreadProcessId(hwnd, &winPid);
                bool matchedPid = false;
                for (const DWORD p : *c.pids) {
                    if (p == winPid) {
                        matchedPid = true;
                        break;
                    }
                }
                if (!matchedPid) {
                    return TRUE;
                }
                wchar_t cls[128]{};
                GetClassNameW(hwnd, cls, static_cast<int>(std::size(cls)));
                if (std::wstring_view{cls} != L"Chrome_WidgetWin_1") {
                    return TRUE;
                }
                RECT rc{};
                if (!GetWindowRect(hwnd, &rc)) {
                    return TRUE;
                }
                const int w = rc.right - rc.left;
                const int h = rc.bottom - rc.top;
                if (w < 320 || h < 240) {
                    return TRUE;
                }
                // 多开 VS Code 窗口时优先选择当前前台活跃窗口，避免无脑绑定到后台面积更大的无关窗口
                const long long area  = static_cast<long long>(w) * static_cast<long long>(h);
                const long long score = area + (hwnd == c.foreground ? 100000000000LL : 0LL);
                if (score > c.bestScore) {
                    c.bestScore = score;
                    c.best      = hwnd;
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&ctx)
        );
        return ctx.best;
    }

    HWND findExactHostWindowWithMarkerOnly(std::wstring_view marker) {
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

    HWND findHostWindowByMarker(std::wstring_view marker) {
        if (HWND exact = findExactHostWindowWithMarkerOnly(marker); exact != nullptr) {
            return exact;
        }
        // 分屏开发且焦点在另一侧代码编辑器时顶层标题不含 marker，回退到当前 Extension Host 父进程链所属的 VS Code 主窗口
        return findHostWindowByParentChain();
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

    HWND findTopLevelTranslatorWindowForPid(DWORD pid) {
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
                DWORD winPid = 0;
                GetWindowThreadProcessId(hwnd, &winPid);
                if (winPid != c.pid) {
                    return TRUE;
                }
                wchar_t cls[128]{};
                GetClassNameW(hwnd, cls, static_cast<int>(std::size(cls)));
                const std::wstring_view clsView{cls};
                // 仅匹配双引擎主渲染窗口，精确排除 LoadingOverlay 半透明悬浮子窗
                if (clsView != L"NetherLink.ApkHost.Window" && clsView != L"NemcDevRunnerWindowClass") {
                    return TRUE;
                }
                c.found = hwnd;
                return FALSE;
            },
            reinterpret_cast<LPARAM>(&ctx)
        );
        return ctx.found;
    }

    HWND findTopLevelEmulatorWindowForPid(DWORD pid) {
        if (pid == 0) {
            return nullptr;
        }
        struct SearchCtx {
            DWORD     pid;
            HWND      best     = nullptr;
            long long bestArea = 0;
        } ctx{pid, nullptr, 0};

        EnumWindows(
            [](HWND hwnd, LPARAM lParam) -> BOOL {
                auto& c = *reinterpret_cast<SearchCtx*>(lParam);
                DWORD winPid = 0;
                GetWindowThreadProcessId(hwnd, &winPid);
                if (winPid != c.pid) {
                    return TRUE;
                }
                wchar_t cls[128]{};
                GetClassNameW(hwnd, cls, static_cast<int>(std::size(cls)));
                if (std::wstring_view{cls}.find(L"QWindowIcon") == std::wstring_view::npos) {
                    return TRUE;
                }
                RECT rc{};
                if (!GetWindowRect(hwnd, &rc)) {
                    return TRUE;
                }
                const int w = rc.right - rc.left;
                const int h = rc.bottom - rc.top;
                if (w < 200 || h < 200) {
                    return TRUE;
                }
                const long long area = static_cast<long long>(w) * static_cast<long long>(h);
                if (area > c.bestArea) {
                    c.bestArea = area;
                    c.best     = hwnd;
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&ctx)
        );
        return ctx.best;
    }

    DWORD resolveTargetProcessId(DWORD rootPid, TargetKind kind) {
        if (rootPid == 0) {
            return 0;
        }
        if (kind == TargetKind::LocalPc) {
            return resolveMinecraftProcessId(rootPid);
        }
        if (kind == TargetKind::ApkTranslator && findTopLevelTranslatorWindowForPid(rootPid) != nullptr) {
            return rootPid;
        }
        if (kind == TargetKind::AndroidEmulator && findTopLevelEmulatorWindowForPid(rootPid) != nullptr) {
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

        std::vector<DWORD> frontier{rootPid};
        for (int depth = 0; depth < 3 && !frontier.empty(); ++depth) {
            std::vector<DWORD> next;
            for (const DWORD parent : frontier) {
                for (const auto& node : procs) {
                    if (node.parentPid != parent || node.pid == parent) {
                        continue;
                    }
                    if (kind == TargetKind::ApkTranslator) {
                        if (_wcsicmp(node.exe.c_str(), L"nl_apk_host.exe") == 0
                            || _wcsicmp(node.exe.c_str(), L"nemc-dev-runner.exe") == 0) {
                            return node.pid;
                        }
                    } else if (kind == TargetKind::AndroidEmulator) {
                        if (_wcsnicmp(node.exe.c_str(), L"qemu-system-", 12) == 0) {
                            return node.pid;
                        }
                    }
                    next.push_back(node.pid);
                }
            }
            frontier = std::move(next);
        }
        return 0;
    }

    HWND findTopLevelWindowForTarget(DWORD resolvedPid, TargetKind kind) {
        if (resolvedPid == 0) {
            return nullptr;
        }
        switch (kind) {
        case TargetKind::ApkTranslator:
            return findTopLevelTranslatorWindowForPid(resolvedPid);
        case TargetKind::AndroidEmulator:
            return findTopLevelEmulatorWindowForPid(resolvedPid);
        case TargetKind::LocalPc:
        default:
            return findTopLevelMinecraftWindowForPid(resolvedPid);
        }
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

    bool isPrimaryMouseButtonDown() {
        const int vk = GetSystemMetrics(SM_SWAPBUTTON) != 0 ? VK_RBUTTON : VK_LBUTTON;
        return (GetAsyncKeyState(vk) & 0x8000) != 0;
    }

    // 在 Top-Down 32-bpp BGRA 像素缓冲区中解码 36 格随机双色标尺（左 2 格 rgb0 + 32 格 0xB4D296E1 + 右 2 格 rgb0）：
    // 采用 RGB 有向色彩差向量投影，天然穿透用户自定义 VS Code 背景色、半透明壁纸插件与夜间护眼色温偏移，
    // 并通过第 0 编码位左跳变沿与顶边逐行回溯锁定 0 物理像素误差的 <canvas> 左上角坐标。
    int decodeFiducialBarcodeBgra(
        const unsigned char* bgra,
        int                  bufW,
        int                  bufH,
        int                  cellW,
        int                  rgb0,
        int                  rgb1,
        int*                 outXY
    ) {
        if (bgra == nullptr || outXY == nullptr || cellW < 2 || cellW > 24 || bufH < 2) {
            return 0;
        }
        const int r0 = (rgb0 >> 16) & 0xFF;
        const int g0 = (rgb0 >> 8) & 0xFF;
        const int b0 = rgb0 & 0xFF;
        const int r1 = (rgb1 >> 16) & 0xFF;
        const int g1 = (rgb1 >> 8) & 0xFF;
        const int b1 = rgb1 & 0xFF;

        const int dr     = r1 - r0;
        const int dg     = g1 - g0;
        const int db     = b1 - b0;
        const int normSq = dr * dr + dg * dg + db * db;
        if (normSq < 900) {
            return 0;
        }

        const int codeBarW    = 32 * cellW;
        const int guardCellsW = 2 * cellW;
        const int totalCanvasW = 36 * cellW;
        if (bufW < totalCanvasW) {
            return 0;
        }

        // 归一化色彩向量投影：纯 rgb0 -> 0，纯 rgb1 -> 1000
        const auto projAt = [bgra, bufW, r0, g0, b0, dr, dg, db, normSq](int x, int y) -> int {
            const std::size_t idx = (static_cast<std::size_t>(y) * static_cast<std::size_t>(bufW)
                                     + static_cast<std::size_t>(x))
                                  * 4u;
            const int pb  = static_cast<int>(bgra[idx]);
            const int pg  = static_cast<int>(bgra[idx + 1]);
            const int pr  = static_cast<int>(bgra[idx + 2]);
            const int dot = (pr - r0) * dr + (pg - g0) * dg + (pb - b0) * db;
            return (dot * 1000) / normSq;
        };

        const int halfCell = cellW / 2;
        // x 表示第 0 个编码位 (b=0, bit=1) 的起始列，其左侧必须至少有 2*cellW 的内建 rgb0 保护区
        const int minCodeX = guardCellsW;
        const int maxCodeX = bufW - codeBarW - guardCellsW;

        for (int y = 0; y < bufH; ++y) {
            for (int x = minCodeX; x <= maxCodeX; ++x) {
                // O(1) 快速预筛：b=0 为 1，b=1 为 0，左保护格为 0
                const int p0 = projAt(x + halfCell, y);
                const int p1 = projAt(x + cellW + halfCell, y);
                if (p0 - p1 < 180 || p0 < 180 || p0 > 1450 || p1 < -450 || p1 > 820) {
                    continue;
                }
                const int bgL = projAt(x - cellW - halfCell, y);
                if (p0 - bgL < 180) {
                    continue;
                }
                const int bgR = projAt(x + codeBarW + cellW + halfCell, y);
                if (p0 - bgR < 180) {
                    continue;
                }

                int sumOne  = 0;
                int minOne  = 100000;
                int maxOne  = -100000;
                int sumZero = bgL + bgR;
                int minZero = std::min(bgL, bgR);
                int maxZero = std::max(bgL, bgR);

                for (int b = 0; b < 32; ++b) {
                    const int  sampleX = x + b * cellW + halfCell;
                    const int  p       = projAt(sampleX, y);
                    const bool isOne   = ((kFiducialPattern32 >> (31 - b)) & 1u) != 0u;
                    if (isOne) {
                        sumOne += p;
                        minOne = std::min(minOne, p);
                        maxOne = std::max(maxOne, p);
                    } else {
                        sumZero += p;
                        minZero = std::min(minZero, p);
                        maxZero = std::max(maxZero, p);
                    }
                }

                const int meanOne  = sumOne / 16;
                const int meanZero = sumZero / 18;
                // 严格门禁：所有 1 位投影均显著高于所有 0 位，且同极性内部色彩均匀，确保零假阳性
                if (minOne - maxZero < 180
                    || (maxZero - minZero) > 340
                    || (maxOne - minOne) > 340
                    || meanOne < 200 || meanOne > 1400
                    || meanZero < -400 || meanZero > 800) {
                    continue;
                }

                const int midProj = (meanOne + meanZero) / 2;

                // 1. 水平锁定第 0 编码位 (b=0, bit=1) 与左侧内建 rgb0 保护区之间的精确上升沿像素列
                int  edgeB0X   = x;
                bool foundEdge = false;
                const int searchLeft  = std::max(guardCellsW, x - cellW);
                const int searchRight = std::min(bufW - codeBarW - guardCellsW, x + cellW);
                for (int rx = searchLeft; rx <= searchRight; ++rx) {
                    if (projAt(rx - 1, y) < midProj && projAt(rx, y) >= midProj) {
                        edgeB0X   = rx;
                        foundEdge = true;
                        break;
                    }
                }
                if (!foundEdge) {
                    continue;
                }

                // 核验右边界第 31 位 (b=31, bit=1) 到右侧内建 rgb0 保护区的下降沿跨度一致（容忍非整数缩放 ±2px）
                const int rightInside  = std::min(bufW - 1, std::max(0, edgeB0X + codeBarW - 2));
                const int rightOutside = std::min(bufW - 1, edgeB0X + codeBarW + 2);
                if (projAt(rightInside, y) < midProj || projAt(rightOutside, y) >= midProj) {
                    continue;
                }

                // 2. 垂直向上回溯锁定标尺最顶上第 0 行（同时要求 b=1 仍为 0 位，防止误将上方工具栏底边框算入）
                const int cx0 = std::min(bufW - 1, edgeB0X + halfCell);
                const int cx1 = std::min(bufW - 1, edgeB0X + cellW + halfCell);
                int exactY    = y;
                for (int step = 0; step < 16 && exactY > 0; ++step) {
                    const int prevY = exactY - 1;
                    const int l0    = projAt(cx0, prevY);
                    const int l1    = projAt(cx1, prevY);
                    if (l0 >= midProj && l1 < midProj && (l0 - l1) >= 180) {
                        exactY = prevY;
                    } else {
                        break;
                    }
                }

                outXY[0] = std::max(0, edgeB0X - guardCellsW);
                outXY[1] = exactY;
                return 1;
            }
        }
        return 0;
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
                const int nextW   = std::max(0, width);
                const int nextH   = std::max(0, height);
                const int nextWvW = std::max(0, webviewW);
                const int nextWvH = std::max(0, webviewH);
                const bool sizeOrPosChanged =
                    mLayout.relX != relX ||
                    mLayout.relY != relY ||
                    mLayout.width != nextW ||
                    mLayout.height != nextH ||
                    mLayout.webviewW != nextWvW ||
                    mLayout.webviewH != nextWvH;
                const bool dimChanged =
                    (mLayout.width > 0 && nextW > 0 && mLayout.width != nextW) ||
                    (mLayout.height > 0 && nextH > 0 && mLayout.height != nextH) ||
                    (mLayout.webviewW > 0 && nextWvW > 0 && mLayout.webviewW != nextWvW) ||
                    (mLayout.webviewH > 0 && nextWvH > 0 && mLayout.webviewH != nextWvH);

                auto marker = utf8ToWide(hostTitleMarker);
                if (!marker.empty()) {
                    mLayout.hostTitleMarker = std::move(marker);
                }
                mLayout.relX                = relX;
                mLayout.relY                = relY;
                mLayout.width               = nextW;
                mLayout.height              = nextH;
                mLayout.webviewW            = nextWvW;
                mLayout.webviewH            = nextWvH;
                mLayout.dpr                 = dpr > 0.25 ? dpr : 1.0;
                mLayout.useFallbackGeometry = useFallback;
                mLayout.visible             = visible;
                if (sizeOrPosChanged) {
                    mLastLayoutChangeTick = std::chrono::steady_clock::now();
                }
                // 仅当已存在完成过首次嵌入的可见游戏窗口时，按住鼠标期间的布局尺寸改变才进入拖拽拉伸冻结；
                // 绝不允许在启动期拦截新游戏窗口的首次嵌入。
                if (dimChanged && isPrimaryMouseButtonDown() && hasAnyEmbeddedGameLocked()) {
                    mInteractiveResizePending = true;
                }
                ensureWorkerLocked();
            }
            mCv.notify_all();
            return 1;
        }

        int setGameMode(DWORD pid, int rawMode, int rawKind = 0) {
            if (pid == 0) {
                return 0;
            }
            const DockMode mode = rawMode == 0 ? DockMode::Standalone
                                : rawMode == 2 ? DockMode::DockedHidden
                                               : DockMode::DockedActive;
            const TargetKind kind = rawKind == 1 ? TargetKind::ApkTranslator
                                  : rawKind == 2 ? TargetKind::AndroidEmulator
                                                 : TargetKind::LocalPc;
            {
                std::lock_guard lock(mMutex);
                auto& entry       = mGames[pid];
                if (entry.inputPid != 0 && entry.kind != kind) {
                    entry.resolvedGamePid = 0;
                    entry.hwnd            = nullptr;
                }
                entry.inputPid    = pid;
                entry.kind        = kind;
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

        int isPidDocked(DWORD pid) {
            if (pid == 0) {
                return 0;
            }
            std::lock_guard lock(mMutex);
            for (const auto& [inputPid, game] : mGames) {
                if ((inputPid == pid || game.resolvedGamePid == pid) && game.desiredMode != DockMode::Standalone) {
                    return 1;
                }
            }
            return 0;
        }

        int forceResync() {
            {
                std::lock_guard lock(mMutex);
                mHostHwnd                 = nullptr;
                mInteractiveResizePending = false;
                for (auto& [_, game] : mGames) {
                    if (game.desiredMode != DockMode::Standalone) {
                        game.currentlyDocked          = false;
                        game.hasCompletedInitialEmbed = false;
                    }
                }
                ensureWorkerLocked();
            }
            mCv.notify_all();
            return 1;
        }

        void removeGame(DWORD pid) {
            TrackedGameWindow detached;
            bool              hasDetached = false;
            {
                std::lock_guard lock(mMutex);
                const auto found = mGames.find(pid);
                if (found != mGames.end()) {
                    detached    = found->second;
                    hasDetached = true;
                    mGames.erase(found);
                }
            }
            mCv.notify_all();

            // 若被解除追踪的是仍在线驻留的模拟器或转译器窗口（例如停止游戏会话回到 Android 桌面），
            // 解除对 VS Code 的 Owner 绑定、恢复标准窗口样式并安全停泊回屏幕外，绝不关闭模拟器进程
            if (hasDetached && detached.kind != TargetKind::LocalPc
                && detached.currentlyDocked && detached.hwnd != nullptr && IsWindow(detached.hwnd)) {
                SetWindowLongPtrW(detached.hwnd, GWLP_HWNDPARENT, 0);
                if (detached.hasAppliedClipRgn) {
                    SetWindowRgn(detached.hwnd, nullptr, TRUE);
                }
                DWORD style32 = detached.originalStyle != 0
                                  ? detached.originalStyle
                                  : static_cast<DWORD>(GetWindowLongPtrW(detached.hwnd, GWL_STYLE));
                style32 &= ~static_cast<DWORD>(WS_POPUP | WS_CHILD);
                style32 |= static_cast<DWORD>(WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | WS_VISIBLE);
                SetWindowLongPtrW(detached.hwnd, GWL_STYLE, static_cast<LONG_PTR>(style32));

                DWORD exStyle32 = static_cast<DWORD>(GetWindowLongPtrW(detached.hwnd, GWL_EXSTYLE));
                exStyle32 = (exStyle32 & ~static_cast<DWORD>(WS_EX_APPWINDOW | WS_EX_NOACTIVATE))
                          | static_cast<DWORD>(WS_EX_TOOLWINDOW);
                SetWindowLongPtrW(detached.hwnd, GWL_EXSTYLE, static_cast<LONG_PTR>(exStyle32));

                const DWORD cornerPref = kDwmwcpDefault;
                DwmSetWindowAttribute(detached.hwnd, kDwmwaWindowCornerPreference, &cornerPref, sizeof(cornerPref));

                const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
                const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
                const int vw = std::max(800, GetSystemMetrics(SM_CXVIRTUALSCREEN));
                SetWindowPos(
                    detached.hwnd,
                    HWND_BOTTOM,
                    vx + vw + 160,
                    vy + 80,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS
                );
            }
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

        int queryHostState(const char* hostTitleMarker, int* outState) {
            if (outState == nullptr) {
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

            const auto marker = utf8ToWide(hostTitleMarker);
            HWND hostHwnd = nullptr;
            if (!marker.empty()) {
                hostHwnd = findExactHostWindowWithMarkerOnly(marker);
            }
            if (hostHwnd != nullptr) {
                std::lock_guard lock(mMutex);
                mHostHwnd = hostHwnd;
            } else {
                {
                    std::lock_guard lock(mMutex);
                    if (mHostHwnd != nullptr && IsWindow(mHostHwnd)) {
                        hostHwnd = mHostHwnd;
                    }
                }
                if (hostHwnd == nullptr) {
                    hostHwnd = findHostWindowByMarker(marker);
                    if (hostHwnd != nullptr) {
                        std::lock_guard lock(mMutex);
                        mHostHwnd = hostHwnd;
                    }
                }
            }
            if (hostHwnd == nullptr || !IsWindow(hostHwnd)) {
                return 0;
            }

            POINT cursor{};
            RECT  clientRect{};
            POINT clientTopLeft{0, 0};
            if (!GetCursorPos(&cursor) || !GetClientRect(hostHwnd, &clientRect) || !ClientToScreen(hostHwnd, &clientTopLeft)) {
                return 0;
            }

            const UINT dpi = GetDpiForWindow(hostHwnd);
            const bool lButtonDown = isPrimaryMouseButtonDown();

            outState[0] = cursor.x;
            outState[1] = cursor.y;
            outState[2] = clientTopLeft.x;
            outState[3] = clientTopLeft.y;
            outState[4] = std::max<int>(0, clientRect.right - clientRect.left);
            outState[5] = std::max<int>(0, clientRect.bottom - clientRect.top);
            outState[6] = lButtonDown ? 1 : 0;
            outState[7] = dpi >= 72 ? static_cast<int>(dpi) : 96;
            return 1;
        }

        int queryCalibration(const char* hostTitleMarker, int* outCoords) {
            int state[8]{};
            if (outCoords == nullptr || queryHostState(hostTitleMarker, state) != 1) {
                return 0;
            }
            outCoords[0] = state[0];
            outCoords[1] = state[1];
            outCoords[2] = state[2];
            outCoords[3] = state[3];
            return 1;
        }

        int locateFiducial(
            const char* hostTitleMarker,
            int         fidInWvX,
            int         fidInWvY,
            int         cellPhysW,
            int         rgb0,
            int         rgb1,
            int         webviewW,
            int         webviewH,
            int*        outWebviewClientXY
        ) {
            if (outWebviewClientXY == nullptr || cellPhysW < 2 || cellPhysW > 24) {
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

            const auto marker = utf8ToWide(hostTitleMarker);
            HWND hostHwnd = nullptr;
            if (!marker.empty()) {
                hostHwnd = findExactHostWindowWithMarkerOnly(marker);
            }
            if (hostHwnd != nullptr) {
                std::lock_guard lock(mMutex);
                mHostHwnd = hostHwnd;
            } else {
                {
                    std::lock_guard lock(mMutex);
                    if (mHostHwnd != nullptr && IsWindow(mHostHwnd)) {
                        hostHwnd = mHostHwnd;
                    }
                }
                if (hostHwnd == nullptr) {
                    hostHwnd = findHostWindowByMarker(marker);
                    if (hostHwnd != nullptr) {
                        std::lock_guard lock(mMutex);
                        mHostHwnd = hostHwnd;
                    }
                }
            }
            if (hostHwnd == nullptr || !IsWindow(hostHwnd) || IsIconic(hostHwnd) || !IsWindowVisible(hostHwnd)) {
                return 0;
            }

            RECT  clientRect{};
            POINT clientTopLeft{0, 0};
            if (!GetClientRect(hostHwnd, &clientRect) || !ClientToScreen(hostHwnd, &clientTopLeft)) {
                return 0;
            }
            const int clientW = clientRect.right - clientRect.left;
            const int clientH = clientRect.bottom - clientRect.top;
            if (clientW < 120 || clientH < 120) {
                return 0;
            }

            // 根据 Webview 宽高与客户区宽高的几何可行域收敛扫描窗口，通常仅需截取数百行像素，耗时 < 3ms
            const int safeWvW      = std::max(1, webviewW);
            const int safeWvH      = std::max(1, webviewH);
            const int maxWvLeft    = std::max(0, clientW - safeWvW) + 64;
            const int maxWvTop     = std::max(0, clientH - safeWvH) + 64;
            const int totalCanvasW = 36 * cellPhysW;

            const int relX0 = std::max(0, fidInWvX - 32);
            const int relY0 = std::max(0, fidInWvY - 32);
            const int relX1 = std::min(clientW, maxWvLeft + std::max(0, fidInWvX) + totalCanvasW + 64);
            const int relY1 = std::min(clientH, maxWvTop + std::max(0, fidInWvY) + 48);

            const int virtL = GetSystemMetrics(SM_XVIRTUALSCREEN);
            const int virtT = GetSystemMetrics(SM_YVIRTUALSCREEN);
            const int virtR = virtL + GetSystemMetrics(SM_CXVIRTUALSCREEN);
            const int virtB = virtT + GetSystemMetrics(SM_CYVIRTUALSCREEN);

            const int scanScreenL = std::max<int>(virtL, static_cast<int>(clientTopLeft.x) + relX0);
            const int scanScreenT = std::max<int>(virtT, static_cast<int>(clientTopLeft.y) + relY0);
            const int scanScreenR = std::min<int>(virtR, static_cast<int>(clientTopLeft.x) + relX1);
            const int scanScreenB = std::min<int>(virtB, static_cast<int>(clientTopLeft.y) + relY1);

            const int scanW = scanScreenR - scanScreenL;
            const int scanH = scanScreenB - scanScreenT;
            if (scanW < totalCanvasW || scanH < 2) {
                return 0;
            }

            HDC screenDc = GetDC(nullptr);
            if (screenDc == nullptr) {
                return 0;
            }
            HDC     memDc  = CreateCompatibleDC(screenDc);
            HBITMAP bmp    = memDc != nullptr ? CreateCompatibleBitmap(screenDc, scanW, scanH) : nullptr;
            struct GdiCleanup {
                HDC     sdc;
                HDC     mdc;
                HBITMAP hbmp;
                HGDIOBJ oldObj;
                ~GdiCleanup() {
                    if (mdc != nullptr && oldObj != nullptr) {
                        SelectObject(mdc, oldObj);
                    }
                    if (hbmp != nullptr) {
                        DeleteObject(hbmp);
                    }
                    if (mdc != nullptr) {
                        DeleteDC(mdc);
                    }
                    if (sdc != nullptr) {
                        ReleaseDC(nullptr, sdc);
                    }
                }
            } cleanup{screenDc, memDc, bmp, bmp != nullptr ? SelectObject(memDc, bmp) : nullptr};

            if (memDc == nullptr || bmp == nullptr) {
                return 0;
            }
            if (!BitBlt(memDc, 0, 0, scanW, scanH, screenDc, scanScreenL, scanScreenT, SRCCOPY)) {
                return 0;
            }

            BITMAPINFO bmi{};
            bmi.bmiHeader.biSize        = sizeof(BITMAPINFOHEADER);
            bmi.bmiHeader.biWidth       = scanW;
            bmi.bmiHeader.biHeight      = -scanH; // Top-down DIB
            bmi.bmiHeader.biPlanes      = 1;
            bmi.bmiHeader.biBitCount    = 32;
            bmi.bmiHeader.biCompression = BI_RGB;

            std::vector<unsigned char> pixels(static_cast<std::size_t>(scanW) * static_cast<std::size_t>(scanH) * 4u);
            if (GetDIBits(memDc, bmp, 0, static_cast<UINT>(scanH), pixels.data(), &bmi, DIB_RGB_COLORS) <= 0) {
                return 0;
            }

            int localXY[2]{0, 0};
            if (decodeFiducialBarcodeBgra(pixels.data(), scanW, scanH, cellPhysW, rgb0, rgb1, localXY) != 1) {
                return 0;
            }

            const int fidScreenX = scanScreenL + localXY[0];
            const int fidScreenY = scanScreenT + localXY[1];

            // 校验命中点在桌面上确实属于宿主 VS Code 窗口（未被其他外部悬浮窗口遮挡）
            const HWND hitHwnd  = WindowFromPoint(POINT{fidScreenX + 2 * cellPhysW, fidScreenY + 1});
            const HWND rootHwnd = hitHwnd != nullptr ? GetAncestor(hitHwnd, GA_ROOT) : nullptr;
            if (rootHwnd != hostHwnd) {
                return 0;
            }

            outWebviewClientXY[0] = (fidScreenX - clientTopLeft.x) - fidInWvX;
            outWebviewClientXY[1] = (fidScreenY - clientTopLeft.y) - fidInWvY;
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
        ~ViewportDockManager() {
            shutdown();
        }

        void ensureWorkerLocked() {
            if (mWorkerRunning) {
                return;
            }
            mStopping      = false;
            mWorkerRunning = true;
            mWorker        = std::thread([this] { workerLoop(); });
        }

        bool hasAnyEmbeddedGameLocked() const {
            for (const auto& [_, g] : mGames) {
                if (g.desiredMode == DockMode::DockedActive
                    && g.hasCompletedInitialEmbed
                    && !g.currentlyParkedOffscreen
                    && g.hwnd != nullptr
                    && IsWindow(g.hwnd)
                    && IsWindowVisible(g.hwnd)
                    && !isWindowParkedOffscreen(g.hwnd)) {
                    return true;
                }
            }
            return false;
        }

        void hideOrParkBackgroundGameWindow(ITaskbarList* taskbar, TrackedGameWindow& game) {
            if (game.hwnd == nullptr || !IsWindow(game.hwnd)) {
                return;
            }
            if (game.kind == TargetKind::LocalPc) {
                if (IsWindowVisible(game.hwnd)) {
                    ShowWindowAsync(game.hwnd, SW_HIDE);
                }
                return;
            }
            // 动态转译器与安卓模拟器严禁 SW_HIDE（否则 Qt isExposed=false 或 ANGLE VSync 停摆导致加载卡死）；
            // 解除 Owner 绑定并停泊在虚拟桌面右侧可视区之外保持 WS_VISIBLE 后台满速渲染
            if (GetWindow(game.hwnd, GW_OWNER) != nullptr) {
                SetWindowLongPtrW(game.hwnd, GWLP_HWNDPARENT, 0);
            }
            if (IsIconic(game.hwnd)) {
                ShowWindowAsync(game.hwnd, SW_SHOWNOACTIVATE);
            }
            setTaskbarTabVisible(taskbar, game.hwnd, false);
            if (!game.currentlyParkedOffscreen || !isWindowParkedOffscreen(game.hwnd) || !IsWindowVisible(game.hwnd)) {
                const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
                const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
                const int vw = std::max(800, GetSystemMetrics(SM_CXVIRTUALSCREEN));
                SetWindowPos(
                    game.hwnd,
                    HWND_BOTTOM,
                    vx + vw + 160,
                    vy + 80,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS
                );
                game.currentlyParkedOffscreen = true;
            }
            game.hasCompletedInitialEmbed = false;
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
                const int minW = game.kind == TargetKind::AndroidEmulator ? 240 : 480;
                const int minH = game.kind == TargetKind::AndroidEmulator ? 240 : 320;
                if (w >= minW && h >= minH) {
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

            // 4. 清除视口裁剪区域并恢复系统默认窗口圆角与任务栏图标
            if (game.hasAppliedClipRgn) {
                SetWindowRgn(game.hwnd, nullptr, TRUE);
                game.hasAppliedClipRgn = false;
                game.clippedW          = 0;
                game.clippedH          = 0;
            }
            const DWORD cornerPref = kDwmwcpDefault;
            DwmSetWindowAttribute(game.hwnd, kDwmwaWindowCornerPreference, &cornerPref, sizeof(cornerPref));
            setTaskbarTabVisible(taskbar, game.hwnd, true);

            // 5. 计算居中或历史独立窗口矩形并刷新非客户区边框
            const RECT targetRect = computeStandaloneRestoreRect(game, style32, exStyle32, cascadeIndex);
            const int  w          = targetRect.right - targetRect.left;
            const int  h          = targetRect.bottom - targetRect.top;

            ShowWindowAsync(game.hwnd, SW_SHOWNORMAL);
            SetWindowPos(
                game.hwnd,
                HWND_NOTOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS
            );
            SetWindowPos(
                game.hwnd,
                HWND_TOP,
                targetRect.left,
                targetRect.top,
                w,
                h,
                SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS
            );
            game.currentlyDocked          = false;
            game.currentlyParkedOffscreen = false;
            game.hasCompletedInitialEmbed = false;
            game.lastAppliedTarget        = RECT{0, 0, 0, 0};
        }

        RECT fitEmulatorAspectInsideAnchor(const RECT& anchor, HWND emuHwnd) const {
            const int availW = std::max<int>(64, anchor.right - anchor.left);
            const int availH = std::max<int>(64, anchor.bottom - anchor.top);
            // 默认游戏横屏 16:9；若模拟器窗口此刻仍为竖屏高度大于宽度则按 9:16 居中贴合
            double aspect = 16.0 / 9.0;
            RECT curRc{};
            if (emuHwnd != nullptr && GetWindowRect(emuHwnd, &curRc)) {
                const int cw = curRc.right - curRc.left;
                const int ch = curRc.bottom - curRc.top;
                if (cw >= 160 && ch > cw + 24) {
                    aspect = 9.0 / 16.0;
                }
            }
            int fitW = availW;
            int fitH = static_cast<int>(std::lround(static_cast<double>(fitW) / aspect));
            if (fitH > availH) {
                fitH = availH;
                fitW = static_cast<int>(std::lround(static_cast<double>(fitH) * aspect));
            }
            fitW = std::max<int>(64, std::min<int>(availW, fitW));
            fitH = std::max<int>(64, std::min<int>(availH, fitH));
            const int left = anchor.left + (availW - fitW) / 2;
            const int top  = anchor.top + (availH - fitH) / 2;
            return RECT{left, top, left + fitW, top + fitH};
        }

        RECT computeTargetScreenRect(
            HWND                     hostHwnd,
            const RECT&              hostWindowRect,
            const ViewportLayout&    layout,
            const TrackedGameWindow& game
        ) {
            const auto finalizeRect = [this, &game](const RECT& anchor) -> RECT {
                if (game.kind == TargetKind::AndroidEmulator) {
                    return fitEmulatorAspectInsideAnchor(anchor, game.hwnd);
                }
                return anchor;
            };
            const int w = std::max(64, layout.width);
            const int h = std::max(64, layout.height);

            // 统一以宿主窗口客户区原点 ClientToScreen(hostHwnd, {0,0}) 作为基准，
            // 彻底消除窗口最大化/还原/半屏贴靠时 Win10/11 DWM 8px 隐形阴影边框造成的坐标偏移跳变
            RECT clientRect{};
            POINT clientTopLeft{0, 0};
            if (GetClientRect(hostHwnd, &clientRect) && ClientToScreen(hostHwnd, &clientTopLeft)) {
                if (!layout.useFallbackGeometry) {
                    const int targetLeft = clientTopLeft.x + layout.relX;
                    const int targetTop  = clientTopLeft.y + layout.relY;
                    return finalizeRect(RECT{targetLeft, targetTop, targetLeft + w, targetTop + h});
                }

                const int clientW      = clientRect.right - clientRect.left;
                const int clientH      = clientRect.bottom - clientRect.top;
                const int statusBarH   = static_cast<int>(std::lround(22.0 * layout.dpr));
                const int minTopHeader = static_cast<int>(std::lround(35.0 * layout.dpr));
                const int stdTopHeader = static_cast<int>(std::lround(70.0 * layout.dpr));
                const int maxNoPanelTop= static_cast<int>(std::lround(118.0 * layout.dpr));
                const int wvW          = layout.webviewW > 0 ? layout.webviewW : w;
                const int wvH          = layout.webviewH > 0 ? layout.webviewH : h;

                const int webviewLeft  = clientTopLeft.x + std::max(0, clientW - wvW);
                const int inferredTop  = std::max(minTopHeader, clientH - statusBarH - wvH);
                // 若底部开着终端面板导致 clientH - statusBarH - wvH 异常偏大，锁定在顶部标准标签栏下方而非贴底覆盖终端
                const int webviewTop   = clientTopLeft.y + (inferredTop <= maxNoPanelTop ? inferredTop : std::min(stdTopHeader, inferredTop));
                const int targetLeft   = webviewLeft + layout.relX;
                const int targetTop    = webviewTop + layout.relY;
                return finalizeRect(RECT{targetLeft, targetTop, targetLeft + w, targetTop + h});
            }

            return finalizeRect(RECT{
                hostWindowRect.left + layout.relX,
                hostWindowRect.top + layout.relY,
                hostWindowRect.left + layout.relX + w,
                hostWindowRect.top + layout.relY + h,
            });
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

            auto lastPidResolveTick  = std::chrono::steady_clock::time_point{};
            auto lastMarkerCheckTick = std::chrono::steady_clock::time_point{};

            while (true) {
                ViewportLayout layoutSnapshot;
                HWND           cachedHost        = nullptr;
                bool           hasGames          = false;
                bool           hasUnresolvedGame = false;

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
                                                : std::chrono::milliseconds(10);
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
                    for (const auto& [_, g] : mGames) {
                        if (g.desiredMode != DockMode::Standalone && (g.hwnd == nullptr || !IsWindow(g.hwnd))) {
                            hasUnresolvedGame = true;
                            break;
                        }
                    }
                }

                if (!hasGames && layoutSnapshot.hostTitleMarker.empty()) {
                    continue;
                }

                const auto now = std::chrono::steady_clock::now();

                // 1. 解析或验证宿主 VS Code HWND（周期性复核唯一零宽指纹，防止多窗口回退绑定漂移）
                if (cachedHost == nullptr || !IsWindow(cachedHost)) {
                    cachedHost = findHostWindowByMarker(layoutSnapshot.hostTitleMarker);
                    if (cachedHost != nullptr) {
                        std::lock_guard lock(mMutex);
                        mHostHwnd = cachedHost;
                    }
                } else if (!layoutSnapshot.hostTitleMarker.empty()
                           && (now - lastMarkerCheckTick) > std::chrono::milliseconds(450)) {
                    lastMarkerCheckTick = now;
                    if (HWND exactHost = findExactHostWindowWithMarkerOnly(layoutSnapshot.hostTitleMarker);
                        exactHost != nullptr && exactHost != cachedHost) {
                        cachedHost = exactHost;
                        std::lock_guard lock(mMutex);
                        mHostHwnd = exactHost;
                    }
                }

                // 存在待嵌入的新启动游戏实例时以 16ms 高频探测窗口句柄，第一时间无缝嵌入标签页
                const auto resolveInterval   = hasUnresolvedGame
                                                 ? std::chrono::milliseconds(16)
                                                 : std::chrono::milliseconds(240);
                const bool allowResolveProcs = (now - lastPidResolveTick) >= resolveInterval;
                if (allowResolveProcs) {
                    lastPidResolveTick = now;
                }

                // 3. 同步所有被追踪的游戏窗口
                std::lock_guard lock(mMutex);
                RECT hostWindowRect{};
                const bool hostValid = cachedHost != nullptr && IsWindow(cachedHost)
                                    && GetWindowRect(cachedHost, &hostWindowRect);
                const bool hostMinimized = hostValid && (IsIconic(cachedHost) || !IsWindowVisible(cachedHost));

                const bool mouseDownNow = isPrimaryMouseButtonDown();
                bool hostSizeChangedNow = false;
                if (hostValid) {
                    const int hostW = hostWindowRect.right - hostWindowRect.left;
                    const int hostH = hostWindowRect.bottom - hostWindowRect.top;
                    if (mLastObservedHostW > 0 && mLastObservedHostH > 0
                        && (hostW != mLastObservedHostW || hostH != mLastObservedHostH)) {
                        hostSizeChangedNow = true;
                        if (mouseDownNow && hasAnyEmbeddedGameLocked()) {
                            mInteractiveResizePending = true;
                        }
                    }
                    mLastObservedHostW = hostW;
                    mLastObservedHostH = hostH;
                }
                if (mouseDownNow) {
                    mMouseWasDown = true;
                } else if (mMouseWasDown) {
                    mMouseWasDown      = false;
                    mMouseReleasedTick = now;
                }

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
                            game.resolvedGamePid = resolveTargetProcessId(game.inputPid, game.kind);
                        }
                        if (game.resolvedGamePid != 0) {
                            game.hwnd = findTopLevelWindowForTarget(game.resolvedGamePid, game.kind);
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

                    // 尚未定位到有效宿主窗口、或尚未获取到真实标签页尺寸时，切勿提前改写样式消耗首次嵌入状态；
                    // 若此时游戏刚启动已在桌面冒出独立窗口且目标就是内嵌态，先隐藏或离屏停泊等待标签页尺寸就绪后再按准确尺寸一步嵌入。
                    const bool hasValidLayoutSize = mLayout.width >= 64 && mLayout.height >= 64;
                    if (!hostValid) {
                        ++it;
                        continue;
                    }
                    if (!hasValidLayoutSize) {
                        if (!game.hasCompletedInitialEmbed && IsWindowVisible(game.hwnd)) {
                            hideOrParkBackgroundGameWindow(taskbar, game);
                        }
                        ++it;
                        continue;
                    }

                    const bool shouldShow = hostValid && !hostMinimized && mLayout.visible
                                         && game.desiredMode == DockMode::DockedActive
                                         && mLayout.width >= 64 && mLayout.height >= 64;

                    if (!shouldShow) {
                        hideOrParkBackgroundGameWindow(taskbar, game);
                        ++it;
                        continue;
                    }

                    // 进入屏幕内内嵌停靠状态：首次接管或被外部样式重置时备份真实独立窗口状态并切换为无边框 Owned 视口窗口
                    bool styleChanged = false;
                    const DWORD currentStyle32   = static_cast<DWORD>(GetWindowLongPtrW(game.hwnd, GWL_STYLE));
                    const DWORD currentExStyle32 = static_cast<DWORD>(GetWindowLongPtrW(game.hwnd, GWL_EXSTYLE));
                    const bool  hasBorderStyles  = (currentStyle32 & (WS_CAPTION | WS_THICKFRAME)) != 0;
                    const bool  hasNoActivate    = (currentExStyle32 & WS_EX_NOACTIVATE) != 0;
                    if (!game.currentlyDocked || hasBorderStyles || hasNoActivate) {
                        RECT currentWinRect{};
                        if (GetWindowRect(game.hwnd, &currentWinRect)
                            && isPlausibleStandaloneWindow(game.hwnd, currentStyle32, currentWinRect, game.kind)) {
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

                        // 显式清除 WS_EX_NOACTIVATE（nemc-dev-runner --hidden 启动默认携带），确保内嵌标签页点击可获焦点并唤醒输入法
                        DWORD newExStyle = (currentExStyle32
                                            & ~static_cast<DWORD>(
                                                WS_EX_APPWINDOW | WS_EX_WINDOWEDGE | WS_EX_DLGMODALFRAME
                                                | WS_EX_CLIENTEDGE | WS_EX_NOACTIVATE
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
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS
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

                    if (IsIconic(game.hwnd)) {
                        ShowWindowAsync(game.hwnd, SW_RESTORE);
                    }

                    const RECT target = computeTargetScreenRect(cachedHost, hostWindowRect, mLayout, game);
                    const int  targetW = target.right - target.left;
                    const int  targetH = target.bottom - target.top;

                    RECT currentRect{};
                    const bool hasCurRect       = GetWindowRect(game.hwnd, &currentRect) != FALSE;
                    const int  curW             = hasCurRect ? (currentRect.right - currentRect.left) : 0;
                    const int  curH             = hasCurRect ? (currentRect.bottom - currentRect.top) : 0;
                    const bool wasOffscreen     = game.currentlyParkedOffscreen || isWindowParkedOffscreen(game.hwnd);
                    const bool currentlyVisible = IsWindowVisible(game.hwnd) != FALSE && !wasOffscreen;
                    const bool sizeDiffers      = !hasCurRect || curW != targetW || curH != targetH;
                    const bool sameRect         = hasCurRect
                                               && currentRect.left == target.left
                                               && currentRect.top == target.top
                                               && !sizeDiffers;

                    // 拖拽拉伸冻结保护：仅对已完成首次嵌入的可见窗口生效！
                    // 当宿主目标视口尺寸（而非游戏自身窗口初始尺寸）在按住鼠标拖拽期间变化时跳过 SetWindowPos，
                    // 待鼠标松开且尾帧尺寸稳定后一次性到位更新；绝不拦截新启动游戏的首次嵌入或游戏自身跳回独立位置的纠偏。
                    if (game.hasCompletedInitialEmbed && currentlyVisible && !styleChanged) {
                        const int lastAppliedW = game.lastAppliedTarget.right - game.lastAppliedTarget.left;
                        const int lastAppliedH = game.lastAppliedTarget.bottom - game.lastAppliedTarget.top;
                        const bool targetSizeChanged =
                            lastAppliedW > 0 && lastAppliedH > 0
                            && (targetW != lastAppliedW || targetH != lastAppliedH);
                        if ((targetSizeChanged || hostSizeChangedNow) && mouseDownNow) {
                            mInteractiveResizePending = true;
                        }
                        if (mInteractiveResizePending) {
                            const auto sinceRelease = now - mMouseReleasedTick;
                            const bool settledAfterRelease =
                                !mouseDownNow && (
                                    (sinceRelease >= std::chrono::milliseconds(45)
                                     && (now - mLastLayoutChangeTick) >= std::chrono::milliseconds(30))
                                    || sinceRelease >= std::chrono::milliseconds(220)
                                );
                            if (!settledAfterRelease) {
                                ++it;
                                continue;
                            }
                            mInteractiveResizePending = false;
                        }
                    } else if (!mouseDownNow && !hasAnyEmbeddedGameLocked()) {
                        mInteractiveResizePending = false;
                    }

                    // Z-Order 黄金不变量：game.hwnd 始终紧贴在 cachedHost 正上方第 +1 层，中间不夹任何其他窗口
                    HWND immediateAbove = findImmediateVisibleWindowAboveHost(cachedHost);
                    bool needZOrderSync = (immediateAbove != game.hwnd);
                    const HWND fgWindow = GetForegroundWindow();
                    if (needZOrderSync && currentlyVisible && fgWindow == game.hwnd) {
                        // 用户正在点击操作内嵌游戏本身时，将宿主 VS Code 同步提到游戏正下方一层，使二者作为整体置于前台
                        SetWindowPos(
                            cachedHost,
                            game.hwnd,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS
                        );
                        immediateAbove = findImmediateVisibleWindowAboveHost(cachedHost);
                        needZOrderSync = (immediateAbove != game.hwnd);
                    }

                    if (!sameRect || !currentlyVisible || styleChanged || needZOrderSync) {
                        HWND insertAfter = nullptr;
                        UINT flags       = SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS;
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
                            ShowWindowAsync(game.hwnd, SW_SHOWNOACTIVATE);
                            flags |= SWP_SHOWWINDOW;
                        }
                        SetWindowPos(game.hwnd, insertAfter, target.left, target.top, targetW, targetH, flags);
                        game.currentlyParkedOffscreen = false;
                        game.lastAppliedTarget        = target;
                    } else {
                        game.currentlyParkedOffscreen = false;
                        game.lastAppliedTarget        = target;
                    }

                    if (currentlyVisible
                        && hasCurRect
                        && std::abs(currentRect.left - target.left) <= 2
                        && std::abs(currentRect.top - target.top) <= 2) {
                        game.hasCompletedInitialEmbed = true;
                    }

                    // 若标签页被拉得窄于游戏自身 WM_GETMINMAXINFO 最小窗口宽度（导致实际窗口大于目标锚点区域），
                    // 自动施加精确视口矩形裁剪防止游戏画面越界遮挡相邻侧边栏、分割线或代码编辑器
                    RECT postRect{};
                    if (GetWindowRect(game.hwnd, &postRect)) {
                        const int actualW = postRect.right - postRect.left;
                        const int actualH = postRect.bottom - postRect.top;
                        const bool overflowsTarget = (actualW > targetW + 2) || (actualH > targetH + 2);
                        if (overflowsTarget) {
                            if (!game.hasAppliedClipRgn || game.clippedW != targetW || game.clippedH != targetH) {
                                HRGN clipRgn = CreateRectRgn(0, 0, targetW, targetH);
                                if (clipRgn != nullptr) {
                                    if (SetWindowRgn(game.hwnd, clipRgn, TRUE) == 0) {
                                        DeleteObject(clipRgn);
                                    } else {
                                        game.hasAppliedClipRgn = true;
                                        game.clippedW          = targetW;
                                        game.clippedH          = targetH;
                                    }
                                }
                            }
                        } else if (game.hasAppliedClipRgn) {
                            SetWindowRgn(game.hwnd, nullptr, TRUE);
                            game.hasAppliedClipRgn = false;
                            game.clippedW          = 0;
                            game.clippedH          = 0;
                        }
                    }

                    ++it;
                }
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
        bool                                           mWorkerRunning            = false;
        bool                                           mStopping                 = false;
        bool                                           mInteractiveResizePending = false;
        bool                                           mMouseWasDown             = false;
        int                                            mLastObservedHostW        = 0;
        int                                            mLastObservedHostH        = 0;
        std::chrono::steady_clock::time_point          mLastLayoutChangeTick     = {};
        std::chrono::steady_clock::time_point          mMouseReleasedTick        = {};
        HWND                                           mHostHwnd                 = nullptr;
        ViewportLayout                                 mLayout;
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
        return ViewportDockManager::instance().setGameMode(static_cast<DWORD>(game_or_mcdk_pid), mode, 0);
    } catch (...) {
        return 0;
    }
}

extern "C" int mcdk_api_viewport_set_target_mode(unsigned int target_pid, int mode, int target_kind) noexcept {
    try {
        return ViewportDockManager::instance().setGameMode(static_cast<DWORD>(target_pid), mode, target_kind);
    } catch (...) {
        return 0;
    }
}

extern "C" int mcdk_api_viewport_is_pid_docked(unsigned int target_pid) noexcept {
    try {
        return ViewportDockManager::instance().isPidDocked(static_cast<DWORD>(target_pid));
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

extern "C" int mcdk_api_viewport_query_host_state(const char* host_title_marker, int* out_state) noexcept {
    try {
        return ViewportDockManager::instance().queryHostState(host_title_marker, out_state);
    } catch (...) {
        return 0;
    }
}

extern "C" int mcdk_api_viewport_decode_fiducial_bgra(
    const unsigned char* bgra_pixels,
    int                  buf_width,
    int                  buf_height,
    int                  cell_phys_w,
    int                  rgb0,
    int                  rgb1,
    int*                 out_xy
) noexcept {
    try {
        return decodeFiducialBarcodeBgra(bgra_pixels, buf_width, buf_height, cell_phys_w, rgb0, rgb1, out_xy);
    } catch (...) {
        return 0;
    }
}

extern "C" int mcdk_api_viewport_locate_fiducial(
    const char* host_title_marker,
    int         fid_in_webview_x,
    int         fid_in_webview_y,
    int         cell_phys_w,
    int         rgb0,
    int         rgb1,
    int         webview_w,
    int         webview_h,
    int*        out_webview_client_xy
) noexcept {
    try {
        return ViewportDockManager::instance().locateFiducial(
            host_title_marker,
            fid_in_webview_x,
            fid_in_webview_y,
            cell_phys_w,
            rgb0,
            rgb1,
            webview_w,
            webview_h,
            out_webview_client_xy
        );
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
extern "C" int  mcdk_api_viewport_set_target_mode(unsigned int, int, int) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_is_pid_docked(unsigned int) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_query_calibration(const char*, int*) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_query_host_state(const char*, int*) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_decode_fiducial_bgra(const unsigned char*, int, int, int, int, int, int*) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_locate_fiducial(const char*, int, int, int, int, int, int, int, int*) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_force_resync(void) noexcept { return 0; }
extern "C" int  mcdk_api_viewport_close_game(unsigned int) noexcept { return 0; }
extern "C" void mcdk_api_viewport_remove_game(unsigned int) noexcept {}
extern "C" void mcdk_api_viewport_shutdown(void) noexcept {}

#endif
