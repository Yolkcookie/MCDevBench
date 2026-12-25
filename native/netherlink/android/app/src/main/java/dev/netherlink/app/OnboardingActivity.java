package dev.netherlink.app;

import android.content.Intent;
import android.os.Bundle;
import android.graphics.Typeface;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import dev.netherlink.R;
import dev.netherlink.app.scan.PairingUri;
import dev.netherlink.app.scan.PcFinder;
import dev.netherlink.app.scan.ScannerActivity;
import dev.netherlink.app.ui.OreDialog;
import dev.netherlink.app.ui.Palette;
import dev.netherlink.app.ui.Ui;

/**
 * MCDevBench 配对连接页：扫码连接、输入 6 位配对码（自动局域网搜寻电脑地址）及外部 USB 配对确认。
 */
public final class OnboardingActivity extends NlActivity implements AgentClient.Observer {
    static final String EXTRA_STEP = "step";
    static final String EXTRA_PAIRING_URI = "pairing_uri";
    static final String EXTRA_MANUAL = "manual";
    static final String EXTRA_PAIRING_EXTERNAL = "pairing_external";
    private static final int REQUEST_SCAN = 10;
    static final int STEP_CONNECT = 2;

    private Ui ui;
    private AgentClient client;
    private JSONObject state;

    private LinearLayout dynamic;
    private TextView primary;
    private String dynamicKey;
    private boolean busy;
    private String error;

    private View codeForm;
    private View scanCard;
    private LinearLayout codeBody;
    private boolean codeExpanded;
    private PairingUri pendingPairing;
    private boolean pendingExternal;
    private EditText codeInput;
    private EditText addressInput;
    private TextView findStatus;
    private LinearLayout foundRow;
    private PcFinder finder;
    private boolean addressEdited;
    private String lastAttempt;
    private String rejectedFor;
    private boolean codePending;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        Onboarding.markDone(this);
        ui = new Ui(this, Palette.of(this));
        Screens.applyWindow(this, ui.palette);
        codeExpanded = getIntent().getBooleanExtra(EXTRA_MANUAL, false) || PcFinder.isEmulator();
        finder = new PcFinder(this);
        pendingPairing = PairingUri.parse(getIntent().getStringExtra(EXTRA_PAIRING_URI));
        pendingExternal = pendingPairing != null && getIntent().getBooleanExtra(EXTRA_PAIRING_EXTERNAL, false);
        if (pendingPairing != null) {
            PairingUri.markClipboardTokenHandled(pendingPairing.token);
        }
        setContentView(buildLayout());
        client = new AgentClient(this, this);
        if (codeExpanded) {
            startFinding();
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        client.connect();
    }

    @Override
    protected void onStop() {
        client.disconnect();
        finder.cancel();
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        if (client != null) {
            client.close();
        }
        if (finder != null) {
            finder.cancel();
        }
        super.onDestroy();
    }

    @Override
    protected void onRestart() {
        super.onRestart();
        if (codeBody != null && codeExpanded && !addressEdited) {
            startFinding();
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            codeForm.postDelayed(this::checkClipboardPairingOnFocus, 180);
        }
    }

    private void checkClipboardPairingOnFocus() {
        if (isFinishing() || busy || codePending || linkOnline() || pendingPairing != null) {
            return;
        }
        PairingUri clipUri = PairingUri.readFromClipboard(this, true);
        if (clipUri != null) {
            PairingUri.markClipboardTokenHandled(clipUri.token);
            confirmExternalPairing(clipUri);
        }
    }

    private void pasteClipboardPairingUri() {
        PairingUri clipUri = PairingUri.readFromClipboard(this, false);
        if (clipUri == null) {
            error = "剪贴板中未检测到有效的远程配对链接（请在电脑 VS Code 配对面板点击“复制远程配对链接”）";
            dynamicKey = null;
            renderConnect();
            return;
        }
        PairingUri.markClipboardTokenHandled(clipUri.token);
        connectPairing(clipUri);
    }

    private View buildLayout() {
        Palette p = ui.palette;
        LinearLayout root = ui.column();
        root.setBackgroundColor(p.background);

        root.addView(ui.topBar("连接电脑", this::finish), Ui.fill());

        ScrollView scroll = new ScrollView(this);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(14), ui.dp(14), ui.dp(14), ui.dp(24));

        dynamic = ui.column();
        dynamic.setVisibility(View.GONE);
        body.addView(dynamic, Ui.fill());

        scanCard = buildScanCard();
        codeForm = buildCodeForm();
        if (PcFinder.isEmulator()) {
            body.addView(codeForm, Ui.fill());
            body.addView(scanCard, ui.top(Ui.fill(), 12));
        } else {
            body.addView(scanCard, Ui.fill());
            body.addView(codeForm, ui.top(Ui.fill(), 12));
        }

        scroll.addView(body);
        root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        root.addView(ui.divider(), Ui.fill());

        LinearLayout bottom = ui.row();
        bottom.setBackgroundColor(p.headerBg);
        bottom.setPadding(ui.dp(14), ui.dp(10), ui.dp(14), ui.dp(12));
        TextView backBtn = ui.button("返回", Ui.ButtonStyle.TONAL, v -> finish());
        bottom.addView(backBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        primary = ui.button("扫码连接", Ui.ButtonStyle.FILLED, v -> onPrimary());
        bottom.addView(primary, ui.start(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.5f), 10));
        root.addView(bottom, Ui.fill());

        renderConnect();
        return root;
    }

    private void startPendingPairing() {
        if (pendingPairing == null || state == null) {
            return;
        }
        PairingUri pairing = pendingPairing;
        pendingPairing = null;
        if (pendingExternal) {
            pendingExternal = false;
            confirmExternalPairing(pairing);
        } else {
            connectPairing(pairing);
        }
    }

    @Override
    public void onUnavailable(String message) {
        error = message;
        dynamicKey = null;
        renderConnect();
    }

    @Override
    public void onState(JSONObject next) {
        state = next;
        JSONObject link = next.optJSONObject("link");
        String status = link != null ? link.optString("state") : "";
        if ("online".equals(status) || "timed_out".equals(status) || "rejected".equals(status)) {
            codePending = false;
        }
        renderConnect();
        startPendingPairing();
    }

    private void renderConnect() {
        JSONObject link = state != null ? state.optJSONObject("link") : null;
        String linkState = link != null ? link.optString("state", "idle") : "idle";
        JSONObject pc = link != null ? link.optJSONObject("pc") : null;
        boolean configured = link != null && link.optBoolean("configured");
        JSONObject lastError = link != null ? link.optJSONObject("last_error") : null;
        String key = linkState + configured + (pc != null ? pc.optString("name") : "") + busy + error
                + (lastError != null ? lastError.optString("code") : "") + lastAttempt
                + (link != null ? "|" + link.optInt("attempts") + "|" + link.optString("endpoint") : "");
        if (key.equals(dynamicKey)) {
            return;
        }
        dynamicKey = key;
        dynamic.removeAllViews();
        Palette p = ui.palette;
        boolean online = "online".equals(linkState);
        LinearLayout card = null;
        if (online) {
            card = ui.card();
            card.addView(cardHeader(R.drawable.ic_check_circle, p.successContainer, p.success,
                    "已连接 " + (pc != null ? pc.optString("name", "电脑") : "电脑"),
                    "配对已完成，可在电脑 VS Code 中直接运行与调试游戏"));
        } else if (busy) {
            card = ui.card();
            card.addView(cardHeader(R.drawable.ic_computer, p.accentContainer, p.onAccentContainer, "正在连接电脑", "正在校验电脑地址与配对令牌"));
        } else if ("timed_out".equals(linkState)) {
            card = ui.card();
            card.addView(cardHeader(R.drawable.ic_alert, p.dangerContainer, p.danger, Format.linkTitle(linkState), Format.linkDetail(link)));
        } else if ("rejected".equals(linkState) && lastAttempt != null) {
            card = ui.card();
            if ("code".equals(lastAttempt)) {
                card.addView(cardHeader(R.drawable.ic_alert, p.dangerContainer, p.danger, "配对码不正确或已过期",
                        "请核对 VS Code 配对面板中的 6 位数字，必要时刷新二维码后重试"));
                if (codeInput != null && !"code".equals(rejectedFor)) {
                    codeInput.setText("");
                    codeInput.requestFocus();
                }
            } else {
                card.addView(cardHeader(R.drawable.ic_alert, p.dangerContainer, p.danger, "配对请求已被拒绝或已过期",
                        "请在 VS Code 中刷新配对二维码后重新扫码或输入配对码"));
            }
            rejectedFor = lastAttempt;
        } else if (configured && !"rejected".equals(linkState)) {
            card = ui.card();
            LinearLayout row = cardHeader(R.drawable.ic_computer, p.accentContainer, p.onAccentContainer,
                    Format.linkTitle(linkState), Format.linkDetail(link));
            if (!"backoff".equals(linkState)) {
                row.addView(ui.spinner(20, p.accent), ui.start(new LinearLayout.LayoutParams(ui.dp(20), ui.dp(20)), 8));
            }
            card.addView(row);
        }
        if (card != null) {
            dynamic.addView(card, Ui.fill());
        }
        addError();
        boolean hasDynamic = dynamic.getChildCount() > 0;
        dynamic.setVisibility(hasDynamic ? View.VISIBLE : View.GONE);
        if (dynamic.getLayoutParams() instanceof LinearLayout.LayoutParams) {
            ((LinearLayout.LayoutParams) dynamic.getLayoutParams()).bottomMargin = hasDynamic ? ui.dp(12) : 0;
        }
        if (!"rejected".equals(linkState)) {
            rejectedFor = null;
        }
        if (online) {
            setPrimary("完成", true);
            finder.cancel();
        } else {
            updateConnectPrimary();
        }
        if (scanCard != null) {
            scanCard.setVisibility(online ? View.GONE : View.VISIBLE);
        }
        if (codeForm != null) {
            codeForm.setVisibility(online ? View.GONE : View.VISIBLE);
        }
    }

    private boolean linkOnline() {
        JSONObject link = state != null ? state.optJSONObject("link") : null;
        return link != null && "online".equals(link.optString("state"));
    }

    private void updateConnectPrimary() {
        if (linkOnline()) {
            return;
        }
        if (codeExpanded && codeInput != null) {
            setPrimary(codePending ? "配对中…" : "连接", !busy && !codePending && codeReady());
        } else {
            setPrimary("扫码连接", !busy);
        }
    }

    private boolean codeReady() {
        return codeInput != null && codeInput.length() == 6 && addressInput != null
                && addressInput.getText().toString().trim().length() > 0;
    }

    private View buildScanCard() {
        Palette p = ui.palette;
        LinearLayout card = ui.card();
        card.setClickable(true);
        card.setOnClickListener(v -> openScanner());
        LinearLayout row = ui.row();
        row.addView(ui.badge(R.drawable.ic_scan, p.accentContainer, p.onAccentContainer));
        LinearLayout texts = ui.column();
        texts.addView(ui.text("扫码连接", 16.5f, p.text, true));
        texts.addView(ui.caption("扫描 VS Code 侧边栏中的配对二维码"), ui.top(Ui.fill(), 3));
        row.addView(texts, ui.start(Ui.weight(), 14));
        row.addView(ui.icon(R.drawable.ic_chevron_right, 19, p.textTertiary));
        card.addView(row);
        return card;
    }

    private View buildCodeForm() {
        Palette p = ui.palette;
        LinearLayout card = ui.card();
        card.setPadding(ui.dp(16), ui.dp(8), ui.dp(16), ui.dp(10));
        LinearLayout header = ui.row();
        header.setPadding(0, ui.dp(8), 0, ui.dp(8));
        header.setClickable(true);
        header.addView(ui.icon(R.drawable.ic_keyboard, 22, p.accent));
        LinearLayout headerTexts = ui.column();
        headerTexts.addView(ui.text("输入 6 位配对码", 16f, p.text, true));
        headerTexts.addView(ui.caption(PcFinder.isEmulator() ? "模拟器或不便扫码时使用" : "不便扫码时使用"), ui.top(Ui.fill(), 2));
        header.addView(headerTexts, ui.start(Ui.weight(), 12));
        android.widget.ImageView chevron = ui.icon(R.drawable.ic_chevron_right, 19, p.textTertiary);
        chevron.setRotation(codeExpanded ? 270 : 90);
        header.addView(chevron);
        card.addView(header, Ui.fill());

        codeBody = ui.column();
        codeInput = input("000000", InputType.TYPE_CLASS_NUMBER);
        codeInput.setFilters(new InputFilter[]{new InputFilter.LengthFilter(6)});
        codeInput.setTextSize(23);
        codeInput.setLetterSpacing(0.32f);
        codeInput.setGravity(Gravity.CENTER);
        codeInput.setTypeface(Typeface.create(Typeface.MONOSPACE, Typeface.BOLD));
        codeInput.setContentDescription("6 位配对码");
        codeBody.addView(codeInput, ui.top(Ui.fill(), 8));

        LinearLayout addressHeader = ui.row();
        addressHeader.addView(ui.text("电脑地址", 13f, p.textSecondary, true), Ui.weight());
        findStatus = ui.caption("");
        addressHeader.addView(findStatus, ui.start(Ui.wrap(), 8));
        codeBody.addView(addressHeader, ui.top(Ui.fill(), 14));
        addressInput = input("例如 192.168.1.10:47120 或粘贴远程配对链接", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addressInput.setTypeface(Ui.MONO);
        codeBody.addView(addressInput, ui.top(Ui.fill(), 8));
        TextView pasteLinkBtn = ui.button("粘贴剪贴板中的远程配对链接", Ui.ButtonStyle.TONAL, v -> pasteClipboardPairingUri());
        codeBody.addView(pasteLinkBtn, ui.top(Ui.fill(), 10));
        foundRow = ui.row();
        foundRow.setVisibility(View.GONE);
        codeBody.addView(foundRow, ui.top(Ui.fill(), 8));
        codeBody.setPadding(0, 0, 0, ui.dp(8));
        codeBody.setVisibility(codeExpanded ? View.VISIBLE : View.GONE);
        card.addView(codeBody, Ui.fill());

        codeInput.addTextChangedListener(new SimpleWatcher(() -> {
            codePending = false;
            updateConnectPrimary();
            if (codeInput.length() == 6 && codeReady() && !busy) {
                submitCode();
            }
        }));
        addressInput.addTextChangedListener(new SimpleWatcher(() -> {
            if (addressInput.hasFocus()) {
                addressEdited = true;
                codePending = false;
            }
            String addrText = addressInput.getText().toString();
            PairingUri pastedUri = PairingUri.parse(addrText);
            if (pastedUri != null && !busy && !codePending) {
                PairingUri.markClipboardTokenHandled(pastedUri.token);
                addressInput.setText("");
                connectPairing(pastedUri);
                return;
            }
            updateConnectPrimary();
        }));
        header.setOnClickListener(v -> {
            codeExpanded = !codeExpanded;
            codeBody.setVisibility(codeExpanded ? View.VISIBLE : View.GONE);
            chevron.animate().rotation(codeExpanded ? 270 : 90).setDuration(140).start();
            if (codeExpanded) {
                codeInput.requestFocus();
                if (!addressEdited && addressInput.length() == 0) {
                    startFinding();
                }
            }
            updateConnectPrimary();
        });
        return card;
    }

    private void startFinding() {
        if (findStatus == null) {
            return;
        }
        findStatus.setText("正在搜索局域网电脑…");
        findStatus.setTextColor(ui.palette.textTertiary);
        foundRow.removeAllViews();
        foundRow.setVisibility(View.GONE);
        finder.start(lastHost(), new PcFinder.Listener() {
            private int count;

            @Override
            public void onFound(String address) {
                if (addressInput == null) {
                    return;
                }
                count++;
                if (count == 1 && !addressEdited) {
                    addressInput.setText(address);
                    updateConnectPrimary();
                }
                findStatus.setText(count == 1 ? "已找到电脑" : "找到 " + count + " 台电脑");
                findStatus.setTextColor(ui.palette.success);
                TextView chip = ui.pill(address, ui.palette.accentContainer, ui.palette.onAccentContainer);
                chip.setClickable(true);
                chip.setOnClickListener(v -> {
                    addressInput.setText(address);
                    addressEdited = true;
                    updateConnectPrimary();
                });
                foundRow.addView(chip, foundRow.getChildCount() == 0 ? Ui.wrap() : ui.start(Ui.wrap(), 8));
                foundRow.setVisibility(count > 1 ? View.VISIBLE : View.GONE);
            }

            @Override
            public void onFinished(java.util.List<String> found) {
                if (findStatus != null && found.isEmpty()) {
                    findStatus.setText("请填写二维码下方显示的 LAN 地址");
                    findStatus.setTextColor(ui.palette.textTertiary);
                }
            }
        });
    }

    private String lastHost() {
        JSONObject link = state != null ? state.optJSONObject("link") : null;
        String endpoint = link != null ? link.optString("endpoint", "") : "";
        String address = endpoint.replace("nl+tcp://", "");
        int colon = address.lastIndexOf(':');
        return colon > 0 ? address.substring(0, colon) : null;
    }

    private static final class SimpleWatcher implements TextWatcher {
        private final Runnable onChange;

        SimpleWatcher(Runnable onChange) {
            this.onChange = onChange;
        }

        @Override
        public void beforeTextChanged(CharSequence text, int start, int count, int after) {}

        @Override
        public void onTextChanged(CharSequence text, int start, int before, int count) {}

        @Override
        public void afterTextChanged(Editable text) {
            onChange.run();
        }
    }

    private EditText input(String hint, int type) {
        EditText edit = new EditText(this);
        edit.setHint(hint);
        edit.setInputType(type);
        edit.setSingleLine(true);
        edit.setTextSize(14.5f);
        edit.setTextColor(ui.palette.text);
        edit.setHintTextColor(ui.palette.textTertiary);
        edit.setBackground(ui.inputDrawable());
        edit.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10));
        return edit;
    }

    private LinearLayout cardHeader(int icon, int bg, int fg, String titleText, String subtitle) {
        LinearLayout row = ui.row();
        row.addView(ui.badge(icon, bg, fg));
        LinearLayout texts = ui.column();
        texts.addView(ui.text(titleText, 16.5f, ui.palette.text, true));
        TextView sub = ui.caption(subtitle);
        texts.addView(sub, ui.top(Ui.fill(), 3));
        row.addView(texts, ui.start(Ui.weight(), 12));
        return row;
    }

    private void addError() {
        if (error == null) {
            return;
        }
        dynamic.addView(ui.banner(
                R.drawable.ic_alert,
                ui.palette.danger,
                ui.palette.dangerContainer,
                error
        ), ui.top(Ui.fill(), 10));
    }

    private void setPrimary(String text, boolean enabled) {
        primary.setText(text);
        ui.setEnabled(primary, enabled);
    }

    private void onPrimary() {
        if (linkOnline()) {
            finish();
            return;
        }
        if (codeExpanded && codeInput != null) {
            submitCode();
        } else {
            openScanner();
        }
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
            PairingUri pairing = PairingUri.parse(data.getStringExtra(ScannerActivity.EXTRA_RESULT));
            if (pairing == null) {
                return;
            }
            if (state != null) {
                connectPairing(pairing);
            } else {
                pendingPairing = pairing;
            }
        } else if (resultCode == ScannerActivity.RESULT_MANUAL && codeBody != null && !codeExpanded) {
            codeExpanded = true;
            codeBody.setVisibility(View.VISIBLE);
            codeInput.requestFocus();
            if (!addressEdited && addressInput.length() == 0) {
                startFinding();
            }
            updateConnectPrimary();
        }
    }

    private void confirmExternalPairing(PairingUri pairing) {
        String pc = pairing.pcName != null && !pairing.pcName.isEmpty() ? "电脑「" + pairing.pcName + "」" : "一台电脑";
        OreDialog.show(
                this,
                ui,
                pairing.viaUsb() ? "通过 USB 连接电脑？" : "连接电脑？",
                pc + "请求与本设备建立调试连接" + (pairing.viaUsb() ? "（经 USB 数据线）" : "") + "。\n\n"
                        + "连接后可在电脑 VS Code 中启动游戏、同步热重载模组并投屏调试。",
                "取消",
                null,
                "确认连接",
                false,
                () -> connectPairing(pairing)
        );
    }

    private void connectPairing(PairingUri pairing) {
        codePending = false;
        busy = true;
        error = null;
        lastAttempt = "scan";
        dynamicKey = null;
        renderConnect();
        client.call(service -> {
            java.util.List<String> chosen = new java.util.ArrayList<>();
            for (String endpoint : pairing.endpoints) {
                if (PairingUri.isLoopback(endpoint)) {
                    chosen.add(endpoint);
                }
            }
            java.util.List<String> lan = pairing.lanEndpoints();
            if (!PcFinder.isEmulator() && lan.size() > 1) {
                lan.removeIf(endpoint -> endpoint.startsWith("nl+tcp://10.0.2.2:"));
            }
            if (!lan.isEmpty()) {
                String first = PcFinder.firstReachable(lan);
                chosen.add(first);
                lan.remove(first);
                chosen.addAll(lan);
            }
            return service.pairPc(String.join(",", chosen), pairing.token);
        }, result -> {
            busy = false;
            if (!result.optBoolean("ok")) {
                JSONObject failure = result.optJSONObject("error");
                error = failure != null ? failure.optString("message") : "无法连接";
            }
            dynamicKey = null;
            renderConnect();
        });
    }

    private void submitCode() {
        if (busy || codePending || codeInput == null) {
            return;
        }
        String code = codeInput.getText().toString().trim();
        String address = addressInput.getText().toString().trim();
        PairingUri directUri = PairingUri.parse(address);
        if (directUri != null) {
            PairingUri.markClipboardTokenHandled(directUri.token);
            connectPairing(directUri);
            return;
        }
        if (!code.matches("\\d{6}")) {
            error = "请输入 6 位数字配对码";
            dynamicKey = null;
            renderConnect();
            return;
        }
        if (address.isEmpty()) {
            error = "请填写电脑地址（例如 192.168.1.10:47120）";
            dynamicKey = null;
            renderConnect();
            return;
        }
        if (address.startsWith("nl+tcp://")) {
            address = address.substring("nl+tcp://".length());
        }
        if (address.lastIndexOf(':') <= address.lastIndexOf(']')) {
            address = address + ":" + PcFinder.DEFAULT_PORT;
        }
        String endpoint = "nl+tcp://" + address;
        finder.cancel();
        busy = true;
        error = null;
        lastAttempt = "code";
        codePending = true;
        rejectedFor = null;
        dynamicKey = null;
        renderConnect();
        client.call(service -> service.pairPc(endpoint, code), result -> {
            busy = false;
            if (!result.optBoolean("ok")) {
                codePending = false;
                JSONObject failure = result.optJSONObject("error");
                error = failure != null ? failure.optString("message") : "无法连接";
            }
            dynamicKey = null;
            renderConnect();
        });
    }
}
