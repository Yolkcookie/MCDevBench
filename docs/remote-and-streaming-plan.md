# MCDevBench 远程能力与流式支持：现状评估与分阶段规划

> 本文档基于 **MCDevBench v0.3.0+** 最新代码架构（含 `mcdevtool` / `mcdk`、`mcdk_stdio_bridge`、`NetherLink` / `nlk`、安卓模拟器、独立弹出视口与一键跳板部署），梳理远程调试与流式传输的真实支持现状、代码级问题定位及分阶段演进路线。

---

## 一、现状概览（基于 v0.3.0+ 源码核查）

一句话总结：**底层 MCP 协议与 PE（真机 / 安卓模拟器）已具备完整的远程连接与 60 FPS 硬件视频流底座；但 VS Code `Remote-SSH` 宿主适配、MCP 远程鉴权与会话自愈、跨机静默会话守护及 PC 端实时视频流仍存在明确断点。**

### 1. 远程能力现状

| 模块 | 当前状态 | 最新实现能力与代码核查限制 |
| :--- | :---: | :--- |
| **VS Code `Remote-SSH`** | 待适配（存在阻断） | 扩展宿主跑在远端 Windows 时存在 3 处阻断：<br>1. `viewportDock.ts` 仅检测 `process.platform === 'win32'` 未检测 `vscode.env.remoteName`，会误在远端执行 Win32 `SetParent` 挂载窗口，安卓模拟器的原生窗口显隐同步也会错位；<br>2. `streamServer.ts` 监听远端 `127.0.0.1:<随机端口>` 未调用 `vscode.env.asExternalUri` 建立 SSH 端口转发，且 Webview CSP 锁死 `connect-src ws://127.0.0.1:*`，导致 PE 视频流无法连通而退化为单帧截图；<br>3. `standalonePopoutManager.ts` 弹出独立视口时会在远端机器 `spawn` `msedge.exe / chrome.exe`，而非在用户本地桌面打开。 |
| **AI / 跳板 MCP 远程调用** | 半支持 | 将游戏 MCP 服务监听 IP 设为 `0.0.0.0` 可直连 `http://<IP>:19133/mcp`，或通过 `mcdk_stdio_bridge --host <远程IP> --port 19133` 接入。<br>**限制**：<br>1. `cpp-mcp` 中 `set_auth_handler` 尚未接线，CORS 默认放行 `*`，无 Bearer Token 与 `Origin` 防 DNS Rebinding 校验；<br>2. 跳板 `ConnectTimeoutSeconds = 1` 跨网易超时，且远端重启游戏或后台会话空闲回收再拉起导致 `Mcp-Session-Id` 失效时无法自动重握手；<br>3. `mcdb_silent_session` 仅能调用本机 `mcdk.exe`，跨机无法隔空启停远端隔离后台会话（`mcdb_python_review` 则属于纯本地离线静态审查，无需走远端）。 |
| **手机真机 / 安卓模拟器跨网调试（PE）** | 已支持 | `nlk.exe` 监听 `0.0.0.0:47120`（仅在存在历史配对设备或主动配对时按需拉起），支持 6 位配对码防爆破与长期设备信任凭据；安卓模拟器自动部署定制隔离版连接器。<br>**限制**：`tcp_transport` 载荷为明文流，跨公网需依赖 Tailscale / ZeroTier 等加密组网；`nl+relay://` 中转层仅保留协议占位。 |

### 2. 流式（Streaming）支持现状

| 模块 | 当前状态 | 最新实现方式与代码核查限制 |
| :--- | :---: | :--- |
| **PE 画面（真机 & 安卓模拟器）** | 实时视频流 | 移动端 / 安卓模拟器硬件编码（`H.265 / H.264 / MJPEG` 三级协商）→ `NLSM / NLSV / NLSE` 分帧多路复用流 → 本地 `NetherLinkStreamServer` WebSocket 二进制直推（零落盘、零 Base64）→ Webview / 独立弹出窗口 WebCodecs 硬件解码（最高 60 FPS），触控拖动与键鼠控制走全双工常驻通道。 |
| **MCP 传输层** | 协议层已流式，工具层按次返回 | 底层实现 `MCP 2025-03-26 Streamable HTTP`（`/mcp`）并兼容 `2024-11-05 SSE`。但 `cpp-mcp` 的 `event_dispatcher` 内部仅使用单个 `std::string message_` 槽位而非队列（并发推送会覆盖丢包），长耗时工具尚未接入 `notifications/progress`，日志仍靠 `read_logs` 游标增量拉取。 |
| **PC 游戏画面** | 原生内嵌 + 单帧截图 | 本机 Windows 默认走 Win32 原生窗口零延迟内嵌；后台或 AI 查看走 `capture_game_window`（WGC / DWM 后台单帧 JPEG 捕获），暂无连续帧编码推流。 |

---

## 二、分阶段演进路线总览

结合 v0.3.0+「极简零配置侧边栏 + 一键部署跳板 + 前后台实例隔离」的设计原则，按**投入产出比**划分为四个阶段：

| 阶段 | 优先级 | 编号 | 事项名称 | 核心收益 | 当前状态 |
| :---: | :---: | :---: | :--- | :--- | :---: |
| **Phase 1** | **P0** | 1 | `Remote-SSH` 宿主环境感知、流隧道转发与弹出视口适配 | 极小改动直接打通 `Remote-SSH` 下真机与安卓模拟器 60 FPS 远程流式调试 | **已完成** |
| **Phase 2** | **P0** | 2 | 游戏 MCP 远程鉴权与 `Origin` 校验 | 堵住非回环监听下的未授权 `execute_code` 与浏览器 DNS Rebinding 风险 | **已完成** |
| **Phase 2** | **P0** | 3 | 跳板 MCP 鉴权透传、弱网超时与会话透明自愈 | 保障跨网稳定性；游戏重启或后台会话回收重开后本地/远程跳板均免重连自愈 | **已完成** |
| **Phase 3** | **P1** | 4 | `cpp-mcp` 事件队列化、长耗时进度通知与异常实时推送 | 消除事件覆盖隐患，利用 Streamable HTTP 推送重载/采样进度与 Python 异常 | **已完成** |
| **Phase 3** | **P1** | 5 | 远端静默游戏会话守护控制面（`mcdk host-daemon`） | 打通跨机 `mcdb_silent_session` 隔空启停与动态端口绑定闭环 | **已完成** |
| **Phase 4** | **P2** | 6 | PC 后台实时视频推流（复用 NetherLink 流协议与播放器） | 同时解锁 `Remote-SSH` PC 实时视口与本机 `--background` AI 静默测试监控小窗 | **已完成** |
| **Phase 4** | **P2** | 7 | 远程 Windows PC 节点原生配对接入（`nlk pc-agent` & 侧边栏图形化接入） | 无需配置 OpenSSH / `Remote-SSH`，像配对手机一样将另一台远程 Windows PC 接入主开发机进行模组同步、隔空启停、实时视频流与全双工键鼠操控 | **已完成** |
| **Phase 4** | **P3** | 8 | NetherLink 传输层会话 AEAD 加密（及可选中转） | 免外部虚拟组网工具即可安全跨公网直连真机（需同步升级连接器 APK） | 按需选做 |

---

## 三、分阶段详细待办清单

### Phase 1（P0）：`Remote-SSH` 宿主适配与 PE / 安卓模拟器流式打通

#### 1. `Remote-SSH` 环境感知、WebSocket 隧道映射与独立弹出视口回退
- **现状问题**：
  - 远程 Windows 扩展宿主满足 `process.platform === 'win32'`，导致 PC 与安卓模拟器误执行远端桌面窗口控制；动态随机流端口未触发 VS Code 端口转发；独立弹出视口在远端服务器盲开浏览器进程。
- **待办工作**：
  - [x] 引入统一的远程宿主判定辅助函数（基于 `Boolean(vscode.env.remoteName)`）：
    - 在 `viewportDock.ts` 中，远程宿主环境下强制关闭本地 Win32 `SetParent` 原生停靠（`isNativeViewportDockSupported = false`）。
    - 在安卓模拟器管理与视口联动中，远程宿主下固定隐藏远端 QEMU 窗口、禁用“弹出为安卓模拟器原生窗口”，统一走 WebSocket 视频流视口。
  - [x] 在 `GameViewportPanel` 下发 `netherlinkStreamEndpoint` 时，若处于远程宿主环境，通过 `await vscode.env.asExternalUri(vscode.Uri.parse('http://127.0.0.1:' + endpoint.port))` 建立端口转发隧道，将转换后的 `http/https` URI 映射为 `ws/wss` 流地址，并动态放宽 Webview CSP 的 `connect-src` 以匹配转发源。
  - [x] 在 `StandaloneMobilePopoutManager.openWindow` 中，检测到远程宿主时跳过远端本机 `msedge.exe / chrome.exe` 子进程拉起，改为将 `/popout` 地址经 `vscode.env.asExternalUri` 转换后通过 `vscode.env.openExternal` 在用户本地电脑浏览器打开独立窗口。
- **涉及文件**：
  - [`src/native/viewportDock.ts`](../src/native/viewportDock.ts)
  - [`src/emulator/manager.ts`](../src/emulator/manager.ts)
  - [`src/emulator/nativeWindow.ts`](../src/emulator/nativeWindow.ts)
  - [`src/netherlink/streamServer.ts`](../src/netherlink/streamServer.ts)
  - [`src/viewport/gameViewportPanel.ts`](../src/viewport/gameViewportPanel.ts)
  - [`src/viewport/standalonePopoutManager.ts`](../src/viewport/standalonePopoutManager.ts)
- **验收标准**：
  - 通过 `Remote-SSH` 连接远端 Windows 主机启动安卓模拟器或连接真机时，本地 VS Code 标签页可直接播放 60 FPS WebCodecs 视频流并响应实时触控/键鼠操作；点击“弹出独立窗口”可在本地电脑打开投屏窗口；本机直连 Windows 行为保持零变化。

---

### Phase 2（P0）：MCP 远程安全底线、弱网容错与会话自愈

> **UI 约束**：遵循 v0.3.0 极简侧边栏设计，**不在主侧边栏重新堆砌 IP / 端口 / Token 表单**，保持本地开箱零配置；远程连接参数通过 `.mcdev.json`、`settingsPanel` 高级配置或跳板 CLI / 环境变量承载。

#### 2. 游戏内置 MCP 服务实装远程鉴权与 `Origin` 校验
- **现状问题**：
  - `libs/cpp-mcp` 中 `set_auth_handler` 未在 HTTP 路由层生效，且 `Options(".*")` 与响应头无条件允许任意 `Origin`；一旦 `server_ip` 绑定 `0.0.0.0`，同网段节点或恶意网页（通过 DNS Rebinding）可无认证调用 `execute_code`。
- **待办工作**：
  - [x] 在 `libs/cpp-mcp/src/mcp_server.cpp` 的 `/mcp`（POST / GET / DELETE）及 `/sse`、`/message` 入口实装：
    - `Origin` 头校验：当请求携带 `Origin` 头时，默认仅允许回环源或显式受信源，阻断浏览器跨域 DNS Rebinding 请求，移除无条件 `Access-Control-Allow-Origin: *`。
    - `auth_handler_` 调用：解析 `Authorization: Bearer <token>` 并执行常量时间比较，校验失败返回 `401 Unauthorized`。
  - [x] 在 `McpServerConfig`（`settings.hpp`）新增可选 `authToken` 字段：
    - 当 `serverIp` 为回环地址（`localhost` / `127.0.0.1` / `::1`）且未配置 `authToken` 时，默认免鉴权，保持现有本地零摩擦体验。
    - 当 `serverIp` 为非回环地址（如 `0.0.0.0`）时强制开启鉴权；若用户未显式配置 `authToken`，启动时自动生成高熵随机 Token 写入会话元数据并在控制台提示。
  - [x] 在 `mcpDeployCore.ts` / `mcpDeployManager.ts` 中，当工作区显式配置了非回环 `server_ip` 或 `auth_token` 时，生成的跳板客户端配置 JSON 自动附带对应参数。
- **涉及文件**：
  - [`native/mcdevtool/libs/cpp-mcp/include/mcp_server.h`](../native/mcdevtool/libs/cpp-mcp/include/mcp_server.h)
  - [`native/mcdevtool/libs/cpp-mcp/src/mcp_server.cpp`](../native/mcdevtool/libs/cpp-mcp/src/mcp_server.cpp)
  - [`native/mcdevtool/tools/mcdk/include/mcdk/settings.hpp`](../native/mcdevtool/tools/mcdk/include/mcdk/settings.hpp)
  - [`native/mcdevtool/tools/mcdk/src/mcp_server.cpp`](../native/mcdevtool/tools/mcdk/src/mcp_server.cpp)
  - [`src/mcp/mcpDeployCore.ts`](../src/mcp/mcpDeployCore.ts)
  - [`src/mcp/mcpDeployManager.ts`](../src/mcp/mcpDeployManager.ts)
- **验收标准**：
  - 监听 `localhost` 时零配置直连完全兼容；监听 `0.0.0.0` 时无 Token 或错误 Token 请求稳定返回 `401`，伪造外部 `Origin` 头请求返回 `403`，携带正确 Bearer Token 的客户端正常调用。

#### 3. 跳板 MCP（`mcdk_stdio_bridge`）鉴权透传、弱网超时与会话透明自愈
- **现状问题**：
  - `McpHttpClient` 不支持携带 `Authorization` 请求头；`mcdk_stdio_bridge` 硬编码 `ConnectTimeoutSeconds = 1`；游戏进程重启或后台会话超时回收再拉起后，旧 `Mcp-Session-Id` 失效会导致当次调用报错或需额外探测。
- **待办工作**：
  - [x] 为 `McpHttpClient::Options` 增加 `authToken`，非空时在 `initialize`、`post`、`close` 请求中统一注入 `Authorization: Bearer <token>`。
  - [x] 为 `mcdk_stdio_bridge` 新增 `--token <token>`（及 `MCDK_MCP_TOKEN` 环境变量）、`--connect-timeout <sec>`、`--request-timeout <sec>` 参数；当 `--host` 为非回环地址且未手动指定超时参数时，默认连接超时由 `1s` 自动放宽至 `5s`。
  - [x] 增强 `GameMcpClient` 会话透明自愈：当 `post` 因旧 `Mcp-Session-Id` 失效收到 HTTP `400` / `404` 或 JSON-RPC 会话不存在错误时，立即丢弃本地缓存的 Session ID，自动重新执行 `initialize` 握手并透明重试当次 `tools/call`。
- **涉及文件**：
  - [`native/mcdevtool/tools/mcdk/include/mcdk/mcp_http_client.hpp`](../native/mcdevtool/tools/mcdk/include/mcdk/mcp_http_client.hpp)
  - [`native/mcdevtool/tools/mcdk/src/mcp_http_client.cpp`](../native/mcdevtool/tools/mcdk/src/mcp_http_client.cpp)
  - [`native/mcdevtool/tools/mcdk_stdio_bridge/main.cpp`](../native/mcdevtool/tools/mcdk_stdio_bridge/main.cpp)
- **验收标准**：
  - 模拟 `100ms~300ms` 跨网延迟及中途重启游戏进程，AI 客户端通过跳板发起的下一次工具调用无需人工干预即可一次性自愈返回正确结果。

---

### Phase 3（P1）：MCP 流式通知队列与跨机静默会话控制面

#### 4. `cpp-mcp` 事件队列化改造、长耗时进度通知与异常实时推送
- **现状问题**：
  - `mcp_server.h` 中的 `event_dispatcher` 仅用单个 `std::string message_` 保存待发事件，连续调用 `send_event` 会在消费线程唤醒前覆盖前一条消息；长耗时工具阻塞期间客户端无进度反馈。
- **待办工作**：
  - [x] 将 `mcp::event_dispatcher` 内部缓冲区升级为带上限保护的 `std::deque<std::string>` 线程安全队列，支持单次唤醒批量排空写出，彻底消除并发丢包。
  - [x] 为 `reload_game`（尤其 `reload_addons=true`）、`mc_profiler` 采样等长耗时工具透传请求 `_meta.progressToken`，分段下发 MCP 标准 `notifications/progress`。
  - [x] 支持按会话开启游戏内 Python Traceback 实时异常推送（`notifications/message`），并在 `McpHttpClient` / `mcdk_stdio_bridge` 建立 Streamable HTTP `GET /mcp` 下行事件流监听，实时转发至跳板 `stdout`。
- **涉及文件**：
  - [`native/mcdevtool/libs/cpp-mcp/include/mcp_server.h`](../native/mcdevtool/libs/cpp-mcp/include/mcp_server.h)
  - [`native/mcdevtool/libs/cpp-mcp/src/mcp_server.cpp`](../native/mcdevtool/libs/cpp-mcp/src/mcp_server.cpp)
  - [`native/mcdevtool/tools/mcdk/src/mcp_server.cpp`](../native/mcdevtool/tools/mcdk/src/mcp_server.cpp)
  - [`native/mcdevtool/tools/mcdk/src/mcp_http_client.cpp`](../native/mcdevtool/tools/mcdk/src/mcp_http_client.cpp)
  - [`native/mcdevtool/tools/mcdk_stdio_bridge/main.cpp`](../native/mcdevtool/tools/mcdk_stdio_bridge/main.cpp)
- **验收标准**：
  - 高频并发推送 100+ 条通知无丢包乱序；携带 `progressToken` 调用长耗时工具可连续收到分段进度事件，未携带 `progressToken` 的客户端完全兼容。

#### 5. 远端静默游戏会话守护控制面（`mcdk host-daemon`）
- **现状问题**：
  - `mcdb_silent_session` 目前强依赖在跳板同机通过进程调用 `mcdk.exe run --background --detach --reuse` 并读取本地会话文件；跨机模式下无法隔空拉起或回收远端后台游戏会话。
- **待办工作**：
  - [x] 在 `mcdk.exe` 新增轻量守护模式（如 `mcdk host-daemon --host <ip> --port <port> --allow-root <dir> --token <token>`），复用现有隔离 Lane、`--background` 与 `--idle-timeout` 机制，暴露受 Bearer Token 与目录白名单保护的 `session/start`、`session/stop`、`session/status`、`session/list` 接口。
  - [x] 在 `mcdk_stdio_bridge` 中识别远端模式（`--host` 非回环地址）：`mcdb_python_review` 继续在本地工作区源码上直接运行离线 AST 诊断，而 `mcdb_silent_session` 自动路由至远端 `host-daemon` 并动态绑定远端分配的会话 MCP 端口。
- **涉及文件**：
  - [`native/mcdevtool/tools/mcdk/src/runtime/session.cpp`](../native/mcdevtool/tools/mcdk/src/runtime/session.cpp)
  - [`native/mcdevtool/tools/mcdk_stdio_bridge/main.cpp`](../native/mcdevtool/tools/mcdk_stdio_bridge/main.cpp)
- **验收标准**：
  - 远端机器仅启动 `mcdk host-daemon` 时，本地 AI 可通过跳板调用 `mcdb_silent_session` 隔空拉起远端静默后台游戏、执行热重载与自动化验证，并在测试结束后或空闲超时后干净回收远端进程。

---

### Phase 4（P2 / P3）：PC 后台实时视频推流与手机端公网链路加密

#### 6. PC 后台捕获实时编码推流（统一接入 NetherLink 流协议与播放器）
- **适用场景与边界**：
  - **核心场景**：① Mac / Linux / 轻薄本通过 `Remote-SSH` 连接远程 Windows 开发 PC 模组时的实时画面与键鼠交互；② 本机 AI 执行 `--background` 静默后台测试时的无焦点干扰实时监控小窗。
  - **边界说明**：本机 Windows 常规前台开发继续默认使用现有 Win32 原生窗口挂载（零编码开销、零延迟、无 Windows 11 WGC 黄色捕获指示边框）。视频捕获会话严格按需启停——无人打开流视口时零后台采集开销。
- **待办工作**：
  - [x] 在 `native/mcdevtool` 现有 WGC / DWM 后台窗口捕获底座（见 `window-capture.md`）上，通过 `mcdk-api.dll` 扩展按需启停的无落盘连续帧采集与静默 `post` 键鼠投递接口，直接打包为与 NetherLink 同构的 `NLSM / NLSV / NLSE` 二进制流帧。
  - [x] 复用扩展宿主侧现有的 `NetherLinkStreamServer`、`StandaloneMobilePopoutManager` 与前端 `netherlinkStreamPlayer.ts` WebCodecs 播放器接入 PC 视频流源，消除重复造轮子。
  - [x] 在 `GameViewportPanel` 中，当处于 `Remote-SSH` 环境时自动切换为流式视口，并将前端键鼠输入映射至静默 `post` 输入通道。
- **涉及文件**：
  - [`native/mcdevtool/docs/window-capture.md`](../native/mcdevtool/docs/window-capture.md)
  - [`src/netherlink/streamServer.ts`](../src/netherlink/streamServer.ts)
  - [`src/viewport/gameViewportPanel.ts`](../src/viewport/gameViewportPanel.ts)
  - [`src/viewport/standalonePopoutManager.ts`](../src/viewport/standalonePopoutManager.ts)
  - [`webview/src/utils/netherlinkStreamPlayer.ts`](../webview/src/utils/netherlinkStreamPlayer.ts)
- **验收标准**：
  - `Remote-SSH` 下启动 PC 游戏或本机查看后台静默会话时，可在标签页/弹出窗口流畅观看实时画面并进行基础交互；关闭流视口后立即释放 WGC 捕获会话；本机常规 PC 运行仍默认走原生窗口内嵌。

#### 7. 远程 Windows PC 节点原生配对接入（`nlk pc-agent` & 侧边栏图形化接入）
- **适用场景与核心价值**：
  - 用户在本机保留完整工作区与编辑器环境（不依赖在远程机器配置 Windows OpenSSH Server 或通过 `Remote-SSH` 切换整个 VS Code 工作区），像添加手机设备一样，直接将局域网或 Tailscale 异地网络中的另一台远程 Windows PC 配对接入主开发机的「设备配对管理」列表。
- **已落地工作**：
  - [x] 在 `native/netherlink`（`nl_host_core` + `nlk.exe`）实现独立的 Windows 远程受控端服务 `PcAgentDaemon` 与 CLI 子命令 `nlk pc-agent [status|pair|start|stop|reconnect|disconnect|run]`，状态目录独立隔离于 `%LOCALAPPDATA%\MCDevBench\RemotePcAgent`。
  - [x] 扩展 NetherLink 握手与信任记录 `platform: "windows_pc"`，主开发机自动将其识别为远程 PC 设备（桌面电脑图标、跳过 Android APK 更新检查与 ADB 卸载）。
  - [x] 在受控端复用 `ModStore` Zstd 增量包同步、同目录 `mcdk.exe --background` 托管会话（支持 `game.launch`、`game.stop`、`game.reload`、`game.exec`、`logs`）以及 `mcdk-api.dll` WGC/DWM 后台实时 MJPEG `screen.stream` 推流与静默键鼠投递。
  - [x] 在 MCDevBench 侧边栏「设备配对管理」新增 **「作为远程 PC 接入」** 图形化卡片与主开发机 **「复制远程 PC 配对链接」** 按钮，并在游戏视口（`GameViewportApp.tsx`）中为远程 PC 标签页启用常驻流连续键盘按下/抬起（`WASD`、`Space`、`Shift`、`Ctrl`、`E`、`1~9`、`Esc` 等）与鼠标拖动控制。
- **涉及文件**：
  - [`native/netherlink/src/host/core/include/netherlink/host/pc_agent_daemon.hpp`](../native/netherlink/src/host/core/include/netherlink/host/pc_agent_daemon.hpp)
  - [`native/netherlink/src/host/core/src/pc_agent_daemon.cpp`](../native/netherlink/src/host/core/src/pc_agent_daemon.cpp)
  - [`native/netherlink/src/host/cli/src/pc_agent_commands.cpp`](../native/netherlink/src/host/cli/src/pc_agent_commands.cpp)
  - [`native/netherlink/tests/pc_agent_tests.cpp`](../native/netherlink/tests/pc_agent_tests.cpp)
  - [`src/netherlink/manager.ts`](../src/netherlink/manager.ts)
  - [`webview/src/components/NetherLinkSection.tsx`](../webview/src/components/NetherLinkSection.tsx)
  - [`webview/src/GameViewportApp.tsx`](../webview/src/GameViewportApp.tsx)

#### 8. NetherLink（`nlk`）传输层会话 AEAD 加密（及可选中转）
- **适用场景与取舍**：
  - 局域网 / USB 物理隔离及 Tailscale / ZeroTier 虚拟组网场景已具备链路安全；本项仅针对**裸公网端口映射直连真机**场景，且涉及 C++ `nlk` 与 Android 连接器 APK（`NetherLink-MCDK-*.apk`）双端协议升级与向下兼容握手，因此排在最后按需推进。
- **待办工作**：
  - [ ] 在 `IByteStream` / `tcp_transport` 握手阶段引入基于配对长期密钥派生的会话加密层（如分帧 `ChaCha20-Poly1305` AEAD），同时协商协议版本以向下兼容旧版连接器提示升级。
  - [ ] *（可选）* 若未来存在无公网 IP 且无法安装虚拟组网工具的异地真机调试刚需，再按预留的 `ReservedRelayTransport` 接口实现 `nl+relay://` 中转服务。
- **涉及文件**：
  - [`native/netherlink/src/host/core/src/device_hub.cpp`](../native/netherlink/src/host/core/src/device_hub.cpp)
  - [`native/netherlink/src/link/src/transport/tcp/tcp_transport.cpp`](../native/netherlink/src/link/src/transport/tcp/tcp_transport.cpp)
  - [`native/netherlink/src/link/src/transport/relay/reserved_relay_transport.cpp`](../native/netherlink/src/link/src/transport/relay/reserved_relay_transport.cpp)
- **验收标准**：
  - 抓包验证 `47120` 端口握手后的 RPC 指令、模组文件同步块与视频帧载荷均为密文，60 FPS 投屏延迟与吞吐无明显退化，旧版连接器连接时能收到明确的版本不匹配升级提示。
