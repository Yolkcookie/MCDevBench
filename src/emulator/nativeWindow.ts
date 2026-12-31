import * as fs from 'fs';
import * as path from 'path';
import { dynamicLibraryManager, invokeKoffiAsync } from '../native/dynamicLibraryManager';

export interface ManageEmulatorWindowsResult {
    ok: boolean;
    emuHwnd: number;
    qemuPid: number;
    emuWidth: number;
    emuHeight: number;
    hiddenConsoles: number;
    hiddenTools: number;
    parked: boolean;
    stopRequested: boolean;
    hideRequested: boolean;
    reloadWorldRequested: boolean;
}

export interface EmulatorNativeInputEvent {
    readonly kind: 'key' | 'text' | 'sync_state';
    readonly key?: string;
    readonly vk?: number;
    readonly action?: 'down' | 'up' | 'press' | 'release_all';
    readonly shift?: boolean;
    readonly ctrl?: boolean;
    readonly alt?: boolean;
    readonly text?: string;
}

const manageEmuFnCache = new WeakMap<object, any>();
const setLoadingStatusEmuFnCache = new WeakMap<object, any>();
const setGameInputStateEmuFnCache = new WeakMap<object, any>();
const waitInputEventsEmuFnCache = new WeakMap<object, any>();
const shutdownEmuFnCache = new WeakMap<object, any>();

export async function manageEmulatorWindowsNative(
    extensionPath: string,
    runtimeRoot: string,
    hideMainWindow: boolean,
    focusWhenShown = false
): Promise<ManageEmulatorWindowsResult | null> {
    if (process.platform !== 'win32' || process.arch !== 'x64' || !runtimeRoot) {
        return null;
    }
    const libPath = path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk-api.dll');
    if (!fs.existsSync(libPath)) {
        return null;
    }

    const modeFlag = hideMainWindow ? 1 : focusWhenShown ? -1 : 0;

    try {
        const rawJson = await dynamicLibraryManager.run(libPath, library => {
            let fn = manageEmuFnCache.get(library);
            if (!fn) {
                fn = library.func(
                    'const char* mcdk_api_emu_manage_windows_json(const char* runtime_root_utf8, int hide_main_window)'
                );
                manageEmuFnCache.set(library, fn);
            }
            return invokeKoffiAsync<string | null>(fn, runtimeRoot, modeFlag);
        });
        if (!rawJson) {
            return null;
        }
        const parsed = JSON.parse(rawJson);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }
        return {
            ok: Boolean(parsed.ok),
            emuHwnd: Number(parsed.emuHwnd) || 0,
            qemuPid: Number(parsed.qemuPid) || 0,
            emuWidth: Number(parsed.emuWidth) || 0,
            emuHeight: Number(parsed.emuHeight) || 0,
            hiddenConsoles: Number(parsed.hiddenConsoles) || 0,
            hiddenTools: Number(parsed.hiddenTools) || 0,
            parked: Boolean(parsed.parked),
            stopRequested: Boolean(parsed.stopRequested),
            hideRequested: Boolean(parsed.hideRequested),
            reloadWorldRequested: Boolean(parsed.reloadWorldRequested),
        };
    } catch {
        return null;
    }
}

export async function setEmulatorWindowLoadingStatus(
    extensionPath: string,
    statusText: string
): Promise<void> {
    if (process.platform !== 'win32' || process.arch !== 'x64') {
        return;
    }
    const libPath = path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk-api.dll');
    if (!fs.existsSync(libPath)) {
        return;
    }
    try {
        await dynamicLibraryManager.run(libPath, library => {
            let fn = setLoadingStatusEmuFnCache.get(library);
            if (!fn) {
                fn = library.func('void mcdk_api_emu_set_loading_status(const char* status_utf8)');
                setLoadingStatusEmuFnCache.set(library, fn);
            }
            return invokeKoffiAsync<void>(fn, statusText || '');
        });
    } catch {
        // ignore if older DLL
    }
}

export async function setEmulatorGameInputStateNative(
    extensionPath: string,
    gameInWorld: boolean,
    textInputActive: boolean
): Promise<void> {
    if (process.platform !== 'win32' || process.arch !== 'x64') {
        return;
    }
    const libPath = path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk-api.dll');
    if (!fs.existsSync(libPath)) {
        return;
    }
    try {
        await dynamicLibraryManager.run(libPath, library => {
            let fn = setGameInputStateEmuFnCache.get(library);
            if (!fn) {
                fn = library.func(
                    'void mcdk_api_emu_set_game_input_state(int game_in_world, int text_input_active)'
                );
                setGameInputStateEmuFnCache.set(library, fn);
            }
            return invokeKoffiAsync<void>(fn, gameInWorld ? 1 : 0, textInputActive ? 1 : 0);
        });
    } catch {
        // ignore if older DLL
    }
}

export async function waitEmulatorInputEventsNative(
    extensionPath: string,
    waitTimeoutMs = 220
): Promise<EmulatorNativeInputEvent[]> {
    if (process.platform !== 'win32' || process.arch !== 'x64') {
        return [];
    }
    const libPath = path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk-api.dll');
    if (!fs.existsSync(libPath)) {
        return [];
    }
    try {
        const rawJson = await dynamicLibraryManager.run(libPath, library => {
            let fn = waitInputEventsEmuFnCache.get(library);
            if (!fn) {
                fn = library.func(
                    'const char* mcdk_api_emu_wait_input_events_json(int wait_timeout_ms)'
                );
                waitInputEventsEmuFnCache.set(library, fn);
            }
            return invokeKoffiAsync<string | null>(fn, waitTimeoutMs);
        });
        if (!rawJson || rawJson === '[]') {
            return [];
        }
        const parsed = JSON.parse(rawJson);
        return Array.isArray(parsed) ? (parsed as EmulatorNativeInputEvent[]) : [];
    } catch {
        return [];
    }
}

export async function shutdownEmulatorWindowsNative(extensionPath: string): Promise<void> {
    if (process.platform !== 'win32' || process.arch !== 'x64') {
        return;
    }
    const libPath = path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk-api.dll');
    if (!fs.existsSync(libPath)) {
        return;
    }
    try {
        await dynamicLibraryManager.run(libPath, library => {
            let fn = shutdownEmuFnCache.get(library);
            if (!fn) {
                fn = library.func('void mcdk_api_emu_shutdown(void)');
                shutdownEmuFnCache.set(library, fn);
            }
            return invokeKoffiAsync<void>(fn);
        });
    } catch {
        // ignore during shutdown
    }
}
