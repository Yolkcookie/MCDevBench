#include "mcdk_api.h"

#include "mcdevtool/game_discovery.h"
#include "mcdevtool/utils.h"

#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <mutex>
#include <string>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <tlhelp32.h>
#endif

namespace {
    std::once_flag                gameExePathsInitFlag;
    std::vector<std::string>      gameExePathStorage;
    std::vector<const char*>      gameExePathView;

    void initializeGameExePaths() {
        const auto& paths = MCDevTool::autoMatchGameExePaths();
        gameExePathStorage.reserve(paths.size());
        for (const auto& path : paths) {
            gameExePathStorage.push_back(MCDevTool::Utils::pathToGenericUtf8(path));
        }

        gameExePathView.reserve(gameExePathStorage.size());
        for (const auto& path : gameExePathStorage) {
            gameExePathView.push_back(path.c_str());
        }
    }

    void appendJsonEscaped(std::string& out, const std::string& value) {
        out.push_back('"');
        for (const unsigned char ch : value) {
            switch (ch) {
            case '"':
                out.append("\\\"");
                break;
            case '\\':
                out.append("\\\\");
                break;
            case '\b':
                out.append("\\b");
                break;
            case '\f':
                out.append("\\f");
                break;
            case '\n':
                out.append("\\n");
                break;
            case '\r':
                out.append("\\r");
                break;
            case '\t':
                out.append("\\t");
                break;
            default:
                if (ch < 0x20) {
                    char hexBuf[8];
                    std::snprintf(hexBuf, sizeof(hexBuf), "\\u%04x", static_cast<unsigned int>(ch));
                    out.append(hexBuf);
                } else {
                    out.push_back(static_cast<char>(ch));
                }
                break;
            }
        }
        out.push_back('"');
    }
}

extern "C" const char* const* mcdk_api_get_game_exe_paths(size_t* count) noexcept {
    if (count != nullptr) {
        *count = 0;
    }

    try {
        std::call_once(gameExePathsInitFlag, initializeGameExePaths);
        if (count != nullptr) {
            *count = gameExePathView.size();
        }
        return gameExePathView.empty() ? nullptr : gameExePathView.data();
    } catch (...) {
        return nullptr;
    }
}

extern "C" const char* mcdk_api_get_fixed_drives_json(void) noexcept {
    thread_local std::string tlsDrives;
    try {
        tlsDrives.clear();
        tlsDrives.push_back('[');
#ifdef _WIN32
        const DWORD mask = GetLogicalDrives();
        bool first = true;
        char root[4] = {'A', ':', '\\', '\0'};
        for (int bit = 0; bit < 26; ++bit) {
            if ((mask & (1u << bit)) == 0) {
                continue;
            }
            root[0] = static_cast<char>('A' + bit);
            if (GetDriveTypeA(root) != DRIVE_FIXED) {
                continue;
            }
            if (!first) {
                tlsDrives.push_back(',');
            }
            first = false;
            tlsDrives.append("\"");
            tlsDrives.push_back(root[0]);
            tlsDrives.append(":\\\\\"");
        }
#endif
        tlsDrives.push_back(']');
        return tlsDrives.c_str();
    } catch (...) {
        tlsDrives = "[]";
        return tlsDrives.c_str();
    }
}

extern "C" const char* mcdk_api_query_processes_json(void) noexcept {
    thread_local std::string tlsBuffer;
    try {
        tlsBuffer.clear();
        tlsBuffer.reserve(1024);

#ifdef _WIN32
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) {
            tlsBuffer = "{\"minecraft\":[],\"mcdkPids\":[]}";
            return tlsBuffer.c_str();
        }

        tlsBuffer.append("{\"minecraft\":[");
        bool               firstMc = true;
        std::vector<DWORD> mcdkPids;

        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (Process32FirstW(snap, &entry)) {
            do {
                if (_wcsicmp(entry.szExeFile, L"Minecraft.Windows.exe") == 0) {
                    std::string   exePathUtf8;
                    std::uint64_t startTicks = 0;

                    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID);
                    if (proc != nullptr) {
                        wchar_t pathBuf[2048];
                        DWORD   pathLen = static_cast<DWORD>(sizeof(pathBuf) / sizeof(pathBuf[0]));
                        if (QueryFullProcessImageNameW(proc, 0, pathBuf, &pathLen) && pathLen > 0) {
                            exePathUtf8 = MCDevTool::Utils::pathToGenericUtf8(
                                std::filesystem::path(std::wstring(pathBuf, pathLen))
                            );
                        }
                        FILETIME creation{}, exitTime{}, kernelTime{}, userTime{};
                        if (GetProcessTimes(proc, &creation, &exitTime, &kernelTime, &userTime)) {
                            startTicks = (static_cast<std::uint64_t>(creation.dwHighDateTime) << 32)
                                       | static_cast<std::uint64_t>(creation.dwLowDateTime);
                        }
                        CloseHandle(proc);
                    }

                    if (!firstMc) {
                        tlsBuffer.push_back(',');
                    }
                    firstMc = false;
                    tlsBuffer.append("{\"pid\":");
                    tlsBuffer.append(std::to_string(entry.th32ProcessID));
                    tlsBuffer.append(",\"name\":\"Minecraft.Windows.exe\"");
                    if (!exePathUtf8.empty()) {
                        tlsBuffer.append(",\"path\":");
                        appendJsonEscaped(tlsBuffer, exePathUtf8);
                    }
                    if (startTicks > 0) {
                        tlsBuffer.append(",\"startedAt\":\"");
                        tlsBuffer.append(std::to_string(startTicks));
                        tlsBuffer.push_back('"');
                    }
                    tlsBuffer.push_back('}');
                } else if (_wcsicmp(entry.szExeFile, L"mcdk.exe") == 0) {
                    mcdkPids.push_back(entry.th32ProcessID);
                }
            } while (Process32NextW(snap, &entry));
        }
        CloseHandle(snap);

        tlsBuffer.append("],\"mcdkPids\":[");
        for (std::size_t i = 0; i < mcdkPids.size(); ++i) {
            if (i > 0) {
                tlsBuffer.push_back(',');
            }
            tlsBuffer.append(std::to_string(mcdkPids[i]));
        }
        tlsBuffer.append("]}");
#else
        tlsBuffer = "{\"minecraft\":[],\"mcdkPids\":[]}";
#endif
        return tlsBuffer.c_str();
    } catch (...) {
        tlsBuffer = "{\"minecraft\":[],\"mcdkPids\":[]}";
        return tlsBuffer.c_str();
    }
}
