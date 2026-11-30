import { describe, expect, it } from 'vitest';
import { makeSim, type Ground } from '../helpers/physicsBody.js';
import { DROP_FOE_BASE_COST, DROP_FOE_PER_CELL, dropFoeCost, EDGE_COST, EDGE_COST_FOE, EDGE_COST_HOLE_NETHER, edgeStepCost, FRAME_TOP_COST, foesOf, foeWithin, type Foe } from '../../src/services/minebot/utils/goStepCosts.js';
import { digRuleOf, goMovements, type GoState } from '../../src/services/minebot/utils/primitives/go.js';

// 11/30: the step costs for the 11/29 shoot's two deaths at an edge: the portal room (the body on the frames' ring pushed into lava by silverfish) and death 2 (ten cells down beside a hoglin).
const FLOOR = 64;

describe('edgeStepCost', () => {
  const flat: Ground = (_x, y) => (y < FLOOR ? 'stone' : 'air');
  it('flat ground costs nothing', () => { expect(edgeStepCost(flat, 0, FLOOR, 0, false)).toBe(0); });
  it('a cell with lava under the neighbour\'s feet level (1 to 3 down) costs 6, and 12 with a hostile within 12', () => {
    const pool: Ground = (x, y, z) => (x === 1 && z === 0 && y < FLOOR ? 'lava' : flat(x, y, z));
    expect(edgeStepCost(pool, 0, FLOOR, 0, false)).toBe(EDGE_COST);
    expect(edgeStepCost(pool, 0, FLOOR, 0, true)).toBe(EDGE_COST_FOE);
    expect(EDGE_COST).toBe(6);
    expect(EDGE_COST_FOE).toBe(12);
  });
  it('lava at the feet\'s own height beside is lavaBesideStepCost\'s, not counted twice', () => {
    const beside: Ground = (x, y, z) => (x === 1 && z === 0 && y === FLOOR ? 'lava' : flat(x, y, z));
    expect(edgeStepCost(beside, 0, FLOOR, 0, false)).toBe(0);
  });
  it('a hole 3 deep beside costs 6; one 2 deep does not', () => {
    const hole = (depth: number): Ground => (x, y, z) => (x === 1 && z === 0 && y >= FLOOR - depth ? 'air' : flat(x, y, z));
    expect(edgeStepCost(hole(3), 0, FLOOR, 0, false)).toBe(EDGE_COST);
    expect(edgeStepCost(hole(2), 0, FLOOR, 0, false)).toBe(0);
  });
  it('a calm Nether walk pays EDGE_COST_HOLE_NETHER (3) for a hole beside, still EDGE_COST for lava below, and the dearer of the two when a cell has both; a hostile near makes both 12', () => {
    const hole: Ground = (x, y, z) => (x === 1 && z === 0 && y >= FLOOR - 3 ? 'air' : flat(x, y, z));
    const both: Ground = (x, y, z) => (x === -1 && z === 0 && y < FLOOR ? 'lava' : hole(x, y, z));
    expect(EDGE_COST_HOLE_NETHER).toBe(3);
    expect(edgeStepCost(hole, 0, FLOOR, 0, false, EDGE_COST_HOLE_NETHER)).toBe(3);
    expect(edgeStepCost(hole, 0, FLOOR, 0, false)).toBe(EDGE_COST);
    expect(edgeStepCost(hole, 0, FLOOR, 0, true, EDGE_COST_HOLE_NETHER)).toBe(EDGE_COST_FOE);
    const pool: Ground = (x, y, z) => (x === 1 && z === 0 && y < FLOOR ? 'lava' : flat(x, y, z));
    expect(edgeStepCost(pool, 0, FLOOR, 0, false, EDGE_COST_HOLE_NETHER)).toBe(EDGE_COST);
    expect(edgeStepCost(both, 0, FLOOR, 0, false, EDGE_COST_HOLE_NETHER)).toBe(EDGE_COST);
  });
  it('the top of an end portal frame costs 30, whatever is beside it', () => {
    const frame: Ground = (x, y, z) => (x === 0 && z === 0 && y === FLOOR - 1 ? 'end_portal_frame' : flat(x, y, z));
    expect(edgeStepCost(frame, 0, FLOOR, 0, false)).toBe(FRAME_TOP_COST);
    expect(FRAME_TOP_COST).toBe(30);
  });
  it('a landing in the air is no edge (the cell has no floor to stand on)', () => {
    const air: Ground = (_x, y) => (y < FLOOR - 5 ? 'stone' : 'air');
    expect(edgeStepCost(air, 0, FLOOR, 0, false)).toBe(0);
  });
});

describe('dropFoeCost', () => {
  const hoglin: Foe = { x: 3.5, y: FLOOR - 10, z: 0.5, name: 'hoglin' };
  it('a fall of 10 landing within 8 of a hoglin costs more by the fall; a fall of one, or one landing far from it, does not', () => {
    expect(dropFoeCost({ y: FLOOR }, { x: 2, y: FLOOR - 10, z: 0 }, [hoglin])).toBe(DROP_FOE_BASE_COST + DROP_FOE_PER_CELL * 10);
    expect(dropFoeCost({ y: FLOOR }, { x: 2, y: FLOOR - 1, z: 0 }, [hoglin])).toBe(0);
    expect(dropFoeCost({ y: FLOOR }, { x: 30, y: FLOOR - 10, z: 0 }, [hoglin])).toBe(0);
    expect(dropFoeCost({ y: FLOOR }, { x: 2, y: FLOOR - 10, z: 0 }, [])).toBe(0);
  });
  it('foesOf keeps the hostile and the strong ones within range, and not players or items', () => {
    const entities = [
      { name: 'hoglin', position: { x: 3, y: 60, z: 0 } }, { name: 'zombie', position: { x: 4, y: 60, z: 0 } },
      { name: 'cow', position: { x: 2, y: 60, z: 0 } }, { name: 'item', position: { x: 1, y: 60, z: 0 } },
      { name: 'Steve', type: 'player', position: { x: 1, y: 60, z: 1 } }, { name: 'hoglin', position: { x: 90, y: 60, z: 0 } },
    ];
    const seen = foesOf(entities, { x: 0, y: 60, z: 0 }, 48, entity => entity.name === 'zombie');
    expect(seen.strong.map(foe => foe.name)).toEqual(['hoglin']);
    expect(seen.hostile.map(foe => foe.name)).toEqual(['hoglin', 'zombie']);
    expect(foeWithin(seen.hostile, 0, 60, 0, 12)).toBe(true);
    expect(foeWithin(seen.hostile, 40, 60, 0, 12)).toBe(false);
  });
});

describe('the go\'s movements add these once to a move', () => {
  const state = (): GoState => ({ steps: 0, dug: 0, placed: 0, redraws: 0, veto: null, refused: 0, exposed: new Map(), avoid: new Set(), dugCells: new Set(), laidCells: new Set() });
  const args = (drop = 3) => ({ maxDrop: drop, waterOk: false, maxDig: 0, maxPlace: 0, sprint: false as const });
  const costsFrom = (movements: any, from: { x: number; y: number; z: number }) => {
    const found = movements.getNeighbors({ x: from.x, y: from.y, z: from.z, remainingBlocks: 0, toBreak: [], toPlace: [] } as never) as Array<{ x: number; y: number; z: number; cost: number }>;
    return new Map(found.map(move => [`${move.x},${move.y},${move.z}`, move.cost]));
  };
  // A lava channel along x at z=0, 1 to 3 under the floor's height; the row z=1 is beside it.
  const channel: Ground = (x, y, z) => {
    if (Math.abs(x) > 20 || Math.abs(z) > 20) return null;
    if (z === 0 && y < FLOOR && y >= FLOOR - 3) return 'lava';
    return y < FLOOR ? 'stone' : 'air';
  };
  it('a step onto the row beside the lava channel costs more than the same step one row off; with a hostile within 12, more again', () => {
    const sim = makeSim(channel, { start: [0.5, FLOOR, 5.5] });
    const plain = goMovements(sim.bot, args(), digRuleOf(sim.bot.registry, []), [], state());
    const costs = costsFrom(plain, { x: 5, y: FLOOR, z: 2 });
    const edge = costs.get(`5,${FLOOR},1`)!, off = costs.get(`5,${FLOOR},3`)!;
    expect(edge - off).toBeGreaterThanOrEqual(EDGE_COST - 1e-9);
    sim.bot.entities = { 1: { id: 1, name: 'zombie', type: 'hostile', position: { x: 8, y: FLOOR, z: 6 } } } as never;
    const foe = goMovements(sim.bot, args(), digRuleOf(sim.bot.registry, []), [], state());
    const foeEdge = costsFrom(foe, { x: 5, y: FLOOR, z: 2 }).get(`5,${FLOOR},1`)!;
    expect(foeEdge - edge).toBeGreaterThanOrEqual(EDGE_COST_FOE - EDGE_COST - 1e-9);
  });
  it('a drop of 4 landing next to a hoglin costs more than the same drop with none about', () => {
    const cliff: Ground = (x, y, z) => (Math.abs(x) > 20 || Math.abs(z) > 20 ? null : x >= 4 ? (y < FLOOR - 4 ? 'stone' : 'air') : y < FLOOR ? 'stone' : 'air');
    const sim = makeSim(cliff, { start: [0.5, FLOOR, 0.5] });
    const plain = goMovements(sim.bot, args(5), digRuleOf(sim.bot.registry, []), [], state());
    const before = costsFrom(plain, { x: 3, y: FLOOR, z: 0 }).get(`4,${FLOOR - 4},0`);
    expect(before).toBeDefined();
    sim.bot.entities = { 1: { id: 1, name: 'hoglin', type: 'hostile', position: { x: 6, y: FLOOR - 4, z: 1 } } } as never;
    const withHoglin = goMovements(sim.bot, args(5), digRuleOf(sim.bot.registry, []), [], state());
    const after = costsFrom(withHoglin, { x: 3, y: FLOOR, z: 0 }).get(`4,${FLOOR - 4},0`)!;
    expect(after - before!).toBeGreaterThanOrEqual(DROP_FOE_BASE_COST + DROP_FOE_PER_CELL * 4 - 1e-9);
  });
});
