export interface BuildMcpConfigOptions {
    readonly bridgeInstalled: boolean;
    readonly bridgeExePath: string;
    readonly serverHost?: string;
    readonly serverPort?: number;
    readonly authToken?: string;
    readonly forVscodeWorkspace?: boolean;
}

function normalizeSlashPath(p: string): string {
    return p.replace(/\\/g, '/');
}

/**
 * 构建供通用 AI 客户端（Claude Code / Antigravity / Cursor / Cline / Roo Code 等）或 VS Code `.vscode/mcp.json` 对接的标准跳板 MCP 配置 JSON。
 * 默认显式携带 `--host localhost --port 19133`；若工作区配置了远程鉴权令牌则自动附加 `--token`。
 */
export function buildMcpClientConfigJson(options: BuildMcpConfigOptions): string {
    const entries: Record<string, { command: string; args: string[] }> = {};
    const host = (options.serverHost || 'localhost').trim() || 'localhost';
    const port = typeof options.serverPort === 'number' && options.serverPort > 0 ? options.serverPort : 19133;
    const token = (options.authToken || '').trim();

    if (options.bridgeInstalled && options.bridgeExePath) {
        const args: string[] = ['--host', host, '--port', String(port)];
        if (token) {
            args.push('--token', token);
        }
        if (options.forVscodeWorkspace) {
            args.push('--project', '${workspaceFolder}');
        }
        entries['mcdb_bridge'] = {
            command: normalizeSlashPath(options.bridgeExePath),
            args,
        };
    }

    const rootKey = options.forVscodeWorkspace ? 'servers' : 'mcpServers';
    return JSON.stringify({ [rootKey]: entries }, null, 2);
}
