import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim, type Stack } from '../helpers/physicsBody.js';
import { go, type GoArgs } from '../../src/services/minebot/utils/primitives/go.js';
import { lastNodeWithin, lastSteadyNode } from '../../src/services/minebot/utils/goBudget.js';
import type { StepContext, StepOutcome } from '../../src/services/minebot/utils/primitives/common.js';
import { LINE_MAX } from '../../src/services/minebot/utils/actReport.js';

// 11/30: where a go that is stopped by a dig or place limit leaves the body: on a floor that was there, not on the edge of a drop or out on a bridge it laid, and the same go sent again goes on.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const R = 40;
const flat: Ground = (x, y, z) => (Math.abs(x) > R || Math.abs(z) > R ? null : y < FLOOR ? 'stone' : 'air');
type Layer = (x: number, y: number, z: number) => string | null | undefined;
const over = (base: Ground, ...layers: Layer[]): Ground => (x, y, z) => { for (const layer of layers) { const name = layer(x, y, z); if (name !== undefined) return name; } return base(x, y, z); };
const box = (name: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Layer => (x, y, z) => (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1 ? name : undefined);
const ctxOf = (sim: Sim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 900_000, facing: 'north', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 400_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
const run = (sim: Sim, args: Omit<GoArgs, 'goals'>, to = { x: 38, y: FLOOR, z: 0 }): Promise<StepOutcome> => go(ctxOf(sim), { goals: [to], ...args });
const PICK: Stack = { name: 'stone_pickaxe', count: 1 };
const COBBLE: Stack = { name: 'cobblestone', count: 64 };

describe('lastSteadyNode', () => {
  const nodes = [0, 1, 2, 3, 4, 5, 6, 7];
  it('is the last node within the limit when that one is steady', () => {
    expect(lastSteadyNode(nodes, 5, () => true)).toBe(5);
  });
  it('steps back from the last node within the limit to the first steady one', () => {
    expect(lastSteadyNode(nodes, 6, node => node <= 2)).toBe(2);
  });
  it('says none when nothing back to the first node is steady (the limit\'s old stop is given instead)', () => {
    expect(lastSteadyNode(nodes, 6, () => false)).toBe(-1);
    expect(lastSteadyNode([], 0, () => true)).toBe(-1);
  });
  it('never looks past the way\'s end, and the limit\'s index stays what lastNodeWithin says', () => {
    expect(lastSteadyNode(nodes, 99, node => node === 7)).toBe(7);
    const path = [{ toPlace: [1] }, { toPlace: [1] }, { toPlace: [1] }, { toPlace: [1] }, { toPlace: [1] }];
    expect(lastNodeWithin(path, 0, 0, 40, 3)).toBe(2);
  });
});

describe('a place limit over a gap', () => {
  // A gap 20 wide across the whole ground (air from y 40 up), the far side beyond it; cobblestone in the pack, a limit of 4.
  const gap = over(flat, box('air', 10, 29, 40, FLOOR + 6, -R - 1, R + 1));

  it('leaves the body on the near side on a floor that was there, not at the edge and not out on a bridge', async () => {
    const sim = makeSim(gap, { items: [COBBLE] });
    const outcome = await drive(sim, run(sim, { canPlace: ['cobblestone'], maxPlace: 4 }));
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('limit_place');
    const at = sim.bot.entity.position;
    expect(at.x).toBeGreaterThan(3);
    expect(Math.floor(at.x)).toBeLessThanOrEqual(8); // the cell at 9 is the edge of the gap
    expect(sim.nameAt(Math.floor(at.x), FLOOR - 1, Math.floor(at.z))).toBe('stone');
    expect(sim.bot.placedBlocks.length).toBe(0);
    expect(outcome.text).toContain('上限の範囲の');
  });

  it('sent again it stays where it is (no walking back and forth) and gives the same reason', async () => {
    const sim = makeSim(gap, { items: [COBBLE] });
    await drive(sim, run(sim, { canPlace: ['cobblestone'], maxPlace: 4 }));
    const first = sim.bot.entity.position.x;
    const again = await drive(sim, run(sim, { canPlace: ['cobblestone'], maxPlace: 4 }));
    expect(again.reason).toBe('limit_place');
    expect(Math.abs(sim.bot.entity.position.x - first)).toBeLessThan(1.5);
    expect(sim.bot.placedBlocks.length).toBe(0);
  });
});

describe('a dig limit in a wall', () => {
  const wall = over(flat, box('stone', 10, 30, FLOOR, FLOOR + 6, -R - 1, R + 1));

  it('sent again from where it stopped it goes on, and every call ends nearer the place than the one before', async () => {
    const sim = makeSim(wall, { items: [PICK] });
    const reached: number[] = [];
    for (let call = 0; call < 3; call++) {
      const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 8 }, { x: 36, y: FLOOR, z: 0 }));
      reached.push(sim.bot.entity.position.x);
      if (outcome.ok) break;
      expect(outcome.reason).toBe('limit_dig');
    }
    expect(reached.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < reached.length; i++) expect(reached[i]).toBeGreaterThan(reached[i - 1]! + 0.9);
  });
});

describe('the line of a stop that has the heights put before it', () => {
  it('keeps the reason and what to do next within the limit of a stopped line, with the height words first', async () => {
    const thick = over(flat, box('stone', 10, 30, FLOOR, FLOOR + 6, -R - 1, R + 1));
    const sim = makeSim(thick, { items: [PICK] });
    // The place is given with x and z only: the body fills in the height (its words go first in the line).
    const outcome = await drive(sim, go(ctxOf(sim), { goals: [{ x: 36, z: 0 }], canDig: ['stone'], maxDig: 3 }));
    expect(outcome.reason).toBe('limit_dig');
    expect(outcome.text.length).toBeLessThanOrEqual(LINE_MAX);
    expect(outcome.text).not.toMatch(/…$/u);
    expect(outcome.text.startsWith('(36,0) の高さは y=')).toBe(true);
    expect(outcome.text).toContain('go 止まった limit_dig');
    // The next step is in the line too (maxDig on the way up, the surface's own hint at the surface): more than the reason.
    expect(outcome.text.length).toBeGreaterThan(60);
  });
});
