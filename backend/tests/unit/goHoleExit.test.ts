import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim, type Stack } from '../helpers/physicsBody.js';
import { go, type GoArgs } from '../../src/services/minebot/utils/primitives/go.js';
import { inHole } from '../../src/services/minebot/utils/primitives/holeExit.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// A body at the bottom of a 1x1 hole, held by the limit of digs: it climbs out by itself (a cheap block from the pack, no canPlace), the climb
// is not counted in the way's limits, it is tried once a go, and a hole that can be walked out of is no hole. Real client physics (tests/helpers/physicsBody).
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
const ctxOf = (sim: Sim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'north', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 240_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
const PICK: Stack = { name: 'stone_pickaxe', count: 1 };
const DIRT = (count: number): Stack => ({ name: 'dirt', count });
const run = (sim: Sim, args: Omit<GoArgs, 'goals'>, to = { x: 8, y: FLOOR, z: 0 }) => go(ctxOf(sim), { goals: [to], ...args });
/** A 1x1 shaft at (0, 60..63, 0) in stone, open to the sky; the body stands at its bottom. */
const shaft = over(flat, box('air', 0, 0, 60, 63, 0, 0));
// 11/30 (B1): a way a few cells over the dig limit is dug with the limit widened, so a shaft of 4 is dug out of; the climb with blocks is for a way far over the limit: a shaft 6 deep (the stair out is a dozen cells or more).
const DEEP = 58;
const deepShaft = over(flat, box('air', 0, 0, DEEP, 63, 0, 0));

describe('go: out of a hole held by the limit of digs', () => {
  it('(a) climbs out with a block of the pack (no canPlace), then goes on and arrives', async () => {
    const sim = makeSim(deepShaft, { start: [0.5, DEEP, 0.5], items: [PICK, DIRT(16)] });
    const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 1 }));
    expect(outcome.ok).toBe(true);
    expect(Math.floor(sim.bot.entity.position.y)).toBeGreaterThanOrEqual(FLOOR);
    expect(sim.bot.placedBlocks.length).toBeGreaterThanOrEqual(4);
    // The climb is not in the way's counts.
    expect(outcome.text).toMatch(/・掘 0・置 0・/u);
  });

  it('(c) with nothing to lay says so, and leaves the stop as it was', async () => {
    const sim = makeSim(deepShaft, { start: [0.5, DEEP, 0.5], items: [PICK] });
    const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 1 }));
    expect(outcome.reason).toBe('limit_dig');
    expect(outcome.text).toContain('積める物が無い');
    expect(sim.bot.placedBlocks).toEqual([]);
  });

  it('(d)(e) is tried once a go and keeps the count of the way: a far place still over the limit says the climb was made', async () => {
    const wall = over(deepShaft, box('stone', 4, 6, FLOOR, FLOOR + 5, -8, 8));
    const sim = makeSim(wall, { start: [0.5, DEEP, 0.5], items: [PICK, DIRT(40)] });
    const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 1 }, { x: 12, y: FLOOR, z: 0 }));
    expect(outcome.text).toContain('穴の底だったので');
    // Laid once for the climb (6 to 8 levels), not again on a second limit_dig.
    expect(sim.bot.placedBlocks.length).toBeLessThanOrEqual(10);
    expect(outcome.text).toMatch(/・掘 \d+・置 0・/u);
  });
});

describe('go: wet pit and dry shaft dug on purpose', () => {
  it('(f) a pit with water in it is climbed out of, and the note says how many were laid and dug', async () => {
    // A wall of stone beyond the pit keeps the way over the dig limit before the climb (the stair out of the pit and the wall), and a few cells over it after.
    const wet = over(shaft, box('water', 0, 0, 60, 62, 0, 0), box('stone', 4, 6, FLOOR, FLOOR + 5, -8, 8));
    const sim = makeSim(wet, { start: [0.5, 60, 0.5], items: [PICK, DIRT(20)] });
    expect(inHole(sim.bot)).toMatchObject({ wet: true });
    const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 1 }));
    expect(outcome.ok).toBe(true);
    expect(Math.floor(sim.bot.entity.position.y)).toBeGreaterThanOrEqual(FLOOR);
    expect(sim.bot.placedBlocks.length).toBeGreaterThanOrEqual(1);
  });

  it('(g) a dry shaft with the goal under the feet is not climbed out of', async () => {
    const deep = over(flat, box('air', 0, 0, 60, 63, 0, 0));
    const sim = makeSim(deep, { start: [0.5, 63, 0.5], items: [PICK, DIRT(12)] });
    const outcome = await drive(sim, run(sim, { canDig: ['stone'], maxDig: 1 }, { x: 0, y: 40, z: 6 }));
    expect(outcome.ok).toBe(false);
    expect(sim.bot.placedBlocks).toEqual([]);
    expect(Math.floor(sim.bot.entity.position.y)).toBeLessThan(FLOOR);
  });
});

describe('inHole', () => {
  it('(b) is a hole for a 1x1 shaft and not for a room that can be walked out of', () => {
    const sim = makeSim(shaft, { start: [0.5, 60, 0.5], items: [DIRT(2)] });
    const reading = inHole(sim.bot);
    expect(reading).toMatchObject({ toY: FLOOR, levels: 4, roofDigs: 0 });
    const room = over(flat, box('air', -2, 2, 60, 63, -2, 2));
    expect(inHole(makeSim(room, { start: [0.5, 60, 0.5] }).bot)).toBeNull();
    const step = over(flat, box('air', 0, 0, 60, 63, 0, 0), box('air', 1, 1, 61, 61, 0, 0), box('air', 1, 1, 62, 62, 0, 0));
    expect(inHole(makeSim(step, { start: [0.5, 60, 0.5] }).bot)).toBeNull();
  });

  it('counts a roof of earth to dig, and refuses a roof of ore', () => {
    const roofed = over(shaft, box('dirt', 0, 0, 63, 63, 0, 0));
    expect(inHole(makeSim(roofed, { start: [0.5, 60, 0.5] }).bot)).toMatchObject({ roofDigs: 1 });
    const ore = over(shaft, box('diamond_ore', 0, 0, 63, 63, 0, 0));
    expect(inHole(makeSim(ore, { start: [0.5, 60, 0.5] }).bot)).toBeNull();
  });
});
