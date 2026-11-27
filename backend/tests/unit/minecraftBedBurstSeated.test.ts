import { describe, expect, it } from 'vitest';
import { landingBedRefusalSearch, type BedSearch } from '../../src/services/minebot/utils/dragonBedGeometry.js';
import { seatedYawAhead } from '../../src/services/minebot/utils/primitives/bedBurst.js';
import { dragonHeadVanilla } from '../../src/services/minebot/utils/dragonHeadVanilla.js';
import { landingDragonBoxes, type LandingPoint } from '../../src/services/minebot/utils/dragonLandingPath.js';

const refuse = (layout: any, stand: any, pose: LandingPoint, seated: boolean) => {
  const read = (at: { y: number }) => at.y < Math.floor(stand.y) ? { name: 'bedrock', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] } : { name: 'air', boundingBox: 'empty', shapes: [] };
  const search: BedSearch<string | null> = landingBedRefusalSearch(layout, stand, [pose], read as any, 20, .5, {}, undefined, seated);
  let r = search.next(); while (!r.done) r = search.next(); return r.value;
};
const perched = (position = { x: 0.5, y: 64, z: 0.5 }, yaw = 0): LandingPoint => {
  const h = dragonHeadVanilla({ position, yaw, yRotA: 0, p: 0, hy: -1 })!;
  return { tick: 1, observedTick: 1, forecastTick: 1, phase: 6, position, yaw, velocity: { x: 0, y: 0, z: 0 }, yRotA: 0, p: 0, hy: -1, head: h.feet, headBox: h.box };
};
const layoutAround = (stand: { x: number; y: number; z: number }) => {
  const head = { x: Math.floor(stand.x) + 2, y: Math.floor(stand.y) + 1, z: Math.floor(stand.z) };
  return { head, foot: { ...head, x: head.x + 1 }, stand, screen: [], supports: [], selfExposure: 0, headDistance: 0, headDamage: 0, score: 0 };
};

describe('perched bed train: which dragon parts refuse a stand', () => {
  it('a perched dragon\'s wings only push (no damage at the perch), so a stand inside the wing box is not refused for the wings', () => {
    const pose = perched(), stand = { x: 4.5, y: 61, z: 0.5 };
    const wing = landingDragonBoxes(pose).slice(3);
    expect(wing.some(b => stand.x > b.minX && stand.x < b.maxX && stand.z > b.minZ && stand.z < b.maxZ && stand.y + 1.8 > b.minY && stand.y < b.maxY)).toBe(true);
    expect(refuse(layoutAround(stand), stand, pose, false)).toBe('landing_stand_under_wings');
    expect(refuse(layoutAround(stand), stand, pose, true)).not.toMatch(/landing_stand_/);
  });
  it('still refuses a stand in the perched head, whatever the flag says', () => {
    const pose = perched(), stand = { x: pose.head.x, y: 62, z: pose.head.z };
    expect(refuse(layoutAround(stand), stand, pose, true)).toBe('landing_stand_in_dragon');
  });
});

describe('the perched head', () => {
  it('lies 6.5 m from the body along its yaw and one block below it (vanilla part offset, p 0, hy -1)', () => {
    const body = { x: 0.5, y: 67.9, z: 0.5 }, h = dragonHeadVanilla({ position: body, yaw: Math.PI / 2, yRotA: 0, p: 0, hy: -1 })!;
    expect(h.feet.x).toBeCloseTo(7, 6); expect(h.feet.z).toBeCloseTo(0.5, 6); expect(h.feet.y).toBeCloseTo(66.9, 6);
  });
});

describe('the perched yaw ahead', () => {
  const log = [{ tick: 100, yaw: 1.0 }, { tick: 103, yaw: 1.06 }];
  it('carries the turning rate on while yaw packets are still arriving', () => {
    expect(seatedYawAhead(log, 104, 2)).toBeCloseTo(1.06 + 0.02 * 4, 9);
  });
  it('stops turning once no packet has come for more than a packet gap (a settled head does not swing on)', () => {
    expect(seatedYawAhead(log, 140, 2)).toBe(1.06);
  });
});
