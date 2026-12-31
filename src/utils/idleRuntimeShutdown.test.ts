import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
    runIdleShutdownWorker,
    sweepAndCountActiveWindows,
} from './idleRuntimeShutdownWorker';

test('sweepAndCountActiveWindows counts live PIDs and purges stale window lock files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-winlocks-'));
    try {
        fs.writeFileSync(
            path.join(tmpDir, `window-${process.pid}.json`),
            JSON.stringify({ pid: process.pid }),
            'utf8'
        );
        const deadLock = path.join(tmpDir, 'window-99999999.json');
        fs.writeFileSync(deadLock, JSON.stringify({ pid: 99999999 }), 'utf8');

        const live = sweepAndCountActiveWindows(tmpDir);
        assert.equal(live, 1);
        assert.equal(fs.existsSync(deadLock), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('runIdleShutdownWorker cancels shutdown immediately when a VS Code window reopens within the idle window', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-idleguard-cancel-'));
    try {
        setTimeout(() => {
            fs.writeFileSync(
                path.join(tmpDir, `window-${process.pid}.json`),
                JSON.stringify({ pid: process.pid }),
                'utf8'
            );
        }, 60).unref?.();

        const outcome = await runIdleShutdownWorker({
            activeWindowsDir: tmpDir,
            idleTimeoutMs: 400,
            pollIntervalMs: 40,
        });
        assert.equal(outcome, 'cancelled');
        assert.equal(fs.existsSync(path.join(tmpDir, 'idle-guard.json')), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('runIdleShutdownWorker stops translator and emulator after idle timeout when no VS Code window reopens', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-idleguard-stop-'));
    const nlkLogFile = path.join(tmpDir, 'nlk-invocations.log');
    const adbLogFile = path.join(tmpDir, 'adb-invocations.log');

    // Create cross-platform fake nlk & adb wrappers
    const isWin = process.platform === 'win32';
    const fakeNlk = path.join(tmpDir, isWin ? 'fake-nlk.cmd' : 'fake-nlk.sh');
    const fakeAdb = path.join(tmpDir, isWin ? 'fake-adb.cmd' : 'fake-adb.sh');

    const emuServer = net.createServer(sock => sock.end());
    await new Promise<void>(resolve => emuServer.listen(0, '127.0.0.1', resolve));
    const emuPort = (emuServer.address() as AddressInfo).port;

    if (isWin) {
        fs.writeFileSync(
            fakeNlk,
            `@echo off\r\necho NLK:%*>> "${nlkLogFile}"\r\nexit /b 0\r\n`,
            'utf8'
        );
        fs.writeFileSync(
            fakeAdb,
            `@echo off\r\necho ADB:%*>> "${adbLogFile}"\r\nexit /b 0\r\n`,
            'utf8'
        );
    } else {
        fs.writeFileSync(fakeNlk, `#!/bin/sh\necho "NLK:$@" >> "${nlkLogFile}"\n`, { mode: 0o755 });
        fs.writeFileSync(fakeAdb, `#!/bin/sh\necho "ADB:$@" >> "${adbLogFile}"\n`, { mode: 0o755 });
    }

    // Close fake emulator port right after adb emu kill is invoked
    const closeTimer = setInterval(() => {
        if (fs.existsSync(adbLogFile) && fs.readFileSync(adbLogFile, 'utf8').includes('emu kill')) {
            clearInterval(closeTimer);
            emuServer.close();
        }
    }, 30);
    closeTimer.unref?.();

    try {
        const activeDir = path.join(tmpDir, 'active-windows');
        const outcome = await runIdleShutdownWorker({
            activeWindowsDir: activeDir,
            idleTimeoutMs: 160,
            pollIntervalMs: 40,
            nlkExePath: fakeNlk,
            translatorAgentHomeDir: path.join(tmpDir, 'agent-home'),
            adbExePath: fakeAdb,
            emulatorPort: emuPort,
        });
        assert.equal(outcome, 'stopped');
        const nlkLogs = fs.readFileSync(nlkLogFile, 'utf8');
        const adbLogs = fs.readFileSync(adbLogFile, 'utf8');
        assert.match(nlkLogs, /NLK:.*apk-agent.*stop/);
        assert.match(adbLogs, /ADB:.*shell sync/);
        assert.match(adbLogs, /ADB:.*emu kill/);
    } finally {
        clearInterval(closeTimer);
        await new Promise<void>(resolve => emuServer.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('sweepAndCountActiveWindows purges stale lock files whose heartbeat expired even if PID is alive', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-winlocks-stale-hb-'));
    try {
        const staleHbLock = path.join(tmpDir, `window-${process.pid}.json`);
        fs.writeFileSync(
            staleHbLock,
            JSON.stringify({ pid: process.pid, updatedAt: Date.now() - 300_000 }),
            'utf8'
        );
        const live = sweepAndCountActiveWindows(tmpDir);
        assert.equal(live, 0);
        assert.equal(fs.existsSync(staleHbLock), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('runIdleShutdownWorker skips external Android Studio AVD instead of sending adb emu kill', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdb-idleguard-ext-avd-'));
    const adbLogFile = path.join(tmpDir, 'adb-invocations.log');
    const isWin = process.platform === 'win32';
    const fakeAdb = path.join(tmpDir, isWin ? 'fake-adb-ext.cmd' : 'fake-adb-ext.sh');

    const emuServer = net.createServer(sock => sock.end());
    await new Promise<void>(resolve => emuServer.listen(0, '127.0.0.1', resolve));
    const emuPort = (emuServer.address() as AddressInfo).port;

    if (isWin) {
        fs.writeFileSync(
            fakeAdb,
            `@echo off\r\necho ADB:%*>> "${adbLogFile}"\r\necho %* | findstr /C:"avd name" >nul && (echo Pixel_8_API_35& echo OK)\r\nexit /b 0\r\n`,
            'utf8'
        );
    } else {
        fs.writeFileSync(
            fakeAdb,
            `#!/bin/sh\necho "ADB:$@" >> "${adbLogFile}"\ncase "$*" in *"avd name"*) echo "Pixel_8_API_35"; echo "OK" ;; esac\n`,
            { mode: 0o755 }
        );
    }

    try {
        const outcome = await runIdleShutdownWorker({
            activeWindowsDir: path.join(tmpDir, 'active-windows'),
            idleTimeoutMs: 120,
            pollIntervalMs: 40,
            adbExePath: fakeAdb,
            emulatorPort: emuPort,
        });
        assert.equal(outcome, 'stopped');
        const adbLogs = fs.existsSync(adbLogFile) ? fs.readFileSync(adbLogFile, 'utf8') : '';
        assert.match(adbLogs, /emu avd name/);
        assert.equal(adbLogs.includes('emu kill'), false);
    } finally {
        await new Promise<void>(resolve => emuServer.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
