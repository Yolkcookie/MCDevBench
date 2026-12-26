import * as fs from 'fs';
import * as path from 'path';
import { dynamicLibraryManager } from './dynamicLibraryManager';
import { compareDevpackVersion, scanDynamicMcStudioGameInstallations } from '../update/pcDevpackUpdateChecker';

const MAX_GAME_PATHS = 10_000;

let nativeDiscoveryPromise: Promise<string[]> | undefined;

export const isGameExecutableDiscoverySupported =
    process.platform === 'win32' && process.arch === 'x64';

function extractVersionFromExePath(exePath: string): string | null {
    const segments = exePath.replace(/\\/g, '/').split('/').filter(Boolean);
    const parent = segments[segments.length - 2];
    return parent && /^\d+(?:\.\d+)+$/.test(parent) ? parent : null;
}

/**
 * 获取本机已安装的 PC 开发包可执行文件路径列表（按版本号从高到低排序）。
 * 同时合并动态磁盘扫描结果，确保 VS Code 运行期间通过 MCStudio 新下载的版本无需重启即可被实时发现。
 */
export async function getGameExecutablePaths(extensionPath: string): Promise<string[]> {
    if (!isGameExecutableDiscoverySupported) {
        return [];
    }

    if (!nativeDiscoveryPromise) {
        nativeDiscoveryPromise = discoverNativeGameExecutablePaths(extensionPath).catch(() => {
            nativeDiscoveryPromise = undefined;
            return [];
        });
    }

    const [nativePaths, dynamicInstalls] = await Promise.all([
        nativeDiscoveryPromise,
        scanDynamicMcStudioGameInstallations().catch(() => []),
    ]);

    const merged: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (rawPath: string) => {
        const generic = rawPath.replace(/\\/g, '/');
        const key = generic.toLowerCase();
        if (seen.has(key)) {
            return;
        }
        if (!fs.existsSync(rawPath)) {
            return;
        }
        seen.add(key);
        merged.push(generic);
    };

    for (const item of dynamicInstalls) {
        addCandidate(item.executablePath);
    }
    for (const p of nativePaths) {
        addCandidate(p);
    }

    merged.sort((left, right) => {
        const lv = extractVersionFromExePath(left);
        const rv = extractVersionFromExePath(right);
        if (lv && rv) {
            const cmp = compareDevpackVersion(rv, lv);
            if (cmp !== null && cmp !== 0) {
                return cmp;
            }
        } else if (lv && !rv) {
            return -1;
        } else if (!lv && rv) {
            return 1;
        }
        return left.localeCompare(right);
    });

    return merged;
}

async function discoverNativeGameExecutablePaths(extensionPath: string): Promise<string[]> {
    const libraryPath = path.join(
        extensionPath,
        'bin',
        'native',
        'windows',
        'x64',
        'mcdk-api.dll'
    );

    if (!fs.existsSync(libraryPath)) {
        throw new Error(`Native game discovery library was not found: ${libraryPath}`);
    }

    return dynamicLibraryManager.run(libraryPath, (library, koffi) => new Promise((resolve, reject) => {
        const getPaths = library.func(
            'const char **mcdk_api_get_game_exe_paths(_Out_ size_t *count)'
        );
        const count = [0];

        getPaths.async(count, (error: unknown, pointer: unknown) => {
            if (error) {
                reject(error);
                return;
            }

            const pathCount = count[0];
            if (!Number.isSafeInteger(pathCount) || pathCount < 0 || pathCount > MAX_GAME_PATHS) {
                reject(new Error(`Native game discovery returned an invalid path count: ${pathCount}`));
                return;
            }
            if (pathCount === 0 || pointer === null) {
                resolve([]);
                return;
            }

            try {
                const pathArrayType = koffi.array('const char *', pathCount);
                const decoded = koffi.decode(pointer, pathArrayType) as unknown[];
                const paths = decoded.filter((value): value is string =>
                    typeof value === 'string' && value.length > 0
                );
                resolve(Array.from(new Set(paths)));
            } catch (decodeError) {
                reject(decodeError);
            }
        });
    }));
}
