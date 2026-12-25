// 远程 Windows PC 受控端（PcAgentDaemon）与主开发机（Daemon）的端到端集成测试：
// 覆盖配对目标解析、6 位配对码握手、platform="windows_pc" 识别与持久化、Zstd 增量 Mod 同步、重启自动回连与解绑断开。

#include "netherlink/common/bytes.hpp"
#include "netherlink/common/file_tree.hpp"
#include "netherlink/host/control.hpp"
#include "netherlink/host/daemon.hpp"
#include "netherlink/host/mod_sync.hpp"
#include "netherlink/host/pc_agent_daemon.hpp"
#include "netherlink/link/endpoint.hpp"
#include "test_support.hpp"

#include <nlohmann/json.hpp>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <thread>

namespace {

namespace fs = std::filesystem;
using json   = nlohmann::json;
using namespace std::chrono_literals;

constexpr const char* kTestBpUuid = "8b2d4c61-3a1f-4b9a-a1c3-5e7f9b2d4c99";
constexpr const char* kTestBpName = "8b2d4c613a1f4b9aa1c35e7f9b2d4c99";

void writeTextFile(const fs::path& file, const std::string& content) {
    fs::create_directories(file.parent_path());
    std::ofstream(file, std::ios::binary | std::ios::trunc) << content;
}

std::string readTextFile(const fs::path& file) {
    std::ifstream in(file, std::ios::binary);
    return {std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
}

nl::link::Endpoint loopbackAnyPort() {
    nl::link::Endpoint ep;
    ep.host = "127.0.0.1";
    ep.port = 0;
    return ep;
}

void testParsePairTarget() {
    // 1. URI 解析：支持明文与认证密文链接（与 TS buildShareablePairingUri 固定 Nonce 黄金向量逐比特对齐）
    const auto uriParsed = nl::host::parsePcAgentPairTarget(
        "MCDevBench 远程配对链接：mcdevbench://pair?v=1&ep=nl%2Btcp%3A%2F%2F10.0.2.2%3A47120&ep=nl%2Btcp%3A%2F%2F100.64.10.2%3A47120&ot=abc123token （兼容明文二维码）"
    );
    CHECK(uriParsed.ok());
    if (uriParsed.ok()) {
        CHECK(uriParsed.value().endpoints.size() == 1);
        CHECK(uriParsed.value().endpoints[0] == "nl+tcp://100.64.10.2:47120");
        CHECK(uriParsed.value().token == "abc123token");
    }

    const auto encryptedParsed = nl::host::parsePcAgentPairTarget(
        "复制密文链接：mcdevbench://pair?c=AQABAgMEBQYHCAkKC4Ih0elKr7hgMtRbuDDsbHteVtlQCAANXxIEsXAIi2iboe9y0uYNlyLOU-9bP5XgYgNDNO-K3y0RJsWvdmW0oxc2tC335fbEFXFlpdkg 即可连接"
    );
    CHECK(encryptedParsed.ok());
    if (encryptedParsed.ok()) {
        CHECK(encryptedParsed.value().endpoints.size() == 1);
        CHECK(encryptedParsed.value().endpoints[0] == "nl+tcp://100.64.10.2:47120");
        CHECK(encryptedParsed.value().token == "abc123token");
    }

    // 篡改密文任意 1 个字节必须验签失败拒绝
    const auto tamperedParsed = nl::host::parsePcAgentPairTarget(
        "mcdevbench://pair?c=AQABAgMEBQYHCAkKC4Ih0elKr7hgMtRbuDDsbHteVtlQCAANXxIEsXAIi2iboe9y0uYNlyLOU-9bP5XgYgNDNO-K3y0RJsWvdmW0oxc2tC335fbEFXFlpdkh"
    );
    CHECK(!tamperedParsed.ok());

    // 2. IP（缺省端口自动补 47120）+ 6 位配对码
    const auto hostParsed = nl::host::parsePcAgentPairTarget("100.64.245.60", "654321");
    CHECK(hostParsed.ok());
    if (hostParsed.ok()) {
        CHECK(hostParsed.value().endpoints.size() == 1);
        CHECK(hostParsed.value().endpoints[0] == "nl+tcp://100.64.245.60:47120");
        CHECK(hostParsed.value().token == "654321");
    }

    // 3. 显式端口
    const auto customPort = nl::host::parsePcAgentPairTarget("127.0.0.1:49999", "112233");
    CHECK(customPort.ok());
    if (customPort.ok()) {
        CHECK(customPort.value().endpoints[0] == "nl+tcp://127.0.0.1:49999");
        CHECK(customPort.value().token == "112233");
    }

    // 4. 缺少配对码应拒绝
    const auto missingCode = nl::host::parsePcAgentPairTarget("192.168.1.5:47120", "");
    CHECK(!missingCode.ok());
}

void testEndToEndPairSyncReconnectDisconnect() {
    const fs::path tempRoot =
        fs::temp_directory_path()
        / ("nlk-pc-agent-e2e-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    const fs::path masterHome = tempRoot / "master";
    const fs::path remoteHome = tempRoot / "remote";
    const fs::path modDir     = tempRoot / "SampleMod";
    fs::create_directories(masterHome);
    fs::create_directories(remoteHome);

    // 准备一个测试行为包
    writeTextFile(
        modDir / "BP" / "manifest.json",
        std::string(R"({"format_version":1,"header":{"name":"RemotePcTest","uuid":")") + kTestBpUuid
            + R"("},"modules":[{"type":"data"}]})"
    );
    writeTextFile(modDir / "BP" / "scripts" / "__init__.py", "");
    writeTextFile(modDir / "BP" / "scripts" / "remoteMain.py", "REMOTE_PC_READY = True\n");

    // 1. 启动主开发机 Daemon
    nl::host::DaemonOptions masterOpts;
    masterOpts.home    = masterHome;
    masterOpts.listen  = loopbackAnyPort();
    masterOpts.version = "test";
    auto master        = nl::host::Daemon::create(masterOpts);
    CHECK(master->start().ok());
    std::thread masterThread([&] { master->run(); });
    const auto  masterInfo = master->info();

    const auto masterStatus = nl::host::controlCall(masterInfo.port, masterInfo.token, "daemon.status", json::object(), 5s);
    CHECK(masterStatus.ok);
    const auto masterEp = nl::link::parseEndpoint(masterStatus.result.value("listen", ""));
    CHECK(masterEp.ok());
    const std::string masterHostPort = "127.0.0.1:" + std::to_string(masterEp.value().port);

    // 2. 主开发机开启配对，拿到 6 位配对码
    const auto pairOpened = nl::host::controlCall(
        masterInfo.port, masterInfo.token, "pair.open", {{"no_window", true}, {"timeout_ms", 30000}}, 5s
    );
    CHECK(pairOpened.ok);
    const std::string code = pairOpened.result.value("code", "");
    CHECK(code.size() == 6);

    // 3. 启动第一代远程 PC 受控端 PcAgentDaemon 并用配对码接入主开发机
    std::string remoteDeviceId;
    {
        nl::host::PcAgentDaemonOptions remoteOpts;
        remoteOpts.home    = remoteHome;
        remoteOpts.version = "test";
        auto remote        = nl::host::PcAgentDaemon::create(remoteOpts);
        CHECK(remote->start().ok());
        std::thread remoteThread([&] { remote->run(); });
        const auto  remoteInfo = remote->info();

        const auto connected = nl::host::controlCall(
            remoteInfo.port,
            remoteInfo.token,
            "agent.connect",
            {{"target", masterHostPort}, {"code", code}, {"device_name", "Studio Test PC"}, {"wait_ms", 10000}},
            15s
        );
        CHECK(connected.ok);
        CHECK(connected.result.value("configured", false));
        CHECK(connected.result.value("device_name", "") == "Studio Test PC");
        CHECK(connected.result.value("link", json::object()).value("state", "") == "online");
        remoteDeviceId = connected.result.value("device_id", "");
        CHECK(!remoteDeviceId.empty());

        // 4. 验证主开发机侧已识别该设备为 online 且 platform == "windows_pc"
        const auto listResp = nl::host::controlCall(masterInfo.port, masterInfo.token, "devices", json::object(), 5s);
        CHECK(listResp.ok);
        const auto devices = listResp.result.is_object() ? listResp.result.value("devices", json::array()) : json::array();
        CHECK(devices.size() == 1);
        if (!devices.empty()) {
            CHECK(devices[0].value("id", "") == remoteDeviceId);
            CHECK(devices[0].value("name", "") == "Studio Test PC");
            CHECK(devices[0].value("online", false));
            CHECK(devices[0].value("platform", "") == "windows_pc");
        }

        // 验证 trusted.json 持久化了 platform 字段
        const json trusted = json::parse(readTextFile(masterHome / "trusted.json"), nullptr, false);
        CHECK(trusted.is_array() && trusted.size() == 1);
        if (trusted.is_array() && !trusted.empty()) {
            CHECK(trusted[0].value("platform", "") == "windows_pc");
        }

        // 5. 验证主开发机经 NetherLink 向远程 PC 增量同步 Mod 包
        const auto packs = nl::host::scanModDir(modDir);
        CHECK(packs.ok() && packs.value().size() == 1);
        auto       manifestReq = nl::host::manifestRequest(packs.value(), "remote_pc_world");
        const auto pageResp    = nl::host::controlCall(
            masterInfo.port,
            masterInfo.token,
            "device.call",
            {{"device", remoteDeviceId}, {"method", "sync.manifest"}, {"params", manifestReq}, {"timeout_ms", 10000}},
            15s
        );
        CHECK(pageResp.ok);
        json mergedManifest;
        CHECK(nl::host::mergeManifestPage(mergedManifest, pageResp.result, manifestReq).ok());
        const auto plan = nl::host::planSync(packs.value(), mergedManifest);
        CHECK(plan.uploadFiles == 3);

        json uploadFiles = json::array();
        for (const auto& pack : packs.value()) {
            for (const auto& f : pack.files) {
                uploadFiles.push_back(
                    {{"local", nl::pathToUtf8(nl::joinRelative(pack.dir, f.path))},
                     {"type", pack.type},
                     {"name", pack.name},
                     {"path", f.path},
                     {"size", f.size},
                     {"hash", f.hash}}
                );
            }
        }
        const auto uploaded = nl::host::controlCall(
            masterInfo.port,
            masterInfo.token,
            "device.upload",
            {{"device", remoteDeviceId}, {"files", uploadFiles}, {"timeout_ms", 15000}},
            20s
        );
        CHECK(uploaded.ok);

        const auto committed = nl::host::controlCall(
            masterInfo.port,
            masterInfo.token,
            "device.call",
            {{"device", remoteDeviceId},
             {"method", "sync.commit"},
             {"params", nl::host::activePacks(packs.value(), "remote_pc_world")},
             {"timeout_ms", 10000}},
            15s
        );
        CHECK(committed.ok);

        const fs::path syncedPy =
            remoteHome / "store" / "games" / "com.netease" / "behavior_packs" / kTestBpName / "scripts" / "remoteMain.py";
        CHECK(fs::exists(syncedPy));
        CHECK(readTextFile(syncedPy) == "REMOTE_PC_READY = True\n");

        // 停止第一代受控端进程，模拟远程电脑重启后重新拉起守护进程
        remote->stopAsync();
        remoteThread.join();
    }

    // 等待主开发机感知旧连接已断开
    for (int i = 0; i < 40; ++i) {
        const auto st = nl::host::controlCall(masterInfo.port, masterInfo.token, "devices", json::object(), 5s);
        if (st.ok && st.result.is_object() && !st.result["devices"].empty() && !st.result["devices"][0].value("online", true)) {
            break;
        }
        std::this_thread::sleep_for(50ms);
    }

    // 6. 第二代远程 PC 受控端从同一 remoteHome 启动：应自动凭 config.json 拨回主开发机，无需重新配对
    {
        nl::host::PcAgentDaemonOptions remoteOpts;
        remoteOpts.home    = remoteHome;
        remoteOpts.version = "test";
        auto remote2       = nl::host::PcAgentDaemon::create(remoteOpts);
        CHECK(remote2->start().ok());
        std::thread remoteThread2([&] { remote2->run(); });
        const auto  remoteInfo2 = remote2->info();

        const auto waited = nl::host::controlCall(
            masterInfo.port,
            masterInfo.token,
            "device.wait",
            {{"device", remoteDeviceId}, {"state", "device"}, {"timeout_ms", 8000}},
            12s
        );
        CHECK(waited.ok);

        // 查询远程 PC 上的 agent.status
        const auto statusRpc = nl::host::controlCall(
            masterInfo.port,
            masterInfo.token,
            "device.call",
            {{"device", remoteDeviceId}, {"method", "agent.status"}, {"params", json::object()}, {"timeout_ms", 5000}},
            8s
        );
        CHECK(statusRpc.ok);
        CHECK(statusRpc.result.value("platform", "") == "windows_pc");

        // 7. 调用 agent.disconnect 解绑清理
        const auto disc =
            nl::host::controlCall(remoteInfo2.port, remoteInfo2.token, "agent.disconnect", json::object(), 5s);
        CHECK(disc.ok);
        CHECK(!disc.result.value("configured", true));

        remote2->stopAsync();
        remoteThread2.join();
    }

    master->stopAsync();
    masterThread.join();
    std::error_code ignored;
    fs::remove_all(tempRoot, ignored);
}

} // namespace

int main() {
    testParsePairTarget();
    testEndToEndPairSyncReconnectDisconnect();
    return nl::test::finish("pc_agent_tests");
}
