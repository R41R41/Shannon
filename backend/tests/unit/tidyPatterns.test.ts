import { afterEach, describe, expect, it, vi } from 'vitest';

// make and smelt are stood in for in the tests below (a made item that fails, or throws); the real ones are used when no hook is set.
const hooks = vi.hoisted(() => ({ make: undefined as undefined | ((ctx: unknown, input: any) => unknown), smelt: undefined as undefined | ((ctx: unknown, input: any) => unknown) }));
vi.mock('../../src/services/minebot/utils/primitives/make.js', async original => {
  const actual: any = await original();
  return { ...actual, make: (ctx: unknown, input: any) => (hooks.make ? hooks.make(ctx, input) : actual.make(ctx, input)) };
});
vi.mock('../../src/services/minebot/utils/primitives/smelt.js', async original => {
  const actual: any = await original();
  return { ...actual, smelt: (ctx: unknown, input: any) => (hooks.smelt ? hooks.smelt(ctx, input) : actual.smelt(ctx, input)) };
});
import { Vec3 } from 'vec3';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { tidy } from '../../src/services/minebot/utils/primitives/tidy.js';
import { drop } from '../../src/services/minebot/utils/primitives/body.js';
import { freeSlots } from '../../src/services/minebot/utils/primitives/common.js';
import { isSelfDropped } from '../../src/services/minebot/utils/selfDropped.js';
import { planTidy, slotsFor, type TidyStack } from '../../src/services/minebot/utils/tidyPlan.js';

// Pattern checks for tidy (flow-1111 A): what the planner throws for each kind of pack, and what the click-level hand does with the window
// clicks it sends. The planner part is pure. The click part runs on the practice ground with a clickWindow that follows prismarine-windows'
// dropClick (mode 4: button 0 = one item, button 1 = the whole stack) on the player window's own slot numbers.
// planTidy caps `room` at 20 (and tidy clamps it to 1..20): the planner tests use free 0 and room 20 so that the rules, not "already there", decide.

// --- planner (pure) ---------------------------------------------------------------------------------------------------------------------
const pack = (...entries: Array<[string, number, Partial<TidyStack>?]>): TidyStack[] => entries.map(([name, count, more]) => ({ name, count, ...(more ?? {}) }));
const slotsOf = (items: TidyStack[]) => items.reduce((sum, item) => sum + slotsFor(item.count, item.stackSize ?? (item.maxDurability ? 1 : 64)), 0);
const facts = (items: TidyStack[], more: Record<string, unknown> = {}) => ({ free: Math.max(0, 36 - slotsOf(items)), table: false, furnace: false, ...more });
const roomFree = { free: 0 };
const thrown = (plan: ReturnType<typeof planTidy>) => Object.fromEntries(plan.throw.map(entry => [entry.item, entry.count]));

/** Thirty kinds nobody throws, one stack each: with rock on top this is a full pack of 36 slots. */
const KEPT = ['iron_ingot', 'gold_ingot', 'coal', 'bread', 'arrow', 'string', 'feather', 'leather', 'paper', 'book', 'redstone', 'glowstone_dust', 'quartz',
  'diamond', 'lapis_lazuli', 'iron_nugget', 'slime_ball', 'sugar', 'clay_ball', 'brick', 'melon_slice', 'carrot', 'potato', 'bone', 'gunpowder', 'blaze_powder',
  'obsidian', 'oak_log', 'birch_log', 'spruce_log'];
const keptPack = (): TidyStack[] => KEPT.map(name => ({ name, count: 64 }));

describe('tidy patterns: planner', () => {
  it('a full pack of rock: the rock kinds go, the scaffold keeps 64 when room is short, and nothing kept is named', () => {
    const items = [...keptPack(), ...pack(['cobblestone', 199], ['diorite', 64], ['andesite', 64])];
    expect(slotsOf(items)).toBe(36);
    const plan = planTidy(items, { room: 6 }, facts(items, roomFree));
    expect(thrown(plan)).toEqual({ diorite: 64, andesite: 64, cobblestone: 135 });   // the pool is cut to 128, then to 64 (room short)
    expect(plan.after).toBe(5);   // 31 slots remain: 30 kept and one of cobblestone; room 6 is not reachable without touching kept things
    for (const name of KEPT) expect(thrown(plan)[name]).toBeUndefined();
  });

  it.each([2, 3, 4])('%i beds are never thrown (the planner has no bed rule; inventoryTidy does not list beds)', count => {
    const items = [...keptPack(), ...pack(['cobblestone', 199], ['diorite', 64], ['andesite', 64], ['white_bed', count, { stackSize: 1 }])];
    const plan = planTidy(items, { room: 20 }, facts(items, roomFree));
    expect(plan.throw.some(entry => entry.item.endsWith('_bed'))).toBe(false);
    expect(thrown(plan).diorite).toBe(64);   // the rock still goes beside them
  });

  it('the things the trip needs are never thrown, whatever the room asked for', () => {
    const items = pack(['iron_pickaxe', 1, { maxDurability: 250 }], ['diamond_pickaxe', 1, { maxDurability: 1561 }], ['iron_sword', 1, { maxDurability: 250 }],
      ['diamond_sword', 1, { maxDurability: 1561 }], ['stone_axe', 1, { maxDurability: 131 }], ['shield', 1, { maxDurability: 336 }],
      ['iron_helmet', 1, { maxDurability: 165 }], ['diamond_chestplate', 1, { maxDurability: 528 }], ['leather_boots', 1, { maxDurability: 65 }],
      ['cooked_beef', 16], ['golden_apple', 4], ['bread', 10], ['apple', 5], ['obsidian', 10], ['blaze_rod', 6], ['ender_pearl', 16, { stackSize: 16 }],
      ['ender_eye', 6], ['bucket', 1, { stackSize: 16 }], ['flint', 10], ['stick', 10], ['coal', 20], ['iron_ingot', 20], ['flint_and_steel', 1, { maxDurability: 64 }],
      ['wheat', 12], ['oak_planks', 40], ['oak_log', 4], ['diamond', 3]);
    const plan = planTidy(items, { room: 20 }, facts(items, roomFree));
    expect(plan.throw).toEqual([]);
  });

  it('a stone sword beside an iron sword is thrown (worthless beside a better one); a lone stone sword is kept', () => {
    const beside = pack(['stone_sword', 1, { maxDurability: 131 }], ['iron_sword', 1, { maxDurability: 250 }], ['dirt', 64]);
    expect(thrown(planTidy(beside, { room: 20 }, facts(beside, roomFree)))).toEqual({ stone_sword: 1 });   // 64 dirt keeps 16: no slot is gained, so no dirt
    const lone = pack(['stone_sword', 1, { maxDurability: 131 }]);
    expect(planTidy(lone, { room: 20 }, facts(lone, roomFree)).throw).toEqual([]);
  });

  it('a single iron pickaxe is never thrown; three stone pickaxes beside one iron keep one stone (allowance 1 beside a better one)', () => {
    const lone = pack(['iron_pickaxe', 1, { maxDurability: 250 }], ['dirt', 100]);
    expect(thrown(planTidy(lone, { room: 20 }, facts(lone, roomFree)))).toEqual({ dirt: 84 });   // dirt keeps 16 (one slot freed); the pickaxe is not touched
    const stones = pack(['stone_pickaxe', 3, { maxDurability: 131 }], ['iron_pickaxe', 1, { maxDurability: 250 }]);
    expect(thrown(planTidy(stones, { room: 20 }, facts(stones, roomFree)))).toEqual({ stone_pickaxe: 2 });
  });

  it('two wooden pickaxes with no better one are kept (the allowance is two)', () => {
    const items = pack(['wooden_pickaxe', 2, { maxDurability: 59 }]);
    expect(planTidy(items, { room: 20 }, facts(items, roomFree)).throw).toEqual([]);
  });

  it('half stacks: 1 + 63 of dirt is one slot and throwing 48 of it gains nothing; 1 + 63 + 64 (two slots) gives one slot back', () => {
    const one = pack(['dirt', 1], ['dirt', 63]);
    expect(planTidy(one, { room: 20 }, facts(one, roomFree)).throw).toEqual([]);
    const two = pack(['dirt', 1], ['dirt', 63], ['dirt', 64]);
    expect(thrown(planTidy(two, { room: 20 }, facts(two, roomFree)))).toEqual({ dirt: 112 });   // 128 = 2 slots; 16 stay in one
  });

  it('a stack of 1 diorite (one slot) is thrown', () => {
    const items = pack(['diorite', 1]);
    expect(thrown(planTidy(items, { room: 20 }, facts(items, roomFree)))).toEqual({ diorite: 1 });
  });

  it('a split pile of cobblestone (4 stacks) is one pool: cut to 128, then to 64 while room is short; keep= stops the throw at its count', () => {
    const items = pack(['cobblestone', 50], ['cobblestone', 50], ['cobblestone', 50], ['cobblestone', 50]);
    const plan = planTidy(items, { room: 20 }, facts(items, roomFree));
    expect(thrown(plan).cobblestone).toBe(136);   // 200 -> 128 (72) -> 64 (64): 64 stay
    const kept = planTidy(items, { room: 20, keep: [{ item: 'cobblestone', count: 150 }] }, facts(items, roomFree));
    expect(thrown(kept).cobblestone).toBe(50);   // keep 150 stops the throw at 200 - 150
  });

  it('hay: with no table nothing is made and the reason is said; with one, 30 hay makes 21 blocks (63 bread), and keep= holds it', () => {
    const hay = pack(['hay_block', 4], ['dirt', 3]);
    const noTable = planTidy(hay, { room: 1 }, facts(hay, { table: false }));
    expect(noTable.make).toEqual([]);
    expect(noTable.why.join('')).toContain('作業台が無く');
    const many = pack(['hay_block', 30]);
    expect(planTidy(many, { room: 1 }, facts(many, { table: true })).make).toEqual([{ item: 'bread', count: 63, from: 'hay_block×21' }]);
    expect(planTidy(hay, { room: 1, keep: [{ item: 'hay_block', count: 4 }] }, facts(hay, { table: true })).make).toEqual([]);
  });

  it('raw iron with a furnace but no fuel: nothing smelted, the reason says so, and the iron is not thrown (8 is more than the last-resort 3)', () => {
    const items = pack(['raw_iron', 8]);
    const none = planTidy(items, { room: 20 }, facts(items, { furnace: true, free: 0 }));
    expect(none.smelt).toEqual([]);
    expect(none.why.join('')).toContain('燃料');
    expect(thrown(none).raw_iron).toBeUndefined();
    const logs = pack(['raw_iron', 8], ['oak_log', 4]);   // four logs are the tools' wood: not fuel
    const wood = planTidy(logs, { room: 20 }, facts(logs, { furnace: true, free: 0 }));
    expect(wood.smelt).toEqual([]);
    expect(wood.why.join('')).toContain('燃料');
  });

  it('raw iron with one coal smelts 8 (one coal per 8); 16 raw iron with one coal smelts 8 and says the rest is not', () => {
    const one = pack(['raw_iron', 8], ['coal', 1]);
    const p1 = planTidy(one, { room: 20 }, facts(one, { furnace: true, free: 0 }));
    expect(p1.smelt).toEqual([{ item: 'raw_iron', count: 8 }]);
    expect(p1.fuel).toEqual({ item: 'coal', count: 1 });
    const two = pack(['raw_iron', 16], ['coal', 1]);
    const p2 = planTidy(two, { room: 20 }, facts(two, { furnace: true, free: 0 }));
    expect(p2.smelt).toEqual([{ item: 'raw_iron', count: 8 }]);
    expect(p2.why.join('')).toContain('燃料が 8 個ぶん');
  });

  it('an empty pack and a room already there: nothing thrown, no crash', () => {
    expect(planTidy([], {}, { free: 36, table: false, furnace: false }).throw).toEqual([]);
    const items = pack(['stone_pickaxe', 1, { maxDurability: 131 }]);
    expect(planTidy(items, { room: 4 }, facts(items)).throw).toEqual([]);
  });
});

// --- click level (practice ground) ------------------------------------------------------------------------------------------------------
let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; hooks.make = undefined; hooks.smelt = undefined; });
const open = () => { ground?.stop(); ground = createGround({ pathfinder: true }); ground.start(); return ground; };

/** Where the emulated throws land: six blocks off, out of the practice ground's take range (1.4 blocks), as a thrown stack leaves along the look. */
const landing = (g: Ground) => { const feet = g.bot.entity.position.floored(); return new Vec3(feet.x + 6, feet.y, feet.z); };

interface Click { slot: number; mouseButton: number; mode: number }
/**
 * clickWindow as prismarine-windows' dropClick does it on the player window: mode 4, button 0 takes one item out of the slot and throws it, button 1
 * takes the whole stack out. `failing` slots refuse the click by throwing (a server that rejects, or a window that is not there).
 */
function clicksThrough(g: Ground, failing: Set<number> = new Set()): Click[] {
  const clicks: Click[] = [];
  g.bot.clickWindow = async (slot: number, mouseButton: number, mode: number) => {
    clicks.push({ slot, mouseButton, mode });
    if (failing.has(slot)) throw new Error('window click refused (test)');
    const held = g.bot.inventory.selectedItem;
    if (mode === 0 && held) {
      if (slot === -999) g.bot.inventory.selectedItem = null;
      else if (!g.slots[slot]) { g.slots[slot] = held; held.slot = slot; g.bot.inventory.selectedItem = null; }
      return;
    }
    const item = g.slots[slot];
    if (mode !== 4 || !item || held) return;
    const n = mouseButton === 0 ? 1 : item.count;
    g.drop(String(item.name), n, landing(g));
    item.count -= n;
    if (item.count <= 0) g.slots[slot] = null;
  };
  return clicks;
}
/** bot.toss as mineflayer's transfer does it for a part of a stack: the count is what leaves; recorded so the test can see the partial path. */
function tossThrough(g: Ground, calls: Array<{ name: string; count: number }>) {
  g.bot.toss = async (type: number, _meta: unknown, count: number) => {
    const name = String(g.mcData.items[type].name);
    calls.push({ name, count });
    g.take(name, count);
    g.drop(name, count, landing(g));
  };
}
const slotOf = (g: Ground, name: string) => g.slots.findIndex((item: any) => item && item.name === name);
function swap(g: Ground, a: number, b: number) {
  [g.slots[a], g.slots[b]] = [g.slots[b], g.slots[a]];
  if (g.slots[a]) g.slots[a].slot = a;
  if (g.slots[b]) g.slots[b].slot = b;
}
const fullRockPack = (g: Ground) => {
  for (const name of KEPT) g.give(name, 64);
  g.give('cobblestone', 199); g.give('diorite', 64); g.give('andesite', 64);
};

describe('tidy patterns: clicks', () => {
  it('a full pack of rock: every click is a drop click (mode 4) on pack slots 9..44, the kept kinds stay, the offhand is not touched', async () => {
    const g = open();
    fullRockPack(g);
    // An item in the offhand (slot 45) is not in the pack: it must not be clicked. Moving one kept stack there leaves one slot free.
    const moved = slotOf(g, 'birch_log');
    const offhand = g.slots[moved]; g.slots[moved] = null; g.slots[45] = offhand; offhand.slot = 45;
    const clicks = clicksThrough(g);
    const out = await tidy(stepContext(g.bot), { room: 4 });
    expect(out.ok, out.text).toBe(true);
    expect(clicks.length).toBeGreaterThan(0);
    for (const click of clicks) {
      expect(click.mode).toBe(4);
      expect([0, 1]).toContain(click.mouseButton);
      expect(click.slot).toBeGreaterThanOrEqual(9);
      expect(click.slot).toBeLessThanOrEqual(44);
    }
    expect(g.slots[45]?.name).toBe('birch_log');
    expect(g.countOf('bread')).toBe(64);
    expect(g.countOf('obsidian')).toBe(64);
    expect(g.countOf('diamond')).toBe(64);
    expect(freeSlots(g.bot)).toBeGreaterThanOrEqual(4);
  }, 60_000);

  it('a stack refused by the window is not retried, and the kinds after it still go', async () => {
    const g = open();
    g.give('diorite', 64); g.give('andesite', 64);
    g.bot.lookAt = async () => {};
    const refused = slotOf(g, 'diorite');
    const clicks = clicksThrough(g, new Set([refused]));
    const out = await drop(stepContext(g.bot), { items: [{ item: 'diorite', count: 64 }, { item: 'andesite', count: 64 }], toward: { x: 0, y: 0, z: 0 } });
    expect(out.ok, out.text).toBe(true);
    expect(clicks.filter(click => click.slot === refused)).toHaveLength(1);   // one try, no retry loop
    expect(g.countOf('andesite')).toBe(0);
    expect(g.countOf('diorite')).toBe(64);
  }, 30_000);

  it('a count that ends inside a stack: the whole stacks are taken by button 1, the rest by bot.toss (the exact count)', async () => {
    const g = open();
    g.give('diorite', 64); g.give('diorite', 64); g.give('diorite', 7);   // slots 9, 10, 11
    g.bot.lookAt = async () => {};
    const clicks = clicksThrough(g);
    const tosses: Array<{ name: string; count: number }> = [];
    tossThrough(g, tosses);
    const out = await drop(stepContext(g.bot), { items: [{ item: 'diorite', count: 100 }], toward: { x: 0, y: 0, z: 0 } });
    expect(out.ok, out.text).toBe(true);
    // 64 (slot 9) is taken whole; 64 (slot 10) is too big for the 36 left and is skipped; 7 (slot 11) is taken whole; 29 are left for toss.
    expect(clicks).toEqual([{ slot: 9, mouseButton: 1, mode: 4 }, { slot: 11, mouseButton: 1, mode: 4 }]);
    expect(tosses).toEqual([{ name: 'diorite', count: 29 }]);
    expect(g.countOf('diorite')).toBe(35);
  }, 30_000);

  it('the items thrown from the pit path are marked as the body\'s own (not picked up again)', async () => {
    const g = open();
    fullRockPack(g);
    clicksThrough(g);
    const out = await tidy(stepContext(g.bot), { room: 4 });
    expect(out.ok, out.text).toBe(true);
    const thrownEntities = g.dropped() as any[];
    expect(thrownEntities.length).toBeGreaterThan(0);
    expect(thrownEntities.every(entity => isSelfDropped(g.bot, entity))).toBe(true);
  }, 60_000);

  it('the hotbar is thrown from too: clicks on slots 36 and 44 empty them', async () => {
    const g = open();
    fullRockPack(g);
    // One diorite stack goes to the hotbar (slot 44) and one andesite stack to slot 36, swapping with kept stacks.
    swap(g, slotOf(g, 'diorite'), 44);
    swap(g, slotOf(g, 'andesite'), 36);
    const clicks = clicksThrough(g);
    const out = await tidy(stepContext(g.bot), { room: 4 });
    expect(out.ok, out.text).toBe(true);
    expect(clicks.some(click => click.slot === 44)).toBe(true);
    expect(clicks.some(click => click.slot === 36)).toBe(true);
    expect(g.slots[44]).toBeNull();
    expect(g.slots[36]).toBeNull();
  }, 60_000);

  it('every click refused: the hand stops with a reason, and the clicks do not run on', async () => {
    const g = open();
    fullRockPack(g);
    const all = new Set(Array.from({ length: 36 }, (_, index) => index + 9));
    const clicks = clicksThrough(g, all);
    const out = await tidy(stepContext(g.bot), { room: 4 });
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('no_room');
    expect(out.text).toContain('空き');
    expect(clicks.length).toBeLessThan(200);
  }, 60_000);
});

// --- a make that fails, and a held cursor (11/13, the coordinator's follow-up) --------------------------------------------------------
describe('tidy patterns: failed makes and a held cursor', () => {
  it('no furnace can be made (make says so): the smelt is skipped, the iron stays, and the throw goes on', async () => {
    const g = open();
    for (const name of KEPT) g.give(name, 64);   // 30 slots, coal among them as fuel
    g.give('raw_iron', 8); g.give('cobblestone', 8); g.give('oak_planks', 4); g.give('diorite', 64); g.give('andesite', 64);
    const made: string[] = [];
    hooks.make = async (_ctx, input) => { made.push(input.item); return { ok: false, reason: 'missing', text: 'missing: cobblestone×8' }; };
    clicksThrough(g);
    const out = await tidy(stepContext(g.bot), { room: 4 });
    expect(made).toEqual(['furnace']);
    expect(out.ok, out.text).toBe(true);
    expect(out.text).toContain('炉を作れず');
    expect(g.countOf('raw_iron')).toBe(8);
    expect(g.countOf('diorite')).toBe(0);
    expect(g.countOf('andesite')).toBe(0);
  }, 60_000);

  it('a furnace make that throws (not answers): tidy does not throw, and the throw goes on', async () => {
    const g = open();
    for (const name of KEPT) g.give(name, 64);
    g.give('raw_iron', 8); g.give('cobblestone', 8); g.give('oak_planks', 4); g.give('diorite', 64); g.give('andesite', 64);
    hooks.make = async () => { throw new Error('make broke (test)'); };
    clicksThrough(g);
    const out = await tidy(stepContext(g.bot), { room: 4 });
    expect(out.ok, out.text).toBe(true);
    expect(g.countOf('diorite')).toBe(0);
    expect(g.countOf('raw_iron')).toBe(8);
  }, 60_000);

  it('a bread craft that fails (no wheat to make it from): the hay stays, the throw goes on', async () => {
    const g = open();
    for (const name of KEPT) g.give(name, 64);
    g.give('hay_block', 4); g.give('oak_planks', 4); g.give('diorite', 64); g.give('andesite', 64);
    const made: Array<{ item: string; count: number }> = [];
    hooks.make = async (_ctx, input) => { made.push({ item: input.item, count: input.count }); return { ok: false, reason: 'missing', text: `missing: ${input.item}` }; };
    clicksThrough(g);
    const out = await tidy(stepContext(g.bot), { room: 4 });
    expect(made).toEqual([{ item: 'bread', count: 12 }]);
    expect(out.ok, out.text).toBe(true);
    expect(out.text).toContain('bread は作れず');
    expect(g.countOf('hay_block')).toBe(4);
    expect(g.countOf('diorite')).toBe(0);
  }, 60_000);

  it('a bread craft that throws: tidy does not throw, and the throw goes on', async () => {
    const g = open();
    for (const name of KEPT) g.give(name, 64);
    g.give('hay_block', 4); g.give('oak_planks', 4); g.give('diorite', 64); g.give('andesite', 64);
    hooks.make = async () => { throw new Error('craft broke (test)'); };
    clicksThrough(g);
    const out = await tidy(stepContext(g.bot), { room: 4 });
    expect(out.ok, out.text).toBe(true);
    expect(g.countOf('diorite')).toBe(0);
  }, 60_000);

  it('a toss that fails midway leaves a stack on the cursor: the Q throws after it are no-ops (reproduces the held-cursor risk)', async () => {
    const g = open();
    g.give('diorite', 64); g.give('diorite', 64); g.give('diorite', 7); g.give('andesite', 64);   // slots 9, 10, 11, 12
    g.bot.lookAt = async () => {};
    clicksThrough(g);
    // mineflayer's transfer for a part of a stack picks it up on the cursor; this one fails before the rest is put back.
    g.bot.toss = async (type: number, _meta: unknown, count: number) => {
      const name = String(g.mcData.items[type].name);
      g.take(name, count);
      g.bot.inventory.selectedItem = { name, count, type, stackSize: 64 };
      throw new Error('transfer failed (test)');
    };
    await drop(stepContext(g.bot), { items: [{ item: 'diorite', count: 100 }, { item: 'andesite', count: 64 }], toward: { x: 0, y: 0, z: 0 } });
    expect(g.countOf('andesite')).toBe(0);   // the andesite throw after the failed toss must still go
    expect(g.countOf('diorite')).toBe(64);   // the 29 on the cursor are put back into the pack, not lost
    expect(g.bot.inventory.selectedItem).toBeFalsy();
  }, 30_000);
});
