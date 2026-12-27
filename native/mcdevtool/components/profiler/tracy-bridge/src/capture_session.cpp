#include "capture_session.hpp"

#include <algorithm>
#include <chrono>
#include <memory>
#include <stdexcept>

#ifdef _WIN32
#include <windows.h>
#endif

#include "TracyFileWrite.hpp"
#include "TracyMemory.hpp"
#include "TracyProtocol.hpp"
#include "TracySysUtil.hpp"
#include "TracyWorker.hpp"
#include "result_builder.hpp"

namespace mcdev::tracy_bridge {
namespace {

using Clock = std::chrono::steady_clock;
constexpr std::int64_t MaximumCaptureMemoryBytes = 512ll * 1024 * 1024;

std::string handshakeError(std::uint8_t status) {
    switch (status) {
    case tracy::HandshakeProtocolMismatch:
        return "The game uses an incompatible Tracy protocol version (expected 0.11.1)";
    case tracy::HandshakeNotAvailable:
        return "The game Tracy endpoint is already connected to another profiler";
    case tracy::HandshakeDropped:
        return "The game disconnected during the Tracy handshake";
    default:
        return {};
    }
}

struct PreparedTracyWriteTarget {
    std::string  ansiWritePath;
    std::wstring finalWidePath;
    std::wstring stagedWidePath;

    ~PreparedTracyWriteTarget() {
        if (!stagedWidePath.empty()) {
            DeleteFileW(stagedWidePath.c_str());
        }
    }

    void commit() {
        if (stagedWidePath.empty()) {
            return;
        }
        if (!MoveFileExW(
                stagedWidePath.c_str(),
                finalWidePath.c_str(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_COPY_ALLOWED
            )) {
            throw std::runtime_error("Unable to move staged Tracy capture file to destination path");
        }
        stagedWidePath.clear();
    }
};

PreparedTracyWriteTarget prepareTraceWriteTarget(const std::string& utf8Path) {
#ifdef _WIN32
    const auto wideLength = MultiByteToWideChar(
        CP_UTF8, MB_ERR_INVALID_CHARS, utf8Path.data(), static_cast<int>(utf8Path.size()), nullptr, 0
    );
    if (wideLength <= 0) throw std::runtime_error("The temporary Tracy path is not valid UTF-8");
    std::wstring widePath(static_cast<std::size_t>(wideLength), L'\0');
    MultiByteToWideChar(
        CP_UTF8, MB_ERR_INVALID_CHARS, utf8Path.data(), static_cast<int>(utf8Path.size()),
        widePath.data(), wideLength
    );

    const auto toSystemPath = [](const std::wstring& value) -> std::string {
        BOOL usedDefault = FALSE;
        const auto length = WideCharToMultiByte(
            CP_ACP, WC_NO_BEST_FIT_CHARS, value.data(), static_cast<int>(value.size()),
            nullptr, 0, nullptr, &usedDefault
        );
        if (length <= 0 || usedDefault) return {};
        std::string result(static_cast<std::size_t>(length), '\0');
        usedDefault = FALSE;
        WideCharToMultiByte(
            CP_ACP, WC_NO_BEST_FIT_CHARS, value.data(), static_cast<int>(value.size()),
            result.data(), length, nullptr, &usedDefault
        );
        return usedDefault ? std::string{} : result;
    };

    if (auto systemPath = toSystemPath(widePath); !systemPath.empty()) {
        return PreparedTracyWriteTarget{std::move(systemPath), std::move(widePath), {}};
    }

    static std::atomic<std::uint64_t> seq{0};
    const std::wstring fileTag = L"mcdb_tracy_" + std::to_wstring(GetCurrentProcessId()) + L"_"
                               + std::to_wstring(GetTickCount64()) + L"_"
                               + std::to_wstring(++seq) + L".tracy.tmp";

    std::wstring candidateDirs[3];
    wchar_t      tempBuf[MAX_PATH + 1]{};
    const DWORD  tempLen = GetTempPathW(MAX_PATH, tempBuf);
    if (tempLen > 0 && tempLen <= MAX_PATH) {
        candidateDirs[0].assign(tempBuf, tempLen);
    }
    wchar_t     pubBuf[MAX_PATH + 1]{};
    const DWORD pubLen = GetEnvironmentVariableW(L"PUBLIC", pubBuf, MAX_PATH);
    if (pubLen > 0 && pubLen <= MAX_PATH) {
        candidateDirs[1].assign(pubBuf, pubLen);
        if (!candidateDirs[1].empty() && candidateDirs[1].back() != L'\\') {
            candidateDirs[1].push_back(L'\\');
        }
    }
    candidateDirs[2] = L"C:\\Users\\Public\\";

    for (const auto& dir : candidateDirs) {
        if (dir.empty()) continue;
        std::wstring staged = dir;
        if (staged.back() != L'\\' && staged.back() != L'/') {
            staged.push_back(L'\\');
        }
        staged += fileTag;
        auto sysStaged = toSystemPath(staged);
        if (sysStaged.empty()) continue;
        FILE* probe = nullptr;
        if (_wfopen_s(&probe, staged.c_str(), L"wb") == 0 && probe) {
            fclose(probe);
            return PreparedTracyWriteTarget{std::move(sysStaged), std::move(widePath), std::move(staged)};
        }
    }
    throw std::runtime_error("The temporary Tracy path cannot be staged in any writable ASCII directory");
#else
    return PreparedTracyWriteTarget{utf8Path, {}, {}};
#endif
}

} // namespace

CaptureSession::CaptureSession(CaptureOptions options) : options_(std::move(options)) {}

CaptureSession::~CaptureSession() {
    requestStop();
    join();
}

void CaptureSession::start() {
    thread_ = std::thread([this] { run(); });
}

void CaptureSession::requestStop() noexcept {
    stopRequested_.store(true, std::memory_order_relaxed);
}

void CaptureSession::join() noexcept {
    if (thread_.joinable()) thread_.join();
}

Status CaptureSession::status() const noexcept {
    return status_.load(std::memory_order_acquire);
}

std::string CaptureSession::result() const {
    std::lock_guard lock(valueMutex_);
    return result_;
}

std::string CaptureSession::error() const {
    std::lock_guard lock(valueMutex_);
    return error_;
}

void CaptureSession::run() noexcept {
    try {
        const auto physicalMemory = static_cast<std::int64_t>(tracy::GetPhysicalMemorySize());
        const auto requestedMemoryLimit = static_cast<std::int64_t>(options_.memoryLimitPercent)
            * physicalMemory / 100;
        const auto memoryLimit = std::min(requestedMemoryLimit, MaximumCaptureMemoryBytes);
        tracy::Worker worker(options_.address.c_str(), options_.port, memoryLimit);
        const auto connectStarted = Clock::now();
        while (!worker.HasData()) {
            if (stopRequested_.load(std::memory_order_relaxed)) {
                worker.Disconnect();
                throw std::runtime_error("Native profile capture was cancelled before connecting");
            }
            const auto error = handshakeError(worker.GetHandshakeStatus());
            if (!error.empty()) {
                worker.Disconnect();
                throw std::runtime_error(error);
            }
            if (Clock::now() - connectStarted >= std::chrono::seconds(15)) {
                worker.Disconnect();
                throw std::runtime_error("Timed out while connecting to the game Tracy endpoint");
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }

        status_.store(Status::Capturing, std::memory_order_release);
        const auto capturedAt = Clock::now();
        while (worker.IsConnected()) {
            if (stopRequested_.load(std::memory_order_relaxed)
                || Clock::now() - capturedAt >= std::chrono::seconds(options_.maximumSeconds)) {
                worker.Disconnect();
                break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        const auto completedAt = Clock::now();
        status_.store(Status::Finalizing, std::memory_order_release);

        auto target = prepareTraceWriteTarget(options_.tracePath);
        {
            auto file = std::unique_ptr<tracy::FileWrite>(
                tracy::FileWrite::Open(target.ansiWritePath.c_str(), tracy::FileCompression::Zstd, 3, 2)
            );
            if (!file) throw std::runtime_error("Unable to create the temporary Tracy capture file");
            worker.Write(*file, false);
            file->Finish();
        }
        target.commit();

        const double capturedSeconds = std::chrono::duration<double>(completedAt - capturedAt).count();
        const bool memoryLimitHit = tracy::memUsage.load(std::memory_order_relaxed) >= memoryLimit;
        std::string result = buildResultJson(worker, capturedSeconds, options_.maximumZones, memoryLimitHit);
        {
            std::lock_guard lock(valueMutex_);
            result_ = std::move(result);
        }
        status_.store(Status::Completed, std::memory_order_release);
    } catch (const std::exception& error) {
        fail(error.what());
    } catch (...) {
        fail("Unknown native Tracy bridge failure");
    }
}

void CaptureSession::fail(std::string message) noexcept {
    try {
        std::lock_guard lock(valueMutex_);
        error_ = std::move(message);
    } catch (...) {
        // Keep the ABI failure-safe even under allocation failure.
    }
    status_.store(Status::Failed, std::memory_order_release);
}

} // namespace mcdev::tracy_bridge
