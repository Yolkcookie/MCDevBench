#pragma once

#ifdef _WIN32
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string_view>

namespace MCDevTool::Detail {
    // 按 pid + 标题关键字定位顶层窗口。截图、样式与输入注入共用同一份解析规则：
    // 优先匹配可见独立窗口；若窗口已被内嵌视口接管（带 WS_EX_TOOLWINDOW / GW_OWNER 或处于后台标签页 SW_HIDE），作为回退匹配。
    inline HWND findWindowByPidAndTitleContains(DWORD pid, std::wstring_view keyword) {
        struct Context {
            DWORD             pid;
            std::wstring_view keyword;
            HWND              found         = nullptr;
            HWND              dockedFallback = nullptr;
        } context{pid, keyword, nullptr, nullptr};

        EnumWindows(
            [](HWND hwnd, LPARAM lParam) -> BOOL {
                auto& context = *reinterpret_cast<Context*>(lParam);

                if (context.pid != 0) {
                    DWORD windowPid = 0;
                    GetWindowThreadProcessId(hwnd, &windowPid);
                    if (windowPid != context.pid) return TRUE;
                }

                wchar_t   title[512];
                const int length = GetWindowTextW(hwnd, title, static_cast<int>(std::size(title)));
                if (length == 0) return TRUE;
                if (std::wstring_view{title, static_cast<std::size_t>(length)}.find(context.keyword)
                    == std::wstring_view::npos) {
                    return TRUE;
                }

                const bool isVisible = IsWindowVisible(hwnd) != FALSE;
                const bool hasOwner  = GetWindow(hwnd, GW_OWNER) != nullptr;
                if (isVisible && !hasOwner) {
                    context.found = hwnd;
                    return FALSE;
                }

                // 兼容被内嵌视口停靠接管的游戏主窗口（设置了 WS_EX_TOOLWINDOW 与 Owner，或切换标签页后被 SW_HIDE）
                const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                const LONG_PTR style   = GetWindowLongPtrW(hwnd, GWL_STYLE);
                const bool isDockedPopup = (exStyle & WS_EX_TOOLWINDOW) != 0 || (style & WS_POPUP) != 0;
                if (isDockedPopup && context.dockedFallback == nullptr) {
                    RECT rc{};
                    if (GetWindowRect(hwnd, &rc) && (rc.right - rc.left) >= 64 && (rc.bottom - rc.top) >= 64) {
                        context.dockedFallback = hwnd;
                    }
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&context)
        );

        return context.found != nullptr ? context.found : context.dockedFallback;
    }

    inline HWND findMinecraftWindow(DWORD pid) { return findWindowByPidAndTitleContains(pid, L"Minecraft"); }
} // namespace MCDevTool::Detail
#endif
