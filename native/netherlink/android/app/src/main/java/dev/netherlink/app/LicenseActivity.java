package dev.netherlink.app;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.graphics.Typeface;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import dev.netherlink.R;
import dev.netherlink.app.ui.Palette;
import dev.netherlink.app.ui.Ui;

/**
 * 开源许可证与第三方组件声明阅读器（内置 MIT、BSD 3-Clause 与致谢清单）。
 */
public final class LicenseActivity extends NlActivity {
    private static final String[] TABS = {"第三方与致谢", "BSD 3-Clause", "MIT License"};

    private Ui ui;
    private int selectedTab = 0;
    private TextView licenseBody;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        ui = new Ui(this, Palette.of(this));
        Screens.applyWindow(this, ui.palette);
        setContentView(buildLayout());
    }

    private View buildLayout() {
        Palette p = ui.palette;
        LinearLayout root = ui.column();
        root.setBackgroundColor(p.background);

        View copyBtn = ui.iconButton(R.drawable.ic_copy, "复制仓库链接", v -> {
            ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText("MCDevBench GitHub", UpdateChecker.GITHUB_REPO_URL));
                Toast.makeText(this, "已复制仓库链接", Toast.LENGTH_SHORT).show();
            }
        });
        root.addView(ui.topBar("开源许可", this::finish, copyBtn), Ui.fill());

        LinearLayout bodyWrap = ui.column();
        bodyWrap.setPadding(ui.dp(14), ui.dp(12), ui.dp(14), ui.dp(16));

        final LinearLayout segHolder = ui.column();
        renderSegmented(segHolder);
        bodyWrap.addView(segHolder, Ui.fill());

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout inset = ui.insetBox();
        inset.setPadding(ui.dp(14), ui.dp(14), ui.dp(14), ui.dp(18));

        licenseBody = ui.text(contentForTab(selectedTab), 12.5f, p.text, false);
        licenseBody.setTypeface(Typeface.MONOSPACE);
        licenseBody.setLineSpacing(0, 1.32f);
        licenseBody.setTextIsSelectable(true);
        inset.addView(licenseBody, Ui.fill());
        scroll.addView(inset);

        bodyWrap.addView(scroll, ui.top(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f), 12));
        root.addView(bodyWrap, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        return root;
    }

    private void renderSegmented(LinearLayout holder) {
        holder.removeAllViews();
        holder.addView(ui.segmented(TABS, selectedTab, next -> {
            selectedTab = next;
            renderSegmented(holder);
            if (licenseBody != null) {
                licenseBody.setText(contentForTab(selectedTab));
            }
        }), Ui.fill());
    }

    private static String contentForTab(int tab) {
        switch (tab) {
            case 1:
                return BSD_TEXT;
            case 2:
                return MIT_TEXT;
            default:
                return NOTICES_TEXT;
        }
    }

    private static final String NOTICES_TEXT =
            "MCDevBench (Android 连接器与跨端研发工作台)\n"
            + "GitHub: https://github.com/Yolkcookie/MCDevBench\n"
            + "Gitee: https://gitee.com/Yolkcookie/mcdev-bench\n"
            + "========================================\n\n"
            + "本项目由 Yolkcookie 深度整合与二次定制，完整保留各上游项目与第三方开源组件的版权与许可证：\n\n"
            + "1. MCDevTool / mcdev-tools (mcdk 原生核心与 VS Code 扩展宿主)\n"
            + "   原作者: Zero123 & Dofes\n"
            + "   仓库: https://github.com/GitHub-Zero123/MCDevTool 、 https://github.com/Dofes/mcdev-tools\n"
            + "   许可证: BSD 3-Clause License & MIT License\n\n"
            + "2. NetherLink (nlk & Android Agent Runtime)\n"
            + "   原作者: Zero123\n"
            + "   仓库: https://github.com/GitHub-Zero123/NetherLink\n"
            + "   许可证: BSD 3-Clause License\n\n"
            + "3. NEMC-Dev-Runner (动态转译器「虚拟内存映射」引擎)\n"
            + "   原作者: etrnex-studio\n"
            + "   仓库: https://github.com/etrnex-studio/NEMC-Dev-Runner\n"
            + "   许可证: Apache License 2.0\n\n"
            + "4. 随附第三方开源库:\n"
            + "   - zstd 1.5.7 (BSD 3-Clause, Meta Platforms, Inc.)\n"
            + "   - ZXing Core 3.5.3 (Apache License 2.0, ZXing authors)\n"
            + "   - Asio 1.30.2 (Boost Software License 1.0, Christopher M. Kohlhoff)\n"
            + "   - nlohmann/json 3.12.0 (MIT License, Niels Lohmann)\n";

    private static final String BSD_TEXT =
            "BSD 3-Clause License\n\n"
            + "Copyright (c) 2025-2026, Zero123\n"
            + "Modifications Copyright (c) 2026, Yolkcookie\n\n"
            + "Redistribution and use in source and binary forms, with or without "
            + "modification, are permitted provided that the following conditions are met:\n\n"
            + "1. Redistributions of source code must retain the above copyright notice, "
            + "this list of conditions and the following disclaimer.\n\n"
            + "2. Redistributions in binary form must reproduce the above copyright notice, "
            + "this list of conditions and the following disclaimer in the documentation "
            + "and/or other materials provided with the distribution.\n\n"
            + "3. Neither the name of the copyright holder nor the names of its contributors "
            + "may be used to endorse or promote products derived from this software without "
            + "specific prior written permission.\n\n"
            + "THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS \"AS IS\" "
            + "AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE "
            + "IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE "
            + "DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE "
            + "FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL "
            + "DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR "
            + "SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER "
            + "CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, "
            + "OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE "
            + "OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.";

    private static final String MIT_TEXT =
            "MIT License\n\n"
            + "Copyright (c) 2025 dofes\n"
            + "Copyright (c) 2026 Yolkcookie\n\n"
            + "Permission is hereby granted, free of charge, to any person obtaining a copy "
            + "of this software and associated documentation files (the \"Software\"), to deal "
            + "in the Software without restriction, including without limitation the rights "
            + "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell "
            + "copies of the Software, and to permit persons to whom the Software is "
            + "furnished to do so, subject to the following conditions:\n\n"
            + "The above copyright notice and this permission notice shall be included in all "
            + "copies or substantial portions of the Software.\n\n"
            + "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR "
            + "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, "
            + "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE "
            + "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER "
            + "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, "
            + "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE "
            + "SOFTWARE.";
}
