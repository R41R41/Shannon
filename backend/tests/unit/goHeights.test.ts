import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim } from '../helpers/physicsBody.js';
import { filledHeightWords, NETHER_ROOF_Y, openHeightWords, pickNearbyStand, STAND_NEAR_M } from '../../src/services/minebot/utils/goHeights.js';
import { columnStandY, fillGoHeights, go } from '../../src/services/minebot/utils/primitives/go.js';

// 11/30: the 11/29 shoot's go places with no height. In the Nether eleven of them were filled 15 to 74 cells from the body (q413: a roof top at the Nether's ceiling, 11.5 minutes and two pickaxes;
// q273 to q278: a bridge of 82 stones in the air and the second death). Coordinates here are the cases moved to small numbers; the heights are as recorded.
describe('pickNearbyStand: a height within reach of the body, never at the roof', () => {
  const stands = (...ys: number[]) => (y: number) => ys.includes(y);
  it('takes the stand nearest the body within 8 (the one above first when two are as near)', () => {
    expect(pickNearbyStand({ nearY: 54, stands: stands(54) })).toEqual({ y: 54, how: 'stand' });
    expect(pickNearbyStand({ nearY: 54, stands: stands(50, 58) })).toEqual({ y: 58, how: 'stand' });
    expect(pickNearbyStand({ nearY: 54, stands: stands(46) })).toEqual({ y: 46, how: 'stand' });
  });
  it('leaves the height open when the nearest stand is farther than 8 (q162 +39, q218 +41, q273 +47, q168 +37, q276 +49)', () => {
    for (const [from, stand] of [[39, 78], [48, 89], [39, 86], [69, 106], [79, 128]] as const) {
      expect(pickNearbyStand({ nearY: from, stands: stands(stand), roofY: NETHER_ROOF_Y })).toBeNull();
    }
    expect(STAND_NEAR_M).toBe(8);
  });
  it('never takes a height at or over the Nether roof (q413: y=128 from y=54, q274: y=128 from y=69)', () => {
    expect(pickNearbyStand({ nearY: 120, stands: stands(128), roofY: NETHER_ROOF_Y })).toBeNull();
    expect(pickNearbyStand({ nearY: 124, stands: stands(127, 126), roofY: NETHER_ROOF_Y })).toEqual({ y: 126, how: 'stand' });
  });
  it('takes a fortress floor of the column first, from as far as the column has one below the roof', () => {
    expect(pickNearbyStand({ nearY: 54, stands: stands(54, 71), fortressYs: [71] })).toEqual({ y: 71, how: 'fortress' });
    expect(pickNearbyStand({ nearY: 54, stands: stands(54), fortressYs: [71] })).toEqual({ y: 54, how: 'stand' });
    expect(pickNearbyStand({ nearY: 54, stands: stands(54, 60, 128), fortressYs: [128, 60], roofY: NETHER_ROOF_Y })).toEqual({ y: 60, how: 'fortress' });
  });
  it('says the height filled in first, with how far from the body when 8 or more, and the open one in plain words', () => {
    expect(filledHeightWords(5, 0, 64, 64, 'stand')).toBe('(5,0) の高さは y=64 に補った');
    expect(filledHeightWords(5, 0, 75, 64, 'fortress')).toBe('(5,0) の高さは y=75 に補った（要塞の床）（今より 11 上）');
    expect(filledHeightWords(5, 0, 50, 64, 'stand')).toContain('今より 14 下');
    expect(filledHeightWords(5, 0, 71, 64, 'stand')).not.toContain('今より');
    expect(openHeightWords(5, 0)).toContain('高さは決めず横 5 以内まで進む');
  });
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const inside = (x: number, z: number) => Math.abs(x) <= 40 && Math.abs(z) <= 40;
/** A Nether floor at y=63 with a rock column (x 12..14) up to a stand at y=FLOOR+30: the column has no stand within reach of the body. */
const rockColumn: Ground = (x, y, z) => {
  if (!inside(x, z)) return null;
  if (x >= 12 && x <= 14 && Math.abs(z) <= 1) return y <= FLOOR + 29 ? 'netherrack' : 'air';
  return y < FLOOR ? 'netherrack' : 'air';
};
const netherSim = (ground: Ground): Sim => { const sim = makeSim(ground, { start: [0.5, FLOOR, 0.5], items: [{ name: 'iron_pickaxe', count: 1 }] }); sim.bot.game.dimension = 'the_nether'; return sim; };
const ctxOf = (sim: Sim) => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'east' as const, base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 120_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

describe('a go place with no height in the Nether', () => {
  it('a column whose nearest stand is 30 up: the height is left open and the line says so; the go ends within 5 across, at the body\'s height', async () => {
    const sim = netherSim(rockColumn);
    const filled = fillGoHeights(sim.bot, [{ x: 13, z: 0 }]);
    expect(filled.said).toBe(openHeightWords(13, 0));
    expect((filled.goals[0] as { around?: number }).around).toBe(5);
    expect(columnStandY(sim.bot, 13, 0, FLOOR).how).toBe('open');
    const outcome = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 13, z: 0 }], seconds: 30 }));
    expect(outcome.ok).toBe(true);
    expect(outcome.text?.startsWith(openHeightWords(13, 0))).toBe(true);
    expect(outcome.text).toContain(`高さは決めなかったので y=${FLOOR} で止まった`);
    const p = sim.bot.entity.position;
    expect(Math.hypot(p.x - 13.5, p.z - 0.5)).toBeLessThanOrEqual(5.5);
    expect(Math.floor(p.y)).toBe(FLOOR);
  });
  it('a stand within 8 is taken as before, and the same column from the ground (overworld, open sky) keeps the old far reach', () => {
    const near: Ground = (x, y, z) => (!inside(x, z) ? null : x === 13 && z === 0 && y === FLOOR + 5 ? 'air' : x === 13 && z === 0 && y > FLOOR + 5 ? 'air' : x === 13 && z === 0 && y >= FLOOR && y < FLOOR + 5 ? 'netherrack' : y < FLOOR ? 'netherrack' : 'air');
    const nether = netherSim(near);
    expect(columnStandY(nether.bot, 13, 0, FLOOR)).toEqual({ y: FLOOR + 5, how: 'stand' });
    const sky = makeSim(rockColumn, { start: [0.5, FLOOR, 0.5] });
    expect(columnStandY(sky.bot, 13, 0, FLOOR)).toEqual({ y: FLOOR + 30, how: 'stand' });
  });
  it('a fortress floor in the column is the height (the corridor), at its own level', () => {
    const fort: Ground = (x, y, z) => {
      if (!inside(x, z)) return null;
      if (x === 13 && z === 0) return y === FLOOR + 6 ? 'nether_bricks' : y < FLOOR + 6 ? 'netherrack' : 'air';
      return y < FLOOR ? 'netherrack' : 'air';
    };
    const sim = netherSim(fort);
    expect(columnStandY(sim.bot, 13, 0, FLOOR)).toEqual({ y: FLOOR + 7, how: 'fortress' });
    expect(fillGoHeights(sim.bot, [{ x: 13, z: 0 }]).said).toBe(filledHeightWords(13, 0, FLOOR + 7, FLOOR, 'fortress'));
  });
});
