import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeHandsSim, type Ground, type HandsSim, type Stack } from '../helpers/handsSim.js';
import { exitCandidates, exitWaterHole, HOLE_EXIT_BUDGET_MS, maybeExitWaterHole, runWaterHoleExit, waterHoleExitWanted, WaterHoleWatch, waterTopOver, type HoleSample } from '../../src/services/minebot/utils/primitives/waterHoleExit.js';
import { createMotorPort, nativeActionHost } from '../../src/services/minebot/execution/ActionExecution.js';
import { feetCell } from '../../src/services/minebot/utils/localMap.js';

// The way out of a water hole (REPORT chapter 10, G): the 11/29 shoot's 16:24:38 to 16:27:30 (about 150 s with the head under water, the feet on the floor of a hole beside a cave of water)
// is replayed from the ticks (every 0.5 s, coordinates moved to small numbers: fixtures/continue/dig/waterHoleTicks1130.json); the dash across a lake at 18:55:40 to 54 (54 m in 13.5 s) is
// the case that must not start it. The way out itself is tried in a small copy of the hole (handsSim, real client physics).
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

type Rows = Array<[number, number, number, number, number, number, number]>;
type HandRows = Array<[number, number, string]>;
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/continue/dig/waterHoleTicks1130.json', import.meta.url)), 'utf8')) as { hole: Rows; dash: Rows; handsHole: HandRows; handsDash: HandRows };
/** The hand that ran at `t` in the shoot's own record of hands ('' when none ran): what was being tried while the body stood in the hole. */
const handAt = (hands: HandRows, t: number) => hands.find(([from, to]) => t >= from && t < to)?.[2] ?? '';
const sampleOf = (row: Rows[number], hands: HandRows, extra: Partial<HoleSample> = {}): HoleSample => ({ t: row[0], x: row[1], y: row[2], z: row[3], onGround: row[4] === 1, headWet: row[5] === 1, feetWet: row[6] === 1, digging: false, hand: handAt(hands, row[0]), flowing: false, ...extra });
const firstStart = (rows: Rows, oxygen = 20, extra: Partial<HoleSample> = {}, held = false, hands: HandRows = rows === fixture.dash ? fixture.handsDash : fixture.handsHole): number | null => {
  const watch = new WaterHoleWatch();
  for (const row of rows) if (watch.observe(sampleOf(row, hands, extra), oxygen, held).start) return row[0];
  return null;
};

describe('when it starts (the 11/29 ticks)', () => {
  it('the 150 s in the hole at 16:24: it starts within 10 s of the first sample (the exit is then tried)', () => {
    const at = firstStart(fixture.hole);
    expect(at).not.toBeNull();
    expect(fixture.handsHole.some(([from, to, hand]) => hand === 'go' && from <= at! && at! < to)).toBe(true);   // a go was running when it started (16:24: go, mine, go, then the planner's short hands)
    expect(at!).toBeLessThanOrEqual(10_000);
    expect(at!).toBeGreaterThanOrEqual(7_000);
  });
  it('the air going (under 14 of 20): the window is 4 s, so it starts earlier', () => {
    const low = firstStart(fixture.hole, 10)!;
    expect(low).toBeLessThan(firstStart(fixture.hole)!);
    expect(low).toBeLessThanOrEqual(6_000);
  });
  it('the dash across a lake at 18:55 (54 m in 13.5 s, head under water part of the way) does not start it', () => {
    expect(firstStart(fixture.dash)).toBeNull();
    expect(Math.hypot(fixture.dash.at(-1)![1] - fixture.dash[0][1], fixture.dash.at(-1)![3] - fixture.dash[0][3])).toBeGreaterThan(20);
  });
  it('digging in the water (an ore beside a pond) and a hand put in the water on purpose do not start it', () => {
    expect(firstStart(fixture.hole, 20, { digging: true })).toBeNull();
    expect(firstStart(fixture.hole, 20, {}, true)).toBeNull();
  });
  it('a body that is dry or has not touched the floor with its head under water does not start it', () => {
    expect(firstStart(fixture.hole, 20, { headWet: false, feetWet: false })).toBeNull();
    expect(firstStart(fixture.hole, 20, { onGround: false })).toBeNull();
  });
  it('after an attempt the next one waits (6 s) and the samples start again', () => {
    const watch = new WaterHoleWatch();
    let first = -1;
    for (const row of fixture.hole) {
      const decision = watch.observe(sampleOf(row, fixture.handsHole), 20, false);
      if (decision.start && first < 0) { first = row[0]; watch.attempted(row[0]); }
      else if (decision.start) expect(row[0] - first).toBeGreaterThanOrEqual(6_000);
    }
    expect(first).toBeGreaterThan(0);
  });
});

describe('when it does not start (the review: standing in water is not being stuck)', () => {
  it('the 16:24 ticks with no hand running at all (the planner is thinking): it does not start', () => {
    expect(firstStart(fixture.hole, 20, {}, false, [])).toBeNull();
  });
  it('hands that do not walk or dig (wait, look) do not count as working at getting on', () => {
    const waiting: HandRows = [[0, 200_000, 'wait']];
    expect(firstStart(fixture.hole, 20, {}, false, waiting)).toBeNull();
  });
  it('no hand running but the water at the feet is a flow that keeps pushing: it starts', () => {
    expect(firstStart(fixture.hole, 20, { flowing: true }, false, [])).not.toBeNull();
  });
  it('another owner has the body (held: a fight of the head, a fort, a reflex that holds): it does not start', () => {
    expect(firstStart(fixture.hole, 20, {}, true)).toBeNull();
  });
  it('after a failed attempt the next waits 30 s, then 60 s, then 120 s (never more); one that got the body out puts it back to 6 s', () => {
    // A body that stays put in a hole under a go: one sample every 500 ms.
    const stuckAt = (t: number): HoleSample => ({ t, x: 0, y: 9, z: 0, onGround: true, headWet: true, feetWet: false, digging: false, hand: 'go', flowing: false });
    const run = (watch: WaterHoleWatch, from: { t: number }) => { for (;;) { from.t += 500; if (watch.observe(stuckAt(from.t), 20, false).start) return from.t; } };
    const watch = new WaterHoleWatch();
    const clock = { t: 0 };
    let previous = run(watch, clock);
    watch.attempted(previous); watch.finished(false, previous);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const at = run(watch, clock);
      waits.push(at - previous);
      watch.attempted(at); watch.finished(false, at);
      previous = at;
    }
    expect(waits.map(ms => Math.round(ms / 1000))).toEqual([30, 60, 120, 120]);
    const fresh = new WaterHoleWatch();
    const clock2 = { t: 0 };
    const first = run(fresh, clock2); fresh.attempted(first); fresh.finished(false, first);
    const second = run(fresh, clock2); fresh.attempted(second); fresh.finished(true, second);   // out this time
    const third = run(fresh, clock2);
    expect(second - first).toBeGreaterThanOrEqual(30_000);
    expect(third - second).toBeGreaterThanOrEqual(6_000);
    expect(third - second).toBeLessThanOrEqual(8_500);
  });
});

describe('an exit that another owner cut off is not a failed exit (11/30, the second review)', () => {
  const stuckAt = (t: number): HoleSample => ({ t, x: 0, y: 9, z: 0, onGround: true, headWet: true, feetWet: false, digging: false, hand: 'go', flowing: false });
  const nextStart = (watch: WaterHoleWatch, clock: { t: number }) => { for (;;) { clock.t += 500; if (watch.observe(stuckAt(clock.t), 20, false).start) return clock.t; } };
  it('a cut leaves the wait as it was (6 s), and after a failed one (30 s) it stays at 30 s, never 60 s', () => {
    const watch = new WaterHoleWatch();
    const clock = { t: 0 };
    const first = nextStart(watch, clock);
    watch.attempted(first); watch.finished('cut', first);
    const second = nextStart(watch, clock);
    expect(second - first).toBeGreaterThanOrEqual(6_000);
    expect(second - first).toBeLessThanOrEqual(8_500);
    watch.attempted(second); watch.finished(false, second);   // a real failure: 30 s
    const third = nextStart(watch, clock);
    expect(third - second).toBeGreaterThanOrEqual(30_000);
    watch.attempted(third); watch.finished('cut', third);      // cut again: still 30 s, not 60 s
    const fourth = nextStart(watch, clock);
    expect(fourth - third).toBeGreaterThanOrEqual(30_000);
    expect(fourth - third).toBeLessThan(40_000);
  });
  it('through the reflex's own call: a stop by the signal (a stronger reflex took the body) is a cut, and the keys it held are let go of', async () => {
    const sim = sim0([PICK, { name: 'cobblestone', count: 5 }]);
    (sim.bot as { actHandNow?: string }).actHandNow = 'go';
    const controller = new AbortController();
    setTimeout(() => controller.abort('a stronger reflex'), 500);
    const result = await drive(sim, runWaterHoleExit(sim.bot, sim.bot, controller.signal));
    expect(result.success).toBe(false);
    expect(sim.control.jump).toBe(false);
    expect(sim.control.forward).toBe(false);
  });
});

describe('the hand is given back at the end of the exit', () => {
  const holding = (items: Stack[], name: string) => {
    const sim = sim0(items);
    const item = sim.items.find((entry: { name: string }) => entry.name === name);
    sim.bot.heldItem = item;
    return sim;
  };
  it('a sword in hand before: after the block is laid (or the wall dug) the sword is in hand again', async () => {
    const sim = holding([PICK, { name: 'iron_sword', count: 1 }, { name: 'cobblestone', count: 5 }], 'iron_sword');
    const result = await drive(sim, exitWaterHole(sim.bot));
    expect(result.ok).toBe(true);
    expect(sim.bot.heldItem?.name).toBe('iron_sword');
    expect(sim.bot.placedBlocks.length + sim.bot.dugBlocks.length).toBeGreaterThan(0);
  });
  it('the exit that gives up (the air going) puts the sword back too', async () => {
    const sim = holding([PICK, { name: 'iron_sword', count: 1 }, { name: 'cobblestone', count: 5 }], 'iron_sword');
    (sim.bot as { oxygenLevel?: number }).oxygenLevel = 3;
    const result = await drive(sim, exitWaterHole(sim.bot));
    expect(result.ok).toBe(false);
    expect(sim.bot.heldItem?.name).toBe('iron_sword');
  });
  it('an exit cut by another owner leaves the hand to that owner (what was in hand then stays)', async () => {
    const sim = holding([PICK, { name: 'iron_sword', count: 1 }, { name: 'cobblestone', count: 5 }], 'iron_sword');
    const controller = new AbortController();
    setTimeout(() => controller.abort('a stronger reflex'), 700);
    const result = await drive(sim, exitWaterHole(sim.bot, { signal: controller.signal }));
    expect(result.ok).toBe(false);
    expect(sim.bot.heldItem?.name).toBe('cobblestone');
  });
});

describe('the records are of the body, not of a motor port (the port is made again for every action)', () => {
  it('createMotorPort(bot) twice gives two ports; the window filled through one, the other and the native body is one record, and it starts', async () => {
    const holeSim = makeHandsSim(holeGround(), { start: [0.5, 49, 0.5], items: [PICK] });
    const first = createMotorPort(holeSim.bot), second = createMotorPort(holeSim.bot);
    expect(first).not.toBe(second);
    expect(nativeActionHost(first)).toBe(holeSim.bot);
    (holeSim.bot as { actHandNow?: string }).actHandNow = 'go';
    const callers = [first, second, holeSim.bot];
    let startedAt = -1;
    for (let t = 0, i = 0; t <= 14_000 && startedAt < 0; t += 500, i++) {
      for (let k = 0; k < 10; k++) holeSim.tick();
      if (waterHoleExitWanted(callers[i % 3], t, false).start) startedAt = t;
    }
    expect(startedAt).toBeGreaterThanOrEqual(7_000);
    expect(startedAt).toBeLessThanOrEqual(14_000);
  });
});

/** A hole one block wide in rock, two blocks of water over its floor, air over the water up to y=60 (the shape of 16:24: the floor, the water, the air). */
const holeGround = (extra: Array<(x: number, y: number, z: number) => string | undefined> = []): Ground => (x, y, z) => {
  for (const layer of extra) { const name = layer(x, y, z); if (name !== undefined) return name; }
  if (x === 0 && z === 0 && y >= 49 && y <= 60) return y <= 50 ? 'water' : 'air';
  if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
  return y < 70 ? 'stone' : 'air';
};
const PICK: Stack = { name: 'iron_pickaxe', count: 1 };
const sim0 = (items: Stack[], ground: Ground = holeGround()): HandsSim => makeHandsSim(ground, { start: [0.5, 49, 0.5], items });
async function drive<T>(sim: HandsSim, promise: Promise<T>, maxMs = 120_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

describe('the way out (a copy of the hole)', () => {
  it('the water\'s top over the body', () => {
    const sim = sim0([PICK]);
    expect(waterTopOver(sim.bot, feetCell(sim.bot)!)).toBe(50);
  });
  it('a block in the pack: one is laid in the column at the water\'s top while the body floats over it, and the body stands on it, dry', async () => {
    const sim = sim0([PICK, { name: 'cobblestone', count: 5 }]);
    const began = Date.now();
    const result = await drive(sim, exitWaterHole(sim.bot));
    expect(result.ok).toBe(true);
    expect(Date.now() - began).toBeLessThanOrEqual(20_000);
    expect(feetCell(sim.bot)!.y).toBeGreaterThanOrEqual(51);
    expect(sim.bot.placedBlocks.length + sim.bot.dugBlocks.length).toBeGreaterThan(0);
  });
  it('no block in the pack: the wall at the water\'s height is dug for a foothold (two cells) and the body steps onto it', async () => {
    const sim = sim0([PICK]);
    const began = Date.now();
    const result = await drive(sim, exitWaterHole(sim.bot));
    expect(result.ok).toBe(true);
    expect(result.digs).toBe(2);
    expect(Date.now() - began).toBeLessThanOrEqual(20_000);
    expect(feetCell(sim.bot)!.y).toBeGreaterThanOrEqual(51);
    expect(result.text).toContain('壁を 2 マス掘って足場にした');
  });
  it('the whole chain from the stuck body: the ticker starts it after the window and it is out within 20 s of the body getting stuck', async () => {
    const sim = sim0([PICK, { name: 'cobblestone', count: 5 }]);
    (sim.bot as { actHandNow?: string }).actHandNow = 'go';   // a go is running and does not get on
    const began = Date.now();
    const promise = (async () => {
      for (;;) {
        const result = await maybeExitWaterHole(sim.bot, { now: Date.now() });
        if (result) return { result, at: Date.now() - began };
        await new Promise<void>(resolve => setTimeout(resolve, 50));
      }
    })();
    const out = await drive(sim, promise);
    expect(out.result.ok).toBe(true);
    expect(out.at).toBeGreaterThanOrEqual(7_000);
    expect(out.at).toBeLessThanOrEqual(20_000);
  });
  it('a body in the water on purpose (a fight) is left alone', async () => {
    const sim = sim0([PICK]);
    (sim.bot as { actHandNow?: string }).actHandNow = 'fight';
    let any = null;
    for (let t = 0; t < 15_000; t += 50) { any = any ?? await maybeExitWaterHole(sim.bot, { now: Date.now() }); sim.tick(); await vi.advanceTimersByTimeAsync(50); }
    expect(any).toBeNull();
  });
  it('the air going (3 of 20): the exit lets go at once for the breathing reflex, with no block laid and no wall dug', async () => {
    const sim = sim0([PICK, { name: 'cobblestone', count: 5 }]);
    (sim.bot as { oxygenLevel?: number }).oxygenLevel = 3;
    const result = await drive(sim, exitWaterHole(sim.bot));
    expect(result.ok).toBe(false);
    expect(result.text).toContain('呼吸・退避に任せた');
    expect(sim.bot.placedBlocks.length + sim.bot.dugBlocks.length).toBe(0);
  });
  it('health under 8, or lower than it was at the start: the exit lets go', async () => {
    const low = sim0([PICK]);
    (low.bot as { health?: number }).health = 6;
    const lowResult = await drive(low, exitWaterHole(low.bot));
    expect(lowResult.ok).toBe(false);
    expect(lowResult.text).toContain('呼吸・退避に任せた');
    const hurt = sim0([PICK]);
    (hurt.bot as { health?: number }).health = 20;
    const running = exitWaterHole(hurt.bot);
    setTimeout(() => { (hurt.bot as { health?: number }).health = 17; }, 600);
    const hurtResult = await drive(hurt, running);
    expect(hurtResult.ok).toBe(false);
    expect(hurtResult.text).toContain('呼吸・退避に任せた');
  });
  it('a rock roof over the water: no surface to rise to, no block laid in the column, and the whole exit is over within its 10 s', async () => {
    const roofed = (x: number, y: number, z: number) => (x === 0 && z === 0 && y >= 51 && y <= 60 ? 'stone' : undefined);
    const sim = sim0([PICK, { name: 'cobblestone', count: 5 }], holeGround([roofed]));
    const began = Date.now();
    const result = await drive(sim, exitWaterHole(sim.bot));
    expect(Date.now() - began).toBeLessThanOrEqual(HOLE_EXIT_BUDGET_MS + 500);
    expect(sim.bot.placedBlocks.length).toBe(0);
    expect(result.text).toContain('水の穴から出る');
  });
  it('a wall of planks, glass or stone bricks is not dug for a foothold (a well or pool of people); a wall of stone is', () => {
    const cells = new Map<string, string>();
    const set = (x: number, y: number, z: number, name: string) => cells.set(`${x},${y},${z}`, name);
    const bot = { blockAt: (p: { x: number; y: number; z: number }) => { const name = cells.get(`${p.x},${p.y},${p.z}`) ?? 'stone'; return { name, boundingBox: name === 'air' || name === 'water' ? 'empty' : 'block', diggable: true }; } };
    for (let y = 49; y <= 50; y++) set(0, y, 0, 'water');
    set(0, 51, 0, 'air');
    set(0, 51, -1, 'oak_planks'); set(0, 52, -1, 'oak_planks');
    set(1, 51, 0, 'glass'); set(1, 52, 0, 'glass');
    set(0, 51, 1, 'stone_bricks'); set(0, 52, 1, 'stone_bricks');
    const towards = exitCandidates(bot, { x: 0, y: 49, z: 0 }, 50, true).map(candidate => candidate.toward.join(','));
    expect(towards).toEqual(['-1,0']);   // only the west wall, plain stone
  });
  it('a wall with lava beside it or water over it is not a foothold; a wall with no floor at the water\'s height needs a block', () => {
    const cells = new Map<string, string>();
    const set = (x: number, y: number, z: number, name: string) => cells.set(`${x},${y},${z}`, name);
    const bot = { blockAt: (p: { x: number; y: number; z: number }) => { const name = cells.get(`${p.x},${p.y},${p.z}`) ?? 'stone'; return { name, boundingBox: name === 'air' || name === 'water' || name === 'lava' ? 'empty' : 'block', diggable: true }; } };
    for (let y = 49; y <= 50; y++) set(0, y, 0, 'water');
    set(0, 51, 0, 'air');
    // north: lava beside the stand cell; east: no floor (air at the water's height); south and west: plain rock
    set(-1, 51, -1, 'lava');
    set(1, 50, 0, 'air');
    const withBlock = exitCandidates(bot, { x: 0, y: 49, z: 0 }, 50, true).map(candidate => candidate.toward.join(','));
    expect(withBlock).not.toContain('0,-1');
    expect(withBlock).toContain('1,0');
    expect(exitCandidates(bot, { x: 0, y: 49, z: 0 }, 50, false).map(candidate => candidate.toward.join(','))).not.toContain('1,0');
    const sorted = exitCandidates(bot, { x: 0, y: 49, z: 0 }, 50, true);
    expect(sorted.at(-1)!.lay).toBe(true);
  });
});
