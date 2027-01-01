import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    MCDEV_ROOT_SETTING_KEY,
    getCurrentExtensionVersion,
    getMcdevSetting,
    updateMcdevSetting,
} from '../config';
import {
    ChangelogReleaseEntry,
    HIDE_CHANGELOG_ON_UPDATE_SETTING_KEY,
    LAST_SEEN_CHANGELOG_VERSION_KEY,
    LAST_UPGRADED_CHANGELOG_RANGE_KEY,
    UpgradedChangelogRangeRecord,
    evaluateAutoOpenChangelogOnActivate,
    parseChangelogMarkdown,
    selectVisibleChangelogEntries,
} from './changelogCore';
import { MCDEVBENCH_GITEE_RELEASES_URL, MCDEVBENCH_RELEASES_URL } from './updateChecker';
import { getNonce } from '../utils';

let activeChangelogPanel: vscode.WebviewPanel | undefined;
let dismissedUpgradeBannerVersionInSession: string | undefined;

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function readChangelogEntries(extensionPath: string): ChangelogReleaseEntry[] {
    try {
        const filePath = path.join(extensionPath, 'CHANGELOG.md');
        const raw = fs.readFileSync(filePath, 'utf8');
        return parseChangelogMarkdown(raw);
    } catch {
        return [];
    }
}

/**
 * 扩展激活时检查是否刚刚完成新版本升级：
 * - 更新持久化的 `lastSeenChangelogVersion`；
 * - 若确系新版本升级完成且用户未关闭“自动打开更新日志”，自动在 VS Code 打开更新日志页面。
 */
export async function checkAndAutoOpenChangelogOnActivate(options: {
    readonly context: vscode.ExtensionContext;
    readonly globalReconcile: { readonly changed: boolean; readonly previousVersion?: string; readonly action: string };
    readonly previousBrandNotifiedVersion?: string;
}): Promise<void> {
    const { context, globalReconcile, previousBrandNotifiedVersion } = options;
    const currentVersion = getCurrentExtensionVersion();
    const lastSeenVersion = context.globalState.get<string>(LAST_SEEN_CHANGELOG_VERSION_KEY, '');
    const autoOpenDisabled = getMcdevSetting<boolean>(HIDE_CHANGELOG_ON_UPDATE_SETTING_KEY, false) === true;

    const decision = evaluateAutoOpenChangelogOnActivate({
        currentVersion,
        autoOpenDisabled,
        lastSeenVersion,
        reconciledPreviousVersion: globalReconcile.previousVersion,
        reconcileAction: globalReconcile.action,
        previousBrandNotifiedVersion,
    });

    if (decision.previousVersion && decision.previousVersion !== currentVersion) {
        const rangeRecord: UpgradedChangelogRangeRecord = {
            forVersion: currentVersion,
            fromVersion: decision.previousVersion,
        };
        await context.globalState.update(LAST_UPGRADED_CHANGELOG_RANGE_KEY, rangeRecord);
    }

    if (lastSeenVersion !== currentVersion) {
        await context.globalState.update(LAST_SEEN_CHANGELOG_VERSION_KEY, currentVersion);
    }

    if (decision.shouldOpen) {
        const entries = readChangelogEntries(context.extensionPath);
        if (selectVisibleChangelogEntries(entries, currentVersion, decision.previousVersion).length > 0) {
            openChangelogPanel(context, {
                updatedFromVersion: decision.previousVersion,
                openedByAutoUpgrade: true,
            });
        }
    }
}

function resolveEffectiveUpdatedFromVersion(
    context: vscode.ExtensionContext,
    currentVersion: string,
    explicitUpdatedFrom?: string
): string | undefined {
    if (explicitUpdatedFrom && explicitUpdatedFrom.trim()) {
        return explicitUpdatedFrom.trim();
    }
    const saved = context.globalState.get<UpgradedChangelogRangeRecord | undefined>(LAST_UPGRADED_CHANGELOG_RANGE_KEY);
    if (
        saved &&
        typeof saved.forVersion === 'string' &&
        typeof saved.fromVersion === 'string' &&
        saved.forVersion.trim() === currentVersion &&
        saved.fromVersion.trim() !== currentVersion
    ) {
        return saved.fromVersion.trim();
    }
    return undefined;
}

/**
 * 打开简洁清晰的「MCDevBench 更新日志」页面。
 */
export function openChangelogPanel(
    context: vscode.ExtensionContext,
    options?: {
        readonly updatedFromVersion?: string;
        readonly openedByAutoUpgrade?: boolean;
    }
): void {
    const isZh = vscode.env.language.toLowerCase().startsWith('zh');
    const title = isZh ? 'MCDevBench 更新日志' : 'MCDevBench Changelog';
    const currentVersion = getCurrentExtensionVersion();
    const effectiveUpdatedFrom = resolveEffectiveUpdatedFromVersion(
        context,
        currentVersion,
        options?.updatedFromVersion
    );

    const collectState = () => ({
        hideChangelogOnUpdate: getMcdevSetting<boolean>(HIDE_CHANGELOG_ON_UPDATE_SETTING_KEY, false) === true,
        showUpgradeBanner:
            Boolean(options?.openedByAutoUpgrade) && dismissedUpgradeBannerVersionInSession !== currentVersion,
        updatedFromVersion: effectiveUpdatedFrom,
    });

    if (activeChangelogPanel) {
        activeChangelogPanel.reveal(vscode.ViewColumn.One);
        void activeChangelogPanel.webview.postMessage({
            type: 'snapshot',
            data: collectState(),
        });
        return;
    }

    const panel = vscode.window.createWebviewPanel(
        'mcdevbench.changelogPanel',
        title,
        vscode.ViewColumn.One,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'images')],
        }
    );
    activeChangelogPanel = panel;

    panel.iconPath = {
        light: vscode.Uri.joinPath(context.extensionUri, 'images', 'mcdb-tab-light.svg'),
        dark: vscode.Uri.joinPath(context.extensionUri, 'images', 'mcdb-tab-dark.svg'),
    };
    const iconUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'images', 'icon.png'));
    const entries = readChangelogEntries(context.extensionPath);

    panel.webview.html = buildChangelogHtml({
        cspSource: panel.webview.cspSource,
        iconUri: iconUri.toString(),
        currentVersion,
        entries,
        initialState: collectState(),
    });

    let selfWriting = false;
    let selfWriteCooldown: NodeJS.Timeout | undefined;
    const cfgSub = vscode.workspace.onDidChangeConfiguration(evt => {
        if (evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY) && !selfWriting && !selfWriteCooldown) {
            void panel.webview.postMessage({
                type: 'snapshot',
                data: collectState(),
            });
        }
    });

    panel.webview.onDidReceiveMessage(async msg => {
        if (!msg || typeof msg.action !== 'string') {
            return;
        }
        switch (msg.action) {
            case 'setHideChangelogOnUpdate': {
                const hide = Boolean(msg.value);
                selfWriting = true;
                if (selfWriteCooldown) {
                    clearTimeout(selfWriteCooldown);
                    selfWriteCooldown = undefined;
                }
                try {
                    await updateMcdevSetting(HIDE_CHANGELOG_ON_UPDATE_SETTING_KEY, hide, false);
                } finally {
                    selfWriting = false;
                    selfWriteCooldown = setTimeout(() => {
                        selfWriteCooldown = undefined;
                    }, 400);
                    selfWriteCooldown.unref?.();
                }
                void panel.webview.postMessage({ type: 'saved' });
                break;
            }
            case 'dismissUpgradeBanner': {
                dismissedUpgradeBannerVersionInSession = currentVersion;
                break;
            }
            case 'openReleases': {
                void vscode.env.openExternal(vscode.Uri.parse(MCDEVBENCH_RELEASES_URL));
                break;
            }
            case 'openGiteeReleases': {
                void vscode.env.openExternal(vscode.Uri.parse(MCDEVBENCH_GITEE_RELEASES_URL));
                break;
            }
        }
    });

    panel.onDidDispose(() => {
        if (selfWriteCooldown) {
            clearTimeout(selfWriteCooldown);
            selfWriteCooldown = undefined;
        }
        cfgSub.dispose();
        if (activeChangelogPanel === panel) {
            activeChangelogPanel = undefined;
        }
    });
}

function renderEntriesHtml(visibleEntries: readonly ChangelogReleaseEntry[], currentVersion: string): string {
    if (visibleEntries.length === 0) {
        return `<div class="release-card"><div class="empty-tip">当前为 v${escapeHtml(currentVersion)} 版本，暂无对应更新日志记录。</div></div>`;
    }

    return visibleEntries
        .map(entry => {
            const sectionsHtml = entry.sections
                .map(sec => {
                    const itemsHtml = sec.items
                        .map(item => {
                            if (item.label) {
                                return `<li><span class="item-label">${escapeHtml(item.label)}：</span><span>${escapeHtml(item.text)}</span></li>`;
                            }
                            return `<li><span>${escapeHtml(item.text)}</span></li>`;
                        })
                        .join('');
                    return `
          <div class="release-section">
            <h3>${escapeHtml(sec.heading)}</h3>
            <ul>${itemsHtml}</ul>
          </div>`;
                })
                .join('');

            return `
      <div class="release-card">
        <div class="release-head">
          <div class="release-ver-group">
            <span class="release-ver">v${escapeHtml(entry.version)}</span>
          </div>
          ${entry.date ? `<span class="release-date">${escapeHtml(entry.date)}</span>` : ''}
        </div>
        ${sectionsHtml}
      </div>`;
        })
        .join('\n');
}

function buildChangelogHtml(params: {
    readonly iconUri: string;
    readonly currentVersion: string;
    readonly entries: readonly ChangelogReleaseEntry[];
    readonly initialState: {
        readonly hideChangelogOnUpdate: boolean;
        readonly showUpgradeBanner: boolean;
        readonly updatedFromVersion?: string;
    };
    readonly cspSource: string;
}): string {
    const { cspSource, iconUri, currentVersion, entries, initialState } = params;
    const nonce = getNonce();
    const initialJson = JSON.stringify(initialState).replace(/</g, '\\u003c');
    const visibleEntries = selectVisibleChangelogEntries(entries, currentVersion, initialState.updatedFromVersion);
    const entriesHtml = renderEntriesHtml(visibleEntries, currentVersion);
    const subtitleText =
        visibleEntries.length > 1
            ? '简洁呈现自上次安装版本以来的全部未读更新与体验改进'
            : '简洁呈现当前版本的核心功能更新与体验改进';
    const upgradeText = initialState.updatedFromVersion
        ? visibleEntries.length > 1
            ? `MCDevBench 已从 v${escapeHtml(initialState.updatedFromVersion)} 跨版本更新至 v${escapeHtml(currentVersion)}，以下汇总了本次跨越的 ${visibleEntries.length} 个版本的全部更新内容。`
            : `MCDevBench 已从 v${escapeHtml(initialState.updatedFromVersion)} 更新至 v${escapeHtml(currentVersion)}，以下是本版本的主要更新内容。`
        : `MCDevBench 已更新至 v${escapeHtml(currentVersion)}，以下是本版本的主要更新内容。`;

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${cspSource} 'unsafe-inline'; img-src ${cspSource} data:; font-src ${cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>MCDevBench 更新日志</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 26px 32px 48px;
    font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.65;
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .container { max-width: 780px; margin: 0 auto; }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 16px;
    padding-bottom: 18px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.24));
    margin-bottom: 18px;
  }
  .header-left {
    display: flex;
    align-items: center;
    gap: 14px;
    min-width: 0;
  }
  .header-left img {
    width: 46px;
    height: 46px;
    flex-shrink: 0;
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .title-row h1 {
    margin: 0;
    font-size: 18.5px;
    font-weight: 600;
  }
  .save-toast {
    font-size: 11.5px;
    padding: 1px 7px;
    border-radius: 4px;
    color: var(--vscode-testing-iconPassed, #73c991);
    background: color-mix(in srgb, var(--vscode-testing-iconPassed, #73c991) 14%, transparent);
    opacity: 0;
    transition: opacity 180ms ease;
  }
  .save-toast.show { opacity: 1; }
  .subtitle {
    margin: 3px 0 0;
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
  }
  .header-right {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .auto-open-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
    cursor: pointer;
    user-select: none;
  }
  .auto-open-toggle:hover { color: var(--vscode-foreground); }
  input[type="checkbox"] {
    margin: 0;
    width: 15px;
    height: 15px;
    flex: 0 0 15px;
    cursor: pointer;
    -webkit-appearance: none;
    appearance: none;
    background-color: var(--vscode-checkbox-background, var(--vscode-input-background));
    border: 1px solid color-mix(in srgb, var(--vscode-foreground, #cccccc) 16%, transparent);
    border-radius: 3.5px;
    position: relative;
  }
  input[type="checkbox"]:checked {
    background-color: var(--vscode-button-background, #0078d4);
    border-color: var(--vscode-button-background, #0078d4);
  }
  input[type="checkbox"]:checked::before {
    content: "";
    position: absolute;
    left: 4px;
    top: 1px;
    width: 4px;
    height: 8px;
    border: solid var(--vscode-button-foreground, #ffffff);
    border-width: 0 1.8px 1.8px 0;
    transform: rotate(45deg);
  }
  button.secondary {
    cursor: pointer;
    height: 27px;
    padding: 0 11px;
    border-radius: 4px;
    font-size: 12px;
    font-family: inherit;
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
  }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .upgrade-banner {
    display: none;
    align-items: center;
    gap: 10px;
    margin-bottom: 16px;
    padding: 9px 14px;
    border-radius: 6px;
    font-size: 12.5px;
    color: var(--vscode-foreground);
    background: color-mix(in srgb, var(--vscode-testing-iconPassed, #73c991) 12%, var(--vscode-sideBar-background));
    border: 1px solid color-mix(in srgb, var(--vscode-testing-iconPassed, #73c991) 36%, transparent);
  }
  .upgrade-banner.visible { display: flex; }
  .upgrade-banner-text { flex: 1 1 auto; min-width: 0; }
  .upgrade-banner-close {
    flex: 0 0 auto;
    cursor: pointer;
    border: none;
    background: transparent;
    color: var(--vscode-descriptionForeground);
    font-size: 15px;
    line-height: 1;
    padding: 2px 6px;
    border-radius: 4px;
  }
  .upgrade-banner-close:hover {
    color: var(--vscode-foreground);
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.18));
  }
  .release-card {
    padding: 18px 20px;
    border-radius: 8px;
    background: var(--vscode-sideBar-background);
    border: 1px solid #2B2B2B;
    margin-bottom: 16px;
  }
  .release-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
  }
  .release-ver-group {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .release-ver {
    font-size: 15.5px;
    font-weight: 600;
  }
  .release-date {
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
  }
  .release-section { margin-top: 13px; }
  .release-section h3 {
    margin: 0 0 6px;
    font-size: 13px;
    font-weight: 600;
    color: var(--vscode-foreground);
  }
  .release-section ul {
    margin: 0;
    padding-left: 18px;
  }
  .release-section li {
    margin: 5px 0;
    font-size: 12.5px;
    color: var(--vscode-foreground);
  }
  .item-label {
    font-weight: 600;
  }
  .empty-tip {
    color: var(--vscode-descriptionForeground);
    font-size: 12.5px;
  }
</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="header-left">
        <img src="${iconUri}" alt="MCDevBench" />
        <div>
          <div class="title-row">
            <h1>MCDevBench 更新日志</h1>
            <span id="saveToast" class="save-toast">已保存</span>
          </div>
          <p class="subtitle">${subtitleText}</p>
        </div>
      </div>
      <div class="header-right">
        <label class="auto-open-toggle" title="可在 MCDevBench 扩展设置中随时更改">
          <input type="checkbox" id="chkAutoOpen" />
          <span>新版本更新后自动打开</span>
        </label>
        <button type="button" class="secondary" id="btnReleases">GitHub Releases</button>
        <button type="button" class="secondary" id="btnGiteeReleases">Gitee Releases</button>
      </div>
    </div>

    <div id="upgradeBanner" class="upgrade-banner is-dismissible">
      <span class="upgrade-banner-text">${upgradeText}</span>
      <button type="button" id="btnCloseBanner" class="upgrade-banner-close nl-feedback-close" title="关闭提示" aria-label="关闭提示">×</button>
    </div>

    ${entriesHtml}
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let state = ${initialJson};
    let toastTimer = null;

    const chkAutoOpen = document.getElementById('chkAutoOpen');
    const upgradeBanner = document.getElementById('upgradeBanner');

    function syncUi() {
      chkAutoOpen.checked = !state.hideChangelogOnUpdate;
      if (state.showUpgradeBanner) {
        upgradeBanner.classList.add('visible');
      } else {
        upgradeBanner.classList.remove('visible');
      }
    }

    chkAutoOpen.addEventListener('change', () => {
      const hide = !chkAutoOpen.checked;
      state.hideChangelogOnUpdate = hide;
      vscode.postMessage({ action: 'setHideChangelogOnUpdate', value: hide });
    });

    document.getElementById('btnCloseBanner').addEventListener('click', () => {
      state.showUpgradeBanner = false;
      upgradeBanner.classList.remove('visible');
      vscode.postMessage({ action: 'dismissUpgradeBanner' });
    });

    document.getElementById('btnReleases').addEventListener('click', () => {
      vscode.postMessage({ action: 'openReleases' });
    });
    document.getElementById('btnGiteeReleases').addEventListener('click', () => {
      vscode.postMessage({ action: 'openGiteeReleases' });
    });

    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'saved') {
        const toast = document.getElementById('saveToast');
        toast.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toast.classList.remove('show'), 1400);
      } else if (msg.type === 'snapshot' && msg.data) {
        state = { ...state, ...msg.data };
        syncUi();
      }
    });

    syncUi();
  </script>
</body>
</html>`;
}
