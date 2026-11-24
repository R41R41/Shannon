import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim } from '../helpers/physicsBody.js';
import { go, type GoArgs } from '../../src/services/minebot/utils/primitives/go.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// A go that climbs straight up goes on to the height asked for. The climb used to give the way back to the route search every 4 levels, and
// the search (which cannot find a way up a shaft: the route search lays no towers) ran its whole 1.5 s each time (in the live record 26 % of
// a climb's time). Now the climb goes on, and the way is looked at for only a moment between runs of levels.
//
// The route search of a real body takes real time. In this test's fake time it takes none, so the search is given the cost it has live:
// a search that finds no way ends only when its time is up (the `timeout` it was given), as the live search did (1,270 cells in 1,501 ms).
const raw = vi.hoisted(() => ({ dig: null as null | ((block: any) => Promise<void>), blockAt: null as null | ((v: any) => any) }));
vi.mock('../../src/services/minebot/utils/primitives/dig.js', () => ({
  dig: async (_ctx: unknown, args: { at: Array<{ x: number; y: number; z: number }> }) => {
    for (const cell of args.at) await raw.dig!(raw.blockAt!(new (await import('vec3')).Vec3(cell.x, cell.y, cell.z)));
    return { ok: true, text: 'dug' };
  },
}));
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const ROOM_TOP = FLOOR + 3;
// 'stone': a stone mass over a small room (the climb digs the cell over its head at every level); 'shaft': an open shaft of air.
const worldOf = (kind: 'stone' | 'shaft', top: number): Ground => (x, y, z) => {
  if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
  if (y < FLOOR) return 'stone';
  if (x >= -3 && x <= 3 && z >= -3 && z <= 3 && y < top) {
    const inside = Math.abs(x) <= 1 && Math.abs(z) <= 1;
    if (kind === 'shaft') return inside ? 'air' : 'stone';
    return inside && y < ROOM_TOP ? 'air' : 'stone';
  }
  return 'air';
};
const ctxOf = (sim: Sim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 900_000, facing: 'north', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 600_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

/** A route search that finds no way takes as long as it was given: the generator answers `partial` until then. */
function costSearches(sim: Sim, log: number[]) {
  const nav = sim.bot.pathfinder as any;
  const real = nav.getPathFromTo.bind(nav);
  nav.getPathFromTo = (movements: any, from: any, goal: any, options: any) => {
    const inner = real(movements, from, goal, { ...options });
    const began = performance.now();
    const budget = Number(options?.timeout ?? 5000);
    let finished: any = null;
    return {
      next: () => {
        if (finished) return finished;
        const step = inner.next().value;
        if (step?.result?.status === 'success') { log.push(Math.round(performance.now() - began)); finished = { value: step }; return finished; }
        if (performance.now() - began >= budget) {
          log.push(Math.round(performance.now() - began));
          finished = { value: { result: { ...(step?.result ?? {}), status: 'timeout', path: step?.result?.path ?? [] } } };
          return finished;
        }
        return { value: { result: { ...(step?.result ?? {}), status: 'partial' } } };
      },
    };
  };
}

async function climbSeconds(kind: 'stone' | 'shaft', levels: number) {
  const top = FLOOR + levels + 4;
  const sim = makeSim(worldOf(kind, top), { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 80 }] });
  raw.dig = sim.bot.dig; raw.blockAt = sim.bot.blockAt;
  const searches: number[] = [];
  costSearches(sim, searches);
  const args: Omit<GoArgs, 'goals'> = { canDig: ['stone'], canPlace: ['cobblestone'], maxDig: 80, maxPlace: 80 };
  const started = Date.now();
  const outcome = await drive(sim, go(ctxOf(sim), { goals: [{ x: 0, y: FLOOR + levels, z: 0 }], ...args }));
  const seconds = (Date.now() - started) / 1000;
  return { outcome, seconds, searches, y: sim.bot.entity.position.y };
}

// Before: stone 10 = 13.5 s, shaft 10 = 13.8 s, stone 30 = 33.8 s, shaft 30 = 33.4 s (the search ran 1.5 s every 4 levels: 9 to 12 runs).
const LIMITS: Record<string, number> = { "stone 10": 10.5, "shaft 10": 8, "stone 30": 27, "shaft 30": 20 };
describe("go: a climb goes on to the height asked for", () => {
  for (const [kind, levels] of [["stone", 10], ["shaft", 10], ["stone", 30], ["shaft", 30]] as const) {
    it(`${kind} ${levels} levels: no whole search between runs of levels`, async () => {
      const got = await climbSeconds(kind, levels);
      console.log(`CLIMB ${kind} ${levels}: ${got.seconds.toFixed(1)} s, y ${got.y.toFixed(1)}, searches ${got.searches.length} (${got.searches.reduce((a, b) => a + b, 0)} ms: ${got.searches.slice(0, 12).join(",")}), ok ${got.outcome.ok}`);
      expect(got.outcome.ok).toBe(true);
      expect(got.y).toBeGreaterThanOrEqual(FLOOR + levels - 0.01);
      expect(got.seconds).toBeLessThan(LIMITS[`${kind} ${levels}`]!);
      // The first search (before the climb begins) runs its time out; every one after it is a glance of 150 ms at most.
      expect(Math.max(0, ...got.searches.slice(1))).toBeLessThanOrEqual(200);
    }, 120_000);
  }
});
