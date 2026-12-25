package dev.netherlink.app.ui;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.StateListDrawable;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import dev.netherlink.R;

/**
 * MCDevBench 手机端 VS Code 同款现代扁平界面组件库（零 AndroidX 依赖，安全兼容 :game 类加载隔离）。
 * - 统一采用 6dp/8dp 精致小圆角 + 1dp 低对比度细描边 + #0078D4 焦点蓝；
 * - 自适应跟随系统 / 明亮模式 / 暗黑模式。
 */
public final class Ui {
    public enum ButtonStyle { FILLED, TONAL, OUTLINED, TEXT, DANGER }

    public static final Typeface MEDIUM = Typeface.create("sans-serif-medium", Typeface.NORMAL);
    public static final Typeface BOLD = Typeface.create("sans-serif", Typeface.BOLD);
    public static final Typeface REGULAR = Typeface.create("sans-serif", Typeface.NORMAL);
    public static final Typeface MONO = Typeface.MONOSPACE;

    public final Context context;
    public final Palette palette;

    public Ui(Context context, Palette palette) {
        this.context = context;
        this.palette = palette;
    }

    public int dp(float value) {
        return Math.max(1, Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value,
                context.getResources().getDisplayMetrics())));
    }

    public int dpZero(float value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value,
                context.getResources().getDisplayMetrics()));
    }

    // ---- 布局 ----------------------------------------------------------------

    public LinearLayout column() {
        LinearLayout layout = new LinearLayout(context);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    public LinearLayout row() {
        LinearLayout layout = new LinearLayout(context);
        layout.setOrientation(LinearLayout.HORIZONTAL);
        layout.setGravity(Gravity.CENTER_VERTICAL);
        return layout;
    }

    public static LinearLayout.LayoutParams wrap() {
        return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    public static LinearLayout.LayoutParams fill() {
        return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    public static LinearLayout.LayoutParams weight() {
        return new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
    }

    public LinearLayout.LayoutParams top(LinearLayout.LayoutParams params, float marginDp) {
        params.topMargin = dpZero(marginDp);
        return params;
    }

    public LinearLayout.LayoutParams start(LinearLayout.LayoutParams params, float marginDp) {
        params.setMarginStart(dpZero(marginDp));
        return params;
    }

    public View space(float heightDp) {
        final int h = dpZero(heightDp);
        View view = new View(context) {
            @Override
            protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
                setMeasuredDimension(1, h);
            }
        };
        view.setLayoutParams(new LinearLayout.LayoutParams(1, h));
        return view;
    }

    /** VS Code 现代 1dp 细分割线（内置 onMeasure 锁定 1dp 高度，防止被外部 WRAP_CONTENT 撑满屏幕）。 */
    public View divider() {
        final int h = dp(1);
        View line = new View(context) {
            @Override
            protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
                setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), h);
            }
        };
        line.setBackgroundColor(palette.border);
        line.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, h));
        return line;
    }

    // ---- 文字 ----------------------------------------------------------------

    public TextView text(CharSequence value, float sp, int color, boolean medium) {
        TextView view = new TextView(context);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        view.setTypeface(medium ? MEDIUM : REGULAR);
        view.setIncludeFontPadding(false);
        view.setLineSpacing(0, 1.18f);
        return view;
    }

    public TextView display(CharSequence value) {
        TextView view = text(value, 19.5f, palette.text, true);
        view.setTypeface(BOLD);
        return view;
    }

    public TextView monoText(CharSequence value, float sp, int color) {
        TextView view = text(value, sp, color, false);
        view.setTypeface(MONO);
        return view;
    }

    public TextView title(CharSequence value) {
        return text(value, 15.5f, palette.text, true);
    }

    public TextView body(CharSequence value) {
        return text(value, 14f, palette.textSecondary, false);
    }

    public TextView caption(CharSequence value) {
        TextView view = text(value, 12.5f, palette.textSecondary, false);
        view.setLineSpacing(0, 1.2f);
        return view;
    }

    public TextView label(CharSequence value) {
        TextView view = text(value, 12f, palette.textTertiary, true);
        view.setLetterSpacing(0.02f);
        return view;
    }

    public static TextView singleLine(TextView view) {
        view.setSingleLine(true);
        view.setEllipsize(TextUtils.TruncateAt.END);
        return view;
    }

    // ---- VS Code 现代圆角扁平容器与输入框 ------------------------------------

    public GradientDrawable roundedBox(int fillColor, float radiusDp, int strokeColor, float strokeDp) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(fillColor);
        d.setCornerRadius(dpZero(radiusDp));
        if (strokeDp > 0 && strokeColor != 0) {
            d.setStroke(dp(strokeDp), strokeColor);
        }
        return d;
    }

    /** VS Code 侧边栏分组卡片（8dp 圆角 + 1dp 细描边）。 */
    public LinearLayout card() {
        LinearLayout card = column();
        card.setBackground(roundedBox(palette.surface, 8f, palette.border, 1f));
        card.setPadding(dp(15), dp(14), dp(15), dp(15));
        return card;
    }

    /** VS Code 内嵌文本/代码框（6dp 圆角 + 1dp 细描边）。 */
    public LinearLayout insetBox() {
        LinearLayout box = column();
        box.setBackground(roundedBox(palette.surfaceInset, 6f, palette.outline, 1f));
        box.setPadding(dp(12), dp(10), dp(12), dp(10));
        return box;
    }

    /** VS Code 输入框背景：失焦 1dp 细灰边，聚焦 1.5dp #0078D4 蓝色高亮框。 */
    public Drawable inputDrawable() {
        StateListDrawable states = new StateListDrawable();
        states.addState(
                new int[]{android.R.attr.state_focused},
                roundedBox(palette.surfaceInset, 6f, palette.accent, 1.5f)
        );
        states.addState(
                new int[]{},
                roundedBox(palette.surfaceInset, 6f, palette.outline, 1f)
        );
        return states;
    }

    /** 语义状态提示横幅。 */
    public LinearLayout banner(int iconRes, int iconColor, int bgColor, CharSequence message) {
        LinearLayout row = row();
        row.setBackground(roundedBox(bgColor, 6f, Palette.alpha(iconColor, 0.32f), 1f));
        row.setPadding(dp(12), dp(10), dp(12), dp(10));
        row.addView(icon(iconRes, 18, iconColor));
        TextView msg = text(message, 13f, palette.text, false);
        row.addView(msg, start(weight(), 10));
        return row;
    }

    /** 子页面顶栏（带现代扁平圆角返回按钮与底部 1dp 细分割线）。 */
    public LinearLayout topBar(CharSequence titleText, Runnable onBack, View... actions) {
        LinearLayout wrapper = column();
        wrapper.setBackgroundColor(palette.headerBg);

        LinearLayout bar = row();
        bar.setPadding(dp(10), dp(8), dp(12), dp(8));
        if (onBack != null) {
            FrameLayout backBtn = iconButton(R.drawable.ic_arrow_left, "返回", 40, 20, v -> onBack.run());
            bar.addView(backBtn);
        }
        TextView titleView = text(titleText, 17f, palette.text, true);
        bar.addView(titleView, start(weight(), onBack != null ? 10 : 6));
        if (actions != null) {
            for (View act : actions) {
                if (act != null) {
                    bar.addView(act, start(wrap(), 8));
                }
            }
        }
        wrapper.addView(bar, fill());
        wrapper.addView(divider(), fill());
        return wrapper;
    }

    public Drawable rippleMask(float radiusDp) {
        return new RippleDrawable(
                ColorStateList.valueOf(palette.ripple),
                null,
                roundedBox(0xFFFFFFFF, radiusDp, 0, 0)
        );
    }

    // ---- 图标与状态徽标 ------------------------------------------------------

    public ImageView icon(int resource, float sizeDp, int color) {
        ImageView view = new ImageView(context);
        view.setImageResource(resource);
        view.setImageTintList(ColorStateList.valueOf(color));
        view.setLayoutParams(new LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp)));
        return view;
    }

    /** VS Code 风格圆角图标底座（8dp 圆角）。 */
    public FrameLayout badge(int resource, int background, int foreground) {
        FrameLayout frame = new FrameLayout(context);
        frame.setBackground(roundedBox(background, 8f, Palette.alpha(foreground, 0.16f), 1f));
        ImageView icon = new ImageView(context);
        icon.setImageResource(resource);
        icon.setImageTintList(ColorStateList.valueOf(foreground));
        frame.addView(icon, new FrameLayout.LayoutParams(dp(20), dp(20), Gravity.CENTER));
        frame.setLayoutParams(new LinearLayout.LayoutParams(dp(40), dp(40)));
        return frame;
    }

    /** VS Code 风格方形微圆角状态标签（4dp 圆角）。 */
    public TextView pill(CharSequence value, int background, int foreground) {
        TextView view = text(value, 11.5f, foreground, true);
        view.setBackground(roundedBox(background, 4f, Palette.alpha(foreground, 0.22f), 1f));
        view.setPadding(dp(8), dp(3.5f), dp(8), dp(3.5f));
        view.setGravity(Gravity.CENTER);
        return view;
    }

    public ProgressBar spinner(float sizeDp, int color) {
        ProgressBar bar = new ProgressBar(context);
        bar.setIndeterminate(true);
        bar.setIndeterminateTintList(ColorStateList.valueOf(color));
        bar.setLayoutParams(new LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp)));
        return bar;
    }

    // ---- VS Code 现代扁平按钮 ------------------------------------------------

    private Drawable buildModernButtonDrawable(ButtonStyle style, float radiusDp) {
        int normalFill;
        int pressedFill;
        int strokeColor = 0;
        switch (style) {
            case FILLED:
                normalFill = palette.accent;
                pressedFill = palette.accentPressed;
                break;
            case DANGER:
                normalFill = palette.dangerBtn;
                pressedFill = palette.dangerPressed;
                break;
            case TEXT:
                normalFill = 0x00000000;
                pressedFill = palette.surfaceHigh;
                break;
            case TONAL:
            case OUTLINED:
            default:
                normalFill = palette.btnSurface;
                pressedFill = palette.btnPressed;
                strokeColor = palette.outline;
                break;
        }
        StateListDrawable content = new StateListDrawable();
        content.addState(new int[]{android.R.attr.state_pressed}, roundedBox(pressedFill, radiusDp, strokeColor, strokeColor != 0 ? 1f : 0f));
        content.addState(new int[]{}, roundedBox(normalFill, radiusDp, strokeColor, strokeColor != 0 ? 1f : 0f));

        int rippleColor = (style == ButtonStyle.FILLED || style == ButtonStyle.DANGER) ? 0x26FFFFFF : palette.ripple;
        return new RippleDrawable(
                ColorStateList.valueOf(rippleColor),
                content,
                roundedBox(0xFFFFFFFF, radiusDp, 0, 0)
        );
    }

    public TextView button(CharSequence value, ButtonStyle style, View.OnClickListener onClick) {
        int textColor;
        switch (style) {
            case FILLED:
            case DANGER:
                textColor = 0xFFFFFFFF;
                break;
            default:
                textColor = palette.btnText;
                break;
        }
        TextView view = text(value, 13.5f, textColor, true);
        view.setGravity(Gravity.CENTER);
        view.setMinHeight(dp(40));
        view.setPadding(dp(16), dp(8), dp(16), dp(8));
        view.setBackground(buildModernButtonDrawable(style, 6f));
        view.setClickable(true);
        view.setFocusable(true);
        view.setOnClickListener(onClick);
        return view;
    }

    public TextView dangerButton(CharSequence value, View.OnClickListener onClick) {
        return button(value, ButtonStyle.DANGER, onClick);
    }

    public void setEnabled(TextView button, boolean enabled) {
        button.setEnabled(enabled);
        button.setAlpha(enabled ? 1f : 0.45f);
    }

    /** 现代扁平圆角图标按钮。 */
    public FrameLayout iconButton(int resource, String description, View.OnClickListener onClick) {
        return iconButton(resource, description, 40, 20, onClick);
    }

    public FrameLayout iconButton(int resource, String description, boolean ignoredBackSound, View.OnClickListener onClick) {
        return iconButton(resource, description, 40, 20, onClick);
    }

    public FrameLayout iconButton(int resource, String description, float boxSizeDp, float iconSizeDp,
                                  View.OnClickListener onClick) {
        FrameLayout frame = new FrameLayout(context);
        frame.setBackground(buildModernButtonDrawable(ButtonStyle.TONAL, 6f));
        frame.setClickable(true);
        frame.setFocusable(true);
        frame.setContentDescription(description);

        ImageView icon = new ImageView(context);
        icon.setImageResource(resource);
        icon.setImageTintList(ColorStateList.valueOf(palette.btnText));
        frame.addView(icon, new FrameLayout.LayoutParams(dp(iconSizeDp), dp(iconSizeDp), Gravity.CENTER));
        frame.setLayoutParams(new LinearLayout.LayoutParams(dp(boxSizeDp), dp(boxSizeDp)));
        frame.setOnClickListener(onClick);
        return frame;
    }

    // ---- VS Code 现代圆角胶囊拨动开关 (OreSwitch) ----------------------------

    public static final class OreSwitch extends View {
        public interface Listener {
            void onChanged(OreSwitch view, boolean checked);
        }

        private final Ui ui;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF rect = new RectF();
        private boolean checked;
        private Listener listener;

        OreSwitch(Ui ui, boolean initialChecked) {
            super(ui.context);
            this.ui = ui;
            this.checked = initialChecked;
            setClickable(true);
            setFocusable(true);
            setLayoutParams(new LinearLayout.LayoutParams(ui.dp(42), ui.dp(24)));
            setOnClickListener(v -> {
                if (!isEnabled()) {
                    return;
                }
                setChecked(!checked, true);
            });
        }

        @Override
        protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
            int desiredW = ui.dp(42);
            int desiredH = ui.dp(24);
            setMeasuredDimension(
                    resolveSize(desiredW, widthMeasureSpec),
                    resolveSize(desiredH, heightMeasureSpec)
            );
        }

        public boolean isChecked() {
            return checked;
        }

        public void setChecked(boolean next, boolean notify) {
            if (this.checked == next) {
                return;
            }
            this.checked = next;
            invalidate();
            if (notify && listener != null) {
                listener.onChanged(this, next);
            }
        }

        public void setOnCheckedChangeListener(Listener l) {
            this.listener = l;
        }

        @Override
        public void setEnabled(boolean enabled) {
            super.setEnabled(enabled);
            setAlpha(enabled ? 1f : 0.45f);
        }

        @Override
        protected void onDraw(Canvas canvas) {
            int w = getWidth();
            int h = getHeight();
            if (w <= 0 || h <= 0) {
                return;
            }
            Palette p = ui.palette;
            float stroke = ui.dp(1);
            float halfStroke = stroke / 2f;
            rect.set(halfStroke, halfStroke, w - halfStroke, h - halfStroke);
            float r = rect.height() / 2f;

            // 胶囊轨道
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(checked ? p.accent : p.surfaceHigh);
            canvas.drawRoundRect(rect, r, r, paint);

            if (!checked) {
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(stroke);
                paint.setColor(p.outline);
                canvas.drawRoundRect(rect, r, r, paint);
            }

            // 圆形滑块
            float pad = ui.dp(3);
            float thumbR = (h - pad * 2f) / 2f;
            float cx = checked ? (w - pad - thumbR) : (pad + thumbR);
            float cy = h / 2f;
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(checked ? 0xFFFFFFFF : (p.dark ? 0xFFD4D4D4 : 0xFFFFFFFF));
            canvas.drawCircle(cx, cy, thumbR, paint);

            if (!checked && !p.dark) {
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(stroke);
                paint.setColor(p.outline);
                canvas.drawCircle(cx, cy, thumbR, paint);
            }
        }
    }

    public OreSwitch oreSwitch(boolean checked, OreSwitch.Listener listener) {
        OreSwitch sw = new OreSwitch(this, checked);
        sw.setOnCheckedChangeListener(listener);
        return sw;
    }

    // ---- VS Code 现代圆角分段选择器 ------------------------------------------

    public LinearLayout segmented(String[] options, int selected, java.util.function.IntConsumer onSelect) {
        LinearLayout track = row();
        track.setBackground(roundedBox(palette.surfaceHigh, 6f, palette.border, 1f));
        track.setPadding(dp(3), dp(3), dp(3), dp(3));
        for (int index = 0; index < options.length; index++) {
            final int option = index;
            boolean active = index == selected;
            TextView item = text(options[index], 13f, active ? palette.onAccent : palette.textSecondary, active);
            item.setGravity(Gravity.CENTER);
            item.setMinHeight(dp(34));
            item.setPadding(dp(8), dp(5), dp(8), dp(5));
            if (active) {
                item.setBackground(roundedBox(palette.accent, 4.5f, 0, 0));
            } else {
                item.setBackground(rippleMask(4.5f));
            }
            item.setClickable(true);
            item.setFocusable(true);
            item.setOnClickListener(v -> {
                if (option != selected && onSelect != null) {
                    onSelect.accept(option);
                }
            });
            track.addView(item, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }
        return track;
    }

    // ---- 紧凑现代列表行 ------------------------------------------------------

    public LinearLayout listRow(int iconRes, int iconColor, CharSequence title, CharSequence subtitle, View trailing,
                                View.OnClickListener onClick) {
        LinearLayout row = row();
        row.setPadding(dp(8), dp(9), dp(8), dp(9));
        row.setMinimumHeight(dp(48));
        row.addView(icon(iconRes, 20, iconColor));
        LinearLayout texts = column();
        TextView titleView = text(title, 14.5f, palette.text, true);
        texts.addView(titleView);
        if (subtitle != null && subtitle.length() > 0) {
            TextView sub = caption(subtitle);
            texts.addView(sub, top(fill(), 2));
        }
        row.addView(texts, start(weight(), 12));
        if (trailing != null) {
            ViewGroup.LayoutParams existing = trailing.getLayoutParams();
            LinearLayout.LayoutParams lp;
            if (existing != null && existing.width > 0 && existing.height > 0) {
                lp = new LinearLayout.LayoutParams(existing.width, existing.height);
            } else {
                lp = wrap();
            }
            row.addView(trailing, start(lp, 10));
        } else if (onClick != null) {
            ImageView chevron = icon(R.drawable.ic_chevron_right, 18, palette.textTertiary);
            row.addView(chevron, start(new LinearLayout.LayoutParams(dp(18), dp(18)), 8));
        }
        if (onClick != null) {
            row.setBackground(rippleMask(6f));
            row.setClickable(true);
            row.setFocusable(true);
            row.setOnClickListener(onClick);
        }
        return row;
    }

    public static ColorDrawable solid(int color) {
        return new ColorDrawable(color);
    }
}
