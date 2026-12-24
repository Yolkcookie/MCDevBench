import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { manageEmulatorWindowsNative } from '../emulator/nativeWindow';
import { dynamicLibraryManager } from '../native/dynamicLibraryManager';
import {
    isPerfLimiterSupported,
    scanNativePerfProcesses,
    shutdownNativePerfLimiter,
} from './nativeBinding';
import { PERF_DEVICE_PRESETS } from './types';

const EXTENSION_ROOT = path.resolve(__dirname, '..', '..');

test('PERF_DEVICE_PRESETS define valid low-end mobile simulation thresholds', () => {
    for (const preset of Object.values(PERF_DEVICE_PRESETS)) {
        assert.ok(preset.cpuPercent >= 1 && preset.cpuPercent <= 99);
        assert.ok(preset.gpuPercent >= 1 && preset.gpuPercent <= 99);
        assert.ok(preset.memLimitMB >= 512);
    }
});

test('Native mcdk-api perf limiter FFI scans host info and locates gpu_hook.dll', async t => {
    if (!isPerfLimiterSupported) {
        t.skip('Windows x64 native perf limiter test only');
        return;
    }
    try {
        const snapshot = await scanNativePerfProcesses(EXTENSION_ROOT);
        assert.equal(snapshot.supported, true);
        assert.ok(snapshot.totalMemoryMB >= 1024);
        assert.ok(snapshot.logicalCores >= 1);
        assert.equal(snapshot.gpuHookAvailable, true);
        assert.equal(fs.existsSync(snapshot.gpuHookPath), true);
        assert.ok(Array.isArray(snapshot.processes));

        const tmpScope = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-emu-win-scope-'));
        try {
            const winRes = await manageEmulatorWindowsNative(EXTENSION_ROOT, tmpScope, true);
            assert.ok(winRes !== null);
            assert.equal(winRes.ok, true);
            assert.equal(winRes.emuHwnd, 0);
        } finally {
            fs.rmSync(tmpScope, { recursive: true, force: true });
        }
    } finally {
        await shutdownNativePerfLimiter(EXTENSION_ROOT);
        await dynamicLibraryManager.unloadAll();
    }
});
