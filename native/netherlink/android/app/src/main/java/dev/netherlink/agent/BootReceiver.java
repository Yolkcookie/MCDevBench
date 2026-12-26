package dev.netherlink.agent;

import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;

import java.io.File;
import java.io.IOException;

import dev.netherlink.app.Onboarding;
import dev.netherlink.app.scan.PcFinder;
import dev.netherlink.runtime.DevRuntime;

/** 组件启用状态代表开机自启开关；安卓模拟器环境默认自动开启开机自启，真机默认关闭（由用户或 ADB 显式开启）。 */
public final class BootReceiver extends BroadcastReceiver {
    private static final String USER_DISABLED_FLAG = "boot-autostart-disabled.flag";

    public static boolean isEnabled(Context context) {
        return context.getPackageManager().getComponentEnabledSetting(new ComponentName(context, BootReceiver.class))
                == PackageManager.COMPONENT_ENABLED_STATE_ENABLED;
    }

    public static void setEnabled(Context context, boolean enabled) {
        setEnabledInternal(context, enabled, true);
    }

    /** 在安卓模拟器中若用户未手动关闭过自启，自动将 BootReceiver 设为开机自启。 */
    public static void ensureEnabledOnEmulator(Context context) {
        if (!PcFinder.isEmulator()) {
            return;
        }
        File disabledFlag = new File(context.getFilesDir(), USER_DISABLED_FLAG);
        if (disabledFlag.isFile()) {
            return;
        }
        if (!isEnabled(context)) {
            try {
                setEnabledInternal(context, true, false);
            } catch (Throwable error) {
                Log.w("NetherLink", "Cannot auto-enable BootReceiver on emulator", error);
            }
        }
    }

    private static void setEnabledInternal(Context context, boolean enabled, boolean recordUserChoice) {
        if (recordUserChoice) {
            File disabledFlag = new File(context.getFilesDir(), USER_DISABLED_FLAG);
            if (enabled) {
                //noinspection ResultOfMethodCallIgnored
                disabledFlag.delete();
            } else {
                try {
                    //noinspection ResultOfMethodCallIgnored
                    disabledFlag.createNewFile();
                } catch (IOException ignored) {
                    // ignore
                }
            }
        }
        // 在工作线程同步落盘，避免用户切换后马上重启时丢失选择。
        int flags = PackageManager.DONT_KILL_APP;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            flags |= PackageManager.SYNCHRONOUS;
        }
        context.getPackageManager().setComponentEnabledSetting(new ComponentName(context, BootReceiver.class),
                enabled ? PackageManager.COMPONENT_ENABLED_STATE_ENABLED : PackageManager.COMPONENT_ENABLED_STATE_DEFAULT,
                flags);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action) && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }
        boolean onEmulator = PcFinder.isEmulator();
        if (onEmulator) {
            Onboarding.markDone(context);
            DevRuntime.enableAutoConfirm(context);
            ensureEnabledOnEmulator(context);
        }
        if (!isEnabled(context)) {
            return;
        }
        if (!onEmulator && !AgentController.hasSavedPc(context)) {
            return;
        }
        try {
            Log.i("NetherLink", "agent autostart: " + action + " (emulator=" + onEmulator + ")");
            AgentService.start(context, new Intent(AgentService.ACTION_START));
        } catch (IllegalStateException | SecurityException error) {
            Log.w("NetherLink", "Cannot auto-connect; open NetherLink to retry", error);
        }
    }
}
