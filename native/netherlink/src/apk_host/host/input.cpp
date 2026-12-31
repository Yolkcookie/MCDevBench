#include "runtime.hpp"
#include "graphics.hpp"
#include "window.hpp"
#include <bit>
#include <iostream>

namespace apk {
    namespace {
        constexpr auto     gameActivity = "com/google/androidgamesdk/GameActivity";
        constexpr auto     keyEvent     = "android/view/KeyEvent";
        constexpr auto     motionEvent  = "android/view/MotionEvent";
        constexpr unsigned keyboard = 0x101, touchscreen = 0x1002, mouse = 0x2002, relativeMouse = 0x20004;
    } // namespace
    unsigned Host::keyCharacter(int code, unsigned meta) {
        const bool shift = (meta & 1u) != 0;
        if (code >= 29 && code <= 54) return (shift ? 'A' : 'a') + code - 29;
        if (code >= 7 && code <= 16) {
            static constexpr const char* kShiftedDigits = ")!@#$%^&*(";
            return shift ? unsigned(uint8_t(kShiftedDigits[code - 7])) : unsigned('0' + code - 7);
        }
        switch (code) {
        case 62: return ' ';
        case 66: return '\n';
        case 55: return shift ? '<' : ',';
        case 56: return shift ? '>' : '.';
        case 68: return shift ? '~' : '`';
        case 69: return shift ? '_' : '-';
        case 70: return shift ? '+' : '=';
        case 71: return shift ? '{' : '[';
        case 72: return shift ? '}' : ']';
        case 73: return shift ? '|' : '\\';
        case 74: return shift ? ':' : ';';
        case 75: return shift ? '"' : '\'';
        case 76: return shift ? '?' : '/';
        default: return 0;
        }
    }

    Addr Host::mirroredText() {
        if (!textMirror) textMirror = makeString(utf8(editor.text()));
        return textMirror;
    }

    void Host::editing(bool visible) {
        if (visible) setGameplay(false);
        else editor.hide();
        textEditingActive_.store(editor.visible, std::memory_order_release);
        if (graphics && graphics->nativeWindow()) graphics->nativeWindow()->textInput(editor.visible);
    }
    void Host::publishText() {
        textMirror = 0;
        if (textChanged) {
            // MainActivity.nativeSetTextboxText(String text, int cursorStart, int cursorEnd)
            const Addr selStart = Addr(uint32_t(int32_t(editor.selectionStart())));
            const Addr selEnd   = Addr(uint32_t(int32_t(editor.selectionEnd())));
            call(textChanged, {env, activity, mirroredText(), selStart, selEnd});
        }
    }

    void Host::setGameplay(bool active) {
        if (active && editor.visible) editing(false);
        if (controls.inGame == active) return;
        controls.gameplay(active);
        if (graphics && graphics->nativeWindow()) graphics->nativeWindow()->gameplay(active);
    }

    Addr Host::inputMethod(Addr receiver, const Method& m, Addr va) {
        const auto& e       = controls.current;
        const auto& name    = m.name;
        const bool  key     = receiver == controls.keyObject;
        const bool  isTouch = !key && e.kind == Input::touch;
        if (m.type != (key ? keyEvent : motionEvent)) throw std::runtime_error("wrong input receiver");
        if (name == "getEventTime") return controls.when;
        if (name == "getDownTime") return controls.downTime;
        if (name == "getSource") return controls.source;
        if (name == "getDeviceId") return key ? 1 : (isTouch ? 3 : 2);
        if (name == "getFlags") return key ? 8 : 0;
        if (name == "getAction" || name == "getActionMasked") return controls.action;
        if (name == "getActionIndex") return 0;
        if (name == "getMetaState") return controls.meta;
        if (key) {
            if (name == "getKeyCode") return e.code;
            if (name == "getScanCode") return e.scan;
            if (name == "getRepeatCount") return 0;
            if (name == "getUnicodeChar") return keyCharacter(e.code, controls.meta);
        } else {
            if (name == "getPointerCount") return 1;
            if (name == "getToolType") return isTouch ? 1 : 3; // 1: TOOL_TYPE_FINGER, 3: TOOL_TYPE_MOUSE
            if (name == "getPointerId" || name == "getHistorySize" || name == "getEdgeFlags"
                || name == "getClassification")
                return 0;
            if (name == "getButtonState") return isTouch ? 0 : controls.buttons;
            if (name == "getActionButton") return e.kind == Input::button ? e.code : 0;
            const bool pressed = isTouch ? (e.code == 0 || e.code == 2) : (controls.buttons != 0);
            float      value   = 0;
            if (name == "getXPrecision" || name == "getYPrecision") value = 1.f;
            else if (name == "getX" || name == "getRawX") value = e.x;
            else if (name == "getY" || name == "getRawY") value = e.y;
            else if (name == "getPressure") value = pressed ? 1.f : 0.f;
            else if (name == "getSize" || name == "getTouchMajor" || name == "getTouchMinor"
                     || name == "getToolMajor" || name == "getToolMinor" || name == "getOrientation")
                value = (isTouch && pressed && (name == "getTouchMajor" || name == "getToolMajor")) ? 8.f : 0.f;
            else if (name == "getAxisValue" && m.signature == "(II)F") {
                switch (int(argument(va))) {
                case 0:
                    value = e.x;
                    break;
                case 1:
                    value = e.y;
                    break;
                case 2:
                    value = pressed ? 1.f : 0.f;
                    break;
                case 4:
                case 5:
                case 6:
                case 7:
                    value = (isTouch && pressed) ? 8.f : 0.f;
                    break;
                case 9:
                    value = e.scroll;
                    break;
                case 27:
                    value = e.relative ? e.x : 0;
                    break;
                case 28:
                    value = e.relative ? e.y : 0;
                    break;
                }
            } else throw std::runtime_error("unsupported mouse query " + name);
            state().v[0] = {std::bit_cast<uint32_t>(value), 0};
            return 0;
        }
        throw std::runtime_error("unsupported key query " + name);
    }

    void Host::sendInput(Addr handle, Input event) {
        auto entry = [&](const char* name, const char* sig) { return natives.at({gameActivity, name, sig}); };
        if (event.kind == Input::character) {
            if (editor.visible && editor.character(wchar_t(event.code))) publishText();
            return;
        }
        if (event.kind == Input::release) {
            editor.cancelComposition();
            while (!controls.keys.empty()) {
                auto [code, press] = *controls.keys.begin();
                sendInput(handle, {Input::key, code, press.scan, false});
            }
            for (int mask : {1, 2, 4})
                if (controls.buttons & mask)
                    sendInput(
                        handle,
                        {Input::button, mask, 0, false, controls.mouseRelative, controls.current.x, controls.current.y}
                    );
            if (controls.touchActive)
                sendInput(handle, {Input::touch, 3, 0, false, false, controls.touchX, controls.touchY});
            return;
        }
        if (event.kind == Input::focus) {
            if (!event.code) {
                // 内嵌在 VS Code 标签页时焦点常切往代码编辑器或侧边栏：仅释放残留按键，不向 Guest 报失焦以免触发引擎 13 FPS 后台省电锁帧
                sendInput(handle, {Input::release});
                return;
            }
            call(entry("onWindowFocusChangedNative", "(JZ)V"), {env, activity, handle, Addr(1)});
            return;
        }
        if (event.kind == Input::resize) {
            if (event.code == graphics->layout.width && event.scan == graphics->layout.height) return;
            graphics->layout.resize(event.code, event.scan);
            graphics->invalidateLiveFrame();
            call(
                entry("onSurfaceChangedNative", "(JLandroid/view/Surface;III)V"),
                {env, activity, handle, window, 1, Addr(event.code), Addr(event.scan)}
            );
            call(
                entry("onContentRectChangedNative", "(JIIII)V"),
                {env, activity, handle, 0, 0, Addr(event.code), Addr(event.scan)}
            );
            if (nativeResizeEntry) {
                call(nativeResizeEntry, {env, activity, Addr(event.code), Addr(event.scan)});
            }
            if (auto redrawIt = natives.find(
                    {"com/google/androidgamesdk/GameActivity", "onSurfaceRedrawNeededNative", "(JLandroid/view/Surface;)V"}
                );
                redrawIt != natives.end()) {
                call(redrawIt->second, {env, activity, handle, window});
            }
            std::cout << "surface resized " << event.code << "x" << event.scan << std::endl;
            return;
        }
        const unsigned heldMeta = (controls.keys.contains(59) ? 0x41u : 0) | (controls.keys.contains(60) ? 0x81u : 0)
                                | (controls.keys.contains(113) ? 0x3000u : 0)
                                | (controls.keys.contains(114) ? 0x5000u : 0);
        const unsigned effMeta = heldMeta | event.explicitMeta;

        if (event.kind == Input::key && event.down && editor.visible) {
            // 桌面窗口由 WM_CHAR 提供字符（含 IME 结果）；远程视口流由 op:"text" 提供字符（若未标记 suppressChar 则按物理键回退合成）
            int        k     = event.code;
            const bool shift = (effMeta & 1u) != 0;
            const bool ctrl  = (effMeta & 0x1000u) != 0;
            if (k == 66 && returnPressed) {
                if (shift && editor.multiline) {
                    if (editor.character(L'\n')) publishText();
                } else call(returnPressed, {env, activity});
                return;
            }
            if (k == 67 || k == 112 || k == 21 || k == 22 || k == 122 || k == 123 || (k >= 29 && k <= 54)
                || (k >= 7 && k <= 16) || k == 62 || k == 55 || k == 56 || (k >= 68 && k <= 76)) {
                const bool wasEmptyBeforeBackspace = (k == 67 && !ctrl && editor.text().empty());
                if (ctrl && k == 50) {
                    std::wstring hostClip;
                    if (tryReadHostClipboard(hostClip) && !hostClip.empty()) {
                        clipboard = std::move(hostClip);
                    }
                }
                const bool changed = editor.edit(k, shift, ctrl, clipboard);
                if (ctrl && (k == 31 || k == 52) && !clipboard.empty()) {
                    (void)tryWriteHostClipboard(clipboard);
                }
                if (changed) {
                    publishText();
                } else if (wasEmptyBeforeBackspace && backspacePressed) {
                    call(backspacePressed, {env, activity});
                } else if (event.remoteKey && !event.suppressChar && !ctrl) {
                    const unsigned ch = keyCharacter(k, effMeta);
                    if (ch >= 32 && editor.character(wchar_t(ch))) {
                        publishText();
                    }
                }
                return;
            }
        }
        controls.when    = gameTime.read() / 1000000;
        controls.current = event;
        if (event.kind == Input::key) {
            if (event.down && !controls.keys.emplace(event.code, GameInput::Press{event.scan, controls.when}).second)
                return;
            if (event.down && graphics) controls.beginKey(event.code, graphics->swaps);
            auto it = controls.keys.find(event.code);
            if (it == controls.keys.end()) return;
            controls.downTime = it->second.time;
            if (!event.down) controls.keys.erase(it);
            controls.meta = ((controls.keys.contains(59) ? 0x41u : 0) | (controls.keys.contains(60) ? 0x81u : 0)
                             | (controls.keys.contains(113) ? 0x3000u : 0) | (controls.keys.contains(114) ? 0x5000u : 0))
                          | event.explicitMeta;
            controls.source = keyboard;
            controls.action = event.down ? 0 : 1;
            if (!controls.keyObject) controls.keyObject = object(keyEvent);
            controls.active = true;
            call(
                entry(event.down ? "onKeyDownNative" : "onKeyUpNative", "(JLandroid/view/KeyEvent;)Z"),
                {env, activity, handle, controls.keyObject}
            );
        } else if (event.kind == Input::touch) {
            if (controls.buttons) {
                for (int mask : {1, 2, 4}) {
                    if (controls.buttons & mask) {
                        sendInput(
                            handle,
                            {Input::button, mask, 0, false, controls.mouseRelative, controls.current.x, controls.current.y}
                        );
                    }
                }
                controls.when    = gameTime.read() / 1000000;
                controls.current = event;
            }
            const int act = event.code; // 0: DOWN, 1: UP, 2: MOVE, 3: CANCEL
            if (act == 0) {
                if (controls.touchActive) {
                    sendInput(handle, {Input::touch, 3, 0, false, false, controls.touchX, controls.touchY});
                    controls.when    = gameTime.read() / 1000000;
                    controls.current = event;
                }
                controls.touchActive   = true;
                controls.touchDownTime = controls.when;
                controls.touchX        = event.x;
                controls.touchY        = event.y;
            } else if (act == 2) {
                if (!controls.touchActive) return;
                controls.touchX = event.x;
                controls.touchY = event.y;
            } else if (act == 1 || act == 3) {
                if (!controls.touchActive) return;
                controls.touchActive = false;
            } else {
                return;
            }
            if (!controls.motionObject) controls.motionObject = object(motionEvent);
            controls.source        = touchscreen;
            controls.mouseRelative = false;
            controls.action        = unsigned(act);
            controls.downTime      = controls.touchDownTime;
            controls.active        = true;
            call(
                entry("onTouchEventNative", "(JLandroid/view/MotionEvent;IIIIIJJIIIIIIFF)Z"),
                {env,
                 activity,
                 handle,
                 controls.motionObject,
                 1,
                 0,
                 3,
                 controls.source,
                 controls.action,
                 controls.when,
                 controls.downTime,
                 0,
                 controls.meta,
                 0,
                 0,
                 0,
                 0},
                {1.f, 1.f}
            );
        } else {
            if (controls.touchActive) {
                sendInput(handle, {Input::touch, 3, 0, false, false, controls.touchX, controls.touchY});
                controls.when    = gameTime.read() / 1000000;
                controls.current = event;
            }
            if (!controls.motionObject) controls.motionObject = object(motionEvent);
            controls.source        = event.relative ? relativeMouse : mouse;
            controls.mouseRelative = event.relative;
            if (event.kind == Input::button) {
                if (bool(controls.buttons & event.code) == event.down) return;
                auto before = controls.buttons;
                if (event.down) controls.buttons |= event.code;
                else controls.buttons &= ~event.code;
                if (!before) controls.mouseDown = controls.when;
                controls.action = !before ? 0 : !controls.buttons ? 1 : event.down ? 11 : 12;
            } else if (event.kind == Input::wheel) controls.action = 8;
            else controls.action = (event.relative || controls.buttons) ? 2 : 7;
            controls.downTime = controls.buttons || event.kind == Input::button ? controls.mouseDown : controls.when;
            controls.active   = true;
            // GameActivity.processMotionEvent passes counts, device, source, action,
            // timestamps, flags, modifiers, action button, buttons, classification,
            // edge flags, and two FP precisions. Axis values come through JNI.
            call(
                entry("onTouchEventNative", "(JLandroid/view/MotionEvent;IIIIIJJIIIIIIFF)Z"),
                {env,
                 activity,
                 handle,
                 controls.motionObject,
                 1,
                 0,
                 2,
                 controls.source,
                 controls.action,
                 controls.when,
                 controls.downTime,
                 0,
                 controls.meta,
                 Addr(event.code),
                 controls.buttons,
                 0,
                 0},
                {1.f, 1.f}
            );
        }
        controls.active = false;
    }

    void Host::processInput(Addr handle) {
        auto* ui = graphics->nativeWindow();
        if (!ui) return;

        // 网易 PE 聊天界面（netease_chat_screen / chat_screen）在按 T 或点击顶部聊天图标打开后默认未聚焦底部输入框；
        // 延迟数帧确认若仍未触发 showKeyboard，则自动发送一次跨帧 Enter 聚焦输入框，使用户可直接敲键盘打字与输指令。
        const bool isChatScreen = (screen.find("chat_screen") != string::npos);
        if (isChatScreen && !lastWasChatScreen_) {
            chatAutoFocusCountdown_ = 6;
        } else if (!isChatScreen) {
            chatAutoFocusCountdown_ = 0;
        }
        lastWasChatScreen_ = isChatScreen;
        if (chatAutoFocusCountdown_ > 0) {
            --chatAutoFocusCountdown_;
            if (chatAutoFocusCountdown_ == 0 && isChatScreen && !editor.visible) {
                Input downEv{Input::key, 66, 28, true};
                Input upEv{Input::key, 66, 28, false};
                downEv.remoteKey    = true;
                downEv.suppressChar = true;
                upEv.remoteKey      = true;
                upEv.suppressChar   = true;
                ui->input.push(downEv);
                ui->input.push(upEv);
            }
        }

        std::vector<Input> batch;
        if (!deferredNextFrame_.empty()) {
            batch.swap(deferredNextFrame_);
        }
        auto fresh = ui->input.take();
        if (!fresh.empty()) {
            batch.insert(batch.end(), fresh.begin(), fresh.end());
        }
        if (batch.empty()) return;
        if (current || thread().wait != Thread::parked || uiCaller || pendingUi) {
            deferredNextFrame_.insert(deferredNextFrame_.end(), batch.begin(), batch.end());
            return;
        }

        std::array<bool, 256> guestKeyDownThisFrame{};
        unsigned              guestButtonsDownThisFrame = 0;
        bool                  guestTouchDownThisFrame   = false;
        bool                  sawInteractiveInput       = false;
        for (size_t idx = 0; idx < batch.size(); ++idx) {
            auto e = batch[idx];
            if (e.kind != Input::resize && stage != Stage::frame && stage != Stage::done) continue;
            if (e.kind == Input::button || e.kind == Input::touch || e.kind == Input::key || e.kind == Input::wheel) {
                sawInteractiveInput = true;
            }
            if (e.kind == Input::key && e.code > 0 && static_cast<size_t>(e.code) < guestKeyDownThisFrame.size()) {
                if (!e.down && guestKeyDownThisFrame[static_cast<size_t>(e.code)]) {
                    // 避免同帧 KeyDown+KeyUp（如 action="press"）被游戏引擎同帧采样抵消，推迟到下一帧释放
                    deferredNextFrame_.push_back(e);
                    continue;
                }
            } else if (e.kind == Input::button) {
                if (!e.down && (guestButtonsDownThisFrame & unsigned(e.code))) {
                    deferredNextFrame_.insert(deferredNextFrame_.end(), batch.begin() + idx, batch.end());
                    break;
                }
            } else if (e.kind == Input::touch) {
                if ((e.code == 1 || e.code == 3) && guestTouchDownThisFrame) {
                    deferredNextFrame_.insert(deferredNextFrame_.end(), batch.begin() + idx, batch.end());
                    break;
                }
            }
            if (e.kind == Input::touch) {
                e.x = std::clamp(e.x, 0.f, float((std::max)(1, graphics->layout.width - 1)));
                e.y = std::clamp(e.y, 0.f, float((std::max)(1, graphics->layout.height - 1)));
                if (!graphics->layout.pointer(e.x, e.y)) {
                    if (e.code != 1 && e.code != 3) continue;
                    e.x = std::clamp(e.x, 0.f, float((std::max)(1, graphics->layout.canvasWidth - 1)));
                    e.y = std::clamp(e.y, 0.f, float((std::max)(1, graphics->layout.canvasHeight - 1)));
                }
            } else if ((e.kind == Input::move || e.kind == Input::button || e.kind == Input::wheel) && !e.relative
                       && !graphics->layout.pointer(e.x, e.y) && !(e.kind == Input::button && !e.down)) {
                continue;
            }
            const bool willGoToGuestKeyDown =
                (e.kind == Input::key && e.down && !editor.visible && e.code > 0
                 && static_cast<size_t>(e.code) < guestKeyDownThisFrame.size());
            const bool willGoToGuestButtonDown = (e.kind == Input::button && e.down);
            const bool willGoToGuestTouchDown  = (e.kind == Input::touch && e.code == 0);
            sendInput(handle, e);
            if (willGoToGuestKeyDown) {
                guestKeyDownThisFrame[static_cast<size_t>(e.code)] = true;
            }
            if (willGoToGuestButtonDown) {
                guestButtonsDownThisFrame |= unsigned(e.code);
            }
            if (willGoToGuestTouchDown) {
                guestTouchDownThisFrame = true;
            }
        }
        if (sawInteractiveInput) {
            noteInteractiveInput();
        }
    }
} // namespace apk
