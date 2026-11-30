import { describe, expect, it } from 'vitest';
import { countPocket, endermenWalkTo, POCKET_MAX_CELLS, pocketSizeWords, roofApproach } from '../../src/services/minebot/utils/walkPocket.js';
import { walkStepsFrom } from '../../src/services/minebot/utils/probeTools.js';
import type { BlockReader, MapBlock } from '../../src/services/minebot/utils/localMap.js';

// 11/30 (run 8a, fifth try): the floor a body walks on from a place, and the floor an enderman walks to a place from, counted up to a limit.
// Made-up worlds only: ground at y 63 (feet at 64), cut into by pits, with the cells given as a function.
const STONE: MapBlock = { name: 'stone', solid: true };
const AIR: MapBlock = { name: 'air', solid: false };
type Shape = (x: number, y: number, z: number) => boolean;   // true: a solid block
const worldOf = (solid: Shape, unloaded: (x: number, y: number, z: number) => boolean = () => false): BlockReader =>
  (x, y, z) => unloaded(x, y, z) ? null : (solid(x, y, z) ? STONE : AIR);

const FLOOR = 63;
const ground: Shape = (_x, y) => y <= FLOOR;
/** A square pit 5 wide cut `depth` into the ground (its floor is the ground's top minus depth). */
const pit = (depth: number): Shape => (x, y, z) => y <= FLOOR && !(Math.abs(x) <= 2 && Math.abs(z) <= 2 && y > FLOOR - depth);

describe('countPocket: where a body can walk to', () => {
  it('a plain goes on: open at the limit of cells, whichever way it is counted', () => {
    const read = worldOf(ground);
    const out = countPocket(read, [{ x: 0, y: 64, z: 0 }], { way: 'out' });
    expect(out.state).toBe('open');
    expect(out.cells).toBeGreaterThan(POCKET_MAX_CELLS);
    expect(countPocket(read, [{ x: 0, y: 64, z: 0 }], { way: 'in' }).state).toBe('open');
  });

  it('the floor of a deep pit is closed both ways: nothing walks down into it, and nothing walks out', () => {
    const read = worldOf(pit(7));
    const bottom = { x: 0, y: FLOOR - 6, z: 0 };
    const out = countPocket(read, [bottom], { way: 'out' });
    expect(out.state).toBe('closed');
    expect(out.cells).toBe(25);
    expect(out.width).toEqual({ x: 5, z: 5, y: 1 });
    const into = countPocket(read, [bottom], { way: 'in' });
    expect(into.state).toBe('closed');
    expect(into.cells).toBe(25);
    expect(out.has({ x: 2, y: FLOOR - 6, z: -2 })).toBe(true);
    expect(out.has({ x: 3, y: 64, z: 0 })).toBe(false);
  });

  it('a hollow three deep: a body drops into it and cannot climb out (closed out), and an enderman walks into it from the plain (open in)', () => {
    const read = worldOf(pit(3));
    const floor = { x: 0, y: FLOOR - 2, z: 0 };
    const out = countPocket(read, [floor], { way: 'out' });
    expect(out.state).toBe('closed');
    expect(out.cells).toBe(25);
    // the rim drops into the hollow: from the plain a body does walk down (3), so the way in is the plain's whole floor
    expect(countPocket(read, [floor], { way: 'in' }).state).toBe('open');
    // and the same drop is one of the body's own steps from the rim
    const steps: string[] = [];
    walkStepsFrom(read, { x: 3, y: 64, z: 0 }, (x, y, z) => steps.push(`${x},${y},${z}`));
    expect(steps).toContain(`2,${FLOOR - 2},0`);
  });

  it('a hollow one deep is no pocket: the body climbs out of it', () => {
    const read = worldOf(pit(1));
    expect(countPocket(read, [{ x: 0, y: FLOOR, z: 0 }], { way: 'out' }).state).toBe('open');
  });

  it('a cell next to the walk that is not loaded: unknown, not closed', () => {
    const read = worldOf(pit(7), (x, y) => x >= 3 && y >= FLOOR - 6 && y < 70);
    const out = countPocket(read, [{ x: 0, y: FLOOR - 6, z: 0 }], { way: 'out' });
    expect(out.state).toBe('unknown');
    expect(out.unknownBecause).toBe('unloaded');
  });

  it('out of time: unknown', () => {
    const out = countPocket(worldOf(pit(7)), [{ x: 0, y: FLOOR - 6, z: 0 }], { way: 'out', maxMs: -1 });
    expect(out.state).toBe('unknown');
    expect(out.unknownBecause).toBe('time');
  });

  it('says how big the floor is in words that carry no coordinates', () => {
    const out = countPocket(worldOf(pit(7)), [{ x: 0, y: FLOOR - 6, z: 0 }], { way: 'out' });
    expect(pocketSizeWords(out)).toBe('25 マス（東西 5・南北 5・上下 1）');
    expect(pocketSizeWords({ ...out, cells: 242, width: { x: 21, z: 25, y: 9 } })).toBe('約 240 マス（東西 21・南北 25・上下 9）');
    expect(pocketSizeWords({ ...out, cells: 3, width: { x: 2, z: 2, y: 1 } })).toBe('3 マス（東西 2・南北 2・上下 1）');
  });

  it('the cells that are walked to and back (a step across, one step up) share the count of the start', () => {
    const read = worldOf(ground);
    const out = countPocket(read, [{ x: 0, y: 64, z: 0 }], { way: 'out' });
    const both = out.both();
    expect(both.length).toBeGreaterThan(100);
    expect(both.every(cell => cell.y === 64)).toBe(true);
  });
});

describe('an enderman walking to a roof', () => {
  it('a roof at the bottom of a deep pit: the endermen outside cannot walk to it, the one inside can', () => {
    const read = worldOf(pit(7));
    const roof = { x: 0, y: FLOOR - 6, z: 0 };
    expect(roofApproach(read, roof).length).toBeGreaterThan(0);
    const outside = endermenWalkTo(read, roof, [{ x: 20.5, y: 64, z: 0.5 }, { x: -20.5, y: 64, z: 9.5 }]);
    expect(outside).toMatchObject({ state: 'closed', of: 2, comers: 0 });
    const mixed = endermenWalkTo(read, roof, [{ x: 20.5, y: 64, z: 0.5 }, { x: 2.5, y: FLOOR - 6, z: 1.5 }]);
    expect(mixed).toMatchObject({ state: 'closed', of: 2, comers: 1 });
  });

  it('a roof on the plain: no enderman is ruled out', () => {
    const way = endermenWalkTo(worldOf(ground), { x: 0, y: 64, z: 0 }, [{ x: 40.5, y: 64, z: 0.5 }]);
    expect(way.state).toBe('open');
    expect(way.comers).toBe(1);
  });

  it('a count that could not be made rules no one out', () => {
    const way = endermenWalkTo(worldOf(pit(7)), { x: 0, y: FLOOR - 6, z: 0 }, [{ x: 20.5, y: 64, z: 0.5 }], { maxMs: -1 });
    expect(way.state).toBe('unknown');
    expect(way.comers).toBe(way.of);
  });

  it('every enderman met on the way ends the count at once (the ground is not shut in against any of them)', () => {
    const read = worldOf(ground);
    const way = endermenWalkTo(read, { x: 0, y: 64, z: 0 }, [{ x: 3.5, y: 64, z: 3.5 }, { x: -4.5, y: 64, z: 2.5 }]);
    expect(way.state).toBe('open');
    expect(way.all).toBe(true);
    expect(way.pocket.cells).toBeLessThan(200);
  });

  it('one met among several does not end it: a closed count still says how many can come', () => {
    const read = worldOf(pit(7));
    const way = endermenWalkTo(read, { x: 0, y: FLOOR - 6, z: 0 }, [{ x: 2.5, y: FLOOR - 6, z: 1.5 }, { x: 20.5, y: 64, z: 0.5 }]);
    expect(way).toMatchObject({ state: 'closed', of: 2, comers: 1, all: false });
  });
});
