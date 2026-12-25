#include <mcdk/host_daemon.hpp>
#include <mcdk/log_buffer.hpp>
#include <mcdk/mcp_http_client.hpp>
#include <mcdk/mcp_server.hpp>
#include <mcdk/session_file.hpp>

#include <httplib.h>
#include <mcp_server.h>
#include <nlohmann/json.hpp>

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {
    namespace fs = std::filesystem;

    void require(bool condition, const std::string& message) {
        if (!condition) {
            throw std::runtime_error(message);
        }
    }

    void testEventDispatcherQueueNoDrop() {
        mcp::event_dispatcher dispatcher;
        constexpr int         kTotalEvents = 64;
        for (int i = 0; i < kTotalEvents; ++i) {
            require(dispatcher.send_event("msg-" + std::to_string(i) + "\n"), "send_event succeeds");
        }
        require(dispatcher.pending_count() == kTotalEvents, "all queued events retained without overwrite");

        std::vector<std::string> writtenChunks;
        httplib::DataSink        sink;
        sink.write = [&](const char* data, size_t len) -> bool {
            writtenChunks.emplace_back(data, len);
            return true;
        };

        require(dispatcher.wait_event(&sink, std::chrono::milliseconds(500)), "wait_event drains batch");
        require(writtenChunks.size() == kTotalEvents, "every queued event written in FIFO order");
        for (int i = 0; i < kTotalEvents; ++i) {
            require(writtenChunks[static_cast<size_t>(i)] == "msg-" + std::to_string(i) + "\n", "FIFO order preserved");
        }
    }

    void testAllowedRootWhitelist() {
        const fs::path base        = fs::temp_directory_path() / "mcdb_daemon_whitelist_test";
        const fs::path allowedDir  = base / "AllowedProjects";
        const fs::path validChild  = allowedDir / "MyAddon";
        const fs::path siblingEvil = base / "AllowedProjectsEvil";
        const fs::path traversal   = allowedDir / ".." / "AllowedProjectsEvil";

        fs::remove_all(base);
        fs::create_directories(validChild);
        fs::create_directories(siblingEvil);

        const std::vector<fs::path> roots{allowedDir};
        require(mcdk::isProjectWithinAllowedRoots(allowedDir, roots), "exact root allowed");
        require(mcdk::isProjectWithinAllowedRoots(validChild, roots), "child project allowed");
        require(!mcdk::isProjectWithinAllowedRoots(siblingEvil, roots), "prefix-collision sibling blocked");
        require(!mcdk::isProjectWithinAllowedRoots(traversal, roots), "dot-dot traversal blocked");

        fs::remove_all(base);
    }

    void testMcpAuthOriginAndStreamingNotifications() {
        const int port = mcdk::allocateLocalPort("127.0.0.1");
        require(port > 0, "allocated local port");

        auto logBuf = std::make_shared<mcdk::LogBuffer>(200, 50);
        auto errBuf = std::make_shared<mcdk::LogBuffer>(200, 50);

        mcdk::McpServerConfig cfg;
        cfg.enabled    = true;
        cfg.serverIp   = "127.0.0.1";
        cfg.serverPort = port;
        cfg.authToken  = "unit-test-secret-token-999";

        mcdk::MCPServer srv(cfg);
        srv.setLogBuffer(logBuf);
        srv.setErrBuffer(errBuf);
        srv.setReloadGameHandler([](bool) { return true; });
        require(srv.start(), "MCPServer starts");

        // 1. 无 Token 请求必须返回 401
        {
            mcdk::McpHttpClient unauthClient({
                .host       = "127.0.0.1",
                .port       = port,
                .clientName = "unauth",
            });
            std::string err;
            require(!unauthClient.initialize(err), "unauthenticated initialize must fail");
            require(unauthClient.lastHttpStatus() == 401, "expected HTTP 401 without token");
        }

        // 2. 错误 Token 请求必须返回 401
        {
            mcdk::McpHttpClient badClient({
                .host       = "127.0.0.1",
                .port       = port,
                .authToken  = "wrong-token",
                .clientName = "bad",
            });
            std::string err;
            require(!badClient.initialize(err), "wrong-token initialize must fail");
            require(badClient.lastHttpStatus() == 401, "expected HTTP 401 with wrong token");
        }

        // 3. 伪造外部浏览器 Origin 请求（DNS Rebinding 攻击模拟）必须返回 403
        {
            httplib::Client rawCli("http://127.0.0.1:" + std::to_string(port));
            httplib::Headers hdrs{
                {"Authorization", "Bearer unit-test-secret-token-999"},
                {"Origin", "https://attacker.example.com"},
            };
            const auto res = rawCli.Post("/mcp", hdrs, "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}", "application/json");
            require(res && res->status == 403, "untrusted browser Origin must be rejected with HTTP 403");
        }

        // 4. 正确 Bearer Token 客户端正常握手、订阅 SSE 实时收到 notifications/progress 与异常 notifications/message
        {
            mcdk::McpHttpClient goodClient({
                .host       = "127.0.0.1",
                .port       = port,
                .authToken  = "unit-test-secret-token-999",
                .clientName = "good",
            });
            std::string err;
            require(goodClient.initialize(err), "authenticated initialize succeeds: " + err);

            std::mutex                           notifMutex;
            std::vector<nlohmann::ordered_json>  receivedNotifs;
            std::atomic<bool>                    stopStream{false};
            std::thread sseWorker([&]() {
                goodClient.listenEventStream(
                    [&](const mcdk::McpHttpClient::Json& notif) {
                        std::lock_guard<std::mutex> lk(notifMutex);
                        receivedNotifs.push_back(notif);
                    },
                    stopStream
                );
            });

            std::this_thread::sleep_for(std::chrono::milliseconds(120));

            // 携带 _meta.progressToken 调用 reload_game
            mcdk::McpHttpClient::Json callResp;
            const mcdk::McpHttpClient::Json callReq = {
                {"jsonrpc", "2.0"},
                {"id", goodClient.nextId()},
                {"method", "tools/call"},
                {"params",
                 {{"name", "reload_game"},
                  {"arguments", {{"reload_addons", true}}},
                  {"_meta", {{"progressToken", "prog-tok-1"}}}}}
            };
            require(goodClient.post(callReq, callResp, err), "reload_game post succeeds");
            require(callResp.contains("result") && !callResp["result"].value("isError", true), "reload_game result ok");

            // 模拟游戏内抛出 Python Traceback
            errBuf->add("Traceback (most recent call last):");

            // 等待 SSE 接收通知
            bool gotProgress  = false;
            bool gotTraceback = false;
            for (int attempt = 0; attempt < 30; ++attempt) {
                {
                    std::lock_guard<std::mutex> lk(notifMutex);
                    for (const auto& n : receivedNotifs) {
                        const std::string method = n.value("method", "");
                        if (method == "notifications/progress"
                            && n["params"].value("progressToken", "") == "prog-tok-1") {
                            gotProgress = true;
                        }
                        if (method == "notifications/message"
                            && n["params"].value("data", "").find("Traceback") != std::string::npos) {
                            gotTraceback = true;
                        }
                    }
                }
                if (gotProgress && gotTraceback) {
                    break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(40));
            }

            stopStream.store(true, std::memory_order_release);
            goodClient.close();
            if (sseWorker.joinable()) {
                sseWorker.join();
            }

            require(gotProgress, "received notifications/progress over Streamable HTTP SSE");
            require(gotTraceback, "received Python Traceback notifications/message over Streamable HTTP SSE");
        }

        srv.stop();
    }

    void testNonLoopbackAutoTokenGeneration() {
        mcdk::McpServerConfig cfg;
        cfg.enabled    = true;
        cfg.serverIp   = "0.0.0.0";
        cfg.serverPort = 19199;
        mcdk::MCPServer srv(cfg);
        require(srv.hasAutoGeneratedAuthToken(), "0.0.0.0 without explicit token auto-generates Bearer token");
        require(srv.effectiveAuthToken().size() >= 32, "auto-generated token has high entropy length");
    }

} // namespace

int main() {
    try {
        testEventDispatcherQueueNoDrop();
        testAllowedRootWhitelist();
        testNonLoopbackAutoTokenGeneration();
        testMcpAuthOriginAndStreamingNotifications();
    } catch (const std::exception& exc) {
        std::cerr << "FAILED: " << exc.what() << '\n';
        return EXIT_FAILURE;
    }
    std::cout << "mcp remote security and streaming tests passed\n";
    return EXIT_SUCCESS;
}
