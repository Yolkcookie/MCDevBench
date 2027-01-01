package dev.netherlink.app;

import android.app.Dialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.Locale;

import dev.netherlink.BuildConfig;
import dev.netherlink.R;
import dev.netherlink.agent.BootReceiver;
import dev.netherlink.app.ui.OreDialog;
import dev.netherlink.app.ui.Palette;
import dev.netherlink.app.ui.Ui;

/**
 * MCDevBench 手机端 VS Code 同款设置与关于中心：
 * - 外观主题（跟随系统 / 明亮模式 / 暗黑模式）
 * - 连接设置（开机自动连接电脑）
 * - 更新与维护（检查更新：支持从配对设备中拉取更新 / 从 GitHub 或 Gitee 仓库拉取更新、恢复默认设置）
 * - 关于与许可（关于 MCDevBench、开源许可、GitHub / Gitee 仓库）
 */
public final class SettingsActivity extends NlActivity implements AgentClient.Observer {
    private static final String GITHUB_URL = UpdateChecker.GITHUB_REPO_URL;
    private static final String GITEE_URL = UpdateChecker.GITEE_REPO_URL;
    private static final String[] THEMES = {"跟随系统", "明亮模式", "暗黑模式"};

    private Ui ui;
    private AgentClient client;
    private JSONObject agentState;
    private Dialog activeUpdateDialog;
    private UpdateChecker.CancelToken activeDownloadCancel;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        ui = new Ui(this, Palette.of(this));
        Screens.applyWindow(this, ui.palette);
        setContentView(buildLayout());
        client = new AgentClient(this, this);
    }

    @Override
    protected void onStart() {
        super.onStart();
        if (client != null) {
            client.connect();
        }
    }

    @Override
    protected void onStop() {
        if (client != null) {
            client.disconnect();
        }
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        cancelActiveDownload();
        dismissActiveUpdateDialog();
        if (client != null) {
            client.close();
        }
        super.onDestroy();
    }

    @Override
    public void onState(JSONObject state) {
        this.agentState = state;
    }

    private LinearLayout settingsGroupCard() {
        LinearLayout card = ui.card();
        card.setPadding(ui.dp(10), ui.dp(4), ui.dp(10), ui.dp(4));
        return card;
    }

    private View buildLayout() {
        Palette p = ui.palette;
        LinearLayout root = ui.column();
        root.setBackgroundColor(p.background);
        root.addView(ui.topBar("设置", this::finish), Ui.fill());

        ScrollView scroll = new ScrollView(this);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(14), ui.dp(10), ui.dp(14), ui.dp(24));
        scroll.addView(body);
        root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // 1. 外观主题
        body.addView(sectionLabel("外观主题"));
        LinearLayout themeCard = ui.card();
        themeCard.setPadding(ui.dp(12), ui.dp(12), ui.dp(12), ui.dp(12));
        themeCard.addView(ui.segmented(THEMES, Appearance.theme(this), this::selectTheme), Ui.fill());
        body.addView(themeCard, ui.top(Ui.fill(), 6));

        // 2. 连接设置
        body.addView(sectionLabel("连接设置"), ui.top(Ui.fill(), 14));
        body.addView(connectionCard(), ui.top(Ui.fill(), 6));

        // 3. 更新与维护
        body.addView(sectionLabel("更新与维护"), ui.top(Ui.fill(), 14));
        LinearLayout maint = settingsGroupCard();

        TextView curBadge = ui.pill("v" + BuildConfig.VERSION_NAME, p.accentContainer, p.onAccentContainer);
        LinearLayout checkUpdateRow = ui.listRow(
                R.drawable.ic_activity,
                p.accent,
                "检查更新",
                "从配对设备或在线仓库（GitHub / Gitee）检查并拉取最新版连接器",
                curBadge,
                v -> showCheckUpdateDialog()
        );
        maint.addView(checkUpdateRow, Ui.fill());
        maint.addView(ui.divider(), Ui.fill());
        maint.addView(ui.listRow(
                R.drawable.ic_trash,
                p.danger,
                "恢复默认设置",
                "将外观主题与开机自动连接偏好恢复为出厂默认状态",
                null,
                v -> confirmResetDefaults()
        ), Ui.fill());
        body.addView(maint, ui.top(Ui.fill(), 6));

        // 4. 关于与许可
        body.addView(sectionLabel("关于与许可"), ui.top(Ui.fill(), 14));
        LinearLayout about = settingsGroupCard();

        about.addView(ui.listRow(
                R.drawable.ic_cube,
                p.accent,
                "关于 MCDevBench",
                "版本 v" + BuildConfig.VERSION_NAME + " · Android " + Build.VERSION.RELEASE + " · 架构与致谢",
                null,
                v -> showAboutDialog()
        ), Ui.fill());
        about.addView(ui.divider(), Ui.fill());

        about.addView(ui.listRow(
                R.drawable.ic_layers,
                p.accent,
                "开源许可",
                "MIT License & BSD 3-Clause License 及第三方声明",
                null,
                v -> startActivity(new Intent(this, LicenseActivity.class))
        ), Ui.fill());
        about.addView(ui.divider(), Ui.fill());

        View repoRow = ui.listRow(
                R.drawable.ic_link,
                p.accent,
                "开源仓库（GitHub）",
                "github.com/Yolkcookie/MCDevBench · 长按复制链接",
                null,
                v -> openUrl(GITHUB_URL)
        );
        repoRow.setOnLongClickListener(v -> {
            copyUrl("MCDevBench GitHub", GITHUB_URL, "已复制 GitHub 仓库地址");
            return true;
        });
        about.addView(repoRow, Ui.fill());
        about.addView(ui.divider(), Ui.fill());

        View giteeRow = ui.listRow(
                R.drawable.ic_link,
                p.accent,
                "国内镜像仓库（Gitee）",
                "gitee.com/Yolkcookie/mcdev-bench · 长按复制链接",
                null,
                v -> openUrl(GITEE_URL)
        );
        giteeRow.setOnLongClickListener(v -> {
            copyUrl("MCDevBench Gitee", GITEE_URL, "已复制 Gitee 仓库地址");
            return true;
        });
        about.addView(giteeRow, Ui.fill());

        body.addView(about, ui.top(Ui.fill(), 6));
        return root;
    }

    private LinearLayout connectionCard() {
        Palette p = ui.palette;
        LinearLayout card = settingsGroupCard();

        Ui.OreSwitch toggle = ui.oreSwitch(BootReceiver.isEnabled(this), null);
        toggle.setContentDescription("开机自动连接电脑");

        View divider = ui.divider();
        View systemSettings = ui.listRow(
                R.drawable.ic_settings,
                p.textSecondary,
                "系统自启动权限",
                "部分手机系统需在权限管理中允许本应用自启动",
                null,
                v -> ReadinessUi.openAutostart(this)
        );
        boolean initialOn = toggle.isChecked();
        divider.setVisibility(initialOn ? View.VISIBLE : View.GONE);
        systemSettings.setVisibility(initialOn ? View.VISIBLE : View.GONE);

        card.addView(ui.listRow(
                R.drawable.ic_power,
                p.accent,
                "开机自动连接电脑",
                "设备重启或应用更新后自动重连已配对的电脑",
                toggle,
                v -> {
                    if (toggle.isEnabled()) {
                        toggle.performClick();
                    }
                }
        ), Ui.fill());
        card.addView(divider, Ui.fill());
        card.addView(systemSettings, Ui.fill());

        toggle.setOnCheckedChangeListener((sw, enabled) -> {
            if (!sw.isEnabled()) {
                return;
            }
            sw.setEnabled(false);
            new Thread(() -> {
                try {
                    BootReceiver.setEnabled(getApplicationContext(), enabled);
                } catch (SecurityException | IllegalArgumentException e) {
                    android.util.Log.w("MCDevBench", "Cannot update boot receiver", e);
                }
                runOnUiThread(() -> {
                    if (isDestroyed()) {
                        return;
                    }
                    boolean saved = BootReceiver.isEnabled(this);
                    if (saved != enabled) {
                        sw.setChecked(saved, false);
                        Toast.makeText(this, "未能更改开机自动连接设置", Toast.LENGTH_SHORT).show();
                    }
                    sw.setEnabled(true);
                    divider.setVisibility(saved ? View.VISIBLE : View.GONE);
                    systemSettings.setVisibility(saved ? View.VISIBLE : View.GONE);
                });
            }, "save-boot-setting").start();
        });
        return card;
    }

    private void selectTheme(int theme) {
        Appearance.setTheme(this, theme);
        markAppearanceApplied();
        ui = new Ui(this, Palette.of(this));
        Screens.applyWindow(this, ui.palette);
        setContentView(buildLayout());
    }

    // ---- 检查更新双通道弹窗（配对设备拉取 + GitHub/Gitee 双平台拉取） --------

    private void cancelActiveDownload() {
        if (activeDownloadCancel != null) {
            activeDownloadCancel.cancel();
            activeDownloadCancel = null;
        }
    }

    private void dismissActiveUpdateDialog() {
        if (activeUpdateDialog != null) {
            try {
                if (activeUpdateDialog.isShowing()) {
                    activeUpdateDialog.dismiss();
                }
            } catch (RuntimeException ignored) {
                // ignore window detached
            }
            activeUpdateDialog = null;
        }
    }

    private boolean isPairedPcOnline() {
        if (agentState == null) {
            return false;
        }
        JSONObject link = agentState.optJSONObject("link");
        return link != null && "online".equals(link.optString("state"));
    }

    private String connectedPcName() {
        if (agentState != null) {
            JSONObject link = agentState.optJSONObject("link");
            JSONObject pc = link != null ? link.optJSONObject("pc") : null;
            String name = pc != null ? pc.optString("name", "").trim() : "";
            if (!name.isEmpty()) {
                return name;
            }
        }
        return "电脑";
    }

    private void showCheckUpdateDialog() {
        if (isFinishing() || isDestroyed()) {
            return;
        }
        cancelActiveDownload();
        dismissActiveUpdateDialog();

        Palette p = ui.palette;
        Dialog dialog = new Dialog(this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setOnDismissListener(d -> {
            cancelActiveDownload();
            if (activeUpdateDialog == dialog) {
                activeUpdateDialog = null;
            }
        });

        LinearLayout shell = ui.column();
        shell.setBackground(ui.roundedBox(p.surface, 10f, p.border, 1f));

        // 1. 标题栏
        LinearLayout header = ui.row();
        header.setPadding(ui.dp(18), ui.dp(15), ui.dp(18), ui.dp(12));
        TextView titleView = ui.text("检查更新", 16.5f, p.text, true);
        header.addView(titleView, Ui.weight());
        shell.addView(header, Ui.fill());
        shell.addView(ui.divider());

        // 2. 内容与进度区
        ScrollView bodyScroll = new ScrollView(this);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(18), ui.dp(14), ui.dp(18), ui.dp(16));

        TextView msgView = ui.body("");
        msgView.setTextColor(p.text);
        msgView.setLineSpacing(0, 1.28f);
        body.addView(msgView, Ui.fill());

        LinearLayout progressWrap = ui.column();
        progressWrap.setVisibility(View.GONE);
        ProgressBar progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(1000);
        progressBar.setProgressTintList(ColorStateList.valueOf(p.accent));
        progressBar.setIndeterminateTintList(ColorStateList.valueOf(p.accent));
        progressWrap.addView(progressBar, ui.top(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ui.dp(6)), 12));
        TextView progressDetailView = ui.caption("");
        progressDetailView.setTextColor(p.textSecondary);
        progressWrap.addView(progressDetailView, ui.top(Ui.fill(), 6));
        body.addView(progressWrap, Ui.fill());

        bodyScroll.addView(body);
        shell.addView(bodyScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        shell.addView(ui.divider());

        // 3. 底部按钮区（支持动态切换双拉取入口 / 进度态 / 结果态按钮）
        LinearLayout actions = ui.column();
        actions.setPadding(ui.dp(14), ui.dp(12), ui.dp(14), ui.dp(13));
        shell.addView(actions, Ui.fill());

        final Runnable[] renderSelectionHolder = new Runnable[1];

        Runnable renderSelection = () -> {
            cancelActiveDownload();
            titleView.setText("检查更新");
            progressWrap.setVisibility(View.GONE);

            boolean pcOnline = isPairedPcOnline();
            String pcLine = pcOnline
                    ? "配对设备：已连接「" + connectedPcName() + "」"
                    : "配对设备：当前未连接电脑";
            msgView.setText("当前版本：MCDevBench v" + BuildConfig.VERSION_NAME
                    + " (build " + BuildConfig.VERSION_CODE + ")\n"
                    + pcLine + "\n\n请选择拉取更新的来源：");

            actions.removeAllViews();
            TextView pullFromPcBtn = ui.button(
                    "从配对设备中拉取更新",
                    Ui.ButtonStyle.FILLED,
                    v -> performPullFromPairedDevice(
                            dialog,
                            titleView,
                            msgView,
                            progressWrap,
                            progressBar,
                            progressDetailView,
                            actions,
                            renderSelectionHolder[0]
                    )
            );
            actions.addView(pullFromPcBtn, Ui.fill());

            TextView pullFromOnlineBtn = ui.button(
                    "从在线仓库拉取更新（GitHub / Gitee）",
                    Ui.ButtonStyle.TONAL,
                    v -> performPullFromOnlineRepos(
                            dialog,
                            titleView,
                            msgView,
                            progressWrap,
                            progressBar,
                            progressDetailView,
                            actions,
                            renderSelectionHolder[0]
                    )
            );
            actions.addView(pullFromOnlineBtn, ui.top(Ui.fill(), 8));

            TextView closeBtn = ui.button("取消", Ui.ButtonStyle.TONAL, v -> dialog.dismiss());
            actions.addView(closeBtn, ui.top(Ui.fill(), 8));

            // 若当前已连接配对电脑，后台静默秒查一次电脑端连接器版本并在正文中实时标注
            if (pcOnline && client != null) {
                client.call(service -> service.pullConnectorUpdateFromPc(true, false), res -> {
                    if (!dialog.isShowing() || progressWrap.getVisibility() == View.VISIBLE || !"检查更新".equals(titleView.getText().toString())) {
                        return;
                    }
                    if (!res.optBoolean("ok")) {
                        return;
                    }
                    JSONObject data = res.optJSONObject("result");
                    if (data == null || !data.optBoolean("available")) {
                        return;
                    }
                    String pcName = data.optString("pc_name", connectedPcName());
                    String pcVer = data.optString("version", "");
                    String statusNote;
                    if (data.optBoolean("update_available")) {
                        statusNote = "配对设备：已连接「" + pcName + "」（发现新版本 v" + pcVer + " 可直接拉取）";
                    } else if (data.optBoolean("older_on_pc")) {
                        statusNote = "配对设备：已连接「" + pcName + "」（电脑端版本 v" + pcVer + " 较旧）";
                    } else {
                        statusNote = "配对设备：已连接「" + pcName + "」（版本一致 v" + pcVer + "）";
                    }
                    msgView.setText("当前版本：MCDevBench v" + BuildConfig.VERSION_NAME
                            + " (build " + BuildConfig.VERSION_CODE + ")\n"
                            + statusNote + "\n\n请选择拉取更新的来源：");
                });
            }
        };
        renderSelectionHolder[0] = renderSelection;
        renderSelection.run();

        dialog.setContentView(shell);
        Window win = dialog.getWindow();
        if (win != null) {
            win.setBackgroundDrawable(new ColorDrawable(0x00000000));
            int screenW = getResources().getDisplayMetrics().widthPixels;
            int maxW = Math.min(screenW - ui.dp(36), ui.dp(380));
            win.setLayout(maxW, WindowManager.LayoutParams.WRAP_CONTENT);
            win.setDimAmount(p.dark ? 0.6f : 0.4f);
            win.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        }
        try {
            dialog.show();
            activeUpdateDialog = dialog;
        } catch (WindowManager.BadTokenException ignored) {
            // ignore
        }
    }

    private void performPullFromPairedDevice(
            Dialog dialog,
            TextView titleView,
            TextView msgView,
            LinearLayout progressWrap,
            ProgressBar progressBar,
            TextView progressDetailView,
            LinearLayout actions,
            Runnable backToSelection
    ) {
        if (client == null) {
            return;
        }
        titleView.setText("从配对设备拉取更新");
        msgView.setText("正在连接已配对的电脑检查并拉取最新版连接器…");
        progressWrap.setVisibility(View.VISIBLE);
        progressBar.setIndeterminate(true);
        progressDetailView.setText("正在通过配对链路传输…");
        actions.removeAllViews();
        actions.addView(ui.button("取消", Ui.ButtonStyle.TONAL, v -> dialog.dismiss()), Ui.fill());

        client.call(service -> service.pullConnectorUpdateFromPc(false, false), res -> {
            if (isDestroyed() || !dialog.isShowing()) {
                return;
            }
            progressWrap.setVisibility(View.GONE);
            actions.removeAllViews();

            if (!res.optBoolean("ok")) {
                JSONObject err = res.optJSONObject("error");
                String code = err != null ? err.optString("code", "") : "";
                String errMsg = err != null ? err.optString("message", "无法连接配对设备") : "无法连接配对设备";
                titleView.setText("无法从配对设备拉取");
                if ("device_offline".equals(code)) {
                    msgView.setText("当前尚未连接已配对的电脑。\n\n请先在主页连接电脑端 VS Code，或改用「从在线仓库拉取更新（GitHub / Gitee）」。");
                } else if ("not_implemented".equals(code)) {
                    msgView.setText("当前连接的电脑端 MCDevBench 守护进程版本较旧，尚不支持手机主动拉取更新。\n\n请先升级电脑端扩展，或改用「从在线仓库拉取更新（GitHub / Gitee）」。");
                } else {
                    msgView.setText("从配对设备拉取更新失败：" + errMsg);
                }
                actions.addView(ui.button(
                        "从在线仓库拉取更新（GitHub / Gitee）",
                        Ui.ButtonStyle.FILLED,
                        v -> performPullFromOnlineRepos(
                                dialog, titleView, msgView, progressWrap, progressBar, progressDetailView, actions, backToSelection
                        )
                ), Ui.fill());
                actions.addView(ui.button("返回", Ui.ButtonStyle.TONAL, v -> backToSelection.run()), ui.top(Ui.fill(), 8));
                return;
            }

            JSONObject data = res.optJSONObject("result");
            if (data == null || !data.optBoolean("available")) {
                titleView.setText("未找到内置更新包");
                msgView.setText("配对设备上未找到内置连接器 APK 文件，可改用「从在线仓库拉取更新（GitHub / Gitee）」。");
                actions.addView(ui.button(
                        "从在线仓库拉取更新（GitHub / Gitee）",
                        Ui.ButtonStyle.FILLED,
                        v -> performPullFromOnlineRepos(
                                dialog, titleView, msgView, progressWrap, progressBar, progressDetailView, actions, backToSelection
                        )
                ), Ui.fill());
                actions.addView(ui.button("关闭", Ui.ButtonStyle.TONAL, v -> dialog.dismiss()), ui.top(Ui.fill(), 8));
                return;
            }

            String pcName = data.optString("pc_name", connectedPcName());
            String pcVer = data.optString("version", BuildConfig.VERSION_NAME);

            if (data.optBoolean("pulled")) {
                String fileName = data.optString("file_name", "").trim();
                dialog.dismiss();
                startActivity(ApkInstallActivity.createIntent(this, fileName));
                return;
            }

            if (data.optBoolean("older_on_pc")) {
                titleView.setText("当前版本更新");
                msgView.setText("当前手机安装的 MCDevBench v" + BuildConfig.VERSION_NAME
                        + " 高于配对设备「" + pcName + "」上的版本 (v" + pcVer + ")，无需降级。\n\n请先升级电脑端 MCDevBench 扩展。");
                actions.addView(ui.button("确定", Ui.ButtonStyle.FILLED, v -> dialog.dismiss()), Ui.fill());
                return;
            }

            titleView.setText("已是最新版本");
            msgView.setText("当前安装的 MCDevBench v" + BuildConfig.VERSION_NAME
                    + " 与配对设备「" + pcName + "」上的连接器版本完全一致，已是最新。");
            actions.addView(ui.button("确定", Ui.ButtonStyle.FILLED, v -> dialog.dismiss()), Ui.fill());
        });
    }

    private void performPullFromOnlineRepos(
            Dialog dialog,
            TextView titleView,
            TextView msgView,
            LinearLayout progressWrap,
            ProgressBar progressBar,
            TextView progressDetailView,
            LinearLayout actions,
            Runnable backToSelection
    ) {
        cancelActiveDownload();
        titleView.setText("从在线仓库拉取更新");
        msgView.setText("正在同时连接 GitHub 与 Gitee 检查最新版本…");
        progressWrap.setVisibility(View.VISIBLE);
        progressBar.setIndeterminate(true);
        progressDetailView.setText("正在查询双平台最新发布信息…");
        actions.removeAllViews();
        actions.addView(ui.button("取消", Ui.ButtonStyle.TONAL, v -> {
            cancelActiveDownload();
            dialog.dismiss();
        }), Ui.fill());

        UpdateChecker.checkAsync(result -> {
            if (isDestroyed() || !dialog.isShowing()) {
                return;
            }
            final String sourceName = result.sourceDisplayName();
            switch (result.status) {
                case UPDATE_AVAILABLE: {
                    final String[] activeSourceName = new String[]{sourceName};
                    String summary = "发现新版本 MCDevBench v" + result.latestVersion
                            + "（当前 v" + result.currentVersion + "，来源：" + sourceName + "），正在直接拉取安装包…";
                    if (result.notes != null && !result.notes.isEmpty()) {
                        summary += "\n\n更新摘要：\n" + result.notes;
                    }
                    titleView.setText("正在拉取 v" + result.latestVersion);
                    msgView.setText(summary);
                    progressBar.setIndeterminate(true);
                    progressDetailView.setText("正在连接 " + sourceName + " 建立下载通道…");

                    UpdateChecker.CancelToken token = new UpdateChecker.CancelToken();
                    activeDownloadCancel = token;
                    UpdateChecker.downloadApkWithFallbackAsync(
                            this,
                            result,
                            token,
                            new UpdateChecker.DownloadCallback() {
                                @Override
                                public void onSwitchingSource(
                                        UpdateChecker.Source fromSource,
                                        UpdateChecker.Source toSource,
                                        String reason
                                ) {
                                    if (isDestroyed() || !dialog.isShowing() || token.isCancelled()) {
                                        return;
                                    }
                                    activeSourceName[0] = toSource.displayName;
                                    progressBar.setIndeterminate(true);
                                    progressDetailView.setText(fromSource.displayName
                                            + " 拉取失败，正在自动切换至 " + toSource.displayName + " 重试…");
                                }

                                @Override
                                public void onProgress(long downloadedBytes, long totalBytes) {
                                    if (isDestroyed() || !dialog.isShowing() || token.isCancelled()) {
                                        return;
                                    }
                                    if (totalBytes > 0) {
                                        int permille = (int) Math.min(1000L, (downloadedBytes * 1000L) / totalBytes);
                                        int pct = permille / 10;
                                        progressBar.setIndeterminate(false);
                                        progressBar.setProgress(permille);
                                        progressDetailView.setText(String.format(
                                                Locale.ROOT,
                                                "正在从 %s 下载 %d%% (%s / %s)",
                                                activeSourceName[0],
                                                pct,
                                                formatBytes(downloadedBytes),
                                                formatBytes(totalBytes)
                                        ));
                                    } else {
                                        progressBar.setIndeterminate(true);
                                        progressDetailView.setText("正在从 " + activeSourceName[0]
                                                + " 下载 " + formatBytes(downloadedBytes));
                                    }
                                }

                                @Override
                                public void onSuccess(String apkFileName) {
                                    activeDownloadCancel = null;
                                    if (isDestroyed() || !dialog.isShowing()) {
                                        return;
                                    }
                                    dialog.dismiss();
                                    startActivity(ApkInstallActivity.createIntent(SettingsActivity.this, apkFileName));
                                }

                                @Override
                                public void onError(String errorMessage) {
                                    activeDownloadCancel = null;
                                    if (isDestroyed() || !dialog.isShowing()) {
                                        return;
                                    }
                                    progressWrap.setVisibility(View.GONE);
                                    titleView.setText("在线拉取失败");
                                    msgView.setText("下载新版本 v" + result.latestVersion + " 失败：" + errorMessage
                                            + "\n\n您可以改用「从配对设备中拉取更新」，或在系统浏览器中打开下载链接。");
                                    actions.removeAllViews();
                                    actions.addView(ui.button(
                                            "从配对设备中拉取更新",
                                            Ui.ButtonStyle.FILLED,
                                            v -> performPullFromPairedDevice(
                                                    dialog, titleView, msgView, progressWrap, progressBar, progressDetailView, actions, backToSelection
                                            )
                                    ), Ui.fill());
                                    actions.addView(ui.button("浏览器打开 " + sourceName + " 下载", Ui.ButtonStyle.TONAL, v -> {
                                        dialog.dismiss();
                                        openUrl(result.downloadUrl);
                                    }), ui.top(Ui.fill(), 8));
                                    if (result.hasFallbackDownload()) {
                                        actions.addView(ui.button(
                                                "浏览器打开 " + result.fallbackSourceDisplayName() + " 下载",
                                                Ui.ButtonStyle.TONAL,
                                                v -> {
                                                    dialog.dismiss();
                                                    openUrl(result.fallbackDownloadUrl);
                                                }
                                        ), ui.top(Ui.fill(), 8));
                                    }
                                    actions.addView(ui.button("关闭", Ui.ButtonStyle.TONAL, v -> dialog.dismiss()), ui.top(Ui.fill(), 8));
                                }
                            }
                    );
                    break;
                }
                case UP_TO_DATE:
                    progressWrap.setVisibility(View.GONE);
                    titleView.setText("已是最新版本");
                    msgView.setText("当前安装的 MCDevBench v" + result.currentVersion
                            + " 已是最新发布版本（检查来源：" + sourceName + "）。");
                    actions.removeAllViews();
                    actions.addView(ui.button("确定", Ui.ButtonStyle.FILLED, v -> dialog.dismiss()), Ui.fill());
                    break;
                case NO_RELEASE:
                    progressWrap.setVisibility(View.GONE);
                    titleView.setText("版本状态");
                    msgView.setText("当前运行版本为 MCDevBench v" + result.currentVersion
                            + "（GitHub / Gitee 仓库暂无更高正式版 Release）。");
                    actions.removeAllViews();
                    actions.addView(ui.button("访问 Gitee 仓库", Ui.ButtonStyle.TONAL, v -> {
                        dialog.dismiss();
                        openUrl(GITEE_URL);
                    }), Ui.fill());
                    actions.addView(ui.button("访问 GitHub 仓库", Ui.ButtonStyle.TONAL, v -> {
                        dialog.dismiss();
                        openUrl(GITHUB_URL);
                    }), ui.top(Ui.fill(), 8));
                    actions.addView(ui.button("关闭", Ui.ButtonStyle.FILLED, v -> dialog.dismiss()), ui.top(Ui.fill(), 8));
                    break;
                case ERROR:
                default:
                    progressWrap.setVisibility(View.GONE);
                    titleView.setText("连接在线仓库失败");
                    msgView.setText("无法连接 GitHub / Gitee Releases："
                            + (result.errorMessage != null ? result.errorMessage : "网络异常")
                            + "\n\n若手机已与电脑端配对连接，可直接从配对设备中高速拉取更新。");
                    actions.removeAllViews();
                    actions.addView(ui.button(
                            "从配对设备中拉取更新",
                            Ui.ButtonStyle.FILLED,
                            v -> performPullFromPairedDevice(
                                    dialog, titleView, msgView, progressWrap, progressBar, progressDetailView, actions, backToSelection
                            )
                    ), Ui.fill());
                    actions.addView(ui.button("浏览器打开 Gitee Releases", Ui.ButtonStyle.TONAL, v -> {
                        dialog.dismiss();
                        openUrl(UpdateChecker.GITEE_RELEASES_PAGE_URL);
                    }), ui.top(Ui.fill(), 8));
                    actions.addView(ui.button("浏览器打开 GitHub Releases", Ui.ButtonStyle.TONAL, v -> {
                        dialog.dismiss();
                        openUrl(UpdateChecker.GITHUB_RELEASES_PAGE_URL);
                    }), ui.top(Ui.fill(), 8));
                    actions.addView(ui.button("关闭", Ui.ButtonStyle.TONAL, v -> dialog.dismiss()), ui.top(Ui.fill(), 8));
                    break;
            }
        });
    }

    private static String formatBytes(long bytes) {
        if (bytes < 1024) {
            return bytes + " B";
        }
        if (bytes < 1024 * 1024) {
            return String.format(Locale.ROOT, "%.1f KB", bytes / 1024.0);
        }
        return String.format(Locale.ROOT, "%.2f MB", bytes / (1024.0 * 1024.0));
    }

    private void confirmResetDefaults() {
        OreDialog.show(
                this,
                ui,
                "恢复默认设置？",
                "将把外观主题恢复为「跟随系统」，并关闭开机自动连接电脑（已配对的电脑记录保留不变，如需解绑可在主页点击断开）。",
                "取消",
                null,
                "恢复默认",
                true,
                () -> {
                    Appearance.resetDefaults(this);
                    new Thread(() -> {
                        try {
                            BootReceiver.setEnabled(
                                    getApplicationContext(),
                                    dev.netherlink.app.scan.PcFinder.isEmulator()
                            );
                        } catch (Throwable ignored) {
                            // ignore
                        }
                        runOnUiThread(() -> {
                            if (isDestroyed()) {
                                return;
                            }
                            Toast.makeText(this, "已恢复为默认设置", Toast.LENGTH_SHORT).show();
                            markAppearanceApplied();
                            ui = new Ui(this, Palette.of(this));
                            Screens.applyWindow(this, ui.palette);
                            setContentView(buildLayout());
                        });
                    }, "reset-defaults").start();
                }
        );
    }

    private void showAboutDialog() {
        String info = "MCDevBench v" + BuildConfig.VERSION_NAME
                + " (build " + BuildConfig.VERSION_CODE + ")\n"
                + "包名：" + getPackageName() + "\n"
                + "系统：Android " + Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")\n\n"
                + "面向网易《我的世界》模组开发的跨端同步热重载与低延迟投屏调试连接器。\n\n"
                + "维护者：Yolkcookie\n"
                + "GitHub：" + GITHUB_URL + "\n"
                + "Gitee：" + GITEE_URL + "\n"
                + "上游致谢：Zero123、Dofes";
        OreDialog.show(
                this,
                ui,
                "关于 MCDevBench",
                info,
                "关闭",
                null,
                "打开 Gitee",
                false,
                () -> openUrl(GITEE_URL)
        );
    }

    private TextView sectionLabel(String text) {
        TextView label = ui.label(text);
        label.setPadding(ui.dp(4), ui.dp(4), 0, 0);
        return label;
    }

    private void openUrl(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (ActivityNotFoundException e) {
            copyUrl("MCDevBench 链接", url, "未找到浏览器，已复制链接");
        }
    }

    private void copyUrl(String label, String url, String toast) {
        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText(label, url));
            Toast.makeText(this, toast, Toast.LENGTH_SHORT).show();
        }
    }
}
