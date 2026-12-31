# CLAUDE.md —— MCDevBench AI 协作强制入口

本文件供 Claude Code 及兼容 AI 编程助手自动加载。**在当前工作区进行任何代码分析、修改、构建测试或 Git 提交/推送前，必须先完整阅读并严格遵循以下规范文件**：

1. **工作区核心开发规范**：[`AGENTS.md`](./AGENTS.md)
2. **开发、版本修订与发版标准操作流程（SOP）**：[`docs/development-workflow.md`](./docs/development-workflow.md)
3. **开发记录总索引与长期约束**：[`.record/readme.md`](./.record/readme.md)
4. **版本修订与发布基线台账**：[`.record/version-history.md`](./.record/version-history.md)

## 核心强制红线摘要

- **改前必看流程与台账，改后必更 `.record`**：每次对话完成修改后，必须新建 `.record/YYYY-MM-DD HHmm/summary.md`（`Asia/Shanghai` 时间，严格匿名化、不含任何本机绝对路径或个人账号），并同步更新 `.record/readme.md` 与 `.record/version-history.md`。
- **自动编译测试、多端逐项防回归检查与本地覆盖安装（推送时除外）**：Windows PowerShell 5.1 下统一使用 `npm.cmd`；按修改范围运行 `mcdk:test` / `nlk:test` / `build-netherlink-android.js`（改连接器源码/内嵌资源必升 `versionCode`） / `test:host-bridge`；涉及跨端钩子、音频、世界引导或重进存档时必须逐项执行 `docs/development-workflow.md` 第三章第 5 节检查表（隔离模拟器 `ndk_translation` / `houdini` 钩子、保持模拟器非游戏音轨静音、对称回退实时态并覆盖 `nemc` / `multi` / `single` 全三套转译引擎热重进存档验证）；日常修改与本地提交必须执行 `npm.cmd run build:install` 覆盖安装到本地 VS Code；**向 Git 远端推送时仅打包 `.vsix` 与 `.apk`，跳过本地覆盖安装**。
- **Git 双阶段版本铁律**：
  - **每次本地 `git commit`（不推送）**：必须对照 `.record/version-history.md` 评估自上一版本以来的累计修改跨度（新增功能、核心子系统重构或跨多端系统性加固必须升 Minor `+0.1.0`，仅局部微调修复升 Patch `+0.0.1`），同步更新全链路 13 处版本号与 `CHANGELOG.md`，并记入「待推送本地版本队列」。
  - **每次 `git push`（推送远端/发版）**：必须盘点自**远端已发布正式版本基线**以来的全部本地未推送版本与增量改动，合并评估出唯一的最终正式版本号、合并 `CHANGELOG.md` 未推送条目，并通过 `git reset --soft origin/main` 将多个本地过渡提交**合并为单次正式版本提交**后再推送发布（限定 `MCDevBench` 目录，严禁混入父目录其他工程，严禁用 PowerShell 双引号 Here-String 拼接含反引号的 Release 说明）。
- **UI、术语、极简日志与配置指纹**：所有前端消息提示条/错误横幅必须带可点击关闭按钮并由宿主持久化关闭状态；模拟器统一称 **「安卓模拟器」**；更新日志面板默认仅展示当前版本（跨版本跳级升级时展示 `(旧版本, 当前版本]` 全部未读版本）且边框保持 `#2B2B2B`，**撰写 `CHANGELOG.md` 与 Release 说明必须面向用户极简直白（每条一句话说清功能/修复结果，严禁堆砌底层函数名、类名或内部技术细节）**；严格维护 `mcfp2` 配置版本指纹包裹迁移顺序并保护临时语法错误的 `.mcdev.json` 不被物理删除。
