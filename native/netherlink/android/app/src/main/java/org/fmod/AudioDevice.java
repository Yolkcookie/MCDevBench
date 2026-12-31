package org.fmod;

import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.util.Log;

import dev.netherlink.game.EngineBridge;

/**
 * 与引擎内置 org.fmod.AudioDevice 保持 100% 字节码签名兼容的音频输出桥：
 * 游戏类加载器（DexPathList）优先加载宿主 APK 中的本类，既原样驱动系统 AudioTrack 保证手机本机正常发声，
 * 又在真机开启实时串流时零权限将 16-bit PCM 采样镜像至 EngineBridge 编码传输（安卓模拟器自动快筛跳过）。
 */
public class AudioDevice {
    private static final String TAG = "fmod";

    private final Object mLock = new Object();
    private volatile AudioTrack mTrack = null;
    private volatile int mChannels = 2;
    private volatile int mSampleRate = 48000;

    public AudioDevice() {
    }

    private int fetchChannelConfigFromCount(int count) {
        if (count == 1) {
            return AudioFormat.CHANNEL_CONFIGURATION_MONO; // 2
        }
        if (count == 2) {
            return AudioFormat.CHANNEL_CONFIGURATION_STEREO; // 3
        }
        if (count == 6) {
            return AudioFormat.CHANNEL_OUT_5POINT1; // 252
        }
        if (count == 8) {
            return AudioFormat.CHANNEL_OUT_7POINT1_SURROUND; // 6396
        }
        return 0;
    }

    @SuppressWarnings("deprecation")
    public boolean init(int channels, int sampleRate, int blockSize, int numBlocks) {
        int channelConfig = fetchChannelConfigFromCount(channels);
        int minBufferSize = AudioTrack.getMinBufferSize(
                sampleRate,
                channelConfig,
                AudioFormat.ENCODING_PCM_16BIT
        );
        if (minBufferSize < 0) {
            Log.w(TAG, "AudioDevice::init : Couldn't query minimum buffer size, possibly unsupported sample rate or channel count");
        } else {
            Log.i(TAG, "AudioDevice::init : Min buffer size: " + minBufferSize + " bytes");
        }
        int requestedBytes = blockSize * numBlocks * channels * 2;
        int actualBufferSize = requestedBytes > minBufferSize ? requestedBytes : minBufferSize;
        Log.i(TAG, "AudioDevice::init : Actual buffer size: " + actualBufferSize + " bytes");

        AudioTrack track;
        try {
            track = new AudioTrack(
                    AudioManager.STREAM_MUSIC,
                    sampleRate,
                    channelConfig,
                    AudioFormat.ENCODING_PCM_16BIT,
                    actualBufferSize,
                    AudioTrack.MODE_STREAM
            );
        } catch (IllegalArgumentException e) {
            Log.e(TAG, "AudioDevice::init : AudioTrack creation caused IllegalArgumentException");
            return false;
        }

        try {
            track.play();
            synchronized (mLock) {
                mTrack = track;
                mChannels = channels > 0 ? channels : 2;
                mSampleRate = sampleRate > 0 ? sampleRate : 48000;
            }
            return true;
        } catch (IllegalStateException e) {
            Log.e(TAG, "AudioDevice::init : AudioTrack play caused IllegalStateException");
            track.release();
            return false;
        }
    }

    public void write(short[] data, int length) {
        int channels;
        int sampleRate;
        synchronized (mLock) {
            AudioTrack track = mTrack;
            channels = mChannels;
            sampleRate = mSampleRate;
            if (track != null) {
                try {
                    track.write(data, 0, length);
                } catch (IllegalStateException e) {
                    Log.w(TAG, "AudioDevice::write : AudioTrack write caused IllegalStateException");
                }
            }
        }
        EngineBridge.mirrorPcm16(data, length, channels, sampleRate);
    }

    public void close() {
        AudioTrack track;
        synchronized (mLock) {
            track = mTrack;
            mTrack = null;
        }
        if (track == null) {
            return;
        }
        try {
            track.stop();
        } catch (IllegalStateException e) {
            Log.e(TAG, "AudioDevice::close : AudioTrack stop caused IllegalStateException");
        }
        track.release();
    }
}
