package dev.netherlink.agent;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

import dev.netherlink.app.Onboarding;
import dev.netherlink.runtime.DevRuntime;

/**
 * 供桌面端经已授权 ADB 通道执行纯后台零界面闪烁的唤醒重连与静默配对：
 * - ACTION_ADB_WAKE：唤醒 :agent 前台服务并立即重连已配对电脑（模拟器快照恢复或重插 USB 时免弹窗）；
 * - ACTION_ADB_PAIR：在后台直接消费桌面一次性配对 URI 完成配对并保存长期凭据，彻底避免拉起 LauncherActivity 造成屏幕跳动。
 */
public final class AdbControlReceiver extends BroadcastReceiver {
    public static final String ACTION_ADB_WAKE = "dev.netherlink.agent.ADB_WAKE";
    public static final String ACTION_ADB_PAIR = "dev.netherlink.agent.ADB_PAIR";
    public static final String ACTION_ADB_AUDIO = "dev.netherlink.agent.ADB_AUDIO";
    public static final String EXTRA_PAIR_URI = "uri";
    public static final String EXTRA_MUTED = "muted";

    private static final String TAG = "NetherLink";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) {
            return;
        }
        if (ACTION_ADB_AUDIO.equals(action)) {
            boolean muted = intent.getBooleanExtra(EXTRA_MUTED, false);
            BootReceiver.setUserMutedOnEmulator(context, muted);
            return;
        }
        if (!ACTION_ADB_WAKE.equals(action) && !ACTION_ADB_PAIR.equals(action)) {
            return;
        }

        try {
            Onboarding.markDone(context);
            DevRuntime.enableAutoConfirm(context);
            if (ACTION_ADB_WAKE.equals(action)) {
                BootReceiver.setUserMutedOnEmulator(context, false);
            }
            BootReceiver.ensureEnabledOnEmulator(context);

            if (ACTION_ADB_WAKE.equals(action)) {
                Log.i(TAG, "adb background wake received");
                AgentService.start(context, new Intent(AgentService.ACTION_WAKE_PC));
                return;
            }

            String pairUri = intent.getStringExtra(EXTRA_PAIR_URI);
            String endpoint = intent.getStringExtra(AgentService.EXTRA_ENDPOINT);
            String token = intent.getStringExtra(AgentService.EXTRA_TOKEN);
            if ((pairUri == null || pairUri.isEmpty()) && (endpoint == null || token == null)) {
                Log.w(TAG, "adb background pair ignored: missing uri or endpoint/token");
                return;
            }

            Log.i(TAG, "adb background silent pair received");
            Intent pairIntent = new Intent(AgentService.ACTION_PAIR_PC);
            if (pairUri != null && !pairUri.isEmpty()) {
                pairIntent.putExtra(EXTRA_PAIR_URI, pairUri);
            }
            if (endpoint != null && !endpoint.isEmpty()) {
                pairIntent.putExtra(AgentService.EXTRA_ENDPOINT, endpoint);
            }
            if (token != null && !token.isEmpty()) {
                pairIntent.putExtra(AgentService.EXTRA_TOKEN, token);
            }
            AgentService.start(context, pairIntent);
        } catch (Throwable error) {
            Log.w(TAG, "adb background control failed: " + action, error);
        }
    }
}
