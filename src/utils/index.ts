import * as crypto from 'crypto';
import * as net from 'net';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as jsonc from 'jsonc-parser';
import { McdevConfig } from '../types';
import {
    getGlobalSettings,
    inspectMcdevJsonCompatibility,
    probeMcdkCliCapabilities,
    reconcileProjectMcdevJsonOnDisk,
    resolveEffectiveDebugOptions,
    resolveEffectiveLogFilterConfig,
    sanitizeConfigForNativeMcdk,
    stripLegacyLogFilterPlugin
} from '../config';
import { getGameExecutablePaths, isGameExecutableDiscoverySupported } from '../native/gameDiscovery';
import { sanitizeWorldFolderName } from './worldName';

/**
 * 生成随机 nonce 字符串
 */
export function getNonce(): string {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}

/**
 * 休眠指定毫秒数
 */
export function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 检查端口是否被占用
 */
export function isPortInUse(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const server = net.createServer();
        
        server.once('error', (err: NodeJS.ErrnoException) => {
            if (err.code === 'EADDRINUSE') {
                resolve(true);
            } else {
                resolve(false);
            }
        });

        server.once('listening', () => {
            server.close();
            resolve(false);
        });

        server.listen(port, '127.0.0.1');
    });
}

/**
 * 检查端口是否可连接
 */
export function checkPort(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        
        socket.setTimeout(1000);
        
        socket.on('connect', () => {
            socket.destroy();
            resolve(true);
        });

        socket.on('timeout', () => {
            socket.destroy();
            resolve(false);
        });

        socket.on('error', () => {
            socket.destroy();
            resolve(false);
        });

        socket.connect(port, 'localhost');
    });
}

/**
 * 等待端口可用
 */
export async function waitForPort(
    port: number, 
    timeout: number, 
    token: vscode.CancellationToken
): Promise<boolean> {
    const startTime = Date.now();
    const checkInterval = 500;

    while (Date.now() - startTime < timeout) {
        if (token.isCancellationRequested) {
            return false;
        }

        const isOpen = await checkPort(port);
        if (isOpen) {
            return true;
        }

        await sleep(checkInterval);
    }

    return false;
}

/**
 * 查找可用端口
 */
export async function findAvailablePort(
    startPort: number, 
    usedPorts: Set<number>,
    maxAttempts: number = 100
): Promise<number> {
    for (let i = 0; i < maxAttempts; i++) {
        const port = startPort + i;
        
        if (usedPorts.has(port)) {
            continue;
        }
        
        const inUse = await isPortInUse(port);
        if (!inUse) {
            return port;
        }
    }
    throw new Error(`无法在 ${startPort}-${startPort + maxAttempts - 1} 范围内找到可用端口`);
}

/**
 * 检测目录中是否包含有效的 Minecraft Addon manifest.json
 */
function hasValidAddonManifest(dirPath: string): boolean {
    const manifestPath = path.join(dirPath, 'manifest.json');
    try {
        if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
            return false;
        }
        if (
            (fs.existsSync(path.join(dirPath, 'entities')) && fs.statSync(path.join(dirPath, 'entities')).isDirectory()) ||
            (fs.existsSync(path.join(dirPath, 'textures')) && fs.statSync(path.join(dirPath, 'textures')).isDirectory())
        ) {
            return true;
        }
        const raw = fs.readFileSync(manifestPath, 'utf8');
        return raw.includes('"format_version"') && raw.includes('"header"') && raw.includes('"modules"');
    } catch {
        return false;
    }
}

/**
 * 检测工作区是否为 Minecraft Addon 项目（仅检查根目录 .mcdev.json 与一级子目录，不递归二级子目录）
 */
export function isMinecraftAddonWorkspace(folder: vscode.WorkspaceFolder): boolean {
    try {
        const root = folder.uri.fsPath;

        // 0) 根目录已有 .mcdev.json 文件
        const mcdevJson = path.join(root, '.mcdev.json');
        if (fs.existsSync(mcdevJson) && fs.statSync(mcdevJson).isFile()) {
            return true;
        }

        // 1) 仅检查一级子目录（行为包 / 资源包位于项目一级子目录）
        let children: fs.Dirent[];
        try {
            children = fs.readdirSync(root, { withFileTypes: true });
        } catch {
            return false;
        }

        for (const child of children) {
            if (!child.isDirectory()) {
                continue;
            }
            const childPath = path.join(root, child.name);
            if (hasValidAddonManifest(childPath)) {
                return true;
            }
        }
    } catch {
        // 忽略无权限或异常目录
    }
    return false;
}

export { sanitizeWorldFolderName } from './worldName';

export interface McdkTerminalOptions {
    name: string;
    mcdkPath: string;
    args?: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    closeOnExit?: boolean;
}

function quoteCmdArg(arg: string): string {
    if (!arg || /[\s"&|<>^()]/.test(arg)) {
        return `"${arg.replace(/"/g, '""')}"`;
    }
    return arg;
}

/**
 * 将精简的 .mcdev.json 与插件默认值合成为传给 mcdk.exe run 的运行时配置，使默认参数无需写入用户 .mcdev.json
 */
export function buildEffectiveRuntimeConfig(
    rawUserConfig: McdevConfig,
    fallbackWorkspaceName: string,
    isSubprocessMode: boolean
): Record<string, unknown> {
    const userConfig = sanitizeConfigForNativeMcdk(rawUserConfig);
    const defaultWorldName = sanitizeWorldFolderName(fallbackWorkspaceName);
    const rawWorldName = typeof userConfig.world_name === 'string' ? userConfig.world_name.trim() : '';
    const rawWorldFolder = typeof userConfig.world_folder_name === 'string' ? userConfig.world_folder_name.trim() : '';
    const effectiveWorldName = rawWorldName || rawWorldFolder || defaultWorldName;
    const effectiveWorldFolder = sanitizeWorldFolderName(rawWorldFolder || effectiveWorldName, defaultWorldName);

    const hasModDirs = Array.isArray(userConfig.included_mod_dirs) && userConfig.included_mod_dirs.length > 0;
    const mcpEnabled = isSubprocessMode
        ? false
        : (userConfig.mcp_server_config?.enabled ?? true);

    const runtimeConfig: Record<string, unknown> = {
        ...userConfig,
        included_mod_dirs: hasModDirs ? userConfig.included_mod_dirs : ['./'],
        world_name: effectiveWorldName,
        world_folder_name: effectiveWorldFolder,
        reset_world: userConfig.reset_world ?? true,
        auto_join_game: userConfig.auto_join_game ?? true,
        include_debug_mod: userConfig.include_debug_mod ?? true,
        auto_hot_reload_mods: userConfig.auto_hot_reload_mods ?? true,
        auto_hot_reload_ui: userConfig.auto_hot_reload_ui ?? true,
        auto_hot_reload_shaders: userConfig.auto_hot_reload_shaders ?? true,
        auto_hot_reload_materials: userConfig.auto_hot_reload_materials ?? true,
        auto_hot_reload_particles: userConfig.auto_hot_reload_particles ?? true,
        mcp_server_config: {
            ...(typeof userConfig.mcp_server_config === 'object' && userConfig.mcp_server_config !== null
                ? userConfig.mcp_server_config
                : {}),
            enabled: mcpEnabled,
        },
    };

    if (typeof runtimeConfig.game_executable_path !== 'string' || !runtimeConfig.game_executable_path.trim()) {
        delete runtimeConfig.game_executable_path;
    }

    // 移除仅插件自身消费的扩展字段与版本指纹，只向 mcdk.exe 传递纯净的引擎配置
    delete runtimeConfig.version_fingerprint;
    delete runtimeConfig.game_rules;
    delete runtimeConfig.mcdev_tools;

    return runtimeConfig;
}

function resolveMcdkRuntimeConfigDir(): string {
    const localAppData = process.env.LOCALAPPDATA;
    if (process.platform === 'win32' && localAppData && localAppData.trim()) {
        return path.join(localAppData.trim(), 'mcdk', 'runtime');
    }
    return path.join(os.tmpdir(), 'mcdk', 'runtime');
}

async function pruneExpiredRuntimeConfigs(runtimeDir: string, maxAgeMs = 24 * 60 * 60 * 1000): Promise<void> {
    const now = Date.now();
    try {
        const entries = await fs.promises.readdir(runtimeDir, { withFileTypes: true });
        await Promise.all(entries.map(async entry => {
            const fullPath = path.join(runtimeDir, entry.name);
            try {
                const stat = await fs.promises.stat(fullPath);
                if (now - stat.mtimeMs > maxAgeMs) {
                    await fs.promises.rm(fullPath, { recursive: true, force: true });
                }
            } catch {
                // 忽略并发占用或已删除项
            }
        }));
    } catch {
        // 忽略目录不存在等异常
    }

    // 顺带清理早期版本遗留在 %TEMP%\mcdev-tools-runtime 的旧临时目录
    const legacyTempDir = path.join(os.tmpdir(), 'mcdev-tools-runtime');
    if (fs.existsSync(legacyTempDir)) {
        await fs.promises.rm(legacyTempDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

const notifiedLegacyMcdkPaths = new Set<string>();

/**
 * 生成运行时配置并返回启动 mcdk.exe 的命令行参数：
 * 临时运行时配置文件统一写入 %LOCALAPPDATA%\mcdk\runtime 并自动清理过期缓存，
 * 配合新版 mcdk.exe 外部会话存储，项目目录下不会生成 .mcdev.json 或 .mcdev/ 文件夹
 */
export async function resolveMcdkLaunchArgs(
    workspacePath: string,
    isSubprocessMode: boolean,
    fallbackWorkspaceName?: string,
    extensionPath?: string,
    targetMcdkPath?: string
): Promise<string[]> {
    let config: McdevConfig = {};
    try {
        const reconciled = await reconcileProjectMcdevJsonOnDisk(workspacePath);
        if (reconciled.configExists && reconciled.rawText) {
            const report = inspectMcdevJsonCompatibility(reconciled.rawText, workspacePath);
            if (!report.hasSyntaxError) {
                config = report.config;
            }
        }
    } catch {
        // 配置文件不存在或已归档为 .mcdev_old.json 时按默认配置启动
    }

    const folderLabel = fallbackWorkspaceName || path.basename(workspacePath);
    const runtimeConfig = buildEffectiveRuntimeConfig(config, folderLabel, isSubprocessMode);
    const resolvedExtensionPath = extensionPath || path.resolve(__dirname, '..', '..');
    const bundledMcdkPath = path.join(resolvedExtensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk.exe');

    // 若用户自定义了外部 mcdkPath，探测其是否支持新版 run --config / --lane 参数，防止旧版原生 mcdk 因未知参数崩溃
    const cliCaps = targetMcdkPath
        ? await probeMcdkCliCapabilities(targetMcdkPath, bundledMcdkPath)
        : {
              isBundled: true,
              supportsRunSubcommand: true,
              supportsExternalConfig: true,
              supportsSessionLane: true,
          };

    if (!cliCaps.supportsRunSubcommand || !cliCaps.supportsExternalConfig) {
        const normKey = path.resolve(targetMcdkPath || '').toLowerCase();
        if (normKey && !notifiedLegacyMcdkPaths.has(normKey)) {
            notifiedLegacyMcdkPaths.add(normKey);
            void vscode.window.showWarningMessage(
                `[MC Dev Tools] 当前设置的外部 mcdkPath (${targetMcdkPath}) 为旧版原生 mcdk，不支持外部运行时配置与多开通道隔离，已自动回退为旧版无参兼容模式启动。建议清空 mcdev-tools.mcdkPath 以使用扩展内置最新版引擎。`
            );
        }
        return [];
    }

    // “自动”模式（未填写 game_executable_path）下预先解析本机最新版本写入运行时配置，避免 mcdk.exe 打印“配置中的游戏路径无效”警告
    if (!runtimeConfig.game_executable_path && isGameExecutableDiscoverySupported) {
        try {
            const discoveredPaths = await getGameExecutablePaths(resolvedExtensionPath);
            const latestValidPath = discoveredPaths.find(candidate => fs.existsSync(candidate)) ?? discoveredPaths[0];
            if (latestValidPath) {
                runtimeConfig.game_executable_path = latestValidPath;
            }
        } catch {
            // 探测异常时交由 mcdk.exe 自行回退
        }
    }

    // 由扩展宿主统一执行无损日志过滤标注（支持运行日志面板实时开关日志过滤器而无需重启游戏）；若项目自身显式配置了 log_filter 则保留项目设置
    const globalSettings = getGlobalSettings();
    runtimeConfig.log_filter = runtimeConfig.log_filter && typeof runtimeConfig.log_filter === 'object' && !Array.isArray(runtimeConfig.log_filter)
        ? resolveEffectiveLogFilterConfig(runtimeConfig.log_filter, globalSettings.logFilter)
        : {
            enabled: false,
            mode: 'exclude',
            keepError: false,
            ignoreCase: false,
            rules: [],
        };
    runtimeConfig.debug_options = resolveEffectiveDebugOptions(runtimeConfig.debug_options, globalSettings.debugKeybindings);
    const cleanedPlugins = stripLegacyLogFilterPlugin(runtimeConfig.plugins);
    if (cleanedPlugins && cleanedPlugins.length > 0) {
        runtimeConfig.plugins = cleanedPlugins;
    } else {
        delete runtimeConfig.plugins;
    }

    const hotReloadEnabled =
        runtimeConfig.auto_hot_reload_mods === true ||
        runtimeConfig.auto_hot_reload_ui === true ||
        runtimeConfig.auto_hot_reload_shaders === true ||
        runtimeConfig.auto_hot_reload_materials === true ||
        runtimeConfig.auto_hot_reload_particles === true;

    const runtimeDir = resolveMcdkRuntimeConfigDir();
    await fs.promises.mkdir(runtimeDir, { recursive: true });
    void pruneExpiredRuntimeConfigs(runtimeDir);

    const workspaceHash = crypto
        .createHash('sha1')
        .update(process.platform === 'win32' ? path.resolve(workspacePath).toLowerCase() : path.resolve(workspacePath))
        .digest('hex')
        .slice(0, 12);
    const runtimeFileName = isSubprocessMode
        ? `runtime-${workspaceHash}-sub-${process.pid}-${Date.now().toString(36)}.json`
        : `runtime-${workspaceHash}.json`;
    const runtimeConfigPath = path.join(runtimeDir, runtimeFileName);
    await fs.promises.writeFile(runtimeConfigPath, JSON.stringify(runtimeConfig, null, 4), 'utf8');

    const args: string[] = [
        'run',
        '--project',
        workspacePath,
        '--config',
        runtimeConfigPath
    ];
    if (hotReloadEnabled) {
        args.push('--hot-reload');
    }
    if (isSubprocessMode && cliCaps.supportsSessionLane) {
        args.push(
            '--session',
            `sub-${Date.now().toString(36)}`,
            '--lane',
            'addons'
        );
    }
    return args;
}

const trackedMcdkTerminals = new Set<vscode.Terminal>();
let terminalCloseListenerRegistered = false;

function ensureTerminalCloseListener(): void {
    if (terminalCloseListenerRegistered) {
        return;
    }
    terminalCloseListenerRegistered = true;
    vscode.window.onDidCloseTerminal(terminal => {
        trackedMcdkTerminals.delete(terminal);
    });
}

/**
 * 关闭所有由插件创建的 MCDK 日志终端
 */
export function disposeTrackedMcdkTerminals(): void {
    for (const terminal of [...trackedMcdkTerminals]) {
        trackedMcdkTerminals.delete(terminal);
        try {
            terminal.dispose();
        } catch {
            // 忽略已销毁终端
        }
    }
}

/**
 * 创建运行 mcdk.exe 的终端：
 * - closeOnExit=false（默认）：关闭游戏窗口后保留 VS Code 日志终端不自动关闭
 * - closeOnExit=true：结束游戏（mcdk.exe 退出）时自动关闭该日志终端
 */
export function createMcdkTerminal(options: McdkTerminalOptions): vscode.Terminal {
    ensureTerminalCloseListener();
    const extraArgs = options.args ?? [];

    let terminal: vscode.Terminal;
    if (process.platform === 'win32') {
        const comSpec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
        const formattedArgs = extraArgs.map(quoteCmdArg).join(' ');
        const commandBody = formattedArgs
            ? `"${options.mcdkPath}" ${formattedArgs}`
            : `"${options.mcdkPath}"`;
        const shellArgs = options.closeOnExit === true
            ? `/d /c "${commandBody} & exit 0"`
            : `/d /k "${commandBody}"`;
        terminal = vscode.window.createTerminal({
            name: options.name,
            shellPath: comSpec,
            shellArgs,
            cwd: options.cwd,
            env: options.env
        });
    } else if (options.closeOnExit === true) {
        terminal = vscode.window.createTerminal({
            name: options.name,
            shellPath: options.mcdkPath,
            shellArgs: [...extraArgs],
            cwd: options.cwd,
            env: options.env
        });
    } else {
        terminal = vscode.window.createTerminal({
            name: options.name,
            shellPath: '/bin/sh',
            shellArgs: ['-c', '"$@"; exec "${SHELL:-/bin/sh}"', '_', options.mcdkPath, ...extraArgs],
            cwd: options.cwd,
            env: options.env
        });
    }

    trackedMcdkTerminals.add(terminal);
    return terminal;
}
