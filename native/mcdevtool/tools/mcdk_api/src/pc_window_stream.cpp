#include "mcdk_api.h"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <tlhelp32.h>

#include <mcdevtool/style.h>
#include <mcdevtool/window_input.h>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <chrono>
#include <cstring>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

    struct CachedPidMapping {
        DWORD                                 gamePid     = 0;
        std::chrono::steady_clock::time_point lastChecked = {};
    };

    std::mutex                                    gPidCacheMutex;
    std::unordered_map<unsigned int, CachedPidMapping> gPidCache;

    bool isProcessStillAlive(DWORD pid) {
        if (pid == 0) {
            return false;
        }
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!h) {
            return false;
        }
        DWORD code = 0;
        const BOOL ok = GetExitCodeProcess(h, &code);
        CloseHandle(h);
        return ok && code == STILL_ACTIVE;
    }

    DWORD resolveTargetGamePid(unsigned int rootOrGamePid) {
        if (rootOrGamePid == 0) {
            return 0;
        }
        const auto now = std::chrono::steady_clock::now();
        {
            std::lock_guard<std::mutex> lock(gPidCacheMutex);
            auto it = gPidCache.find(rootOrGamePid);
            if (it != gPidCache.end() && it->second.gamePid != 0) {
                if ((now - it->second.lastChecked) < std::chrono::milliseconds(800)
                    || isProcessStillAlive(it->second.gamePid)) {
                    it->second.lastChecked = now;
                    return it->second.gamePid;
                }
                gPidCache.erase(it);
            }
        }

        // 先检查传入的 PID 本身是否已经拥有游戏窗口
        if (auto winInfo = MCDevTool::Input::inspect(static_cast<int>(rootOrGamePid)); winInfo.has_value()) {
            std::lock_guard<std::mutex> lock(gPidCacheMutex);
            gPidCache[rootOrGamePid] = {static_cast<DWORD>(rootOrGamePid), now};
            return static_cast<DWORD>(rootOrGamePid);
        }

        HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == INVALID_HANDLE_VALUE) {
            return 0;
        }
        struct Node {
            DWORD        pid;
            DWORD        parent;
            std::wstring exe;
        };
        std::vector<Node> procs;
        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (Process32FirstW(snapshot, &entry)) {
            do {
                procs.push_back({entry.th32ProcessID, entry.th32ParentProcessID, entry.szExeFile});
            } while (Process32NextW(snapshot, &entry));
        }
        CloseHandle(snapshot);

        DWORD foundPid = 0;
        std::vector<DWORD> frontier{static_cast<DWORD>(rootOrGamePid)};
        for (int depth = 0; depth < 3 && !frontier.empty() && foundPid == 0; ++depth) {
            std::vector<DWORD> next;
            for (DWORD parent : frontier) {
                for (const auto& n : procs) {
                    if (n.parent != parent || n.pid == parent) {
                        continue;
                    }
                    if (_wcsicmp(n.exe.c_str(), L"Minecraft.Windows.exe") == 0) {
                        foundPid = n.pid;
                        break;
                    }
                    next.push_back(n.pid);
                }
                if (foundPid != 0) {
                    break;
                }
            }
            frontier = std::move(next);
        }

        if (foundPid != 0) {
            std::lock_guard<std::mutex> lock(gPidCacheMutex);
            gPidCache[rootOrGamePid] = {foundPid, now};
        }
        return foundPid;
    }

    // 解析 JPEG SOF 标记提取真实编码宽高，零解码开销
    bool parseJpegDimensions(const uint8_t* data, std::size_t len, int& outW, int& outH) noexcept {
        if (!data || len < 11 || data[0] != 0xFF || data[1] != 0xD8) {
            return false;
        }
        std::size_t pos = 2;
        while (pos + 9 < len) {
            if (data[pos] != 0xFF) {
                ++pos;
                continue;
            }
            while (pos < len && data[pos] == 0xFF) {
                ++pos;
            }
            if (pos >= len) {
                break;
            }
            const uint8_t marker = data[pos++];
            if (marker == 0xD9 || marker == 0xDA) {
                break;
            }
            if (marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
                continue;
            }
            if (pos + 2 > len) {
                break;
            }
            const std::size_t segLen = (static_cast<std::size_t>(data[pos]) << 8) | data[pos + 1];
            if (segLen < 2 || pos + segLen > len) {
                break;
            }
            if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7)
                || (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
                if (segLen >= 7) {
                    outH = (static_cast<int>(data[pos + 3]) << 8) | data[pos + 4];
                    outW = (static_cast<int>(data[pos + 5]) << 8) | data[pos + 6];
                    return outW > 0 && outH > 0;
                }
            }
            pos += segLen;
        }
        return false;
    }

} // namespace

extern "C" {

MCDK_API_EXPORT int mcdk_api_pc_capture_jpeg(
    unsigned int   game_or_mcdk_pid,
    unsigned int   max_height,
    unsigned char* out_buf,
    size_t         buf_capacity,
    int*           out_dims
) MCDK_API_NOEXCEPT {
    try {
        if (!out_buf || buf_capacity == 0) {
            return -1;
        }
        const DWORD gamePid = resolveTargetGamePid(game_or_mcdk_pid);
        if (gamePid == 0) {
            return 0;
        }

        MCDevTool::Style::CaptureOptions opts;
        opts.maxHeight = std::clamp(max_height, 180u, 1080u);

        auto captured = MCDevTool::Style::captureMinecraftWindowJpeg(static_cast<int>(gamePid), opts);
        if (!captured.has_value() || captured->empty()) {
            return 0;
        }
        if (captured->size() > buf_capacity) {
            return -2;
        }

        std::memcpy(out_buf, captured->data(), captured->size());
        if (out_dims) {
            int frameW = 0;
            int frameH = 0;
            parseJpegDimensions(captured->data(), captured->size(), frameW, frameH);
            int fullW = frameW;
            int fullH = frameH;
            if (auto info = MCDevTool::Input::inspect(static_cast<int>(gamePid)); info.has_value()) {
                if (info->width > 0 && info->height > 0) {
                    fullW = info->width;
                    fullH = info->height;
                }
            }
            out_dims[0] = frameW;
            out_dims[1] = frameH;
            out_dims[2] = fullW;
            out_dims[3] = fullH;
        }
        return static_cast<int>(captured->size());
    } catch (...) {
        return -1;
    }
}

MCDK_API_EXPORT int mcdk_api_pc_post_input_json(
    unsigned int game_or_mcdk_pid,
    const char*  cmd_json_utf8
) MCDK_API_NOEXCEPT {
    try {
        if (!cmd_json_utf8 || *cmd_json_utf8 == '\0') {
            return 0;
        }
        const DWORD gamePid = resolveTargetGamePid(game_or_mcdk_pid);
        if (gamePid == 0) {
            return 0;
        }

        const auto cmd = nlohmann::json::parse(cmd_json_utf8, nullptr, false);
        if (!cmd.is_object()) {
            return 0;
        }
        const std::string op = cmd.value("op", "");

        MCDevTool::Input::Options opts;
        opts.delivery           = MCDevTool::Input::Delivery::Post;
        opts.focus              = MCDevTool::Input::FocusPolicy::Keep;
        opts.ime                = MCDevTool::Input::ImePolicy::Keep;
        opts.restoreCursor      = false;
        opts.restoreIfMinimized = false;
        opts.stepDelayMs        = 0;

        if (op == "touch") {
            const std::string phase = cmd.value("phase", "");
            if (phase == "cancel") {
                const auto res = MCDevTool::Input::releaseHeld(static_cast<int>(gamePid));
                return res.has_value() ? 1 : 0;
            }
            const double x = std::clamp(cmd.value("x", 0.5), 0.0, 1.0);
            const double y = std::clamp(cmd.value("y", 0.5), 0.0, 1.0);
            std::vector<MCDevTool::Input::Step> steps;
            if (phase == "down") {
                opts.leaveHeld = true;
                steps.push_back(MCDevTool::Input::ClickStep{
                    .at     = MCDevTool::Input::Point{x, y},
                    .button = MCDevTool::Input::MouseButton::Left,
                    .action = MCDevTool::Input::PressAction::Down,
                    .holdMs = 0,
                });
            } else if (phase == "move") {
                opts.leaveHeld = true;
                steps.push_back(MCDevTool::Input::MoveStep{
                    .at = MCDevTool::Input::Point{x, y},
                });
            } else if (phase == "up") {
                opts.leaveHeld = false;
                steps.push_back(MCDevTool::Input::ClickStep{
                    .at     = MCDevTool::Input::Point{x, y},
                    .button = MCDevTool::Input::MouseButton::Left,
                    .action = MCDevTool::Input::PressAction::Up,
                    .holdMs = 0,
                });
            } else {
                return 0;
            }
            const auto res = MCDevTool::Input::run(static_cast<int>(gamePid), steps, opts);
            return res.has_value() ? 1 : 0;
        }

        if (op == "text") {
            const std::string text = cmd.value("text", "");
            if (text.empty()) {
                return 1;
            }
            std::vector<MCDevTool::Input::Step> steps{
                MCDevTool::Input::TextStep{
                    .value = text,
                },
            };
            const auto res = MCDevTool::Input::run(static_cast<int>(gamePid), steps, opts);
            return res.has_value() ? 1 : 0;
        }

        if (op == "key") {
            const std::string keyName = cmd.value("key", "");
            const std::string action  = cmd.value("action", "press");
            if (action == "release_all") {
                const auto res = MCDevTool::Input::releaseHeld(static_cast<int>(gamePid));
                return res.has_value() ? 1 : 0;
            }
            const auto keyOpt = MCDevTool::Input::findKey(keyName);
            if (!keyOpt.has_value()) {
                return 0;
            }
            MCDevTool::Input::PressAction act = MCDevTool::Input::PressAction::Press;
            if (action == "down") {
                act            = MCDevTool::Input::PressAction::Down;
                opts.leaveHeld = true;
            } else if (action == "up") {
                act            = MCDevTool::Input::PressAction::Up;
                opts.leaveHeld = true;
            }
            const int holdMs = std::clamp(cmd.value("holdMs", 40), 0, 2000);
            std::vector<MCDevTool::Input::Step> steps{
                MCDevTool::Input::KeyStep{
                    .keys   = {*keyOpt},
                    .action = act,
                    .holdMs = holdMs,
                    .repeat = 1,
                },
            };
            const auto res = MCDevTool::Input::run(static_cast<int>(gamePid), steps, opts);
            return res.has_value() ? 1 : 0;
        }

        return 0;
    } catch (...) {
        return 0;
    }
}

} // extern "C"

#else

extern "C" {

MCDK_API_EXPORT int mcdk_api_pc_capture_jpeg(
    unsigned int,
    unsigned int,
    unsigned char*,
    size_t,
    int*
) MCDK_API_NOEXCEPT {
    return -1;
}

MCDK_API_EXPORT int mcdk_api_pc_post_input_json(unsigned int, const char*) MCDK_API_NOEXCEPT {
    return 0;
}

} // extern "C"

#endif
