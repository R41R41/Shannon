import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { makeSim, type Ground, type Sim } from '../helpers/physicsBody.js';
import { go, type GoArgs } from '../../src/services/minebot/utils/primitives/go.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';
import { dipsBelowLine, dropsBelowGoLine, OVERWORLD_LINE_DROP_MAX_M, surfaceFirst, SURFACE_FIRST_HINT } from '../../src/services/minebot/utils/farLegs.js';

// The overworld's walk toward a place that is not loaded: the way the search found under it is not walked down into a cave when it dives below the line
// the go began on (the line is the go's, kept while the points go lower), and a dig limit under the ground far from a place at the surface says "vertical up first".
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const R = 40;
const flat: Ground = (x, y, z) => (Math.abs(x) > R || Math.abs(z) > R ? null : y < FLOOR ? 'stone' : 'air');
const ctxOf = (sim: Sim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'north', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, each?: () => void, maxMs = 240_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); each?.(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
/** A search that finds: `level` cells on the line at the start's height, then a dive to `diveY` (a cave under the way). It is asked again from wherever the body then stands. */
const diving = (sim: Sim, level: number, diveY: number, status = 'timeout') => {
  const asked: string[] = [];
  const original = sim.bot.pathfinder.getPathFromTo.bind(sim.bot.pathfinder);
  sim.bot.pathfinder.getPathFromTo = function* (m: unknown, from: Vec3, goal: any, options: unknown) {
    // Only a far goal (a place or a leg of the way to it) is answered with the dive; the short walks to a point of it are the real search's.
    if (!(Math.hypot(Number(goal?.x) - from.x, Number(goal?.z) - from.z) > 30)) { yield* (original as any)(m, from, goal, options); return; }
    const x0 = Math.floor(from.x), z0 = Math.floor(from.z), y0 = Math.floor(from.y);
    const path = [];
    for (let k = 1; k <= 20; k++) path.push({ x: x0 + k, y: k <= level ? y0 : diveY, z: z0 });
    asked.push(`${x0},${y0}`);
    yield { result: { status, path } };
  } as never;
  return asked;
};
const goTo = (sim: Sim, to: { x: number; y: number; z: number }, args: Partial<GoArgs> = {}) => go(ctxOf(sim), { goals: [to], ...args } as GoArgs);

describe('the go-fixed line (the pure measure)', () => {
  const start = { x: 380, y: 74, z: 470 };
  const aim = { x: 437, y: 64, z: 1311 };
  it('holds a point 25 m or more below the line from where the go began, and keeps the line there as the points go lower', () => {
    expect(OVERWORLD_LINE_DROP_MAX_M).toBe(25);
    // The record's search ends: 74 -> 42 -> 15 (the first is 32 below the line, the second 59).
    expect(dropsBelowGoLine(start, aim, { x: 388, y: 42, z: 459 })).toBe(true);
    expect(dropsBelowGoLine(start, aim, { x: 392, y: 15, z: 479 })).toBe(true);
    // A line that followed the body (what each next leg would do) lets a point 18 below the last one through; the go's does not.
    const moved = { x: 388, y: 42, z: 459 };
    expect(dropsBelowGoLine(moved, aim, { x: 392, y: 24, z: 479 })).toBe(false);
    expect(dropsBelowGoLine(start, aim, { x: 392, y: 24, z: 479 })).toBe(true);
    // A hill and a valley on the surface are the way: 20 below is not held.
    expect(dropsBelowGoLine(start, aim, { x: 400, y: 55, z: 560 })).toBe(false);
  });
  it('does not hold a go whose place is itself 25 or more below the start (a way down is asked for), nor a short way into a hole 13 deep', () => {
    expect(dropsBelowGoLine({ x: 0, y: 64, z: 0 }, { x: 300, y: 38, z: 0 }, { x: 150, y: 30, z: 0 })).toBe(false);
    expect(dropsBelowGoLine({ x: 0, y: 64, z: 0 }, { x: 12, y: 51, z: 0 }, { x: 11, y: 51, z: 0 })).toBe(false);
    expect(dropsBelowGoLine({ x: 0, y: 64, z: 0 }, { x: 12, y: 51, z: 0 }, { x: 6, y: 45, z: 0 })).toBe(false);
  });
  it('leaves the Nether measure as it was', () => {
    expect(dipsBelowLine({ x: 0, y: 71, z: 0 }, { x: 150, y: 46, z: 300 }, { x: 40, y: 40, z: 90 })).toBe(true);
    expect(dipsBelowLine({ x: 0, y: 71, z: 0 }, { x: 150, y: 46, z: 300 }, { x: 40, y: 60, z: 90 })).toBe(false);
  });
});

describe('the advice of a dig limit under the ground', () => {
  const bot = (dimension: string, y: number, sky: boolean): any => ({ entity: { position: { x: 0.5, y, z: 0.5 } }, game: { dimension },
    blockAt: (p: Vec3) => (p.y > y + 1 && !sky ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }) });
  const place = { x: 0, y: 64, z: 400 };
  it('applies when: overworld, no sky over the body, the place at or above (or at the surface), more than 150 m off', () => {
    expect(surfaceFirst(bot('overworld', -20, false), place)).toBe(true);
    expect(surfaceFirst(bot('overworld', 70, false), { x: 0, y: 60, z: 400 })).toBe(true);
    expect(SURFACE_FIRST_HINT).toContain('vertical up');
    expect(SURFACE_FIRST_HINT).toContain('0.3〜0.5 m/s');
  });
  it('keeps the old advice in the Nether and the End, under the sky, near (150 m or less), and for a place that is down in the rock', () => {
    expect(surfaceFirst(bot('the_nether', 40, false), place)).toBe(false);
    expect(surfaceFirst(bot('the_end', 40, false), place)).toBe(false);
    expect(surfaceFirst(bot('overworld', 64, true), place)).toBe(false);
    expect(surfaceFirst(bot('overworld', -20, false), { x: 0, y: 64, z: 150 })).toBe(false);
    expect(surfaceFirst(bot('overworld', 30, false), { x: 0, y: 20, z: 400 })).toBe(false);
  });
});

describe('go: a far place that is not loaded, in the overworld', () => {
  it('does not walk to the end of a way that dives, and says it was held by the line of the go (nothing walked down)', async () => {
    const sim = makeSim(flat);
    const asked = diving(sim, 2, 30);
    let lowest = FLOOR;
    const outcome = await drive(sim, goTo(sim, { x: 300, y: FLOOR, z: 0 }), () => { lowest = Math.min(lowest, sim.bot.entity.position.y); });
    expect(outcome.reason).toBe('not_loaded');
    expect(outcome.text).toContain('この go を始めた高さ y=64');
    expect(outcome.text).toContain('25m 以上低い');
    expect(lowest).toBeGreaterThan(FLOOR - 3);
    expect(asked.length).toBeGreaterThanOrEqual(1);
  });

  it('walks to the point of the way that stays level when there is one (4 m or more on), not to the dive', async () => {
    const sim = makeSim(flat);
    diving(sim, 12, 30);
    let lowest = FLOOR;
    const outcome = await drive(sim, goTo(sim, { x: 300, y: FLOOR, z: 0 }), () => { lowest = Math.min(lowest, sim.bot.entity.position.y); });
    expect(sim.bot.entity.position.x).toBeGreaterThan(8);
    expect(lowest).toBeGreaterThan(FLOOR - 3);
    expect(outcome.ok).toBe(false);
  });

  it('does not hold a go whose place is itself 25 or more down (a way down is asked for)', async () => {
    const low = makeSim(flat);
    diving(low, 2, 30);
    const b = await drive(low, goTo(low, { x: 300, y: 30, z: 0 }));
    expect(b.text).not.toContain('この go を始めた高さ');
  });

  it('holds a go that may swim (waterOk) when the way dives into a cave: the leave to swim is not leave to go down into the rock', async () => {
    const swim = makeSim(flat);
    diving(swim, 2, 30);
    let lowest = FLOOR;
    const a = await drive(swim, goTo(swim, { x: 300, y: FLOOR, z: 0 }, { waterOk: true }), () => { lowest = Math.min(lowest, swim.bot.entity.position.y); });
    expect(a.reason).toBe('not_loaded');
    expect(a.text).toContain('この go を始めた高さ y=64');
    expect(lowest).toBeGreaterThan(FLOOR - 3);
  });

  it('does not hold a go that may swim when the low point of the way is on the surface of water (a valley with a river), and holds the same dive over dry rock', async () => {
    // From x = 3 on, the ground is a valley 34 deep: a river at y 30 with sky over it (the loaded ground reaches x 200, so the end of each way is read).
    const valley: Ground = (x, y, z) => (Math.abs(x) > 200 || Math.abs(z) > R ? null : x >= 3 ? (y < 30 ? 'stone' : y === 30 ? 'water' : 'air') : flat(x, y, z));
    const wet = makeSim(valley);
    diving(wet, 2, 30);
    const a = await drive(wet, goTo(wet, { x: 300, y: FLOOR, z: 0 }, { waterOk: true }));
    // 11/29: the sprint-swim crosses the river fast enough to reach the edge of the loaded ground (x 200) within the go; a hold said there is not the rim's.
    expect(a.text.includes('この go を始めた高さ') ? wet.bot.entity.position.x : Infinity).toBeGreaterThan(150);
    const dry = makeSim((x, y, z) => (Math.abs(x) > 200 || Math.abs(z) > R ? null : x >= 3 ? (y <= 30 ? 'stone' : 'air') : flat(x, y, z)));
    diving(dry, 2, 30);
    const b = await drive(dry, goTo(dry, { x: 300, y: FLOOR, z: 0 }, { waterOk: true }));
    expect(b.text).toContain('この go を始めた高さ');
  });

  it('keeps the Nether stop (10 m, the line from the body) and does not give it the overworld words', async () => {
    const sim = makeSim(flat);
    (sim.bot as any).game = { dimension: 'the_nether' };
    diving(sim, 2, 30);
    const outcome = await drive(sim, goTo(sim, { x: 300, y: FLOOR, z: 0 }));
    expect(outcome.text).toContain('10m 以上低い');
    expect(outcome.text).not.toContain('この go を始めた高さ');
  });

  it('says "vertical up first" for a dig limit under a roof far from a place at the surface, and the old advice under the sky, in the Nether and when near', async () => {
    const roof: Ground = (x, y, z) => (y >= 67 && y <= 69 && Math.abs(x) <= R && Math.abs(z) <= R ? 'stone' : flat(x, y, z));
    const digging = (sim: Sim) => {
      const cells = Array.from({ length: 30 }, (_, i) => ({ x: i + 1, y: 64, z: 0 }));
      sim.bot.pathfinder.getPathFromTo = function* () { yield { result: { status: 'success', path: [{ x: 1, y: 64, z: 0, toBreak: cells, toPlace: [] }] } }; } as never;
    };
    const under = makeSim(roof);
    digging(under);
    const a = await drive(under, goTo(under, { x: 400, y: FLOOR, z: 0 }, { canDig: ['stone'], maxDig: 5 }));
    expect(a.reason).toBe('limit_dig');
    expect(a.text).toContain('vertical up');
    expect(a.text).not.toContain('maxDig を増やす');
    expect(a.text).not.toContain('maxDig=');
    const open = makeSim(flat);
    digging(open);
    const b = await drive(open, goTo(open, { x: 400, y: FLOOR, z: 0 }, { canDig: ['stone'], maxDig: 5 }));
    expect(b.reason).toBe('limit_dig');
    expect(b.text).toContain('maxDig を増やす');
    const nether = makeSim(roof);
    (nether.bot as any).game = { dimension: 'the_nether' };
    digging(nether);
    const c = await drive(nether, goTo(nether, { x: 400, y: FLOOR, z: 0 }, { canDig: ['stone'], maxDig: 5 }));
    expect(c.reason).toBe('limit_dig');
    expect(c.text).toContain('maxDig を増やす');
    const near = makeSim(roof);
    digging(near);
    const d = await drive(near, goTo(near, { x: 120, y: FLOOR, z: 0 }, { canDig: ['stone'], maxDig: 5 }));
    expect(d.reason).toBe('limit_dig');
    expect(d.text).toContain('maxDig を増やす');
  });
});
