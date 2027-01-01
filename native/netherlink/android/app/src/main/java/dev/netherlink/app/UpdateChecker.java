package dev.netherlink.app;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import javax.net.ssl.HttpsURLConnection;

import dev.netherlink.BuildConfig;

/**
 * 手机端在线检查与下载更新器：并发请求 GitHub 与 Gitee Releases API 比对当前 APK 版本与最新发布版本，
 * 自动择优选择版本更高或响应更快的平台，并支持在应用内流式拉取 APK 及主源失败自动回退备用源。
 */
public final class UpdateChecker {
    public static final String GITHUB_REPO_URL = "https://github.com/Yolkcookie/MCDevBench";
    public static final String GITHUB_RELEASES_PAGE_URL = GITHUB_REPO_URL + "/releases";
    /** 向后兼容常量别名，指向 GitHub Releases 页面 */
    public static final String RELEASES_PAGE_URL = GITHUB_RELEASES_PAGE_URL;
    private static final String GITHUB_LATEST_API_URL =
            "https://api.github.com/repos/Yolkcookie/MCDevBench/releases/latest";

    public static final String GITEE_REPO_URL = "https://gitee.com/Yolkcookie/mcdev-bench";
    public static final String GITEE_RELEASES_PAGE_URL = GITEE_REPO_URL + "/releases";
    private static final String GITEE_LATEST_API_URL =
            "https://gitee.com/api/v5/repos/Yolkcookie/mcdev-bench/releases/latest";

    /** 任一平台率先返回有效版本结果后，等待另一平台合并最高版本与备用源的宽限时间（毫秒） */
    private static final long DUAL_SOURCE_GRACE_WINDOW_MS = 1500L;

    public enum Status { UP_TO_DATE, UPDATE_AVAILABLE, NO_RELEASE, ERROR }

    public enum Source {
        GITHUB("GitHub", GITHUB_REPO_URL, GITHUB_RELEASES_PAGE_URL, GITHUB_LATEST_API_URL, "application/vnd.github+json"),
        GITEE("Gitee", GITEE_REPO_URL, GITEE_RELEASES_PAGE_URL, GITEE_LATEST_API_URL, "application/json");

        public final String displayName;
        public final String repoUrl;
        public final String releasesPageUrl;
        public final String latestApiUrl;
        public final String acceptHeader;

        Source(String displayName, String repoUrl, String releasesPageUrl, String latestApiUrl, String acceptHeader) {
            this.displayName = displayName;
            this.repoUrl = repoUrl;
            this.releasesPageUrl = releasesPageUrl;
            this.latestApiUrl = latestApiUrl;
            this.acceptHeader = acceptHeader;
        }
    }

    public static final class Result {
        public final Status status;
        public final String currentVersion;
        public final String latestVersion;
        public final String notes;
        public final String downloadUrl;
        public final String pageUrl;
        public final Source source;
        public final String fallbackDownloadUrl;
        public final Source fallbackSource;
        public final String fallbackPageUrl;
        public final String errorMessage;

        Result(Status status,
               String currentVersion,
               String latestVersion,
               String notes,
               String downloadUrl,
               String pageUrl,
               Source source,
               String fallbackDownloadUrl,
               Source fallbackSource,
               String fallbackPageUrl,
               String errorMessage) {
            this.status = status;
            this.currentVersion = currentVersion;
            this.latestVersion = latestVersion;
            this.notes = notes;
            this.downloadUrl = downloadUrl;
            this.pageUrl = pageUrl;
            this.source = source;
            this.fallbackDownloadUrl = fallbackDownloadUrl;
            this.fallbackSource = fallbackSource;
            this.fallbackPageUrl = fallbackPageUrl;
            this.errorMessage = errorMessage;
        }

        public String sourceDisplayName() {
            return source != null ? source.displayName : "GitHub";
        }

        public String fallbackSourceDisplayName() {
            return fallbackSource != null ? fallbackSource.displayName : "";
        }

        public boolean hasFallbackDownload() {
            return fallbackDownloadUrl != null && fallbackDownloadUrl.startsWith("https://")
                    && !fallbackDownloadUrl.equals(downloadUrl);
        }
    }

    public interface Callback {
        void onResult(Result result);
    }

    public static final class CancelToken {
        private final AtomicBoolean cancelled = new AtomicBoolean(false);

        public void cancel() {
            cancelled.set(true);
        }

        public boolean isCancelled() {
            return cancelled.get();
        }
    }

    public interface DownloadCallback {
        void onProgress(long downloadedBytes, long totalBytes);
        void onSuccess(String apkFileName);
        void onError(String errorMessage);

        /** 当主源拉取失败并自动切换至备用平台重试时触发（默认空实现以保持向后兼容） */
        default void onSwitchingSource(Source fromSource, Source toSource, String reason) {}
    }

    private static final class SourceOutcome {
        final Source source;
        final Result result;
        final int arrivalOrder;

        SourceOutcome(Source source, Result result, int arrivalOrder) {
            this.source = source;
            this.result = result;
            this.arrivalOrder = arrivalOrder;
        }
    }

    private UpdateChecker() {}

    /**
     * 并发检查 GitHub 与 Gitee 两个平台的最新 Release，择优返回最新或响应更快的平台结果。
     */
    public static void checkAsync(Callback callback) {
        final Handler main = new Handler(Looper.getMainLooper());
        final String current = BuildConfig.VERSION_NAME;
        final Source[] sources = new Source[]{Source.GITHUB, Source.GITEE};

        final Object lock = new Object();
        final List<SourceOutcome> completed = new ArrayList<>(sources.length);
        final AtomicBoolean finished = new AtomicBoolean(false);
        final AtomicBoolean graceScheduled = new AtomicBoolean(false);
        final List<AtomicReference<HttpsURLConnection>> activeConns = new ArrayList<>(sources.length);
        for (int i = 0; i < sources.length; i++) {
            activeConns.add(new AtomicReference<>(null));
        }

        final Runnable[] graceRunnableHolder = new Runnable[1];
        final Runnable finalizeCheck = () -> {
            if (!finished.compareAndSet(false, true)) {
                return;
            }
            if (graceRunnableHolder[0] != null) {
                main.removeCallbacks(graceRunnableHolder[0]);
            }
            final List<HttpsURLConnection> toClose = new ArrayList<>(activeConns.size());
            for (AtomicReference<HttpsURLConnection> ref : activeConns) {
                HttpsURLConnection c = ref.getAndSet(null);
                if (c != null) {
                    toClose.add(c);
                }
            }
            if (!toClose.isEmpty()) {
                new Thread(() -> {
                    for (HttpsURLConnection c : toClose) {
                        try {
                            c.disconnect();
                        } catch (Throwable ignored) {
                            // ignore
                        }
                    }
                }, "mcdevbench-update-abort").start();
            }
            final List<SourceOutcome> snapshot;
            synchronized (lock) {
                snapshot = new ArrayList<>(completed);
            }
            Result merged = mergeOutcomes(snapshot, current);
            main.post(() -> callback.onResult(merged));
        };
        graceRunnableHolder[0] = finalizeCheck;

        for (int i = 0; i < sources.length; i++) {
            final Source source = sources[i];
            final AtomicReference<HttpsURLConnection> connRef = activeConns.get(i);
            new Thread(() -> {
                Result res = checkSingleSourceBlocking(source, current, connRef, finished);
                if (finished.get()) {
                    return;
                }
                boolean allDone;
                boolean isDecisive = (res.status == Status.UPDATE_AVAILABLE || res.status == Status.UP_TO_DATE);
                synchronized (lock) {
                    if (finished.get()) {
                        return;
                    }
                    completed.add(new SourceOutcome(source, res, completed.size()));
                    allDone = completed.size() >= sources.length;
                }
                if (allDone) {
                    finalizeCheck.run();
                } else if (isDecisive && graceScheduled.compareAndSet(false, true)) {
                    main.postDelayed(finalizeCheck, DUAL_SOURCE_GRACE_WINDOW_MS);
                }
            }, "mcdevbench-update-" + source.name().toLowerCase(Locale.ROOT)).start();
        }
    }

    /**
     * 指定单个仓库平台检查最新 Release。
     */
    public static void checkAsync(Source source, Callback callback) {
        final Handler main = new Handler(Looper.getMainLooper());
        final String current = BuildConfig.VERSION_NAME;
        final Source target = source != null ? source : Source.GITHUB;
        new Thread(() -> {
            Result res = checkSingleSourceBlocking(target, current, new AtomicReference<>(null), new AtomicBoolean(false));
            main.post(() -> callback.onResult(res));
        }, "mcdevbench-update-" + target.name().toLowerCase(Locale.ROOT)).start();
    }

    /**
     * 依据双源检测结果按主源优先、备用源容灾回退策略拉取并校验 APK 安装包。
     */
    public static void downloadApkWithFallbackAsync(
            Context context,
            Result result,
            CancelToken cancelToken,
            DownloadCallback callback
    ) {
        if (result == null || result.downloadUrl == null || result.downloadUrl.isEmpty()) {
            new Handler(Looper.getMainLooper()).post(() -> callback.onError("未找到可用的安装包下载地址"));
            return;
        }
        downloadApkAsync(context, result.downloadUrl, result.latestVersion, cancelToken, new DownloadCallback() {
            @Override
            public void onProgress(long downloadedBytes, long totalBytes) {
                callback.onProgress(downloadedBytes, totalBytes);
            }

            @Override
            public void onSuccess(String apkFileName) {
                callback.onSuccess(apkFileName);
            }

            @Override
            public void onError(String primaryError) {
                if (cancelToken != null && cancelToken.isCancelled()) {
                    return;
                }
                if (!result.hasFallbackDownload()) {
                    callback.onError(primaryError);
                    return;
                }
                Source primarySrc = result.source != null ? result.source : Source.GITHUB;
                Source fallbackSrc = result.fallbackSource != null
                        ? result.fallbackSource
                        : (primarySrc == Source.GITHUB ? Source.GITEE : Source.GITHUB);
                callback.onSwitchingSource(primarySrc, fallbackSrc, primaryError);
                downloadApkAsync(context, result.fallbackDownloadUrl, result.latestVersion, cancelToken, new DownloadCallback() {
                    @Override
                    public void onProgress(long downloadedBytes, long totalBytes) {
                        callback.onProgress(downloadedBytes, totalBytes);
                    }

                    @Override
                    public void onSuccess(String apkFileName) {
                        callback.onSuccess(apkFileName);
                    }

                    @Override
                    public void onError(String fallbackError) {
                        callback.onError(primarySrc.displayName + ": " + primaryError
                                + "；" + fallbackSrc.displayName + ": " + fallbackError);
                    }
                });
            }
        });
    }

    /**
     * 从 GitHub / Gitee Release 资产 URL 直接流式拉取新版连接器 APK 至 <filesDir>/nl/inbox/ 并校验 ZIP 魔数、包名与版本完整性。
     */
    public static void downloadApkAsync(
            Context context,
            String downloadUrl,
            String targetVersion,
            CancelToken cancelToken,
            DownloadCallback callback
    ) {
        final Context appCtx = context.getApplicationContext();
        final Handler main = new Handler(Looper.getMainLooper());
        new Thread(() -> {
            File partFile = null;
            HttpsURLConnection conn = null;
            try {
                String apkName = resolveSafeFileNameFromUrl(downloadUrl, targetVersion);
                File inbox = UpdateApkProvider.inboxDir(appCtx);
                if (!inbox.isDirectory() && !inbox.mkdirs()) {
                    throw new IllegalStateException("无法创建更新缓存目录");
                }
                partFile = new File(inbox, apkName + ".nlpart");
                if (partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                }

                String currentUrl = downloadUrl;
                int redirects = 0;
                while (true) {
                    if (cancelToken != null && cancelToken.isCancelled()) {
                        return;
                    }
                    URL url = new URL(currentUrl);
                    if (!"https".equalsIgnoreCase(url.getProtocol())) {
                        throw new IllegalArgumentException("仅允许通过 HTTPS 安全拉取更新包");
                    }
                    conn = (HttpsURLConnection) url.openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setRequestMethod("GET");
                    conn.setConnectTimeout(12_000);
                    conn.setReadTimeout(20_000);
                    conn.setRequestProperty("User-Agent", "MCDevBench-Android/" + BuildConfig.VERSION_NAME);
                    conn.setRequestProperty("Accept", "application/octet-stream,*/*");

                    int code = conn.getResponseCode();
                    if (code == HttpURLConnection.HTTP_MOVED_PERM
                            || code == HttpURLConnection.HTTP_MOVED_TEMP
                            || code == HttpURLConnection.HTTP_SEE_OTHER
                            || code == 307
                            || code == 308) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        conn = null;
                        if (loc == null || loc.isEmpty() || ++redirects > 8) {
                            throw new IllegalStateException("下载重定向次数过多或地址无效");
                        }
                        currentUrl = new URL(url, loc).toString();
                        continue;
                    }
                    if (code < 200 || code >= 300) {
                        throw new IllegalStateException("HTTP " + code);
                    }
                    break;
                }

                final long total = conn.getContentLengthLong();
                long downloaded = 0;
                long lastReportAt = 0;
                byte[] buffer = new byte[16 * 1024];
                byte[] magicBuf = new byte[4];
                int magicLen = 0;
                boolean magicChecked = false;

                try (InputStream in = conn.getInputStream();
                     FileOutputStream out = new FileOutputStream(partFile)) {
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        if (cancelToken != null && cancelToken.isCancelled()) {
                            return;
                        }
                        if (!magicChecked) {
                            int need = Math.min(4 - magicLen, read);
                            System.arraycopy(buffer, 0, magicBuf, magicLen, need);
                            magicLen += need;
                            if (magicLen >= 4) {
                                magicChecked = true;
                                if (magicBuf[0] != 0x50 || magicBuf[1] != 0x4b
                                        || magicBuf[2] != 0x03 || magicBuf[3] != 0x04) {
                                    throw new IllegalStateException("下载的文件不是有效的 APK 安装包");
                                }
                            }
                        }
                        out.write(buffer, 0, read);
                        downloaded += read;
                        if (downloaded > 128L * 1024L * 1024L) {
                            throw new IllegalStateException("更新包大小超出安全上限");
                        }
                        long now = System.currentTimeMillis();
                        if (now - lastReportAt >= 100 || (total > 0 && downloaded >= total)) {
                            lastReportAt = now;
                            final long curBytes = downloaded;
                            main.post(() -> callback.onProgress(curBytes, total));
                        }
                    }
                    out.getFD().sync();
                }

                if (cancelToken != null && cancelToken.isCancelled()) {
                    return;
                }
                if (downloaded < 4 || !magicChecked) {
                    throw new IllegalStateException("下载的 APK 安装包不完整");
                }
                if (total > 0 && downloaded != total) {
                    throw new IllegalStateException("更新包下载不完整 (" + downloaded + "/" + total + ")");
                }
                if (!ApkInstallActivity.isValidSelfUpdateApk(appCtx, partFile)) {
                    throw new IllegalStateException("下载的 APK 安装包不完整或包名不匹配");
                }
                PackageInfo archiveInfo = appCtx.getPackageManager().getPackageArchiveInfo(partFile.getAbsolutePath(), 0);
                if (archiveInfo != null && archiveInfo.getLongVersionCode() < BuildConfig.VERSION_CODE) {
                    throw new IllegalStateException("远端仓库上的安装包构建号低于当前已安装版本");
                }

                File targetFile = new File(inbox, apkName);
                File[] existing = inbox.listFiles();
                if (existing != null) {
                    for (File f : existing) {
                        if (!f.equals(partFile)) {
                            //noinspection ResultOfMethodCallIgnored
                            f.delete();
                        }
                    }
                }
                if (!partFile.renameTo(targetFile)) {
                    throw new IllegalStateException("无法保存更新安装包");
                }
                partFile = null;
                final String finalName = apkName;
                main.post(() -> callback.onSuccess(finalName));
            } catch (Exception e) {
                if (cancelToken != null && cancelToken.isCancelled()) {
                    return;
                }
                final String msg = e.getMessage() != null ? e.getMessage() : "网络连接中断";
                main.post(() -> callback.onError(msg));
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
                if (partFile != null && partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                }
            }
        }, "mcdevbench-apk-download").start();
    }

    private static String resolveSafeFileNameFromUrl(String downloadUrl, String targetVersion) {
        if (downloadUrl != null) {
            int q = downloadUrl.indexOf('?');
            String clean = q >= 0 ? downloadUrl.substring(0, q) : downloadUrl;
            int slash = clean.lastIndexOf('/');
            String tail = slash >= 0 && slash + 1 < clean.length() ? clean.substring(slash + 1) : "";
            if (UpdateApkProvider.isSafeApkName(tail)) {
                return tail;
            }
        }
        String safeVer = (targetVersion != null && targetVersion.matches("[0-9A-Za-z._-]{1,32}"))
                ? targetVersion
                : "latest";
        return String.format(Locale.ROOT, "MCDevBench-%s.apk", safeVer);
    }

    private static Result mergeOutcomes(List<SourceOutcome> outcomes, String currentVersion) {
        if (outcomes == null || outcomes.isEmpty()) {
            return new Result(
                    Status.ERROR,
                    currentVersion,
                    null,
                    "",
                    GITHUB_RELEASES_PAGE_URL,
                    GITHUB_RELEASES_PAGE_URL,
                    Source.GITHUB,
                    null,
                    null,
                    null,
                    "未收到任何仓库响应"
            );
        }

        List<SourceOutcome> updates = new ArrayList<>();
        List<SourceOutcome> upToDates = new ArrayList<>();
        boolean allNoRelease = true;

        for (SourceOutcome item : outcomes) {
            if (item.result.status == Status.UPDATE_AVAILABLE && item.result.latestVersion != null) {
                updates.add(item);
            } else if (item.result.status == Status.UP_TO_DATE) {
                upToDates.add(item);
            }
            if (item.result.status != Status.NO_RELEASE) {
                allNoRelease = false;
            }
        }

        if (!updates.isEmpty()) {
            Collections.sort(updates, (a, b) -> {
                int cmp = compareSemver(a.result.latestVersion, b.result.latestVersion);
                if (cmp != 0) {
                    return cmp > 0 ? -1 : 1;
                }
                return Integer.compare(a.arrivalOrder, b.arrivalOrder);
            });
            SourceOutcome winner = updates.get(0);
            String fallbackDownloadUrl = null;
            Source fallbackSource = null;
            String fallbackPageUrl = null;
            for (int i = 1; i < updates.size(); i++) {
                SourceOutcome cand = updates.get(i);
                if (cand.source != winner.source
                        && compareSemver(cand.result.latestVersion, winner.result.latestVersion) == 0
                        && cand.result.downloadUrl != null
                        && cand.result.downloadUrl.startsWith("https://")) {
                    fallbackDownloadUrl = cand.result.downloadUrl;
                    fallbackSource = cand.source;
                    fallbackPageUrl = cand.result.pageUrl;
                    break;
                }
            }
            Result r = winner.result;
            return new Result(
                    r.status,
                    r.currentVersion,
                    r.latestVersion,
                    r.notes,
                    r.downloadUrl,
                    r.pageUrl,
                    winner.source,
                    fallbackDownloadUrl,
                    fallbackSource,
                    fallbackPageUrl,
                    null
            );
        }

        if (!upToDates.isEmpty()) {
            Collections.sort(upToDates, (a, b) -> {
                if (a.result.latestVersion != null && b.result.latestVersion != null) {
                    int cmp = compareSemver(a.result.latestVersion, b.result.latestVersion);
                    if (cmp != 0) {
                        return cmp > 0 ? -1 : 1;
                    }
                }
                return Integer.compare(a.arrivalOrder, b.arrivalOrder);
            });
            return upToDates.get(0).result;
        }

        if (allNoRelease) {
            return outcomes.get(0).result;
        }

        StringBuilder errSummary = new StringBuilder();
        Result preferredErr = outcomes.get(0).result;
        for (SourceOutcome item : outcomes) {
            if (item.result.status == Status.ERROR && preferredErr.status != Status.ERROR) {
                preferredErr = item.result;
            }
            if (errSummary.length() > 0) {
                errSummary.append("；");
            }
            errSummary.append(item.source.displayName).append(": ");
            if (item.result.status == Status.NO_RELEASE) {
                errSummary.append("暂无公开 Release");
            } else {
                errSummary.append(item.result.errorMessage != null ? item.result.errorMessage : "网络异常");
            }
        }
        return new Result(
                Status.ERROR,
                currentVersion,
                null,
                "",
                preferredErr.pageUrl,
                preferredErr.pageUrl,
                preferredErr.source,
                null,
                null,
                null,
                errSummary.toString()
        );
    }

    private static Result checkSingleSourceBlocking(
            Source source,
            String current,
            AtomicReference<HttpsURLConnection> activeConnRef,
            AtomicBoolean cancelled
    ) {
        HttpsURLConnection conn = null;
        try {
            String currentUrl = source.latestApiUrl;
            int redirects = 0;
            while (true) {
                if (cancelled.get()) {
                    return new Result(Status.ERROR, current, null, "", source.releasesPageUrl,
                            source.releasesPageUrl, source, null, null, null, "已取消");
                }
                URL url = new URL(currentUrl);
                if (!"https".equalsIgnoreCase(url.getProtocol())) {
                    return new Result(Status.ERROR, current, null, "", source.releasesPageUrl,
                            source.releasesPageUrl, source, null, null, null, "拒绝非 HTTPS 协议");
                }
                conn = (HttpsURLConnection) url.openConnection();
                activeConnRef.set(conn);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("User-Agent", "MCDevBench-Android/" + current);
                conn.setRequestProperty("Accept", source.acceptHeader);

                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM
                        || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == HttpURLConnection.HTTP_SEE_OTHER
                        || code == 307
                        || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    activeConnRef.compareAndSet(conn, null);
                    conn.disconnect();
                    conn = null;
                    if (loc == null || loc.isEmpty() || ++redirects > 5) {
                        return new Result(Status.ERROR, current, null, "", source.releasesPageUrl,
                                source.releasesPageUrl, source, null, null, null, "重定向次数过多");
                    }
                    currentUrl = new URL(url, loc).toString();
                    continue;
                }
                if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                    return new Result(Status.NO_RELEASE, current, current, "", source.releasesPageUrl,
                            source.releasesPageUrl, source, null, null, null, null);
                }
                if (code < 200 || code >= 300) {
                    return new Result(Status.ERROR, current, null, "", source.releasesPageUrl,
                            source.releasesPageUrl, source, null, null, null, "HTTP " + code);
                }
                break;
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
            String rawTag = json.optString("tag_name", "").trim();
            String tag = normalizeVersion(rawTag);
            if (tag.isEmpty()) {
                tag = normalizeVersion(json.optString("name", ""));
            }
            if (tag.isEmpty()) {
                return new Result(Status.NO_RELEASE, current, current, "", source.releasesPageUrl,
                        source.releasesPageUrl, source, null, null, null, null);
            }

            String htmlUrl = json.optString("html_url", "").trim();
            if (!htmlUrl.startsWith("https://")) {
                htmlUrl = !rawTag.isEmpty()
                        ? source.repoUrl + "/releases/tag/" + Uri.encode(rawTag)
                        : source.releasesPageUrl;
            }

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
                    if (name.toLowerCase(Locale.ROOT).endsWith(".apk") && dl.startsWith("https://")) {
                        apkUrl = dl;
                        apkVersion = extractVersionFromApkName(name);
                        break;
                    }
                }
            }

            if (apkUrl == null) {
                // 该 Release 不包含手机连接器 APK 资产（例如仅桌面端补丁），不误报手机端需升级
                return new Result(Status.UP_TO_DATE, current, current, "", htmlUrl, htmlUrl,
                        source, null, null, null, null);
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
                    htmlUrl,
                    source,
                    null,
                    null,
                    null,
                    null
            );
        } catch (Exception e) {
            return new Result(Status.ERROR, current, null, "", source.releasesPageUrl,
                    source.releasesPageUrl, source, null, null, null,
                    e.getMessage() != null ? e.getMessage() : "网络连接异常");
        } finally {
            if (conn != null) {
                activeConnRef.compareAndSet(conn, null);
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
        } else if (s.toLowerCase(Locale.ROOT).startsWith("release-")) {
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
