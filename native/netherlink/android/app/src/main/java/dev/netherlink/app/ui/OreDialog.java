package dev.netherlink.app.ui;

import android.app.Activity;
import android.app.Dialog;
import android.graphics.drawable.ColorDrawable;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * VS Code 同款现代圆角扁平模态对话框。
 */
public final class OreDialog {
    private OreDialog() {}

    public static Dialog show(
            Activity activity,
            Ui ui,
            CharSequence title,
            CharSequence message,
            CharSequence negativeText,
            Runnable onNegative,
            CharSequence positiveText,
            boolean dangerPositive,
            Runnable onPositive
    ) {
        if (activity == null || ui == null || activity.isFinishing() || activity.isDestroyed()) {
            return null;
        }
        Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        Palette p = ui.palette;

        LinearLayout shell = ui.column();
        shell.setBackground(ui.roundedBox(p.surface, 10f, p.border, 1f));

        // 1. 标题栏
        LinearLayout header = ui.row();
        header.setPadding(ui.dp(18), ui.dp(15), ui.dp(18), ui.dp(12));
        TextView titleView = ui.text(title, 16.5f, p.text, true);
        header.addView(titleView, Ui.weight());
        shell.addView(header, Ui.fill());

        shell.addView(ui.divider());

        // 2. 正文滚动区
        ScrollView bodyScroll = new ScrollView(activity);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(18), ui.dp(14), ui.dp(18), ui.dp(16));
        TextView msgView = ui.body(message);
        msgView.setTextColor(p.text);
        msgView.setLineSpacing(0, 1.28f);
        body.addView(msgView, Ui.fill());
        bodyScroll.addView(body);
        shell.addView(bodyScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        shell.addView(ui.divider());

        // 3. 底部按钮栏
        LinearLayout actions = ui.row();
        actions.setPadding(ui.dp(14), ui.dp(11), ui.dp(14), ui.dp(13));
        actions.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);

        if (negativeText != null && negativeText.length() > 0) {
            TextView negBtn = ui.button(negativeText, Ui.ButtonStyle.TONAL, v -> {
                dialog.dismiss();
                if (onNegative != null) {
                    onNegative.run();
                }
            });
            actions.addView(negBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }

        if (positiveText != null && positiveText.length() > 0) {
            TextView posBtn = dangerPositive
                    ? ui.dangerButton(positiveText, v -> {
                        dialog.dismiss();
                        if (onPositive != null) {
                            onPositive.run();
                        }
                    })
                    : ui.button(positiveText, Ui.ButtonStyle.FILLED, v -> {
                        dialog.dismiss();
                        if (onPositive != null) {
                            onPositive.run();
                        }
                    });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            if (negativeText != null && negativeText.length() > 0) {
                lp.setMarginStart(ui.dp(10));
            }
            actions.addView(posBtn, lp);
        }

        shell.addView(actions, Ui.fill());

        dialog.setContentView(shell);
        Window win = dialog.getWindow();
        if (win != null) {
            win.setBackgroundDrawable(new ColorDrawable(0x00000000));
            int screenW = activity.getResources().getDisplayMetrics().widthPixels;
            int maxW = Math.min(screenW - ui.dp(36), ui.dp(380));
            win.setLayout(maxW, WindowManager.LayoutParams.WRAP_CONTENT);
            win.setDimAmount(p.dark ? 0.6f : 0.4f);
            win.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        }
        try {
            dialog.show();
        } catch (WindowManager.BadTokenException ignored) {
            return null;
        }
        return dialog;
    }
}
