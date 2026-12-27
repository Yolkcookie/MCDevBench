#include "mcdevtool/reload.h"

#ifdef _WIN32
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif

#include <iostream>
#include <thread>
#include <atomic>
#include <vector>
#include <filesystem>
#include <functional>
#include <unordered_map>
#include <chrono>
#include <mutex>
#include <atomic>

namespace MCDevTool::HotReload {

#ifdef _WIN32

    namespace fs = std::filesystem;

    struct WatchItem {
        fs::path          dir;
        HANDLE            hDir = INVALID_HANDLE_VALUE;
        OVERLAPPED        ov{};
        std::vector<BYTE> buffer;
        bool              pending = false;

        // 禁止拷贝，但允许移动
        WatchItem()                            = default;
        WatchItem(const WatchItem&)            = delete;
        WatchItem& operator=(const WatchItem&) = delete;
        WatchItem(WatchItem&& other) noexcept
        : dir(std::move(other.dir)),
          hDir(std::exchange(other.hDir, INVALID_HANDLE_VALUE)),
          ov(other.ov),
          buffer(std::move(other.buffer)),
          pending(std::exchange(other.pending, false)) {}
        WatchItem& operator=(WatchItem&& other) noexcept {
            if (this != &other) {
                dir     = std::move(other.dir);
                hDir    = std::exchange(other.hDir, INVALID_HANDLE_VALUE);
                ov      = other.ov;
                buffer  = std::move(other.buffer);
                pending = std::exchange(other.pending, false);
            }
            return *this;
        }
    };

    // 仅监听文件内容修改，不监听新增/删除/重命名
    static constexpr DWORD WATCH_FILTER = FILE_NOTIFY_CHANGE_LAST_WRITE;

    // 防抖时间间隔（毫秒）
    static constexpr int DEBOUNCE_MS = 100;

    static constexpr DWORD BUFFER_SIZE = 64 * 1024;

    // ------------------------------------------------------------

    static bool startWatch(WatchItem& item) {
        ZeroMemory(&item.ov, sizeof(item.ov));
        DWORD bytesReturned = 0;
        const BOOL ok       = ReadDirectoryChangesW(
            item.hDir,
            item.buffer.data(),
            static_cast<DWORD>(item.buffer.size()),
            TRUE, // recursive
            WATCH_FILTER,
            &bytesReturned,
            &item.ov,
            nullptr
        );
        if (ok || GetLastError() == ERROR_IO_PENDING) {
            item.pending = true;
            return true;
        }
        item.pending = false;
        return false;
    }

    // ------------------------------------------------------------

    std::optional<std::thread> watchAndReloadFiles(
        const std::vector<fs::path>&                modDirs,
        const std::function<void(const fs::path&)>& onFileChanged,
        FileWatchPredicate                          shouldWatchFile,
        std::atomic<bool>*                          stopFlag
    ) {
        if (modDirs.empty()) {
            return std::nullopt;
        }

        std::vector<WatchItem> items;
        items.reserve(modDirs.size());

        for (const auto& dir : modDirs) {
            if (!fs::exists(dir) || !fs::is_directory(dir)) {
                continue;
            }

            WatchItem item;
            item.dir = fs::absolute(dir);
            item.buffer.resize(BUFFER_SIZE);

            item.hDir = CreateFileW(
                item.dir.wstring().c_str(),
                FILE_LIST_DIRECTORY,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                nullptr,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                nullptr
            );

            if (item.hDir == INVALID_HANDLE_VALUE) {
                continue;
            }

            // 注意：不在这里调用 startWatch，移动到线程内部首次调用
            // 因为异步操作会使用 OVERLAPPED 结构的地址，移动后地址会变
            items.emplace_back(std::move(item));
        }

        if (items.empty()) {
            return std::nullopt;
        }

        // 后台监听线程：基于 IOCP 突破 WaitForMultipleObjects 64 句柄上限，并在退出前用 CancelIoEx 安全排空所有异步 IRP
        return std::thread([items = std::move(items), onFileChanged, shouldWatchFile = std::move(shouldWatchFile), stopFlag]() mutable {
            HANDLE iocp = CreateIoCompletionPort(INVALID_HANDLE_VALUE, nullptr, 0, 1);
            if (!iocp) {
                for (auto& i : items) {
                    if (i.hDir != INVALID_HANDLE_VALUE) {
                        CloseHandle(i.hDir);
                    }
                }
                return;
            }

            std::size_t pendingCount = 0;
            for (std::size_t idx = 0; idx < items.size(); ++idx) {
                auto& i = items[idx];
                if (!CreateIoCompletionPort(i.hDir, iocp, static_cast<ULONG_PTR>(idx + 1), 0)) {
                    std::cerr << "[ERROR] Failed to bind IOCP for: " << i.dir << std::endl;
                    continue;
                }
                if (startWatch(i)) {
                    ++pendingCount;
                } else {
                    std::cerr << "[ERROR] Failed to start watch for: " << i.dir << std::endl;
                }
            }

            // 防抖：记录每个文件的最后触发时间
            std::unordered_map<std::wstring, std::chrono::steady_clock::time_point> lastTriggerTime;
            std::mutex                                                              debounceMapMutex;

            while (pendingCount > 0 && (!stopFlag || !stopFlag->load())) {
                DWORD       bytes   = 0;
                ULONG_PTR   compKey = 0;
                LPOVERLAPPED ovPtr  = nullptr;
                const BOOL  dequeued = GetQueuedCompletionStatus(iocp, &bytes, &compKey, &ovPtr, 50);

                if (!dequeued) {
                    const DWORD err = GetLastError();
                    if (err == WAIT_TIMEOUT && ovPtr == nullptr) {
                        continue;
                    }
                    if (ovPtr != nullptr && compKey >= 1 && compKey <= items.size()) {
                        items[compKey - 1].pending = false;
                        if (pendingCount > 0) {
                            --pendingCount;
                        }
                    }
                    if (stopFlag && stopFlag->load()) {
                        break;
                    }
                    continue;
                }

                if (compKey == 0 || compKey > items.size()) {
                    break;
                }

                auto& item   = items[compKey - 1];
                item.pending = false;
                if (pendingCount > 0) {
                    --pendingCount;
                }

                if (stopFlag && stopFlag->load()) {
                    break;
                }

                if (bytes >= sizeof(FILE_NOTIFY_INFORMATION)) {
                    BYTE* ptr = item.buffer.data();
                    auto  now = std::chrono::steady_clock::now();

                    while (true) {
                        auto* fni = reinterpret_cast<FILE_NOTIFY_INFORMATION*>(ptr);
                        std::wstring name(fni->FileName, fni->FileNameLength / sizeof(wchar_t));
                        fs::path fullPath = item.dir / name;

                        if (fni->Action == FILE_ACTION_MODIFIED && (!shouldWatchFile || shouldWatchFile(fullPath))) {
                            std::wstring pathKey       = fullPath.wstring();
                            bool         shouldTrigger = false;

                            {
                                std::lock_guard<std::mutex> lock(debounceMapMutex);
                                auto                        it = lastTriggerTime.find(pathKey);
                                if (it == lastTriggerTime.end()) {
                                    shouldTrigger            = true;
                                    lastTriggerTime[pathKey] = now;
                                } else {
                                    auto elapsed =
                                        std::chrono::duration_cast<std::chrono::milliseconds>(now - it->second).count();
                                    if (elapsed >= DEBOUNCE_MS) {
                                        shouldTrigger = true;
                                        it->second    = now;
                                    }
                                }
                            }

                            if (shouldTrigger) {
                                try {
                                    onFileChanged(fullPath);
                                } catch (const std::exception& e) {
                                    std::cerr << "Error in onFileChanged callback: " << e.what() << std::endl;
                                }
                            }
                        }

                        if (fni->NextEntryOffset == 0) {
                            break;
                        }
                        ptr += fni->NextEntryOffset;
                    }
                }

                if (!stopFlag || !stopFlag->load()) {
                    if (startWatch(item)) {
                        ++pendingCount;
                    }
                }
            }

            // 退出前取消所有仍在途的异步目录监听 IRP，并等待内核完成包全部排空后再释放句柄与内存
            for (auto& i : items) {
                if (i.pending && i.hDir != INVALID_HANDLE_VALUE) {
                    CancelIoEx(i.hDir, &i.ov);
                }
            }
            while (pendingCount > 0) {
                DWORD        bytes   = 0;
                ULONG_PTR    compKey = 0;
                LPOVERLAPPED ovPtr   = nullptr;
                const BOOL   ok      = GetQueuedCompletionStatus(iocp, &bytes, &compKey, &ovPtr, 2000);
                if (!ok && ovPtr == nullptr) {
                    break;
                }
                if (compKey >= 1 && compKey <= items.size() && items[compKey - 1].pending) {
                    items[compKey - 1].pending = false;
                    --pendingCount;
                } else if (ovPtr != nullptr) {
                    --pendingCount;
                }
            }

            for (auto& i : items) {
                if (i.hDir != INVALID_HANDLE_VALUE) {
                    if (i.pending) {
                        DWORD ignoredBytes = 0;
                        GetOverlappedResult(i.hDir, &i.ov, &ignoredBytes, TRUE);
                        i.pending = false;
                    }
                    CloseHandle(i.hDir);
                    i.hDir = INVALID_HANDLE_VALUE;
                }
            }
            CloseHandle(iocp);
        });
    }

    // ------------------------------------------------------------

    std::optional<std::thread> watchAndReloadFiles(
        const std::vector<std::string_view>&        modDirs,
        const std::function<void(const fs::path&)>& onFileChanged,
        FileWatchPredicate                          shouldWatchFile,
        std::atomic<bool>*                          stopFlag
    ) {
        std::vector<fs::path> paths;
        paths.reserve(modDirs.size());

        for (auto sv : modDirs) {
            paths.emplace_back(fs::path(std::string(sv)));
        }

        return watchAndReloadFiles(paths, onFileChanged, std::move(shouldWatchFile), stopFlag);
    }

    std::optional<std::thread> watchAndReloadPyFiles(
        const std::vector<fs::path>&                modDirs,
        const std::function<void(const fs::path&)>& onFileChanged,
        std::atomic<bool>*                          stopFlag
    ) {
        return watchAndReloadFiles(
            modDirs,
            onFileChanged,
            [](const fs::path& path) {
                return path.extension() == L".py";
            },
            stopFlag
        );
    }

    std::optional<std::thread> watchAndReloadPyFiles(
        const std::vector<std::string_view>&        modDirs,
        const std::function<void(const fs::path&)>& onFileChanged,
        std::atomic<bool>*                          stopFlag
    ) {
        return watchAndReloadFiles(
            modDirs,
            onFileChanged,
            [](const fs::path& path) {
                return path.extension() == L".py";
            },
            stopFlag
        );
    }

    // 监听目标pid进程是否回到前台焦点
    std::optional<std::thread> watchProcessForegroundWindow(
        uint32_t                                      pid,
        const std::function<void(bool isForeground)>& onFocusChanged,
        std::atomic<bool>*                            stopFlag
    ) {
        return std::thread([pid, onFocusChanged, stopFlag]() {
            HWND lastForegroundWnd = nullptr;
            bool lastIsForeground  = false;

            while (true) {
                if (stopFlag && stopFlag->load()) {
                    break;
                }
                HWND  fgWnd = GetForegroundWindow();
                DWORD fgPid = 0;
                GetWindowThreadProcessId(fgWnd, &fgPid);

                bool isForeground = (fgPid == pid);
                if (isForeground != lastIsForeground) {
                    lastIsForeground = isForeground;
                    try {
                        onFocusChanged(isForeground);
                    } catch (const std::exception& e) {
                        std::cerr << "Error in onFocusChanged callback: " << e.what() << std::endl;
                    }
                }

                std::this_thread::sleep_for(std::chrono::milliseconds(80));
            }
        });
    }

#else // _WIN32

    std::optional<std::thread> watchAndReloadFiles(
        const std::vector<std::filesystem::path>&,
        const std::function<void(const std::filesystem::path&)>&,
        FileWatchPredicate,
        std::atomic<bool>*
    ) = delete;

    std::optional<std::thread> watchAndReloadFiles(
        const std::vector<std::string_view>&,
        const std::function<void(const std::filesystem::path&)>&,
        FileWatchPredicate,
        std::atomic<bool>*
    ) = delete;

    std::optional<std::thread> watchAndReloadPyFiles(
        const std::vector<std::filesystem::path>&,
        const std::function<void(const std::filesystem::path&)>&,
        std::atomic<bool>*
    ) = delete;

    std::optional<std::thread> watchAndReloadPyFiles(
        const std::vector<std::string_view>&,
        const std::function<void(const std::filesystem::path&)>&,
        std::atomic<bool>*
    ) = delete;

    std::optional<std::thread> watchProcessForegroundWindow(
        uint32_t,
        const std::function<void(bool isForeground)>&,
        std::atomic<bool>*
    ) = delete;

#endif

} // namespace MCDevTool::HotReload
