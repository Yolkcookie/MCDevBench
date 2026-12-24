package dev.netherlink.game;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.SurfaceView;
import android.view.View;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** In-process swipes only. All View access and pointer transitions run on the UI thread. */
final class GameGesture {
    private static final long LIVE_TOUCH_WATCHDOG_MS = 15_000L;

    private final Handler main = new Handler(Looper.getMainLooper());
    private Swipe active;
    private String cancelledId;

    // 实时单指触控流状态（仅在 UI 主线程读写）
    private final MotionEvent.PointerProperties[] liveProps = new MotionEvent.PointerProperties[1];
    private final MotionEvent.PointerCoords[] liveCoords = new MotionEvent.PointerCoords[1];
    private final int[] liveOrigin = new int[2];
    private boolean livePressed;
    private long liveDownTime;
    private float liveLastX;
    private float liveLastY;
    private Activity liveActivity;
    private final Runnable liveWatchdog = this::cancelLiveOnUiThread;

    GameGesture() {
        MotionEvent.PointerProperties prop = new MotionEvent.PointerProperties();
        prop.id = 0;
        prop.toolType = MotionEvent.TOOL_TYPE_FINGER;
        liveProps[0] = prop;

        MotionEvent.PointerCoords coord = new MotionEvent.PointerCoords();
        coord.size = 0.06f;
        coord.pressure = 1.0f;
        liveCoords[0] = coord;
    }

    /**
     * 处理来自桌面端实时画面流的单指触控事件（down / move / up / cancel），立即投递主线程零阻塞返回。
     */
    String dispatchLiveTouch(Activity activity, JSONObject params) {
        final String phase = params.optString("phase", "");
        final float relX = (float) params.optDouble("x", 0.5);
        final float relY = (float) params.optDouble("y", 0.5);
        if (phase.isEmpty()) {
            return "{\"ok\":false}";
        }
        main.post(() -> handleLiveTouchOnUiThread(activity, phase, relX, relY));
        return "{\"ok\":true}";
    }

    void cancelLiveTouch() {
        main.post(this::cancelLiveOnUiThread);
    }

    private void handleLiveTouchOnUiThread(Activity activity, String phase, float relX, float relY) {
        if ("cancel".equals(phase)) {
            cancelLiveOnUiThread();
            return;
        }
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            cancelLiveOnUiThread();
            return;
        }
        View decor = activity.getWindow() != null ? activity.getWindow().getDecorView() : null;
        if (decor == null) {
            cancelLiveOnUiThread();
            return;
        }
        SurfaceView surface = ScreenCapture.findSurface(decor);
        View target = (surface != null && surface.getWidth() > 0 && surface.getHeight() > 0) ? surface : decor;
        int w = target.getWidth();
        int h = target.getHeight();
        if (w <= 0 || h <= 0) {
            return;
        }
        target.getLocationInWindow(liveOrigin);
        float clampedX = Math.max(0.001f, Math.min(0.999f, relX));
        float clampedY = Math.max(0.001f, Math.min(0.999f, relY));
        float px = liveOrigin[0] + (w - 1) * clampedX;
        float py = liveOrigin[1] + (h - 1) * clampedY;

        if ("down".equals(phase)) {
            if (active != null) {
                active.finish("Interrupted by live touch");
            }
            if (livePressed) {
                sendLiveMotion(liveActivity != null ? liveActivity : activity, MotionEvent.ACTION_CANCEL, liveLastX, liveLastY);
                livePressed = false;
            }
            liveActivity = activity;
            liveDownTime = SystemClock.uptimeMillis();
            liveLastX = px;
            liveLastY = py;
            livePressed = true;
            sendLiveMotion(activity, MotionEvent.ACTION_DOWN, px, py);
            armLiveWatchdog();
        } else if ("move".equals(phase)) {
            if (!livePressed) {
                if (active != null) {
                    active.finish("Interrupted by live touch");
                }
                liveActivity = activity;
                liveDownTime = SystemClock.uptimeMillis();
                liveLastX = px;
                liveLastY = py;
                livePressed = true;
                sendLiveMotion(activity, MotionEvent.ACTION_DOWN, px, py);
            } else {
                liveActivity = activity;
                liveLastX = px;
                liveLastY = py;
                sendLiveMotion(activity, MotionEvent.ACTION_MOVE, px, py);
            }
            armLiveWatchdog();
        } else if ("up".equals(phase)) {
            main.removeCallbacks(liveWatchdog);
            if (livePressed) {
                livePressed = false;
                liveLastX = px;
                liveLastY = py;
                sendLiveMotion(activity, MotionEvent.ACTION_UP, px, py);
                liveActivity = null;
            }
        }
    }

    private void armLiveWatchdog() {
        main.removeCallbacks(liveWatchdog);
        main.postDelayed(liveWatchdog, LIVE_TOUCH_WATCHDOG_MS);
    }

    private void cancelLiveOnUiThread() {
        main.removeCallbacks(liveWatchdog);
        if (livePressed) {
            livePressed = false;
            Activity act = liveActivity;
            liveActivity = null;
            if (act != null && !act.isFinishing() && !act.isDestroyed()) {
                sendLiveMotion(act, MotionEvent.ACTION_CANCEL, liveLastX, liveLastY);
            }
        }
    }

    private void sendLiveMotion(Activity activity, int action, float px, float py) {
        liveCoords[0].x = px;
        liveCoords[0].y = py;
        long now = action == MotionEvent.ACTION_DOWN ? liveDownTime : Math.max(liveDownTime, SystemClock.uptimeMillis());
        MotionEvent event = MotionEvent.obtain(
                liveDownTime,
                now,
                action,
                1,
                liveProps,
                liveCoords,
                0,
                0,
                1f,
                1f,
                0,
                0,
                InputDevice.SOURCE_TOUCHSCREEN,
                0
        );
        try {
            activity.dispatchTouchEvent(event);
        } catch (RuntimeException ignored) {
        } finally {
            event.recycle();
        }
    }

    // Called on a Binder worker. Never let an expired request start after a stalled UI thread recovers.
    String dispatch(Activity activity, String json) {
        try {
            JSONObject request = new JSONObject(json);
            String id = request.getString("id");
            if (request.optBoolean("cancel")) {
                main.post(() -> {
                    cancelledId = id;
                    if (active != null && active.id.equals(id)) active.finish("Cancelled");
                });
                return "{\"ok\":true}";
            }
            Swipe swipe = new Swipe(activity, id, request);
            main.post(swipe);
            if (swipe.done.await(swipe.duration + 1200L, TimeUnit.MILLISECONDS)) {
                return swipe.error == null ? "{\"ok\":true}" : failure(swipe.error);
            }
            swipe.expired = true;
            main.post(() -> swipe.finish("Gesture timed out"));
            return failure("Gesture timed out");
        } catch (JSONException | IllegalArgumentException e) {
            return failure("Invalid gesture");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            cancel();
            return failure("Gesture interrupted");
        }
    }

    void cancel() {
        main.post(() -> {
            cancelLiveOnUiThread();
            if (active != null) active.finish("Session ended");
        });
    }

    private static String failure(String message) {
        return "{\"ok\":false,\"error\":{\"code\":\"game_world_not_ready\",\"message\":" + JSONObject.quote(message) + "}}";
    }

    private final class Swipe implements Runnable {
        final String id;
        final Activity activity;
        final int duration;
        final long deadline;
        final CountDownLatch done = new CountDownLatch(1);
        final MotionEvent.PointerProperties[] pointers;
        final MotionEvent.PointerCoords[] coords;
        final float[][] tracks;
        final int[] origin = new int[2];
        int width, height, pressed;
        long downTime;
        float progress;
        volatile boolean expired;
        String error;

        Swipe(Activity activity, String id, JSONObject request) throws JSONException {
            this.id = id;
            this.activity = activity;
            duration = request.getInt("duration_ms");
            deadline = request.getLong("deadline_ms");
            JSONArray paths = request.getJSONArray("tracks");
            int count = paths.length();
            if (count < 1 || count > 2 || duration < 16 || duration > 3000) throw new IllegalArgumentException();
            tracks = new float[count][4];
            pointers = new MotionEvent.PointerProperties[count];
            coords = new MotionEvent.PointerCoords[count];
            for (int i = 0; i < count; ++i) {
                JSONArray path = paths.getJSONArray(i);
                for (int j = 0; j < 4; ++j) {
                    double v = path.getDouble(j);
                    if (!(v >= 0 && v <= 1)) throw new IllegalArgumentException();
                    tracks[i][j] = (float) v;
                }
                pointers[i] = new MotionEvent.PointerProperties();
                pointers[i].id = i;
                pointers[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
                coords[i] = new MotionEvent.PointerCoords();
                coords[i].size = 0.06f;
                coords[i].pressure = 1.0f;
            }
        }

        @Override public void run() {
            if (done.getCount() == 0) return;
            if (expired || id.equals(cancelledId) || System.currentTimeMillis() >= deadline
                    || activity.isFinishing() || activity.isDestroyed() || !activity.hasWindowFocus()) {
                finish("Game lost focus or gesture expired");
                return;
            }
            try {
                View decor = activity.getWindow().getDecorView();
                if (active != this) {
                    if (active != null) {
                        finish("Gesture already running");
                        return;
                    }
                    SurfaceView surface = ScreenCapture.findSurface(decor);
                    View target = surface == null ? decor : surface;
                    width = target.getWidth();
                    height = target.getHeight();
                    if (width <= 0 || height <= 0) {
                        finish("Game surface not ready");
                        return;
                    }
                    target.getLocationInWindow(origin);
                    active = this;
                    downTime = SystemClock.uptimeMillis();
                    pressed = 1;
                    if (!send(MotionEvent.ACTION_DOWN)) {
                        finish("Game rejected touch");
                        return;
                    }
                    if (tracks.length == 2) {
                        pressed = 2;
                        send(MotionEvent.ACTION_POINTER_DOWN | (1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT));
                    }
                } else {
                    progress = Math.min(1f, (SystemClock.uptimeMillis() - downTime) / (float) duration);
                    send(MotionEvent.ACTION_MOVE);
                    if (progress >= 1f) {
                        if (pressed == 2) {
                            send(MotionEvent.ACTION_POINTER_UP | (1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT));
                            pressed--;
                        }
                        send(MotionEvent.ACTION_UP);
                        pressed = 0;
                        finish(null);
                        return;
                    }
                }
                decor.postOnAnimation(this);
            } catch (RuntimeException e) {
                finish("Game rejected gesture: " + e.getClass().getSimpleName());
            }
        }

        private boolean send(int action) {
            for (int i = 0; i < pressed; ++i) {
                float[] t = tracks[i];
                coords[i].x = origin[0] + (width - 1) * (t[0] + (t[2] - t[0]) * progress);
                coords[i].y = origin[1] + (height - 1) * (t[1] + (t[3] - t[1]) * progress);
            }
            MotionEvent event = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), action, pressed,
                    pointers, coords, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
            try {
                return activity.dispatchTouchEvent(event);
            } finally {
                event.recycle();
            }
        }

        void finish(String message) {
            if (done.getCount() == 0) return;
            error = message;
            if (active == this) {
                active = null;
                try {
                    if (pressed > 0) send(MotionEvent.ACTION_CANCEL);
                } catch (RuntimeException ignored) {
                    // The Activity may already have been destroyed.
                }
            }
            done.countDown();
        }
    }
}
