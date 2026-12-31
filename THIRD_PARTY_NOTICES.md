# 上游项目与第三方开源组件声明 (Third-Party Notices)

本仓库（`Yolkcookie/MCDevBench`）基于以下上游开源项目深度整合与二次定制，并包含对应第三方开源组件。所有上游与第三方组件的原始版权声明和许可证均完整保留。

---

## 一、核心上游开源项目

| 项目名称 | 原作者 | 上游仓库 | 开源许可证 | 在本仓库中的位置 |
| --- | --- | --- | --- | --- |
| **MCDevTool / mcdev-tools** | Zero123 & Dofes | https://github.com/GitHub-Zero123/MCDevTool 、 https://github.com/Dofes/mcdev-tools | BSD 3-Clause & MIT | `native/mcdevtool/`、`src/`、`webview/`、`bin/native/windows/x64/mcdk.exe`、`mcdk-api.dll`、`mcdev-lane-shim.dll` |
| **NetherLink (`nlk` & `nl_apk_host`)** | Zero123 | https://github.com/GitHub-Zero123/NetherLink | BSD 3-Clause | `native/netherlink/`、`bin/native/windows/x64/nlk.exe`、`nl_apk_host.exe`、`nl_guest_dynarmic.dll`、`bin/android/MCDevBench-1.6.0.apk` |
| **NEMC-Dev-Runner（动态转译器「虚拟内存映射」引擎）** | etrnex-studio | https://github.com/etrnex-studio/NEMC-Dev-Runner | Apache-2.0 | `native/nemc-dev-runner/`、`bin/native/windows/x64/nemc-dev-runner.exe`、`bin/native/windows/x64/licenses/netherlink/LICENSE-NEMC-Dev-Runner-Apache-2.0.txt` |
| **MCPerfLimiter** | Zero123 | https://github.com/GitHub-Zero123/mc-perf-limiter | MIT | `native/mcdevtool/tools/mcdk_api/src/perf_limiter.cpp`、`native/mcdevtool/tools/gpu_hook/`、`src/perfLimiter/` |
| **ApkStart（运行时思路参考）** | RoutineMiku | https://github.com/RoutineMiku/apkstart | MIT | `src/emulator/`（无 Electron 壳重写的 Google 官方 Android Emulator 自举、4KB ext4 数据盘初始化与黑窗压制设计） |
| **mcpdb (`mcdbg`)** | Dofes | https://github.com/Dofes/mcpdb | MIT | `bin/mcdbg.exe`、`bin/mcpdb.dll` |
| **mcdk-assistant** | Zero123 | https://github.com/GitHub-Zero123/mcdk-assistant | 见上游仓库声明 | `bin/mcdk-python-review.exe`（静态代码诊断规则引擎） |

---

## 二、随源码及二进制分发的第三方组件

| 组件 | 版本 | 许可证 | 许可证文件位置 | 用途 |
| --- | --- | --- | --- | --- |
| **zstd** | 1.5.7 | BSD-3-Clause | `native/netherlink/third_party/zstd/LICENSE`、`bin/native/windows/x64/licenses/netherlink/LICENSE-zstd.txt` | NetherLink 跨端 Mod 增量同步流压缩 |
| **Dynarmic (`h-sumiya/dynarmic`)** | pinned `91b9117` | 0BSD | `bin/native/windows/x64/licenses/netherlink/LICENSE-Dynarmic-0BSD.txt` | `nl_guest_dynarmic.dll` ARM64 → x64 动态二进制指令转译 JIT 后端 |
| **Khronos EGL / OpenGL ES 3 Headers** | — | Apache-2.0 / MIT | `native/netherlink/third_party/khronos/` | `nl_apk_host.exe` ANGLE OpenGL ES 3.0 → Direct3D 11 图形转译接口头文件 |
| **ZXing core** | 3.5.3 | Apache-2.0 | `native/netherlink/third_party/licenses/Apache-2.0.txt`、`bin/native/windows/x64/licenses/netherlink/LICENSE-ZXing-Apache-2.0.txt` | NetherLink 安卓端配对二维码解码 |
| **MinHook** | — | BSD-2-Clause | `bin/native/windows/x64/licenses/lane/LICENSE-MinHook.txt` | `mcdev-lane-shim.dll` 多开隔离目录重定向 |
| **Capstone** | — | BSD-3-Clause | `bin/native/windows/x64/licenses/native-profiler/LICENSE-Capstone.txt` | Tracy 原生性能采样辅助反汇编 |
| **Tracy Profiler** | — | BSD-3-Clause | `bin/native/windows/x64/licenses/native-profiler/LICENSE-Tracy.txt` | `mcdev-tracy-bridge.dll` 原生性能采样 |
| **Asio** | 1.30.2 | BSL-1.0 | `native/mcdevtool/components/MCDevLink/third_party/asio/LICENSE_1_0.txt`、`bin/native/windows/x64/licenses/mcdk/LICENSE-Asio-BSL-1.0.txt` | `MCDevLink` / `NetherLink` 异步网络通信 |
| **nlohmann/json** | 3.12.0 | MIT | `native/mcdevtool/components/MCDevLink/third_party/nlohmann/LICENSE.MIT`、`bin/native/windows/x64/licenses/mcdk/LICENSE-nlohmann-json-MIT.txt` | C++ JSON 解析与序列化 |
| **jsonc-parser** | ^3.2.0 | MIT | `node_modules/jsonc-parser/LICENSE.md` | VS Code 扩展宿主带注释 JSON 解析 |
| **@vscode/codicons** | ^0.0.36 | CC-BY-4.0 / MIT | VS Code Codicons 图标集 | 侧边栏与游戏视口界面图标 |
