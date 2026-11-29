import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { gazeLeaseIds, GAZE_LEASE_MAX, liveGazeLeases, suspendGaze } from '../../src/services/minebot/utils/gazeGuard.js';
import {
  ANGRY_STUCK_MS, arrivalMs, BLIND_WATCH_MS, coneHalfAngle, densestGroup, goOutOk, HuntTally, mutualSight, PICK_DY_MAX, pickable, pickOrder, roofWalkable,
  StareClock, STARE_CONE_MS, STARE_WALL_MS,
} from '../../src/services/minebot/utils/huntEndermanStare.js';
import type { BlockReader } from '../../src/services/minebot/utils/localMap.js';

/**
 * The stare of the enderman hunt. The scenes are the 11/29 shoot's black box (ticks of the body's look against the enderman's cone), the coordinates
 * left out: only the time (ms from the first tick in the cone) and whether the look was in the cone are kept.
 */
const sceneOf = (rows: Array<[number, 0 | 1]>) => rows;
// #25843 (18:13:04): in the cone 10 ticks (0-454 ms), then the look left it by 28 degrees; no anger. The old camp's 500 ms wall clock ended the stare at that very moment.
const MISS_25843 = sceneOf([[0, 1], [50, 1], [101, 1], [151, 1], [201, 1], [252, 1], [302, 1], [353, 1], [404, 1], [454, 1], [506, 0], [556, 0], [606, 0], [658, 0], [708, 0], [760, 0]]);
// #26687 (18:17:06): 9 ticks in the cone (0-407 ms), out for 150 ms, back for 100 ms, then out for good; no anger.
const MISS_26687 = sceneOf([[0, 1], [50, 1], [102, 1], [153, 1], [204, 1], [255, 1], [306, 1], [356, 1], [407, 1], [458, 0], [509, 0], [560, 0], [610, 1], [660, 1], [711, 1], [762, 0], [813, 0]]);
// Successes: anger came 314-444 ms after the first tick in the cone (ticks of 50 ms, one of them 150 ms in the 18:12:46 stretch).
const HIT_13699 = sceneOf([[0, 1], [50, 1], [100, 1], [150, 1], [200, 1], [250, 1], [300, 1], [350, 1], [400, 1], [444, 1]]);
const SLOW_FRAMES = sceneOf([[0, 1], [150, 1], [300, 1], [450, 1]]);

function run(scene: Array<[number, 0 | 1]>, angryAt = Infinity) {
  const clock = new StareClock(), verdicts: string[] = [];
  for (const [ms, inside] of scene) verdicts.push(clock.sample(1_000 + ms, inside === 1, ms >= angryAt));
  return { clock, verdicts };
}

describe('the stare clock counts ms in the cone and only the anger flag succeeds', () => {
  it('a success (#13699: anger 444 ms after the first tick in the cone) is never cut before it', () => {
    const { verdicts, clock } = run(HIT_13699, 444);
    expect(verdicts.at(-1)).toBe('angry');
    expect(verdicts.slice(0, -1).every(v => v === 'keep')).toBe(true);
    expect(clock.inConeMs).toBe(444);
  });
  it('#25843: 506 ms in the cone is not yet a miss (the old 500 ms wall clock ended it here); the stare goes on to 700 ms', () => {
    const { verdicts, clock } = run(MISS_25843);
    expect(clock.inConeMs).toBe(506);
    expect(verdicts.every(v => v === 'keep' || v === 'missed')).toBe(true);
    expect(verdicts.indexOf('missed')).toBe(-1);                    // the look had left the cone: no miss is called on 506 ms
    // Had the look stayed (the guard's lease held), the 700 ms would be called a miss at the 14th tick.
    const kept = new StareClock();
    let verdict = '';
    for (let ms = 0; ms <= 700; ms += 50) verdict = kept.sample(1_000 + ms, true, false);
    expect(verdict).toBe('missed');
  });
  it('#26687: in the cone 407 + 150 ms; out of the cone the time does not count, and the wall-clock cap (STARE_WALL_MS) still ends a stare that never fills', () => {
    const { clock } = run(MISS_26687);
    expect(clock.inConeMs).toBeGreaterThan(500);
    expect(clock.inConeMs).toBeLessThan(STARE_CONE_MS);
    const c = new StareClock();
    c.sample(1_000, true, false);
    let verdict = 'keep';
    for (let ms = 50; ms < STARE_WALL_MS; ms += 50) verdict = c.sample(1_000 + ms, false, false);
    expect(verdict).toBe('keep');
    expect(c.sample(1_000 + STARE_WALL_MS, false, false)).toBe('missed');
    expect(c.missed).toBe(true);
    c.reset();
    expect(c.missed).toBe(false);
  });
  it('time, not frames: four frames 150 ms apart (the 18:12:46 stretch) are 450 ms, the same as nine of 50 ms', () => {
    expect(run(SLOW_FRAMES).clock.inConeMs).toBe(450);
    expect(run(HIT_13699).clock.inConeMs).toBe(444);
  });
});

describe('the pick: 12 to 64 m, at most 8 off in height, the level ones first', () => {
  const here = { x: 0, y: 64, z: 0 };
  const e = (id: number, x: number, y = 64) => ({ id, position: { x, y, z: 0 } });
  it('keeps the band and the height limit', () => {
    expect(pickable(here, e(1, 12))).toBe(true);
    expect(pickable(here, e(2, 11.9))).toBe(false);
    expect(pickable(here, e(3, 64))).toBe(true);
    expect(pickable(here, e(4, 64.1))).toBe(false);
    expect(pickable(here, e(5, 20, 64 + PICK_DY_MAX))).toBe(true);
    expect(pickable(here, e(6, 20, 64 + PICK_DY_MAX + 1))).toBe(false);      // 9-13 off: 25-128 s or never
    expect(pickable(here, e(7, 20, 64 - 9))).toBe(false);
    expect(pickable(here, e(8, 40), 30)).toBe(false);                        // the planner may narrow the range
  });
  it('the level ones come first, then those within 30 m, then the nearest', () => {
    const list = [e(1, 20, 69), e(2, 40), e(3, 25), e(4, 14, 70)].sort(pickOrder(here));
    expect(list.map(x => x.id)).toEqual([3, 2, 4, 1]);
  });
});

describe('going out of the roof to stare', () => {
  it('only when the run back is 1 s shorter than the enderman takes (it jumps to 16 m first when farther)', () => {
    expect(Math.round(arrivalMs(8))).toBe(1778);
    expect(Math.round(arrivalMs(30))).toBe(Math.round(1500 + 16 / 4.5 * 1000));
    expect(goOutOk(15, 30)).toBe(true);        // 3 s back + 1 s <= 5.06 s
    expect(goOutOk(15, 12)).toBe(false);       // 3 s back + 1 s > 2.67 s
    expect(goOutOk(10, 16)).toBe(true);
    expect(goOutOk(16, 64)).toBe(false);       // never past 15 m
  });
  it('the waits are 8 s (15 s and 25 s before)', () => { expect(ANGRY_STUCK_MS).toBe(8_000); expect(BLIND_WATCH_MS).toBe(8_000); });
});

/** Stone below y=0 within `floorAt`, air above; `walls` are solid cells. */
const world = (floorAt: (x: number, z: number) => number, walls: string[] = []): BlockReader => (x, y, z) => {
  if (walls.includes(`${x},${y},${z}`)) return { name: 'stone', solid: true };
  return y < floorAt(x, z) ? { name: 'stone', solid: true } : { name: 'air', solid: false };
};

describe('the line both ways, with the roof in it', () => {
  it('a cap over the head blocks a line that rises through it; a clear field does not', () => {
    const caps = [-1, 0, 1].flatMap(dx => [-1, 0, 1].map(dz => `${dx},2,${dz}`));
    const open = world(() => 0), roofed = world(() => 0, caps);
    expect(mutualSight(open, { x: 0, y: 0, z: 0 }, { x: 14, y: 0, z: 0 }).clear).toBe(true);
    // an enderman standing 3 higher: its eyes at 5.55, the line climbs through the cap cells (y 2) near the body
    expect(mutualSight(roofed, { x: 0, y: 0, z: 0 }, { x: 6, y: 3, z: 0 }).clear).toBe(false);
    expect(mutualSight(open, { x: 0, y: 0, z: 0 }, { x: 6, y: 3, z: 0 }).clear).toBe(true);
  });
  it('past the gaze range (64, or 51 sneaking) the stare cannot work', () => {
    const open = world(() => 0);
    expect(mutualSight(open, { x: 0, y: 0, z: 0 }, { x: 60, y: 0, z: 0 }).clear).toBe(true);
    expect(mutualSight(open, { x: 0, y: 0, z: 0 }, { x: 60, y: 0, z: 0 }, true).clear).toBe(false);
    expect(coneHalfAngle(12) * 180 / Math.PI).toBeCloseTo(3.7, 1);
  });
});

describe('a roof that endermen can walk to', () => {
  it('flat ground all round is fine; a plateau with a cliff all round (the 11/29 hut, about 27 up) is not', () => {
    const flat = world(() => 0);
    const plateau = world((x, z) => Math.abs(x) <= 6 && Math.abs(z) <= 6 ? 0 : -27);
    expect(roofWalkable(flat, { x: 0, y: 0, z: 0 })).toBe(true);
    expect(roofWalkable(plateau, { x: 0, y: 0, z: 0 })).toBe(false);
  });
  it('a target within 16 m must stand where the walk reaches', () => {
    const ditch = world((x, z) => Math.abs(x - 8) <= 1 ? -10 : 0);
    expect(roofWalkable(world(() => 0), { x: 0, y: 0, z: 0 }, { x: 5.5, y: 0, z: 0.5 })).toBe(true);
    expect(roofWalkable(ditch, { x: 0, y: 0, z: 0 }, { x: 8.5, y: -10, z: 0.5 })).toBe(false);
  });
});

describe('the gaze lease for the stare', () => {
  // 17:01:29 #13993 (12.4 m) was pushed off its line by #14030 (4.9-5.8 m, about 8 degrees from it): the guard let go of one id only.
  const bot = (others: Array<[number, number, number]>) => {
    const entities: Record<string, any> = {};
    const add = (id: number, x: number, z: number) => { entities[id] = { id, name: 'enderman', position: new Vec3(x, 0, z) }; };
    add(100, 12.4, 0);
    others.forEach(([id, x, z]) => add(id, x, z));
    return { entity: { id: 1, position: new Vec3(0, 0, 0), yaw: 0, pitch: 0 }, entities, on: () => undefined, gazeGuard: { enabled: true, averted: 0 } } as any;
  };
  it('a cone across the line to the target is let go with it; one well off the line is not', () => {
    const across = bot([[101, 4.95, 0.7], [102, 0, 9]]);
    expect(gazeLeaseIds(across, 100)).toEqual([100, 101]);
    expect(gazeLeaseIds(bot([[102, 0, 9]]), 100)).toEqual([100]);
  });
  it('at most three at once, the nearest cone first', () => {
    const many = bot([[101, 5, 0.5], [102, 6, 0.9], [103, 7, -1.1], [104, 8, 0.2]]);
    const ids = gazeLeaseIds(many, 100);
    expect(ids).toHaveLength(GAZE_LEASE_MAX);
    expect(ids[0]).toBe(100);
  });
  it('suspendGaze lets go of every id it is given, and the lease ends by itself', () => {
    const b = bot([[101, 4.95, 0.7]]);
    expect(suspendGaze(b, 'camp', [100, 101], 3000, 1000)).toBe(true);
    expect([...liveGazeLeases(b.gazeGuard, 1500)].sort()).toEqual([100, 101]);
    expect(liveGazeLeases(b.gazeGuard, 5000).size).toBe(0);
    expect(suspendGaze(b, 'camp', 100, 3000, 1000)).toBe(true);
    expect([...liveGazeLeases(b.gazeGuard, 1500)]).toEqual([100]);
  });
});

describe('where the hunt moves, and its count', () => {
  const at = (id: number, x: number, z: number, y = 64) => ({ id, position: { x, y, z } });
  it('the densest group of level ones within 128 m; none with fewer than two', () => {
    const here = { x: 0, y: 64, z: 0 };
    const list = [at(1, 90, 0), at(2, 95, 10), at(3, 100, -5), at(4, -40, 0), at(5, -45, 5), at(6, 200, 0), at(7, 90, 3, 80)];
    const g = densestGroup(here, list)!;
    expect(g.n).toBe(3);
    expect(g.x).toBeGreaterThan(85);
    expect(densestGroup(here, [at(1, 90, 0), at(2, 0, 120)])).toBeNull();
  });
  it('the count is told whole, with the goal when there is one', () => {
    const t = new HuntTally();
    t.kills = 9; t.pearls = 6; t.angered = 12; t.blows = 63; t.moves = 2; t.waitedMs = 48_400;
    expect(t.words(12, 11)).toBe('倒した 9 体・今回のパール 6 個（持ち物の合計 11 個、目標は合計 12 個）・怒らせた 12 体・打った 63 回・場所を替えた 2 回・待った 48 秒');
    expect(t.words()).not.toContain('目標');
  });
});
