// nlk daemon 的集成测试：真实的 daemon（DeviceHub + 控制通道）+ 用 PcLink 扮演的已配对手机。
// 手机侧的 agent 方法由测试提供（game.launch 之后按时间推送 agent.state），覆盖 device.wait / device.call /
// logs.wait / 超时带回当前状态 / 游戏中途退出时立即失败 / daemon.stop。

#include "netherlink/agent/pc_link.hpp"
#include "netherlink/host/control.hpp"
#include "netherlink/host/daemon.hpp"
#include "netherlink/link/endpoint.hpp"
#include "netherlink/link/transport_registry.hpp"
#include "daemon_harness.hpp"
#include "test_support.hpp"

#include <asio.hpp>

#include <atomic>
#include <filesystem>
#include <fstream>
#include <thread>

namespace {

using nl::test::DaemonFixture;
using nl::test::IoThread;
using json = nlohmann::json;
using namespace std::chrono_literals;
namespace fs = std::filesystem;
using nl::ErrorCode;

// 一台"手机"：已配对（令牌写在 trusted.json），收到 game.launch 后按脚本推送状态。
class FakePhone {
public:
    FakePhone(
        const nl::link::Endpoint& pc, std::string script, std::string token = "phone-token",
        std::string deviceId = "phone0000000000001", std::string deviceName = "Test Phone",
        const std::chrono::milliseconds statusDelay = 0ms
    )
        : script_(std::move(script)) {
        registry_ = std::make_unique<nl::link::TransportRegistry>(nl::link::makeDefaultTransportRegistry(io_.io()));
        auto methods = std::make_shared<nl::link::RpcMethodTable>();
        (*methods)["agent.status"] = [this, statusDelay](const json&, const nl::link::RpcReply& reply) {
            if (statusDelay.count() > 0) {
                after(statusDelay, [this, reply] { reply(json{{"state", state_}}); });
                return;
            }
            reply(json{{"state", state_}});
        };
        (*methods)["game.launch"] = [this](const json& params, const nl::link::RpcReply& reply) {
            reply(json{{"ok", true}, {"session", "s-1"}, {"world_id", params.value("world", "test")}});
            publish({{"phase", "launching"}, {"session", "s-1"}, {"world_epoch", 0}});
            after(100ms, [this] { publish({{"phase", "loading"}, {"session", "s-1"}, {"world_epoch", 0}}); });
            if (script_ == "enters_world") {
                after(250ms, [this] { publish({{"phase", "in_world"}, {"session", "s-1"}, {"world_epoch", 1}}); });
            } else if (script_ == "crashes") {
                after(250ms, [this] {
                    publish({{"phase", "exited"}, {"session", "s-1"}, {"exit", {{"reason", "died"}, {"message", "signal 9"}}}});
                });
            }
        };
        (*methods)["logs"] = [](const json& params, const nl::link::RpcReply& reply) {
            const auto after = params.value("after", 0);
            json lines = json::array();
            for (int seq = after + 1; seq <= 5; ++seq) {
                lines.push_back({{"seq", seq}, {"text", seq == 4 ? "[NL_TEST] {\"ok\":true}" : "line " + std::to_string(seq)}});
            }
            reply(json{{"lines", lines}, {"next", 5}, {"last_seq", 5}});
        };
        nl::agent::PcLinkOptions options;
        options.endpoints  = {pc};
        options.token      = std::move(token);
        options.deviceId   = std::move(deviceId);
        options.deviceName = std::move(deviceName);
        options.minBackoff = 100ms;
        options.acceptChannel = [this](std::weak_ptr<nl::link::MuxSession> mux, const std::uint32_t channel, const json& meta)
            -> std::optional<nl::link::ChannelHandlers> {
            if (meta.value("kind", "") != "screen.stream") {
                return std::nullopt;
            }
            asio::post(io_.io(), [mux, channel] {
                if (auto locked = mux.lock()) {
                    const std::string hello("NLSM\x00\x00\x00\x10{\"codec\":\"h265\"}", 24);
                    (void)locked->send(channel, std::span<const std::uint8_t>(reinterpret_cast<const std::uint8_t*>(hello.data()), hello.size()));
                }
            });
            nl::link::ChannelHandlers h;
            h.onData = [mux, channel](nl::Bytes payload) {
                const json cmd = json::parse(payload.begin(), payload.end(), nullptr, false);
                if (cmd.is_object() && cmd.value("op", "") == "keyframe") {
                    if (auto locked = mux.lock()) {
                        locked->closeChannel(channel, {{"ok", true}, {"ack", "keyframe"}});
                    }
                }
            };
            return h;
        };
        link_ = nl::agent::PcLink::create(io_.io(), *registry_, options, methods);
        io_.call([this] {
            link_->start();
            return 0;
        });
    }

    ~FakePhone() {
        io_.call([this] {
            link_->stop();
            return 0;
        });
        io_.stop();
    }

    std::optional<std::string> takeIssuedToken() {
        return io_.call([this] { return link_->takeIssuedToken(); });
    }

    json status() {
        return io_.call([this] { return link_->status(); });
    }

private:
    void publish(json game) {
        state_ = {{"game", std::move(game)}};
        (void)link_->notify("agent.state", state_);
    }

    void after(std::chrono::milliseconds delay, std::function<void()> action) {
        auto timer = std::make_shared<asio::steady_timer>(io_.io(), delay);
        timer->async_wait([timer, action = std::move(action)](const asio::error_code& error) {
            if (!error) {
                action();
            }
        });
    }

    IoThread                                      io_;
    std::unique_ptr<nl::link::TransportRegistry> registry_;
    std::shared_ptr<nl::agent::PcLink>            link_;
    std::string                                   script_;
    json                                          state_ = {{"game", {{"phase", "none"}}}};
};

void controlTokenIsRequired() {
    DaemonFixture fixture;
    CHECK(fixture.started);
    const auto bad = nl::host::controlCall(fixture.info.port, "wrong", "daemon.status", json::object(), 5s);
    CHECK(!bad.ok);
    CHECK(bad.failure.error.code == ErrorCode::daemon_unavailable);
    const auto unknown = fixture.call("no.such.method", json::object());
    CHECK(!unknown.ok && unknown.failure.error.code == ErrorCode::invalid_argument);
    CHECK(nl::host::readDaemonInfo(fixture.home).has_value());
}

void launchWaitsForTheWorld() {
    DaemonFixture fixture;
    FakePhone     phone(fixture.endpoint, "enters_world");

    const auto online = fixture.call("device.wait", {{"state", "device"}, {"timeout_ms", 5000}});
    CHECK(online.ok);
    CHECK(online.ok && online.result["device"].value("name", "") == "Test Phone");

    const auto launched = fixture.call("device.call", {{"method", "game.launch"}, {"params", {{"world", "w1"}}}, {"timeout_ms", 5000}});
    CHECK(launched.ok && launched.result.value("session", "") == "s-1");

    const auto world = fixture.call("device.wait", {{"state", "world"}, {"session", "s-1"}, {"timeout_ms", 5000}});
    CHECK(world.ok);
    CHECK(world.ok && world.result["state"]["game"].value("world_epoch", 0) == 1);

    // 已经在 epoch 1：要求 epoch > 1 时等到超时，失败里带着当前状态
    const auto reload = fixture.call("device.wait", {{"state", "world"}, {"after_epoch", 1}, {"timeout_ms", 300}});
    CHECK(!reload.ok && reload.failure.error.code == ErrorCode::timeout);
    CHECK(reload.failure.data.is_object() && reload.failure.data["state"]["game"].value("phase", "") == "in_world");

    const auto devices = fixture.call("devices", json::object());
    CHECK(devices.ok && devices.result["devices"].size() == 1);
    CHECK(devices.ok && devices.result["devices"][0]["game"].value("phase", "") == "in_world");
}

void crashFailsTheWaitImmediately() {
    DaemonFixture fixture;
    FakePhone     phone(fixture.endpoint, "crashes");
    CHECK(fixture.call("device.wait", {{"state", "device"}, {"timeout_ms", 5000}}).ok);
    CHECK(fixture.call("device.call", {{"method", "game.launch"}, {"params", json::object()}}).ok);
    const auto started = std::chrono::steady_clock::now();
    const auto world   = fixture.call("device.wait", {{"state", "world"}, {"session", "s-1"}, {"timeout_ms", 10000}});
    CHECK(!world.ok && world.failure.error.code == ErrorCode::game_not_running);
    CHECK(world.failure.error.message.find("died") != std::string::npos);
    CHECK(std::chrono::steady_clock::now() - started < 5s); // 不是等到超时才失败
}

void logsWaitFindsTheLine() {
    DaemonFixture fixture;
    FakePhone     phone(fixture.endpoint, "enters_world");
    CHECK(fixture.call("device.wait", {{"state", "device"}, {"timeout_ms", 5000}}).ok);
    const auto matched = fixture.call("logs.wait", {{"after", 0}, {"regex", R"(\[NL_TEST\])"}, {"timeout_ms", 3000}});
    CHECK(matched.ok && matched.result.value("matched", false));
    CHECK(matched.ok && matched.result["line"].value("seq", 0) == 4);

    const auto missing = fixture.call("logs.wait", {{"after", 0}, {"regex", "never"}, {"timeout_ms", 500}});
    CHECK(!missing.ok && missing.failure.error.code == ErrorCode::timeout);
    CHECK(missing.failure.data.value("next", 0) == 5);

    const auto bad = fixture.call("logs.wait", {{"regex", "("}});
    CHECK(!bad.ok && bad.failure.error.code == ErrorCode::invalid_argument);
}

void offlineAndUnpaired() {
    DaemonFixture fixture;
    // 已配对但不在线：链路不可用，给出接着等的命令
    const auto offline = fixture.call("device.call", {{"method", "agent.status"}});
    CHECK(!offline.ok && offline.failure.error.code == ErrorCode::device_offline);
    CHECK(offline.failure.then.find("nlk wait device") == 0);

    fs::remove(fixture.home / "trusted.json");
}

void unpairedNeedsTheUser() {
    const auto home = fs::temp_directory_path() / "nlk-daemon-test-unpaired";
    std::error_code ignored;
    fs::remove_all(home, ignored);
    nl::host::DaemonOptions options;
    options.home    = home;
    options.listen  = nl::test::loopbackAnyPort();
    options.version = "test";
    auto daemon = nl::host::Daemon::create(options);
    CHECK(daemon->start().ok());
    std::thread thread([&] { daemon->run(); });
    const auto info     = daemon->info();
    const auto response = nl::host::controlCall(info.port, info.token, "device.call", {{"method", "agent.status"}}, 5s);
    CHECK(!response.ok && response.failure.error.code == ErrorCode::needs_user_action);
    CHECK(response.failure.then == "nlk pair");
    CHECK(!response.failure.userSteps.empty());

    // 没有配对过的手机时，等设备上线立即要求用户介入，而不是空等到超时
    const auto waited = nl::host::controlCall(info.port, info.token, "device.wait", {{"state", "device"}, {"timeout_ms", 5000}}, 5s);
    CHECK(!waited.ok && waited.failure.error.code == ErrorCode::needs_user_action);

    const auto pairing = nl::host::controlCall(info.port, info.token, "pair.open", json::object(), 5s);
    CHECK(pairing.ok && pairing.result.value("code", "").size() == 6);
    // 配对窗口开着时就等手机来配对；关闭窗口后 wait 立即返回，不空等到超时
    const auto pending = nl::host::controlCall(info.port, info.token, "device.wait", {{"state", "device"}, {"timeout_ms", 300}}, 5s);
    CHECK(!pending.ok && pending.failure.error.code == ErrorCode::timeout);

    std::thread canceller([&] {
        std::this_thread::sleep_for(120ms);
        (void)nl::host::controlCall(info.port, info.token, "pair.cancel", json::object(), 5s);
    });
    const auto started = std::chrono::steady_clock::now();
    const auto cancelledWait =
        nl::host::controlCall(info.port, info.token, "device.wait", {{"state", "device"}, {"timeout_ms", 5000}}, 6s);
    canceller.join();
    CHECK(!cancelledWait.ok && cancelledWait.failure.error.code == ErrorCode::needs_user_action);
    CHECK(std::chrono::steady_clock::now() - started < 3s);

    const auto stop = nl::host::controlCall(info.port, info.token, "daemon.stop", json::object(), 5s);
    CHECK(stop.ok);
    thread.join(); // daemon.stop 让 run 返回
    CHECK(!nl::host::readDaemonInfo(home).has_value());
    fs::remove_all(home, ignored);
}

void pairWaitTracksEachPairingSession() {
    DaemonFixture fixture;
    // 已经有一台手机在线时，pair.wait 仍要等新打开的这次配对完成，而不是直接返回旧手机
    FakePhone first(fixture.endpoint, "idle");
    CHECK(fixture.call("device.wait", {{"state", "device"}, {"timeout_ms", 5000}}).ok);

    const auto opened = fixture.call("pair.open", json::object());
    CHECK(opened.ok && opened.result.value("pairing_id", std::uint64_t{0}) > 0);
    const auto code      = opened.result.value("code", "");
    const auto pairingId = opened.result.value("pairing_id", std::uint64_t{0});

    const auto timedOut = fixture.call("pair.wait", {{"pairing_id", pairingId}, {"timeout_ms", 150}}, 3s);
    CHECK(!timedOut.ok && timedOut.failure.error.code == ErrorCode::timeout);

    std::unique_ptr<FakePhone> second;
    std::thread joiner([&] {
        std::this_thread::sleep_for(120ms);
        second = std::make_unique<FakePhone>(fixture.endpoint, "idle", code, "phone0000000000002", "Second Phone", 80ms);
    });
    const auto paired = fixture.call("pair.wait", {{"pairing_id", pairingId}, {"timeout_ms", 5000}}, 6s);
    joiner.join();
    CHECK(paired.ok && paired.result.value("paired", false));
    CHECK(paired.ok && paired.result["device"].value("id", "") == "phone0000000000002");
    // pair.wait 返回时手机必须已经收到长期 token（由 agent.status 往返确认）
    const auto issued = second->takeIssuedToken();
    CHECK(issued.has_value() && !issued->empty());

    // 取消窗口时，pair.wait 立即以 needs_user_action 结束
    const auto secondOpen = fixture.call("pair.open", json::object());
    CHECK(secondOpen.ok);
    const auto secondId = secondOpen.result.value("pairing_id", std::uint64_t{0});
    // 重开新配对后，历史会话 pairingId 的结果仍可通过 pair.wait 重放，不丢失快速完成
    const auto replayed = fixture.call("pair.wait", {{"pairing_id", pairingId}, {"timeout_ms", 500}}, 3s);
    CHECK(replayed.ok && replayed.result.value("paired", false));
    CHECK(replayed.ok && replayed.result["device"].value("id", "") == "phone0000000000002");

    std::thread cancelSecond([&] {
        std::this_thread::sleep_for(100ms);
        (void)fixture.call("pair.cancel", json::object());
    });
    const auto cancelled = fixture.call("pair.wait", {{"pairing_id", secondId}, {"timeout_ms", 5000}}, 6s);
    cancelSecond.join();
    CHECK(!cancelled.ok && cancelled.failure.error.code == ErrorCode::needs_user_action);

    // 连续输错 5 次 6 位配对码：pair.wait 以 too_many_attempts 结束
    const auto thirdOpen = fixture.call("pair.open", json::object());
    CHECK(thirdOpen.ok);
    const auto thirdId  = thirdOpen.result.value("pairing_id", std::uint64_t{0});
    const auto wrongCode = thirdOpen.result.value("code", "") == "000000" ? std::string("999999") : std::string("000000");
    std::thread wrongAttempts([&] {
        std::this_thread::sleep_for(80ms);
        for (int attempt = 0; attempt < 5; ++attempt) {
            FakePhone wrong(fixture.endpoint, "idle", wrongCode, "badphone000000000" + std::to_string(attempt), "Wrong");
            const auto deadline = std::chrono::steady_clock::now() + 2s;
            while (std::chrono::steady_clock::now() < deadline && wrong.status().value("state", "") != "rejected") {
                std::this_thread::sleep_for(15ms);
            }
        }
    });
    const auto locked = fixture.call("pair.wait", {{"pairing_id", thirdId}, {"timeout_ms", 5000}}, 6s);
    wrongAttempts.join();
    CHECK(!locked.ok && locked.failure.error.code == ErrorCode::needs_user_action);
    CHECK(locked.failure.error.message.find("Too many wrong pairing codes") != std::string::npos);
}

void reopenPairingPreservesDeviceWaitAndRequireUsbSkipsWindow() {
    const auto home = fs::temp_directory_path() / "nlk-daemon-test-reopen";
    std::error_code ignored;
    fs::remove_all(home, ignored);
    std::atomic<int> openedCount{0};
    nl::host::DaemonOptions options;
    options.home            = home;
    options.listen          = nl::test::loopbackAnyPort();
    options.version         = "test";
    options.onPairingOpened = [&openedCount](const json&) { ++openedCount; };
    auto daemon = nl::host::Daemon::create(options);
    CHECK(daemon->start().ok());
    std::thread thread([&] { daemon->run(); });
    const auto  info   = daemon->info();
    const auto  status = nl::host::controlCall(info.port, info.token, "daemon.status", json::object(), 5s);
    const auto  ep     = nl::link::parseEndpoint(status.result.value("listen", "")).value();

    // require_usb 且缺少 adb：绝不打开配对窗口，也不返回有效 code/uri
    const auto missingAdb = nl::host::controlCall(
        info.port, info.token, "pair.open",
        {{"usb", true}, {"require_usb", true}, {"adb", "no_such_adb_for_tests"}}, 5s
    );
    CHECK(missingAdb.ok);
    CHECK(missingAdb.result["usb"].value("adb_missing", false));
    CHECK(!missingAdb.result.contains("code"));
    CHECK(!missingAdb.result.contains("uri"));
    CHECK(openedCount.load() == 0);
    const auto afterMissing = nl::host::controlCall(info.port, info.token, "daemon.status", json::object(), 5s);
    CHECK(!afterMissing.result["hub"]["pairing"].value("open", true));

    // device.wait 等待首次配对期间再次调用 pair.open：旧 pair.wait 应被取消，但 device.wait 不应被过渡态误杀
    const auto first = nl::host::controlCall(info.port, info.token, "pair.open", json::object(), 5s);
    CHECK(first.ok && openedCount.load() == 1);
    const auto firstId = first.result.value("pairing_id", std::uint64_t{0});

    nl::host::ControlResponse oldPairWait;
    std::thread               oldWaiter([&] {
        oldPairWait = nl::host::controlCall(info.port, info.token, "pair.wait", {{"pairing_id", firstId}, {"timeout_ms", 5000}}, 6s);
    });
    std::unique_ptr<FakePhone> phone;
    std::thread                reopener([&] {
        std::this_thread::sleep_for(120ms);
        const auto second = nl::host::controlCall(info.port, info.token, "pair.open", json::object(), 5s);
        CHECK(second.ok && openedCount.load() == 2);
        std::this_thread::sleep_for(80ms);
        phone = std::make_unique<FakePhone>(ep, "idle", second.result.value("code", ""), "phone0000000000009", "Reopen Phone");
    });
    const auto waited = nl::host::controlCall(info.port, info.token, "device.wait", {{"state", "device"}, {"timeout_ms", 5000}}, 6s);
    reopener.join();
    oldWaiter.join();
    CHECK(waited.ok);
    CHECK(waited.ok && waited.result["device"].value("id", "") == "phone0000000000009");
    CHECK(!oldPairWait.ok && oldPairWait.failure.error.code == ErrorCode::needs_user_action);
    phone.reset();

    CHECK(nl::host::controlCall(info.port, info.token, "daemon.stop", json::object(), 5s).ok);
    thread.join();
    fs::remove_all(home, ignored);
}

void keepAliveControlAndDeviceStreamBridge() {
    DaemonFixture fixture("nlk-daemon-test-stream");
    FakePhone     phone(fixture.endpoint, "idle");
    CHECK(fixture.call("device.wait", {{"state", "device"}, {"timeout_ms", 5000}}, 6s).ok);

    const auto info = fixture.daemon->info();
    asio::io_context io;
    asio::ip::tcp::socket ctlSock(io);
    ctlSock.connect(asio::ip::tcp::endpoint(asio::ip::address_v4::loopback(), info.port));

    auto writeFrame = [](asio::ip::tcp::socket& sock, const std::string& text) {
        const std::array<std::uint8_t, 4> hdr{
            static_cast<std::uint8_t>(text.size() >> 24),
            static_cast<std::uint8_t>(text.size() >> 16),
            static_cast<std::uint8_t>(text.size() >> 8),
            static_cast<std::uint8_t>(text.size()),
        };
        asio::write(sock, asio::buffer(hdr));
        asio::write(sock, asio::buffer(text));
    };
    auto readFrame = [](asio::ip::tcp::socket& sock) {
        std::array<std::uint8_t, 4> hdr{};
        asio::read(sock, asio::buffer(hdr));
        const std::uint32_t len = (std::uint32_t{hdr[0]} << 24) | (std::uint32_t{hdr[1]} << 16)
                                | (std::uint32_t{hdr[2]} << 8) | std::uint32_t{hdr[3]};
        std::string body(len, '\0');
        asio::read(sock, asio::buffer(body));
        return json::parse(body);
    };

    // 1. 同一条控制 TCP 连接连续两次 keep_alive 请求
    writeFrame(ctlSock, json{{"token", info.token}, {"method", "devices"}, {"params", json::object()}, {"keep_alive", true}}.dump());
    const auto r1 = readFrame(ctlSock);
    CHECK(r1.value("ok", false));

    writeFrame(ctlSock, json{{"token", info.token}, {"method", "daemon.status"}, {"params", json::object()}, {"keep_alive", false}}.dump());
    const auto r2 = readFrame(ctlSock);
    CHECK(r2.value("ok", false));
    ctlSock.close();

    // 2. device.stream 双向流桥接
    asio::ip::tcp::socket streamSock(io);
    streamSock.connect(asio::ip::tcp::endpoint(asio::ip::address_v4::loopback(), info.port));
    writeFrame(
        streamSock,
        json{
            {"token", info.token},
            {"method", "device.stream"},
            {"params", {{"codecs", json::array({"h265", "h264", "mjpeg"})}, {"fps", 30}, {"max_edge", 960}}},
        }.dump()
    );
    const auto ack = readFrame(streamSock);
    CHECK(ack.value("ok", false) && ack["result"].value("streaming", false));

    std::array<char, 24> nlsmBuf{};
    asio::read(streamSock, asio::buffer(nlsmBuf));
    CHECK(std::string_view(nlsmBuf.data(), 4) == "NLSM");
    CHECK(std::string_view(nlsmBuf.data() + 8, 16) == "{\"codec\":\"h265\"}");

    writeFrame(streamSock, json{{"op", "keyframe"}}.dump());
    std::array<std::uint8_t, 8> nlseHdr{};
    asio::read(streamSock, asio::buffer(nlseHdr));
    CHECK(nlseHdr[0] == 'N' && nlseHdr[1] == 'L' && nlseHdr[2] == 'S' && nlseHdr[3] == 'E');
    const std::uint32_t endLen = (std::uint32_t{nlseHdr[4]} << 24) | (std::uint32_t{nlseHdr[5]} << 16)
                               | (std::uint32_t{nlseHdr[6]} << 8) | std::uint32_t{nlseHdr[7]};
    std::string endJsonText(endLen, '\0');
    asio::read(streamSock, asio::buffer(endJsonText));
    const auto endInfo = json::parse(endJsonText);
    CHECK(endInfo.value("ok", false) && endInfo.value("ack", "") == "keyframe");
    streamSock.close();
}

void managedBuiltinEmulatorDeduplicatesOnLoadAndRePair() {
    std::error_code ignored;
    const auto      home = fs::temp_directory_path() / "nlk-daemon-test-emu-dedup";
    fs::remove_all(home, ignored);
    fs::create_directories(home, ignored);
    {
        // 故意构造对抗用例：
        // - 新配对记录 ID（emu_a_new_111）字典序小于旧记录（emu_z_old_999）；
        // - 夹带同 ID 重复项、空 device_id 但时间戳更大的损坏项、paired_at=null 类型异常项；
        // - 夹带 platform="windows_pc" 但名称含 sdk_gphone 的远程 PC（绝不可被误当模拟器吞并）。
        std::ofstream out(home / "trusted.json", std::ios::binary | std::ios::trunc);
        out << json::array({
            {{"token", "phone-tok-1"}, {"device_id", "phone_real_1"}, {"name", "Xiaomi 25091RP04C"}, {"paired_at", 1700000100}},
            {{"token", "emu-tok-old"}, {"device_id", "emu_z_old_999"}, {"name", "Google sdk_gphone64_x86_64"}, {"paired_at", nullptr}},
            {{"token", "apk-tok-1"}, {"device_id", "apk-translator1"}, {"name", "APK Translator"}, {"platform", "win64_apk"}, {"paired_at", 1700000300}},
            {{"token", "rpc-tok-1"}, {"device_id", "remote_pc_1"}, {"name", "PC sdk_gphone_host"}, {"platform", "windows_pc"}, {"paired_at", 1700000320}},
            {{"token", "emu-tok-dup-stale"}, {"device_id", "emu_a_new_111"}, {"name", "Google sdk_gphone64_x86_64"}, {"paired_at", 1700000350}},
            {{"token", "emu-tok-new"}, {"device_id", "emu_a_new_111"}, {"name", "Google sdk_gphone64_x86_64"}, {"paired_at", 1700000400}},
            {{"token", "emu-tok-corrupt-empty-id"}, {"device_id", ""}, {"name", "Google sdk_gphone64_x86_64"}, {"paired_at", 1900000000}},
            {{"token", "non-emu-corrupt-null-id"}, {"device_id", nullptr}, {"name", nullptr}, {"paired_at", 1700000450}},
            {{"token", "phone-tok-2"}, {"device_id", "phone_real_2"}, {"name", "Pixel 8 Pro"}, {"paired_at", 1700000500}},
        }).dump(2);
    }

    nl::host::DaemonOptions options;
    options.home    = home;
    options.listen  = nl::test::loopbackAnyPort();
    options.version = "test";
    auto daemon = nl::host::Daemon::create(options);
    CHECK(daemon->start().ok());
    std::thread thread([&] { daemon->run(); });

    const auto info   = daemon->info();
    const auto status = nl::host::controlCall(info.port, info.token, "daemon.status", json::object(), 5s);
    const auto ep     = nl::link::parseEndpoint(status.result.value("listen", "")).value();

    // 1. 启动加载 trusted.json 后：两台真实手机、远程 PC 与 APK 转译器均保留，多条 sdk_gphone（含损坏项）仅保留最新有效单条且携带 paired_at
    const auto initialDevices = nl::host::controlCall(info.port, info.token, "devices", json::object(), 5s);
    CHECK(initialDevices.ok);
    int          emuCount      = 0;
    int          phoneCount    = 0;
    int          remotePcCount = 0;
    std::string  keptEmuId;
    std::int64_t keptPairedAt  = 0;
    for (const auto& dev : initialDevices.result["devices"]) {
        const auto name = dev.value("name", "");
        const auto plat = dev.value("platform", "");
        if (plat == "windows_pc") {
            ++remotePcCount;
        } else if (name == "Google sdk_gphone64_x86_64") {
            ++emuCount;
            keptEmuId    = dev.value("id", "");
            keptPairedAt = dev.value("paired_at", std::int64_t{0});
        } else if (name == "Xiaomi 25091RP04C" || name == "Pixel 8 Pro") {
            ++phoneCount;
        }
    }
    CHECK(emuCount == 1);
    CHECK(keptEmuId == "emu_a_new_111");
    CHECK(keptPairedAt == 1700000400);
    CHECK(phoneCount == 2);
    CHECK(remotePcCount == 1);

    // 验证落盘后的 trusted.json 中同名同 ID 重复项及空 device_id 损坏项也被彻底去重仅留 1 条最新令牌
    {
        std::ifstream in(home / "trusted.json", std::ios::binary);
        const auto    persisted = json::parse(in, nullptr, false);
        CHECK(persisted.is_array());
        int         persistedEmuCount = 0;
        std::string persistedEmuToken;
        for (const auto& item : persisted) {
            if (item.is_object() && item.contains("name") && item["name"].is_string()
                && item["name"].get<std::string>() == "Google sdk_gphone64_x86_64") {
                ++persistedEmuCount;
                persistedEmuToken = item.contains("token") && item["token"].is_string()
                    ? item["token"].get<std::string>()
                    : std::string{};
            }
        }
        CHECK(persistedEmuCount == 1);
        CHECK(persistedEmuToken == "emu-tok-new");
    }

    // 2. 模拟器重装连接器后以全新 device_id 重新配对：旧的 emu_a_new_111 应自动被替换移除，依然保持唯一 1 条且不影响同名远程 PC
    const auto opened = nl::host::controlCall(info.port, info.token, "pair.open", json::object(), 5s);
    CHECK(opened.ok);
    {
        FakePhone newEmu(ep, "idle", opened.result.value("code", ""), "emu_reinstall_333", "Google sdk_gphone64_x86_64");
        const auto paired = nl::host::controlCall(
            info.port, info.token, "pair.wait",
            {{"pairing_id", opened.result.value("pairing_id", std::uint64_t{0})}, {"timeout_ms", 5000}}, 6s
        );
        CHECK(paired.ok);
    }

    const auto afterRePair = nl::host::controlCall(info.port, info.token, "devices", json::object(), 5s);
    CHECK(afterRePair.ok);
    emuCount      = 0;
    phoneCount    = 0;
    remotePcCount = 0;
    keptEmuId.clear();
    keptPairedAt = 0;
    for (const auto& dev : afterRePair.result["devices"]) {
        const auto name = dev.value("name", "");
        const auto plat = dev.value("platform", "");
        if (plat == "windows_pc") {
            ++remotePcCount;
        } else if (name == "Google sdk_gphone64_x86_64") {
            ++emuCount;
            keptEmuId    = dev.value("id", "");
            keptPairedAt = dev.value("paired_at", std::int64_t{0});
        } else if (name == "Xiaomi 25091RP04C" || name == "Pixel 8 Pro") {
            ++phoneCount;
        }
    }
    CHECK(emuCount == 1);
    CHECK(keptEmuId == "emu_reinstall_333");
    CHECK(keptPairedAt > 0);
    CHECK(phoneCount == 2);
    CHECK(remotePcCount == 1);

    // 3. 验证存在非模拟器 device_id=null 损坏项时，执行 device.remove 绝不抛出 nlohmann::json::type_error 导致 daemon 崩溃
    const auto removed = nl::host::controlCall(info.port, info.token, "device.remove", {{"device", "phone_real_2"}}, 5s);
    CHECK(removed.ok);

    CHECK(nl::host::controlCall(info.port, info.token, "daemon.stop", json::object(), 5s).ok);
    thread.join();
    fs::remove_all(home, ignored);
}

} // namespace

int main() {
    controlTokenIsRequired();
    launchWaitsForTheWorld();
    crashFailsTheWaitImmediately();
    logsWaitFindsTheLine();
    offlineAndUnpaired();
    unpairedNeedsTheUser();
    pairWaitTracksEachPairingSession();
    reopenPairingPreservesDeviceWaitAndRequireUsbSkipsWindow();
    keepAliveControlAndDeviceStreamBridge();
    managedBuiltinEmulatorDeduplicatesOnLoadAndRePair();
    return nl::test::finish("daemon_tests");
}
