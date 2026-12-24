import * as fs from 'fs';
import * as path from 'path';
import { dynamicLibraryManager } from './dynamicLibraryManager';

export const enum NativeViewportDockMode {
    Standalone = 0,
    DockedActive = 1,
    DockedHidden = 2,
}

export interface NativeViewportLayoutInput {
    hostTitleMarker: string;
    relX: number;
    relY: number;
    width: number;
    height: number;
    webviewW: number;
    webviewH: number;
    dpr: number;
    useFallbackGeometry: boolean;
    visible: boolean;
}

export interface NativeCalibrationCoords {
    cursorX: number;
    cursorY: number;
    hostLeft: number;
    hostTop: number;
}

export const isNativeViewportDockSupported =
    process.platform === 'win32' && process.arch === 'x64';

function resolveMcdkApiLibraryPath(extensionPath: string): string {
    return path.join(
        extensionPath,
        'bin',
        'native',
        'windows',
        'x64',
        'mcdk-api.dll'
    );
}

export async function updateNativeViewportLayout(
    extensionPath: string,
    input: NativeViewportLayoutInput
): Promise<boolean> {
    if (!isNativeViewportDockSupported) {
        return false;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return false;
    }

    return dynamicLibraryManager.run(libPath, (library) => {
        const fn = library.func(
            'int mcdk_api_viewport_update_layout(const char *marker, int rel_x, int rel_y, int width, int height, int webview_w, int webview_h, double dpr, int use_fallback, int visible)'
        );
        const res = fn(
            input.hostTitleMarker,
            Math.round(input.relX),
            Math.round(input.relY),
            Math.round(input.width),
            Math.round(input.height),
            Math.round(input.webviewW),
            Math.round(input.webviewH),
            input.dpr,
            input.useFallbackGeometry ? 1 : 0,
            input.visible ? 1 : 0
        );
        return res === 1;
    });
}

export async function setNativeViewportGameMode(
    extensionPath: string,
    gameOrMcdkPid: number,
    mode: NativeViewportDockMode
): Promise<boolean> {
    if (!isNativeViewportDockSupported || !Number.isInteger(gameOrMcdkPid) || gameOrMcdkPid <= 0) {
        return false;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return false;
    }

    return dynamicLibraryManager.run(libPath, (library) => {
        const fn = library.func(
            'int mcdk_api_viewport_set_game_mode(unsigned int pid, int mode)'
        );
        return fn(gameOrMcdkPid, mode) === 1;
    });
}

export async function queryNativeViewportCalibration(
    extensionPath: string,
    hostTitleMarker: string
): Promise<NativeCalibrationCoords | undefined> {
    if (!isNativeViewportDockSupported) {
        return undefined;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return undefined;
    }

    return dynamicLibraryManager.run(libPath, (library) => {
        const fn = library.func(
            'int mcdk_api_viewport_query_calibration(const char *marker, _Out_ int *out_coords)'
        );
        const coords = [0, 0, 0, 0];
        const ok = fn(hostTitleMarker, coords);
        if (ok !== 1) {
            return undefined;
        }
        return {
            cursorX: coords[0],
            cursorY: coords[1],
            hostLeft: coords[2],
            hostTop: coords[3],
        };
    });
}

export async function forceResyncNativeViewport(extensionPath: string): Promise<boolean> {
    if (!isNativeViewportDockSupported) {
        return false;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return false;
    }

    return dynamicLibraryManager.run(libPath, (library) => {
        const fn = library.func('int mcdk_api_viewport_force_resync()');
        return fn() === 1;
    });
}

export async function closeNativeViewportGame(
    extensionPath: string,
    gameOrMcdkPid: number
): Promise<boolean> {
    if (!isNativeViewportDockSupported || !Number.isInteger(gameOrMcdkPid) || gameOrMcdkPid <= 0) {
        return false;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return false;
    }

    return dynamicLibraryManager
        .run(libPath, (library) => {
            const fn = library.func('int mcdk_api_viewport_close_game(unsigned int pid)');
            return fn(gameOrMcdkPid) === 1;
        })
        .catch(() => false);
}

export async function removeNativeViewportGame(
    extensionPath: string,
    gameOrMcdkPid: number
): Promise<void> {
    if (!isNativeViewportDockSupported || !Number.isInteger(gameOrMcdkPid) || gameOrMcdkPid <= 0) {
        return;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return;
    }

    await dynamicLibraryManager.run(libPath, (library) => {
        const fn = library.func('void mcdk_api_viewport_remove_game(unsigned int pid)');
        fn(gameOrMcdkPid);
    }).catch(() => undefined);
}

export async function shutdownNativeViewportDock(extensionPath: string): Promise<void> {
    if (!isNativeViewportDockSupported) {
        return;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return;
    }

    await dynamicLibraryManager.run(libPath, (library) => {
        const fn = library.func('void mcdk_api_viewport_shutdown()');
        fn();
    }).catch(() => undefined);
}
