// SPDX-License-Identifier: Apache-2.0
// Private L4 helpers for WIC JPEG encoding and MCDevBench viewport input event translation.
#pragma once

#include "nemc/common/input_event.hpp"
#include "nemc/common/utf_codec.hpp"
#include "nemc/thunk/graphics_backend.hpp"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <array>
#include <cctype>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <objbase.h>
#include <oleauto.h>
#include <wincodec.h>
#endif

namespace nemc::runtime::serve {

struct MappedAndroidKey {
    std::int32_t android_code = 0;
    std::uint32_t linux_scan = 0;
};

[[nodiscard]] inline MappedAndroidKey ResolveMcdevKeyName(std::string_view raw_name) {
    std::string k;
    k.reserve(raw_name.size());
    for (unsigned char ch : raw_name) {
        if (ch >= 'A' && ch <= 'Z') k.push_back(static_cast<char>(ch - 'A' + 'a'));
        else if (ch != ' ' && ch != '_' && ch != '-') k.push_back(static_cast<char>(ch));
    }
    if (k.empty()) return {};
    if (k == "inventory") k = "e";
    else if (k == "chat") k = "t";
    else if (k == "drop") k = "q";
    else if (k == "jump") k = "space";
    else if (k == "sneak" || k == "shift" || k == "shiftleft") k = "lshift";
    else if (k == "shiftright") k = "rshift";
    else if (k == "sprint" || k == "ctrl" || k == "control" || k == "controlleft") k = "lctrl";
    else if (k == "controlright") k = "rctrl";

    if (k.size() == 1 && k[0] >= 'a' && k[0] <= 'z') {
        static constexpr std::uint32_t kLetterScan[26] = {
            30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50,
            49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44,
        };
        const int idx = k[0] - 'a';
        return {29 + idx, kLetterScan[idx]};
    }
    if (k.size() == 1 && k[0] >= '0' && k[0] <= '9') {
        const int d = k[0] - '0';
        return {7 + d, static_cast<std::uint32_t>(d == 0 ? 11 : (1 + d))};
    }
    if (k.size() >= 2 && k[0] == 'f') {
        int fn = 0;
        bool ok = true;
        for (std::size_t i = 1; i < k.size(); ++i) {
            if (k[i] < '0' || k[i] > '9') { ok = false; break; }
            fn = fn * 10 + (k[i] - '0');
        }
        if (ok && fn >= 1 && fn <= 12) {
            const std::uint32_t scan = static_cast<std::uint32_t>((fn <= 10) ? (58 + fn) : (fn == 11 ? 87 : 88));
            return {130 + fn, scan};
        }
    }
    if (k == "space") return {62, 57};
    if (k == "esc" || k == "escape" || k == "back") return {111, 1};
    if (k == "enter" || k == "return") return {66, 28};
    if (k == "backspace") return {67, 14};
    if (k == "tab") return {61, 15};
    if (k == "lshift") return {59, 42};
    if (k == "rshift") return {60, 54};
    if (k == "lctrl") return {113, 29};
    if (k == "rctrl") return {114, 97};
    if (k == "lalt" || k == "alt" || k == "altleft") return {57, 56};
    if (k == "ralt" || k == "altright") return {58, 100};
    if (k == "insert") return {124, 110};
    if (k == "up" || k == "arrowup") return {19, 103};
    if (k == "down" || k == "arrowdown") return {20, 108};
    if (k == "left" || k == "arrowleft") return {21, 105};
    if (k == "right" || k == "arrowright") return {22, 106};
    if (k == "delete" || k == "del") return {112, 111};
    if (k == "home") return {122, 102};
    if (k == "end") return {123, 107};
    if (k == "pageup" || k == "prior") return {92, 104};
    if (k == "pagedown" || k == "next") return {93, 109};
    if (k == "slash" || k == "/") return {76, 53};
    if (k == "minus" || k == "-") return {69, 12};
    if (k == "equals" || k == "equal" || k == "=") return {70, 13};
    if (k == "comma" || k == ",") return {55, 51};
    if (k == "period" || k == ".") return {56, 52};
    if (k == "semicolon" || k == ";") return {74, 39};
    if (k == "apostrophe" || k == "quote" || k == "'") return {75, 40};
    if (k == "grave" || k == "backquote" || k == "`") return {68, 41};
    if (k == "lbracket" || k == "[") return {71, 26};
    if (k == "rbracket" || k == "]") return {72, 27};
    if (k == "backslash" || k == "\\") return {73, 43};
    return {};
}

[[nodiscard]] inline std::string Base64EncodeBytes(const std::uint8_t* data, std::size_t len) {
    static constexpr char kTbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2U) / 3U) * 4U);
    for (std::size_t i = 0; i < len; i += 3U) {
        const std::uint32_t b0 = data[i];
        const std::uint32_t b1 = (i + 1U < len) ? data[i + 1U] : 0U;
        const std::uint32_t b2 = (i + 2U < len) ? data[i + 2U] : 0U;
        const std::uint32_t t = (b0 << 16U) | (b1 << 8U) | b2;
        out.push_back(kTbl[(t >> 18U) & 0x3FU]);
        out.push_back(kTbl[(t >> 12U) & 0x3FU]);
        out.push_back((i + 1U < len) ? kTbl[(t >> 6U) & 0x3FU] : '=');
        out.push_back((i + 2U < len) ? kTbl[t & 0x3FU] : '=');
    }
    return out;
}

#ifdef _WIN32

template <typename T>
struct ScopedComPtr {
    T* ptr = nullptr;
    ~ScopedComPtr() { if (ptr) ptr->Release(); }
    T** put() noexcept { return &ptr; }
    T* get() const noexcept { return ptr; }
    T* operator->() const noexcept { return ptr; }
};

[[nodiscard]] inline bool EncodeTopDownRgbaToJpegBase64(
    std::uint32_t src_w, std::uint32_t src_h, const std::vector<std::uint8_t>& rgba_top_down,
    int max_height, std::string& out_b64, int& out_w, int& out_h) {
    const std::size_t row_bytes = static_cast<std::size_t>(src_w) * 4ULL;
    if (src_w == 0 || src_h == 0 || rgba_top_down.size() != row_bytes * static_cast<std::size_t>(src_h)) {
        return false;
    }
    const HRESULT co_hr = ::CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    struct CoGuard {
        bool uninit;
        ~CoGuard() { if (uninit) ::CoUninitialize(); }
    } co_guard{SUCCEEDED(co_hr)};

    std::vector<std::uint8_t> bgra(rgba_top_down.size());
    for (std::uint32_t y = 0; y < src_h; ++y) {
        const std::uint8_t* sr = rgba_top_down.data() + static_cast<std::size_t>(y) * row_bytes;
        std::uint8_t* dr = bgra.data() + static_cast<std::size_t>(y) * row_bytes;
        for (std::uint32_t x = 0; x < src_w; ++x) {
            dr[x * 4 + 0] = sr[x * 4 + 2];
            dr[x * 4 + 1] = sr[x * 4 + 1];
            dr[x * 4 + 2] = sr[x * 4 + 0];
            dr[x * 4 + 3] = 255;
        }
    }

    const int sw = static_cast<int>(src_w), sh = static_cast<int>(src_h);
    out_h = std::min(sh, std::max(180, max_height));
    out_w = std::max(1, static_cast<int>((static_cast<std::int64_t>(sw) * out_h + sh / 2) / sh));

    ScopedComPtr<IWICImagingFactory> factory;
    if (FAILED(::CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                  IID_PPV_ARGS(factory.put())))) return false;
    ScopedComPtr<IWICBitmap> bmp;
    if (FAILED(factory->CreateBitmapFromMemory(src_w, src_h, GUID_WICPixelFormat32bppBGRA,
                                               static_cast<UINT>(row_bytes), static_cast<UINT>(bgra.size()),
                                               bgra.data(), bmp.put()))) return false;
    ScopedComPtr<IWICBitmapScaler> scaler;
    IWICBitmapSource* src_px = bmp.get();
    if (out_w != sw || out_h != sh) {
        if (FAILED(factory->CreateBitmapScaler(scaler.put())) ||
            FAILED(scaler->Initialize(bmp.get(), static_cast<UINT>(out_w), static_cast<UINT>(out_h),
                                      WICBitmapInterpolationModeFant))) return false;
        src_px = scaler.get();
    }
    ScopedComPtr<IWICFormatConverter> conv;
    if (FAILED(factory->CreateFormatConverter(conv.put())) ||
        FAILED(conv->Initialize(src_px, GUID_WICPixelFormat24bppBGR, WICBitmapDitherTypeNone,
                                nullptr, 0.0, WICBitmapPaletteTypeCustom))) return false;
    ScopedComPtr<IStream> stream;
    if (FAILED(::CreateStreamOnHGlobal(nullptr, TRUE, stream.put()))) return false;
    ScopedComPtr<IWICBitmapEncoder> enc;
    if (FAILED(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, enc.put())) ||
        FAILED(enc->Initialize(stream.get(), WICBitmapEncoderNoCache))) return false;
    ScopedComPtr<IWICBitmapFrameEncode> frame;
    ScopedComPtr<IPropertyBag2> props;
    if (FAILED(enc->CreateNewFrame(frame.put(), props.put()))) return false;
    PROPBAG2 opt{};
    opt.pstrName = const_cast<wchar_t*>(L"ImageQuality");
    VARIANT qual{};
    qual.vt = VT_R4;
    qual.fltVal = 0.94f;
    (void)props->Write(1, &opt, &qual);
    WICPixelFormatGUID fmt = GUID_WICPixelFormat24bppBGR;
    if (FAILED(frame->Initialize(props.get())) ||
        FAILED(frame->SetSize(static_cast<UINT>(out_w), static_cast<UINT>(out_h))) ||
        FAILED(frame->SetPixelFormat(&fmt)) ||
        FAILED(frame->WriteSource(conv.get(), nullptr)) ||
        FAILED(frame->Commit()) || FAILED(enc->Commit())) return false;

    STATSTG st{};
    if (FAILED(stream->Stat(&st, STATFLAG_NONAME)) || st.cbSize.QuadPart == 0 ||
        st.cbSize.QuadPart > (16ULL << 20)) return false;
    std::vector<std::uint8_t> jpeg(static_cast<std::size_t>(st.cbSize.QuadPart));
    LARGE_INTEGER zero{};
    if (FAILED(stream->Seek(zero, STREAM_SEEK_SET, nullptr))) return false;
    ULONG got = 0;
    if (FAILED(stream->Read(jpeg.data(), static_cast<ULONG>(jpeg.size()), &got)) || got != jpeg.size()) return false;
    out_b64 = Base64EncodeBytes(jpeg.data(), jpeg.size());
    return !out_b64.empty();
}

#endif // _WIN32

struct RemoteInputState {
    std::mutex mu;
    std::array<bool, 256> held_keys{};
    float last_x = 640.0f;
    float last_y = 360.0f;
    bool touch_down = false;
};

[[nodiscard]] inline char MapRemoteKeyToAsciiFallback(std::int32_t kc, std::uint32_t meta) noexcept {
    const bool shift = (meta & kAndroidMetaShiftOn) != 0;
    if (kc >= 29 && kc <= 54) return static_cast<char>((shift ? 'A' : 'a') + (kc - 29));
    if (kc >= 7 && kc <= 16) {
        static constexpr const char* kShiftedDigits = ")!@#$%^&*(";
        return shift ? kShiftedDigits[kc - 7] : static_cast<char>('0' + (kc - 7));
    }
    switch (kc) {
        case 62: return ' ';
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
        default: return '\0';
    }
}

[[nodiscard]] inline nlohmann::json DispatchMcdevInputJson(
    thunk::IGraphicsBackend& gfx, const nlohmann::json& params, RemoteInputState& state,
    bool text_input_active = false) {
    using Json = nlohmann::json;
    const auto now_ns = std::chrono::duration_cast<std::chrono::nanoseconds>(
                            std::chrono::steady_clock::now().time_since_epoch()).count();
    const std::string op = params.value("op", "");
    const std::uint32_t sw = std::max<std::uint32_t>(1U, gfx.WindowWidth());
    const std::uint32_t sh = std::max<std::uint32_t>(1U, gfx.WindowHeight());
    auto norm_to_px = [&](double nx, double ny) -> std::pair<float, float> {
        const double cx = std::clamp(nx, 0.0, 1.0);
        const double cy = std::clamp(ny, 0.0, 1.0);
        return {static_cast<float>(cx * double(std::max<std::uint32_t>(1U, sw - 1U))),
                static_cast<float>(cy * double(std::max<std::uint32_t>(1U, sh - 1U)))};
    };

    std::lock_guard lk(state.mu);
    if (op == "touch") {
        const std::string phase = params.value("phase", "");
        if (phase == "cancel") {
            if (state.touch_down) {
                state.touch_down = false;
                DesktopInputEvent up{};
                up.kind = DesktopInputKind::PointerUp;
                up.timestamp_ns = now_ns;
                up.x = state.last_x; up.y = state.last_y;
                up.action_button = kPointerButtonPrimary;
                gfx.InjectInputEvent(up);
            }
            return Json{{"ok", true}, {"result", {{"accepted", true}}}};
        }
        const auto [px, py] = norm_to_px(params.value("x", 0.5), params.value("y", 0.5));
        state.last_x = px; state.last_y = py;
        DesktopInputEvent ev{};
        ev.timestamp_ns = now_ns;
        ev.x = px; ev.y = py;
        if (phase == "down") {
            state.touch_down = true;
            ev.kind = DesktopInputKind::PointerDown;
            ev.action_button = kPointerButtonPrimary;
            ev.button_mask = kPointerButtonPrimary;
        } else if (phase == "move") {
            ev.kind = DesktopInputKind::PointerMove;
            ev.button_mask = state.touch_down ? kPointerButtonPrimary : 0U;
        } else if (phase == "up") {
            state.touch_down = false;
            ev.kind = DesktopInputKind::PointerUp;
            ev.action_button = kPointerButtonPrimary;
            ev.button_mask = 0U;
        } else {
            return Json{{"ok", false}, {"error", {{"code", "invalid_argument"}, {"message", "Unknown touch phase"}, {"retryable", false}}}};
        }
        gfx.InjectInputEvent(ev);
        return Json{{"ok", true}, {"result", {{"accepted", true}}}};
    }

    if (op == "text") {
        const std::string raw_utf8 = params.value("text", "");
        if (!raw_utf8.empty()) {
            const std::u16string u16 = nemc::Utf8ToUtf16(raw_utf8);
            for (std::size_t i = 0; i < u16.size(); ++i) {
                std::uint32_t cp = u16[i];
                if (cp >= 0xD800U && cp <= 0xDBFFU && i + 1U < u16.size()) {
                    const std::uint32_t lo = u16[i + 1U];
                    if (lo >= 0xDC00U && lo <= 0xDFFFU) {
                        cp = 0x10000U + (((cp - 0xD800U) << 10U) | (lo - 0xDC00U));
                        ++i;
                    }
                }
                if (cp == '\r') continue;
                DesktopInputEvent tev{};
                tev.kind = DesktopInputKind::TextChar;
                tev.timestamp_ns = now_ns;
                tev.unicode_char = cp;
                gfx.InjectInputEvent(tev);
            }
        }
        return Json{{"ok", true}, {"result", {{"accepted", true}}}};
    }

    if (op == "key") {
        const std::string action = params.value("action", "press");
        if (action == "release_all") {
            for (std::size_t kc = 1; kc < state.held_keys.size(); ++kc) {
                if (!state.held_keys[kc]) continue;
                state.held_keys[kc] = false;
                DesktopInputEvent up{};
                up.kind = DesktopInputKind::KeyUp;
                up.timestamp_ns = now_ns;
                up.key_code = static_cast<std::int32_t>(kc);
                gfx.InjectInputEvent(up);
            }
            return Json{{"ok", true}, {"result", {{"accepted", true}}}};
        }
        const auto mapped = ResolveMcdevKeyName(params.value("key", ""));
        if (mapped.android_code <= 0) {
            return Json{{"ok", true}, {"result", {{"accepted", false}, {"reason", "unmapped_key"}}}};
        }
        const bool suppress_char = params.value("suppress_char", false);
        const bool explicit_shift = params.value("shift", false);
        const bool explicit_ctrl = params.value("ctrl", false);
        const bool explicit_alt = params.value("alt", false);
        auto compute_meta = [&]() noexcept -> std::uint32_t {
            std::uint32_t m = 0;
            if (state.held_keys[59] || state.held_keys[60] || explicit_shift) m |= kAndroidMetaShiftOn;
            if (state.held_keys[113] || state.held_keys[114] || explicit_ctrl) m |= kAndroidMetaCtrlOn;
            if (state.held_keys[57] || state.held_keys[58] || explicit_alt) m |= kAndroidMetaAltOn;
            return m;
        };
        auto push_k = [&](bool down) {
            if (static_cast<std::size_t>(mapped.android_code) < state.held_keys.size()) {
                state.held_keys[static_cast<std::size_t>(mapped.android_code)] = down;
            }
            const std::uint32_t meta = compute_meta();
            DesktopInputEvent kev{};
            kev.kind = down ? DesktopInputKind::KeyDown : DesktopInputKind::KeyUp;
            kev.timestamp_ns = now_ns;
            kev.key_code = mapped.android_code;
            kev.scan_code = mapped.linux_scan;
            kev.meta_state = meta;
            gfx.InjectInputEvent(kev);

            // 若文本框已激活且调用方未附带独立 op:"text"（如首键过渡期或自动化脚本），自动补发单字符 TextChar
            if (down && text_input_active && !suppress_char &&
                (meta & (kAndroidMetaCtrlOn | kAndroidMetaAltOn)) == 0) {
                const char ch = MapRemoteKeyToAsciiFallback(mapped.android_code, meta);
                if (ch != '\0') {
                    DesktopInputEvent tev{};
                    tev.kind = DesktopInputKind::TextChar;
                    tev.timestamp_ns = now_ns;
                    tev.unicode_char = static_cast<std::uint32_t>(static_cast<unsigned char>(ch));
                    gfx.InjectInputEvent(tev);
                }
            }
        };
        if (action == "down") push_k(true);
        else if (action == "up") push_k(false);
        else if (action == "press") { push_k(true); push_k(false); }
        else return Json{{"ok", false}, {"error", {{"code", "invalid_argument"}, {"message", "Unknown key action"}, {"retryable", false}}}};
        return Json{{"ok", true}, {"result", {{"accepted", true}}}};
    }

    if (op == "mouse_move") {
        DesktopInputEvent ev{};
        ev.kind = DesktopInputKind::PointerMove;
        ev.timestamp_ns = now_ns;
        if (params.value("relative", false)) {
            ev.is_relative = true;
            ev.x = state.last_x; ev.y = state.last_y;
            ev.dx = static_cast<float>(params.value("dx", params.value("x", 0.0)));
            ev.dy = static_cast<float>(params.value("dy", params.value("y", 0.0)));
        } else {
            const auto [px, py] = norm_to_px(params.value("x", 0.5), params.value("y", 0.5));
            state.last_x = px; state.last_y = py;
            ev.x = px; ev.y = py;
        }
        gfx.InjectInputEvent(ev);
        return Json{{"ok", true}, {"result", {{"accepted", true}}}};
    }

    if (op == "mouse_button") {
        const std::string btn = params.value("button", "left");
        const std::uint32_t bit = (btn == "right") ? kPointerButtonSecondary
                                : (btn == "middle" ? kPointerButtonMiddle : kPointerButtonPrimary);
        const bool down = params.value("down", true);
        const auto [px, py] = norm_to_px(params.value("x", 0.5), params.value("y", 0.5));
        state.last_x = px; state.last_y = py;
        DesktopInputEvent ev{};
        ev.kind = down ? DesktopInputKind::PointerDown : DesktopInputKind::PointerUp;
        ev.timestamp_ns = now_ns;
        ev.x = px; ev.y = py;
        ev.action_button = bit;
        ev.button_mask = down ? bit : 0U;
        gfx.InjectInputEvent(ev);
        return Json{{"ok", true}, {"result", {{"accepted", true}}}};
    }

    if (op == "wheel") {
        const auto [px, py] = norm_to_px(params.value("x", 0.5), params.value("y", 0.5));
        DesktopInputEvent ev{};
        ev.kind = DesktopInputKind::PointerWheel;
        ev.timestamp_ns = now_ns;
        ev.x = px; ev.y = py;
        ev.wheel_y = static_cast<float>(params.value("delta", 0.0));
        gfx.InjectInputEvent(ev);
        return Json{{"ok", true}, {"result", {{"accepted", true}}}};
    }

    if (op == "viewport_size") {
        const auto w = static_cast<std::uint32_t>((std::clamp<int>(params.value("width", 1280), 480, 3840) + 1) & ~1);
        const auto h = static_cast<std::uint32_t>((std::clamp<int>(params.value("height", 720), 320, 2160) + 1) & ~1);
        if (gfx.IsWindowParked()) {
            gfx.ResizeParkedWindow(w, h);
            DesktopInputEvent rsz{};
            rsz.kind = DesktopInputKind::WindowResize;
            rsz.timestamp_ns = now_ns;
            rsz.width = w; rsz.height = h;
            gfx.InjectInputEvent(rsz);
        }
        return Json{{"ok", true}, {"result", {{"accepted", true}}}};
    }

    return Json{{"ok", false}, {"error", {{"code", "invalid_argument"}, {"message", "Unknown host.input op: " + op}, {"retryable", false}}}};
}

} // namespace nemc::runtime::serve
