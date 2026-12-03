import { describe, expect, it } from 'vitest';
import { drawSpeed, flyArrow, pitchesDownOn, planLob, scatterSamples, ARROW_SPREAD, yawToward, type SolidAt } from '../../src/services/minebot/utils/primitives/lobShot.js';

// 射場（射手の足のマスを原点とした相対座標）：床 y=-1（上面が足の高さ 0）、壁 x 10〜11・y 0〜7・z -9〜9（高さ 8）、的 1 マス (29,-1,0)。射手の目は足の 1.52 上。
const world: SolidAt = (x, y, z) => {
  if (y <= -1) return true;
  return x >= 10 && x <= 11 && y >= 0 && y <= 7 && z >= -9 && z <= 9;
};
const eyes = { x: 0.5, y: 1.52, z: 0.5 };
const cell = { x: 29, y: -1, z: 0 };
const goal = { x: 29.5, y: 0, z: 0.5 };

describe('lobShot: an arrow lobbed over a wall onto one cell', () => {
  it('the draw speed follows the game: power = (f^2 + 2f) / 3, full from 20 ticks', () => {
    expect(drawSpeed(20)).toBeCloseTo(3, 6);
    expect(drawSpeed(30)).toBeCloseTo(3, 6);
    expect(drawSpeed(11)).toBeCloseTo(1.4025, 4);
    expect(drawSpeed(10)).toBeCloseTo(1.25, 6);
  });

  it('two pitches bring a full-draw arrow down 29 blocks off (the low one and the near-vertical one), and the near-vertical one matches the measured 81.4 degrees', () => {
    const found = pitchesDownOn(3, 29, 0 - 1.52);
    expect(found).toHaveLength(2);
    expect(found[0].pitch * 180 / Math.PI).toBeLessThan(5);
    expect(found[1].pitch * 180 / Math.PI).toBeCloseTo(81.4, 0);
  });

  it('the nominal flight of the best plan lands in the cell, over the wall', () => {
    const plans = planLob(eyes, goal, cell, world);
    expect(plans.length).toBeGreaterThan(0);
    const best = plans[0];
    const flight = flyArrow(eyes, best.speed, best.pitch, best.yaw, cell, world);
    expect(flight.hit).toBe(true);
    expect(flight.met).toBeNull();
    expect(best.top).toBeGreaterThan(8);
  });

  it('chooses the part draw at a middle arc (about 11 ticks, 56 degrees), not the full draw straight up: the odds are several times better', () => {
    const plans = planLob(eyes, goal, cell, world);
    const best = plans[0];
    expect(best.drawTicks).toBeLessThan(20);
    expect(best.pitch * 180 / Math.PI).toBeGreaterThan(40);
    expect(best.pitch * 180 / Math.PI).toBeLessThan(75);
    expect(best.hit).toBeGreaterThan(0.4);
    const full = planLob(eyes, goal, cell, world, { draws: [20] })[0];
    expect(full.pitch * 180 / Math.PI).toBeGreaterThan(80);
    expect(best.hit).toBeGreaterThan(full.hit * 3);
  });

  it('is repeatable: the same samples give the same plan', () => {
    const a = planLob(eyes, goal, cell, world)[0], b = planLob(eyes, goal, cell, world)[0];
    expect(b.drawTicks).toBe(a.drawTicks);
    expect(b.pitch).toBeCloseTo(a.pitch, 9);
  });

  it('the scatter is the game\'s: a triangular noise of half width 0.0172275 on each component', () => {
    const samples = scatterSamples(4000);
    const flat = samples.flat();
    expect(Math.max(...flat.map(Math.abs))).toBeLessThanOrEqual(ARROW_SPREAD);
    const mean = flat.reduce((s, v) => s + v, 0) / flat.length;
    const sd = Math.sqrt(flat.reduce((s, v) => s + (v - mean) ** 2, 0) / flat.length);
    expect(sd).toBeGreaterThan(0.0066);
    expect(sd).toBeLessThan(0.0075);
  });

  it('an arrow aimed low at the cell meets the wall', () => {
    const horizontal = Math.hypot(goal.x - eyes.x, goal.z - eyes.z);
    const low = pitchesDownOn(3, horizontal, goal.y - eyes.y)[0];
    const flight = flyArrow(eyes, 3, low.pitch, yawToward(eyes, goal), cell, world);
    expect(flight.hit).toBe(false);
    expect(flight.met?.x).toBe(10);
  });

  it('nothing is planned for a cell the bow cannot reach', () => {
    expect(planLob(eyes, { x: 176.5, y: 0, z: 0.5 }, { x: 176, y: -1, z: 0 }, world)).toEqual([]);
  });

  it('a shifted aim still plans: the flight comes down on the moved point, and the odds are counted against the cell', () => {
    const plans = planLob(eyes, goal, cell, world, { shift: { x: 0, z: -1.5 } });
    expect(plans.length).toBeGreaterThan(0);
    const best = plans[0];
    const flight = flyArrow(eyes, best.speed, best.pitch, best.yaw, { x0: 29, x1: 30, y0: -1, y1: 0, z0: -1.5, z1: -0.5 }, world);
    expect(flight.hit).toBe(true);
    // The odds are counted against the moved point's cell: the plan believes an arrow comes down where it is aimed, the shift is the caller's belief about a lean.
    expect(best.hit).toBeGreaterThan(0.4);
  });
});
