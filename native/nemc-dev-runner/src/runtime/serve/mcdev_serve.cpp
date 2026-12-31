// SPDX-License-Identifier: Apache-2.0
// Implements RuntimeEngine::RunMcdevServe driving MCDevBench apk-agent serve RPC & ModSDK bridge.
#include "nemc/runtime/mcdev_serve.hpp"
#include "nemc/common/host_thread_qos.hpp"
#include "nemc/common/log.hpp"
#include "nemc/runtime/engine.hpp"
#include "nemc/runtime/input_context.hpp"
#include "nemc/thunk/bionic_shim.hpp"
#include "runtime/cocos_lifecycle.hpp"
#include "runtime/run_helpers.hpp"
#include "runtime/scripts/plain_py_loader.hpp"
#include "runtime/serve/serve_control_server.hpp"
#include "runtime/serve/serve_rpc_driver.hpp"

#include <nemc_mcdev_scripts.hpp>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <chrono>
#include <fstream>
#include <memory>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace nemc::runtime {

#ifdef _WIN32

namespace {

using serve::EnqueueMcdevJsCall;
using serve::Json;
using serve::MakeErrReply;
using serve::McdevServeServer;
using serve::PendingRpcCmd;

constexpr std::string_view kGuestSessionDir = "/data/user/0/com.netease.x19/files/nl/nemc";
constexpr std::string_view kGuestWorldsDir  = "/data/user/0/com.netease.x19/files/nl/worlds";
constexpr std::string_view kGuestPlainPy    = "/data/user/0/com.netease.x19/files/nemc_plain_py_loader.py";
constexpr std::string_view kGuestHookPy     = "/data/user/0/com.netease.x19/files/nemc_runtime_hooks.py";
constexpr std::string_view kGuestRevealPy   = "/data/user/0/com.netease.x19/files/nemc_reveal_world.py";
constexpr std::string_view kGuestBridgePy   = "/data/user/0/com.netease.x19/files/nl/nemc/nl_apk_bridge.py";
constexpr std::string_view kGuestWorldPy    = "/data/user/0/com.netease.x19/files/nl/nemc/start_world.py";

constexpr const char* kLevelQuery =
    "((lambda s: s is not None and s.setVisible(False))(getattr(__import__('sys').modules.get('launcher.launcher'),'base_scene',None)), "
    "__import__('clientlevel').get_level_id() not in (None, -1, '-1', ''))[1]";
constexpr const char* kHudQuery =
    "[__import__('clientlevel').get_level_id(), "
    "__import__('mod.client.extraClientApi',fromlist=['GetTopUI']).GetTopUI(), "
    "any((s == 'hud_screen' or s.endswith('.hud_screen') or s == 'in_game_play_screen' or s.endswith('.in_game_play_screen')) "
    "for s in (__import__('_gui').get_all_screen_fullnames() or []))]";

enum class ServeBootStage {
    QuitWorld, WaitLeftWorld, RefreshAddons, PlainPyHook, BootstrapBridge,
    StartWorld, CheckPlayWorld, WaitLevel, HideLauncher, WaitHud, InWorld,
};

void StageLfScriptToDisk(const std::filesystem::path& dst, std::string_view raw) {
    std::string clean;
    clean.reserve(raw.size());
    for (char ch : raw) if (ch != '\r') clean.push_back(ch);
    (void)AtomicWriteFile(dst, clean);
}

} // namespace

int RuntimeEngine::RunMcdevServe(const McdevServeOptions& serve_opts) {
    if (!serve_opts.angle_dir.empty()) {
        (void)::_wputenv_s(L"NEMC_ANGLE_DIR", serve_opts.angle_dir.c_str());
    }
    McdevServeServer server(serve_opts);
    if (!server.Start()) {
        log::Error("Serve", "Failed to start local control server or write apk_host.json");
        return 1;
    }

    struct LogSinkGuard { ~LogSinkGuard() { log::SetLogSink({}); } } sink_guard;
    log::SetLogSink([&server](log::Level lvl, std::string_view tag, std::string_view msg) {
        if (tag == "GuestFd" || (tag == "GuestPy" && lvl >= log::Level::Warn) || lvl >= log::Level::Error) {
            const std::string_view lstr = (lvl >= log::Level::Error) ? "E" : (lvl == log::Level::Warn ? "W" : "I");
            server.PushLog(lstr, msg);
        }
    });

    ScopedHighResTimer high_res_timer;
    (void)ApplyCurrentThreadQos(ThreadQosTier::CriticalLatency);

    EngineOptions run_opts{};
    run_opts.apk_path = serve_opts.apk_path;
    run_opts.mcdev_rootfs_dir = serve_opts.data_root;
    run_opts.cache_dir = serve_opts.data_root.parent_path() / "nemc-cache";
    if (!serve_opts.jit_cache_dir.empty()) run_opts.custom_jit_cache_dir = serve_opts.jit_cache_dir / "nemc";
    run_opts.launch_mode = LaunchMode::SkipLobby;
    run_opts.hide_launcher_update_ui = true;
    run_opts.plain_py_loader = true;
    run_opts.windowed = true;
    run_opts.start_window_parked = serve_opts.start_parked;
    run_opts.max_frames = 0;
    run_opts.timeout_ms = 0;
    run_opts.jit_cfg.enable_cycle_counting = run_opts.enable_cycle_counting_in_run;
    run_opts.jit_cfg.max_ticks_per_call = 100'000'000ULL;
    run_opts.jit_cfg.worker_max_ticks = 1'000'000'000'000ULL;
    run_opts.jit_cfg.worker_timeout_ms = 0;
    run_opts.jit_cfg.call_timeout_ms = 5000ULL;

    server.UpdateTelemetry("loading", "translating_engine", 0, "", 0, "", "");
    auto boot_res = RunBootProbeInternal(run_opts);
    if (!boot_res) {
        server.PushLog("E", "[NEMC-Dev-Runner] Boot failed: " + boot_res.error());
        server.Shutdown();
        return 1;
    }

    RunSummary summary{};
    summary.boot = std::move(boot_res.value());
    const std::uint64_t boot_ticks_before = summary.boot.total_ticks;
    const std::uint64_t boot_thunks_before = summary.boot.total_thunk_calls;
    const auto run_wall_start = std::chrono::steady_clock::now();
    const auto run_fs_start = std::filesystem::file_time_type::clock::now();
    const auto finalize_serve_telemetry = [&]() {
        CancelAndJoinHudCleanupThread();
        detail::FinalizeRunTelemetry(
            summary, graphics_.get(), cpu_.get(), thunks_.get(), asset_store_.get(), jvm_.get(),
            lobby_bridge_.get(), 0, boot_ticks_before, boot_thunks_before, run_wall_start,
            runtime_paths_.cache_root, run_fs_start);
    };

    if (cpu_) cpu_->SetLoadingPhase(true);
    if (graphics_) {
        graphics_->EnableLoadingOverlay(true);
        graphics_->SetLoadingOverlayStage(
            L"\x9636\x6bb5 2/4",
            L"\x6b63\x5728\x521d\x59cb\x5316 Minecraft \x6e38\x620f\x5f15\x64ce\x4e0e\x6e32\x67d3\x7ba1\x7ebf...",
            L"NEMC-Dev-Runner ARM64\x2192x64 \x6838\x5fc3\x5df2\x5c31\x7eea\uff0c\x6b63\x5728\x542f\x52a8 GameActivity...",
            2, 4);
        graphics_->SetCaptureEnabled(false);
        graphics_->SetLobbySwapPacing(true, 240);
        server.AttachGraphics(graphics_.get());
    }

    if (!summary.boot.live_jit_enabled || !summary.boot.first_stop_reason.empty()) {
        server.PushLog("E", "[NEMC-Dev-Runner] " + summary.boot.first_stop_reason);
        finalize_serve_telemetry();
        server.Shutdown();
        return 1;
    }

    const auto& plan = summary.boot.load.boot_plan;
    const GuestAddr stack_top = summary.boot.guest_stack_top;
    const GuestAddr tls = summary.boot.load.main_thread_tls;
    const GuestAddr env = jvm_->jni_env_ptr();

    InputContextController input_ctx(run_opts.input_mode);
    jni::MainActivityBridge bridge(*jvm_);
    bridge.SetInputMode(input_ctx.PointerDispatchMode());
    jvm_->SetInputMode(input_ctx.HardwareKeyboardMode());
    jni::GameActivitySession session = bridge.PrepareSession(runtime_paths_);

    auto init_res = cpu_->CallGuestFunction(
        plan.game_activity_init, stack_top, tls, env, session.activity_obj, session.internal_dir_str,
        session.obb_dir_str, session.external_dir_str, session.asset_manager_obj, 0ULL, session.config_obj);
    if (!init_res || init_res.value() == 0) {
        server.PushLog("E", "[NEMC-Dev-Runner] GameActivity.initializeNativeCode failed");
        finalize_serve_telemetry();
        server.Shutdown();
        return 1;
    }
    session.native_handle = init_res.value();
    bridge.ResolveRegisteredNatives(session);

    detail::CocosLifecycleState cocos_state{};
    detail::RegisterCocosUiClasses(run_opts, plan, *jvm_, *cpu_, stack_top, tls, env,
                                   cocos_state, summary, linker_.get());

    const std::uint32_t win_w = graphics_ ? graphics_->WindowWidth() : 1280U;
    const std::uint32_t win_h = graphics_ ? graphics_->WindowHeight() : 720U;
    bool ok = cpu_->LastWorkerError().empty();
    auto step_ok = [&](GuestAddr fn, std::uint64_t a2 = 0, std::uint64_t a3 = 0,
                       std::uint64_t a4 = 0, std::uint64_t a5 = 0, std::uint64_t a6 = 0) {
        if (!ok || fn == 0) return;
        ok = cpu_->CallGuestFunction(fn, stack_top, tls, env, session.activity_obj, a2, a3, a4, a5, a6).ok() &&
             cpu_->LastWorkerError().empty();
    };
    step_ok(session.on_start_native, session.native_handle);
    step_ok(session.on_resume_native, session.native_handle);
    step_ok(session.on_surface_created_native, session.native_handle, session.surface_obj);
    step_ok(session.on_surface_changed_native, session.native_handle, session.surface_obj, 1ULL, win_w, win_h);
    step_ok(plan.native_resize, win_w, win_h);
    step_ok(session.on_surface_redraw_native, session.native_handle, session.surface_obj);
    step_ok(session.on_window_focus_native, session.native_handle, 1ULL);

    if (plan.native_get_engine_version != 0) {
        if (auto r = cpu_->CallGuestFunction(plan.native_get_engine_version, stack_top, tls, env, session.activity_obj);
            r && r.value() != 0) summary.engine_version = jvm_->ReadStringHandle(r.value());
    }
    if (plan.native_get_game_sem_ver != 0) {
        if (auto r = cpu_->CallGuestFunction(plan.native_get_game_sem_ver, stack_top, tls, env, session.activity_obj);
            r && r.value() != 0) summary.game_sem_ver = jvm_->ReadStringHandle(r.value());
    }

    std::vector<DesktopInputEvent> pending_inputs;
    bool close_requested = false, last_ptr_cap = false, last_txt_active = false;
    EditKeyMask consumed_edit_keys{};
    auto engine_ready_tp = std::chrono::steady_clock::now();
    auto last_title_tp = engine_ready_tp;
    auto last_prewarm_tp = engine_ready_tp;
    std::uint64_t last_title_swaps = 0;
    std::string_view last_title_badge{};

    ServeBootStage boot_stage = ServeBootStage::PlainPyHook;
    bool reload_refresh_addons = false;
    std::uint64_t boot_cb = 0;
    std::uint64_t idle_world_cb = 0;
    int left_world_polls = 0;
    int play_world_retries = 0;
    auto next_boot_tp = engine_ready_tp;
    auto next_idle_world_tp = engine_ready_tp;
    std::shared_ptr<PendingRpcCmd> active_cmd;

    auto set_boot_ui = [&](const char* key, const wchar_t* badge, const wchar_t* title,
                           const wchar_t* detail_txt, int idx) {
        const bool is_reloading = (server.world_epoch() > 0);
        server.UpdateTelemetry("loading", is_reloading ? "reloading_world" : key,
                               summary.frames_pumped, summary.top_screen,
                               graphics_ ? graphics_->Stats().egl_swap_buffers_calls : 0,
                               summary.engine_version, summary.game_sem_ver);
        if (!is_reloading && graphics_) {
            graphics_->SetLoadingOverlayStage(badge, title, detail_txt, idx, 4);
        }
    };

    while (ok && !close_requested && !server.IsStopRequested() && !cpu_->IsStopRequested()) {
        const auto now = std::chrono::steady_clock::now();
        const std::uint64_t prev_dispatched = summary.input_events_dispatched;
        input_ctx.SyncRuntimeContext(summary.is_in_game, jvm_->IsCursorLockRequested(),
                                     detail::SteadyNowNs(), summary.top_screen, jvm_->IsCocosIngameOverlayActive());
        if (graphics_) {
            if (!graphics_->PollEvents() || !graphics_->IsWindowOpen()) break;
            detail::InputPumpContext inp{
                arena_, *thunks_, *graphics_, *jvm_, bridge, input_ctx, plan, cocos_state,
                session, *cpu_, stack_top, tls, env, summary, true, last_ptr_cap, last_txt_active, consumed_edit_keys};
            detail::SyncBridgeInputModes(inp);
            if (!detail::DrainAndDispatchInputs(inp, pending_inputs, close_requested)) { ok = false; break; }
            if (close_requested) break;
            detail::SyncBridgeInputModes(inp);
            server.SetTextInputActive(jvm_->IsTextEditingActive());
            server.SetInputModeStatus(input_ctx.alt_simulate_touch_active(), input_ctx.ShouldCapturePointer());
        }
        detail::DrainPendingCocosMainThreadCallbacks(*jvm_, *cpu_, stack_top, tls);
        ++summary.frames_pumped;

        if (!summary.engine_ready && plan.native_is_engine_ready != 0) {
            if (auto r = cpu_->CallGuestFunction(plan.native_is_engine_ready, stack_top, tls, env, session.activity_obj);
                r && r.value() != 0) {
                summary.engine_ready = true;
                engine_ready_tp = now;
                const std::uint32_t cw = graphics_ ? graphics_->WindowWidth() : win_w;
                const std::uint32_t ch = graphics_ ? graphics_->WindowHeight() : win_h;
                detail::TryActivateCocosRnglSurface(run_opts, plan, session, *jvm_, *cpu_,
                                                    stack_top, tls, env, cw, ch, cocos_state, summary);
            } else {
                server.UpdateTelemetry("loading", "initializing_engine", summary.frames_pumped,
                                       summary.top_screen, graphics_ ? graphics_->Stats().egl_swap_buffers_calls : 0,
                                       summary.engine_version, summary.game_sem_ver);
            }
        }

        if (summary.engine_ready) {
            if (thunks_ && (summary.frames_pumped % 15ULL) == 0ULL) {
                const auto astats = thunk::GetAudioStats(*thunks_);
                server.UpdateAudioTelemetry(astats.streams_started, astats.callbacks_invoked,
                                            astats.non_zero_callbacks, astats.frames_rendered,
                                            astats.wasapi_streams_started, astats.peak_amplitude);
            }
            if (const std::string cur_scr = jvm_->LastTopScreen(); !cur_scr.empty()) summary.top_screen = cur_scr;
            if (plan.native_is_in_game != 0 && (summary.frames_pumped % 20ULL) == 0ULL) {
                if (auto r = cpu_->CallGuestFunction(plan.native_is_in_game, stack_top, tls, env, session.activity_obj); r) {
                    summary.is_in_game = (r.value() != 0);
                }
            }
        }

        const bool py_ready = summary.engine_ready && plan.native_js_call != 0 &&
                              (jvm_->HasRuntimeMsgToken("mtl_level") ||
                               (now - engine_ready_tp >= std::chrono::milliseconds(800)));

        if (py_ready && boot_stage != ServeBootStage::InWorld) {
            if (boot_cb != 0) {
                const auto cb = jvm_->ReadJsCallbackResult(boot_cb);
                if (cb.invoked) {
                    jvm_->ReleaseJsCallback(boot_cb);
                    boot_cb = 0;
                    if (cb.rejected || cb.code != 0) {
                        const auto err_file = runtime_paths_.internal_dir / "nl" / "nemc" / "start_world.error.txt";
                        if (std::ifstream ef(err_file, std::ios::binary); ef) {
                            std::string err_txt((std::istreambuf_iterator<char>(ef)), std::istreambuf_iterator<char>());
                            ef.close();
                            std::error_code ec; std::filesystem::remove(err_file, ec);
                            if (!err_txt.empty()) server.PushLog("E", "[NEMC-Dev-Runner] start_world.py error:\n" + err_txt);
                        }
                        next_boot_tp = now + std::chrono::milliseconds(400);
                    } else {
                        const auto outer = Json::parse(cb.payload, nullptr, false);
                        const Json ret = (outer.is_object() && outer.contains("ret")) ? outer["ret"] : Json();
                        if (boot_stage == ServeBootStage::QuitWorld) {
                            left_world_polls = 0;
                            boot_stage = ServeBootStage::WaitLeftWorld; next_boot_tp = now + std::chrono::milliseconds(1500);
                        } else if (boot_stage == ServeBootStage::WaitLeftWorld) {
                            const bool lvl_clr = ret.is_array() && !ret.empty() && ret[0].is_boolean() && ret[0].get<bool>();
                            const bool ui_clr = ret.is_array() && ret.size() >= 2 && ret[1].is_boolean() && ret[1].get<bool>();
                            if (lvl_clr && (ui_clr || ++left_world_polls >= 8)) {
                                left_world_polls = 0; play_world_retries = 0;
                                boot_stage = reload_refresh_addons ? ServeBootStage::RefreshAddons : ServeBootStage::PlainPyHook;
                                next_boot_tp = now + std::chrono::milliseconds(600);
                            } else { next_boot_tp = now + std::chrono::milliseconds(300); }
                        } else if (boot_stage == ServeBootStage::RefreshAddons) {
                            reload_refresh_addons = false; boot_stage = ServeBootStage::PlainPyHook;
                        } else if (boot_stage == ServeBootStage::PlainPyHook) {
                            boot_stage = ServeBootStage::BootstrapBridge;
                        } else if (boot_stage == ServeBootStage::BootstrapBridge) {
                            play_world_retries = 0; boot_stage = ServeBootStage::StartWorld;
                        } else if (boot_stage == ServeBootStage::StartWorld) {
                            boot_stage = ServeBootStage::CheckPlayWorld;
                        } else if (boot_stage == ServeBootStage::CheckPlayWorld) {
                            if (ret.is_boolean() && ret.get<bool>()) {
                                play_world_retries = 0; boot_stage = ServeBootStage::WaitLevel;
                            } else {
                                if (++play_world_retries > 40) {
                                    server.PushLog("E", "[NEMC-Dev-Runner] world.play_world returned False after 40 retries");
                                    play_world_retries = 0;
                                }
                                boot_stage = ServeBootStage::StartWorld;
                                next_boot_tp = now + std::chrono::milliseconds(600);
                            }
                        } else if (boot_stage == ServeBootStage::WaitLevel) {
                            if (ret.is_boolean() && ret.get<bool>()) boot_stage = ServeBootStage::HideLauncher;
                            else next_boot_tp = now + std::chrono::milliseconds(350);
                        } else if (boot_stage == ServeBootStage::HideLauncher) {
                            boot_stage = ServeBootStage::WaitHud;
                        } else if (boot_stage == ServeBootStage::WaitHud) {
                            std::string leaf;
                            bool valid_lvl = false, has_hud = false;
                            if (ret.is_array() && ret.size() >= 2) {
                                const auto& lvl = ret[0];
                                valid_lvl = !lvl.is_null() &&
                                    !(lvl.is_number_integer() && lvl.get<int64_t>() == -1) &&
                                    !(lvl.is_string() && (lvl.get<std::string>().empty() || lvl.get<std::string>() == "-1"));
                                if (ret[1].is_string()) {
                                    const std::string tui = ret[1].get<std::string>();
                                    const auto dot = tui.rfind('.');
                                    leaf = (dot == std::string::npos) ? tui : tui.substr(dot + 1U);
                                    summary.top_screen = leaf;
                                }
                                has_hud = (ret.size() >= 3 && ret[2].is_boolean() && ret[2].get<bool>());
                            }
                            const bool hud_ready = valid_lvl && (
                                leaf == "hud_screen" || leaf == "in_game_play_screen" ||
                                (has_hud && leaf.find("progress_screen") == std::string::npos && leaf.find("saving") == std::string::npos));
                            if (hud_ready) {
                                if (leaf != "hud_screen" && leaf != "in_game_play_screen") summary.top_screen = "hud_screen";
                                boot_stage = ServeBootStage::InWorld;
                                summary.reached_hud_screen = true;
                                summary.is_in_game = true;
                                if (cpu_) cpu_->NotifyHudScreenReached();
                                if (graphics_) {
                                    graphics_->MarkLoadingOverlayInWorld();
                                    graphics_->SetLobbySwapPacing(false, 0);
                                }
                                last_prewarm_tp = now;
                                LaunchCleanupTask(
                                    std::chrono::milliseconds(0),
                                    [gfx = graphics_.get(), store = asset_store_.get(), th = thunks_.get()]() noexcept {
                                        if (gfx) gfx->NotifyHudScreenReached();
                                        if (store) store->TrimAfterHud();
                                        if (th) thunk::TrimBionicHeapAfterHud(*th);
                                    });
                                if (!StageRuntimeHookScript(runtime_paths_, false).empty()) {
                                    if (thunks_) thunk::ClearBionicEnoentCache(*thunks_);
                                    (void)EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "execfile", Json::array({std::string(kGuestHookPy), Json::object()}));
                                }
                                server.MarkEnteredWorld();
                                left_world_polls = 0;
                                next_idle_world_tp = now + std::chrono::milliseconds(1200);
                                server.PushLog("I", "[NEMC-Dev-Runner] World ready (" + server.world_id() + ")");
                            } else {
                                next_boot_tp = now + std::chrono::milliseconds(350);
                            }
                        }
                    }
                }
            } else if (now >= next_boot_tp) {
                if (boot_stage == ServeBootStage::QuitWorld) {
                    set_boot_ui("starting_world", L"\x9636\x6bb5 3/4", L"\x6b63\x5728\x9000\x51fa\x5f53\x524d\x5b58\x6863\x4ee5\x91cd\x65b0\x52a0\x8f7d...", L"\x6b63\x5728\x4fdd\x5b58\x5e76\x91ca\x653e\x5f53\x524c\x4e16\x754c\x4f1a\x8bdd...", 3);
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "eval", Json::array({"__import__('clientlevel').quit_local_game()"}));
                } else if (boot_stage == ServeBootStage::WaitLeftWorld) {
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "eval", Json::array({"[__import__('clientlevel').get_level_id() in (None, -1, '-1', ''), not any(('saving' in s or s == 'hud_screen' or s.endswith('.hud_screen') or s == 'in_game_play_screen' or s.endswith('.in_game_play_screen') or 'pause_screen' in s) for s in (__import__('_gui').get_all_screen_fullnames() or []))]"}));
                } else if (boot_stage == ServeBootStage::RefreshAddons) {
                    if (thunks_) thunk::ClearBionicEnoentCache(*thunks_);
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "eval", Json::array({"getattr(__import__('clientlevel'), 'refresh_addons', lambda: None)()"}));
                } else if (boot_stage == ServeBootStage::PlainPyHook) {
                    set_boot_ui("starting_world", L"\x9636\x6bb5 3/4", L"\x6b63\x5728\x6ce8\x5165 ModSDK \x8c03\x8bd5\x6865\x63a5\x5e76\x51c6\x5907\x5b58\x6863...", L"\x6e38\x620f\x5f15\x64ce\x5df2\x5c31\x7eea\uff0c\x6b63\x5728\x521d\x59cb\x5316\x660e\x6587\x811a\x672c\x52a0\x8f7d\x5668\x4e0e\x901a\x4fe1\x6865...", 3);
                    (void)detail::StagePlainPyLoaderScript(runtime_paths_, true, {}, 0, true);
                    (void)StageRuntimeHookScript(runtime_paths_, false);
                    if (thunks_) thunk::ClearBionicEnoentCache(*thunks_);
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "execfile", Json::array({std::string(kGuestPlainPy), Json::object()}));
                } else if (boot_stage == ServeBootStage::BootstrapBridge) {
                    const auto host_sess = runtime_paths_.internal_dir / "nl" / "nemc";
                    StageLfScriptToDisk(host_sess / "nl_automation.py", serve::kMcdevAutomationScript);
                    StageLfScriptToDisk(host_sess / "nl_apk_bridge.py", serve::kMcdevBridgeScript);
                    StageLfScriptToDisk(host_sess / "start_world.py", serve::kMcdevWorldScript);
                    if (thunks_) thunk::ClearBionicEnoentCache(*thunks_);
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "execfile", Json::array({std::string(kGuestBridgePy), Json::object()}));
                } else if (boot_stage == ServeBootStage::StartWorld) {
                    set_boot_ui("starting_world", L"\x9636\x6bb5 3/4", L"\x6b63\x5728\x521b\x5efa\x6216\x6253\x5f00\x6d4b\x8bd5\x5b58\x6863...", L"\x6b63\x5728\x6302\x8f7d\x9879\x76ee\x9644\x52a0\x5305\x5e76\x542f\x52a8\x672c\x5730\x6d4b\x8bd5\x4e16\x754c...", 3);
                    if (thunks_) thunk::ClearBionicEnoentCache(*thunks_);
                    const auto cfg_path = runtime_paths_.internal_dir / "nl" / "worlds" / (server.world_id() + ".json");
                    if (std::ifstream in(cfg_path, std::ios::binary); in) {
                        const auto cfg = Json::parse(in, nullptr, false);
                        if (cfg.is_object() && cfg.contains("name") && cfg["name"].is_string()) {
                            server.SetWorldName(cfg["name"].get<std::string>());
                        }
                    }
                    const Json globals_arg = {
                        {"DATA_ROOTS", {runtime_paths_.guest_sharing_dir, std::string(kGuestInternalDir)}},
                        {"SESSION_DIR", std::string(kGuestSessionDir)},
                        {"WORLDS_DIR", std::string(kGuestWorldsDir)},
                        {"ALLOW_PLAY_RETRY", true},
                        {"IS_PLAY_RETRY_ATTEMPT", play_world_retries > 0},
                        {"NL_CONFIG", {{"world_id", server.world_id()}, {"world_name", server.world_name()}, {"behavior_packs", Json::array()}, {"resource_packs", Json::array()}}},
                    };
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "execfile", Json::array({std::string(kGuestWorldPy), globals_arg}));
                } else if (boot_stage == ServeBootStage::CheckPlayWorld) {
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "eval", Json::array({"bool(getattr(__import__('sys'), '_nl_last_play_world_ok', False))"}));
                } else if (boot_stage == ServeBootStage::WaitLevel) {
                    set_boot_ui("loading_world", L"\x9636\x6bb5 3/4", L"\x6b63\x5728\x52a0\x8f7d\x6d4b\x8bd5\x5b58\x6863\x4e0e\x6a21\x7ec4\x811a\x672c...", L"\x6b63\x5728\x52a0\x8f7d\x4e16\x754c\x5730\x5f62\u3001\x884c\x4e3a\x5305\x4e0e\x8d44\x6e90\x5305\uff0c\x8bf7\x7a0d\x5019...", 3);
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "eval", Json::array({kLevelQuery}));
                } else if (boot_stage == ServeBootStage::HideLauncher) {
                    (void)StagePostInGameRevealScript(runtime_paths_);
                    if (thunks_) thunk::ClearBionicEnoentCache(*thunks_);
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "execfile", Json::array({std::string(kGuestRevealPy), Json::object()}));
                } else if (boot_stage == ServeBootStage::WaitHud) {
                    set_boot_ui("waiting_hud", L"\x9636\x6bb5 4/4", L"\x6b63\x5728\x6e32\x67d3\x4e16\x754c\x753b\x9762\x5e76\x7b49\x5f85\x6e38\x620f\x754c\x9762\x5c31\x7eea...", L"\x6d4b\x8bd5\x5b58\x6863\x5df2\x8f7d\x5165\uff0c\x6b63\x5728\x5b8c\x6210\x573a\x666f\x7ed8\x5236\x4e0e HUD \x4e3b\x754c\x9762\x521d\x59cb\x5316...", 4);
                    boot_cb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj, "__builtin__", "eval", Json::array({kHudQuery}));
                }
            }
        }

        if (boot_stage == ServeBootStage::InWorld) {
            if (cpu_ && (now - last_prewarm_tp) >= std::chrono::milliseconds(50)) {
                cpu_->TickIdlePrewarm(500ULL);
                last_prewarm_tp = now;
            }
            server.UpdateTelemetry("in_world", "in_world", summary.frames_pumped, summary.top_screen,
                                   graphics_ ? graphics_->Stats().egl_swap_buffers_calls : 0,
                                   summary.engine_version, summary.game_sem_ver);
            bool want_refresh_addons = false;
            if (serve::StepActiveInWorldCommand(active_cmd, server, *jvm_, thunks_.get(), plan.native_js_call,
                                                env, session.activity_obj, now, want_refresh_addons)) {
                if (idle_world_cb != 0) { jvm_->ReleaseJsCallback(idle_world_cb); idle_world_cb = 0; }
                left_world_polls = 0;
                reload_refresh_addons = want_refresh_addons;
                CancelAndJoinHudCleanupThread();
                if (cpu_) cpu_->NotifyWorldLoadingStarted();
                if (thunks_) thunk::RestoreBionicHeapForWorld(*thunks_);
                if (graphics_) graphics_->SetLobbySwapPacing(true, 240);
                boot_stage = ServeBootStage::QuitWorld;
            } else if (!active_cmd && plan.native_js_call != 0) {
                const bool native_still_in_game = (plan.native_is_in_game != 0 && summary.is_in_game);
                if (native_still_in_game) {
                    left_world_polls = 0;
                    if (idle_world_cb != 0) {
                        const auto icb = jvm_->ReadJsCallbackResult(idle_world_cb);
                        if (icb.invoked) {
                            jvm_->ReleaseJsCallback(idle_world_cb);
                            idle_world_cb = 0;
                        }
                    }
                } else if (idle_world_cb != 0) {
                    const auto icb = jvm_->ReadJsCallbackResult(idle_world_cb);
                    if (icb.invoked) {
                        jvm_->ReleaseJsCallback(idle_world_cb);
                        idle_world_cb = 0;
                        next_idle_world_tp = now + std::chrono::milliseconds(plan.native_is_in_game != 0 ? 350 : 1200);
                        if (!icb.rejected && icb.code == 0) {
                            const auto iouter = Json::parse(icb.payload, nullptr, false);
                            const Json iret = (iouter.is_object() && iouter.contains("ret")) ? iouter["ret"] : Json();
                            if (iret.is_boolean() && !iret.get<bool>()) {
                                if (++left_world_polls >= 2) {
                                    left_world_polls = 99;
                                    close_requested = true;
                                }
                            } else {
                                left_world_polls = 0;
                            }
                        }
                    }
                } else if (now >= next_idle_world_tp) {
                    idle_world_cb = EnqueueMcdevJsCall(
                        *jvm_, plan.native_js_call, env, session.activity_obj,
                        "__builtin__", "eval",
                        Json::array({"__import__('clientlevel').get_level_id() not in (None, -1, '-1', '')"}));
                }
            } else if (active_cmd && idle_world_cb != 0) {
                jvm_->ReleaseJsCallback(idle_world_cb);
                idle_world_cb = 0;
                left_world_polls = 0;
            }
        }

        if (graphics_ && !graphics_->IsWindowParked() && boot_stage == ServeBootStage::InWorld) {
            const std::string_view badge = input_ctx.TitleModeBadge();
            const bool badge_changed = (badge != last_title_badge);
            detail::MaybeUpdateLiveWindowTitle(
                *graphics_, summary.engine_ready, last_title_tp, last_title_swaps, badge, badge_changed);
            if (badge_changed) last_title_badge = badge;
        }
        const int sleep_ms = (summary.input_events_dispatched > prev_dispatched) ? 1 : 2;
        std::this_thread::sleep_for(std::chrono::milliseconds(sleep_ms));
    }

    if (active_cmd) {
        try { active_cmd->promise.set_value(MakeErrReply("game_not_running", "Session stopping")); } catch (...) {}
        active_cmd.reset();
    }
    if (idle_world_cb != 0) { jvm_->ReleaseJsCallback(idle_world_cb); idle_world_cb = 0; }
    if (ok && boot_stage == ServeBootStage::InWorld && left_world_polls < 2 && plan.native_js_call != 0 && !cpu_->IsStopRequested()) {
        const std::uint64_t qcb = EnqueueMcdevJsCall(*jvm_, plan.native_js_call, env, session.activity_obj,
                                                     "__builtin__", "eval", Json::array({"__import__('clientlevel').quit_local_game()"}));
        for (int i = 0; i < 40; ++i) {
            if (graphics_) (void)graphics_->PollEvents();
            if (jvm_->ReadJsCallbackResult(qcb).invoked) break;
            std::this_thread::sleep_for(std::chrono::milliseconds(15));
        }
    }
    if (ok && !cpu_->IsStopRequested()) {
        std::mutex td_mu;
        std::condition_variable td_cv;
        bool td_done = false;
        struct TeardownGuardScope {
            std::mutex& mu;
            std::condition_variable& cv;
            bool& done;
            std::thread worker;
            ~TeardownGuardScope() {
                {
                    std::lock_guard lk(mu);
                    done = true;
                }
                cv.notify_all();
                if (worker.joinable()) worker.join();
            }
        } td_scope{td_mu, td_cv, td_done, std::thread([&]() {
            try {
                std::unique_lock lk(td_mu);
                if (!td_cv.wait_for(lk, std::chrono::milliseconds(2000), [&]() { return td_done; })) {
                    if (lobby_bridge_) lobby_bridge_->RequestShutdown();
                    if (cpu_) cpu_->RequestStopAllThreads();
                    if (thunks_) {
                        thunk::StopAllAndroidAudio(*thunks_);
                        thunk::WakeAllAndroidLoopers(*thunks_);
                        thunk::WakeAllBionicSync(*thunks_);
                    }
                }
            } catch (...) {}
        })};
        detail::TeardownGameActivityLifecycle(plan, session, *cpu_, stack_top, tls, env, cocos_state);
    }
    finalize_serve_telemetry();
    server.Shutdown();
    return 0;
}

#else

int RuntimeEngine::RunMcdevServe(const McdevServeOptions&) {
    log::Error("Serve", "serve mode is only supported on Windows x64");
    return 1;
}

#endif // _WIN32

} // namespace nemc::runtime
