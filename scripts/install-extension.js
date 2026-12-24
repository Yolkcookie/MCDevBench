const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

function runCommand(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = IS_WIN
            ? cp.spawn([command, ...args].join(' '), {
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
            return `"${firstLine}"`;
        }
    }
    return 'code.cmd';
}

async function buildPackageAndInstall() {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    const vsixName = `${pkg.name}-${pkg.version}.vsix`;
    const vsixPath = path.join(ROOT_DIR, vsixName);
    const localVsceBin = path.join(
        ROOT_DIR,
        'node_modules',
        '.bin',
        IS_WIN ? 'vsce.cmd' : 'vsce'
    );

    console.log(`\n[mcdev-tools] 正在编译并打包 ${vsixName} ...`);
    if (fs.existsSync(localVsceBin)) {
        // vsce package 会自动触发 package.json 中的 vscode:prepublish (compile + compile:webview)
        await runCommand(`"${localVsceBin}"`, ['package', '--out', `"${vsixPath}"`]);
    } else {
        const npxCmd = IS_WIN ? 'npx.cmd' : 'npx';
        await runCommand(npxCmd, ['@vscode/vsce', 'package', '--out', `"${vsixPath}"`]);
    }

    const codeCli = resolveCodeCli();
    if (pkg.publisher && pkg.publisher.toLowerCase() !== 'dofes') {
        const listRes = cp.spawnSync(`${codeCli} --list-extensions`, { encoding: 'utf8', shell: true });
        if (listRes.status === 0 && (listRes.stdout || '').toLowerCase().includes('dofes.mcdev-tools')) {
            console.log('[mcdev-tools] 检测到旧发布者扩展 dofes.mcdev-tools，正在自动卸载以避免命令冲突...');
            cp.spawnSync(`${codeCli} --uninstall-extension dofes.mcdev-tools`, { stdio: 'inherit', shell: true });
        }
    }
    console.log(`[mcdev-tools] 正在安装扩展到 VS Code (${vsixName}) ...`);
    await runCommand(codeCli, ['--install-extension', `"${vsixPath}"`, '--force']);
    console.log(`[mcdev-tools] 编译并自动安装完成: ${pkg.publisher}.${pkg.name}@${pkg.version}`);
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
                console.log(`\n[mcdev-tools] 检测到文件变更: ${changedFile}`);
            }
            await buildPackageAndInstall();
        } catch (err) {
            console.error('[mcdev-tools] 自动编译/安装失败:', err instanceof Error ? err.message : err);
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

    console.log('[mcdev-tools] 已开启监听自动编译安装模式 (src/, webview/src/, package.json)...');
    void trigger();
}

async function main() {
    const isWatch = process.argv.includes('--watch');
    if (isWatch) {
        startWatchMode();
    } else {
        await buildPackageAndInstall();
    }
}

main().catch((error) => {
    console.error('[mcdev-tools] 执行失败:', error instanceof Error ? error.message : error);
    process.exit(1);
});
