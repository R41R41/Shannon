import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import { makeHandsSim, type Ground, type HandsSim } from '../helpers/handsSim.js';
import { repairTierToolMaterials } from '../../src/services/minebot/utils/registryRepairs.js';
import { dig } from '../../src/services/minebot/utils/primitives/dig.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';
import { createMotorPort } from '../../src/services/minebot/execution/ActionExecution.js';
import { digBlockVerified } from '../../src/services/minebot/utils/digBlockVerified.js';
import { digSecondsWith, emptyTheHand, holdForDig, isNamedTool, junkInHand, SWITCH_FLAP_FACTOR, SWITCH_FLAP_WINDOW_MS, switchSeconds, takeTool, targetFor, worthSwitching } from '../../src/services/minebot/utils/holdForDig.js';
import { equipToHandVerified } from '../../src/services/minebot/utils/equipVerified.js';

// 11/29 shoot: a seal laid dirt into the hand and the dig that followed took 7.5 s for granite (17 times, 108 s); a body dug eight logs with the mutton it had
// just eaten in its hand. What is in the hand is looked at right before a dig (utils/holdForDig), by the dig hand and by the verified dig under every other hand.
// The blocks here are the game's own (prismarine-block with the registry the body uses), so the times are the game's.

const require = createRequire(import.meta.url);
const registry = require('prismarine-registry')('1.21.11');
repairTierToolMaterials(registry);
const RealBlock = require('prismarine-block')(registry);
const real = (name: string) => RealBlock.fromStateId(registry.blocksByName[name].defaultState, 0);
const item = (name: string, slot = 36, used = 0, extra: object = {}) => ({ type: registry.itemsByName[name].id, name, count: 1, slot, maxDurability: registry.itemsByName[name].maxDurability, durabilityUsed: used, ...extra });
const bodyOf = (held: any, items: any[], extra: object = {}): any => ({ heldItem: held, inventory: { items: () => items, slots: new Array(46).fill(null) }, entity: { effects: {}, onGround: true, isInWater: false, position: new Vec3(0.5, 64, 0.5) }, registry, blockAt: () => null, ...extra });

describe('which tool, and whether the change pays (real blocks)', () => {
  it('q70: dirt in the hand over granite with an iron pickaxe in the bag: the pickaxe is taken (7.5 s against 0.4 s)', () => {
    const iron = item('iron_pickaxe');
    const bot = bodyOf(item('dirt', 37), [iron, item('dirt', 37)]);
    const granite = real('granite');
    expect(digSecondsWith(bot, granite, bot.heldItem)).toBeCloseTo(7.5, 1);
    expect(digSecondsWith(bot, granite, iron)).toBeCloseTo(0.4, 1);
    expect(targetFor(bot, granite)?.name).toBe('iron_pickaxe');
    expect(worthSwitching(bot, granite, iron)).toBe(true);
  });

  it('a stone pickaxe beside an iron one: the iron pickaxe is not taken for stone, a held iron one is put away for the stone one (the wear rule stays)', () => {
    const stone = item('stone_pickaxe', 36), iron = item('iron_pickaxe', 37);
    const stoneBlock = real('stone');
    expect(targetFor(bodyOf(null, [stone, iron]), stoneBlock)?.name).toBe('stone_pickaxe');
    expect(worthSwitching(bodyOf(item('wooden_pickaxe'), [stone, iron]), stoneBlock, stone)).toBe(true);
    // held iron, stone one named: 1.9 s of cost against 0.7 s: it pays
    expect(worthSwitching(bodyOf(iron, [stone, iron]), stoneBlock, stone)).toBe(true);
    // held stone pickaxe, the choice names stone: nothing
    expect(worthSwitching(bodyOf(stone, [stone, iron]), stoneBlock, stone)).toBe(false);
  });

  it('a change is made when it saves more than it takes: the stone pickaxe for the wooden one on stone (0.47 s), not on netherrack (0.07 s) from the pack', () => {
    const wooden = item('wooden_pickaxe', 36), stone = item('stone_pickaxe', 37);
    // wooden 1.15 s + 0.02, stone 0.6 s + 0.1: 0.47 saved, the change in the hotbar costs 0.12: it pays
    expect(worthSwitching(bodyOf(wooden, [wooden, stone]), real('stone'), stone)).toBe(true);
    // the same tool in the pack costs 0.45 and the saving is 0.47: only just; a swing for a tenth of a second is not made
    const packed = item('stone_pickaxe', 12);
    expect(worthSwitching(bodyOf(wooden, [wooden, packed]), real('stone'), packed)).toBe(true);
    expect(worthSwitching(bodyOf(wooden, [wooden, packed]), real('netherrack'), packed)).toBe(false);
  });

  it('a bare hand that is best (logs, no axe) changes nothing; food or a block in the hand is junk to be put away, a sword or a bucket is not', () => {
    const pick = item('stone_pickaxe');
    const mutton = item('mutton', 40);
    const bot = bodyOf(mutton, [pick, mutton]);
    const log = real('oak_log');
    expect(targetFor(bot, log)).toBeNull();
    expect(worthSwitching(bot, log, targetFor(bot, log))).toBe(false);
    expect(junkInHand(bot)).toBe(true);
    expect(junkInHand(bodyOf(item('dirt', 38), [item('dirt', 38)]))).toBe(true);
    expect(junkInHand(bodyOf(item('white_bed', 38), []))).toBe(true);
    for (const name of ['stone_sword', 'iron_pickaxe', 'water_bucket', 'bow', 'shield', 'ender_pearl']) expect(junkInHand(bodyOf(item(name, 38), []))).toBe(false);
    expect(junkInHand(bodyOf(null, []))).toBe(false);
  });

  it('an axe for the logs: held food over an oak log with a stone axe in the bag takes the axe (3 s to 0.75 s)', () => {
    const axe = item('stone_axe');
    const bot = bodyOf(item('mutton', 40), [axe]);
    const log = real('oak_log');
    expect(digSecondsWith(bot, log, bot.heldItem)).toBeCloseTo(3, 1);
    expect(digSecondsWith(bot, log, axe)).toBeCloseTo(0.75, 1);
    expect(worthSwitching(bot, log, targetFor(bot, log))).toBe(true);
  });

  it('a block that drops nothing without its tool takes the tool whatever the time', () => {
    const pick = item('stone_pickaxe');
    // a stone pickaxe over coal ore: even held-junk by hand it would be only 15 s... and nothing drops: taken
    expect(worthSwitching(bodyOf(item('dirt', 38), [pick]), real('iron_ore'), pick)).toBe(true);
  });

  it('a silk touch or fortune tool in the hand stays, and is never the choice', () => {
    const silk = item('diamond_pickaxe', 36, 0, { enchants: [{ name: 'silk_touch', lvl: 1 }] });
    const iron = item('iron_pickaxe', 37);
    expect(isNamedTool(silk)).toBe(true);
    expect(worthSwitching(bodyOf(silk, [silk, iron]), real('stone'), iron)).toBe(false);
    expect(targetFor(bodyOf(null, [silk]), real('diamond_ore'))).toBeNull();
    expect(targetFor(bodyOf(null, [silk, iron]), real('diamond_ore'))?.name).toBe('iron_pickaxe');
  });

  it('two tools taking turns: a change straight back to the tool left a moment ago must save more, and may after a while', async () => {
    vi.useFakeTimers();
    try {
      const iron = item('iron_axe', 36), stone = item('stone_axe', 37);
      const log = real('oak_log');
      const bot: any = bodyOf(iron, [iron, stone], { equip: async (tool: any) => { bot.heldItem = tool; } });
      // in water (every second is breath) the iron axe saves a quarter of a second over the stone one: more than the change (0.12 s) when the hand has not just changed
      expect(worthSwitching({ ...bot, heldItem: stone }, log, iron, { fast: true })).toBe(true);
      // the hand takes the stone axe (leaving the iron one), then is asked to go straight back for that quarter second: 0.12 s times two and a half is more
      expect((await takeTool(bot, stone, { needed: false })).did).toBe('switched');
      expect(bot.heldItem.name).toBe('stone_axe');
      expect(digSecondsWith(bot, log, stone) - digSecondsWith(bot, log, iron)).toBeLessThan(switchSeconds(iron) * SWITCH_FLAP_FACTOR);
      expect(worthSwitching(bot, log, iron, { fast: true })).toBe(false);
      vi.advanceTimersByTime(SWITCH_FLAP_WINDOW_MS + 100);
      expect(worthSwitching(bot, log, iron, { fast: true })).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('a tool that broke (the hand is empty): the next best is taken at once', () => {
    const stone = item('stone_pickaxe');
    const bot = bodyOf(null, [stone]);
    expect(worthSwitching(bot, real('stone'), targetFor(bot, real('stone')))).toBe(true);
  });

  it('in water every second counts: the quickest tool is the choice and the wear is not weighed', () => {
    const stone = item('stone_pickaxe', 36), iron = item('iron_pickaxe', 37);
    const bot = bodyOf(stone, [stone, iron], { entity: { effects: {}, onGround: false, isInWater: true, position: new Vec3(0.5, 64, 0.5) } });
    expect(targetFor(bot, real('stone'), true)?.name).toBe('iron_pickaxe');
    expect(worthSwitching(bot, real('stone'), iron, { fast: true })).toBe(true);
  });
});

describe('the verified equip gives up a change that only saves time', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const stubborn = () => {
    const tool = item('iron_axe', 12);
    const bot: any = Object.assign(new (require('node:events').EventEmitter)(), { heldItem: null, quickBarSlot: 0, inventory: { slots: new Array(46).fill(null), items: () => [tool] },
      equip: async () => undefined, moveSlotItem: async () => undefined, setQuickBarSlot: () => undefined, clickWindow: async () => undefined });
    return { bot, tool };
  };
  it('with a budget it is over within about a second; without one it tries all three ways', async () => {
    const a = stubborn();
    const t0 = Date.now();
    let quickEnd = 0;
    const quick = equipToHandVerified(a.bot, a.tool, { budgetMs: 700 }).then(out => { quickEnd = Date.now(); return out; });
    await vi.advanceTimersByTimeAsync(3000);
    const out = await quick;
    expect(out.held).toBe(false);
    expect(quickEnd - t0).toBeLessThanOrEqual(1300);
    const b = stubborn();
    const t1 = Date.now();
    let fullEnd = 0;
    const full = equipToHandVerified(b.bot, b.tool).then(out => { fullEnd = Date.now(); return out; });
    await vi.advanceTimersByTimeAsync(5000);
    await full;
    expect(fullEnd - t1).toBeGreaterThanOrEqual(2300);
  });
});

// ---- the dig hand and the verified dig, on a body that digs for the time the game says

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const columns: Record<string, string> = {};
const ground: Ground = (x, y, z) => {
  if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
  if (y < FLOOR) return 'stone';
  return columns[`${x},${y},${z}`] ?? 'air';
};
const clearGround = () => { for (const key of Object.keys(columns)) delete columns[key]; };
const ctxOf = (bot: any): StepContext => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: HandsSim, promise: Promise<T>, maxMs = 90_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

/** A hands sim whose blocks take the game's time for the tool in the hand; every dig is written down (block, what was held, seconds). */
function realBody(items: Array<{ name: string; count: number }>, options: { emptyHotbarSlot?: boolean; hotbarFull?: boolean } = {}) {
  const sim = makeHandsSim(ground, { items });
  const bot: any = sim.bot;
  const baseBlockAt = bot.blockAt;
  bot.blockAt = (position: Vec3) => {
    const block = baseBlockAt(position);
    if (block && !block.realised && registry.blocksByName[block.name]) {
      const r = real(block.name);
      block.digTime = r.digTime.bind(r); block.harvestTools = r.harvestTools; block.material = r.material; block.hardness = r.hardness; block.realised = true;
    }
    return block;
  };
  bot.digTime = (block: any) => Number(block.digTime(bot.heldItem?.type ?? null, false, false, false, [], {}));
  const digs: Array<{ block: string; held: string; s: number }> = [];
  const baseDig = bot.dig;
  bot.dig = async (block: any) => { const started = Date.now(); const held = bot.heldItem?.name ?? 'hand'; await baseDig(block); digs.push({ block: block.name, held, s: (Date.now() - started) / 1000 }); };
  const equips: string[] = [];
  bot.equip = async (tool: any) => { equips.push(tool.name); bot.heldItem = tool; };
  if (options.emptyHotbarSlot) bot.setQuickBarSlot = () => { bot.heldItem = null; };
  bot.registry = registry;
  void options.hotbarFull;
  return { sim, bot, digs, equips };
}

const cellOf = (x: number, y = FLOOR, z = 0) => ({ x, y, z });
const total = (digs: Array<{ s: number }>) => digs.reduce((sum, entry) => sum + entry.s, 0);

describe('the dig hand (a motor port, as the act gives it)', () => {
  it('after a meal, three logs and no axe: the mutton is put away and each log takes the bare hand\'s 3 s (nothing to be saved by a tool)', async () => {
    clearGround();
    for (let i = 0; i < 3; i++) columns[`3,${FLOOR + i},0`] = 'oak_log';
    const { sim, bot, digs } = realBody([{ name: 'stone_pickaxe', count: 1 }, { name: 'mutton', count: 5 }]);
    bot.heldItem = sim.items.find(entry => entry.name === 'mutton');
    const out = await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(3), cellOf(3, FLOOR + 1), cellOf(3, FLOOR + 2)], collect: false }));
    expect(out.ok).toBe(true);
    expect(digs.map(entry => entry.block)).toEqual(['oak_log', 'oak_log', 'oak_log']);
    expect(digs.every(entry => entry.held === 'hand')).toBe(true);
    expect(digs.every(entry => Math.abs(entry.s - 3) < 0.2)).toBe(true);
  });

  it('after a meal, three logs with a stone axe: the axe is taken, 0.75 s a log (before it was the same: the dig hand always took the choice)', async () => {
    clearGround();
    for (let i = 0; i < 3; i++) columns[`3,${FLOOR + i},0`] = 'oak_log';
    const { sim, bot, digs, equips } = realBody([{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_axe', count: 1 }, { name: 'mutton', count: 5 }]);
    bot.heldItem = sim.items.find(entry => entry.name === 'mutton');
    const out = await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(3), cellOf(3, FLOOR + 1), cellOf(3, FLOOR + 2)], collect: false }));
    expect(out.ok).toBe(true);
    expect(equips).toEqual(['stone_axe']);
    expect(digs.every(entry => entry.held === 'stone_axe' && Math.abs(entry.s - 0.75) < 0.1)).toBe(true);
  });

  it('with an empty hotbar slot the hand is emptied by choosing it (no click); with the hotbar full it is put away', async () => {
    for (const emptyHotbarSlot of [true, false]) {
      clearGround();
      columns['3,64,0'] = 'oak_log';
      const { sim, bot, digs } = realBody([{ name: 'mutton', count: 5 }], { emptyHotbarSlot });
      bot.heldItem = sim.items[0];
      let unequipped = 0;
      const baseUnequip = bot.unequip; bot.unequip = async () => { unequipped++; await baseUnequip(); };
      const out = await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(3)], collect: false }));
      expect(out.ok).toBe(true);
      expect(digs[0]?.held).toBe('hand');
      expect(unequipped).toBe(emptyHotbarSlot ? 0 : 1);
    }
  });

  it('a sword in the hand over a log with no axe stays (a weapon is not junk)', async () => {
    clearGround();
    columns['3,64,0'] = 'oak_log';
    const { sim, bot, digs } = realBody([{ name: 'stone_sword', count: 1 }]);
    bot.heldItem = sim.items[0];
    await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(3)], collect: false }));
    expect(digs[0]?.held).toBe('stone_sword');
  });

  it('dirt laid by a seal is in the hand, a stone is to be dug: the pickaxe is taken, 0.4 s for 7.5 s', async () => {
    clearGround();
    columns['3,64,0'] = 'granite';
    const { sim, bot, digs } = realBody([{ name: 'iron_pickaxe', count: 1 }, { name: 'dirt', count: 5 }]);
    bot.heldItem = sim.items.find(entry => entry.name === 'dirt');
    const out = await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(3)], collect: false }));
    expect(out.ok).toBe(true);
    expect(digs[0]).toMatchObject({ block: 'granite', held: 'iron_pickaxe' });
    expect(digs[0]!.s).toBeLessThan(0.6);
  });

  it('shield, bow, food or a bed in the hand over a stone: the pickaxe is taken', async () => {
    for (const name of ['shield', 'bow', 'cooked_beef', 'white_bed']) {
      clearGround();
      columns['3,64,0'] = 'stone';
      const { sim, bot, digs } = realBody([{ name: 'stone_pickaxe', count: 1 }, { name, count: 1 }]);
      bot.heldItem = sim.items.find(entry => entry.name === name);
      await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(3)], collect: false }));
      expect(digs[0]?.held, name).toBe('stone_pickaxe');
    }
  });

  it('the tool the head names is held as named (a hand names no change), and a named tool is not swapped for a better one', async () => {
    clearGround();
    columns['3,64,0'] = 'stone';
    const named = realBody([{ name: 'wooden_pickaxe', count: 1 }, { name: 'iron_pickaxe', count: 1 }]);
    const out = await drive(named.sim, dig(ctxOf(createMotorPort(named.bot)), { at: [cellOf(3)], tool: 'wooden_pickaxe', collect: false }));
    expect(out.ok).toBe(true);
    expect(named.digs[0]?.held).toBe('wooden_pickaxe');
    clearGround();
    columns['3,64,0'] = 'stone';
    const bare = realBody([{ name: 'iron_pickaxe', count: 1 }]);
    bare.bot.heldItem = bare.sim.items[0];
    await drive(bare.sim, dig(ctxOf(createMotorPort(bare.bot)), { at: [cellOf(3)], tool: 'hand', collect: false }));
    expect(bare.digs[0]?.held).toBe('hand');
  });

  it('logs and stone in turn: the tool is changed when it saves seconds and not more than that (log, stone, log, stone: four takes, none for nothing)', async () => {
    clearGround();
    columns['1,64,0'] = 'oak_log'; columns['2,64,0'] = 'stone'; columns['3,64,0'] = 'oak_log'; columns['4,64,0'] = 'stone';
    const { sim, bot, digs, equips } = realBody([{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_axe', count: 1 }]);
    const out = await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(1), cellOf(2), cellOf(3), cellOf(4)], collect: false }));
    expect(out.ok).toBe(true);
    expect(digs.map(entry => entry.held)).toEqual(['stone_axe', 'stone_pickaxe', 'stone_axe', 'stone_pickaxe']);
    expect(equips).toHaveLength(4);
    expect(total(digs)).toBeLessThan(0.75 * 2 + 0.6 * 2 + 0.5);
  });

  it('a change that does not come is not a refusal: a log is dug by hand when the axe will not come (a block that needs its tool still stops)', async () => {
    clearGround();
    columns['3,64,0'] = 'oak_log';
    const { sim, bot, digs } = realBody([{ name: 'stone_axe', count: 1 }]);
    bot.equip = async () => undefined; // resolves, the hand does not change
    const out = await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(3)], collect: false }));
    expect(out.ok).toBe(true);
    expect(digs[0]?.held).toBe('hand');
    clearGround();
    columns['3,64,0'] = 'iron_ore';
    const needy = realBody([{ name: 'stone_pickaxe', count: 1 }]);
    needy.bot.equip = async () => undefined;
    const stopped = await drive(needy.sim, dig(ctxOf(createMotorPort(needy.bot)), { at: [cellOf(3)], collect: false }));
    expect(stopped.ok).toBe(false);
    expect(needy.digs).toEqual([]);
  });

  it('a pickaxe that broke in the last dig (the hand is empty): the next one is taken for the next block', async () => {
    clearGround();
    columns['3,64,0'] = 'stone'; columns['4,64,0'] = 'stone';
    const { sim, bot, digs } = realBody([{ name: 'stone_pickaxe', count: 1 }, { name: 'wooden_pickaxe', count: 1 }]);
    const wooden = sim.items.find(entry => entry.name === 'stone_pickaxe');
    bot.heldItem = wooden;
    const baseDig = bot.dig;
    let first = true;
    bot.dig = async (block: any) => { await baseDig(block); if (first) { first = false; wooden.count = 0; bot.heldItem = null; } };
    await drive(sim, dig(ctxOf(createMotorPort(bot)), { at: [cellOf(3), cellOf(4)], collect: false }));
    expect(digs.map(entry => entry.held)).toEqual(['stone_pickaxe', 'wooden_pickaxe']);
  });
});

describe('the verified dig under every other hand', () => {
  const stoneAt = (x: number) => { columns[`${x},64,0`] = 'granite'; };

  it('checks the hand before the dig: dirt in the hand, the pickaxe is in it when the block breaks', async () => {
    clearGround(); stoneAt(3);
    const { sim, bot, digs } = realBody([{ name: 'iron_pickaxe', count: 1 }, { name: 'dirt', count: 5 }]);
    bot.heldItem = sim.items.find(entry => entry.name === 'dirt');
    const dug = digBlockVerified(bot, bot.blockAt(new Vec3(3, 64, 0)));
    await drive(sim, dug);
    expect(digs[0]).toMatchObject({ block: 'granite', held: 'iron_pickaxe' });
  });

  it('a caller that named its tool says so (keepHeld): the hand is left alone', async () => {
    clearGround(); stoneAt(3);
    const { sim, bot, digs } = realBody([{ name: 'iron_pickaxe', count: 1 }, { name: 'dirt', count: 5 }]);
    bot.heldItem = sim.items.find(entry => entry.name === 'dirt');
    await drive(sim, digBlockVerified(bot, bot.blockAt(new Vec3(3, 64, 0)), undefined, { keepHeld: true }));
    expect(digs[0]?.held).toBe('dirt');
  });

  it('a body with no tool to take digs on as before, and a failing equip never stops the dig', async () => {
    clearGround(); stoneAt(3);
    const { sim, bot, digs } = realBody([{ name: 'dirt', count: 5 }]);
    bot.heldItem = sim.items[0];
    await drive(sim, digBlockVerified(bot, bot.blockAt(new Vec3(3, 64, 0))));
    expect(digs[0]?.held).toBe('dirt');
    clearGround(); stoneAt(4);
    const broken = realBody([{ name: 'iron_pickaxe', count: 1 }, { name: 'dirt', count: 5 }]);
    broken.bot.heldItem = broken.sim.items[1];
    broken.bot.equip = async () => { throw new Error('window closed'); };
    await drive(broken.sim, digBlockVerified(broken.bot, broken.bot.blockAt(new Vec3(4, 64, 0))));
    expect(broken.digs[0]?.held).toBe('dirt');
  });

  it('the pickaxe that the route executor chose (its own pick) is held through the same check', async () => {
    clearGround(); stoneAt(3);
    const { sim, bot } = realBody([{ name: 'iron_pickaxe', count: 1 }, { name: 'dirt', count: 5 }]);
    bot.heldItem = sim.items.find(entry => entry.name === 'dirt');
    const iron = sim.items.find(entry => entry.name === 'iron_pickaxe');
    const done = holdForDig(bot, bot.blockAt(new Vec3(3, 64, 0)), { pick: () => iron });
    await drive(sim, done);
    expect(bot.heldItem?.name).toBe('iron_pickaxe');
    // the executor's pick is null (the bare hand is best): the hand is not changed
    bot.heldItem = sim.items.find(entry => entry.name === 'dirt');
    expect((await drive(sim, holdForDig(bot, bot.blockAt(new Vec3(3, 64, 0)), { pick: () => null }))).did).toBe('kept');
    expect(await emptyTheHand(bot)).toBe(true);
  });
});

// ---- the mine hand, on the practice ground (real pathfinder, real dig times, no API), through a motor port

describe('the mine hand: what is in the hand when it chops (practice ground)', () => {
  it('after a meal, three logs with no axe: nothing in the hand, each dug by hand; with a stone axe: the axe', async () => {
    vi.useRealTimers();
    const { createGround, stepContext } = await import('../helpers/practiceGround.js');
    const { mine } = await import('../../src/services/minebot/utils/primitives/mine.js');
    for (const withAxe of [false, true]) {
      const g = createGround({ pathfinder: true, at: [2, 64, 2] });
      g.bot.activeFurnaces = [];
      g.start();
      try {
        g.give('stone_pickaxe', 1); g.give('mutton', 5);
        if (withAxe) g.give('stone_axe', 1);
        const cells = [64, 65, 66].map(y => ({ x: 5, y, z: 2 }));
        for (const cell of cells) g.set(cell.x, cell.y, cell.z, 'oak_log');
        g.bot.heldItem = g.slots.find((item: any) => item?.name === 'mutton');
        const outcome = await mine(stepContext(createMotorPort(g.bot), undefined, 60), { block: 'oak_log', at: cells, count: 3, seconds: 60 });
        expect(outcome.ok, outcome.text).toBe(true);
        const tools = g.dugLog.filter((entry: any) => entry.name === 'oak_log').map((entry: any) => entry.tool);
        expect(tools).toHaveLength(3);
        expect(tools.every((tool: string) => tool === (withAxe ? 'stone_axe' : 'hand')), tools.join(',')).toBe(true);
        expect(g.bot.heldItem?.name ?? 'hand').toBe(withAxe ? 'stone_axe' : 'hand');
      } finally { g.stop(); }
    }
  }, 120_000);
});
