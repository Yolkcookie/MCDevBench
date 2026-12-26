package dev.netherlink.app;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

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
 * - 更新与维护（在线检查更新、恢复默认设置）
 * - 关于与许可（关于 MCDevBench、开源许可、GitHub 仓库）
 */
public final class SettingsActivity extends NlActivity {
    private static final String GITHUB_URL = UpdateChecker.GITHUB_REPO_URL;
    private static final String[] THEMES = {"跟随系统", "明亮模式", "暗黑模式"};

    private Ui ui;
    private boolean checkingUpdate;
    private TextView updateSubView;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        ui = new Ui(this, Palette.of(this));
        Screens.applyWindow(this, ui.palette);
        setContentView(buildLayout());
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
                "连接 GitHub Releases 检测最新版连接器与扩展",
                curBadge,
                v -> performUpdateCheck()
        );
        if (checkUpdateRow.getChildAt(1) instanceof LinearLayout) {
            LinearLayout texts = (LinearLayout) checkUpdateRow.getChildAt(1);
            if (texts.getChildCount() > 1 && texts.getChildAt(1) instanceof TextView) {
                updateSubView = (TextView) texts.getChildAt(1);
            }
        }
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
            copyGitHubUrl("已复制仓库地址");
            return true;
        });
        about.addView(repoRow, Ui.fill());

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

    private void performUpdateCheck() {
        if (checkingUpdate) {
            return;
        }
        checkingUpdate = true;
        if (updateSubView != null) {
            updateSubView.setText("正在连接 GitHub 检查最新版本…");
        }
        UpdateChecker.checkAsync(result -> {
            checkingUpdate = false;
            if (isDestroyed()) {
                return;
            }
            if (updateSubView != null) {
                updateSubView.setText("连接 GitHub Releases 检测最新版连接器与扩展");
            }
            switch (result.status) {
                case UPDATE_AVAILABLE: {
                    String msg = "发现新版本 MCDevBench v" + result.latestVersion
                            + "（当前已安装 v" + result.currentVersion + "）！";
                    if (result.notes != null && !result.notes.isEmpty()) {
                        msg += "\n\n更新摘要：\n" + result.notes;
                    }
                    OreDialog.show(
                            this,
                            ui,
                            "发现新版本 v" + result.latestVersion,
                            msg,
                            "稍后",
                            null,
                            "前往下载更新",
                            false,
                            () -> openUrl(result.downloadUrl)
                    );
                    break;
                }
                case UP_TO_DATE:
                    OreDialog.show(
                            this,
                            ui,
                            "已是最新版本",
                            "当前安装的 MCDevBench v" + result.currentVersion + " 已是最新发布版本。",
                            null,
                            null,
                            "确定",
                            false,
                            null
                    );
                    break;
                case NO_RELEASE:
                    OreDialog.show(
                            this,
                            ui,
                            "版本状态",
                            "当前运行版本为 MCDevBench v" + result.currentVersion + "（GitHub 仓库暂无更高正式版 Release）。",
                            "关闭",
                            null,
                            "访问仓库",
                            false,
                            () -> openUrl(GITHUB_URL)
                    );
                    break;
                case ERROR:
                default:
                    OreDialog.show(
                            this,
                            ui,
                            "检查更新失败",
                            "无法连接 GitHub Releases：" + (result.errorMessage != null ? result.errorMessage : "网络异常")
                                    + "\n\n您也可以直接在浏览器中打开 Releases 页面查看。",
                            "取消",
                            null,
                            "打开 Releases",
                            false,
                            () -> openUrl(UpdateChecker.RELEASES_PAGE_URL)
                    );
                    break;
            }
        });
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
                + "上游致谢：Zero123、Dofes";
        OreDialog.show(
                this,
                ui,
                "关于 MCDevBench",
                info,
                "关闭",
                null,
                "打开 GitHub",
                false,
                () -> openUrl(GITHUB_URL)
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
            copyGitHubUrl("未找到浏览器，已复制仓库地址");
        }
    }

    private void copyGitHubUrl(String toast) {
        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("MCDevBench GitHub", GITHUB_URL));
            Toast.makeText(this, toast, Toast.LENGTH_SHORT).show();
        }
    }
}
