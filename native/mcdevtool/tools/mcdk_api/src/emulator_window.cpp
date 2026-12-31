#include "mcdk_api.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwctype>
#include <deque>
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
#include <imm.h>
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

    bool shouldResolveProcessImagePath(const wchar_t* exeFile) {
        if (!exeFile || *exeFile == L'\0') {
            return false;
        }
        return _wcsnicmp(exeFile, L"qemu-system", 11) == 0
            || _wcsnicmp(exeFile, L"emulator", 8) == 0
            || _wcsnicmp(exeFile, L"netsimd", 7) == 0
            || _wcsnicmp(exeFile, L"adb", 3) == 0
            || _wcsicmp(exeFile, L"conhost.exe") == 0
            || _wcsicmp(exeFile, L"cmd.exe") == 0
            || _wcsicmp(exeFile, L"windowsterminal.exe") == 0
            || _wcsicmp(exeFile, L"openconsole.exe") == 0
            || _wcsicmp(exeFile, L"powershell.exe") == 0
            || _wcsicmp(exeFile, L"pwsh.exe") == 0;
    }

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
                // 仅对模拟器及关联终端进程打开内核句柄查询完整映像路径，跳过其余 95%+ 无关系统/应用进程
                if (shouldResolveProcessImagePath(pe.szExeFile)) {
                    if (HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID)) {
                        wchar_t buf[2048]{};
                        DWORD len = static_cast<DWORD>(std::size(buf));
                        if (QueryFullProcessImageNameW(hProc, 0, buf, &len) && len > 0) {
                            rec.pathLower = toLowerPath(std::wstring(buf, len));
                        }
                        CloseHandle(hProc);
                    }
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
        DWORD_PTR copied = 0;
        const LRESULT ok = SendMessageTimeoutW(
            hwnd,
            WM_GETTEXT,
            static_cast<WPARAM>(std::size(buf)),
            reinterpret_cast<LPARAM>(buf),
            SMTO_ABORTIFHUNG | SMTO_NORMAL,
            25,
            &copied
        );
        if (ok == 0 || copied == 0) {
            return {};
        }
        buf[std::size(buf) - 1] = L'\0';
        return std::wstring(buf, wcsnlen(buf, std::size(buf) - 1));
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

    float distPointToSegment(float px, float py, float ax, float ay, float bx, float by) {
        const float vx = bx - ax;
        const float vy = by - ay;
        const float wx = px - ax;
        const float wy = py - ay;
        const float lenSq = vx * vx + vy * vy;
        const float t = lenSq > 1e-6f ? std::clamp((wx * vx + wy * vy) / lenSq, 0.0f, 1.0f) : 0.0f;
        return std::hypot(px - (ax + t * vx), py - (ay + t * vy));
    }

    /**
     * 计算隐藏窗口图标（Eye-Off：对称上下眼睑圆弧 + 中心瞳孔圆环 + 带平行镂空切缝的斜杠）的有向距离场（SDF）。
     */
    float signedDistHideEyeIcon(float px, float py, float cx, float cy, float halfStroke, float scale) {
        const float dx = px - cx;
        const float dy = py - cy;

        const float rx    = 6.3f * scale;
        const float ry    = 3.65f * scale;
        const float arcR  = (rx * rx + ry * ry) / (2.0f * ry);
        const float cyOff = arcR - ry;
        const float maxAng = std::atan2(rx, cyOff);

        auto lidCenterDist = [&](float localDy) -> float {
            const float relY = localDy - cyOff;
            const float ang  = std::atan2(std::fabs(dx), -relY);
            if (ang <= maxAng) {
                return std::fabs(std::hypot(dx, relY) - arcR);
            }
            return std::hypot(std::fabs(dx) - rx, localDy);
        };

        const float distLids  = std::min(lidCenterDist(dy), lidCenterDist(-dy)) - halfStroke;
        const float distPupil = std::fabs(std::hypot(dx, dy) - 1.85f * scale) - halfStroke * 0.9f;

        const float sx          = 5.15f * scale;
        const float sy          = 4.45f * scale;
        const float slashCenter = distPointToSegment(dx, dy, -sx, -sy, sx, sy);
        const float distSlash   = slashCenter - halfStroke;
        const float knockoutGap = halfStroke + 1.2f * scale;

        const float distEyeCut = std::max(std::min(distLids, distPupil), -(slashCenter - knockoutGap));
        return std::min(distEyeCut, distSlash);
    }

    /**
     * 计算重进存档刷新图标（顺时针开口圆弧 + 右上角双翼箭头，Round Cap）的有向距离场（SDF）。
     */
    float signedDistReloadIcon(float px, float py, float cx, float cy, float radius, float halfStroke, float scale) {
        const float dx = px - cx;
        const float dy = py - cy;

        // 开口位于右上象限（中心角约 +42°，半开口角约 38°）
        constexpr float kGapCenter = 0.73f;
        constexpr float kGapHalf   = 0.66f;
        const float ang            = std::atan2(dx, -dy); // 0 为正上方，顺时针为正
        float diff                 = ang - kGapCenter;
        while (diff > 3.14159265f) diff -= 6.2831853f;
        while (diff < -3.14159265f) diff += 6.2831853f;

        float distArcCenter = 0.0f;
        if (std::fabs(diff) >= kGapHalf) {
            distArcCenter = std::fabs(std::hypot(dx, dy) - radius);
        } else {
            const float a1 = kGapCenter - kGapHalf;
            const float a2 = kGapCenter + kGapHalf;
            const float d1 = std::hypot(dx - radius * std::sin(a1), dy + radius * std::cos(a1));
            const float d2 = std::hypot(dx - radius * std::sin(a2), dy + radius * std::cos(a2));
            distArcCenter  = std::min(d1, d2);
        }
        const float distArc = distArcCenter - halfStroke;

        // 在开口上沿端点（顺时针圆弧抵达处 a1）绘制顺时针切向双翼箭头
        const float tipAng = kGapCenter - kGapHalf + 0.12f;
        const float tipX   = radius * std::sin(tipAng);
        const float tipY   = -radius * std::cos(tipAng);
        const float tanX   = std::cos(tipAng);
        const float tanY   = std::sin(tipAng);
        const float nrmX   = -tanY;
        const float nrmY   = tanX;
        const float wingL  = 3.05f * scale;
        const float wingW  = 2.25f * scale;

        const float w1x = tipX - tanX * wingL + nrmX * wingW;
        const float w1y = tipY - tanY * wingL + nrmY * wingW;
        const float w2x = tipX - tanX * wingL - nrmX * wingW;
        const float w2y = tipY - tanY * wingL - nrmY * wingW;

        const float distWing1 = distPointToSegment(dx, dy, tipX, tipY, w1x, w1y) - halfStroke;
        const float distWing2 = distPointToSegment(dx, dy, tipX, tipY, w2x, w2y) - halfStroke;
        return std::min({distArc, distWing1, distWing2});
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
     * 悬浮嵌入在安卓模拟器窗口标题栏右侧空白区（右上角）的原生快捷按钮组（左侧「隐藏窗口」+ 右侧「停止模拟器」⏻）：
     * - 通过 DWMWA_EXTENDED_FRAME_BOUNDS 与 ClientToScreen 精确对齐模拟器顶部深色标题栏右侧空白区域；
     * - 常态背景全透明融入原生标题栏，仅展示抗锯齿隐藏窗口与关机图标，悬停分别亮起柔和灰底/警示红底与系统 Tooltip；
     * - 点击左侧按钮立即通知宿主隐藏模拟器桌面窗口（运行游戏期间自动嵌入 VS Code 视口标签页）；
     * - 点击右侧按钮在标题栏右侧原位显示“正在停止...”并通知宿主优雅保存快速快照与关机。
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

        bool consumeHideRequested() {
            return hideRequested_.exchange(false);
        }

        bool consumeReloadWorldRequested() {
            return reloadWorldRequested_.exchange(false);
        }

        void setGameInWorld(bool inWorld) {
            HWND notifyHwnd = nullptr;
            {
                std::lock_guard lock(stateMutex_);
                if (gameInWorld_ == inWorld) {
                    return;
                }
                gameInWorld_ = inWorld;
                notifyHwnd   = overlayHwnd_;
            }
            if (notifyHwnd != nullptr && IsWindow(notifyHwnd)) {
                PostMessageW(notifyHwnd, WM_EMU_OVERLAY_SYNC, 0, 0);
            }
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
        enum class OverlayButton : int {
            None        = 0,
            Hide        = 1,
            Stop        = 2,
            ReloadWorld = 3,
        };

        EmulatorStopOverlay() = default;

        OverlayButton hitTestButton(int x, int y) const {
            if (x < 0 || y < 0 || x >= currentW_ || y >= currentH_ || currentSingleBtnW_ <= 0) {
                return OverlayButton::None;
            }
            if (x < currentSingleBtnW_) {
                return OverlayButton::Hide;
            }
            const int stopWidth = currentStopBtnW_ > 0 ? currentStopBtnW_ : currentSingleBtnW_;
            const int stopLeft  = std::max(currentSingleBtnW_, currentW_ - stopWidth);
            if (x >= stopLeft) {
                return OverlayButton::Stop;
            }
            if (lastDrawnInWorld_ && currentBtnGap_ >= 0) {
                const int reloadLeft  = currentSingleBtnW_ + currentBtnGap_;
                const int reloadRight = reloadLeft + currentSingleBtnW_;
                if (x >= reloadLeft && x < reloadRight) {
                    return OverlayButton::ReloadWorld;
                }
            }
            return OverlayButton::None;
        }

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
                case WM_SETCURSOR: {
                    const bool interactive = !self.stoppingUi_
                        && (self.hoveredBtn_ != OverlayButton::None || self.pressedBtn_ != OverlayButton::None);
                    SetCursor(LoadCursorA(nullptr, interactive ? IDC_HAND : IDC_ARROW));
                    return TRUE;
                }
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
                    const int mx = static_cast<short>(LOWORD(lParam));
                    const int my = static_cast<short>(HIWORD(lParam));
                    const OverlayButton nextHover = self.stoppingUi_ ? OverlayButton::None : self.hitTestButton(mx, my);
                    if (nextHover != self.hoveredBtn_) {
                        self.hoveredBtn_ = nextHover;
                        self.redrawLayered(hwnd);
                    }
                    return 0;
                }
                case WM_MOUSELEAVE: {
                    self.trackingLeave_ = false;
                    if (self.hoveredBtn_ != OverlayButton::None || self.pressedBtn_ != OverlayButton::None) {
                        self.hoveredBtn_ = OverlayButton::None;
                        self.pressedBtn_ = OverlayButton::None;
                        self.redrawLayered(hwnd);
                    }
                    return 0;
                }
                case WM_LBUTTONDOWN: {
                    if (!self.stoppingUi_) {
                        const int mx = static_cast<short>(LOWORD(lParam));
                        const int my = static_cast<short>(HIWORD(lParam));
                        const OverlayButton hit = self.hitTestButton(mx, my);
                        if (hit != OverlayButton::None) {
                            self.hoveredBtn_ = hit;
                            self.pressedBtn_ = hit;
                            SetCapture(hwnd);
                            self.redrawLayered(hwnd);
                        }
                    }
                    return 0;
                }
                case WM_LBUTTONUP: {
                    const OverlayButton wasPressed = self.pressedBtn_;
                    self.pressedBtn_ = OverlayButton::None;
                    if (GetCapture() == hwnd) {
                        ReleaseCapture();
                    }
                    const int mx = static_cast<short>(LOWORD(lParam));
                    const int my = static_cast<short>(HIWORD(lParam));
                    const OverlayButton releaseHit = self.stoppingUi_ ? OverlayButton::None : self.hitTestButton(mx, my);
                    self.hoveredBtn_ = releaseHit;
                    if (wasPressed != OverlayButton::None && !self.stoppingUi_ && releaseHit == wasPressed) {
                        if (wasPressed == OverlayButton::Stop) {
                            bool doStopNow = false;
                            {
                                std::lock_guard lock(self.stateMutex_);
                                if (!self.confirmingStopUi_) {
                                    self.confirmingStopUi_ = true;
                                    self.confirmStopTick_  = GetTickCount64();
                                } else {
                                    self.confirmingStopUi_ = false;
                                    self.stoppingUi_       = true;
                                    self.lastStoppingPid_  = self.targetEmuPid_;
                                    self.stopClickedTick_  = GetTickCount64();
                                    doStopNow              = true;
                                }
                            }
                            if (doStopNow) {
                                self.hoveredBtn_ = OverlayButton::None;
                                self.stopRequested_.store(true);
                            }
                            self.syncOverlayOnUiThread();
                            return 0;
                        }
                        if (wasPressed == OverlayButton::Hide) {
                            self.hoveredBtn_ = OverlayButton::None;
                            {
                                std::lock_guard lock(self.stateMutex_);
                                self.confirmingStopUi_ = false;
                                self.shouldShow_       = false;
                            }
                            self.hideRequested_.store(true);
                            self.hideOverlay(hwnd);
                            return 0;
                        }
                        if (wasPressed == OverlayButton::ReloadWorld) {
                            {
                                std::lock_guard lock(self.stateMutex_);
                                self.confirmingStopUi_ = false;
                            }
                            self.reloadWorldRequested_.store(true);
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

            const bool isZh = isChineseSystemLocale();
            const wchar_t* stopTipText   = isZh ? L"停止模拟器" : L"Stop Emulator";
            const wchar_t* hideTipText   = isZh ? L"隐藏窗口" : L"Hide Window";
            const wchar_t* reloadTipText = isZh ? L"重进存档" : L"Reload World";

            RECT clientRc{};
            GetClientRect(ownerHwnd, &clientRc);
            const int midX = (clientRc.right - clientRc.left) / 2;

            TTTOOLINFOW tiHide{};
            tiHide.cbSize   = sizeof(tiHide);
            tiHide.uFlags   = TTF_SUBCLASS;
            tiHide.hwnd     = ownerHwnd;
            tiHide.hinst    = hInst;
            tiHide.uId      = 2;
            tiHide.lpszText = const_cast<LPWSTR>(hideTipText);
            tiHide.rect     = RECT{0, 0, midX, clientRc.bottom};
            SendMessageW(tt, TTM_ADDTOOLW, 0, reinterpret_cast<LPARAM>(&tiHide));

            TTTOOLINFOW tiReload{};
            tiReload.cbSize   = sizeof(tiReload);
            tiReload.uFlags   = TTF_SUBCLASS;
            tiReload.hwnd     = ownerHwnd;
            tiReload.hinst    = hInst;
            tiReload.uId      = 3;
            tiReload.lpszText = const_cast<LPWSTR>(reloadTipText);
            tiReload.rect     = RECT{0, 0, 0, 0};
            SendMessageW(tt, TTM_ADDTOOLW, 0, reinterpret_cast<LPARAM>(&tiReload));

            TTTOOLINFOW tiStop{};
            tiStop.cbSize   = sizeof(tiStop);
            tiStop.uFlags   = TTF_SUBCLASS;
            tiStop.hwnd     = ownerHwnd;
            tiStop.hinst    = hInst;
            tiStop.uId      = 1;
            tiStop.lpszText = const_cast<LPWSTR>(stopTipText);
            tiStop.rect     = RECT{midX, 0, clientRc.right, clientRc.bottom};
            SendMessageW(tt, TTM_ADDTOOLW, 0, reinterpret_cast<LPARAM>(&tiStop));

            SendMessageW(tt, TTM_SETDELAYTIME, TTDT_INITIAL, 300);
            tooltipHwnd_ = tt;
        }

        void updateTooltipRect(HWND ownerHwnd, int w, int h, int singleBtnW, int stopBtnW, int btnGap, bool stopping, bool confirmingStop, bool inWorld) {
            if (tooltipHwnd_ == nullptr || !IsWindow(tooltipHwnd_)) {
                return;
            }
            const bool isZh = isChineseSystemLocale();
            const wchar_t* hideText = inWorld
                                        ? (isZh ? L"内嵌回标签页" : L"Dock to Tab")
                                        : (isZh ? L"隐藏窗口" : L"Hide Window");
            TTTOOLINFOW tiHideText{};
            tiHideText.cbSize   = sizeof(tiHideText);
            tiHideText.hwnd     = ownerHwnd;
            tiHideText.uId      = 2;
            tiHideText.lpszText = const_cast<LPWSTR>(hideText);
            SendMessageW(tooltipHwnd_, TTM_UPDATETIPTEXTW, 0, reinterpret_cast<LPARAM>(&tiHideText));

            const wchar_t* stopText = confirmingStop
                                        ? (isZh ? L"再次点击确认停止模拟器" : L"Click again to confirm stopping emulator")
                                        : (isZh ? L"停止模拟器" : L"Stop Emulator");
            TTTOOLINFOW tiStopText{};
            tiStopText.cbSize   = sizeof(tiStopText);
            tiStopText.hwnd     = ownerHwnd;
            tiStopText.uId      = 1;
            tiStopText.lpszText = const_cast<LPWSTR>(stopText);
            SendMessageW(tooltipHwnd_, TTM_UPDATETIPTEXTW, 0, reinterpret_cast<LPARAM>(&tiStopText));

            TTTOOLINFOW tiHide{};
            tiHide.cbSize = sizeof(tiHide);
            tiHide.hwnd   = ownerHwnd;
            tiHide.uId    = 2;
            tiHide.rect   = stopping ? RECT{0, 0, 0, 0} : RECT{0, 0, singleBtnW, h};
            SendMessageW(tooltipHwnd_, TTM_NEWTOOLRECTW, 0, reinterpret_cast<LPARAM>(&tiHide));

            const int reloadLeft = singleBtnW + btnGap;
            TTTOOLINFOW tiReload{};
            tiReload.cbSize = sizeof(tiReload);
            tiReload.hwnd   = ownerHwnd;
            tiReload.uId    = 3;
            tiReload.rect   = (stopping || !inWorld)
                                ? RECT{0, 0, 0, 0}
                                : RECT{reloadLeft, 0, reloadLeft + singleBtnW, h};
            SendMessageW(tooltipHwnd_, TTM_NEWTOOLRECTW, 0, reinterpret_cast<LPARAM>(&tiReload));

            const int stopLeft = std::max(singleBtnW, w - stopBtnW);
            TTTOOLINFOW tiStop{};
            tiStop.cbSize = sizeof(tiStop);
            tiStop.hwnd   = ownerHwnd;
            tiStop.uId    = 1;
            tiStop.rect   = stopping ? RECT{0, 0, 0, 0} : RECT{stopLeft, 0, w, h};
            SendMessageW(tooltipHwnd_, TTM_NEWTOOLRECTW, 0, reinterpret_cast<LPARAM>(&tiStop));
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
            HWND  ov             = nullptr;
            HWND  emuHwnd        = nullptr;
            DWORD emuPid         = 0;
            bool  shouldShow     = false;
            bool  stopping       = false;
            bool  confirmingStop = false;
            bool  inWorld        = false;
            std::string loadingStatus;
            {
                std::lock_guard lock(stateMutex_);
                ov            = overlayHwnd_;
                emuHwnd       = targetEmuHwnd_;
                emuPid        = targetEmuPid_;
                shouldShow    = shouldShow_;
                inWorld       = gameInWorld_;
                loadingStatus = loadingRawJson_;
                const ULONGLONG nowTick = GetTickCount64();
                if (stoppingUi_ && stopClickedTick_ > 0 && nowTick - stopClickedTick_ > 35000) {
                    stoppingUi_ = false;
                }
                if (confirmingStopUi_ && confirmStopTick_ > 0 && nowTick - confirmStopTick_ > 3500) {
                    confirmingStopUi_ = false;
                }
                stopping       = stoppingUi_;
                confirmingStop = !stopping && confirmingStopUi_;
            }

            if (ov == nullptr || !IsWindow(ov)) {
                return;
            }
            if (!shouldShow || emuHwnd == nullptr || !IsWindow(emuHwnd) || !IsWindowVisible(emuHwnd) || IsIconic(emuHwnd)) {
                {
                    std::lock_guard lock(stateMutex_);
                    confirmingStopUi_ = false;
                    if (emuHwnd == nullptr || !IsWindow(emuHwnd)) {
                        stoppingUi_ = false;
                    }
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

            const int singleBtnW = static_cast<int>(std::lround(36.0 * scale));
            const int stopBtnW   = confirmingStop
                                     ? static_cast<int>(std::lround((isZh ? 68.0 : 66.0) * scale))
                                     : singleBtnW;
            const int btnGap     = static_cast<int>(std::lround(4.0 * scale));
            const int leftBtns   = inWorld ? 2 : 1;
            const int btnW       = stopping
                                     ? static_cast<int>(std::lround((isZh ? 84.0 : 92.0) * scale))
                                     : (singleBtnW * leftBtns + stopBtnW + btnGap * leftBtns);
            int btnH       = static_cast<int>(std::lround(24.0 * scale));
            int targetX    = 0;
            int targetY    = 0;

            if (hasCaptionBar) {
                // 直接悬浮嵌入在标题栏最右侧空白区（左侧为隐藏窗口按钮，右侧为停止模拟器按钮），上下右各留微小边距贴合窗口圆角边框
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

            const bool stoppingChanged = (stopping != lastDrawnStopping_);
            const bool confirmChanged  = (confirmingStop != lastDrawnConfirmingStop_);
            const bool inWorldChanged  = (inWorld != lastDrawnInWorld_);
            const bool needRedraw = (btnW != currentW_
                                     || btnH != currentH_
                                     || singleBtnW != currentSingleBtnW_
                                     || stopBtnW != currentStopBtnW_
                                     || btnGap != currentBtnGap_
                                     || std::fabs(scale - currentScale_) > 0.01
                                     || stoppingChanged
                                     || confirmChanged
                                     || inWorldChanged
                                     || hasCaptionBar != lastHasCaption_
                                     || !hasDrawnOnce_);
            const bool sizeChanged = (btnW != currentW_ || btnH != currentH_ || singleBtnW != currentSingleBtnW_ || stopBtnW != currentStopBtnW_ || btnGap != currentBtnGap_);
            currentW_                = btnW;
            currentH_                = btnH;
            currentSingleBtnW_       = singleBtnW;
            currentStopBtnW_         = stopBtnW;
            currentBtnGap_           = btnGap;
            currentScale_            = scale;
            lastHasCaption_          = hasCaptionBar;
            lastDrawnStopping_       = stopping;
            lastDrawnConfirmingStop_ = confirmingStop;
            lastDrawnInWorld_        = inWorld;

            if (sizeChanged || stoppingChanged || confirmChanged || inWorldChanged) {
                updateTooltipRect(ov, btnW, btnH, singleBtnW, stopBtnW, btnGap, stopping, confirmingStop, inWorld);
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

            bool stopping       = false;
            bool confirmingStop = false;
            {
                std::lock_guard lock(stateMutex_);
                stopping       = stoppingUi_;
                confirmingStop = !stopping && confirmingStopUi_;
            }

            BITMAPINFO bmi{};
            bmi.bmiHeader.biSize        = sizeof(BITMAPINFOHEADER);
            bmi.bmiHeader.biWidth       = w;
            bmi.bmiHeader.biHeight      = -h; // top-down
            bmi.bmiHeader.biPlanes      = 1;
            bmi.bmiHeader.biBitCount    = 32;
            bmi.bmiHeader.biCompression = BI_RGB;

            HDC screenDc = GetDC(nullptr);

            // 若处于“正在停止...”或“确认执行”状态，先在离屏位图渲染抗锯齿状态文字
            HDC textDc        = nullptr;
            HBITMAP textBmp   = nullptr;
            HGDIOBJ oldTxtBmp = nullptr;
            HFONT hFont       = nullptr;
            HGDIOBJ oldFn     = nullptr;
            void* textBitsRaw = nullptr;

            const int stopBtnWPx = currentStopBtnW_ > 0 ? currentStopBtnW_ : currentSingleBtnW_;
            const int stopLeftPx = std::max(currentSingleBtnW_, w - stopBtnWPx);

            if (stopping || confirmingStop) {
                const bool isZh      = isChineseSystemLocale();
                const wchar_t* label = stopping
                                         ? (isZh ? L"正在停止..." : L"Stopping...")
                                         : (isZh ? L"确认执行" : L"Confirm");
                textDc               = CreateCompatibleDC(screenDc);
                textBmp              = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &textBitsRaw, nullptr, 0);
                if (textBmp != nullptr && textBitsRaw != nullptr) {
                    oldTxtBmp = SelectObject(textDc, textBmp);
                    std::memset(textBitsRaw, 0, static_cast<std::size_t>(w) * static_cast<std::size_t>(h) * 4);

                    LOGFONTW lf{};
                    lf.lfHeight  = -static_cast<LONG>(std::lround((stopping ? 11.5 : 11.0) * scale));
                    lf.lfWeight  = FW_SEMIBOLD;
                    lf.lfCharSet = DEFAULT_CHARSET;
                    lf.lfQuality = ANTIALIASED_QUALITY;
                    wcscpy_s(lf.lfFaceName, isZh ? L"Microsoft YaHei UI" : L"Segoe UI");
                    hFont = CreateFontIndirectW(&lf);
                    oldFn = SelectObject(textDc, hFont);

                    SetBkMode(textDc, TRANSPARENT);
                    SetTextColor(textDc, RGB(255, 255, 255));
                    RECT textRc = stopping ? RECT{0, 0, w, h} : RECT{stopLeftPx, 0, w, h};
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

            // 双按钮与“正在停止...”胶囊配色：
            // - 常态一直显示高辨识度圆角背景底色（在浅色/白色与深色系统标题栏下均清晰醒目）：
            //   左侧「隐藏窗口」常态采用柔和深灰蓝底 (#424854) + 纯白隐藏图标，悬停增亮 (#565E6E)，按下收深 (#323741)；
            //   右侧「停止模拟器」常态采用醒目警示红底 (#C42B1C) + 纯白关机图标 ⏻，悬停提亮 (#DC3B2B)，按下收深 (#A22013)。
            const bool hideActiveDown  = (pressedBtn_ == OverlayButton::Hide && hoveredBtn_ == OverlayButton::Hide);
            const bool hideActiveHover = (!hideActiveDown && pressedBtn_ == OverlayButton::None && hoveredBtn_ == OverlayButton::Hide);
            uint8_t hideBgR = 66, hideBgG = 72, hideBgB = 84;
            float   hideBgA = 0.92f;
            uint8_t hideIcR = 255, hideIcG = 255, hideIcB = 255;
            if (hideActiveDown) {
                hideBgR = 50; hideBgG = 55; hideBgB = 65; hideBgA = 0.98f;
            } else if (hideActiveHover) {
                hideBgR = 86; hideBgG = 94; hideBgB = 110; hideBgA = 0.97f;
            }

            const bool reloadActiveDown  = (pressedBtn_ == OverlayButton::ReloadWorld && hoveredBtn_ == OverlayButton::ReloadWorld);
            const bool reloadActiveHover = (!reloadActiveDown && pressedBtn_ == OverlayButton::None && hoveredBtn_ == OverlayButton::ReloadWorld);
            uint8_t reloadBgR = 31, reloadBgG = 111, reloadBgB = 235;
            float   reloadBgA = 0.94f;
            if (reloadActiveDown) {
                reloadBgR = 25; reloadBgG = 88; reloadBgB = 183; reloadBgA = 1.0f;
            } else if (reloadActiveHover) {
                reloadBgR = 56; reloadBgG = 139; reloadBgB = 253; reloadBgA = 0.99f;
            }

            const bool stopActiveDown  = (pressedBtn_ == OverlayButton::Stop && hoveredBtn_ == OverlayButton::Stop);
            const bool stopActiveHover = (!stopActiveDown && pressedBtn_ == OverlayButton::None && hoveredBtn_ == OverlayButton::Stop);
            uint8_t stopBgR = 196, stopBgG = 43, stopBgB = 28;
            float   stopBgA = 0.96f;
            uint8_t stopIcR = 255, stopIcG = 255, stopIcB = 255;
            if (stopActiveDown) {
                stopBgR = 162; stopBgG = 32; stopBgB = 19; stopBgA = 1.0f;
            } else if (stopActiveHover) {
                stopBgR = 220; stopBgG = 59; stopBgB = 43; stopBgA = 1.0f;
            }

            const float cornerR     = static_cast<float>(4.5 * scale);
            const float singleW     = static_cast<float>(currentSingleBtnW_ > 0 ? currentSingleBtnW_ : (w / 2));
            const float gapF        = static_cast<float>(std::max(0, currentBtnGap_));
            const float reloadLeftF = singleW + gapF;
            const float reloadCx    = reloadLeftF + singleW * 0.5f;
            const float reloadCy    = static_cast<float>(h) * 0.5f;
            const float stopLeftF   = static_cast<float>(stopLeftPx);
            const float hideCx     = singleW * 0.5f;
            const float hideCy     = static_cast<float>(h) * 0.5f;
            const float stopCx     = (stopLeftF + static_cast<float>(w)) * 0.5f;
            const float stopCy     = static_cast<float>(h) * 0.5f + 0.3f * fScale;
            const float iconRadius = std::min(static_cast<float>(h) * 0.27f, 6.1f * fScale);
            const float halfStroke = std::max(0.72f, 0.82f * fScale);

            for (int y = 0; y < h; ++y) {
                for (int x = 0; x < w; ++x) {
                    const float px = static_cast<float>(x) + 0.5f;
                    const float py = static_cast<float>(y) + 0.5f;

                    uint32_t out = 0;
                    if (stopping) {
                        const float boxDist = signedDistRoundedBox(
                            px, py, 0.5f, 0.5f, static_cast<float>(w) - 0.5f, static_cast<float>(h) - 0.5f, cornerR
                        );
                        const float boxCov = std::clamp(0.5f - boxDist, 0.0f, 1.0f);
                        if (boxCov > 0.001f) {
                            blendPremultiplied(out, 45, 47, 54, boxCov * 0.92f);
                            if (tPix != nullptr) {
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
                    } else {
                        // 1. 左侧「隐藏窗口」按钮
                        const float hideBoxDist = signedDistRoundedBox(
                            px, py, 0.5f, 0.5f, singleW - 0.5f, static_cast<float>(h) - 0.5f, cornerR
                        );
                        const float hideBoxCov = std::clamp(0.5f - hideBoxDist, 0.0f, 1.0f);
                        if (hideBoxCov > 0.001f) {
                            blendPremultiplied(out, hideBgR, hideBgG, hideBgB, hideBoxCov * hideBgA);
                            const float hDist = signedDistHideEyeIcon(px, py, hideCx, hideCy, halfStroke, fScale);
                            const float hCov  = std::clamp(0.5f - hDist, 0.0f, 1.0f);
                            if (hCov > 0.001f) {
                                blendPremultiplied(out, hideIcR, hideIcG, hideIcB, hCov);
                            }
                        }

                        // 2. 中间「重进存档」按钮（仅在游戏已进入世界时显示）
                        if (lastDrawnInWorld_) {
                            const float reloadBoxDist = signedDistRoundedBox(
                                px, py, reloadLeftF + 0.5f, 0.5f, reloadLeftF + singleW - 0.5f, static_cast<float>(h) - 0.5f, cornerR
                            );
                            const float reloadBoxCov = std::clamp(0.5f - reloadBoxDist, 0.0f, 1.0f);
                            if (reloadBoxCov > 0.001f) {
                                blendPremultiplied(out, reloadBgR, reloadBgG, reloadBgB, reloadBoxCov * reloadBgA);
                                const float rDist = signedDistReloadIcon(
                                    px, py, reloadCx, reloadCy, iconRadius * 0.96f, halfStroke, fScale
                                );
                                const float rCov = std::clamp(0.5f - rDist, 0.0f, 1.0f);
                                if (rCov > 0.001f) {
                                    blendPremultiplied(out, 255, 255, 255, rCov);
                                }
                            }
                        }

                        // 3. 右侧「停止模拟器」按钮（首次点击变为“确认执行”胶囊，二次点击才关机）
                        const float stopBoxDist = signedDistRoundedBox(
                            px, py, stopLeftF + 0.5f, 0.5f, static_cast<float>(w) - 0.5f, static_cast<float>(h) - 0.5f, cornerR
                        );
                        const float stopBoxCov = std::clamp(0.5f - stopBoxDist, 0.0f, 1.0f);
                        if (stopBoxCov > 0.001f) {
                            blendPremultiplied(out, stopBgR, stopBgG, stopBgB, stopBoxCov * stopBgA);
                            if (confirmingStop) {
                                if (tPix != nullptr) {
                                    const uint32_t tp = tPix[y * w + x];
                                    const uint8_t lum = static_cast<uint8_t>(
                                        std::max({(tp >> 16) & 0xFFu, (tp >> 8) & 0xFFu, tp & 0xFFu})
                                    );
                                    if (lum > 0) {
                                        const float tAlpha = std::pow(static_cast<float>(lum) / 255.0f, 0.85f);
                                        blendPremultiplied(out, 255, 255, 255, tAlpha);
                                    }
                                }
                            } else {
                                const float pDist = signedDistPowerIcon(px, py, stopCx, stopCy, iconRadius, halfStroke, fScale);
                                const float pCov  = std::clamp(0.5f - pDist, 0.0f, 1.0f);
                                if (pCov > 0.001f) {
                                    blendPremultiplied(out, stopIcR, stopIcG, stopIcB, pCov);
                                }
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
        bool                    shouldShow_        = false;
        bool                    gameInWorld_       = false;
        bool                    stoppingUi_        = false;
        bool                    confirmingStopUi_  = false;
        DWORD                   lastStoppingPid_   = 0;
        ULONGLONG               stopClickedTick_   = 0;
        ULONGLONG               confirmStopTick_   = 0;
        std::string             loadingRawJson_;
        std::atomic<bool>       stopRequested_{false};
        std::atomic<bool>       hideRequested_{false};
        std::atomic<bool>       reloadWorldRequested_{false};

        // 以下字段仅由 UI 线程读写
        HWND              bannerHwnd_               = nullptr;
        HWND              currentOwner_             = nullptr;
        HWND              currentBannerOwner_       = nullptr;
        std::string       lastBannerRaw_;
        ParsedLoadingCard cachedCard_;
        double            lastBannerScale_          = 1.0;
        ULONGLONG         lastBannerPaintTick_      = 0;
        int               lastBannerW_              = 0;
        int               lastBannerH_              = 0;
        int               currentW_                 = 0;
        int               currentH_                 = 0;
        int               currentSingleBtnW_        = 0;
        int               currentStopBtnW_          = 0;
        int               currentBtnGap_            = 0;
        double            currentScale_             = 1.0;
        bool              hasDrawnOnce_             = false;
        bool              lastHasCaption_           = true;
        bool              lastDrawnStopping_        = false;
        bool              lastDrawnConfirmingStop_  = false;
        bool              lastDrawnInWorld_         = false;
        OverlayButton     hoveredBtn_          = OverlayButton::None;
        OverlayButton     pressedBtn_          = OverlayButton::None;
        bool              trackingLeave_       = false;
        HWINEVENTHOOK locHook_           = nullptr;
        HWINEVENTHOOK sysHook_           = nullptr;
        DWORD         hookedPid_         = 0;
    };

    void syncEmulatorInputBridgeTarget(HWND emuHwnd, DWORD emuPid);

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
                    // 若该模拟器进程当前正由 ViewportDockManager 接管内嵌（活跃展示于标签页或后台等待），
                    // 仅清理任务栏与侧边悬浮工具栏，绝不将其踢回屏幕外以免与内嵌视口抢夺窗口坐标！
                    const bool dockedInViewport =
                        ctx.bestEmuPid != 0 && mcdk_api_viewport_is_pid_docked(ctx.bestEmuPid) == 1;
                    if (dockedInViewport) {
                        if (taskbar != nullptr) {
                            taskbar->DeleteTab(emuHwnd);
                        }
                        parkedNow = true;
                    } else {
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
                    }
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
                        int targetW = curW;
                        int targetH = curH;
                        if (savedWidth_ > 240 && savedHeight_ > 240) {
                            const bool savedLandscape = savedWidth_ > savedHeight_;
                            const bool curLandscape   = curW > curH;
                            targetW = (savedLandscape == curLandscape) ? savedWidth_ : savedHeight_;
                            targetH = (savedLandscape == curLandscape) ? savedHeight_ : savedWidth_;
                        }
                        const int workW = std::max<int>(640, static_cast<int>(workArea.right - workArea.left));
                        const int workH = std::max<int>(480, static_cast<int>(workArea.bottom - workArea.top));
                        const int maxW  = static_cast<int>(workW * 0.92);
                        const int maxH  = static_cast<int>(workH * 0.92);
                        if (targetW > maxW || targetH > maxH) {
                            const double fit = std::min<double>(
                                static_cast<double>(maxW) / std::max<int>(1, targetW),
                                static_cast<double>(maxH) / std::max<int>(1, targetH)
                            );
                            targetW = std::max<int>(320, static_cast<int>(std::lround(targetW * fit)));
                            targetH = std::max<int>(320, static_cast<int>(std::lround(targetH * fit)));
                        }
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

            // 同步更新或隐藏模拟器标题栏右侧的悬浮快捷按钮（隐藏/内嵌回标签页 + 重进存档 + 停止模拟器）
            const bool stopRequested        = EmulatorStopOverlay::instance().consumeStopRequested();
            const bool hideRequested        = EmulatorStopOverlay::instance().consumeHideRequested();
            const bool reloadWorldRequested = EmulatorStopOverlay::instance().consumeReloadWorldRequested();
            EmulatorStopOverlay::instance().updateTarget(
                ctx.bestEmuHwnd,
                ctx.bestEmuPid,
                !hideMainWindow && !hideRequested && ctx.bestEmuHwnd != nullptr && !parkedNow
            );
            syncEmulatorInputBridgeTarget(ctx.bestEmuHwnd, ctx.bestEmuPid);

            if (taskbar != nullptr) {
                taskbar->Release();
            }
            if (SUCCEEDED(coHr)) {
                CoUninitialize();
            }

            int outWinW = 0;
            int outWinH = 0;
            if (ctx.bestEmuHwnd != nullptr && IsWindow(ctx.bestEmuHwnd)) {
                RECT finalRc{};
                if (GetWindowRect(ctx.bestEmuHwnd, &finalRc)) {
                    outWinW = std::max<int>(0, static_cast<int>(finalRc.right - finalRc.left));
                    outWinH = std::max<int>(0, static_cast<int>(finalRc.bottom - finalRc.top));
                }
            }

            std::string json;
            json.reserve(264);
            json.append("{\"ok\":true,\"emuHwnd\":");
            json.append(std::to_string(reinterpret_cast<uintptr_t>(ctx.bestEmuHwnd)));
            json.append(",\"qemuPid\":");
            json.append(std::to_string(ctx.bestEmuPid));
            json.append(",\"emuWidth\":");
            json.append(std::to_string(outWinW));
            json.append(",\"emuHeight\":");
            json.append(std::to_string(outWinH));
            json.append(",\"hiddenConsoles\":");
            json.append(std::to_string(ctx.hiddenConsoles));
            json.append(",\"hiddenTools\":");
            json.append(std::to_string(ctx.hiddenTools));
            json.append(",\"parked\":");
            json.append(parkedNow ? "true" : "false");
            json.append(",\"stopRequested\":");
            json.append(stopRequested ? "true" : "false");
            json.append(",\"hideRequested\":");
            json.append(hideRequested ? "true" : "false");
            json.append(",\"reloadWorldRequested\":");
            json.append(reloadWorldRequested ? "true" : "false");
            json.push_back('}');
            return json;
        }

    private:
        std::mutex mutex_;
        int        savedWidth_  = 0;
        int        savedHeight_ = 0;
    };

    std::string wideToUtf8(std::wstring_view wstr) {
        if (wstr.empty()) {
            return {};
        }
        const int needed = WideCharToMultiByte(
            CP_UTF8,
            0,
            wstr.data(),
            static_cast<int>(wstr.size()),
            nullptr,
            0,
            nullptr,
            nullptr
        );
        if (needed <= 0) {
            return {};
        }
        std::string out(static_cast<std::size_t>(needed), '\0');
        WideCharToMultiByte(
            CP_UTF8,
            0,
            wstr.data(),
            static_cast<int>(wstr.size()),
            out.data(),
            needed,
            nullptr,
            nullptr
        );
        return out;
    }

    const char* mapWin32KeyToGameKeyName(DWORD vk, DWORD scanCode, DWORD flags) {
        const bool extended = (flags & LLKHF_EXTENDED) != 0;
        if (vk >= 'A' && vk <= 'Z') {
            static constexpr const char* kLetters[26] = {
                "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
                "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z"
            };
            return kLetters[vk - 'A'];
        }
        if (vk >= '0' && vk <= '9') {
            static constexpr const char* kDigits[10] = {
                "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"
            };
            return kDigits[vk - '0'];
        }
        if (vk >= VK_NUMPAD0 && vk <= VK_NUMPAD9) {
            static constexpr const char* kNumDigits[10] = {
                "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"
            };
            return kNumDigits[vk - VK_NUMPAD0];
        }
        if (vk >= VK_F1 && vk <= VK_F12) {
            static constexpr const char* kFnKeys[12] = {
                "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12"
            };
            return kFnKeys[vk - VK_F1];
        }
        switch (vk) {
            case VK_SPACE:      return "space";
            case VK_RETURN:     return "enter";
            case VK_ESCAPE:     return "esc";
            case VK_BACK:       return "backspace";
            case VK_TAB:        return "tab";
            case VK_INSERT:     return "insert";
            case VK_DELETE:     return "delete";
            case VK_HOME:       return "home";
            case VK_END:        return "end";
            case VK_PRIOR:      return "pageup";
            case VK_NEXT:       return "pagedown";
            case VK_UP:         return "up";
            case VK_DOWN:       return "down";
            case VK_LEFT:       return "left";
            case VK_RIGHT:      return "right";
            case VK_LSHIFT:     return "lshift";
            case VK_RSHIFT:     return "rshift";
            case VK_SHIFT:      return scanCode == 0x36 ? "rshift" : "lshift";
            case VK_LCONTROL:   return "lctrl";
            case VK_RCONTROL:   return "rctrl";
            case VK_CONTROL:    return extended ? "rctrl" : "lctrl";
            case VK_LMENU:      return "lalt";
            case VK_RMENU:      return "ralt";
            case VK_MENU:       return extended ? "ralt" : "lalt";
            case VK_OEM_2:
            case VK_DIVIDE:     return "slash";
            case VK_OEM_MINUS:
            case VK_SUBTRACT:   return "minus";
            case VK_OEM_PLUS:
            case VK_ADD:        return "equals";
            case VK_OEM_COMMA:  return "comma";
            case VK_OEM_PERIOD:
            case VK_DECIMAL:    return "period";
            case VK_OEM_1:      return "semicolon";
            case VK_OEM_7:      return "apostrophe";
            case VK_OEM_3:      return "grave";
            case VK_OEM_4:      return "lbracket";
            case VK_OEM_6:      return "rbracket";
            case VK_OEM_5:      return "backslash";
            default:            return nullptr;
        }
    }

    constexpr UINT      WM_EMU_INPUT_SYNC_STATE = WM_APP + 20;
    constexpr UINT      WM_EMU_INPUT_SHUTDOWN   = WM_APP + 21;
    constexpr UINT_PTR  EMU_INPUT_TIMER_ID      = 7;
    constexpr wchar_t   IME_BRIDGE_CLASS_NAME[] = L"McdkEmuImeBridgeWnd";

    /**
     * 安卓模拟器原生窗口无输入法弹窗游戏键盘与中文输入桥接器：
     * - 非编辑态（hud_screen）：在焦点位于模拟器窗口时通过 WH_KEYBOARD_LL 接管游戏按键并阻断其进入 QEMU，
     *   既彻底消灭 Windows 中文输入法在模拟器窗口上弹出候选框吞掉 WASD，又绕开 QEMU Qt6 0.02ms 同帧脉冲缺陷，
     *   实现真实物理 DOWN/UP 零断档移动；
     * - 编辑态（聊天栏/命令框/告示牌）：将键盘焦点平滑切至 1x1 透明 Owned 输入桥窗口 McdkEmuImeBridgeWnd，
     *   原生支持电脑中文输入法组词上屏、英文指令输入、Ctrl+V 跨端剪贴板粘贴及回车/Esc 自动退回移动模式。
     */
    class EmulatorGameInputBridge {
    public:
        static EmulatorGameInputBridge& instance() {
            static EmulatorGameInputBridge inst;
            return inst;
        }

        void updateTargetWindow(HWND emuHwnd, DWORD emuPid) {
            HWND notifyHwnd = nullptr;
            {
                std::lock_guard lock(mutex_);
                if (shuttingDown_) {
                    return;
                }
                if (targetEmuHwnd_ == emuHwnd && targetEmuPid_ == emuPid) {
                    return;
                }
                targetEmuHwnd_ = emuHwnd;
                targetEmuPid_  = emuPid;
                notifyHwnd     = imeHwnd_;
            }
            if (notifyHwnd != nullptr && IsWindow(notifyHwnd)) {
                PostMessageW(notifyHwnd, WM_EMU_INPUT_SYNC_STATE, 0, 0);
            }
        }

        void setGameInputState(bool gameInWorld, bool textInputActive) {
            bool needStartThread = false;
            HWND notifyHwnd      = nullptr;
            {
                std::lock_guard lock(mutex_);
                if (shuttingDown_) {
                    return;
                }
                const bool changed =
                    (gameInWorld_ != gameInWorld) || (textInputActive_ != textInputActive);
                gameInWorld_     = gameInWorld;
                textInputActive_ = gameInWorld && textInputActive;
                if (gameInWorld_ && !threadRunning_) {
                    threadRunning_  = true;
                    needStartThread = true;
                } else if (changed) {
                    notifyHwnd = imeHwnd_;
                }
            }

            if (needStartThread) {
                std::unique_lock tLock(threadMutex_);
                if (worker_.joinable()) {
                    worker_.join();
                }
                worker_ = std::thread(&EmulatorGameInputBridge::uiThreadMain, this);
                readyCv_.wait_for(tLock, std::chrono::milliseconds(1500), [this]() {
                    std::lock_guard sLock(mutex_);
                    return imeHwnd_ != nullptr || !threadRunning_;
                });
                std::lock_guard sLock(mutex_);
                notifyHwnd = imeHwnd_;
            }

            if (notifyHwnd != nullptr && IsWindow(notifyHwnd)) {
                PostMessageW(notifyHwnd, WM_EMU_INPUT_SYNC_STATE, 0, 0);
            }
        }

        std::string waitEventsJson(int waitTimeoutMs) {
            std::unique_lock lock(eventMutex_);
            if (events_.empty() && waitTimeoutMs > 0 && !shuttingDownFlag_.load(std::memory_order_acquire)) {
                eventCv_.wait_for(
                    lock,
                    std::chrono::milliseconds(std::clamp(waitTimeoutMs, 1, 2000)),
                    [this]() {
                        return !events_.empty() || shuttingDownFlag_.load(std::memory_order_acquire);
                    }
                );
            }
            if (events_.empty()) {
                return "[]";
            }
            nlohmann::json arr = nlohmann::json::array();
            while (!events_.empty()) {
                arr.push_back(std::move(events_.front()));
                events_.pop_front();
            }
            return arr.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace);
        }

        void shutdown() {
            shuttingDownFlag_.store(true, std::memory_order_release);
            eventCv_.notify_all();
            HWND hwndToClose = nullptr;
            {
                std::lock_guard lock(mutex_);
                shuttingDown_    = true;
                gameInWorld_     = false;
                textInputActive_ = false;
                targetEmuHwnd_   = nullptr;
                targetEmuPid_    = 0;
                hwndToClose      = imeHwnd_;
            }
            if (hwndToClose != nullptr && IsWindow(hwndToClose)) {
                PostMessageW(hwndToClose, WM_EMU_INPUT_SHUTDOWN, 0, 0);
            }
            std::lock_guard tLock(threadMutex_);
            if (worker_.joinable()) {
                worker_.join();
            }
            {
                std::lock_guard lock(mutex_);
                shuttingDown_ = false;
            }
            {
                std::lock_guard eLock(eventMutex_);
                events_.clear();
            }
            shuttingDownFlag_.store(false, std::memory_order_release);
        }

    private:
        EmulatorGameInputBridge() = default;

        void pushEvent(nlohmann::json evt) {
            {
                std::lock_guard lock(eventMutex_);
                if (events_.size() >= 256) {
                    events_.pop_front();
                }
                events_.push_back(std::move(evt));
            }
            eventCv_.notify_all();
        }

        bool isEmulatorOrBridgeForeground(HWND fg, HWND& outEmuHwnd, HWND& outImeHwnd, bool& outIsImeBridge) {
            std::lock_guard lock(mutex_);
            outEmuHwnd     = targetEmuHwnd_;
            outImeHwnd     = imeHwnd_;
            outIsImeBridge = (outImeHwnd != nullptr && fg == outImeHwnd);
            if (!gameInWorld_ || fg == nullptr || outEmuHwnd == nullptr || !IsWindow(outEmuHwnd)) {
                return false;
            }
            if (outIsImeBridge || fg == outEmuHwnd) {
                return true;
            }
            const HWND root = GetAncestor(fg, GA_ROOT);
            if (root == outEmuHwnd) {
                return true;
            }
            DWORD fgPid = 0;
            GetWindowThreadProcessId(fg, &fgPid);
            return targetEmuPid_ != 0 && fgPid == targetEmuPid_;
        }

        void releaseAllHeldKeysIfNeeded() {
            bool hadAny = false;
            for (bool& held : heldVks_) {
                if (held) {
                    held   = false;
                    hadAny = true;
                }
            }
            if (hadAny) {
                pushEvent({{"kind", "key"}, {"action", "release_all"}});
            }
        }

        static void focusWindowWithThreadAttach(HWND targetHwnd) {
            if (targetHwnd == nullptr || !IsWindow(targetHwnd)) {
                return;
            }
            const HWND  fgHwnd   = GetForegroundWindow();
            const DWORD curTid   = GetCurrentThreadId();
            const DWORD fgTid    = fgHwnd != nullptr ? GetWindowThreadProcessId(fgHwnd, nullptr) : 0;
            const DWORD dstTid   = GetWindowThreadProcessId(targetHwnd, nullptr);
            bool attachedFg      = false;
            bool attachedDst     = false;
            if (fgTid != 0 && fgTid != curTid) {
                attachedFg = AttachThreadInput(curTid, fgTid, TRUE) != FALSE;
            }
            if (dstTid != 0 && dstTid != curTid && dstTid != fgTid) {
                attachedDst = AttachThreadInput(curTid, dstTid, TRUE) != FALSE;
            }
            SetForegroundWindow(targetHwnd);
            SetActiveWindow(targetHwnd);
            SetFocus(targetHwnd);
            if (attachedDst) {
                AttachThreadInput(curTid, dstTid, FALSE);
            }
            if (attachedFg) {
                AttachThreadInput(curTid, fgTid, FALSE);
            }
        }

        static std::string readClipboardUtf8Text(HWND ownerHwnd) {
            if (!IsClipboardFormatAvailable(CF_UNICODETEXT) || !OpenClipboard(ownerHwnd)) {
                return {};
            }
            std::string result;
            HANDLE hData = GetClipboardData(CF_UNICODETEXT);
            if (hData != nullptr) {
                const auto* wptr = static_cast<const wchar_t*>(GlobalLock(hData));
                if (wptr != nullptr) {
                    std::wstring cleaned;
                    for (std::size_t i = 0; wptr[i] != L'\0' && cleaned.size() < 4096; ++i) {
                        const wchar_t ch = wptr[i];
                        if (ch == L'\r') {
                            continue;
                        }
                        cleaned.push_back(ch);
                    }
                    result = wideToUtf8(cleaned);
                    GlobalUnlock(hData);
                }
            }
            CloseClipboard();
            return result;
        }

        static LRESULT CALLBACK lowLevelKeyboardProc(int nCode, WPARAM wParam, LPARAM lParam) {
            if (nCode == HC_ACTION && lParam != 0) {
                auto& self = instance();
                const auto* kb = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lParam);
                const DWORD vk = kb->vkCode;

                HWND emuHwnd      = nullptr;
                HWND imeHwnd      = nullptr;
                bool isImeBridge  = false;
                const HWND fgHwnd = GetForegroundWindow();
                if (self.isEmulatorOrBridgeForeground(fgHwnd, emuHwnd, imeHwnd, isImeBridge)) {
                    const bool isDown = (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN);
                    const bool isUp   = (wParam == WM_KEYUP || wParam == WM_SYSKEYUP);
                    if (isDown || isUp) {
                        const bool winDown =
                            vk == VK_LWIN || vk == VK_RWIN
                            || (GetAsyncKeyState(VK_LWIN) & 0x8000) != 0
                            || (GetAsyncKeyState(VK_RWIN) & 0x8000) != 0;
                        const bool shiftDown =
                            vk == VK_LSHIFT || vk == VK_RSHIFT || vk == VK_SHIFT
                            || (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
                        const bool ctrlDown =
                            vk == VK_LCONTROL || vk == VK_RCONTROL || vk == VK_CONTROL
                            || (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
                        const bool altDown =
                            (kb->flags & LLKHF_ALTDOWN) != 0
                            || vk == VK_LMENU || vk == VK_RMENU || vk == VK_MENU
                            || (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;

                        // 放行 Windows 系统级热键（Win+*、Alt+Tab、Alt+Esc、Alt+F4、Ctrl+Shift+Esc）
                        const bool isSystemCombo =
                            winDown
                            || (altDown && (vk == VK_TAB || vk == VK_ESCAPE || vk == VK_F4 || vk == VK_SPACE))
                            || (ctrlDown && shiftDown && vk == VK_ESCAPE);

                        if (!isSystemCombo) {
                            bool textMode = false;
                            {
                                std::lock_guard lock(self.mutex_);
                                textMode = self.textInputActive_;
                            }

                            if (textMode) {
                                // 聊天编辑态：若焦点已在透明 IME 桥窗口，原样放行给 Windows IME 组词与 WM_CHAR
                                if (isImeBridge) {
                                    return CallNextHookEx(nullptr, nCode, wParam, lParam);
                                }
                                // 焦点仍在 QEMU 窗口时请求立即切换焦点到 IME 桥窗口，并代转本次按键防止 QEMU 弹空 IME
                                if (imeHwnd != nullptr) {
                                    PostMessageW(imeHwnd, WM_EMU_INPUT_SYNC_STATE, 1, 0);
                                }
                                const char* mapped = mapWin32KeyToGameKeyName(vk, kb->scanCode, kb->flags);
                                if (mapped != nullptr && isDown) {
                                    self.pushEvent({
                                        {"kind", "key"},
                                        {"key", mapped},
                                        {"action", "press"},
                                        {"shift", shiftDown},
                                        {"ctrl", ctrlDown},
                                        {"alt", altDown},
                                    });
                                    return 1;
                                }
                            } else {
                                // 游戏游玩态（非编辑态）：全权接管游戏按键并阻断进入 QEMU（消除 Windows IME 弹窗与 0.02ms 脉冲）
                                const char* mapped = mapWin32KeyToGameKeyName(vk, kb->scanCode, kb->flags);
                                if (mapped != nullptr && vk < 256) {
                                    if (isDown) {
                                        if (!self.heldVks_[vk]) {
                                            self.heldVks_[vk] = true;
                                            self.pushEvent({
                                                {"kind", "key"},
                                                {"key", mapped},
                                                {"vk", static_cast<int>(vk)},
                                                {"action", "down"},
                                                {"shift", shiftDown},
                                                {"ctrl", ctrlDown},
                                                {"alt", altDown},
                                            });
                                        }
                                    } else {
                                        self.heldVks_[vk] = false;
                                        self.pushEvent({
                                            {"kind", "key"},
                                            {"key", mapped},
                                            {"vk", static_cast<int>(vk)},
                                            {"action", "up"},
                                            {"shift", shiftDown},
                                            {"ctrl", ctrlDown},
                                            {"alt", altDown},
                                        });
                                    }
                                    return 1;
                                }
                            }
                        }
                    }
                }
            }
            return CallNextHookEx(nullptr, nCode, wParam, lParam);
        }

        void positionImeCandidateNearChat(HWND hwnd) {
            HIMC himc = ImmGetContext(hwnd);
            if (himc == nullptr) {
                return;
            }
            COMPOSITIONFORM cf{};
            cf.dwStyle        = CFS_POINT;
            cf.ptCurrentPos.x = 0;
            cf.ptCurrentPos.y = 0;
            ImmSetCompositionWindow(himc, &cf);

            CANDIDATEFORM cand{};
            cand.dwIndex        = 0;
            cand.dwStyle        = CFS_CANDIDATEPOS;
            cand.ptCurrentPos.x = 0;
            cand.ptCurrentPos.y = 0;
            ImmSetCandidateWindow(himc, &cand);
            ImmReleaseContext(hwnd, himc);
        }

        void syncBridgeStateOnUiThread(HWND hwnd, bool forceFocusIme) {
            bool inWorld   = false;
            bool textInput = false;
            HWND emuHwnd   = nullptr;
            {
                std::lock_guard lock(mutex_);
                inWorld   = gameInWorld_;
                textInput = textInputActive_;
                emuHwnd   = targetEmuHwnd_;
            }

            if (inWorld && emuHwnd != nullptr && IsWindow(emuHwnd)) {
                if (keyboardHook_ == nullptr) {
                    keyboardHook_ = SetWindowsHookExW(
                        WH_KEYBOARD_LL,
                        &EmulatorGameInputBridge::lowLevelKeyboardProc,
                        GetModuleHandleW(nullptr),
                        0
                    );
                }
            } else {
                if (keyboardHook_ != nullptr) {
                    UnhookWindowsHookEx(keyboardHook_);
                    keyboardHook_ = nullptr;
                }
                releaseAllHeldKeysIfNeeded();
            }

            const HWND fgHwnd = GetForegroundWindow();
            HWND dummyEmu     = nullptr;
            HWND dummyIme     = nullptr;
            bool isImeFg      = false;
            const bool activeFg = isEmulatorOrBridgeForeground(fgHwnd, dummyEmu, dummyIme, isImeFg);

            if (!activeFg) {
                releaseAllHeldKeysIfNeeded();
            }

            // 检测鼠标左键在模拟器画面内点击松开：立即通知宿主核验游戏是否通过触屏打开/关闭了聊天框
            const bool lBtnNow = (GetAsyncKeyState(GetSystemMetrics(SM_SWAPBUTTON) != 0 ? VK_RBUTTON : VK_LBUTTON) & 0x8000) != 0;
            if (wasMouseDown_ && !lBtnNow && inWorld && emuHwnd != nullptr && IsWindow(emuHwnd)) {
                POINT pt{};
                RECT  emuRc{};
                if (GetCursorPos(&pt) && GetWindowRect(emuHwnd, &emuRc) && PtInRect(&emuRc, pt)) {
                    lastEmuClickReleaseTick_ = GetTickCount64();
                    pushEvent({{"kind", "sync_state"}});
                }
            }
            wasMouseDown_ = lBtnNow;

            if (inWorld && textInput && emuHwnd != nullptr && IsWindow(emuHwnd)) {
                releaseAllHeldKeysIfNeeded();
                RECT emuRc{};
                GetWindowRect(emuHwnd, &emuRc);
                const int bridgeX = emuRc.left + 28;
                const int bridgeY = std::max<int>(emuRc.top + 16, emuRc.bottom - 52);

                if (GetWindow(hwnd, GW_OWNER) != emuHwnd) {
                    SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, reinterpret_cast<LONG_PTR>(emuHwnd));
                }
                if (!imeContextEnabled_) {
                    ImmAssociateContextEx(hwnd, nullptr, IACE_DEFAULT);
                    imeContextEnabled_ = true;
                }
                SetWindowPos(
                    hwnd,
                    HWND_TOP,
                    bridgeX,
                    bridgeY,
                    1,
                    1,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW
                );
                const ULONGLONG nowTick = GetTickCount64();
                const bool clickSettled = !lBtnNow && (nowTick - lastEmuClickReleaseTick_) >= 120;
                if ((activeFg && !isImeFg && clickSettled) || forceFocusIme) {
                    focusWindowWithThreadAttach(hwnd);
                    positionImeCandidateNearChat(hwnd);
                }
            } else {
                imeComposing_       = false;
                pendingHighSurrogate_ = 0;
                if (imeContextEnabled_) {
                    ImmAssociateContext(hwnd, nullptr);
                    imeContextEnabled_ = false;
                }
                if (IsWindowVisible(hwnd)) {
                    ShowWindow(hwnd, SW_HIDE);
                }
                // 退出聊天框回到游戏世界时：若焦点刚在 IME 桥窗口上，无缝归还给模拟器窗口以便立即按 WASD 移动
                if (isImeFg && inWorld && emuHwnd != nullptr && IsWindow(emuHwnd)) {
                    focusWindowWithThreadAttach(emuHwnd);
                }
            }
        }

        static LRESULT CALLBACK imeBridgeWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
            auto& self = instance();
            switch (msg) {
                case WM_EMU_INPUT_SYNC_STATE:
                    self.syncBridgeStateOnUiThread(hwnd, wParam != 0);
                    return 0;
                case WM_EMU_INPUT_SHUTDOWN:
                    DestroyWindow(hwnd);
                    return 0;
                case WM_TIMER:
                    if (wParam == EMU_INPUT_TIMER_ID) {
                        self.syncBridgeStateOnUiThread(hwnd, false);
                    }
                    return 0;
                case WM_IME_STARTCOMPOSITION:
                    self.imeComposing_ = true;
                    self.positionImeCandidateNearChat(hwnd);
                    break;
                case WM_IME_COMPOSITION:
                    self.positionImeCandidateNearChat(hwnd);
                    break;
                case WM_IME_ENDCOMPOSITION:
                    self.imeComposing_ = false;
                    break;
                case WM_CHAR: {
                    const auto ch = static_cast<wchar_t>(wParam);
                    if (ch >= 0xD800 && ch <= 0xDBFF) {
                        self.pendingHighSurrogate_ = ch;
                        return 0;
                    }
                    std::wstring wbuf;
                    if (ch >= 0xDC00 && ch <= 0xDFFF) {
                        if (self.pendingHighSurrogate_ != 0) {
                            wbuf.push_back(self.pendingHighSurrogate_);
                            wbuf.push_back(ch);
                        }
                        self.pendingHighSurrogate_ = 0;
                    } else {
                        self.pendingHighSurrogate_ = 0;
                        if (ch >= 32 && ch != 127) {
                            wbuf.push_back(ch);
                        }
                    }
                    if (!wbuf.empty()) {
                        const std::string utf8 = wideToUtf8(wbuf);
                        if (!utf8.empty()) {
                            self.pushEvent({{"kind", "text"}, {"text", utf8}});
                        }
                    }
                    return 0;
                }
                case WM_KEYDOWN:
                case WM_SYSKEYDOWN: {
                    if (self.imeComposing_ || wParam == VK_PROCESSKEY) {
                        break;
                    }
                    const DWORD vk   = static_cast<DWORD>(wParam);
                    const bool shift = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
                    const bool ctrl  = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
                    const bool alt   = (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;

                    if (ctrl && !alt) {
                        if (vk == 'V') {
                            const std::string clipText = readClipboardUtf8Text(hwnd);
                            if (!clipText.empty()) {
                                self.pushEvent({{"kind", "text"}, {"text", clipText}});
                            }
                            return 0;
                        }
                        if (vk == 'A' || vk == 'C' || vk == 'X') {
                            const char* mapped = mapWin32KeyToGameKeyName(vk, 0, 0);
                            if (mapped != nullptr) {
                                self.pushEvent({
                                    {"kind", "key"},
                                    {"key", mapped},
                                    {"action", "press"},
                                    {"shift", shift},
                                    {"ctrl", true},
                                    {"alt", false},
                                });
                            }
                            return 0;
                        }
                    }

                    // 编辑控制与导航键直通连接器（可打印字符统一交给 TranslateMessage -> WM_CHAR 避免重复上屏）
                    switch (vk) {
                        case VK_RETURN:
                        case VK_ESCAPE:
                        case VK_BACK:
                        case VK_DELETE:
                        case VK_TAB:
                        case VK_UP:
                        case VK_DOWN:
                        case VK_LEFT:
                        case VK_RIGHT:
                        case VK_HOME:
                        case VK_END: {
                            const char* mapped = mapWin32KeyToGameKeyName(vk, 0, 0);
                            if (mapped != nullptr) {
                                self.pushEvent({
                                    {"kind", "key"},
                                    {"key", mapped},
                                    {"action", "press"},
                                    {"shift", shift},
                                    {"ctrl", ctrl},
                                    {"alt", alt},
                                });
                            }
                            return 0;
                        }
                        default:
                            break;
                    }
                    break;
                }
                case WM_DESTROY:
                    KillTimer(hwnd, EMU_INPUT_TIMER_ID);
                    if (self.keyboardHook_ != nullptr) {
                        UnhookWindowsHookEx(self.keyboardHook_);
                        self.keyboardHook_ = nullptr;
                    }
                    self.releaseAllHeldKeysIfNeeded();
                    PostQuitMessage(0);
                    return 0;
                default:
                    break;
            }
            return DefWindowProcW(hwnd, msg, wParam, lParam);
        }

        void uiThreadMain() {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            HINSTANCE hInst = GetModuleHandleW(nullptr);

            WNDCLASSEXW wc{};
            wc.cbSize        = sizeof(wc);
            wc.lpfnWndProc   = &EmulatorGameInputBridge::imeBridgeWndProc;
            wc.hInstance     = hInst;
            wc.lpszClassName = IME_BRIDGE_CLASS_NAME;
            RegisterClassExW(&wc);

            HWND hwnd = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TOOLWINDOW,
                IME_BRIDGE_CLASS_NAME,
                L"",
                WS_POPUP,
                0,
                0,
                1,
                1,
                nullptr,
                nullptr,
                hInst,
                nullptr
            );
            if (hwnd != nullptr) {
                SetLayeredWindowAttributes(hwnd, 0, 1, LWA_ALPHA);
                ImmAssociateContext(hwnd, nullptr);
                imeContextEnabled_ = false;
            }

            {
                std::lock_guard lock(mutex_);
                imeHwnd_ = hwnd;
                if (hwnd == nullptr) {
                    threadRunning_ = false;
                }
            }
            readyCv_.notify_all();

            if (hwnd == nullptr) {
                return;
            }

            SetTimer(hwnd, EMU_INPUT_TIMER_ID, 50, nullptr);
            syncBridgeStateOnUiThread(hwnd, false);

            MSG msg{};
            while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }

            if (keyboardHook_ != nullptr) {
                UnhookWindowsHookEx(keyboardHook_);
                keyboardHook_ = nullptr;
            }
            {
                std::lock_guard lock(mutex_);
                imeHwnd_       = nullptr;
                threadRunning_ = false;
            }
            readyCv_.notify_all();
        }

        std::mutex                      mutex_;
        std::mutex                      threadMutex_;
        std::condition_variable         readyCv_;
        std::thread                     worker_;
        bool                            threadRunning_            = false;
        bool                            shuttingDown_             = false;
        bool                            gameInWorld_              = false;
        bool                            textInputActive_          = false;
        HWND                            targetEmuHwnd_            = nullptr;
        DWORD                           targetEmuPid_             = 0;
        HWND                            imeHwnd_                  = nullptr;
        HHOOK                           keyboardHook_             = nullptr;
        bool                            imeContextEnabled_        = false;
        bool                            imeComposing_             = false;
        wchar_t                         pendingHighSurrogate_     = 0;
        bool                            wasMouseDown_             = false;
        ULONGLONG                       lastEmuClickReleaseTick_  = 0;
        std::array<bool, 256>           heldVks_{};

        std::mutex                      eventMutex_;
        std::condition_variable         eventCv_;
        std::deque<nlohmann::json>      events_;
        std::atomic<bool>               shuttingDownFlag_{false};
    };

    void syncEmulatorInputBridgeTarget(HWND emuHwnd, DWORD emuPid) {
        EmulatorGameInputBridge::instance().updateTargetWindow(emuHwnd, emuPid);
    }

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

extern "C" void mcdk_api_emu_set_game_input_state(int game_in_world, int text_input_active) noexcept {
    try {
#ifdef _WIN32
        EmulatorStopOverlay::instance().setGameInWorld(game_in_world != 0);
        EmulatorGameInputBridge::instance().setGameInputState(game_in_world != 0, text_input_active != 0);
#else
        (void)game_in_world;
        (void)text_input_active;
#endif
    } catch (...) {
    }
}

extern "C" const char* mcdk_api_emu_wait_input_events_json(int wait_timeout_ms) noexcept {
    thread_local std::string tlsEventsJson;
    try {
#ifdef _WIN32
        tlsEventsJson = EmulatorGameInputBridge::instance().waitEventsJson(wait_timeout_ms);
#else
        (void)wait_timeout_ms;
        tlsEventsJson = "[]";
#endif
    } catch (...) {
        tlsEventsJson = "[]";
    }
    return tlsEventsJson.c_str();
}

extern "C" void mcdk_api_emu_shutdown(void) noexcept {
    try {
#ifdef _WIN32
        EmulatorGameInputBridge::instance().shutdown();
        EmulatorStopOverlay::instance().shutdown();
#endif
    } catch (...) {
    }
}
