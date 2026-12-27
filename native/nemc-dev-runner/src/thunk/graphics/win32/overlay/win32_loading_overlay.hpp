// SPDX-License-Identifier: Apache-2.0
// Owned GDI loading progress card overlay for standalone Win32 desktop window before entering 3D world.
#pragma once

#ifdef _WIN32

#include <windows.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cwchar>
#include <mutex>
#include <string>

namespace nemc::thunk::graphics::detail {

class Win32LoadingOverlay {
public:
    void SetEnabled(bool enabled) noexcept {
        enabled_.store(enabled, std::memory_order_release);
    }

    void SetStage(const wchar_t* badge, const wchar_t* title, const wchar_t* detail,
                  int step_idx = 1, int total_steps = 4) {
        std::lock_guard lk(mu_);
        const std::wstring nb = badge ? badge : L"";
        const std::wstring nt = title ? title : L"";
        const std::wstring nd = detail ? detail : L"";
        if (badge_ == nb && title_ == nt && detail_ == nd &&
            step_idx_ == step_idx && total_steps_ == total_steps) {
            return;
        }
        badge_ = nb;
        title_ = nt;
        detail_ = nd;
        step_idx_ = std::max(1, step_idx);
        total_steps_ = std::max(1, total_steps);
        dirty_.store(true, std::memory_order_release);
    }

    void MarkInWorld() noexcept {
        in_world_.store(true, std::memory_order_release);
    }

    [[nodiscard]] bool IsInWorld() const noexcept {
        return in_world_.load(std::memory_order_acquire);
    }

    void SyncOnUiThread(HWND owner, bool parked, bool closing) noexcept {
        if (!enabled_.load(std::memory_order_acquire)) return;
        if (in_world_.load(std::memory_order_acquire) || closing) {
            DestroyOnUiThread();
            return;
        }
        if (!owner || !::IsWindow(owner) || parked || ::IsIconic(owner) || !::IsWindowVisible(owner)) {
            if (overlay_hwnd_ && ::IsWindowVisible(overlay_hwnd_)) {
                ::ShowWindow(overlay_hwnd_, SW_HIDE);
            }
            return;
        }
        if (!overlay_hwnd_ || !::IsWindow(overlay_hwnd_)) {
            EnsureCreatedOnUiThread(owner);
        }
        if (!overlay_hwnd_) return;

        RECT cr{};
        if (!::GetClientRect(owner, &cr) || cr.right <= 16 || cr.bottom <= 16) {
            if (::IsWindowVisible(overlay_hwnd_)) ::ShowWindow(overlay_hwnd_, SW_HIDE);
            return;
        }
        POINT pt{0, 0};
        ::ClientToScreen(owner, &pt);
        const bool was_vis = ::IsWindowVisible(overlay_hwnd_) != FALSE;
        const bool geom_changed = (pt.x != last_x_ || pt.y != last_y_ ||
                                   cr.right != last_w_ || cr.bottom != last_h_ || !was_vis);
        if (geom_changed) {
            last_x_ = pt.x; last_y_ = pt.y; last_w_ = cr.right; last_h_ = cr.bottom;
            ::SetWindowPos(overlay_hwnd_, nullptr, pt.x, pt.y, cr.right, cr.bottom,
                           SWP_NOACTIVATE | SWP_NOZORDER | (was_vis ? 0U : SWP_SHOWWINDOW));
            dirty_.store(true, std::memory_order_release);
        }

        const ULONGLONG now_ms = ::GetTickCount64();
        const unsigned elapsed_sec = static_cast<unsigned>((now_ms - created_ms_) / 1000ULL);
        if (elapsed_sec != last_sec_) {
            last_sec_ = elapsed_sec;
            dirty_.store(true, std::memory_order_release);
            UpdateOwnerCaptionOnUiThread(owner, elapsed_sec);
        }
        if (dirty_.exchange(false, std::memory_order_acq_rel)) {
            UpdateOwnerCaptionOnUiThread(owner, elapsed_sec);
            ::InvalidateRect(overlay_hwnd_, nullptr, FALSE);
        }
    }

    void DestroyOnUiThread() noexcept {
        if (overlay_hwnd_ && ::IsWindow(overlay_hwnd_)) {
            ::DestroyWindow(overlay_hwnd_);
        }
        overlay_hwnd_ = nullptr;
    }

private:
    static LRESULT CALLBACK OverlayProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
        auto* self = reinterpret_cast<Win32LoadingOverlay*>(::GetWindowLongPtrW(h, GWLP_USERDATA));
        if (msg == WM_NCCREATE) {
            const auto* cs = reinterpret_cast<const CREATESTRUCTW*>(lp);
            ::SetWindowLongPtrW(h, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
            return TRUE;
        }
        if (msg == WM_NCHITTEST) return HTTRANSPARENT;
        if (msg == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
        if (msg == WM_ERASEBKGND) return 1;
        if (msg == WM_PAINT && self) {
            PAINTSTRUCT ps{};
            HDC dc = ::BeginPaint(h, &ps);
            self->PaintCard(h, dc);
            ::EndPaint(h, &ps);
            return 0;
        }
        return ::DefWindowProcW(h, msg, wp, lp);
    }

    void EnsureCreatedOnUiThread(HWND owner) noexcept {
        HINSTANCE inst = ::GetModuleHandleW(nullptr);
        constexpr wchar_t kCls[] = L"NemcDevRunner.LoadingOverlay";
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.lpfnWndProc = &OverlayProc;
        wc.hInstance = inst;
        wc.hCursor = ::LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        wc.lpszClassName = kCls;
        (void)::RegisterClassExW(&wc);

        overlay_hwnd_ = ::CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT,
            kCls, L"", WS_POPUP, 0, 0, 64, 64, owner, nullptr, inst, this);
    }

    void UpdateOwnerCaptionOnUiThread(HWND owner, unsigned elapsed_sec) noexcept {
        std::wstring badge, title;
        {
            std::lock_guard lk(mu_);
            badge = badge_;
            title = title_;
        }
        wchar_t caption[260]{};
        if (!badge.empty()) {
            swprintf_s(caption, L"Minecraft (NEMC-Dev-Runner)  |  [%s] %s  |  \x5df2\x7528\x65f6 %us",
                       badge.c_str(), title.c_str(), elapsed_sec);
        } else {
            swprintf_s(caption, L"Minecraft (NEMC-Dev-Runner)  |  %s  |  \x5df2\x7528\x65f6 %us",
                       title.c_str(), elapsed_sec);
        }
        ::SetWindowTextW(owner, caption);
    }

    void PaintCard(HWND h, HDC target_dc) noexcept {
        RECT rc{};
        if (!::GetClientRect(h, &rc) || rc.right <= 0 || rc.bottom <= 0) return;
        const int win_w = rc.right - rc.left;
        const int win_h = rc.bottom - rc.top;

        HDC mem_dc = ::CreateCompatibleDC(target_dc);
        HBITMAP mem_bmp = ::CreateCompatibleBitmap(target_dc, win_w, win_h);
        if (!mem_dc || !mem_bmp) {
            if (mem_bmp) ::DeleteObject(mem_bmp);
            if (mem_dc) ::DeleteDC(mem_dc);
            return;
        }
        HGDIOBJ old_bmp = ::SelectObject(mem_dc, mem_bmp);
        HBRUSH outer_br = ::CreateSolidBrush(RGB(13, 15, 18));
        ::FillRect(mem_dc, &rc, outer_br);
        ::DeleteObject(outer_br);

        UINT dpi = 96U;
        if (HMODULE u32 = ::GetModuleHandleW(L"user32.dll")) {
            using GetDpiFn = UINT(WINAPI*)(HWND);
            const FARPROC raw = ::GetProcAddress(u32, "GetDpiForWindow");
            GetDpiFn fn = nullptr;
            std::memcpy(&fn, &raw, sizeof(fn));
            if (fn) { const UINT d = fn(h); if (d >= 72U) dpi = d; }
        }
        const double scale = static_cast<double>(dpi) / 96.0;
        const auto S = [scale](int px) -> int { return static_cast<int>(px * scale + 0.5); };

        std::wstring badge, title, detail;
        int step_idx = 1, total_steps = 4;
        {
            std::lock_guard lk(mu_);
            badge = badge_; title = title_; detail = detail_;
            step_idx = step_idx_; total_steps = total_steps_;
        }
        const unsigned elapsed_sec = static_cast<unsigned>((::GetTickCount64() - created_ms_) / 1000ULL);

        const int card_w = std::min(win_w - S(48), S(500));
        const int card_h = S(334);
        const int card_l = (win_w - card_w) / 2;
        const int card_t = (win_h - card_h) / 2;
        HBRUSH card_br = ::CreateSolidBrush(RGB(24, 27, 33));
        HPEN card_pen = ::CreatePen(PS_SOLID, 1, RGB(54, 60, 72));
        HGDIOBJ ob = ::SelectObject(mem_dc, card_br);
        HGDIOBJ op = ::SelectObject(mem_dc, card_pen);
        ::RoundRect(mem_dc, card_l, card_t, card_l + card_w, card_t + card_h, S(14), S(14));
        ::SelectObject(mem_dc, ob); ::SelectObject(mem_dc, op);
        ::DeleteObject(card_br); ::DeleteObject(card_pen);

        auto make_font = [scale](int pt_h, int weight) -> HFONT {
            LOGFONTW lf{};
            lf.lfHeight = -static_cast<int>(pt_h * scale + 0.5);
            lf.lfWeight = weight;
            lf.lfCharSet = DEFAULT_CHARSET;
            lf.lfQuality = CLEARTYPE_QUALITY;
            wcscpy_s(lf.lfFaceName, L"Microsoft YaHei UI");
            return ::CreateFontIndirectW(&lf);
        };
        HFONT f_badge = make_font(12, FW_SEMIBOLD);
        HFONT f_title = make_font(16, FW_SEMIBOLD);
        HFONT f_detail = make_font(12, FW_NORMAL);
        HFONT f_step = make_font(12, FW_NORMAL);
        HFONT f_active = make_font(12, FW_SEMIBOLD);

        ::SetBkMode(mem_dc, TRANSPARENT);
        const int pad_x = S(26);
        int cur_y = card_t + S(22);
        HGDIOBJ old_f = ::SelectObject(mem_dc, f_badge);
        ::SetTextColor(mem_dc, RGB(79, 193, 255));
        RECT top_rc{card_l + pad_x, cur_y, card_l + card_w - pad_x, cur_y + S(20)};
        const bool is_zh = (PRIMARYLANGID(::GetUserDefaultUILanguage()) == LANG_CHINESE);
        const wchar_t* nemc_badge = is_zh
            ? L"APK Translator \xB7 \x865a\x62df\x5185\x5b58\x6620\x5c04"
            : L"APK Translator \xB7 Virtual Memory Mapping";
        ::DrawTextW(mem_dc, nemc_badge, -1, &top_rc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);

        wchar_t meta[96]{};
        swprintf_s(meta, L"%s  \xB7  \x5df2\x7528\x65f6 %us", badge.c_str(), elapsed_sec);
        ::SetTextColor(mem_dc, RGB(157, 165, 180));
        ::DrawTextW(mem_dc, meta, -1, &top_rc, DT_RIGHT | DT_SINGLELINE | DT_VCENTER);
        cur_y += S(32);

        ::SelectObject(mem_dc, f_title);
        ::SetTextColor(mem_dc, RGB(240, 243, 248));
        RECT title_rc{card_l + pad_x, cur_y, card_l + card_w - pad_x, cur_y + S(28)};
        ::DrawTextW(mem_dc, title.c_str(), -1, &title_rc, DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS);
        cur_y += S(34);

        ::SelectObject(mem_dc, f_detail);
        ::SetTextColor(mem_dc, RGB(186, 194, 206));
        RECT det_rc{card_l + pad_x, cur_y, card_l + card_w - pad_x, cur_y + S(44)};
        ::DrawTextW(mem_dc, detail.c_str(), -1, &det_rc, DT_LEFT | DT_WORDBREAK);
        cur_y += S(52);

        RECT track_rc{card_l + pad_x, cur_y, card_l + card_w - pad_x, cur_y + S(6)};
        HBRUSH track_br = ::CreateSolidBrush(RGB(42, 47, 58));
        ::FillRect(mem_dc, &track_rc, track_br);
        ::DeleteObject(track_br);
        const double ratio = std::min(0.95, std::max(0.14, (double(step_idx) - 0.3) / double(std::max(1, total_steps))));
        RECT fill_rc{track_rc.left, track_rc.top, track_rc.left + int((track_rc.right - track_rc.left) * ratio), track_rc.bottom};
        HBRUSH fill_br = ::CreateSolidBrush(RGB(56, 139, 253));
        ::FillRect(mem_dc, &fill_rc, fill_br);
        ::DeleteObject(fill_br);
        cur_y += S(18);

        HPEN div_pen = ::CreatePen(PS_SOLID, 1, RGB(44, 49, 60));
        HGDIOBJ pp = ::SelectObject(mem_dc, div_pen);
        ::MoveToEx(mem_dc, card_l + pad_x, cur_y, nullptr);
        ::LineTo(mem_dc, card_l + card_w - pad_x, cur_y);
        ::SelectObject(mem_dc, pp);
        ::DeleteObject(div_pen);
        cur_y += S(12);

        static constexpr const wchar_t* kSteps[4] = {
            L"\x89e3\x6790\x5e76\x6302\x8f7d\x5f00\x53d1\x8005 APK \x8d44\x6e90\x5305",
            L"ARM64 \x2192 x64 \x52a8\x6001\x8f6c\x8bd1\x521d\x59cb\x5316\x6e38\x620f\x5f15\x64ce",
            L"\x6ce8\x5165 ModSDK \x8c03\x8bd5\x6865\x63a5\x5e76\x52a0\x8f7d\x6d4b\x8bd5\x5b58\x6863",
            L"\x6e32\x67d3\x4e16\x754c\x753b\x9762\x5e76\x7b49\x5f85\x6e38\x620f\x754c\x9762\x5c31\x7eea",
        };
        for (int i = 0; i < 4; ++i) {
            const int n = i + 1;
            RECT icon_rc{card_l + pad_x, cur_y, card_l + pad_x + S(20), cur_y + S(22)};
            if (n < step_idx) {
                ::SelectObject(mem_dc, f_step); ::SetTextColor(mem_dc, RGB(63, 185, 80));
                ::DrawTextW(mem_dc, L"\x2713", -1, &icon_rc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                ::SetTextColor(mem_dc, RGB(180, 188, 200));
            } else if (n == step_idx) {
                ::SelectObject(mem_dc, f_active); ::SetTextColor(mem_dc, RGB(88, 166, 255));
                ::DrawTextW(mem_dc, L"\x25CF", -1, &icon_rc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                ::SetTextColor(mem_dc, RGB(245, 248, 252));
            } else {
                wchar_t num_buf[16]{}; swprintf_s(num_buf, L"%d.", n);
                ::SelectObject(mem_dc, f_step); ::SetTextColor(mem_dc, RGB(110, 118, 130));
                ::DrawTextW(mem_dc, num_buf, -1, &icon_rc, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
            }
            RECT lbl_rc{card_l + pad_x + S(22), cur_y, card_l + card_w - pad_x, cur_y + S(22)};
            ::DrawTextW(mem_dc, kSteps[i], -1, &lbl_rc, DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS);
            cur_y += S(25);
        }

        ::SelectObject(mem_dc, old_f);
        ::DeleteObject(f_badge); ::DeleteObject(f_title); ::DeleteObject(f_detail);
        ::DeleteObject(f_step);  ::DeleteObject(f_active);
        ::BitBlt(target_dc, 0, 0, win_w, win_h, mem_dc, 0, 0, SRCCOPY);
        ::SelectObject(mem_dc, old_bmp);
        ::DeleteObject(mem_bmp);
        ::DeleteDC(mem_dc);
    }

    HWND overlay_hwnd_ = nullptr;
    ULONGLONG created_ms_ = ::GetTickCount64();
    std::atomic<bool> enabled_{false};
    std::atomic<bool> in_world_{false};
    std::atomic<bool> dirty_{true};
    std::mutex mu_;
    std::wstring badge_{L"\x9636\x6bb5 1/4"};
    std::wstring title_{L"\x6b63\x5728\x542f\x52a8 NEMC-Dev-Runner \x52a8\x6001\x8f6c\x8bd1\x5668..."};
    std::wstring detail_{L"\x6b63\x5728\x521d\x59cb\x5316\x56fe\x5f62\x540e\x7aef\x4e0e ARM64\x2192x64 \x8fd0\x884c\x73af\x5883..."};
    int step_idx_ = 1;
    int total_steps_ = 4;
    LONG last_x_ = 0, last_y_ = 0, last_w_ = 0, last_h_ = 0;
    unsigned last_sec_ = 0xFFFFFFFFU;
};

} // namespace nemc::thunk::graphics::detail

#endif // _WIN32
