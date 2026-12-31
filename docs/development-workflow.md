# MCDevBench 开发、版本修订与发版流程规范

本文件是 `MCDevBench` 工作区的完整工程流程规范。**所有 AI 对话或维护者在分析需求、修改代码/配置、执行构建测试、提交或推送 Git 之前，必须先行阅读本规范及 `.record/readme.md`、`.record/version-history.md`。**

---

## 一、所有对话强制执行闭环（Checklist）

每次对话涉及本仓库任何代码、样式、脚本、原生组件或文档配置修改时，必须严格按以下 4 步闭环执行，不得跳步：

1. **改前必读（建立基线认知）**：
   - 阅读根目录 [`AGENTS.md`](../AGENTS.md) 与本文件；
   - 阅读 [`.record/readme.md`](../.record/readme.md)（长期有效维护约束与最近开发摘要）；
   - 阅读 [`.record/version-history.md`](../.record/version-history.md)（核查**远端已发布正式版本基线**、**当前本地工作区版本**以及**已累积但尚未提交/尚未推送的全部增量改动**）；
   - 若修改 `native/nemc-dev-runner/`，一并遵守 [`native/nemc-dev-runner/AGENTS.md`](../native/nemc-dev-runner/AGENTS.md) 的分层架构与合规门禁。
2. **编码与红线自检**：
   - 严格遵守本文第三章的 UI 消息条可关闭、模拟器统一术语、`mcfp2` 配置版本指纹隔离与中文注释规范。
3. **自动编译、全量单测与安装**：
   - 按修改涉及的子系统执行本文第二章对应的编译与自动化测试命令，确保零错误通过；
   - **日常修改与本地提交（不推送远端）**：必须执行 `npm.cmd run build:install` 打包最新 `.vsix` 并覆盖安装到本地 VS Code，在回复中提醒用户执行 `Developer: Reload Window`（重载窗口）生效；
   - **推送远端 Git / 发布版本包时（例外约定）**：仅编译打包生成最新 `.vsix` 与签名连接器 `.apk`，**跳过自动覆盖安装到本地 VS Code**，保留本地旧版本供测试在线检查更新与更新日志自动弹出机制。
4. **更新开发记录与版本修订台账（强制收尾）**：
   - 新建 `.record/YYYY-MM-DD HHmm/summary.md`（按 `Asia/Shanghai` 时间命名，严格匿名化）；
   - 同步更新 `.record/readme.md` 倒序索引；
   - **同步更新 `.record/version-history.md`**：无论本轮是否提交 Git，均须在台账中如实登记本轮改动范围（未提交记入「未提交本地增量」，本地提交记入「待推送本地版本队列」，推送远端后归档至「已发布正式版本台账」）。

---

## 二、多子系统编译与测试矩阵

Windows PowerShell 5.1 环境下统一调用 `npm.cmd`（避免 `.ps1` 执行策略拦截），不得使用 POSIX 专属命令或 `&&` 链式语法（使用 `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`）：

| 修改涉及路径 | 必跑编译与测试命令 | 产物同步目标 |
| --- | --- | --- |
| `native/mcdevtool/`、`native/tracy-bridge/` | `npm.cmd run mcdk:test` | 编译 Release 版 `mcdk.exe`、`mcdk-api.dll`、`gpu_hook.dll`、`mcdev-lane-shim.dll`、`mcdev-tracy-bridge.dll`、`mcdk_stdio_bridge.exe`，运行 4 套 C++ 单测并同步至 `bin/native/windows/x64/` |
| `native/netherlink/`（非 Android Java 层）、`native/nemc-dev-runner/` | `npm.cmd run nlk:test` | 编译 Release 版 `nlk.exe`、`nl_apk_host.exe`、`nemc-dev-runner.exe`，运行 `netherlink` 与 `nemc_core_unit_tests` C++ 单测并同步至 `bin/native/windows/x64/` |
| `native/netherlink/android/` 或连接器 JNI / 版本号变更 | `node scripts/build-netherlink-android.js` | 编译 Release 正式发布签名版 `MCDevBench-<version>.apk`（强制校验非 Debug 签名与 `dev.mcdevbench.app` 包名），自动清理旧版本 APK 并同步至 `bin/android/` |
| `src/`、`scripts/`、测试或版本号变更 | `npm.cmd run test:host-bridge` | 执行 `verify-fork-fingerprint.js` 编译期指纹门禁、`tsc` 编译及全量宿主单元测试（含全链路 13 处版本号一致性门禁） |
| `webview/` 或任何需落盘生效的修改（非推送场景） | `npm.cmd run build:install` | 编译宿主与 Webview 前端、自动清理旧 `.vsix`、打包 `MCDevBench-<version>.vsix` 并覆盖安装至本地 VS Code |
| 推送远端 Git / 发布版本包场景 | `npm.cmd run build:package` | 编译宿主与 Webview 前端、自动清理旧 `.vsix` 并仅打包生成最新 `MCDevBench-<version>.vsix`，**跳过本地 VS Code 覆盖安装** |

---

## 三、UI、术语与配置指纹硬性红线

1. **全量消息提示条可关闭且状态持久化**：
   - 所有前端消息提示条、警告横幅与错误反馈框（含侧边栏卡片 `.nl-feedback-line`、游戏视口横幅、调试器工具通知等）**一律必须配备可点击关闭按钮**（`is-dismissible` + `.nl-feedback-close` / `codicon-close`）。
   - 点击关闭后必须同步通知宿主记录已关闭状态，确保后台轮询或面板折叠重开时旧错误不会复发（仅在用户主动发起新一轮操作时重置）。
2. **模拟器术语统一**：
   - 按需部署的 Android 虚拟机在代码注释、UI 文案、更新日志与文档中一律称 **「安卓模拟器」**，严禁称为“内置安卓模拟器”或“内置模拟器”。
3. **更新日志面板展示与极简撰写准则（强制）**：
   - 根目录 `CHANGELOG.md` 文件按时间倒序完整保留各版本历史记录；但 VS Code 内的「MCDevBench 更新日志」可视化面板（`src/update/changelogPanel.ts`）默认仅展示当前版本日志，在跨版本跳级更新时一并展示 `(上次已安装版本, 当前版本]` 区间内的全部未读版本日志（不堆叠更早的已读往期记录），不显示冗余版本号徽章或「当前版本」标签，卡片边框保持 `#2B2B2B`。
   - **极简可读红线**：`CHANGELOG.md` 与 GitHub Release 更新日志必须**面向用户、尽可能简洁直白**——合并同类项，每条用 **1 句简短自然语言**说明用户可见的新功能或修复效果，**严禁**罗列底层 C++ / Win32 / Android API 函数名、内部类名、协议标志位或冗长的实现过程（底层实现细节统一归档在 `.record/` 开发记录中）。
4. **配置版本指纹（`mcfp2`）与衍生魔改防冲突**：
   - 全局 `settings.json` 采用 `"mcdev-bench": { "<mcfp2指纹>": { ... } }`（迁移旧 `"mcdev-tools"` 前须先校验内部存在本分支合法 `mcfp2` 指纹，原样保护无指纹原生 MCDK 配置，直接清理 `<= v0.2.4` / `mcfp1` / `version_fingerprint` / `_old` 旧数据）；项目 `.mcdev.json` 保持 `{ "<mcfp2指纹>": { ... } }`，遇到临时 JSON 语法错误时原样保留文件不得物理删除。
   - 跨版本升级时必须**先将升级后的数据写入新指纹键并校验落位后，才可删除同分支旧指纹键**，同时完整保留其他衍生魔改分支的独立指纹块。
   - 任何衍生魔改（Fork）或更改发布者/仓库归属，必须同步更新 `src/config/forkIdentity.ts` 与 C++ `kCurrentEditionSegment`。
5. **跨架构钩子隔离、模拟器静音与全引擎热重进存档逐项检查表（每次涉及跨端/转译器/模拟器/音频修改时必检）**：
   - [ ] **检查项 1（跨架构二进制转译钩子隔离）**：Android 连接器中的原生 ELF GOT/PLT 或符号劫持钩子（如 FMOD 音频镜像）必须同时检测模拟器属性与跨架构转译库（`libndk_translation.so` / `libhoudini.so`），在安卓模拟器中强制跳过，严禁破坏跨架构回调跳板。
   - [ ] **检查项 2（连接器 `versionCode` 热升级联动）**：凡修改 `native/netherlink/android/`（含 Java、JNI `game_bridge` 或打包进连接器的 `nl_start_world.py` 等资源），必须同步递增 `BUNDLED_NETHERLINK_VERSION_CODE` 与 `build.gradle.kts` 的 `versionCode` 并重编签名 APK，确保已部署的安卓模拟器与真机自动触发热覆盖安装。
   - [ ] **检查项 3（安卓模拟器非游戏音轨静音与静默通知）**：模拟器内必须通过连接器 `AudioManager` 静音非游戏系统音轨（`STREAM_SYSTEM / STREAM_RING / STREAM_NOTIFICATION / STREAM_ALARM`）、保持 `STREAM_MUSIC` 非静音可用，所有后台常驻/更新通知渠道必须显式 `setSound(null, null)`（替换旧渠道时须迁移新 `channelId` 并删除旧渠道），且不得对 `STREAM_ALARM(4)` 执行非法 `--set 0`。
   - [ ] **检查项 4（加载态 ↔ 实时游玩态对称切换）**：转译宿主进入世界时开启的一切实时态开关（如 `enterRealtimeMode` 的实时时钟、双核并行 `worker` 配对、帧优先 `120,000` 小指令预算及鼠标锁定），在触发热重进存档（`quitWorld`）时必须对称执行逆操作（如 `leaveRealtimeMode` 暂停双核配对、切回加速时钟并恢复 `8,000,000` 批量加载预算），且在 `serve` 会话中开启 `setIgnoreActivityQuit(true)` 拦截离线启动器退档时误调 `MainActivity.quit()`/`finish()`。
   - [ ] **检查项 5（世界重进脚本幂等与 UI 浮层兼容）**：`quit_local_game()` 异步保存收尾期间，`play_world` 必须走无抛错状态机重试且重试轮次严禁清理存档目录或改写 `level.dat`；进世界完成态须检查 `_gui.get_all_screen_fullnames()` 屏幕栈内含 `hud_screen` / `in_game_play_screen`（兼容顶层叠加透明 `toast_screen`）。
   - [ ] **检查项 6（三套转译引擎 + 模拟器全生命周期实测，严禁以偏概全）**：涉及引导、热重载、重进存档或音频改动时，严禁只测冷启动或只测单一引擎，必须逐一实测 `nemc`（虚拟内存映射）、`multi`（多路并行）、`single`（单路兼容）三套引擎的「首次进世界 → `reload world` 原地重进存档（断言 `PID` 不变、`world_epoch` 递增、错误日志为 `0`）」及安卓模拟器音轨状态（同步由 `translatorCore.test.ts` 自动化门禁守卫）。

---

## 四、语义化版本号定级标准与全链路同步清单

### 1. 版本号增幅量化评估标准（严禁低估核心改动）

评估版本号增幅时，**必须先查阅 `.record/version-history.md`，盘点自上一版本基线（推送时须对照远端已发布基线）以来累积的全部改动**，严禁仅看最后一次微调而忽略前序累积的工作量：

- **Patch（`+0.0.1`，如 `1.3.0 -> 1.3.1`）**：
  - **仅适用于**：局部细节缺陷修复、少量日志过滤补充、文案/边框/图标等纯样式微调或单一局部边界条件修补；
  - **排除条件**：凡涉及新增用户可见交互功能、重构核心运行/热重载/安全/调度机制、或跨多子系统大规模系统性排查改造的，**不得**仅升 `+0.0.1`。
- **Minor（`+0.1.0`，如 `1.2.0 -> 1.3.0`）**：
  - 满足以下**任一**条件，必须提升次版本号（`+0.1.0`，补丁号归零）：
    1. **新增功能或跨端交互能力**：新增用户可见的功能特性、窗口控制交互、跨端输入/投屏/更新/诊断能力；
    2. **核心模块架构增强或系统性健壮性/安全重构**：如热重载引擎架构升级（如 `IOCP`）、视口安全与鉴权体系加固、多实例调试调度重构、全仓库多模块系统性隐患修复等；
    3. **多端协同特性升级**：同时跨越 VS Code 宿主、Webview 前端、C++ 原生工具链与 Android 连接器 APK 的功能或架构增强。
- **Major（`+1.0.0`，如 `1.x.y -> 2.0.0`）**：
  - 不兼容的重大架构重构、底层协议或配置结构的破坏性变更、或产品形态的跨越式代际升级。

### 2. 全链路 13 处版本号同步点（由 `changelogCore.test.ts` 自动强制校验）

每次变更版本号 `<VER>`（以及涉及连接器更新时递增 `<VC>` `versionCode`）时，必须同步更新以下全部位置并重编对应二进制与 APK：

1. `CHANGELOG.md`：顶部新增或更新 `## [<VER>] - YYYY-MM-DD`（按「新增功能」与「优化与修复」两栏结构化撰写，**每条保持一句话极简直白描述，不写底层函数名与实现细节**）
2. `package.json`：`"version": "<VER>"`
3. `package-lock.json`：顶层 `"version": "<VER>"` 与 `packages[""].version: "<VER>"`
4. `src/config/versionFingerprint.ts`：`getCurrentExtensionVersion()` 兜底返回值 `'<VER>'`
5. `src/netherlink/protocol.ts`：`BUNDLED_NETHERLINK_APK_NAME = 'MCDevBench-<VER>.apk'`、`BUNDLED_NETHERLINK_MIN_AGENT_VERSION = '<VER>'` 及 `BUNDLED_NETHERLINK_VERSION_CODE = <VC>`
6. `src/netherlink/protocol.test.ts`：同步连接器文件名、最低版本号与 `versionCode` 断言
7. `native/mcdevtool/tools/mcdk_stdio_bridge/main.cpp`：`BridgeVersion = "<VER>"`
8. `native/netherlink/CMakeLists.txt`：`project(NetherLink VERSION <VER> ...)`
9. `native/netherlink/src/host/core/src/pc_agent_daemon.cpp`：`nlk-pc-agent` `clientInfo.version = "<VER>"`
10. `native/netherlink/android/app/build.gradle.kts`：`versionName = "<VER>"` 与 `versionCode = <VC>`
11. `AGENTS.md`：`bin/android/MCDevBench-<VER>.apk`
12. `README.md`：`bin/android/MCDevBench-<VER>.apk`
13. `THIRD_PARTY_NOTICES.md`：`bin/android/MCDevBench-<VER>.apk`（并由 `build-netherlink-android.js` 生成 `bin/android/MCDevBench-<VER>.apk` 且清理旧版 APK）

---

## 五、Git 双阶段版本演进工作流（本地提交递增 vs 远端推送合并）

本工作区位于父仓库子目录 `MCDevBench/` 下，**一切 `git add` / `git status` / `git diff` 操作必须限定在 `MCDevBench` 目录范围内**（严禁误暂存父目录下其他兄弟工程的文件）。

### 阶段 1：日常开发修改（未要求提交 Git）
- 完成代码修改、测试与 `npm.cmd run build:install` 本地覆盖安装；
- 在 `.record/YYYY-MM-DD HHmm/summary.md` 归档，并在 `.record/version-history.md` 的 **「当前未提交本地增量」** 中追加记录本轮改动要点与影响文件范围，供后续提交评估版本时完整汇总；
- 不擅自执行 `git commit` 或 `git push`。

### 阶段 2：本地提交 Git（`git commit`，不推送远端）
- **每次提交本地 Git 时，必须根据自上一提交版本以来累积的改动内容提升版本号**：
  1. 查阅 `.record/version-history.md` 中的「当前未提交本地增量」与 `git diff --stat HEAD -- .`，按第四章标准评估本次应提升的版本号（Patch `+0.0.1` / Minor `+0.1.0` / Major `+1.0.0`）；
  2. 同步更新全链路 13 处版本号与 `CHANGELOG.md`，重编原生二进制与签名 APK，通过 `npm.cmd run test:host-bridge`，执行 `npm.cmd run build:install` 覆盖安装本地 VS Code；
  3. 更新 `.record/version-history.md`：清空「当前未提交本地增量」，将该版本加入 **「待推送本地版本队列（自远端基线起）」**；
  4. 仅暂存 `MCDevBench` 目录内改动并执行 `git commit`（提交说明用独立临时文件 `-F` 传入并在提交后立即删除临时文件），**不执行 `git push`**。

### 阶段 3：向远端推送 Git 与发布版本包（`git push` / GitHub Release）
- **只有当用户明确要求推送 Git（或发布版本包）时执行，且必须将远端基线之后的所有本地版本合并为单次正式版本提交**：
  1. **核查远端基线与待推送全集**：检查 `git log origin/main..HEAD` 与 `.record/version-history.md` 的「待推送本地版本队列」及「当前未提交本地增量」，汇总自**远端已发布基线版本**（如 GitHub / Gitee 上最新已发布的版本）以来的**全部改动总和**；
  2. **合并评估最终正式版本号与更新日志**：
     - 对照远端已发布基线版本，基于全部累积改动总跨度确定本次正式发布的目标版本号（例如远端基线为 `1.2.0`，本地先后经历了多次提交或增量，合并后统一确定为一个准确的正式版本号如 `1.3.0`）；
     - 将 `CHANGELOG.md` 中位于远端基线版本之上的多条本地未推送过渡版本记录**合并归纳为该正式版本的唯一一条完整更新日志**（远端已发布过的历史版本日志原样保留在下方）；
     - 若最终正式版本号与当前工作区不一致，同步更新全链路 13 处版本号，重编原生二进制与正式签名连接器 APK，并通过全量 C++ 与宿主单测；
  3. **仅打包不覆盖安装本地 VS Code**：
     - 执行 `npm.cmd run build:package`（内部调用 `node scripts/install-extension.js --package-only`，自动清理旧版 `.vsix` 并打包生成最新 `MCDevBench-<VER>.vsix`，**切勿运行 `build:install` 覆盖本地旧版本**）；
     - 若此前因本地提交已将本地 VS Code 覆盖安装为同版本号，需在汇报中如实告知用户（若用户希望实测在线更新弹窗，可先安装上一正式版 `.vsix`）；
  4. **压缩合并为单次提交（Squash to Single Commit）**：
     - 若 `origin/main..HEAD` 存在 1 个或多个本地过渡提交，先校验父仓库无其他兄弟工程暂存污染，执行 `git reset --soft origin/main`，将自远端基线以来的全部 `MCDevBench` 改动合并暂存为**单条语义化正式发版提交**；
  5. **双端仓库安全同步推送与无乱码 Release 核验（严防跨仓污染）**：
     - **仓库拓扑红线**：本工作区 `origin` 为父级多项目汇总仓（`MCDevBench/` 为其子目录），而公开 GitHub 仓库（`Yolkcookie/MCDevBench`）是以 `MCDevBench/` 为根目录的独立仓库，**严禁直接将父级汇总仓 `git push` 至公开 GitHub 仓库**！
     - **标准双端同步步骤**：
       1. 主仓推送：在 `MCDevBench` 目录确认合并后的单次提交无误后，执行 `git push origin main`；
       2. 公开独立仓同步：在工作区外的独立临时目录 `git clone https://github.com/Yolkcookie/MCDevBench.git`，仅依据 `MCDevBench` 目录内 `git -c core.quotepath=false ls-files` 的已跟踪文件清单（显式排除 `.record/`、`temps/`、`*.vsix` 等本地/未跟踪项）做精确镜像同步并清理已移除文件，在临时克隆仓内生成单次正式版本提交并推送到公开仓库 `main` 分支，同步完毕后立即删除临时克隆目录；
       3. 发布 GitHub Release：上传 `MCDevBench-<VER>.vsix` 与 `bin/android/MCDevBench-<VER>.apk`。**严禁**在 PowerShell 中用双引号 Here-String（`@"..."@`）拼接含反引号 `` ` `` 的 Markdown（防止 `` `v `` / `` `a `` / `` `b `` 被转义为 ASCII 控制字符导致网页乱码）；发布后必须拉取远端 Release `body` 校验不含 `[\x00-\x08\x0B\x0C\x0E-\x1F]` 控制字符且双安装包均为 `uploaded` 状态；
  6. **推进远端发布基线台账**：
     - 在 `.record/version-history.md` 中清空「待推送本地版本队列」，将该正式版本写入「已发布正式版本台账」，并将「远端已发布正式版本基线」更新为该新版本与新提交哈希。

---

## 六、`.record` 开发记录匿名化与归档规范

1. `.record/` 目录已被 `.gitignore` 忽略，仅在本地持久化维护，严禁上传至公开远端仓库。
2. 所有 `.record/` 文档严格执行**匿名化**：不得出现个人账号、凭据、个人名称或任何本机绝对路径（一律使用相对于工作区根目录的路径）。
3. 每期 `.record/YYYY-MM-DD HHmm/summary.md` 必须包含：
   - **Git 基线哈希**、**归档时间（`Asia/Shanghai`）**、**当前项目版本（注明远端基线版本与本地状态）**；
   - **本轮未做（负空间清单）**（明确说明是否提交 Git、是否推送远端、是否覆盖安装等边界）；
   - **本轮完成内容**与**验证结果及关键产物 SHA-256 凭据表**。
