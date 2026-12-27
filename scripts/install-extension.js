const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

function quoteWinArg(arg) {
    const s = String(arg);
    if (s.startsWith('"') && s.endsWith('"')) {
        return s;
    }
    return /[\s"&|<>^()]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

function runCommand(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = IS_WIN
            ? cp.spawn([quoteWinArg(command), ...args.map(quoteWinArg)].join(' '), {
                cwd: ROOT_DIR,
                stdio: 'inherit',
                shell: true,
                ...options,
            })
            : cp.spawn(command, args, {
                cwd: ROOT_DIR,
                stdio: 'inherit',
                ...options,
            });
        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`${command} ${args.join(' ')} 退出码: ${code}`));
            }
        });
    });
}

function resolveCodeCli() {
    if (!IS_WIN) {
        return 'code';
    }
    const whereResult = cp.spawnSync('where.exe', ['code.cmd'], { encoding: 'utf8' });
    if (whereResult.status === 0 && whereResult.stdout) {
        const firstLine = whereResult.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
        if (firstLine && fs.existsSync(firstLine)) {
            return firstLine;
        }
    }
    return 'code.cmd';
}

function releaseInstalledExtensionLocks() {
    if (!IS_WIN) {
        return;
    }
    const localNlk = path.join(ROOT_DIR, 'bin', 'native', 'windows', 'x64', 'nlk.exe');
    if (fs.existsSync(localNlk)) {
        for (const sub of [['apk-agent', 'stop'], ['pc-agent', 'stop'], ['daemon', 'stop']]) {
            cp.spawnSync(localNlk, sub, { stdio: 'ignore', windowsHide: true, timeout: 6000 });
        }
    }
    // 清理从 .vscode\extensions\...\mcdevbench* 目录启动后残留占用二进制文件的守护进程
    const psScript = [
        'Get-Process -Name "nl_apk_host","nlk" -ErrorAction SilentlyContinue |',
        'Where-Object { $_.Path -like "*.vscode\\extensions\\*mcdevbench*" } |',
        'Stop-Process -Force -ErrorAction SilentlyContinue',
    ].join(' ');
    cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 6000,
    });
}

async function buildPackageAndInstall(skipInstall = false) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    const baseLabel = String(pkg.displayName || 'MCDevBench').replace(/[^A-Za-z0-9._-]+/g, '') || 'MCDevBench';
    const vsixName = `${baseLabel}-${pkg.version}.vsix`;
    const vsixPath = path.join(ROOT_DIR, vsixName);
    const localVsceBin = path.join(
        ROOT_DIR,
        'node_modules',
        '.bin',
        IS_WIN ? 'vsce.cmd' : 'vsce'
    );

    // 自动清理根目录下旧命名的 mcdev-tools-*.vsix 与旧版本 MCDevBench-*.vsix 构建产物
    try {
        for (const entry of fs.readdirSync(ROOT_DIR)) {
            if (
                /^mcdev-tools-.*\.vsix$/i.test(entry) ||
                (/^mcdevbench-.*\.vsix$/i.test(entry) && entry.toLowerCase() !== vsixName.toLowerCase())
            ) {
                fs.rmSync(path.join(ROOT_DIR, entry), { force: true });
            }
        }
    } catch {
        // ignore
    }

    console.log(`\n[MCDevBench] 正在编译并打包 ${vsixName} ...`);
    if (fs.existsSync(localVsceBin)) {
        // vsce package 会自动触发 package.json 中的 vscode:prepublish (compile + compile:webview)
        await runCommand(localVsceBin, ['package', '--out', vsixPath]);
    } else {
        const npxCmd = IS_WIN ? 'npx.cmd' : 'npx';
        await runCommand(npxCmd, ['@vscode/vsce', 'package', '--out', vsixPath]);
    }

    if (skipInstall) {
        console.log(`[MCDevBench] 已完成打包（跳过本地 VS Code 覆盖安装）: ${vsixName}`);
        return;
    }

    const codeCli = resolveCodeCli();
    const selfId = `${String(pkg.publisher || '').toLowerCase()}.${String(pkg.name || '').toLowerCase()}`;
    const legacyExtIds = ['dofes.mcdev-tools', 'yolkcookie.mcdev-tools'].filter(id => id !== selfId);
    const listRes = IS_WIN
        ? cp.spawnSync(`${quoteWinArg(codeCli)} --list-extensions`, { encoding: 'utf8', shell: true })
        : cp.spawnSync(codeCli, ['--list-extensions'], { encoding: 'utf8' });
    if (listRes.status === 0 && listRes.stdout) {
        const installedLower = listRes.stdout
            .split(/\r?\n/)
            .map(s => s.trim().toLowerCase())
            .filter(Boolean);
        for (const legacyId of legacyExtIds) {
            if (installedLower.includes(legacyId)) {
                console.log(`[MCDevBench] 检测到旧扩展 ID ${legacyId}，正在自动卸载以避免命令与面板冲突...`);
                if (IS_WIN) {
                    cp.spawnSync(`${quoteWinArg(codeCli)} --uninstall-extension ${legacyId}`, {
                        stdio: 'inherit',
                        shell: true,
                    });
                } else {
                    cp.spawnSync(codeCli, ['--uninstall-extension', legacyId], { stdio: 'inherit' });
                }
            }
        }
    }
    console.log(`[MCDevBench] 正在安装扩展到 VS Code (${vsixName}) ...`);
    releaseInstalledExtensionLocks();
    await runCommand(codeCli, ['--install-extension', vsixPath, '--force']);
    console.log(`[MCDevBench] 编译并自动安装完成: ${pkg.publisher}.${pkg.name}@${pkg.version}`);
}

function startWatchMode() {
    const watchTargets = [
        path.join(ROOT_DIR, 'src'),
        path.join(ROOT_DIR, 'webview', 'src'),
        path.join(ROOT_DIR, 'package.json'),
    ].filter(p => fs.existsSync(p));

    let timer = null;
    let running = false;
    let pendingRebuild = false;

    const trigger = async (changedFile) => {
        if (running) {
            pendingRebuild = true;
            return;
        }
        running = true;
        try {
            if (changedFile) {
                console.log(`\n[MCDevBench] 检测到文件变更: ${changedFile}`);
            }
            await buildPackageAndInstall();
        } catch (err) {
            console.error('[MCDevBench] 自动编译/安装失败:', err instanceof Error ? err.message : err);
        } finally {
            running = false;
            if (pendingRebuild) {
                pendingRebuild = false;
                void trigger('合并的后续变更');
            }
        }
    };

    const schedule = (label) => {
        if (timer) {
            clearTimeout(timer);
        }
        timer = setTimeout(() => {
            timer = null;
            void trigger(label);
        }, 600);
    };

    for (const target of watchTargets) {
        const stat = fs.statSync(target);
        if (stat.isDirectory()) {
            fs.watch(target, { recursive: true }, (_event, filename) => {
                if (!filename) return;
                if (filename.endsWith('.tmp') || filename.includes('~')) return;
                schedule(path.join(path.basename(target), filename));
            });
        } else {
            fs.watch(target, () => {
                schedule(path.basename(target));
            });
        }
    }

    console.log('[MCDevBench] 已开启监听自动编译安装模式 (src/, webview/src/, package.json)...');
    void trigger();
}

async function main() {
    const isWatch = process.argv.includes('--watch');
    const skipInstall = process.argv.includes('--no-install') || process.argv.includes('--package-only');
    if (isWatch) {
        startWatchMode();
    } else {
        await buildPackageAndInstall(skipInstall);
    }
}

main().catch((error) => {
    console.error('[MCDevBench] 执行失败:', error instanceof Error ? error.message : error);
    process.exit(1);
});
