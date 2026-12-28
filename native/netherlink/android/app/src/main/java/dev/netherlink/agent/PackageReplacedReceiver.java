package dev.netherlink.agent;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

import java.io.File;

import dev.netherlink.app.ApkInstallActivity;
import dev.netherlink.app.Onboarding;
import dev.netherlink.app.UpdateApkProvider;
import dev.netherlink.app.scan.PcFinder;
import dev.netherlink.runtime.DevRuntime;

/**
 * 连接器覆盖更新完成后的自恢复接收器（仅监听 MY_PACKAGE_REPLACED，与开机自启开关解耦）：
 * 清理已安装完毕的临时更新包与更新通知，并在已配对电脑或模拟器环境下自动拉起 AgentService 恢复连接。
 */
public final class PackageReplacedReceiver extends BroadcastReceiver {
    private static final String TAG = "NetherLink";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) {
            return;
        }
        cleanInboxFiles(context);
        ApkInstallActivity.cancelUpdateNotification(context);

        boolean onEmulator = PcFinder.isEmulator();
        if (onEmulator) {
            Onboarding.markDone(context);
            DevRuntime.enableAutoConfirm(context);
            BootReceiver.ensureEnabledOnEmulator(context);
        }
        if (!onEmulator && !AgentController.hasSavedPc(context)) {
            return;
        }
        try {
            Log.i(TAG, "package replaced: restarting AgentService to reconnect PC");
            AgentService.start(context, new Intent(AgentService.ACTION_START));
        } catch (IllegalStateException | SecurityException error) {
            Log.w(TAG, "Cannot auto-restart AgentService after package update", error);
        }
    }

    static void cleanInboxFiles(Context context) {
        File inbox = UpdateApkProvider.inboxDir(context);
        File[] files = inbox.listFiles();
        if (files == null) {
            return;
        }
        for (File f : files) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
    }
}
