# MCDevBench

**MCDevBench** 是面向网易《我的世界》（基岩版 ModSDK / Addon）开发者的**多平台一体化 VS Code 研发工作台**。它将本地 PC 免启动器运行、PE 跨端实机/转译/模拟器测试、内嵌高清游戏视口、双端增量热重载、Python 断点与实时控制台、JsonUI 节点树检视、CPU/内存/原生性能剖析、低配移动设备模拟以及 AI MCP 调试桥统一整合在 VS Code 内，无需在多个外部工具之间来回切换。

---

## 功能速览

| 模块 | 核心能力 |
| --- | --- |
| **多端一键运行** | 本地 PC（ModPC）、Win64 APK 动态转译器（免模拟器直跑 PE）、无壳安卓模拟器（Android 15）、安卓真机（USB / 无线）、远程 Windows PC 节点 |
| **内嵌高清视口** | 本地窗口无边框内嵌与跨端 `H.265 / H.264 / MJPEG` 高帧率低延迟投屏合一，支持 `Auto` 自适应及 `360P ~ 2K` 多档分辨率、独立窗口弹出与 Remote-SSH 转发 |
| **热重载与配置** | 脚本、UI、着色器、材质、粒子及跨端模组保存自动增量同步热更；图形化编辑 `.mcdev.json`、皮肤预览、窗口比例预设与 `level.dat` 世界规则 |
| **游戏与 UI 调试** | `ptvsd` 多端断点调试、客户端/服务端实时 Python 代码执行、项目快捷调试函数管理、JsonUI 实时控件树检视与游戏内点选/布局透视 |
| **性能剖析与限流** | Python CPU 热点采样、Python 内存分配基线对比、Tracy 原生性能区间采样（支持导出 Markdown / SVG 报告）、低配机 CPU/GPU/内存/IO 算力限制器、Python 静态代码诊断 |
| **日志与 AI 协同** | 多实例分流彩色日志、引擎刷屏噪声与离线伪报错实时无损过滤；一键部署静默跳板 MCP（后台操控不抢占物理键鼠焦点），无缝对接 AI 编程助手 |

---

## 核心功能详解

### 1. 五类运行目标一键直达（PC + PE 全场景覆盖）
- **本地 PC（ModPC）免启动器秒开**：自动探测本机 MCStudio 开发包路径（支持定时与下拉框内一键检查 PC 开发包版本更新），自动创建并挂载测试存档，支持多开实例目录隔离与快捷重进存档。
- **Win64 APK 动态转译器（免模拟器直跑 PE 游戏）**：无需开启虚拟机，直接在 Windows x64 上动态转译运行 ARM64 PE 开发者测试包；内置 **「虚拟内存映射」**、**「多路并行」** 与 **「单路兼容」** 三款转译引擎（附带多维对比说明面板），三引擎零拷贝共享同一沙盒、模组与测试存档，离线时点击「运行游戏 (PE)」即可一键自动拉起进世界。
- **按需部署无壳安卓模拟器**：免安装 Android Studio、零商业广告，支持一键多线程断点续传部署 Google 官方 Android Emulator 与 Android 15 系统镜像（或零下载复用本机已有 Android SDK），支持切换低/中/高配机型档位、无黑窗后台驻留、开机自动静默配对连接器及测试存档损坏自愈。
- **安卓真机无线 / USB 高速联调**：配套独立包名现代明暗双色连接器 `MCDevBench`（`dev.mcdevbench.app`），支持面板内矢量二维码扫码、6 位配对码、加密配对链接或 USB 数据线自动隧道接入，基于 Zstd 毫秒级增量同步模组改动。
- **远程 Windows PC 设备接入**：支持将局域网或异地组网（Tailscale / ZeroTier 等）中的另一台 Windows 电脑作为受控测试节点接入主开发机，远程同步模组、托管运行游戏并实时回传画面操控。

### 2. 统一「Minecraft 游戏」内嵌视口与全双工操控
- **单标签页多实例汇聚**：将本地 PC 原生游戏窗口与所有 PE 真机、动态转译器、安卓模拟器、远程 PC 画面统一收纳至 VS Code 编辑器标签页（自动按 `<模组名> #1`、`#2` 编号），并支持随时一键弹出为独立桌面窗口或重新嵌入标签页。
- **硬件编解码与物理像素 `1:1` 高清直出**：安卓设备支持 `Auto / MJPEG / H.264 / H.265` 多编码模式协商；动态转译器支持跟随标签页物理像素（含高分屏 DPI）实时 `1:1` 重绘直出；每台设备可独立保存编码模式、帧率（`Auto`、`15FPS`、`24FPS`、`30FPS`、`60FPS`）与分辨率档位（`Auto`、`360P`、`540P`、`720P`、`1080P`、`1440P-2K`、`2160P-4K`，超出设备原生分辨率时自动以设备最高分辨率为准）。
- **低延迟触控与键鼠映射**：跨端视口内置常驻低延迟控制通道，支持鼠标点击/实时拖拽/长按直达触屏，以及键盘 `WASD` 移动、`Space` 跳跃、方向键转视角、`E` 背包、`Esc` 返回等标准键鼠操作。

### 3. 可视化项目配置与 PC / PE 双端实时热重载
- **全品类双端同步热重载**：支持 Python 脚本、JsonUI 界面、GLSL 着色器、材质、粒子以及跨端模组保存时自动增量同步热更；支持自定义全局重载快捷键（默认 `R`），按下快捷键或点击手动「热重载」按钮即可同时刷新运行中的 PC 实例与在线 PE 设备。
- **零手写 JSON 配置体验**：侧边栏图形化管理附加包加载目录、玩家昵称与皮肤实时预览、窗口置顶/无边框/透明度、手机全面屏窗口比例预设（`19.5:9` / `20:9` / `720p` / `1080p`）、基岩版完整世界规则（原子化直写 `level.dat`）与实验性玩法开关；配置存储内置版本指纹隔离，跨版本自动无损升级。

### 4. 全栈游戏与 UI 调试工作台
- **Python 断点调试与双端实时执行**：支持启动或附加 `ptvsd` 多客户端断点调试；在「代码执行」面板中可随时向运行中的**客户端**或**服务端**发送并执行 Python 代码、查看返回值与标准输出。
- **项目快捷调试函数**：自动扫描 `modMain.py` 所属包下的顶层 Python 函数，支持配置「固定值 / 可选默认值 / 每次必填」三类参数规则并持久化保存，日常测试复杂业务逻辑只需一键触发。
- **JsonUI 实时节点树调试器**：实时拉取并展开当前游戏界面的完整 UI 控件树，查看任意节点的运行时尺寸、相对/全局坐标、层级、文本属性、控件状态与数据绑定（PropertyBag），支持一键显隐节点以及开启游戏内 **控件点选** 与 **布局透视** 描边模式。

### 5. 多维性能剖析、低配机模拟与静态代码诊断
- **Python CPU 性能采样**：支持按客户端/服务端/全部以及 `CPU` / `WALL` 时钟采集热点函数自身耗时与总耗时分布，检视上下级调用链，双击函数名直达项目源码，并支持一键生成 Markdown 报告与 SVG 可视化火焰图。
- **Python 内存分配追踪**：支持建立内存基线并对比保留内存净增长与块数变化，定位高频内存分配热点及完整调用栈，辅助排查模组内存泄漏。
- **Native (Tracy) 原生性能采样**：自动探测游戏进程 Tracy 端点，采集引擎原生性能区间耗时指标与线程调用树，支持保存采样文件与可视化报告。
- **低配移动设备性能限制器**：实时监控 PC 游戏、APK 动态转译器与安卓模拟器进程的 CPU、GPU、独占内存与磁盘 IO；提供「极低端移动设备」、「低端机 / iOS 2GB」、「中端移动设备」一键预设，并支持分项限制 CPU 亲和性比例、OpenGL GPU 帧耗时模拟、Win32 Job 物理内存上限与低速闪存 IO 优先级。
- **Python 静态代码诊断**：内置 ModSDK Python 静态审查卡片，一键扫描项目代码规范与常见 API 隐患，点击报告项直接跳转对应文件与行号。

### 6. 多实例纯净日志中心与 AI 智能体 MCP 调试桥
- **实时无损日志过滤**：替代传统终端，按运行实例分标签高亮展示双端输出；内置 36 条 PC/PE 引擎刷屏噪声规则与离线组件伪 `Traceback` 整块净化逻辑，支持**无需重启游戏毫秒级切换过滤开关**、折叠系统日志、仅看错误、关键词搜索、一键复制与清空缓存日志。
- **AI 编程助手 MCP 一键接入**：内置「跳板 MCP」一键部署与配置预览复制，提供静默后台会话启动、日志检索、游戏截图、后台无感键鼠操控（不抢占开发者前台窗口与鼠标焦点）与 Python 实机代码执行能力，让 AI 助手能够闭环完成模组编写与进档自测。

---

## 安装与构建

### 方式一：直接安装发布版（推荐）
1. 前往 [GitHub Releases](https://github.com/Yolkcookie/MCDevBench/releases) 或 [Gitee Releases](https://gitee.com/Yolkcookie/mcdev-bench/releases) 下载最新版本的 **`MCDevBench-<版本>.vsix`**（跨端真机调试可一并下载同版本的 **`MCDevBench-<版本>.apk`**，或在扩展侧边栏「设备配对管理」内直接导出连接器 APK）。
2. 在 VS Code 扩展面板右上角点击 `...` → **从 VSIX 安装...**（`Extensions: Install from VSIX...`），选择 `.vsix` 文件安装后执行 `Developer: Reload Window` 重载窗口即可使用。

### 方式二：从源码编译构建
环境要求：Windows 10/11 x64、Node.js 18+、Python 3、Visual Studio 2022（含 C++ x64 工具链、CMake 与 Ninja）；若需重编安卓连接器 APK 另需 JDK 17 与 Android SDK/NDK。

```powershell
# 1. 安装依赖（根目录与 webview 子目录）
npm.cmd install
cd webview; npm.cmd install; cd ..

# 2. （可选）重新编译 C++ 原生工具链与连接器 APK 并运行测试
npm.cmd run mcdk:test
npm.cmd run nlk:test
npm.cmd run nlk:apk

# 3. 运行宿主全量单元测试
npm.cmd run test:host-bridge

# 4. 编译前后端、打包 VSIX 并自动覆盖安装到本地 VS Code
npm.cmd run build:install
```

---

## 仓库目录结构

- `src/`、`webview/`：VS Code 扩展宿主（TypeScript）与侧边栏 / 游戏视口 / 调试器前端（React + Vite）
- `native/mcdevtool/`：底层 C++ 核心与 `mcdk.exe` / `mcdk-api.dll` / `mcdev-lane-shim.dll` / `mcdk_stdio_bridge.exe` 源码
- `native/netherlink/`：跨端联机与远程 PC 调试桥 `nlk.exe`、Win64 APK 动态转译宿主 `nl_apk_host.exe`（C++20）及安卓连接器 `MCDevBench`（Android / JNI）源码
- `native/nemc-dev-runner/`：动态转译器「虚拟内存映射」引擎 `nemc-dev-runner.exe`（C++20）源码
- `native/tracy-bridge/`：Tracy 原生性能采样桥接组件源码
- `bin/`：随 VSIX 打包分发的编译产物（`bin/native/windows/x64/` 原生组件与 `bin/android/MCDevBench-1.6.1.apk`）

---

## 开源协议与上游致谢

仓库完整许可证与第三方组件清单详见 [LICENSE](./LICENSE) 与 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)：
- VS Code 扩展宿主与前端部分遵循 **MIT License**；
- `native/mcdevtool` 与 `native/netherlink` 原生工具链部分遵循 **BSD 3-Clause License**；
- `native/nemc-dev-runner`（「虚拟内存映射」转译引擎）部分遵循 **Apache License 2.0**。

本项目基于以下优秀开源项目深度整合与扩展演进，特此致谢：
- **[GitHub-Zero123/MCDevTool](https://github.com/GitHub-Zero123/MCDevTool) & [Dofes/mcdev-tools](https://github.com/Dofes/mcdev-tools)**（作者：**Zero123** & **Dofes**，BSD-3-Clause / MIT）：ModPC 免启动器测试世界运行、附加包挂载、实时热重载、MCP 调试核心（`mcdk`）与 VS Code 扩展宿主基础
- **[GitHub-Zero123/NetherLink](https://github.com/GitHub-Zero123/NetherLink)**（作者：**Zero123**，BSD-3-Clause）：跨端增量同步、触控输入模拟、Win64 APK 动态转译宿主与远程调试桥（`nlk` + `nl_apk_host` + Android 客户端）
- **[etrnex-studio/NEMC-Dev-Runner](https://github.com/etrnex-studio/NEMC-Dev-Runner)**（作者：**etrnex-studio**，Apache-2.0）：动态转译器「虚拟内存映射」转译引擎核心（以及 [nemc-devpack-update](https://github.com/etrnex-studio/nemc-devpack-update) PC 开发包版本元数据支持）
- **[GitHub-Zero123/mc-perf-limiter](https://github.com/GitHub-Zero123/mc-perf-limiter)**（作者：**Zero123**，MIT）：CPU 亲和性、OpenGL GPU 算力自旋、Win32 Job 内存上限与低速 IO 低配设备模拟核心
- **[GitHub-Zero123/mcdk-assistant](https://github.com/GitHub-Zero123/mcdk-assistant)**（作者：**Zero123**）& **[Dofes/mcpdb](https://github.com/Dofes/mcpdb)**（作者：**Dofes**，MIT）：ModSDK Python 静态代码诊断与断点调试组件支持
- **[RoutineMiku/apkstart](https://github.com/RoutineMiku/apkstart)**（作者：**RoutineMiku**，MIT）：无壳安卓模拟器自举、4KB ext4 数据盘初始化与窗口压制机制参考
