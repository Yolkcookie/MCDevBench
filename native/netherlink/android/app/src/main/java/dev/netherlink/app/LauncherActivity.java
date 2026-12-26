package dev.netherlink.app;

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import dev.netherlink.BuildConfig;
import dev.netherlink.R;
import dev.netherlink.agent.AgentService;
import dev.netherlink.agent.BootReceiver;
import dev.netherlink.agent.Readiness;
import dev.netherlink.app.scan.PairingUri;
import dev.netherlink.app.scan.PcFinder;
import dev.netherlink.app.scan.ScannerActivity;
import dev.netherlink.app.ui.OreDialog;
import dev.netherlink.app.ui.Palette;
import dev.netherlink.app.ui.Ui;
import dev.netherlink.runtime.DevRuntime;

/**
 * MCDevBench 手机端主页：电脑连接、测试游戏状态、运行环境检查。
 */
public final class LauncherActivity extends NlActivity implements AgentClient.Observer {
    private static final String ACTION_DEBUG_LAUNCH = "dev.netherlink.debug.LAUNCH";
    private static final int REQUEST_SCAN = 10;

    private final Handler main = new Handler(Looper.getMainLooper());
    private Ui ui;
    private AgentClient client;
    private JSONObject state;

    private LinearLayout pcCard;
    private LinearLayout gameCard;
    private LinearLayout readinessCard;
    private TextView footer;
    private TextView pcSubtitle;
    private TextView gameSubtitle;
    private String pcKey;
    private String gameKey;
    private String readinessKey;
    private boolean busy;

    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            updateLiveTexts();
            main.postDelayed(this, 1000);
        }
    };

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        boolean fromHistory = (getIntent().getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        boolean debugLaunch = saved == null && !fromHistory && isDebugLaunch(getIntent());
        String pairingRequest = saved == null && !fromHistory ? pairingRequest(getIntent()) : null;

        ensureRuntimeAutoConfirmed();

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        ui = new Ui(this, Palette.of(this));
        Screens.applyWindow(this, ui.palette);
        setContentView(buildLayout());
        client = new AgentClient(this, this);
        if (debugLaunch) {
            handleDebugLaunch(getIntent());
        }
        if (pairingRequest != null) {
            if (isSilentPairingIntent(getIntent(), pairingRequest)) {
                handleSilentPairing(getIntent(), pairingRequest);
                return;
            }
            openPairing(pairingRequest, false, true);
        }
        consumeIntent();
    }

    private void ensureRuntimeAutoConfirmed() {
        Onboarding.markDone(this);
        DevRuntime.enableAutoConfirm(this);
        BootReceiver.ensureEnabledOnEmulator(this);
        try {
            DevRuntime.Info runtime = DevRuntime.detect(this);
            if (runtime.engineLibraryPresent && !DevRuntime.isConfirmed(this, runtime)) {
                DevRuntime.confirm(this, runtime);
            }
        } catch (DevRuntime.NotInstalledException ignored) {
            // 尚未安装测试版时在主页直接提示
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        boolean fromHistory = (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        if (!fromHistory && isDebugLaunch(intent)) {
            handleDebugLaunch(intent);
        }
        String pairingRequest = fromHistory ? null : pairingRequest(intent);
        if (pairingRequest != null) {
            if (isSilentPairingIntent(intent, pairingRequest)) {
                handleSilentPairing(intent, pairingRequest);
                return;
            }
            openPairing(pairingRequest, false, true);
        }
        consumeIntent();
    }

    @Override
    protected void onStart() {
        super.onStart();
        ensureRuntimeAutoConfirmed();
        if (client != null) {
            client.connect();
            main.post(ticker);
        }
    }

    @Override
    protected void onStop() {
        main.removeCallbacks(ticker);
        if (client != null) {
            client.disconnect();
        }
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacks(ticker);
        if (client != null) {
            client.close();
        }
        super.onDestroy();
    }

    private void consumeIntent() {
        setIntent(new Intent(Intent.ACTION_MAIN).setClass(this, LauncherActivity.class));
    }

    private static String pairingRequest(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) {
            return null;
        }
        String uri = intent.getDataString();
        if (uri == null) {
            return null;
        }
        if (uri.regionMatches(true, 0, "mcdevbench://pair?", 0, "mcdevbench://pair?".length())
                || uri.regionMatches(true, 0, "netherlink-mcdk://pair?", 0, "netherlink-mcdk://pair?".length())) {
            return uri;
        }
        return null;
    }

    private static boolean isSilentPairingIntent(Intent intent, String pairingUri) {
        if (intent != null && intent.getBooleanExtra("silent_pair", false)) {
            return true;
        }
        PairingUri parsed = PairingUri.parse(pairingUri);
        return parsed != null && parsed.silent;
    }

    private void handleSilentPairing(Intent intent, String pairingUri) {
        PairingUri parsed = PairingUri.parse(pairingUri);
        if (parsed == null) {
            consumeIntent();
            finish();
            return;
        }
        ensureRuntimeAutoConfirmed();

        boolean finishAfter = intent == null || intent.getBooleanExtra("background_finish", true);
        AgentClient silentClient = new AgentClient(this, state -> {});
        Runnable watchdog = () -> {
            silentClient.close();
            if (finishAfter && !isFinishing()) {
                finish();
                overridePendingTransition(0, 0);
            }
        };
        main.postDelayed(watchdog, 12_000);
        silentClient.connect();
        silentClient.call(service -> {
            java.util.List<String> chosen = new java.util.ArrayList<>();
            for (String endpoint : parsed.endpoints) {
                if (PairingUri.isLoopback(endpoint)) {
                    chosen.add(endpoint);
                }
            }
            java.util.List<String> lan = parsed.lanEndpoints();
            if (PcFinder.isEmulator()) {
                for (String endpoint : lan) {
                    if (endpoint.startsWith("nl+tcp://10.0.2.2:") && !chosen.contains(endpoint)) {
                        chosen.add(endpoint);
                    }
                }
                for (String endpoint : lan) {
                    if (!chosen.contains(endpoint)) {
                        chosen.add(endpoint);
                    }
                }
            } else {
                if (lan.size() > 1) {
                    lan.removeIf(endpoint -> endpoint.startsWith("nl+tcp://10.0.2.2:"));
                }
                if (!chosen.isEmpty()) {
                    for (String endpoint : lan) {
                        if (!chosen.contains(endpoint)) {
                            chosen.add(endpoint);
                        }
                    }
                } else if (!lan.isEmpty()) {
                    String first = PcFinder.firstReachable(lan);
                    chosen.add(first);
                    lan.remove(first);
                    chosen.addAll(lan);
                }
            }
            return service.pairPc(String.join(",", chosen), parsed.token);
        }, result -> {
            main.removeCallbacks(watchdog);
            silentClient.close();
            if (finishAfter && !isFinishing()) {
                moveTaskToBack(true);
                finish();
                overridePendingTransition(0, 0);
            }
        });
        consumeIntent();
        if (finishAfter) {
            moveTaskToBack(true);
            overridePendingTransition(0, 0);
        }
    }

    private static boolean isDebugLaunch(Intent intent) {
        return BuildConfig.DEBUG && intent != null && ACTION_DEBUG_LAUNCH.equals(intent.getAction());
    }

    private void handleDebugLaunch(Intent intent) {
        ensureRuntimeAutoConfirmed();
        Intent launch = new Intent(AgentService.ACTION_LAUNCH_GAME)
                .putExtra(AgentService.EXTRA_ENGINE_PARAMS, intent.getStringExtra("params"))
                .putExtra(AgentService.EXTRA_WORLD_ID, intent.getStringExtra("world"))
                .putExtra(AgentService.EXTRA_DEBUG_SCRIPT, intent.getStringExtra("script"));
        AgentService.start(this, launch);
    }

    // ---- 主页布局 ------------------------------------------------------------

    private View buildLayout() {
        Palette p = ui.palette;
        LinearLayout page = ui.column();
        page.setBackgroundColor(p.background);

        // VS Code 同款现代扁平顶栏（右上角放大版设置按钮）
        LinearLayout headerWrap = ui.column();
        headerWrap.setBackgroundColor(p.headerBg);
        LinearLayout header = ui.row();
        header.setPadding(ui.dp(16), ui.dp(11), ui.dp(14), ui.dp(11));
        LinearLayout titles = ui.column();
        titles.addView(ui.display("MCDevBench"));
        titles.addView(ui.caption("跨端调试与实时投屏工作台"), ui.top(Ui.fill(), 2));
        header.addView(titles, Ui.weight());
        header.addView(ui.iconButton(R.drawable.ic_settings, "设置", 44, 23,
                v -> startActivity(new Intent(this, SettingsActivity.class))), ui.start(Ui.wrap(), 10));
        headerWrap.addView(header, Ui.fill());
        headerWrap.addView(ui.divider(), Ui.fill());
        page.addView(headerWrap, Ui.fill());

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout root = ui.column();
        root.setPadding(ui.dp(14), ui.dp(14), ui.dp(14), ui.dp(24));
        scroll.addView(root);
        page.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        pcCard = ui.card();
        gameCard = ui.card();
        readinessCard = ui.card();
        root.addView(pcCard, Ui.fill());
        root.addView(gameCard, ui.top(Ui.fill(), 12));
        root.addView(readinessCard, ui.top(Ui.fill(), 12));

        footer = ui.monoText("", 11.5f, p.textTertiary);
        footer.setGravity(Gravity.CENTER);
        root.addView(footer, ui.top(Ui.fill(), 18));

        renderLoading();
        return page;
    }

    private void renderLoading() {
        LinearLayout row = ui.row();
        row.addView(ui.spinner(20, ui.palette.accent), new LinearLayout.LayoutParams(ui.dp(20), ui.dp(20)));
        row.addView(ui.body("正在启动连接服务…"), ui.start(Ui.wrap(), 12));
        pcCard.addView(row);
        gameCard.setVisibility(View.GONE);
        readinessCard.setVisibility(View.GONE);
    }

    // ---- 状态渲染 ------------------------------------------------------------

    @Override
    public void onState(JSONObject next) {
        state = next;
        gameCard.setVisibility(View.VISIBLE);
        readinessCard.setVisibility(View.VISIBLE);
        renderPc(next.optJSONObject("link"));
        renderGame(next.optJSONObject("game"), next.optJSONObject("runtime"));
        renderReadiness(next.optJSONArray("readiness"), next.optJSONObject("runtime"));
        JSONObject agent = next.optJSONObject("agent");
        String abi = agent != null ? agent.optString("abi", "arm64-v8a") : "arm64-v8a";
        footer.setText("MCDevBench v" + BuildConfig.VERSION_NAME + "  |  " + abi);
        updateLiveTexts();
    }

    private void renderPc(JSONObject link) {
        if (link == null) {
            link = new JSONObject();
        }
        String linkState = link.optString("state", "idle");
        boolean configured = link.optBoolean("configured");
        JSONObject pc = link.optJSONObject("pc");
        JSONObject lastError = link.optJSONObject("last_error");
        String key = linkState + "|" + configured + "|" + (pc != null ? pc.optString("name") : "")
                + "|" + (lastError != null ? lastError.optString("code") : "");
        if (key.equals(pcKey)) {
            return;
        }
        pcKey = key;
        pcCard.removeAllViews();
        Palette p = ui.palette;

        String title;
        int badgeBg = p.accentContainer;
        int badgeFg = p.onAccentContainer;
        TextView pill;
        boolean online = "online".equals(linkState);
        if (online) {
            title = "已连接 " + (pc != null ? pc.optString("name", "电脑") : "电脑");
            badgeBg = p.successContainer;
            badgeFg = p.success;
            pill = ui.pill("在线", p.successContainer, p.success);
        } else if ("rejected".equals(linkState) || "timed_out".equals(linkState)) {
            title = "timed_out".equals(linkState) ? Format.linkTitle(linkState) : "电脑拒绝了连接";
            badgeBg = p.dangerContainer;
            badgeFg = p.danger;
            pill = ui.pill("需重配对", p.dangerContainer, p.danger);
        } else if (configured) {
            title = Format.linkTitle(linkState);
            badgeBg = p.accentContainer;
            badgeFg = p.onAccentContainer;
            pill = ui.pill("重连中", p.warningContainer, p.warning);
        } else {
            title = "未连接电脑";
            pill = ui.pill("待配对", p.accentContainer, p.onAccentContainer);
        }
        pcSubtitle = ui.caption("");
        pcCard.addView(header(R.drawable.ic_computer, badgeBg, badgeFg, "电脑连接", title, pcSubtitle, pill));

        if ("timed_out".equals(linkState) || "rejected".equals(linkState)) {
            pcCard.addView(ui.divider(), ui.top(Ui.fill(), 13));
            pcCard.addView(scanActions("重新扫码"), ui.top(Ui.fill(), 13));
        } else if (!configured) {
            pcCard.addView(ui.divider(), ui.top(Ui.fill(), 13));
            pcCard.addView(scanActions("扫码连接"), ui.top(Ui.fill(), 13));
        } else {
            pcCard.addView(ui.divider(), ui.top(Ui.fill(), 13));
            LinearLayout actions = ui.row();
            TextView note = ui.caption(online ? "连接稳定 · 断线后自动重连" : "电脑端启动后自动恢复连接");
            note.setTextColor(p.textTertiary);
            actions.addView(note, Ui.weight());
            actions.addView(ui.button("断开", Ui.ButtonStyle.TONAL, v -> confirmDisconnect()), ui.start(Ui.wrap(), 12));
            pcCard.addView(actions, ui.top(Ui.fill(), 12));
        }
    }

    private void renderGame(JSONObject game, JSONObject runtime) {
        if (game == null) {
            game = new JSONObject();
        }
        String phase = game.optString("phase", "none");
        boolean installed = runtime != null && runtime.optBoolean("installed");
        boolean runtimeReady = installed && runtime.optBoolean("usable");
        if (runtimeReady && !runtime.optBoolean("confirmed")) {
            client.call(IAgentService -> IAgentService.confirmRuntime(), res -> {});
        }
        JSONObject exit = game.optJSONObject("exit");
        String key = phase + "|" + game.optString("session") + "|" + installed + "|" + runtimeReady + "|" + busy
                + "|" + (exit != null ? exit.optString("reason") + exit.optString("system_reason") : "");
        if (key.equals(gameKey)) {
            return;
        }
        gameKey = key;
        gameCard.removeAllViews();
        Palette p = ui.palette;

        String title;
        TextView pill;
        int badgeBg = p.surfaceHigh;
        int badgeFg = p.textSecondary;
        boolean running = false;
        boolean starting = false;
        switch (phase) {
            case "launching":
                title = "正在启动";
                pill = ui.pill("启动中", p.accentContainer, p.onAccentContainer);
                starting = true;
                break;
            case "loading":
                title = "正在进入世界";
                pill = ui.pill("加载中", p.accentContainer, p.onAccentContainer);
                starting = true;
                running = true;
                break;
            case "reattaching":
                title = "正在恢复连接";
                pill = ui.pill("恢复中", p.warningContainer, p.warning);
                starting = true;
                running = true;
                break;
            case "in_world":
                title = "运行中";
                pill = ui.pill("世界中", p.successContainer, p.success);
                badgeBg = p.successContainer;
                badgeFg = p.success;
                running = true;
                break;
            default:
                title = "未运行";
                if (exit != null && isAbnormal(exit.optString("reason"))) {
                    pill = ui.pill("异常退出", p.dangerContainer, p.danger);
                } else {
                    pill = ui.pill("待命", p.surfaceHigh, p.textTertiary);
                }
                break;
        }
        if (starting) {
            badgeBg = p.accentContainer;
            badgeFg = p.onAccentContainer;
        }
        gameSubtitle = ui.caption("");
        gameCard.addView(header(R.drawable.ic_cube, badgeBg, badgeFg, "测试游戏", title, gameSubtitle, pill));

        if (!installed) {
            gameCard.addView(ui.banner(
                    R.drawable.ic_alert,
                    p.warning,
                    p.warningContainer,
                    "未检测到《我的世界测试版》(com.netease.mctest)，请先安装测试端 APK"
            ), ui.top(Ui.fill(), 13));
            return;
        }

        if (running || starting) {
            gameCard.addView(ui.divider(), ui.top(Ui.fill(), 13));
            LinearLayout actions = ui.row();
            TextView note = ui.caption("由 VS Code 远程同步与控制");
            note.setTextColor(p.textTertiary);
            actions.addView(note, Ui.weight());
            TextView button = ui.dangerButton("停止游戏", v -> stopGame());
            ui.setEnabled(button, !busy);
            actions.addView(button, ui.start(Ui.wrap(), 12));
            gameCard.addView(actions, ui.top(Ui.fill(), 12));
        }
    }

    private void renderReadiness(JSONArray items, JSONObject runtime) {
        if (items == null) {
            return;
        }
        String runtimeVer = runtime != null ? runtime.optString("version", "") : "";
        String key = items.toString() + "|" + runtimeVer;
        if (key.equals(readinessKey)) {
            return;
        }
        readinessKey = key;
        readinessCard.removeAllViews();
        Palette p = ui.palette;

        LinearLayout pendingList = ui.column();
        int pendingCount = 0;

        for (int index = 0; index < items.length(); index++) {
            JSONObject item = items.optJSONObject(index);
            if (item == null) {
                continue;
            }
            String id = item.optString("id");
            if (Readiness.SCREEN_LOCK.equals(id) || Readiness.RUNTIME.equals(id)) {
                continue;
            }
            String itemState = item.optString("state");
            if ("ok".equals(itemState) || "unknown".equals(itemState)) {
                continue;
            }
            pendingCount++;
            ReadinessUi presentation = ReadinessUi.of(id);
            int statusColor = item.optBoolean("required") ? p.warning : p.accent;
            TextView trailing = ui.button("去开启", Ui.ButtonStyle.TONAL, v -> ReadinessUi.fix(this, id));
            trailing.setMinHeight(ui.dp(38));
            trailing.setTextSize(12.5f);
            LinearLayout row = ui.listRow(
                    presentation.icon,
                    statusColor,
                    presentation.title,
                    presentation.describe(itemState),
                    trailing,
                    v -> ReadinessUi.fix(this, id)
            );
            if (pendingList.getChildCount() > 0) {
                pendingList.addView(ui.divider(), Ui.fill());
            }
            pendingList.addView(row, Ui.fill());
        }

        if (pendingCount == 0) {
            LinearLayout row = ui.row();
            row.addView(ui.icon(R.drawable.ic_check_circle, 20, p.success));
            String verSuffix = !runtimeVer.isEmpty() ? " · 测试版 " + runtimeVer : "";
            TextView label = ui.text("后台权限与运行环境已就绪" + verSuffix, 13.5f, p.textSecondary, true);
            row.addView(label, ui.start(Ui.weight(), 10));
            row.addView(ui.pill("已就绪", p.successContainer, p.success), ui.start(Ui.wrap(), 8));
            readinessCard.addView(row);
            return;
        }

        LinearLayout head = ui.row();
        head.addView(ui.title("权限准备"), Ui.weight());
        head.addView(ui.pill(pendingCount + " 项待开启", p.warningContainer, p.warning));
        readinessCard.addView(head);
        readinessCard.addView(ui.divider(), ui.top(Ui.fill(), 10));
        readinessCard.addView(pendingList, ui.top(Ui.fill(), 4));
    }

    private LinearLayout header(int icon, int badgeBg, int badgeFg, String label, String title, TextView subtitle, TextView pill) {
        LinearLayout row = ui.row();
        row.setGravity(Gravity.TOP);
        row.addView(ui.badge(icon, badgeBg, badgeFg));
        LinearLayout texts = ui.column();
        TextView labelView = ui.label(label);
        texts.addView(labelView);
        texts.addView(Ui.singleLine(ui.text(title, 17.5f, ui.palette.text, true)), ui.top(Ui.fill(), 3));
        texts.addView(Ui.singleLine(subtitle), ui.top(Ui.fill(), 3));
        row.addView(texts, ui.start(Ui.weight(), 12));
        if (pill != null) {
            row.addView(pill, ui.start(Ui.wrap(), 8));
        }
        return row;
    }

    private void updateLiveTexts() {
        if (state == null) {
            return;
        }
        JSONObject link = state.optJSONObject("link");
        if (pcSubtitle != null && link != null) {
            String linkState = link.optString("state", "idle");
            JSONObject transport = link.optJSONObject("transport");
            if ("online".equals(linkState)) {
                String remote = transport != null ? transport.optString("remote") : "";
                Object rtt = link.opt("rtt_ms");
                String route = "usb".equals(link.optString("route")) ? "USB 高速隧道" : remote;
                pcSubtitle.setText(route + (rtt instanceof Number ? " · " + rtt + " ms" : ""));
            } else if (link.optBoolean("configured") || "timed_out".equals(linkState)) {
                pcSubtitle.setText(Format.linkDetail(link));
            } else {
                pcSubtitle.setText("支持局域网 Wi-Fi 或 USB 数据线连接");
            }
        }
        JSONObject game = state.optJSONObject("game");
        if (gameSubtitle != null && game != null) {
            gameSubtitle.setText(describeGame(game));
        }
    }

    private static String describeGame(JSONObject game) {
        String phase = game.optString("phase", "none");
        String world = game.optString("world_name", "");
        long started = game.optLong("started_at");
        switch (phase) {
            case "launching": return "等待游戏进程启动";
            case "loading": return world.isEmpty() ? "引擎已启动" : world;
            case "reattaching": return "正在重新连接会话";
            case "in_world": return world + " · 已运行 " + Format.duration(System.currentTimeMillis() - started);
            default: {
                JSONObject exit = game.optJSONObject("exit");
                if (exit == null) {
                    return "在电脑 VS Code 点击「运行游戏 (PE)」即可启动";
                }
                return "上次" + Format.exitReason(exit) + " · " + Format.ago(exit.optLong("at"));
            }
        }
    }

    private static boolean isAbnormal(String reason) {
        return "died".equals(reason) || "lost".equals(reason) || "failed_to_start".equals(reason);
    }

    // ---- 操作 ----------------------------------------------------------------

    private void stopGame() {
        busy = true;
        gameKey = null;
        onState(state);
        client.call(service -> service.stopGame(), result -> {
            busy = false;
            gameKey = null;
            onState(state);
        });
    }

    private void confirmDisconnect() {
        OreDialog.show(
                this,
                ui,
                "删除电脑配对？",
                "删除当前配对记录后将不再自动重连该电脑。后续重新扫码或输入 6 位配对码即可恢复配对。",
                "取消",
                null,
                "删除配对",
                true,
                () -> client.call(service -> {
                    service.disconnectPc();
                    return "{\"ok\":true}";
                }, null)
        );
    }

    private LinearLayout scanActions(String label) {
        LinearLayout row = ui.row();
        TextView scan = ui.button(label, Ui.ButtonStyle.FILLED, v -> openScanner());
        android.graphics.drawable.Drawable icon = getDrawable(R.drawable.ic_scan);
        if (icon != null) {
            icon = icon.mutate();
            icon.setTint(ui.palette.onAccent);
            icon.setBounds(0, 0, ui.dp(17), ui.dp(17));
            scan.setCompoundDrawables(icon, null, null, null);
            scan.setCompoundDrawablePadding(ui.dp(7));
        }
        row.addView(scan, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView manual = ui.button("输入配对码", Ui.ButtonStyle.TONAL, v -> openPairing(null, true, false));
        row.addView(manual, ui.start(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f), 10));
        return row;
    }

    private void openScanner() {
        startActivityForResult(new Intent(this, ScannerActivity.class), REQUEST_SCAN);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_SCAN) {
            return;
        }
        if (resultCode == RESULT_OK && data != null) {
            openPairing(data.getStringExtra(ScannerActivity.EXTRA_RESULT), false, false);
        } else if (resultCode == ScannerActivity.RESULT_MANUAL) {
            openPairing(null, true, false);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            main.postDelayed(this::checkClipboardPairingUri, 180);
        }
    }

    private void checkClipboardPairingUri() {
        if (isFinishing() || state == null) {
            return;
        }
        JSONObject link = state.optJSONObject("link");
        if (link != null && "online".equals(link.optString("state"))) {
            return;
        }
        PairingUri clipUri = PairingUri.readFromClipboard(this, true);
        if (clipUri != null) {
            PairingUri.markClipboardTokenHandled(clipUri.token);
            openPairing(clipUri.rawUri, false, true);
        }
    }

    private void openPairing(String pairingUri, boolean manual, boolean external) {
        startActivity(new Intent(this, OnboardingActivity.class)
                .putExtra(OnboardingActivity.EXTRA_STEP, OnboardingActivity.STEP_CONNECT)
                .putExtra(OnboardingActivity.EXTRA_PAIRING_URI, pairingUri)
                .putExtra(OnboardingActivity.EXTRA_PAIRING_EXTERNAL, external)
                .putExtra(OnboardingActivity.EXTRA_MANUAL, manual));
    }
}
