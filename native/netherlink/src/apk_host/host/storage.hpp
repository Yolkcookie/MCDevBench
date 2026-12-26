#pragma once
#include "apk.hpp"
#include <memory>

namespace apk {
    struct File {
        bool     directory = false;
        Bytes    data;
        string   asset;
        uint64_t inode    = 1;
        uint64_t mtime    = 0;
        uint64_t diskSize = 0;
        bool     loaded   = true;
        bool     dirty    = false;
        virtual ~File()   = default;
        virtual void load() {}
        virtual void flush() {}
    };

    // 受控应用虚拟存储卷接口，严禁未校验直通宿主机任意路径
    struct Storage {
        virtual ~Storage()                                                                           = default;
        virtual std::shared_ptr<File> find(const string& path)                                       = 0;
        virtual std::shared_ptr<File> create(const string& path, bool directory)                     = 0;
        virtual bool                  remove(const string& path)                                     = 0;
        virtual bool                  rename(const string& from, const string& to)                   = 0;
        virtual std::vector<string>   list(const string& path)                                       = 0;
        virtual uint64_t              available(const string& path) const                            = 0;
        virtual bool                  install(const string& src, const string& path, bool directory) = 0;
    };
    std::unique_ptr<Storage> memoryStorage(Source&);
    std::unique_ptr<Storage> diskStorage(Source&, const std::filesystem::path& rootDir);
    string                   normalize(string_view path);
} // namespace apk
