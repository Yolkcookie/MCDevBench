/**
 * Remote-SSH / Remote Tunnels 环境下的 URI 转换与 CSP 辅助纯函数（无 vscode 模块运行时依赖，便于独立单测）。
 */

export function isRemoteNameActive(remoteName?: string | null): boolean {
    return typeof remoteName === 'string' && remoteName.trim().length > 0;
}

/**
 * 将经过 `vscode.env.asExternalUri` 映射后的 HTTP(S) 基础地址转换为无尾随斜杠的 WS(S) 基础地址。
 */
export function httpUriToWebSocketBaseUrl(externalHttpUri: string): string {
    const trimmed = (externalHttpUri || '').trim().replace(/\/+$/, '');
    if (trimmed.startsWith('https://')) {
        return 'wss://' + trimmed.slice('https://'.length);
    }
    if (trimmed.startsWith('http://')) {
        return 'ws://' + trimmed.slice('http://'.length);
    }
    return trimmed;
}

/**
 * 基于 `asExternalUri` 转换后的根地址拼接目标子路径与查询串，避免 `asExternalUri` 对 query 二次编码丢失 `=` / `&`。
 */
export function appendPathAndQueryToExternalBase(
    externalBaseUri: string,
    subPath: string,
    rawQuery: string
): string {
    const url = new URL(externalBaseUri);
    const basePath = url.pathname.replace(/\/+$/, '');
    const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
    url.pathname = `${basePath}${cleanSub}`;
    if (rawQuery) {
        const existing = url.search ? url.search.replace(/^\?/, '') : '';
        url.search = existing ? `${existing}&${rawQuery}` : rawQuery;
    }
    return url.toString();
}

/**
 * 构建视口 Webview 的 `connect-src` CSP 规则：
 * 默认放行本地回环（127.0.0.1 / localhost），远程环境下额外放行经隧道映射的 WebSocket 源。
 */
export function buildViewportConnectSrcCsp(isRemote: boolean, mappedWsBaseUrl?: string): string {
    const sources = new Set<string>(['ws://127.0.0.1:*', 'ws://localhost:*']);
    if (isRemote) {
        sources.add('wss://*');
    }
    if (mappedWsBaseUrl) {
        try {
            const parsed = new URL(mappedWsBaseUrl);
            if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
                sources.add(`${parsed.protocol}//${parsed.host}`);
            }
        } catch {
            // 忽略异常格式
        }
    }
    return Array.from(sources).join(' ');
}
