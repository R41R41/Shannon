import { describe, expect, it } from 'vitest';
import { bedDamage, landingBedBodyFireClear, landingBedFireClear } from '../../src/services/minebot/utils/dragonBedGeometry.js';
import { landingBurstDue } from '../../src/services/minebot/utils/dragonLandingPath.js';

const stand = { x: 0.5, y: 64, z: -1.5 };
const world = (fires: Array<[number, number, number]>, unread: Array<[number, number, number]> = []) => (p: { x: number; y: number; z: number }) => {
  if (unread.some(([x, y, z]) => x === p.x && y === p.y && z === p.z)) return null;
  const fire = fires.some(([x, y, z]) => x === p.x && y === p.y && z === p.z);
  return { name: fire ? 'fire' : 'air', boundingBox: 'empty', shapes: [] };
};

describe('fire left by a burst during a row', () => {
  it('lets the row go on when the fire is next to the body but not in its cells (the lab rows that ended on it)', () => {
    const read = world([[-1, 65, -3], [0, 64, -1]]);
    expect(landingBedFireClear(read as any, stand)).toBe(false);
    expect(landingBedBodyFireClear(read as any, stand)).toBe(true);
  });
  it('still refuses fire in the foot or head cell, and a neighbour that was never read', () => {
    expect(landingBedBodyFireClear(world([[0, 64, -2]]) as any, stand)).toBe(false);
    expect(landingBedBodyFireClear(world([[0, 65, -2]]) as any, stand)).toBe(false);
    expect(landingBedBodyFireClear(world([], [[1, 63, -1]]) as any, stand)).toBe(false);
  });
  it('counts a cell the body box reaches into when it stands on a cell edge', () => {
    expect(landingBedBodyFireClear(world([[0, 64, -3]]) as any, { x: 0.5, y: 64, z: -2.8 })).toBe(false);
    expect(landingBedBodyFireClear(world([[0, 64, -3]]) as any, { x: 0.5, y: 64, z: -1.5 })).toBe(true);
  });
});

describe('five-bed burst radius', () => {
  const due = (distance: number) => landingBurstDue({ phase: 3, now: 100, lastBlast: null, head: { x: 0, y: 64, z: 0 }, pillow: { x: distance, y: 64, z: 0 }, beds: 5, error: 0 });
  it('opens at 3.95 m, where a bed still does 35, and not beyond; four beds keep 2.07 m', () => {
    expect(due(3.9)).toBe(true); expect(due(3.95)).toBe(true); expect(due(4.0)).toBe(false);
    expect(bedDamage(3.95, 1)).toBeGreaterThanOrEqual(35 - 0.05);
    expect(landingBurstDue({ phase: 3, now: 100, lastBlast: null, head: { x: 0, y: 64, z: 0 }, pillow: { x: 2.5, y: 64, z: 0 }, beds: 4, error: 0 })).toBe(false);
  });
});
