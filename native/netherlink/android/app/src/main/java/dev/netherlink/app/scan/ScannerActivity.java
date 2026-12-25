package dev.netherlink.app.scan;

import android.Manifest;
import android.animation.ValueAnimator;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.provider.Settings;
import android.util.Size;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.animation.LinearInterpolator;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.nio.ByteBuffer;
import java.util.Arrays;

import dev.netherlink.BuildConfig;
import dev.netherlink.R;
import dev.netherlink.app.ui.Palette;
import dev.netherlink.app.ui.Ui;

/**
 * 配对二维码扫描器：现代扁平取景框与低延迟识别。
 */
public final class ScannerActivity extends dev.netherlink.app.NlActivity {
    public static final String EXTRA_RESULT = "pairing_uri";
    public static final int RESULT_MANUAL = RESULT_FIRST_USER + 1;
    public static final String EXTRA_DEBUG_IMAGE = "debug_image";

    private static final int REQUEST_CAMERA = 1;
    private static final int MAX_PREVIEW_PIXELS = 1920 * 1080;

    private Ui ui;
    private TextureView preview;
    private Viewfinder viewfinder;
    private TextView hint;
    private TextView torchButton;
    private LinearLayout permissionPanel;
    private final Handler main = new Handler(Looper.getMainLooper());

    private HandlerThread cameraThread;
    private Handler cameraHandler;
    private CameraDevice camera;
    private CameraCaptureSession session;
    private CaptureRequest.Builder request;
    private ImageReader reader;
    private Size previewSize;
    private QrDecoderLoader.Decoder decoder;
    private volatile boolean decoding;
    private volatile boolean finished;
    private boolean torch;
    private boolean hasFlash;
    private byte[] luminance;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        ui = new Ui(this, Palette.of(this));
        Window window = getWindow();
        window.setStatusBarColor(Color.BLACK);
        window.setNavigationBarColor(Color.BLACK);
        window.getDecorView().setSystemUiVisibility(0);
        setContentView(buildLayout());
        try {
            decoder = QrDecoderLoader.create(this);
        } catch (Exception error) {
            hint.setText("扫码组件加载失败：" + error.getMessage());
            return;
        }
        String debugImage = BuildConfig.DEBUG ? getIntent().getStringExtra(EXTRA_DEBUG_IMAGE) : null;
        if (debugImage != null) {
            decodeDebugImage(debugImage);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        viewfinder.start();
        if (decoder == null || getIntent().hasExtra(EXTRA_DEBUG_IMAGE)) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            permissionPanel.setVisibility(View.GONE);
            startCamera();
        } else {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQUEST_CAMERA);
        }
    }

    @Override
    protected void onPause() {
        viewfinder.stop();
        stopCamera();
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        if (requestCode != REQUEST_CAMERA) {
            return;
        }
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            permissionPanel.setVisibility(View.GONE);
            startCamera();
        } else {
            permissionPanel.setVisibility(View.VISIBLE);
        }
    }

    private View buildLayout() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        preview = new TextureView(this);
        root.addView(preview, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        viewfinder = new Viewfinder(this, ui);
        root.addView(viewfinder, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 相机顶栏
        LinearLayout bar = ui.row();
        bar.setPadding(ui.dp(14), ui.dp(34), ui.dp(16), 0);
        FrameLayout close = ui.iconButton(R.drawable.ic_close, "关闭", true, v -> finish());
        bar.addView(close);
        TextView title = ui.text("扫码连接电脑", 18, Color.WHITE, true);
        bar.addView(title, ui.start(Ui.wrap(), 12));
        root.addView(bar, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP));

        // 底部控制面板
        LinearLayout bottom = ui.column();
        bottom.setGravity(Gravity.CENTER_HORIZONTAL);
        bottom.setPadding(ui.dp(20), 0, ui.dp(20), ui.dp(42));
        hint = ui.text("对准 VS Code 侧边栏中的配对二维码", 14.5f, 0xF2FFFFFF, true);
        hint.setGravity(Gravity.CENTER);
        bottom.addView(hint, Ui.fill());
        LinearLayout actions = ui.row();
        actions.setGravity(Gravity.CENTER);
        torchButton = oreCameraBtn(R.drawable.ic_flash, "手电筒", v -> toggleTorch());
        actions.addView(torchButton);
        TextView manual = oreCameraBtn(R.drawable.ic_keyboard, "输入配对码", v -> {
            setResult(RESULT_MANUAL);
            finish();
        });
        actions.addView(manual, ui.start(Ui.wrap(), 12));
        bottom.addView(actions, ui.top(Ui.wrap(), 20));
        root.addView(bottom, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));

        permissionPanel = ui.column();
        permissionPanel.setGravity(Gravity.CENTER);
        permissionPanel.setPadding(ui.dp(28), 0, ui.dp(28), 0);
        permissionPanel.setBackgroundColor(ui.palette.background);
        LinearLayout permCard = ui.card();
        permCard.setGravity(Gravity.CENTER_HORIZONTAL);
        TextView needTitle = ui.text("需要相机权限", 19, ui.palette.text, true);
        needTitle.setGravity(Gravity.CENTER);
        permCard.addView(needTitle, Ui.fill());
        TextView needBody = ui.body("扫码仅用于识别电脑 VS Code 配对面板中的二维码，不会拍照或存储任何图像。");
        needBody.setGravity(Gravity.CENTER);
        permCard.addView(needBody, ui.top(Ui.fill(), 10));
        TextView settings = ui.button("前往权限设置", Ui.ButtonStyle.FILLED, v -> startActivity(
                new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))));
        permCard.addView(settings, ui.top(Ui.fill(), 18));
        permissionPanel.addView(permCard, Ui.fill());
        permissionPanel.setVisibility(View.GONE);
        root.addView(permissionPanel, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        return root;
    }

    private TextView oreCameraBtn(int icon, String label, View.OnClickListener onClick) {
        TextView view = ui.button(label, Ui.ButtonStyle.TONAL, onClick);
        android.graphics.drawable.Drawable drawable = getDrawable(icon);
        if (drawable != null) {
            drawable = drawable.mutate();
            drawable.setTint(ui.palette.btnText);
            drawable.setBounds(0, 0, ui.dp(17), ui.dp(17));
            view.setCompoundDrawables(drawable, null, null, null);
            view.setCompoundDrawablePadding(ui.dp(7));
        }
        return view;
    }

    @SuppressLint("MissingPermission")
    private void startCamera() {
        if (camera != null || finished) {
            return;
        }
        if (!preview.isAvailable()) {
            preview.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
                @Override public void onSurfaceTextureAvailable(SurfaceTexture texture, int width, int height) { startCamera(); }
                @Override public void onSurfaceTextureSizeChanged(SurfaceTexture texture, int width, int height) { applyTransform(); }
                @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture texture) { return true; }
                @Override public void onSurfaceTextureUpdated(SurfaceTexture texture) {}
            });
            return;
        }
        CameraManager manager = getSystemService(CameraManager.class);
        try {
            String cameraId = null;
            for (String id : manager.getCameraIdList()) {
                Integer facing = manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                    cameraId = id;
                    break;
                }
            }
            if (cameraId == null && manager.getCameraIdList().length > 0) {
                cameraId = manager.getCameraIdList()[0];
            }
            if (cameraId == null) {
                hint.setText("当前设备无可用相机，请点击下方输入配对码");
                return;
            }
            CameraCharacteristics characteristics = manager.getCameraCharacteristics(cameraId);
            Boolean flash = characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
            hasFlash = flash != null && flash;
            torchButton.setVisibility(hasFlash ? View.VISIBLE : View.GONE);
            StreamConfigurationMap map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            previewSize = chooseSize(map != null ? map.getOutputSizes(ImageFormat.YUV_420_888) : null);
            cameraThread = new HandlerThread("scanner");
            cameraThread.start();
            cameraHandler = new Handler(cameraThread.getLooper());
            reader = ImageReader.newInstance(previewSize.getWidth(), previewSize.getHeight(), ImageFormat.YUV_420_888, 2);
            reader.setOnImageAvailableListener(this::onFrame, cameraHandler);
            applyTransform();
            manager.openCamera(cameraId, new CameraDevice.StateCallback() {
                @Override
                public void onOpened(CameraDevice device) {
                    camera = device;
                    createSession();
                }

                @Override
                public void onDisconnected(CameraDevice device) {
                    device.close();
                    camera = null;
                }

                @Override
                public void onError(CameraDevice device, int error) {
                    device.close();
                    camera = null;
                    main.post(() -> hint.setText("相机被占用或出错，请稍后重试或输入配对码"));
                }
            }, cameraHandler);
        } catch (CameraAccessException | SecurityException error) {
            hint.setText("无法打开相机，请输入配对码");
        }
    }

    private static Size chooseSize(Size[] sizes) {
        if (sizes == null || sizes.length == 0) {
            return new Size(1280, 720);
        }
        Size[] sorted = sizes.clone();
        Arrays.sort(sorted, (a, b) -> Long.compare((long) b.getWidth() * b.getHeight(), (long) a.getWidth() * a.getHeight()));
        for (Size size : sorted) {
            if ((long) size.getWidth() * size.getHeight() <= MAX_PREVIEW_PIXELS && size.getWidth() >= size.getHeight()) {
                return size;
            }
        }
        return sorted[sorted.length - 1];
    }

    private void createSession() {
        try {
            SurfaceTexture texture = preview.getSurfaceTexture();
            texture.setDefaultBufferSize(previewSize.getWidth(), previewSize.getHeight());
            Surface previewSurface = new Surface(texture);
            request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            request.addTarget(previewSurface);
            request.addTarget(reader.getSurface());
            request.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            camera.createCaptureSession(Arrays.asList(previewSurface, reader.getSurface()), new CameraCaptureSession.StateCallback() {
                @Override
                public void onConfigured(CameraCaptureSession configured) {
                    session = configured;
                    repeat();
                }

                @Override
                public void onConfigureFailed(CameraCaptureSession failed) {
                    main.post(() -> hint.setText("相机初始化失败，请输入配对码"));
                }
            }, cameraHandler);
        } catch (CameraAccessException | IllegalStateException error) {
            main.post(() -> hint.setText("相机初始化失败，请输入配对码"));
        }
    }

    private void repeat() {
        if (session == null || request == null) {
            return;
        }
        request.set(CaptureRequest.FLASH_MODE, torch ? CaptureRequest.FLASH_MODE_TORCH : CaptureRequest.FLASH_MODE_OFF);
        try {
            session.setRepeatingRequest(request.build(), null, cameraHandler);
        } catch (CameraAccessException | IllegalStateException ignored) {
            // 会话已关闭
        }
    }

    private void toggleTorch() {
        if (!hasFlash) {
            return;
        }
        torch = !torch;
        torchButton.setText(torch ? "关闭手电筒" : "手电筒");
        if (cameraHandler != null) {
            cameraHandler.post(this::repeat);
        }
    }

    private void applyTransform() {
        if (previewSize == null || preview.getWidth() == 0) {
            return;
        }
        float viewWidth = preview.getWidth();
        float viewHeight = preview.getHeight();
        float contentWidth = previewSize.getHeight();
        float contentHeight = previewSize.getWidth();
        float scale = Math.max(viewWidth / contentWidth, viewHeight / contentHeight);
        Matrix matrix = new Matrix();
        matrix.setScale(scale * contentWidth / viewWidth, scale * contentHeight / viewHeight, viewWidth / 2f, viewHeight / 2f);
        preview.setTransform(matrix);
    }

    private void onFrame(ImageReader source) {
        Image image = source.acquireLatestImage();
        if (image == null) {
            return;
        }
        try {
            if (decoding || finished) {
                return;
            }
            decoding = true;
            int width = image.getWidth();
            int height = image.getHeight();
            Image.Plane plane = image.getPlanes()[0];
            ByteBuffer buffer = plane.getBuffer();
            int rowStride = plane.getRowStride();
            if (luminance == null || luminance.length != width * height) {
                luminance = new byte[width * height];
            }
            for (int row = 0; row < height; row++) {
                buffer.position(row * rowStride);
                buffer.get(luminance, row * width, width);
            }
            String text = decoder.decodeLuminance(luminance, width, height, 0, 0, width, height);
            decoding = false;
            if (text != null) {
                main.post(() -> onDecoded(text));
            }
        } catch (RuntimeException error) {
            decoding = false;
        } finally {
            image.close();
        }
    }

    private void stopCamera() {
        if (session != null) {
            session.close();
            session = null;
        }
        if (camera != null) {
            camera.close();
            camera = null;
        }
        if (reader != null) {
            reader.close();
            reader = null;
        }
        if (cameraThread != null) {
            cameraThread.quitSafely();
            cameraThread = null;
            cameraHandler = null;
        }
    }

    private void onDecoded(String text) {
        if (finished) {
            return;
        }
        PairingUri pairing = PairingUri.parse(text);
        if (pairing == null) {
            hint.setText("这不是 MCDevBench 的配对二维码");
            return;
        }
        finished = true;
        viewfinder.performHapticFeedback(HapticFeedbackConstants.CONFIRM);
        viewfinder.success();
        hint.setText("已识别 " + pairing.displayAddress());
        main.postDelayed(() -> {
            setResult(RESULT_OK, new Intent().putExtra(EXTRA_RESULT, text));
            finish();
        }, 320);
    }

    private void decodeDebugImage(String path) {
        Bitmap bitmap = BitmapFactory.decodeFile(path);
        if (bitmap == null) {
            hint.setText("无法读取图片 " + path);
            return;
        }
        int[] pixels = new int[bitmap.getWidth() * bitmap.getHeight()];
        bitmap.getPixels(pixels, 0, bitmap.getWidth(), 0, 0, bitmap.getWidth(), bitmap.getHeight());
        String text = decoder.decodeArgb(pixels, bitmap.getWidth(), bitmap.getHeight());
        if (text == null) {
            hint.setText("图片中没有识别到二维码");
        } else {
            onDecoded(text);
        }
    }

    /** VS Code 现代扁平配对取景框（细描边 + #0078D4 / #3794FF 蓝色折角瞄准线与扫描光带）。 */
    private static final class Viewfinder extends View {
        private static final int SCAN_ACCENT = 0xFF3794FF;
        private static final int SCAN_SUCCESS = 0xFF3FB950;
        private static final int SCAN_TRANSPARENT = 0x003794FF;

        private final Ui ui;
        private final Paint dim = new Paint();
        private final Paint frameBorder = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint corner = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path mask = new Path();
        private final RectF frame = new RectF();
        private ValueAnimator animator;
        private float progress;
        private boolean succeeded;

        Viewfinder(Context context, Ui ui) {
            super(context);
            this.ui = ui;
            dim.setColor(0x99000000);
            frameBorder.setStyle(Paint.Style.STROKE);
            frameBorder.setStrokeWidth(ui.dp(1));
            frameBorder.setColor(0x33FFFFFF);

            corner.setStyle(Paint.Style.STROKE);
            corner.setStrokeWidth(ui.dp(3.5f));
            corner.setStrokeCap(Paint.Cap.SQUARE);
            corner.setColor(SCAN_ACCENT);
        }

        void start() {
            if (animator != null || succeeded) {
                return;
            }
            animator = ValueAnimator.ofFloat(0f, 1f);
            animator.setDuration(2000);
            animator.setRepeatCount(ValueAnimator.INFINITE);
            animator.setRepeatMode(ValueAnimator.RESTART);
            animator.setInterpolator(new LinearInterpolator());
            animator.addUpdateListener(a -> {
                progress = (float) a.getAnimatedValue();
                invalidate();
            });
            animator.start();
        }

        void stop() {
            if (animator != null) {
                animator.cancel();
                animator = null;
            }
        }

        void success() {
            succeeded = true;
            stop();
            corner.setColor(SCAN_SUCCESS);
            invalidate();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float size = Math.min(getWidth(), getHeight()) * 0.68f;
            float left = (getWidth() - size) / 2f;
            float top = (getHeight() - size) / 2f - ui.dp(22);
            frame.set(left, top, left + size, top + size);

            mask.reset();
            mask.setFillType(Path.FillType.EVEN_ODD);
            mask.addRect(0, 0, getWidth(), getHeight(), Path.Direction.CW);
            mask.addRect(frame, Path.Direction.CW);
            canvas.drawPath(mask, dim);

            canvas.drawRect(frame, frameBorder);

            float len = ui.dp(28);
            // 左上直角
            canvas.drawLine(frame.left, frame.top, frame.left + len, frame.top, corner);
            canvas.drawLine(frame.left, frame.top, frame.left, frame.top + len, corner);
            // 右上直角
            canvas.drawLine(frame.right - len, frame.top, frame.right, frame.top, corner);
            canvas.drawLine(frame.right, frame.top, frame.right, frame.top + len, corner);
            // 右下直角
            canvas.drawLine(frame.right - len, frame.bottom, frame.right, frame.bottom, corner);
            canvas.drawLine(frame.right, frame.bottom - len, frame.right, frame.bottom, corner);
            // 左下直角
            canvas.drawLine(frame.left, frame.bottom, frame.left + len, frame.bottom, corner);
            canvas.drawLine(frame.left, frame.bottom - len, frame.left, frame.bottom, corner);

            if (!succeeded) {
                float y = frame.top + ui.dp(10) + (frame.height() - ui.dp(20)) * progress;
                float alpha = progress < 0.1f ? progress / 0.1f : progress > 0.9f ? (1f - progress) / 0.1f : 1f;
                int color = Color.argb(Math.round(235 * alpha), 55, 148, 255);
                line.setShader(new LinearGradient(frame.left, 0, frame.right, 0,
                        new int[]{SCAN_TRANSPARENT, color, SCAN_TRANSPARENT}, null, Shader.TileMode.CLAMP));
                line.setStrokeWidth(ui.dp(2.5f));
                canvas.drawLine(frame.left + ui.dp(8), y, frame.right - ui.dp(8), y, line);
            }
        }
    }
}
