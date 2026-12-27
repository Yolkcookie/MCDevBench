#include "textbox.hpp"
#include <windows.h>
#include <cstring>
#include <limits>
#include <stdexcept>
namespace apk {
    static_assert(sizeof(wchar_t) == 2);
    std::wstring utf16(std::string_view text) {
        if (text.empty()) return {};
        if (text.size() > INT_MAX) throw std::runtime_error("UTF-8 input too large");
        // The number of UTF-16 units never exceeds the number of input bytes.
        std::wstring result(text.size(), L'\0');
        auto n = MultiByteToWideChar(CP_UTF8, 0, text.data(), int(text.size()), result.data(), int(result.size()));
        if (!n) throw std::runtime_error("invalid UTF-8 conversion");
        result.resize(n);
        return result;
    }
    std::string utf8(std::wstring_view text) {
        if (text.empty()) return {};
        if (text.size() > INT_MAX / 3) throw std::runtime_error("UTF-16 input too large");
        std::string result(text.size() * 3, '\0');
        auto        n = WideCharToMultiByte(
            CP_UTF8,
            0,
            text.data(),
            int(text.size()),
            result.data(),
            int(result.size()),
            nullptr,
            nullptr
        );
        if (!n) throw std::runtime_error("invalid UTF-16 conversion");
        result.resize(n);
        return result;
    }

    bool tryReadHostClipboard(std::wstring& out) noexcept {
        if (!IsClipboardFormatAvailable(CF_UNICODETEXT) || !OpenClipboard(nullptr)) return false;
        bool ok = false;
        if (HANDLE hMem = GetClipboardData(CF_UNICODETEXT)) {
            if (const auto* wptr = static_cast<const wchar_t*>(GlobalLock(hMem))) {
                size_t len = 0;
                while (len < 65536 && wptr[len] != L'\0') ++len;
                out.assign(wptr, len);
                GlobalUnlock(hMem);
                ok = true;
            }
        }
        CloseClipboard();
        return ok;
    }

    bool tryWriteHostClipboard(std::wstring_view text) noexcept {
        if (!OpenClipboard(nullptr)) return false;
        bool ok = false;
        if (EmptyClipboard()) {
            const size_t bytes = (text.size() + 1) * sizeof(wchar_t);
            if (HGLOBAL hMem = GlobalAlloc(GMEM_MOVEABLE, bytes)) {
                if (auto* dst = static_cast<wchar_t*>(GlobalLock(hMem))) {
                    if (!text.empty()) std::memcpy(dst, text.data(), text.size() * sizeof(wchar_t));
                    dst[text.size()] = L'\0';
                    GlobalUnlock(hMem);
                    if (SetClipboardData(CF_UNICODETEXT, hMem) != nullptr) ok = true;
                    else GlobalFree(hMem);
                } else {
                    GlobalFree(hMem);
                }
            }
        }
        CloseClipboard();
        return ok;
    }
} // namespace apk
