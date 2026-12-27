const cp = require('child_process');
const fs = require('fs');
const https = require('https');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const TEMPS_DIR = path.join(ROOT_DIR, 'temps');
const ANDROID_PROJECT_DIR = path.join(ROOT_DIR, 'native', 'netherlink', 'android');
const BIN_ANDROID_DIR = path.join(ROOT_DIR, 'bin', 'android');

const CMDLINE_TOOLS_URLS = [
    'https://googledownloads.cn/android/repository/commandlinetools-win-11076708_latest.zip',
    'https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip',
];
const JDK17_URLS = [
    'https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/windows/OpenJDK17U-jdk_x64_windows_hotspot_17.0.14_7.zip',
    'https://mirrors.aliyun.com/eclipse/temurin-compliance/temurin/17/OpenJDK17U-jdk_x64_windows_hotspot_17.0.14_7.zip',
    'https://aka.ms/download-jdk/microsoft-jdk-17-windows-x64.zip',
    'https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse',
];

const REQUIRED_BUILD_TOOLS = '35.0.0';
const REQUIRED_COMPILE_SDK = '35';
const REQUIRED_NDK = '27.3.13750724';
const REQUIRED_CMAKE = '3.31.6';

function downloadFile(url, destFile, redirectsLeft = 6) {
    if (redirectsLeft < 0) {
        return Promise.reject(new Error('Too many redirects'));
    }
    return new Promise((resolve, reject) => {
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        const req = https.get(
            url,
            {
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    Accept: '*/*',
                },
                timeout: 45_000,
            },
            res => {
                const code = res.statusCode || 0;
                if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
                    res.resume();
                    const nextUrl = new URL(res.headers.location, url).href;
                    downloadFile(nextUrl, destFile, redirectsLeft - 1).then(resolve, reject);
                    return;
                }
                if (code < 200 || code >= 300) {
                    res.resume();
                    reject(new Error(`HTTP ${code} for ${url}`));
                    return;
                }
                const total = Number(res.headers['content-length'] || 0);
                let downloaded = 0;
                let lastLogPct = -10;
                const ws = fs.createWriteStream(destFile);
                res.on('data', chunk => {
                    downloaded += chunk.length;
                    if (total > 0) {
                        const pct = Math.floor((downloaded / total) * 100);
                        if (pct >= lastLogPct + 20) {
                            lastLogPct = pct;
                            console.log(
                                `[nlk:apk] 下载进度 ${path.basename(destFile)}: ${pct}% (${(downloaded / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)} MB)`
                            );
                        }
                    }
                });
                res.pipe(ws);
                ws.on('finish', () => {
                    if (!res.complete || (total > 0 && downloaded !== total)) {
                        try {
                            fs.rmSync(destFile, { force: true });
                        } catch {}
                        reject(new Error(`Incomplete HTTP download for ${url} (${downloaded}/${total} bytes)`));
                        return;
                    }
                    resolve();
                });
                ws.on('error', err => {
                    try {
                        fs.rmSync(destFile, { force: true });
                    } catch {}
                    reject(err);
                });
                res.on('error', err => {
                    ws.destroy();
                    try {
                        fs.rmSync(destFile, { force: true });
                    } catch {}
                    reject(err);
                });
            }
        );
        req.on('timeout', () => {
            req.destroy(new Error(`Timeout downloading ${url}`));
        });
        req.on('error', reject);
    });
}

async function downloadWithFallback(urls, destFile) {
    let lastErr;
    for (const u of urls) {
        try {
            console.log(`[nlk:apk] 正在下载 ${u} ...`);
            await downloadFile(u, destFile);
            return;
        } catch (err) {
            lastErr = err;
            console.warn(`[nlk:apk] 下载源失败 (${u}): ${err.message}`);
        }
    }
    throw lastErr || new Error('All download URLs failed');
}

function extractZip(zipPath, destDir) {
    fs.mkdirSync(destDir, { recursive: true });
    const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(tarExe)) {
        const res = cp.spawnSync(tarExe, ['-xf', zipPath, '-C', destDir], { stdio: 'inherit' });
        if (res.status === 0) {
            return;
        }
    }
    const psRes = cp.spawnSync(
        'powershell.exe',
        [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
        ],
        { stdio: 'inherit' }
    );
    if (psRes.status !== 0) {
        throw new Error(`解压失败: ${zipPath}`);
    }
}

function detectJavaMajorVersion(javaHome) {
    if (!javaHome) {
        return 0;
    }
    const javaExe = path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (!fs.existsSync(javaExe)) {
        return 0;
    }
    const res = cp.spawnSync(javaExe, ['-version'], { encoding: 'utf8' });
    const text = `${res.stdout || ''}\n${res.stderr || ''}`;
    const match = /version\s+"(\d+)(?:\.(\d+))?/.exec(text);
    if (!match) {
        return 0;
    }
    const first = Number(match[1]);
    return first === 1 ? Number(match[2] || 0) : first;
}

async function ensureGradleCompatibleJdk() {
    const candidates = [
        process.env.JAVA_HOME,
        'D:\\JDK\\JDK17',
        'D:\\JDK\\JDK21',
        path.join(TEMPS_DIR, 'jdk-17'),
    ].filter(Boolean);

    for (const dir of candidates) {
        if (!fs.existsSync(dir)) {
            continue;
        }
        // 处理解压后嵌套一层 jdk-17.x.x+x 子目录的情况
        const majorDirect = detectJavaMajorVersion(dir);
        if (majorDirect >= 17 && majorDirect <= 21) {
            return dir;
        }
        try {
            for (const sub of fs.readdirSync(dir)) {
                const fullSub = path.join(dir, sub);
                const majorSub = detectJavaMajorVersion(fullSub);
                if (majorSub >= 17 && majorSub <= 21) {
                    return fullSub;
                }
            }
        } catch {
            // ignore
        }
    }

    const jdkContainer = path.join(TEMPS_DIR, 'jdk-17');
    const jdkZip = path.join(TEMPS_DIR, 'temurin-jdk17.zip');
    console.log('[nlk:apk] 正在准备 Gradle 8.11 兼容的 OpenJDK 17 构建环境...');
    await downloadWithFallback(JDK17_URLS, jdkZip);
    extractZip(jdkZip, jdkContainer);
    fs.rmSync(jdkZip, { force: true });

    for (const sub of fs.readdirSync(jdkContainer)) {
        const fullSub = path.join(jdkContainer, sub);
        if (detectJavaMajorVersion(fullSub) >= 17) {
            return fullSub;
        }
    }
    throw new Error('未能初始化 JDK 17');
}

function isSdkComplete(sdkDir) {
    if (!sdkDir || !fs.existsSync(sdkDir)) {
        return false;
    }
    return (
        fs.existsSync(path.join(sdkDir, 'platforms', `android-${REQUIRED_COMPILE_SDK}`, 'android.jar')) &&
        fs.existsSync(path.join(sdkDir, 'build-tools', REQUIRED_BUILD_TOOLS, 'lib', 'd8.jar')) &&
        fs.existsSync(path.join(sdkDir, 'ndk', REQUIRED_NDK, 'build', 'cmake', 'android.toolchain.cmake')) &&
        fs.existsSync(path.join(sdkDir, 'cmake', REQUIRED_CMAKE, 'bin', 'cmake.exe'))
    );
}

async function ensureAndroidSdk(javaHome) {
    const existingEnvSdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
    if (isSdkComplete(existingEnvSdk)) {
        return existingEnvSdk;
    }

    const sdkDir = path.join(TEMPS_DIR, 'android-sdk');
    if (isSdkComplete(sdkDir)) {
        return sdkDir;
    }

    fs.mkdirSync(sdkDir, { recursive: true });
    let sdkManagerBat = path.join(sdkDir, 'cmdline-tools', 'latest', 'bin', 'sdkmanager.bat');
    if (!fs.existsSync(sdkManagerBat)) {
        const cmdZip = path.join(TEMPS_DIR, 'cmdline-tools.zip');
        const unpackDir = path.join(TEMPS_DIR, 'cmdline-unpack');
        await downloadWithFallback(CMDLINE_TOOLS_URLS, cmdZip);
        fs.rmSync(unpackDir, { recursive: true, force: true });
        extractZip(cmdZip, unpackDir);
        fs.rmSync(cmdZip, { force: true });

        const latestDir = path.join(sdkDir, 'cmdline-tools', 'latest');
        fs.rmSync(latestDir, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(latestDir), { recursive: true });
        fs.renameSync(path.join(unpackDir, 'cmdline-tools'), latestDir);
        fs.rmSync(unpackDir, { recursive: true, force: true });
    }

    const env = {
        ...process.env,
        JAVA_HOME: javaHome,
        ANDROID_HOME: sdkDir,
        ANDROID_SDK_ROOT: sdkDir,
        PATH: `${path.join(javaHome, 'bin')};${process.env.PATH || ''}`,
    };

    const yesInput = 'y\n'.repeat(30);
    const packages = [
        'platform-tools',
        `platforms;android-${REQUIRED_COMPILE_SDK}`,
        `build-tools;${REQUIRED_BUILD_TOOLS}`,
        `ndk;${REQUIRED_NDK}`,
        `cmake;${REQUIRED_CMAKE}`,
    ];

    console.log('[nlk:apk] 正在接受 Android SDK 许可并安装编译组件:', packages.join(', '));
    cp.spawnSync('cmd.exe', ['/c', sdkManagerBat, `--sdk_root=${sdkDir}`, '--licenses'], {
        env,
        input: yesInput,
        stdio: ['pipe', 'ignore', 'inherit'],
    });

    const installRes = cp.spawnSync(
        'cmd.exe',
        ['/c', sdkManagerBat, `--sdk_root=${sdkDir}`, ...packages],
        {
            env,
            input: yesInput,
            stdio: ['pipe', 'inherit', 'inherit'],
        }
    );
    if (installRes.status !== 0 || !isSdkComplete(sdkDir)) {
        // 国内网络尝试切 googledownloads.cn 镜像代理或二次重试补齐
        const retryEnv = {
            ...env,
            SDKMANAGER_OPTS: '-Dcom.android.sdklib.toolsdir=',
        };
        const retryRes = cp.spawnSync(
            'cmd.exe',
            ['/c', sdkManagerBat, `--sdk_root=${sdkDir}`, '--no_https', ...packages],
            {
                env: retryEnv,
                input: yesInput,
                stdio: ['pipe', 'inherit', 'inherit'],
            }
        );
        if (retryRes.status !== 0 || !isSdkComplete(sdkDir)) {
            throw new Error('Android SDK/NDK 编译组件安装未完成');
        }
    }

    return sdkDir;
}

function readApkVersionName() {
    const gradleText = fs.readFileSync(path.join(ANDROID_PROJECT_DIR, 'app', 'build.gradle.kts'), 'utf8');
    const m = /versionName\s*=\s*"([^"]+)"/.exec(gradleText);
    if (!m) {
        throw new Error('无法从 build.gradle.kts 解析 versionName');
    }
    return m[1];
}

async function main() {
    if (process.platform !== 'win32') {
        throw new Error('当前 Android APK 自动化构建脚本仅配置 Windows 环境');
    }

    const javaHome = await ensureGradleCompatibleJdk();
    console.log(`[nlk:apk] 使用 JAVA_HOME: ${javaHome}`);

    const sdkDir = await ensureAndroidSdk(javaHome);
    console.log(`[nlk:apk] 使用 ANDROID_SDK_ROOT: ${sdkDir}`);

    const escapedSdk = sdkDir.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
    fs.writeFileSync(path.join(ANDROID_PROJECT_DIR, 'local.properties'), `sdk.dir=${escapedSdk}\n`, 'utf8');

    const env = {
        ...process.env,
        JAVA_HOME: javaHome,
        ANDROID_HOME: sdkDir,
        ANDROID_SDK_ROOT: sdkDir,
        PATH: `${path.join(javaHome, 'bin')};${process.env.PATH || ''}`,
    };

    console.log('[nlk:apk] 正在编译正式签名版 MCDevBench Release APK ...');
    const gradlewBat = path.join(ANDROID_PROJECT_DIR, 'gradlew.bat');
    const buildRes = cp.spawnSync(
        'cmd.exe',
        ['/c', gradlewBat, ':app:assembleRelease', '--no-daemon'],
        {
            cwd: ANDROID_PROJECT_DIR,
            env,
            stdio: 'inherit',
        }
    );
    if (buildRes.status !== 0) {
        throw new Error(`Gradle assembleRelease 失败 (退出码 ${buildRes.status})`);
    }

    const builtApk = path.join(
        ANDROID_PROJECT_DIR,
        'app',
        'build',
        'outputs',
        'apk',
        'release',
        'app-release.apk'
    );
    if (!fs.existsSync(builtApk)) {
        throw new Error(`未找到编译产物: ${builtApk}`);
    }

    // 严格校验正式发布签名（禁止 Debug 签名混入分发目录）
    const apksignerBat = path.join(sdkDir, 'build-tools', REQUIRED_BUILD_TOOLS, 'apksigner.bat');
    const verifyRes = cp.spawnSync('cmd.exe', ['/c', apksignerBat, 'verify', '--print-certs', builtApk], {
        env,
        encoding: 'utf8',
    });
    if (verifyRes.status !== 0) {
        throw new Error(`APK 签名校验失败:\n${verifyRes.stdout}\n${verifyRes.stderr}`);
    }
    if (/CN=Android Debug/i.test(verifyRes.stdout)) {
        throw new Error('APK 仍为 Android Debug 调试签名，未命中正式发布密钥！');
    }
    console.log('[nlk:apk] 正式发布签名校验通过:\n' + verifyRes.stdout.trim());

    // 校验包名与版本号
    const aapt2Exe = path.join(sdkDir, 'build-tools', REQUIRED_BUILD_TOOLS, 'aapt2.exe');
    if (fs.existsSync(aapt2Exe)) {
        const badging = cp.spawnSync(aapt2Exe, ['dump', 'badging', builtApk], { encoding: 'utf8' });
        const firstLine = (badging.stdout || '').split(/\r?\n/)[0] || '';
        console.log(`[nlk:apk] APK 包元数据: ${firstLine}`);
        if (!firstLine.includes("name='dev.mcdevbench.app'")) {
            throw new Error(`APK applicationId 校验异常: ${firstLine}`);
        }
    }

    const version = readApkVersionName();
    const outApkName = `MCDevBench-${version}.apk`;
    fs.mkdirSync(BIN_ANDROID_DIR, { recursive: true });

    // 清理旧版本 APK 避免随 VSIX 重复打包
    for (const existing of fs.readdirSync(BIN_ANDROID_DIR)) {
        if (/^(?:NetherLink|MC-Dev-Tools|MCDevBench).*\.apk$/i.test(existing) && existing !== outApkName) {
            fs.rmSync(path.join(BIN_ANDROID_DIR, existing), { force: true });
            console.log(`[nlk:apk] 已清理旧 APK: bin/android/${existing}`);
        }
    }

    const destApk = path.join(BIN_ANDROID_DIR, outApkName);
    fs.copyFileSync(builtApk, destApk);
    const sizeMB = (fs.statSync(destApk).size / 1048576).toFixed(2);
    console.log(`[nlk:apk] 已同步全新定制版 APK: bin/android/${outApkName} (${sizeMB} MB)`);
}

main().catch(err => {
    console.error('[nlk:apk] 失败:', err instanceof Error ? err.message : err);
    process.exit(1);
});
