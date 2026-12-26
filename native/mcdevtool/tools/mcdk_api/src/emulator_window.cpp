#include "mcdk_api.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwctype>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include <nlohmann/json.hpp>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <objidl.h>
#include <shobjidl.h>
#include <tlhelp32.h>
#endif

namespace {

#ifdef _WIN32

    constexpr UINT WM_EMU_OVERLAY_SYNC     = WM_APP + 1;
    constexpr UINT WM_EMU_OVERLAY_SHUTDOWN = WM_APP + 2;
    constexpr UINT_PTR OVERLAY_TIMER_ID    = 1;
    constexpr wchar_t OVERLAY_CLASS_NAME[] = L"McdkEmuStopOverlayWnd";
    constexpr wchar_t BANNER_CLASS_NAME[]  = L"McdkEmuLoadingBannerWnd";

    std::wstring utf8ToWide(const char* utf8) {
        if (!utf8 || *utf8 == '\0') {
            return {};
        }
        const int needed = MultiByteToWideChar(CP_UTF8, 0, utf8, -1, nullptr, 0);
        if (needed <= 1) {
            return {};
        }
        std::wstring w(static_cast<std::size_t>(needed - 1), L'\0');
        MultiByteToWideChar(CP_UTF8, 0, utf8, -1, w.data(), needed);
        return w;
    }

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

    bool isChineseSystemLocale() {
        const LANGID langId = GetUserDefaultUILanguage();
        return PRIMARYLANGID(langId) == LANG_CHINESE;
    }

    double queryWindowDpiScale(HWND hwnd) {
        UINT dpi = 96;
        if (hwnd != nullptr && IsWindow(hwnd)) {
            const UINT wndDpi = GetDpiForWindow(hwnd);
            if (wndDpi >= 72) {
                dpi = wndDpi;
            }
        }
        return static_cast<double>(dpi) / 96.0;
    }

    /**
     * 获取窗口在桌面上的真实可见边框（剔除 Win10/11 DWM 左右与底部的透明阴影扩展边）。
     */
    bool queryVisibleFrameRect(HWND hwnd, RECT& outRect) {
        if (hwnd == nullptr || !IsWindow(hwnd)) {
            return false;
        }
        RECT ext{};
        if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &ext, sizeof(ext)))
            && ext.right > ext.left && ext.bottom > ext.top) {
            outRect = ext;
            return true;
        }
        return GetWindowRect(hwnd, &outRect) != FALSE;
    }

    float signedDistRoundedBox(float px, float py, float x0, float y0, float x1, float y1, float r) {
        const float cx = (x0 + x1) * 0.5f;
        const float cy = (y0 + y1) * 0.5f;
        const float hx = std::max(0.0f, (x1 - x0) * 0.5f - r);
        const float hy = std::max(0.0f, (y1 - y0) * 0.5f - r);
        const float dx = std::fabs(px - cx) - hx;
        const float dy = std::fabs(py - cy) - hy;
        const float ox = std::max(dx, 0.0f);
        const float oy = std::max(dy, 0.0f);
        const float outside = std::sqrt(ox * ox + oy * oy);
        const float inside  = std::min(std::max(dx, dy), 0.0f);
        return outside + inside - r;
    }

    /**
     * 计算标准关机电源图标（⏻：上方开口圆弧 + 顶部居中竖线，均带圆头端点 Round Cap）的有向距离场（SDF）。
     */
    float signedDistPowerIcon(float px, float py, float cx, float cy, float radius, float halfStroke, float scale) {
        const float dx = px - cx;
        const float dy = py - cy;

        // 1. 上方开口圆环（开口半角约 41°）
        constexpr float kGapHalfAngle = 0.72f;
        const float angleFromTop      = std::atan2(std::fabs(dx), -dy);
        float distArcCenter           = 0.0f;
        if (angleFromTop >= kGapHalfAngle) {
            distArcCenter = std::fabs(std::hypot(dx, dy) - radius);
        } else {
            const float endX = radius * std::sin(kGapHalfAngle);
            const float endY = -radius * std::cos(kGapHalfAngle);
            distArcCenter    = std::hypot(std::fabs(dx) - endX, dy - endY);
        }
        const float distArc = distArcCenter - halfStroke;

        // 2. 上方中央短竖线（从圆环上方略微探出至接近圆心）
        const float stemTop = -radius - 1.35f * scale;
        const float stemBot = -0.35f * scale;
        const float clampedY = std::clamp(dy, stemTop, stemBot);
        const float distStem = std::hypot(dx, dy - clampedY) - halfStroke;

        return std::min(distArc, distStem);
    }

    void blendPremultiplied(uint32_t& dst, uint8_t sr, uint8_t sg, uint8_t sb, float alpha01) {
        const float a = std::clamp(alpha01, 0.0f, 1.0f);
        if (a <= 0.001f) {
            return;
        }
        const float inv = 1.0f - a;
        const float da  = static_cast<float>((dst >> 24) & 0xFF) / 255.0f;
        const float dr  = static_cast<float>((dst >> 16) & 0xFF);
        const float dg  = static_cast<float>((dst >> 8) & 0xFF);
        const float db  = static_cast<float>(dst & 0xFF);

        const float outA = a + da * inv;
        const float outR = static_cast<float>(sr) * a + dr * inv;
        const float outG = static_cast<float>(sg) * a + dg * inv;
        const float outB = static_cast<float>(sb) * a + db * inv;

        const uint8_t bA = static_cast<uint8_t>(std::clamp(std::lround(outA * 255.0f), 0L, 255L));
        const uint8_t bR = static_cast<uint8_t>(std::clamp(std::lround(outR), 0L, 255L));
        const uint8_t bG = static_cast<uint8_t>(std::clamp(std::lround(outG), 0L, 255L));
        const uint8_t bB = static_cast<uint8_t>(std::clamp(std::lround(outB), 0L, 255L));
        dst = (static_cast<uint32_t>(bA) << 24)
            | (static_cast<uint32_t>(bR) << 16)
            | (static_cast<uint32_t>(bG) << 8)
            | static_cast<uint32_t>(bB);
    }

    /**
     * 突破 Windows 前台锁，强制将目标模拟器窗口提升到 VS Code 之上并激活。
     */
    void raiseWindowAboveForeground(HWND targetHwnd, DWORD targetPid, const RECT* moveRect, bool activateFocus) {
        if (targetHwnd == nullptr || !IsWindow(targetHwnd)) {
            return;
        }
        HWND  fgHwnd   = GetForegroundWindow();
        DWORD curTid   = GetCurrentThreadId();
        DWORD fgTid    = (activateFocus && fgHwnd != nullptr) ? GetWindowThreadProcessId(fgHwnd, nullptr) : 0;
        bool  attached = false;
        if (activateFocus && fgTid != 0 && fgTid != curTid) {
            attached = AttachThreadInput(curTid, fgTid, TRUE) != FALSE;
        }
        if (activateFocus && targetPid != 0) {
            AllowSetForegroundWindow(targetPid);
        }

        if (activateFocus) {
            if (IsIconic(targetHwnd)) {
                ShowWindow(targetHwnd, SW_RESTORE);
            } else {
                ShowWindow(targetHwnd, SW_SHOW);
            }
        }

        const UINT baseFlags = SWP_SHOWWINDOW | (activateFocus ? 0u : SWP_NOACTIVATE);
        if (moveRect != nullptr) {
            const int w = moveRect->right - moveRect->left;
            const int h = moveRect->bottom - moveRect->top;
            if (activateFocus) {
                SetWindowPos(targetHwnd, HWND_TOPMOST, moveRect->left, moveRect->top, w, h, SWP_FRAMECHANGED | baseFlags);
                SetWindowPos(targetHwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            } else {
                SetWindowPos(targetHwnd, nullptr, moveRect->left, moveRect->top, w, h, SWP_NOZORDER | SWP_FRAMECHANGED | baseFlags);
            }
        } else if (activateFocus) {
            SetWindowPos(targetHwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | baseFlags);
            SetWindowPos(targetHwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
        }

        if (activateFocus) {
            BringWindowToTop(targetHwnd);
            SetForegroundWindow(targetHwnd);
            SetActiveWindow(targetHwnd);
        }

        if (attached) {
            AttachThreadInput(curTid, fgTid, FALSE);
        }
    }

    /**
     * 悬浮嵌入在安卓模拟器窗口标题栏右侧空白区（右上角）的原生关机图标按钮（⏻）：
     * - 通过 DWMWA_EXTENDED_FRAME_BOUNDS 与 ClientToScreen 精确对齐模拟器顶部深色标题栏右侧空白区域；
     * - 常态背景全透明融入原生标题栏，仅展示锐利抗锯齿关机图标 ⏻，悬停亮起 Win11 警示红底与系统 Tooltip“停止模拟器”；
     * - 点击后在标题栏右侧原位显示“正在停止...”并通知宿主优雅保存快速快照与关机。
     */
    class EmulatorStopOverlay {
    public:
        static EmulatorStopOverlay& instance() {
            static EmulatorStopOverlay inst;
            return inst;
        }

        void updateTarget(HWND emuHwnd, DWORD emuPid, bool shouldShow) {
            bool needStartThread = false;
            HWND notifyHwnd      = nullptr;
            {
                std::lock_guard lock(stateMutex_);
                if (shuttingDown_) {
                    return;
                }
                if (emuHwnd != targetEmuHwnd_ || emuPid != targetEmuPid_) {
                    if (emuHwnd != nullptr && emuPid != 0 && emuPid != lastStoppingPid_) {
                        stoppingUi_ = false;
                    }
                }
                targetEmuHwnd_ = emuHwnd;
                targetEmuPid_  = emuPid;
                shouldShow_    = shouldShow && emuHwnd != nullptr && emuPid != 0;

                if (shouldShow_ && !threadRunning_) {
                    threadRunning_  = true;
                    needStartThread = true;
                } else {
                    notifyHwnd = overlayHwnd_;
                }
            }

            if (needStartThread) {
                std::unique_lock tLock(threadLifecycleMutex_);
                if (worker_.joinable()) {
                    worker_.join();
                }
                worker_ = std::thread(&EmulatorStopOverlay::uiThreadMain, this);
                readyCv_.wait_for(tLock, std::chrono::milliseconds(1500), [this]() {
                    std::lock_guard sLock(stateMutex_);
                    return overlayHwnd_ != nullptr || !threadRunning_;
                });
                std::lock_guard sLock(stateMutex_);
                notifyHwnd = overlayHwnd_;
            }

            if (notifyHwnd != nullptr && IsWindow(notifyHwnd)) {
                PostMessageW(notifyHwnd, WM_EMU_OVERLAY_SYNC, 0, 0);
            }
        }

        bool consumeStopRequested() {
            return stopRequested_.exchange(false);
        }

        void setLoadingStatus(const char* statusUtf8) {
            const std::string nextRaw = statusUtf8 ? statusUtf8 : "";
            HWND notifyHwnd           = nullptr;
            {
                std::lock_guard lock(stateMutex_);
                if (loadingRawJson_ == nextRaw) {
                    return;
                }
                loadingRawJson_ = nextRaw;
                notifyHwnd      = overlayHwnd_;
            }
            if (notifyHwnd != nullptr && IsWindow(notifyHwnd)) {
                PostMessageW(notifyHwnd, WM_EMU_OVERLAY_SYNC, 0, 0);
            }
        }

        void shutdown() {
            HWND hwndToClose = nullptr;
            {
                std::lock_guard lock(stateMutex_);
                shuttingDown_  = true;
                shouldShow_    = false;
                targetEmuHwnd_ = nullptr;
                targetEmuPid_  = 0;
                hwndToClose    = overlayHwnd_;
            }
            if (hwndToClose != nullptr && IsWindow(hwndToClose)) {
                PostMessageW(hwndToClose, WM_EMU_OVERLAY_SHUTDOWN, 0, 0);
            }
            std::lock_guard tLock(threadLifecycleMutex_);
            if (worker_.joinable()) {
                worker_.join();
            }
            {
                std::lock_guard lock(stateMutex_);
                shuttingDown_ = false;
            }
        }

    private:
        EmulatorStopOverlay() = default;

        static void CALLBACK winEventProc(
            HWINEVENTHOOK /*hook*/,
            DWORD event,
            HWND  hwnd,
            LONG  idObject,
            LONG  idChild,
            DWORD /*idEventThread*/,
            DWORD /*dwmsEventTime*/
        ) {
            if (idObject != OBJID_WINDOW || idChild != CHILDID_SELF) {
                return;
            }
            auto& self = instance();
            HWND target = nullptr;
            HWND ov     = nullptr;
            {
                std::lock_guard lock(self.stateMutex_);
                target = self.targetEmuHwnd_;
                ov     = self.overlayHwnd_;
            }
            if (ov == nullptr || hwnd == nullptr || hwnd != target) {
                return;
            }
            if (event == EVENT_OBJECT_LOCATIONCHANGE
                || event == EVENT_OBJECT_HIDE
                || event == EVENT_OBJECT_SHOW
                || event == EVENT_OBJECT_DESTROY
                || event == EVENT_SYSTEM_MINIMIZESTART
                || event == EVENT_SYSTEM_MINIMIZEEND
                || event == EVENT_SYSTEM_MOVESIZEEND) {
                self.syncOverlayOnUiThread();
            }
        }

        static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
            auto& self = instance();
            switch (msg) {
                case WM_MOUSEACTIVATE:
                    return MA_NOACTIVATE;
                case WM_SETCURSOR:
                    SetCursor(LoadCursorA(nullptr, self.stoppingUi_ ? IDC_ARROW : IDC_HAND));
                    return TRUE;
                case WM_MOUSEMOVE: {
                    if (!self.trackingLeave_) {
                        TRACKMOUSEEVENT tme{};
                        tme.cbSize    = sizeof(tme);
                        tme.dwFlags   = TME_LEAVE;
                        tme.hwndTrack = hwnd;
                        if (TrackMouseEvent(&tme)) {
                            self.trackingLeave_ = true;
                        }
                    }
                    if (!self.hovered_) {
                        self.hovered_ = true;
                        self.redrawLayered(hwnd);
                    }
                    return 0;
                }
                case WM_MOUSELEAVE: {
                    self.trackingLeave_ = false;
                    if (self.hovered_ || self.pressed_) {
                        self.hovered_ = false;
                        self.pressed_ = false;
                        self.redrawLayered(hwnd);
                    }
                    return 0;
                }
                case WM_LBUTTONDOWN: {
                    if (!self.stoppingUi_) {
                        self.pressed_ = true;
                        SetCapture(hwnd);
                        self.redrawLayered(hwnd);
                    }
                    return 0;
                }
                case WM_LBUTTONUP: {
                    const bool wasPressed = self.pressed_;
                    self.pressed_ = false;
                    if (GetCapture() == hwnd) {
                        ReleaseCapture();
                    }
                    if (wasPressed && !self.stoppingUi_) {
                        RECT rc{};
                        POINT pt{};
                        GetClientRect(hwnd, &rc);
                        pt.x = static_cast<short>(LOWORD(lParam));
                        pt.y = static_cast<short>(HIWORD(lParam));
                        if (PtInRect(&rc, pt)) {
                            {
                                std::lock_guard lock(self.stateMutex_);
                                self.stoppingUi_      = true;
                                self.lastStoppingPid_ = self.targetEmuPid_;
                                self.stopClickedTick_ = GetTickCount64();
                            }
                            self.stopRequested_.store(true);
                            self.syncOverlayOnUiThread();
                            return 0;
                        }
                    }
                    self.redrawLayered(hwnd);
                    return 0;
                }
                case WM_TIMER:
                    if (wParam == OVERLAY_TIMER_ID) {
                        self.syncOverlayOnUiThread();
                    }
                    return 0;
                case WM_EMU_OVERLAY_SYNC:
                    self.syncOverlayOnUiThread();
                    return 0;
                case WM_EMU_OVERLAY_SHUTDOWN:
                    DestroyWindow(hwnd);
                    return 0;
                case WM_DESTROY:
                    KillTimer(hwnd, OVERLAY_TIMER_ID);
                    self.unhookEvents();
                    if (self.bannerHwnd_ != nullptr && IsWindow(self.bannerHwnd_)) {
                        DestroyWindow(self.bannerHwnd_);
                    }
                    self.bannerHwnd_ = nullptr;
                    if (self.tooltipHwnd_ != nullptr && IsWindow(self.tooltipHwnd_)) {
                        DestroyWindow(self.tooltipHwnd_);
                    }
                    self.tooltipHwnd_ = nullptr;
                    PostQuitMessage(0);
                    return 0;
                default:
                    return DefWindowProcW(hwnd, msg, wParam, lParam);
            }
        }

        void unhookEvents() {
            if (locHook_ != nullptr) {
                UnhookWinEvent(locHook_);
                locHook_ = nullptr;
            }
            if (sysHook_ != nullptr) {
                UnhookWinEvent(sysHook_);
                sysHook_ = nullptr;
            }
            hookedPid_ = 0;
        }

        void ensureEventHooks(DWORD pid) {
            if (pid == hookedPid_ && locHook_ != nullptr) {
                return;
            }
            unhookEvents();
            if (pid == 0) {
                return;
            }
            locHook_ = SetWinEventHook(
                EVENT_OBJECT_DESTROY,
                EVENT_OBJECT_LOCATIONCHANGE,
                nullptr,
                &EmulatorStopOverlay::winEventProc,
                pid,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
            );
            sysHook_ = SetWinEventHook(
                EVENT_SYSTEM_MOVESIZESTART,
                EVENT_SYSTEM_MINIMIZEEND,
                nullptr,
                &EmulatorStopOverlay::winEventProc,
                pid,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
            );
            hookedPid_ = pid;
        }

        void initTooltip(HWND ownerHwnd, HINSTANCE hInst) {
            INITCOMMONCONTROLSEX icc{};
            icc.dwSize = sizeof(icc);
            icc.dwICC  = ICC_WIN95_CLASSES;
            InitCommonControlsEx(&icc);

            HWND tt = CreateWindowExW(
                WS_EX_TOPMOST,
                TOOLTIPS_CLASSW,
                nullptr,
                WS_POPUP | TTS_NOPREFIX | TTS_ALWAYSTIP,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                ownerHwnd,
                nullptr,
                hInst,
                nullptr
            );
            if (tt == nullptr) {
                return;
            }
            SetWindowPos(tt, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);

            const wchar_t* tipText = isChineseSystemLocale() ? L"停止模拟器" : L"Stop Emulator";
            TTTOOLINFOW ti{};
            ti.cbSize   = sizeof(ti);
            ti.uFlags   = TTF_SUBCLASS;
            ti.hwnd     = ownerHwnd;
            ti.hinst    = hInst;
            ti.uId      = 1;
            ti.lpszText = const_cast<LPWSTR>(tipText);
            GetClientRect(ownerHwnd, &ti.rect);
            SendMessageW(tt, TTM_ADDTOOLW, 0, reinterpret_cast<LPARAM>(&ti));
            SendMessageW(tt, TTM_SETDELAYTIME, TTDT_INITIAL, 300);
            tooltipHwnd_ = tt;
        }

        void updateTooltipRect(HWND ownerHwnd, int w, int h) {
            if (tooltipHwnd_ == nullptr || !IsWindow(tooltipHwnd_)) {
                return;
            }
            TTTOOLINFOW ti{};
            ti.cbSize = sizeof(ti);
            ti.hwnd   = ownerHwnd;
            ti.uId    = 1;
            ti.rect   = RECT{0, 0, w, h};
            SendMessageW(tooltipHwnd_, TTM_NEWTOOLRECTW, 0, reinterpret_cast<LPARAM>(&ti));
        }

        void uiThreadMain() {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

            HINSTANCE hInst = GetModuleHandleW(nullptr);
            WNDCLASSEXW wc{};
            wc.cbSize        = sizeof(wc);
            wc.lpfnWndProc   = &EmulatorStopOverlay::wndProc;
            wc.hInstance     = hInst;
            wc.hCursor       = LoadCursorA(nullptr, IDC_HAND);
            wc.lpszClassName = OVERLAY_CLASS_NAME;
            RegisterClassExW(&wc);

            WNDCLASSEXW bwc{};
            bwc.cbSize        = sizeof(bwc);
            bwc.lpfnWndProc   = &EmulatorStopOverlay::bannerWndProc;
            bwc.hInstance     = hInst;
            bwc.lpszClassName = BANNER_CLASS_NAME;
            RegisterClassExW(&bwc);

            HWND hwnd = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                OVERLAY_CLASS_NAME,
                L"",
                WS_POPUP,
                0,
                0,
                32,
                24,
                nullptr,
                nullptr,
                hInst,
                nullptr
            );

            bannerHwnd_ = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                BANNER_CLASS_NAME,
                L"",
                WS_POPUP,
                0,
                0,
                360,
                300,
                nullptr,
                nullptr,
                hInst,
                nullptr
            );
            if (bannerHwnd_ != nullptr) {
                SetLayeredWindowAttributes(bannerHwnd_, 0, 246, LWA_ALPHA);
            }

            if (hwnd != nullptr) {
                initTooltip(hwnd, hInst);
            }

            {
                std::lock_guard lock(stateMutex_);
                overlayHwnd_ = hwnd;
                if (hwnd == nullptr) {
                    threadRunning_ = false;
                }
            }
            readyCv_.notify_all();

            if (hwnd == nullptr) {
                return;
            }

            SetTimer(hwnd, OVERLAY_TIMER_ID, 80, nullptr);
            syncOverlayOnUiThread();

            MSG msg{};
            while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }

            unhookEvents();
            {
                std::lock_guard lock(stateMutex_);
                overlayHwnd_   = nullptr;
                threadRunning_ = false;
            }
            readyCv_.notify_all();
        }

        void hideOverlay(HWND ov) {
            if (ov != nullptr && IsWindowVisible(ov)) {
                ShowWindow(ov, SW_HIDE);
            }
            if (bannerHwnd_ != nullptr && IsWindowVisible(bannerHwnd_)) {
                ShowWindow(bannerHwnd_, SW_HIDE);
            }
            currentOwner_       = nullptr;
            currentBannerOwner_ = nullptr;
        }

        struct ParsedLoadingStep {
            std::wstring label;
            std::string  state; // done | active | pending
        };

        struct ParsedLoadingCard {
            bool                           valid      = false;
            std::wstring                   deviceName = L"Android 15";
            int                            stepIndex  = 1;
            int                            totalSteps = 5;
            int64_t                        startedAtMs= 0;
            std::wstring                   title;
            std::wstring                   detail;
            std::vector<ParsedLoadingStep> steps;
        };

        static LRESULT CALLBACK bannerWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
            auto& self = instance();
            switch (msg) {
                case WM_NCHITTEST:
                    return HTTRANSPARENT;
                case WM_MOUSEACTIVATE:
                    return MA_NOACTIVATE;
                case WM_ERASEBKGND:
                    return 1;
                case WM_PAINT: {
                    PAINTSTRUCT ps{};
                    HDC hdc = BeginPaint(hwnd, &ps);
                    if (hdc != nullptr) {
                        self.paintFullLoadingCardOnUiThread(hwnd, hdc);
                    }
                    EndPaint(hwnd, &ps);
                    return 0;
                }
                default:
                    return DefWindowProcW(hwnd, msg, wParam, lParam);
            }
        }

        ParsedLoadingCard parseLoadingPayload(const std::string& raw) const {
            ParsedLoadingCard out;
            if (raw.empty()) {
                return out;
            }
            const auto j = nlohmann::json::parse(raw, nullptr, false);
            if (!j.is_object()) {
                out.valid  = true;
                out.title  = utf8ToWide(raw.c_str());
                return out;
            }
            out.valid       = true;
            out.deviceName  = utf8ToWide(j.value("deviceName", "Android 15").c_str());
            out.stepIndex   = std::max(1, j.value("stepIndex", 1));
            out.totalSteps  = std::max(1, j.value("totalSteps", 5));
            out.startedAtMs = j.value("startedAtMs", int64_t{0});
            out.title       = utf8ToWide(j.value("title", "").c_str());
            out.detail      = utf8ToWide(j.value("detail", "").c_str());
            if (j.contains("steps") && j["steps"].is_array()) {
                for (const auto& item : j["steps"]) {
                    if (!item.is_object()) continue;
                    ParsedLoadingStep st;
                    st.label = utf8ToWide(item.value("label", "").c_str());
                    st.state = item.value("state", "pending");
                    if (!st.label.empty()) {
                        out.steps.push_back(std::move(st));
                    }
                }
            }
            return out;
        }

        void paintFullLoadingCardOnUiThread(HWND bn, HDC targetDc) {
            RECT rc{};
            if (!GetClientRect(bn, &rc) || rc.right <= 10 || rc.bottom <= 10) {
                return;
            }
            const int w = rc.right - rc.left;
            const int h = rc.bottom - rc.top;
            const double scale = lastBannerScale_ > 0.25 ? lastBannerScale_ : 1.0;
            const auto S = [scale](int px) -> int { return static_cast<int>(std::lround(px * scale)); };

            HDC memDc      = CreateCompatibleDC(targetDc);
            HBITMAP memBmp = CreateCompatibleBitmap(targetDc, w, h);
            if (!memDc || !memBmp) {
                if (memBmp) DeleteObject(memBmp);
                if (memDc) DeleteDC(memDc);
                return;
            }
            HGDIOBJ oldBmp = SelectObject(memDc, memBmp);

            HBRUSH cardBrush = CreateSolidBrush(RGB(22, 26, 33));
            HPEN   cardPen   = CreatePen(PS_SOLID, std::max(1, S(1)), RGB(66, 118, 184));
            HGDIOBJ oldBr    = SelectObject(memDc, cardBrush);
            HGDIOBJ oldPn    = SelectObject(memDc, cardPen);
            RoundRect(memDc, 0, 0, w, h, S(14), S(14));
            SelectObject(memDc, oldBr);
            SelectObject(memDc, oldPn);
            DeleteObject(cardBrush);
            DeleteObject(cardPen);

            const bool isZh = isChineseSystemLocale();
            auto makeFont = [scale, isZh](int ptH, int weight) -> HFONT {
                LOGFONTW lf{};
                lf.lfHeight  = -static_cast<LONG>(std::lround(ptH * scale));
                lf.lfWeight  = weight;
                lf.lfCharSet = DEFAULT_CHARSET;
                lf.lfQuality = CLEARTYPE_QUALITY;
                wcscpy_s(lf.lfFaceName, isZh ? L"Microsoft YaHei UI" : L"Segoe UI");
                return CreateFontIndirectW(&lf);
            };

            HFONT badgeFont  = makeFont(11, FW_SEMIBOLD);
            HFONT titleFont  = makeFont(14, FW_SEMIBOLD);
            HFONT detailFont = makeFont(11, FW_NORMAL);
            HFONT stepFont   = makeFont(11, FW_NORMAL);
            HFONT activeFont = makeFont(11, FW_SEMIBOLD);

            const auto& card = cachedCard_;
            const int64_t nowEpochMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                                           std::chrono::system_clock::now().time_since_epoch()
                                       )
                                           .count();
            const unsigned elapsedSec =
                card.startedAtMs > 0 && nowEpochMs > card.startedAtMs
                    ? static_cast<unsigned>((nowEpochMs - card.startedAtMs) / 1000LL)
                    : 0u;

            SetBkMode(memDc, TRANSPARENT);
            const int padX = S(20);
            int curY       = S(18);

            HGDIOBJ oldFont = SelectObject(memDc, badgeFont);
            SetTextColor(memDc, RGB(79, 193, 255));
            RECT topRc{padX, curY, w - padX, curY + S(18)};
            DrawTextW(memDc, card.deviceName.c_str(), -1, &topRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);

            wchar_t metaBuf[96]{};
            if (isZh) {
                swprintf_s(metaBuf, L"\x9636\x6bb5 %d/%d  \xB7  \x5df2\x7528\x65f6 %us", card.stepIndex, card.totalSteps, elapsedSec);
            } else {
                swprintf_s(metaBuf, L"Step %d/%d  \xB7  %us", card.stepIndex, card.totalSteps, elapsedSec);
            }
            SetTextColor(memDc, RGB(157, 165, 180));
            DrawTextW(memDc, metaBuf, -1, &topRc, DT_RIGHT | DT_SINGLELINE | DT_VCENTER);
            curY += S(26);

            SelectObject(memDc, titleFont);
            SetTextColor(memDc, RGB(242, 245, 250));
            RECT titleRc{padX, curY, w - padX, curY + S(24)};
            DrawTextW(memDc, card.title.c_str(), -1, &titleRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS);
            curY += S(28);

            if (!card.detail.empty()) {
                SelectObject(memDc, detailFont);
                SetTextColor(memDc, RGB(186, 194, 206));
                RECT detailRc{padX, curY, w - padX, curY + S(40)};
                DrawTextW(memDc, card.detail.c_str(), -1, &detailRc, DT_LEFT | DT_WORDBREAK);
                curY += S(46);
            }

            // 进度条
            RECT trackRc{padX, curY, w - padX, curY + S(5)};
            HBRUSH trackBr = CreateSolidBrush(RGB(42, 47, 58));
            FillRect(memDc, &trackRc, trackBr);
            DeleteObject(trackBr);

            const double ratio = std::min(0.96, std::max(0.12, (double(card.stepIndex) - 0.3) / double(std::max(1, card.totalSteps))));
            const int fillW    = static_cast<int>((trackRc.right - trackRc.left) * ratio);
            RECT fillRc{trackRc.left, trackRc.top, trackRc.left + fillW, trackRc.bottom};
            HBRUSH fillBr = CreateSolidBrush(RGB(56, 139, 253));
            FillRect(memDc, &fillRc, fillBr);
            DeleteObject(fillBr);
            curY += S(15);

            if (!card.steps.empty()) {
                HPEN divPen = CreatePen(PS_SOLID, 1, RGB(44, 49, 60));
                HGDIOBJ pPn = SelectObject(memDc, divPen);
                MoveToEx(memDc, padX, curY, nullptr);
                LineTo(memDc, w - padX, curY);
                SelectObject(memDc, pPn);
                DeleteObject(divPen);
                curY += S(10);

                for (std::size_t i = 0; i < card.steps.size(); ++i) {
                    const auto& st = card.steps[i];
                    RECT icRc{padX, curY, padX + S(18), curY + S(20)};
                    if (st.state == "done") {
                        SelectObject(memDc, stepFont);
                        SetTextColor(memDc, RGB(63, 185, 80));
                        DrawTextW(memDc, L"\x2713", -1, &icRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                        SetTextColor(memDc, RGB(180, 188, 200));
                    } else if (st.state == "active") {
                        SelectObject(memDc, activeFont);
                        SetTextColor(memDc, RGB(88, 166, 255));
                        DrawTextW(memDc, L"\x25CF", -1, &icRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                        SetTextColor(memDc, RGB(246, 249, 253));
                    } else {
                        SelectObject(memDc, stepFont);
                        SetTextColor(memDc, RGB(112, 120, 132));
                        wchar_t idxBuf[16]{};
                        swprintf_s(idxBuf, L"%zu.", i + 1);
                        DrawTextW(memDc, idxBuf, -1, &icRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                    }
                    RECT lbRc{padX + S(20), curY, w - padX, curY + S(20)};
                    DrawTextW(memDc, st.label.c_str(), -1, &lbRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS);
                    curY += S(22);
                }
            }

            SelectObject(memDc, oldFont);
            DeleteObject(badgeFont);
            DeleteObject(titleFont);
            DeleteObject(detailFont);
            DeleteObject(stepFont);
            DeleteObject(activeFont);

            BitBlt(targetDc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);
            SelectObject(memDc, oldBmp);
            DeleteObject(memBmp);
            DeleteDC(memDc);
        }

        void syncLoadingBannerOnUiThread(HWND emuHwnd, const RECT& frameRect, double scale, const std::string& rawJson) {
            HWND bn = bannerHwnd_;
            if (bn == nullptr || !IsWindow(bn)) {
                return;
            }
            if (rawJson.empty() || emuHwnd == nullptr || !IsWindow(emuHwnd)) {
                if (IsWindowVisible(bn)) {
                    ShowWindow(bn, SW_HIDE);
                }
                lastBannerRaw_.clear();
                return;
            }

            if (currentBannerOwner_ != emuHwnd) {
                SetWindowLongPtrW(bn, GWLP_HWNDPARENT, reinterpret_cast<LONG_PTR>(emuHwnd));
                currentBannerOwner_ = emuHwnd;
            }

            if (rawJson != lastBannerRaw_) {
                cachedCard_    = parseLoadingPayload(rawJson);
                lastBannerRaw_ = rawJson;
            }
            if (!cachedCard_.valid) {
                if (IsWindowVisible(bn)) {
                    ShowWindow(bn, SW_HIDE);
                }
                return;
            }

            const auto S      = [scale](int px) -> int { return static_cast<int>(std::lround(px * scale)); };
            const int  frameW = std::max<int>(240, static_cast<int>(frameRect.right - frameRect.left));
            const int  frameH = std::max<int>(280, static_cast<int>(frameRect.bottom - frameRect.top));
            const int  bw     = std::clamp<int>(frameW - S(32), S(220), S(430));
            const int  stepCount = static_cast<int>(cachedCard_.steps.size());
            const int  baseH  = S(148) + (stepCount > 0 ? S(18) + stepCount * S(22) : 0);
            const int  bh     = std::min<int>(std::max<int>(S(150), frameH - S(48)), baseH);
            const int  bx     = frameRect.left + (frameW - bw) / 2;
            const int  by     = frameRect.top + (frameH - bh) / 2;

            const bool sizeChanged = (bw != lastBannerW_ || bh != lastBannerH_ || std::fabs(scale - lastBannerScale_) > 0.01);
            lastBannerScale_       = scale;
            if (sizeChanged) {
                lastBannerW_ = bw;
                lastBannerH_ = bh;
                HRGN rgn     = CreateRoundRectRgn(0, 0, bw + 1, bh + 1, S(14), S(14));
                SetWindowRgn(bn, rgn, TRUE);
            }

            SetWindowPos(
                bn,
                nullptr,
                bx,
                by,
                bw,
                bh,
                SWP_NOZORDER | SWP_NOACTIVATE | (IsWindowVisible(bn) ? 0u : SWP_SHOWWINDOW)
            );
            if (!IsWindowVisible(bn)) {
                ShowWindow(bn, SW_SHOWNOACTIVATE);
            }

            const ULONGLONG nowTick = GetTickCount64();
            if (sizeChanged || nowTick - lastBannerPaintTick_ >= 500) {
                lastBannerPaintTick_ = nowTick;
                InvalidateRect(bn, nullptr, FALSE);
            }
        }

        void syncOverlayOnUiThread() {
            HWND  ov         = nullptr;
            HWND  emuHwnd    = nullptr;
            DWORD emuPid     = 0;
            bool  shouldShow = false;
            bool  stopping   = false;
            std::string loadingStatus;
            {
                std::lock_guard lock(stateMutex_);
                ov            = overlayHwnd_;
                emuHwnd       = targetEmuHwnd_;
                emuPid        = targetEmuPid_;
                shouldShow    = shouldShow_;
                loadingStatus = loadingRawJson_;
                if (stoppingUi_ && stopClickedTick_ > 0 && GetTickCount64() - stopClickedTick_ > 35000) {
                    stoppingUi_ = false;
                }
                stopping = stoppingUi_;
            }

            if (ov == nullptr || !IsWindow(ov)) {
                return;
            }
            if (!shouldShow || emuHwnd == nullptr || !IsWindow(emuHwnd) || !IsWindowVisible(emuHwnd) || IsIconic(emuHwnd)) {
                if (emuHwnd == nullptr || !IsWindow(emuHwnd)) {
                    std::lock_guard lock(stateMutex_);
                    stoppingUi_ = false;
                }
                unhookEvents();
                hideOverlay(ov);
                return;
            }

            const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            const int vw = std::max(800, GetSystemMetrics(SM_CXVIRTUALSCREEN));
            RECT frameRect{};
            if (!queryVisibleFrameRect(emuHwnd, frameRect) || frameRect.left >= (vx + vw + 40)) {
                hideOverlay(ov);
                return;
            }

            ensureEventHooks(emuPid);

            const double scale = queryWindowDpiScale(emuHwnd);
            const bool isZh    = isChineseSystemLocale();

            // 测量模拟器顶部标题栏精确高度（从可见窗口上边框到安卓屏幕客户区顶部的物理像素高度）
            POINT clientTopLeft{0, 0};
            const bool hasClientOrigin = ClientToScreen(emuHwnd, &clientTopLeft) != FALSE;
            const int rawTitleBarH     = hasClientOrigin ? static_cast<int>(clientTopLeft.y - frameRect.top) : 0;
            const int minCaptionH      = static_cast<int>(std::lround(18.0 * scale));
            const bool hasCaptionBar   = rawTitleBarH >= minCaptionH && rawTitleBarH <= static_cast<int>(std::lround(64.0 * scale));

            const int btnW = stopping
                               ? static_cast<int>(std::lround((isZh ? 84.0 : 92.0) * scale))
                               : static_cast<int>(std::lround(36.0 * scale));
            int btnH       = static_cast<int>(std::lround(24.0 * scale));
            int targetX    = 0;
            int targetY    = 0;

            if (hasCaptionBar) {
                // 直接悬浮嵌入在标题栏最右侧空白区（蓝色框框位置），上下右各留微小边距贴合窗口圆角边框
                const int topBorder = std::max(1, static_cast<int>(std::lround(1.0 * scale)));
                const int usableH   = std::max(minCaptionH, rawTitleBarH - topBorder);
                const int vMargin   = static_cast<int>(std::lround(3.0 * scale));
                btnH                = std::clamp(usableH - vMargin * 2, static_cast<int>(std::lround(18.0 * scale)), static_cast<int>(std::lround(28.0 * scale)));
                const int rightPad  = static_cast<int>(std::lround(5.0 * scale));
                targetX             = frameRect.right - rightPad - btnW;
                targetY             = frameRect.top + topBorder + (usableH - btnH) / 2;
            } else {
                // 无标题栏回退：悬浮在右上角内侧
                const int inset = static_cast<int>(std::lround(6.0 * scale));
                targetX         = frameRect.right - inset - btnW;
                targetY         = frameRect.top + inset;
            }

            if (currentOwner_ != emuHwnd) {
                SetWindowLongPtrW(ov, GWLP_HWNDPARENT, reinterpret_cast<LONG_PTR>(emuHwnd));
                currentOwner_ = emuHwnd;
            }

            const bool needRedraw = (btnW != currentW_
                                     || btnH != currentH_
                                     || std::fabs(scale - currentScale_) > 0.01
                                     || stopping != lastDrawnStopping_
                                     || hasCaptionBar != lastHasCaption_
                                     || !hasDrawnOnce_);
            const bool sizeChanged = (btnW != currentW_ || btnH != currentH_);
            currentW_          = btnW;
            currentH_          = btnH;
            currentScale_      = scale;
            lastHasCaption_    = hasCaptionBar;
            lastDrawnStopping_ = stopping;

            if (sizeChanged) {
                updateTooltipRect(ov, btnW, btnH);
            }

            if (needRedraw) {
                redrawLayered(ov, targetX, targetY);
            } else {
                SetWindowPos(
                    ov,
                    nullptr,
                    targetX,
                    targetY,
                    btnW,
                    btnH,
                    SWP_NOZORDER | SWP_NOACTIVATE | (IsWindowVisible(ov) ? 0u : SWP_SHOWWINDOW)
                );
            }

            if (!IsWindowVisible(ov)) {
                ShowWindow(ov, SW_SHOWNOACTIVATE);
            }
            syncLoadingBannerOnUiThread(emuHwnd, frameRect, scale, loadingStatus);
        }

        void redrawLayered(HWND ov, int explicitX = INT_MIN, int explicitY = INT_MIN) {
            if (ov == nullptr || !IsWindow(ov) || currentW_ <= 4 || currentH_ <= 4) {
                return;
            }
            const int w          = currentW_;
            const int h          = currentH_;
            const double scale   = currentScale_ > 0.25 ? currentScale_ : 1.0;
            const auto fScale    = static_cast<float>(scale);

            bool stopping = false;
            {
                std::lock_guard lock(stateMutex_);
                stopping = stoppingUi_;
            }

            BITMAPINFO bmi{};
            bmi.bmiHeader.biSize        = sizeof(BITMAPINFOHEADER);
            bmi.bmiHeader.biWidth       = w;
            bmi.bmiHeader.biHeight      = -h; // top-down
            bmi.bmiHeader.biPlanes      = 1;
            bmi.bmiHeader.biBitCount    = 32;
            bmi.bmiHeader.biCompression = BI_RGB;

            HDC screenDc = GetDC(nullptr);

            // 若处于“正在停止...”状态，先在离屏位图渲染抗锯齿状态文字
            HDC textDc        = nullptr;
            HBITMAP textBmp   = nullptr;
            HGDIOBJ oldTxtBmp = nullptr;
            HFONT hFont       = nullptr;
            HGDIOBJ oldFn     = nullptr;
            void* textBitsRaw = nullptr;

            if (stopping) {
                const bool isZh      = isChineseSystemLocale();
                const wchar_t* label = isZh ? L"正在停止..." : L"Stopping...";
                textDc               = CreateCompatibleDC(screenDc);
                textBmp              = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &textBitsRaw, nullptr, 0);
                if (textBmp != nullptr && textBitsRaw != nullptr) {
                    oldTxtBmp = SelectObject(textDc, textBmp);
                    std::memset(textBitsRaw, 0, static_cast<std::size_t>(w) * static_cast<std::size_t>(h) * 4);

                    LOGFONTW lf{};
                    lf.lfHeight  = -static_cast<LONG>(std::lround(11.5 * scale));
                    lf.lfWeight  = FW_SEMIBOLD;
                    lf.lfCharSet = DEFAULT_CHARSET;
                    lf.lfQuality = ANTIALIASED_QUALITY;
                    wcscpy_s(lf.lfFaceName, isZh ? L"Microsoft YaHei UI" : L"Segoe UI");
                    hFont = CreateFontIndirectW(&lf);
                    oldFn = SelectObject(textDc, hFont);

                    SetBkMode(textDc, TRANSPARENT);
                    SetTextColor(textDc, RGB(255, 255, 255));
                    RECT textRc{0, 0, w, h};
                    DrawTextW(textDc, label, -1, &textRc, DT_SINGLELINE | DT_VCENTER | DT_CENTER | DT_NOPREFIX);
                    GdiFlush();
                }
            }

            HDC layerDc        = CreateCompatibleDC(screenDc);
            void* layerBitsRaw = nullptr;
            HBITMAP layerBmp   = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &layerBitsRaw, nullptr, 0);
            if (layerBmp == nullptr || layerBitsRaw == nullptr) {
                if (textDc) {
                    if (hFont) { SelectObject(textDc, oldFn); DeleteObject(hFont); }
                    if (textBmp) { SelectObject(textDc, oldTxtBmp); DeleteObject(textBmp); }
                    DeleteDC(textDc);
                }
                if (layerBmp) DeleteObject(layerBmp);
                DeleteDC(layerDc);
                ReleaseDC(nullptr, screenDc);
                return;
            }
            HGDIOBJ oldLayerBmp = SelectObject(layerDc, layerBmp);

            auto* dstPixels  = static_cast<uint32_t*>(layerBitsRaw);
            const auto* tPix = static_cast<const uint32_t*>(textBitsRaw);

            // 背景与关机图标配色：
            // - 标题栏内常态：近全透明热区（alpha=0.012 确保整块矩形均可响应鼠标悬停与点击）+ 柔和亮白关机图标 ⏻，与原生黑色标题栏浑然一体
            // - 悬停态：Win11 标志性关闭红 (#c42b1c) + 纯白关机图标 ⏻
            // - 按下态：深红 (#a62215) + 纯白关机图标 ⏻
            uint8_t bgR = 255, bgG = 255, bgB = 255;
            float   bgA = lastHasCaption_ ? 0.012f : 0.78f;
            if (!lastHasCaption_) {
                bgR = 30; bgG = 32; bgB = 38;
            }
            uint8_t icR = 216, icG = 220, icB = 228;

            if (stopping) {
                bgR = 45; bgG = 47; bgB = 54; bgA = 0.92f;
            } else if (pressed_) {
                bgR = 166; bgG = 34; bgB = 21; bgA = 0.98f;
                icR = 255; icG = 255; icB = 255;
            } else if (hovered_) {
                bgR = 196; bgG = 43; bgB = 28; bgA = 0.98f;
                icR = 255; icG = 255; icB = 255;
            }

            const float cornerR    = static_cast<float>(4.5 * scale);
            const float cx         = static_cast<float>(w) * 0.5f;
            const float cy         = static_cast<float>(h) * 0.5f + 0.3f * fScale;
            const float iconRadius = std::min(static_cast<float>(h) * 0.27f, 6.1f * fScale);
            const float halfStroke = std::max(0.72f, 0.82f * fScale);

            for (int y = 0; y < h; ++y) {
                for (int x = 0; x < w; ++x) {
                    const float px = static_cast<float>(x) + 0.5f;
                    const float py = static_cast<float>(y) + 0.5f;

                    uint32_t out = 0;
                    const float boxDist = signedDistRoundedBox(
                        px, py, 0.5f, 0.5f, static_cast<float>(w) - 0.5f, static_cast<float>(h) - 0.5f, cornerR
                    );
                    const float boxCov = std::clamp(0.5f - boxDist, 0.0f, 1.0f);
                    if (boxCov > 0.001f) {
                        blendPremultiplied(out, bgR, bgG, bgB, boxCov * bgA);

                        if (!stopping) {
                            const float pDist = signedDistPowerIcon(px, py, cx, cy, iconRadius, halfStroke, fScale);
                            const float pCov  = std::clamp(0.5f - pDist, 0.0f, 1.0f);
                            if (pCov > 0.001f) {
                                blendPremultiplied(out, icR, icG, icB, pCov);
                            }
                        } else if (tPix != nullptr) {
                            const uint32_t tp = tPix[y * w + x];
                            const uint8_t lum = static_cast<uint8_t>(
                                std::max({(tp >> 16) & 0xFFu, (tp >> 8) & 0xFFu, tp & 0xFFu})
                            );
                            if (lum > 0) {
                                const float tAlpha = std::pow(static_cast<float>(lum) / 255.0f, 0.85f);
                                blendPremultiplied(out, 236, 194, 98, tAlpha);
                            }
                        }
                    }

                    dstPixels[y * w + x] = out;
                }
            }

            RECT curOvRc{};
            GetWindowRect(ov, &curOvRc);
            POINT dstPt{
                explicitX != INT_MIN ? explicitX : curOvRc.left,
                explicitY != INT_MIN ? explicitY : curOvRc.top
            };
            SIZE wndSize{w, h};
            POINT srcPt{0, 0};
            BLENDFUNCTION bf{};
            bf.BlendOp             = AC_SRC_OVER;
            bf.BlendFlags          = 0;
            bf.SourceConstantAlpha = 255;
            bf.AlphaFormat         = AC_SRC_ALPHA;

            UpdateLayeredWindow(ov, screenDc, &dstPt, &wndSize, layerDc, &srcPt, 0, &bf, ULW_ALPHA);
            hasDrawnOnce_ = true;

            SelectObject(layerDc, oldLayerBmp);
            DeleteObject(layerBmp);
            DeleteDC(layerDc);

            if (textDc) {
                if (hFont) { SelectObject(textDc, oldFn); DeleteObject(hFont); }
                if (textBmp) { SelectObject(textDc, oldTxtBmp); DeleteObject(textBmp); }
                DeleteDC(textDc);
            }

            ReleaseDC(nullptr, screenDc);
        }

        std::mutex              stateMutex_;
        std::mutex              threadLifecycleMutex_;
        std::condition_variable readyCv_;
        std::thread             worker_;
        bool                    threadRunning_   = false;
        bool                    shuttingDown_    = false;
        HWND                    overlayHwnd_     = nullptr;
        HWND                    tooltipHwnd_     = nullptr;
        HWND                    targetEmuHwnd_   = nullptr;
        DWORD                   targetEmuPid_    = 0;
        bool                    shouldShow_      = false;
        bool                    stoppingUi_      = false;
        DWORD                   lastStoppingPid_ = 0;
        ULONGLONG               stopClickedTick_ = 0;
        std::string             loadingRawJson_;
        std::atomic<bool>       stopRequested_{false};

        // 以下字段仅由 UI 线程读写
        HWND              bannerHwnd_          = nullptr;
        HWND              currentOwner_        = nullptr;
        HWND              currentBannerOwner_  = nullptr;
        std::string       lastBannerRaw_;
        ParsedLoadingCard cachedCard_;
        double            lastBannerScale_     = 1.0;
        ULONGLONG         lastBannerPaintTick_ = 0;
        int               lastBannerW_         = 0;
        int               lastBannerH_         = 0;
        int           currentW_          = 0;
        int           currentH_          = 0;
        double        currentScale_      = 1.0;
        bool          hasDrawnOnce_      = false;
        bool          lastHasCaption_    = true;
        bool          lastDrawnStopping_ = false;
        bool          hovered_           = false;
        bool          pressed_           = false;
        bool          trackingLeave_     = false;
        HWINEVENTHOOK locHook_           = nullptr;
        HWINEVENTHOOK sysHook_           = nullptr;
        DWORD         hookedPid_         = 0;
    };

    class EmulatorWindowController {
    public:
        static EmulatorWindowController& instance() {
            static EmulatorWindowController inst;
            return inst;
        }

        std::string manageWindowsJson(const char* runtimeRootUtf8, bool hideMainWindow, bool focusWhenShown) {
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
                    if (!currentlyOffscreen || !IsWindowVisible(emuHwnd)
                        || (GetWindowLongPtrW(emuHwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) {
                        SetWindowPos(
                            emuHwnd,
                            HWND_NOTOPMOST,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
                        );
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
                    if (currentlyOffscreen || !IsWindowVisible(emuHwnd)) {
                        RECT workArea{0, 0, 1920, 1040};
                        HWND fgHwnd = GetForegroundWindow();
                        HMONITOR hMon = MonitorFromWindow(fgHwnd != nullptr ? fgHwnd : emuHwnd, MONITOR_DEFAULTTONEAREST);
                        MONITORINFO mi{};
                        mi.cbSize = sizeof(mi);
                        if (hMon != nullptr && GetMonitorInfoW(hMon, &mi)) {
                            workArea = mi.rcWork;
                        } else {
                            SystemParametersInfoW(SPI_GETWORKAREA, 0, &workArea, 0);
                        }
                        const int targetW = savedWidth_ > 240 ? savedWidth_ : curW;
                        const int targetH = savedHeight_ > 240 ? savedHeight_ : curH;
                        const int workW   = static_cast<int>(workArea.right - workArea.left);
                        const int workH   = static_cast<int>(workArea.bottom - workArea.top);
                        const int centerX = static_cast<int>(workArea.left) + std::max<int>(0, (workW - targetW) / 2);
                        const int centerY = static_cast<int>(workArea.top) + std::max<int>(0, (workH - targetH) / 2);
                        const RECT targetRect{centerX, centerY, centerX + targetW, centerY + targetH};
                        raiseWindowAboveForeground(emuHwnd, ctx.bestEmuPid, &targetRect, true);
                    } else if (focusWhenShown) {
                        raiseWindowAboveForeground(emuHwnd, ctx.bestEmuPid, nullptr, true);
                    } else if (!IsIconic(emuHwnd) && (GetWindowLongPtrW(emuHwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) == 0) {
                        raiseWindowAboveForeground(emuHwnd, ctx.bestEmuPid, nullptr, false);
                    }
                    parkedNow = false;
                }
            }

            // 同步更新或隐藏模拟器标题栏右侧的悬浮关机图标按钮
            EmulatorStopOverlay::instance().updateTarget(
                ctx.bestEmuHwnd,
                ctx.bestEmuPid,
                !hideMainWindow && ctx.bestEmuHwnd != nullptr && !parkedNow
            );
            const bool stopRequested = EmulatorStopOverlay::instance().consumeStopRequested();

            if (taskbar != nullptr) {
                taskbar->Release();
            }
            if (SUCCEEDED(coHr)) {
                CoUninitialize();
            }

            std::string json;
            json.reserve(192);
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
            json.append(",\"stopRequested\":");
            json.append(stopRequested ? "true" : "false");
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
            hide_main_window > 0,
            hide_main_window < 0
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

extern "C" void mcdk_api_emu_set_loading_status(const char* status_utf8) noexcept {
    try {
#ifdef _WIN32
        EmulatorStopOverlay::instance().setLoadingStatus(status_utf8);
#else
        (void)status_utf8;
#endif
    } catch (...) {
    }
}

extern "C" void mcdk_api_emu_shutdown(void) noexcept {
    try {
#ifdef _WIN32
        EmulatorStopOverlay::instance().shutdown();
#endif
    } catch (...) {
    }
}
