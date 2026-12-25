import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveNlkHomeDir } from '../netherlink/streamServer';

export interface TempCacheCleanStats {
    removedFiles: number;
    removedDirs: number;
    freedBytes: number;
}

export interface ClearMcdkTempCacheOptions {
    /** 当前已打开的工作区根目录列表 */
    readonly workspaceRoots?: readonly string[];
    /** 当前是否有正在运行的本地 PC 游戏实例（若有则保留活跃 lanes 沙盒与近期 runtime 配置） */
    readonly hasRunningPcGames?: boolean;
    /** 自定义环境变量（便于单元测试隔离） */
    readonly env?: NodeJS.ProcessEnv;
    /** 自定义系统临时目录（便于单元测试隔离） */
    readonly tmpDir?: string;
}

function isIgnorableFsError(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return (
        code === 'ENOENT' ||
        code === 'EBUSY' ||
        code === 'EPERM' ||
        code === 'EACCES' ||
        code === 'ENOTEMPTY'
    );
}

/**
 * 递归清理目标路径，严格使用 lstat 检测符号链接与 Windows Directory Junction：
 * - 遇到符号链接 / Junction 时只摘除链接本身，绝不跟随进入链接指向的真实目录；
 * - 遇到正在被运行中进程占用的文件时静默跳过，继续清理其余临时文件。
 */
export async function removeTreeNoFollowLinks(
    targetPath: string,
    stats: TempCacheCleanStats = { removedFiles: 0, removedDirs: 0, freedBytes: 0 }
): Promise<TempCacheCleanStats> {
    let st: fs.Stats;
    try {
        st = await fs.promises.lstat(targetPath);
    } catch (err) {
        if (isIgnorableFsError(err)) {
            return stats;
        }
        throw err;
    }

    // 符号链接或 Windows Directory Junction：仅摘除链接本身，严禁递归进入目标目录
    if (st.isSymbolicLink()) {
        try {
            await fs.promises.unlink(targetPath);
            stats.removedDirs += 1;
            return stats;
        } catch {
            try {
                await fs.promises.rmdir(targetPath);
                stats.removedDirs += 1;
            } catch (err) {
                if (!isIgnorableFsError(err)) {
                    throw err;
                }
            }
            return stats;
        }
    }

    if (st.isDirectory()) {
        let entries: string[] = [];
        try {
            entries = await fs.promises.readdir(targetPath);
        } catch (err) {
            if (isIgnorableFsError(err)) {
                return stats;
            }
            throw err;
        }
        for (const name of entries) {
            await removeTreeNoFollowLinks(path.join(targetPath, name), stats);
        }
        try {
            await fs.promises.rmdir(targetPath);
            stats.removedDirs += 1;
        } catch (err) {
            if (!isIgnorableFsError(err)) {
                throw err;
            }
        }
        return stats;
    }

    try {
        await fs.promises.unlink(targetPath);
        stats.removedFiles += 1;
        stats.freedBytes += st.size;
    } catch (err) {
        if (!isIgnorableFsError(err)) {
            throw err;
        }
    }
    return stats;
}

async function cleanChildrenOfDirectory(
    dirPath: string,
    stats: TempCacheCleanStats,
    predicate?: (entryName: string) => boolean
): Promise<void> {
    let entries: string[];
    try {
        entries = await fs.promises.readdir(dirPath);
    } catch {
        return;
    }
    for (const name of entries) {
        if (predicate && !predicate(name)) {
            continue;
        }
        await removeTreeNoFollowLinks(path.join(dirPath, name), stats);
    }
}

function resolveMcDevBenchStorageRoot(env: NodeJS.ProcessEnv, tmpDir: string): string {
    const localAppData = (env.LOCALAPPDATA || '').trim();
    if (process.platform === 'win32' && localAppData) {
        return path.join(localAppData, 'MCDevBench');
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'MCDevBench');
    }
    return path.join(tmpDir, 'MCDevBench');
}

function isSameOrParentPath(parentCandidate: string, childCandidate: string): boolean {
    const normA = path.resolve(parentCandidate);
    const normB = path.resolve(childCandidate);
    const cmpA = process.platform === 'win32' ? normA.toLowerCase() : normA;
    const cmpB = process.platform === 'win32' ? normB.toLowerCase() : normB;
    if (cmpA === cmpB) {
        return true;
    }
    const rel = path.relative(cmpA, cmpB);
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 清理 MCDevBench、Host Bridge 与 NetherLink 在运行过程中产生的临时缓存与日志文件：
 * - 保护项目 .mcdev.json、.mcdev/debug-functions.json、已配对设备凭据及安卓模拟器镜像。
 */
export async function clearMcdkTempCacheAndLogs(
    options: ClearMcdkTempCacheOptions = {}
): Promise<TempCacheCleanStats> {
    const env = options.env ?? process.env;
    const tmpDir = options.tmpDir ?? os.tmpdir();
    const hasRunningPc = Boolean(options.hasRunningPcGames);
    const stats: TempCacheCleanStats = { removedFiles: 0, removedDirs: 0, freedBytes: 0 };
    const nlkHome = resolveNlkHomeDir(env);

    // 1. 清理 %LOCALAPPDATA%\MCDevBench 下的临时运行时配置、历史会话日志与闲置多开沙盒
    const storageRoot = resolveMcDevBenchStorageRoot(env, tmpDir);
    if (!hasRunningPc) {
        await cleanChildrenOfDirectory(path.join(storageRoot, 'runtime'), stats);
    }
    const projectsRoot = path.join(storageRoot, 'projects');
    let projectHashes: string[] = [];
    try {
        projectHashes = await fs.promises.readdir(projectsRoot);
    } catch {
        projectHashes = [];
    }
    for (const hash of projectHashes) {
        const projDir = path.join(projectsRoot, hash);
        // 清理会话日志与已退出记录（正在被运行中进程占用的日志文件会自动跳过）
        await cleanChildrenOfDirectory(
            path.join(projDir, 'sessions'),
            stats,
            name => name !== '.gitignore'
        );
        if (!hasRunningPc) {
            await cleanChildrenOfDirectory(path.join(projDir, 'lanes'), stats);
        }
    }

    // 顺带安全清理旧版遗留的 %LOCALAPPDATA%\mcdk 与 %LOCALAPPDATA%\NetherLink 目录（绝不跟随 Junction 联接）
    const localAppData = (env.LOCALAPPDATA || '').trim();
    if (!hasRunningPc && process.platform === 'win32' && localAppData) {
        for (const legacyName of ['mcdk', 'NetherLink']) {
            const legacyRoot = path.join(localAppData, legacyName);
            if (!isSameOrParentPath(legacyRoot, nlkHome)) {
                await removeTreeNoFollowLinks(legacyRoot, stats);
            }
        }
    }

    // 无运行中 PC 游戏时，顺带摘除 %USERPROFILE%\.mcdk-lanes 短路径联接槽位
    const userProfile = (env.USERPROFILE || os.homedir() || '').trim();
    if (!hasRunningPc && userProfile) {
        await cleanChildrenOfDirectory(path.join(userProfile, '.mcdk-lanes'), stats);
    }

    // 2. 清理工作区内的临时诊断/采样报告与旧版会话目录（保留 .mcdev.json 与 debug-functions.json）
    for (const wsRoot of options.workspaceRoots ?? []) {
        const mcdevDir = path.join(wsRoot, '.mcdev');
        for (const tempSub of ['reviews', 'profiles', 'sessions']) {
            await removeTreeNoFollowLinks(path.join(mcdevDir, tempSub), stats);
        }
        if (!hasRunningPc) {
            await removeTreeNoFollowLinks(path.join(mcdevDir, 'lanes'), stats);
        }
        // 跨端截屏默认临时目录 .netherlink
        await removeTreeNoFollowLinks(path.join(wsRoot, '.netherlink'), stats);
    }

    // 3. 清理 NetherLink 的临时日志与同步哈希缓存（保留 devices.json 与 daemon.json）
    await cleanChildrenOfDirectory(path.join(nlkHome, 'logs'), stats);
    await cleanChildrenOfDirectory(path.join(nlkHome, 'cache'), stats);

    // 4. 清理系统 %TEMP% 下由 MCDK 创建的临时截屏、Tracy 采样与旧版运行时目录
    await removeTreeNoFollowLinks(path.join(tmpDir, 'mcdk-netherlink-shots'), stats);
    await removeTreeNoFollowLinks(path.join(tmpDir, 'mcdev-tools-runtime'), stats);
    await cleanChildrenOfDirectory(
        tmpDir,
        stats,
        name => name.startsWith('mcdev-native-profile-') || name.startsWith('mcdk-tracy-')
    );

    return stats;
}

export function formatFreedBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
