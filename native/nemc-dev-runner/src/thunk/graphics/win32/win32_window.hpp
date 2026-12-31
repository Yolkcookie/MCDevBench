// SPDX-License-Identifier: Apache-2.0
// Cross-thread-safe Win32 HWND wrapper with offscreen parking, loading overlay, DPI handling & input pump.
#pragma once

#ifdef _WIN32

#include "nemc/common/utf_codec.hpp"
#include "thunk/graphics/win32/overlay/win32_loading_overlay.hpp"
#include "thunk/graphics/win32/win32_input_queue.hpp"
#include "thunk/graphics/win32/win32_raw_mouse.hpp"

#include <windows.h>
#include <imm.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <string_view>

namespace nemc::thunk::graphics::detail {

template <typename Fn>
inline Fn LoadUser32Proc(const char* name) noexcept {
    HMODULE u32 = ::GetModuleHandleW(L"user32.dll");
    if (!u32) return nullptr;
    const FARPROC raw = ::GetProcAddress(u32, name);
    Fn fn = nullptr;
    static_assert(sizeof(Fn) == sizeof(FARPROC), "Function pointer size mismatch");
    std::memcpy(&fn, &raw, sizeof(Fn));
    return fn;
}

inline void EnablePerMonitorDpiAwareness() noexcept {
    static const bool done = []() noexcept {
        using SetDpiCtxFn = BOOL(WINAPI*)(HANDLE);
        if (auto fn = LoadUser32Proc<SetDpiCtxFn>("SetProcessDpiAwarenessContext")) {
            if (fn(reinterpret_cast<HANDLE>(static_cast<std::intptr_t>(-4))) != FALSE) return true;
            if (fn(reinterpret_cast<HANDLE>(static_cast<std::intptr_t>(-3))) != FALSE) return true;
        }
        using SetDpiAwareFn = BOOL(WINAPI*)();
        if (auto fn = LoadUser32Proc<SetDpiAwareFn>("SetProcessDPIAware")) {
            (void)fn();
        }
        return true;
    }();
    (void)done;
}

inline void AdjustClientRectForDpi(RECT& rc, DWORD style, DWORD ex_style, HWND hwnd = nullptr) noexcept {
    using GetDpiWinFn = UINT(WINAPI*)(HWND);
    using GetDpiSysFn = UINT(WINAPI*)();
    using AdjustDpiFn = BOOL(WINAPI*)(LPRECT, DWORD, BOOL, DWORD, UINT);
    if (auto adj = LoadUser32Proc<AdjustDpiFn>("AdjustWindowRectExForDpi")) {
        UINT dpi = 96U;
        if (hwnd) {
            if (auto gw = LoadUser32Proc<GetDpiWinFn>("GetDpiForWindow")) {
                if (const UINT wd = gw(hwnd); wd > 0) dpi = wd;
            }
        } else if (auto gs = LoadUser32Proc<GetDpiSysFn>("GetDpiForSystem")) {
            if (const UINT sd = gs(); sd > 0) dpi = sd;
        }
        if (adj(&rc, style, FALSE, ex_style, dpi) != FALSE) return;
    }
    ::AdjustWindowRectEx(&rc, style, FALSE, ex_style);
}

struct Win32Imm32 {
    using AssocFn = HIMC(WINAPI*)(HWND, HIMC);
    using AssocExFn = BOOL(WINAPI*)(HWND, HIMC, DWORD);
    using GetCtxFn = HIMC(WINAPI*)(HWND);
    using RelCtxFn = BOOL(WINAPI*)(HWND, HIMC);
    using SetCompWinFn = BOOL(WINAPI*)(HIMC, LPCOMPOSITIONFORM);
    AssocFn assoc = nullptr;
    AssocExFn assoc_ex = nullptr;
    GetCtxFn get_ctx = nullptr;
    RelCtxFn rel_ctx = nullptr;
    SetCompWinFn set_comp_win = nullptr;

    static const Win32Imm32& Api() noexcept {
        static const Win32Imm32 api = []() noexcept {
            Win32Imm32 out{};
            if (HMODULE m = ::LoadLibraryW(L"imm32.dll")) {
                auto load = [m](const char* n, auto& dst) noexcept {
                    const FARPROC p = ::GetProcAddress(m, n);
                    std::memcpy(&dst, &p, sizeof(dst));
                };
                load("ImmAssociateContext", out.assoc);
                load("ImmAssociateContextEx", out.assoc_ex);
                load("ImmGetContext", out.get_ctx);
                load("ImmReleaseContext", out.rel_ctx);
                load("ImmSetCompositionWindow", out.set_comp_win);
            }
            return out;
        }();
        return api;
    }

    static void Disable(HWND hwnd) noexcept {
        if (hwnd && Api().assoc) (void)Api().assoc(hwnd, nullptr);
    }
    static void Enable(HWND hwnd) noexcept {
        if (hwnd && Api().assoc_ex) (void)Api().assoc_ex(hwnd, nullptr, IACE_DEFAULT);
    }
    static void PositionCandidate(HWND hwnd) noexcept {
        const auto& a = Api();
        if (!hwnd || !a.get_ctx || !a.rel_ctx || !a.set_comp_win) return;
        HIMC himc = a.get_ctx(hwnd);
        if (!himc) return;
        RECT cr{};
        ::GetClientRect(hwnd, &cr);
        COMPOSITIONFORM cf{};
        cf.dwStyle = CFS_POINT;
        cf.ptCurrentPos.x = (cr.right - cr.left) / 2;
        cf.ptCurrentPos.y = std::max<LONG>(0, (cr.bottom - cr.top) - 80);
        (void)a.set_comp_win(himc, &cf);
        (void)a.rel_ctx(hwnd, himc);
    }
};

struct Win32SurfaceWindow {
    HWND hwnd = nullptr;
    HDC hdc = nullptr;
    DWORD ui_thread_id = 0;
    std::atomic<bool> open{false};
    std::atomic<std::uint32_t> width{1280};
    std::atomic<std::uint32_t> height{720};
    Win32InputQueue input_queue;
    Win32PointerCaptureController pointer_capture;
    Win32LoadingOverlay loading_overlay;

    void SetPointerCapture(bool captured) noexcept {
        if (IsOffscreen()) captured = false;
        pointer_capture.SetDesiredCapture(captured);
        if (IsUiThread()) SyncPointerCaptureOnUiThread();
    }

    [[nodiscard]] bool IsPointerCaptured() const noexcept { return pointer_capture.IsCaptured(); }
    [[nodiscard]] bool IsParked() const noexcept { return desired_parked_.load(std::memory_order_acquire); }
    [[nodiscard]] bool IsOffscreen() const noexcept {
        if (!hwnd || !::IsWindow(hwnd) || !::IsWindowVisible(hwnd) || ::IsIconic(hwnd)) return true;
        RECT rc{};
        if (!::GetWindowRect(hwnd, &rc)) return true;
        const int vx = ::GetSystemMetrics(SM_XVIRTUALSCREEN);
        const int vw = std::max(800, ::GetSystemMetrics(SM_CXVIRTUALSCREEN));
        return rc.left >= (vx + vw + 40);
    }
    [[nodiscard]] bool IsTextInputActive() const noexcept { return desired_text_input_.load(std::memory_order_acquire); }
    [[nodiscard]] bool IsUiThread() const noexcept { return ui_thread_id != 0 && ::GetCurrentThreadId() == ui_thread_id; }
    [[nodiscard]] bool IsFullscreen() const noexcept { return is_fullscreen_.load(std::memory_order_acquire); }

    void SetParked(bool parked) noexcept {
        desired_parked_.store(parked, std::memory_order_release);
        parked_dirty_.store(true, std::memory_order_release);
        if (parked) pointer_capture.SetDesiredCapture(false);
        if (IsUiThread()) SyncParkedOnUiThread();
    }

    void ResizeParked(std::uint32_t w, std::uint32_t h) noexcept {
        if (w == 0 || h == 0) return;
        pending_parked_w_.store((std::clamp<std::uint32_t>(w, 320U, 3840U) + 1U) & ~1U, std::memory_order_relaxed);
        pending_parked_h_.store((std::clamp<std::uint32_t>(h, 240U, 2160U) + 1U) & ~1U, std::memory_order_relaxed);
        parked_size_dirty_.store(true, std::memory_order_release);
        if (IsUiThread()) SyncParkedSizeOnUiThread();
    }

    void SetTextInputActive(bool active) noexcept {
        desired_text_input_.store(active, std::memory_order_release);
        input_queue.SetTextInputActive(active);
        text_input_dirty_.store(true, std::memory_order_release);
        if (IsUiThread()) SyncTextInputOnUiThread();
    }


    void SetLogicalSize(std::uint32_t w, std::uint32_t h) noexcept {
        if (w > 0) width.store(w, std::memory_order_relaxed);
        if (h > 0) height.store(h, std::memory_order_relaxed);
        input_queue.SetSurfaceSize(w, h);
    }

    void SetTitle(std::string_view title_utf8) {
        if (!hwnd || !open.load(std::memory_order_acquire)) return;
        if (IsUiThread()) {
            const std::wstring wt = nemc::Utf8ToWide(title_utf8);
            (void)::SetWindowTextW(hwnd, wt.c_str());
            return;
        }
        std::lock_guard lk(title_mu_);
        pending_title_.assign(title_utf8.data(), title_utf8.size());
        title_dirty_.store(true, std::memory_order_release);
    }

    void ToggleFullscreenOnUiThread() noexcept {
        if (!hwnd || !IsUiThread()) return;
        constexpr DWORD kStateMask = static_cast<DWORD>(WS_MAXIMIZE | WS_MINIMIZE);
        const DWORD style = static_cast<DWORD>(::GetWindowLongW(hwnd, GWL_STYLE));
        if (!is_fullscreen_.load(std::memory_order_relaxed)) {
            saved_placement_.length = sizeof(saved_placement_);
            RECT mrc{};
            if (::GetWindowPlacement(hwnd, &saved_placement_) == FALSE || !QueryMonitorRect(hwnd, mrc)) return;
            saved_window_style_ = style;
            is_fullscreen_.store(true, std::memory_order_release);
            const DWORD fs_style = (style & ~(static_cast<DWORD>(WS_OVERLAPPEDWINDOW) | kStateMask)) |
                                   static_cast<DWORD>(WS_POPUP) | static_cast<DWORD>(WS_VISIBLE);
            ::SetWindowLongW(hwnd, GWL_STYLE, static_cast<LONG>(fs_style));
            ::SetWindowPos(hwnd, HWND_TOP, mrc.left, mrc.top, mrc.right - mrc.left, mrc.bottom - mrc.top,
                           SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
        } else {
            is_fullscreen_.store(false, std::memory_order_release);
            const DWORD restore_style = (saved_window_style_ != 0)
                ? ((saved_window_style_ & ~(static_cast<DWORD>(WS_POPUP) | kStateMask)) |
                   static_cast<DWORD>(WS_OVERLAPPEDWINDOW) | static_cast<DWORD>(WS_VISIBLE))
                : static_cast<DWORD>(WS_OVERLAPPEDWINDOW | WS_VISIBLE);
            ::SetWindowLongW(hwnd, GWL_STYLE, static_cast<LONG>(restore_style));
            (void)::SetWindowPlacement(hwnd, &saved_placement_);
            ::SetWindowPos(hwnd, nullptr, 0, 0, 0, 0,
                           SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
        }
        RECT cr{};
        if (::GetClientRect(hwnd, &cr) && cr.right > cr.left && cr.bottom > cr.top) {
            const auto cw = static_cast<std::uint32_t>(cr.right - cr.left);
            const auto ch = static_cast<std::uint32_t>(cr.bottom - cr.top);
            if (width.load(std::memory_order_relaxed) != cw || height.load(std::memory_order_relaxed) != ch) {
                SetLogicalSize(cw, ch);
                input_queue.Push(DesktopInputEvent{.kind = DesktopInputKind::WindowResize, .width = cw, .height = ch});
            }
        }
        ReclipPointerOnUiThread(hwnd);
    }

    static LRESULT CALLBACK WndProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
        auto* self = reinterpret_cast<Win32SurfaceWindow*>(::GetWindowLongPtrW(h, GWLP_USERDATA));
        if (msg == WM_NCCREATE) {
            const auto* cs = reinterpret_cast<const CREATESTRUCTW*>(lp);
            ::SetWindowLongPtrW(h, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
            return TRUE;
        }
        if (!self && msg == WM_CLOSE) {
            ::DestroyWindow(h);
            return 0;
        }
        if (self) {
            if (msg == WM_SYSCOMMAND && (wp & 0xFFF0U) == SC_KEYMENU) {
                if (lp == static_cast<LPARAM>(VK_SPACE)) {
                    const bool was_captured = self->pointer_capture.IsCaptured();
                    self->pointer_capture.ForceReleaseOnUiThread();
                    if (was_captured) self->input_queue.FlushHeldButtons(h, true);
                } else {
                    return 0;
                }
            }
            if (msg == WM_KEYDOWN && wp == VK_F11 &&
                !self->input_queue.IsTextInputActive() && !self->input_queue.IsImeComposing()) {
                if ((lp & (1LL << 30)) == 0) self->ToggleFullscreenOnUiThread();
                self->swallow_f11_keyup_ = true;
                return 0;
            }
            if (msg == WM_KEYUP && wp == VK_F11 && self->swallow_f11_keyup_) { self->swallow_f11_keyup_ = false; return 0; }
            if (msg == WM_SYSKEYDOWN && wp == VK_RETURN && ((lp & (1LL << 29)) != 0) && !self->input_queue.IsImeComposing()) {
                if ((lp & (1LL << 30)) == 0) self->ToggleFullscreenOnUiThread();
                self->swallow_return_keyup_ = true;
                return 0;
            }
            if ((msg == WM_SYSKEYUP || msg == WM_KEYUP) && wp == VK_RETURN && self->swallow_return_keyup_) { self->swallow_return_keyup_ = false; return 0; }
            if (msg == WM_SYSCHAR && wp == VK_RETURN && ((lp & (1LL << 29)) != 0)) return 0;
            if (msg == WM_KILLFOCUS) { self->swallow_f11_keyup_ = false; self->swallow_return_keyup_ = false; }
            if (msg == WM_IME_STARTCOMPOSITION && self->input_queue.IsTextInputActive()) {
                Win32Imm32::PositionCandidate(h);
            }
            const bool handled = self->input_queue.HandleMessage(h, msg, wp, lp, &self->pointer_capture);
            if ((msg == WM_XBUTTONDOWN || msg == WM_XBUTTONUP) && handled) return TRUE;
            if ((msg == WM_SYSKEYDOWN || msg == WM_SYSKEYUP) &&
                (wp == VK_MENU || wp == VK_LMENU || wp == VK_RMENU) && handled) {
                return 0;
            }
            if (msg == WM_CHAR && handled) return 0;
            if (msg == WM_ERASEBKGND) return 1;
            if (msg == WM_CLOSE) {
                self->loading_overlay.DestroyOnUiThread();
                self->pointer_capture.ForceReleaseOnUiThread();
                self->open.store(false, std::memory_order_release);
                // Hide immediately for responsive UX, but keep HWND/HDC valid until GPU threads stop.
                (void)::ShowWindow(h, SW_HIDE);
                return 0;
            }
            if (msg == WM_DESTROY) {
                self->loading_overlay.DestroyOnUiThread();
                self->pointer_capture.ForceReleaseOnUiThread();
                self->open.store(false, std::memory_order_release);
                if (self->hwnd == h) {
                    self->hwnd = nullptr;
                    self->hdc = nullptr;
                }
                return 0;
            }
            if (msg == WM_SIZE) {
                const std::uint32_t w = LOWORD(lp), hgt = HIWORD(lp);
                if (w > 0 && hgt > 0) {
                    self->width.store(w, std::memory_order_relaxed);
                    self->height.store(hgt, std::memory_order_relaxed);
                }
                self->ReclipPointerOnUiThread(h);
                self->loading_overlay.SyncOnUiThread(h, self->parked_.load(std::memory_order_acquire), false);
            }
            if (msg == WM_MOVE) {
                self->ReclipPointerOnUiThread(h);
                self->loading_overlay.SyncOnUiThread(h, self->parked_.load(std::memory_order_acquire), false);
            }
            if (msg == WM_DPICHANGED && lp != 0) {
                if (self->is_fullscreen_.load(std::memory_order_acquire)) {
                    RECT mrc{};
                    if (QueryMonitorRect(h, mrc)) {
                        ::SetWindowPos(h, HWND_TOP, mrc.left, mrc.top, mrc.right - mrc.left, mrc.bottom - mrc.top,
                                       SWP_NOOWNERZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                    }
                    return 0;
                }
                const auto* rc = reinterpret_cast<const RECT*>(lp);
                ::SetWindowPos(h, nullptr, rc->left, rc->top,
                               rc->right - rc->left, rc->bottom - rc->top,
                               SWP_NOZORDER | SWP_NOACTIVATE);
                return 0;
            }
        }
        return ::DefWindowProcW(h, msg, wp, lp);
    }

    bool Create(std::uint32_t w, std::uint32_t h, std::string_view title_utf8, bool start_parked = false) {
        EnablePerMonitorDpiAwareness();
        HINSTANCE inst = ::GetModuleHandleW(nullptr);
        constexpr wchar_t kClassName[] = L"NemcDevRunnerWindowClass";
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.style = CS_OWNDC;
        wc.lpfnWndProc = &WndProc;
        wc.hInstance = inst;
        wc.hCursor = ::LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        wc.lpszClassName = kClassName;
        (void)::RegisterClassExW(&wc);

        parked_.store(start_parked, std::memory_order_release);
        desired_parked_.store(start_parked, std::memory_order_release);

        const std::wstring wtitle = nemc::Utf8ToWide(title_utf8);
        const DWORD ex_style = start_parked ? (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) : WS_EX_APPWINDOW;
        RECT rc{0, 0, static_cast<LONG>(w), static_cast<LONG>(h)};
        AdjustClientRectForDpi(rc, WS_OVERLAPPEDWINDOW, ex_style, nullptr);

        int init_x = CW_USEDEFAULT, init_y = CW_USEDEFAULT;
        if (start_parked) {
            const int vx = ::GetSystemMetrics(SM_XVIRTUALSCREEN);
            const int vy = ::GetSystemMetrics(SM_YVIRTUALSCREEN);
            const int vw = std::max(800, ::GetSystemMetrics(SM_CXVIRTUALSCREEN));
            init_x = vx + vw + 160;
            init_y = vy + 80;
        }
        hwnd = ::CreateWindowExW(ex_style, kClassName, wtitle.c_str(), WS_OVERLAPPEDWINDOW,
                                 init_x, init_y, rc.right - rc.left, rc.bottom - rc.top,
                                 nullptr, nullptr, inst, this);
        if (!hwnd) return false;
        Win32Imm32::Disable(hwnd);
        RECT cr{};
        if (::GetClientRect(hwnd, &cr) &&
            (static_cast<std::uint32_t>(cr.right - cr.left) != w ||
             static_cast<std::uint32_t>(cr.bottom - cr.top) != h)) {
            RECT adj_rc{0, 0, static_cast<LONG>(w), static_cast<LONG>(h)};
            AdjustClientRectForDpi(adj_rc, WS_OVERLAPPEDWINDOW, ex_style, hwnd);
            ::SetWindowPos(hwnd, nullptr, 0, 0, adj_rc.right - adj_rc.left, adj_rc.bottom - adj_rc.top,
                           SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
        hdc = ::GetDC(hwnd);
        if (!hdc) { ::DestroyWindow(hwnd); hwnd = nullptr; return false; }
        ui_thread_id = ::GetCurrentThreadId();
        if (::GetClientRect(hwnd, &cr) && cr.right > cr.left && cr.bottom > cr.top) {
            SetLogicalSize(static_cast<std::uint32_t>(cr.right - cr.left),
                           static_cast<std::uint32_t>(cr.bottom - cr.top));
        } else {
            SetLogicalSize(w, h);
        }
        open.store(true, std::memory_order_release);
        (void)RegisterWin32RawMouseDevice(hwnd);
        ::ShowWindow(hwnd, start_parked ? SW_SHOWNOACTIVATE : SW_SHOW);
        ::UpdateWindow(hwnd);
        loading_overlay.SyncOnUiThread(hwnd, start_parked, false);
        return true;
    }

    bool PumpMessages() noexcept {
        if (!hwnd) return false;
        if (!IsUiThread()) return open.load(std::memory_order_acquire);
        SyncParkedOnUiThread();
        SyncParkedSizeOnUiThread();
        SyncPointerCaptureOnUiThread();
        SyncTextInputOnUiThread();
        if (title_dirty_.load(std::memory_order_acquire) &&
            title_dirty_.exchange(false, std::memory_order_acq_rel)) {
            std::string next_title;
            { std::lock_guard lk(title_mu_); next_title = pending_title_; }
            const std::wstring wt = nemc::Utf8ToWide(next_title);
            (void)::SetWindowTextW(hwnd, wt.c_str());
        }
        loading_overlay.SyncOnUiThread(hwnd, parked_.load(std::memory_order_acquire),
                                       !open.load(std::memory_order_acquire));
        MSG msg{};
        while (::PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            ::TranslateMessage(&msg);
            ::DispatchMessageW(&msg);
        }
        return open.load(std::memory_order_acquire);
    }

    void Destroy() noexcept {
        if (hwnd) {
            const DWORD win_tid = ::GetWindowThreadProcessId(hwnd, nullptr);
            const bool on_win_thread = IsUiThread() || (win_tid != 0 && win_tid == ::GetCurrentThreadId());
            if (!on_win_thread) {
                const HWND h = hwnd;
                pointer_capture.SetDesiredCapture(false);
                open.store(false, std::memory_order_release);
                // Detach GWLP_USERDATA then send synchronous WM_CLOSE so any in-flight WndProc finishes
                // before clearing hwnd/hdc/ui_thread_id or returning to ~Win32SurfaceWindow().
                ::SetWindowLongPtrW(h, GWLP_USERDATA, 0);
                (void)::ShowWindowAsync(h, SW_HIDE);
                if (::IsWindow(h)) (void)::SendMessageW(h, WM_CLOSE, 0, 0);
                hwnd = nullptr;
                hdc = nullptr;
                ui_thread_id = 0;
                return;
            }
        }
        loading_overlay.DestroyOnUiThread();
        pointer_capture.ForceReleaseOnUiThread();
        if (hdc && hwnd) ::ReleaseDC(hwnd, hdc);
        hdc = nullptr;
        if (hwnd) {
            const HWND h = hwnd;
            hwnd = nullptr;
            ::DestroyWindow(h);
        }
        ui_thread_id = 0;
        open.store(false, std::memory_order_release);
    }

private:
    static bool QueryMonitorRect(HWND h, RECT& out) noexcept {
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        HMONITOR mon = ::MonitorFromWindow(h, MONITOR_DEFAULTTOPRIMARY);
        if (!mon || ::GetMonitorInfoW(mon, &mi) == FALSE) return false;
        out = mi.rcMonitor;
        return true;
    }

    void ReclipPointerOnUiThread(HWND h) noexcept {
        const bool was_captured = pointer_capture.IsCaptured();
        pointer_capture.ReclipIfCapturedOnUiThread(h);
        if (was_captured && !pointer_capture.IsCaptured()) input_queue.FlushHeldButtons(h, true);
    }

    void SyncPointerCaptureOnUiThread() noexcept {
        const bool was_captured = pointer_capture.IsCaptured();
        pointer_capture.SyncOnUiThread(hwnd);
        if (was_captured != pointer_capture.IsCaptured()) {
            input_queue.FlushHeldButtons(hwnd, was_captured);
        }
    }

    void SyncParkedOnUiThread() noexcept {
        if (!hwnd || !parked_dirty_.exchange(false, std::memory_order_acq_rel)) return;
        const bool target = desired_parked_.load(std::memory_order_acquire);
        if (target == parked_.load(std::memory_order_acquire)) return;

        const int vx = ::GetSystemMetrics(SM_XVIRTUALSCREEN);
        const int vy = ::GetSystemMetrics(SM_YVIRTUALSCREEN);
        const int vw = std::max(800, ::GetSystemMetrics(SM_CXVIRTUALSCREEN));
        RECT cur{};
        ::GetWindowRect(hwnd, &cur);
        const int cur_w = std::max(480, static_cast<int>(cur.right - cur.left));
        const int cur_h = std::max(320, static_cast<int>(cur.bottom - cur.top));
        const DWORD cur_style = static_cast<DWORD>(::GetWindowLongPtrW(hwnd, GWL_STYLE));
        if (cur.left < vx + vw + 40 && !::IsIconic(hwnd) && (cur_style & WS_POPUP) == 0) saved_normal_rect_ = cur;

        if (target) {
            pointer_capture.SetDesiredCapture(false);
            pointer_capture.ForceReleaseOnUiThread();
            if (::IsIconic(hwnd)) ::ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            LONG_PTR ex = ::GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            LONG_PTR next_ex = (ex & ~LONG_PTR(WS_EX_APPWINDOW)) | LONG_PTR(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE);
            if (ex != next_ex) ::SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
            ::SetWindowPos(hwnd, HWND_BOTTOM, vx + vw + 160, vy + 80, cur_w, cur_h,
                           SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
            parked_.store(true, std::memory_order_release);
        } else {
            parked_.store(false, std::memory_order_release);
            if (::GetWindow(hwnd, GW_OWNER) != nullptr) ::SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, 0);
            ::SetWindowRgn(hwnd, nullptr, TRUE);
            if ((cur_style & WS_POPUP) != 0 || (cur_style & WS_CAPTION) == 0) {
                ::SetWindowLongPtrW(hwnd, GWL_STYLE, LONG_PTR(WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | WS_VISIBLE));
            }
            LONG_PTR ex = ::GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            LONG_PTR next_ex = (ex & ~LONG_PTR(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) | LONG_PTR(WS_EX_APPWINDOW);
            if (ex != next_ex) ::SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
            const int tw = (saved_normal_rect_.right - saved_normal_rect_.left) >= 480
                               ? static_cast<int>(saved_normal_rect_.right - saved_normal_rect_.left) : cur_w;
            const int th = (saved_normal_rect_.bottom - saved_normal_rect_.top) >= 320
                               ? static_cast<int>(saved_normal_rect_.bottom - saved_normal_rect_.top) : cur_h;
            RECT work{0, 0, 1920, 1040};
            HWND fg = ::GetForegroundWindow();
            HMONITOR mon = ::MonitorFromWindow(fg ? fg : hwnd, MONITOR_DEFAULTTONEAREST);
            MONITORINFO mi{sizeof(MONITORINFO)};
            if (mon && ::GetMonitorInfoW(mon, &mi)) work = mi.rcWork;
            const int cx = static_cast<int>(work.left) + std::max(0, static_cast<int>(work.right - work.left - tw) / 2);
            const int cy = static_cast<int>(work.top) + std::max(0, static_cast<int>(work.bottom - work.top - th) / 2);
            if (::IsIconic(hwnd)) ::ShowWindow(hwnd, SW_RESTORE);
            ::ShowWindow(hwnd, SW_SHOWNORMAL);
            ::SetWindowPos(hwnd, HWND_TOPMOST, cx, cy, tw, th, SWP_FRAMECHANGED | SWP_SHOWWINDOW);
            ::SetWindowPos(hwnd, HWND_NOTOPMOST, cx, cy, tw, th, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            const DWORD fg_tid = fg ? ::GetWindowThreadProcessId(fg, nullptr) : 0;
            const DWORD cur_tid = ::GetCurrentThreadId();
            const bool attached = (fg_tid != 0 && fg_tid != cur_tid) && (::AttachThreadInput(fg_tid, cur_tid, TRUE) != FALSE);
            ::BringWindowToTop(hwnd); ::SetForegroundWindow(hwnd); ::SetActiveWindow(hwnd); ::SetFocus(hwnd);
            if (attached) ::AttachThreadInput(fg_tid, cur_tid, FALSE);
        }
    }

    void SyncParkedSizeOnUiThread() noexcept {
        if (!hwnd || !parked_size_dirty_.exchange(false, std::memory_order_acq_rel)) return;
        if (!parked_.load(std::memory_order_acquire) || !IsOffscreen()) return;
        const int target_w = static_cast<int>(pending_parked_w_.load(std::memory_order_relaxed));
        const int target_h = static_cast<int>(pending_parked_h_.load(std::memory_order_relaxed));
        if (target_w <= 0 || target_h <= 0) return;
        RECT cur_client{};
        if (::GetClientRect(hwnd, &cur_client) && cur_client.right == target_w && cur_client.bottom == target_h) return;
        const int vx = ::GetSystemMetrics(SM_XVIRTUALSCREEN), vy = ::GetSystemMetrics(SM_YVIRTUALSCREEN);
        const int vw = std::max(800, ::GetSystemMetrics(SM_CXVIRTUALSCREEN));
        RECT box{0, 0, target_w, target_h};
        AdjustClientRectForDpi(box, static_cast<DWORD>(::GetWindowLongPtrW(hwnd, GWL_STYLE)),
                               static_cast<DWORD>(::GetWindowLongPtrW(hwnd, GWL_EXSTYLE)), hwnd);
        ::SetWindowPos(hwnd, HWND_BOTTOM, vx + vw + 160, vy + 80,
                       box.right - box.left, box.bottom - box.top, SWP_NOACTIVATE | SWP_NOZORDER);
    }
    void SyncTextInputOnUiThread() noexcept {
        if (!hwnd || !text_input_dirty_.exchange(false, std::memory_order_acq_rel)) return;
        const bool active = desired_text_input_.load(std::memory_order_acquire);
        if (active == applied_text_input_) return;
        applied_text_input_ = active;
        if (active) Win32Imm32::Enable(hwnd);
        else { Win32Imm32::Disable(hwnd); input_queue.ResetImeComposition(); }
    }

    std::mutex title_mu_;
    std::string pending_title_;
    std::atomic<bool> title_dirty_{false};
    std::atomic<bool> parked_{false};
    std::atomic<bool> desired_parked_{false};
    std::atomic<bool> parked_dirty_{false};
    std::atomic<std::uint32_t> pending_parked_w_{1280}, pending_parked_h_{720};
    std::atomic<bool> parked_size_dirty_{false};
    std::atomic<bool> desired_text_input_{false};
    std::atomic<bool> text_input_dirty_{false};
    std::atomic<bool> is_fullscreen_{false};
    RECT saved_normal_rect_{0, 0, 0, 0};
    bool applied_text_input_ = false;
    bool swallow_f11_keyup_ = false;
    bool swallow_return_keyup_ = false;
    DWORD saved_window_style_ = 0;
    WINDOWPLACEMENT saved_placement_{};
};

} // namespace nemc::thunk::graphics::detail

#endif // _WIN32
