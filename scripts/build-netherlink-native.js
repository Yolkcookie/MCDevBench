const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const NETHERLINK_DIR = path.join(ROOT_DIR, 'native', 'netherlink');
const NEMC_RUNNER_DIR = path.join(ROOT_DIR, 'native', 'nemc-dev-runner');
const DEPS_DIR = path.join(NETHERLINK_DIR, 'build', '_deps');
const BUILD_DIR = path.join(NETHERLINK_DIR, 'build', 'x64-msvc-release');
const NEMC_BUILD_DIR = path.join(NEMC_RUNNER_DIR, 'build', 'x64-msvc-release');
const BIN_OUT_DIR = path.join(ROOT_DIR, 'bin', 'native', 'windows', 'x64');
const LICENSE_OUT_DIR = path.join(BIN_OUT_DIR, 'licenses', 'netherlink');

const DYNARMIC_REPO = 'https://github.com/h-sumiya/dynarmic.git';
const DYNARMIC_REV = '91b91175be4ea35733da9e40329fad3adef7dfcc';
const DYNARMIC_SUBMODULES = [
    'externals/fmt',
    'externals/mcl',
    'externals/robin-map',
    'externals/xbyak',
    'externals/zycore',
    'externals/zydis',
];

const BOOST_NUPKG_URL = 'https://api.nuget.org/v3-flatcontainer/boost/1.87.0/boost.1.87.0.nupkg';
const BOOST_NUPKG_SHA256 = 'B1AC363EAB8223E8331E6BACB0D6BFAA40FA81A3D4A77878FD69DB9608112D78';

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

function sha256FileUpper(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex').toUpperCase();
}

function ensureApkTranslatorBuildDeps() {
    fs.mkdirSync(DEPS_DIR, { recursive: true });
    const dynDir = path.join(DEPS_DIR, 'dyn');
    const sharedCacheHeader = path.join(dynDir, 'src', 'dynarmic', 'interface', 'A64', 'shared_code_cache.h');

    if (!fs.existsSync(sharedCacheHeader)) {
        console.log(`[nlk:build] 正在拉取固定版本 Dynarmic (${DYNARMIC_REV.slice(0, 12)})...`);
        fs.mkdirSync(dynDir, { recursive: true });
        runCmdLine(`git init -q "${dynDir}"`, DEPS_DIR);
        runCmdLine(`git -C "${dynDir}" fetch --depth 1 ${DYNARMIC_REPO} ${DYNARMIC_REV}`, DEPS_DIR);
        runCmdLine(`git -C "${dynDir}" checkout -q --detach FETCH_HEAD`, DEPS_DIR);
    }

    const headRes = cp.spawnSync('git', ['-C', dynDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    if (headRes.status !== 0 || (headRes.stdout || '').trim() !== DYNARMIC_REV) {
        throw new Error(`Dynarmic 缓存版本不匹配，期望 ${DYNARMIC_REV}`);
    }

    const fmtCheck = path.join(dynDir, 'externals', 'fmt', 'CMakeLists.txt');
    if (!fs.existsSync(fmtCheck)) {
        runCmdLine(
            `git -C "${dynDir}" submodule update --init --depth 1 --jobs 6 -- ${DYNARMIC_SUBMODULES.join(' ')}`,
            DEPS_DIR
        );
    }

    const boostArchive = path.join(DEPS_DIR, 'boost.zip');
    const boostHeader = path.join(DEPS_DIR, 'lib', 'native', 'include', 'boost', 'version.hpp');
    if (!fs.existsSync(boostHeader)) {
        if (!fs.existsSync(boostArchive)) {
            console.log('[nlk:build] 正在下载 Boost 1.87.0 头文件归档...');
            runCmdLine(`curl.exe -fsSL "${BOOST_NUPKG_URL}" -o "${boostArchive}"`, DEPS_DIR);
        }
        const actualSha = sha256FileUpper(boostArchive);
        if (actualSha !== BOOST_NUPKG_SHA256) {
            throw new Error(`Boost 1.87.0 归档 SHA-256 校验失败: ${actualSha}`);
        }
        runCmdLine(`tar.exe -C "${DEPS_DIR}" -xf "${boostArchive}" lib/native/include`, DEPS_DIR);
    }

    const dynNemcDir = path.join(DEPS_DIR, 'dyn_nemc');
    const nemcSharedCacheHeader = path.join(dynNemcDir, 'src', 'dynarmic', 'interface', 'A64', 'shared_code_cache.h');
    const nemcGitDir = path.join(dynNemcDir, '.git');
    if (!fs.existsSync(nemcSharedCacheHeader) || !fs.existsSync(nemcGitDir)) {
        console.log('[nlk:build] 正在为 NEMC-Dev-Runner 准备独立 Dynarmic Git 构建副本 (_deps/dyn_nemc)...');
        fs.rmSync(dynNemcDir, { recursive: true, force: true });
        fs.cpSync(dynDir, dynNemcDir, { recursive: true });
        runCmdLine(`git -C "${dynNemcDir}" checkout -f -- .`, DEPS_DIR);
    }

    return {
        dynDir: dynDir.replace(/\\/g, '/'),
        dynNemcDir: dynNemcDir.replace(/\\/g, '/'),
        boostIncludeDir: path.join(DEPS_DIR, 'lib', 'native', 'include').replace(/\\/g, '/'),
    };
}

function copyIfExists(src, dest) {
    if (!fs.existsSync(src)) {
        return;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const staleOld = `${dest}.old`;
    try {
        if (fs.existsSync(staleOld)) {
            fs.rmSync(staleOld, { force: true });
        }
    } catch {
        // 忽略仍未退出的旧句柄残留
    }
    try {
        fs.copyFileSync(src, dest);
    } catch (err) {
        if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
            const baseName = path.basename(dest);
            cp.spawnSync('taskkill.exe', ['/F', '/IM', baseName], { stdio: 'ignore' });
            try {
                fs.copyFileSync(src, dest);
            } catch {
                // Windows 允许重命名正在运行的PE镜像后再写入新文件
                if (fs.existsSync(dest)) {
                    fs.renameSync(dest, staleOld);
                }
                fs.copyFileSync(src, dest);
            }
        } else {
            throw err;
        }
    }
    console.log(`[nlk:build] 已同步: ${path.relative(ROOT_DIR, dest)}`);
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

    const { dynDir, dynNemcDir, boostIncludeDir } = ensureApkTranslatorBuildDeps();
    const { installerDir, vcvars, cmakeDir, ninjaDir } = resolveVisualStudioEnv();
    const extraPath = [installerDir, cmakeDir, ninjaDir].filter(p => fs.existsSync(p)).join(';');

    const cmakeArgs = [
        `cmake -S . -B "${BUILD_DIR}" -G Ninja`,
        '-DCMAKE_BUILD_TYPE=Release',
        '"-DCMAKE_CXX_FLAGS_RELEASE=/O1 /Ob1 /Gw /DNDEBUG"',
        `"-DDYNARMIC_DIR=${dynDir}"`,
        `"-DBoost_INCLUDE_DIR=${boostIncludeDir}"`,
        `-DNETHERLINK_BUILD_TESTS=${runTests ? 'ON' : 'OFF'}`,
        '-DNETHERLINK_BUILD_SPIKES=OFF',
        '-DNETHERLINK_BUILD_DEV_TOOLS=OFF',
    ].join(' ');

    const buildTargets = runTests ? '' : '--target nlk nl_apk_host nl_guest_dynarmic';
    const steps = [
        `set "PATH=${extraPath};%PATH%"`,
        `call "${vcvars}" >nul`,
        cmakeArgs,
        `cmake --build "${BUILD_DIR}" ${buildTargets} --parallel`,
    ];

    if (runTests) {
        steps.push(`ctest --test-dir "${BUILD_DIR}" --output-on-failure`);
    }

    console.log('[nlk:build] 正在编译 native/netherlink (含 APK 动态转译器)...');
    runCmdLine(steps.join(' && '), NETHERLINK_DIR);

    const nlkExe = path.join(BUILD_DIR, 'src', 'host', 'cli', 'nlk.exe');
    const apkHostExe = path.join(BUILD_DIR, 'src', 'apk_host', 'nl_apk_host.exe');
    const guestDynDll = path.join(BUILD_DIR, 'src', 'apk_host', 'nl_guest_dynarmic.dll');

    copyIfExists(nlkExe, path.join(BIN_OUT_DIR, 'nlk.exe'));
    copyIfExists(apkHostExe, path.join(BIN_OUT_DIR, 'nl_apk_host.exe'));
    copyIfExists(guestDynDll, path.join(BIN_OUT_DIR, 'nl_guest_dynarmic.dll'));

    if (fs.existsSync(path.join(NEMC_RUNNER_DIR, 'CMakeLists.txt'))) {
        const nemcCacheFile = path.join(NEMC_BUILD_DIR, 'CMakeCache.txt');
        if (fs.existsSync(nemcCacheFile)) {
            const cacheText = fs.readFileSync(nemcCacheFile, 'utf8');
            const expectedNemcDir = NEMC_RUNNER_DIR.replace(/\\/g, '/').toLowerCase();
            const homeMatch = /^CMAKE_HOME_DIRECTORY:INTERNAL=(.+)$/m.exec(cacheText);
            if (homeMatch && homeMatch[1].trim().replace(/\\/g, '/').toLowerCase() !== expectedNemcDir) {
                fs.rmSync(NEMC_BUILD_DIR, { recursive: true, force: true });
            }
        }

        const nemcCmakeArgs = [
            `cmake -S . -B "${NEMC_BUILD_DIR}" -G Ninja`,
            '-DCMAKE_BUILD_TYPE=Release',
            '"-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded"',
            '-DNEMC_ENABLE_DYNARMIC=ON',
            '-DNEMC_DYNARMIC_SHARED_CACHE=ON',
            `"-DNEMC_DYNARMIC_SOURCE_DIR=${dynNemcDir}"`,
            `"-DBoost_INCLUDE_DIR=${boostIncludeDir}"`,
            `-DNEMC_BUILD_TESTS=${runTests ? 'ON' : 'OFF'}`,
        ].join(' ');

        const nemcTargets = runTests ? '' : '--target nemc-dev-runner';
        const nemcSteps = [
            `set "PATH=${extraPath};%PATH%"`,
            `call "${vcvars}" >nul`,
            nemcCmakeArgs,
            `cmake --build "${NEMC_BUILD_DIR}" ${nemcTargets} --parallel`,
        ];
        if (runTests) {
            nemcSteps.push(`ctest --test-dir "${NEMC_BUILD_DIR}" --output-on-failure`);
        }

        console.log('[nlk:build] 正在编译 native/nemc-dev-runner (第三个转译引擎)...');
        runCmdLine(nemcSteps.join(' && '), NEMC_RUNNER_DIR);

        const nemcExe = path.join(NEMC_BUILD_DIR, 'nemc-dev-runner.exe');
        copyIfExists(nemcExe, path.join(BIN_OUT_DIR, 'nemc-dev-runner.exe'));
        copyIfExists(
            path.join(NEMC_RUNNER_DIR, 'LICENSE'),
            path.join(LICENSE_OUT_DIR, 'LICENSE-NEMC-Dev-Runner-Apache-2.0.txt')
        );
    }

    copyIfExists(path.join(NETHERLINK_DIR, 'LICENSE'), path.join(LICENSE_OUT_DIR, 'LICENSE-NetherLink.txt'));
    copyIfExists(path.join(NETHERLINK_DIR, 'third_party', 'zstd', 'LICENSE'), path.join(LICENSE_OUT_DIR, 'LICENSE-zstd.txt'));
    copyIfExists(
        path.join(NETHERLINK_DIR, 'third_party', 'licenses', 'Apache-2.0.txt'),
        path.join(LICENSE_OUT_DIR, 'LICENSE-ZXing-Apache-2.0.txt')
    );
    copyIfExists(path.join(DEPS_DIR, 'dyn', 'LICENSE.txt'), path.join(LICENSE_OUT_DIR, 'LICENSE-Dynarmic-0BSD.txt'));

    console.log('[nlk:build] NetherLink 与 APK 动态转译器构建及同步完成！');
}

try {
    main();
} catch (error) {
    console.error('[nlk:build] 失败:', error instanceof Error ? error.message : error);
    process.exit(1);
}
