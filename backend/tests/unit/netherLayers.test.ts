import { describe, expect, it } from 'vitest';
import { clusterFloors, MAX_FLOORS, NetherLayers, planNether } from '../../src/services/minebot/utils/netherLayers.js';

describe('the floors of a cell', () => {
  it('are the clusters of standing heights, three at most, highest first, each with the share of columns at it', () => {
    const floors = clusterFloors([40, 41, 40, 41, 40, 41, 40, 41, 70, 71, 70, 71, 100, 100, 100], 16);
    expect(floors.length).toBe(3);
    expect(floors[0]!.y).toBe(100);
    expect(floors[1]!.y).toBeGreaterThanOrEqual(70);
    expect(floors[1]!.y).toBeLessThanOrEqual(71);
    expect(floors[2]!.y).toBeGreaterThanOrEqual(40);
    expect(floors[2]!.y).toBeLessThanOrEqual(41);
    expect(floors[2]!.share).toBeCloseTo(0.5, 1);
  });

  it('keeps no more than MAX_FLOORS, and drops a floor only a column in a dozen stands at', () => {
    const many = clusterFloors([30, 50, 70, 90, 110, 110, 110, 110, 70, 70, 70, 50, 50, 30], 14);
    expect(many.length).toBeLessThanOrEqual(MAX_FLOORS);
    expect(clusterFloors([60], 64)).toEqual([]);
    expect(clusterFloors([], 16)).toEqual([]);
  });

  it('reads a chunk into four cells, each with the floors of its own columns', () => {
    const layers = new NetherLayers();
    expect(layers.ingestChunk(0, 0, x => (x < 8 ? [70] : [40, 90]))).toBe(4);
    expect(layers.floorsOf(0, 0)!.map(f => f.y)).toEqual([70]);
    expect(layers.floorsOf(1, 0)!.map(f => f.y)).toEqual([90, 40]);
    expect(layers.floorsOf(9, 9)).toBeUndefined();
  });
});

describe('a way through the Nether floors', () => {
  const world = (floorsAt: (x: number, z: number) => number[] | null) => {
    const layers = new NetherLayers();
    for (let cx = 0; cx < 12; cx++) for (let cz = -3; cz < 3; cz++) layers.ingestChunk(cx, cz, floorsAt);
    return layers;
  };

  it('finds a way over a stair of small steps', () => {
    const stair = (x: number) => (x < 40 ? 60 : x < 56 ? 62 : x < 72 ? 64 : 66);
    const plan = planNether(world(x => [stair(x)]), { x: 4, y: 60, z: 4 }, { x: 180, y: 66, z: 4 });
    expect(plan.ok).toBe(true);
    expect(plan.lengthM).toBeGreaterThan(170);
    expect(plan.lengthM).toBeLessThan(200);
    expect(plan.cells[0]!.y).toBe(60);
    expect(plan.cells[plan.cells.length - 1]!.y).toBe(66);
  });

  it('changes floor on the way where the floors are cut: a high floor cut by a gap, a low floor cut by another, a middle floor under both', () => {
    // The high floor (y 90) is cut at x 64..95, the low floor (y 50) is cut at x 112..143, and a middle floor (y 70) joins them from x 56 to x 127.
    const floors = (x: number): number[] => [...(x >= 64 && x < 96 ? [] : [90]), ...(x >= 56 && x < 128 ? [70] : []), ...(x >= 112 && x < 144 ? [] : [50])];
    const layers = world(x => floors(x));
    const plan = planNether(layers, { x: 4, y: 90, z: 4 }, { x: 180, y: 90, z: 4 }, { stepUp: 20, stepDown: 20 });
    expect(plan.ok).toBe(true);
    expect(new Set(plan.cells.map(c => c.y)).size).toBeGreaterThan(1);
  });

  it('says there is no way when the floors do not meet, and when an end has no floor', () => {
    const layers = world(x => (x >= 64 && x < 96 ? [] : [60]));
    expect(planNether(layers, { x: 4, y: 60, z: 4 }, { x: 180, y: 60, z: 4 }).ok).toBe(false);
    expect(planNether(layers, { x: 4, y: 60, z: 4 }, { x: 80, y: 60, z: 4 }).ok).toBe(false);
  });

  it('a drop larger than the step down is not taken, a smaller one is', () => {
    const layers = world(x => [x < 64 ? 80 : 70]);
    expect(planNether(layers, { x: 4, y: 80, z: 4 }, { x: 120, y: 70, z: 4 }, { stepDown: 6 }).ok).toBe(false);
    expect(planNether(layers, { x: 4, y: 80, z: 4 }, { x: 120, y: 70, z: 4 }, { stepDown: 12 }).ok).toBe(true);
  });
});
