import * as vscode from 'vscode';
import {
    LogFilterRule,
    McdevConfigStore,
    MCDEV_ROOT_SETTING_KEY,
    cloneDefaultLogFilterRules,
    getGlobalSettings,
    getMcdevSetting,
    updateMcdevSetting,
} from '../config';
import { HIDE_CHANGELOG_ON_UPDATE_SETTING_KEY } from './changelogCore';
import { EMULATOR_HIDE_INFINITE_WORLD_WARNING_SETTING_KEY } from '../netherlink/protocol';
import { PC_DEVPACK_HIDE_NOTIFICATION_SETTING_KEY } from './pcDevpackUpdateChecker';
import { EXTENSION_HIDE_UPDATE_NOTIFICATION_SETTING_KEY } from './updateChecker';
import { AUTO_STOP_RUNTIMES_ON_EXIT_SETTING_KEY } from '../utils/idleRuntimeShutdownGuard';
import { getNonce } from '../utils';

let activeSettingsPanel: vscode.WebviewPanel | undefined;

interface VisualSettingsSnapshot {
    readonly embedByDefault: boolean;
    readonly autoStopRuntimesAfterExit: boolean;
    readonly hideChangelogOnUpdate: boolean;
    readonly hideExtensionUpdateNotification: boolean;
    readonly hidePcUpdateNotification: boolean;
    readonly hideEmulatorInfiniteWorldWarning: boolean;
    readonly logFilterMode: 'exclude' | 'include';
    readonly logFilterIgnoreCase: boolean;
    readonly logFilterRules: readonly LogFilterRule[];
}

function collectVisualSettingsSnapshot(): VisualSettingsSnapshot {
    const global = getGlobalSettings();
    return {
        embedByDefault: getMcdevSetting<boolean>('viewport.embedByDefault', true),
        autoStopRuntimesAfterExit: getMcdevSetting<boolean>(
            AUTO_STOP_RUNTIMES_ON_EXIT_SETTING_KEY,
            false
        ),
        hideChangelogOnUpdate: getMcdevSetting<boolean>(HIDE_CHANGELOG_ON_UPDATE_SETTING_KEY, false),
        hideExtensionUpdateNotification: getMcdevSetting<boolean>(
            EXTENSION_HIDE_UPDATE_NOTIFICATION_SETTING_KEY,
            false
        ),
        hidePcUpdateNotification: getMcdevSetting<boolean>(PC_DEVPACK_HIDE_NOTIFICATION_SETTING_KEY, false),
        hideEmulatorInfiniteWorldWarning: getMcdevSetting<boolean>(
            EMULATOR_HIDE_INFINITE_WORLD_WARNING_SETTING_KEY,
            false
        ),
        logFilterMode: global.logFilter.mode,
        logFilterIgnoreCase: global.logFilter.ignoreCase,
        logFilterRules: global.logFilter.rules,
    };
}

/**
 * 打开精简可视化的「MCDevBench 扩展设置」面板（仅保留左侧面板未覆盖且日常实用的全局偏好与日志过滤规则）。
 */
export function openVisualSettingsPanel(
    context: vscode.ExtensionContext,
    _configStore?: McdevConfigStore
): void {
    const isZh = vscode.env.language.toLowerCase().startsWith('zh');
    const title = isZh ? 'MCDevBench 扩展设置' : 'MCDevBench Settings';

    if (activeSettingsPanel) {
        activeSettingsPanel.reveal(vscode.ViewColumn.One);
        void activeSettingsPanel.webview.postMessage({
            type: 'snapshot',
            data: collectVisualSettingsSnapshot(),
        });
        return;
    }

    const panel = vscode.window.createWebviewPanel(
        'mcdevbench.visualSettings',
        title,
        vscode.ViewColumn.One,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'images')],
        }
    );
    activeSettingsPanel = panel;

    panel.iconPath = {
        light: vscode.Uri.joinPath(context.extensionUri, 'images', 'mcdb-tab-light.svg'),
        dark: vscode.Uri.joinPath(context.extensionUri, 'images', 'mcdb-tab-dark.svg'),
    };

    panel.webview.html = buildVisualSettingsHtml(collectVisualSettingsSnapshot(), panel.webview.cspSource);

    let selfWriteDepth = 0;
    let selfWriteCooldownTimer: NodeJS.Timeout | undefined;
    const runPanelWrite = async (fn: () => Promise<void>) => {
        selfWriteDepth += 1;
        if (selfWriteCooldownTimer) {
            clearTimeout(selfWriteCooldownTimer);
            selfWriteCooldownTimer = undefined;
        }
        try {
            await fn();
        } finally {
            selfWriteDepth = Math.max(0, selfWriteDepth - 1);
            if (selfWriteDepth === 0) {
                selfWriteCooldownTimer = setTimeout(() => {
                    selfWriteCooldownTimer = undefined;
                }, 450);
                selfWriteCooldownTimer.unref?.();
            }
        }
    };

    const cfgWatcher = vscode.workspace.onDidChangeConfiguration(evt => {
        if (
            evt.affectsConfiguration(MCDEV_ROOT_SETTING_KEY) &&
            activeSettingsPanel === panel &&
            selfWriteDepth === 0 &&
            !selfWriteCooldownTimer
        ) {
            void panel.webview.postMessage({
                type: 'snapshot',
                data: collectVisualSettingsSnapshot(),
            });
        }
    });

    panel.webview.onDidReceiveMessage(async msg => {
        if (!msg || typeof msg.action !== 'string') {
            return;
        }
        switch (msg.action) {
            case 'setField': {
                const key = typeof msg.key === 'string' ? msg.key : '';
                const val = msg.value;
                await runPanelWrite(() => applyFieldChange(key, val));
                void panel.webview.postMessage({ type: 'saved' });
                break;
            }
            case 'setRules': {
                if (Array.isArray(msg.rules)) {
                    const sanitized: LogFilterRule[] = msg.rules
                        .filter((r: any) => r && typeof r.pattern === 'string' && r.pattern.length > 0)
                        .map((r: any) => ({
                            type: r.type === 'regex' ? 'regex' : 'keyword',
                            pattern: String(r.pattern),
                        }));
                    await runPanelWrite(() =>
                        updateMcdevSetting('logFilter.rules', sanitized, cloneDefaultLogFilterRules())
                    );
                    void panel.webview.postMessage({ type: 'saved' });
                }
                break;
            }
            case 'resetRules': {
                await runPanelWrite(() => updateMcdevSetting('logFilter.rules', undefined));
                void panel.webview.postMessage({
                    type: 'snapshot',
                    data: collectVisualSettingsSnapshot(),
                });
                void panel.webview.postMessage({ type: 'saved' });
                break;
            }
        }
    });

    panel.onDidDispose(() => {
        if (selfWriteCooldownTimer) {
            clearTimeout(selfWriteCooldownTimer);
            selfWriteCooldownTimer = undefined;
        }
        cfgWatcher.dispose();
        if (activeSettingsPanel === panel) {
            activeSettingsPanel = undefined;
        }
    });
}

async function applyFieldChange(key: string, value: unknown): Promise<void> {
    switch (key) {
        case 'embedByDefault':
            await updateMcdevSetting('viewport.embedByDefault', Boolean(value), true);
            break;
        case 'autoStopRuntimesAfterExit':
            await updateMcdevSetting(AUTO_STOP_RUNTIMES_ON_EXIT_SETTING_KEY, Boolean(value), false);
            break;
        case 'hideChangelogOnUpdate':
            await updateMcdevSetting(HIDE_CHANGELOG_ON_UPDATE_SETTING_KEY, Boolean(value), false);
            break;
        case 'hideExtensionUpdateNotification':
            await updateMcdevSetting(EXTENSION_HIDE_UPDATE_NOTIFICATION_SETTING_KEY, Boolean(value), false);
            break;
        case 'hidePcUpdateNotification':
            await updateMcdevSetting(PC_DEVPACK_HIDE_NOTIFICATION_SETTING_KEY, Boolean(value), false);
            break;
        case 'hideEmulatorInfiniteWorldWarning':
            await updateMcdevSetting(EMULATOR_HIDE_INFINITE_WORLD_WARNING_SETTING_KEY, Boolean(value), false);
            break;
        case 'logFilterMode':
            await updateMcdevSetting('logFilter.mode', value === 'include' ? 'include' : 'exclude', 'exclude');
            break;
        case 'logFilterIgnoreCase':
            await updateMcdevSetting('logFilter.ignoreCase', Boolean(value), false);
            break;
    }
}

function buildVisualSettingsHtml(initial: VisualSettingsSnapshot, cspSource: string): string {
    const nonce = getNonce();
    const initialJson = JSON.stringify(initial).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${cspSource} 'unsafe-inline'; img-src ${cspSource} data:; font-src ${cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>MCDevBench 扩展设置</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0 28px 48px;
    font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.5;
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .container { max-width: 820px; margin: 0 auto; }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 10;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 18px 0 14px;
    background: var(--vscode-editor-background);
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    margin-bottom: 20px;
  }
  .topbar-left { display: flex; align-items: center; gap: 10px; }
  .topbar h1 { margin: 0; font-size: 18px; font-weight: 600; }
  .save-toast {
    font-size: 11.5px;
    padding: 2px 8px;
    border-radius: 4px;
    color: var(--vscode-testing-iconPassed, #73c991);
    background: color-mix(in srgb, var(--vscode-testing-iconPassed, #73c991) 14%, transparent);
    opacity: 0;
    transition: opacity 180ms ease;
  }
  .save-toast.show { opacity: 1; }
  .topbar-actions { display: flex; gap: 8px; }
  button {
    cursor: pointer;
    height: 28px;
    padding: 0 12px;
    border-radius: 4px;
    font-size: 12px;
    font-family: inherit;
    border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border-color: color-mix(in srgb, var(--vscode-foreground, #cccccc) 12%, transparent);
  }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.danger {
    background: transparent;
    color: var(--vscode-errorForeground, #e5534b);
    border-color: color-mix(in srgb, var(--vscode-errorForeground, #e5534b) 45%, transparent);
  }
  button.danger:hover {
    background: color-mix(in srgb, var(--vscode-errorForeground, #e5534b) 16%, transparent);
  }
  .section {
    padding: 18px 20px;
    border-radius: 8px;
    background: var(--vscode-sideBar-background);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    margin-bottom: 16px;
  }
  .section h2 {
    margin: 0 0 12px;
    font-size: 14.5px;
    font-weight: 600;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
  }
  .setting-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 9px 0;
  }
  .setting-row + .setting-row {
    border-top: 1px solid color-mix(in srgb, var(--vscode-panel-border, rgba(128,128,128,0.2)) 50%, transparent);
  }
  .setting-info { flex: 1; min-width: 0; }
  .setting-title { font-weight: 500; font-size: 13px; color: var(--vscode-foreground); }
  .setting-desc { font-size: 11.5px; color: var(--vscode-descriptionForeground); margin-top: 2px; }
  .setting-ctrl { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; }
  input[type="checkbox"] {
    margin: 0;
    width: 16px;
    height: 16px;
    flex: 0 0 16px;
    cursor: pointer;
    -webkit-appearance: none;
    appearance: none;
    background-color: var(--vscode-checkbox-background, var(--vscode-input-background));
    border: 1px solid color-mix(in srgb, var(--vscode-foreground, #cccccc) 12%, transparent);
    border-radius: 4px;
    position: relative;
    transition: border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease;
  }
  input[type="checkbox"]:hover {
    border-color: color-mix(in srgb, var(--vscode-foreground, #cccccc) 24%, transparent);
  }
  input[type="checkbox"]:focus-visible {
    outline: none;
    border-color: var(--vscode-focusBorder, #007fd4);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--vscode-focusBorder, #007fd4) 45%, transparent);
  }
  input[type="checkbox"]:checked {
    background-color: var(--vscode-button-background, #0078d4);
    border-color: var(--vscode-button-background, #0078d4);
  }
  input[type="checkbox"]:checked::before {
    content: "";
    position: absolute;
    left: 4.5px;
    top: 1.5px;
    width: 4px;
    height: 8px;
    border: solid var(--vscode-button-foreground, #ffffff);
    border-width: 0 1.8px 1.8px 0;
    transform: rotate(45deg);
  }
  input[type="text"], select {
    height: 28px;
    padding: 0 9px;
    border-radius: 4px;
    border: 1px solid color-mix(in srgb, var(--vscode-foreground, #cccccc) 12%, transparent);
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    font-family: inherit;
    font-size: 12px;
  }
  input[type="text"]:hover, select:hover {
    border-color: color-mix(in srgb, var(--vscode-foreground, #cccccc) 24%, transparent);
  }
  select {
    -webkit-appearance: none;
    appearance: none;
    padding-right: 26px;
    background-image: url('data:image/svg+xml;charset=UTF-8,<svg width="14" height="14" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="%239ca3af"><path d="M11.5 6.5L8 10 4.5 6.5l.707-.707L8 8.586l2.793-2.793.707.707z"/></svg>');
    background-repeat: no-repeat;
    background-position: right 7px center;
    cursor: pointer;
  }
  input[type="text"]:focus, select:focus {
    outline: none;
    border-color: #3794ff;
    box-shadow: 0 0 0 1px rgba(55, 148, 255, 0.35);
  }
  input.invalid {
    border-color: var(--vscode-errorForeground, #e5534b) !important;
  }
  .rules-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 12px 0 8px;
  }
  .rules-toolbar input { flex: 1; }
  .rules-list {
    max-height: 420px;
    overflow-y: auto;
    border-radius: 6px;
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    background: var(--vscode-editor-background);
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .rule-item {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .rule-item select { width: 112px; flex: 0 0 112px; }
  .rule-item input {
    flex: 1;
    min-width: 0;
    font-family: var(--vscode-editor-font-family, Consolas, monospace);
  }
  .rule-del {
    width: 28px;
    padding: 0;
    flex: 0 0 28px;
  }
</style>
</head>
<body>
  <div class="container">
    <div class="topbar">
      <div class="topbar-left">
        <h1>MCDevBench 扩展设置</h1>
        <span id="saveToast" class="save-toast">已自动保存</span>
      </div>
    </div>

    <div class="section">
      <h2>窗口与后台运行偏好</h2>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">默认将游戏窗口内嵌到标签页</div>
          <div class="setting-desc">运行游戏时自动嵌入到 VS Code 右侧标签页中；关闭则默认以独立窗口打开</div>
        </div>
        <div class="setting-ctrl"><input type="checkbox" id="chk_embedByDefault" /></div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">关闭 VS Code 后 2 分钟内未使用则自动停止转译器与安卓模拟器</div>
          <div class="setting-desc">开启后，当所有 VS Code 窗口关闭且 2 分钟内未重新打开或发起操作时，自动停止运行中的动态转译器与安卓模拟器以释放内存</div>
        </div>
        <div class="setting-ctrl"><input type="checkbox" id="chk_autoStopRuntimesAfterExit" /></div>
      </div>
    </div>

    <div class="section">
      <h2>更新通知与日志</h2>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">更新后不自动打开更新日志</div>
          <div class="setting-desc">开启后每次扩展更新至新版本时不再自动打开更新日志页面（仍可在右上角设置菜单或关于页手动查看）</div>
        </div>
        <div class="setting-ctrl"><input type="checkbox" id="chk_hideChangelogOnUpdate" /></div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">不显示扩展更新通知</div>
          <div class="setting-desc">开启后不再自动检测 MCDevBench 扩展版本更新（默认在每次启动及每隔半小时检查一次 GitHub / Gitee 新版本）</div>
        </div>
        <div class="setting-ctrl"><input type="checkbox" id="chk_hideExtensionUpdateNotification" /></div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">不显示 PC 开发包更新通知</div>
          <div class="setting-desc">开启后不再检测 PC 开发包版本更新（默认在每次启动及每隔半小时检查一次新版本，不下载版本包）</div>
        </div>
        <div class="setting-ctrl"><input type="checkbox" id="chk_hidePcUpdateNotification" /></div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">不显示安卓模拟器无限世界卡顿提示</div>
          <div class="setting-desc">开启后使用安卓模拟器运行无限世界时不再弹出卡顿提示窗口</div>
        </div>
        <div class="setting-ctrl"><input type="checkbox" id="chk_hideEmulatorInfiniteWorldWarning" /></div>
      </div>
    </div>

    <div class="section">
      <h2>日志过滤规则</h2>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">过滤匹配模式</div>
          <div class="setting-desc">黑名单模式隐藏命中规则的刷屏日志；白名单模式仅保留命中规则的日志</div>
        </div>
        <div class="setting-ctrl">
          <select id="sel_logFilterMode">
            <option value="exclude">黑名单模式（隐藏命中项）</option>
            <option value="include">白名单模式（仅显示命中项）</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">匹配规则时忽略大小写</div>
        </div>
        <div class="setting-ctrl"><input type="checkbox" id="chk_logFilterIgnoreCase" /></div>
      </div>

      <div style="margin-top:14px;">
        <div class="setting-title">过滤规则列表 (<span id="ruleCount">0</span> 条)</div>
        <div class="setting-desc">直接输入普通文本或正则表达式即可，无需像 JSON 那样手写双反斜杠转义。</div>
        <div class="rules-toolbar">
          <input type="text" id="ruleSearch" placeholder="搜索过滤规则…" />
          <button id="btnAddRule">+ 新增规则</button>
          <button class="secondary" id="btnResetRules">恢复内置规则</button>
        </div>
        <div class="rules-list" id="rulesList"></div>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let state = ${initialJson};
    let saveToastTimer = null;
    let ruleDebounceTimer = null;

    function flashSaved() {
      const el = document.getElementById('saveToast');
      el.classList.add('show');
      clearTimeout(saveToastTimer);
      saveToastTimer = setTimeout(() => el.classList.remove('show'), 1500);
    }

    function sendField(key, value) {
      state[key] = value;
      vscode.postMessage({ action: 'setField', key, value });
    }

    function scheduleSyncRules() {
      clearTimeout(ruleDebounceTimer);
      ruleDebounceTimer = setTimeout(() => {
        const validRules = state.logFilterRules.filter(r => {
          if (!r.pattern) return false;
          if (r.type === 'regex') {
            try { new RegExp(r.pattern); return true; } catch { return false; }
          }
          return true;
        });
        vscode.postMessage({ action: 'setRules', rules: validRules });
      }, 320);
    }

    function renderRules() {
      const list = document.getElementById('rulesList');
      const kw = (document.getElementById('ruleSearch').value || '').trim().toLowerCase();
      document.getElementById('ruleCount').textContent = String(state.logFilterRules.length);
      list.innerHTML = '';

      state.logFilterRules.forEach((rule, idx) => {
        if (kw && !rule.pattern.toLowerCase().includes(kw)) return;
        const row = document.createElement('div');
        row.className = 'rule-item';

        const sel = document.createElement('select');
        sel.innerHTML = '<option value="keyword">关键字</option><option value="regex">正则表达式</option>';
        sel.value = rule.type === 'regex' ? 'regex' : 'keyword';

        const inp = document.createElement('input');
        inp.type = 'text';
        inp.value = rule.pattern;
        inp.placeholder = sel.value === 'regex' ? '输入正则表达式（无需双反斜杠）' : '输入包含的关键字文本';

        function validateInput() {
          if (sel.value === 'regex' && inp.value) {
            try { new RegExp(inp.value); inp.classList.remove('invalid'); inp.title = ''; }
            catch (err) { inp.classList.add('invalid'); inp.title = err.message; }
          } else {
            inp.classList.remove('invalid');
            inp.title = '';
          }
        }
        validateInput();

        sel.onchange = () => {
          state.logFilterRules[idx] = { type: sel.value, pattern: inp.value };
          validateInput();
          scheduleSyncRules();
        };
        inp.oninput = () => {
          state.logFilterRules[idx] = { type: sel.value, pattern: inp.value };
          validateInput();
          scheduleSyncRules();
        };

        const del = document.createElement('button');
        del.className = 'danger rule-del';
        del.textContent = '×';
        del.title = '删除此规则';
        del.onclick = () => {
          state.logFilterRules.splice(idx, 1);
          renderRules();
          scheduleSyncRules();
        };

        row.appendChild(sel);
        row.appendChild(inp);
        row.appendChild(del);
        list.appendChild(row);
      });
    }

    function bindForm() {
      const embedEl = document.getElementById('chk_embedByDefault');
      embedEl.checked = Boolean(state.embedByDefault);
      embedEl.onchange = () => sendField('embedByDefault', embedEl.checked);

      const autoStopEl = document.getElementById('chk_autoStopRuntimesAfterExit');
      autoStopEl.checked = Boolean(state.autoStopRuntimesAfterExit);
      autoStopEl.onchange = () => sendField('autoStopRuntimesAfterExit', autoStopEl.checked);

      const hideChangelogEl = document.getElementById('chk_hideChangelogOnUpdate');
      hideChangelogEl.checked = Boolean(state.hideChangelogOnUpdate);
      hideChangelogEl.onchange = () => sendField('hideChangelogOnUpdate', hideChangelogEl.checked);

      const hideExtUpdateEl = document.getElementById('chk_hideExtensionUpdateNotification');
      hideExtUpdateEl.checked = Boolean(state.hideExtensionUpdateNotification);
      hideExtUpdateEl.onchange = () => sendField('hideExtensionUpdateNotification', hideExtUpdateEl.checked);

      const hidePcUpdateEl = document.getElementById('chk_hidePcUpdateNotification');
      hidePcUpdateEl.checked = Boolean(state.hidePcUpdateNotification);
      hidePcUpdateEl.onchange = () => sendField('hidePcUpdateNotification', hidePcUpdateEl.checked);

      const hideEmuInfWarnEl = document.getElementById('chk_hideEmulatorInfiniteWorldWarning');
      hideEmuInfWarnEl.checked = Boolean(state.hideEmulatorInfiniteWorldWarning);
      hideEmuInfWarnEl.onchange = () => sendField('hideEmulatorInfiniteWorldWarning', hideEmuInfWarnEl.checked);

      const ignoreEl = document.getElementById('chk_logFilterIgnoreCase');
      ignoreEl.checked = Boolean(state.logFilterIgnoreCase);
      ignoreEl.onchange = () => sendField('logFilterIgnoreCase', ignoreEl.checked);

      const modeEl = document.getElementById('sel_logFilterMode');
      modeEl.value = state.logFilterMode || 'exclude';
      modeEl.onchange = () => sendField('logFilterMode', modeEl.value);

      renderRules();
    }

    document.getElementById('ruleSearch').addEventListener('input', renderRules);
    document.getElementById('btnAddRule').addEventListener('click', () => {
      document.getElementById('ruleSearch').value = '';
      state.logFilterRules.unshift({ type: 'keyword', pattern: '' });
      renderRules();
      const firstInput = document.querySelector('#rulesList .rule-item input');
      if (firstInput) firstInput.focus();
    });
    document.getElementById('btnResetRules').addEventListener('click', () => {
      vscode.postMessage({ action: 'resetRules' });
    });

    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'saved') {
        flashSaved();
      } else if (msg.type === 'snapshot' && msg.data) {
        state = {
          ...msg.data,
          logFilterRules: Array.isArray(msg.data.logFilterRules) ? [...msg.data.logFilterRules] : []
        };
        bindForm();
      }
    });

    state.logFilterRules = Array.isArray(state.logFilterRules) ? [...state.logFilterRules] : [];
    bindForm();
  </script>
</body>
</html>`;
}
