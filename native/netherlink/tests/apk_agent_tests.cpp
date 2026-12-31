// APK 动态转译器本地守护代理（ApkAgentDaemon）与主设备中心（Daemon）端到端集成测试：
// 验证 platform="win64_apk" 配对握手、配置与运行目录更新、Zstd 增量 Mod 同步落盘至 rootfs/data/files、JIT 缓存清理与解绑断开。

#include "netherlink/common/file_tree.hpp"
#include "netherlink/host/apk_agent_daemon.hpp"
#include "netherlink/host/control.hpp"
#include "netherlink/host/daemon.hpp"
#include "netherlink/host/mod_sync.hpp"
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

constexpr const char* kTestBpUuid = "4f9c2a11-7e3b-4c5d-9a81-2b4d6e8f0a12";
constexpr const char* kTestBpName = "4f9c2a117e3b4c5d9a812b4d6e8f0a12";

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

void testApkAgentPairSyncConfigureAndDisconnect() {
    const fs::path tempRoot =
        fs::temp_directory_path()
        / ("nlk-apk-agent-e2e-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    const fs::path masterHome = tempRoot / "master";
    const fs::path apkHome    = tempRoot / "apk_agent";
    const fs::path customRt   = tempRoot / "custom_runtime";
    const fs::path fakeApk    = tempRoot / "dev_test.apk";
    const fs::path fakeAngle  = tempRoot / "angle";
    const fs::path modDir     = tempRoot / "TranslatorMod";

    fs::create_directories(masterHome);
    fs::create_directories(apkHome);
    writeTextFile(fakeApk, "PK\x03\x04stub");
    writeTextFile(fakeAngle / "libEGL.dll", "MZ");
    writeTextFile(fakeAngle / "libGLESv2.dll", "MZ");

    writeTextFile(
        modDir / "BP" / "manifest.json",
        std::string(R"({"format_version":1,"header":{"name":"TranslatorTest","uuid":")") + kTestBpUuid
            + R"("},"modules":[{"type":"data"}]})"
    );
    writeTextFile(modDir / "BP" / "scripts" / "__init__.py", "");
    writeTextFile(modDir / "BP" / "scripts" / "translatorMain.py", "TRANSLATOR_READY = 1\n");

    // 1. 启动主设备中心 Daemon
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

    // 2. 开启配对获取 6 位配对码
    const auto pairOpened = nl::host::controlCall(
        masterInfo.port, masterInfo.token, "pair.open", {{"no_window", true}, {"timeout_ms", 30000}}, 5s
    );
    CHECK(pairOpened.ok);
    const std::string code = pairOpened.result.value("code", "");
    CHECK(code.size() == 6);

    // 3. 启动 ApkAgentDaemon 并配对连接，验证 platform == "win64_apk" 与自定义 runtime_dir
    nl::host::ApkAgentDaemonOptions apkOpts;
    apkOpts.home    = apkHome;
    apkOpts.version = "test";
    auto apkDaemon  = nl::host::ApkAgentDaemon::create(apkOpts);
    CHECK(apkDaemon->start().ok());
    std::thread apkThread([&] { apkDaemon->run(); });
    const auto  apkInfo = apkDaemon->info();

    // 验证历史配置别名 "dual" 自动兼容归一化为 "multi"（多路并行）
    const auto connected = nl::host::controlCall(
        apkInfo.port,
        apkInfo.token,
        "agent.connect",
        {{"target", masterHostPort},
         {"code", code},
         {"apk_path", nl::pathToUtf8(fakeApk)},
         {"angle_dir", nl::pathToUtf8(fakeAngle)},
         {"runtime_dir", nl::pathToUtf8(customRt)},
         {"jit_mode", "dual"},
         {"wait_ms", 10000}},
        15s
    );
    CHECK(connected.ok);
    CHECK(connected.result.value("configured", false));
    CHECK(connected.result.value("jit_mode", "") == "multi");
    const std::string apkDeviceId = connected.result.value("device_id", "");
    CHECK(apkDeviceId.rfind("apk-", 0) == 0);

    // 4. 在主设备中心查询设备列表，确认 platform=="win64_apk" 且在线
    const auto devList = nl::host::controlCall(masterInfo.port, masterInfo.token, "devices", json::object(), 5s);
    CHECK(devList.ok);
    bool foundWin64Apk = false;
    for (const auto& item : devList.result.value("devices", json::array())) {
        if (item.value("id", "") == apkDeviceId) {
            CHECK(item.value("online", false));
            CHECK(item.value("platform", "") == "win64_apk");
            CHECK(item.value("name", "") == "APK Translator");
            foundWin64Apk = true;
        }
    }
    CHECK(foundWin64Apk);

    // 5. 扫描并经 Zstd 增量同步测试 Mod 到 APK 转译器，确认落盘至 <customRt>/rootfs/data/files/games/com.netease/behavior_packs
    const auto packList = nl::host::scanModDir(modDir);
    CHECK(packList.ok() && packList.value().size() == 1);
    auto       manifestReq = nl::host::manifestRequest(packList.value(), "apk_smoke");
    const auto pageResp    = nl::host::controlCall(
        masterInfo.port,
        masterInfo.token,
        "device.call",
        {{"device", apkDeviceId}, {"method", "sync.manifest"}, {"params", manifestReq}, {"timeout_ms", 10000}},
        15s
    );
    CHECK(pageResp.ok);
    json mergedManifest;
    CHECK(nl::host::mergeManifestPage(mergedManifest, pageResp.result, manifestReq).ok());
    const auto plan = nl::host::planSync(packList.value(), mergedManifest);
    CHECK(plan.uploadFiles == 3);

    json uploadList = json::array();
    for (const auto& pack : packList.value()) {
        for (const auto& f : pack.files) {
            uploadList.push_back(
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
        {{"device", apkDeviceId}, {"files", uploadList}, {"timeout_ms", 15000}},
        20s
    );
    CHECK(uploaded.ok);

    const auto committed = nl::host::controlCall(
        masterInfo.port,
        masterInfo.token,
        "device.call",
        {{"device", apkDeviceId},
         {"method", "sync.commit"},
         {"params", nl::host::activePacks(packList.value(), "apk_smoke")},
         {"timeout_ms", 10000}},
        15s
    );
    CHECK(committed.ok);

    const fs::path syncedScript = customRt / "rootfs" / "data" / "files" / "games" / "com.netease" / "behavior_packs"
                                / kTestBpName / "scripts" / "translatorMain.py";
    CHECK(fs::is_regular_file(syncedScript));
    CHECK(readTextFile(syncedScript) == "TRANSLATOR_READY = 1\n");

    // 6. 测试 JIT 缓存目录清理与原生窗口可见性切换
    writeTextFile(customRt / "jit-cache" / "dummy.bin", "cached_blocks");
    const auto cleared = nl::host::controlCall(apkInfo.port, apkInfo.token, "agent.clear_cache", json::object(), 5s);
    CHECK(cleared.ok);
    CHECK(!fs::exists(customRt / "jit-cache" / "dummy.bin"));

    const auto toggledWin = nl::host::controlCall(apkInfo.port, apkInfo.token, "agent.window", {{"visible", true}}, 5s);
    CHECK(toggledWin.ok);
    CHECK(toggledWin.result.value("window_visible", false));

    const auto switchedSingle = nl::host::controlCall(apkInfo.port, apkInfo.token, "agent.configure", {{"jit_mode", "single"}}, 5s);
    CHECK(switchedSingle.ok);
    CHECK(switchedSingle.result.value("jit_mode", "") == "single");

    const auto switchedMulti = nl::host::controlCall(apkInfo.port, apkInfo.token, "agent.configure", {{"jit_mode", "multi"}}, 5s);
    CHECK(switchedMulti.ok);
    CHECK(switchedMulti.result.value("jit_mode", "") == "multi");

    const auto switchedNemc = nl::host::controlCall(apkInfo.port, apkInfo.token, "agent.configure", {{"jit_mode", "nemc"}}, 5s);
    CHECK(switchedNemc.ok);
    CHECK(switchedNemc.result.value("jit_mode", "") == "nemc");

    // 7. 解绑并优雅停止双端守护进程
    const auto disconnected = nl::host::controlCall(apkInfo.port, apkInfo.token, "agent.disconnect", json::object(), 5s);
    CHECK(disconnected.ok);
    CHECK(!disconnected.result.value("configured", true));

    apkDaemon->stopAsync();
    apkThread.join();
    master->stopAsync();
    masterThread.join();

    std::error_code ec;
    fs::remove_all(tempRoot, ec);
}

} // namespace

int main() {
    testApkAgentPairSyncConfigureAndDisconnect();
    return nl::test::finish("apk_agent_tests");
}
