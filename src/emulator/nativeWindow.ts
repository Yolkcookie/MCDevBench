import * as fs from 'fs';
import * as path from 'path';
import { dynamicLibraryManager } from '../native/dynamicLibraryManager';

export interface ManageEmulatorWindowsResult {
    ok: boolean;
    emuHwnd: number;
    qemuPid: number;
    hiddenConsoles: number;
    hiddenTools: number;
    parked: boolean;
}

export async function manageEmulatorWindowsNative(
    extensionPath: string,
    runtimeRoot: string,
    hideMainWindow: boolean
): Promise<ManageEmulatorWindowsResult | null> {
    if (process.platform !== 'win32' || process.arch !== 'x64' || !runtimeRoot) {
        return null;
    }
    const libPath = path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk-api.dll');
    if (!fs.existsSync(libPath)) {
        return null;
    }

    try {
        const rawJson = await dynamicLibraryManager.run(libPath, library => {
            const fn = library.func(
                'const char* mcdk_api_emu_manage_windows_json(const char* runtime_root_utf8, int hide_main_window)'
            );
            return fn(runtimeRoot, hideMainWindow ? 1 : 0) as string | null;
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
            hiddenConsoles: Number(parsed.hiddenConsoles) || 0,
            hiddenTools: Number(parsed.hiddenTools) || 0,
            parked: Boolean(parsed.parked),
        };
    } catch {
        return null;
    }
}
