package dev.netherlink.game;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Process;
import android.os.RemoteException;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import dev.netherlink.agent.IAgentService;
import dev.netherlink.agent.IGameClient;

/**
 * :game 进程与 agent 的绑定。保证"游戏不会在没有 agent 的情况下运行"：
 *
 * - 以 BIND_AUTO_CREATE | BIND_IMPORTANT 绑定：游戏在前台时 agent 获得同等的进程优先级；
 *   agent 崩溃后，系统会因为这个绑定自动重启它；
 * - 每次连上（包括 agent 重启后）都调用 attachGame 登记会话，拿到当前的运行时接入点并交给 listener，
 *   游戏内运行时改连新的接入点，会话不中断；
 * - 断开后 AGENT_LOST_GRACE_MS 内没有重新连上，记录 agent_lost 证据并结束游戏进程；
 * - 启动证据（Bootstrap.record）同时转发给 agent，未连上时暂存，连上后补发。
 */
final class AgentLink implements ServiceConnection {
    interface Listener {
        void onRuntimeEndpoint(int port, String token);
    }

    private static final String AGENT_SERVICE = "dev.netherlink.agent.AgentService";
    private static final long AGENT_LOST_GRACE_MS = 20_000;
    private static final int MAX_PENDING_EVENTS = 200;

    private final Activity activity;
    private final GameGesture gestures = new GameGesture();
    private final GameKeyboard keyboard = new GameKeyboard();
    private final String sessionId;
    private final Listener listener;
    private final Runnable gracefulQuitRunner;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ArrayDeque<String[]> pending = new ArrayDeque<>();
    private volatile IAgentService agent;
    private int connects;
    private boolean bound;

    private final IGameClient.Stub client = new IGameClient.Stub() {
        @Override
        public String describe() {
            return "{\"session\":" + JSONObject.quote(sessionId) + ",\"pid\":" + Process.myPid() + "}";
        }

        @Override
        public String capture(String paramsJson, String path) {
            return ScreenCapture.capture(activity, paramsJson, path); // binder 线程：阻塞等主线程抓完
        }

        @Override
        public String gesture(String paramsJson) {
            return gestures.dispatch(activity, paramsJson);
        }

        @Override
        public String startStream(String paramsJson, android.os.ParcelFileDescriptor sink) {
            gestures.cancelLiveTouch();
            keyboard.cancelAllKeys();
            return ScreenStreamer.start(activity, paramsJson, sink);
        }

        @Override
        public String controlStream(String paramsJson) {
            if (paramsJson != null && !paramsJson.isEmpty()) {
                try {
                    JSONObject params = new JSONObject(paramsJson);
                    String op = params.optString("op", "");
                    if ("touch".equals(op)) {
                        return gestures.dispatchLiveTouch(activity, params);
                    }
                    if ("key".equals(op)) {
                        return keyboard.dispatchLiveKey(activity, params);
                    }
                    if ("text".equals(op)) {
                        return keyboard.dispatchLiveText(activity, params);
                    }
                    if ("input_state".equals(op)) {
                        return "{\"ok\":true,\"text_input\":" + GameKeyboard.isTextInputActive(activity) + "}";
                    }
                    if ("prepare_exit".equals(op)) {
                        gestures.cancelLiveTouch();
                        keyboard.cancelAllKeys();
                        ScreenStreamer.stopCurrent();
                        if (gracefulQuitRunner != null) {
                            gracefulQuitRunner.run();
                        }
                        // 在进程被结束前先从 Android AMS 移除游戏栈顶 Task，彻底阻止 AMS 按“前台进程崩溃”自动用旧 Intent 复活游戏进程
                        finishActivityTaskSync(350);
                        return "{\"ok\":true}";
                    }
                    if ("stop".equals(op)) {
                        gestures.cancelLiveTouch();
                        keyboard.cancelAllKeys();
                    }
                } catch (JSONException ignored) {
                }
            }
            return ScreenStreamer.control(paramsJson);
        }
    };

    private final Runnable agentLost = this::onAgentLost;

    AgentLink(Activity activity, String sessionId, Listener listener, Runnable gracefulQuitRunner) {
        this.activity = activity;
        this.sessionId = sessionId;
        this.listener = listener;
        this.gracefulQuitRunner = gracefulQuitRunner;
    }

    private void finishActivityTaskSync(long timeoutMs) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            try {
                activity.finishAndRemoveTask();
            } catch (RuntimeException ignored) {
            }
            return;
        }
        CountDownLatch latch = new CountDownLatch(1);
        main.post(() -> {
            try {
                activity.finishAndRemoveTask();
            } catch (RuntimeException ignored) {
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    private void onAgentLost() {
        Bootstrap.record("agent_lost", Bootstrap.detail("grace_ms", AGENT_LOST_GRACE_MS));
        // 没有 agent 的游戏无法被 PC 控制，也无法上报证据：结束进程，由 PC 侧重新启动
        activity.finishAndRemoveTask();
        main.postDelayed(() -> Process.killProcess(Process.myPid()), 500);
    }

    void bind() {
        Context context = activity.getApplicationContext();
        Intent intent = new Intent().setClassName(context, AGENT_SERVICE);
        bound = context.bindService(intent, this, Context.BIND_AUTO_CREATE | Context.BIND_IMPORTANT);
        if (!bound) {
            Bootstrap.record("agent_bind_failed");
            main.postDelayed(agentLost, AGENT_LOST_GRACE_MS);
        }
    }

    void unbind() {
        ScreenStreamer.stopCurrent();
        gestures.cancel();
        keyboard.cancelAllKeys();
        main.removeCallbacks(agentLost);
        if (bound) {
            bound = false;
            try {
                activity.getApplicationContext().unbindService(this);
            } catch (IllegalArgumentException ignored) {
                // 已经解绑
            }
        }
    }

    /** Bootstrap 的转发出口：任意线程调用。 */
    void report(String stage, JSONObject detail) {
        String detailText = detail == null ? null : detail.toString();
        IAgentService current = agent;
        if (current != null) {
            try {
                current.reportGameEvent(sessionId, stage, detailText);
                return;
            } catch (RemoteException ignored) {
                // agent 刚断开：暂存，重连后补发
            }
        }
        synchronized (pending) {
            pending.addLast(new String[]{stage, detailText});
            while (pending.size() > MAX_PENDING_EVENTS) {
                pending.removeFirst();
            }
        }
    }

    @Override
    public void onServiceConnected(ComponentName name, IBinder binder) {
        main.removeCallbacks(agentLost);
        IAgentService service = IAgentService.Stub.asInterface(binder);
        try {
            JSONObject result = new JSONObject(service.attachGame(sessionId, Process.myPid(), client));
            if (!result.optBoolean("ok")) {
                Bootstrap.record("agent_attach_failed", result);
                JSONObject errObj = result.optJSONObject("error");
                if (errObj != null && "session_retired".equals(errObj.optString("code"))) {
                    // 已被显式停止或被新会话替换的陈旧进程（例如被系统意外恢复）：立即移除任务并静默自毁
                    unbind();
                    try {
                        activity.finishAndRemoveTask();
                    } catch (RuntimeException ignored) {
                    }
                    Process.killProcess(Process.myPid());
                    return;
                }
                main.postDelayed(agentLost, AGENT_LOST_GRACE_MS);
                return;
            }
            connects++;
            agent = service;
            flushPending(service);
            int port = result.optInt("port");
            String token = result.optString("token", null);
            Bootstrap.record(connects == 1 ? "agent_attached" : "agent_reattached",
                    Bootstrap.detail("runtime_port", port, "connects", connects));
            if (port > 0 && token != null) {
                listener.onRuntimeEndpoint(port, token);
            }
        } catch (RemoteException | JSONException error) {
            Bootstrap.record("agent_attach_failed", Bootstrap.error(error));
            main.postDelayed(agentLost, AGENT_LOST_GRACE_MS);
        }
    }

    @Override
    public void onServiceDisconnected(ComponentName name) {
        ScreenStreamer.stopCurrent();
        gestures.cancel();
        keyboard.cancelAllKeys();
        // agent 进程退出：绑定仍在，系统会重启它并再次回调 onServiceConnected
        agent = null;
        Bootstrap.record("agent_disconnected", Bootstrap.detail("grace_ms", AGENT_LOST_GRACE_MS));
        main.postDelayed(agentLost, AGENT_LOST_GRACE_MS);
        // 不等系统按退避延迟（连续崩溃时可达数十秒）重启：游戏在前台，可以直接把 agent 拉起来
        try {
            Context context = activity.getApplicationContext();
            context.startForegroundService(new Intent("dev.netherlink.agent.START").setClassName(context, AGENT_SERVICE));
        } catch (RuntimeException error) {
            Bootstrap.record("agent_restart_failed", Bootstrap.error(error));
        }
    }

    @Override
    public void onBindingDied(ComponentName name) {
        // 绑定失效（例如应用被更新）：重新绑定
        agent = null;
        Bootstrap.record("agent_binding_died");
        unbind();
        bind();
        main.postDelayed(agentLost, AGENT_LOST_GRACE_MS);
    }

    private void flushPending(IAgentService service) {
        while (true) {
            String[] event;
            synchronized (pending) {
                event = pending.pollFirst();
            }
            if (event == null) {
                return;
            }
            try {
                service.reportGameEvent(sessionId, event[0], event[1]);
            } catch (RemoteException e) {
                return;
            }
        }
    }
}
