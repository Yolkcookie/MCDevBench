const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const MCDEVTOOL_DIR = path.join(ROOT_DIR, 'native', 'mcdevtool');
const BUILD_DIR = path.join(MCDEVTOOL_DIR, 'build', 'x64-msvc-release');
const BIN_OUT_DIR = path.join(ROOT_DIR, 'bin', 'native', 'windows', 'x64');

function resolvePython3() {
    const candidates = [
        { bin: 'py', args: ['-3', '-c', 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)'], cmd: 'py -3' },
        { bin: 'python3', args: ['-c', 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)'], cmd: 'python3' },
        { bin: 'python', args: ['-c', 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)'], cmd: 'python' },
    ];
    for (const item of candidates) {
        const res = cp.spawnSync(item.bin, item.args, { stdio: 'ignore' });
        if (res.status === 0) {
            return item.cmd;
        }
    }
    throw new Error('未找到可用的 Python 3，无法生成嵌入调试模组资源 (mods/generate.py)');
}

function resolveVisualStudioEnv() {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const installerDir = path.join(pf86, 'Microsoft Visual Studio', 'Installer');
    const vswhere = path.join(installerDir, 'vswhere.exe');
    if (!fs.existsSync(vswhere)) {
        throw new Error(`未找到 vswhere.exe: ${vswhere}`);
    }

    const res = cp.spawnSync(
        vswhere,
        [
            '-latest',
            '-products', '*',
            '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
            '-property', 'installationPath',
        ],
        { encoding: 'utf8' }
    );
    const vsRoot = (res.stdout || '').trim();
    if (res.status !== 0 || !vsRoot || !fs.existsSync(vsRoot)) {
        throw new Error('未检测到安装了 C++ x64 工具链的 Visual Studio');
    }

    const vcvars = path.join(vsRoot, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
    const cmakeDir = path.join(vsRoot, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'CMake', 'CMake', 'bin');
    const ninjaDir = path.join(vsRoot, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'CMake', 'Ninja');
    return { installerDir, vcvars, cmakeDir, ninjaDir };
}

function runCmdLine(commandLine, cwd) {
    const res = cp.spawnSync('cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], {
        cwd,
        stdio: 'inherit',
        windowsVerbatimArguments: true,
    });
    if (res.status !== 0) {
        throw new Error(`命令执行失败 (退出码 ${res.status})`);
    }
}

function copyIfExists(src, dest) {
    if (fs.existsSync(src)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        console.log(`[mcdk:build] 已同步: ${path.relative(ROOT_DIR, dest)}`);
    }
}

function main() {
    if (process.platform !== 'win32') {
        throw new Error('native/mcdevtool 构建脚本当前仅支持 Windows x64');
    }

    const runTests = process.argv.includes('--test');
    const cacheFile = path.join(BUILD_DIR, 'CMakeCache.txt');
    if (fs.existsSync(cacheFile)) {
        const cacheText = fs.readFileSync(cacheFile, 'utf8');
        const expectedDir = MCDEVTOOL_DIR.replace(/\\/g, '/').toLowerCase();
        const homeMatch = /^CMAKE_HOME_DIRECTORY:INTERNAL=(.+)$/m.exec(cacheText);
        if (homeMatch && homeMatch[1].trim().replace(/\\/g, '/').toLowerCase() !== expectedDir) {
            console.log('[mcdk:build] 检测到工作区目录变更，正在清理旧 CMake 缓存...');
            fs.rmSync(BUILD_DIR, { recursive: true, force: true });
        }
    }
    const py3 = resolvePython3();
    const { installerDir, vcvars, cmakeDir, ninjaDir } = resolveVisualStudioEnv();

    const targets = ['mcdk', 'mcdk-api', 'gpu_hook', 'mcdk_stdio_bridge'];
    if (runTests) {
        targets.push(
            'session_file_test',
            'lane_layout_test',
            'log_filter_test',
            'mcp_remote_security_and_stream_test'
        );
    }

    const extraPath = [installerDir, cmakeDir, ninjaDir].filter(p => fs.existsSync(p)).join(';');
    const buildCmd = [
        `set "PATH=${extraPath};%PATH%"`,
        `call "${vcvars}" >nul`,
        `${py3} mods/generate.py`,
        `cmake -S . -B "${BUILD_DIR}" -G Ninja -DCMAKE_BUILD_TYPE=Release -DMC_DEV_TOOL_BUILD_TEST=${runTests ? 'ON' : 'OFF'}`,
        `cmake --build "${BUILD_DIR}" --target ${targets.join(' ')} --parallel`,
    ].join(' && ');

    console.log('[mcdk:build] 正在编译 native/mcdevtool ...');
    runCmdLine(buildCmd, MCDEVTOOL_DIR);

    if (runTests) {
        for (const testBin of [
            'session_file_test.exe',
            'lane_layout_test.exe',
            'log_filter_test.exe',
            'mcp_remote_security_and_stream_test.exe',
        ]) {
            const exePath = path.join(BUILD_DIR, 'tests', testBin);
            console.log(`[mcdk:test] 运行 ${testBin} ...`);
            runCmdLine(`"${exePath}"`, MCDEVTOOL_DIR);
        }
    }

    const mcdkBuildOut = path.join(BUILD_DIR, 'tools', 'mcdk');
    const apiBuildOut = path.join(BUILD_DIR, 'tools', 'mcdk_api');
    const gpuHookBuildOut = path.join(BUILD_DIR, 'tools', 'gpu_hook');
    const bridgeBuildOut = path.join(BUILD_DIR, 'tools', 'mcdk_stdio_bridge');
    copyIfExists(path.join(mcdkBuildOut, 'mcdk.exe'), path.join(BIN_OUT_DIR, 'mcdk.exe'));
    copyIfExists(path.join(mcdkBuildOut, 'mcdev-lane-shim.dll'), path.join(BIN_OUT_DIR, 'mcdev-lane-shim.dll'));
    copyIfExists(path.join(mcdkBuildOut, 'mcdev-tracy-bridge.dll'), path.join(BIN_OUT_DIR, 'mcdev-tracy-bridge.dll'));
    copyIfExists(path.join(apiBuildOut, 'mcdk-api.dll'), path.join(BIN_OUT_DIR, 'mcdk-api.dll'));
    copyIfExists(path.join(gpuHookBuildOut, 'gpu_hook.dll'), path.join(BIN_OUT_DIR, 'gpu_hook.dll'));
    copyIfExists(path.join(bridgeBuildOut, 'mcdk_stdio_bridge.exe'), path.join(BIN_OUT_DIR, 'mcdk_stdio_bridge.exe'));

    const mcdkLicenseDir = path.join(BIN_OUT_DIR, 'licenses', 'mcdk');
    copyIfExists(path.join(MCDEVTOOL_DIR, 'LICENSE'), path.join(mcdkLicenseDir, 'LICENSE-MCDevTool.txt'));
    copyIfExists(
        path.join(MCDEVTOOL_DIR, 'components', 'MCDevLink', 'third_party', 'asio', 'LICENSE_1_0.txt'),
        path.join(mcdkLicenseDir, 'LICENSE-Asio-BSL-1.0.txt')
    );
    copyIfExists(
        path.join(MCDEVTOOL_DIR, 'components', 'MCDevLink', 'third_party', 'nlohmann', 'LICENSE.MIT'),
        path.join(mcdkLicenseDir, 'LICENSE-nlohmann-json-MIT.txt')
    );

    console.log('[mcdk:build] 原生组件构建与同步完成！');
}

try {
    main();
} catch (error) {
    console.error('[mcdk:build] 失败:', error instanceof Error ? error.message : error);
    process.exit(1);
}
