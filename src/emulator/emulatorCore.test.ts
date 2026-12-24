import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
    downloadWithMirrorFallback,
    isValidContentRange,
    parseWindowsArchiveFromRepoXml,
    slimEmulatorDirectory,
} from './downloader';
import {
    EXT4_BLOCK_SIZE,
    INCOMPAT_ENCRYPT,
    buildEmptyExt4Image,
    clearExt4EncryptFlag,
    hasValidExt4Superblock,
    readExt4FilesystemBytes,
    setExt4EncryptFlag,
} from './userdataExt4';

test('buildEmptyExt4Image creates a valid 4KB-block ext4 image and toggles FBE encrypt flag', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-ext4-test-'));
    const imgPath = path.join(tmpDir, 'userdata-qemu.img');
    try {
        const buf = buildEmptyExt4Image({ sizeMB: 16, encrypt: false });
        assert.equal(buf.length, 16 * 1024 * 1024);
        assert.equal(buf.length % EXT4_BLOCK_SIZE, 0);
        fs.writeFileSync(imgPath, buf);

        assert.equal(hasValidExt4Superblock(imgPath), true);
        assert.equal(readExt4FilesystemBytes(imgPath), 16 * 1024 * 1024);

        const incompatBefore = fs.readFileSync(imgPath).readUInt32LE(1024 + 0x60);
        assert.equal((incompatBefore & INCOMPAT_ENCRYPT) !== 0, false);

        setExt4EncryptFlag(imgPath);
        const incompatWithEnc = fs.readFileSync(imgPath).readUInt32LE(1024 + 0x60);
        assert.equal((incompatWithEnc & INCOMPAT_ENCRYPT) !== 0, true);

        clearExt4EncryptFlag(imgPath);
        const incompatCleared = fs.readFileSync(imgPath).readUInt32LE(1024 + 0x60);
        assert.equal((incompatCleared & INCOMPAT_ENCRYPT) !== 0, false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('parseWindowsArchiveFromRepoXml selects stable Windows x64 archives and skips beta channels', () => {
    const sampleXml = `
        <sdk:sdk-repository>
            <remotePackage path="emulator">
                <channelRef ref="channel-0"/>
                <archives>
                    <archive>
                        <host-os>linux</host-os>
                        <complete><url>emulator-linux_x64-12000000.zip</url></complete>
                    </archive>
                    <archive>
                        <host-os>windows</host-os>
                        <complete><url>emulator-windows_x64-12000000.zip</url></complete>
                    </archive>
                </archives>
            </remotePackage>
            <remotePackage path="emulator">
                <channelRef ref="channel-2"/>
                <archives>
                    <archive>
                        <host-os>windows</host-os>
                        <complete><url>emulator-windows_x64-99999999-canary.zip</url></complete>
                    </archive>
                </archives>
            </remotePackage>
            <remotePackage path="system-images;android-35;google_apis;x86_64">
                <channelRef ref="channel-0"/>
                <archives>
                    <archive>
                        <complete><url>x86_64-35_r09.zip</url></complete>
                    </archive>
                </archives>
            </remotePackage>
        </sdk:sdk-repository>
    `;

    assert.equal(
        parseWindowsArchiveFromRepoXml(sampleXml, 'emulator'),
        'emulator-windows_x64-12000000.zip'
    );
    assert.equal(
        parseWindowsArchiveFromRepoXml(
            sampleXml,
            'system-images;android-35;google_apis;x86_64',
            'sys-img/google_apis/'
        ),
        'sys-img/google_apis/x86_64-35_r09.zip'
    );
});

test('isValidContentRange strictly validates byte offsets and total length', () => {
    assert.equal(isValidContentRange('bytes 0-1023/4096', '1024', 0, 1023, 4096), true);
    assert.equal(isValidContentRange('bytes 0-4095/4096', '4096', 0, 1023, 4096), false);
    assert.equal(isValidContentRange('bytes 0-1023/9999', '1024', 0, 1023, 4096), false);
    assert.equal(isValidContentRange(undefined, '1024', 0, 1023, 4096), false);
});

test('slimEmulatorDirectory removes unused foreign-arch QEMU binaries while keeping x86_64', async () => {
    const tmpEmu = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-slim-test-'));
    const qemuDir = path.join(tmpEmu, 'qemu', 'windows-x86_64');
    fs.mkdirSync(qemuDir, { recursive: true });

    try {
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-x86_64.exe'), 'keep-me');
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-x86_64-headless.exe'), 'keep-headless');
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-aarch64.exe'), Buffer.alloc(1024, 1));
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-armel.exe'), Buffer.alloc(512, 2));
        fs.writeFileSync(path.join(qemuDir, 'qemu-system-i386-headless.exe'), Buffer.alloc(256, 3));

        const saved = await slimEmulatorDirectory(tmpEmu);
        assert.equal(saved, 1024 + 512 + 256);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-x86_64.exe')), true);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-x86_64-headless.exe')), true);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-aarch64.exe')), false);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-armel.exe')), false);
        assert.equal(fs.existsSync(path.join(qemuDir, 'qemu-system-i386-headless.exe')), false);
    } finally {
        fs.rmSync(tmpEmu, { recursive: true, force: true });
    }
});

test('downloadWithMirrorFallback resumes interrupted multi-range chunks in place without progress regression', async () => {
    // 9 MB payload (>= 8 MB triggers multi-range path)
    const totalLen = 9 * 1024 * 1024;
    const payload = Buffer.alloc(totalLen);
    for (let i = 0; i < totalLen; i += 4096) {
        payload.writeUInt32LE(i, i);
    }

    let droppedOnce = false;
    const server = http.createServer((req, res) => {
        const range = req.headers.range;
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(range || ''));
        if (!m) {
            res.writeHead(200, { 'Content-Length': String(totalLen) });
            res.end(payload);
            return;
        }
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${totalLen}`,
            'Content-Length': String(slice.length),
            'Accept-Ranges': 'bytes',
        });
        // 模拟第二个分块首次传输到一半断流，验证单分块原地续传且不重下整包
        if (!droppedOnce && start > 0 && slice.length > 512 * 1024) {
            droppedOnce = true;
            res.write(slice.subarray(0, 256 * 1024));
            setTimeout(() => res.destroy(), 10);
            return;
        }
        res.end(slice);
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdk-dl-range-test-'));
    const destFile = path.join(tmpDir, 'payload.bin');

    try {
        const observedPercents: number[] = [];
        await downloadWithMirrorFallback(
            [`http://127.0.0.1:${port}/test.zip`],
            destFile,
            totalLen,
            {
                connections: 2,
                onProgress: info => observedPercents.push(info.percent),
            }
        );

        assert.equal(droppedOnce, true);
        const downloaded = fs.readFileSync(destFile);
        assert.equal(downloaded.length, totalLen);
        assert.equal(downloaded.equals(payload), true);
        for (let i = 1; i < observedPercents.length; i++) {
            assert.ok(
                observedPercents[i] >= observedPercents[i - 1],
                `Progress regressed: ${observedPercents.join(', ')}`
            );
        }
    } finally {
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
