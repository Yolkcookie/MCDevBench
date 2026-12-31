#include "silent_packs.hpp"
#include "storage.hpp"

#include <algorithm>
#include <chrono>
#include <fstream>
#include <functional>
#include <map>
#include <set>

namespace apk {
    namespace {
        namespace fs = std::filesystem;

        // 计算稳定的 64 位非零虚拟 inode
        uint64_t hashPathInode(string_view path) {
            uint64_t h = 14695981039346656037ull;
            for (unsigned char ch : path) {
                h ^= ch;
                h *= 1099511628211ull;
            }
            return h ? h : 1;
        }

        // 将 filesystem::file_time_type 转换为 Unix 秒级时间戳，保障 Python xupdate 热重载对比 mtime 准确生效
        uint64_t fileTimeToUnixSeconds(fs::file_time_type ft) {
            using namespace std::chrono;
            const auto sysTime = clock_cast<system_clock>(ft);
            const auto secs    = duration_cast<seconds>(sysTime.time_since_epoch()).count();
            return secs > 0 ? static_cast<uint64_t>(secs) : 1;
        }

        fs::path utf8ToPath(string_view utf8) {
            return fs::path(std::u8string_view(reinterpret_cast<const char8_t*>(utf8.data()), utf8.size()));
        }

        string pathToUtf8Str(const fs::path& p) {
            const auto u8 = p.u8string();
            return string(reinterpret_cast<const char*>(u8.data()), u8.size());
        }

        struct DiskFile final : File {
            fs::path hostPath;
            std::function<void()> onFlushedToDisk;

            void load() override {
                if (hostPath.empty()) return;
                std::ifstream in(hostPath, std::ios::binary | std::ios::ate);
                if (!in) return;
                const auto endPos = in.tellg();
                if (endPos <= 0) {
                    data.clear();
                    return;
                }
                const auto byteCount = static_cast<size_t>(endPos);
                if (byteCount > (128ull << 20)) throw std::runtime_error("oversized sandbox file");
                data.resize(byteCount);
                in.seekg(0, std::ios::beg);
                in.read(reinterpret_cast<char*>(data.data()), static_cast<std::streamsize>(byteCount));
            }

            void flush() override {
                if (directory || !dirty || hostPath.empty()) return;
                std::error_code ec;
                fs::create_directories(hostPath.parent_path(), ec);
                const bool canPatchInPlace = !fullRewrite && !onFlushedToDisk
                    && dirtyBegin < dirtyEnd && dirtyEnd <= data.size()
                    && data.size() >= diskSize && fs::is_regular_file(hostPath, ec);
                bool wroteInPlace = false;
                if (canPatchInPlace) {
                    std::fstream patch(hostPath, std::ios::binary | std::ios::in | std::ios::out);
                    if (patch) {
                        patch.seekp(static_cast<std::streamoff>(dirtyBegin), std::ios::beg);
                        if (patch) {
                            patch.write(
                                reinterpret_cast<const char*>(data.data() + dirtyBegin),
                                static_cast<std::streamsize>(dirtyEnd - dirtyBegin)
                            );
                            patch.flush();
                            wroteInPlace = static_cast<bool>(patch);
                        }
                        patch.close();
                    }
                }
                if (!wroteInPlace) {
                    std::ofstream out(hostPath, std::ios::binary | std::ios::trunc);
                    if (!out) return;
                    if (!data.empty()) {
                        out.write(
                            reinterpret_cast<const char*>(data.data()), static_cast<std::streamsize>(data.size())
                        );
                    }
                    out.flush();
                    out.close();
                }
                resetDirtyState();
                diskSize = data.size();
                const auto wt = fs::last_write_time(hostPath, ec);
                if (!ec) mtime = fileTimeToUnixSeconds(wt);
                if (onFlushedToDisk) {
                    auto cb = std::move(onFlushedToDisk);
                    cb();
                }
            }
        };

        class DiskVolume final : public Storage {
            Source&                  source;
            fs::path                 root;
            bool                     silentAudio = false;
            std::map<string, string> overlayAssets; // guest 虚拟路径 -> APK 内置资产键

            static bool isFixedDirectory(const string& p) {
                return p == "/" || p == "/data" || p == "/data/files" || p == "/data/cache" || p == "/sdcard"
                    || p == "/sdcard/files" || p == "/sdcard/obb";
            }

            static bool allowedWritable(const string& p) {
                return p.starts_with("/data/files/") || p.starts_with("/data/cache/")
                    || p.starts_with("/sdcard/files/") || p.starts_with("/sdcard/obb/");
            }

            fs::path mapToHost(const string& normPath) const {
                if (normPath.empty() || normPath == "/") return root;
                return root / utf8ToPath(string_view(normPath).substr(1));
            }

            bool hasOverlayChildren(const string& dirPath) const {
                const string prefix = dirPath == "/" ? "/" : (dirPath + "/");
                auto it             = overlayAssets.lower_bound(prefix);
                return it != overlayAssets.end() && it->first.starts_with(prefix);
            }

        public:
            DiskVolume(Source& src, const fs::path& rootDir, bool muteAudio)
            : source(src),
              root(fs::absolute(rootDir)),
              silentAudio(muteAudio) {
                std::error_code ec;
                for (auto sub : {"data/files", "data/cache", "sdcard/files", "sdcard/obb"}) {
                    fs::create_directories(root / sub, ec);
                }
            }

            std::shared_ptr<File> find(const string& rawPath) override {
                const string p = normalize(rawPath);
                if (p.empty() || p != rawPath) return nullptr;
                if (isFixedDirectory(p)) {
                    auto f       = std::make_shared<DiskFile>();
                    f->directory = true;
                    f->inode     = hashPathInode(p);
                    return f;
                }
                if (!allowedWritable(p)) return nullptr;

                const fs::path hp = mapToHost(p);
                std::error_code ec;
                const auto status = fs::symlink_status(hp, ec);
                if (!ec && fs::exists(status)) {
                    if (fs::is_symlink(status)) return nullptr;
                    auto f      = std::make_shared<DiskFile>();
                    f->hostPath = hp;
                    f->inode    = hashPathInode(p);
                    const auto wt = fs::last_write_time(hp, ec);
                    if (!ec) f->mtime = fileTimeToUnixSeconds(wt);
                    if (fs::is_directory(status)) {
                        f->directory = true;
                        return f;
                    }
                    if (fs::is_regular_file(status)) {
                        f->directory = false;
                        if (silentAudio && p.find("/resource_packs/") != string::npos && isSoundCatalogFileName(p)) {
                            // 仅在显式开启 --no-audio 静音模式时将模组音频清单在内存中虚拟为空对象 "{}"（不修改磁盘原文件）
                            f->hostPath.clear();
                            f->data     = {'{', '}'};
                            f->diskSize = 2;
                            f->loaded   = true;
                            return f;
                        }
                        f->diskSize  = fs::file_size(hp, ec);
                        f->loaded    = false;
                        return f;
                    }
                    return nullptr;
                }

                // 检查零拷贝 APK 资产叠加层
                if (auto it = overlayAssets.find(p); it != overlayAssets.end()) {
                    auto f      = std::make_shared<DiskFile>();
                    f->hostPath = hp;
                    f->inode    = hashPathInode(p);
                    f->asset    = it->second;
                    f->loaded   = true;
                    f->onFlushedToDisk = [this, p]() { overlayAssets.erase(p); };
                    return f;
                }
                if (hasOverlayChildren(p)) {
                    auto f       = std::make_shared<DiskFile>();
                    f->hostPath  = hp;
                    f->directory = true;
                    f->inode     = hashPathInode(p);
                    return f;
                }
                return nullptr;
            }

            std::shared_ptr<File> create(const string& p, bool dir) override {
                if (!allowedWritable(p) || normalize(p) != p || find(p)) return nullptr;
                const auto parentPath = p.substr(0, p.rfind('/'));
                auto parent           = find(parentPath);
                if (!parent || !parent->directory) return nullptr;

                const fs::path hp = mapToHost(p);
                std::error_code ec;
                fs::create_directories(hp.parent_path(), ec);
                if (dir) {
                    if (!fs::create_directories(hp, ec) && !fs::is_directory(hp, ec)) return nullptr;
                    return find(p);
                }
                {
                    std::ofstream out(hp, std::ios::binary | std::ios::trunc);
                    if (!out) return nullptr;
                }
                return find(p);
            }

            bool remove(const string& p) override {
                if (!allowedWritable(p) || normalize(p) != p) return false;
                auto f = find(p);
                if (!f) return false;
                if (f->directory && !list(p).empty()) return false;

                bool removedAny = overlayAssets.erase(p) != 0;
                const fs::path hp = mapToHost(p);
                std::error_code ec;
                if (fs::exists(hp, ec)) {
                    removedAny = fs::remove(hp, ec) || removedAny;
                }
                return removedAny || f->directory;
            }

            bool rename(const string& from, const string& to) override {
                if (!allowedWritable(from) || !allowedWritable(to) || normalize(from) != from || normalize(to) != to)
                    return false;
                auto entry = find(from);
                if (!entry) return false;
                if (from == to) return true;
                auto parent = find(to.substr(0, to.rfind('/')));
                auto target = find(to);
                if (!parent || !parent->directory || to.starts_with(from + "/")) return false;
                if (target && (target->directory != entry->directory || (target->directory && !list(to).empty())))
                    return false;

                const fs::path fromHp = mapToHost(from);
                const fs::path toHp   = mapToHost(to);
                std::error_code ec;
                if (fs::exists(fromHp, ec)) {
                    fs::create_directories(toHp.parent_path(), ec);
                    if (fs::exists(toHp, ec)) fs::remove(toHp, ec);
                    fs::rename(fromHp, toHp, ec);
                    if (ec) return false;
                }

                // 同步迁移叠加层条目
                std::map<string, string> moved;
                if (auto it = overlayAssets.find(from); it != overlayAssets.end()) {
                    moved.emplace(to, it->second);
                    overlayAssets.erase(it);
                }
                const string prefix = from + "/";
                auto first = overlayAssets.lower_bound(prefix);
                auto last  = first;
                while (last != overlayAssets.end() && last->first.starts_with(prefix)) {
                    moved.emplace(to + last->first.substr(from.size()), last->second);
                    ++last;
                }
                overlayAssets.erase(first, last);
                overlayAssets.erase(to);
                for (auto& [k, v] : moved) overlayAssets[k] = std::move(v);
                return true;
            }

            std::vector<string> list(const string& p) override {
                if (normalize(p) != p) return {};
                std::set<string> names;
                if (p == "/") {
                    names.insert("data");
                    names.insert("sdcard");
                } else if (p == "/data") {
                    names.insert("files");
                    names.insert("cache");
                } else if (p == "/sdcard") {
                    names.insert("files");
                    names.insert("obb");
                } else if (isFixedDirectory(p) || allowedWritable(p)) {
                    const fs::path hp = mapToHost(p);
                    std::error_code ec;
                    if (fs::is_directory(hp, ec)) {
                        for (const auto& item : fs::directory_iterator(hp, ec)) {
                            const auto nm = pathToUtf8Str(item.path().filename());
                            if (!nm.empty()) names.insert(nm);
                        }
                    }
                    const string prefix = p + "/";
                    for (auto it = overlayAssets.lower_bound(prefix);
                         it != overlayAssets.end() && it->first.starts_with(prefix);
                         ++it) {
                        const auto rest = string_view(it->first).substr(prefix.size());
                        const auto slash = rest.find('/');
                        const auto seg   = slash == string_view::npos ? rest : rest.substr(0, slash);
                        if (!seg.empty()) names.emplace(seg);
                    }
                }
                return {names.begin(), names.end()};
            }

            uint64_t available(const string& p) const override {
                if (!allowedWritable(p + "/") && !isFixedDirectory(p)) return 0;
                std::error_code ec;
                const auto info = fs::space(root, ec);
                if (ec || info.available == 0) return 512ull << 20;
                return std::min<uint64_t>(info.available, 16ull << 30);
            }

            bool install(const string& src, const string& dest, bool directory) override {
                if (!allowedWritable(dest) || normalize(dest) != dest) return false;
                if (directory) {
                    bool any = false;
                    for (auto& suffix : source.list(src + "/")) {
                        any |= install(src + "/" + suffix, dest + "/" + suffix, false);
                    }
                    return any;
                }
                if (!source.contains(src)) return false;
                const fs::path hp = mapToHost(dest);
                std::error_code ec;
                if (fs::exists(hp, ec)) {
                    return fs::is_regular_file(hp, ec);
                }
                overlayAssets[dest] = src;
                return true;
            }
        };
    } // namespace

    std::unique_ptr<Storage> diskStorage(Source& src, const std::filesystem::path& rootDir, bool silentAudio) {
        return std::make_unique<DiskVolume>(src, rootDir, silentAudio);
    }
} // namespace apk
