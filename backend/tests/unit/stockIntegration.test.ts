import { afterEach, describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { place } from '../../src/services/minebot/utils/primitives/place.js';
import { make } from '../../src/services/minebot/utils/primitives/make.js';
import { pickup } from '../../src/services/minebot/utils/primitives/pickup.js';
import { freeSlots } from '../../src/services/minebot/utils/primitives/common.js';
import { runAct, ACT_HANDS } from '../../src/services/minebot/instantSkills/act.js';

// The 11/29 shoot, on a practice ground: a full pack that cannot take a blaze rod, armour the body wore itself, a make sent before the furnace was done, a table
// and a pickaxe's spare before the body walks off.

let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; });
const open = () => { ground?.stop(); ground = createGround({ pathfinder: true }); ground.bot.activeFurnaces = []; ground.start(); return ground; };
const cell = (x: number, y: number, z: number) => ({ x, y, z });
const parse = (result: { result: string }) => JSON.parse(result.result);
function withToss(g: Ground) {
  g.bot.toss = async (type: number, _meta: unknown, count: number) => {
    const name = String(g.mcData.items[type].name);
    g.take(name, count);
    const feet = g.bot.entity.position.floored();
    let at = new Vec3(feet.x + 1, feet.y, feet.z);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) if (g.nameAt(feet.x + dx, feet.y - 2, feet.z + dz) === 'air') { at = new Vec3(feet.x + dx, feet.y - 2, feet.z + dz); break; }
    g.drop(name, count, at);
  };
}
/** One each of things the pack keeps (never a rod: the rod is the drop on the floor). */
const KEPT = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'bone', 'string', 'feather', 'gunpowder', 'leather', 'paper', 'book', 'slime_ball', 'sugar', 'diamond', 'lapis_lazuli', 'redstone', 'quartz', 'glowstone_dust', 'clay_ball', 'brick', 'coal_block', 'iron_nugget', 'melon_slice', 'carrot', 'potato', 'apple', 'bread', 'wheat', 'emerald', 'gold_ingot', 'copper_ingot', 'amethyst_shard', 'prismarine_shard', 'ink_sac', 'glass_bottle', 'nether_wart', 'ghast_tear', 'magma_cream', 'cocoa_beans', 'pumpkin', 'honeycomb'];
const fillPack = (g: Ground) => { for (const name of KEPT) { if (freeSlots(g.bot) === 0) break; g.give(name, 1); } };

describe('a full pack takes a blaze rod by throwing a slot of the lowest value (16:52 and 17:01)', () => {
  it('throws the diorite and picks the rod; a pack of things worth keeping is left as it is', async () => {
    const g = open();
    withToss(g);
    g.give('diorite', 40);
    fillPack(g);
    expect(freeSlots(g.bot)).toBe(0);
    g.drop('blaze_rod', 1, g.bot.entity.position.floored());
    const out = await pickup(stepContext(g.bot, undefined, 40), { item: 'blaze_rod', radius: 4, canDig: [] });
    expect(out.ok, out.text).toBe(true);
    expect(g.countOf('blaze_rod')).toBe(1);
    // The drop keeps a block or two to cover its hole: the rest of the slot went.
    expect(g.countOf('diorite')).toBeLessThanOrEqual(2);
    expect(freeSlots(g.bot)).toBeGreaterThanOrEqual(0);
    expect(out.text).toContain('持ち物が満杯だったので diorite×');
  }, 60_000);

  it('with nothing it may throw, the rod stays on the floor and the line says the pack is full', async () => {
    const g = open();
    withToss(g);
    fillPack(g);
    expect(freeSlots(g.bot)).toBe(0);
    g.drop('blaze_rod', 1, g.bot.entity.position.floored());
    const out = await pickup(stepContext(g.bot, undefined, 20), { item: 'blaze_rod', radius: 4, canDig: [] });
    expect(g.countOf('blaze_rod')).toBe(0);
    expect(out.text).toContain('持ち物が満杯');
    expect(g.countOf('bread')).toBe(1);
  }, 60_000);
});

describe('armour the body put on itself is a success for make (16:18:31)', () => {
  it('a helmet made and worn within the craft is counted, and the line says the body wore it', async () => {
    const g = open();
    g.set(10, 64, 8, 'crafting_table');
    g.give('iron_ingot', 5);
    const real = g.bot.craft;
    g.bot.craft = async (...args: any[]) => {
      await (real as any)(...args);
      const made = g.slots.find((entry: any) => entry?.name === 'iron_helmet');
      if (made) { g.slots[made.slot] = null; g.slots[5] = made; }
    };
    g.bot.entity.position = new Vec3(9.5, 64, 9.5);
    const out = await make(stepContext(g.bot), { item: 'iron_helmet' });
    expect(out.ok, out.text).toBe(true);
    expect(out.text).toContain('体が自動で着た');
    expect(g.countOf('iron_helmet')).toBe(0);
  }, 40_000);
});

describe('a make sent before the furnace is done waits for it (16 of the 20 failures)', () => {
  it('takes the batch that is due in 2 s from its furnace and makes the pickaxe, saying how long it waited', async () => {
    const g = open();
    g.set(10, 64, 8, 'crafting_table'); g.set(12, 64, 8, 'furnace');
    g.give('stick', 2);
    g.bot.entity.position = new Vec3(9.5, 64, 9.5);
    g.furnaceAt(new Vec3(12, 64, 8)).output = { name: 'iron_ingot', count: 3, type: g.mcData.itemsByName.iron_ingot.id };
    g.bot.activeFurnaces = [{ pos: new Vec3(12, 64, 8), item: 'raw_iron', count: 3, readyAt: Date.now() + 2000 }];
    const t0 = Date.now();
    const out = await make(stepContext(g.bot, undefined, 40), { item: 'iron_pickaxe' });
    expect(out.ok, out.text).toBe(true);
    expect(g.countOf('iron_pickaxe')).toBe(1);
    // 12/16: the line was cut short to stay inside 240 characters (e093b9ed; the stock words may now be 300); it says what it took and how long it waited.
    expect(out.text).toContain('iron_ingot×3 を取った');
    expect(out.text).toMatch(/（[\d.]+ 秒待った）/);
    expect(Date.now() - t0).toBeGreaterThan(1500);
  }, 60_000);

  it('a batch more than 30 s off is not waited for: the make stops with the count of ingots', async () => {
    const g = open();
    g.set(10, 64, 8, 'crafting_table'); g.set(12, 64, 8, 'furnace');
    g.give('stick', 2); g.give('iron_ingot', 2);
    g.bot.entity.position = new Vec3(9.5, 64, 9.5);
    g.bot.activeFurnaces = [{ pos: new Vec3(12, 64, 8), item: 'raw_iron', count: 3, readyAt: Date.now() + 60_000 }];
    const t0 = Date.now();
    const out = await make(stepContext(g.bot, undefined, 40), { item: 'iron_pickaxe' });
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('missing');
    expect(out.text).toContain('iron_ingot は今 2 個で、あと 1 個足りない');
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 60_000);
});

describe('before the body walks off a table: a spare stone pickaxe, then the table (the 18:00 iron pickaxe)', () => {
  it('makes the stone pickaxes the body lacks at the table, takes the table (no wood to make another), and says both', async () => {
    const g = open();
    g.give('crafting_table', 1); g.give('cobblestone', 10); g.give('oak_planks', 2); g.give('iron_pickaxe', 1);
    const put = await place(stepContext(g.bot), { block: 'crafting_table', at: [cell(10, 64, 8)] });
    expect(put.ok, put.text).toBe(true);
    g.bot.entity.position = new Vec3(9.5, 64, 9.5);
    const act = parse(await runAct(g.bot, ACT_HANDS.parse([{ do: 'go', to: { x: 40, y: 64, z: 8 } }])));
    const line: string = act.lines[0].line;
    expect(line).toContain('石のツルハシを 2 本まで作った');
    expect(g.countOf('stone_pickaxe')).toBe(2);
    expect(line).toContain('拾って持った');
    expect(g.nameAt(10, 64, 8)).toBe('air');
    expect(g.countOf('crafting_table')).toBe(1);
  }, 90_000);

  it('with only the carried table and no pickaxe, a go 11 m off makes the spares and has the table in the pack again', async () => {
    const g = open();
    g.give('crafting_table', 1); g.give('cobblestone', 10); g.give('oak_planks', 2);
    g.bot.entity.position = new Vec3(9.5, 64, 9.5);
    const act = parse(await runAct(g.bot, ACT_HANDS.parse([{ do: 'go', to: { x: 20, y: 64, z: 9 } }])));
    const line: string = act.lines[0].line;
    expect(line).toContain('石のツルハシを 2 本まで作った');
    expect(g.countOf('stone_pickaxe')).toBe(2);
    expect(line).toContain('拾って持った');
    expect(g.countOf('crafting_table')).toBe(1);
  }, 90_000);

  it('with the materials short for even one, nothing is made and the table is still taken', async () => {
    const g = open();
    g.give('crafting_table', 1); g.give('cobblestone', 2); g.give('oak_planks', 2);
    await place(stepContext(g.bot), { block: 'crafting_table', at: [cell(10, 64, 8)] });
    g.bot.entity.position = new Vec3(9.5, 64, 9.5);
    const act = parse(await runAct(g.bot, ACT_HANDS.parse([{ do: 'go', to: { x: 40, y: 64, z: 8 } }])));
    expect(act.lines[0].line).not.toContain('石のツルハシを');
    expect(g.countOf('stone_pickaxe')).toBe(0);
    expect(g.nameAt(10, 64, 8)).toBe('air');
  }, 90_000);
});
