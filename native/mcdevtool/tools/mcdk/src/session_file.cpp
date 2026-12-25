#include <mcdk/session_file.hpp>
#include <mcdk/lane.hpp>

#include <algorithm>
#include <chrono>
#include <format>
#include <fstream>
#include <iostream>
#include <set>
#include <stdexcept>
#include <system_error>
#include <thread>
#include <utility>

#include <mcdevtool/env.h>
#include <mcdevtool/utils.h>
#include <nlohmann/json.hpp>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#endif

namespace mcdk {
    namespace fs = std::filesystem;

    namespace {
        using Json = nlohmann::ordered_json;

#ifdef _WIN32
        std::uint64_t processStartTime(HANDLE process) {
            FILETIME creation{};
            FILETIME exit{};
            FILETIME kernel{};
            FILETIME user{};
            if (!GetProcessTimes(process, &creation, &exit, &kernel, &user)) {
                return 0;
            }
            return (static_cast<std::uint64_t>(creation.dwHighDateTime) << 32) | creation.dwLowDateTime;
        }
#endif

        void ensureSessionsDirectory(const fs::path& directory) {
            fs::create_directories(directory);
            const auto ignore = directory / ".gitignore";
            if (!fs::exists(ignore)) {
                std::ofstream(ignore, std::ios::binary) << "*\n";
            }
        }
    } // namespace

    bool isValidSessionName(std::string_view name) noexcept {
        return !name.empty() && name.size() <= 64 && std::ranges::all_of(name, [](unsigned char character) {
            return (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z')
                || (character >= '0' && character <= '9') || character == '_' || character == '-';
        });
    }

    fs::path runtimeStorageRoot() {
#ifdef _WIN32
        const DWORD length = GetEnvironmentVariableW(L"LOCALAPPDATA", nullptr, 0);
        if (length > 1) {
            std::wstring value(length - 1, L'\0');
            if (GetEnvironmentVariableW(L"LOCALAPPDATA", value.data(), length) == length - 1 && !value.empty()) {
                return fs::path(value) / "MCDevBench";
            }
        }
#endif
        return fs::temp_directory_path() / "MCDevBench";
    }

    fs::path projectStorageDirectory(const fs::path& projectRoot) {
        std::error_code error;
        auto normalized = fs::absolute(projectRoot, error);
        if (error || normalized.empty()) {
            normalized = projectRoot;
        }
        normalized = normalized.lexically_normal();

        auto generic = MCDevTool::Utils::pathToGenericUtf8(normalized);
        while (generic.size() > 1 && generic.ends_with('/')) {
            generic.pop_back();
        }

        std::uint64_t hash = 14695981039346656037ull;
        for (const unsigned char byte : generic) {
#ifdef _WIN32
            const unsigned char folded =
                (byte >= 'A' && byte <= 'Z') ? static_cast<unsigned char>(byte + ('a' - 'A')) : byte;
#else
            const unsigned char folded = byte;
#endif
            hash = (hash ^ folded) * 1099511628211ull;
        }

        auto rawName = MCDevTool::Utils::pathToUtf8(normalized.filename());
        if (rawName.empty() || rawName == "." || rawName == "..") {
            rawName = MCDevTool::Utils::pathToUtf8(normalized.parent_path().filename());
        }
        std::string safeName;
        safeName.reserve(std::min<std::size_t>(rawName.size(), 32));
        for (const unsigned char ch : rawName) {
            if (safeName.size() >= 32) {
                break;
            }
            if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')
                || ch == '_' || ch == '-' || ch >= 0x80) {
                safeName.push_back(static_cast<char>(ch));
            } else if (ch == ' ' || ch == '.') {
                safeName.push_back('_');
            }
        }
        while (!safeName.empty() && (safeName.back() == '_' || safeName.back() == ' ')) {
            safeName.pop_back();
        }

        const auto hashHex = std::format("{:016x}", hash);
        const auto folder  = safeName.empty() ? hashHex : (safeName + "-" + hashHex);
        return runtimeStorageRoot() / "projects" / fs::u8path(folder);
    }

    void pruneExpiredRuntimeStorage(std::chrono::hours maxIdleAge) noexcept {
        try {
            std::error_code error;
            const auto      baseRoot     = runtimeStorageRoot();
            const auto      projectsRoot = baseRoot / "projects";
            const auto      cutoff       = fs::file_time_type::clock::now() - maxIdleAge;
            bool            removedLane  = false;

            if (fs::is_directory(projectsRoot, error)) {
                for (const auto& projectEntry : fs::directory_iterator(projectsRoot, error)) {
                    if (!projectEntry.is_directory(error)) {
                        continue;
                    }
                    const auto          projectDir  = projectEntry.path();
                    const auto          sessionsDir = projectDir / "sessions";
                    const auto          lanesDir    = projectDir / "lanes";
                    const auto          profilesDir = projectDir / "profiles";
                    std::set<fs::path>  protectedLanes;

                    if (fs::is_directory(sessionsDir, error)) {
                        for (const auto& entry : fs::directory_iterator(sessionsDir, error)) {
                            if (entry.path().extension() != ".json") {
                                continue;
                            }
                            const auto record = readSessionRecord(entry.path());
                            if (record && isSessionAlive(*record)) {
                                if (!record->laneRoot.empty()) {
                                    protectedLanes.insert(fs::u8path(record->laneRoot).lexically_normal());
                                }
                                protectedLanes.insert((lanesDir / fs::u8path(record->name)).lexically_normal());
                                continue;
                            }

                            const auto mtime = fs::last_write_time(entry.path(), error);
                            if (error || mtime >= cutoff) {
                                if (record && !record->laneRoot.empty()) {
                                    protectedLanes.insert(fs::u8path(record->laneRoot).lexically_normal());
                                }
                                continue;
                            }

                            if (record) {
                                const auto defaultLane = (lanesDir / fs::u8path(record->name)).lexically_normal();
                                const bool isTransientSubSession = record->name.rfind("sub-", 0) == 0;
                                if (record->lane == "addons" && !isTransientSubSession && fs::exists(defaultLane, error)) {
                                    protectedLanes.insert(defaultLane);
                                    continue;
                                }
                                if (fs::exists(defaultLane, error)) {
                                    MCDevTool::removeAllNoFollow(defaultLane, error);
                                    removedLane = true;
                                }
                            }

                            const auto stem = MCDevTool::Utils::pathToUtf8(entry.path().stem());
                            fs::remove(entry.path(), error);
                            for (const auto* suffix : {".log", ".log.1"}) {
                                fs::remove(sessionsDir / fs::u8path(stem + suffix), error);
                            }
                        }
                    }

                    if (fs::is_directory(lanesDir, error)) {
                        for (const auto& laneEntry : fs::directory_iterator(lanesDir, error)) {
                            const auto lanePath = laneEntry.path().lexically_normal();
                            if (protectedLanes.contains(lanePath)) {
                                continue;
                            }
                            if (lane::readLevel(lanePath) == lane::Level::Addons) {
                                continue;
                            }
                            const auto metaPath = fs::exists(lanePath / "lane.json", error)
                                                    ? (lanePath / "lane.json")
                                                    : lanePath;
                            const auto mtime = fs::last_write_time(metaPath, error);
                            if (!error && mtime < cutoff) {
                                MCDevTool::removeAllNoFollow(lanePath, error);
                                removedLane = true;
                            }
                        }
                    }

                    if (fs::is_directory(profilesDir, error)) {
                        for (const auto& profileEntry : fs::directory_iterator(profilesDir, error)) {
                            const auto mtime = fs::last_write_time(profileEntry.path(), error);
                            if (!error && mtime < cutoff) {
                                MCDevTool::removeAllNoFollow(profileEntry.path(), error);
                            }
                        }
                    }
                }
            }

            const auto runtimeConfigDir = baseRoot / "runtime";
            if (fs::is_directory(runtimeConfigDir, error)) {
                for (const auto& entry : fs::directory_iterator(runtimeConfigDir, error)) {
                    const auto mtime = fs::last_write_time(entry.path(), error);
                    if (!error && mtime < cutoff) {
                        MCDevTool::removeAllNoFollow(entry.path(), error);
                    }
                }
            }

            if (removedLane) {
                lane::sweepEntries(lane::defaultEntryDirectory());
            }
        } catch (...) {
            // 后台过期清理失败不影响主流程。
        }
    }

    fs::path sessionsDirectory(const fs::path& projectRoot) { return projectStorageDirectory(projectRoot) / "sessions"; }

    fs::path sessionRecordPath(const fs::path& projectRoot, std::string_view name) {
        return sessionsDirectory(projectRoot) / (std::string(name) + ".json");
    }

    Json sessionRecordToJson(const SessionRecord& record) {
        Json json = {
            {"name", record.name},
            {"state", record.state},
            {"mcdkPid", record.mcdkPid},
            {"mcdkStartTime", record.mcdkStartTime},
            {"gamePid", record.gamePid},
            {"worldFolderName", record.worldFolderName},
            {"mcpHost", record.mcpHost},
            {"mcpPort", record.mcpPort},
            {"lane", record.lane},
            {"laneRoot", record.laneRoot},
            {"configFingerprint", record.configFingerprint},
            {"readyCount", record.readyCount},
        };
        if (!record.mcpAuthToken.empty()) {
            json["mcpAuthToken"] = record.mcpAuthToken;
        }
        if (!record.launch.empty()) {
            json["launch"] = Json::parse(record.launch, nullptr, false);
        }
        if (record.exitCode) {
            json["exitCode"] = *record.exitCode;
            json["stopped"]  = *record.exitCode == SessionStopExitCode;
        }
        return json;
    }

    void writeSessionRecord(const fs::path& path, const SessionRecord& record) {
        ensureSessionsDirectory(path.parent_path());
        auto temporary = path;
        temporary += ".tmp";
        {
            std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
            output << sessionRecordToJson(record).dump(2);
        }
        // 读取方短暂持有文件时替换会失败，稍后重试。
        std::error_code error;
        for (int attempt = 0; attempt < 20; ++attempt) {
            fs::rename(temporary, path, error);
            if (!error) {
                return;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        throw std::system_error(error, "无法写入会话记录");
    }

    std::optional<SessionRecord> readSessionRecord(const fs::path& path) {
        std::ifstream input(path, std::ios::binary);
        if (!input) {
            return std::nullopt;
        }
        const auto json = Json::parse(input, nullptr, false);
        if (!json.is_object()) {
            return std::nullopt;
        }
        SessionRecord record;
        record.name            = json.value("name", "");
        record.state           = json.value("state", "");
        record.mcdkPid         = json.value("mcdkPid", std::uint32_t{0});
        record.mcdkStartTime   = json.value("mcdkStartTime", std::uint64_t{0});
        record.gamePid         = json.value("gamePid", std::uint32_t{0});
        record.worldFolderName = json.value("worldFolderName", "");
        record.mcpHost         = json.value("mcpHost", "");
        record.mcpPort         = json.value("mcpPort", 0);
        record.mcpAuthToken    = json.value("mcpAuthToken", "");
        record.lane            = json.value("lane", "");
        record.laneRoot        = json.value("laneRoot", "");
        record.configFingerprint = json.value("configFingerprint", "");
        record.readyCount      = json.value("readyCount", std::uint32_t{0});
        if (const auto launch = json.find("launch"); launch != json.end()) {
            record.launch = launch->dump();
        }
        if (const auto exitCode = json.find("exitCode"); exitCode != json.end()) {
            record.exitCode = exitCode->get<std::uint32_t>();
        }
        return record;
    }

    std::vector<SessionRecord> listSessionRecords(const fs::path& projectRoot) {
        std::vector<SessionRecord> records;
        std::error_code            error;
        for (const auto& entry : fs::directory_iterator(sessionsDirectory(projectRoot), error)) {
            if (entry.path().extension() == ".json") {
                if (auto record = readSessionRecord(entry.path())) {
                    records.push_back(std::move(*record));
                }
            }
        }
        std::ranges::sort(records, {}, &SessionRecord::name);
        return records;
    }

#ifdef _WIN32
    bool isSessionAlive(const SessionRecord& record) {
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, record.mcdkPid);
        if (process == nullptr) {
            return false;
        }
        DWORD      exitCode = 0;
        const bool running  = GetExitCodeProcess(process, &exitCode) && exitCode == STILL_ACTIVE;
        const bool same     = processStartTime(process) == record.mcdkStartTime;
        CloseHandle(process);
        return running && same;
    }

    std::uint64_t currentProcessStartTime() { return processStartTime(GetCurrentProcess()); }

    int allocateLocalPort(const std::string& host) {
        WSADATA data{};
        if (WSAStartup(MAKEWORD(2, 2), &data) != 0) {
            throw std::runtime_error("WSAStartup failed");
        }
        int          port   = 0;
        const SOCKET socket = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (socket != INVALID_SOCKET) {
            sockaddr_in address{};
            address.sin_family = AF_INET;
            address.sin_port   = 0;
            inet_pton(AF_INET, host == "localhost" ? "127.0.0.1" : host.c_str(), &address.sin_addr);
            int length = sizeof(address);
            if (bind(socket, reinterpret_cast<const sockaddr*>(&address), sizeof(address)) == 0
                && getsockname(socket, reinterpret_cast<sockaddr*>(&address), &length) == 0) {
                port = ntohs(address.sin_port);
            }
            closesocket(socket);
        }
        WSACleanup();
        if (port == 0) {
            throw std::runtime_error("无法分配 MCP 端口");
        }
        return port;
    }
#else
    bool          isSessionAlive(const SessionRecord&) { return false; }
    std::uint64_t currentProcessStartTime() { return 0; }
    int           allocateLocalPort(const std::string&) { throw std::runtime_error("当前平台不支持自动分配端口"); }
#endif

    std::string effectiveSessionState(const SessionRecord& record) {
        if (record.state != SessionStateExited && !isSessionAlive(record)) {
            return std::string(SessionStateLost);
        }
        return record.state;
    }

    SessionRecordWriter::SessionRecordWriter(fs::path path, SessionRecord record)
    : mPath(std::move(path)),
      mRecord(std::move(record)) {}

    void SessionRecordWriter::start(std::uint32_t gamePid, std::string_view state) {
        std::lock_guard lock(mMutex);
        mRecord.gamePid = gamePid;
        if (state == SessionStateReady && mRecord.state != SessionStateReady) {
            ++mRecord.readyCount;
        }
        mRecord.state = state;
        mStarted        = true;
        flush();
    }

    void SessionRecordWriter::setState(std::string_view state) {
        std::lock_guard lock(mMutex);
        if (state == SessionStateReady && mRecord.state != SessionStateReady) {
            ++mRecord.readyCount;
        }
        mRecord.state = state;
        if (mStarted) {
            flush();
        }
    }

    void SessionRecordWriter::finish(std::uint32_t exitCode) {
        std::lock_guard lock(mMutex);
        mRecord.state    = SessionStateExited;
        mRecord.exitCode = exitCode;
        flush();
    }

    void SessionRecordWriter::flush() {
        // 会话记录写失败不该影响正在运行的游戏。
        try {
            writeSessionRecord(mPath, mRecord);
        } catch (const std::exception& exception) {
            std::cerr << "[MCDK] 会话记录写入失败: " << exception.what() << '\n';
        }
    }

} // namespace mcdk
