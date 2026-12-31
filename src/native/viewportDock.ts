import * as fs from 'fs';
import * as path from 'path';
import { isRemoteNameActive } from '../utils/remoteUri';
import { dynamicLibraryManager, invokeKoffiAsync } from './dynamicLibraryManager';

function tryGetVscodeRemoteName(): string | undefined {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vscodeMod = require('vscode') as { env?: { remoteName?: string } };
        return vscodeMod?.env?.remoteName;
    } catch {
        return undefined;
    }
}

export const enum NativeViewportDockMode {
    Standalone = 0,
    DockedActive = 1,
    DockedHidden = 2,
}

export const enum NativeViewportTargetKind {
    LocalPc = 0,
    ApkTranslator = 1,
    AndroidEmulator = 2,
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

export interface NativeHostWindowState {
    cursorX: number;
    cursorY: number;
    clientLeft: number;
    clientTop: number;
    clientWidth: number;
    clientHeight: number;
    leftButtonDown: boolean;
    hostDpi: number;
}

export interface NativeFiducialWebviewOffset {
    leftMargin: number;
    topMargin: number;
}

export interface NativeStandaloneOverlayAction {
    readonly pid: number;
    readonly kind: NativeViewportTargetKind;
    readonly action: 'dock' | 'reload_world';
}

export function isRemoteExtensionHost(): boolean {
    return isRemoteNameActive(tryGetVscodeRemoteName());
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
    readonly setTargetMode: any;
    readonly isPidDocked: any;
    readonly queryCalibration: any;
    readonly queryHostState: any;
    readonly decodeFiducialBgra: any;
    readonly locateFiducial: any;
    readonly forceResync: any;
    readonly pollActionsJson: any;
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
            setTargetMode: library.func(
                'int mcdk_api_viewport_set_target_mode(unsigned int pid, int mode, int target_kind)'
            ),
            isPidDocked: library.func(
                'int mcdk_api_viewport_is_pid_docked(unsigned int pid)'
            ),
            queryCalibration: library.func(
                'int mcdk_api_viewport_query_calibration(const char *marker, _Out_ int *out_coords)'
            ),
            queryHostState: library.func(
                'int mcdk_api_viewport_query_host_state(const char *marker, _Out_ int *out_state)'
            ),
            decodeFiducialBgra: library.func(
                'int mcdk_api_viewport_decode_fiducial_bgra(const uint8_t *bgra, int buf_w, int buf_h, int cell_w, int rgb0, int rgb1, _Out_ int *out_xy)'
            ),
            locateFiducial: library.func(
                'int mcdk_api_viewport_locate_fiducial(const char *marker, int fid_x, int fid_y, int cell_w, int rgb0, int rgb1, int wv_w, int wv_h, _Out_ int *out_xy)'
            ),
            forceResync: library.func('int mcdk_api_viewport_force_resync()'),
            pollActionsJson: library.func('const char* mcdk_api_viewport_poll_actions_json()'),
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

    // 同步直接写入内存结构体并唤醒停靠线程（耗时 < 1μs），
    // 彻底避免高频拖拽拉伸时多个 libuv 异步线程池任务乱序竞争把新尺寸覆盖回旧尺寸
    return dynamicLibraryManager.run(libPath, (library) => {
        const { updateLayout } = getViewportBindings(library);
        const res = updateLayout(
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
        ) as number;
        return res === 1;
    });
}

export async function setNativeViewportGameMode(
    extensionPath: string,
    gameOrMcdkPid: number,
    mode: NativeViewportDockMode
): Promise<boolean> {
    return setNativeViewportTargetMode(
        extensionPath,
        gameOrMcdkPid,
        mode,
        NativeViewportTargetKind.LocalPc
    );
}

export async function setNativeViewportTargetMode(
    extensionPath: string,
    targetPid: number,
    mode: NativeViewportDockMode,
    kind: NativeViewportTargetKind
): Promise<boolean> {
    if (!isNativeViewportDockSupported || !Number.isInteger(targetPid) || targetPid <= 0) {
        return false;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return false;
    }

    // 同步直写哈希表并唤醒停靠线程（< 1μs），保证与 updateNativeViewportLayout 的严格先后时序
    return dynamicLibraryManager.run(libPath, (library) => {
        const { setTargetMode } = getViewportBindings(library);
        const res = setTargetMode(targetPid, mode, kind) as number;
        return res === 1;
    });
}

export async function isNativeViewportPidDocked(
    extensionPath: string,
    targetPid: number
): Promise<boolean> {
    if (!isNativeViewportDockSupported || !Number.isInteger(targetPid) || targetPid <= 0) {
        return false;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return false;
    }
    return dynamicLibraryManager.run(libPath, (library) => {
        const { isPidDocked } = getViewportBindings(library);
        return (isPidDocked(targetPid) as number) === 1;
    });
}

export async function queryNativeViewportCalibration(
    extensionPath: string,
    hostTitleMarker: string
): Promise<NativeCalibrationCoords | undefined> {
    const state = await queryNativeViewportHostState(extensionPath, hostTitleMarker);
    if (!state) {
        return undefined;
    }
    return {
        cursorX: state.cursorX,
        cursorY: state.cursorY,
        hostLeft: state.clientLeft,
        hostTop: state.clientTop,
    };
}

export async function queryNativeViewportHostState(
    extensionPath: string,
    hostTitleMarker: string
): Promise<NativeHostWindowState | undefined> {
    if (!isNativeViewportDockSupported) {
        return undefined;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return undefined;
    }

    return dynamicLibraryManager.run(libPath, (library) => {
        const { queryHostState } = getViewportBindings(library);
        const state = [0, 0, 0, 0, 0, 0, 0, 0];
        const ok = queryHostState(hostTitleMarker, state);
        if (ok !== 1) {
            return undefined;
        }
        return {
            cursorX: state[0],
            cursorY: state[1],
            clientLeft: state[2],
            clientTop: state[3],
            clientWidth: state[4],
            clientHeight: state[5],
            leftButtonDown: state[6] !== 0,
            hostDpi: state[7] > 0 ? state[7] : 96,
        };
    });
}

export async function locateNativeViewportFiducial(
    extensionPath: string,
    input: {
        readonly hostTitleMarker: string;
        readonly fiducialLeft: number;
        readonly fiducialTop: number;
        readonly fiducialCellPhysW: number;
        readonly fiducialRgb0: number;
        readonly fiducialRgb1: number;
        readonly webviewWidth: number;
        readonly webviewHeight: number;
    }
): Promise<NativeFiducialWebviewOffset | undefined> {
    if (!isNativeViewportDockSupported || input.fiducialCellPhysW < 2) {
        return undefined;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return undefined;
    }

    return dynamicLibraryManager
        .run(libPath, async (library) => {
            const { locateFiducial } = getViewportBindings(library);
            const outXY = [0, 0];
            const ok = await invokeKoffiAsync<number>(
                locateFiducial,
                input.hostTitleMarker,
                Math.round(input.fiducialLeft),
                Math.round(input.fiducialTop),
                Math.round(input.fiducialCellPhysW),
                input.fiducialRgb0 | 0,
                input.fiducialRgb1 | 0,
                Math.round(input.webviewWidth),
                Math.round(input.webviewHeight),
                outXY
            );
            if (ok !== 1) {
                return undefined;
            }
            return {
                leftMargin: outXY[0],
                topMargin: outXY[1],
            };
        })
        .catch(() => undefined);
}

export async function decodeNativeFiducialBgraForTest(
    extensionPath: string,
    bgraBuffer: Uint8Array,
    width: number,
    height: number,
    cellPhysW: number,
    rgb0: number,
    rgb1: number
): Promise<{ x: number; y: number } | undefined> {
    if (!isNativeViewportDockSupported) {
        return undefined;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return undefined;
    }
    return dynamicLibraryManager.run(libPath, (library) => {
        const { decodeFiducialBgra } = getViewportBindings(library);
        const outXY = [0, 0];
        const ok = decodeFiducialBgra(
            bgraBuffer,
            width,
            height,
            cellPhysW,
            rgb0 | 0,
            rgb1 | 0,
            outXY
        ) as number;
        return ok === 1 ? { x: outXY[0], y: outXY[1] } : undefined;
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

export async function pollNativeViewportActions(
    extensionPath: string
): Promise<NativeStandaloneOverlayAction[]> {
    if (!isNativeViewportDockSupported) {
        return [];
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return [];
    }
    try {
        return await dynamicLibraryManager.run(libPath, (library) => {
            const { pollActionsJson } = getViewportBindings(library);
            const raw = pollActionsJson() as string | null;
            if (!raw || raw === '[]') {
                return [];
            }
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) {
                return [];
            }
            const out: NativeStandaloneOverlayAction[] = [];
            for (const item of parsed) {
                if (
                    item &&
                    typeof item === 'object' &&
                    typeof item.pid === 'number' &&
                    item.pid > 0 &&
                    (item.action === 'dock' || item.action === 'reload_world')
                ) {
                    out.push({
                        pid: item.pid,
                        kind:
                            item.kind === NativeViewportTargetKind.ApkTranslator
                                ? NativeViewportTargetKind.ApkTranslator
                                : item.kind === NativeViewportTargetKind.AndroidEmulator
                                  ? NativeViewportTargetKind.AndroidEmulator
                                  : NativeViewportTargetKind.LocalPc,
                        action: item.action,
                    });
                }
            }
            return out;
        });
    } catch {
        return [];
    }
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
