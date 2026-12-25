package dev.netherlink.app;

import android.app.Activity;
import android.view.View;
import android.view.Window;

import dev.netherlink.app.ui.Palette;

/** 各页面共用的状态栏与导航栏设置（自动适配 VS Code 明亮与暗黑双模式）。 */
final class Screens {
    private Screens() {}

    @SuppressWarnings("deprecation")
    static void applyWindow(Activity activity, Palette palette) {
        Window window = activity.getWindow();
        window.setStatusBarColor(palette.headerBg);
        window.setNavigationBarColor(palette.background);
        window.getDecorView().setBackgroundColor(palette.background);
        int flags = window.getDecorView().getSystemUiVisibility();
        int lightMask = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        if (palette.dark) {
            flags &= ~lightMask;
        } else {
            flags |= lightMask;
        }
        window.getDecorView().setSystemUiVisibility(flags);
    }
}
