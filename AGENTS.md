# MCDK (MC Dev Tools) 工作区开发规范

## 目录结构说明

本仓库已将 VS Code 扩展前端/宿主与底层 C++ `MCDevTool`、`NetherLink` 原生工具链合并统一维护：
- `src/`、`webview/`：VS Code 扩展宿主（TypeScript）与侧边栏/调试器/安卓屏幕触控模拟前端（React）。
- `native/mcdevtool/`：底层 C++ 核心与 `mcdk.exe` / `mcdk-api.dll` / `mcdev-lane-shim.dll` 源码（含共用的 `components/MCDevLink`）。
- `native/netherlink/`：安卓真机与模拟器联机调试桥 `nlk.exe`（C++20）及手机端 `NetherLink`（Android / JNI）源码。
- `native/tracy-bridge/`：Tracy 原生性能采样桥接组件源码。
- `bin/`：随 VSIX 打包分发的编译后产物（`bin/native/windows/x64/mcdk.exe`、`mcdk-api.dll`、`gpu_hook.dll`、`nlk.exe` 及 `bin/android/NetherLink-MCDK-0.2.4.apk` 等）。

## 修改后自动编译与安装（强制）

每次修改本仓库内的代码、样式或配置（包括 `native/mcdevtool/`、`native/netherlink/`、`src/`、`webview/`、`package.json` 等）后，**必须自动完成编译、打包 VSIX 并覆盖安装到本地 VS Code**，无需等待用户额外提醒：

1. 若修改涉及 `native/mcdevtool/` 下的 C++ 源码，先执行：
   ```powershell
   npm.cmd run mcdk:test
   ```
   自动编译 Release 版 `mcdk.exe` / `mcdk-api.dll`、运行 C++ 测试并将二进制同步到 `bin/native/windows/x64/`。若修改涉及 `native/netherlink/` 下的 C++ 源码，执行 `npm.cmd run nlk:test` 编译 `nlk.exe`、运行测试并同步到 `bin/native/windows/x64/`。
2. 在工作区根目录执行：
   ```powershell
   npm.cmd run build:install
   ```
   （Windows PowerShell 5.1 下请调用 `npm.cmd` 而非 `npm`，避免 `.ps1` 执行策略拦截。）
3. 若修改涉及后端逻辑或测试代码，一并执行 `npm.cmd run test:host-bridge` 确保所有单元测试通过。
4. 在最终回复中明确告知用户扩展已重新编译打包并覆盖安装到 VS Code（提醒在 VS Code 中执行 `Developer: Reload Window` / 重载窗口即可生效）。
