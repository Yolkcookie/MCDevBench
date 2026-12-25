import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { isRemoteNameActive } from '../utils/remoteUri';
import { dynamicLibraryManager, invokeKoffiAsync } from './dynamicLibraryManager';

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

export function isRemoteExtensionHost(): boolean {
    return isRemoteNameActive(vscode.env.remoteName);
}

/**
 * 本机 Win32 `SetParent` 原生窗口内嵌仅在本机直连 Windows x64 时启用；
 * `Remote-SSH` 等远程扩展宿主下 UI 运行在客户端机器，无法跨主机挂载远端 HWND。
 */
export const isNativeViewportDockSupported =
    process.platform === 'win32' && process.arch === 'x64' && !isRemoteExtensionHost();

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

interface ViewportDockLibBindings {
    readonly updateLayout: any;
    readonly setGameMode: any;
    readonly queryCalibration: any;
    readonly forceResync: any;
    readonly closeGame: any;
    readonly removeGame: any;
    readonly shutdown: any;
}

const viewportBindingsCache = new WeakMap<object, ViewportDockLibBindings>();

function getViewportBindings(library: any): ViewportDockLibBindings {
    let cached = viewportBindingsCache.get(library);
    if (!cached) {
        cached = {
            updateLayout: library.func(
                'int mcdk_api_viewport_update_layout(const char *marker, int rel_x, int rel_y, int width, int height, int webview_w, int webview_h, double dpr, int use_fallback, int visible)'
            ),
            setGameMode: library.func(
                'int mcdk_api_viewport_set_game_mode(unsigned int pid, int mode)'
            ),
            queryCalibration: library.func(
                'int mcdk_api_viewport_query_calibration(const char *marker, _Out_ int *out_coords)'
            ),
            forceResync: library.func('int mcdk_api_viewport_force_resync()'),
            closeGame: library.func('int mcdk_api_viewport_close_game(unsigned int pid)'),
            removeGame: library.func('void mcdk_api_viewport_remove_game(unsigned int pid)'),
            shutdown: library.func('void mcdk_api_viewport_shutdown()'),
        };
        viewportBindingsCache.set(library, cached);
    }
    return cached;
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

    return dynamicLibraryManager.run(libPath, async (library) => {
        const { updateLayout } = getViewportBindings(library);
        const res = await invokeKoffiAsync<number>(
            updateLayout,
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

    return dynamicLibraryManager.run(libPath, async (library) => {
        const { setGameMode } = getViewportBindings(library);
        const res = await invokeKoffiAsync<number>(setGameMode, gameOrMcdkPid, mode);
        return res === 1;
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
        const { queryCalibration } = getViewportBindings(library);
        const coords = [0, 0, 0, 0];
        const ok = queryCalibration(hostTitleMarker, coords);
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

    return dynamicLibraryManager.run(libPath, async (library) => {
        const { forceResync } = getViewportBindings(library);
        const res = await invokeKoffiAsync<number>(forceResync);
        return res === 1;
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
        .run(libPath, async (library) => {
            const { closeGame } = getViewportBindings(library);
            const res = await invokeKoffiAsync<number>(closeGame, gameOrMcdkPid);
            return res === 1;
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

    await dynamicLibraryManager.run(libPath, async (library) => {
        const { removeGame } = getViewportBindings(library);
        await invokeKoffiAsync<void>(removeGame, gameOrMcdkPid);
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

    await dynamicLibraryManager.run(libPath, async (library) => {
        const { shutdown } = getViewportBindings(library);
        await invokeKoffiAsync<void>(shutdown);
    }).catch(() => undefined);
}
