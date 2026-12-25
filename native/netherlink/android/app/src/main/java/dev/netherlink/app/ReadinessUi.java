package dev.netherlink.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.net.Uri;
import android.provider.Settings;

import dev.netherlink.R;
import dev.netherlink.agent.Readiness;

/** 就绪条件在界面上的呈现：图标、文案与修复入口（跳转到对应的系统设置页）。 */
final class ReadinessUi {
    final int icon;
    final String title;
    final String okText;
    final String missingText;

    private ReadinessUi(int icon, String title, String okText, String missingText) {
        this.icon = icon;
        this.title = title;
        this.okText = okText;
        this.missingText = missingText;
    }

    static ReadinessUi of(String id) {
        switch (id) {
            case Readiness.RUNTIME:
                return new ReadinessUi(R.drawable.ic_cube, "游戏运行时", "已检测到《我的世界测试版》", "需安装《我的世界测试版》");
            case Readiness.OVERLAY:
                return new ReadinessUi(R.drawable.ic_layers, "悬浮窗与后台启动", "允许在后台响应电脑端启动请求",
                        "开启“显示在其他应用上层”以支持远程自动启动游戏");
            case Readiness.BATTERY:
                return new ReadinessUi(R.drawable.ic_battery, "忽略电池优化", "后台连接稳定运行",
                        "允许后台无限制运行，防止锁屏或切后台时断连");
            case Readiness.NOTIFICATIONS:
                return new ReadinessUi(R.drawable.ic_bell, "状态栏通知", "显示实时连接状态", "开启通知以在状态栏显示连接与快捷停止按钮");
            case Readiness.SCREEN_LOCK:
                return new ReadinessUi(R.drawable.ic_lock, "屏幕常亮", "游戏画面可随时显示", "测试时建议保持解锁状态");
            default:
                return new ReadinessUi(R.drawable.ic_help, id, "", "");
        }
    }

    String describe(String state) {
        return "ok".equals(state) ? okText : missingText;
    }

    /** 打开能修复这一项的系统页面；返回是否有可用的入口。runtime 由调用方处理（进入确认流程）。 */
    static boolean fix(Activity activity, String id) {
        Uri packageUri = Uri.parse("package:" + activity.getPackageName());
        switch (id) {
            case Readiness.OVERLAY:
                return start(activity, new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, packageUri));
            case Readiness.BATTERY:
                return start(activity, new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri))
                        || start(activity, new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            case Readiness.NOTIFICATIONS:
                return start(activity, new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()));
            case Readiness.SCREEN_LOCK:
                return start(activity, new Intent(Settings.ACTION_SECURITY_SETTINGS));
            default:
                return false;
        }
    }

    static void openAutostart(Activity activity) {
        for (ComponentName component : AUTOSTART_PAGES) {
            if (start(activity, new Intent().setComponent(component))) {
                return;
            }
        }
        start(activity, new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + activity.getPackageName())));
    }

    private static final ComponentName[] AUTOSTART_PAGES = {
            new ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            new ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            new ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            new ComponentName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"),
            new ComponentName("com.oplus.safecenter", "com.oplus.safecenter.startupapp.StartupAppListActivity"),
            new ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
    };

    private static boolean start(Activity activity, Intent intent) {
        try {
            activity.startActivity(intent);
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            return false;
        }
    }
}
