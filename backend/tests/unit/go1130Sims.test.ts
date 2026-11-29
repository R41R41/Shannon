import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim, type Stack } from '../helpers/physicsBody.js';
import { go, type GoArgs } from '../../src/services/minebot/utils/primitives/go.js';
import type { StepContext, StepOutcome } from '../../src/services/minebot/utils/primitives/common.js';

// 11/30: the 11/29 shoot's go failures, in the small worlds of tests/helpers/physicsBody (the real client physics and the real route search and executor).
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const R = 40;
const flat: Ground = (x, y, z) => (Math.abs(x) > R || Math.abs(z) > R ? null : y < FLOOR ? 'stone' : 'air');
type Layer = (x: number, y: number, z: number) => string | null | undefined;
const over = (base: Ground, ...layers: Layer[]): Ground => (x, y, z) => {
  for (const layer of layers) { const name = layer(x, y, z); if (name !== undefined) return name; }
  return base(x, y, z);
};
const box = (name: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Layer => (x, y, z) =>
  (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1 ? name : undefined);
const ctxOf = (sim: Sim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 900_000, facing: 'north', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 400_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
const run = (sim: Sim, args: Omit<GoArgs, 'goals'>, to = { x: 8, y: FLOOR, z: 0 }): Promise<StepOutcome> => go(ctxOf(sim), { goals: [to], ...args });
const PICK: Stack = { name: 'stone_pickaxe', count: 1 };

describe('limits: a way a few cells over is walked, a way far over is walked as far as the limit reaches', () => {
  it('a wall that needs 6 digs with maxDig 3 (3 short): the limit is widened, the go arrives, and the line says how much', async () => {
    const wall = over(flat, box('stone', 3, 5, FLOOR, FLOOR + 6, -R - 1, R + 1));
    const sim = makeSim(wall, { items: [PICK] });
    const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 3, routeOk: true }));
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toMatch(/上限を自動で延ばした: 掘 \+\d+（3→\d+）/u);
    expect(sim.bot.dugBlocks.length).toBeGreaterThan(3);
  });

  it('the same wall for a go the body calls inside another action (no routeOk): its small limit is its own, and is not widened', async () => {
    const wall = over(flat, box('stone', 3, 5, FLOOR, FLOOR + 6, -R - 1, R + 1));
    const sim = makeSim(wall, { items: [PICK] });
    const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 3 }));
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('limit_dig');
    expect(outcome.text).not.toContain('上限を自動で延ばした');
    expect(sim.bot.dugBlocks.length).toBeLessThanOrEqual(3);
  });

  it('a wall of 21 columns with maxDig 3: not widened (far over), the body walks up to the wall and the limit_dig line says so', async () => {
    const wall = over(flat, box('stone', 10, 30, FLOOR, FLOOR + 6, -R - 1, R + 1));
    const sim = makeSim(wall, { items: [PICK] });
    const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 3 }, { x: 36, y: FLOOR, z: 0 }));
    expect(outcome.reason).toBe('limit_dig');
    expect(outcome.text).toContain('上限の範囲の');
    expect(outcome.text).not.toContain('上限を自動で延ばした');
    expect(sim.bot.dugBlocks.length).toBeLessThanOrEqual(3);
    expect(sim.bot.entity.position.x).toBeGreaterThan(6);
  });
});

describe('a fortress corridor with a wither skeleton in sight (run 62 and the 11/29 shoot)', () => {
  // A corridor three wide along z, walls at x=+-2, floor y=FLOOR-1 of nether bricks, a ceiling at FLOOR+3; netherrack all round it.
  const corridor: Ground = (x, y, z) => {
    if (Math.abs(x) > 12 || z > 6 || z < -40) return null;
    if (y > FLOOR + 3 || y < FLOOR - 4) return y < FLOOR - 4 ? 'netherrack' : 'air';
    if (Math.abs(x) <= 1 && z <= 3 && y >= FLOOR && y <= FLOOR + 2) return 'air';
    if (Math.abs(x) <= 2 && z <= 3 && y === FLOOR - 1) return 'nether_bricks';
    return 'netherrack';
  };
  const netherSim = (): Sim => { const sim = makeSim(corridor, { start: [0.5, FLOOR, 2.5], items: [PICK, { name: 'cobblestone', count: 64 }] }); sim.bot.game.dimension = 'the_nether'; return sim; };
  for (const wither of [false, true]) {
    it(`${wither ? 'with' : 'without'} a wither skeleton in sight: the corridor of 20 is walked on its floor, nothing laid, little dug`, async () => {
      const sim = netherSim();
      if (wither) sim.bot.entities = { 7: { id: 7, name: 'wither_skeleton', type: 'hostile', position: { x: 0.5, y: FLOOR, z: -30.5 } } } as never;
      const outcome = await drive(sim, run(sim, { canDig: ['netherrack'], canPlace: ['cobblestone'], maxDig: 10, maxPlace: 10 }, { x: 0, y: FLOOR, z: -18 }));
      expect(outcome.ok).toBe(true);
      expect(sim.bot.placedBlocks).toEqual([]);
      expect(sim.bot.dugBlocks.length).toBeLessThanOrEqual(2);
    });
  }
});

describe('the route search: the far weight, and the standard search after a time-out', () => {
  const firstGoal = (sim: Sim) => {
    const seen: any[] = [];
    const real = sim.bot.pathfinder.getPathFromTo;
    sim.bot.pathfinder.getPathFromTo = function* (this: unknown, movements: unknown, start: unknown, goal: any, options: unknown) {
      seen.push(goal);
      yield* real.call(this, movements, start, goal, options);
    } as never;
    return seen;
  };
  const plain = (sim: Sim, x: number) => { void sim; return x; };
  it('weights the guess by 1.5 for a place over 30 m with nothing hostile near, and not for a near one or with a hostile within 20 m', async () => {
    const node = { x: 0, y: FLOOR, z: 0 };
    const far = makeSim(flat, { start: [0.5, FLOOR, 0.5] });
    const farSeen = firstGoal(far);
    await drive(far, run(far, { seconds: 20 }, { x: 38, y: FLOOR, z: 0 }));
    const farRatio = farSeen[0].heuristic(node) / Math.hypot(38 - 0, 0, 0);
    expect(farRatio).toBeCloseTo(1.5, 1);
    const near = makeSim(flat, { start: [0.5, FLOOR, 0.5] });
    const nearSeen = firstGoal(near);
    await drive(near, run(near, { seconds: 20 }, { x: 20, y: FLOOR, z: 0 }));
    expect(nearSeen[0].heuristic(node) / Math.hypot(20, 0, 0)).toBeCloseTo(1, 1);
    const hostile = makeSim(flat, { start: [0.5, FLOOR, 0.5] });
    hostile.bot.entities = { 3: { id: 3, name: 'zombie', type: 'hostile', position: { x: 5, y: FLOOR, z: 5 } } } as never;
    const hostileSeen = firstGoal(hostile);
    await drive(hostile, run(hostile, { seconds: 20 }, { x: 38, y: FLOOR, z: 0 }));
    expect(hostileSeen[0].heuristic(node) / Math.hypot(38, 0, 0)).toBeCloseTo(1, 1);
    void plain;
  });

  it('q521: the first search that runs out of its time hands the walk to the standard search, which arrives', async () => {
    const sim = makeSim(flat, { start: [0.5, FLOOR, 0.5] });
    const real = sim.bot.pathfinder.getPathFromTo;
    let calls = 0;
    sim.bot.pathfinder.getPathFromTo = function* (this: unknown, movements: unknown, start: unknown, goal: unknown, options: unknown) {
      calls++;
      if (calls === 1) { yield { result: { status: 'timeout', path: [], visitedNodes: 3076 } }; return; }
      yield* real.call(this, movements, start, goal, options);
    } as never;
    const outcome = await drive(sim, run(sim, { seconds: 30 }, { x: 10, y: FLOOR, z: 0 }));
    expect(outcome.ok).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(Math.floor(sim.bot.entity.position.x)).toBe(10);
  });
});
