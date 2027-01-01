# MCDevBench 工作区开发规范

## 对话前置必读与强制执行闭环（所有对话必看）

任何对话在分析需求、修改代码/样式/配置、执行构建或操作 Git **之前**，**必须先按顺序读取以下流程与记录文件**，并在每次修改完成后更新开发记录与版本台账：

1. **完整开发与发版 SOP**：[`docs/development-workflow.md`](./docs/development-workflow.md)（多子系统构建矩阵、语义化版本号量化定级、全链路 13 处版本号同步清单、本地递增版本与推送合并单次提交完整规程）。
2. **开发记录总索引**：[`.record/readme.md`](./.record/readme.md)（长期有效维护约束与倒序历史开发摘要）。
3. **版本修订与发布基线台账**：[`.record/version-history.md`](./.record/version-history.md)（核查**远端已发布正式版本基线**、**待推送本地版本队列**与**当前未提交本地增量**，严禁脱离台账盲目定版本号）。

## 目录结构说明

本仓库已将 VS Code 扩展前端/宿主与底层 C++ `MCDevTool`、`NetherLink` 原生工具链合并统一维护（注意本目录位于父 Git 仓库子目录 `MCDevBench/` 下，一切 Git 暂存与状态操作均须限定在当前目录内）：
- `src/`、`webview/`：VS Code 扩展宿主（TypeScript）与侧边栏/调试器/跨端视口前端（React）。
- `native/mcdevtool/`：底层 C++ 核心与 `mcdk.exe` / `mcdk-api.dll` / `mcdev-lane-shim.dll` / `mcdk_stdio_bridge.exe` 源码（含共用的 `components/MCDevLink`）。
- `native/netherlink/`：跨端联机与远程 PC 调试桥 `nlk.exe`（C++20）、Win64 ARM64→x64 APK 动态转译器 `nl_apk_host.exe` / `nl_guest_dynarmic.dll` 及手机端连接器 `MCDevBench`（Android / JNI）源码。
- `native/nemc-dev-runner/`：动态转译器「虚拟内存映射」引擎 `nemc-dev-runner.exe`（C++20）源码（修改该子目录时同步遵守 `native/nemc-dev-runner/AGENTS.md`）。
- `native/tracy-bridge/`：Tracy 原生性能采样桥接组件源码。
- `bin/`：随 VSIX 打包分发的编译后产物（`bin/native/windows/x64/mcdk.exe`、`mcdk-api.dll`、`gpu_hook.dll`、`nlk.exe`、`nl_apk_host.exe`、`nl_guest_dynarmic.dll`、`nemc-dev-runner.exe` 及 `bin/android/MCDevBench-1.6.1.apk` 等）。

## UI 与术语硬性约束（强制）

1. **全量消息提示条可关闭**：所有前端消息提示条、警告横幅与错误反馈框（包括侧边栏各卡片的 `.nl-feedback-line`、游戏视口横幅、调试器工具通知等）**一律必须配备可点击关闭按钮**（`is-dismissible` + `.nl-feedback-close` / `codicon-close`）。点击关闭后必须同步通知宿主记录已关闭状态，确保后台状态轮询或面板折叠重开时该旧错误不会重新弹出（仅在用户主动发起新一轮操作时重置）。
2. **模拟器术语统一**：按需部署的 Android 虚拟机在代码注释、UI 文案与文档中一律称 **「安卓模拟器」**，不得称为“内置安卓模拟器”或“内置模拟器”。
3. **更新日志面板与极简撰写准则（强制）**：
   - **展示范围**：根目录 `CHANGELOG.md` 保留往期版本历史，但更新日志可视化面板（`src/update/changelogPanel.ts`）在全新安装或相邻版本更新时仅呈现当前版本日志，在跨版本跳级更新（如从 `1.2.0` 跳升至 `1.4.0`）时一并呈现 `(上次安装版本, 当前版本]` 区间内的全部未读版本日志（不堆叠更早的已读往期记录），不显示冗余版本号标签或「当前版本」徽章，日志卡片边框保持 `#2B2B2B`。
   - **文案极简直白**：撰写 `CHANGELOG.md` 与 GitHub Release 说明时必须**面向普通用户、尽可能简短易读**——合并同类改动，每条控制在 **1 句短话**直接说明用户可见的功能变化或修复结果，**严禁**堆砌底层 C++/Win32/Android 函数名、类名、协议字段或内部实现细节（底层技术细节仅写入 `.record/` 开发记录）。

## 配置版本指纹与衍生魔改防冲突硬性约束（强制）

1. **指纹键包裹存储格式**：
   - 全局 `settings.json` 统一采用 `"mcdev-bench": { "<指纹>": { ...设置项 } }`（对旧 `"mcdev-tools"` 须先校验内部是否存在本分支合法 `mcfp2` 指纹方可迁移，无指纹的原生 MCDK 配置原样保留不迁移，带 `mcfp1` / `version_fingerprint` / `_old` 的魔改前身旧数据直接清理）；
   - 项目 `.mcdev.json` 保持不变，统一采用 `{ "<指纹>": { ...项目配置项 } }`（出现临时 JSON 语法错误时原样保留原文件，严禁物理删除）。
   - 指纹格式为 `mcfp2.<editionSegment>.<versionPayload>.<mac>`，同时编码魔改版本指纹段与语义化版本号。
2. **跨版本数据升级顺序**：版本号更新时，必须先从同魔改版的旧指纹键读取并将旧数据升级为新版本数据结构，**先写进新的指纹键值并校验落位后，才可删除旧的指纹键**；同时对旧版（`<= v0.2.4` / `mcfp1` / `version_fingerprint` / `_old` 备份）数据进行识别并直接删除。
3. **衍生魔改分支强制隔离**：后来人若对本仓库进行衍生魔改（Fork）或更改发布者/仓库归属，**必须**同步更新 `src/config/forkIdentity.ts` 中的魔改身份与密钥（`FORK_EDITION_ID`、`FORK_FINGERPRINT_SECRET`、`FORK_BOUND_PUBLISHER`、`FORK_BOUND_REPO_SLUG`）及 C++ 端 `kCurrentEditionSegment`（由 `scripts/verify-fork-fingerprint.js` 在编译期强制校验），严禁沿用上游魔改指纹段，且读写配置时必须保留其他魔改版的独立指纹块，防止不同魔改版数据互相覆盖或冲突。

## 开发记录与版本修订台账归档（`.record`，每次修改必更）

1. **每轮修改必留记录**：每次对话完成开发、修复、样式调整或版本提交后，**必须**新建 `.record/YYYY-MM-DD HHmm/summary.md`（按 `Asia/Shanghai` 时间命名），并**同时更新** `.record/readme.md` 倒序索引与 `.record/version-history.md` 版本修订台账。
2. **严格匿名化**：记录中严禁包含账号、凭据、个人名称及任何本机绝对路径；每期开头列明 Git 基线哈希、时间、版本状态与“本轮未做”负空间清单，并附关键产物 SHA-256 与测试证据范围。

## 版本管理、本地提交与远端合并推送规范（强制）

1. **每次本地提交 Git 必升版本**：
   - 未要求提交 Git 的日常修改：不升版本号，但必须将改动明细登记到 `.record/version-history.md` 的「当前未提交本地增量」中。
   - **每次执行本地 `git commit` 时**：必须对照 `.record/version-history.md` 汇总自上一提交版本以来的全部增量改动，按量化标准提升全链路 13 处版本号（由 `changelogCore.test.ts` 自动强制校验）并撰写 `CHANGELOG.md`，将该版本记入 `.record/version-history.md` 的「待推送本地版本队列」。
2. **推送远端 Git 时合并版本为单次提交**：
   - **只有向 Git 远端推送（或发版）时**，盘点自**远端已发布正式版本基线**以来所有未推送的本地过渡版本与增量改动，**合并评估出唯一的最终正式版本号**，将 `CHANGELOG.md` 中未推送的多段过渡日志合并为单条正式版本日志，并通过 `git reset --soft origin/main` 将多次本地未推送提交**压缩合并为单次正式版本提交**后再推送发布，随后推进 `.record/version-history.md` 的远端发布基线。
3. **版本号增幅量化判定准则（严禁低估核心改造）**：
   - **Patch `+0.0.1`**：仅限局部细节缺陷修复、少量过滤规则补充或纯视觉细节微调（无新增交互功能、无核心模块机制重构、无大规模多子系统改造）。
   - **Minor `+0.1.0`**：凡包含**新增用户可见功能/跨端交互能力**、**核心子系统架构增强或系统性安全/并发/稳定性重构**（如 IOCP 热重载升级、视口安全鉴权体系、调试串行调度、全仓库多模块系统性隐患修复等）、或**跨宿主/前端/C++/连接器 APK 的多端协同升级**，一律提升 Minor `+0.1.0`。
   - **Major `+1.0.0`**：不兼容的重大架构重构或协议/配置破坏性变更。

## 修改后自动编译与安装（强制）

每次修改本仓库内的代码、样式或配置后，**必须自动完成编译、测试、打包 VSIX 并覆盖安装到本地 VS Code**（推送 Git 时除外）：

1. 若修改涉及 `native/mcdevtool/` 或 `native/tracy-bridge/`，执行 `npm.cmd run mcdk:test`；若涉及 `native/netherlink/` 或 `native/nemc-dev-runner/`，执行 `npm.cmd run nlk:test`；若涉及 `native/netherlink/android/`、连接器 JNI / 内嵌脚本或版本升级，必须递增连接器 `versionCode` 并执行 `node scripts/build-netherlink-android.js` 编译正式签名 APK 同步至 `bin/android/`（修改跨端音频、世界引导或重进存档时，必须对照 `docs/development-workflow.md` 第三章第 5 节逐项核查跨架构钩子隔离、模拟器静音、实时态对称回退，并覆盖 `nemc` / `multi` / `single` 三套引擎热重进存档实测）。
2. 若修改涉及宿主逻辑、测试或版本号变更，执行 `npm.cmd run test:host-bridge` 确保全部单元测试（含全链路 13 处版本号一致性门禁）100% 通过。
3. **非推送场景**：在工作区根目录执行 `npm.cmd run build:install` 覆盖安装到本地 VS Code，并在回复中明确提醒用户执行 `Developer: Reload Window`（重载窗口）生效。
4. **推送 Git 时的例外约定**：向 Git 远端推送（或升级版本打包推送）时，**仅执行 `npm.cmd run build:package` 生成最新 `.vsix`（配合最新连接器 `.apk`），跳过覆盖安装到本地 VS Code**，以便本地保留旧版本测试在线检查更新与升级后自动打开更新日志机制；公开独立仓库同步须按 `docs/development-workflow.md` 第五章镜像同步（严禁直接推送父级汇总仓），准备 GitHub Release 说明时严禁使用 PowerShell 双引号 Here-String 拼接含反引号的 Markdown，并在发布后校验远端正文无控制字符乱码。
