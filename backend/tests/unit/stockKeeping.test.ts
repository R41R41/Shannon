import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { repairTierToolMaterials } from '../../src/services/minebot/utils/registryRepairs.js';
import { chooseTool } from '../../src/services/minebot/utils/toolChoice.js';
import { pickaxeCount, spareDueOf, spareKit, stockFacts, woodCount, STONE_PICKAXE_USES } from '../../src/services/minebot/utils/stockFacts.js';
import { isLowValue, planRoom, SCAFFOLD_KEEP } from '../../src/services/minebot/utils/primitives/packRoom.js';
import { ingotCounts, planFurnaceTake, smeltsTo, FURNACE_WAIT_S } from '../../src/services/minebot/utils/primitives/makeFurnace.js';
import { heldCount, wornCount } from '../../src/services/minebot/utils/primitives/wornArmour.js';
import { judgeStation, tableWantedBack, LEAVE_M, MAX_SKIPS, TABLE_LEAVE_M, TABLE_LOGS_NEAR, TABLE_WOOD_ENOUGH, type StationFacts } from '../../src/services/minebot/utils/primitives/stations.js';
import { noteStation, peopleNear, peopleUsing, stationsOf, PEOPLE_MS } from '../../src/services/minebot/utils/primitives/stationLedger.js';

// The 11/29 shoot (the stock owner, 11/30): 14 crafting tables made and none taken back, three trips into the Nether with 0 to 4 logs and no table, the iron pickaxe
// broken at 18:00 with two planks, 161 blocks dug by hand, a full pack that could not take a blaze rod, "not increased" over armour the body had put on itself.

const require = createRequire(import.meta.url);
const registry = require('prismarine-registry')('1.21.11');
repairTierToolMaterials(registry);
const Block = require('prismarine-block')(registry);
const block = (name: string) => Block.fromStateId(registry.blocksByName[name].defaultState, 0);
const item = (name: string, used = 0) => ({ type: registry.itemsByName[name].id, name, maxDurability: registry.itemsByName[name].maxDurability, durabilityUsed: used });
const stack = (name: string, count: number) => ({ name, count });
const cell = (x: number, y: number, z: number) => ({ x, y, z });

describe('wood is counted in logs, the Nether stems too (the head leaves them out: the body does not)', () => {
  it('log or stem 1, four planks 1, eight sticks 1', () => {
    const wood = woodCount([stack('oak_log', 2), stack('crimson_stem', 1), stack('warped_stem', 1), stack('birch_planks', 8), stack('stick', 4)]);
    expect(wood).toMatchObject({ logs: 4, planks: 8, sticks: 4, equivalent: 6.5 });
    // A mushroom stem makes no planks.
    expect(woodCount([stack('mushroom_stem', 5), stack('stripped_oak_log', 1)])).toMatchObject({ logs: 1, equivalent: 1 });
  });
});

describe('the pickaxes and the spare (the 18:00 iron pickaxe: no table, two planks, eight minutes by hand)', () => {
  it('counts by kind with the uses left, and reads 131 uses as one stone pickaxe', () => {
    const count = pickaxeCount([{ ...item('iron_pickaxe', 233), count: 1 }, { ...item('stone_pickaxe', 0), count: 2 }]);
    expect(count.groups.map(group => [group.kind, group.count, group.usesLeft])).toEqual([['stone', 2, 262], ['iron', 1, 17]]);
    expect(count.usesLeftTotal).toBe(279);
    expect(spareDueOf(count)).toBe(false);
    expect(spareDueOf(pickaxeCount([{ ...item('iron_pickaxe', 233), count: 1 }]))).toBe(true);
    expect(spareDueOf(pickaxeCount([{ ...item('stone_pickaxe', 0), count: 1 }]))).toBe(true);
  });

  it('a spare is made from three blocks and sticks (or planks, or a log); what is short is said', () => {
    expect(spareKit([stack('cobblestone', 6), stack('stick', 4)], 2).canMake).toBe(2);
    expect(spareKit([stack('cobblestone', 6), stack('oak_planks', 2)], 2).canMake).toBe(2);
    expect(spareKit([stack('cobblestone', 6), stack('oak_log', 1)], 2).canMake).toBe(2);
    expect(spareKit([stack('cobblestone', 4), stack('stick', 4)], 2).canMake).toBe(1);
    expect(spareKit([stack('cobbled_deepslate', 3), stack('stick', 2)], 1).canMake).toBe(1);
    expect(spareKit([stack('cobblestone', 2), stack('stick', 4)], 1)).toMatchObject({ canMake: 0, short: ['丸石 1 個'] });
    expect(spareKit([stack('cobblestone', 3)], 1).short[0]).toContain('棒');
  });

  it('the words: a spare now, the total under 131 says "now", a missing table is named', () => {
    const pickaxes = [{ ...item('iron_pickaxe', 233), count: 1 }, { ...item('stone_pickaxe', 0), count: 2 }];
    const kit = [stack('cobblestone', 20), stack('stick', 4), stack('oak_log', 2), stack('crafting_table', 1)];
    const fine = stockFacts([...pickaxes, ...kit]);
    expect(fine.spareNow).toBe('yes');
    expect(fine.words).toContain('ツルハシ：石 2 本（あと 262 回）、鉄 1 本（あと 17 回）');
    expect(fine.words).toContain('予備は今作れる（作業台を 1 つ持っている');
    expect(fine.words.length).toBeLessThanOrEqual(240);
    expect(fine.tables).toBe(1);
    const low = stockFacts([{ ...item('iron_pickaxe', 233), count: 1 }, ...kit]);
    expect(low.usesLeftTotal).toBe(17);
    expect(low.words).toContain(`残りの合計が ${STONE_PICKAXE_USES} 回を切ったので、今、石のツルハシの予備を作る`);
    const none = stockFacts([{ ...item('iron_pickaxe', 233), count: 1 }, stack('oak_planks', 2)]);
    expect(none.spareNow).toBe('no');
    expect(none.words).toContain('予備の石のツルハシはまだ作れない（足りない物：作業台・丸石 3 個');
    expect(stockFacts([...kit], { tableAtHand: true }).words).not.toContain('作業台を持っていない');
  });
});

describe('a table left behind: taken when the body leaves for good and has no wood for another', () => {
  const base = (over: Partial<StationFacts> = {}): StationFacts => ({
    station: { block: 'crafting_table', x: 10, y: 64, z: 8, dim: 'overworld', life: null, told: false },
    targets: [cell(10 + TABLE_LEAVE_M + 6, 64, 8)], named: [], fromBody: 3, sameDimension: true, busyFurnace: false, hostileNear: false, lowHealth: false,
    inLiquidOrAir: false, hasPickaxe: true, packFull: false, woodEquivalent: 12, logsNear: 30, ...over,
  });

  it('wanted back in the Nether or the End, at a gate, under six logs of wood, or with under eight logs near; not on a surface with wood on hand and trees near', () => {
    expect(tableWantedBack(base())).toBe(false);
    expect(tableWantedBack(base({ nether: true }))).toBe(true);
    expect(tableWantedBack(base({ gate: true }))).toBe(true);
    expect(tableWantedBack(base({ woodEquivalent: TABLE_WOOD_ENOUGH - 0.5 }))).toBe(true);
    expect(tableWantedBack(base({ woodEquivalent: TABLE_WOOD_ENOUGH }))).toBe(false);
    expect(tableWantedBack(base({ logsNear: TABLE_LOGS_NEAR - 1 }))).toBe(true);
    expect(tableWantedBack(base({ logsNear: TABLE_LOGS_NEAR }))).toBe(false);
  });

  it('judged in order: named, near (10 m when wanted back, else 24 m), a later use, plenty (forgotten), far from the body (kept), people, enemy, health or air, a full pack', () => {
    expect(judgeStation(base({ nether: true, targets: [cell(10, 64, 8)] }))).toMatchObject({ why: 'named' });
    expect(judgeStation(base({ nether: true, targets: [cell(10 + LEAVE_M, 64, 8)] }))).toMatchObject({ why: 'near', forget: false });
    expect(judgeStation(base({ targets: [cell(10 + TABLE_LEAVE_M, 64, 8)] }))).toMatchObject({ why: 'near', forget: false });
    expect(judgeStation(base({ nether: true, laterUsesTable: true }))).toMatchObject({ why: 'later_use', forget: false });
    expect(judgeStation(base())).toMatchObject({ why: 'recraft', forget: true });
    expect(judgeStation(base({ nether: true, fromBody: 9 }))).toEqual({ do: 'keep', why: 'far', forget: false });
    expect(judgeStation(base({ nether: true, peopleUsing: true }))).toMatchObject({ why: 'people', forget: false, defer: true });
    // A passing danger never makes the body forget the table (defer counts toward forgetting).
    for (const [over, why] of [[{ hostileNear: true }, 'hostile'], [{ lowHealth: true }, 'unsafe'], [{ inLiquidOrAir: true }, 'unsafe']] as const) {
      const verdict = judgeStation(base({ nether: true, ...over }));
      expect(verdict).toMatchObject({ do: 'keep', why, forget: false });
      expect(verdict).not.toHaveProperty('defer');
    }
    expect(judgeStation(base({ nether: true }))).toEqual({ do: 'take' });
    expect(judgeStation(base({ nether: true, packFull: true }))).toEqual({ do: 'take', room: true });
    expect(MAX_SKIPS).toBe(2);
  });

  it('is not lost by a walk in two legs: the first leg past 10 m takes it, and one that is already out of reach is not forgotten (the review of 11/30)', () => {
    expect(judgeStation(base({ nether: true, fromBody: 2, targets: [cell(10 + 15, 64, 8)] }))).toEqual({ do: 'take' });
    expect(judgeStation(base({ nether: true, fromBody: 15, targets: [cell(10 + 40, 64, 8)] }))).toEqual({ do: 'keep', why: 'far', forget: false });
  });

  it('through a gate beside the table it is taken, whatever a later hand makes', () => {
    expect(judgeStation(base({ gate: true, targets: [cell(10 + 4, 64, 8)] }))).toEqual({ do: 'take' });
    expect(judgeStation(base({ gate: true, laterUsesTable: true, targets: [cell(10 + 4, 64, 8)] }))).toEqual({ do: 'take' });
  });

  it('put down only for a spare pickaxe, it is taken again near or far and with wood on hand; a later hand that makes still keeps it, an enemy too', () => {
    expect(judgeStation(base({ justPlaced: true, targets: [cell(10 + 9, 64, 8)] }))).toEqual({ do: 'take' });
    expect(judgeStation(base({ justPlaced: true }))).toEqual({ do: 'take' });
    expect(judgeStation(base({ justPlaced: true, laterUsesTable: true }))).toMatchObject({ why: 'later_use', forget: false });
    expect(judgeStation(base({ justPlaced: true, hostileNear: true }))).toMatchObject({ why: 'hostile', forget: false });
  });

  it('a furnace beside an enemy is kept for later, not counted toward forgetting (as before 11/30)', () => {
    const furnace = base({ station: { block: 'furnace', x: 10, y: 64, z: 8, dim: 'overworld', life: null, told: false }, targets: [cell(40, 64, 8)], hostileNear: true });
    expect(judgeStation(furnace)).toMatchObject({ why: 'hostile', forget: false });
    expect(judgeStation(furnace)).not.toHaveProperty('defer');
  });

  it('a furnace someone is using is left, with the batch and the pickaxe rules as before', () => {
    const furnace = base({ station: { block: 'furnace', x: 10, y: 64, z: 8, dim: 'overworld', life: null, told: false }, targets: [cell(40, 64, 8)] });
    expect(judgeStation(furnace)).toEqual({ do: 'take' });
    expect(judgeStation({ ...furnace, peopleUsing: true })).toMatchObject({ why: 'people', defer: true });
    expect(judgeStation({ ...furnace, hasPickaxe: false })).toMatchObject({ why: 'no_pickaxe' });
    expect(judgeStation({ ...furnace, packFull: true })).toMatchObject({ why: 'pack_full' });
  });
});

describe('people at a station: now, or within the last 60 s', () => {
  it('another player within 6 m counts, the body and far players do not; a sighting stays for a minute', () => {
    const me = { position: { x: 0, y: 64, z: 0 } };
    const bot: any = { username: 'me', entity: me, players: { me: { username: 'me', entity: me }, rai: { username: 'rai', entity: { position: { x: 12, y: 64, z: 8 } } } } };
    noteStation(bot, 'crafting_table', cell(10, 64, 8));
    const station = stationsOf(bot)[0];
    expect(peopleNear(bot, station)).toBe(true);
    bot.players.rai.entity.position = { x: 30, y: 64, z: 8 };
    expect(peopleNear(bot, station)).toBe(false);
    expect(peopleUsing(bot, station)).toBe(false);
    station.peopleAt = 1_000_000;
    expect(peopleUsing(bot, station, 1_000_000 + PEOPLE_MS - 1)).toBe(true);
    expect(peopleUsing(bot, station, 1_000_000 + PEOPLE_MS + 1)).toBe(false);
  });
});

describe('packRoom: one slot of the lowest value, never a rod, a pearl, a bed or food', () => {
  it('throws the smallest heap of scraps first, then rock, then netherrack, and the scaffold only above 100', () => {
    const pack = [stack('blaze_rod', 3), stack('ender_pearl', 5), stack('yellow_bed', 1), stack('netherrack', 64), stack('granite', 20), stack('rotten_flesh', 8), stack('cobblestone', 136), stack('cooked_beef', 10)];
    expect(planRoom(pack, { slots: 1, scaffoldKeep: SCAFFOLD_KEEP })).toEqual([{ item: 'rotten_flesh', count: 8 }]);
    expect(planRoom(pack, { slots: 2, scaffoldKeep: SCAFFOLD_KEEP })).toEqual([{ item: 'rotten_flesh', count: 8 }, { item: 'granite', count: 20 }]);
    expect(planRoom(pack.filter(one => one.name !== 'rotten_flesh' && one.name !== 'granite'), { slots: 1, scaffoldKeep: SCAFFOLD_KEEP })).toEqual([{ item: 'netherrack', count: 64 }]);
  });

  it('keeps the scaffold a Nether trip uses (about 90 blocks) and throws only what is above; frees nothing when nothing is throwable', () => {
    const held = [stack('blaze_rod', 3), stack('yellow_bed', 8)];
    expect(planRoom([...held, stack('cobblestone', 100)], { slots: 1, scaffoldKeep: SCAFFOLD_KEEP })).toEqual([]);
    expect(planRoom([...held, stack('cobblestone', 136)], { slots: 1, scaffoldKeep: SCAFFOLD_KEEP })).toEqual([{ item: 'cobblestone', count: 8 }]);
    expect(planRoom([stack('blaze_rod', 3), stack('wither_skeleton_skull', 1), stack('iron_boots', 1)], { slots: 1, scaffoldKeep: SCAFFOLD_KEEP })).toEqual([]);
    // Gravel (the flint for arrows) goes only when nothing else on the list can.
    expect(planRoom([stack('gravel', 20), stack('cobblestone', 136)], { slots: 1, scaffoldKeep: SCAFFOLD_KEEP })).toEqual([{ item: 'cobblestone', count: 8 }]);
    expect(planRoom([stack('gravel', 20), stack('cobblestone', 100)], { slots: 1, scaffoldKeep: SCAFFOLD_KEEP })).toEqual([{ item: 'gravel', count: 20 }]);
  });

  it('never throws the thing being made room for; a drop of scrap is not worth the room', () => {
    expect(planRoom([stack('netherrack', 64), stack('granite', 5)], { slots: 1, scaffoldKeep: SCAFFOLD_KEEP }, 'granite')).toEqual([{ item: 'netherrack', count: 64 }]);
    expect(isLowValue('netherrack')).toBe(true);
    expect(isLowValue('blaze_rod')).toBe(false);
    expect(isLowValue('ender_pearl')).toBe(false);
    expect(isLowValue('yellow_bed')).toBe(false);
  });
});

describe('make and the furnaces: the short count done or due within 30 s is taken and waited for', () => {
  const now = 1_000_000;
  const batch = (x: number, item: string, count: number, inS: number) => ({ pos: cell(x, 64, 0), item, count, readyAt: now + inS * 1000 });

  it('smelting reads: raw iron makes iron ingots', () => { expect(smeltsTo('raw_iron')).toBe('iron_ingot'); expect(smeltsTo('dirt')).toBeNull(); });

  it('a due batch (the shoot: 16 of 20 makes were sent early) is waited for; the seconds are said by the plan', () => {
    const plan = planFurnaceTake(new Map([['iron_ingot', 3]]), [batch(5, 'raw_iron', 5, 24)], now, cell(0, 64, 0));
    // 5 ingots due in 24 s, 3 short: the third is done 20 s before the last (10 s each), so 4 s; the other two are not wanted.
    expect(plan).toEqual([{ pos: cell(5, 64, 0), product: 'iron_ingot', count: 3, waitS: 4, whole: false }]);
    expect(planFurnaceTake(new Map([['iron_ingot', 3]]), [batch(5, 'raw_iron', 5, FURNACE_WAIT_S + 5)], now, cell(0, 64, 0))).toBeNull();
  });

  it('another furnace with a finished batch is taken too (5 of the 16), both when one is not enough', () => {
    const plan = planFurnaceTake(new Map([['iron_ingot', 8]]), [batch(5, 'raw_iron', 5, 10), batch(15, 'raw_iron', 4, 0)], now, cell(0, 64, 0));
    // 4 ingots done in the second furnace and 4 of the first batch done already (it is due in 10 s with 5 items, 10 s each): 8 short, none to wait for.
    expect(plan?.map(pick => [pick.pos.x, pick.count, pick.waitS])).toEqual([[5, 4, 0], [15, 4, 0]]);
    const more = planFurnaceTake(new Map([['iron_ingot', 9]]), [batch(5, 'raw_iron', 5, 10), batch(15, 'raw_iron', 4, 0)], now, cell(0, 64, 0));
    expect(more?.map(pick => [pick.pos.x, pick.count, pick.waitS, pick.whole])).toEqual([[15, 4, 0, true], [5, 5, 10, true]]);
  });

  it('what no furnace covers is not waited for: the make stops with its own count (no wait for nothing)', () => {
    expect(planFurnaceTake(new Map([['iron_ingot', 6]]), [batch(5, 'raw_iron', 5, 10)], now, cell(0, 64, 0))).toBeNull();
    expect(planFurnaceTake(new Map([['iron_ingot', 1], ['cobblestone', 3]]), [batch(5, 'raw_iron', 5, 10)], now, cell(0, 64, 0))).toBeNull();
    expect(planFurnaceTake(new Map([['iron_ingot', 1]]), [batch(60, 'raw_iron', 5, 10)], now, cell(0, 64, 0))).toBeNull();
    expect(planFurnaceTake(new Map([['iron_ingot', 1]]), [], now, cell(0, 64, 0))).toBeNull();
  });

  it('the four miscounts: the line says how many ingots are held, how many raw ones are in the pack, and what the furnaces hold', () => {
    const bot: any = { game: { dimension: 'minecraft:overworld' }, activeFurnaces: [], inventory: { items: () => [stack('iron_ingot', 2), stack('raw_iron', 4)] } };
    const words = ingotCounts(bot, new Map([['iron_ingot', 1]]));
    expect(words).toContain('iron_ingot は今 2 個で、あと 1 個足りない');
    expect(words).toContain('raw_iron を持っているのは 4 個');
    expect(words).toContain('かまどで焼いている分は 0 個');
    expect(ingotCounts(bot, new Map([['cobblestone', 3]]))).toBe('');
  });
});

describe('armour the body wore itself counts as made (16:18:31 and 16:21:06)', () => {
  it('the worn slots join the pack in the count, only for things worn', () => {
    const slots: any[] = [];
    slots[5] = { name: 'iron_helmet', count: 1 }; slots[8] = { name: 'iron_boots', count: 1 }; slots[45] = { name: 'shield', count: 1 };
    const bot: any = { inventory: { slots, items: () => [stack('iron_ingot', 3), stack('iron_helmet', 1)] } };
    expect(wornCount(bot, 'iron_helmet')).toBe(1);
    expect(heldCount(bot, 'iron_helmet')).toBe(2);
    expect(heldCount(bot, 'iron_boots')).toBe(1);
    expect(heldCount(bot, 'shield')).toBe(1);
    expect(wornCount(bot, 'iron_ingot')).toBe(0);
    expect(heldCount(bot, 'iron_ingot')).toBe(3);
  });
});

describe('axes: with two, the weaker cuts the wood and the stronger stays for the fight (one axe is used as before)', () => {
  const pick = (blockName: string, names: string[], options = {}) => chooseTool(block(blockName), names.map(name => item(name)), options)?.name ?? 'hand';

  it('two or more axes: the weakest one cuts logs', () => {
    expect(pick('oak_log', ['iron_axe', 'stone_axe'])).toBe('stone_axe');
    expect(pick('oak_log', ['stone_axe', 'iron_axe'])).toBe('stone_axe');
    expect(pick('crimson_stem', ['diamond_axe', 'iron_axe', 'wooden_axe'])).toBe('wooden_axe');
    expect(pick('oak_planks', ['iron_axe', 'diamond_axe'])).toBe('iron_axe');
  });

  it('one axe is used; a pickaxe is left as chosen; the fastest tool in water is not weakened', () => {
    expect(pick('oak_log', ['iron_axe'])).toBe(chooseTool(block('oak_log'), [item('iron_axe')], {})?.name);
    expect(pick('stone', ['iron_axe', 'stone_axe', 'stone_pickaxe'], { requireHarvest: true })).toBe('stone_pickaxe');
    expect(pick('oak_log', ['iron_axe', 'stone_axe'], { fastest: true })).toBe(chooseTool(block('oak_log'), [item('iron_axe'), item('stone_axe')], { fastest: true })?.name);
  });

  it('of the same tier the one with fewer uses left goes first', () => {
    const items = [item('stone_axe', 0), item('stone_axe', 90)];
    expect(chooseTool(block('oak_log'), items, {})?.durabilityUsed).toBe(90);
  });
});
