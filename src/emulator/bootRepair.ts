/**
 * 安卓模拟器启动期 Bootloop（zygote / system_server 崩溃循环）检测与无损元数据自愈纯函数模块。
 * 独立于 vscode API，便于在 Node 单元测试中直接验证各类异常断电损坏场景。
 */

export interface ZygoteProgressState {
    /** 最新记录的非空 zygote PID 列表字符串（如 "2884 2885"） */
    readonly nextPids: string;
    /** 本轮采样是否检测到 zygote 发生崩溃重启或停止 */
    readonly crashed: boolean;
}

export interface BootCrashDiagnosis {
    /** 是否检测到任何可自动无损修复的系统启动元数据损坏 */
    readonly needsRepair: boolean;
    /** `/data/system/environ/classpath` 损坏或 SELinux 标签退化导致 BOOTCLASSPATH 缺失 */
    readonly hasClasspathIssue: boolean;
    /** `/data/misc/apexdata/com.android.permission/access.abx` 权限缓存截断损坏 */
    readonly hasAccessAbxIssue: boolean;
    /** `/data/system/users/0/settings_*.xml` 等系统设置或状态 ABX/XML 截断乱码导致 SettingsProvider 崩溃 */
    readonly hasSettingsOrXmlIssue: boolean;
    /** `/data/system`、`/data/misc` 或 `/data/data`（`/data/user/0`）发生 SELinux 标签错位触发 avc: denied */
    readonly hasSelinuxDataDenial: boolean;
    /** 核心系统 Provider（如 `android.process.acore` / `ContactsProvider2`）因断电残留损坏 `-shm` 或标签错位无法打开 SQLite */
    readonly hasAppProviderDbIssue: boolean;
    /** 从 `No fallback file found for: /data/...` 日志中直接提取出的损坏文件绝对路径列表 */
    readonly explicitCorruptedPaths: readonly string[];
}

export interface PostBootAppCrashDiagnosis {
    /** 开机完成后是否检测到系统核心应用进程崩溃（如 `android.process.acore`）或应用数据 SELinux 拒绝 */
    readonly needsRepair: boolean;
    /** 是否检测到 `android.process.acore` / `ContactsProvider` / `MediaProvider` 等核心进程崩溃或 SQLite 打开异常 */
    readonly hasProviderCrash: boolean;
    /** 是否检测到 `/data/data`、`/data/user`、`/data/system` 或 `*_app_data_file` 的 SELinux `avc: denied` */
    readonly hasSelinuxAppDataDenial: boolean;
}

/**
 * 根据连续轮询到的 `init.svc.zygote` 状态与 `pidof zygote64 zygote` 输出，
 * 判断 zygote 是否刚刚发生过崩溃重启（解决仅靠 `zygoteState === 'restarting'` 因重启极快而漏检的问题）。
 */
export function detectZygoteCrashProgress(
    prevPids: string,
    rawCurrentPids: string,
    rawZygoteState: string
): ZygoteProgressState {
    const state = rawZygoteState.trim().toLowerCase();
    const normalizedCurrent = rawCurrentPids
        .trim()
        .split(/\s+/)
        .filter(tok => /^\d+$/.test(tok))
        .sort((a, b) => Number(a) - Number(b))
        .join(' ');

    if (state === 'restarting' || state === 'stopped') {
        return {
            nextPids: normalizedCurrent || prevPids,
            crashed: Boolean(prevPids) || state === 'restarting',
        };
    }

    if (prevPids && normalizedCurrent && prevPids !== normalizedCurrent) {
        return {
            nextPids: normalizedCurrent,
            crashed: true,
        };
    }

    return {
        nextPids: normalizedCurrent || prevPids,
        crashed: false,
    };
}

/**
 * 分析 Android crash/system/main logcat 尾部日志，识别因 QEMU 非正常断电或强杀引发的系统启动元数据损坏类型。
 */
export function diagnoseAndroidBootCrashLog(logText: string): BootCrashDiagnosis {
    const text = logText || '';
    const hasClasspathIssue = /\bBOOTCLASSPATH\b|derive_classpath/i.test(text);
    const hasAccessAbxIssue = /com\.android\.permission\/access\.abx/i.test(text);
    const hasSettingsOrXmlIssue =
        /SettingsProvider|SettingsState|ResilientAtomicFile[^\r\n]*(?:corrupt|Failed to read|fallback)|No fallback file found for:\s*\/data\/|parse settings xml failed|XmlPullParserException/i.test(
            text
        );
    const hasSelinuxDataDenial =
        /avc:\s+denied\s+\{[^}]+\}\s+for\s+[^\r\n]*?(?:(?:path|name)="?(?:\/data\/(?:system|misc|data|user|user_de)\/|compat_framework_overrides\.xml|contacts2\.db)|tcontext=u:object_r:(?:app|privapp|system_app)_data_file)/i.test(
            text
        );
    const hasAppProviderDbIssue =
        /(?:android\.process\.acore|android\.process\.media|ContactsProvider2?|TelephonyProvider|MediaProvider)[\s\S]{0,600}?(?:SQLiteCantOpenDatabaseException|SQLiteDiskIOException|SQLiteCorruptException)|SQLiteCantOpenDatabaseException[\s\S]{0,240}?\/data\/(?:user|user_de|data)\/\d+\/com\.android\.providers\./i.test(
            text
        );

    const explicitSet = new Set<string>();
    const fallbackRegex = /No fallback file found for:\s*(\/data\/[A-Za-z0-9_./-]+\.xml)\b/g;
    let match: RegExpExecArray | null;
    while ((match = fallbackRegex.exec(text)) !== null) {
        const candidate = match[1];
        // 安全白名单：仅允许清理可由系统服务自动重建的 users/0 设置/状态 XML 与 appcompat 覆盖缓存，严禁触碰 packages.xml
        if (
            /^\/data\/system\/users\/\d+\/(?:settings_[a-z0-9_]+|appwidgets|wallpaper_info|app_idle_stats)\.xml$/i.test(
                candidate
            ) ||
            /^\/data\/misc\/appcompat\/[A-Za-z0-9_.-]+\.xml$/i.test(candidate)
        ) {
            explicitSet.add(candidate);
        }
    }

    const needsRepair =
        hasClasspathIssue ||
        hasAccessAbxIssue ||
        hasSettingsOrXmlIssue ||
        hasSelinuxDataDenial ||
        hasAppProviderDbIssue ||
        explicitSet.size > 0;

    return {
        needsRepair,
        hasClasspathIssue,
        hasAccessAbxIssue,
        hasSettingsOrXmlIssue,
        hasSelinuxDataDenial,
        hasAppProviderDbIssue,
        explicitCorruptedPaths: [...explicitSet],
    };
}

/**
 * 生成在 `adb root` shell 内执行的无损元数据扫描与修复命令（通过 Base64 解码交由 `/system/bin/sh` 执行以避免引号/括号转义问题）。
 * - 自动校验并仅移除已截断/乱码的可重建系统设置 XML（`abx2xml` 与 `<?xml` 双重校验），完整保留已安装游戏 APK、连接器配对及 `packages.xml`；
 * - 统一恢复 `/data/system` 与 `/data/misc` 关键子目录的 SELinux 安全上下文。
 */
export function buildAndroidBootRepairShellCommand(diagnosis: BootCrashDiagnosis, forceXmlScan = false): string {
    const lines: string[] = ['set +e', 'repaired=0'];

    if (diagnosis.hasClasspathIssue) {
        lines.push(
            'rm -f /data/system/environ/classpath /data/system/environ/classpath.tmp',
            'restorecon -RF /data/system/environ >/dev/null 2>&1 || true',
            '/apex/com.android.sdkext/bin/derive_classpath >/dev/null 2>&1 || true',
            'restorecon -RF /data/system/environ >/dev/null 2>&1 || true',
            'repaired=1'
        );
    }

    if (diagnosis.hasAccessAbxIssue) {
        lines.push(
            'rm -f /data/misc/apexdata/com.android.permission/access.abx*',
            'rm -f /data/misc_de/0/apexdata/com.android.permission/access.abx*',
            'restorecon -RF /data/misc/apexdata /data/misc_de/0/apexdata >/dev/null 2>&1 || true',
            'repaired=1'
        );
    }

    for (const explicitPath of diagnosis.explicitCorruptedPaths) {
        lines.push(`rm -f '${explicitPath}' '${explicitPath}.fallback' '${explicitPath}.tmp'`, 'repaired=1');
    }

    if (diagnosis.hasSettingsOrXmlIssue || diagnosis.hasSelinuxDataDenial || forceXmlScan) {
        lines.push(
            'for f in /data/system/users/0/settings_*.xml /data/system/users/0/appwidgets.xml /data/system/users/0/wallpaper_info.xml /data/system/users/0/app_idle_stats.xml /data/misc/appcompat/*.xml; do',
            '  [ -f "$f" ] || continue',
            '  if [ ! -s "$f" ]; then',
            '    rm -f "$f" "$f.fallback" "$f.tmp"',
            '    repaired=1',
            '    continue',
            '  fi',
            '  if abx2xml "$f" /dev/null >/dev/null 2>&1; then',
            '    continue',
            '  fi',
            '  if head -c 64 "$f" 2>/dev/null | grep -q "<?xml"; then',
            '    continue',
            '  fi',
            '  rm -f "$f" "$f.fallback" "$f.tmp"',
            '  repaired=1',
            'done'
        );
    }

    // 清理系统内置 Provider 因非正常断电截断的 SQLite WAL 共享内存临时映射文件（打开数据库时由 SQLite 自动干净重建，不丢主库数据）
    lines.push(
        'rm -f /data/data/com.android.providers.*/databases/*-shm /data/user/0/com.android.providers.*/databases/*-shm /data/user_de/0/com.android.providers.*/databases/*-shm >/dev/null 2>&1 || true',
        'restorecon -RF /data/system/environ /data/system/users/0 /data/misc/appcompat /data/misc/apexdata /data/misc_de/0/apexdata >/dev/null 2>&1 || true',
        'restorecon -RD /data/data /data/user_de/0 >/dev/null 2>&1 || true'
    );
    if (diagnosis.hasSelinuxDataDenial || diagnosis.hasAppProviderDbIssue) {
        lines.push('repaired=1');
    }
    lines.push('sync', 'echo "MCDEV_REPAIRED=$repaired"');

    const script = lines.join('\n');
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    return `echo ${b64} | base64 -d | sh`;
}

/**
 * 构建每次模拟器开机完成后强制保障设备置备状态与国内网络免 Captive Portal 校验的 `adb shell` 命令。
 * 当断电导致 `settings_secure.xml` / `settings_global.xml` 被系统重建为空表时，`device_provisioned` 与 `user_setup_complete`
 * 会退回 `0`，导致 Android 15 `com.android.settings`（设置主页）报 `Device is not provisioned, exiting Settings` 闪退无法打开。
 */
export function buildAndroidProvisionSettingsCommand(): string {
    return [
        'settings put global device_provisioned 1',
        'settings put secure user_setup_complete 1',
        'settings put global captive_portal_mode 0',
        'settings put secure show_ime_with_hard_keyboard 0',
        'settings put global charging_sounds_enabled 0',
        'settings put secure charging_sounds_enabled 0',
        'settings put system sound_effects_enabled 0',
        'settings put system lockscreen_sounds_enabled 0',
        'settings put system haptic_feedback_enabled 0',
        'settings put system dtmf_tone_when_dialing 0',
        'cmd audio set-ringer-mode NORMAL >/dev/null 2>&1 || true',
        'cmd media_session volume --stream 2 --adj unmute >/dev/null 2>&1 || true',
        'cmd media_session volume --stream 2 --set 1 >/dev/null 2>&1 || true',
        'cmd media_session volume --stream 1 --adj unmute >/dev/null 2>&1 || true',
        'cmd media_session volume --stream 5 --adj unmute >/dev/null 2>&1 || true',
        'cmd media_session volume --stream 4 --adj mute >/dev/null 2>&1 || true',
        'cmd media_session volume --stream 3 --adj unmute >/dev/null 2>&1 || true',
        'cmd media_session volume --stream 3 --set 15 >/dev/null 2>&1 || true',
    ].join('; ');
}

/**
 * 检测开机完成后（`sys.boot_completed=1`）是否仍存在核心系统应用进程崩溃（如 `“android.process.acore”屡次停止运行`）
 * 或应用私有目录 SELinux 标签错位（这类应用层崩溃不会导致 `zygote` 重启，需在开机初始化阶段静默自愈并收起报错弹窗）。
 */
export function diagnosePostBootAppCrashLog(logText: string): PostBootAppCrashDiagnosis {
    const text = logText || '';
    const hasProviderCrash =
        /Process:\s*(?:android\.process\.acore|android\.process\.media)\b|SQLiteCantOpenDatabaseException[\s\S]{0,260}?(?:\/data\/(?:user|user_de|data)\/\d+\/com\.android\.providers\.|ContactsDatabaseHelper|ContactsProvider2)|Unable to get provider com\.android\.providers\.contacts\.ContactsProvider2/i.test(
            text
        );
    const hasSelinuxAppDataDenial =
        /avc:\s+denied\s+\{[^}]+\}\s+for\s+[^\r\n]*?(?:(?:path|name)="?(?:\/data\/(?:data|user|user_de)\/|contacts2\.db)|scontext=u:r:(?:priv_app|system_app):s0[^\r\n]*?tcontext=u:object_r:(?:app|privapp|system_app)_data_file)|\/data\/(?:user|user_de|data)\/\d+\/[A-Za-z0-9_.]+\/[^:\r\n]+:\s*open failed:\s*EACCES\b/i.test(
            text
        );

    return {
        needsRepair: hasProviderCrash || hasSelinuxAppDataDenial,
        hasProviderCrash,
        hasSelinuxAppDataDenial,
    };
}

/**
 * 生成开机后在 `adb root` 下执行的无损应用数据 SELinux 标签与系统 Provider `-shm` 共享内存文件静默自愈命令，
 * 同时强制重启异常的 `com.android.providers.contacts` 进程、收起系统崩溃弹窗并清空旧 `crash` 缓冲区。
 */
export function buildPostBootAppRepairShellCommand(): string {
    const lines = [
        'set +e',
        'rm -f /data/data/com.android.providers.*/databases/*-shm /data/user/0/com.android.providers.*/databases/*-shm /data/user_de/0/com.android.providers.*/databases/*-shm >/dev/null 2>&1 || true',
        'restorecon -RF /data/system/users/0 /data/misc/appcompat /data/misc/apexdata /data/misc_de/0/apexdata >/dev/null 2>&1 || true',
        'restorecon -RD /data/data /data/user_de/0 >/dev/null 2>&1 || true',
        'am force-stop com.android.providers.contacts >/dev/null 2>&1 || true',
        'am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true',
        'logcat -b crash -c >/dev/null 2>&1 || true',
        'sync',
        'echo "MCDEV_POSTBOOT_REPAIRED=1"',
    ];
    const b64 = Buffer.from(lines.join('\n'), 'utf8').toString('base64');
    return `echo ${b64} | base64 -d | sh`;
}

/**
 * QEMU 安卓模拟器物理姿态 4 象限（每执行一次 `adb emu rotate` 按 `0 -> 1 -> 2 -> 3 -> 0` 循环递增）：
 * - `0`: 0° 标准正立竖屏（`acceleration ≈ 0 : +9.81 : 0`）
 * - `1`: 270° 正立横屏（`acceleration ≈ -9.81 : 0 : 0`）
 * - `2`: 180° 上下颠倒竖屏（`acceleration ≈ 0 : -9.81 : 0`）
 * - `3`: 90° 正立横屏（`acceleration ≈ +9.81 : 0 : 0`）
 */
export type EmulatorPhysicalQuadrant = 0 | 1 | 2 | 3;

/**
 * 解析 `adb emu sensor get acceleration` 输出的物理重力分量，返回不受窗口 `SetWindowPos` 干扰的真实姿态象限。
 */
export function parseEmulatorAccelerationQuadrant(output: string): EmulatorPhysicalQuadrant | null {
    if (!output) {
        return null;
    }
    const match = /acceleration\s*=\s*([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*:\s*([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(
        output
    );
    if (!match) {
        return null;
    }
    const gx = Number(match[1]);
    const gy = Number(match[2]);
    if (!Number.isFinite(gx) || !Number.isFinite(gy)) {
        return null;
    }
    const absX = Math.abs(gx);
    const absY = Math.abs(gy);
    if (Math.max(absX, absY) < 3.0) {
        return null;
    }
    if (absY >= absX) {
        return gy >= 0 ? 0 : 2;
    }
    return gx < 0 ? 1 : 3;
}

/**
 * 根据当前物理象限计算切换到目标方向所需的精确 `adb emu rotate` 次数（0..3）：
 * - `wantLandscape = true`（进入 `sensorLandscape` 游戏）：已在象限 `1` 或 `3` 时为 `0` 步；处于 `0` 或 `2` 竖屏时仅需 `1` 步直达正立横屏；
 * - `wantLandscape = false`（桌面 / 退出游戏 / 保存快照前）：始终精确归位至象限 `0`（0° 正立竖屏），若此前处于 `2`（180° 倒立）也会自动转 `2` 步翻正。
 */
export function computeEmulatorRotateSteps(
    current: EmulatorPhysicalQuadrant,
    wantLandscape: boolean
): number {
    if (wantLandscape) {
        return current === 1 || current === 3 ? 0 : 1;
    }
    return (4 - current) % 4;
}

export interface EmulatorLaunchArgsOptions {
    readonly avdName: string;
    readonly port: number;
    readonly chosenGpu: string;
    readonly gpuVendor: 'nvidia' | 'amd' | 'intel' | 'unknown';
    readonly memoryMB: number;
    readonly cores: number;
    readonly lcdWidth: number;
    readonly lcdHeight: number;
    readonly snapshotName: string;
    readonly hasValidSnap: boolean;
    readonly accelReady: boolean;
}

/**
 * 组装安卓模拟器 QEMU 启动参数。
 * 严禁传入 `-change-locale`：官方 emulator 实现会对该参数强制冷启动并在 `sys.boot_completed=1` 之后异步执行
 * `setprop ctl.restart zygote`，导致快速快照失效并在刚拉起游戏时向 `:game` / `:agent` 发送 SIGKILL 引发启动超时。
 * 系统语言统一在开机后按需一次性初始化。
 */
export function buildEmulatorLaunchArgs(options: EmulatorLaunchArgsOptions): string[] {
    return [
        '-avd',
        options.avdName,
        '-port',
        String(options.port),
        '-no-boot-anim',
        '-no-metrics',
        '-crash-report-mode',
        'disabled',
        '-gpu',
        options.chosenGpu,
        ...(options.chosenGpu === 'host' && options.gpuVendor === 'amd' ? ['-feature', '-Vulkan'] : []),
        '-memory',
        String(options.memoryMB),
        '-cores',
        String(options.cores),
        '-skin',
        `${options.lcdWidth}x${options.lcdHeight}`,
        '-netdelay',
        'none',
        '-netspeed',
        'full',
        '-snapshot',
        options.snapshotName,
        ...(options.hasValidSnap ? [] : ['-no-snapshot-load']),
        ...(options.accelReady ? [] : ['-accel', 'off']),
    ];
}

/**
 * 判断安卓模拟器是否尚未应用简体中文区域设置（仅对空值或非 `zh` 开头的全新英文镜像触发一次性语言初始化）。
 */
export function needsEmulatorChineseLocaleSetup(rawPersistLocale: string): boolean {
    const normalized = (rawPersistLocale || '').trim().toLowerCase();
    return !/^zh(?:[-_]|$)/.test(normalized);
}
