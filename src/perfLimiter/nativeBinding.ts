import * as fs from 'fs';
import * as path from 'path';
import { dynamicLibraryManager, invokeKoffiAsync } from '../native/dynamicLibraryManager';
import {
    PerfLimitApplyResult,
    PerfLimitUpdateInput,
    PerfProcessInfo,
    PerfScanSnapshot,
} from './types';

export const isPerfLimiterSupported = process.platform === 'win32' && process.arch === 'x64';

interface PerfLimiterLibBindings {
    readonly scanProcesses: any;
    readonly setLimit: any;
    readonly removeLimit: any;
    readonly shutdown: any;
}

const perfBindingsCache = new WeakMap<object, PerfLimiterLibBindings>();

function getPerfBindings(library: any): PerfLimiterLibBindings {
    let cached = perfBindingsCache.get(library);
    if (!cached) {
        cached = {
            scanProcesses: library.func('const char* mcdk_api_perf_scan_processes_json(void)'),
            setLimit: library.func(
                'const char* mcdk_api_perf_set_limit_json(unsigned int pid, int cpu_pct, int gpu_pct, long long mem_mb, int io_low)'
            ),
            removeLimit: library.func('int mcdk_api_perf_remove_limit(unsigned int pid)'),
            shutdown: library.func('void mcdk_api_perf_shutdown(void)'),
        };
        perfBindingsCache.set(library, cached);
    }
    return cached;
}

function resolveMcdkApiPath(extensionPath: string): string {
    return path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk-api.dll');
}

export async function scanNativePerfProcesses(extensionPath: string): Promise<PerfScanSnapshot> {
    if (!isPerfLimiterSupported) {
        return {
            supported: false,
            totalMemoryMB: 0,
            logicalCores: 1,
            gpuHookAvailable: false,
            gpuHookPath: '',
            processes: [],
        };
    }
    const libPath = resolveMcdkApiPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return {
            supported: false,
            totalMemoryMB: 0,
            logicalCores: 1,
            gpuHookAvailable: false,
            gpuHookPath: '',
            processes: [],
        };
    }

    try {
        const rawJson = await dynamicLibraryManager.run(libPath, library => {
            const { scanProcesses } = getPerfBindings(library);
            return invokeKoffiAsync<string | null>(scanProcesses);
        });
        if (!rawJson) {
            throw new Error('Empty JSON from mcdk_api_perf_scan_processes_json');
        }
        const parsed = JSON.parse(rawJson);
        const rawProcs = Array.isArray(parsed?.processes) ? parsed.processes : [];
        const processes: PerfProcessInfo[] = rawProcs.map((p: any) => ({
            pid: Number(p.pid) || 0,
            name: String(p.name || ''),
            kind:
                p.kind === 'android_emulator'
                    ? 'android_emulator'
                    : p.kind === 'apk_translator'
                      ? 'apk_translator'
                      : 'pc_game',
            exePath: String(p.exePath || ''),
            cpuUsage: Number(p.cpuUsage) || 0,
            gpuUsage: Number(p.gpuUsage) || 0,
            memoryUsage: Number(p.memoryUsage) || 0,
            ioReadBytes: Number(p.ioReadBytes) || 0,
            ioWriteBytes: Number(p.ioWriteBytes) || 0,
            cpuLimited: Boolean(p.cpuLimited),
            gpuLimited: Boolean(p.gpuLimited),
            memLimited: Boolean(p.memLimited),
            ioLimited: Boolean(p.ioLimited),
            cpuLimitPct: Number(p.cpuLimitPct) || 0,
            gpuLimitPct: Number(p.gpuLimitPct) || 0,
            memLimitBytes: Number(p.memLimitBytes) || 0,
        }));

        return {
            supported: true,
            totalMemoryMB: Number(parsed?.totalMemoryMB) || 8192,
            logicalCores: Number(parsed?.logicalCores) || 1,
            gpuHookAvailable: Boolean(parsed?.gpuHookAvailable),
            gpuHookPath: String(parsed?.gpuHookPath || ''),
            processes,
        };
    } catch {
        return {
            supported: false,
            totalMemoryMB: 0,
            logicalCores: 1,
            gpuHookAvailable: false,
            gpuHookPath: '',
            processes: [],
        };
    }
}

export async function setNativePerfLimit(
    extensionPath: string,
    input: PerfLimitUpdateInput
): Promise<PerfLimitApplyResult> {
    if (!isPerfLimiterSupported || !Number.isInteger(input.pid) || input.pid <= 0) {
        return {
            ok: false,
            pid: input.pid,
            cpuOk: false,
            gpuOk: false,
            memOk: false,
            ioOk: false,
            error: 'Unsupported platform or invalid PID',
        };
    }
    const libPath = resolveMcdkApiPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return {
            ok: false,
            pid: input.pid,
            cpuOk: false,
            gpuOk: false,
            memOk: false,
            ioOk: false,
            error: 'mcdk-api.dll not found',
        };
    }

    const cpuArg = input.cpuPercent !== undefined ? Math.trunc(input.cpuPercent) : -1;
    const gpuArg = input.gpuPercent !== undefined ? Math.trunc(input.gpuPercent) : -1;
    const memArg = input.memLimitMB !== undefined ? Math.trunc(input.memLimitMB) : -1;
    const ioArg = input.ioLowPriority !== undefined ? (input.ioLowPriority ? 1 : 0) : -1;

    try {
        const rawJson = await dynamicLibraryManager.run(libPath, library => {
            const { setLimit } = getPerfBindings(library);
            return invokeKoffiAsync<string | null>(setLimit, input.pid, cpuArg, gpuArg, memArg, ioArg);
        });
        const parsed = rawJson ? JSON.parse(rawJson) : null;
        return {
            ok: Boolean(parsed?.ok),
            pid: input.pid,
            cpuOk: parsed?.cpuOk !== false,
            gpuOk: parsed?.gpuOk !== false,
            memOk: parsed?.memOk !== false,
            ioOk: parsed?.ioOk !== false,
            error: typeof parsed?.error === 'string' ? parsed.error : undefined,
        };
    } catch (err) {
        return {
            ok: false,
            pid: input.pid,
            cpuOk: false,
            gpuOk: false,
            memOk: false,
            ioOk: false,
            error: err instanceof Error ? err.message : String(err),
        };
    }
}

export async function removeNativePerfLimit(extensionPath: string, pid: number): Promise<boolean> {
    if (!isPerfLimiterSupported || !Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    const libPath = resolveMcdkApiPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return false;
    }
    return dynamicLibraryManager
        .run(libPath, async library => {
            const { removeLimit } = getPerfBindings(library);
            const res = await invokeKoffiAsync<number>(removeLimit, pid);
            return res === 1;
        })
        .catch(() => false);
}

export async function shutdownNativePerfLimiter(extensionPath: string): Promise<void> {
    if (!isPerfLimiterSupported) {
        return;
    }
    const libPath = resolveMcdkApiPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return;
    }
    await dynamicLibraryManager
        .run(libPath, async library => {
            const { shutdown } = getPerfBindings(library);
            await invokeKoffiAsync<void>(shutdown);
        })
        .catch(() => undefined);
}
