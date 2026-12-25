#include <mcdk/mcp_http_client.hpp>

#include <utility>

#include <httplib.h>
#include <mcp_message.h>

namespace mcdk {
    namespace {
        constexpr auto Endpoint = "/mcp";

        void configure(httplib::Client& client, int connectSeconds, int readSeconds) {
            client.set_connection_timeout(connectSeconds, 0);
            client.set_read_timeout(readSeconds, 0);
            client.set_write_timeout(readSeconds, 0);
        }

        httplib::Headers buildCommonHeaders(const std::string& authToken, const std::string& sessionId) {
            httplib::Headers headers;
            if (!authToken.empty()) {
                headers.emplace("Authorization", "Bearer " + authToken);
            }
            if (!sessionId.empty()) {
                headers.emplace("Mcp-Session-Id", sessionId);
            }
            return headers;
        }

        std::string formatHttpError(int status) {
            if (status == 401) {
                return "MCDK game MCP returned HTTP 401 Unauthorized (missing or invalid Bearer auth token; pass "
                       "--token or set MCDK_MCP_TOKEN)";
            }
            if (status == 403) {
                return "MCDK game MCP returned HTTP 403 Forbidden";
            }
            return "MCDK game MCP returned HTTP " + std::to_string(status);
        }
    } // namespace

    McpHttpClient::McpHttpClient(Options options) : mOptions(std::move(options)) {}

    void McpHttpClient::disconnect() {
        mConnected = false;
        mSessionId.clear();
    }

    void McpHttpClient::close() {
        if (!mSessionId.empty()) {
            httplib::Client client(baseUrl());
            configure(client, mOptions.connectTimeoutSeconds, mOptions.initializeTimeoutSeconds);
            client.Delete(Endpoint, buildCommonHeaders(mOptions.authToken, mSessionId));
        }
        disconnect();
    }

    std::string McpHttpClient::baseUrl() const {
        return "http://" + mOptions.host + ":" + std::to_string(mOptions.port);
    }

    std::string McpHttpClient::endpointUrl() const { return baseUrl() + Endpoint; }

    bool McpHttpClient::initialize(std::string& error) {
        mLastHttpStatus = 0;
        httplib::Client client(baseUrl());
        configure(client, mOptions.connectTimeoutSeconds, mOptions.initializeTimeoutSeconds);

        const Json request = {
            {"jsonrpc", "2.0"},
            {"id", nextId()},
            {"method", "initialize"},
            {"params",
             {{"protocolVersion", mcp::MCP_VERSION},
              {"capabilities", Json::object()},
              {"clientInfo", {{"name", mOptions.clientName}, {"version", mOptions.clientVersion}}}}}
        };

        auto       headers = buildCommonHeaders(mOptions.authToken, {});
        const auto result  = client.Post(Endpoint, headers, request.dump(), "application/json");
        if (!result) {
            error = "cannot connect to the MCDK game MCP endpoint";
            return false;
        }
        mLastHttpStatus = result->status;
        if (result->status / 100 != 2) {
            error = formatHttpError(result->status);
            return false;
        }

        const auto response = Json::parse(result->body, nullptr, false);
        if (response.is_discarded() || response.contains("error")) {
            error = "MCDK game MCP initialization failed";
            return false;
        }

        const auto sessionHeader = result->headers.find("Mcp-Session-Id");
        if (sessionHeader == result->headers.end() || sessionHeader->second.empty()) {
            error = "MCDK game MCP did not provide a session id";
            return false;
        }

        mSessionId = sessionHeader->second;
        mConnected = true;

        Json        ignored;
        std::string ignoredError;
        post(Json{{"jsonrpc", "2.0"}, {"method", "notifications/initialized"}}, ignored, ignoredError);
        return true;
    }

    bool McpHttpClient::ping() {
        Json        response;
        std::string error;
        const bool  ok = post(Json{{"jsonrpc", "2.0"}, {"id", nextId()}, {"method", "ping"}}, response, error);
        return ok && !response.contains("error");
    }

    bool McpHttpClient::post(const Json& request, Json& response, std::string& error) {
        mLastHttpStatus = 0;
        httplib::Client client(baseUrl());
        configure(client, mOptions.connectTimeoutSeconds, mOptions.requestTimeoutSeconds);

        auto headers = buildCommonHeaders(mOptions.authToken, mSessionId);
        headers.emplace("Content-Type", "application/json");

        const auto result = client.Post(Endpoint, headers, request.dump(), "application/json");
        if (!result) {
            error = "cannot connect to the MCDK game MCP endpoint";
            return false;
        }
        mLastHttpStatus = result->status;
        if (request.contains("id") && result->status / 100 != 2) {
            error = formatHttpError(result->status);
            return false;
        }
        if (!request.contains("id")) {
            if (result->status / 100 != 2) {
                error = formatHttpError(result->status);
                return false;
            }
            response = Json::object();
            return true;
        }

        response = Json::parse(result->body, nullptr, false);
        if (response.is_discarded()) {
            error = "MCDK game MCP returned invalid JSON";
            return false;
        }
        return true;
    }

    bool McpHttpClient::listenEventStream(
        const std::function<void(const Json&)>& onNotification,
        const std::atomic<bool>&                stopRequested
    ) {
        if (!mConnected || mSessionId.empty()) {
            return false;
        }
        httplib::Client client(baseUrl());
        client.set_connection_timeout(mOptions.connectTimeoutSeconds, 0);
        // SSE 长连接空闲心跳间隔约 10s，读超时设为 25s 以及时感知对端崩溃
        client.set_read_timeout(25, 0);
        client.set_write_timeout(mOptions.connectTimeoutSeconds, 0);

        auto headers = buildCommonHeaders(mOptions.authToken, mSessionId);
        headers.emplace("Accept", "text/event-stream");

        std::string buffer;
        std::string dataLines;

        auto flushEvent = [&]() {
            if (dataLines.empty()) {
                return;
            }
            const auto parsed = Json::parse(dataLines, nullptr, false);
            dataLines.clear();
            if (!parsed.is_discarded() && parsed.is_object() && parsed.contains("method") && onNotification) {
                onNotification(parsed);
            }
        };

        const auto res = client.Get(
            Endpoint,
            headers,
            [&](const httplib::Response& response) {
                if (stopRequested.load(std::memory_order_relaxed)) {
                    return false;
                }
                return response.status == 200;
            },
            [&](const char* data, std::size_t dataLength) {
                if (stopRequested.load(std::memory_order_relaxed)) {
                    return false;
                }
                if (!data || dataLength == 0) {
                    return true;
                }
                buffer.append(data, dataLength);
                std::size_t pos = 0;
                while (true) {
                    const auto nl = buffer.find('\n', pos);
                    if (nl == std::string::npos) {
                        break;
                    }
                    std::string line = buffer.substr(pos, nl - pos);
                    pos              = nl + 1;
                    if (!line.empty() && line.back() == '\r') {
                        line.pop_back();
                    }
                    if (line.empty()) {
                        flushEvent();
                    } else if (line.rfind("data:", 0) == 0) {
                        std::size_t start = 5;
                        if (start < line.size() && line[start] == ' ') {
                            ++start;
                        }
                        if (!dataLines.empty()) {
                            dataLines.push_back('\n');
                        }
                        dataLines.append(line.substr(start));
                    }
                }
                if (pos > 0) {
                    buffer.erase(0, pos);
                }
                return !stopRequested.load(std::memory_order_relaxed);
            }
        );

        flushEvent();
        return res && res->status == 200;
    }

} // namespace mcdk
