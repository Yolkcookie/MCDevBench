#pragma once
#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <deque>
#include <mutex>
#include <optional>
#include <map>
#include <utility>

namespace apk {
    // Win32 owns the producer. Only the emulation thread may call guest JNI.
    struct Input {
        enum Kind { key, move, button, wheel, touch, release, resize, focus, character } kind;
        int      code{}, scan{};
        bool     down{}, relative{};
        float    x{}, y{}, scroll{};
        bool     remoteKey{}, suppressChar{};
        unsigned explicitMeta{};
    };

    class InputQueue {
        std::mutex        mutex;
        std::deque<Input> pending;
        std::atomic<bool> hasPending_{false};

    public:
        static constexpr size_t maxQueuedEvents = 2048;

        bool hasPending() const noexcept { return hasPending_.load(std::memory_order_acquire); }

        void push(Input event) {
            std::lock_guard guard(mutex);
            if (!pending.empty()) {
                auto& last = pending.back();
                if (event.kind == Input::resize && last.kind == event.kind) {
                    last = event;
                    hasPending_.store(true, std::memory_order_release);
                    return;
                }
                if (event.kind == Input::move && last.kind == event.kind && last.relative == event.relative) {
                    if (event.relative) {
                        last.x += event.x;
                        last.y += event.y;
                    } else last = event;
                    hasPending_.store(true, std::memory_order_release);
                    return;
                }
                if (event.kind == Input::touch && event.code == 2 && last.kind == Input::touch && last.code == 2) {
                    last = event;
                    hasPending_.store(true, std::memory_order_release);
                    return;
                }
            }
            // A stalled guest must not accumulate minutes of mouse movement.
            if (pending.size() >= maxQueuedEvents) {
                pending.clear();
                pending.push_back({Input::release});
            }
            pending.push_back(event);
            hasPending_.store(true, std::memory_order_release);
        }
        std::deque<Input> take() {
            std::lock_guard   guard(mutex);
            std::deque<Input> batch;
            std::array<int, 16> downKeyList{};
            size_t              downKeyCount = 0;
            unsigned            downButtons  = 0;
            bool                sawTouchDown = false;

            auto hasDownKey = [&](int code) {
                for (size_t i = 0; i < downKeyCount; ++i) {
                    if (downKeyList[i] == code) return true;
                }
                return false;
            };

            while (!pending.empty()) {
                const auto& next = pending.front();
                // 同一帧内若刚按下按键/鼠标/触点紧接着抬起，将抬起事件保留到下一帧，防止引擎尚未 tick 即被同帧抵消
                if (next.kind == Input::key) {
                    if (!next.down && hasDownKey(next.code)) break;
                    if (next.down && downKeyCount < downKeyList.size() && !hasDownKey(next.code)) {
                        downKeyList[downKeyCount++] = next.code;
                    }
                } else if (next.kind == Input::button) {
                    if (!next.down && (downButtons & unsigned(next.code))) break;
                    if (next.down) downButtons |= unsigned(next.code);
                } else if (next.kind == Input::touch) {
                    if ((next.code == 1 || next.code == 3) && sawTouchDown) break;
                    if (next.code == 0) sawTouchDown = true;
                }
                batch.push_back(next);
                pending.pop_front();
            }
            hasPending_.store(!pending.empty(), std::memory_order_release);
            return batch;
        }
    };

    struct GameInput {
        struct Press {
            int      scan;
            uint64_t time;
        };
        std::map<int, Press> keys;
        uint64_t             keyObject{}, motionObject{}, when{}, downTime{}, mouseDown{}, touchDownTime{};
        bool                 mouseRelative{}, touchActive{};
        float                touchX{}, touchY{};
        Input                current{};
        unsigned             buttons{}, meta{}, action{}, source{};
        bool                 active{}, inGame{};

        // 打开背包/聊天/暂停等全屏菜单的前几帧短时退回串行调度，防止顶层界面切换前触发并发竞态
        static constexpr unsigned uiTransitionHoldSwaps = 24;
        void beginKey(int key, unsigned swap) {
            if (!inGame) return;
            switch (key) {
            case 33:  // E
            case 48:  // T
            case 76:  // /
            case 111: // Escape
                uiRequest = swap;
                break;
            }
        }
        void gameplay(bool activeState) {
            inGame = activeState;
            if (!activeState) uiRequest.reset();
        }
        bool canPair(unsigned swap) const {
            return inGame && (!uiRequest || swap - *uiRequest >= uiTransitionHoldSwaps);
        }

    private:
        std::optional<unsigned> uiRequest;
    };
} // namespace apk
