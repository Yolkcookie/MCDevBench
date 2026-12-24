import * as fs from 'fs';

export const EXT4_BLOCK_SIZE = 4096;
const INODE_SIZE = 128;
const FIRST_INO = 11;
const EXT4_SUPER_MAGIC = 0xef53;
const SUPERBLOCK_OFFSET = 1024;

// ext4 特性标志位：兼容 SELinux 扩展属性 (EXT_ATTR) 与 Android 13+ FBE 文件级加密 (ENCRYPT)
const COMPAT_EXT_ATTR = 0x8;
const COMPAT_DIR_INDEX = 0x20;
const INCOMPAT_FILETYPE = 0x2;
export const INCOMPAT_ENCRYPT = 0x10000;
const RO_COMPAT_SPARSE_SUPER = 0x1;
const RO_COMPAT_LARGE_FILE = 0x2;

export interface BuildEmptyExt4Options {
    sizeMB?: number;
    encrypt?: boolean;
}

/**
 * 构建最小合法的 4KB 块 ext4 空文件系统镜像，供免 avdmanager 直接启动 emulator.exe 使用。
 * 先以 encrypt=false 构建供 emulator 自带的 resize2fs 扩容至目标分区大小，再补回 INCOMPAT_ENCRYPT 位。
 */
export function buildEmptyExt4Image(options: BuildEmptyExt4Options = {}): Buffer {
    const sizeMB = Math.max(8, Math.min(96, Math.round(options.sizeMB ?? 64)));
    const blocks = Math.floor((sizeMB * 1024 * 1024) / EXT4_BLOCK_SIZE);
    const blocksPerGroup = Math.min(blocks, 8 * EXT4_BLOCK_SIZE);

    let inodes = Math.max(256, Math.round(blocks / 4));
    inodes = Math.ceil(inodes / 8) * 8;
    const inodeTableBlocks = Math.ceil((inodes * INODE_SIZE) / EXT4_BLOCK_SIZE);

    const gdBlock = 1;
    const bbBlock = 2;
    const ibBlock = 3;
    const itableBlock = 4;
    const dirBlock = itableBlock + inodeTableBlocks;
    const usedBlocks = dirBlock + 1;

    const buf = Buffer.alloc(blocks * EXT4_BLOCK_SIZE, 0);
    const now = Math.floor(Date.now() / 1000);
    const sb = SUPERBLOCK_OFFSET;

    // 1. 写入 ext4 超级块
    const reserved = Math.floor(blocks * 0.05);
    buf.writeUInt32LE(inodes, sb + 0x00);
    buf.writeUInt32LE(blocks, sb + 0x04);
    buf.writeUInt32LE(reserved, sb + 0x08);
    buf.writeUInt32LE(blocks - usedBlocks, sb + 0x0c);
    buf.writeUInt32LE(inodes - (FIRST_INO - 1), sb + 0x10);
    buf.writeUInt32LE(0, sb + 0x14); // 4KB 块时 first_data_block 固定为 0
    buf.writeUInt32LE(2, sb + 0x18); // log_block_size = 2 -> 4096
    buf.writeUInt32LE(2, sb + 0x1c); // log_cluster_size = 2 -> 4096
    buf.writeUInt32LE(blocksPerGroup, sb + 0x20);
    buf.writeUInt32LE(blocksPerGroup, sb + 0x24);
    buf.writeUInt32LE(inodes, sb + 0x28);
    buf.writeUInt32LE(now, sb + 0x2c);
    buf.writeUInt32LE(now, sb + 0x30);
    buf.writeUInt16LE(0, sb + 0x34);
    buf.writeUInt16LE(0xffff, sb + 0x36);
    buf.writeUInt16LE(EXT4_SUPER_MAGIC, sb + 0x38);
    buf.writeUInt16LE(1, sb + 0x3a); // clean state
    buf.writeUInt16LE(1, sb + 0x3c); // errors = continue
    buf.writeUInt16LE(0, sb + 0x3e);
    buf.writeUInt32LE(now, sb + 0x40);
    buf.writeUInt32LE(0, sb + 0x44);
    buf.writeUInt32LE(0, sb + 0x48); // Linux
    buf.writeUInt32LE(1, sb + 0x4c); // dynamic rev
    buf.writeUInt16LE(0, sb + 0x50);
    buf.writeUInt16LE(0, sb + 0x52);
    buf.writeUInt32LE(FIRST_INO, sb + 0x54);
    buf.writeUInt16LE(INODE_SIZE, sb + 0x58);
    buf.writeUInt16LE(0, sb + 0x5a);
    buf.writeUInt32LE(COMPAT_EXT_ATTR | COMPAT_DIR_INDEX, sb + 0x5c);
    buf.writeUInt32LE(
        INCOMPAT_FILETYPE | (options.encrypt === false ? 0 : INCOMPAT_ENCRYPT),
        sb + 0x60
    );
    buf.writeUInt32LE(RO_COMPAT_SPARSE_SUPER | RO_COMPAT_LARGE_FILE, sb + 0x64);
    Buffer.from('6d63646b617664303030313500000000', 'hex').copy(buf, sb + 0x68);
    buf.write('data', sb + 0x78, 'ascii');
    buf.write('/data', sb + 0x88, 'ascii');
    buf.writeUInt8(2, sb + 0xfc); // half_md4
    buf.writeUInt16LE(0, sb + 0xfe);
    // Android FBE 默认加密算法：AES-256-XTS (1) 与 AES-256-CTS (2)
    buf.writeUInt32LE(1, sb + 0x274);
    buf.writeUInt32LE(2, sb + 0x278);

    // 2. 块组描述符 (Block 1)
    const gd = gdBlock * EXT4_BLOCK_SIZE;
    buf.writeUInt32LE(bbBlock, gd + 0x00);
    buf.writeUInt32LE(ibBlock, gd + 0x04);
    buf.writeUInt32LE(itableBlock, gd + 0x08);
    buf.writeUInt16LE(blocksPerGroup - usedBlocks, gd + 0x0c);
    buf.writeUInt16LE(inodes - FIRST_INO + 1, gd + 0x0e);
    buf.writeUInt16LE(1, gd + 0x10);
    buf.writeUInt16LE(0, gd + 0x12);

    // 3. 块位图 (Block 2)
    const bb = bbBlock * EXT4_BLOCK_SIZE;
    for (let blk = 0; blk < usedBlocks; blk += 1) {
        buf[bb + (blk >> 3)] |= 1 << (blk & 7);
    }
    for (let bit = blocks; bit < blocksPerGroup; bit += 1) {
        buf[bb + (bit >> 3)] |= 1 << (bit & 7);
    }

    // 4. Inode 位图 (Block 3)
    const ib = ibBlock * EXT4_BLOCK_SIZE;
    for (let i = 0; i < FIRST_INO - 1; i += 1) {
        buf[ib + (i >> 3)] |= 1 << (i & 7);
    }

    // 5. 根目录 Inode (Inode 2)
    const rootOff = itableBlock * EXT4_BLOCK_SIZE + (2 - 1) * INODE_SIZE;
    buf.writeUInt16LE(0x41ed, rootOff + 0x00); // S_IFDIR | 0755
    buf.writeUInt16LE(0, rootOff + 0x02);
    buf.writeUInt32LE(EXT4_BLOCK_SIZE, rootOff + 0x04);
    buf.writeUInt32LE(now, rootOff + 0x08);
    buf.writeUInt32LE(now, rootOff + 0x0c);
    buf.writeUInt32LE(now, rootOff + 0x10);
    buf.writeUInt32LE(0, rootOff + 0x14);
    buf.writeUInt16LE(0, rootOff + 0x18);
    buf.writeUInt16LE(2, rootOff + 0x1a);
    buf.writeUInt32LE(EXT4_BLOCK_SIZE / 512, rootOff + 0x1c);
    buf.writeUInt32LE(0, rootOff + 0x20);
    buf.writeUInt32LE(dirBlock, rootOff + 0x28);

    // 6. 根目录数据块 (. 与 ..)
    const dir = dirBlock * EXT4_BLOCK_SIZE;
    buf.writeUInt32LE(2, dir + 0);
    buf.writeUInt16LE(12, dir + 4);
    buf.writeUInt8(1, dir + 6);
    buf.writeUInt8(2, dir + 7);
    buf.write('.', dir + 8, 'ascii');

    buf.writeUInt32LE(2, dir + 12);
    buf.writeUInt16LE(EXT4_BLOCK_SIZE - 12, dir + 16);
    buf.writeUInt8(2, dir + 18);
    buf.writeUInt8(2, dir + 19);
    buf.write('..', dir + 20, 'ascii');

    return buf;
}

export function hasValidExt4Superblock(filePath: string): boolean {
    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, 'r');
        const head = Buffer.alloc(2048);
        const bytesRead = fs.readSync(fd, head, 0, 2048, 0);
        if (bytesRead < 2048) {
            return false;
        }
        return head.readUInt16LE(SUPERBLOCK_OFFSET + 0x38) === EXT4_SUPER_MAGIC;
    } catch {
        return false;
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // ignore
            }
        }
    }
}

export function readExt4FilesystemBytes(filePath: string): number {
    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, 'r');
        const head = Buffer.alloc(2048);
        const bytesRead = fs.readSync(fd, head, 0, 2048, 0);
        if (bytesRead < 2048 || head.readUInt16LE(SUPERBLOCK_OFFSET + 0x38) !== EXT4_SUPER_MAGIC) {
            return 0;
        }
        const blocksLo = head.readUInt32LE(SUPERBLOCK_OFFSET + 0x04);
        const logBlock = head.readUInt32LE(SUPERBLOCK_OFFSET + 0x18) & 0xffff;
        if (logBlock > 6) {
            return 0;
        }
        const blockSize = 1024 << logBlock;
        return blocksLo * blockSize;
    } catch {
        return 0;
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // ignore
            }
        }
    }
}

export function setExt4EncryptFlag(filePath: string): void {
    const fd = fs.openSync(filePath, 'r+');
    try {
        const buf = Buffer.alloc(4);
        const offset = SUPERBLOCK_OFFSET + 0x60;
        fs.readSync(fd, buf, 0, 4, offset);
        buf.writeUInt32LE((buf.readUInt32LE(0) | INCOMPAT_ENCRYPT) >>> 0, 0);
        fs.writeSync(fd, buf, 0, 4, offset);
    } finally {
        fs.closeSync(fd);
    }
}

export function clearExt4EncryptFlag(filePath: string): void {
    const fd = fs.openSync(filePath, 'r+');
    try {
        const buf = Buffer.alloc(4);
        const offset = SUPERBLOCK_OFFSET + 0x60;
        fs.readSync(fd, buf, 0, 4, offset);
        buf.writeUInt32LE((buf.readUInt32LE(0) & ~INCOMPAT_ENCRYPT) >>> 0, 0);
        fs.writeSync(fd, buf, 0, 4, offset);
    } finally {
        fs.closeSync(fd);
    }
}
