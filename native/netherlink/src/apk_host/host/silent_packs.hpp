#pragma once
#include "apk.hpp"

namespace apk {
    // No Android sound output backend is installed. A footstep or a block
    // interaction otherwise schedules work through an uninitialized callback.
    // Present an empty sound catalog to the game, without modifying the APK,
    // signed metadata, or the rest of each resource pack.
    inline bool isSoundCatalogFileName(string_view path) noexcept {
        const auto slash = path.rfind('/');
        const auto base  = slash == string_view::npos ? path : path.substr(slash + 1);
        auto eqIgnoreCase = [](string_view a, string_view b) noexcept {
            if (a.size() != b.size()) return false;
            for (size_t i = 0; i < a.size(); ++i) {
                const char ca = (a[i] >= 'A' && a[i] <= 'Z') ? char(a[i] + ('a' - 'A')) : a[i];
                const char cb = (b[i] >= 'A' && b[i] <= 'Z') ? char(b[i] + ('a' - 'A')) : b[i];
                if (ca != cb) return false;
            }
            return true;
        };
        return eqIgnoreCase(base, "sound_definitions.json") || eqIgnoreCase(base, "sounds.json")
            || eqIgnoreCase(base, "music_definitions.json");
    }

    class SilentPacks final : public Source {
        Source& archive;
        bool    catalog(const string& key) const {
            return key.starts_with("assets/assets/resource_packs/") && isSoundCatalogFileName(key)
                && archive.contains(key);
        }

    public:
        explicit SilentPacks(Source& base) : archive(base) {}
        bool   contains(const string& key) const override { return archive.contains(key); }
        size_t size(const string& key) const override { return catalog(key) ? 2 : archive.size(key); }
        Bytes  read(const string& key, size_t limit) override {
            if (!catalog(key)) return archive.read(key, limit);
            if (limit < 2) throw std::runtime_error("sound catalog exceeds asset limit");
            return {'{', '}'};
        }
        std::vector<string> list(string_view prefix) const override { return archive.list(prefix); }
    };
} // namespace apk
