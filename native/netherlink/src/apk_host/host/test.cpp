#include "storage.hpp"
#include "audio_resampler.hpp"
#include "guest_mutex.hpp"
#include "program_cache.hpp"
#include "trace_profile.hpp"
#include "silent_packs.hpp"
#include "mappings.hpp"
#include "window.hpp"
#include "presentation.hpp"
#include "textbox.hpp"
#include <dwmapi.h>
#include <array>
#include <climits>
#include <iostream>

namespace {
    void check(bool valid) {
        if (!valid) throw std::runtime_error("native APK host regression");
    }

    void traceProfile() {
        using namespace apk;
        const std::filesystem::path file = std::filesystem::temp_directory_path() / "nl-trace-test.bin";
        TraceProfile                profile;
        profile.identity = "image1";
        profile.images.push_back({0x10000, 256, "fixture"});
        profile.seeds.push_back({0x10000, 0, 20, 1, 18, 2});
        check(profile.valid() && profile.seeds[0].preferTaken());
        check(profile.save(file));
        profile.seeds.clear();
        check(profile.load(file) && profile.seeds.size() == 1 && profile.seeds[0].taken == 18);
        profile.seeds[0].taken = 17;
        check(!profile.seeds[0].preferTaken());
        profile.seeds[0].pc += 2;
        check(!profile.valid());
        profile.seeds[0].pc = 0x10100;
        check(!profile.valid());
        profile.identity = "other";
        check(!profile.load(file) && profile.seeds.empty());
        profile.identity = "image1";
        std::ofstream(file, std::ios::binary) << "corrupt";
        check(!profile.load(file));
        check(TraceProfile::forward(0xb4000060) == 3 && TraceProfile::forward(0x36000060) == 3);
        check(!TraceProfile::forward(0x54ffffe1) && !TraceProfile::forward(0x5400006e));
        std::error_code ec;
        std::filesystem::remove(file, ec);
    }

    void guestMutexes128() {
        using namespace apk;
        GuestMutexes locks;
        constexpr uint64_t m1 = 0x40001000ULL;
        constexpr uint64_t m2 = 0x40001008ULL;

        // 512 分槽快速路径：加锁、同线程重入、跨线程忙冲突、无等待者解锁
        check(locks.fast(m1, 1, false, true) == GuestMutexes::Result::success);
        check(locks.fast(m1, 1, false, true) == GuestMutexes::Result::success);
        check(locks.fast(m1, 2, false, true) == GuestMutexes::Result::busy);
        check(locks.fast(m1, 1, true, true) == GuestMutexes::Result::success);
        check(locks.fast(m1, 1, true, true) == GuestMutexes::Result::success);

        // whileIdle 仅在目标锁完全空闲时放行
        bool ran = false;
        check(locks.whileIdle(m1, true, [&]() noexcept {
            ran = true;
            return true;
        }));
        check(ran);

        // 超过 32 线程的 128 位等待图（覆盖低 64 位边界 63 与高 64 位 64/95/127）
        check(locks.acquire(m2, 1, true));
        check(!locks.acquire(m2, 95, true));
        check(!locks.acquire(m2, 64, true));
        check(!locks.acquire(m2, 63, true));
        check(!locks.acquire(m2, 127, true));
        // 有等待者时解锁必须退回慢路径通知调度器唤醒
        check(locks.fast(m2, 1, true, true) == GuestMutexes::Result::defer);
        auto w1 = locks.release(m2, 1);
        check(w1 && *w1 == 63);
        check(locks.acquire(m2, 63, true));
        auto w2 = locks.release(m2, 63);
        check(w2 && *w2 == 64);
        check(locks.acquire(m2, 64, true));
        auto w3 = locks.release(m2, 64);
        check(w3 && *w3 == 95);
        check(locks.acquire(m2, 95, true));
        auto w4 = locks.release(m2, 95);
        check(w4 && *w4 == 127);
        check(locks.acquire(m2, 127, true));
        check(!locks.release(m2, 127).has_value());

        // reacquire 验证条件变量唤醒后的非入队试探与成功清零
        uint64_t pending = m2;
        check(locks.acquire(m2, 2, true));
        check(!locks.reacquire(pending, 70, false) && pending == m2);
        check(!locks.release(m2, 2).has_value());
        check(locks.reacquire(pending, 70, true) && pending == 0);
        check(!locks.release(m2, 70).has_value());
    }

    void programCache() {
        using namespace apk;
        const std::filesystem::path path = std::filesystem::temp_directory_path() / "nl-program-test.bin";
        const string                key("a\0b", 3);
        ProgramCache                cache;
        Bytes                       data{1, 2, 0, 4}, out(4, 0);
        cache.put(key, data);
        check(!cache.get("a", out.data(), out.size()));
        check(cache.get(key, nullptr, 0) == 4);
        check(cache.get(key, out.data(), 3) == 4 && out[0] == 0);
        check(cache.get(key, out.data(), 4) == 4 && data == out);
        check(cache.save(path));
        cache.put(key, Bytes{4, 3, 2, 1});
        check(cache.save(path));
        ProgramCache warm;
        check(warm.load(path) && !warm.writes);
        check(warm.get(key, out.data(), 4) == 4 && out.front() == 4 && out.back() == 1);
        // An incomplete or modified record must never reach the driver.
        std::fstream f(path, std::ios::binary | std::ios::in | std::ios::out);
        f.seekp(-1, std::ios::end).put(9);
        f.close();
        ProgramCache broken;
        check(!broken.load(path) && !broken.get(key, out.data(), 4));
        std::ofstream(path, std::ios::binary) << "bad";
        check(!broken.load(path));
        for (size_t i = 0; i < ProgramCache::maxEntries + 1; ++i) broken.put(std::to_string(i), data);
        check(!broken.get("0", nullptr, 0) && broken.get("1", nullptr, 0) == 4);
        std::error_code ec;
        std::filesystem::remove(path, ec);
    }
    void textBox() {
        using namespace apk;
        TextBox            box;
        std::wstring       clipboard;
        const std::wstring mixed = L"A\u77f3\U0001f642";
        check(utf16(utf8(mixed)) == mixed);
        box.show(mixed, 5, true, false, false);
        check(box.visible && box.text() == mixed && box.caret() == 4);
        box.setCaret(3);
        check(box.caret() == 2);
        check(box.edit(112, false, false, clipboard) && box.text() == L"A\u77f3");
        check(!box.character(0xd83d) && box.character(0xde42));
        check(box.text() == mixed && box.caret() == 4);
        check(!box.character(0xd83d) && !box.character(0xde42));
        check(box.edit(67, false, false, clipboard) && box.text() == L"A\u77f3");
        box.edit(21, true, false, clipboard);
        check(box.character(L'B') && box.text() == L"AB");
        check(!box.character(L'\n'));
        box.edit(29, false, true, clipboard);
        check(box.edit(52, false, true, clipboard) && box.text().empty() && clipboard == L"AB");
        check(box.edit(50, false, true, clipboard) && box.text() == clipboard);
        box.setCaret(-1);
        check(!box.caret());
        box.setCaret(1000);
        check(box.caret() == 2);
        box.show(L"", 3, true, true, false);
        check(!box.character(L'c') && box.replace(L"1a234") && box.text() == L"123");
        box.show(L"", 0, false, false, true);
        check(box.character(L'\n'));
        check(!box.character(0xd83d));
        box.hide();
        check(!box.visible);
        box.show(L"x", 30, true, false, false);
        check(!box.character(0xde42) && box.text() == L"x");
        // 验证 setSelection 与光标移动变更返回契约（供 nativeSetTextboxText(String, int, int) 同步选区）
        box.show(L"/give @s dirt", 64, true, false, false);
        check(box.selectionStart() == 13 && box.selectionEnd() == 13);
        box.setSelection(1, 5);
        check(box.selectionStart() == 1 && box.selectionEnd() == 5 && box.caret() == 5);
        check(box.replace(L"tp") && box.text() == L"/tp @s dirt" && box.selectionStart() == 3 && box.selectionEnd() == 3);
        check(box.edit(122, false, false, clipboard) && box.caret() == 0);
        check(!box.edit(122, false, false, clipboard));
        check(box.edit(123, true, false, clipboard) && box.selectionStart() == 0 && box.selectionEnd() == 11);
    }
    void soundCatalog() {
        using namespace apk;
        struct Pack final : Source {
            bool contains(const string& key) const override {
                return !key.starts_with("assets/assets/resource_packs/missing/");
            }
            size_t              size(const string&) const override { return 3; }
            Bytes               read(const string&, size_t) override { return {1, 2, 3}; }
            std::vector<string> list(string_view) const override { return {"pack"}; }
        } source;
        SilentPacks silent(source);
        string      path = "assets/assets/resource_packs/vanilla/sounds/sound_definitions.json";
        check(silent.contains(path) && silent.size(path) == 2 && silent.read(path, 2) == Bytes{'{', '}'});
        check(source.size(path) == 3 && source.read(path, 3) == Bytes{1, 2, 3});
        check(!silent.contains("assets/assets/resource_packs/missing/sounds/sound_definitions.json"));
        check(silent.read("assets/misc/sounds/sound_definitions.json", 3) == Bytes{1, 2, 3});
        check(silent.list("") == source.list(""));
        bool rejected = false;
        try {
            silent.read(path, 1);
        } catch (const std::runtime_error&) {
            rejected = true;
        }
        check(rejected);
    }
    void audioResamplerAndSymbols() {
        using namespace apk;
        check(audio_detail::isAAudioSymbolName("AAudio_createStreamBuilder"));
        check(audio_detail::isAAudioSymbolName("AAudioStream_requestStart"));
        check(audio_detail::isAAudioSymbolName("__nl_aaudio_pump_loop"));
        check(!audio_detail::isAAudioSymbolName("eglSwapBuffers"));

        // 48000 Hz 立体声 Float -> 44100 Hz 立体声 Pcm16 重采样
        std::vector<float> srcF32(512U * 2U, 0.0f);
        for (uint32_t i = 0; i < 512U; ++i) {
            const float v       = 0.5f * std::sin(float(i) * 0.1f);
            srcF32[i * 2U]      = v;
            srcF32[i * 2U + 1U] = -v;
        }
        std::vector<int16_t> outI16(441U * 2U, 0);
        check(audio_detail::convertPcmPreview(
            48000, 2, 2, reinterpret_cast<const uint8_t*>(srcF32.data()), 512U,
            44100, 2, 2, reinterpret_cast<uint8_t*>(outI16.data()), 441U
        ));
        int32_t peak = 0;
        for (int16_t s : outI16) peak = std::max<int32_t>(peak, std::abs(int(s)));
        check(peak > 12000 && peak < 20000);

        // 48000 Hz 立体声 I16 -> 16000 Hz 单声道 Pcm16 缩混（蓝牙免提设备兼容）
        std::vector<int16_t> srcI16(256U * 2U, 0);
        for (uint32_t i = 0; i < 256U; ++i) {
            srcI16[i * 2U]      = 20000;
            srcI16[i * 2U + 1U] = 10000;
        }
        std::vector<int16_t> outMono(160U, 0);
        check(audio_detail::convertPcmPreview(
            48000, 2, 1, reinterpret_cast<const uint8_t*>(srcI16.data()), 256U,
            16000, 1, 2, reinterpret_cast<uint8_t*>(outMono.data()), 160U
        ));
        check(outMono[80] > 14500 && outMono[80] < 15500);
    }
    void gameControls() {
        using namespace apk;
        check(
            Window::keyCode('W') == 51 && Window::keyCode('A') == 29 && Window::keyCode('S') == 47
            && Window::keyCode('D') == 32
        );
        check(Window::keyCode(VK_ESCAPE) == 111 && Window::keyCode(VK_SPACE) == 62 && Window::keyCode(VK_SHIFT) == 59);
        check(Window::keyCode(VK_MENU) == 57 && Window::keyCode(VK_LMENU) == 57 && Window::keyCode(VK_RMENU) == 58);
        // 验证打开背包/聊天/暂停等全屏菜单时的短窗口串行保护与无符号回绕
        GameInput controls;
        controls.gameplay(true);
        controls.beginKey(Window::keyCode('W'), 42);
        check(controls.canPair(42));
        for (unsigned key : {unsigned('E'), unsigned('T'), unsigned(VK_OEM_2), unsigned(VK_ESCAPE)}) {
            controls.beginKey(Window::keyCode(key), 42);
            check(!controls.canPair(42));
            check(!controls.canPair(42 + GameInput::uiTransitionHoldSwaps - 1));
            check(controls.canPair(42 + GameInput::uiTransitionHoldSwaps));
            controls.beginKey(Window::keyCode(key), 200);
            controls.gameplay(false);
            check(!controls.canPair(400));
            controls.gameplay(true);
            check(controls.canPair(201));
        }
        controls.beginKey(Window::keyCode('E'), UINT_MAX - 10);
        check(!controls.canPair(0) && controls.canPair(GameInput::uiTransitionHoldSwaps));
        InputQueue queue;
        queue.push({Input::move, 0, 0, false, true, 3, -9});
        queue.push({Input::move, 0, 0, false, true, 5, 4});
        queue.push({Input::key, 51, 17, true});
        queue.push({Input::move, 0, 0, false, false, 110, 320});
        queue.push({Input::move, 0, 0, false, false, 300, 200});
        queue.push({Input::resize, 1500, 950});
        queue.push({Input::resize, 2880, 1659});
        auto batch = queue.take();
        check(batch.size() == 4 && batch[0].x == 8 && batch[0].y == -5);
        check(batch[1].down && batch[2].x == 300 && batch[2].y == 200);
        check(batch[3].code == 2880 && batch[3].scan == 1659 && queue.take().empty());
        // 连续触屏滑动仅合并相邻的 ACTION_MOVE，完整保留 ACTION_DOWN 与 ACTION_UP
        queue.push({Input::touch, 0, 0, true, false, 640, 360});
        queue.push({Input::touch, 2, 0, true, false, 700, 355});
        queue.push({Input::touch, 2, 0, true, false, 760, 350});
        queue.push({Input::touch, 1, 0, false, false, 760, 350});
        auto touchBatch = queue.take();
        check(
            touchBatch.size() == 2 && touchBatch[0].code == 0 && touchBatch[1].code == 2 && touchBatch[1].x == 760
            && touchBatch[1].y == 350
        );
        auto touchUpBatch = queue.take();
        check(touchUpBatch.size() == 1 && touchUpBatch[0].code == 1 && queue.take().empty());
        // 同帧快速按键按下+抬起必须拆分为相邻两帧投递，防止游戏帧内按键状态被瞬间抵消
        queue.push({Input::key, 33, 18, true});
        queue.push({Input::key, 33, 18, false});
        auto keyDownBatch = queue.take();
        auto keyUpBatch   = queue.take();
        check(keyDownBatch.size() == 1 && keyDownBatch[0].down && keyUpBatch.size() == 1 && !keyUpBatch[0].down);
        for (int i = 0; i < int(InputQueue::maxQueuedEvents) + 1; i++) queue.push({Input::key, 51, 17, true});
        auto overflow = queue.take();
        check(overflow.size() == 2 && overflow.front().kind == Input::release);

        Presentation screen;
        screen.resize(2880, 1659);
        check(screen.drawWidth == 2880 && screen.drawHeight == 1620 && screen.bottom == 19);
        float x = 1440, y = 830;
        check(screen.pointer(x, y) && x == 640 && y == 360);
        x = 100;
        y = 5;
        check(!screen.pointer(x, y));
        check(screen.glX(1280) == 2880 && screen.glY(720) == 1639);
        screen.resize(0, 0);
        check(screen.width == 2880 && screen.height == 1659);
        screen.viewport(0, 0, 1280, 720);
        check(screen.scaled());
        screen.viewport(0, 0, 2880, 1659);
        check(!screen.scaled());
        // 非 16:9 奇数高度视口下，引擎采纳精确尺寸或 1px 偶数对齐画布后均应消除黑边
        screen.resize(980, 609);
        check(screen.scaled() && screen.bottom > 0);
        screen.viewport(0, 0, 980, 608);
        check(screen.canvasWidth == 980 && screen.canvasHeight == 608 && screen.drawHeight >= 608 && screen.bottom <= 1);
        screen.viewport(0, 0, 980, 609);
        check(!screen.scaled() && screen.left == 0 && screen.bottom == 0);
        screen.resize(1920, 720);
        check(screen.left > 0 && screen.bottom == 0);
    }
    // Requires an interactive desktop. Only run on explicit --window.
    void windowLifecycle() {
        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        HWND handle;
        {
            apk::Window window;
            handle = window.handle();
            RECT client{};
            check(IsWindowVisible(handle) && GetClientRect(handle, &client));
            check(client.right == 1280 && client.bottom == 720);
            auto style = GetWindowLongPtrW(handle, GWL_STYLE);
            check((style & WS_MAXIMIZEBOX) && (style & WS_THICKFRAME));
            window.input.take();
            check(SendMessageTimeoutW(handle, WM_SYSCOMMAND, SC_MAXIMIZE, 0, SMTO_ABORTIFHUNG, 3000, nullptr) != 0);
            check(IsZoomed(handle));
            check(GetClientRect(handle, &client));
            auto events = window.input.take();
            check(std::any_of(events.begin(), events.end(), [&](auto e) {
                return e.kind == apk::Input::resize && e.code == client.right && e.scan == client.bottom;
            }));
            check(SendMessageTimeoutW(handle, WM_SYSCOMMAND, SC_RESTORE, 0, SMTO_ABORTIFHUNG, 3000, nullptr) != 0);
            check(GetClientRect(handle, &client) && client.right == 1280 && client.bottom == 720);
            auto toggle = [&](LPARAM flags = 0) {
                check(SendMessageTimeoutW(handle, WM_KEYDOWN, VK_F11, flags, SMTO_ABORTIFHUNG, 3000, nullptr) != 0);
            };
            auto        monitor = MonitorFromWindow(handle, MONITOR_DEFAULTTONEAREST);
            MONITORINFO display{sizeof(MONITORINFO)};
            check(GetMonitorInfoW(monitor, &display));
            toggle();
            toggle(1ll << 30); // auto-repeat must not immediately leave fullscreen
            check(!(GetWindowLongPtrW(handle, GWL_STYLE) & WS_CAPTION));
            check(
                GetClientRect(handle, &client) && client.right == display.rcMonitor.right - display.rcMonitor.left
                && client.bottom == display.rcMonitor.bottom - display.rcMonitor.top
            );
            toggle();
            check((GetWindowLongPtrW(handle, GWL_STYLE) & WS_CAPTION) != 0);
            check(GetClientRect(handle, &client) && client.right == 1280 && client.bottom == 720);
            // Exercise live changes without writing to the user's registry.
            BOOL initial = FALSE;
            if (SUCCEEDED(DwmGetWindowAttribute(handle, DWMWA_USE_IMMERSIVE_DARK_MODE, &initial, sizeof(initial)))) {
                for (UINT msg : {WM_SETTINGCHANGE, WM_THEMECHANGED}) {
                    const BOOL opposite = !initial;
                    check(SUCCEEDED(
                        DwmSetWindowAttribute(handle, DWMWA_USE_IMMERSIVE_DARK_MODE, &opposite, sizeof(opposite))
                    ));
                    BOOL changed = initial;
                    check(
                        SUCCEEDED(
                            DwmGetWindowAttribute(handle, DWMWA_USE_IMMERSIVE_DARK_MODE, &changed, sizeof(changed))
                        )
                        && bool(changed) == bool(opposite)
                    );
                    check(SendMessageTimeoutW(handle, msg, 0, 0, SMTO_ABORTIFHUNG, 2000, nullptr) != 0);
                    BOOL restored = opposite;
                    check(
                        SUCCEEDED(
                            DwmGetWindowAttribute(handle, DWMWA_USE_IMMERSIVE_DARK_MODE, &restored, sizeof(restored))
                        )
                        && bool(restored) == bool(initial)
                    );
                }
                std::cout << "caption=" << (initial ? "dark" : "light") << " theme notifications passed\n";
            } else std::cout << "DWM theme query unavailable; skipped caption checks\n";
            window.update(123, 245);
            wchar_t caption[128]{};
            for (unsigned attempt = 0; attempt < 100; attempt++) {
                GetWindowTextW(handle, caption, 128);
                if (std::wstring_view(caption).ends_with(L"24.5 FPS  |  frame 123")) break;
                Sleep(10);
            }
            check(std::wstring_view(caption).ends_with(L"24.5 FPS  |  frame 123"));
            check(SendMessageTimeoutW(handle, WM_CLOSE, 0, 0, SMTO_ABORTIFHUNG, 2000, nullptr) != 0);
            // The rendering thread still owns the EGL surface at this point.
            check(window.closed() && !IsWindowVisible(handle) && IsWindow(handle));
        }
        check(!IsWindow(handle));
    }

    template <class F>
    void rejects(F fn) {
        try {
            fn();
        } catch (const std::runtime_error&) {
            return;
        }
        throw std::runtime_error("invalid archive accepted");
    }

    std::filesystem::path archiveTestPath() {
        return std::filesystem::temp_directory_path() / "nl-archive-test.zip";
    }

    // Single raw-deflate ZIP entry "assets/a": "abc". No APK, Android SDK or interpreter required.
    void fixture(bool corrupt) {
        std::ofstream file(archiveTestPath(), std::ios::binary);
        auto          u16    = [&](uint16_t v) { file.write(reinterpret_cast<const char*>(&v), 2); };
        auto          u32    = [&](uint32_t v) { file.write(reinterpret_cast<const char*>(&v), 4); };
        auto          common = [&] {
            u16(20);
            u16(0);
            u16(8);
            u32(0);
            u32(corrupt ? 0 : 0x352441c2);
            u32(5);
            u32(3);
            u16(8);
            u16(0);
        };
        u32(0x04034b50);
        common();
        file.write("assets/a\x4b\x4c\x4a\x06\x00", 13);
        u32(0x02014b50);
        u16(20);
        common();
        u16(0);
        u16(0);
        u16(0);
        u32(0);
        u32(0);
        file.write("assets/a", 8);
        u32(0x06054b50);
        u32(0);
        u16(1);
        u16(1);
        u32(54);
        u32(43);
        u16(0);
        file.close();
        check(file.good());
    }
} // namespace

int main(int argc, char** argv) {
    using namespace apk;
    try {
        if (argc == 2 && string_view(argv[1]) == "--window") {
            windowLifecycle();
            return 0;
        }
        check(argc == 1);
        traceProfile();
        guestMutexes128();
        programCache();
        gameControls();
        textBox();
        soundCatalog();
        audioResamplerAndSymbols();
        // Large PROT_NONE reservations cost no backing memory. Splitting one with
        // MAP_FIXED must not free the adjacent reservations or lose protected data.
        Mappings mappings;
        using Change = std::array<Addr, 4>;
        std::vector<Change> calls;
        auto change = [&](Addr p, Addr length, unsigned mode, int op) { calls.push_back({p, length, mode, Addr(op)}); };
        auto p      = mappings.apply("mmap", 0, 1ull << 32, 0, 0x4022, change);
        check(p == Mappings::low && calls.empty());
        auto mid = p + 4096;
        check(mappings.apply("mmap", mid, 8192, 3, 0x32, change) == mid);
        check(calls.size() == 1 && calls.back() == Change{mid, 8192, 3, 0});
        mappings.apply("mprotect", mid, 4096, 0, 0, change);
        check(calls.back() == Change{mid, 4096, 0, 2});
        mappings.apply("mprotect", mid, 4096, 3, 0, change);
        check(calls.back() == Change{mid, 4096, 3, 2});
        mappings.apply("munmap", mid, 4096, 0, 0, change);
        check(calls.back() == Change{mid, 4096, 0, 1});
        rejects([&] { mappings.apply("mprotect", mid, 8192, 3, 0, change); });
        rejects([&] { mappings.apply("mmap", 4096, 4096, 3, 0x32, change); });
        rejects([&] { mappings.apply("mmap", 0, Mappings::limit, 3, 0x22, change); });
        check(calls.size() == 4);
        mappings.apply("munmap", p, 4096, 0, 0, change);
        check(calls.size() == 4);
        fixture(false);
        {
            Archive source(archiveTestPath());
            check(source.size("assets/a") == 3 && source.read("assets/a", 3) == Bytes{'a', 'b', 'c'});
            auto copy = source.read("assets/a", 3);
            copy[0]   = 'X';
            check(source.read("assets/a", 3) == Bytes{'a', 'b', 'c'});
            check(source.list("assets/") == std::vector<string>{"a"} && source.list("not/a/pack").empty());
            rejects([&] { source.read("assets/a", 2); });
            rejects([&] { source.read("missing", 10); });
            auto fs = memoryStorage(source);
            check(normalize("data//./files/") == "/data/files");
            check(normalize("/data/files/../x").empty() && normalize("C:\\x").empty());
            check(!fs->create("/data/private", false) && !fs->create("/data/files/../x", false));
            check(!fs->create("/data/files/missing/x", true));
            check(fs->install("assets", "/data/files/pkg", true));
            check(fs->list("/data/files/pkg") == std::vector<string>{"a"});
            auto path = "/data/files/pkg/a";
            auto f    = fs->find(path);
            check(f && f->asset == "assets/a" && f->data.empty());
            check(!fs->rename(path, "/data/private") && !fs->rename("/data/files/pkg", "/data/files/pkg/sub"));
            check(fs->rename("/data/files/pkg", "/data/files/new"));
            check(!fs->find(path) && fs->find("/data/files/new/a") == f);
            check(fs->rename("/data/files/new", "/data/files/pkg"));
            check(!fs->remove("/data/files/pkg") && fs->remove(path) && fs->remove("/data/files/pkg"));
            check(!fs->find(path) && source.contains("assets/a"));

            // 验证 DiskStorage：沙盒边界、零拷贝资产叠加、写时物化落盘与真实 mtime
            const std::filesystem::path diskRoot = std::filesystem::temp_directory_path() / "nl-disk-storage-test";
            std::error_code             ec;
            std::filesystem::remove_all(diskRoot, ec);
            {
                auto disk = diskStorage(source, diskRoot);
                check(!disk->create("/data/private", false) && !disk->create("/data/files/../x", false));
                check(disk->install("assets", "/data/files/pkg", true));
                check(disk->list("/data/files/pkg") == std::vector<string>{"a"});
                auto overlayFile = disk->find("/data/files/pkg/a");
                check(overlayFile && overlayFile->asset == "assets/a");
                check(!std::filesystem::exists(diskRoot / "data/files/pkg/a", ec));

                // 创建真实磁盘文件并校验真实 mtime 与重载读取
                auto modDir = disk->create("/data/files/mod", true);
                check(modDir && modDir->directory);
                auto pyFile = disk->create("/data/files/mod/main.py", false);
                check(pyFile && !pyFile->directory);
                const string scriptText = "X = 42\n";
                pyFile->data.assign(scriptText.begin(), scriptText.end());
                pyFile->markFullRewrite();
                pyFile->flush();
                auto reloaded = disk->find("/data/files/mod/main.py");
                check(reloaded && !reloaded->loaded && reloaded->diskSize == scriptText.size() && reloaded->mtime > 0);
                reloaded->load();
                check(reloaded->data == Bytes(scriptText.begin(), scriptText.end()));

                // 验证增量脏区间原地 flush（覆写中间区间、尾部追加、以及缩短截断全量重写）
                auto logFile = disk->create("/data/files/mod/wal.log", false);
                check(logFile && !logFile->directory);
                const string initWal = "0123456789";
                logFile->data.assign(initWal.begin(), initWal.end());
                logFile->markFullRewrite();
                logFile->flush();
                // 局部覆写 [3, 6) -> "ABC"
                logFile->data[3] = 'A';
                logFile->data[4] = 'B';
                logFile->data[5] = 'C';
                logFile->markDirtyRange(3, 3);
                logFile->flush();
                // 尾部追加 [10, 13) -> "XYZ"
                logFile->data.push_back('X');
                logFile->data.push_back('Y');
                logFile->data.push_back('Z');
                logFile->markDirtyRange(10, 3);
                logFile->flush();
                auto walReload = disk->find("/data/files/mod/wal.log");
                check(walReload && walReload->diskSize == 13);
                walReload->load();
                const string expectedWal = "012ABC6789XYZ";
                check(walReload->data == Bytes(expectedWal.begin(), expectedWal.end()));
                // 缩短截断校验
                walReload->data.resize(5);
                walReload->markFullRewrite();
                walReload->flush();
                auto walTrunc = disk->find("/data/files/mod/wal.log");
                check(walTrunc && walTrunc->diskSize == 5);
                walTrunc->load();
                const string expectedTrunc = "012AB";
                check(walTrunc->data == Bytes(expectedTrunc.begin(), expectedTrunc.end()));
                check(disk->remove("/data/files/mod/wal.log"));

                check(disk->rename("/data/files/mod/main.py", "/data/files/mod/renamed.py"));
                check(!disk->find("/data/files/mod/main.py") && disk->find("/data/files/mod/renamed.py"));
                check(disk->remove("/data/files/mod/renamed.py") && disk->remove("/data/files/mod"));

                // 验证默认音频启用模式下完整读取模组音频定义清单，且显式开启静音模式时在内存中虚拟为 "{}"
                const auto hostSoundDef =
                    diskRoot / "data/files/games/com.netease/resource_packs/rp1/sounds/sound_definitions.json";
                std::filesystem::create_directories(hostSoundDef.parent_path(), ec);
                const string rawSoundJson = R"({"format_version":"1.14.0","sound_definitions":{"mod.click":{}}})";
                {
                    std::ofstream out(hostSoundDef, std::ios::binary | std::ios::trunc);
                    out.write(rawSoundJson.data(), static_cast<std::streamsize>(rawSoundJson.size()));
                }
                auto realSound =
                    disk->find("/data/files/games/com.netease/resource_packs/rp1/sounds/sound_definitions.json");
                check(realSound && !realSound->loaded && realSound->diskSize == rawSoundJson.size());
                realSound->load();
                check(realSound->data == Bytes(rawSoundJson.begin(), rawSoundJson.end()));

                auto mutedDisk = diskStorage(source, diskRoot, true);
                auto silentSound =
                    mutedDisk->find("/data/files/games/com.netease/resource_packs/rp1/sounds/sound_definitions.json");
                check(silentSound && silentSound->loaded && silentSound->diskSize == 2
                      && silentSound->data == Bytes{'{', '}'});
                check(std::filesystem::file_size(hostSoundDef, ec) == rawSoundJson.size());
            }
            std::filesystem::remove_all(diskRoot, ec);
        }
        fixture(true);
        rejects([] {
            Archive source(archiveTestPath());
            source.read("assets/a", 3);
        });
        std::ofstream(archiveTestPath(), std::ios::binary) << "bad";
        rejects([] { Archive source(archiveTestPath()); });
        {
            std::error_code ec;
            std::filesystem::remove(archiveTestPath(), ec);
        }
        return 0;
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
