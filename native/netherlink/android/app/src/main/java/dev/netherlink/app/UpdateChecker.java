package dev.netherlink.app;

import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.HttpsURLConnection;

import dev.netherlink.BuildConfig;

/**
 * 手机端在线检查更新器：请求 GitHub Releases API 比对当前 APK 版本与最新发布版本。
 */
public final class UpdateChecker {
    public static final String GITHUB_REPO_URL = "https://github.com/Yolkcookie/MCDevBench";
    public static final String RELEASES_PAGE_URL = GITHUB_REPO_URL + "/releases";
    private static final String LATEST_API_URL = "https://api.github.com/repos/Yolkcookie/MCDevBench/releases/latest";

    public enum Status { UP_TO_DATE, UPDATE_AVAILABLE, NO_RELEASE, ERROR }

    public static final class Result {
        public final Status status;
        public final String currentVersion;
        public final String latestVersion;
        public final String notes;
        public final String downloadUrl;
        public final String errorMessage;

        Result(Status status, String currentVersion, String latestVersion, String notes,
               String downloadUrl, String errorMessage) {
            this.status = status;
            this.currentVersion = currentVersion;
            this.latestVersion = latestVersion;
            this.notes = notes;
            this.downloadUrl = downloadUrl;
            this.errorMessage = errorMessage;
        }
    }

    public interface Callback {
        void onResult(Result result);
    }

    private UpdateChecker() {}

    public static void checkAsync(Callback callback) {
        Handler main = new Handler(Looper.getMainLooper());
        new Thread(() -> {
            Result res = checkBlocking();
            main.post(() -> callback.onResult(res));
        }, "mcdevbench-update-check").start();
    }

    private static Result checkBlocking() {
        String current = BuildConfig.VERSION_NAME;
        HttpsURLConnection conn = null;
        try {
            URL url = new URL(LATEST_API_URL);
            conn = (HttpsURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("User-Agent", "MCDevBench-Android/" + current);
            conn.setRequestProperty("Accept", "application/vnd.github+json");

            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                return new Result(Status.NO_RELEASE, current, current, "", RELEASES_PAGE_URL, null);
            }
            if (code < 200 || code >= 300) {
                return new Result(Status.ERROR, current, null, "", RELEASES_PAGE_URL, "HTTP " + code);
            }

            StringBuilder sb = new StringBuilder();
            try (InputStream in = conn.getInputStream();
                 BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line).append('\n');
                    if (sb.length() > 262144) {
                        break;
                    }
                }
            }

            JSONObject json = new JSONObject(sb.toString());
            String tag = normalizeVersion(json.optString("tag_name", ""));
            if (tag.isEmpty()) {
                tag = normalizeVersion(json.optString("name", ""));
            }
            if (tag.isEmpty()) {
                return new Result(Status.NO_RELEASE, current, current, "", RELEASES_PAGE_URL, null);
            }

            String htmlUrl = json.optString("html_url", RELEASES_PAGE_URL);
            String apkUrl = null;
            String apkVersion = null;
            JSONArray assets = json.optJSONArray("assets");
            if (assets != null) {
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject asset = assets.optJSONObject(i);
                    if (asset == null) {
                        continue;
                    }
                    String name = asset.optString("name", "");
                    String dl = asset.optString("browser_download_url", "");
                    if (name.toLowerCase().endsWith(".apk") && dl.startsWith("https://")) {
                        apkUrl = dl;
                        apkVersion = extractVersionFromApkName(name);
                        break;
                    }
                }
            }

            if (apkUrl == null) {
                // 该 Release 不包含手机连接器 APK 资产（例如仅桌面端补丁），不误报手机端需升级
                return new Result(Status.UP_TO_DATE, current, current, "", htmlUrl, null);
            }

            String effectiveLatest = (apkVersion != null && !apkVersion.isEmpty()) ? apkVersion : tag;
            String body = json.optString("body", "").trim();
            if (body.length() > 420) {
                body = body.substring(0, 420) + "…";
            }

            boolean newer = compareSemver(current, effectiveLatest) < 0;
            return new Result(
                    newer ? Status.UPDATE_AVAILABLE : Status.UP_TO_DATE,
                    current,
                    effectiveLatest,
                    body,
                    apkUrl,
                    null
            );
        } catch (Exception e) {
            return new Result(Status.ERROR, current, null, "", RELEASES_PAGE_URL,
                    e.getMessage() != null ? e.getMessage() : "网络连接异常");
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private static String extractVersionFromApkName(String assetName) {
        if (assetName == null) {
            return null;
        }
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)\\.apk$", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(assetName.trim());
        return m.find() ? m.group(1) : null;
    }

    private static String normalizeVersion(String raw) {
        if (raw == null) {
            return "";
        }
        String s = raw.trim();
        if (s.startsWith("v") || s.startsWith("V")) {
            s = s.substring(1);
        } else if (s.toLowerCase().startsWith("release-")) {
            s = s.substring("release-".length());
        }
        return s.trim();
    }

    private static int compareSemver(String a, String b) {
        String cleanA = normalizeVersion(a).split("\\+")[0];
        String cleanB = normalizeVersion(b).split("\\+")[0];
        int[] va = parseParts(cleanA);
        int[] vb = parseParts(cleanB);
        for (int i = 0; i < 3; i++) {
            if (va[i] != vb[i]) {
                return Integer.compare(va[i], vb[i]);
            }
        }
        int dashA = cleanA.indexOf('-');
        int dashB = cleanB.indexOf('-');
        String preA = dashA >= 0 ? cleanA.substring(dashA + 1) : "";
        String preB = dashB >= 0 ? cleanB.substring(dashB + 1) : "";
        if (preA.isEmpty() && preB.isEmpty()) {
            return 0;
        }
        if (preA.isEmpty()) {
            return 1;
        }
        if (preB.isEmpty()) {
            return -1;
        }
        String[] segsA = preA.split("\\.");
        String[] segsB = preB.split("\\.");
        int len = Math.max(segsA.length, segsB.length);
        for (int i = 0; i < len; i++) {
            if (i >= segsA.length) {
                return -1;
            }
            if (i >= segsB.length) {
                return 1;
            }
            String sa = segsA[i];
            String sb = segsB[i];
            if (sa.equals(sb)) {
                continue;
            }
            boolean numA = sa.matches("\\d+");
            boolean numB = sb.matches("\\d+");
            if (numA && numB) {
                if (sa.length() != sb.length()) {
                    return Integer.compare(sa.length(), sb.length());
                }
                return sa.compareTo(sb);
            }
            if (numA != numB) {
                return numA ? -1 : 1;
            }
            return sa.compareTo(sb);
        }
        return 0;
    }

    private static int[] parseParts(String ver) {
        int[] out = new int[]{0, 0, 0};
        if (ver == null) {
            return out;
        }
        String core = ver.split("-")[0];
        String[] parts = core.split("\\.");
        for (int i = 0; i < Math.min(3, parts.length); i++) {
            try {
                out[i] = Integer.parseInt(parts[i].trim());
            } catch (NumberFormatException ignored) {
                out[i] = 0;
            }
        }
        return out;
    }
}
