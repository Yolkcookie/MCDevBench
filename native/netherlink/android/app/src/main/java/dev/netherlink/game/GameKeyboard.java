package dev.netherlink.game;

import android.app.Activity;
import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.Editable;
import android.text.InputType;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;

import org.json.JSONObject;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * :game 进程内的物理键盘与跨端远程键盘/文本输入桥接器。
 *
 * 解决两类核心问题：
 * 1. dev 版 MainActivity.dispatchKeyEvent 一律先调用 nativeKeyHandler(keyCode, action, source) 并直接 return true，
 *    导致聊天框打开（textInputWidget 可见）时物理键盘与远程 KeyEvent 被提前吞掉，无法到达 AppCompatEditText；
 * 2. 提供低延迟远程按键流（op="key"）与任意 Unicode/中文/长指令文本流（op="text"），并通过 NLSV 帧头实时同步编辑态。
 */
final class GameKeyboard {
    private static final long LIVE_KEY_WATCHDOG_MS = 15_000L;
    private static final long SHOW_KEYBOARD_GRACE_MS = 650L;
    private static final long QEMU_PULSE_DETECT_THRESHOLD_MS = 18L;
    private static final long QEMU_PULSE_LATCH_HOLD_MS = 95L;

    private static volatile Boolean cachedEmulatorFlag;
    private static volatile boolean keyboardRequested;
    private static volatile boolean keyboardMultiline;
    private static volatile long lastShowKeyboardUptimeMs;
    private static volatile String latestTopScreen = "";
    private static volatile boolean lastWasChatScreen;

    private static final Handler staticMainHandler = new Handler(Looper.getMainLooper());
    private static final Map<Integer, Long> physKeyDownWallMs = new HashMap<>();
    private static final Map<Integer, Runnable> physPulseLatchReleases = new HashMap<>();

    private static volatile boolean reflectionResolved;
    private static Field textInputWidgetField;
    private static Method nativeReturnKeyPressedMethod;
    private static Method nativeSendPressedMethod;
    private static Method nativeBackSpacePressedMethod;
    private static Method nativeBackPressedMethod;

    private static final Map<String, Integer> KEY_NAME_MAP = createKeyNameMap();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<Integer, Long> heldKeyDownTimes = new HashMap<>();
    private Activity heldActivity;
    private final Runnable liveKeyWatchdog = this::releaseAllOnUiThread;

    private static Map<String, Integer> createKeyNameMap() {
        Map<String, Integer> map = new HashMap<>(96);
        for (char c = 'a'; c <= 'z'; c++) {
            map.put(String.valueOf(c), KeyEvent.KEYCODE_A + (c - 'a'));
        }
        for (char d = '0'; d <= '9'; d++) {
            map.put(String.valueOf(d), KeyEvent.KEYCODE_0 + (d - '0'));
        }
        map.put("space", KeyEvent.KEYCODE_SPACE);
        map.put("enter", KeyEvent.KEYCODE_ENTER);
        map.put("return", KeyEvent.KEYCODE_ENTER);
        map.put("esc", KeyEvent.KEYCODE_ESCAPE);
        map.put("escape", KeyEvent.KEYCODE_ESCAPE);
        map.put("back", KeyEvent.KEYCODE_BACK);
        map.put("tab", KeyEvent.KEYCODE_TAB);
        map.put("backspace", KeyEvent.KEYCODE_DEL);
        map.put("delete", KeyEvent.KEYCODE_FORWARD_DEL);
        map.put("del", KeyEvent.KEYCODE_FORWARD_DEL);
        map.put("insert", KeyEvent.KEYCODE_INSERT);
        map.put("home", KeyEvent.KEYCODE_MOVE_HOME);
        map.put("end", KeyEvent.KEYCODE_MOVE_END);
        map.put("pageup", KeyEvent.KEYCODE_PAGE_UP);
        map.put("pagedown", KeyEvent.KEYCODE_PAGE_DOWN);

        map.put("up", KeyEvent.KEYCODE_DPAD_UP);
        map.put("down", KeyEvent.KEYCODE_DPAD_DOWN);
        map.put("left", KeyEvent.KEYCODE_DPAD_LEFT);
        map.put("right", KeyEvent.KEYCODE_DPAD_RIGHT);

        map.put("shift", KeyEvent.KEYCODE_SHIFT_LEFT);
        map.put("lshift", KeyEvent.KEYCODE_SHIFT_LEFT);
        map.put("rshift", KeyEvent.KEYCODE_SHIFT_RIGHT);
        map.put("ctrl", KeyEvent.KEYCODE_CTRL_LEFT);
        map.put("lctrl", KeyEvent.KEYCODE_CTRL_LEFT);
        map.put("rctrl", KeyEvent.KEYCODE_CTRL_RIGHT);
        map.put("alt", KeyEvent.KEYCODE_ALT_LEFT);
        map.put("lalt", KeyEvent.KEYCODE_ALT_LEFT);
        map.put("ralt", KeyEvent.KEYCODE_ALT_RIGHT);

        map.put("slash", KeyEvent.KEYCODE_SLASH);
        map.put("/", KeyEvent.KEYCODE_SLASH);
        map.put("minus", KeyEvent.KEYCODE_MINUS);
        map.put("-", KeyEvent.KEYCODE_MINUS);
        map.put("equals", KeyEvent.KEYCODE_EQUALS);
        map.put("equal", KeyEvent.KEYCODE_EQUALS);
        map.put("=", KeyEvent.KEYCODE_EQUALS);
        map.put("comma", KeyEvent.KEYCODE_COMMA);
        map.put(",", KeyEvent.KEYCODE_COMMA);
        map.put("period", KeyEvent.KEYCODE_PERIOD);
        map.put(".", KeyEvent.KEYCODE_PERIOD);
        map.put("semicolon", KeyEvent.KEYCODE_SEMICOLON);
        map.put(";", KeyEvent.KEYCODE_SEMICOLON);
        map.put("apostrophe", KeyEvent.KEYCODE_APOSTROPHE);
        map.put("quote", KeyEvent.KEYCODE_APOSTROPHE);
        map.put("'", KeyEvent.KEYCODE_APOSTROPHE);
        map.put("grave", KeyEvent.KEYCODE_GRAVE);
        map.put("backquote", KeyEvent.KEYCODE_GRAVE);
        map.put("`", KeyEvent.KEYCODE_GRAVE);
        map.put("lbracket", KeyEvent.KEYCODE_LEFT_BRACKET);
        map.put("[", KeyEvent.KEYCODE_LEFT_BRACKET);
        map.put("rbracket", KeyEvent.KEYCODE_RIGHT_BRACKET);
        map.put("]", KeyEvent.KEYCODE_RIGHT_BRACKET);
        map.put("backslash", KeyEvent.KEYCODE_BACKSLASH);
        map.put("\\", KeyEvent.KEYCODE_BACKSLASH);

        map.put("f1", KeyEvent.KEYCODE_F1);
        map.put("f2", KeyEvent.KEYCODE_F2);
        map.put("f3", KeyEvent.KEYCODE_F3);
        map.put("f4", KeyEvent.KEYCODE_F4);
        map.put("f5", KeyEvent.KEYCODE_F5);
        map.put("f6", KeyEvent.KEYCODE_F6);
        map.put("f7", KeyEvent.KEYCODE_F7);
        map.put("f8", KeyEvent.KEYCODE_F8);
        map.put("f9", KeyEvent.KEYCODE_F9);
        map.put("f10", KeyEvent.KEYCODE_F10);
        map.put("f11", KeyEvent.KEYCODE_F11);
        map.put("f12", KeyEvent.KEYCODE_F12);

        map.put("inventory", KeyEvent.KEYCODE_E);
        map.put("chat", KeyEvent.KEYCODE_T);
        map.put("command", KeyEvent.KEYCODE_SLASH);
        return map;
    }

    private static void ensureReflectionResolved(Activity activity) {
        if (reflectionResolved || activity == null) {
            return;
        }
        synchronized (GameKeyboard.class) {
            if (reflectionResolved) {
                return;
            }
            Class<?> cls = activity.getClass();
            while (cls != null && cls != Activity.class && cls != Object.class) {
                if ("com.mojang.minecraftpe.MainActivity".equals(cls.getName())) {
                    try {
                        Field f = cls.getDeclaredField("textInputWidget");
                        f.setAccessible(true);
                        textInputWidgetField = f;
                    } catch (Throwable ignored) {
                    }
                    try {
                        Method m = cls.getDeclaredMethod("nativeReturnKeyPressed");
                        m.setAccessible(true);
                        nativeReturnKeyPressedMethod = m;
                    } catch (Throwable ignored) {
                    }
                    try {
                        Method m = cls.getDeclaredMethod("nativeSendPressed");
                        m.setAccessible(true);
                        nativeSendPressedMethod = m;
                    } catch (Throwable ignored) {
                    }
                    try {
                        Method m = cls.getDeclaredMethod("nativeBackSpacePressed");
                        m.setAccessible(true);
                        nativeBackSpacePressedMethod = m;
                    } catch (Throwable ignored) {
                    }
                    try {
                        Method m = cls.getDeclaredMethod("nativeBackPressed");
                        m.setAccessible(true);
                        nativeBackPressedMethod = m;
                    } catch (Throwable ignored) {
                    }
                    break;
                }
                cls = cls.getSuperclass();
            }
            reflectionResolved = true;
        }
    }

    private static EditText getTextInputWidget(Activity activity) {
        if (activity == null) {
            return null;
        }
        ensureReflectionResolved(activity);
        Field field = textInputWidgetField;
        if (field == null) {
            return null;
        }
        try {
            Object obj = field.get(activity);
            if (obj instanceof EditText) {
                return (EditText) obj;
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    static boolean isRunningOnEmulator() {
        Boolean cached = cachedEmulatorFlag;
        if (cached != null) {
            return cached;
        }
        String hw = Build.HARDWARE != null ? Build.HARDWARE.toLowerCase(Locale.ROOT) : "";
        String fp = Build.FINGERPRINT != null ? Build.FINGERPRINT.toLowerCase(Locale.ROOT) : "";
        String prod = Build.PRODUCT != null ? Build.PRODUCT.toLowerCase(Locale.ROOT) : "";
        String model = Build.MODEL != null ? Build.MODEL.toLowerCase(Locale.ROOT) : "";
        boolean isEmu = hw.contains("ranchu")
                || hw.contains("goldfish")
                || prod.contains("sdk_gphone")
                || prod.contains("emulator")
                || prod.contains("vbox86")
                || fp.startsWith("generic")
                || model.contains("sdk_gphone")
                || model.contains("android sdk built for");
        cachedEmulatorFlag = isEmu;
        return isEmu;
    }

    static void configureActivityWindowSoftInput(Activity activity) {
        if (activity == null || !isRunningOnEmulator()) {
            return;
        }
        Window win = activity.getWindow();
        if (win != null) {
            win.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
        }
    }

    private static void suppressEmulatorSoftKeyboard(Activity activity, EditText widget) {
        if (activity == null || !isRunningOnEmulator()) {
            return;
        }
        configureActivityWindowSoftInput(activity);
        if (widget != null) {
            try {
                widget.setShowSoftInputOnFocus(false);
            } catch (Throwable ignored) {
            }
            try {
                Object svc = activity.getSystemService(Context.INPUT_METHOD_SERVICE);
                if (svc instanceof InputMethodManager && widget.getWindowToken() != null) {
                    ((InputMethodManager) svc).hideSoftInputFromWindow(widget.getWindowToken(), 0);
                }
            } catch (Throwable ignored) {
            }
        }
    }

    private static void cancelAllPhysPulseLatches(Activity activity) {
        if (physPulseLatchReleases.isEmpty() && physKeyDownWallMs.isEmpty()) {
            return;
        }
        physKeyDownWallMs.clear();
        if (!physPulseLatchReleases.isEmpty()) {
            Map<Integer, Runnable> copy = new HashMap<>(physPulseLatchReleases);
            physPulseLatchReleases.clear();
            long now = SystemClock.uptimeMillis();
            for (Map.Entry<Integer, Runnable> entry : copy.entrySet()) {
                staticMainHandler.removeCallbacks(entry.getValue());
                if (activity instanceof NlGameActivity && !activity.isFinishing() && !activity.isDestroyed()) {
                    KeyEvent upEvt = new KeyEvent(
                            now,
                            now,
                            KeyEvent.ACTION_UP,
                            entry.getKey(),
                            0,
                            0,
                            KeyCharacterMap.VIRTUAL_KEYBOARD,
                            0,
                            0,
                            InputDevice.SOURCE_KEYBOARD);
                    ((NlGameActivity) activity).callSuperDispatchKeyEvent(upEvt);
                }
            }
        }
    }

    static void onShowKeyboard(Activity activity, boolean isMultiline) {
        keyboardMultiline = isMultiline;
        lastShowKeyboardUptimeMs = SystemClock.uptimeMillis();
        keyboardRequested = true;
        if (activity != null) {
            activity.runOnUiThread(() -> {
                cancelAllPhysPulseLatches(activity);
                EditText widget = getTextInputWidget(activity);
                suppressEmulatorSoftKeyboard(activity, widget);
                if (widget != null && widget.getVisibility() == View.VISIBLE) {
                    if (!widget.hasFocus()) {
                        widget.requestFocus();
                    }
                    suppressEmulatorSoftKeyboard(activity, widget);
                    // Android EditText.setText("/") 默认将光标置于索引 0（|/），自动移至末尾（/|）以便直接续写指令
                    Editable text = widget.getText();
                    if (text != null
                            && text.length() > 0
                            && widget.getSelectionStart() == 0
                            && widget.getSelectionEnd() == 0) {
                        widget.setSelection(text.length());
                    }
                }
                if (isRunningOnEmulator()) {
                    staticMainHandler.postDelayed(() -> suppressEmulatorSoftKeyboard(activity, getTextInputWidget(activity)), 65L);
                }
            });
        }
    }

    static void onHideKeyboard() {
        keyboardRequested = false;
        keyboardMultiline = false;
    }

    /**
     * 监听 setRuntimeMsg 中的 top_screen 切换：
     * 当用户按 T 或点击屏幕顶部聊天按钮进入 netease_chat_screen / chat_screen 时，PE 版默认不聚焦底部输入框；
     * 延迟 140ms 若仍未激活 showKeyboard，则自动发送一次回车键聚焦输入框，实现打开聊天窗口即可直接打字。
     */
    static void onRuntimeMessage(Activity activity, String message) {
        if (activity == null || message == null || !message.contains("top_screen")) {
            return;
        }
        try {
            JSONObject obj = new JSONObject(message);
            String screen = obj.optString("top_screen", "");
            if (screen.isEmpty()) {
                return;
            }
            latestTopScreen = screen;
            boolean isChat = screen.contains("chat_screen");
            boolean wasChat = lastWasChatScreen;
            lastWasChatScreen = isChat;
            if (isChat && !wasChat) {
                Handler ui = new Handler(Looper.getMainLooper());
                ui.postDelayed(
                        () -> {
                            if (activity.isFinishing() || activity.isDestroyed()) {
                                return;
                            }
                            if (!latestTopScreen.contains("chat_screen") || isTextInputActive(activity)) {
                                return;
                            }
                            long downAt = SystemClock.uptimeMillis();
                            sendKeyEvent(activity, downAt, downAt, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER, 0, 0);
                            ui.postDelayed(
                                    () -> {
                                        if (!activity.isFinishing() && !activity.isDestroyed()) {
                                            sendKeyEvent(
                                                    activity,
                                                    downAt,
                                                    SystemClock.uptimeMillis(),
                                                    KeyEvent.ACTION_UP,
                                                    KeyEvent.KEYCODE_ENTER,
                                                    0,
                                                    0);
                                        }
                                    },
                                    45L);
                        },
                        140L);
            }
        } catch (Throwable ignored) {
        }
    }

    static boolean isTextInputActive(Activity activity) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            return false;
        }
        EditText widget = getTextInputWidget(activity);
        if (widget != null) {
            if (widget.getVisibility() == View.VISIBLE) {
                return true;
            }
            return keyboardRequested
                    && (SystemClock.uptimeMillis() - lastShowKeyboardUptimeMs) < SHOW_KEYBOARD_GRACE_MS;
        }
        return keyboardRequested;
    }

    private static boolean isWidgetMultiline(EditText widget) {
        if (keyboardMultiline) {
            return true;
        }
        return (widget.getInputType() & InputType.TYPE_TEXT_FLAG_MULTI_LINE) != 0;
    }

    private static void invokeVoidNative(Activity activity, Method method) {
        if (activity == null || method == null) {
            return;
        }
        try {
            method.invoke(activity);
        } catch (Throwable ignored) {
        }
    }

    /**
     * 拦截 Activity.dispatchKeyEvent：
     * - 非文本输入态：原样交给 MainActivity.dispatchKeyEvent -> nativeKeyHandler 驱动游戏角色与界面；
     * - 文本输入态（聊天栏/命令框/告示牌可见）：将字符与编辑键直通 Window -> TextInputProxyEditTextbox，
     *   消除 MainActivity.nativeKeyHandler 提前拦截造成的物理键盘死锁。
     */
    static boolean handleActivityDispatchKeyEvent(NlGameActivity activity, KeyEvent event) {
        if (activity == null || event == null) {
            return false;
        }
        EditText widget = getTextInputWidget(activity);
        if (widget == null || widget.getVisibility() != View.VISIBLE) {
            // 非编辑态下（如 netease_chat_screen 未聚焦态、背包或菜单界面）按 Esc / Back：统一映射至 Android 原生返回
            final int kc = event.getKeyCode();
            if ((kc == KeyEvent.KEYCODE_ESCAPE || kc == KeyEvent.KEYCODE_BACK) && nativeBackPressedMethod != null) {
                if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                    invokeVoidNative(activity, nativeBackPressedMethod);
                }
                return true;
            }
            // 安卓模拟器 QEMU Qt6 默认将宿主机字符键转换为 0.02ms 同帧 DOWN+UP 脉冲，兜底展宽锁存防同帧抵消
            if (isRunningOnEmulator()
                    && event.getDeviceId() >= 0
                    && isPrintableKeyCode(kc)
                    && kc != KeyEvent.KEYCODE_T
                    && kc != KeyEvent.KEYCODE_SLASH) {
                final int act = event.getAction();
                final long nowWall = SystemClock.uptimeMillis();
                if (act == KeyEvent.ACTION_DOWN) {
                    physKeyDownWallMs.put(kc, nowWall);
                    Runnable latchedRelease = physPulseLatchReleases.remove(kc);
                    if (latchedRelease != null) {
                        // 锁存保活期内收到连发脉冲：直接续期而不重复派发 DOWN，维持引擎连续按住移动态
                        staticMainHandler.removeCallbacks(latchedRelease);
                        physPulseLatchReleases.put(kc, latchedRelease);
                        staticMainHandler.postDelayed(latchedRelease, QEMU_PULSE_LATCH_HOLD_MS);
                        return true;
                    }
                } else if (act == KeyEvent.ACTION_UP) {
                    Long downWall = physKeyDownWallMs.get(kc);
                    long eventSpan = event.getEventTime() - event.getDownTime();
                    long wallSpan = downWall != null ? (nowWall - downWall) : 999L;
                    if ((eventSpan >= 0 && eventSpan < QEMU_PULSE_DETECT_THRESHOLD_MS)
                            || wallSpan < QEMU_PULSE_DETECT_THRESHOLD_MS) {
                        Runnable existing = physPulseLatchReleases.remove(kc);
                        if (existing != null) {
                            staticMainHandler.removeCallbacks(existing);
                        }
                        final int meta = event.getMetaState();
                        Runnable deferredUp = new Runnable() {
                            @Override
                            public void run() {
                                physPulseLatchReleases.remove(kc);
                                physKeyDownWallMs.remove(kc);
                                if (!activity.isFinishing() && !activity.isDestroyed()) {
                                    long upAt = SystemClock.uptimeMillis();
                                    KeyEvent synthUp = new KeyEvent(
                                            upAt,
                                            upAt,
                                            KeyEvent.ACTION_UP,
                                            kc,
                                            0,
                                            meta,
                                            KeyCharacterMap.VIRTUAL_KEYBOARD,
                                            0,
                                            0,
                                            InputDevice.SOURCE_KEYBOARD);
                                    activity.callSuperDispatchKeyEvent(synthUp);
                                }
                            }
                        };
                        physPulseLatchReleases.put(kc, deferredUp);
                        staticMainHandler.postDelayed(deferredUp, QEMU_PULSE_LATCH_HOLD_MS);
                        return true;
                    }
                    physKeyDownWallMs.remove(kc);
                }
            }
            return activity.callSuperDispatchKeyEvent(event);
        }

        suppressEmulatorSoftKeyboard(activity, widget);

        final int keyCode = event.getKeyCode();
        final int action = event.getAction();
        final boolean multiline = isWidgetMultiline(widget);

        // Esc / Back（退出输入焦点并收起软键盘）：Android 端在 textInputWidget 激活期间由 MainActivity.nativeBackPressed() 驱动引擎调用 hideKeyboard()
        if (keyCode == KeyEvent.KEYCODE_ESCAPE || keyCode == KeyEvent.KEYCODE_BACK) {
            if (nativeBackPressedMethod != null) {
                if (action == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                    invokeVoidNative(activity, nativeBackPressedMethod);
                }
                return true;
            }
            return activity.callSuperDispatchKeyEvent(event);
        }

        // Tab（指令补全）及单行上下方向键（翻阅历史指令）交回引擎原生处理
        if (keyCode == KeyEvent.KEYCODE_TAB
                || (!multiline && (keyCode == KeyEvent.KEYCODE_DPAD_UP || keyCode == KeyEvent.KEYCODE_DPAD_DOWN))) {
            return activity.callSuperDispatchKeyEvent(event);
        }

        if (!widget.isEnabled()) {
            widget.setEnabled(true);
        }
        if (!widget.isFocusable()) {
            widget.setFocusable(true);
        }
        if (!widget.isFocusableInTouchMode()) {
            widget.setFocusableInTouchMode(true);
        }
        if (!widget.hasFocus()) {
            widget.requestFocus();
        }

        // 单行模式下按回车键：立即提交聊天消息或执行指令
        if (!multiline && (keyCode == KeyEvent.KEYCODE_ENTER || keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER)) {
            if (action == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                int imeAction = widget.getImeOptions() & EditorInfo.IME_MASK_ACTION;
                if (imeAction == EditorInfo.IME_ACTION_SEND && nativeSendPressedMethod != null) {
                    invokeVoidNative(activity, nativeSendPressedMethod);
                } else if (nativeReturnKeyPressedMethod != null) {
                    invokeVoidNative(activity, nativeReturnKeyPressedMethod);
                } else {
                    widget.onEditorAction(imeAction != EditorInfo.IME_ACTION_NONE ? imeAction : EditorInfo.IME_ACTION_DONE);
                }
            }
            return true;
        }

        // 空输入框按退格键：通知原生层（例如告示牌跳回上一行）
        if (keyCode == KeyEvent.KEYCODE_DEL) {
            Editable current = widget.getText();
            if (current == null || current.length() == 0) {
                if (action == KeyEvent.ACTION_DOWN) {
                    invokeVoidNative(activity, nativeBackSpacePressedMethod);
                }
                return true;
            }
        }

        // 直接向 TextInputProxyEditTextbox 分发（绕开 GameActivity.InputEnabledSurfaceView 在 Window 层抢占焦点吞键）
        Editable beforeEditable = widget.getText();
        String beforeSnapshot = beforeEditable != null ? beforeEditable.toString() : "";
        boolean handled = event.dispatch(widget, widget.getKeyDispatcherState(), widget);

        if (action == KeyEvent.ACTION_DOWN
                && !event.isCtrlPressed()
                && !event.isAltPressed()
                && !event.isMetaPressed()) {
            int unicode = event.getUnicodeChar(event.getMetaState());
            if (unicode >= 32 && unicode != 127) {
                Editable afterEditable = widget.getText();
                String afterSnapshot = afterEditable != null ? afterEditable.toString() : "";
                if (!handled || beforeSnapshot.equals(afterSnapshot)) {
                    replaceWidgetSelection(widget, new String(Character.toChars(unicode)));
                    return true;
                }
            }
        }
        return true;
    }

    private static void replaceWidgetSelection(EditText widget, String text) {
        Editable editable = widget.getText();
        if (editable == null) {
            widget.append(text);
            return;
        }
        int selStart = widget.getSelectionStart();
        int selEnd = widget.getSelectionEnd();
        int len = editable.length();
        if (selStart < 0 || selEnd < 0) {
            editable.append(text);
        } else {
            int min = Math.max(0, Math.min(len, Math.min(selStart, selEnd)));
            int max = Math.max(0, Math.min(len, Math.max(selStart, selEnd)));
            editable.replace(min, max, text);
        }
    }

    /**
     * 处理实时流键盘事件（op="key"）。
     */
    String dispatchLiveKey(Activity activity, JSONObject params) {
        final String action = params.optString("action", "press").trim().toLowerCase(Locale.ROOT);
        if ("release_all".equals(action)) {
            cancelAllKeys();
            return "{\"ok\":true,\"text_input\":" + isTextInputActive(activity) + "}";
        }
        final String rawKey = params.optString("key", "").trim().toLowerCase(Locale.ROOT);
        final Integer mapped = KEY_NAME_MAP.get(rawKey);
        final int explicitCode = params.optInt("keyCode", 0);
        final int keyCode = mapped != null ? mapped : explicitCode;
        if (keyCode <= 0) {
            return "{\"ok\":false,\"text_input\":" + isTextInputActive(activity) + "}";
        }
        final int holdMs = Math.max(0, Math.min(5000, params.optInt("holdMs", 0)));
        final boolean shift = params.optBoolean("shift", false);
        final boolean ctrl = params.optBoolean("ctrl", false);
        final boolean alt = params.optBoolean("alt", false);
        final boolean suppressChar = params.optBoolean("suppress_char", false);

        main.post(() -> handleLiveKeyOnUiThread(activity, keyCode, action, holdMs, shift, ctrl, alt, suppressChar));
        return "{\"ok\":true,\"text_input\":" + isTextInputActive(activity) + "}";
    }

    /**
     * 处理实时流文本输入事件（op="text"），支持中文 IME、符号与粘贴长指令。
     */
    String dispatchLiveText(Activity activity, JSONObject params) {
        final String text = params.optString("text", "");
        if (text.isEmpty()) {
            return "{\"ok\":true,\"text_input\":" + isTextInputActive(activity) + "}";
        }
        main.post(() -> insertTextOnUiThread(activity, text, 0));
        return "{\"ok\":true,\"text_input\":" + isTextInputActive(activity) + "}";
    }

    void cancelAllKeys() {
        main.post(this::releaseAllOnUiThread);
    }

    private void insertTextOnUiThread(Activity activity, String text, int attempt) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            return;
        }
        EditText widget = getTextInputWidget(activity);
        if (widget == null || widget.getVisibility() != View.VISIBLE) {
            if (attempt < 4 && keyboardRequested) {
                main.postDelayed(() -> insertTextOnUiThread(activity, text, attempt + 1), 30L);
            }
            return;
        }
        if (!widget.hasFocus()) {
            widget.requestFocus();
        }
        replaceWidgetSelection(widget, text);
    }

    private static boolean isPrintableKeyCode(int keyCode) {
        return (keyCode >= KeyEvent.KEYCODE_A && keyCode <= KeyEvent.KEYCODE_Z)
                || (keyCode >= KeyEvent.KEYCODE_0 && keyCode <= KeyEvent.KEYCODE_9)
                || keyCode == KeyEvent.KEYCODE_SPACE
                || keyCode == KeyEvent.KEYCODE_SLASH
                || keyCode == KeyEvent.KEYCODE_MINUS
                || keyCode == KeyEvent.KEYCODE_EQUALS
                || keyCode == KeyEvent.KEYCODE_COMMA
                || keyCode == KeyEvent.KEYCODE_PERIOD
                || keyCode == KeyEvent.KEYCODE_SEMICOLON
                || keyCode == KeyEvent.KEYCODE_APOSTROPHE
                || keyCode == KeyEvent.KEYCODE_GRAVE
                || keyCode == KeyEvent.KEYCODE_LEFT_BRACKET
                || keyCode == KeyEvent.KEYCODE_RIGHT_BRACKET
                || keyCode == KeyEvent.KEYCODE_BACKSLASH;
    }

    private int computeCurrentMetaState(boolean shift, boolean ctrl, boolean alt) {
        int meta = 0;
        if (shift
                || heldKeyDownTimes.containsKey(KeyEvent.KEYCODE_SHIFT_LEFT)
                || heldKeyDownTimes.containsKey(KeyEvent.KEYCODE_SHIFT_RIGHT)) {
            meta |= KeyEvent.META_SHIFT_ON | KeyEvent.META_SHIFT_LEFT_ON;
        }
        if (ctrl
                || heldKeyDownTimes.containsKey(KeyEvent.KEYCODE_CTRL_LEFT)
                || heldKeyDownTimes.containsKey(KeyEvent.KEYCODE_CTRL_RIGHT)) {
            meta |= KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON;
        }
        if (alt
                || heldKeyDownTimes.containsKey(KeyEvent.KEYCODE_ALT_LEFT)
                || heldKeyDownTimes.containsKey(KeyEvent.KEYCODE_ALT_RIGHT)) {
            meta |= KeyEvent.META_ALT_ON | KeyEvent.META_ALT_LEFT_ON;
        }
        return meta;
    }

    private void handleLiveKeyOnUiThread(
            Activity activity,
            int keyCode,
            String action,
            int holdMs,
            boolean shift,
            boolean ctrl,
            boolean alt,
            boolean suppressChar) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            releaseAllOnUiThread();
            return;
        }

        // 若前端已通过隐藏输入框的 op="text" 发送可打印字符，跳过无修饰键的可打印 KeyEvent 避免重复上屏
        if (suppressChar && !ctrl && !alt && isPrintableKeyCode(keyCode) && isTextInputActive(activity)) {
            return;
        }

        heldActivity = activity;
        long now = SystemClock.uptimeMillis();

        if ("down".equals(action)) {
            Long existingDown = heldKeyDownTimes.get(keyCode);
            long downTime = existingDown != null ? existingDown : now;
            if (existingDown == null) {
                heldKeyDownTimes.put(keyCode, downTime);
            }
            int meta = computeCurrentMetaState(shift, ctrl, alt);
            sendKeyEvent(activity, downTime, now, KeyEvent.ACTION_DOWN, keyCode, existingDown != null ? 1 : 0, meta);
            armKeyWatchdog();
        } else if ("up".equals(action)) {
            Long downTimeObj = heldKeyDownTimes.remove(keyCode);
            long downTime = downTimeObj != null ? downTimeObj : now;
            int meta = computeCurrentMetaState(shift, ctrl, alt);
            sendKeyEvent(activity, downTime, now, KeyEvent.ACTION_UP, keyCode, 0, meta);
            if (heldKeyDownTimes.isEmpty()) {
                main.removeCallbacks(liveKeyWatchdog);
            } else {
                armKeyWatchdog();
            }
        } else {
            int meta = computeCurrentMetaState(shift, ctrl, alt);
            boolean needsCrossFrameHold =
                    !isTextInputActive(activity)
                    || keyCode == KeyEvent.KEYCODE_ESCAPE
                    || keyCode == KeyEvent.KEYCODE_BACK
                    || keyCode == KeyEvent.KEYCODE_TAB
                    || keyCode == KeyEvent.KEYCODE_DPAD_UP
                    || keyCode == KeyEvent.KEYCODE_DPAD_DOWN;
            int effectiveHoldMs = holdMs > 0 ? holdMs : (needsCrossFrameHold ? 45 : 0);
            sendKeyEvent(activity, now, now, KeyEvent.ACTION_DOWN, keyCode, 0, meta);
            if (effectiveHoldMs > 0) {
                main.postDelayed(
                        () -> {
                            if (!activity.isFinishing() && !activity.isDestroyed()) {
                                sendKeyEvent(
                                        activity,
                                        now,
                                        SystemClock.uptimeMillis(),
                                        KeyEvent.ACTION_UP,
                                        keyCode,
                                        0,
                                        meta);
                            }
                        },
                        effectiveHoldMs);
            } else {
                sendKeyEvent(activity, now, now, KeyEvent.ACTION_UP, keyCode, 0, meta);
            }
        }
    }

    private void armKeyWatchdog() {
        main.removeCallbacks(liveKeyWatchdog);
        main.postDelayed(liveKeyWatchdog, LIVE_KEY_WATCHDOG_MS);
    }

    private void releaseAllOnUiThread() {
        main.removeCallbacks(liveKeyWatchdog);
        if (heldKeyDownTimes.isEmpty()) {
            return;
        }
        Activity act = heldActivity;
        heldActivity = null;
        long now = SystemClock.uptimeMillis();
        Map<Integer, Long> snapshot = new HashMap<>(heldKeyDownTimes);
        heldKeyDownTimes.clear();
        if (act != null && !act.isFinishing() && !act.isDestroyed()) {
            for (Map.Entry<Integer, Long> entry : snapshot.entrySet()) {
                sendKeyEvent(act, entry.getValue(), now, KeyEvent.ACTION_UP, entry.getKey(), 0, 0);
            }
        }
    }

    private static void sendKeyEvent(
            Activity activity,
            long downTime,
            long eventTime,
            int action,
            int keyCode,
            int repeat,
            int metaState) {
        KeyEvent event = new KeyEvent(
                downTime,
                eventTime,
                action,
                keyCode,
                repeat,
                metaState,
                KeyCharacterMap.VIRTUAL_KEYBOARD,
                0,
                0,
                InputDevice.SOURCE_KEYBOARD);
        try {
            activity.dispatchKeyEvent(event);
        } catch (RuntimeException ignored) {
        }
    }
}
