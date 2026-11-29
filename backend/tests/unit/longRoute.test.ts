import { describe, expect, it } from 'vitest';
import { CELL } from '../../src/services/minebot/utils/coarseMap.js';
import { cellKey, dropsBelowLeg, planRoute, RouteSearch } from '../../src/services/minebot/utils/longRoute.js';
import { at, CRAG, LAND, LAVA, paint, SEA } from './coarseTerrain.helper.js';

describe('a way over open ground', () => {
  it('is as long as the straight line, takes its time from the walking pace, and is cut into waypoints of at most 72 m', async () => {
    const map = paint(0, 52, -3, 3, () => LAND);
    const plan = await planRoute(map, at(0, 0), at(50, 0));
    expect(plan.ok).toBe(true);
    expect(plan.lengthM).toBeGreaterThan(395);
    expect(plan.lengthM).toBeLessThan(410);
    expect(plan.predictedSec).toBeGreaterThan(100 * 0.95);
    expect(plan.predictedSec).toBeLessThan(105 * 1.05);
    expect(plan.legs.length).toBeGreaterThanOrEqual(6);
    for (const leg of plan.legs) expect(leg.lengthM).toBeLessThanOrEqual(CELL * 9);
    const last = plan.legs[plan.legs.length - 1]!;
    expect(Math.abs(last.to.x - at(50, 0).x)).toBeLessThan(CELL);
    expect(plan.kinds.land).toBeGreaterThan(390);
    expect(plan.boardings).toBe(0);
  });

  it('keeps a height for each waypoint and a floor six blocks under it, which a walk down a cave is under', async () => {
    const map = paint(0, 40, -2, 2, () => ({ ...LAND, y: 70 }));
    const plan = await planRoute(map, at(0, 0), at(38, 0));
    const leg = plan.legs[0]!;
    expect(leg.groundY).toBe(70);
    expect(leg.floorY).toBe(64);
    expect(dropsBelowLeg(63, leg)).toBe(true);
    expect(dropsBelowLeg(64, leg)).toBe(false);
    expect(dropsBelowLeg(10, { floorY: null })).toBe(false);
  });

  it('calls the last leg a descent when the goal is more than six blocks under the ground there', async () => {
    const map = paint(0, 40, -2, 2, () => ({ ...LAND, y: 70 }));
    expect((await planRoute(map, at(0, 0), { ...at(30, 0), y: 30 })).legs.at(-1)!.kind).toBe('descend');
    expect((await planRoute(map, at(0, 0), { ...at(30, 0), y: 66 })).legs.at(-1)!.kind).toBe('walk');
    expect((await planRoute(map, at(0, 0), at(30, 0))).legs.at(-1)!.kind).toBe('walk');
  });
});

describe('where the way goes round', () => {
  it('goes round a crag by its gap, not over it', async () => {
    // A crag 10 cells thick across the way, with a gap 10 cells off the line.
    const map = paint(0, 60, -40, 40, (cx, cz) => (cx >= 25 && cx < 35 && !(cz >= 10 && cz < 12) ? CRAG : LAND));
    const plan = await planRoute(map, at(5, 0), at(55, 0));
    expect(plan.ok).toBe(true);
    expect(plan.legs.some(leg => leg.to.z > 8 * 8)).toBe(true);
    const straight = 50 * 8 / 3.9;
    expect(plan.predictedSec).toBeGreaterThan(straight);
    // Through the crag would cost the crag's pace (about 1 s a metre) for 80 m.
    expect(plan.predictedSec).toBeLessThan(straight + 70);
  });

  it('never crosses a lava cell, and goes round the end of a lava band', async () => {
    const map = paint(0, 60, -30, 30, (cx, cz) => (cx >= 25 && cx < 28 && cz >= -20 && cz <= 20 ? LAVA : LAND));
    const plan = await planRoute(map, at(5, 0), at(55, 0));
    expect(plan.ok).toBe(true);
    const lava = new Set<number>();
    for (let cx = 25; cx < 28; cx++) for (let cz = -20; cz <= 20; cz++) lava.add(cellKey(cx, cz));
    for (const leg of plan.legs) for (const cell of leg.cells) expect(lava.has(cell)).toBe(false);
    const rowOf = (cell: number) => (cell % 0x10000) - 0x8000;
    expect(plan.legs.some(leg => leg.cells.some(cell => Math.abs(rowOf(cell)) > 20))).toBe(true);
  });

  it('moves a goal in lava to the nearest ground and says so', async () => {
    const map = paint(0, 60, -10, 10, (cx, cz) => (cx >= 40 && cx < 43 && cz >= -2 && cz <= 2 ? LAVA : LAND));
    const plan = await planRoute(map, at(5, 0), at(41, 0));
    expect(plan.ok).toBe(true);
    expect(plan.reason).toBe('goal_moved');
  });

  it('a goal shut in by lava is not reached, and the way ends at the nearest place the search got to', async () => {
    const map = paint(0, 60, -10, 10, (cx, cz) => (Math.abs(cx - 40) <= 1 && Math.abs(cz) <= 1 && !(cx === 40 && cz === 0) ? LAVA : LAND));
    const plan = await planRoute(map, at(5, 0), at(40, 0));
    expect(plan.ok).toBe(false);
    expect(plan.partial).toBe(true);
    expect(plan.reason).toBe('goal_not_reached');
    expect(plan.legs.length).toBeGreaterThan(0);
    const end = plan.legs.at(-1)!.to;
    expect(Math.hypot(end.x - at(40, 0).x, end.z - at(40, 0).z)).toBeLessThan(CELL * 4);
  });

  it('takes the cost of a leg that failed three times over, and goes another way', async () => {
    const map = paint(0, 60, -10, 10, () => LAND);
    const first = await planRoute(map, at(0, 0), at(55, 0));
    const penalty = new Map<number, number>();
    for (const leg of first.legs) for (const cell of leg.cells) penalty.set(cell, 27);
    const second = await planRoute(map, at(0, 0), at(55, 0), { penalty });
    expect(second.ok).toBe(true);
    // The same cells would have cost 27 times as much: the way leaves the row it used.
    const rows = new Set(second.legs.flatMap(leg => leg.cells));
    const shared = first.legs.flatMap(leg => leg.cells).filter(cell => rows.has(cell)).length;
    expect(shared).toBeLessThan(first.legs.flatMap(leg => leg.cells).length);
  });
});

describe('water', () => {
  // A sea 20 cells (160 m) thick across a wide strip of land.
  const sea = (width: number) => paint(0, 80, -100, 100, (cx) => (cx >= 30 && cx < 30 + width ? SEA : LAND));

  it('with a boat to be had, a wide sea is rowed: one boarding, a boat leg from shore to shore, and faster than swimming it', async () => {
    const map = sea(20);
    const rowed = await planRoute(map, at(5, 0), at(70, 0), { makeSec: 0 });
    const swum = await planRoute(map, at(5, 0), at(70, 0), { makeSec: Infinity });
    expect(rowed.boardings).toBe(1);
    expect(rowed.kinds.boat).toBeGreaterThan(130);
    expect(swum.boardings).toBe(0);
    expect(swum.kinds.swim).toBeGreaterThan(150);
    expect(rowed.predictedSec).toBeLessThan(swum.predictedSec);
    const boat = rowed.legs.find(leg => leg.kind === 'boat')!;
    expect(boat.from!.x).toBeLessThan(30 * 8);
    expect(boat.to.x).toBeGreaterThanOrEqual(50 * 8);
    expect(boat.waterM).toBeGreaterThan(130);
  });

  it('a small water is swum: the boat\'s 8 seconds are not worth it under about 86 m at a swim of 3.5 m/s', async () => {
    const plan = await planRoute(sea(6), at(5, 0), at(70, 0), { makeSec: 0 });
    expect(plan.boardings).toBe(0);
    expect(plan.kinds.swim).toBeGreaterThan(40);
  });

  it('a boat that must be made first is worth only a longer water', async () => {
    const make = await planRoute(sea(20), at(5, 0), at(70, 0), { makeSec: 30 });
    expect(make.boardings).toBe(0); // 160 m: swimming 46 s, boat 8 + 30 + 31 s
    const far = await planRoute(sea(60), at(5, 0), at(110, 0), { makeSec: 30 });
    expect(far.boardings).toBe(1); // 480 m: swimming 137 s, boat 8 + 30 + 92 s
  });

  it('a faster boat (a pace learned over a run) brings the shore to a shorter water', async () => {
    const slow = await planRoute(sea(12), at(5, 0), at(70, 0), { makeSec: 0, vBoat: 5.2 });
    const quick = await planRoute(sea(12), at(5, 0), at(70, 0), { makeSec: 0, vBoat: 8 });
    expect(slow.boardings).toBe(1);
    expect(quick.boardings).toBe(1);
    expect(quick.predictedSec).toBeLessThan(slow.predictedSec);
  });

  it('a water never seen is not rowed: unseen ground costs as land', async () => {
    const map = paint(0, 25, -10, 10, () => LAND);
    const plan = await planRoute(map, at(0, 0), at(60, 0), { makeSec: 0 });
    expect(plan.boardings).toBe(0);
    expect(plan.kinds.unseen).toBeGreaterThan(200);
  });
});

describe('the search works in slices and far goals in steps', () => {
  it('a sliced search gives the answer of one that is not, and says each slice was short', async () => {
    const map = paint(-60, 160, -60, 160, () => LAND);
    const whole = new RouteSearch(map, at(0, 0), at(150, 150));
    while (!whole.step(10_000));
    const sliced = new RouteSearch(map, at(0, 0), at(150, 150));
    let slices = 0;
    while (!sliced.step(0)) slices++;
    expect(slices).toBeGreaterThan(1);
    expect(sliced.result().predictedSec).toBe(whole.result().predictedSec);
  });

  it('a goal farther than the horizon is planned as far as the horizon, and says so', async () => {
    const map = paint(0, 100, -5, 5, () => LAND);
    const plan = await planRoute(map, at(0, 0), { x: 4000, z: 4 }, { horizonM: 400 });
    expect(plan.horizon).toBe(true);
    expect(plan.lengthM).toBeLessThan(430);
    expect(plan.legs.at(-1)!.to.x).toBeLessThan(430);
    expect(plan.legs.at(-1)!.to.x).toBeGreaterThan(380);
  });

  it('a plan of a long trip takes a tenth of a tick or two of the loop at a time (slices of 12 ms)', async () => {
    const map = paint(0, 200, -20, 20, () => LAND);
    const plan = await planRoute(map, at(0, 0), at(195, 0));
    expect(plan.ok).toBe(true);
    expect(plan.maxSliceMs).toBeLessThan(50);
  });
});
