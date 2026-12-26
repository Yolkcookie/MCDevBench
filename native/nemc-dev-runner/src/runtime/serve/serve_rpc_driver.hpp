// SPDX-License-Identifier: Apache-2.0
// Private L4 helper driving in-world host.exec, host.reload, and host.automation guest RPC commands.
#pragma once

#include "nemc/jni/fake_jvm.hpp"
#include "nemc/thunk/bionic_shim.hpp"
#include "runtime/serve/serve_control_server.hpp"

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>

namespace nemc::runtime::serve {

[[nodiscard]] inline std::uint64_t EnqueueMcdevJsCall(
    jni::FakeJvm& jvm, GuestAddr native_js_call, GuestAddr env,
    std::uint64_t activity_obj, std::string_view mod_name,
    std::string_view fn_name, Json args) {
    const Json payload = {
        {"module_name", mod_name},
        {"func_name", fn_name},
        {"args", std::move(args)},
        {"use_instance", false},
    };
    const std::uint64_t str_ref = jvm.CreateString(payload.dump(-1, ' ', false, Json::error_handler_t::replace));
    const std::uint64_t cb_ref = jvm.CreateJsCallback();
    jvm.EnqueueTickAction(jni::GuestTickAction{
        .label = "McdevServe.nativeJsCall",
        .fn_ptr = native_js_call,
        .x0 = env,
        .x1 = activity_obj,
        .x2 = str_ref,
        .x3 = cb_ref,
        .cleanup_ref = str_ref,
    });
    return cb_ref;
}

inline void MergePythonReloadSide(const Json& side_obj, std::string& engine, Json& updated,
                                  Json& reloaded, Json& failed, Json& not_loaded) {
    if (!side_obj.is_object()) return;
    if (side_obj.contains("engine") && side_obj["engine"].is_string()) {
        engine = side_obj["engine"].get<std::string>();
    }
    for (const auto& item : side_obj.value("updated", Json::array())) {
        const std::string mod_name = item.is_object()
            ? item.value("module", "") : (item.is_string() ? item.get<std::string>() : "");
        if (mod_name.empty()) continue;
        bool exists = false;
        for (const auto& r : reloaded) {
            if (r.is_string() && r.get<std::string>() == mod_name) { exists = true; break; }
        }
        if (!exists) { updated.push_back(item); reloaded.push_back(mod_name); }
    }
    for (const auto& f : side_obj.value("failed", Json::array())) failed.push_back(f);
    for (const auto& nl : side_obj.value("not_loaded", Json::array())) not_loaded.push_back(nl);
}

// Returns true if a world/addons restart was requested (caller transitions to QuitWorld).
[[nodiscard]] inline bool StepActiveInWorldCommand(
    std::shared_ptr<PendingRpcCmd>& active_cmd,
    McdevServeServer& server,
    jni::FakeJvm& jvm,
    thunk::ThunkTable* thunks,
    GuestAddr native_js_call,
    GuestAddr env,
    std::uint64_t activity_obj,
    std::chrono::steady_clock::time_point now,
    bool& out_refresh_addons) {
    out_refresh_addons = false;
    if (!active_cmd) {
        active_cmd = server.PopNextCommand();
        if (active_cmd && thunks) thunk::ClearBionicEnoentCache(*thunks);
    }
    if (!active_cmd) return false;

    auto finish_cmd = [&](Json reply_obj) {
        try { active_cmd->promise.set_value(std::move(reply_obj)); } catch (...) {}
        active_cmd.reset();
    };

    if (active_cmd->cb_handle != 0) {
        const auto cb = jvm.ReadJsCallbackResult(active_cmd->cb_handle);
        if (!cb.invoked) return false;
        jvm.ReleaseJsCallback(active_cmd->cb_handle);
        active_cmd->cb_handle = 0;
        if (cb.rejected || cb.code != 0) {
            finish_cmd(MakeErrReply("game_world_not_ready", "Guest nativeJsCall rejected"));
            return false;
        }
        const auto outer = Json::parse(cb.payload, nullptr, false);
        const Json ret = (outer.is_object() && outer.contains("ret")) ? outer["ret"] : Json();
        const std::string text = ret.is_string() ? ret.get<std::string>() : std::string{};
        if (active_cmd->method == "host.exec") {
            if (active_cmd->params.value("side", "client") == "client") {
                const auto parsed = Json::parse(text, nullptr, false);
                finish_cmd(parsed.is_object() ? MakeOkReply(parsed) : MakeErrReply("internal_error", "Malformed exec_client response"));
            } else if (active_cmd->phase == PendingRpcCmd::WaitingClient) {
                active_cmd->phase = PendingRpcCmd::WaitingServerPoll;
            } else if (!text.empty()) {
                const auto parsed = Json::parse(text, nullptr, false);
                finish_cmd(parsed.is_object() ? MakeOkReply(parsed) : MakeErrReply("internal_error", "Malformed server exec response"));
            } else {
                active_cmd->next_poll_tp = now + std::chrono::milliseconds(15);
            }
        } else if (active_cmd->method == "host.reload") {
            if (active_cmd->phase == PendingRpcCmd::WaitingClient) {
                active_cmd->partial_data = Json::parse(text, nullptr, false);
                active_cmd->phase = PendingRpcCmd::WaitingServerPoll;
            } else if (!text.empty()) {
                const auto srv = Json::parse(text, nullptr, false);
                Json updated = Json::array(), reloaded = Json::array(), failed = Json::array(), not_loaded = Json::array();
                std::string engine = "xupdate";
                MergePythonReloadSide(active_cmd->partial_data, engine, updated, reloaded, failed, not_loaded);
                MergePythonReloadSide(srv, engine, updated, reloaded, failed, not_loaded);
                const Json req_mods = active_cmd->params.value("modules", Json::array());
                finish_cmd(MakeOkReply(Json{
                    {"kind", "python"}, {"mode", (!req_mods.is_array() || req_mods.empty()) ? "changed" : "modules"},
                    {"ok", failed.empty()}, {"engine", engine}, {"updated", std::move(updated)},
                    {"reloaded", std::move(reloaded)}, {"failed", std::move(failed)}, {"not_loaded", std::move(not_loaded)},
                }));
            } else {
                active_cmd->next_poll_tp = now + std::chrono::milliseconds(15);
            }
        } else if (active_cmd->method == "host.automation") {
            if (!(active_cmd->phase == PendingRpcCmd::WaitingAutoTick && text.empty())) {
                const auto parsed = Json::parse(text, nullptr, false);
                if (!parsed.is_object()) finish_cmd(MakeErrReply("internal_error", "Malformed automation response"));
                else if (parsed.value("pending", false)) active_cmd->phase = PendingRpcCmd::WaitingAutoTick;
                else if (parsed.value("ok", false)) finish_cmd(MakeOkReply(parsed.value("data", Json::object())));
                else {
                    const auto err = parsed.value("error", Json::object());
                    finish_cmd(MakeErrReply(err.value("code", "internal_error"), err.value("message", "Automation failed")));
                }
            }
        }
        return false;
    }

    if (now < active_cmd->next_poll_tp) return false;

    if (active_cmd->method == "host.exec") {
        const std::string side = active_cmd->params.value("side", "client");
        const std::string code = active_cmd->params.value("code", "");
        if (side == "client") {
            active_cmd->phase = PendingRpcCmd::WaitingClient;
            active_cmd->cb_handle = EnqueueMcdevJsCall(jvm, native_js_call, env, activity_obj, "_nl_win64_bridge", "exec_client", Json::array({code}));
        } else if (active_cmd->phase == PendingRpcCmd::Queued) {
            active_cmd->server_req_id = "srv-" + std::to_string(active_cmd->id);
            active_cmd->phase = PendingRpcCmd::WaitingClient;
            active_cmd->cb_handle = EnqueueMcdevJsCall(jvm, native_js_call, env, activity_obj, "_nl_win64_bridge", "submit_server", Json::array({active_cmd->server_req_id, code}));
        } else {
            active_cmd->cb_handle = EnqueueMcdevJsCall(jvm, native_js_call, env, activity_obj, "_nl_win64_bridge", "poll_server", Json::array({active_cmd->server_req_id}));
        }
    } else if (active_cmd->method == "host.reload") {
        const std::string kind = active_cmd->params.value("kind", "python");
        if (kind == "python") {
            if (active_cmd->phase == PendingRpcCmd::Queued) {
                active_cmd->server_req_id = "rel-" + std::to_string(active_cmd->id);
                active_cmd->phase = PendingRpcCmd::WaitingClient;
                const Json mods = active_cmd->params.value("modules", Json::array());
                active_cmd->cb_handle = EnqueueMcdevJsCall(jvm, native_js_call, env, activity_obj, "_nl_win64_bridge", "reload_python", Json::array({active_cmd->server_req_id, mods.dump()}));
            } else {
                active_cmd->cb_handle = EnqueueMcdevJsCall(jvm, native_js_call, env, activity_obj, "_nl_win64_bridge", "poll_server", Json::array({active_cmd->server_req_id}));
            }
        } else {
            server.MarkReloadingWorld();
            out_refresh_addons = (kind == "addons");
            finish_cmd(MakeOkReply(Json{{"kind", kind}, {"restarting", true}, {"level_id", server.world_id()}}));
            return true;
        }
    } else if (active_cmd->method == "host.automation") {
        if (active_cmd->phase == PendingRpcCmd::Queued) {
            active_cmd->phase = PendingRpcCmd::WaitingClient;
            active_cmd->cb_handle = EnqueueMcdevJsCall(jvm, native_js_call, env, activity_obj, "_nl_win64_bridge", "automation_call", Json::array({active_cmd->params.dump()}));
        } else {
            active_cmd->cb_handle = EnqueueMcdevJsCall(jvm, native_js_call, env, activity_obj, "_nl_win64_bridge", "automation_tick", Json::array());
        }
    }
    return false;
}

} // namespace nemc::runtime::serve
