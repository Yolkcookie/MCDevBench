package dev.netherlink.game;

import android.app.Activity;
import android.os.Build;

import com.facebook.react.bridge.Callback;

import java.io.File;
import java.util.Locale;

/**
 * 游戏内 Python 桥：经 libnetherlink_game.so 转发到 dev 版引擎导出的 nativeJsCall。
 * 只在游戏类加载器中加载，保证与 libminecraftpe.so 处在同一个 linker namespace。
 */
public final class EngineBridge {
    static {
        System.loadLibrary("netherlink_game");
    }

    private static boolean initialized;
    private static Boolean cachedEmulatorRuntime;
    private static volatile boolean audioStreamActive;

    private EngineBridge() {}

    /**
     * 判断当前是否运行在安卓模拟器或跨架构二进制转译（ndk_translation / houdini）环境中。
     * 安卓模拟器在宿主机由 QEMU 直接输出系统音频，跳过进程内 FMOD GOT 钩子以防破坏跨架构回调跳板。
     */
    static synchronized boolean isEmulatorRuntime() {
        if (cachedEmulatorRuntime != null) {
            return cachedEmulatorRuntime;
        }
        String fp = (Build.FINGERPRINT != null ? Build.FINGERPRINT : "").toLowerCase(Locale.ROOT);
        String model = (Build.MODEL != null ? Build.MODEL : "").toLowerCase(Locale.ROOT);
        String hw = (Build.HARDWARE != null ? Build.HARDWARE : "").toLowerCase(Locale.ROOT);
        String prod = (Build.PRODUCT != null ? Build.PRODUCT : "").toLowerCase(Locale.ROOT);
        boolean isEmu = fp.startsWith("generic")
                || fp.contains("emulator")
                || fp.contains("sdk_gphone")
                || model.contains("sdk_gphone")
                || model.contains("emulator")
                || model.contains("android sdk built for")
                || hw.contains("ranchu")
                || hw.contains("goldfish")
                || prod.contains("sdk_gphone")
                || prod.contains("emulator")
                || prod.contains("vbox")
                || new File("/system/lib64/libndk_translation.so").exists()
                || new File("/system/lib64/libhoudini.so").exists();
        cachedEmulatorRuntime = isEmu;
        return isEmu;
    }

    static synchronized void initialize(String enginePath) {
        if (!initialized) {
            nativeInitialize(enginePath);
            initialized = true;
        }
    }

    /** message：{"module_name":..., "func_name":..., "args":[...], "use_instance":false} */
    static void call(Activity activity, String message, Callback callback) {
        nativeJsCall(activity, message, callback);
    }

    static void installAudioTap() {
        if (isEmulatorRuntime()) {
            return;
        }
        try {
            nativeInstallAudioTap();
        } catch (Throwable ignored) {
        }
    }

    static void setAudioStreamActive(boolean active) {
        if (isEmulatorRuntime()) {
            audioStreamActive = false;
            return;
        }
        audioStreamActive = active;
        try {
            nativeSetAudioStreamActive(active);
        } catch (Throwable ignored) {
        }
    }

    /**
     * 供 org.fmod.AudioDevice.write 镜像 16-bit PCM 音频采样；未推流或模拟器环境下单次布尔读取直接短路。
     */
    public static void mirrorPcm16(short[] data, int numShorts, int channels, int sampleRate) {
        if (!audioStreamActive || data == null || numShorts <= 0 || channels <= 0) {
            return;
        }
        try {
            nativeMirrorPcm16(data, Math.min(numShorts, data.length), channels, sampleRate);
        } catch (Throwable ignored) {
        }
    }

    static int pollAudioAdpcm(byte[] outBuf, int[] outMeta) {
        if (isEmulatorRuntime()) {
            return 0;
        }
        try {
            return nativePollAudioAdpcm(outBuf, outMeta);
        } catch (Throwable ignored) {
            return 0;
        }
    }

    private static native void nativeInitialize(String enginePath);

    private static native void nativeJsCall(Object activity, String message, Object callback);

    private static native void nativeInstallAudioTap();

    private static native void nativeSetAudioStreamActive(boolean active);

    private static native void nativeMirrorPcm16(short[] pcmData, int numShorts, int channels, int sampleRate);

    private static native int nativePollAudioAdpcm(byte[] outBuf, int[] outMeta);
}
