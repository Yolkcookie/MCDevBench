package dev.netherlink.game;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.Log;
import android.view.PixelCopy;
import android.view.Surface;
import android.view.SurfaceView;
import android.view.View;
import android.view.Window;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * :game 进程内的免权限超低延迟画面采集与硬件推流引擎。
 *
 * 关键低延迟设计：
 * 1. 双缓冲 Ping-Pong 异步重叠流水线：PixelCopy GPU 缩放读回与 MediaCodec Surface 提交 / JPEG 编码并行执行；
 * 2. 启用高通 / 联发科 / 通用 C2 硬件编码器 0 帧缓冲超低延迟扩展（vendor.qti-ext-enc-low-latency.enable 等），无静止断流误判；
 * 3. 单调递增相对微秒时间戳 + 16KB 即时冲刷管道，端到端零磁盘读写。
 */
final class ScreenStreamer {
    private static final String TAG = "NetherLinkStream";

    static final int CODEC_H265 = 1;
    static final int CODEC_H264 = 2;
    static final int CODEC_MJPEG = 3;
    static final int CODEC_IMA_ADPCM = 4;

    static final int FLAG_KEYFRAME = 0x01;
    static final int FLAG_CONFIG = 0x02;
    static final int FLAG_TEXT_INPUT = 0x04;

    private static final long PIXEL_COPY_TIMEOUT_MS = 1_000L;
    private static final Object AUDIO_STATE_LOCK = new Object();
    private static long activeAudioSessionGen = 0L;
    private static HandlerThread copyHandlerThread;
    private static Handler copyHandler;
    private static StreamSession activeSession;

    private ScreenStreamer() {}

    /**
     * 为新流会话分配递增音频代际号并开启原生音频采集。
     */
    private static long claimAudioSession() {
        synchronized (AUDIO_STATE_LOCK) {
            long gen = ++activeAudioSessionGen;
            EngineBridge.setAudioStreamActive(true);
            return gen;
        }
    }

    /**
     * 仅当目标代际号仍为当前活跃会话时关闭原生音频采集，防止旧线程延迟退出误关新会话。
     */
    private static void releaseAudioSession(long gen) {
        if (gen <= 0L) {
            return;
        }
        synchronized (AUDIO_STATE_LOCK) {
            if (activeAudioSessionGen == gen) {
                EngineBridge.setAudioStreamActive(false);
            }
        }
    }

    static synchronized String start(Activity activity, String paramsJson, ParcelFileDescriptor sink) {
        stopCurrent();
        if (sink == null) {
            return failure("invalid_argument", "缺少流输出管道");
        }
        try {
            JSONObject params = (paramsJson == null || paramsJson.isEmpty())
                    ? new JSONObject()
                    : new JSONObject(paramsJson);

            List<String> requestedCodecs = parseRequestedCodecs(params.optJSONArray("codecs"));
            int maxEdge = clamp(params.optInt("max_edge", 960), 256, 3840);
            int fps = clamp(params.optInt("fps", 35), 1, 60);
            int bitrate = params.optInt("bitrate", 0);
            int quality = clamp(params.optInt("quality", 78), 35, 95);

            int[] sourceSize = querySourceDimensions(activity);
            int fullW = sourceSize[0] > 0 ? sourceSize[0] : 1920;
            int fullH = sourceSize[1] > 0 ? sourceSize[1] : 1080;

            StreamSession session = new StreamSession(
                    activity,
                    sink,
                    requestedCodecs,
                    maxEdge,
                    fps,
                    bitrate,
                    quality,
                    fullW,
                    fullH
            );
            JSONObject startedInfo = session.openAndStart();
            activeSession = session;
            return startedInfo.toString();
        } catch (Exception e) {
            closeQuietly(sink);
            return failure("internal_error", "启动实时画面流失败: " + e.getMessage());
        }
    }

    static synchronized String control(String paramsJson) {
        try {
            JSONObject params = (paramsJson == null || paramsJson.isEmpty())
                    ? new JSONObject()
                    : new JSONObject(paramsJson);
            String op = params.optString("op", "");
            if ("stop".equals(op)) {
                stopCurrent();
                return new JSONObject().put("ok", true).toString();
            }
            StreamSession session = activeSession;
            if (session == null || !session.isRunning()) {
                return failure("game_not_running", "当前没有活跃的画面流");
            }
            if ("keyframe".equals(op)) {
                session.requestSyncFrame();
                return new JSONObject().put("ok", true).toString();
            }
            if ("update".equals(op)) {
                if (params.has("fps")) {
                    session.updateTargetFps(clamp(params.optInt("fps", 35), 1, 60));
                }
                if (params.has("max_edge")) {
                    session.updateMaxEdge(clamp(params.optInt("max_edge", 960), 256, 3840));
                }
                if (params.has("quality")) {
                    session.updateJpegQuality(clamp(params.optInt("quality", 78), 35, 95));
                }
                if (params.optBoolean("keyframe", false)) {
                    session.requestSyncFrame();
                }
                return new JSONObject().put("ok", true).toString();
            }
            return failure("invalid_argument", "未知流控指令: " + op);
        } catch (JSONException e) {
            return failure("invalid_argument", "流控参数必须为 JSON");
        }
    }

    static synchronized void stopCurrent() {
        StreamSession prev = activeSession;
        activeSession = null;
        if (prev != null) {
            prev.stop();
        }
    }

    private static synchronized Handler getCopyHandler() {
        if (copyHandlerThread == null) {
            copyHandlerThread = new HandlerThread("nl-stream-pixelcopy");
            copyHandlerThread.start();
            copyHandler = new Handler(copyHandlerThread.getLooper());
        }
        return copyHandler;
    }

    private static List<String> parseRequestedCodecs(JSONArray arr) {
        List<String> list = new ArrayList<>(3);
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                String item = arr.optString(i, "").trim().toLowerCase(Locale.ROOT);
                if (("h265".equals(item) || "hevc".equals(item)) && !list.contains("h265")) {
                    list.add("h265");
                } else if (("h264".equals(item) || "avc".equals(item)) && !list.contains("h264")) {
                    list.add("h264");
                } else if (("mjpeg".equals(item) || "jpg".equals(item) || "jpeg".equals(item)) && !list.contains("mjpeg")) {
                    list.add("mjpeg");
                }
            }
        }
        if (list.isEmpty()) {
            list.add("h265");
            list.add("h264");
            list.add("mjpeg");
        } else if (!list.contains("mjpeg")) {
            list.add("mjpeg");
        }
        return list;
    }

    static int[] querySourceDimensions(Activity activity) {
        Window window = activity != null ? activity.getWindow() : null;
        View decor = window != null ? window.getDecorView() : null;
        if (decor == null) {
            return new int[]{0, 0};
        }
        SurfaceView sv = ScreenCapture.findSurface(decor);
        if (sv != null && sv.getWidth() > 0 && sv.getHeight() > 0) {
            return new int[]{sv.getWidth(), sv.getHeight()};
        }
        if (decor.getWidth() > 0 && decor.getHeight() > 0) {
            return new int[]{decor.getWidth(), decor.getHeight()};
        }
        return new int[]{0, 0};
    }

    static int[] computeAlignedDimensions(int fullW, int fullH, int maxEdge, boolean macroblockAlign) {
        int safeW = Math.max(64, fullW);
        int safeH = Math.max(64, fullH);
        // 所选分辨率高于设备原生最高分辨率时仅保持 1.0 倍率（只缩不放），以设备最高分辨率为准
        double scale = Math.min(1.0, (double) maxEdge / Math.max(safeW, safeH));
        int targetW = Math.max(64, (int) Math.round(safeW * scale));
        int targetH = Math.max(64, (int) Math.round(safeH * scale));
        if (macroblockAlign) {
            targetW = Math.max(64, Math.min(safeW, (targetW + 8) & ~15) & ~15);
            targetH = Math.max(64, Math.min(safeH, (targetH + 8) & ~15) & ~15);
        } else {
            targetW = Math.max(64, Math.min(safeW, targetW) & ~1);
            targetH = Math.max(64, Math.min(safeH, targetH) & ~1);
        }
        return new int[]{targetW, targetH};
    }

    static String selectHardwareEncoderName(String mime, int width, int height) {
        try {
            MediaCodecInfo[] infos = new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos();
            for (MediaCodecInfo info : infos) {
                if (!info.isEncoder() || !isHardwareEncoder(info)) {
                    continue;
                }
                boolean typeMatched = false;
                for (String type : info.getSupportedTypes()) {
                    if (mime.equalsIgnoreCase(type)) {
                        typeMatched = true;
                        break;
                    }
                }
                if (!typeMatched) {
                    continue;
                }
                MediaCodecInfo.CodecCapabilities caps = info.getCapabilitiesForType(mime);
                if (!supportsSurfaceInput(caps)) {
                    continue;
                }
                MediaCodecInfo.VideoCapabilities videoCaps = caps.getVideoCapabilities();
                if (videoCaps != null && !videoCaps.isSizeSupported(width, height)) {
                    continue;
                }
                return info.getName();
            }
        } catch (Throwable t) {
            Log.w(TAG, "枚举硬件编码器异常: " + t.getMessage());
        }
        return null;
    }

    private static boolean isHardwareEncoder(MediaCodecInfo info) {
        String lower = info.getName().toLowerCase(Locale.ROOT);
        if (lower.startsWith("c2.android.")
                || lower.startsWith("omx.google.")
                || lower.startsWith("omx.ffmpeg.")
                || lower.startsWith("c2.goldfish.")
                || lower.contains(".sw.")) {
            return false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return info.isHardwareAccelerated() && !info.isSoftwareOnly();
        }
        return true;
    }

    private static boolean supportsSurfaceInput(MediaCodecInfo.CodecCapabilities caps) {
        if (caps == null || caps.colorFormats == null) {
            return false;
        }
        for (int colorFormat : caps.colorFormats) {
            if (colorFormat == MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface) {
                return true;
            }
        }
        return false;
    }

    private static int clamp(int val, int min, int max) {
        return Math.max(min, Math.min(max, val));
    }

    static void closeQuietly(ParcelFileDescriptor pfd) {
        if (pfd != null) {
            try {
                pfd.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static String failure(String code, String message) {
        try {
            return new JSONObject()
                    .put("ok", false)
                    .put("error", new JSONObject().put("code", code).put("message", message))
                    .toString();
        } catch (JSONException e) {
            return "{\"ok\":false}";
        }
    }

    private static final class CapturedFrameSlot {
        final int slotIndex;
        final Bitmap bitmap;
        final int srcW;
        final int srcH;
        final int alignedW;
        final int alignedH;

        CapturedFrameSlot(int slotIndex, Bitmap bitmap, int srcW, int srcH, int alignedW, int alignedH) {
            this.slotIndex = slotIndex;
            this.bitmap = bitmap;
            this.srcW = srcW;
            this.srcH = srcH;
            this.alignedW = alignedW;
            this.alignedH = alignedH;
        }
    }

    /**
     * 单次实时画面推流会话：三缓冲无等待异步重叠采集 + 零锁竞争低延迟硬件编码 + NLSV 封包写出。
     */
    private static final class StreamSession {
        private final Activity activity;
        private final ParcelFileDescriptor sinkFd;
        private final OutputStream sinkOut;
        private final Object writeLock = new Object();
        private final Object surfaceLock = new Object();
        private final Object codecParamLock = new Object();
        private final Object slotLock = new Object();
        private final Paint opaqueBlitPaint = createOpaqueBlitPaint();
        private final byte[] headerBuf = new byte[24];
        private final long streamStartNano = System.nanoTime();

        private final List<String> requestedCodecs;
        private volatile int maxEdge;
        private final int requestedBitrate;
        private volatile int targetFps;
        private volatile int jpegQuality;
        private final AtomicBoolean running = new AtomicBoolean(false);
        private final AtomicBoolean encoderProducedPacket = new AtomicBoolean(false);
        private CapturedFrameSlot pendingSlot;
        private int submittingSlotIndex = -1;
        private final List<String> blacklistedVideoCodecs = new ArrayList<>(2);

        private volatile int activeCodecId = CODEC_MJPEG;
        private volatile String activeCodecName = "mjpeg";
        private volatile String activeEncoderName = "bitmap-jpeg";
        private volatile int curFullW;
        private volatile int curFullH;
        private volatile int curAlignedW;
        private volatile int curAlignedH;

        private MediaCodec volatileCodecRef() {
            return mediaCodec;
        }

        private volatile MediaCodec mediaCodec;
        private Surface encoderSurface;
        private Thread captureThread;
        private Thread submitThread;
        private Thread drainThread;
        private Thread audioThread;
        private volatile long audioSessionGen = 0L;
        private volatile byte[] cachedCodecConfig;

        StreamSession(
                Activity activity,
                ParcelFileDescriptor sinkFd,
                List<String> requestedCodecs,
                int maxEdge,
                int targetFps,
                int requestedBitrate,
                int jpegQuality,
                int initialFullW,
                int initialFullH
        ) {
            this.activity = activity;
            this.sinkFd = sinkFd;
            this.sinkOut = new BufferedOutputStream(new ParcelFileDescriptor.AutoCloseOutputStream(sinkFd), 16384);
            this.requestedCodecs = requestedCodecs;
            this.maxEdge = maxEdge;
            this.targetFps = targetFps;
            this.requestedBitrate = requestedBitrate;
            this.jpegQuality = jpegQuality;
            this.curFullW = initialFullW;
            this.curFullH = initialFullH;
        }

        private static Paint createOpaqueBlitPaint() {
            Paint paint = new Paint();
            paint.setFilterBitmap(false);
            paint.setDither(false);
            paint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.SRC));
            return paint;
        }

        boolean isRunning() {
            return running.get();
        }

        void updateTargetFps(int fps) {
            this.targetFps = fps;
        }

        void updateMaxEdge(int nextMaxEdge) {
            this.maxEdge = nextMaxEdge;
        }

        void updateJpegQuality(int quality) {
            this.jpegQuality = quality;
        }

        void requestSyncFrame() {
            synchronized (codecParamLock) {
                MediaCodec mc = volatileCodecRef();
                if (mc != null) {
                    try {
                        Bundle sync = new Bundle();
                        sync.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
                        mc.setParameters(sync);
                    } catch (Throwable ignored) {
                    }
                }
            }
        }

        private long monotonicPtsUs() {
            return Math.max(0L, (System.nanoTime() - streamStartNano) / 1_000L);
        }

        JSONObject openAndStart() throws JSONException {
            initBestEncoderForDimensions(curFullW, curFullH);
            running.set(true);

            if (mediaCodec != null) {
                startDrainThread(mediaCodec, activeCodecId, curAlignedW, curAlignedH);
            }

            submitThread = new Thread(this::encodeSubmitLoop, "nl-stream-submit");
            submitThread.setPriority(Thread.NORM_PRIORITY + 2);
            submitThread.start();

            captureThread = new Thread(this::captureLoop, "nl-stream-capture");
            captureThread.setPriority(Thread.NORM_PRIORITY + 2);
            captureThread.start();

            audioSessionGen = claimAudioSession();
            audioThread = new Thread(this::audioDrainLoop, "nl-stream-audio");
            audioThread.setPriority(Thread.NORM_PRIORITY + 2);
            audioThread.start();

            return new JSONObject()
                    .put("ok", true)
                    .put("codec", activeCodecName)
                    .put("encoder", activeEncoderName)
                    .put("width", curAlignedW)
                    .put("height", curAlignedH)
                    .put("full_width", curFullW)
                    .put("full_height", curFullH)
                    .put("fps", targetFps);
        }

        private void initBestEncoderForDimensions(int fullW, int fullH) {
            releaseEncoderLocked();
            this.curFullW = fullW;
            this.curFullH = fullH;

            for (String candidate : requestedCodecs) {
                if ("h265".equals(candidate) || "h264".equals(candidate)) {
                    if (blacklistedVideoCodecs.contains(candidate)) {
                        continue;
                    }
                    boolean isHevc = "h265".equals(candidate);
                    String mime = isHevc ? MediaFormat.MIMETYPE_VIDEO_HEVC : MediaFormat.MIMETYPE_VIDEO_AVC;
                    int cappedEdge = Math.min(maxEdge, Math.max(fullW, fullH));
                    int effectiveEdge = cappedEdge;
                    int[] aligned = computeAlignedDimensions(fullW, fullH, effectiveEdge, true);
                    String encoderName = selectHardwareEncoderName(mime, aligned[0], aligned[1]);
                    if (encoderName == null && effectiveEdge > 2560) {
                        effectiveEdge = 2560;
                        aligned = computeAlignedDimensions(fullW, fullH, effectiveEdge, true);
                        encoderName = selectHardwareEncoderName(mime, aligned[0], aligned[1]);
                    }
                    if (encoderName == null && effectiveEdge > 1920) {
                        effectiveEdge = 1920;
                        aligned = computeAlignedDimensions(fullW, fullH, effectiveEdge, true);
                        encoderName = selectHardwareEncoderName(mime, aligned[0], aligned[1]);
                    }
                    if (encoderName == null) {
                        continue;
                    }
                    if (tryConfigureHardwareCodec(encoderName, mime, isHevc, aligned[0], aligned[1])) {
                        if (effectiveEdge < cappedEdge) {
                            this.maxEdge = effectiveEdge;
                        }
                        this.activeCodecId = isHevc ? CODEC_H265 : CODEC_H264;
                        this.activeCodecName = isHevc ? "h265" : "h264";
                        this.activeEncoderName = encoderName;
                        this.curAlignedW = aligned[0];
                        this.curAlignedH = aligned[1];
                        Log.i(TAG, "已启用超低延迟硬件视频推流: " + activeCodecName + " (" + encoderName + ") "
                                + curAlignedW + "x" + curAlignedH);
                        return;
                    }
                } else if ("mjpeg".equals(candidate)) {
                    break;
                }
            }

            int[] aligned = computeAlignedDimensions(fullW, fullH, maxEdge, false);
            this.activeCodecId = CODEC_MJPEG;
            this.activeCodecName = "mjpeg";
            this.activeEncoderName = "bitmap-jpeg";
            this.curAlignedW = aligned[0];
            this.curAlignedH = aligned[1];
            Log.i(TAG, "已启用三缓冲全内存 MJPEG 推流: " + curAlignedW + "x" + curAlignedH);
        }

        private boolean tryConfigureHardwareCodec(String encoderName, String mime, boolean isHevc, int w, int h) {
            int pixels = Math.max(1, w * h);
            int defaultBitrate;
            if (pixels >= 3200 * 1600) {
                defaultBitrate = isHevc ? 12_000_000 : 16_000_000;
            } else if (pixels >= 2200 * 1080) {
                defaultBitrate = isHevc ? 7_500_000 : 9_000_000;
            } else if (pixels >= 1600 * 900) {
                defaultBitrate = isHevc ? 5_500_000 : 6_800_000;
            } else if (pixels <= 800 * 480) {
                defaultBitrate = isHevc ? 1_800_000 : 2_400_000;
            } else {
                defaultBitrate = isHevc ? 4_500_000 : 5_500_000;
            }
            int autoBitrate = requestedBitrate > 0 ? requestedBitrate : defaultBitrate;

            for (int attempt = 0; attempt < 2; attempt++) {
                MediaCodec codec = null;
                Surface surface = null;
                try {
                    codec = MediaCodec.createByCodecName(encoderName);
                    MediaFormat format = MediaFormat.createVideoFormat(mime, w, h);
                    format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
                    format.setInteger(MediaFormat.KEY_BIT_RATE, autoBitrate);
                    format.setInteger(MediaFormat.KEY_FRAME_RATE, 60);
                    format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);

                    if (attempt == 0) {
                        format.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
                        format.setInteger(MediaFormat.KEY_PRIORITY, 0);
                        format.setInteger(MediaFormat.KEY_OPERATING_RATE, Short.MAX_VALUE);
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
                        }
                        // 高通 / 联发科 / 海思 / 三星 SoC 硬件编码器专有 0 缓冲超低延迟开关（未知键会被驱动安全忽略）
                        format.setInteger("vendor.qti-ext-enc-low-latency.enable", 1);
                        format.setInteger("vendor.rtc-ext-enc-low-latency.enable", 1);
                        format.setInteger("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req", 1);
                        if (isHevc) {
                            format.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.HEVCProfileMain);
                        }
                    }

                    codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                    surface = codec.createInputSurface();
                    codec.start();

                    synchronized (surfaceLock) {
                        this.encoderSurface = surface;
                    }
                    synchronized (codecParamLock) {
                        this.mediaCodec = codec;
                        this.cachedCodecConfig = null;
                        this.encoderProducedPacket.set(false);
                    }
                    return true;
                } catch (Throwable t) {
                    Log.w(TAG, "配置硬件编码器 " + encoderName + " (attempt=" + attempt + ") 失败: " + t.getMessage());
                    if (surface != null) {
                        try {
                            surface.release();
                        } catch (Throwable ignored) {
                        }
                    }
                    if (codec != null) {
                        try {
                            codec.release();
                        } catch (Throwable ignored) {
                        }
                    }
                }
            }
            return false;
        }

        private void startDrainThread(final MediaCodec codecInstance, final int codecId, final int encW, final int encH) {
            Thread drainer = new Thread(() -> drainEncoderLoop(codecInstance, codecId, encW, encH), "nl-stream-drain");
            drainer.setPriority(Thread.NORM_PRIORITY + 2);
            this.drainThread = drainer;
            drainer.start();
        }

        private void drainEncoderLoop(MediaCodec codecInstance, int codecId, int encW, int encH) {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            while (running.get() && mediaCodec == codecInstance) {
                try {
                    // 输出侧由 drainThread 独占读取，不加锁以避免阻塞 submitThread 的 Surface 提交
                    int outIndex = codecInstance.dequeueOutputBuffer(info, 15_000L);
                    if (outIndex >= 0) {
                        if (mediaCodec != codecInstance) {
                            break;
                        }
                        ByteBuffer outBuf = codecInstance.getOutputBuffer(outIndex);
                        if (outBuf != null && info.size > 0) {
                            byte[] chunk = new byte[info.size];
                            outBuf.position(info.offset);
                            outBuf.limit(info.offset + info.size);
                            outBuf.get(chunk);

                            boolean isConfig = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                            boolean isKey = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                            long ptsUs = monotonicPtsUs();

                            if (isConfig) {
                                cachedCodecConfig = chunk;
                                encoderProducedPacket.set(true);
                                writeNlsvPacket(codecId, FLAG_CONFIG, encW, encH, curFullW, curFullH, ptsUs, null, chunk, chunk.length);
                            } else {
                                encoderProducedPacket.set(true);
                                byte[] prefix = null;
                                if (isKey) {
                                    byte[] cfg = cachedCodecConfig;
                                    if (cfg != null && !startsWithBytes(chunk, cfg)) {
                                        prefix = cfg;
                                    }
                                }
                                writeNlsvPacket(
                                        codecId,
                                        isKey ? FLAG_KEYFRAME : 0,
                                        encW,
                                        encH,
                                        curFullW,
                                        curFullH,
                                        ptsUs,
                                        prefix,
                                        chunk,
                                        chunk.length
                                );
                            }
                        }
                        if (mediaCodec == codecInstance) {
                            codecInstance.releaseOutputBuffer(outIndex, false);
                        }
                    }
                } catch (IOException ioErr) {
                    stop();
                    break;
                } catch (IllegalStateException stateErr) {
                    break;
                } catch (Throwable t) {
                    Log.w(TAG, "编码输出读取异常: " + t.getMessage());
                    break;
                }
            }
        }

        /**
         * 采集线程：使用三缓冲位图池持续执行硬件缩放 PixelCopy，零锁等待与编码线程完全重叠。
         */
        private void captureLoop() {
            Bitmap[] slots = new Bitmap[3];
            int robin = 0;

            try {
                while (running.get()) {
                    long frameStartNs = System.nanoTime();

                    Window window = activity != null ? activity.getWindow() : null;
                    View decor = window != null ? window.getDecorView() : null;
                    if (decor == null || decor.getWidth() <= 0 || decor.getHeight() <= 0) {
                        SystemClock.sleep(80L);
                        continue;
                    }

                    SurfaceView sv = ScreenCapture.findSurface(decor);
                    int srcW = (sv != null && sv.getWidth() > 0) ? sv.getWidth() : decor.getWidth();
                    int srcH = (sv != null && sv.getHeight() > 0) ? sv.getHeight() : decor.getHeight();
                    if (srcW <= 0 || srcH <= 0) {
                        SystemClock.sleep(80L);
                        continue;
                    }

                    curFullW = srcW;
                    curFullH = srcH;
                    int targetW = curAlignedW;
                    int targetH = curAlignedH;
                    if (targetW <= 0 || targetH <= 0) {
                        SystemClock.sleep(10L);
                        continue;
                    }

                    // 三槽中必有至少一个既不在编码提交中、也不是待消费最新帧的空闲槽
                    int chosenIdx = 0;
                    synchronized (slotLock) {
                        int pendIdx = (pendingSlot != null) ? pendingSlot.slotIndex : -1;
                        for (int i = 0; i < 3; i++) {
                            int candidate = (robin + i) % 3;
                            if (candidate != submittingSlotIndex && candidate != pendIdx) {
                                chosenIdx = candidate;
                                robin = (candidate + 1) % 3;
                                break;
                            }
                        }
                    }

                    Bitmap targetBmp = slots[chosenIdx];
                    if (targetBmp == null || targetBmp.getWidth() != targetW || targetBmp.getHeight() != targetH) {
                        if (targetBmp != null) {
                            targetBmp.recycle();
                        }
                        targetBmp = Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888);
                        targetBmp.setHasAlpha(false);
                        slots[chosenIdx] = targetBmp;
                    }

                    int copyCode = performPixelCopy(sv != null ? null : window, sv, targetBmp);
                    if (copyCode != PixelCopy.SUCCESS) {
                        if (copyCode == PixelCopy.ERROR_TIMEOUT) {
                            // 超时情况下系统渲染线程可能仍在异步向 targetBmp 写入，将其脱离槽位交由 GC 安全回收，绝不提前 recycle
                            slots[chosenIdx] = null;
                        }
                        SystemClock.sleep(25L);
                        continue;
                    }
                    // 基岩版实体多纹理着色器（如羊脸/羊腿染色遮罩、马斑纹层）会将非透明度蒙版值（如 A=0）直接写入主帧缓冲 Alpha 通道；
                    // 强制标记为无 Alpha 不透明位图（RGBX），防止硬件 Canvas / Skia 按 SRC_OVER 累加或预乘反算导致纯白过曝与偏色。
                    targetBmp.setHasAlpha(false);

                    synchronized (slotLock) {
                        pendingSlot = new CapturedFrameSlot(chosenIdx, targetBmp, srcW, srcH, targetW, targetH);
                        slotLock.notify();
                    }

                    int fps = Math.max(1, targetFps);
                    long targetIntervalNs = 1_000_000_000L / fps;
                    long elapsedNs = System.nanoTime() - frameStartNs;
                    long remainMs = (targetIntervalNs - elapsedNs) / 1_000_000L;
                    if (remainMs > 1L) {
                        SystemClock.sleep(remainMs);
                    }
                }
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
            } catch (Throwable t) {
                Log.w(TAG, "采集循环结束: " + t.getMessage());
            } finally {
                stop();
                synchronized (slotLock) {
                    pendingSlot = null;
                    slotLock.notifyAll();
                }
                Thread sub = submitThread;
                boolean submitExited = true;
                if (sub != null && sub != Thread.currentThread()) {
                    try {
                        sub.join(3000L);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                    submitExited = !sub.isAlive();
                }
                for (int i = 0; i < slots.length; i++) {
                    if (slots[i] != null) {
                        if (submitExited) {
                            slots[i].recycle();
                        }
                        slots[i] = null;
                    }
                }
            }
        }

        /**
         * 编码提交线程：与 PixelCopy 并行执行，消费最新捕获的位图送入硬件编码器或内存 JPEG 压缩。
         */
        private void encodeSubmitLoop() {
            ByteArrayOutputStream jpegBuffer = new ByteArrayOutputStream(65536);
            long firstVideoPushAtMs = 0L;
            int pushedVideoFrames = 0;

            try {
                while (running.get()) {
                    CapturedFrameSlot slot;
                    synchronized (slotLock) {
                        while (running.get() && pendingSlot == null) {
                            slotLock.wait(50L);
                        }
                        slot = pendingSlot;
                        pendingSlot = null;
                        if (slot != null) {
                            submittingSlotIndex = slot.slotIndex;
                        }
                    }
                    if (slot == null) {
                        continue;
                    }

                    try {
                        boolean isVideoCodec = activeCodecId != CODEC_MJPEG;
                        int[] desiredAligned = computeAlignedDimensions(slot.srcW, slot.srcH, maxEdge, isVideoCodec);
                        if (desiredAligned[0] != curAlignedW || desiredAligned[1] != curAlignedH) {
                            recreatePipelineForResize(slot.srcW, slot.srcH);
                            firstVideoPushAtMs = 0L;
                            pushedVideoFrames = 0;
                            continue;
                        }

                        if (activeCodecId == CODEC_MJPEG) {
                            jpegBuffer.reset();
                            if (slot.bitmap.compress(Bitmap.CompressFormat.JPEG, jpegQuality, jpegBuffer)) {
                                byte[] jpgBytes = jpegBuffer.toByteArray();
                                writeNlsvPacket(
                                        CODEC_MJPEG,
                                        FLAG_KEYFRAME,
                                        slot.alignedW,
                                        slot.alignedH,
                                        slot.srcW,
                                        slot.srcH,
                                        monotonicPtsUs(),
                                        null,
                                        jpgBytes,
                                        jpgBytes.length
                                );
                            }
                        } else {
                            long nowMs = SystemClock.elapsedRealtime();
                            if (pushedVideoFrames >= 5
                                    && !encoderProducedPacket.get()
                                    && firstVideoPushAtMs > 0L
                                    && (nowMs - firstVideoPushAtMs) >= 800L) {
                                Log.w(TAG, "硬件编码器 " + activeCodecName + " 800ms 未输出数据，自动降级下一编码");
                                blacklistedVideoCodecs.add(activeCodecName);
                                recreatePipelineForResize(slot.srcW, slot.srcH);
                                firstVideoPushAtMs = 0L;
                                pushedVideoFrames = 0;
                                continue;
                            }

                            if (blitBitmapToEncoderSurface(slot.bitmap)) {
                                if (firstVideoPushAtMs == 0L) {
                                    firstVideoPushAtMs = nowMs;
                                }
                                pushedVideoFrames++;
                            } else {
                                blacklistedVideoCodecs.add(activeCodecName);
                                recreatePipelineForResize(slot.srcW, slot.srcH);
                                firstVideoPushAtMs = 0L;
                                pushedVideoFrames = 0;
                            }
                        }
                    } finally {
                        synchronized (slotLock) {
                            submittingSlotIndex = -1;
                        }
                    }
                }
            } catch (IOException ioErr) {
                stop();
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
            } catch (Throwable t) {
                Log.w(TAG, "编码提交循环结束: " + t.getMessage());
                stop();
            }
        }

        private void recreatePipelineForResize(int newFullW, int newFullH) {
            initBestEncoderForDimensions(newFullW, newFullH);
            MediaCodec nextCodec = this.mediaCodec;
            if (nextCodec != null && running.get()) {
                startDrainThread(nextCodec, activeCodecId, curAlignedW, curAlignedH);
            }
        }

        private boolean blitBitmapToEncoderSurface(Bitmap bitmap) {
            synchronized (surfaceLock) {
                if (encoderSurface == null || !encoderSurface.isValid()) {
                    return false;
                }
                Canvas canvas;
                try {
                    try {
                        canvas = encoderSurface.lockHardwareCanvas();
                    } catch (Throwable hwErr) {
                        canvas = encoderSurface.lockCanvas(null);
                    }
                    if (canvas == null) {
                        return false;
                    }
                    bitmap.setHasAlpha(false);
                    canvas.drawBitmap(bitmap, 0f, 0f, opaqueBlitPaint);
                    encoderSurface.unlockCanvasAndPost(canvas);
                    return true;
                } catch (Throwable t) {
                    Log.w(TAG, "绘制至编码器 Surface 失败: " + t.getMessage());
                    return false;
                }
            }
        }

        private static int performPixelCopy(Window window, SurfaceView surface, Bitmap dest) throws InterruptedException {
            CountDownLatch latch = new CountDownLatch(1);
            int[] codeHolder = {PixelCopy.ERROR_TIMEOUT};
            PixelCopy.OnPixelCopyFinishedListener listener = copyResult -> {
                codeHolder[0] = copyResult;
                latch.countDown();
            };
            if (surface != null) {
                PixelCopy.request(surface, dest, listener, getCopyHandler());
            } else if (window != null) {
                PixelCopy.request(window, dest, listener, getCopyHandler());
            } else {
                return PixelCopy.ERROR_SOURCE_NO_DATA;
            }
            return latch.await(PIXEL_COPY_TIMEOUT_MS, TimeUnit.MILLISECONDS)
                    ? codeHolder[0]
                    : PixelCopy.ERROR_TIMEOUT;
        }

        private static boolean startsWithBytes(byte[] data, byte[] prefix) {
            if (data.length < prefix.length) {
                return false;
            }
            for (int i = 0; i < prefix.length; i++) {
                if (data[i] != prefix[i]) {
                    return false;
                }
            }
            return true;
        }

        private void audioDrainLoop() {
            byte[] adpcmBuf = new byte[8 + 960];
            int[] audioMeta = new int[3];
            try {
                while (running.get()) {
                    boolean drainedAny = false;
                    for (int burst = 0; burst < 4 && running.get(); burst++) {
                        int bytes = EngineBridge.pollAudioAdpcm(adpcmBuf, audioMeta);
                        if (bytes <= 8) {
                            break;
                        }
                        drainedAny = true;
                        int sampleRate = audioMeta[0] > 0 ? audioMeta[0] : 48000;
                        int channels = audioMeta[1] > 0 ? audioMeta[1] : 2;
                        int sampleFrames = audioMeta[2] > 0 ? audioMeta[2] : (bytes - 8);
                        writeNlsvAudioPacket(
                                CODEC_IMA_ADPCM,
                                sampleRate,
                                channels,
                                sampleFrames,
                                monotonicPtsUs(),
                                adpcmBuf,
                                bytes
                        );
                    }
                    if (!drainedAny && running.get()) {
                        Thread.sleep(10L);
                    }
                }
            } catch (IOException ioErr) {
                stop();
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
            } catch (Throwable t) {
                Log.w(TAG, "音频推流循环结束: " + t.getMessage());
            } finally {
                releaseAudioSession(audioSessionGen);
            }
        }

        private void writeNlsvAudioPacket(
                int codecId,
                int sampleRate,
                int channels,
                int sampleFrames,
                long ptsUs,
                byte[] payload,
                int payloadLen
        ) throws IOException {
            synchronized (writeLock) {
                if (!running.get()) {
                    throw new IOException("Stream stopped");
                }
                headerBuf[0] = 'N';
                headerBuf[1] = 'L';
                headerBuf[2] = 'S';
                headerBuf[3] = 'V';
                headerBuf[4] = (byte) (codecId & 0xFF);
                headerBuf[5] = 0;
                headerBuf[6] = (byte) ((sampleRate >>> 8) & 0xFF);
                headerBuf[7] = (byte) (sampleRate & 0xFF);
                headerBuf[8] = (byte) ((channels >>> 8) & 0xFF);
                headerBuf[9] = (byte) (channels & 0xFF);
                headerBuf[10] = (byte) ((sampleFrames >>> 8) & 0xFF);
                headerBuf[11] = (byte) (sampleFrames & 0xFF);
                headerBuf[12] = 0;
                headerBuf[13] = 1;
                headerBuf[14] = (byte) ((ptsUs >>> 40) & 0xFF);
                headerBuf[15] = (byte) ((ptsUs >>> 32) & 0xFF);
                headerBuf[16] = (byte) ((ptsUs >>> 24) & 0xFF);
                headerBuf[17] = (byte) ((ptsUs >>> 16) & 0xFF);
                headerBuf[18] = (byte) ((ptsUs >>> 8) & 0xFF);
                headerBuf[19] = (byte) (ptsUs & 0xFF);
                headerBuf[20] = (byte) ((payloadLen >>> 24) & 0xFF);
                headerBuf[21] = (byte) ((payloadLen >>> 16) & 0xFF);
                headerBuf[22] = (byte) ((payloadLen >>> 8) & 0xFF);
                headerBuf[23] = (byte) (payloadLen & 0xFF);

                sinkOut.write(headerBuf, 0, 24);
                sinkOut.write(payload, 0, payloadLen);
                sinkOut.flush();
            }
        }

        private void writeNlsvPacket(
                int codecId,
                int flags,
                int width,
                int height,
                int fullWidth,
                int fullHeight,
                long ptsUs,
                byte[] optionalPrefix,
                byte[] payload,
                int payloadLen
        ) throws IOException {
            int prefixLen = optionalPrefix != null ? optionalPrefix.length : 0;
            int totalLen = prefixLen + payloadLen;
            int effectiveFlags = flags;
            if ((effectiveFlags & FLAG_CONFIG) == 0 && GameKeyboard.isTextInputActive(activity)) {
                effectiveFlags |= FLAG_TEXT_INPUT;
            }
            synchronized (writeLock) {
                if (!running.get()) {
                    throw new IOException("Stream stopped");
                }
                headerBuf[0] = 'N';
                headerBuf[1] = 'L';
                headerBuf[2] = 'S';
                headerBuf[3] = 'V';
                headerBuf[4] = (byte) (codecId & 0xFF);
                headerBuf[5] = (byte) (effectiveFlags & 0xFF);
                headerBuf[6] = (byte) ((width >>> 8) & 0xFF);
                headerBuf[7] = (byte) (width & 0xFF);
                headerBuf[8] = (byte) ((height >>> 8) & 0xFF);
                headerBuf[9] = (byte) (height & 0xFF);
                headerBuf[10] = (byte) ((fullWidth >>> 8) & 0xFF);
                headerBuf[11] = (byte) (fullWidth & 0xFF);
                headerBuf[12] = (byte) ((fullHeight >>> 8) & 0xFF);
                headerBuf[13] = (byte) (fullHeight & 0xFF);
                headerBuf[14] = (byte) ((ptsUs >>> 40) & 0xFF);
                headerBuf[15] = (byte) ((ptsUs >>> 32) & 0xFF);
                headerBuf[16] = (byte) ((ptsUs >>> 24) & 0xFF);
                headerBuf[17] = (byte) ((ptsUs >>> 16) & 0xFF);
                headerBuf[18] = (byte) ((ptsUs >>> 8) & 0xFF);
                headerBuf[19] = (byte) (ptsUs & 0xFF);
                headerBuf[20] = (byte) ((totalLen >>> 24) & 0xFF);
                headerBuf[21] = (byte) ((totalLen >>> 16) & 0xFF);
                headerBuf[22] = (byte) ((totalLen >>> 8) & 0xFF);
                headerBuf[23] = (byte) (totalLen & 0xFF);

                sinkOut.write(headerBuf, 0, 24);
                if (prefixLen > 0) {
                    sinkOut.write(optionalPrefix, 0, prefixLen);
                }
                sinkOut.write(payload, 0, payloadLen);
                sinkOut.flush();
            }
        }

        private void releaseEncoderLocked() {
            Surface oldSurface;
            synchronized (surfaceLock) {
                oldSurface = encoderSurface;
                encoderSurface = null;
            }
            if (oldSurface != null) {
                try {
                    oldSurface.release();
                } catch (Throwable ignored) {
                }
            }

            MediaCodec oldCodec;
            synchronized (codecParamLock) {
                oldCodec = mediaCodec;
                mediaCodec = null;
                cachedCodecConfig = null;
            }

            Thread drainer = drainThread;
            drainThread = null;
            if (drainer != null && drainer != Thread.currentThread()) {
                try {
                    drainer.join(120L);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }

            if (oldCodec != null) {
                try {
                    oldCodec.stop();
                } catch (Throwable ignored) {
                }
                try {
                    oldCodec.release();
                } catch (Throwable ignored) {
                }
            }
        }

        void stop() {
            releaseAudioSession(audioSessionGen);
            if (!running.getAndSet(false)) {
                closeQuietly(sinkFd);
                stopAudioThread();
                releaseEncoderLocked();
                return;
            }
            synchronized (slotLock) {
                pendingSlot = null;
                slotLock.notifyAll();
            }
            synchronized (writeLock) {
                try {
                    sinkOut.close();
                } catch (IOException ignored) {
                }
            }
            closeQuietly(sinkFd);
            stopAudioThread();
            releaseEncoderLocked();
        }

        private void stopAudioThread() {
            Thread at = audioThread;
            audioThread = null;
            if (at != null && at != Thread.currentThread()) {
                at.interrupt();
                try {
                    at.join(150L);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
        }
    }
}
