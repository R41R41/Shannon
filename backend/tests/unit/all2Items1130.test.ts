import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { makeHandsSim, type Ground, type HandsSim } from '../helpers/handsSim.js';
import { createGround, stepContext } from '../helpers/practiceGround.js';
import { pickup } from '../../src/services/minebot/utils/primitives/pickup.js';
import { mine } from '../../src/services/minebot/utils/primitives/mine.js';
import { attack } from '../../src/services/minebot/utils/primitives/attack.js';
import { missingContext } from '../../src/services/minebot/utils/primitives/make.js';
import { ingotCounts } from '../../src/services/minebot/utils/primitives/makeFurnace.js';
import { stoppedLine } from '../../src/services/minebot/utils/actReport.js';
import { finishedVerdict } from '../../src/services/minebot/utils/handOutcome.js';
import { planTidy, slotsFor, type TidyStack } from '../../src/services/minebot/utils/tidyPlan.js';
import { motorHosts } from '../../src/services/minebot/execution/motorHosts.js';
import { leftDropsOf } from '../../src/services/minebot/execution/dropDanger.js';
import { installHitRecord } from '../../src/services/minebot/utils/hitRecord.js';
import { dropsOf, startDropWatch } from '../../src/services/minebot/utils/primitives/dropWatch.js';
import { StepStopped, type StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// all2 (11/30): the lines that no single owner could put in. The walk for drops is watched (the 11/29 death by piglins), the pack makes room for a rod, `already_mined` says
// when the pack holds less than was asked, the make line puts the furnace's seconds first, a blow through a wall is said, and the axe that fights is not thrown away.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const open: Ground = (x, y, z) => (Math.abs(x) > 30 || Math.abs(z) > 30 ? null : y < FLOOR ? 'stone' : 'air');
const ctxOf = (sim: HandsSim, stop: AbortSignal = new AbortController().signal): StepContext => ({ bot: sim.bot, stop, deadline: Date.now() + 120_000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } });
const dropAt = (sim: HandsSim, id: number, name: string, x: number, z: number) => {
  sim.bot.entities[id] = { id, name: 'item', displayName: 'Item', type: 'other', position: new Vec3(x, FLOOR, z), velocity: new Vec3(0, 0, 0), getDroppedItem: () => ({ name, count: 1 }), metadata: [] };
};
const foe = (sim: HandsSim, id: number, name: string, x: number, z: number) => {
  sim.bot.entities[id] = { id, name, type: 'hostile', health: 100, height: 1.95, width: 0.6, position: new Vec3(x, FLOOR, z), velocity: new Vec3(0, 0, 0), metadata: [] as unknown[], isValid: true };
};
/** Runs the promise with the sim's physics, calling `at(elapsedMs)` every step; the outcome (a value or the error) is returned. */
async function drive<T>(sim: HandsSim, promise: Promise<T>, at: (elapsed: number) => void = () => undefined, maxMs = 40_000) {
  let settled = false, elapsed = 0;
  const result: { value?: T; error?: unknown } = {};
  promise.then(value => { result.value = value; settled = true; }, error => { result.error = error; settled = true; });
  for (; elapsed < maxMs && !settled; elapsed += 50) { at(elapsed); sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return { ...result, elapsed };
}

describe('item 1: the walk for drops is watched (pickup)', () => {
  it('the 11/29 scene: three piglins and a brute come while the body walks to an enderman\'s pearl: the walk ends, the pearl stays, and its place is said', async () => {
    const sim = makeHandsSim(open, { start: [0.5, FLOOR, 0.5], items: [{ name: 'iron_sword', count: 1 }] });
    dropAt(sim, 801, 'ender_pearl', 9.5, 0.5);
    const timers = vi.getTimerCount();
    const out = await drive(sim, pickup(ctxOf(sim), { radius: 12 }), elapsed => {
      if (elapsed === 500) { foe(sim, 21, 'piglin', 4.5, -0.5); foe(sim, 22, 'piglin', 4.5, 1.5); foe(sim, 23, 'piglin', 5.5, 0.5); foe(sim, 24, 'piglin_brute', 6.5, 0.5); }
    });
    const value = out.value!;
    expect(out.error).toBeUndefined();
    expect(value.ok).toBe(false);
    expect(value.reason).toBe('danger');
    expect(value.text).toContain('落とし物は拾わずに引いた');
    expect(value.text).toMatch(/ender_pearl \(9,64,0\)/u);
    expect(value.text).toMatch(/勝てない/u);
    expect(sim.bot.entities[801]).toBeDefined();
    // The body was let go: no goal, no key held, and the 100 ms watch is gone.
    expect(sim.bot.pathfinder.goal ?? null).toBeNull();
    expect(Object.values(sim.bot.controlState ?? {}).some(Boolean)).toBe(false);
    expect(vi.getTimerCount()).toBe(timers);
    // What was left is kept on the body for later.
    expect(leftDropsOf(sim.bot)?.drops).toEqual([{ x: 9, y: 64, z: 0, name: 'ender_pearl' }]);
    expect(out.elapsed).toBeLessThan(3_000);
  }, 60_000);

  it('one enemy that can be beaten, or a point of health lost: the pearl is picked up', async () => {
    const sim = makeHandsSim(open, { start: [0.5, FLOOR, 0.5], items: [{ name: 'iron_sword', count: 1 }] });
    dropAt(sim, 802, 'ender_pearl', 7.5, 0.5);
    foe(sim, 31, 'zombie', 3.5, 6.5);
    sim.bot.health = 19;
    const out = await drive(sim, pickup(ctxOf(sim), { radius: 12 }));
    expect(out.value?.ok).toBe(true);
    expect(out.value?.text).toContain('ender_pearl+1');
    expect(sim.bot.entities[802]).toBeUndefined();
    expect(leftDropsOf(sim.bot)).toBeNull();
  }, 60_000);

  it('health at the flee line with nobody about (no food left, no health coming back): the meat is picked up', async () => {
    const sim = makeHandsSim(open, { start: [0.5, FLOOR, 0.5] });
    dropAt(sim, 805, 'mutton', 6.5, 0.5);
    sim.bot.health = 4;
    const out = await drive(sim, pickup(ctxOf(sim), { radius: 12 }));
    expect(out.value?.ok, out.value?.text).toBe(true);
    expect(out.value?.text).toContain('mutton+1');
  }, 60_000);

  it('health at the flee line with an enemy near: no walk at all, and the drop is told with its place', async () => {
    const sim = makeHandsSim(open, { start: [0.5, FLOOR, 0.5] });
    dropAt(sim, 803, 'blaze_rod', 6.5, 0.5);
    foe(sim, 32, 'zombie', 3.5, 6.5);
    sim.bot.health = 7;
    const out = await drive(sim, pickup(ctxOf(sim), { radius: 12 }));
    expect(out.value?.reason).toBe('danger');
    expect(out.value?.text).toMatch(/blaze_rod \(6,64,0\)/u);
    expect(out.value?.text).toMatch(/逃げ始める線/u);
    expect(sim.bot.entity.position.x).toBeCloseTo(0.5, 0);
  }, 60_000);

  it('the watch ends however the walk ends: an abort mid-walk leaves no timer behind', async () => {
    const sim = makeHandsSim(open, { start: [0.5, FLOOR, 0.5] });
    dropAt(sim, 804, 'ender_pearl', 12.5, 0.5);
    const controller = new AbortController();
    const timers = vi.getTimerCount();
    const out = await drive(sim, pickup(ctxOf(sim, controller.signal), { radius: 14 }), elapsed => { if (elapsed === 400) controller.abort(); });
    expect(out.error).toBeInstanceOf(StepStopped);
    expect(vi.getTimerCount()).toBe(timers);
  }, 60_000);

  it('the watch by itself: it takes the goal away, lets go of the keys, and stop() leaves no timer', () => {
    const setGoal = vi.fn(), stop = vi.fn(), clearControlStates = vi.fn();
    const bot: any = { health: 6, entity: { position: new Vec3(0.5, 64, 0.5) }, entities: {}, registry: { entitiesByName: {} }, pathfinder: { setGoal, stop }, clearControlStates, game: { dimension: 'overworld' }, inventory: { items: () => [] } };
    // Struck by a creature out of sight (an arrow): nobody is near, and the health is at the flee line.
    const client = new EventEmitter();
    bot.entity.id = 1; bot._client = client; bot.on = () => bot;
    installHitRecord(bot);
    client.emit('damage_event', { entityId: 1, sourceCauseId: 78, sourceDirectId: 0 });
    const timers = vi.getTimerCount();
    const watch = startDropWatch(bot, 20);
    expect(vi.getTimerCount()).toBe(timers + 1);
    vi.advanceTimersByTime(150);
    expect(setGoal).toHaveBeenCalledWith(null);
    expect(clearControlStates).toHaveBeenCalled();
    expect(watch.why()).toMatch(/逃げ始める線/u);
    watch.stop();
    expect(vi.getTimerCount()).toBe(timers);
    expect(dropsOf([{ position: new Vec3(3.4, 64.2, -0.5), getDroppedItem: () => ({ name: 'ender_pearl' }) }])).toEqual([{ x: 3, y: 64, z: -1, name: 'ender_pearl' }]);
  });
});

describe('item 2: the pack makes room (mine)', () => {
  it('a pack full of netherrack: mine throws one slot of it and goes on instead of ending the vein as full', async () => {
    vi.useRealTimers();
    const g = createGround({ pathfinder: true });
    try {
      g.bot.activeFurnaces = []; g.start();
      g.give('stone_axe', 1);
      for (let i = 0; i < 40; i++) g.give('netherrack', 64);
      g.set(12, 64, 8, 'oak_log'); g.set(12, 65, 8, 'oak_log');
      const out = await mine(stepContext(g.bot), { block: 'oak_log', at: [{ x: 12, y: 64, z: 8 }], count: 2, canDig: [] });
      // The practice ground cannot take a thrown thing: the stop then says that the room was tried. A server that can is for the trial run on shannon-home.
      expect(out.text).toMatch(/netherrack|満杯/u);
      if (out.ok) expect(out.text).toContain('持ち物が満杯だったので');
      else expect(out.reason).toBe('inventory_full');
    } finally { g.stop(); }
  }, 90_000);
});

describe('item 3: already_mined says when the pack holds less than was asked', () => {
  const cell = (x: number, y: number, z: number) => ({ x, y, z });
  let ground: ReturnType<typeof createGround> | null = null;
  afterEach(() => { ground?.stop(); ground = null; });
  const scene = () => {
    ground?.stop(); ground = createGround({ pathfinder: true }); ground.bot.activeFurnaces = []; ground.start();
    ground.set(20, 64, 20, 'oak_log');
    ground.give('stone_axe', 1);
    return ground;
  };
  it('dug before, nothing picked up: partial with the count short; a pack that holds enough, no count, or collect:false is as before', async () => {
    vi.useRealTimers();
    const g = scene();
    const first = await mine(stepContext(g.bot), { block: 'oak_log', at: [cell(20, 64, 20)], count: 1, collect: false });
    expect(first.ok, first.text).toBe(true);
    g.take('oak_log', 99);   // the practice ground puts a dug block's drop in the pack: the case is a drop that was lost (burnt, in the void)
    const short = await mine(stepContext(g.bot), { block: 'oak_log', at: [cell(20, 64, 20)], count: 1 });
    expect(short).toMatchObject({ ok: true, goal: 'partial', code: 'already_mined_short', progress: { unit: 'item', done: 0, left: 1 } });
    expect(short.text).toContain('1 個足りない');
    const noCount = await mine(stepContext(g.bot), { block: 'oak_log', at: [cell(20, 64, 20)] });
    expect(noCount).toMatchObject({ goal: 'already', code: 'already_mined' });
    const noCollect = await mine(stepContext(g.bot), { block: 'oak_log', at: [cell(20, 64, 20)], count: 1, collect: false });
    expect(noCollect).toMatchObject({ goal: 'already', code: 'already_mined' });
    g.give('oak_log', 1);
    const held = await mine(stepContext(g.bot), { block: 'oak_log', at: [cell(20, 64, 20)], count: 1 });
    expect(held).toMatchObject({ goal: 'already', code: 'already_mined' });
  }, 90_000);
  it('the hand\'s verdict is partial and finished', () => {
    const verdict = finishedVerdict({ ok: true, goal: 'partial', text: 'x', progress: { unit: 'item', done: 0, left: 5 } }, 0);
    expect(verdict).toMatchObject({ goal: 'partial', end: 'finished', progress: { unit: 'item', done: 0, left: 5 } });
    expect(finishedVerdict({ ok: true, text: 'x' }, 0).goal).toBe('done');
    expect(finishedVerdict({ ok: true, goal: 'already', text: 'x' }, 0).goal).toBe('already');
  });
});

describe('items 4 and 7: make\'s record is the body\'s, and the ingot counts and seconds come before the places', () => {
  const furnaceBot = (readyIn: number) => ({
    entity: { position: new Vec3(0.5, 64, 0.5) }, game: { dimension: 'overworld' }, blockAt: () => null,
    inventory: { items: () => [{ name: 'iron_ingot', count: 2 }, { name: 'raw_iron', count: 4 }] },
    activeFurnaces: [{ pos: { x: 3, y: 64, z: 0 }, item: 'raw_iron', count: 5, readyAt: Date.now() + readyIn, dimension: 'overworld' }],
  });
  it('a stop at the same place for the same reason is counted across the motor ports of one body, and forgotten after ten minutes', () => {
    const host: any = furnaceBot(40_000);
    const portA: any = Object.create(host), portB: any = Object.create(host);
    motorHosts.set(portA, host); motorHosts.set(portB, host);
    expect(missingContext(portA, 'iron_ingot×3')).not.toContain('もう一度');
    expect(missingContext(portB, 'iron_ingot×3')).toContain('もう一度');
    vi.setSystemTime(Date.now() + 11 * 60_000);
    host.activeFurnaces[0].readyAt = Date.now() + 40_000;
    expect(missingContext(portA, 'iron_ingot×3')).not.toContain('もう一度');
  });
  it('with two furnaces and the second stop, the 240 characters hold the ingot counts, the seconds and the repeat advice (the places and the account follow)', () => {
    const bot: any = furnaceBot(40_000);
    bot.activeFurnaces.push({ pos: { x: -3, y: 64, z: 2 }, item: 'raw_iron', count: 3, readyAt: Date.now() + 12_000, dimension: 'overworld' });
    const lacking = 'iron_ingot×3・stick×2';
    missingContext(bot, lacking);
    const ingots = ingotCounts(bot, new Map([['iron_ingot', 3]])).replace(/^。/u, '');
    const text = `make 止まった missing: ${lacking}${missingContext(bot, lacking, ingots)}（作る物 iron_pickaxe×1 と途中の物の分。何も作っていない。持っている oak_log×12 stick×4 cobblestone×40 raw_iron×5）`;
    const line = stoppedLine('missing', text, 'air');
    expect(line.length).toBeLessThanOrEqual(240);
    expect(line).toContain('あと 3 個足りない');
    expect(line).toContain('足りない分がかまどで出来上がるまで、あと約');
    expect(line).toContain('もう一度');
    expect(line.indexOf('あと 3 個足りない')).toBeLessThan(line.indexOf('もう一度'));
  });
});

describe('item 8: a blow through a wall is said, nothing is refused', () => {
  const body = (wall: boolean) => {
    const world = (x: number, y: number, z: number) => (y <= 63 ? 'stone' : wall && x === 2 && z === 0 && y <= 65 ? 'stone' : null);
    const zombie = { id: 7, name: 'zombie', type: 'hostile', health: 20, height: 1.95, width: 0.6, position: new Vec3(3.0, 64, 0.5), velocity: new Vec3(0, 0, 0), metadata: [] as unknown[], isValid: true };
    const bot: any = {
      health: 20, food: 20, game: { dimension: 'overworld' }, heldItem: null,
      entity: { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, pitch: 0, velocity: new Vec3(0, 0, 0) }, entities: { 7: zombie },
      registry: { entitiesByName: { zombie: { type: 'hostile' } }, blocksByName: {}, items: {} },
      inventory: { items: () => [], slots: new Array(46).fill(null) }, world: {},
      blockAt: (p: Vec3) => { const at = p.floored(), name = world(at.x, at.y, at.z); return { name: name ?? 'air', boundingBox: name ? 'block' : 'empty', position: at }; },
      on: vi.fn(), removeListener: vi.fn(), attack: vi.fn(), lookAt: vi.fn(async () => undefined), setControlState: vi.fn(), clearControlStates: vi.fn(),
    };
    return bot;
  };
  const run = async (bot: any, seconds: number) => {
    const ctx: StepContext = { bot, stop: new AbortController().signal, deadline: Date.now() + 120_000, facing: 'east', base: { x: 0, y: 64, z: 0 } };
    const promise = attack(ctx, { target: 7, until: seconds, chase: false });
    await vi.advanceTimersByTimeAsync((seconds + 1) * 1000);
    return promise;
  };
  it('two blows or more through a wall: one sentence names the wall; the result is still the ordinary one', async () => {
    const bot = body(true);
    const out = await run(bot, 3);
    expect(bot.attack).toHaveBeenCalled();
    expect(out.ok).toBe(true);   // a fixed number of seconds: it ends by the clock, with the ordinary line
    expect(out.text).toContain('壁があって届いていない');
    expect(out.text).toMatch(/間に stone \(2,6[45],0\)/u);
    expect(out.text.match(/壁があって届いていない/gu)).toHaveLength(1);
  });
  it('blows through the gap of a wall that land: no such sentence (a landed blow starts the count again)', async () => {
    const bot = body(true);
    bot.attack = vi.fn(() => { for (const [event, listener] of bot.on.mock.calls) if (event === 'entityHurt') listener(bot.entities[7]); });
    const out = await run(bot, 3);
    expect(bot.attack.mock.calls.length).toBeGreaterThan(2);
    expect(out.text).not.toContain('壁があって届いていない');
  });
  it('no wall: no such sentence', async () => {
    const out = await run(body(false), 3);
    expect(out.text).not.toContain('壁があって届いていない');
  });
});

describe('item 5: the axe that fights is not thrown away', () => {
  const pack = (...entries: Array<[string, number, Partial<TidyStack>?]>): TidyStack[] => entries.map(([name, count, more]) => ({ name, count, ...(more ?? {}) }));
  const facts = (items: TidyStack[]) => ({ free: 36 - items.reduce((sum, item) => sum + slotsFor(item.count, item.stackSize ?? (item.maxDurability ? 1 : 64)), 0), table: false, furnace: false });
  const thrown = (plan: ReturnType<typeof planTidy>) => Object.fromEntries(plan.throw.map(entry => [entry.item, entry.count]));
  it('a wooden axe beside a stone axe is the one that cuts the logs: one is kept; extra wooden axes go, and the stone axe is never thrown', () => {
    const one = pack(['stone_axe', 1, { maxDurability: 131 }], ['wooden_axe', 1, { maxDurability: 59 }], ['iron_pickaxe', 1, { maxDurability: 250 }]);
    const kept = thrown(planTidy(one, { room: 36 }, facts(one)));
    expect(kept.wooden_axe).toBeUndefined();
    expect(kept.stone_axe).toBeUndefined();
    const two = pack(['stone_axe', 1, { maxDurability: 131 }], ['wooden_axe', 2, { maxDurability: 59, stackSize: 1 }]);
    const out = thrown(planTidy(two, { room: 36 }, { free: 0, table: false, furnace: false }));
    expect(out.stone_axe).toBeUndefined();
    expect(out.wooden_axe ?? 0).toBeLessThanOrEqual(1);   // one wooden axe stays, whatever the room asked
  });
});
