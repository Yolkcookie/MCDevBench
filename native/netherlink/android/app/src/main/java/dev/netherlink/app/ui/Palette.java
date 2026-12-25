package dev.netherlink.app.ui;

import android.content.Context;
import android.graphics.Color;

import dev.netherlink.app.Appearance;

/**
 * MCDevBench 手机端 VS Code Modern 同款明暗双色调色板。
 * 1:1 对齐 VS Code Dark Modern (#181818 / #1F1F1F / #0078D4) 与 Light Modern (#F3F3F3 / #FFFFFF / #0078D4)。
 */
public final class Palette {
    public final boolean dark;

    // 页面与顶栏基底
    public final int background;
    public final int headerBg;

    // 卡片与控件细描边
    public final int border;
    public final int outline;

    // 卡片面板与输入框底色
    public final int surface;
    public final int surfaceHigh;
    public final int surfaceInset;

    // 文字层级
    public final int text;
    public final int textSecondary;
    public final int textTertiary;

    // 主操作色（VS Code 经典蓝 #0078D4）
    public final int accent;
    public final int accentPressed;
    public final int onAccent;
    public final int accentContainer;
    public final int onAccentContainer;

    // 次级扁平按钮
    public final int btnSurface;
    public final int btnPressed;
    public final int btnText;

    // 危险操作按钮
    public final int dangerBtn;
    public final int dangerPressed;

    // 语义状态色
    public final int success;
    public final int successContainer;
    public final int warning;
    public final int warningContainer;
    public final int danger;
    public final int dangerContainer;
    public final int ripple;
    public final int shadow;
    public final int cardStroke;

    private Palette(Context context) {
        dark = Appearance.isDark(context);

        background = dark ? 0xFF181818 : 0xFFF3F3F3;
        headerBg = dark ? 0xFF1F1F1F : 0xFFF8F8F8;

        border = dark ? 0xFF2E2E2E : 0xFFE4E4E4;
        outline = dark ? 0xFF3A3A3A : 0xFFD0D0D0;

        surface = dark ? 0xFF222222 : 0xFFFFFFFF;
        surfaceHigh = dark ? 0xFF2B2D2E : 0xFFEFEFEF;
        surfaceInset = dark ? 0xFF1A1A1A : 0xFFFFFFFF;

        text = dark ? 0xFFE6E6E6 : 0xFF1F1F1F;
        textSecondary = dark ? 0xFF9D9D9D : 0xFF616161;
        textTertiary = dark ? 0xFF757575 : 0xFF8A8A8A;

        accent = 0xFF0078D4;
        accentPressed = dark ? 0xFF026EC1 : 0xFF005FB8;
        onAccent = 0xFFFFFFFF;
        accentContainer = dark ? 0xFF132C44 : 0xFFE5F1FB;
        onAccentContainer = dark ? 0xFF4DA3FF : 0xFF0066B8;

        btnSurface = dark ? 0xFF2B2B2B : 0xFFF3F3F3;
        btnPressed = dark ? 0xFF363636 : 0xFFE5E5E5;
        btnText = dark ? 0xFFE0E0E0 : 0xFF242424;

        dangerBtn = 0xFFC42B1C;
        dangerPressed = 0xFFA82315;

        success = dark ? 0xFF3FB950 : 0xFF1A7F37;
        successContainer = dark ? 0xFF152C1B : 0xFFE4F6E8;
        warning = dark ? 0xFFD29922 : 0xFF9A6700;
        warningContainer = dark ? 0xFF2F2512 : 0xFFFFF4CE;
        danger = dark ? 0xFFF85149 : 0xFFCF222E;
        dangerContainer = dark ? 0xFF35191A : 0xFFFFECEB;

        ripple = dark ? 0x1FFFFFFF : 0x14000000;
        shadow = 0xFF000000;
        cardStroke = border;
    }

    public static Palette of(Context context) {
        return new Palette(context);
    }

    public static int alpha(int color, float alpha) {
        return Color.argb(Math.round(Color.alpha(color) * alpha), Color.red(color), Color.green(color), Color.blue(color));
    }
}
