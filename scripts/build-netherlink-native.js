const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const NETHERLINK_DIR = path.join(ROOT_DIR, 'native', 'netherlink');
const BUILD_DIR = path.join(NETHERLINK_DIR, 'build', 'x64-msvc-release');
const BIN_OUT_DIR = path.join(ROOT_DIR, 'bin', 'native', 'windows', 'x64');
const LICENSE_OUT_DIR = path.join(BIN_OUT_DIR, 'licenses', 'netherlink');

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
        console.log(`[nlk:build] 已同步: ${path.relative(ROOT_DIR, dest)}`);
    }
}

function main() {
    if (process.platform !== 'win32') {
        throw new Error('native/netherlink 构建脚本当前仅支持 Windows x64');
    }

    const runTests = process.argv.includes('--test');
    const cacheFile = path.join(BUILD_DIR, 'CMakeCache.txt');
    if (fs.existsSync(cacheFile)) {
        const cacheText = fs.readFileSync(cacheFile, 'utf8');
        const expectedDir = NETHERLINK_DIR.replace(/\\/g, '/').toLowerCase();
        const homeMatch = /^CMAKE_HOME_DIRECTORY:INTERNAL=(.+)$/m.exec(cacheText);
        if (homeMatch && homeMatch[1].trim().replace(/\\/g, '/').toLowerCase() !== expectedDir) {
            console.log('[nlk:build] 检测到工作区目录变更，正在清理旧 CMake 缓存...');
            fs.rmSync(BUILD_DIR, { recursive: true, force: true });
        }
    }
    const { installerDir, vcvars, cmakeDir, ninjaDir } = resolveVisualStudioEnv();
    const extraPath = [installerDir, cmakeDir, ninjaDir].filter(p => fs.existsSync(p)).join(';');

    const cmakeArgs = [
        `cmake -S . -B "${BUILD_DIR}" -G Ninja`,
        '-DCMAKE_BUILD_TYPE=Release',
        '"-DCMAKE_CXX_FLAGS_RELEASE=/O1 /Ob1 /Gw /DNDEBUG"',
        `-DNETHERLINK_BUILD_TESTS=${runTests ? 'ON' : 'OFF'}`,
        '-DNETHERLINK_BUILD_SPIKES=OFF',
        '-DNETHERLINK_BUILD_DEV_TOOLS=OFF',
    ].join(' ');

    const buildTargets = runTests ? '' : '--target nlk';
    const steps = [
        `set "PATH=${extraPath};%PATH%"`,
        `call "${vcvars}" >nul`,
        cmakeArgs,
        `cmake --build "${BUILD_DIR}" ${buildTargets} --parallel`,
    ];

    if (runTests) {
        steps.push(`ctest --test-dir "${BUILD_DIR}" --output-on-failure`);
    }

    console.log('[nlk:build] 正在编译 native/netherlink ...');
    runCmdLine(steps.join(' && '), NETHERLINK_DIR);

    const nlkExe = path.join(BUILD_DIR, 'src', 'host', 'cli', 'nlk.exe');
    copyIfExists(nlkExe, path.join(BIN_OUT_DIR, 'nlk.exe'));
    copyIfExists(path.join(NETHERLINK_DIR, 'LICENSE'), path.join(LICENSE_OUT_DIR, 'LICENSE-NetherLink.txt'));
    copyIfExists(path.join(NETHERLINK_DIR, 'third_party', 'zstd', 'LICENSE'), path.join(LICENSE_OUT_DIR, 'LICENSE-zstd.txt'));
    copyIfExists(
        path.join(NETHERLINK_DIR, 'third_party', 'licenses', 'Apache-2.0.txt'),
        path.join(LICENSE_OUT_DIR, 'LICENSE-ZXing-Apache-2.0.txt')
    );

    console.log('[nlk:build] NetherLink 原生组件构建与同步完成！');
}

try {
    main();
} catch (error) {
    console.error('[nlk:build] 失败:', error instanceof Error ? error.message : error);
    process.exit(1);
}
