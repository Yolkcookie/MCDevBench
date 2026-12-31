// SPDX-License-Identifier: Apache-2.0
// L4 3-state desktop input controller decoupling Cursor Capture from Pointer Protocol.
// Coordinates Host-authoritative Alt touch toggle, Cocos2d unlock guard, and F8 override.
#pragma once

#include "nemc/common/input_event.hpp"
#include "nemc/common/launch_mode.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <string_view>

namespace nemc::runtime {

inline constexpr std::int32_t kAndroidKeyCodeAltLeft = 57;
inline constexpr std::int32_t kAndroidKeyCodeAltRight = 58;
inline constexpr std::int32_t kAndroidKeyCodeEscape = 111;

enum class InputOverrideMode : std::uint8_t {
    Auto = 0,       // Context-aware 3-state: Lobby touch, in-game desktop mouse, Alt touch toggle
    ForceTouch = 1, // Always FreeTouchPointer (touchscreen emulation)
    ForceMouse = 2, // Always mouse (Captured3DLook when locked, else FreeDesktopMouse)
};

enum class InputContextState : std::uint8_t {
    Captured3DLook = 0,   // RawInput + ClipCursor + ShowCursor(FALSE) + SOURCE_MOUSE_RELATIVE
    FreeDesktopMouse = 1, // Visible unlocked cursor + SOURCE_MOUSE (hover/RMB/wheel + Cocos hitTest)
    FreeTouchPointer = 2, // Visible unlocked cursor + SOURCE_TOUCHSCREEN (LMB/drag) + live keyboard
};

[[nodiscard]] inline bool IsAltKeyCode(std::int32_t key_code) noexcept {
    return key_code == kAndroidKeyCodeAltLeft || key_code == kAndroidKeyCodeAltRight;
}

using EditKeyMask = std::array<std::uint64_t, 4>;

inline void MarkEditKey(EditKeyMask& mask, std::int32_t kc) noexcept {
    if (kc >= 0 && kc < 256) mask[static_cast<std::size_t>(kc) >> 6] |= (1ULL << (kc & 63));
}

[[nodiscard]] inline bool ConsumeEditKey(EditKeyMask& mask, std::int32_t kc) noexcept {
    if (kc < 0 || kc >= 256) return false;
    auto& w = mask[static_cast<std::size_t>(kc) >> 6];
    const std::uint64_t bit = 1ULL << (kc & 63);
    if ((w & bit) == 0) return false;
    w &= ~bit;
    return true;
}

[[nodiscard]] inline bool IsPrintableEditKey(std::int32_t kc, std::uint32_t meta) noexcept {
    if ((meta & kAndroidMetaAltOn) != 0) return false;
    return (kc >= 7 && kc <= 16) || (kc >= 29 && kc <= 56) || kc == 61 || kc == 62 ||
           (kc >= 68 && kc <= 77) || (kc >= 144 && kc <= 159);
}

[[nodiscard]] inline bool ShouldDismissLauncherUpdateUi(LaunchMode launch_mode,
                                                        bool hide_launcher_update_ui) noexcept {
    return launch_mode == LaunchMode::SkipLobby && hide_launcher_update_ui;
}

[[nodiscard]] inline bool ShouldBootstrapOfflineCocosGui(LaunchMode launch_mode,
                                                         bool offline_cocos_gui) noexcept {
    return launch_mode == LaunchMode::SkipLobby && offline_cocos_gui;
}

class InputContextController {
public:
    explicit InputContextController(InputMode initial_cli_mode = InputMode::NativeKbMouse) noexcept
        : override_mode_(initial_cli_mode == InputMode::TouchEmulation
                             ? InputOverrideMode::ForceTouch
                             : InputOverrideMode::Auto) {}

    [[nodiscard]] InputOverrideMode override_mode() const noexcept { return override_mode_; }
    [[nodiscard]] bool alt_simulate_touch_active() const noexcept { return alt_simulate_touch_active_; }
    [[nodiscard]] bool cocos_overlay_active() const noexcept { return cocos_overlay_active_; }
    [[nodiscard]] bool in_game() const noexcept { return in_game_; }
    [[nodiscard]] bool cursor_lock_requested() const noexcept { return cursor_lock_requested_; }

    // Cycles F8 manual override: Auto [Native+Alt] -> Force Touch -> Force Mouse -> Auto.
    InputOverrideMode CycleOverrideMode() noexcept {
        switch (override_mode_) {
            case InputOverrideMode::Auto:       override_mode_ = InputOverrideMode::ForceTouch; break;
            case InputOverrideMode::ForceTouch: override_mode_ = InputOverrideMode::ForceMouse; break;
            case InputOverrideMode::ForceMouse: override_mode_ = InputOverrideMode::Auto; break;
        }
        alt_simulate_touch_active_ = false;
        return override_mode_;
    }

    // Updates runtime context (in_game, Guest cursor lock, top_screen, and Cocos2d in-game modal).
    void SyncRuntimeContext(bool in_game,
                            bool cursor_lock_requested,
                            std::int64_t now_ns,
                            std::string_view top_screen = {},
                            bool cocos_overlay_active = false) noexcept {
        (void)now_ns;
        cocos_overlay_active_ = cocos_overlay_active;
        if (!in_game) {
            in_game_ = false;
            cursor_lock_requested_ = cursor_lock_requested;
            alt_simulate_touch_active_ = false;
            last_top_screen_was_hud_ = false;
            return;
        }
        in_game_ = true;
        cursor_lock_requested_ = cursor_lock_requested;

        // 用户通过 Alt 显式切换至触控模式后，在世界内开关模组 UI、暂停页或弹窗均保持触控模式，
        // 避免返回 HUD 时被 Guest lockCursor() 强行打回键鼠捕获态；仅退回大厅或再按 Alt 时退出。
        if (!top_screen.empty()) {
            last_top_screen_was_hud_ = (top_screen == "hud_screen");
        }
    }

    // Observes a key or focus event before Guest dispatch; Alt is an immediate Host-authoritative toggle.
    void ObserveInputEvent(const DesktopInputEvent& ev, std::int64_t now_ns) noexcept {
        (void)now_ns;
        // 窗口失焦或按 Esc 不重置用户开启的 Alt 触控模式，防止内嵌视口切焦点或关 UI 时被打回键鼠。
        if (ev.kind != DesktopInputKind::KeyDown || ev.repeat_count > 0) return;
        if (!in_game_ || override_mode_ != InputOverrideMode::Auto) return;

        if (IsAltKeyCode(ev.key_code)) {
            alt_simulate_touch_active_ = !alt_simulate_touch_active_;
        }
    }

    // Swallows bare Alt in Auto in-game mode so Guest's internal XOR touch latch never drifts or inverts.
    [[nodiscard]] bool ShouldSwallowGuestKeyEvent(const DesktopInputEvent& ev) const noexcept {
        return (ev.kind == DesktopInputKind::KeyDown || ev.kind == DesktopInputKind::KeyUp) &&
               in_game_ && override_mode_ == InputOverrideMode::Auto && IsAltKeyCode(ev.key_code);
    }

    [[nodiscard]] InputContextState CurrentState() const noexcept {
        if (override_mode_ == InputOverrideMode::ForceTouch) {
            return InputContextState::FreeTouchPointer;
        }
        if (override_mode_ == InputOverrideMode::ForceMouse) {
            return (in_game_ && cursor_lock_requested_)
                       ? InputContextState::Captured3DLook
                       : InputContextState::FreeDesktopMouse;
        }
        if (!in_game_ || alt_simulate_touch_active_) {
            return InputContextState::FreeTouchPointer;
        }
        // cocos_overlay_active_ only unlocks 3D capture (Captured3DLook -> FreeDesktopMouse),
        // never downgrading in-game hybrid UIs to FreeTouchPointer.
        return (cursor_lock_requested_ && !cocos_overlay_active_)
                   ? InputContextState::Captured3DLook
                   : InputContextState::FreeDesktopMouse;
    }

    [[nodiscard]] bool ShouldCapturePointer() const noexcept {
        return CurrentState() == InputContextState::Captured3DLook;
    }

    [[nodiscard]] InputMode PointerDispatchMode() const noexcept {
        return (CurrentState() == InputContextState::FreeTouchPointer)
                   ? InputMode::TouchEmulation
                   : InputMode::NativeKbMouse;
    }

    // Keeps MainActivity.hasHardwareKeyboard() == true in Auto/ForceMouse so WASD stays live in Alt touch mode.
    [[nodiscard]] InputMode HardwareKeyboardMode() const noexcept {
        return (override_mode_ == InputOverrideMode::ForceTouch)
                   ? InputMode::TouchEmulation
                   : InputMode::NativeKbMouse;
    }

    [[nodiscard]] std::string_view TitleModeBadge() const noexcept {
        if (override_mode_ == InputOverrideMode::ForceTouch) return "[Force Touch | F8]";
        if (override_mode_ == InputOverrideMode::ForceMouse) return "[Force Mouse | F8]";
        if (!in_game_) return "[Lobby Touch]";
        if (alt_simulate_touch_active_) return "[Touch | Alt回鼠标]";
        return "[KB+Mouse | Alt切触控]";
    }

private:
    InputOverrideMode override_mode_ = InputOverrideMode::Auto;
    bool in_game_ = false;
    bool cursor_lock_requested_ = false;
    bool alt_simulate_touch_active_ = false;
    bool cocos_overlay_active_ = false;
    bool last_top_screen_was_hud_ = false;
};

} // namespace nemc::runtime
