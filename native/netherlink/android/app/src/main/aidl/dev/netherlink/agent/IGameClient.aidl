package dev.netherlink.agent;

import android.os.ParcelFileDescriptor;

// :game 进程登记给 agent 的回调对象。agent 通过它的 binder 死亡通知立即得知游戏进程退出。
interface IGameClient {
    String describe();

    // 截图：用 PixelCopy 抓游戏窗口，按 {scale, format: png|jpg, quality} 缩放编码后写到 path（agent 指定，
    // 在 nl/outbox 下）。阻塞到完成，返回 {"ok":true,"width":..,"height":..,"bytes":..} 或 {"ok":false,"error":{code,message}}
    String capture(String paramsJson, String path);

    // 只向当前游戏窗口分发，一次有界手势或取消请求。
    String gesture(String paramsJson);

    // 开启实时画面流：按 codecs 优先级（h265 -> h264 -> mjpeg）协商硬件编码或内存 MJPEG，持续向 sink 写入 NLSV 二进制帧
    String startStream(String paramsJson, in ParcelFileDescriptor sink);

    // 控制活跃画面流：{"op":"stop"|"keyframe"|"update", ...}
    String controlStream(String paramsJson);
}
