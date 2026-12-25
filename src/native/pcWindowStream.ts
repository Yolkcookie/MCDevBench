import * as fs from 'fs';
import * as path from 'path';
import { dynamicLibraryManager, invokeKoffiAsync } from './dynamicLibraryManager';

export interface PcCapturedFrame {
    readonly jpeg: Buffer;
    readonly width: number;
    readonly height: number;
    readonly fullWidth: number;
    readonly fullHeight: number;
}

interface PcStreamLibBindings {
    readonly captureJpeg: any;
    readonly postInputJson: any;
}

const pcStreamBindingsCache = new WeakMap<object, PcStreamLibBindings>();
const DEFAULT_FRAME_BUFFER_CAPACITY = 2 * 1024 * 1024;

function resolveMcdkApiLibraryPath(extensionPath: string): string {
    return path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk-api.dll');
}

function getPcStreamBindings(library: any): PcStreamLibBindings {
    let cached = pcStreamBindingsCache.get(library);
    if (!cached) {
        cached = {
            captureJpeg: library.func(
                'int mcdk_api_pc_capture_jpeg(unsigned int pid, unsigned int max_height, _Out_ uint8_t *out_buf, size_t buf_cap, _Out_ int *out_dims)'
            ),
            postInputJson: library.func(
                'int mcdk_api_pc_post_input_json(unsigned int pid, const char *cmd_json)'
            ),
        };
        pcStreamBindingsCache.set(library, cached);
    }
    return cached;
}

export async function capturePcMinecraftWindowFrame(
    extensionPath: string,
    gameOrMcdkPid: number,
    maxHeight = 720
): Promise<PcCapturedFrame | null> {
    if (process.platform !== 'win32' || process.arch !== 'x64' || gameOrMcdkPid <= 0) {
        return null;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return null;
    }

    return dynamicLibraryManager.run(libPath, async library => {
        const { captureJpeg } = getPcStreamBindings(library);
        const buf = Buffer.allocUnsafe(DEFAULT_FRAME_BUFFER_CAPACITY);
        const dims = [0, 0, 0, 0];
        const byteLen = await invokeKoffiAsync<number>(
            captureJpeg,
            Math.trunc(gameOrMcdkPid),
            Math.max(240, Math.min(1080, Math.trunc(maxHeight))),
            buf,
            buf.length,
            dims
        );
        if (!Number.isInteger(byteLen) || byteLen <= 0 || byteLen > buf.length) {
            return null;
        }
        const width = dims[0] > 0 ? dims[0] : 960;
        const height = dims[1] > 0 ? dims[1] : 540;
        const fullWidth = dims[2] > 0 ? dims[2] : width;
        const fullHeight = dims[3] > 0 ? dims[3] : height;
        return {
            jpeg: Buffer.from(buf.subarray(0, byteLen)),
            width,
            height,
            fullWidth,
            fullHeight,
        };
    });
}

export async function postPcMinecraftWindowInput(
    extensionPath: string,
    gameOrMcdkPid: number,
    command: Record<string, unknown>
): Promise<boolean> {
    if (process.platform !== 'win32' || process.arch !== 'x64' || gameOrMcdkPid <= 0) {
        return false;
    }
    const libPath = resolveMcdkApiLibraryPath(extensionPath);
    if (!fs.existsSync(libPath)) {
        return false;
    }
    const jsonText = JSON.stringify(command);
    return dynamicLibraryManager.run(libPath, async library => {
        const { postInputJson } = getPcStreamBindings(library);
        const ok = await invokeKoffiAsync<number>(
            postInputJson,
            Math.trunc(gameOrMcdkPid),
            jsonText
        );
        return ok === 1;
    });
}
