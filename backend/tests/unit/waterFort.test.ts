import { describe, expect, it } from 'vitest';
import type { BlockReader, MapBlock } from '../../src/services/minebot/utils/localMap.js';
import { eyeToBox, FORT_STRIKE_EYE_M, inStrikeReach, pondRadius, safeCells, standCell, waterCells } from '../../src/services/minebot/utils/waterFort.js';
import { chooseSite } from '../../src/services/minebot/utils/waterFortRun.js';

const stone: MapBlock = { name: 'end_stone', solid: true };
const air: MapBlock = { name: 'air', solid: false };
const water: MapBlock = { name: 'water', solid: false, level: 0 };
/** A flat floor at y=63 (feet at y=64), with edits. */
function world(edits: Record<string, MapBlock | null> = {}): BlockReader {
  return (x, y, z) => {
    const k = `${x},${y},${z}`;
    if (k in edits) return edits[k]!;
    return y <= 63 ? stone : air;
  };
}
const feet = { x: 0, y: 64, z: 0 };
/** The pond the game would make on a flat floor: a diamond of the given radius. */
const diamond = (r: number): BlockReader => {
  const edits: Record<string, MapBlock> = {};
  for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) if (Math.abs(x) + Math.abs(z) <= r) edits[`${x},64,${z}`] = water;
  return world(edits);
};

describe('where a pond will spread', () => {
  it('flat ground all round: seven cells', () => { expect(pondRadius(world(), feet)).toBe(7); });
  it('a block at the height of the feet limits it to the cells before it', () => {
    expect(pondRadius(world({ '3,64,0': stone }), feet)).toBe(2);
    expect(pondRadius(world({ '0,65,5': stone }), feet)).toBe(4);
  });
  it('a hole in the floor within eight cells (the water would run to it), a missing floor or an unloaded cell is no site', () => {
    expect(pondRadius(world({ '6,63,1': air }), feet)).toBe(0);
    expect(pondRadius(world({ '0,63,0': air }), feet)).toBe(0);
    expect(pondRadius(world({ '2,63,2': null }), feet)).toBe(0);
  });
  it('chooses the cell it stands on when that spreads, and a nearby one when that does not', () => {
    expect(chooseSite(world(), feet)).toMatchObject({ cell: feet, radius: 7 });
    // A block at the feet height one cell away: standing here the pond is 0 wide; a cell a few steps off spreads further.
    const edits = { '1,64,0': stone, '-1,64,0': stone, '0,64,1': stone, '0,64,-1': stone };
    const site = chooseSite(world(edits), feet);
    expect(site).not.toBeNull();
    expect(pondRadius(world(edits), site!.cell)).toBeGreaterThanOrEqual(4);
  });
  it('no site when every nearby cell is cramped', () => {
    const edits: Record<string, MapBlock> = {};
    for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) if ((x + z) % 2 === 0 && (x || z)) edits[`${x},64,${z}`] = stone;
    expect(chooseSite(world(edits), feet)).toBeNull();
  });
});

describe('where in the pond an enderman cannot reach, and where the sword can', () => {
  const full = diamond(7);
  it('the safe cells of a full pond are the middle ones (three cells from every bank)', () => {
    const water7 = waterCells(full, feet);
    expect(water7.size).toBe(1 + 2 * 7 * 8);
    const safe = safeCells(water7, feet);
    const keys = new Set(safe.map(c => `${c.x},${c.z}`));
    expect(keys.has('0,0')).toBe(true);
    expect(keys.has('3,0')).toBe(true);
    expect(keys.has('7,0')).toBe(false);
    expect(keys.has('4,0')).toBe(false);
    for (const c of safe) expect(Math.abs(c.x) + Math.abs(c.z)).toBeLessThanOrEqual(4);
  });
  it('a pond of radius 4 has only its middle; one of radius 3 has none', () => {
    expect(safeCells(waterCells(diamond(4), feet), feet).map(c => `${c.x},${c.z}`)).toEqual(['0,0']);
    expect(safeCells(waterCells(diamond(3), feet), feet)).toEqual([]);
  });
  it('an enderman at the bank is out of reach of a safe cell (1.43 on each axis) and the sword reaches it from one', () => {
    const safe = safeCells(waterCells(full, feet), feet);
    const enderman = { x: 8.5, y: 64, z: 0.5 };
    const plan = standCell(safe, [enderman], feet)!;
    expect(plan.inReach).toBe(true);
    const eye = { x: plan.cell.x + 0.5, y: 64 + 1.62, z: plan.cell.z + 0.5 };
    expect(inStrikeReach(eye, enderman)).toBe(true);
    expect(eyeToBox(eye, enderman)).toBeLessThanOrEqual(FORT_STRIKE_EYE_M);
    // The enderman's middle is more than its own reach (1.4283) and a margin from the body's middle on at least one axis.
    expect(Math.max(Math.abs(enderman.x - eye.x), Math.abs(enderman.z - eye.z))).toBeGreaterThan(1.4283 + 0.25);
  });
  it('every safe cell is out of reach of an enderman standing anywhere on land', () => {
    const safe = safeCells(waterCells(full, feet), feet);
    for (const cell of safe) {
      for (let x = -9; x <= 9; x++) for (let z = -9; z <= 9; z++) {
        if (Math.abs(x) + Math.abs(z) <= 7) continue; // water
        // The nearest point of that land cell toward the water is half a cell nearer than its middle.
        const gx = Math.max(Math.abs(x - cell.x) - 0.5, 0), gz = Math.max(Math.abs(z - cell.z) - 0.5, 0);
        expect(Math.max(gx, gz) + 0.5).toBeGreaterThan(1.4283);
      }
    }
  });
  it('with the enderman too far to reach from any safe cell it says so and goes to the nearest', () => {
    const plan = standCell(safeCells(waterCells(full, feet), feet), [{ x: 30.5, y: 64, z: 0.5 }], feet)!;
    expect(plan.inReach).toBe(false);
    expect(plan.cell.x).toBeGreaterThan(0);
  });
  it('the distance from an eye to a box', () => {
    expect(eyeToBox({ x: 0, y: 65.6, z: 0 }, { x: 4, y: 64, z: 0 })).toBeCloseTo(3.7);
    expect(eyeToBox({ x: 0, y: 66, z: 0 }, { x: 0, y: 64, z: 0 })).toBe(0);
  });
});
