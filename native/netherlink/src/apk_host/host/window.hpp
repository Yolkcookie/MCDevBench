#pragma once
#include "input.hpp"
#include <windows.h>
#include <atomic>
#include <future>
#include <mutex>
#include <string>
#include <thread>

namespace apk {
    // 独立 Win32 消息循环窗口，支持前台原生键鼠游玩与后台停靠 WGC 视口推流切换
    class Window {
    public:
        explicit Window(bool startParked = false);
        ~Window();
        HWND       handle() const { return hwnd; }
        bool       closed() const { return closing.load(); }
        bool       isParked() const { return parkedState.load(std::memory_order_acquire); }
        bool       isOffscreen() const;
        void       setParked(bool parked);
        void       resizeParked(int clientWidth, int clientHeight);
        void       setLaneCount(unsigned lanes) {
            laneCount_.store(lanes >= 2u ? lanes : 1u, std::memory_order_release);
            dualLaneMode_.store(lanes >= 2u, std::memory_order_release);
        }
        void       setDualLaneMode(bool dualLane) { setLaneCount(dualLane ? 3u : 1u); }
        void       setLoadingStage(const wchar_t* stepBadge, const wchar_t* title, const wchar_t* detail, int stepIdx = 1, int totalSteps = 4);
        void       markInWorld();
        void       markOutOfWorld();
        bool       isAltTouchMode() const noexcept { return altTouchMode_.load(std::memory_order_acquire); }
        bool       isPointerCaptured() const noexcept { return capturedState_.load(std::memory_order_acquire); }
        void       toggleAltTouchMode();
        InputQueue input;
        void       gameplay(bool active);
        void       textInput(bool enabled);
        void       update(unsigned frames, unsigned fpsTenths);
        static int keyCode(unsigned key);

    private:
        static LRESULT CALLBACK proc(HWND, UINT, WPARAM, LPARAM);
        static LRESULT CALLBACK loadingOverlayProc(HWND, UINT, WPARAM, LPARAM);
        void                    pump(std::promise<HWND> ready, bool initialParked);
        void                    applyParkedState(HWND, bool targetParked);
        void                    applyParkedClientSize(HWND, int clientWidth, int clientHeight);
        void                    refreshLoadingPresentation(HWND);
        void                    syncLoadingOverlayGeometry(HWND);
        void                    paintLoadingCard(HWND, HDC);
        void                    toggleFullscreen(HWND);
        void                    applyAltTouchToggle(HWND);
        void                    releaseMouse(HWND);
        void                    clip(HWND);
        void                    grab(HWND);
        void                    onInput(HWND, UINT, WPARAM, LPARAM);
        bool                    fullscreen{}, inGame{}, captured{}, rawMouse{}, cursorHidden_{};
        bool                    touchDragging{}, swallowAltEnterUp_{};
        unsigned                lastFrames_{}, lastFpsTenths_{};
        POINT                   lastRawAbs{};
        bool                    hasLastRawAbs{};
        WINDOWPLACEMENT         placement{sizeof(WINDOWPLACEMENT)};
        RECT                    savedNormalRect{0, 0, 0, 0};
        std::atomic<bool>       closing{};
        std::atomic<bool>       parkedState{};
        std::atomic<bool>       dualLaneMode_{true};
        std::atomic<unsigned>   laneCount_{3u};
        std::atomic<bool>       firstFramePresented{};
        std::atomic<bool>       inWorldState{};
        std::atomic<bool>       altTouchMode_{false};
        std::atomic<bool>       capturedState_{false};
        ULONGLONG               createdTickMs_{GetTickCount64()};
        std::mutex              loadingMutex_;
        std::wstring            loadingBadge_{L"\x9636\x6bb5 1/4"};
        std::wstring            loadingTitle_{L"\x6b63\x5728\x542f\x52a8 APK \x52a8\x6001\x8f6c\x8bd1\x5668..."};
        std::wstring            loadingDetail_{L"\x6b63\x5728\x521d\x59cb\x5316 ANGLE Direct3D 11 \x56fe\x5f62\x540e\x7aef\x4e0e\x8fd0\x884c\x73af\x5883..."};
        int                     loadingStepIdx_{1};
        int                     loadingTotalSteps_{4};
        bool                    loadingTimerActive_{};
        HWND                    loadingOverlayHwnd_{};
        bool                    editing{}, composing{};
        bool                    resumeOnHud{};
        HWND                    hwnd{};
        std::thread             ui;
    };
} // namespace apk
