import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
    MANAGED_TRANSLATOR_APK_FILE_NAME,
    PE_IMAGE_FILE_MACHINE_AMD64,
    discoverAngleDirectory,
    inspectManagedTranslatorApk,
    inspectPeMachineType,
    installDeveloperApkToRuntimeDir,
    isValidX64AngleDirectory,
    normalizeTranslatorJitMode,
    resolveManagedTranslatorApkMetaPath,
    resolveManagedTranslatorApkPath,
    validateDeveloperApkFile,
} from './core';

function buildMinimalPeStub(machine: number): Buffer {
    const buf = Buffer.alloc(128, 0);
    // DOS Header "MZ"
    buf.writeUInt16LE(0x5a4d, 0);
    // e_lfanew = 64
    buf.writeUInt32LE(64, 0x3c);
    // PE Signature "PE\0\0"
    buf.writeUInt32LE(0x00004550, 64);
    // IMAGE_FILE_HEADER.Machine
    buf.writeUInt16LE(machine, 68);
    return buf;
}

function buildStoredZipWithEntries(entryNames: readonly string[]): Buffer {
    const localChunks: Buffer[] = [];
    const cdChunks: Buffer[] = [];
    let localOffset = 0;

    for (const name of entryNames) {
        const nameBytes = Buffer.from(name, 'utf8');
        const payload = Buffer.from('stub', 'utf8');

        const localHdr = Buffer.alloc(30);
        localHdr.writeUInt32LE(0x04034b50, 0);
        localHdr.writeUInt16LE(20, 4);
        localHdr.writeUInt16LE(0, 6);
        localHdr.writeUInt16LE(0, 8);
        localHdr.writeUInt32LE(0, 10);
        localHdr.writeUInt32LE(0, 14);
        localHdr.writeUInt32LE(payload.length, 18);
        localHdr.writeUInt32LE(payload.length, 22);
        localHdr.writeUInt16LE(nameBytes.length, 26);
        localHdr.writeUInt16LE(0, 28);
        localChunks.push(localHdr, nameBytes, payload);

        const cdHdr = Buffer.alloc(46);
        cdHdr.writeUInt32LE(0x02014b50, 0);
        cdHdr.writeUInt16LE(20, 4);
        cdHdr.writeUInt16LE(20, 6);
        cdHdr.writeUInt16LE(0, 8);
        cdHdr.writeUInt16LE(0, 10);
        cdHdr.writeUInt32LE(0, 12);
        cdHdr.writeUInt32LE(0, 16);
        cdHdr.writeUInt32LE(payload.length, 20);
        cdHdr.writeUInt32LE(payload.length, 24);
        cdHdr.writeUInt16LE(nameBytes.length, 28);
        cdHdr.writeUInt16LE(0, 30);
        cdHdr.writeUInt16LE(0, 32);
        cdHdr.writeUInt16LE(0, 34);
        cdHdr.writeUInt16LE(0, 36);
        cdHdr.writeUInt32LE(0, 38);
        cdHdr.writeUInt32LE(localOffset, 42);
        cdChunks.push(cdHdr, nameBytes);

        localOffset += localHdr.length + nameBytes.length + payload.length;
    }

    const cdBody = Buffer.concat(cdChunks);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entryNames.length, 8);
    eocd.writeUInt16LE(entryNames.length, 10);
    eocd.writeUInt32LE(cdBody.length, 12);
    eocd.writeUInt32LE(localOffset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, cdBody, eocd]);
}

describe('APK Translator Core Utilities', () => {
    it('verifies x64 PE machine headers and discovers VS Code nested ANGLE directories', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-translator-test-'));
        try {
            const x86Dir = path.join(tmpRoot, 'x86-angle');
            fs.mkdirSync(x86Dir, { recursive: true });
            fs.writeFileSync(path.join(x86Dir, 'libEGL.dll'), buildMinimalPeStub(0x014c));
            fs.writeFileSync(path.join(x86Dir, 'libGLESv2.dll'), buildMinimalPeStub(0x014c));
            assert.equal(inspectPeMachineType(path.join(x86Dir, 'libEGL.dll')), 0x014c);
            assert.equal(isValidX64AngleDirectory(x86Dir), false);

            const vscodeRoot = path.join(tmpRoot, 'VSCode');
            const commitSubDir = path.join(vscodeRoot, '5333c1dd67');
            fs.mkdirSync(commitSubDir, { recursive: true });
            fs.writeFileSync(path.join(vscodeRoot, 'Code.exe'), 'stub');
            fs.writeFileSync(path.join(commitSubDir, 'libEGL.dll'), buildMinimalPeStub(PE_IMAGE_FILE_MACHINE_AMD64));
            fs.writeFileSync(path.join(commitSubDir, 'libGLESv2.dll'), buildMinimalPeStub(PE_IMAGE_FILE_MACHINE_AMD64));

            assert.equal(isValidX64AngleDirectory(commitSubDir), true);

            // 即使显式传入了 32 位目录，也必须跳过不兼容架构并命中 VS Code 自带的 x64 ANGLE 子目录
            const found = discoverAngleDirectory({
                configuredDir: x86Dir,
                execPath: path.join(vscodeRoot, 'Code.exe'),
                localAppData: path.join(tmpRoot, 'empty-localappdata'),
                androidHome: '',
                programFiles: path.join(tmpRoot, 'empty-pf'),
                programFilesX86: path.join(tmpRoot, 'empty-pf86'),
            });
            assert.equal(found.ready, true);
            assert.equal(found.source, 'vscode');
            assert.equal(found.angleDir.toLowerCase(), commitSubDir.toLowerCase());
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('validates ARM64 developer APKs via ZIP EOCD without loading entire archive', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-apk-zip-test-'));
        try {
            const validApk = path.join(tmpRoot, 'dev_arm64.apk');
            fs.writeFileSync(
                validApk,
                buildStoredZipWithEntries([
                    'AndroidManifest.xml',
                    'assets/vanilla.mcp',
                    'lib/arm64-v8a/libminecraftpe.so',
                ])
            );
            const okRes = validateDeveloperApkFile(validApk);
            assert.equal(okRes.valid, true);
            assert.equal(okRes.hasArm64Lib, true);

            const arm32OnlyApk = path.join(tmpRoot, 'dev_arm32.apk');
            fs.writeFileSync(
                arm32OnlyApk,
                buildStoredZipWithEntries(['AndroidManifest.xml', 'lib/armeabi-v7a/libminecraftpe.so'])
            );
            const arm32Res = validateDeveloperApkFile(arm32OnlyApk);
            assert.equal(arm32Res.valid, false);
            assert.equal(arm32Res.hasOtherArchLib, true);
            assert.equal(arm32Res.errorCode, 'missing_arm64_lib');

            const connectorApk = path.join(tmpRoot, 'MCDevBench-0.3.0.apk');
            fs.writeFileSync(
                connectorApk,
                buildStoredZipWithEntries(['AndroidManifest.xml', 'lib/arm64-v8a/libnetherlink_agent.so'])
            );
            const connRes = validateDeveloperApkFile(connectorApk);
            assert.equal(connRes.valid, false);
            assert.equal(connRes.hasOtherArchLib, false);
            assert.equal(connRes.errorCode, 'missing_arm64_lib');

            const corruptFile = path.join(tmpRoot, 'broken.apk');
            fs.writeFileSync(corruptFile, 'not a zip file at all');
            const brokenRes = validateDeveloperApkFile(corruptFile);
            assert.equal(brokenRes.valid, false);
            assert.equal(brokenRes.errorCode, 'not_zip');

            const missingRes = validateDeveloperApkFile(path.join(tmpRoot, 'no_such.apk'));
            assert.equal(missingRes.valid, false);
            assert.equal(missingRes.errorCode, 'not_found');
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('normalizes translator JIT mode safely', () => {
        assert.equal(normalizeTranslatorJitMode('dual'), 'dual');
        assert.equal(normalizeTranslatorJitMode('single'), 'single');
        assert.equal(normalizeTranslatorJitMode('nemc'), 'nemc');
        assert.equal(normalizeTranslatorJitMode('nemc-dev-runner'), 'nemc');
        assert.equal(normalizeTranslatorJitMode('anything_else'), 'dual');
        assert.equal(normalizeTranslatorJitMode(undefined), 'dual');
    });

    it('installs developer APK into self-contained runtime app/base.apk and cleans stale jit-cache on overwrite', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-managed-apk-test-'));
        try {
            const externalDir = path.join(tmpRoot, 'downloads');
            const runtimeDir = path.join(tmpRoot, 'translator-runtime');
            fs.mkdirSync(externalDir, { recursive: true });

            assert.equal(inspectManagedTranslatorApk(runtimeDir).installed, false);

            const externalApk = path.join(externalDir, 'dev_launcher_3.11.100.apk');
            fs.writeFileSync(
                externalApk,
                buildStoredZipWithEntries([
                    'AndroidManifest.xml',
                    'assets/vanilla.mcp',
                    'lib/arm64-v8a/libminecraftpe.so',
                ])
            );

            const firstInstall = await installDeveloperApkToRuntimeDir(externalApk, runtimeDir);
            assert.equal(firstInstall.installed, true);
            assert.equal(firstInstall.apkPath, resolveManagedTranslatorApkPath(runtimeDir));
            assert.equal(path.basename(firstInstall.apkPath), MANAGED_TRANSLATOR_APK_FILE_NAME);
            assert.equal(firstInstall.displayFileName, 'dev_launcher_3.11.100.apk');
            assert.equal(fs.existsSync(resolveManagedTranslatorApkMetaPath(runtimeDir)), true);

            // 删除外部下载目录中的源安装包后，转译器自有目录内的游戏包依然独立有效
            fs.rmSync(externalApk, { force: true });
            const afterSourceDeleted = inspectManagedTranslatorApk(runtimeDir);
            assert.equal(afterSourceDeleted.installed, true);
            assert.equal(afterSourceDeleted.displayFileName, 'dev_launcher_3.11.100.apk');

            // 模拟产生旧版 JIT 缓存后再次覆盖安装新版本开发者包，断言旧 JIT 缓存自动清空
            const jitCacheDir = path.join(runtimeDir, 'jit-cache');
            fs.mkdirSync(jitCacheDir, { recursive: true });
            const staleCacheFile = path.join(jitCacheDir, 'stale_block.bin');
            fs.writeFileSync(staleCacheFile, 'old-jit-code');

            const nextExternalApk = path.join(externalDir, 'dev_launcher_3.12.0.apk');
            fs.writeFileSync(
                nextExternalApk,
                buildStoredZipWithEntries([
                    'AndroidManifest.xml',
                    'lib/arm64-v8a/libminecraftpe.so',
                ])
            );
            const secondInstall = await installDeveloperApkToRuntimeDir(nextExternalApk, runtimeDir);
            assert.equal(secondInstall.installed, true);
            assert.equal(secondInstall.displayFileName, 'dev_launcher_3.12.0.apk');
            assert.equal(fs.existsSync(staleCacheFile), false);

            // 验证 apk-meta.json 持久化了 validatedArm64 与 mtimeMs，避免冷启动重复扫描数十 MB ZIP 中央目录
            const persistedMeta = JSON.parse(
                fs.readFileSync(resolveManagedTranslatorApkMetaPath(runtimeDir), 'utf8')
            ) as { validatedArm64?: boolean; sizeBytes?: number; mtimeMs?: number };
            assert.equal(persistedMeta.validatedArm64, true);
            assert.equal(typeof persistedMeta.sizeBytes, 'number');
            assert.equal(typeof persistedMeta.mtimeMs, 'number');
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
