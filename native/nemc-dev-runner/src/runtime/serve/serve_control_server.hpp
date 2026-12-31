// SPDX-License-Identifier: Apache-2.0
// Private L4 TCP framed JSON control server implementing MCDevBench apk_host.json contract.
#pragma once

#include "nemc/common/atomic_file.hpp"
#include "nemc/runtime/mcdev_serve.hpp"
#include "nemc/thunk/graphics_backend.hpp"
#include "runtime/serve/serve_jpeg_input.hpp"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <future>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_set>
#include <vector>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <bcrypt.h>
#endif

namespace nemc::runtime::serve {

using Json = nlohmann::json;

inline constexpr std::uint32_t kMaxControlFrameBytes = 16U * 1024U * 1024U;

[[nodiscard]] inline std::int64_t UnixMillisNow() noexcept {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch()).count();
}

[[nodiscard]] inline Json MakeOkReply(Json result) { return Json{{"ok", true}, {"result", std::move(result)}}; }

[[nodiscard]] inline Json MakeErrReply(const std::string& code, const std::string& message) {
    return Json{{"ok", false}, {"error", {{"code", code}, {"message", message}, {"retryable", false}}}};
}

struct PendingRpcCmd {
    std::uint64_t id = 0;
    std::string method;
    Json params;
    std::promise<Json> promise;
    enum Phase { Queued, WaitingClient, WaitingServerPoll, WaitingAutoTick } phase = Queued;
    std::string server_req_id;
    Json partial_data;
    std::uint64_t cb_handle = 0;
    std::chrono::steady_clock::time_point next_poll_tp{};
};

struct ServeLogLine {
    std::uint64_t seq = 0;
    std::int64_t timestamp_ms = 0;
    std::string level;
    std::string text;
};

#ifdef _WIN32

[[nodiscard]] inline std::string GenerateHexToken16() {
    std::uint8_t buf[16]{};
    if (::BCryptGenRandom(nullptr, buf, sizeof(buf), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) {
        const auto fallback = static_cast<std::uint64_t>(::GetTickCount64());
        std::memcpy(buf, &fallback, sizeof(fallback));
    }
    static constexpr char kHex[] = "0123456789abcdef";
    std::string out;
    out.reserve(32);
    for (std::uint8_t b : buf) {
        out.push_back(kHex[(b >> 4) & 0x0FU]);
        out.push_back(kHex[b & 0x0FU]);
    }
    return out;
}

[[nodiscard]] inline bool RecvExact(SOCKET s, void* dst, std::size_t len) noexcept {
    auto* ptr = static_cast<char*>(dst);
    std::size_t got = 0;
    while (got < len) {
        const int r = ::recv(s, ptr + got, static_cast<int>(std::min<std::size_t>(len - got, 65536U)), 0);
        if (r <= 0) return false;
        got += static_cast<std::size_t>(r);
    }
    return true;
}

[[nodiscard]] inline bool SendExact(SOCKET s, const void* src, std::size_t len) noexcept {
    const auto* ptr = static_cast<const char*>(src);
    std::size_t sent = 0;
    while (sent < len) {
        const int r = ::send(s, ptr + sent, static_cast<int>(std::min<std::size_t>(len - sent, 65536U)), 0);
        if (r <= 0) return false;
        sent += static_cast<std::size_t>(r);
    }
    return true;
}

[[nodiscard]] inline bool SendControlFrame(SOCKET s, const Json& payload) {
    const std::string body = payload.dump(-1, ' ', false, Json::error_handler_t::replace);
    const auto n = static_cast<std::uint32_t>(body.size());
    const std::uint8_t hdr[4]{
        static_cast<std::uint8_t>((n >> 24) & 0xFFU),
        static_cast<std::uint8_t>((n >> 16) & 0xFFU),
        static_cast<std::uint8_t>((n >> 8) & 0xFFU),
        static_cast<std::uint8_t>(n & 0xFFU),
    };
    return SendExact(s, hdr, 4) && SendExact(s, body.data(), body.size());
}

class McdevServeServer {
public:
    explicit McdevServeServer(const McdevServeOptions& opts)
        : agent_home_(opts.agent_home),
          world_id_(opts.world_id.empty() ? "mcdev_default" : opts.world_id),
          token_(GenerateHexToken16()),
          window_visible_(!opts.start_parked) {}

    ~McdevServeServer() { Shutdown(); }

    bool Start() {
        WSADATA wsa{};
        if (::WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return false;
        wsa_started_ = true;

        listen_sock_ = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (listen_sock_ == INVALID_SOCKET) return false;

        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = 0;
        if (::bind(listen_sock_, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) return false;
        if (::listen(listen_sock_, SOMAXCONN) != 0) return false;

        int len = sizeof(addr);
        if (::getsockname(listen_sock_, reinterpret_cast<sockaddr*>(&addr), &len) != 0) return false;
        port_ = ntohs(addr.sin_port);

        if (!agent_home_.empty()) {
            const Json info = {{"pid", static_cast<int>(::GetCurrentProcessId())}, {"port", static_cast<int>(port_)},
                               {"token", token_}, {"world_id", world_id_}, {"started_at", UnixMillisNow()}, {"kind", "apk-host"}};
            if (!AtomicWriteFile(agent_home_ / "apk_host.json", info.dump(2))) return false;
        }
        accept_thread_ = std::thread([this] { AcceptLoop(); });
        return true;
    }

    void AttachGraphics(thunk::IGraphicsBackend* gfx) {
        std::lock_guard lk(state_mu_);
        graphics_ = gfx;
        if (!graphics_) return;
        graphics_->SetWindowParked(!window_visible_);
        if (!window_visible_ && pending_resize_w_ > 0 && pending_resize_h_ > 0) {
            graphics_->ResizeParkedWindow(pending_resize_w_, pending_resize_h_);
        }
    }

    void Shutdown() {
        stop_requested_.store(true, std::memory_order_release);
        if (listen_sock_ != INVALID_SOCKET) { ::closesocket(listen_sock_); listen_sock_ = INVALID_SOCKET; }
        if (accept_thread_.joinable()) accept_thread_.join();
        CancelPendingCommands("APK translator session stopped");
        {
            std::unique_lock lk(clients_mu_);
            for (SOCKET s : active_clients_) {
                ::shutdown(s, SD_BOTH);
            }
            clients_cv_.wait(lk, [this] { return active_client_threads_ == 0; });
        }
        { std::lock_guard lk(state_mu_); graphics_ = nullptr; }
        if (!agent_home_.empty()) { std::error_code ec; std::filesystem::remove(agent_home_ / "apk_host.json", ec); }
        if (wsa_started_) { ::WSACleanup(); wsa_started_ = false; }
    }

    void CancelPendingCommands(const std::string& reason) {
        std::lock_guard lk(cmd_mu_);
        for (auto& cmd : cmd_queue_) {
            try { cmd->promise.set_value(MakeErrReply("game_not_running", reason)); } catch (...) {}
        }
        cmd_queue_.clear();
    }

    [[nodiscard]] bool IsStopRequested() const noexcept {
        return stop_requested_.load(std::memory_order_acquire);
    }

    void PushLog(std::string_view level, std::string_view text) {
        std::lock_guard lk(state_mu_);
        std::size_t pos = 0;
        while (pos <= text.size()) {
            const std::size_t nl = text.find('\n', pos);
            std::string_view line = (nl == std::string_view::npos) ? text.substr(pos) : text.substr(pos, nl - pos);
            if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
            if (!line.empty()) {
                log_ring_.push_back(ServeLogLine{++last_log_seq_, UnixMillisNow(), std::string(level), std::string(line)});
                while (log_ring_.size() > 4000U) log_ring_.pop_front();
            }
            if (nl == std::string_view::npos) break;
            pos = nl + 1U;
        }
    }

    void UpdateTelemetry(std::string_view phase, std::string_view boot_stage,
                         std::uint64_t ticks, std::string_view screen, std::uint64_t swaps,
                         std::string_view engine_ver, std::string_view game_semver) {
        std::lock_guard lk(state_mu_);
        if (!phase.empty()) phase_ = std::string(phase);
        if (!boot_stage.empty()) boot_stage_ = std::string(boot_stage);
        ticks_ = static_cast<std::uint32_t>(std::min<std::uint64_t>(ticks, 0xFFFFFFFFULL));
        screen_ = std::string(screen);
        swaps_ = static_cast<unsigned>(std::min<std::uint64_t>(swaps, 0xFFFFFFFFULL));
        if (!engine_ver.empty()) engine_ver_ = std::string(engine_ver);
        if (!game_semver.empty()) game_semver_ = std::string(game_semver);
        if (graphics_) window_visible_ = !graphics_->IsWindowParked();
    }

    void SetTextInputActive(bool active) noexcept {
        text_input_active_.store(active, std::memory_order_release);
    }
    void SetInputModeStatus(bool alt_touch_mode, bool pointer_captured) noexcept {
        alt_touch_mode_.store(alt_touch_mode, std::memory_order_release);
        pointer_captured_.store(pointer_captured, std::memory_order_release);
    }
    void SetWorldName(std::string name) { std::lock_guard lk(state_mu_); world_name_ = std::move(name); }
    void UpdateAudioTelemetry(std::uint64_t streams, std::uint64_t callbacks, std::uint64_t nonzero_cbs,
                              std::uint64_t frames, std::uint64_t wasapi_streams, float peak) {
        std::lock_guard lk(state_mu_);
        audio_streams_ = streams;
        audio_callbacks_ = callbacks;
        audio_nonzero_callbacks_ = nonzero_cbs;
        audio_frames_ = frames;
        audio_wasapi_streams_ = wasapi_streams;
        audio_peak_ = peak;
    }

    void MarkEnteredWorld() { std::lock_guard lk(state_mu_); phase_ = "in_world"; boot_stage_ = "in_world"; ++world_epoch_; }
    void MarkReloadingWorld() { std::lock_guard lk(state_mu_); phase_ = "loading"; boot_stage_ = "reloading_world"; }
    [[nodiscard]] int world_epoch() { std::lock_guard lk(state_mu_); return world_epoch_; }

    [[nodiscard]] std::shared_ptr<PendingRpcCmd> PopNextCommand() {
        std::lock_guard lk(cmd_mu_);
        if (cmd_queue_.empty()) return nullptr;
        auto out = std::move(cmd_queue_.front());
        cmd_queue_.pop_front();
        return out;
    }

    [[nodiscard]] const std::string& world_id() const noexcept { return world_id_; }
    [[nodiscard]] std::string world_name() {
        std::lock_guard lk(state_mu_);
        return world_name_.empty() ? world_id_ : world_name_;
    }

private:
    void AcceptLoop() {
        while (!stop_requested_.load(std::memory_order_acquire)) {
            SOCKET client = ::accept(listen_sock_, nullptr, nullptr);
            if (client == INVALID_SOCKET) break;
            {
                std::lock_guard lk(clients_mu_);
                if (stop_requested_.load(std::memory_order_acquire)) {
                    ::closesocket(client);
                    break;
                }
                active_clients_.insert(client);
                ++active_client_threads_;
            }
            std::thread([this, client] { HandleClient(client); }).detach();
        }
    }

    void HandleClient(SOCKET client) {
        BOOL no_delay = TRUE;
        ::setsockopt(client, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&no_delay), sizeof(no_delay));
        for (; !stop_requested_.load(std::memory_order_acquire);) {
            std::uint8_t hdr[4]{};
            if (!RecvExact(client, hdr, 4)) break;
            const std::uint32_t len = (std::uint32_t(hdr[0]) << 24) | (std::uint32_t(hdr[1]) << 16) |
                                      (std::uint32_t(hdr[2]) << 8) | std::uint32_t(hdr[3]);
            if (len == 0 || len > kMaxControlFrameBytes) break;
            std::string body(len, '\0');
            if (!RecvExact(client, body.data(), len)) break;

            const auto req = Json::parse(body, nullptr, false);
            if (!req.is_object() || !req.value("method", Json()).is_string()) {
                (void)SendControlFrame(client, MakeErrReply("protocol_error", "Malformed control request"));
                break;
            }
            if (req.value("token", "") != token_) {
                (void)SendControlFrame(client, MakeErrReply("daemon_unavailable", "Control token rejected"));
                break;
            }
            const bool keep_alive = req.value("keep_alive", false);
            const std::string method = req["method"].get<std::string>();
            const Json params = req.value("params", Json::object());
            if (!SendControlFrame(client, DispatchRequest(method, params))) break;
            if (!keep_alive) break;
        }
        ::shutdown(client, SD_BOTH);
        ::closesocket(client);
        {
            std::lock_guard lk(clients_mu_);
            active_clients_.erase(client);
            if (active_client_threads_ > 0) --active_client_threads_;
        }
        clients_cv_.notify_all();
    }

    Json DispatchRequest(const std::string& method, const Json& params) {
        if (method == "host.status") {
            std::lock_guard lk(state_mu_);
            return MakeOkReply(Json{
                {"pid", static_cast<int>(::GetCurrentProcessId())},
                {"phase", phase_},
                {"boot_stage", boot_stage_},
                {"world_id", world_id_},
                {"world_name", world_name_.empty() ? world_id_ : world_name_},
                {"world_epoch", world_epoch_},
                {"ticks", ticks_},
                {"screen", screen_},
                {"swaps", swaps_},
                {"window_visible", window_visible_},
                {"text_input", text_input_active_.load(std::memory_order_acquire)},
                {"alt_touch_mode", alt_touch_mode_.load(std::memory_order_acquire)},
                {"pointer_captured", pointer_captured_.load(std::memory_order_acquire)},
                {"engine_version", engine_ver_},
                {"game_semver", game_semver_},
                {"audio_streams", audio_streams_},
                {"audio_callbacks", audio_callbacks_},
                {"audio_nonzero_callbacks", audio_nonzero_callbacks_},
                {"audio_frames", audio_frames_},
                {"audio_wasapi_streams", audio_wasapi_streams_},
                {"audio_peak", audio_peak_},
            });
        }
        if (method == "host.logs") {
            std::lock_guard lk(state_mu_);
            std::uint64_t after = 0;
            if (params.contains("after") && params["after"].is_number_integer() && params["after"].get<std::int64_t>() > 0) {
                after = params["after"].get<std::uint64_t>();
            }
            const auto limit = static_cast<std::size_t>(std::clamp<std::int64_t>(params.value("limit", 500), 1, 2000));
            if (params.contains("tail") && params["tail"].is_number_integer()) {
                const auto tail = static_cast<std::uint64_t>(std::max<std::int64_t>(0, params["tail"].get<std::int64_t>()));
                after = last_log_seq_ > tail ? last_log_seq_ - tail : 0;
            }
            Json lines = Json::array();
            std::uint64_t next = last_log_seq_;
            for (const auto& item : log_ring_) {
                if (item.seq <= after) continue;
                lines.push_back({{"seq", item.seq}, {"t", item.timestamp_ms}, {"level", item.level}, {"session", 1}, {"text", item.text}});
                next = item.seq;
                if (lines.size() >= limit) break;
            }
            return MakeOkReply(Json{
                {"lines", std::move(lines)},
                {"next", next},
                {"last_seq", last_log_seq_},
                {"running", phase_ == "loading" || phase_ == "in_world"},
                {"connected", phase_ == "in_world"},
            });
        }
        if (method == "host.window") {
            const bool visible = params.value("visible", true);
            std::lock_guard lk(state_mu_);
            window_visible_ = visible;
            if (graphics_) graphics_->SetWindowParked(!visible);
            return MakeOkReply(Json{{"window_visible", visible}});
        }
        if (method == "host.resize") {
            const auto w = static_cast<std::uint32_t>(std::clamp<int>(params.value("width", 1280), 320, 3840));
            const auto h = static_cast<std::uint32_t>(std::clamp<int>(params.value("height", 720), 240, 2160));
            std::lock_guard lk(state_mu_);
            pending_resize_w_ = w; pending_resize_h_ = h;
            if (graphics_ && graphics_->IsWindowParked()) {
                graphics_->ResizeParkedWindow(w, h);
                DesktopInputEvent rsz{}; rsz.kind = DesktopInputKind::WindowResize; rsz.width = w; rsz.height = h;
                graphics_->InjectInputEvent(rsz);
            }
            return MakeOkReply(Json{{"width", w}, {"height", h}});
        }
        if (method == "host.stop") {
            stop_requested_.store(true, std::memory_order_release);
            return MakeOkReply(Json{{"stopping", true}});
        }
        if (method == "host.input") {
            thunk::IGraphicsBackend* gfx = nullptr;
            { std::lock_guard lk(state_mu_); gfx = graphics_; }
            if (!gfx) return MakeErrReply("game_not_running", "NEMC-Dev-Runner graphics window is still initializing");
            return DispatchMcdevInputJson(*gfx, params, input_state_,
                                          text_input_active_.load(std::memory_order_acquire));
        }
        if (method == "host.capture") {
            thunk::IGraphicsBackend* gfx = nullptr;
            { std::lock_guard lk(state_mu_); gfx = graphics_; }
            if (!gfx) return MakeErrReply("game_not_running", "Graphics backend is still initializing");
            const int max_h = std::clamp<int>(params.value("max_height", 1080), 180, 2160);
            const std::uint64_t after_seq = params.value("after_seq", std::uint64_t(0));
            const auto timeout_ms = static_cast<std::uint32_t>(std::clamp<int>(params.value("timeout_ms", 650), 20, 3000));
            std::uint64_t seq = 0;
            std::uint32_t rw = 0, rh = 0;
            std::vector<std::uint8_t> rgba;
            bool captured = false;
            std::uint32_t waited = 0;
            while (!stop_requested_.load(std::memory_order_acquire)) {
                const std::uint32_t slice = std::min<std::uint32_t>(150U, timeout_ms - waited);
                if (gfx->WaitAndReadFramebufferRgba(after_seq, std::max<std::uint32_t>(20U, slice), seq, rw, rh, rgba)) {
                    captured = true;
                    break;
                }
                waited += std::max<std::uint32_t>(20U, slice);
                if (waited >= timeout_ms) break;
                { std::lock_guard lk(state_mu_); gfx = graphics_; }
                if (!gfx) break;
            }
            if (!captured) {
                return MakeErrReply("game_not_running", "No OpenGL ES frame rendered yet in NEMC-Dev-Runner");
            }
            std::string b64;
            int out_w = 0, out_h = 0;
            if (!EncodeTopDownRgbaToJpegBase64(rw, rh, rgba, max_h, b64, out_w, out_h)) {
                return MakeErrReply("internal_error", "Failed to encode NEMC-Dev-Runner frame to JPEG");
            }
            return MakeOkReply(Json{
                {"seq", seq}, {"width", out_w}, {"height", out_h},
                {"full_width", rw}, {"full_height", rh},
                {"text_input", text_input_active_.load(std::memory_order_acquire)},
                {"jpeg_base64", std::move(b64)},
            });
        }
        if (method == "host.exec" || method == "host.reload" || method == "host.automation") {
            {
                std::lock_guard lk(state_mu_);
                if (phase_ != "in_world") {
                    return MakeErrReply("game_world_not_ready", "Game world is still loading in NEMC-Dev-Runner");
                }
            }
            const auto timeout_ms = std::clamp<std::int64_t>(params.value("timeout_ms", 30000), 1000, 120000);
            auto cmd = std::make_shared<PendingRpcCmd>();
            cmd->method = method;
            cmd->params = params;
            auto fut = cmd->promise.get_future();
            {
                std::lock_guard lk(cmd_mu_);
                cmd->id = ++next_cmd_id_;
                cmd_queue_.push_back(cmd);
            }
            if (fut.wait_for(std::chrono::milliseconds(timeout_ms)) != std::future_status::ready) {
                return MakeErrReply("timeout", "Timed out waiting for NEMC-Dev-Runner guest tick response");
            }
            return fut.get();
        }
        return MakeErrReply("invalid_argument", "Unknown apk-host control method: " + method);
    }

    std::filesystem::path agent_home_;
    std::string world_id_;
    std::string token_;
    bool wsa_started_ = false;
    SOCKET listen_sock_ = INVALID_SOCKET;
    std::uint16_t port_ = 0;
    std::thread accept_thread_;
    std::atomic<bool> stop_requested_{false};
    std::atomic<bool> text_input_active_{false};
    std::atomic<bool> alt_touch_mode_{false};
    std::atomic<bool> pointer_captured_{false};

    std::mutex state_mu_;
    thunk::IGraphicsBackend* graphics_ = nullptr;
    std::string phase_ = "loading";
    std::string boot_stage_ = "mounting_apk";
    std::string world_name_;
    int world_epoch_ = 0;
    std::uint32_t ticks_ = 0;
    std::string screen_;
    unsigned swaps_ = 0;
    bool window_visible_ = true;
    std::uint32_t pending_resize_w_ = 0;
    std::uint32_t pending_resize_h_ = 0;
    std::string engine_ver_;
    std::string game_semver_;
    std::uint64_t audio_streams_ = 0;
    std::uint64_t audio_callbacks_ = 0;
    std::uint64_t audio_nonzero_callbacks_ = 0;
    std::uint64_t audio_frames_ = 0;
    std::uint64_t audio_wasapi_streams_ = 0;
    float audio_peak_ = 0.0f;
    std::deque<ServeLogLine> log_ring_;
    std::uint64_t last_log_seq_ = 0;
    RemoteInputState input_state_{};

    std::mutex cmd_mu_;
    std::uint64_t next_cmd_id_ = 0;
    std::deque<std::shared_ptr<PendingRpcCmd>> cmd_queue_;

    std::mutex clients_mu_;
    std::condition_variable clients_cv_;
    std::unordered_set<SOCKET> active_clients_;
    std::size_t active_client_threads_ = 0;
};

#endif // _WIN32

} // namespace nemc::runtime::serve
