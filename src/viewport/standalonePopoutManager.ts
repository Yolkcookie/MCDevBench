import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { URL } from 'url';
import * as vscode from 'vscode';
import {
    NetherLinkStreamServer,
    WsClientFrameDecoder,
    encodeWsFrame,
    resolveMcDevBenchAppDataRoot,
} from '../netherlink/streamServer';
import {
    appendPathAndQueryToExternalBase,
    isRemoteNameActive,
} from '../utils/remoteUri';

export interface StandalonePopoutCallbacks {
    readonly onClientMessage: (sessionId: string, msg: any) => void;
    readonly onUserClosedWindow: (sessionId: string) => void;
}

interface PopoutWindowInstance {
    readonly sessionId: string;
    readonly deviceId: string;
    readonly openedAtMs: number;
    title: string;
    child?: cp.ChildProcess;
    profileDir?: string;
    hadIpcConnection: boolean;
    ipcDisconnectTimer?: NodeJS.Timeout;
    ipcSockets: Set<net.Socket>;
    closingInternally: boolean;
}

const MIME_BY_EXT: Record<string, string> = {
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
};

function findChromiumAppBrowserExecutable(): string | undefined {
    if (process.platform === 'win32') {
        const roots = [
            process.env['ProgramFiles(x86)'],
            process.env.ProgramFiles,
            process.env.LOCALAPPDATA,
        ].filter((v): v is string => Boolean(v && v.trim()));

        const relCandidates = [
            path.join('Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join('Google', 'Chrome', 'Application', 'chrome.exe'),
        ];
        for (const root of roots) {
            for (const rel of relCandidates) {
                const full = path.join(root, rel);
                if (fs.existsSync(full)) {
                    return full;
                }
            }
        }
        return undefined;
    }

    if (process.platform === 'darwin') {
        const macCandidates = [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ];
        return macCandidates.find(p => fs.existsSync(p));
    }

    for (const bin of ['google-chrome', 'microsoft-edge', 'chromium-browser', 'chromium']) {
        for (const dir of (process.env.PATH || '').split(path.delimiter)) {
            if (dir) {
                const candidate = path.join(dir, bin);
                if (fs.existsSync(candidate)) {
                    return candidate;
                }
            }
        }
    }
    return undefined;
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * 管理真机手机（及外部非本机托管设备）的独立桌面弹出窗口：
 * - 复用本地 NetherLinkStreamServer 随机回环端口与 128-bit 认证令牌；
 * - 通过本机 Edge / Chrome `--app` 独立受控子进程与每次启动独占的隔离用户数据目录打开零地址栏桌面窗口，杜绝主浏览器进程合并秒退误触发会话停止；
 * - 支持一键收回内嵌标签页，以及用户关闭窗口时自动停止对应手机测试会话并清理临时目录。
 */
export class StandaloneMobilePopoutManager implements vscode.Disposable {
    private readonly instances = new Map<string, PopoutWindowInstance>();
    private attachedServer?: NetherLinkStreamServer;
    private profileSeq = 0;
    private disposed = false;

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly callbacks: StandalonePopoutCallbacks
    ) {}

    public attachStreamServer(streamServer: NetherLinkStreamServer): void {
        if (this.attachedServer === streamServer) {
            return;
        }
        this.attachedServer = streamServer;
        streamServer.setPopoutHandlers(
            (req, res, parsedUrl) => this.handleHttpRequest(streamServer, req, res, parsedUrl),
            (req, wsSocket, initialBytes, parsedUrl) =>
                this.handleWsUpgrade(req, wsSocket, initialBytes, parsedUrl)
        );
    }

    public hasOpenWindow(sessionId: string): boolean {
        return this.instances.has(sessionId);
    }

    public postToWindow(sessionId: string, payload: Record<string, unknown>): void {
        const inst = this.instances.get(sessionId);
        if (!inst || inst.ipcSockets.size === 0) {
            return;
        }
        const frame = encodeWsFrame(0x01, Buffer.from(JSON.stringify(payload), 'utf8'));
        for (const sock of inst.ipcSockets) {
            if (!sock.destroyed) {
                sock.write(frame);
            }
        }
    }

    public broadcastToAllWindows(payload: Record<string, unknown>): void {
        if (this.instances.size === 0) {
            return;
        }
        const frame = encodeWsFrame(0x01, Buffer.from(JSON.stringify(payload), 'utf8'));
        for (const inst of this.instances.values()) {
            for (const sock of inst.ipcSockets) {
                if (!sock.destroyed) {
                    sock.write(frame);
                }
            }
        }
    }

    public async openWindow(options: {
        sessionId: string;
        deviceId: string;
        title: string;
        endpoint: { port: number; token: string };
    }): Promise<boolean> {
        if (this.disposed) {
            return false;
        }
        const existing = this.instances.get(options.sessionId);
        if (
            existing &&
            ((existing.child && !existing.child.killed && existing.child.exitCode === null) ||
                existing.ipcSockets.size > 0)
        ) {
            existing.title = options.title;
            return true;
        }

        const query = `session=${encodeURIComponent(options.sessionId)}&token=${encodeURIComponent(
            options.endpoint.token
        )}`;
        const localBaseUrl = `http://127.0.0.1:${options.endpoint.port}`;
        const isRemoteHost = isRemoteNameActive(vscode.env.remoteName);
        if (isRemoteHost) {
            // Remote-SSH 等远程宿主：不在远端机器拉起不可见的浏览器进程，通过端口转发隧道在用户本地桌面浏览器打开
            const extBaseUri = await vscode.env.asExternalUri(vscode.Uri.parse(localBaseUrl));
            const remoteAppUrl = appendPathAndQueryToExternalBase(
                extBaseUri.toString(true),
                '/popout',
                query
            );
            const extInst: PopoutWindowInstance = {
                sessionId: options.sessionId,
                deviceId: options.deviceId,
                openedAtMs: Date.now(),
                title: options.title,
                hadIpcConnection: false,
                ipcSockets: new Set<net.Socket>(),
                closingInternally: false,
            };
            this.instances.set(options.sessionId, extInst);
            await vscode.env.openExternal(vscode.Uri.parse(remoteAppUrl));
            return true;
        }

        const browserExe = findChromiumAppBrowserExecutable();
        const appUrl = `${localBaseUrl}/popout?${query}`;

        if (!browserExe) {
            const extInst: PopoutWindowInstance = {
                sessionId: options.sessionId,
                deviceId: options.deviceId,
                openedAtMs: Date.now(),
                title: options.title,
                hadIpcConnection: false,
                ipcSockets: new Set<net.Socket>(),
                closingInternally: false,
            };
            this.instances.set(options.sessionId, extInst);
            await vscode.env.openExternal(vscode.Uri.parse(appUrl));
            return true;
        }

        const safeProfileId = options.deviceId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'phone';
        const profileRoot = path.join(resolveMcDevBenchAppDataRoot(), 'popout-profile');
        this.profileSeq += 1;
        const profileDir = path.join(profileRoot, `${safeProfileId}-${process.pid}-${this.profileSeq}`);
        await fs.promises.mkdir(profileDir, { recursive: true });

        const inst: PopoutWindowInstance = {
            sessionId: options.sessionId,
            deviceId: options.deviceId,
            openedAtMs: Date.now(),
            title: options.title,
            profileDir,
            hadIpcConnection: false,
            ipcSockets: new Set<net.Socket>(),
            closingInternally: false,
        };
        this.instances.set(options.sessionId, inst);

        const args = [
            `--app=${appUrl}`,
            `--user-data-dir=${profileDir}`,
            '--window-size=1120,630',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-mode',
            '--disable-extensions',
            '--disable-sync',
            '--disable-features=Translate,msEdgeSidebarV2',
        ];

        const child = cp.spawn(browserExe, args, {
            windowsHide: false,
            stdio: 'ignore',
        });
        inst.child = child;

        child.once('close', () => {
            const cur = this.instances.get(options.sessionId);
            if (cur !== inst) {
                this.cleanupProfileDirLater(inst.profileDir);
                return;
            }
            // 若浏览器进程将窗口委托给了已有宿主而自身秒退，但 WebSocket 仍已连上或即将连上，则改由 IPC WebSocket 生命周期接管窗口关闭判定
            if (!inst.closingInternally && inst.ipcSockets.size > 0) {
                inst.child = undefined;
                return;
            }
            const delegatedFastExit =
                !inst.closingInternally && !inst.hadIpcConnection && Date.now() - inst.openedAtMs < 2500;
            if (delegatedFastExit) {
                inst.child = undefined;
                inst.ipcDisconnectTimer = setTimeout(() => {
                    if (this.instances.get(options.sessionId) === inst && inst.ipcSockets.size === 0) {
                        this.instances.delete(options.sessionId);
                        this.cleanupProfileDirLater(inst.profileDir);
                    }
                }, 4000);
                inst.ipcDisconnectTimer.unref?.();
                return;
            }

            this.finalizeInstanceClose(inst, !inst.closingInternally && !this.disposed);
        });

        child.once('error', () => {
            if (this.instances.get(options.sessionId) === inst) {
                this.finalizeInstanceClose(inst, false);
            } else {
                this.cleanupProfileDirLater(inst.profileDir);
            }
        });

        return true;
    }

    public closeWindow(sessionId: string): void {
        const inst = this.instances.get(sessionId);
        if (!inst) {
            return;
        }
        inst.closingInternally = true;
        if (inst.ipcDisconnectTimer) {
            clearTimeout(inst.ipcDisconnectTimer);
            inst.ipcDisconnectTimer = undefined;
        }
        this.instances.delete(sessionId);

        const closeFrame = encodeWsFrame(
            0x01,
            Buffer.from(JSON.stringify({ type: 'closeStandaloneWindow' }), 'utf8')
        );
        for (const sock of inst.ipcSockets) {
            if (!sock.destroyed) {
                try {
                    sock.write(closeFrame);
                } catch {
                    // ignore
                }
            }
        }

        const child = inst.child;
        setTimeout(() => {
            for (const sock of inst.ipcSockets) {
                if (!sock.destroyed) {
                    sock.destroy();
                }
            }
            inst.ipcSockets.clear();
            if (child && child.exitCode === null && !child.killed) {
                if (process.platform === 'win32' && child.pid) {
                    cp.spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
                        windowsHide: true,
                        stdio: 'ignore',
                    }).unref();
                } else {
                    try {
                        child.kill();
                    } catch {
                        // ignore
                    }
                }
            }
            this.cleanupProfileDirLater(inst.profileDir, 1200);
        }, 220).unref?.();
    }

    public closeAllWindows(): void {
        for (const sessionId of [...this.instances.keys()]) {
            this.closeWindow(sessionId);
        }
    }

    public dispose(): void {
        this.disposed = true;
        this.closeAllWindows();
    }

    private finalizeInstanceClose(inst: PopoutWindowInstance, notifyUserClosed: boolean): void {
        if (inst.ipcDisconnectTimer) {
            clearTimeout(inst.ipcDisconnectTimer);
            inst.ipcDisconnectTimer = undefined;
        }
        if (this.instances.get(inst.sessionId) === inst) {
            this.instances.delete(inst.sessionId);
        }
        for (const sock of inst.ipcSockets) {
            if (!sock.destroyed) {
                sock.destroy();
            }
        }
        inst.ipcSockets.clear();
        this.cleanupProfileDirLater(inst.profileDir, 900);
        if (notifyUserClosed) {
            this.callbacks.onUserClosedWindow(inst.sessionId);
        }
    }

    private cleanupProfileDirLater(profileDir: string | undefined, delayMs = 600): void {
        if (!profileDir) {
            return;
        }
        setTimeout(() => {
            void fs.promises.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
        }, delayMs).unref?.();
    }

    private pipeStaticFile(targetFile: string, contentType: string, cacheControl: string, res: http.ServerResponse): void {
        const stream = fs.createReadStream(targetFile);
        stream.on('error', () => {
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            }
            res.end();
        });
        res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': cacheControl,
        });
        stream.pipe(res);
    }

    private handleHttpRequest(
        streamServer: NetherLinkStreamServer,
        _req: http.IncomingMessage,
        res: http.ServerResponse,
        parsedUrl: URL
    ): boolean {
        const pathname = parsedUrl.pathname;
        if (pathname === '/popout') {
            const token = parsedUrl.searchParams.get('token') || '';
            const sessionId = (parsedUrl.searchParams.get('session') || '').trim();
            if (
                !streamServer.verifyToken(token) ||
                !sessionId ||
                !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId) ||
                !this.instances.has(sessionId)
            ) {
                res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Unauthorized');
                return true;
            }
            const inst = this.instances.get(sessionId);
            const title = inst?.title || 'Minecraft 跨端视口';
            const nonce = crypto.randomBytes(16).toString('base64');
            const html = this.buildPopoutHtml(sessionId, token, title, nonce);
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'Content-Security-Policy': `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws: wss:;`,
            });
            res.end(html);
            return true;
        }

        if (pathname.startsWith('/popout-assets/')) {
            const rel = pathname.slice('/popout-assets/'.length);
            const webviewOutRoot = path.resolve(this.extensionUri.fsPath, 'out', 'webview');
            const targetFile = path.resolve(webviewOutRoot, rel);
            if (
                (targetFile !== webviewOutRoot && !targetFile.startsWith(webviewOutRoot + path.sep)) ||
                !fs.existsSync(targetFile) ||
                !fs.statSync(targetFile).isFile()
            ) {
                res.writeHead(404);
                res.end('Not Found');
                return true;
            }
            const ext = path.extname(targetFile).toLowerCase();
            this.pipeStaticFile(
                targetFile,
                MIME_BY_EXT[ext] || 'application/octet-stream',
                'no-cache',
                res
            );
            return true;
        }

        if (pathname === '/favicon.png') {
            const iconFile = path.resolve(this.extensionUri.fsPath, 'images', 'icon.png');
            if (fs.existsSync(iconFile)) {
                this.pipeStaticFile(iconFile, 'image/png', 'max-age=3600', res);
                return true;
            }
        }

        return false;
    }

    private handleWsUpgrade(
        _req: http.IncomingMessage,
        wsSocket: net.Socket,
        initialBytes: Buffer,
        parsedUrl: URL
    ): boolean {
        if (parsedUrl.pathname !== '/popout-ipc') {
            return false;
        }
        const sessionId = (parsedUrl.searchParams.get('session') || '').trim();
        const token = parsedUrl.searchParams.get('token') || '';
        if (
            !sessionId ||
            !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId) ||
            (this.attachedServer && !this.attachedServer.verifyToken(token))
        ) {
            wsSocket.destroy();
            return true;
        }

        let inst = this.instances.get(sessionId);
        if (!inst) {
            inst = {
                sessionId,
                deviceId: sessionId.replace(/^netherlink-/, ''),
                openedAtMs: Date.now(),
                title: 'Minecraft 跨端视口',
                hadIpcConnection: true,
                ipcSockets: new Set<net.Socket>(),
                closingInternally: false,
            };
            this.instances.set(sessionId, inst);
        }
        inst.hadIpcConnection = true;
        if (inst.ipcDisconnectTimer) {
            clearTimeout(inst.ipcDisconnectTimer);
            inst.ipcDisconnectTimer = undefined;
        }
        inst.ipcSockets.add(wsSocket);

        const currentInst = inst;
        const decoder = new WsClientFrameDecoder();
        let cleaned = false;
        const cleanup = () => {
            if (cleaned) {
                return;
            }
            cleaned = true;
            currentInst.ipcSockets.delete(wsSocket);
            if (!wsSocket.destroyed) {
                wsSocket.destroy();
            }
            // 当无受控子进程（如外部浏览器标签页或浏览器宿主接管模式）且最后一个 IPC 连接断开时，延迟 1.2s（容忍页面刷新）后触发关闭回收
            if (
                !currentInst.child &&
                currentInst.ipcSockets.size === 0 &&
                !currentInst.closingInternally &&
                !this.disposed &&
                this.instances.get(sessionId) === currentInst
            ) {
                currentInst.ipcDisconnectTimer = setTimeout(() => {
                    if (
                        this.instances.get(sessionId) === currentInst &&
                        currentInst.ipcSockets.size === 0 &&
                        !currentInst.closingInternally &&
                        !this.disposed
                    ) {
                        this.finalizeInstanceClose(currentInst, true);
                    }
                }, 1200);
                currentInst.ipcDisconnectTimer.unref?.();
            }
        };

        const onData = (chunk: Buffer) => {
            try {
                const frames = decoder.push(chunk);
                for (const frame of frames) {
                    if (frame.opcode === 0x08) {
                        cleanup();
                        return;
                    }
                    if (frame.opcode === 0x09) {
                        if (!wsSocket.destroyed) {
                            wsSocket.write(encodeWsFrame(0x0a, frame.payload));
                        }
                        continue;
                    }
                    if (frame.opcode === 0x01) {
                        const msg = JSON.parse(frame.payload.toString('utf8'));
                        this.callbacks.onClientMessage(sessionId, msg);
                    }
                }
            } catch {
                cleanup();
            }
        };

        wsSocket.on('close', cleanup);
        wsSocket.on('error', cleanup);
        if (initialBytes.length > 0) {
            onData(initialBytes);
        }
        wsSocket.on('data', onData);
        return true;
    }

    private buildPopoutHtml(sessionId: string, token: string, title: string, nonce: string): string {
        const lang = vscode.env.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
        const safeSessionJson = JSON.stringify(sessionId).replace(/</g, '\\u003c');
        const safeTokenJson = JSON.stringify(token).replace(/</g, '\\u003c');

        return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws: wss:;" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<link rel="icon" type="image/png" href="/favicon.png" />
<link href="/popout-assets/codicons/codicon.css" rel="stylesheet" />
<link href="/popout-assets/sidebar.css" rel="stylesheet" />
<style>
  body.vscode-dark {
    --vscode-font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    --vscode-editor-font-family: Consolas, "Courier New", monospace;
    --vscode-editor-background: #1a1b1e;
    --vscode-sideBar-background: #212226;
    --vscode-foreground: #e2e4e9;
    --vscode-descriptionForeground: #9da3ae;
    --vscode-input-background: #292b30;
    --vscode-input-foreground: #e2e4e9;
    --vscode-input-border: #3c3f46;
    --vscode-button-background: #0078d4;
    --vscode-button-foreground: #ffffff;
    --vscode-button-hoverBackground: #026ec1;
    --vscode-focusBorder: #3794ff;
    --vscode-panel-border: #32353c;
    --vscode-list-hoverBackground: rgba(255, 255, 255, 0.07);
    background-color: #141518;
    color: #e2e4e9;
    margin: 0;
  }
</style>
<script nonce="${nonce}">
(function() {
  const sessionId = ${safeSessionJson};
  const token = ${safeTokenJson};
  let stateStore = {};
  const queue = [];
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = wsProto + '//' + location.host + '/popout-ipc?session=' + encodeURIComponent(sessionId) + '&token=' + encodeURIComponent(token);
  const ws = new WebSocket(wsUrl);

  ws.addEventListener('open', function() {
    while (queue.length > 0) {
      ws.send(queue.shift());
    }
  });

  ws.addEventListener('message', function(ev) {
    try {
      const data = JSON.parse(ev.data);
      if (data && data.type === 'closeStandaloneWindow') {
        window.close();
        return;
      }
      window.postMessage(data, '*');
    } catch (_) {}
  });

  window.acquireVsCodeApi = function() {
    return {
      postMessage: function(msg) {
        const raw = JSON.stringify(msg);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(raw);
        } else if (ws.readyState === WebSocket.CONNECTING) {
          queue.push(raw);
        }
      },
      getState: function() { return stateStore; },
      setState: function(next) { stateStore = next; }
    };
  };
})();
</script>
</head>
<body class="vscode-dark" data-view="game-viewport" data-standalone-session="${escapeHtml(sessionId)}">
  <div id="root"></div>
  <script nonce="${nonce}" type="module" src="/popout-assets/sidebar.js"></script>
</body>
</html>`;
    }
}
