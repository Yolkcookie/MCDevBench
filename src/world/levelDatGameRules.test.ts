import assert from 'node:assert/strict';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import test from 'node:test';
import {
    applyGameRulesToDocument,
    applyGameRulesToLevelDatFile,
    parseBedrockLevelDat,
    serializeBedrockLevelDat
} from './levelDatGameRules';

function createSampleLevelDatBuffer(): Buffer {
    // 构造包含 Byte、Int、Long、Float、String、List、Nested Compound 的标准小端序 Bedrock level.dat
    const chunks: Buffer[] = [];
    const pushU8 = (v: number) => { const b = Buffer.alloc(1); b.writeUInt8(v); chunks.push(b); };
    const pushI8 = (v: number) => { const b = Buffer.alloc(1); b.writeInt8(v); chunks.push(b); };
    const pushI32 = (v: number) => { const b = Buffer.alloc(4); b.writeInt32LE(v); chunks.push(b); };
    const pushI64 = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigInt64LE(v); chunks.push(b); };
    const pushF32 = (v: number) => { const b = Buffer.alloc(4); b.writeFloatLE(v); chunks.push(b); };
    const pushStr = (s: string) => {
        const sb = Buffer.from(s, 'utf8');
        const lb = Buffer.alloc(2);
        lb.writeUInt16LE(sb.length);
        chunks.push(lb, sb);
    };

    // Root TAG_Compound ("")
    pushU8(10);
    pushStr('');

    // LevelName: TAG_String
    pushU8(8);
    pushStr('LevelName');
    pushStr('TestAddon');

    // RandomSeed: TAG_Long (验证 64 位整数精度无损)
    pushU8(4);
    pushStr('RandomSeed');
    pushI64(-2959124496170938717n);

    // rainLevel: TAG_Float
    pushU8(5);
    pushStr('rainLevel');
    pushF32(0.75);

    // MinimumCompatibleClientVersion: TAG_List of TAG_Int
    pushU8(9);
    pushStr('MinimumCompatibleClientVersion');
    pushU8(3);
    pushI32(5);
    for (const part of [1, 21, 50, 0, 0]) {
        pushI32(part);
    }

    // experiments: nested TAG_Compound
    pushU8(10);
    pushStr('experiments');
    pushU8(1);
    pushStr('gametest');
    pushI8(1);
    pushU8(0);

    // domobspawning: TAG_Byte = 1
    pushU8(1);
    pushStr('domobspawning');
    pushI8(1);

    // showcoordinates: TAG_Byte = 0
    pushU8(1);
    pushStr('showcoordinates');
    pushI8(0);

    // randomtickspeed: TAG_Int = 1
    pushU8(3);
    pushStr('randomtickspeed');
    pushI32(1);

    // End of root compound
    pushU8(0);

    const payload = Buffer.concat(chunks);
    const header = Buffer.alloc(8);
    header.writeInt32LE(10, 0);
    header.writeInt32LE(payload.length, 4);
    return Buffer.concat([header, payload]);
}

test('Bedrock level.dat parser and serializer round-trip bytes losslessly', () => {
    const original = createSampleLevelDatBuffer();
    const doc = parseBedrockLevelDat(original);
    assert.equal(doc.headerVersion, 10);
    assert.equal(doc.rootName, '');

    const reserialized = serializeBedrockLevelDat(doc);
    assert.deepEqual(reserialized, original);
});

test('applyGameRulesToDocument updates existing tags, clamps numeric rules, and appends missing tags', () => {
    const original = createSampleLevelDatBuffer();
    const doc = parseBedrockLevelDat(original);

    const changed = applyGameRulesToDocument(doc, {
        do_mob_spawning: false,
        show_coordinates: true,
        pvp: false,
        random_tick_speed: 20,
        players_sleeping_percentage: 150 // 应被限制到上限 100
    });
    assert.equal(changed, true);

    const roundTripped = parseBedrockLevelDat(serializeBedrockLevelDat(doc));
    const byName = new Map(roundTripped.entries.map(e => [e.name, e.tag]));

    assert.deepEqual(byName.get('domobspawning'), { type: 1, value: 0 });
    assert.deepEqual(byName.get('showcoordinates'), { type: 1, value: 1 });
    assert.deepEqual(byName.get('pvp'), { type: 1, value: 0 });
    assert.deepEqual(byName.get('randomtickspeed'), { type: 3, value: 20 });
    assert.deepEqual(byName.get('playerssleepingpercentage'), { type: 3, value: 100 });
    assert.deepEqual(byName.get('RandomSeed'), { type: 4, value: -2959124496170938717n });

    // 重复写入相同规则时应报告无变更
    const secondChanged = applyGameRulesToDocument(roundTripped, {
        do_mob_spawning: false,
        show_coordinates: true,
        pvp: false,
        random_tick_speed: 20,
        players_sleeping_percentage: 100
    });
    assert.equal(secondChanged, false);
});

test('applyGameRulesToLevelDatFile atomically updates level.dat on disk', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcdev-level-dat-'));
    const filePath = path.join(dir, 'level.dat');
    await fs.writeFile(filePath, createSampleLevelDatBuffer());

    const updated = await applyGameRulesToLevelDatFile(filePath, {
        mob_griefing: false,
        do_immediate_respawn: true,
        spawn_radius: 0
    });
    assert.equal(updated, true);

    const afterDoc = parseBedrockLevelDat(await fs.readFile(filePath));
    const byName = new Map(afterDoc.entries.map(e => [e.name, e.tag]));
    assert.deepEqual(byName.get('mobgriefing'), { type: 1, value: 0 });
    assert.deepEqual(byName.get('doimmediaterespawn'), { type: 1, value: 1 });
    assert.deepEqual(byName.get('spawnradius'), { type: 3, value: 0 });

    // 当用户在配置中省略恢复为默认值的规则时，fillDefaults=true 会将 level.dat 还原为基岩版默认值
    const reverted = await applyGameRulesToLevelDatFile(filePath, {}, { fillDefaults: true });
    assert.equal(reverted, true);
    const revertedDoc = parseBedrockLevelDat(await fs.readFile(filePath));
    const revertedByName = new Map(revertedDoc.entries.map(e => [e.name, e.tag]));
    assert.deepEqual(revertedByName.get('mobgriefing'), { type: 1, value: 1 });
    assert.deepEqual(revertedByName.get('doimmediaterespawn'), { type: 1, value: 0 });
    assert.deepEqual(revertedByName.get('spawnradius'), { type: 3, value: 10 });
    assert.deepEqual(revertedByName.get('showcoordinates'), { type: 1, value: 1 });

    // 新建/重置世界开启奖励箱时，同时将 bonusChestSpawned 置为 0 以确保进入世界时生成奖励箱
    const bonusApplied = await applyGameRulesToLevelDatFile(
        filePath,
        { bonus_chest: true, start_with_map: true },
        { fillDefaults: true, isFreshWorld: true }
    );
    assert.equal(bonusApplied, true);
    const bonusDoc = parseBedrockLevelDat(await fs.readFile(filePath));
    const bonusByName = new Map(bonusDoc.entries.map(e => [e.name, e.tag]));
    assert.deepEqual(bonusByName.get('bonusChestEnabled'), { type: 1, value: 1 });
    assert.deepEqual(bonusByName.get('bonusChestSpawned'), { type: 1, value: 0 });
    assert.deepEqual(bonusByName.get('startWithMapEnabled'), { type: 1, value: 1 });
});
