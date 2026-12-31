package dev.netherlink.agent;

import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioManager;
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
    private static final String USER_MUTED_FLAG = "emulator-user-muted.flag";

    public static boolean isUserMutedOnEmulator(Context context) {
        return new File(context.getFilesDir(), USER_MUTED_FLAG).isFile();
    }

    public static void setUserMutedOnEmulator(Context context, boolean muted) {
        if (!PcFinder.isEmulator()) {
            return;
        }
        File flag = new File(context.getFilesDir(), USER_MUTED_FLAG);
        if (muted) {
            try {
                //noinspection ResultOfMethodCallIgnored
                flag.createNewFile();
            } catch (IOException ignored) {
            }
            try {
                AudioManager am = context.getSystemService(AudioManager.class);
                if (am != null && !am.isVolumeFixed()) {
                    am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_MUTE, 0);
                }
            } catch (Throwable ignored) {
            }
        } else {
            //noinspection ResultOfMethodCallIgnored
            flag.delete();
            applySilentSystemAudioOnEmulator(context);
        }
    }

    public static boolean isEnabled(Context context) {
        return context.getPackageManager().getComponentEnabledSetting(new ComponentName(context, BootReceiver.class))
                == PackageManager.COMPONENT_ENABLED_STATE_ENABLED;
    }

    public static void setEnabled(Context context, boolean enabled) {
        setEnabledInternal(context, enabled, true);
    }

    /**
     * 在安卓模拟器中保障游戏媒体音轨（STREAM_MUSIC）解除静音并以饱满增益输出，
     * 同时恢复 RINGER_MODE_NORMAL（避免 STREAM_SYSTEM/STREAM_RING 置 0 触发全局静音模式导致引擎跟随静音），
     * 系统点击/锁屏/充电等打扰提示音统一由 Settings 系统开关与静音通知渠道关闭。
     */
    public static void applySilentSystemAudioOnEmulator(Context context) {
        if (!PcFinder.isEmulator()) {
            return;
        }
        try {
            AudioManager am = context.getSystemService(AudioManager.class);
            if (am == null || am.isVolumeFixed()) {
                return;
            }
            try {
                if (am.getRingerMode() != AudioManager.RINGER_MODE_NORMAL) {
                    am.setRingerMode(AudioManager.RINGER_MODE_NORMAL);
                }
            } catch (Throwable ignored) {
                // ignore DND policy restrictions
            }
            int[] unmuteStreams = new int[] {
                    AudioManager.STREAM_RING,
                    AudioManager.STREAM_SYSTEM,
                    AudioManager.STREAM_NOTIFICATION,
            };
            for (int stream : unmuteStreams) {
                try {
                    am.adjustStreamVolume(stream, AudioManager.ADJUST_UNMUTE, 0);
                    if (am.getStreamVolume(stream) <= 0 && am.getStreamMaxVolume(stream) > 0) {
                        am.setStreamVolume(stream, 1, 0);
                    }
                } catch (Throwable ignored) {
                    // ignore individual stream policy errors
                }
            }
            try {
                am.adjustStreamVolume(AudioManager.STREAM_ALARM, AudioManager.ADJUST_MUTE, 0);
            } catch (Throwable ignored) {
                // ignore
            }
            try {
                if (isUserMutedOnEmulator(context)) {
                    am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_MUTE, 0);
                    return;
                }
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, 0);
                int maxMusic = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
                int curMusic = am.getStreamVolume(AudioManager.STREAM_MUSIC);
                File volInitFlag = new File(context.getFilesDir(), "emulator-music-vol-v2.flag");
                boolean firstInit = !volInitFlag.isFile();
                if (maxMusic > 0 && (curMusic <= 0 || firstInit)) {
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, maxMusic, 0);
                }
                if (firstInit) {
                    //noinspection ResultOfMethodCallIgnored
                    volInitFlag.createNewFile();
                }
            } catch (Throwable ignored) {
                // ignore
            }
        } catch (Throwable error) {
            Log.w("NetherLink", "Cannot configure emulator audio streams", error);
        }
    }

    /** 在安卓模拟器中若用户未手动关闭过自启，自动将 BootReceiver 设为开机自启。 */
    public static void ensureEnabledOnEmulator(Context context) {
        if (!PcFinder.isEmulator()) {
            return;
        }
        applySilentSystemAudioOnEmulator(context);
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
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)) {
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
