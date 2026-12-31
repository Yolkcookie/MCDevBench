#include "window.hpp"
#include <dwmapi.h>
#include <windowsx.h>
#include <imm.h>
#include <cwchar>
#include <stdexcept>

namespace apk {
    namespace {
        constexpr wchar_t className[]        = L"NetherLink.ApkHost.Window";
        constexpr wchar_t loadingClassName[] = L"NetherLink.ApkHost.LoadingOverlay";
        constexpr UINT    updateTitle = WM_APP + 1, releaseWindow = WM_APP + 2, setGameplay = WM_APP + 3,
                          setEditing  = WM_APP + 4, setParkedMsg = WM_APP + 5, setParkedSizeMsg = WM_APP + 6,
                          refreshLoadingMsg = WM_APP + 7, toggleAltTouchMsg = WM_APP + 8;
        constexpr UINT_PTR loadingTimerId   = 0x4D43;
        constexpr DWORD   normalStyle = WS_OVERLAPPEDWINDOW | WS_CLIPSIBLINGS | WS_CLIPCHILDREN;

        // Follow the same application preference as nlk_gui. DWM owns the
        // caption colors (including high contrast), not the EGL client area.
        void applyCaptionTheme(HWND handle) {
            HIGHCONTRASTW contrast{sizeof(HIGHCONTRASTW)};
            DWORD         light = 1, size = sizeof(light);
            const BOOL    dark = SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0)
                              && !(contrast.dwFlags & HCF_HIGHCONTRASTON)
                              && RegGetValueW(
                                     HKEY_CURRENT_USER,
                                     L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                                     L"AppsUseLightTheme",
                                     RRF_RT_REG_DWORD,
                                     nullptr,
                                     &light,
                                     &size
                                 ) == ERROR_SUCCESS
                              && !light;
            if (SUCCEEDED(DwmSetWindowAttribute(handle, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark)))
                && IsWindowVisible(handle))
                RedrawWindow(handle, nullptr, nullptr, RDW_FRAME | RDW_INVALIDATE | RDW_NOCHILDREN);
        }
    } // namespace

    Window::Window(bool startParked) : parkedState(startParked) {
        std::promise<HWND> ready;
        auto               result = ready.get_future();
        ui                        = std::thread(&Window::pump, this, std::move(ready), startParked);
        hwnd                      = result.get();
        if (!hwnd) {
            ui.join();
            throw std::runtime_error("cannot create the 1280x720 Win32 window");
        }
    }
    Window::~Window() {
        // ANGLE must release its swap chain before the owner destroys the HWND.
        PostMessageW(hwnd, releaseWindow, 0, 0);
        ui.join();
    }
    bool Window::isOffscreen() const {
        if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) {
            return true;
        }
        const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        const int vw = (std::max)(800, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        RECT      rc{};
        if (!GetWindowRect(hwnd, &rc)) {
            return true;
        }
        return rc.left >= (vx + vw + 40);
    }
    void Window::setParked(bool parked) {
        if (hwnd) PostMessageW(hwnd, setParkedMsg, parked ? 1 : 0, 0);
    }
    void Window::resizeParked(int clientWidth, int clientHeight) {
        if (hwnd && clientWidth > 0 && clientHeight > 0) {
            PostMessageW(hwnd, setParkedSizeMsg, WPARAM(clientWidth), LPARAM(clientHeight));
        }
    }
    void Window::setLoadingStage(
        const wchar_t* stepBadge,
        const wchar_t* title,
        const wchar_t* detail,
        int            stepIdx,
        int            totalSteps
    ) {
        {
            std::lock_guard lk(loadingMutex_);
            const std::wstring nextBadge  = stepBadge ? stepBadge : L"";
            const std::wstring nextTitle  = title ? title : L"";
            const std::wstring nextDetail = detail ? detail : L"";
            if (loadingBadge_ == nextBadge && loadingTitle_ == nextTitle && loadingDetail_ == nextDetail
                && loadingStepIdx_ == stepIdx && loadingTotalSteps_ == totalSteps) {
                return;
            }
            loadingBadge_      = nextBadge;
            loadingTitle_      = nextTitle;
            loadingDetail_     = nextDetail;
            loadingStepIdx_    = (std::max)(1, stepIdx);
            loadingTotalSteps_ = (std::max)(1, totalSteps);
        }
        if (hwnd) {
            PostMessageW(hwnd, refreshLoadingMsg, 0, 0);
        }
    }
    void Window::markInWorld() {
        if (!inWorldState.exchange(true, std::memory_order_acq_rel) && hwnd) {
            PostMessageW(hwnd, refreshLoadingMsg, 0, 0);
        }
    }
    void Window::markOutOfWorld() {
        altTouchMode_.store(false, std::memory_order_release);
        if (inWorldState.exchange(false, std::memory_order_acq_rel) && hwnd) {
            PostMessageW(hwnd, refreshLoadingMsg, 0, 0);
        }
    }
    void Window::toggleAltTouchMode() {
        if (hwnd) {
            PostMessageW(hwnd, toggleAltTouchMsg, 0, 0);
        }
    }
    void Window::syncLoadingOverlayGeometry(HWND h) {
        if (!loadingOverlayHwnd_ || !IsWindow(loadingOverlayHwnd_)) return;
        const bool inWorldNow = inWorldState.load(std::memory_order_acquire);
        if (inWorldNow || closing.load(std::memory_order_acquire)) {
            DestroyWindow(loadingOverlayHwnd_);
            loadingOverlayHwnd_ = nullptr;
            return;
        }
        if (!h || !IsWindow(h) || isParked() || IsIconic(h) || !IsWindowVisible(h)) {
            if (IsWindowVisible(loadingOverlayHwnd_)) {
                ShowWindow(loadingOverlayHwnd_, SW_HIDE);
            }
            return;
        }
        RECT clientRc{};
        if (!GetClientRect(h, &clientRc) || clientRc.right <= 16 || clientRc.bottom <= 16) {
            if (IsWindowVisible(loadingOverlayHwnd_)) {
                ShowWindow(loadingOverlayHwnd_, SW_HIDE);
            }
            return;
        }
        POINT pt{0, 0};
        ClientToScreen(h, &pt);
        SetWindowPos(
            loadingOverlayHwnd_,
            nullptr,
            pt.x,
            pt.y,
            clientRc.right,
            clientRc.bottom,
            SWP_NOACTIVATE | SWP_NOZORDER | (IsWindowVisible(loadingOverlayHwnd_) ? 0u : SWP_SHOWWINDOW)
        );
        InvalidateRect(loadingOverlayHwnd_, nullptr, FALSE);
    }
    void Window::refreshLoadingPresentation(HWND h) {
        if (!h || !IsWindow(h)) return;
        const bool inWorldNow = inWorldState.load(std::memory_order_acquire);
        if (inWorldNow) {
            if (loadingOverlayHwnd_ && IsWindow(loadingOverlayHwnd_)) {
                DestroyWindow(loadingOverlayHwnd_);
                loadingOverlayHwnd_ = nullptr;
            }
            if (loadingTimerActive_) {
                KillTimer(h, loadingTimerId);
                loadingTimerActive_ = false;
            }
            return;
        }
        {
            std::wstring badge, title;
            {
                std::lock_guard lk(loadingMutex_);
                badge = loadingBadge_;
                title = loadingTitle_;
            }
            const unsigned elapsedSec = static_cast<unsigned>((GetTickCount64() - createdTickMs_) / 1000ULL);
            wchar_t caption[260]{};
            if (!badge.empty()) {
                swprintf_s(
                    caption,
                    L"Minecraft (APK Translator)  |  [%s] %s  |  \x5df2\x7528\x65f6 %us",
                    badge.c_str(),
                    title.c_str(),
                    elapsedSec
                );
            } else {
                swprintf_s(
                    caption,
                    L"Minecraft (APK Translator)  |  %s  |  \x5df2\x7528\x65f6 %us",
                    title.c_str(),
                    elapsedSec
                );
            }
            SetWindowTextW(h, caption);
        }
        syncLoadingOverlayGeometry(h);
        if (!firstFramePresented.load(std::memory_order_acquire) && !isParked()) {
            InvalidateRect(h, nullptr, FALSE);
        }
    }
    void Window::paintLoadingCard(HWND h, HDC targetDc) {
        RECT rc{};
        if (!GetClientRect(h, &rc) || rc.right <= 0 || rc.bottom <= 0) return;
        const int winW = rc.right - rc.left;
        const int winH = rc.bottom - rc.top;

        HDC     memDc  = CreateCompatibleDC(targetDc);
        HBITMAP memBmp = CreateCompatibleBitmap(targetDc, winW, winH);
        if (!memDc || !memBmp) {
            if (memBmp) DeleteObject(memBmp);
            if (memDc) DeleteDC(memDc);
            return;
        }
        HGDIOBJ oldBmp = SelectObject(memDc, memBmp);

        HBRUSH outerBrush = CreateSolidBrush(RGB(13, 15, 18));
        FillRect(memDc, &rc, outerBrush);
        DeleteObject(outerBrush);

        const UINT   dpi   = GetDpiForWindow(h);
        const double scale = (dpi >= 72 ? double(dpi) : 96.0) / 96.0;
        const auto   S     = [scale](int px) -> int { return int(px * scale + 0.5); };

        std::wstring badge, title, detail;
        int          stepIdx = 1, totalSteps = 4;
        {
            std::lock_guard lk(loadingMutex_);
            badge      = loadingBadge_;
            title      = loadingTitle_;
            detail     = loadingDetail_;
            stepIdx    = loadingStepIdx_;
            totalSteps = loadingTotalSteps_;
        }
        const unsigned elapsedSec = static_cast<unsigned>((GetTickCount64() - createdTickMs_) / 1000ULL);

        const int cardW    = (std::min)(winW - S(48), S(500));
        const int cardH    = S(334);
        const int cardLeft = (winW - cardW) / 2;
        const int cardTop  = (winH - cardH) / 2;
        RECT      cardRc{cardLeft, cardTop, cardLeft + cardW, cardTop + cardH};

        HBRUSH cardBrush = CreateSolidBrush(RGB(24, 27, 33));
        HPEN   cardPen   = CreatePen(PS_SOLID, 1, RGB(54, 60, 72));
        HGDIOBJ oldBrush = SelectObject(memDc, cardBrush);
        HGDIOBJ oldPen   = SelectObject(memDc, cardPen);
        RoundRect(memDc, cardRc.left, cardRc.top, cardRc.right, cardRc.bottom, S(14), S(14));
        SelectObject(memDc, oldBrush);
        SelectObject(memDc, oldPen);
        DeleteObject(cardBrush);
        DeleteObject(cardPen);

        auto makeFont = [scale](int ptHeight, int weight) -> HFONT {
            LOGFONTW lf{};
            lf.lfHeight  = -int(ptHeight * scale + 0.5);
            lf.lfWeight  = weight;
            lf.lfCharSet = DEFAULT_CHARSET;
            lf.lfQuality = CLEARTYPE_QUALITY;
            wcscpy_s(lf.lfFaceName, L"Microsoft YaHei UI");
            return CreateFontIndirectW(&lf);
        };

        HFONT badgeFont  = makeFont(12, FW_SEMIBOLD);
        HFONT titleFont  = makeFont(16, FW_SEMIBOLD);
        HFONT detailFont = makeFont(12, FW_NORMAL);
        HFONT stepFont   = makeFont(12, FW_NORMAL);
        HFONT activeFont = makeFont(12, FW_SEMIBOLD);

        SetBkMode(memDc, TRANSPARENT);
        const int padX = S(26);
        int       curY = cardTop + S(22);

        // 顶部设备标识与阶段/用时信息
        HGDIOBJ oldFont = SelectObject(memDc, badgeFont);
        SetTextColor(memDc, RGB(79, 193, 255));
        RECT topLeftRc{cardLeft + padX, curY, cardLeft + cardW - padX, curY + S(20)};
        const bool isZhLocale = (PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_CHINESE);
        const bool isParallelLane = laneCount_.load(std::memory_order_acquire) >= 2u;
        const wchar_t* engineBadge = isParallelLane
            ? (isZhLocale ? L"APK Translator \xB7 \x591a\x8def\x5e76\x884c" : L"APK Translator \xB7 Multi-Lane Parallel")
            : (isZhLocale ? L"APK Translator \xB7 \x5355\x8def\x517c\x5bb9" : L"APK Translator \xB7 Single-Lane Compatible");
        DrawTextW(memDc, engineBadge, -1, &topLeftRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);

        wchar_t metaText[96]{};
        swprintf_s(metaText, L"%s  \xB7  \x5df2\x7528\x65f6 %us", badge.c_str(), elapsedSec);
        SetTextColor(memDc, RGB(157, 165, 180));
        DrawTextW(memDc, metaText, -1, &topLeftRc, DT_RIGHT | DT_SINGLELINE | DT_VCENTER);
        curY += S(32);

        // 主阶段标题
        SelectObject(memDc, titleFont);
        SetTextColor(memDc, RGB(240, 243, 248));
        RECT titleRc{cardLeft + padX, curY, cardLeft + cardW - padX, curY + S(28)};
        DrawTextW(memDc, title.c_str(), -1, &titleRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS);
        curY += S(34);

        // 具体加载细节说明
        SelectObject(memDc, detailFont);
        SetTextColor(memDc, RGB(186, 194, 206));
        RECT detailRc{cardLeft + padX, curY, cardLeft + cardW - padX, curY + S(44)};
        DrawTextW(memDc, detail.c_str(), -1, &detailRc, DT_LEFT | DT_WORDBREAK);
        curY += S(52);

        // 动态进度条
        RECT trackRc{cardLeft + padX, curY, cardLeft + cardW - padX, curY + S(6)};
        HBRUSH trackBrush = CreateSolidBrush(RGB(42, 47, 58));
        FillRect(memDc, &trackRc, trackBrush);
        DeleteObject(trackBrush);

        const double ratio = (std::min)(0.95, (std::max)(0.14, (double(stepIdx) - 0.3) / double((std::max)(1, totalSteps))));
        const int    fillW = int((trackRc.right - trackRc.left) * ratio);
        RECT         fillRc{trackRc.left, trackRc.top, trackRc.left + fillW, trackRc.bottom};
        HBRUSH       fillBrush = CreateSolidBrush(RGB(56, 139, 253));
        FillRect(memDc, &fillRc, fillBrush);
        DeleteObject(fillBrush);
        curY += S(18);

        // 分割线
        HPEN divPen = CreatePen(PS_SOLID, 1, RGB(44, 49, 60));
        HGDIOBJ prevPen = SelectObject(memDc, divPen);
        MoveToEx(memDc, cardLeft + padX, curY, nullptr);
        LineTo(memDc, cardLeft + cardW - padX, curY);
        SelectObject(memDc, prevPen);
        DeleteObject(divPen);
        curY += S(12);

        // 完整 4 步进度清单（完全进入游戏前始终完整展示）
        static constexpr const wchar_t* kStepNames[4] = {
            L"\x89e3\x6790\x5e76\x6302\x8f7d\x5f00\x53d1\x8005 APK \x8d44\x6e90\x5305",
            L"ARM64 \x2192 x64 \x52a8\x6001\x8f6c\x8bd1\x521d\x59cb\x5316\x6e38\x620f\x5f15\x64ce",
            L"\x6ce8\x5165 ModSDK \x8c03\x8bd5\x6865\x63a5\x5e76\x52a0\x8f7d\x6d4b\x8bd5\x5b58\x6863",
            L"\x6e32\x67d3\x4e16\x754c\x753b\x9762\x5e76\x7b49\x5f85\x6e38\x620f\x754c\x9762\x5c31\x7eea",
        };
        for (int i = 0; i < 4; ++i) {
            const int curNum = i + 1;
            wchar_t rowBuf[128]{};
            if (curNum < stepIdx) {
                SelectObject(memDc, stepFont);
                SetTextColor(memDc, RGB(63, 185, 80));
                RECT iconRc{cardLeft + padX, curY, cardLeft + padX + S(20), curY + S(22)};
                DrawTextW(memDc, L"\x2713", -1, &iconRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                SetTextColor(memDc, RGB(180, 188, 200));
            } else if (curNum == stepIdx) {
                SelectObject(memDc, activeFont);
                SetTextColor(memDc, RGB(88, 166, 255));
                RECT iconRc{cardLeft + padX, curY, cardLeft + padX + S(20), curY + S(22)};
                DrawTextW(memDc, L"\x25CF", -1, &iconRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                SetTextColor(memDc, RGB(245, 248, 252));
            } else {
                SelectObject(memDc, stepFont);
                SetTextColor(memDc, RGB(110, 118, 130));
                swprintf_s(rowBuf, L"%d.", curNum);
                RECT iconRc{cardLeft + padX, curY, cardLeft + padX + S(20), curY + S(22)};
                DrawTextW(memDc, rowBuf, -1, &iconRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
            }
            RECT labelRc{cardLeft + padX + S(22), curY, cardLeft + cardW - padX, curY + S(22)};
            DrawTextW(memDc, kStepNames[i], -1, &labelRc, DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS);
            curY += S(25);
        }

        SelectObject(memDc, oldFont);
        DeleteObject(badgeFont);
        DeleteObject(titleFont);
        DeleteObject(detailFont);
        DeleteObject(stepFont);
        DeleteObject(activeFont);

        BitBlt(targetDc, 0, 0, winW, winH, memDc, 0, 0, SRCCOPY);
        SelectObject(memDc, oldBmp);
        DeleteObject(memBmp);
        DeleteDC(memDc);
    }
    void Window::applyParkedClientSize(HWND h, int clientWidth, int clientHeight) {
        if (!h || !IsWindow(h) || !isParked() || !isOffscreen()) return;
        const int targetW = (std::clamp(clientWidth, 480, 3840) + 1) & ~1;
        const int targetH = (std::clamp(clientHeight, 320, 2160) + 1) & ~1;

        RECT curClient{};
        if (GetClientRect(h, &curClient) && int(curClient.right) == targetW && int(curClient.bottom) == targetH) {
            return;
        }

        const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        const int vw = (std::max)(800, GetSystemMetrics(SM_CXVIRTUALSCREEN));

        RECT box{0, 0, targetW, targetH};
        const auto style   = DWORD(GetWindowLongPtrW(h, GWL_STYLE));
        const auto exStyle = DWORD(GetWindowLongPtrW(h, GWL_EXSTYLE));
        const UINT dpi     = GetDpiForWindow(h);
        if (!AdjustWindowRectExForDpi(&box, style, FALSE, exStyle, dpi ? dpi : GetDpiForSystem())) {
            AdjustWindowRectEx(&box, style, FALSE, exStyle);
        }
        int outerW = int(box.right - box.left);
        int outerH = int(box.bottom - box.top);
        SetWindowPos(
            h,
            HWND_BOTTOM,
            vx + vw + 160,
            vy + 80,
            outerW,
            outerH,
            SWP_NOACTIVATE | SWP_NOZORDER
        );
        RECT afterClient{}, afterOuter{};
        if (GetClientRect(h, &afterClient) && GetWindowRect(h, &afterOuter)
            && (int(afterClient.right) != targetW || int(afterClient.bottom) != targetH)) {
            outerW = int(afterOuter.right - afterOuter.left) + targetW - int(afterClient.right);
            outerH = int(afterOuter.bottom - afterOuter.top) + targetH - int(afterClient.bottom);
            SetWindowPos(
                h,
                HWND_BOTTOM,
                vx + vw + 160,
                vy + 80,
                outerW,
                outerH,
                SWP_NOACTIVATE | SWP_NOZORDER
            );
        }
    }
    void Window::applyParkedState(HWND h, bool targetParked) {
        if (!h || !IsWindow(h)) return;
        const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        const int vw = (std::max)(800, GetSystemMetrics(SM_CXVIRTUALSCREEN));

        RECT cur{};
        GetWindowRect(h, &cur);
        const int  curW      = (std::max)(480, int(cur.right - cur.left));
        const int  curH      = (std::max)(320, int(cur.bottom - cur.top));
        const bool offscreen = cur.left >= (vx + vw + 40);
        const auto curStyle  = DWORD(GetWindowLongPtrW(h, GWL_STYLE));

        if (!offscreen && !IsIconic(h) && (curStyle & WS_POPUP) == 0) {
            savedNormalRect = cur;
        }

        if (targetParked) {
            if (fullscreen) toggleFullscreen(h);
            if (touchDragging) {
                touchDragging = false;
                ReleaseCapture();
            }
            releaseMouse(h);
            if (IsIconic(h)) ShowWindow(h, SW_SHOWNOACTIVATE);
            LONG_PTR ex       = GetWindowLongPtrW(h, GWL_EXSTYLE);
            LONG_PTR targetEx = (ex & ~LONG_PTR(WS_EX_APPWINDOW)) | LONG_PTR(WS_EX_TOOLWINDOW);
            if (ex != targetEx) SetWindowLongPtrW(h, GWL_EXSTYLE, targetEx);
            SetWindowPos(
                h,
                HWND_BOTTOM,
                vx + vw + 160,
                vy + 80,
                curW,
                curH,
                SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW
            );
            parkedState.store(true, std::memory_order_release);
            syncLoadingOverlayGeometry(h);
        } else {
            parkedState.store(false, std::memory_order_release);
            if (GetWindow(h, GW_OWNER) != nullptr) {
                SetWindowLongPtrW(h, GWLP_HWNDPARENT, 0);
            }
            SetWindowRgn(h, nullptr, TRUE);
            if ((curStyle & WS_POPUP) != 0 || (curStyle & WS_CAPTION) == 0) {
                SetWindowLongPtrW(h, GWL_STYLE, LONG_PTR(normalStyle | WS_VISIBLE));
            }
            LONG_PTR ex       = GetWindowLongPtrW(h, GWL_EXSTYLE);
            LONG_PTR targetEx = (ex & ~LONG_PTR(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) | LONG_PTR(WS_EX_APPWINDOW);
            if (ex != targetEx) SetWindowLongPtrW(h, GWL_EXSTYLE, targetEx);
            int targetW = (savedNormalRect.right - savedNormalRect.left) >= 480
                            ? int(savedNormalRect.right - savedNormalRect.left)
                            : curW;
            int targetH = (savedNormalRect.bottom - savedNormalRect.top) >= 320
                            ? int(savedNormalRect.bottom - savedNormalRect.top)
                            : curH;
            RECT workArea{0, 0, 1920, 1040};
            HWND fg      = GetForegroundWindow();
            HMONITOR mon = MonitorFromWindow(fg ? fg : h, MONITOR_DEFAULTTONEAREST);
            MONITORINFO mi{sizeof(MONITORINFO)};
            if (mon && GetMonitorInfoW(mon, &mi)) workArea = mi.rcWork;
            else SystemParametersInfoW(SPI_GETWORKAREA, 0, &workArea, 0);
            const int centerX = int(workArea.left) + (std::max)(0, int(workArea.right - workArea.left - targetW) / 2);
            const int centerY = int(workArea.top) + (std::max)(0, int(workArea.bottom - workArea.top - targetH) / 2);

            if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
            ShowWindow(h, SW_SHOWNORMAL);
            // 先临时置顶再恢复常规顶层，确保从后台/屏幕外弹出时立即浮现在 VS Code 上方并获得键盘焦点
            SetWindowPos(
                h,
                HWND_TOPMOST,
                centerX,
                centerY,
                targetW,
                targetH,
                SWP_FRAMECHANGED | SWP_SHOWWINDOW
            );
            SetWindowPos(
                h,
                HWND_NOTOPMOST,
                centerX,
                centerY,
                targetW,
                targetH,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW
            );
            const DWORD fgThread  = fg ? GetWindowThreadProcessId(fg, nullptr) : 0;
            const DWORD curThread = GetCurrentThreadId();
            bool        attached  = false;
            if (fgThread && fgThread != curThread) {
                attached = AttachThreadInput(fgThread, curThread, TRUE) != FALSE;
            }
            BringWindowToTop(h);
            SetForegroundWindow(h);
            SetActiveWindow(h);
            SetFocus(h);
            if (attached) {
                AttachThreadInput(fgThread, curThread, FALSE);
            }
            InvalidateRect(h, nullptr, TRUE);
            UpdateWindow(h);
            syncLoadingOverlayGeometry(h);
        }
    }
    void Window::update(unsigned frames, unsigned fpsTenths) {
        if (frames > 0) {
            firstFramePresented.store(true, std::memory_order_release);
        }
        PostMessageW(hwnd, updateTitle, frames, fpsTenths);
    }
    int  Window::keyCode(unsigned key) {
        if (key >= 'A' && key <= 'Z') return 29 + key - 'A';
        if (key >= '0' && key <= '9') return 7 + key - '0';
        if (key >= VK_F1 && key <= VK_F12) return 131 + key - VK_F1;
        switch (key) {
        case VK_ESCAPE:
            return 111;
        case VK_SPACE:
            return 62;
        case VK_RETURN:
            return 66;
        case VK_BACK:
            return 67;
        case VK_TAB:
            return 61;
        case VK_LEFT:
            return 21;
        case VK_RIGHT:
            return 22;
        case VK_UP:
            return 19;
        case VK_DOWN:
            return 20;
        case VK_SHIFT:
        case VK_LSHIFT:
            return 59;
        case VK_RSHIFT:
            return 60;
        case VK_CONTROL:
        case VK_LCONTROL:
            return 113;
        case VK_RCONTROL:
            return 114;
        case VK_MENU:
        case VK_LMENU:
            return 57;
        case VK_RMENU:
            return 58;
        case VK_DELETE:
            return 112;
        case VK_HOME:
            return 122;
        case VK_END:
            return 123;
        case VK_PRIOR:
            return 92;
        case VK_NEXT:
            return 93;
        case VK_OEM_1:
            return 74;
        case VK_OEM_2:
            return 76;
        case VK_OEM_3:
            return 68;
        case VK_OEM_4:
            return 71;
        case VK_OEM_5:
            return 73;
        case VK_OEM_6:
            return 72;
        case VK_OEM_7:
            return 75;
        case VK_OEM_PLUS:
            return 70;
        case VK_OEM_MINUS:
            return 69;
        case VK_OEM_PERIOD:
            return 56;
        case VK_OEM_COMMA:
            return 55;
        default:
            return 0;
        }
    }

    void Window::textInput(bool enabled) { PostMessageW(hwnd, setEditing, enabled, 0); }
    void Window::gameplay(bool active) { PostMessageW(hwnd, setGameplay, active, 0); }

    void Window::clip(HWND h) {
        RECT rect{};
        if (!GetClientRect(h, &rect) || IsRectEmpty(&rect) || GetForegroundWindow() != h) {
            releaseMouse(h);
            return;
        }
        MapWindowPoints(h, nullptr, reinterpret_cast<POINT*>(&rect), 2);
        if (!ClipCursor(&rect)) releaseMouse(h);
    }
    void Window::grab(HWND h) {
        if (captured || !inGame || altTouchMode_.load(std::memory_order_acquire) || isOffscreen()
            || !IsWindowVisible(h) || GetForegroundWindow() != h)
            return;
        captured = true;
        capturedState_.store(true, std::memory_order_release);
        clip(h);
        if (!captured) return;
        if (!cursorHidden_) {
            ShowCursor(FALSE);
            cursorHidden_ = true;
        }
        SetCursor(nullptr);
        if (!rawMouse) {
            RECT r{};
            GetClientRect(h, &r);
            POINT center{r.right / 2, r.bottom / 2};
            ClientToScreen(h, &center);
            SetCursorPos(center.x, center.y);
        }
        PostMessageW(h, updateTitle, lastFrames_, lastFpsTenths_);
    }
    void Window::releaseMouse(HWND h) {
        resumeOnHud   = false;
        hasLastRawAbs = false;
        if (touchDragging) {
            touchDragging = false;
            ReleaseCapture();
        }
        const bool wasCaptured = captured;
        if (captured) {
            captured = false;
            capturedState_.store(false, std::memory_order_release);
            ClipCursor(nullptr);
        }
        if (cursorHidden_) {
            ShowCursor(TRUE);
            cursorHidden_ = false;
        }
        if (wasCaptured) {
            SetCursor(LoadCursorW(nullptr, MAKEINTRESOURCEW(32512)));
            if (h && IsWindow(h)) {
                PostMessageW(h, updateTitle, lastFrames_, lastFpsTenths_);
            }
        }
        input.push({Input::release});
    }
    void Window::applyAltTouchToggle(HWND h) {
        if (!inWorldState.load(std::memory_order_acquire) || editing || composing) return;
        const bool nextTouch = !altTouchMode_.load(std::memory_order_acquire);
        altTouchMode_.store(nextTouch, std::memory_order_release);
        if (nextTouch) {
            releaseMouse(h);
        } else {
            if (touchDragging) {
                touchDragging = false;
                ReleaseCapture();
                input.push({Input::touch, 3, 0, false, false, 0.f, 0.f});
            }
            if (inGame && !isOffscreen() && IsWindowVisible(h) && GetForegroundWindow() == h) {
                grab(h);
            }
        }
        PostMessageW(h, updateTitle, lastFrames_, lastFpsTenths_);
    }
    void Window::toggleFullscreen(HWND h) {
        if (!fullscreen) {
            MONITORINFO monitor{sizeof(MONITORINFO)};
            if (!GetWindowPlacement(h, &placement)
                || !GetMonitorInfoW(MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST), &monitor))
                return;
            fullscreen = true;
            SetWindowLongPtrW(h, GWL_STYLE, WS_POPUP | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN);
            auto& r = monitor.rcMonitor;
            SetWindowPos(
                h,
                HWND_TOP,
                r.left,
                r.top,
                r.right - r.left,
                r.bottom - r.top,
                SWP_FRAMECHANGED | SWP_NOACTIVATE
            );
        } else {
            fullscreen = false;
            SetWindowLongPtrW(h, GWL_STYLE, normalStyle | WS_VISIBLE);
            SetWindowPlacement(h, &placement);
            SetWindowPos(
                h,
                nullptr,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
            );
        }
        if (captured) clip(h);
    }

    void Window::onInput(HWND h, UINT msg, WPARAM w, LPARAM l) {
        if (msg == WM_KEYDOWN || msg == WM_KEYUP || msg == WM_SYSKEYDOWN || msg == WM_SYSKEYUP) {
            const bool down = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
            auto       scan = int((l >> 16) & 0xff);
            // 还原开启中文输入法（TSF/IME）时被改写为 VK_PROCESSKEY (0xE5) 的真实物理按键
            if (w == VK_PROCESSKEY) {
                UINT recovered = editing ? 0 : ImmGetVirtualKey(h);
                if ((!recovered || recovered == VK_PROCESSKEY) && scan) {
                    recovered = MapVirtualKeyW(UINT(scan), MAPVK_VSC_TO_VK_EX);
                }
                if (recovered && recovered != VK_PROCESSKEY) {
                    w = recovered;
                }
            }
            const bool isRepeat = down && ((l & (1ll << 30)) != 0);
            const bool extended = (l & 0x01000000) != 0;
            if (w == VK_SHIFT && scan == 54) w = VK_RSHIFT;
            if (w == VK_CONTROL && extended) w = VK_RCONTROL;
            if (w == VK_MENU) w = extended ? VK_RMENU : VK_LMENU;

            // 世界内按 Alt（或 F8 兜底快捷键）立即切换「键鼠模式 ↔ 触控模式」，并吞掉裸 Alt 防止干扰游戏内部状态
            if ((w == VK_LMENU || w == VK_RMENU || w == VK_F8) && inWorldState.load(std::memory_order_acquire)
                && !editing && !composing) {
                if (down && !isRepeat) {
                    applyAltTouchToggle(h);
                }
                return;
            }

            if (isRepeat) {
                if (!editing || (w != VK_BACK && w != VK_DELETE && w != VK_LEFT && w != VK_RIGHT)) return;
            }
            if (w == VK_ESCAPE && down) {
                if (captured) releaseMouse(h);
            }
            if (!scan) scan = int(MapVirtualKeyW(UINT(w), MAPVK_VK_TO_VSC) & 0xff);
            if (auto key = keyCode(unsigned(w))) {
                // Set 1 and Linux evdev coincide for the ordinary letter/number rows.
                if (extended) switch (w) {
                    case VK_LEFT:
                        scan = 105;
                        break;
                    case VK_RIGHT:
                        scan = 106;
                        break;
                    case VK_UP:
                        scan = 103;
                        break;
                    case VK_DOWN:
                        scan = 108;
                        break;
                    case VK_RCONTROL:
                        scan = 97;
                        break;
                    case VK_RMENU:
                        scan = 100;
                        break;
                    case VK_DELETE:
                        scan = 111;
                        break;
                    case VK_HOME:
                        scan = 102;
                        break;
                    case VK_END:
                        scan = 107;
                        break;
                    case VK_PRIOR:
                        scan = 104;
                        break;
                    case VK_NEXT:
                        scan = 109;
                        break;
                    }
                input.push({Input::key, key, scan, down});
            }
            return;
        }
        if (msg == WM_INPUT) {
            if (!captured || !rawMouse || GetForegroundWindow() != h || GET_RAWINPUT_CODE_WPARAM(w) != RIM_INPUT)
                return;
            alignas(RAWINPUT) BYTE rawBuf[256]{};
            UINT                   bytes  = sizeof(rawBuf);
            const UINT             copied = GetRawInputData(
                reinterpret_cast<HRAWINPUT>(l),
                RID_INPUT,
                rawBuf,
                &bytes,
                sizeof(RAWINPUTHEADER)
            );
            if (copied == UINT(-1) || copied < sizeof(RAWINPUTHEADER) + 20) return;
            const auto* data = reinterpret_cast<const RAWINPUT*>(rawBuf);
            if (data->header.dwType != RIM_TYPEMOUSE) return;
            const auto& mouse = data->data.mouse;
            if (mouse.usFlags & MOUSE_MOVE_ABSOLUTE) {
                const POINT cur{mouse.lLastX, mouse.lLastY};
                if (hasLastRawAbs) {
                    const LONG dx = cur.x - lastRawAbs.x;
                    const LONG dy = cur.y - lastRawAbs.y;
                    if (dx || dy) {
                        input.push({Input::move, 0, 0, false, true, float(dx) * 0.05f, float(dy) * 0.05f});
                    }
                }
                lastRawAbs    = cur;
                hasLastRawAbs = true;
            } else if (mouse.lLastX || mouse.lLastY) {
                hasLastRawAbs = false;
                input.push({Input::move, 0, 0, false, true, float(mouse.lLastX), float(mouse.lLastY)});
            }
            return;
        }
        POINT pos{GET_X_LPARAM(l), GET_Y_LPARAM(l)};
        if (msg == WM_MOUSEWHEEL) ScreenToClient(h, &pos);

        if ((msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN) && !isOffscreen()
            && IsWindowVisible(h)) {
            if (GetForegroundWindow() != h) {
                SetForegroundWindow(h);
            }
            if (GetFocus() != h) {
                SetFocus(h);
            }
        }

        // 三态指针路由：
        // 1) 未进入世界（大厅态）或用户已按 Alt 开启触控模式 -> 发送原生 Android 触摸屏手势（SOURCE_TOUCHSCREEN）；
        // 2) 世界内键鼠模式 -> HUD 下自动锁定准星走相对鼠标（SOURCE_MOUSE_RELATIVE，首击不吞直接触发挖方块），
        //    打开背包/箱子/暂停/模组 UI 时保持自由桌面鼠标（SOURCE_MOUSE，支持悬停高亮与零延迟点击，避免 Mouse<->Touch UI 重排卡顿）。
        const bool useTouchProtocol =
            !inWorldState.load(std::memory_order_acquire) || altTouchMode_.load(std::memory_order_acquire);
        if (useTouchProtocol) {
            if (msg == WM_LBUTTONDOWN) {
                touchDragging = true;
                SetCapture(h);
                input.push({Input::touch, 0, 0, true, false, float(pos.x), float(pos.y)});
                return;
            }
            if (msg == WM_MOUSEMOVE) {
                if (touchDragging) {
                    if (w & MK_LBUTTON) {
                        input.push({Input::touch, 2, 0, true, false, float(pos.x), float(pos.y)});
                    } else {
                        touchDragging = false;
                        ReleaseCapture();
                        input.push({Input::touch, 1, 0, false, false, float(pos.x), float(pos.y)});
                    }
                }
                return;
            }
            if (msg == WM_LBUTTONUP) {
                if (touchDragging) {
                    touchDragging = false;
                    ReleaseCapture();
                }
                input.push({Input::touch, 1, 0, false, false, float(pos.x), float(pos.y)});
                return;
            }
            return;
        }

        if (!captured && msg == WM_LBUTTONDOWN && inGame && !isOffscreen() && IsWindowVisible(h)
            && GetForegroundWindow() == h) {
            grab(h);
        }

        Input e{Input::move, 0, 0, false, captured, float(pos.x), float(pos.y)};
        if (msg == WM_MOUSEMOVE) {
            if (captured) {
                if (rawMouse) return;
                RECT rect{};
                GetClientRect(h, &rect);
                POINT center{rect.right / 2, rect.bottom / 2};
                e.x -= center.x;
                e.y -= center.y;
                if (!e.x && !e.y) return;
                ClientToScreen(h, &center);
                SetCursorPos(center.x, center.y);
            }
        } else if (msg == WM_MOUSEWHEEL) {
            e.kind   = Input::wheel;
            e.scroll = float(GET_WHEEL_DELTA_WPARAM(w)) / WHEEL_DELTA;
        } else {
            if (!captured) {
                input.push({Input::move, 0, 0, false, false, float(pos.x), float(pos.y)});
            }
            e.kind = Input::button;
            e.code = (msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP) ? 1
                   : (msg == WM_RBUTTONDOWN || msg == WM_RBUTTONUP) ? 2
                                                                    : 4;
            e.down = msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN;
        }
        if (captured && e.kind != Input::move) e.x = e.y = 0;
        input.push(e);
    }
    LRESULT CALLBACK Window::proc(HWND h, UINT msg, WPARAM w, LPARAM l) {
        if (msg == WM_NCCREATE) {
            auto info = reinterpret_cast<CREATESTRUCTW*>(l);
            SetWindowLongPtrW(h, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(info->lpCreateParams));
        }
        auto self = reinterpret_cast<Window*>(GetWindowLongPtrW(h, GWLP_USERDATA));
        if (!self) return DefWindowProcW(h, msg, w, l);
        switch (msg) {
        case setParkedMsg:
            self->applyParkedState(h, w != 0);
            return 0;
        case setParkedSizeMsg:
            self->applyParkedClientSize(h, int(w), int(l));
            return 0;
        case refreshLoadingMsg:
            self->refreshLoadingPresentation(h);
            return 0;
        case toggleAltTouchMsg:
            self->applyAltTouchToggle(h);
            return 0;
        case WM_SYSCOMMAND:
            if ((w & 0xFFF0u) == SC_KEYMENU) {
                if (l == LPARAM(VK_SPACE)) {
                    self->releaseMouse(h);
                    break;
                }
                return 0;
            }
            break;
        case WM_TIMER:
            if (w == loadingTimerId) {
                self->refreshLoadingPresentation(h);
                return 0;
            }
            break;
        case setEditing:
            if (self->editing != bool(w)) {
                self->editing   = bool(w);
                self->composing = false;
                // Only associate the window's own input context while editing.
                // Otherwise a Chinese IME could consume WASD before it reaches the game.
                if (self->editing) ImmAssociateContextEx(h, nullptr, IACE_DEFAULT);
                else ImmAssociateContext(h, nullptr);
            }
            return 0;
        case WM_IME_STARTCOMPOSITION:
            self->composing = self->editing;
            break;
        case WM_IME_ENDCOMPOSITION:
            self->composing = false;
            break;
        case setGameplay: {
            self->inGame = w != 0;
            if (!self->inGame) {
                if (self->captured) {
                    self->releaseMouse(h);
                    self->resumeOnHud = true;
                }
            } else if (!self->altTouchMode_.load(std::memory_order_acquire)) {
                if (self->resumeOnHud || (!self->isOffscreen() && IsWindowVisible(h) && GetForegroundWindow() == h)) {
                    self->resumeOnHud = false;
                    self->grab(h);
                }
            }
            return 0;
        }
        case WM_SETFOCUS:
            self->input.push({Input::focus, 1});
            if (self->inGame && !self->captured && !self->altTouchMode_.load(std::memory_order_acquire)
                && !self->isOffscreen() && IsWindowVisible(h) && GetForegroundWindow() == h) {
                self->grab(h);
            }
            break;
        case WM_KILLFOCUS:
            self->composing          = false;
            self->swallowAltEnterUp_ = false;
            self->releaseMouse(h);
            self->input.push({Input::focus, 0});
            break;
        case WM_ACTIVATE:
            if (LOWORD(w) == WA_INACTIVE) self->releaseMouse(h);
            break;
        case WM_CANCELMODE:
        case WM_ENTERSIZEMOVE:
        case WM_ENTERMENULOOP:
            self->releaseMouse(h);
            break;
        case WM_SIZE:
            if (w == SIZE_MINIMIZED) {
                self->releaseMouse(h);
                self->syncLoadingOverlayGeometry(h);
                break;
            }
            if (LOWORD(l) && HIWORD(l)) self->input.push({Input::resize, LOWORD(l), HIWORD(l)});
            if (self->captured) self->clip(h);
            self->syncLoadingOverlayGeometry(h);
            break;
        case WM_MOVE:
            if (self->captured) self->clip(h);
            self->syncLoadingOverlayGeometry(h);
            break;
        case WM_GETMINMAXINFO: {
            auto info            = reinterpret_cast<MINMAXINFO*>(l);
            info->ptMinTrackSize = {480, 320};
            info->ptMaxTrackSize = {4096, 4096};
            return 0;
        }
        case WM_DPICHANGED:
            if (!self->fullscreen) {
                auto r = reinterpret_cast<RECT*>(l);
                SetWindowPos(
                    h,
                    nullptr,
                    r->left,
                    r->top,
                    r->right - r->left,
                    r->bottom - r->top,
                    SWP_NOACTIVATE | SWP_NOZORDER
                );
            }
            return 0;
        case WM_SETCURSOR:
            if (self->captured && LOWORD(l) == HTCLIENT) {
                SetCursor(nullptr);
                return TRUE;
            }
            break;
        case WM_INPUT:
            self->onInput(h, msg, w, l);
            break; // DefWindowProc releases the raw input packet.
        case WM_CHAR:
            if (self->editing && w >= 32 && w <= 0xffff && w != 127)
                self->input.push({Input::character, int(w)});
            return 0;
        case WM_SYSCHAR:
            if (w == VK_RETURN && ((l & (1ll << 29)) != 0)) return 0;
            break;
        case WM_SYSKEYDOWN:
            if (self->composing) break;
            if (w == VK_RETURN && ((l & (1ll << 29)) != 0)) {
                if (!(l & (1ll << 30))) self->toggleFullscreen(h);
                self->swallowAltEnterUp_ = true;
                return 0;
            }
            if (w == VK_F4 || w == VK_TAB || w == VK_SPACE) break;
            self->onInput(h, msg, w, l);
            return 0;
        case WM_SYSKEYUP:
            if (w == VK_RETURN && self->swallowAltEnterUp_) {
                self->swallowAltEnterUp_ = false;
                return 0;
            }
            if (w == VK_F4 || w == VK_TAB || w == VK_SPACE) break;
            self->onInput(h, msg, w, l);
            return 0;
        case WM_KEYDOWN:
            if (self->composing) break; // Enter/Esc select or cancel the IME candidate first.
            // Host-only shortcut: never synthesize a game key for F11.
            if (w == VK_F11) {
                if (!(l & (1ll << 30))) self->toggleFullscreen(h);
                return 0;
            }
            [[fallthrough]];
        case WM_KEYUP:
            if (w == VK_RETURN && self->swallowAltEnterUp_) {
                self->swallowAltEnterUp_ = false;
                return 0;
            }
            if (w == VK_F11) return 0;
            [[fallthrough]];
        case WM_LBUTTONDOWN:
        case WM_LBUTTONUP:
        case WM_RBUTTONDOWN:
        case WM_RBUTTONUP:
        case WM_MBUTTONDOWN:
        case WM_MBUTTONUP:
        case WM_MOUSEWHEEL:
        case WM_MOUSEMOVE:
            self->onInput(h, msg, w, l);
            return 0;
        case WM_SETTINGCHANGE:
        case WM_THEMECHANGED:
        case WM_DWMCOLORIZATIONCOLORCHANGED:
            applyCaptionTheme(h);
            break;
        case WM_CLOSE:
            self->releaseMouse(h);
            self->closing = true;
            if (self->loadingOverlayHwnd_ && IsWindow(self->loadingOverlayHwnd_)) {
                ShowWindow(self->loadingOverlayHwnd_, SW_HIDE);
            }
            ShowWindow(h, SW_HIDE);
            return 0;
        case releaseWindow:
            if (self->loadingOverlayHwnd_ && IsWindow(self->loadingOverlayHwnd_)) {
                DestroyWindow(self->loadingOverlayHwnd_);
                self->loadingOverlayHwnd_ = nullptr;
            }
            DestroyWindow(h);
            return 0;
        case WM_DESTROY:
            if (self->loadingOverlayHwnd_ && IsWindow(self->loadingOverlayHwnd_)) {
                DestroyWindow(self->loadingOverlayHwnd_);
                self->loadingOverlayHwnd_ = nullptr;
            }
            if (self->loadingTimerActive_) {
                KillTimer(h, loadingTimerId);
                self->loadingTimerActive_ = false;
            }
            self->releaseMouse(h);
            self->closing = true;
            PostQuitMessage(0);
            return 0;
        case WM_MOUSEACTIVATE:
            SetFocus(h);
            return MA_ACTIVATE;
        case WM_CAPTURECHANGED:
            if (self->touchDragging && reinterpret_cast<HWND>(l) != h) {
                self->touchDragging = false;
                self->input.push({Input::touch, 3, 0, false, false, 0.f, 0.f});
            }
            return 0;
        case WM_PAINT: {
            if (!self->firstFramePresented.load(std::memory_order_acquire)) {
                PAINTSTRUCT ps{};
                HDC         hdc = BeginPaint(h, &ps);
                if (hdc) {
                    self->paintLoadingCard(h, hdc);
                }
                EndPaint(h, &ps);
                return 0;
            }
            ValidateRect(h, nullptr);
            return 0;
        }
        case updateTitle: {
            self->lastFrames_    = unsigned(w);
            self->lastFpsTenths_ = unsigned(l);
            if (!self->inWorldState.load(std::memory_order_acquire)) {
                self->refreshLoadingPresentation(h);
                return 0;
            }
            RECT area{};
            GetClientRect(h, &area);
            const bool altTouch = self->altTouchMode_.load(std::memory_order_acquire);
            wchar_t title[200]{};
            swprintf_s(
                title,
                L"Minecraft (APK Translator)  |  %ld x %ld  |  %s  |  %u.%u FPS  |  frame %u",
                area.right,
                area.bottom,
                self->editing    ? L"Editing text"
                : altTouch       ? L"[Touch | Alt: KB+Mouse]"
                : self->captured ? L"[KB+Mouse | Alt: Touch \xB7 Esc: release]"
                                 : L"[KB+Mouse | Click or Alt: Touch]",
                unsigned(l) / 10,
                unsigned(l) % 10,
                unsigned(w)
            );
            SetWindowTextW(h, title);
            return 0;
        }
        case WM_ERASEBKGND:
            return 1;
        }
        return DefWindowProcW(h, msg, w, l);
    }
    LRESULT CALLBACK Window::loadingOverlayProc(HWND ov, UINT msg, WPARAM w, LPARAM l) {
        if (msg == WM_NCCREATE) {
            auto info = reinterpret_cast<CREATESTRUCTW*>(l);
            SetWindowLongPtrW(ov, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(info->lpCreateParams));
        }
        auto self = reinterpret_cast<Window*>(GetWindowLongPtrW(ov, GWLP_USERDATA));
        if (!self) return DefWindowProcW(ov, msg, w, l);
        switch (msg) {
        case WM_NCHITTEST:
            return HTTRANSPARENT;
        case WM_MOUSEACTIVATE:
            return MA_NOACTIVATE;
        case WM_ERASEBKGND:
            return 1;
        case WM_PAINT: {
            PAINTSTRUCT ps{};
            HDC         hdc = BeginPaint(ov, &ps);
            if (hdc) {
                self->paintLoadingCard(ov, hdc);
            }
            EndPaint(ov, &ps);
            return 0;
        }
        }
        return DefWindowProcW(ov, msg, w, l);
    }

    void Window::pump(std::promise<HWND> ready, bool initialParked) {
        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        WNDCLASSW cls{};
        cls.lpfnWndProc   = proc;
        cls.hInstance     = GetModuleHandleW(nullptr);
        cls.lpszClassName = className;
        cls.hCursor       = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        if (!RegisterClassW(&cls)) {
            ready.set_value(nullptr);
            return;
        }
        WNDCLASSW ovCls{};
        ovCls.lpfnWndProc   = loadingOverlayProc;
        ovCls.hInstance     = cls.hInstance;
        ovCls.lpszClassName = loadingClassName;
        ovCls.hCursor       = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        RegisterClassW(&ovCls);
        constexpr DWORD style = normalStyle;
        RECT            rect{0, 0, 1280, 720};
        HWND            h = nullptr;
        if (AdjustWindowRectExForDpi(&rect, style, FALSE, 0, GetDpiForSystem())) {
            h = CreateWindowExW(
                initialParked ? WS_EX_TOOLWINDOW : 0,
                className,
                L"Minecraft (APK Translator)  |  Loading...",
                style,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                rect.right - rect.left,
                rect.bottom - rect.top,
                nullptr,
                nullptr,
                cls.hInstance,
                this
            );
        }
        if (h) {
            RECT client{}, outer{};
            GetClientRect(h, &client);
            GetWindowRect(h, &outer);
            const int winW = outer.right - outer.left + 1280 - client.right;
            const int winH = outer.bottom - outer.top + 720 - client.bottom;
            savedNormalRect = {outer.left, outer.top, outer.left + winW, outer.top + winH};
            SetWindowPos(
                h,
                nullptr,
                0,
                0,
                winW,
                winH,
                SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE
            );
            RAWINPUTDEVICE device{1, 2, 0, h};
            rawMouse = RegisterRawInputDevices(&device, 1, sizeof(device)) != FALSE;
            ImmAssociateContext(h, nullptr);
            applyCaptionTheme(h);
            loadingOverlayHwnd_ = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                loadingClassName,
                L"",
                WS_POPUP,
                0,
                0,
                1280,
                720,
                h,
                nullptr,
                cls.hInstance,
                this
            );
            if (loadingOverlayHwnd_) {
                SetLayeredWindowAttributes(loadingOverlayHwnd_, 0, 255, LWA_ALPHA);
            }
            loadingTimerActive_ = SetTimer(h, loadingTimerId, 500, nullptr) != 0;
            if (initialParked) {
                applyParkedState(h, true);
            } else {
                // 先用 SW_HIDE 消耗父进程可能遗留的 STARTUPINFO 首次 ShowWindow 覆盖标志，再居中激活展示
                ShowWindow(h, SW_HIDE);
                applyParkedState(h, false);
            }
            refreshLoadingPresentation(h);
        }
        ready.set_value(h);
        if (h) {
            MSG msg{};
            while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        if (rawMouse) {
            RAWINPUTDEVICE device{1, 2, RIDEV_REMOVE, nullptr};
            RegisterRawInputDevices(&device, 1, sizeof(device));
        }
        UnregisterClassW(loadingClassName, cls.hInstance);
        UnregisterClassW(className, cls.hInstance);
    }
} // namespace apk
