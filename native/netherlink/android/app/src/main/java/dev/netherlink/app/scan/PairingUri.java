package dev.netherlink.app.scan;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.util.Base64;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * 配对 URI（design.md §6.2）：netherlink://pair?v=1&pk=<PC 公钥>&ep=nl+tcp://host:port&ot=<一次性令牌>
 * ep 可以出现多次。自己解析查询串：Android 的 Uri.getQueryParameter 会把 '+' 解码成空格，而 nl+tcp:// 里的 '+' 是字面量。
 */
public final class PairingUri {
    /** 进程内已自动提示或已消费过的一次性令牌集合，避免取消后反复弹窗。 */
    private static final Set<String> HANDLED_CLIPBOARD_TOKENS = new HashSet<>();
    private static final byte PAIR_CIPHER_VERSION = 0x01;
    private static final int PAIR_CIPHER_NONCE_BYTES = 12;
    private static final int PAIR_CIPHER_TAG_BYTES = 12;
    private static final byte[] PAIR_CIPHER_ENC_KEY =
            "MCDevBench-PairLink-EncKey-2026!".getBytes(StandardCharsets.UTF_8);
    private static final byte[] PAIR_CIPHER_MAC_KEY =
            "MCDevBench-PairLink-MacKey-2026!".getBytes(StandardCharsets.UTF_8);

    public final String rawUri;
    public final int version;
    public final String publicKey;
    public final List<String> endpoints;
    public final String token;
    /** 电脑名（经 adb 或远程配对链接带上，用于确认对话框）；可为 null */
    public final String pcName;
    /** 桌面 IDE 经已授权 ADB 通道发起的免交互静默自动配对标记 */
    public final boolean silent;

    private PairingUri(
            String rawUri,
            int version,
            String publicKey,
            List<String> endpoints,
            String token,
            String pcName,
            boolean silent
    ) {
        this.rawUri = rawUri;
        this.version = version;
        this.publicKey = publicKey;
        this.endpoints = endpoints;
        this.token = token;
        this.pcName = pcName;
        this.silent = silent;
    }

    /** 从任意文本（含聊天转发前后文字）中提取首个合法配对 URI 子串；不存在时返回 null。 */
    public static String extractRawUri(String text) {
        if (text == null) {
            return null;
        }
        String lower = text.toLowerCase();
        int idx = lower.indexOf("mcdevbench://pair?");
        if (idx < 0) {
            idx = lower.indexOf("netherlink-mcdk://pair?");
        }
        if (idx < 0) {
            return null;
        }
        int end = idx;
        while (end < text.length()) {
            char c = text.charAt(end);
            if (Character.isWhitespace(c) || c == '"' || c == '\'' || c == '<' || c == '>') {
                break;
            }
            end++;
        }
        return end > idx ? text.substring(idx, end) : null;
    }

    public static synchronized boolean isClipboardTokenHandled(String token) {
        return token != null && HANDLED_CLIPBOARD_TOKENS.contains(token);
    }

    public static synchronized void markClipboardTokenHandled(String token) {
        if (token != null && !token.isEmpty()) {
            HANDLED_CLIPBOARD_TOKENS.add(token);
        }
    }

    /** 从系统剪贴板读取配对链接（需在 Activity 获得窗口焦点后调用）；无合法链接时返回 null。 */
    public static PairingUri readFromClipboard(Context context, boolean onlyUnhandled) {
        if (context == null) {
            return null;
        }
        try {
            ClipboardManager cm = context.getSystemService(ClipboardManager.class);
            if (cm == null || !cm.hasPrimaryClip()) {
                return null;
            }
            ClipData clip = cm.getPrimaryClip();
            if (clip == null || clip.getItemCount() == 0) {
                return null;
            }
            CharSequence cs = clip.getItemAt(0).getText();
            if (cs == null || cs.length() == 0 || cs.length() > 4096) {
                return null;
            }
            PairingUri parsed = parse(cs.toString());
            if (parsed == null) {
                return null;
            }
            if (onlyUnhandled && isClipboardTokenHandled(parsed.token)) {
                return null;
            }
            return parsed;
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** 不是 MCDevBench 配对 URI 时返回 null（支持自动剥离前后说明文字）。 */
    public static PairingUri parse(String text) {
        String extracted = extractRawUri(text);
        if (extracted == null) {
            return null;
        }
        String trimmed = extracted.trim();
        String prefix = "mcdevbench://pair?";
        String legacyPrefix = "netherlink-mcdk://pair?";
        String matchedPrefix;
        if (trimmed.regionMatches(true, 0, prefix, 0, prefix.length())) {
            matchedPrefix = prefix;
        } else if (trimmed.regionMatches(true, 0, legacyPrefix, 0, legacyPrefix.length())) {
            matchedPrefix = legacyPrefix;
        } else {
            return null;
        }
        int version = 0;
        String publicKey = null;
        String token = null;
        String pcName = null;
        boolean silent = false;
        List<String> endpoints = new ArrayList<>();
        String queryPart = trimmed.substring(matchedPrefix.length());
        if (queryPart.startsWith("c=")) {
            int amp = queryPart.indexOf('&');
            String cipherPart = amp >= 0 ? queryPart.substring(2, amp) : queryPart.substring(2);
            queryPart = decryptCipherQuery(cipherPart);
            if (queryPart == null) {
                return null;
            }
        }
        for (String pair : queryPart.split("&")) {
            int equals = pair.indexOf('=');
            if (equals <= 0) {
                continue;
            }
            String key = pair.substring(0, equals);
            String value = percentDecode(pair.substring(equals + 1));
            switch (key) {
                case "v":
                    try {
                        version = Integer.parseInt(value);
                    } catch (NumberFormatException ignored) {
                        return null;
                    }
                    break;
                case "pk":
                    publicKey = value;
                    break;
                case "ot":
                    token = value;
                    break;
                case "pc":
                    pcName = value;
                    break;
                case "silent":
                    silent = "1".equals(value) || "true".equalsIgnoreCase(value);
                    break;
                case "ep":
                    if (value.startsWith("nl tcp://")) {
                        value = "nl+tcp://" + value.substring("nl tcp://".length()); // 被其他工具按表单编码过
                    }
                    endpoints.add(value);
                    break;
                default:
                    break;
            }
        }
        if (version != 1 || endpoints.isEmpty() || token == null || token.isEmpty()) {
            return null;
        }
        return new PairingUri(trimmed, version, publicKey, endpoints, token, pcName, silent);
    }

    /** 解密 mcdevbench://pair?c=<Base64URL> 密文参数，验签失败或格式无效时返回 null。 */
    private static String decryptCipherQuery(String cipherB64Url) {
        if (cipherB64Url == null || cipherB64Url.isEmpty() || (cipherB64Url.length() % 4) == 1) {
            return null;
        }
        for (int i = 0; i < cipherB64Url.length(); i++) {
            char ch = cipherB64Url.charAt(i);
            boolean valid = (ch >= 'A' && ch <= 'Z')
                    || (ch >= 'a' && ch <= 'z')
                    || (ch >= '0' && ch <= '9')
                    || ch == '-'
                    || ch == '_';
            if (!valid) {
                return null;
            }
        }
        try {
            byte[] packet = Base64.decode(cipherB64Url, Base64.URL_SAFE);
            int minLen = 1 + PAIR_CIPHER_NONCE_BYTES + 1 + PAIR_CIPHER_TAG_BYTES;
            if (packet == null || packet.length < minLen || packet[0] != PAIR_CIPHER_VERSION) {
                return null;
            }
            int macInputLen = packet.length - PAIR_CIPHER_TAG_BYTES;
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(PAIR_CIPHER_MAC_KEY, "HmacSHA256"));
            mac.update(packet, 0, macInputLen);
            byte[] expectedMac = mac.doFinal();
            int diff = 0;
            for (int i = 0; i < PAIR_CIPHER_TAG_BYTES; i++) {
                diff |= (packet[macInputLen + i] ^ expectedMac[i]) & 0xFF;
            }
            if (diff != 0) {
                return null;
            }

            byte[] nonce = Arrays.copyOfRange(packet, 1, 1 + PAIR_CIPHER_NONCE_BYTES);
            int cipherOffset = 1 + PAIR_CIPHER_NONCE_BYTES;
            int cipherSize = macInputLen - cipherOffset;
            byte[] plain = new byte[cipherSize];

            Mac encMac = Mac.getInstance("HmacSHA256");
            encMac.init(new SecretKeySpec(PAIR_CIPHER_ENC_KEY, "HmacSHA256"));
            byte[] counterBuf = new byte[4];
            int offset = 0;
            int counter = 0;
            while (offset < cipherSize) {
                counterBuf[0] = (byte) ((counter >>> 24) & 0xFF);
                counterBuf[1] = (byte) ((counter >>> 16) & 0xFF);
                counterBuf[2] = (byte) ((counter >>> 8) & 0xFF);
                counterBuf[3] = (byte) (counter & 0xFF);
                encMac.reset();
                encMac.update(nonce);
                byte[] ks = encMac.doFinal(counterBuf);
                int chunk = Math.min(32, cipherSize - offset);
                for (int i = 0; i < chunk; i++) {
                    plain[offset + i] = (byte) (packet[cipherOffset + offset + i] ^ ks[i]);
                }
                offset += chunk;
                counter++;
            }
            return new String(plain, StandardCharsets.UTF_8);
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** 只解码 %XX，不把 '+' 当作空格。 */
    private static String percentDecode(String text) {
        if (text.indexOf('%') < 0) {
            return text;
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        for (int index = 0; index < bytes.length; index++) {
            if (bytes[index] == '%' && index + 2 < bytes.length) {
                int high = Character.digit(bytes[index + 1], 16);
                int low = Character.digit(bytes[index + 2], 16);
                if (high >= 0 && low >= 0) {
                    out.write(high * 16 + low);
                    index += 2;
                    continue;
                }
            }
            out.write(bytes[index]);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    /** 本机回环端点：经 adb reverse 转到电脑的 USB 路线。 */
    public static boolean isLoopback(String endpoint) {
        String address = endpoint.replace("nl+tcp://", "");
        return address.startsWith("127.0.0.1:") || address.startsWith("localhost:") || address.startsWith("[::1]:");
    }

    /** 带 USB（回环）端点：经 adb 发来的配对请求。 */
    public boolean viaUsb() {
        for (String endpoint : endpoints) {
            if (isLoopback(endpoint)) {
                return true;
            }
        }
        return false;
    }

    /** 局域网端点（去掉回环端点）。 */
    public List<String> lanEndpoints() {
        List<String> lan = new ArrayList<>();
        for (String endpoint : endpoints) {
            if (!isLoopback(endpoint)) {
                lan.add(endpoint);
            }
        }
        return lan;
    }

    /** 界面上显示的地址，例如 192.168.1.10:47100。 */
    public String displayAddress() {
        return endpoints.get(0).replace("nl+tcp://", "");
    }
}
