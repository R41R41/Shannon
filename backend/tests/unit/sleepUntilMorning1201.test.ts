import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';

// 12/1 (owner): with other players on the server she got up by a clock of her own (10 s after she lay down, 15 s in the use hand) before they had gone to bed, so the night never passed.
// Here the others go to bed 40 to 120 s after her: the real sleep skill, the real hands and the real act, over a server whose hour moves on. She may be up only once it is morning.

vi.mock('../../src/services/minebot/execution/observedWait.js', async (original) => ({ ...(await original() as object), actionDelay: vi.fn(async () => {}) }));
vi.mock('../../src/services/minebot/utils/gotoSafe.js', () => ({ gotoSafe: vi.fn(async () => ({ success: true })) }));

const { executeAction } = await import('../../src/services/minebot/execution/ActionExecution.js');
const { default: SleepInBed } = await import('../../src/services/minebot/instantSkills/sleepInBed.js');
const { sleep } = await import('../../src/services/minebot/utils/primitives/sleep.js');
const { use } = await import('../../src/services/minebot/utils/primitives/use.js');
const { ACT_HANDS, runAct } = await import('../../src/services/minebot/instantSkills/act.js');
const { installPlaceMemory } = await import('../../src/services/minebot/utils/placeMemory.js');

const NIGHT = 13_000;
const key = (cell: { x: number; y: number; z: number }) => `${cell.x},${cell.y},${cell.z}`;
let clock: ReturnType<typeof setInterval> | undefined;

/** A flat world (stone to y 63) with a bed in the pack (or one that stands already), and the server's hour (20 ticks a second, told once a second). */
function world(options: { x: number; standing?: boolean; hour?: number; stopped?: boolean }) {
  const placed = new Map<string, string>(options.standing ? [[`${options.x + 2},64,0`, 'white_bed']] : []);
  const inventory = [{ name: 'white_bed', count: options.standing ? 0 : 1, type: 7 }];
  const nameAt = (x: number, y: number, z: number) => placed.get(`${x},${y},${z}`) ?? (y <= 63 ? 'stone' : 'air');
  const blockAt = (position: Vec3) => {
    const p = position.floored(), name = nameAt(p.x, p.y, p.z);
    return { name, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true, hardness: 0.4, position: p };
  };
  const beds = (within: number) => [...placed].filter(([, name]) => name.endsWith('_bed')).map(([cell]) => new Vec3(...cell.split(',').map(Number) as [number, number, number]))
    .filter(cell => cell.distanceTo(bot.entity.position) <= within);
  /** The server's own hour, and the one it sent last (a test that sets the hour sets both). */
  let hour = options.hour ?? NIGHT, told = hour, quietUntil = 0;
  /** When she got up by her own doing, and the hour then. */
  const gotUp: Array<{ afterMs: number; hour: number }> = [];
  const began = Date.now();
  const bot: any = Object.assign(new EventEmitter(), {
    username: 'Shannon', health: 20, food: 20, game: { dimension: 'overworld' }, time: { get timeOfDay() { return told; }, set timeOfDay(value: number) { hour = told = value; }, day: 3 }, isSleeping: false, isRaining: false, thunderState: 0,
    executingSkill: false, interruptExecution: false, entities: {} as Record<string, any>,
    entity: { id: 1, name: 'player', position: new Vec3(options.x + 0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, height: 1.8 },
    registry: { blocksByName: {}, entitiesByName: {}, itemsByName: {}, items: {} },
    inventory: { items: () => inventory.filter(item => item.count > 0), slots: new Array(46).fill(null) }, heldItem: null,
    controlState: {}, clearControlStates: vi.fn(), setControlState: vi.fn(), look: vi.fn(async () => {}), equip: vi.fn(async () => {}), lookAt: vi.fn(async () => {}),
    pathfinder: { stop: () => {}, setGoal: () => {} }, blockAt, stopDigging: () => {}, deactivateItem: () => {},
    isABed: (block: any) => String(block?.name).endsWith('_bed'),
    findBlock: (query: { maxDistance: number }) => { const cell = beds(query.maxDistance)[0]; return cell ? blockAt(cell) : null; },
    findBlocks: (query: { maxDistance: number; count: number }) => beds(query.maxDistance).slice(0, query.count),
    placeBlock: async (reference: any, face: Vec3) => { placed.set(key(reference.position.plus(face)), 'white_bed'); inventory[0]!.count--; },
    sleep: vi.fn(async () => { bot.isSleeping = true; bot.emit('sleep'); bot.emit('message', { translate: 'block.minecraft.set_spawn' }); }),
    wake: vi.fn(async () => { gotUp.push({ afterMs: Date.now() - began, hour: bot.time.timeOfDay }); bot.isSleeping = false; bot.emit('wake'); }),
  });
  installPlaceMemory(bot);
  const skill: any = new SleepInBed(bot);
  skill.callSkill = vi.fn(async (name: string, ...args: any[]) => {
    if (name !== 'dig-block-at') return { success: false };
    placed.set(key({ x: args[0], y: args[1], z: args[2] }), 'air');
    inventory[0]!.count++;
    return { success: true, result: 'dug' };
  });
  bot.instantSkills = { getSkill: (name: string) => (name === 'sleep-in-bed' ? skill : undefined) };
  /** What the server sends after the wake is the morning's hour. */
  const tell = () => { if (Date.now() < quietUntil) return; told = hour; bot.emit('time'); };
  if (!options.stopped) clock = setInterval(() => { hour = (hour + 20) % 24_000; tell(); }, 1000);
  /** The last of the others lies down: the server wakes everyone, and its new hour comes `late` ms after the wake (0.7 s; more on a slow server). */
  const othersSleepAfter = (ms: number, late = 700) => setTimeout(() => {
    hour = 0;
    quietUntil = Date.now() + late;
    if (bot.isSleeping) { bot.isSleeping = false; bot.emit('wake'); }
    setTimeout(tell, late);
  }, ms);
  return { bot, placed, inventory, gotUp, othersSleepAfter };
}
const ctxOf = (bot: any, ms = 50_000) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + ms, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } }) as any;
/** Runs the fake clock until the promise is done, at most `ms`. */
async function run<T>(work: Promise<T>, ms: number): Promise<T> {
  let done = false;
  void work.then(() => { done = true; }, () => { done = true; });
  for (let gone = 0; !done && gone < ms; gone += 250) await vi.advanceTimersByTimeAsync(250);
  if (!done) throw new Error(`not done in ${ms} ms`);
  return work;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { if (clock) clearInterval(clock); clock = undefined; vi.useRealTimers(); });

describe('she lies in the bed until it is morning, however long the others take', () => {
  it('a bed she sets down: the others sleep 40 s later (before: up at 10 s, "the night did not pass")', async () => {
    const w = world({ x: 100 });
    w.othersSleepAfter(40_000);
    const out = await run(sleep(ctxOf(w.bot), {}), 120_000);
    expect(w.gotUp).toEqual([]);
    expect(out.ok, out.text).toBe(true);
    expect(out.text).toContain('朝にした');
    expect(w.inventory[0]!.count).toBe(1);
  });

  it('a bed that stands already: the others sleep 100 s later', async () => {
    const w = world({ x: 200, standing: true });
    w.othersSleepAfter(100_000);
    const out = await run(sleep(ctxOf(w.bot), {}), 200_000);
    expect(w.gotUp).toEqual([]);
    expect(out.ok, out.text).toBe(true);
    expect(out.text).toContain('朝にした');
  });

  it('the use hand on a bed: the others sleep 40 s later (before: up at 15 s)', async () => {
    const w = world({ x: 300, standing: true });
    w.othersSleepAfter(40_000);
    const out = await run(use(ctxOf(w.bot, 28_000), { at: { x: 302, y: 64, z: 0 } }), 120_000);
    expect(w.gotUp).toEqual([]);
    expect(out.ok, out.text).toBe(true);
    expect(out.text).toContain('朝になって起きた');
  });

  it('in an act of 50 s: the sleep takes 120 s, nothing cuts it, and the hand after it still runs', async () => {
    const w = world({ x: 400 });
    w.othersSleepAfter(120_000);
    const hands = ACT_HANDS.parse([{ do: 'sleep', item: 'white_bed' }, { do: 'wait', seconds: 1 }]);
    const out: any = await run(executeAction(w.bot, 'act', 50_000, () => runAct(w.bot, hands, undefined, 'north', { maxMs: 50_000 }) as never) as Promise<any>, 240_000);
    expect(w.gotUp).toEqual([]);
    expect(out.success, out.result).toBe(true);
    expect(out.result).toContain('朝にした');
  });

  it('a sleep booked by day, in an act of 40 s: the same', async () => {
    const w = world({ x: 500, hour: 11_000 });
    expect((await run(sleep(ctxOf(w.bot), {}), 5_000)).text).toContain('寝る予約をした');
    w.bot.time.timeOfDay = NIGHT;
    w.othersSleepAfter(90_000);
    const hands = ACT_HANDS.parse([{ do: 'wait', seconds: 1 }, { do: 'wait', seconds: 1 }]);
    const out: any = await run(executeAction(w.bot, 'act', 40_000, () => runAct(w.bot, hands, undefined, 'north', { maxMs: 40_000 }) as never) as Promise<any>, 240_000);
    expect(w.bot.sleep).toHaveBeenCalled();
    expect(w.gotUp).toEqual([]);
    expect(out.success, out.result).toBe(true);
  });

  it('nobody else sleeps: she lies until the night is over by itself (8 minutes), and is up in the morning', async () => {
    const w = world({ x: 600 });
    const out = await run(sleep(ctxOf(w.bot), {}), 700_000);
    expect(w.gotUp.map(up => up.hour > 23_459 || up.hour < 12_542)).toEqual([true]);
    expect(w.gotUp[0]!.afterMs).toBeGreaterThan(500_000);
    expect(out.ok, out.text).toBe(true);
    expect(out.text).toContain('朝にした');
  });
});

describe('what is not a morning is not told as one', () => {
  it('woken in the night by a hit: says so (before: "slept to the morning")', async () => {
    const w = world({ x: 700 });
    setTimeout(() => { w.bot.health = 15; w.bot.isSleeping = false; w.bot.emit('wake'); }, 5_000);
    const out = await run(sleep(ctxOf(w.bot), {}), 60_000);
    expect(out.ok).toBe(false);
    expect(out.text).toContain('朝になる前に起こされた');
    expect(out.text).not.toContain('朝にした');
  });

  it('a slow server: the hour comes 6 s after the wake, and it is the morning still (review: told as a wake in the night after 3 s)', async () => {
    const w = world({ x: 1000 });
    w.othersSleepAfter(40_000, 6_000);
    const out = await run(sleep(ctxOf(w.bot), {}), 60_000);
    expect(out.text).toContain('朝にした');
    expect(out.ok).toBe(true);
  });

  it('her bed is broken in the night, her health is whole: said by the hours that follow, not after ten seconds, and nothing of the wait is left', async () => {
    const w = world({ x: 1100 });
    const began = Date.now(), listeners = w.bot.listenerCount('time');
    setTimeout(() => { w.bot.isSleeping = false; w.bot.emit('wake'); }, 5_500);
    const out = await run(sleep(ctxOf(w.bot), {}), 60_000);
    expect(out.ok).toBe(false);
    expect(out.text).toContain('朝になる前に起こされた');
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(w.bot.listenerCount('time')).toBe(listeners);
  });

  it('a bot that cannot listen for the wake: the clocks of the body run on', async () => {
    const { sleepUntilMorning } = await import('../../src/services/minebot/utils/morning.js');
    const { liesInBed } = await import('../../src/services/minebot/utils/bedClock.js');
    const bot: any = { isSleeping: true, health: 20, time: { timeOfDay: NIGHT }, once: () => { throw new Error('gone'); }, removeListener: () => bot };
    await expect(sleepUntilMorning(bot)).rejects.toThrow('gone');
    expect(liesInBed(bot)).toBe(false);
  });

  it('an hour that does not move never brings a morning: up after a minute, and says why', async () => {
    const w = world({ x: 800, stopped: true });
    const out = await run(sleep(ctxOf(w.bot), {}), 120_000);
    expect(out.ok).toBe(false);
    expect(out.text).toContain('時刻が進まない');
    expect(w.gotUp).toHaveLength(1);
    expect(w.gotUp[0]!.afterMs).toBeGreaterThanOrEqual(60_000);
  });

  it('a stop gets her up at once', async () => {
    const w = world({ x: 900 });
    const stop = new AbortController();
    setTimeout(() => stop.abort('server_cancel'), 20_000);
    await expect(run(sleep({ ...ctxOf(w.bot), stop: stop.signal }, {}), 60_000)).rejects.toThrow();
    expect(w.gotUp).toHaveLength(1);
    expect(w.gotUp[0]!.afterMs).toBeLessThan(21_000);
  });
});
