import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    McdevConfigStore,
    buildUpdatedProjectMcdevJsonText,
    compareSemver,
    getCurrentExtensionVersion,
    resetGlobalMcdevSettingsToDefault,
} from '../config';
import { BUNDLED_NETHERLINK_APK_NAME, NetherLinkManager, hasPairedNlkDevices } from '../netherlink';
import { getNonce } from '../utils';
import { openChangelogPanel } from './changelogPanel';
import { downloadAndInstallExtensionUpdate } from './extensionUpdateManager';
import { openVisualSettingsPanel } from './settingsPanel';
import {
    MCDEVBENCH_GITEE_RELEASES_URL,
    MCDEVBENCH_GITEE_URL,
    MCDEVBENCH_GITHUB_URL,
    MCDEVBENCH_RELEASES_URL,
    SKIPPED_EXTENSION_UPDATE_VERSION_KEY,
    UpdateCheckResult,
    checkLatestRelease,
    getUpdateSourceDisplayName,
} from './updateChecker';

export const BRAND_MIGRATION_NOTIFIED_KEY = 'mcdevbench.brandMigrationNotifiedVersion';
const REBRAND_MILESTONE_VERSION = '0.3.0';

let activeAboutPanel: vscode.WebviewPanel | undefined;

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * 启动时检测旧版（如 v0.2.x MC Dev Tools / NetherLink MCDK 或冲突的上游扩展）并提示用户升级至新版 MCDevBench。
 */
export async function checkAndNotifyLegacyUpgradeOnActivate(options: {
    readonly context: vscode.ExtensionContext;
    readonly globalReconcile: { readonly changed: boolean; readonly previousVersion?: string; readonly action: string };
    readonly netherLinkManager?: NetherLinkManager;
    readonly configStore?: McdevConfigStore;
}): Promise<void> {
    const { context, globalReconcile, netherLinkManager, configStore } = options;
    const isZh = vscode.env.language.toLowerCase().startsWith('zh');
    const currentVersion = getCurrentExtensionVersion();

    // 1. 检测是否同时启用了旧版冲突扩展（如旧扩展 ID Yolkcookie.mcdev-tools 或 Dofes.mcdev-tools）
    const selfId = context.extension.id.toLowerCase();
    const conflictingLegacyExts = vscode.extensions.all.filter(ext => {
        const id = ext.id.toLowerCase();
        return id !== selfId && (id === 'dofes.mcdev-tools' || id === 'yolkcookie.mcdev-tools' || id.endsWith('.mcdev-tools'));
    });
    if (conflictingLegacyExts.length > 0) {
        const legacyIdList = conflictingLegacyExts.map(e => e.id).join(', ');
        const uninstallBtn = isZh ? '一键卸载旧版并重载' : 'Uninstall Legacy & Reload';
        const openExtBtn = isZh ? '管理冲突扩展' : 'Manage Extensions';
        void vscode.window
            .showWarningMessage(
                isZh
                    ? `[MCDevBench] 检测到同时安装了旧版扩展 (${legacyIdList})。由于新版已启用独立扩展 ID "Yolkcookie.mcdevbench"，请卸载旧版以避免命令与调试端口冲突。`
                    : `[MCDevBench] Legacy extension (${legacyIdList}) is still installed alongside "Yolkcookie.mcdevbench". Please uninstall the legacy extension to avoid conflicts.`,
                uninstallBtn,
                openExtBtn
            )
            .then(async picked => {
                if (picked === uninstallBtn) {
                    try {
                        for (const ext of conflictingLegacyExts) {
                            await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', ext.id);
                        }
                        await vscode.commands.executeCommand('workbench.action.reloadWindow');
                    } catch (err) {
                        void vscode.window.showErrorMessage(
                            isZh
                                ? `自动卸载旧版扩展失败: ${err instanceof Error ? err.message : String(err)}`
                                : `Failed to uninstall legacy extension: ${err instanceof Error ? err.message : String(err)}`
                        );
                        void vscode.commands.executeCommand('workbench.extensions.search', conflictingLegacyExts[0].id);
                    }
                } else if (picked === openExtBtn) {
                    void vscode.commands.executeCommand('workbench.extensions.search', conflictingLegacyExts[0].id);
                }
            });
    }

    // 2. 检测从旧版 (< 0.3.0) 升级或本机曾配对过旧版手机连接器的存量用户
    const notifiedVer = context.globalState.get<string>(BRAND_MIGRATION_NOTIFIED_KEY, '');
    if (notifiedVer && compareSemver(notifiedVer, REBRAND_MILESTONE_VERSION) !== -1) {
        return;
    }

    const prevVer = globalReconcile.previousVersion;
    const upgradedFromPre030 =
        Boolean(prevVer && compareSemver(prevVer, REBRAND_MILESTONE_VERSION) === -1) ||
        globalReconcile.action === 'cleaned_legacy' ||
        globalReconcile.action === 'archived';
    const hasExistingPairedDevices = hasPairedNlkDevices();

    await context.globalState.update(BRAND_MIGRATION_NOTIFIED_KEY, currentVersion);

    if (!upgradedFromPre030 && !hasExistingPairedDevices) {
        return;
    }

    const updateApkBtn = isZh ? '更新/导出手机连接器' : 'Update Mobile Connector';
    const aboutBtn = isZh ? '关于 MCDevBench' : 'About MCDevBench';
    const picked = await vscode.window.showInformationMessage(
        isZh
            ? `已升级至 MCDevBench v${currentVersion}！若手机或模拟器仍装有旧版连接器，请更新至新版连接器 (${BUNDLED_NETHERLINK_APK_NAME})。`
            : `Upgraded to MCDevBench v${currentVersion}! If your phone still has the older connector installed, please update to ${BUNDLED_NETHERLINK_APK_NAME}.`,
        updateApkBtn,
        aboutBtn
    );
    if (picked === updateApkBtn) {
        try {
            await netherLinkManager?.updateOrExportConnectorForDevice();
        } catch (err) {
            vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        }
    } else if (picked === aboutBtn) {
        openAboutAndLicensesPanel(context, 'about', configStore, netherLinkManager);
    }
}

/**
 * 交互式并发检查 GitHub 与 Gitee 最新版本并向用户反馈结果。
 */
export async function runInteractiveCheckForUpdates(): Promise<UpdateCheckResult> {
    const isZh = vscode.env.language.toLowerCase().startsWith('zh');
    const result = await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: isZh
                ? 'MCDevBench: 正在检查更新（GitHub / Gitee）…'
                : 'MCDevBench: Checking for updates (GitHub / Gitee)…',
            cancellable: false,
        },
        () => checkLatestRelease()
    );

    if (result.status === 'update_available' && result.latestVersion) {
        const sourceLabel = getUpdateSourceDisplayName(result.source);
        const autoInstallBtn = isZh ? '拉取并自动安装' : 'Download & Install';
        const downloadBtn = isZh ? `前往 ${sourceLabel} 下载` : `Open ${sourceLabel} Release`;
        const picked = await vscode.window.showInformationMessage(
            isZh
                ? `发现新版本 MCDevBench v${result.latestVersion}（当前版本 v${result.currentVersion}，来源：${sourceLabel}）！`
                : `New version MCDevBench v${result.latestVersion} is available (current: v${result.currentVersion}, source: ${sourceLabel})!`,
            autoInstallBtn,
            downloadBtn
        );
        if (picked === autoInstallBtn) {
            await downloadAndInstallExtensionUpdate(result);
        } else if (picked === downloadBtn) {
            void vscode.env.openExternal(vscode.Uri.parse(result.htmlUrl));
        }
    } else if (result.status === 'up_to_date') {
        void vscode.window.showInformationMessage(
            isZh
                ? `当前已是最新版本（MCDevBench v${result.currentVersion}）。`
                : `You are on the latest version (MCDevBench v${result.currentVersion}).`
        );
    } else if (result.status === 'no_release_published') {
        const githubBtn = isZh ? '查看 GitHub 仓库' : 'Open GitHub';
        const giteeBtn = isZh ? '查看 Gitee 仓库' : 'Open Gitee';
        const picked = await vscode.window.showInformationMessage(
            isZh
                ? `当前运行版本为 MCDevBench v${result.currentVersion}（GitHub / Gitee 仓库暂无更高正式版 Release）。`
                : `Running MCDevBench v${result.currentVersion} (no newer release published on GitHub / Gitee yet).`,
            githubBtn,
            giteeBtn
        );
        if (picked === githubBtn) {
            void vscode.env.openExternal(vscode.Uri.parse(MCDEVBENCH_GITHUB_URL));
        } else if (picked === giteeBtn) {
            void vscode.env.openExternal(vscode.Uri.parse(MCDEVBENCH_GITEE_URL));
        }
    } else {
        const openGithubBtn = isZh ? '打开 GitHub Releases' : 'Open GitHub Releases';
        const openGiteeBtn = isZh ? '打开 Gitee Releases' : 'Open Gitee Releases';
        const picked = await vscode.window.showWarningMessage(
            isZh
                ? `检查更新失败：${result.errorMessage || '网络请求异常'}`
                : `Update check failed: ${result.errorMessage || 'Network error'}`,
            openGithubBtn,
            openGiteeBtn
        );
        if (picked === openGithubBtn) {
            void vscode.env.openExternal(vscode.Uri.parse(MCDEVBENCH_RELEASES_URL));
        } else if (picked === openGiteeBtn) {
            void vscode.env.openExternal(vscode.Uri.parse(MCDEVBENCH_GITEE_RELEASES_URL));
        }
    }

    return result;
}

/**
 * 交互式恢复默认设置（带模态二次确认，支持仅重置全局设置或同时重置当前工作区 .mcdev.json）。
 */
export async function runInteractiveResetDefaultSettings(
    configStore?: McdevConfigStore,
    context?: vscode.ExtensionContext
): Promise<void> {
    const isZh = vscode.env.language.toLowerCase().startsWith('zh');
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    const hasProjectConfig = Boolean(
        workspaceFolder && fs.existsSync(path.join(workspaceFolder.uri.fsPath, '.mcdev.json'))
    );

    const resetGlobalLabel = isZh ? '恢复全局默认设置' : 'Reset Global Settings';
    const resetBothLabel = isZh ? '同时重置全局与当前项目配置' : 'Reset Global & Workspace Config';

    const buttons = hasProjectConfig ? [resetGlobalLabel, resetBothLabel] : [resetGlobalLabel];
    const picked = await vscode.window.showWarningMessage(
        isZh ? '确定要将 MCDevBench 恢复为默认设置吗？' : 'Reset MCDevBench settings to default?',
        {
            modal: true,
            detail: isZh
                ? '恢复全局默认设置将清空自定义快捷键、自定义日志过滤规则与自定义路径并回到出厂默认状态。若选择同时重置当前项目配置，工作区内本扩展的项目配置项将一并清空恢复默认（保留其他衍生分支的独立指纹块）。'
                : 'Resetting global settings restores default keybindings, log filter rules, and tool paths. Resetting workspace config clears project settings for this edition while preserving any foreign edition fingerprint blocks.',
        },
        ...buttons
    );

    if (!picked) {
        return;
    }

    await resetGlobalMcdevSettingsToDefault();
    if (context) {
        await context.globalState.update(SKIPPED_EXTENSION_UPDATE_VERSION_KEY, undefined);
    }

    if (picked === resetBothLabel && workspaceFolder) {
        const cfgPath = path.join(workspaceFolder.uri.fsPath, '.mcdev.json');
        const legacyBackupPath = path.join(workspaceFolder.uri.fsPath, '.mcdev_old.json');
        try {
            await fs.promises.rm(legacyBackupPath, { force: true }).catch(() => undefined);
            if (configStore) {
                await configStore.write(workspaceFolder.uri.fsPath, '{}');
            } else if (fs.existsSync(cfgPath)) {
                const raw = await fs.promises.readFile(cfgPath, 'utf8');
                const updated = buildUpdatedProjectMcdevJsonText(raw, {});
                if (updated.shouldDeleteFile) {
                    await fs.promises.rm(cfgPath, { force: true });
                } else {
                    await fs.promises.writeFile(cfgPath, updated.text, 'utf8');
                }
            }
        } catch (err) {
            vscode.window.showErrorMessage(
                isZh
                    ? `重置项目 .mcdev.json 失败: ${err instanceof Error ? err.message : String(err)}`
                    : `Failed to reset .mcdev.json: ${err instanceof Error ? err.message : String(err)}`
            );
            return;
        }
    }

    vscode.window.showInformationMessage(
        isZh
            ? picked === resetBothLabel
                ? '已恢复全局默认设置并重置当前项目配置。'
                : '已将 MCDevBench 全局设置恢复为默认状态。'
            : 'MCDevBench settings have been restored to defaults.'
    );
}

/**
 * 点击侧边栏标题栏右上角齿轮按钮时弹出的快捷功能菜单。
 */
export async function openGearMenuQuickPick(
    context: vscode.ExtensionContext,
    configStore?: McdevConfigStore,
    netherLinkManager?: NetherLinkManager
): Promise<void> {
    const isZh = vscode.env.language.toLowerCase().startsWith('zh');
    const ver = getCurrentExtensionVersion();

    interface GearMenuItem extends vscode.QuickPickItem {
        readonly actionId: string;
    }

    const items: GearMenuItem[] = [
        {
            actionId: 'settings',
            label: isZh ? '$(settings-gear) 扩展详细设置' : '$(settings-gear) Extension Settings',
            detail: isZh
                ? '打开可视化设置界面，配置窗口内嵌偏好与日志过滤规则'
                : 'Open visual settings UI for viewport embedding and log filter rules',
        },
        {
            actionId: 'update',
            label: isZh ? '$(cloud-download) 检查更新' : '$(cloud-download) Check for Updates',
            description: `v${ver}`,
            detail: isZh
                ? '同时检查 GitHub 与 Gitee Releases 最新插件与手机端连接器版本'
                : 'Check GitHub & Gitee Releases for newer builds',
        },
        {
            actionId: 'changelog',
            label: isZh ? '$(book) 更新日志' : '$(book) Changelog',
            description: `v${ver}`,
            detail: isZh
                ? '查看 MCDevBench 各版本功能更新与改进说明'
                : 'View release notes and version history',
        },
        {
            actionId: 'reset',
            label: isZh ? '$(discard) 恢复默认设置' : '$(discard) Restore Default Settings',
            detail: isZh
                ? '将全局设置（或当前工作区配置）一键重置回出厂默认状态'
                : 'Reset global settings back to defaults',
        },
        {
            actionId: 'about',
            label: isZh ? '$(info) 关于与开源许可' : '$(info) About & Open Source Licenses',
            description: `v${ver} · MIT & BSD-3-Clause`,
            detail: isZh
                ? '查看版本信息、GitHub / Gitee 仓库及纯文字许可证声明'
                : 'View version info, GitHub / Gitee repositories, and open-source licenses',
        },
    ];

    const selected = await vscode.window.showQuickPick(items, {
        title: `MCDevBench v${ver}`,
        placeHolder: isZh ? '选择设置或关于操作' : 'Choose an action',
        matchOnDescription: true,
        matchOnDetail: true,
    });

    if (!selected) {
        return;
    }

    switch (selected.actionId) {
        case 'settings':
            openVisualSettingsPanel(context, configStore);
            break;
        case 'update':
            await runInteractiveCheckForUpdates();
            break;
        case 'changelog':
            openChangelogPanel(context);
            break;
        case 'reset':
            await runInteractiveResetDefaultSettings(configStore, context);
            break;
        case 'about':
            openAboutAndLicensesPanel(context, 'about', configStore, netherLinkManager);
            break;
    }
}

/**
 * 打开极简一体的「关于 MCDevBench 与开源许可」单页纯文字面板（无标签页、无 Markdown 原始符号）。
 */
export function openAboutAndLicensesPanel(
    context: vscode.ExtensionContext,
    initialSection: 'about' | 'licenses' = 'about',
    _configStore?: McdevConfigStore,
    _netherLinkManager?: NetherLinkManager
): void {
    const isZh = vscode.env.language.toLowerCase().startsWith('zh');
    const title = isZh ? '关于 MCDevBench' : 'About MCDevBench';

    if (activeAboutPanel) {
        activeAboutPanel.reveal(vscode.ViewColumn.One);
        if (initialSection === 'licenses') {
            void activeAboutPanel.webview.postMessage({ type: 'scrollToLicenses' });
        }
        return;
    }

    const panel = vscode.window.createWebviewPanel(
        'mcdevbench.aboutPanel',
        title,
        vscode.ViewColumn.One,
        {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'images')],
        }
    );
    activeAboutPanel = panel;

    const iconUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'images', 'icon.png'));
    panel.iconPath = {
        light: vscode.Uri.joinPath(context.extensionUri, 'images', 'mcdb-tab-light.svg'),
        dark: vscode.Uri.joinPath(context.extensionUri, 'images', 'mcdb-tab-dark.svg'),
    };

    const rawLicense =
        readExtensionTextFile(context.extensionPath, 'LICENSE.txt') ||
        readExtensionTextFile(context.extensionPath, 'LICENSE');
    const licenseText = rawLicense
        .replace(/\r\n/g, '\n')
        .replace(/^[=-]{10,}\s*$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    const version = getCurrentExtensionVersion();

    panel.webview.html = buildSimpleAboutAndLicenseHtml({
        cspSource: panel.webview.cspSource,
        iconUri: iconUri.toString(),
        version,
        licenseText,
        scrollToLicenses: initialSection === 'licenses',
    });

    panel.webview.onDidReceiveMessage(async msg => {
        if (!msg || typeof msg.action !== 'string') {
            return;
        }
        switch (msg.action) {
            case 'checkUpdate': {
                void panel.webview.postMessage({ type: 'updateChecking' });
                const res = await checkLatestRelease();
                void panel.webview.postMessage({ type: 'updateResult', result: res });
                break;
            }
            case 'autoInstallUpdate': {
                if (msg.result && typeof msg.result === 'object') {
                    await downloadAndInstallExtensionUpdate(msg.result as UpdateCheckResult);
                }
                break;
            }
            case 'openChangelog':
                openChangelogPanel(context);
                break;
            case 'openGithub':
                void vscode.env.openExternal(vscode.Uri.parse(MCDEVBENCH_GITHUB_URL));
                break;
            case 'openGitee':
                void vscode.env.openExternal(vscode.Uri.parse(MCDEVBENCH_GITEE_URL));
                break;
            case 'openUrl':
                if (typeof msg.url === 'string' && msg.url.startsWith('https://')) {
                    void vscode.env.openExternal(vscode.Uri.parse(msg.url));
                }
                break;
        }
    });

    panel.onDidDispose(() => {
        if (activeAboutPanel === panel) {
            activeAboutPanel = undefined;
        }
    });
}

function readExtensionTextFile(extensionPath: string, fileName: string): string {
    try {
        return fs.readFileSync(path.join(extensionPath, fileName), 'utf8');
    } catch {
        return '';
    }
}

const PLAIN_THIRD_PARTY_TEXT = [
    '一、核心上游开源项目',
    '',
    '1. MCDevTool / mcdev-tools (mcdk 原生核心与 VS Code 扩展宿主 / mcpdb)',
    '   作者：Zero123 & Dofes',
    '   许可证：BSD 3-Clause License & MIT License',
    '   仓库：https://github.com/GitHub-Zero123/MCDevTool 、 https://github.com/Dofes/mcdev-tools',
    '',
    '2. NetherLink (nlk / nl_apk_host 动态转译器与跨端运行调试桥)',
    '   作者：Zero123',
    '   许可证：BSD 3-Clause License',
    '   仓库：https://github.com/GitHub-Zero123/NetherLink',
    '',
    '3. NEMC-Dev-Runner（动态转译器「虚拟内存映射」引擎）',
    '   作者：etrnex-studio',
    '   许可证：Apache License 2.0',
    '   仓库：https://github.com/etrnex-studio/NEMC-Dev-Runner',
    '',
    '4. MCPerfLimiter (低配设备算力与内存限制核心)',
    '   作者：Zero123',
    '   许可证：MIT License',
    '   仓库：https://github.com/GitHub-Zero123/mc-perf-limiter',
    '',
    '5. ApkStart（无壳安卓模拟器自举参考）',
    '   作者：RoutineMiku',
    '   许可证：MIT License',
    '   仓库：https://github.com/RoutineMiku/apkstart',
    '',
    '二、随附第三方开源组件',
    '',
    '- Dynarmic (0BSD License)',
    '- Khronos EGL / OpenGL ES 3 Headers (Apache License 2.0 / MIT License)',
    '- zstd 1.5.7 (BSD 3-Clause License)',
    '- ZXing Core 3.5.3 (Apache License 2.0)',
    '- MinHook (BSD 2-Clause License)',
    '- Capstone & Tracy Profiler (BSD 3-Clause License)',
    '- Asio 1.30.2 (Boost Software License 1.0)',
    '- nlohmann/json 3.12.0 & jsonc-parser (MIT License)',
    '- @vscode/codicons (CC-BY-4.0 / MIT License)',
].join('\n');

function buildSimpleAboutAndLicenseHtml(params: {
    readonly cspSource: string;
    readonly iconUri: string;
    readonly version: string;
    readonly licenseText: string;
    readonly scrollToLicenses: boolean;
}): string {
    const { cspSource, iconUri, version, licenseText, scrollToLicenses } = params;
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${cspSource} 'unsafe-inline'; img-src ${cspSource} data:; font-src ${cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>关于 MCDevBench</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    padding: 28px 32px 48px;
    font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.65;
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .container { max-width: 760px; margin: 0 auto; }
  .header {
    display: flex;
    align-items: center;
    gap: 18px;
    padding-bottom: 20px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.24));
  }
  .header img {
    width: 66px;
    height: 66px;
    flex-shrink: 0;
  }
  .header-info h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ver {
    font-size: 11.5px;
    font-weight: 600;
    padding: 1px 7px;
    border-radius: 4px;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
  }
  .header-info p {
    margin: 5px 0 10px;
    color: var(--vscode-descriptionForeground);
    font-size: 12.5px;
  }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  button {
    cursor: pointer;
    border-radius: 4px;
    padding: 5px 13px;
    font-size: 12px;
    font-family: inherit;
    border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border-color: var(--vscode-panel-border, rgba(128,128,128,0.3));
  }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .update-box {
    display: none;
    align-items: center;
    gap: 10px;
    margin-top: 14px;
    padding: 10px 14px;
    border-radius: 6px;
    background: var(--vscode-sideBar-background);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
    font-size: 12.5px;
  }
  .update-box.visible { display: flex; }
  .update-box-text { flex: 1 1 auto; min-width: 0; }
  .update-box-close {
    flex: 0 0 auto;
    margin-left: auto;
    padding: 2px 6px;
    border: none;
    background: transparent;
    color: var(--vscode-descriptionForeground);
    font-size: 15px;
    line-height: 1;
  }
  .update-box-close:hover {
    color: var(--vscode-foreground);
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.18));
  }
  h2 {
    margin: 24px 0 10px;
    font-size: 14px;
    font-weight: 600;
  }
  .meta-line {
    color: var(--vscode-descriptionForeground);
    font-size: 12.5px;
  }
  .plain-box {
    padding: 16px 18px;
    border-radius: 6px;
    background: var(--vscode-sideBar-background);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 12.5px;
    line-height: 1.65;
  }
</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <img src="${iconUri}" alt="MCDevBench" />
      <div class="header-info">
        <h1>MCDevBench (MCDB) <span class="ver">v${escapeHtml(version)}</span></h1>
        <p>网易《我的世界》ModSDK 多平台一体化 VS Code 研发工作台 —— 集成本地 PC 免启动器运行、PE 真机投屏、Win64 APK 动态转译器、安卓模拟器、远程 PC 联调、双端热重载、UI / Python / 原生性能剖析、低配机模拟与 AI MCP 调试桥。</p>
        <div class="actions">
          <button id="btnCheckUpdate">检查更新</button>
          <button class="secondary" id="btnOpenChangelog">更新日志</button>
          <button class="secondary" id="btnOpenGithub">GitHub 仓库</button>
          <button class="secondary" id="btnOpenGitee">Gitee 仓库</button>
        </div>
      </div>
    </div>

    <div id="updateBox" class="update-box"></div>

    <p class="meta-line" style="margin-top:16px;">
      维护者：Yolkcookie &nbsp;·&nbsp; GitHub：${escapeHtml(MCDEVBENCH_GITHUB_URL)} &nbsp;·&nbsp; Gitee：${escapeHtml(MCDEVBENCH_GITEE_URL)}
    </p>

    <h2 id="licensesAnchor">开源许可与第三方组件声明</h2>
    <div class="plain-box">${escapeHtml(PLAIN_THIRD_PARTY_TEXT)}${
        licenseText
            ? `\n\n${escapeHtml(licenseText)}`
            : ''
    }</div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('btnCheckUpdate').addEventListener('click', () => {
      vscode.postMessage({ action: 'checkUpdate' });
    });
    document.getElementById('btnOpenChangelog').addEventListener('click', () => {
      vscode.postMessage({ action: 'openChangelog' });
    });
    document.getElementById('btnOpenGithub').addEventListener('click', () => {
      vscode.postMessage({ action: 'openGithub' });
    });
    document.getElementById('btnOpenGitee').addEventListener('click', () => {
      vscode.postMessage({ action: 'openGitee' });
    });

    const updateBox = document.getElementById('updateBox');
    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'scrollToLicenses') {
        document.getElementById('licensesAnchor')?.scrollIntoView({ behavior: 'smooth' });
      } else if (msg.type === 'updateChecking') {
        updateBox.className = 'update-box visible';
        updateBox.innerHTML = '';
        const span = document.createElement('span');
        span.className = 'update-box-text';
        span.textContent = '正在同时连接 GitHub 与 Gitee 检查最新版本…';
        updateBox.appendChild(span);
      } else if (msg.type === 'updateResult') {
        const res = msg.result;
        const sourceLabel = res && res.source === 'gitee' ? 'Gitee' : 'GitHub';
        updateBox.className = 'update-box visible is-dismissible';
        updateBox.innerHTML = '';
        const span = document.createElement('span');
        span.className = 'update-box-text';
        if (res.status === 'update_available') {
          span.textContent = '发现新版本 v' + res.latestVersion + '（当前 v' + res.currentVersion + '，来源：' + sourceLabel + '）';
          const autoBtn = document.createElement('button');
          autoBtn.textContent = '拉取并自动安装';
          autoBtn.onclick = () => vscode.postMessage({ action: 'autoInstallUpdate', result: res });
          const btn = document.createElement('button');
          btn.className = 'secondary';
          btn.textContent = '前往 ' + sourceLabel + ' 下载';
          btn.onclick = () => vscode.postMessage({ action: 'openUrl', url: res.htmlUrl });
          updateBox.appendChild(span);
          updateBox.appendChild(autoBtn);
          updateBox.appendChild(btn);
        } else if (res.status === 'up_to_date') {
          span.textContent = '当前已是最新版本（v' + res.currentVersion + '）。';
          updateBox.appendChild(span);
        } else if (res.status === 'no_release_published') {
          span.textContent = '当前版本 v' + res.currentVersion + '（GitHub / Gitee 仓库暂无更高正式版 Release）。';
          updateBox.appendChild(span);
        } else {
          span.textContent = '检查更新失败：' + (res.errorMessage || '网络请求异常');
          updateBox.appendChild(span);
        }
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'update-box-close nl-feedback-close';
        closeBtn.title = '关闭提示';
        closeBtn.setAttribute('aria-label', '关闭提示');
        closeBtn.textContent = '×';
        closeBtn.onclick = () => {
          updateBox.className = 'update-box';
          updateBox.innerHTML = '';
        };
        updateBox.appendChild(closeBtn);
      }
    });

    if (${scrollToLicenses ? 'true' : 'false'}) {
      setTimeout(() => {
        document.getElementById('licensesAnchor')?.scrollIntoView({ behavior: 'auto' });
      }, 40);
    }
  </script>
</body>
</html>`;
}
