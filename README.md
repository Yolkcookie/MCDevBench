# MCDevBench (PC + PE 多平台一体化研发工作台)

> [!IMPORTANT]
> **更名与全新品牌升级声明（v0.3.0 起）**  
> 本仓库原二次定制版 **`MC Dev Tools`** 扩展与配套手机连接器 **`NetherLink MCDK`** 现已正式统一更名，并深度重构整合为全新面貌的多平台研发工作台 —— **`MCDevBench`**！
> - **手机端连接器全面升级为 VS Code 同款现代明暗双色界面**：配套连接器升级为独立包名版 `MCDevBench-1.0.0.apk`（`dev.mcdevbench.app`，与原有 NetherLink 完全独立并存不冲突，支持跟随系统切换明亮/暗黑模式）；
> - **旧版自动检测与平滑迁移**：已安装旧版 `v0.2.x` 的用户升级后将自动收到迁移引导，USB 连接旧版连接器时支持自动热升级，Wi-Fi 连接旧版时提供一键更新入口。

> **上游致谢与血缘说明**  
> 基于 MCDevTool、NetherLink 与 NEMC-Dev-Runner 深度整合的网易我的世界 PC/PE 多平台一体化 VS Code 研发工作台（完整保留各上游项目的 MIT / BSD 3-Clause / Apache-2.0 开源协议）：
> - **[GitHub-Zero123/MCDevTool](https://github.com/GitHub-Zero123/MCDevTool) & [Dofes/mcdev-tools](https://github.com/Dofes/mcdev-tools)**（作者：**Zero123** & **Dofes**，BSD-3-Clause / MIT）：本地 ModPC 免启动器测试世界生成、附加包挂载、实时热重载、MCP 调试核心（`mcdk`）及 VS Code 扩展宿主
> - **[GitHub-Zero123/NetherLink](https://github.com/GitHub-Zero123/NetherLink)**（作者：**Zero123**，BSD-3-Clause）：安卓真机、模拟器与 Win64 APK 动态转译器跨端联机同步、触控输入模拟及远程调试桥（`nlk` + `nl_apk_host` + Android 客户端）
> - **[etrnex-studio/NEMC-Dev-Runner](https://github.com/etrnex-studio/NEMC-Dev-Runner)**（作者：**etrnex-studio**，Apache-2.0）：动态转译器「虚拟内存映射」转译引擎核心（47 位直通虚拟内存寻址 + ANGLE D3D11 / 原生桌面 WGL OpenGL 3.3+ 双图形后端，以及 [nemc-devpack-update](https://github.com/etrnex-studio/nemc-devpack-update) PC 开发包版本索引支持）
> - **[GitHub-Zero123/mc-perf-limiter](https://github.com/GitHub-Zero123/mc-perf-limiter)**（作者：**Zero123**，MIT）：CPU 核心亲和性、OpenGL GPU 算力自旋注入、Win32 Job 内存上限与磁盘 IO 优先级低配设备模拟核心
> - **[GitHub-Zero123/mcdk-assistant](https://github.com/GitHub-Zero123/mcdk-assistant)**（作者：**Zero123**）：ModSDK Python 静态代码诊断支持
> - **[RoutineMiku/apkstart](https://github.com/RoutineMiku/apkstart)**（作者：**RoutineMiku**，MIT）：无壳安卓模拟器自举、4KB FBE ext4 数据盘生成与窗口压制机制参考

---

## 核心整合与定制特性

### 1. PC / PE 双端并排一键启动与统一多实例游戏标签页
- **顶部双端启动栏**：左侧 **`运行游戏 (PC)`** 直接拉起本地 ModPC 测试世界，右侧 **`运行游戏 (PE)`** 一键同步当前工作区模组并拉起安卓真机或电脑模拟器中的《我的世界测试版》。
- **统一「Minecraft 游戏」内嵌标签页**：
  - 将本地电脑游戏窗口（无边框原生嵌入）与手机跨端实时画面统一合并至同一个编辑器标签页中，支持多开实例自动按 `<模组名> #1`、`#2` 编号并区分电脑/手机图标；
  - **超低延迟硬件视频流实时投屏**：安卓端内置三缓冲重叠采集与 SoC 0 缓冲硬件编码流水线，配合桌面端 Chromium WebCodecs 硬件解码实现 **`H.265 (HEVC) → H.264 (AVC) → MJPEG` 三级自动协商或手动切换**（Wi-Fi 默认 35 FPS / USB 隧道默认 50 FPS，支持最高 60 FPS 动态调节，零磁盘落盘）；
  - 跨端标签页支持**全双工实时触控拖动与常驻低延迟键鼠操控通道**（鼠标按下/实时拖动/长按毫秒级直达手机触屏，无滞后轨迹线；键盘 `WASD` 移动、`Space` 跳跃、`方向键` 转视角、`E` 背包、`Esc` 返回），并带有右侧可折叠的 **手机 UI 控件树检视高亮** 与 **客户端/服务端双端 Python 实时控制台**。

### 2. 无弹窗面板内嵌设备配对管理与隔离定制版连接器自动入列
- 在 **「开发调试 → 设备配对管理」** 卡片内直接渲染高清矢量 `<svg>` 配对二维码（悬浮刷新）与 6 位配对码，彻底移除独立桌面配对弹窗；
- **独立包名版现代连接器 `MCDevBench`（`dev.mcdevbench.app` / 默认端口 `47120` / 专属签名）**：采用与 VS Code 扩展完全一致的现代扁平界面设计（支持跟随系统、明亮模式与暗黑模式），与官方原版 `NetherLink` 完全隔离、互不冲突，可同时并存安装；
- **检测到连接器自动添加到设备列表 & 旧版自动升级 & 删除自动卸载**：无论是安卓模拟器还是已开启 USB 调试的安卓真机，检测到安装 `MCDevBench-1.0.0.apk` 后自动在后台静默配对并添加到设备列表（检测到旧版连接器自动热升级或提示更新）；在设备列表中点击删除设备时自动通过 ADB 卸载连接器；
- **双端内置版本管理中心与 PC 开发包更新检查**：VS Code 扩展与手机端连接器设置页均内置 **在线检查更新（GitHub Releases）**、**恢复默认设置**、**关于 MCDevBench** 与 **完整开源许可阅读器**；PC 启动路径下拉框支持定时与手动一键检查 PC 开发包更新；
- 支持多台真机、动态转译器、安卓模拟器与远程 PC 拖拽排序切换选择，单设备独立配置视频编码模式（`Auto / H.265 / H.264 / MJPEG`）、目标帧率（`Auto / 60 / 45 / 30 / 15 FPS`）与分辨率（`Auto / 2K / 1080P / 720P / 540P / 360P`），以及下拉框内一键快捷停止运行中的转译器或模拟器。

### 3. 单一 `"mcdev-bench"` 指纹键隔离架构、跨版本自动升级与双端合并热重载
- **默认全开自动热重载**：`脚本`、`UI界面`、`着色器`、`材质`、`粒子`、`跨端增量同步` 6 项默认开箱即用；
- **指纹键嵌套隔离与跨版本无损升级（`mcfp2`）**：全局设置 `"mcdev-bench"`（自动校验迁移旧 `"mcdev-tools"` 指纹块并保护无指纹原生 MCDK 配置）与项目 `.mcdev.json` 统一采用 `"{指纹}": { ...配置项 }` 嵌套命名空间结构（指纹内置魔改分支指纹段、加密版本号与防伪签名）——版本号更新时自动将旧数据升级写入新指纹键后再移除旧指纹键，并通过编译期强制校验确保衍生魔改分支使用独立指纹段、互不覆盖冲突；
- **全局重载按键即按即存 & 双端合并触发**：默认回显内置脚本重载键 **`R (82)`**，按下快捷键或点击右侧手动「热重载」按钮，自动同时对运行中的 PC 实例与在线 PE 设备执行对应热更新。

### 4. 内置运行日志面板与实时无损日志过滤器
- 替代传统底部终端，按实例标签分流展示 PC / PE 双端彩色日志（双端系统生命周期日志统一为 `[MCDK] [Game]` / `[HotReload]` 规范格式）；
- **内置 36 条 PC/PE 引擎刷屏噪声规则 + 离线内置组件伪 `Traceback` 整块净化**：精准剔除 `[INFO/DEBUG][Developer]`、`[INFO/DEBUG][Engine]`、Safaia `RN Call/Return`、`JankDetector` 及宠物/会员/图鉴等离线伪报错堆栈，同时 100% 完整保留模组业务输出、UI/自定义着色器错误与用户代码的真实异常堆栈；
- 工具栏配备 **隐藏系统日志开关**、**日志过滤器实时开关（漏斗图标，无需重启游戏即可毫秒级无损展开/隐藏被过滤的原始引擎日志）**、**仅看错误**、**复制/清空**、**PE 刷新画面** 与 **重进存档** 按钮。

### 5. Win64 APK 动态转译器、安卓模拟器与低配移动设备性能限制器
- **APK 动态转译器（免模拟器直跑 PE 游戏 · 三引擎零拷贝共享存档）**：原生集成 Win64 ARM64→x64 动态二进制转译器，提供 **「双路并行」**、**「单路兼容」** 与 **「虚拟内存映射」**（基于 `NEMC-Dev-Runner`）三种转译引擎并附带多维对比说明卡片，支持内嵌标签页 `1:1` 物理像素高清直出与离线一键自动拉起进世界；
- **安卓模拟器（免安装 Android Studio / 零商业广告）**：在侧边栏「设备配对管理 → 添加模拟器」面板内支持一键多线程断点续传部署 Google 官方 Android Emulator + Android 15（`android_15`，ARM64 转译）系统镜像（自动裁剪异构 QEMU 冗余省 ~400 MB，或直接指向本机已有 Android SDK 零下载复用），原生 C++ 压制控制台黑窗与工具栏、支持屏幕外保活 VSYNC 后台静默驻留、开机自动装入 `MCDevBench` 连接器并静默入列为 `Android 15`；
- **原生性能限制器（低配设备模拟）**：在「游戏调试」工作台内置 **性能限制** 标签页，实时监控 PC 游戏、APK 动态转译器与安卓模拟器进程的 CPU / GPU / 独占内存 / 磁盘 IO，支持一键套用「极低端移动设备 / iOS 2GB 低内存 / 中端机」预设，或分项精细调节 CPU 算力比例、OpenGL GPU 渲染算力模拟、内存上限与低速闪存 IO。

### 6. 零配置世界规则、单卡片代码诊断与性能剖析
- 支持完整基岩版世界规则写入 `level.dat`、手机全面屏窗口比例预设（`19.5:9` / `20:9` / `720p` / `1080p`）、官方 `ptvsd` 多客户端断点调试、单卡片内联 Python 代码静态诊断，以及游戏调试器（UI 树检视、Python CPU/内存剖析与 Tracy 原生性能采样）。

---

## 目录结构

- `src/`、`webview/`：VS Code 扩展宿主（TypeScript）与侧边栏 / 游戏视口 / 调试器前端（React + Vite）
- `native/mcdevtool/`：底层 C++ 核心与 `mcdk.exe` / `mcdk-api.dll` / `mcdev-lane-shim.dll` 源码
- `native/netherlink/`：跨端联机调试桥 `nlk.exe`、Win64 APK 动态转译宿主 `nl_apk_host.exe`（C++20）及安卓端 `MCDevBench`（Android / JNI）源码
- `native/nemc-dev-runner/`：动态转译器「虚拟内存映射」引擎 `nemc-dev-runner.exe`（C++20）源码
- `native/tracy-bridge/`：Tracy 原生性能采样桥接组件源码
- `bin/`：随 VSIX 打包分发的编译产物（`bin/native/windows/x64/mcdk.exe`、`nlk.exe`、`nl_apk_host.exe`、`nemc-dev-runner.exe`、`mcdk-api.dll`、`gpu_hook.dll` 及 `bin/android/MCDevBench-1.0.0.apk` 等）

---

## 从源码构建与本地安装

环境要求：Windows 10/11 x64、Node.js 18+、Python 3、Visual Studio 2022（含 C++ x64 工具链、CMake 与 Ninja）；若需重编安卓 APK 另需 JDK 17 与 Android SDK/NDK。

```powershell
# 1. 安装依赖（根目录与 webview 子目录）
npm.cmd install
cd webview; npm.cmd install; cd ..

# 2. （可选）重新编译 C++ 原生工具链并运行 CTest 测试
npm.cmd run mcdk:test
npm.cmd run nlk:test

# 3. 运行宿主全量单元测试
npm.cmd run test:host-bridge

# 4. 编译前后端、打包 VSIX 并自动覆盖安装到本地 VS Code
npm.cmd run build:install
```

安装完成后，在 VS Code 中执行 **`Developer: Reload Window`**（重新加载窗口）即可生效。

---

## 开源协议与致谢

- 仓库许可说明详见 [LICENSE](./LICENSE) 与 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)：
  - VS Code 扩展宿主与前端部分遵循 **MIT License**；
  - `native/mcdevtool` 与 `native/netherlink` 原生工具链部分遵循 **BSD 3-Clause License**；
  - `native/nemc-dev-runner`（「虚拟内存映射」转译引擎）部分遵循 **Apache License 2.0**。
- 特别感谢 **[Zero123](https://github.com/GitHub-Zero123)**、**[Dofes](https://github.com/Dofes)**、**[etrnex-studio](https://github.com/etrnex-studio)** 与 **[RoutineMiku](https://github.com/RoutineMiku)** 为网易《我的世界》开发者社区打造并开源了 `MCDevTool`（`mcdev-tools`）、`NetherLink`、`NEMC-Dev-Runner`（及 `nemc-devpack-update`）、`mc-perf-limiter`、`mcdk-assistant` 与 `apkstart` 等优秀工具生态！
