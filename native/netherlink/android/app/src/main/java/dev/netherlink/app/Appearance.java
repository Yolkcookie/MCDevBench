package dev.netherlink.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.Configuration;

/**
 * MCDevBench 外观主题偏好管理（支持跟随系统、明亮模式、暗黑模式零延迟切换）。
 */
public final class Appearance {
    public static final int THEME_SYSTEM = 0;
    public static final int THEME_LIGHT = 1;
    public static final int THEME_DARK = 2;

    private static final String PREFS = "appearance";
    private static final String KEY_THEME = "theme";

    private static int generation;

    private Appearance() {}

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static int theme(Context context) {
        int value = prefs(context).getInt(KEY_THEME, THEME_SYSTEM);
        return (value >= THEME_SYSTEM && value <= THEME_DARK) ? value : THEME_SYSTEM;
    }

    /**
     * 解析当前生效是否为暗黑模式：显式选择明亮/暗黑时立即生效，跟随系统时读取系统当前夜间标志。
     */
    public static boolean isDark(Context context) {
        int t = theme(context);
        if (t == THEME_DARK) {
            return true;
        }
        if (t == THEME_LIGHT) {
            return false;
        }
        Configuration sysConfig = context.getApplicationContext().getResources().getConfiguration();
        return (sysConfig.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    public static void setTheme(Context context, int theme) {
        if (theme == theme(context)) {
            return;
        }
        prefs(context).edit().putInt(KEY_THEME, theme).apply();
        generation++;
    }

    /**
     * 将外观偏好恢复为出厂默认值（跟随系统）。
     */
    public static void resetDefaults(Context context) {
        prefs(context).edit()
                .putInt(KEY_THEME, THEME_SYSTEM)
                .apply();
        generation++;
    }

    static int generation() {
        return generation;
    }

    static Context wrap(Context base) {
        int t = theme(base);
        if (t == THEME_SYSTEM) {
            return base;
        }
        int targetNight = (t == THEME_DARK) ? Configuration.UI_MODE_NIGHT_YES : Configuration.UI_MODE_NIGHT_NO;
        Configuration current = base.getResources().getConfiguration();
        if ((current.uiMode & Configuration.UI_MODE_NIGHT_MASK) == targetNight) {
            return base;
        }
        Configuration configuration = new Configuration(current);
        configuration.uiMode = (configuration.uiMode & ~Configuration.UI_MODE_NIGHT_MASK) | targetNight;
        return base.createConfigurationContext(configuration);
    }
}
