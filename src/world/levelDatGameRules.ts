import * as fs from 'fs';
import * as path from 'path';
import { reconcileProjectMcdevJsonOnDisk } from '../config/versionFingerprint';
import { McdevConfig, McdevGameRules } from '../types';
import { sanitizeWorldFolderName } from '../utils/worldName';

const enum NbtTagType {
    End = 0,
    Byte = 1,
    Short = 2,
    Int = 3,
    Long = 4,
    Float = 5,
    Double = 6,
    ByteArray = 7,
    String = 8,
    List = 9,
    Compound = 10,
    IntArray = 11,
    LongArray = 12
}

type NbtValue =
    | { type: NbtTagType.Byte; value: number }
    | { type: NbtTagType.Short; value: number }
    | { type: NbtTagType.Int; value: number }
    | { type: NbtTagType.Long; value: bigint }
    | { type: NbtTagType.Float; raw: Buffer }
    | { type: NbtTagType.Double; raw: Buffer }
    | { type: NbtTagType.ByteArray; raw: Buffer }
    | { type: NbtTagType.String; value: string }
    | { type: NbtTagType.List; elementType: NbtTagType; elements: NbtValue[] }
    | { type: NbtTagType.Compound; entries: NbtNamedEntry[] }
    | { type: NbtTagType.IntArray; raw: Buffer }
    | { type: NbtTagType.LongArray; raw: Buffer };

interface NbtNamedEntry {
    name: string;
    tag: NbtValue;
}

export interface BedrockLevelDatDocument {
    headerVersion: number;
    rootName: string;
    entries: NbtNamedEntry[];
}

interface GameRuleNbtSpec {
    readonly nbtKey: string;
    readonly kind: 'boolean' | 'int';
    readonly defaultValue: boolean | number;
    readonly min?: number;
    readonly max?: number;
}

export const EXTENDED_GAME_RULE_SPECS: Readonly<Record<keyof McdevGameRules, GameRuleNbtSpec>> = {
    bonus_chest: { nbtKey: 'bonusChestEnabled', kind: 'boolean', defaultValue: false },
    start_with_map: { nbtKey: 'startWithMapEnabled', kind: 'boolean', defaultValue: false },
    do_fire_tick: { nbtKey: 'dofiretick', kind: 'boolean', defaultValue: true },
    do_tile_drops: { nbtKey: 'dotiledrops', kind: 'boolean', defaultValue: true },
    do_entity_drops: { nbtKey: 'doentitydrops', kind: 'boolean', defaultValue: true },
    tnt_explodes: { nbtKey: 'tntexplodes', kind: 'boolean', defaultValue: true },
    tnt_explosion_drop_decay: { nbtKey: 'tntexplosiondropdecay', kind: 'boolean', defaultValue: false },
    respawn_blocks_explode: { nbtKey: 'respawnblocksexplode', kind: 'boolean', defaultValue: true },
    do_mob_spawning: { nbtKey: 'domobspawning', kind: 'boolean', defaultValue: true },
    do_mob_loot: { nbtKey: 'domobloot', kind: 'boolean', defaultValue: true },
    mob_griefing: { nbtKey: 'mobgriefing', kind: 'boolean', defaultValue: true },
    do_insomnia: { nbtKey: 'doinsomnia', kind: 'boolean', defaultValue: true },
    projectiles_can_break_blocks: { nbtKey: 'projectilescanbreakblocks', kind: 'boolean', defaultValue: true },
    pvp: { nbtKey: 'pvp', kind: 'boolean', defaultValue: true },
    natural_regeneration: { nbtKey: 'naturalregeneration', kind: 'boolean', defaultValue: true },
    do_immediate_respawn: { nbtKey: 'doimmediaterespawn', kind: 'boolean', defaultValue: false },
    fall_damage: { nbtKey: 'falldamage', kind: 'boolean', defaultValue: true },
    fire_damage: { nbtKey: 'firedamage', kind: 'boolean', defaultValue: true },
    drowning_damage: { nbtKey: 'drowningdamage', kind: 'boolean', defaultValue: true },
    freeze_damage: { nbtKey: 'freezedamage', kind: 'boolean', defaultValue: true },
    recipes_unlock: { nbtKey: 'recipesunlock', kind: 'boolean', defaultValue: true },
    do_limited_crafting: { nbtKey: 'dolimitedcrafting', kind: 'boolean', defaultValue: false },
    show_coordinates: { nbtKey: 'showcoordinates', kind: 'boolean', defaultValue: true },
    show_days_played: { nbtKey: 'showdaysplayed', kind: 'boolean', defaultValue: false },
    show_death_messages: { nbtKey: 'showdeathmessages', kind: 'boolean', defaultValue: true },
    show_recipe_messages: { nbtKey: 'showrecipemessages', kind: 'boolean', defaultValue: true },
    show_tags: { nbtKey: 'showtags', kind: 'boolean', defaultValue: true },
    show_border_effect: { nbtKey: 'showbordereffect', kind: 'boolean', defaultValue: true },
    locator_bar: { nbtKey: 'locatorbar', kind: 'boolean', defaultValue: true },
    command_blocks_enabled: { nbtKey: 'commandblocksenabled', kind: 'boolean', defaultValue: true },
    command_block_output: { nbtKey: 'commandblockoutput', kind: 'boolean', defaultValue: true },
    send_command_feedback: { nbtKey: 'sendcommandfeedback', kind: 'boolean', defaultValue: true },
    random_tick_speed: { nbtKey: 'randomtickspeed', kind: 'int', defaultValue: 1, min: 0, max: 4096 },
    spawn_radius: { nbtKey: 'spawnradius', kind: 'int', defaultValue: 10, min: 0, max: 128 },
    players_sleeping_percentage: { nbtKey: 'playerssleepingpercentage', kind: 'int', defaultValue: 100, min: 0, max: 100 },
    max_command_chain_length: { nbtKey: 'maxcommandchainlength', kind: 'int', defaultValue: 65535, min: 0, max: 2147483647 },
    function_command_limit: { nbtKey: 'functioncommandlimit', kind: 'int', defaultValue: 10000, min: 0, max: 2147483647 }
};

/**
 * 解析 Bedrock 小端序 level.dat 二进制文件
 */
export function parseBedrockLevelDat(buffer: Buffer): BedrockLevelDatDocument {
    if (buffer.length < 12) {
        throw new Error('level.dat buffer is too short');
    }
    const headerVersion = buffer.readInt32LE(0);
    const payloadLength = buffer.readInt32LE(4);
    if (payloadLength < 4 || payloadLength + 8 !== buffer.length) {
        throw new Error(`level.dat payload length mismatch: expected ${payloadLength + 8}, got ${buffer.length}`);
    }

    const cursor = { offset: 8 };
    const rootType = readUInt8(buffer, cursor);
    if (rootType !== NbtTagType.Compound) {
        throw new Error(`Unexpected root NBT tag type: ${rootType}`);
    }
    const rootName = readString(buffer, cursor);
    const rootCompound = readTagPayload(buffer, cursor, NbtTagType.Compound);
    if (rootCompound.type !== NbtTagType.Compound) {
        throw new Error('Root NBT payload is not a compound');
    }
    if (cursor.offset !== buffer.length) {
        throw new Error(`Trailing bytes in level.dat: parsed ${cursor.offset} of ${buffer.length}`);
    }

    return {
        headerVersion,
        rootName,
        entries: rootCompound.entries
    };
}

/**
 * 序列化 Bedrock 小端序 level.dat 二进制文件
 */
export function serializeBedrockLevelDat(doc: BedrockLevelDatDocument): Buffer {
    const chunks: Buffer[] = [];
    pushUInt8(chunks, NbtTagType.Compound);
    pushString(chunks, doc.rootName);
    writeCompoundEntries(chunks, doc.entries);
    const payload = Buffer.concat(chunks);

    const header = Buffer.allocUnsafe(8);
    header.writeInt32LE(doc.headerVersion, 0);
    header.writeInt32LE(payload.length, 4);
    return Buffer.concat([header, payload]);
}

/**
 * 将扩展游戏规则应用到解析后的 level.dat 文档对象，返回是否有实际改动
 */
export function applyGameRulesToDocument(
    doc: BedrockLevelDatDocument,
    rules: McdevGameRules,
    options: { fillDefaults?: boolean; isFreshWorld?: boolean } = {}
): boolean {
    let changed = false;
    const entryIndexByKey = new Map<string, number>();
    doc.entries.forEach((entry, idx) => {
        entryIndexByKey.set(entry.name, idx);
    });

    for (const [ruleKey, spec] of Object.entries(EXTENDED_GAME_RULE_SPECS) as [keyof McdevGameRules, GameRuleNbtSpec][]) {
        const rawValue = (rules[ruleKey] !== undefined && rules[ruleKey] !== null)
            ? rules[ruleKey]
            : (options.fillDefaults ? spec.defaultValue : undefined);
        if (rawValue === undefined || rawValue === null) {
            continue;
        }

        let targetTag: { type: NbtTagType.Byte; value: number } | { type: NbtTagType.Int; value: number } | undefined;
        if (spec.kind === 'boolean' && typeof rawValue === 'boolean') {
            targetTag = { type: NbtTagType.Byte, value: rawValue ? 1 : 0 };
        } else if (spec.kind === 'int' && typeof rawValue === 'number' && Number.isFinite(rawValue)) {
            let intVal = Math.trunc(rawValue);
            if (spec.min !== undefined && intVal < spec.min) {
                intVal = spec.min;
            }
            if (spec.max !== undefined && intVal > spec.max) {
                intVal = spec.max;
            }
            targetTag = { type: NbtTagType.Int, value: intVal };
        }

        if (!targetTag) {
            continue;
        }

        const existingIndex = entryIndexByKey.get(spec.nbtKey);
        if (existingIndex !== undefined) {
            const current = doc.entries[existingIndex].tag;
            if (current.type === targetTag.type && 'value' in current && current.value === targetTag.value) {
                continue;
            }
            doc.entries[existingIndex] = { name: spec.nbtKey, tag: targetTag };
            changed = true;
        } else {
            entryIndexByKey.set(spec.nbtKey, doc.entries.length);
            doc.entries.push({ name: spec.nbtKey, tag: targetTag });
            changed = true;
        }
    }

    // 新建或重置世界且开启奖励箱时，需同时将模板中的 bonusChestSpawned 置为 0，否则引擎会认为已生成过而跳过刷出奖励箱
    if (options.isFreshWorld) {
        const bonusEnabled = (rules.bonus_chest !== undefined && rules.bonus_chest !== null)
            ? rules.bonus_chest
            : (options.fillDefaults ? Boolean(EXTENDED_GAME_RULE_SPECS.bonus_chest.defaultValue) : undefined);
        if (bonusEnabled === true) {
            const spawnedTag = { type: NbtTagType.Byte as const, value: 0 };
            const spawnedIdx = entryIndexByKey.get('bonusChestSpawned');
            if (spawnedIdx !== undefined) {
                const cur = doc.entries[spawnedIdx].tag;
                if (!(cur.type === NbtTagType.Byte && cur.value === 0)) {
                    doc.entries[spawnedIdx] = { name: 'bonusChestSpawned', tag: spawnedTag };
                    changed = true;
                }
            } else {
                entryIndexByKey.set('bonusChestSpawned', doc.entries.length);
                doc.entries.push({ name: 'bonusChestSpawned', tag: spawnedTag });
                changed = true;
            }
        }
    }

    return changed;
}

/**
 * 将扩展游戏规则原地写入指定的 level.dat 文件
 */
export async function applyGameRulesToLevelDatFile(
    levelDatPath: string,
    rules: McdevGameRules,
    options: { fillDefaults?: boolean; isFreshWorld?: boolean } = {}
): Promise<boolean> {
    const raw = await fs.promises.readFile(levelDatPath);
    const doc = parseBedrockLevelDat(raw);
    const changed = applyGameRulesToDocument(doc, rules, options);
    if (!changed) {
        return false;
    }

    const serialized = serializeBedrockLevelDat(doc);
    const tempPath = `${levelDatPath}.mcdev-tmp-${process.pid}-${Date.now().toString(36)}`;
    await fs.promises.writeFile(tempPath, serialized);
    try {
        try {
            await fs.promises.rename(tempPath, levelDatPath);
        } catch {
            await fs.promises.writeFile(levelDatPath, serialized);
        }
    } finally {
        await fs.promises.unlink(tempPath).catch(() => undefined);
    }
    return true;
}

function resolveCandidateLevelDatPaths(worldFolderName: string): string[] {
    const appData = process.env.APPDATA;
    if (!appData) {
        return [];
    }
    return [
        path.join(appData, 'MinecraftPE_Netease', 'minecraftWorlds', worldFolderName, 'level.dat'),
        path.join(appData, 'MinecraftPE_Netease', 'games', 'com.netease', 'minecraftWorlds', worldFolderName, 'level.dat')
    ];
}

function hasCustomWorldMapTemplate(workspacePath: string): boolean {
    try {
        if (fs.existsSync(path.join(workspacePath, 'level.dat'))) {
            return true;
        }
        const entries = fs.readdirSync(workspacePath, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isDirectory() && fs.existsSync(path.join(workspacePath, entry.name, 'level.dat'))) {
                return true;
            }
        }
    } catch {
        // ignore
    }
    return false;
}

/**
 * 启动 mcdk.exe 前同步或预约同步扩展游戏规则至目标世界 level.dat
 * 返回一个可选的启动后钩子：当新建世界或 reset_world=true 时，在 mcdk.exe 生成新 level.dat 后自动补写规则
 */
export async function prepareWorldGameRulesForLaunch(
    workspacePath: string,
    fallbackWorkspaceName: string
): Promise<(() => void) | undefined> {
    if (process.platform !== 'win32') {
        return undefined;
    }

    let config: McdevConfig = {};
    try {
        const reconciled = await reconcileProjectMcdevJsonOnDisk(workspacePath);
        if (reconciled.configExists) {
            config = reconciled.businessConfig as McdevConfig;
        }
    } catch (error) {
        console.warn('[MCDevTools] 读取 .mcdev.json 游戏规则失败，将按默认规则处理:', error);
    }

    const rules = (config.game_rules && typeof config.game_rules === 'object' && !Array.isArray(config.game_rules))
        ? config.game_rules
        : {};
    const isCustomMapProject = hasCustomWorldMapTemplate(workspacePath);

    const rawFolderVal = typeof config.world_folder_name === 'string' && config.world_folder_name.trim()
        ? config.world_folder_name.trim()
        : (typeof config.world_name === 'string' ? config.world_name.trim() : '');
    const worldFolderName = sanitizeWorldFolderName(rawFolderVal || fallbackWorkspaceName);
    const candidatePaths = resolveCandidateLevelDatPaths(worldFolderName);
    if (candidatePaths.length === 0) {
        return undefined;
    }

    const existingPath = candidatePaths.find(candidate => fs.existsSync(candidate));
    const effectiveResetWorld = config.reset_world ?? true;

    // 已存在世界且显式关闭了重置世界：仅写入用户在 .mcdev.json 中显式指定的规则键，绝不覆盖游戏内 /gamerule 或地图原有规则
    if (existingPath && !effectiveResetWorld) {
        if (Object.keys(rules).length > 0) {
            try {
                await applyGameRulesToLevelDatFile(existingPath, rules, { fillDefaults: false });
            } catch (error) {
                console.warn('[MCDevTools] 启动前写入 level.dat 扩展游戏规则失败:', error);
            }
        }
        return undefined;
    }

    // 玩法地图项目若未配置任何显式 game_rules，不篡改地图自带的 level.dat
    if (isCustomMapProject && Object.keys(rules).length === 0) {
        return undefined;
    }

    // 记录旧存档的 ctimeMs 与字节快照，避免玩法地图 copy_file 保留源 mtimeMs 导致相等跳过
    let previousSignature = '';
    if (existingPath) {
        try {
            const st = await fs.promises.stat(existingPath);
            previousSignature = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
        } catch {
            previousSignature = '';
        }
    }

    return () => {
        void pollAndApplyAfterWorldCreated(candidatePaths, rules, previousSignature, !isCustomMapProject);
    };
}

async function pollAndApplyAfterWorldCreated(
    candidatePaths: string[],
    rules: McdevGameRules,
    previousSignature: string,
    fillDefaults: boolean
): Promise<void> {
    const deadline = Date.now() + 8_000;
    const intervalMs = 15;

    while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, intervalMs));
        for (const candidate of candidatePaths) {
            try {
                const stat = await fs.promises.stat(candidate);
                if (stat.size < 16) {
                    continue;
                }
                const curSig = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
                if (previousSignature && curSig === previousSignature) {
                    continue;
                }
                await applyGameRulesToLevelDatFile(candidate, rules, {
                    fillDefaults,
                    isFreshWorld: true
                });
                return;
            } catch {
                // mcdk.exe 可能仍在重建存档，继续轮询下一次
            }
        }
    }
}

function readUInt8(buf: Buffer, cursor: { offset: number }): number {
    if (cursor.offset + 1 > buf.length) {
        throw new Error('Unexpected EOF while reading NBT byte');
    }
    const val = buf.readUInt8(cursor.offset);
    cursor.offset += 1;
    return val;
}

function readInt8(buf: Buffer, cursor: { offset: number }): number {
    if (cursor.offset + 1 > buf.length) {
        throw new Error('Unexpected EOF while reading NBT int8');
    }
    const val = buf.readInt8(cursor.offset);
    cursor.offset += 1;
    return val;
}

function readInt16LE(buf: Buffer, cursor: { offset: number }): number {
    if (cursor.offset + 2 > buf.length) {
        throw new Error('Unexpected EOF while reading NBT int16');
    }
    const val = buf.readInt16LE(cursor.offset);
    cursor.offset += 2;
    return val;
}

function readUInt16LE(buf: Buffer, cursor: { offset: number }): number {
    if (cursor.offset + 2 > buf.length) {
        throw new Error('Unexpected EOF while reading NBT uint16');
    }
    const val = buf.readUInt16LE(cursor.offset);
    cursor.offset += 2;
    return val;
}

function readInt32LE(buf: Buffer, cursor: { offset: number }): number {
    if (cursor.offset + 4 > buf.length) {
        throw new Error('Unexpected EOF while reading NBT int32');
    }
    const val = buf.readInt32LE(cursor.offset);
    cursor.offset += 4;
    return val;
}

function readBigInt64LE(buf: Buffer, cursor: { offset: number }): bigint {
    if (cursor.offset + 8 > buf.length) {
        throw new Error('Unexpected EOF while reading NBT int64');
    }
    const val = buf.readBigInt64LE(cursor.offset);
    cursor.offset += 8;
    return val;
}

function readSlice(buf: Buffer, cursor: { offset: number }, byteLength: number): Buffer {
    if (byteLength < 0 || cursor.offset + byteLength > buf.length) {
        throw new Error(`Unexpected EOF while reading NBT slice (${byteLength} bytes)`);
    }
    const slice = Buffer.from(buf.subarray(cursor.offset, cursor.offset + byteLength));
    cursor.offset += byteLength;
    return slice;
}

function readString(buf: Buffer, cursor: { offset: number }): string {
    const byteLength = readUInt16LE(buf, cursor);
    if (cursor.offset + byteLength > buf.length) {
        throw new Error('Unexpected EOF while reading NBT string');
    }
    const str = buf.toString('utf8', cursor.offset, cursor.offset + byteLength);
    cursor.offset += byteLength;
    return str;
}

function readTagPayload(buf: Buffer, cursor: { offset: number }, tagType: NbtTagType): NbtValue {
    switch (tagType) {
        case NbtTagType.Byte:
            return { type: NbtTagType.Byte, value: readInt8(buf, cursor) };
        case NbtTagType.Short:
            return { type: NbtTagType.Short, value: readInt16LE(buf, cursor) };
        case NbtTagType.Int:
            return { type: NbtTagType.Int, value: readInt32LE(buf, cursor) };
        case NbtTagType.Long:
            return { type: NbtTagType.Long, value: readBigInt64LE(buf, cursor) };
        case NbtTagType.Float:
            return { type: NbtTagType.Float, raw: readSlice(buf, cursor, 4) };
        case NbtTagType.Double:
            return { type: NbtTagType.Double, raw: readSlice(buf, cursor, 8) };
        case NbtTagType.ByteArray: {
            const count = readInt32LE(buf, cursor);
            return { type: NbtTagType.ByteArray, raw: readSlice(buf, cursor, count) };
        }
        case NbtTagType.String:
            return { type: NbtTagType.String, value: readString(buf, cursor) };
        case NbtTagType.List: {
            const elementType = readUInt8(buf, cursor) as NbtTagType;
            const count = readInt32LE(buf, cursor);
            if (count < 0) {
                throw new Error(`Invalid NBT list length: ${count}`);
            }
            const elements: NbtValue[] = [];
            for (let i = 0; i < count; i++) {
                elements.push(readTagPayload(buf, cursor, elementType));
            }
            return { type: NbtTagType.List, elementType, elements };
        }
        case NbtTagType.Compound: {
            const entries: NbtNamedEntry[] = [];
            while (true) {
                const entryType = readUInt8(buf, cursor) as NbtTagType;
                if (entryType === NbtTagType.End) {
                    break;
                }
                const name = readString(buf, cursor);
                const tag = readTagPayload(buf, cursor, entryType);
                entries.push({ name, tag });
            }
            return { type: NbtTagType.Compound, entries };
        }
        case NbtTagType.IntArray: {
            const count = readInt32LE(buf, cursor);
            if (count < 0) {
                throw new Error(`Invalid NBT int array length: ${count}`);
            }
            return { type: NbtTagType.IntArray, raw: readSlice(buf, cursor, count * 4) };
        }
        case NbtTagType.LongArray: {
            const count = readInt32LE(buf, cursor);
            if (count < 0) {
                throw new Error(`Invalid NBT long array length: ${count}`);
            }
            return { type: NbtTagType.LongArray, raw: readSlice(buf, cursor, count * 8) };
        }
        default:
            throw new Error(`Unsupported NBT tag type: ${tagType}`);
    }
}

function pushUInt8(chunks: Buffer[], val: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeUInt8(val & 0xff, 0);
    chunks.push(b);
}

function pushInt8(chunks: Buffer[], val: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeInt8(val, 0);
    chunks.push(b);
}

function pushInt16LE(chunks: Buffer[], val: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeInt16LE(val, 0);
    chunks.push(b);
}

function pushInt32LE(chunks: Buffer[], val: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32LE(val, 0);
    chunks.push(b);
}

function pushBigInt64LE(chunks: Buffer[], val: bigint): void {
    const b = Buffer.allocUnsafe(8);
    b.writeBigInt64LE(val, 0);
    chunks.push(b);
}

function pushString(chunks: Buffer[], str: string): void {
    const strBytes = Buffer.from(str, 'utf8');
    const lenBuf = Buffer.allocUnsafe(2);
    lenBuf.writeUInt16LE(strBytes.length, 0);
    chunks.push(lenBuf, strBytes);
}

function writeCompoundEntries(chunks: Buffer[], entries: NbtNamedEntry[]): void {
    for (const entry of entries) {
        pushUInt8(chunks, entry.tag.type);
        pushString(chunks, entry.name);
        writeTagPayload(chunks, entry.tag);
    }
    pushUInt8(chunks, NbtTagType.End);
}

function writeTagPayload(chunks: Buffer[], tag: NbtValue): void {
    switch (tag.type) {
        case NbtTagType.Byte:
            pushInt8(chunks, tag.value);
            break;
        case NbtTagType.Short:
            pushInt16LE(chunks, tag.value);
            break;
        case NbtTagType.Int:
            pushInt32LE(chunks, tag.value);
            break;
        case NbtTagType.Long:
            pushBigInt64LE(chunks, tag.value);
            break;
        case NbtTagType.Float:
        case NbtTagType.Double:
            chunks.push(tag.raw);
            break;
        case NbtTagType.ByteArray:
            pushInt32LE(chunks, tag.raw.length);
            chunks.push(tag.raw);
            break;
        case NbtTagType.String:
            pushString(chunks, tag.value);
            break;
        case NbtTagType.List:
            pushUInt8(chunks, tag.elementType);
            pushInt32LE(chunks, tag.elements.length);
            for (const elem of tag.elements) {
                writeTagPayload(chunks, elem);
            }
            break;
        case NbtTagType.Compound:
            writeCompoundEntries(chunks, tag.entries);
            break;
        case NbtTagType.IntArray:
            pushInt32LE(chunks, tag.raw.length / 4);
            chunks.push(tag.raw);
            break;
        case NbtTagType.LongArray:
            pushInt32LE(chunks, tag.raw.length / 8);
            chunks.push(tag.raw);
            break;
    }
}
