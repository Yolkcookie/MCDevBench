# MCDevBench 工作区开发规范

## 目录结构说明

本仓库已将 VS Code 扩展前端/宿主与底层 C++ `MCDevTool`、`NetherLink` 原生工具链合并统一维护：
- `src/`、`webview/`：VS Code 扩展宿主（TypeScript）与侧边栏/调试器/跨端视口前端（React）。
- `native/mcdevtool/`：底层 C++ 核心与 `mcdk.exe` / `mcdk-api.dll` / `mcdev-lane-shim.dll` / `mcdk_stdio_bridge.exe` 源码（含共用的 `components/MCDevLink`）。
- `native/netherlink/`：跨端联机与远程 PC 调试桥 `nlk.exe`（C++20）、Win64 ARM64→x64 APK 动态转译器 `nl_apk_host.exe` / `nl_guest_dynarmic.dll` 及手机端连接器 `MCDevBench`（Android / JNI）源码。
- `native/nemc-dev-runner/`：动态转译器「虚拟内存映射」引擎 `nemc-dev-runner.exe`（C++20）源码。
- `native/tracy-bridge/`：Tracy 原生性能采样桥接组件源码。
- `bin/`：随 VSIX 打包分发的编译后产物（`bin/native/windows/x64/mcdk.exe`、`mcdk-api.dll`、`gpu_hook.dll`、`nlk.exe`、`nl_apk_host.exe`、`nl_guest_dynarmic.dll`、`nemc-dev-runner.exe` 及 `bin/android/MCDevBench-1.1.0.apk` 等）。

## UI 与术语硬性约束（强制）

1. **全量消息提示条可关闭**：所有前端消息提示条、警告横幅与错误反馈框（包括侧边栏各卡片的 `.nl-feedback-line`、游戏视口横幅、调试器工具通知等）**一律必须配备可点击关闭按钮**（`is-dismissible` + `.nl-feedback-close` / `codicon-close`）。点击关闭后必须同步通知宿主记录已关闭状态，确保后台状态轮询或面板折叠重开时该旧错误不会重新弹出（仅在用户主动发起新一轮操作时重置）。
2. **模拟器术语统一**：按需部署的 Android 虚拟机在代码注释、UI 文案与文档中一律称 **「安卓模拟器」**，不得称为“内置安卓模拟器”或“内置模拟器”。

## 配置版本指纹与衍生魔改防冲突硬性约束（强制）

1. **指纹键包裹存储格式**：
   - 全局 `settings.json` 统一采用 `"mcdev-bench": { "<指纹>": { ...设置项 } }`（对旧 `"mcdev-tools"` 须先校验内部是否存在本分支合法 `mcfp2` 指纹方可迁移，无指纹的原生 MCDK 配置原样保留不迁移，带 `mcfp1` / `version_fingerprint` / `_old` 的魔改前身旧数据直接清理）；
   - 项目 `.mcdev.json` 保持不变，统一采用 `{ "<指纹>": { ...项目配置项 } }`。
   - 指纹格式为 `mcfp2.<editionSegment>.<versionPayload>.<mac>`，同时编码魔改版本指纹段与语义化版本号。
2. **跨版本数据升级顺序**：版本号更新时，必须先从同魔改版的旧指纹键读取并将旧数据升级为新版本数据结构，**先写进新的指纹键值并校验落位后，才可删除旧的指纹键**；同时对旧版（`<= v0.2.4` / `mcfp1` / `version_fingerprint` / `_old` 备份）数据进行识别并直接删除。
3. **衍生魔改分支强制隔离**：后来人若对本仓库进行衍生魔改（Fork）或更改发布者/仓库归属，**必须**同步更新 `src/config/forkIdentity.ts` 中的魔改身份与密钥（`FORK_EDITION_ID`、`FORK_FINGERPRINT_SECRET`、`FORK_BOUND_PUBLISHER`、`FORK_BOUND_REPO_SLUG`）及 C++ 端 `kCurrentEditionSegment`（由 `scripts/verify-fork-fingerprint.js` 在编译期强制校验），严禁沿用上游魔改指纹段，且读写配置时必须保留其他魔改版的独立指纹块，防止不同魔改版数据互相覆盖或冲突。

## 开发记录归档（`.record`）

- 每次独立开发或修复轮次须在 `.record/YYYY-MM-DD HHmm/summary.md`（按 `Asia/Shanghai` 时间命名）记录技术摘要，并同步更新 `.record/readme.md` 倒序总索引（先复查 `.record/readme.md` 了解历史维护约束）。
- 工具类项目记录严格匿名化：不含账号、凭据、个人名称及任何本机绝对路径；每期开头列明 Git 基线哈希、时间与“本轮未做”负空间清单，并记录关键产物 SHA-256 与测试证据范围。

## 修改后自动编译与安装（强制）

每次修改本仓库内的代码、样式或配置（包括 `native/mcdevtool/`、`native/netherlink/`、`src/`、`webview/`、`package.json` 等）后，**必须自动完成编译、打包 VSIX 并覆盖安装到本地 VS Code**，无需等待用户额外提醒：

1. 若修改涉及 `native/mcdevtool/` 下的 C++ 源码，先执行：
   ```powershell
   npm.cmd run mcdk:test
   ```
   自动编译 Release 版 `mcdk.exe` / `mcdk-api.dll`、运行 C++ 测试并将二进制同步到 `bin/native/windows/x64/`。若修改涉及 `native/netherlink/` 下的 C++ 源码，执行 `npm.cmd run nlk:test` 编译 `nlk.exe`、运行测试并同步到 `bin/native/windows/x64/`。若修改涉及 `native/netherlink/android/` 下的 Android 源码，执行 `node scripts/build-netherlink-android.js` 编译正式签名 APK 并同步到 `bin/android/`。
2. 在工作区根目录执行：
   ```powershell
   npm.cmd run build:install
   ```
   （Windows PowerShell 5.1 下请调用 `npm.cmd` 而非 `npm`，避免 `.ps1` 执行策略拦截。）
3. 若修改涉及后端逻辑或测试代码，一并执行 `npm.cmd run test:host-bridge` 确保所有单元测试通过。
4. 在最终回复中明确告知用户扩展已重新编译打包并覆盖安装到 VS Code（提醒在 VS Code 中执行 `Developer: Reload Window` / 重载窗口即可生效）。
5. **推送 Git 时的例外约定**：每次向 Git 远端推送（或升级版本打包推送）时，**仅编译打包生成最新 `.vsix` 与连接器 `.apk`，无需自动覆盖安装到本地 VS Code**，以便本地保留旧版本直接测试扩展的在线检查更新与升级后自动打开更新日志机制。
