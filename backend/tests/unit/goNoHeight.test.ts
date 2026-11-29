import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim } from '../helpers/physicsBody.js';
import { columnStandY, fillGoHeights, go } from '../../src/services/minebot/utils/primitives/go.js';

// 11/29 (the owner): a go was refused for a place whose cell was filled or open; when x and z are enough the head leaves y out and the body fills it with
// the height one stands at in that column, nearest the body's own height.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const inside = (x: number, z: number) => Math.abs(x) <= 30 && Math.abs(z) <= 30;
const flat: Ground = (x, y, z) => (!inside(x, z) ? null : y < FLOOR ? 'stone' : 'air');
const ctxOf = (sim: Sim) => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'east' as const, base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 60_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

describe('a go place with no height', () => {
  it('(a) on flat ground: the height one stands at, and the line says it was filled', async () => {
    const sim = makeSim(flat, { start: [0.5, FLOOR, 0.5] });
    expect(fillGoHeights(sim.bot, [{ x: 5, z: 0 }])).toEqual({ goals: [{ x: 5, y: FLOOR, z: 0 }], said: '(5,0) の高さは y=64 に補った' });
    const outcome = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, z: 0 }], seconds: 30 }));
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toContain('(5,0) の高さは y=64 に補った');
    expect(Math.floor(sim.bot.entity.position.x)).toBe(5);
    expect(Math.floor(sim.bot.entity.position.y)).toBe(FLOOR);
  });

  it('(b) on a step up and a step down: the stand height of that column, and a go to the step up arrives', async () => {
    const step: Ground = (x, y, z) => {
      if (!inside(x, z)) return null;
      if (x >= 4 && x <= 6 && z >= -1 && z <= 1) return y < FLOOR + 1 ? 'stone' : 'air'; // one up
      if (x === -5 && z === 0) return y < FLOOR - 1 ? 'stone' : 'air'; // one down
      return flat(x, y, z);
    };
    const sim = makeSim(step, { start: [0.5, FLOOR, 0.5] });
    expect(columnStandY(sim.bot, 5, 0, FLOOR)).toEqual({ y: FLOOR + 1, how: 'stand' });
    expect(columnStandY(sim.bot, -5, 0, FLOOR)).toEqual({ y: FLOOR - 1, how: 'stand' });
    const outcome = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, z: 0 }], seconds: 30 }));
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toContain('(5,0) の高さは y=65 に補った');
    expect(Math.floor(sim.bot.entity.position.y)).toBe(FLOOR + 1);
  });

  it('(c) a cave under the ground: the one nearer the body\'s height (the ground from the ground, the cave floor from the cave)', () => {
    const cave: Ground = (x, y, z) => (!inside(x, z) ? null : y >= 40 && y <= 41 ? 'air' : flat(x, y, z));
    const sim = makeSim(cave, { start: [0.5, FLOOR, 0.5] });
    expect(columnStandY(sim.bot, 5, 0, FLOOR)).toEqual({ y: FLOOR, how: 'stand' });
    expect(columnStandY(sim.bot, 5, 0, 41)).toEqual({ y: 40, how: 'stand' });
    expect(columnStandY(sim.bot, 5, 0, 50)).toEqual({ y: 40, how: 'stand' });
    expect(columnStandY(sim.bot, 5, 0, 55)).toEqual({ y: FLOOR, how: 'stand' });
  });

  it('(c2) a cell with lava beside it is passed over for the next one', () => {
    const lava: Ground = (x, y, z) => (!inside(x, z) ? null : x === 6 && z === 0 && y === FLOOR ? 'lava' : y >= 40 && y <= 41 ? 'air' : flat(x, y, z));
    const sim = makeSim(lava, { start: [0.5, FLOOR, 0.5] });
    expect(columnStandY(sim.bot, 5, 0, FLOOR)).toEqual({ y: 40, how: 'stand' });
  });

  it('(d) a column with nothing to stand on: the top of the ground; a column not loaded: the body\'s own height', () => {
    const pool: Ground = (x, y, z) => (!inside(x, z) ? null : x === 5 && z === 0 && y < FLOOR ? 'lava' : flat(x, y, z));
    const sim = makeSim(pool, { start: [0.5, FLOOR, 0.5] });
    expect(columnStandY(sim.bot, 5, 0, FLOOR)).toEqual({ y: FLOOR, how: 'surface' });
    expect(columnStandY(sim.bot, 100, 0, FLOOR)).toEqual({ y: FLOOR, how: 'here' });
    expect(fillGoHeights(sim.bot, [{ x: 5, z: 0 }, { x: 100, z: 0 }, { x: 3, y: 70, z: 3 }]).said)
      .toBe('(5,0) の高さは y=64 に補った（立てる所が近くに無いので地表の高さ）。(100,0) の高さは y=64 に補った（その列が読めないので今の高さ）');
  });

  it('a place with its height is kept as it is (nothing said)', () => {
    const sim = makeSim(flat, { start: [0.5, FLOOR, 0.5] });
    expect(fillGoHeights(sim.bot, [{ x: 5, y: 70, z: 0 }])).toEqual({ goals: [{ x: 5, y: 70, z: 0 }], said: '' });
  });
});
