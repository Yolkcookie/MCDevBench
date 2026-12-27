# MCDevBench Copilot 工作区协作规范

在当前工作区进行任何需求分析、代码修改、构建测试或 Git 提交/推送前，**必须先按顺序阅读并执行以下规范与记录文件**：

1. [`AGENTS.md`](../AGENTS.md) —— 工作区核心规范总纲
2. [`docs/development-workflow.md`](../docs/development-workflow.md) —— 完整开发、版本修订与双端发版标准操作规程（SOP）
3. [`.record/readme.md`](../.record/readme.md) —— 开发记录总索引与长期有效维护约束
4. [`.record/version-history.md`](../.record/version-history.md) —— 远端已发布正式版本基线、待推送本地版本队列与未提交增量台账

每次修改完成后必须执行对应编译与单元测试、按非推送/推送规则执行 `npm.cmd run build:install` 或 `npm.cmd run build:package`，并同步更新 `.record/YYYY-MM-DD HHmm/summary.md`、`.record/readme.md` 与 `.record/version-history.md`。每次本地 `git commit` 必须按累计增量提升全链路 13 处版本号；只有向远端 `git push` 时才将未推送的本地过渡版本合并为单次正式版本提交。
