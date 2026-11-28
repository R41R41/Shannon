import { expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { makeSim, type Sim } from '../helpers/physicsBody.js';
import { digRuleOf, goMovements, type GoState } from '../../src/services/minebot/utils/primitives/go.js';
import { cloudZoneAtCell, lyingCloudZones } from '../../src/services/minebot/utils/dragonDanger.js';

const state = (): GoState => ({ steps: 0, dug: 0, placed: 0, redraws: 0, veto: null, refused: 0, exposed: new Map(), avoid: new Set(), dugCells: new Set(), laidCells: new Set() });
const args = { maxDrop: 3, waterOk: false, maxDig: 0, maxPlace: 0, sprint: false };

/** A flat floor at y 18 (feet at 19), the dimension the End, and a dragon's breath cloud (the particle dragon_breath) laid at (x, 19, 0.5). */
function endWith(cloudX: number | null, start: [number, number, number] = [3.5, 19, 0.5], dimension = 'minecraft:the_end'): Sim {
  const s = makeSim((x, y, z) => y < 19 ? 'stone' : 'air', { start });
  (s.bot as any).game = { ...((s.bot as any).game ?? {}), dimension };
  if (cloudX !== null) {
    const meta: unknown[] = []; meta[8] = 3; meta[10] = { type: 'dragon_breath' };
    (s.bot as any).entities = { ...((s.bot as any).entities ?? {}), 900: { id: 900, name: 'area_effect_cloud', position: new Vec3(cloudX, 19, 0.5), metadata: meta } };
  }
  return s;
}
const movesFrom = (s: Sim, x: number, relax: Record<string, boolean> = {}) => {
  const m = goMovements(s.bot, args, digRuleOf(s.bot.registry, []), [], state(), relax);
  return m.getNeighbors({ x, y: 19, z: 0, remainingBlocks: 0 }).map((p: any) => `${p.x},${p.y},${p.z}`);
};

// the cloud's middle at x 12.5: it reaches 7 blocks and a half block more, so the cells from x 5 on are in it
it('does not step into a dragon cloud that lies in the End, and leaves the way away from it', () => {
  const moves = movesFrom(endWith(12.5), 4);
  expect(moves).toContain('3,19,0');
  expect(moves).not.toContain('5,19,0');
});

it('steps where it likes when the cloud is not the breath (another particle), or the dimension is not the End', () => {
  const s = endWith(12.5);
  ((s.bot as any).entities[900].metadata)[10] = { type: 'flame' };
  expect(movesFrom(s, 4)).toContain('5,19,0');
  expect(movesFrom(endWith(12.5, [3.5, 19, 0.5], 'minecraft:overworld'), 4)).toContain('5,19,0');
});

it('shuts nothing when the body stands in the cloud already (the way out is the first thing to find), and the lifted rule opens the way', () => {
  const inside = endWith(12.5, [9.5, 19, 0.5]);
  expect(movesFrom(inside, 9)).toEqual(expect.arrayContaining(['8,19,0', '10,19,0']));
  expect(movesFrom(endWith(12.5), 4, { dragon: true })).toContain('5,19,0');
  expect(movesFrom(endWith(12.5), 4, { hazards: true })).toContain('5,19,0');
});

it('reads a body one block up as over the cloud: its slab is half a block high', () => {
  const zones = lyingCloudZones(endWith(12.5).bot);
  expect(zones).toHaveLength(1);
  expect(zones[0].radius).toBeGreaterThanOrEqual(7);
  expect(cloudZoneAtCell(zones, 10, 19, 0)).toMatch(/竜の息の雲/u);
  expect(cloudZoneAtCell(zones, 10, 20, 0)).toBeNull();
  expect(cloudZoneAtCell(zones, 10, 16, 0)).toBeNull();
  expect(cloudZoneAtCell(zones, 25, 19, 0)).toBeNull();
});

// ---- the walk's way and the clouds (11/29: the 24th run's findings) ----
const addCloud = (s: Sim, id: number, x: number) => {
  const meta: unknown[] = []; meta[8] = 3; meta[10] = { type: 'dragon_breath' };
  (s.bot as any).entities = { ...((s.bot as any).entities ?? {}), [id]: { id, name: 'area_effect_cloud', position: new Vec3(x, 19, 0.5), metadata: meta } };
};
const addFireball = (s: Sim, id: number, x: number) => {
  (s.bot as any).entities = { ...((s.bot as any).entities ?? {}), [id]: { id, name: 'dragon_fireball', position: new Vec3(x, 30, 0.5), velocity: new Vec3(0, -0.5, 0), metadata: [] } };
};

it('keeps another cloud shut while the body stands in one: from cloud A it does not step into cloud B', () => {
  // A's middle at x 6.5 holds the body at 2.5 (cells -1 and on are in it); B's middle at -12.5 holds the cells -6 and farther
  const s = endWith(6.5, [2.5, 19, 0.5]);
  addCloud(s, 901, -12.5);
  expect(movesFrom(s, 2)).toEqual(expect.arrayContaining(['1,19,0', '3,19,0']));   // the way about inside A is not shut
  const fromEdge = movesFrom(s, -5);
  expect(fromEdge).toContain('-4,19,0');
  expect(fromEdge).not.toContain('-6,19,0');
  // the cloud lifted rule still opens it
  expect(movesFrom(s, -5, { dragon: true })).toContain('-6,19,0');
});

it('keeps out of where a fireball in the air is going to land, and of the cloud a fireball gone from sight has just laid', async () => {
  const { dragonHazards, pendingCloudZones } = await import('../../src/services/minebot/utils/dragonDanger.js');
  const s = endWith(null, [3.5, 19, 0.5]);
  addFireball(s, 77, 12.5);
  const zones = pendingCloudZones(s.bot);
  expect(zones).toHaveLength(1);
  expect(Math.abs(zones[0].centre.x - 12.5)).toBeLessThan(1);
  expect(movesFrom(s, 4)).not.toContain('5,19,0');
  expect(movesFrom(s, 4)).toContain('3,19,0');
  // the reflex looks once (it writes down what it saw), the ball goes, and the route search reads the landing without taking it from the reflex
  dragonHazards(s.bot, { now: Date.now() });
  delete (s.bot as any).entities[77];
  expect(pendingCloudZones(s.bot)).toHaveLength(1);
  expect(pendingCloudZones(s.bot)).toHaveLength(1);
  expect(movesFrom(s, 4)).not.toContain('5,19,0');
  const found = dragonHazards(s.bot, { now: Date.now(), along: [{ x: 8.5, y: 19, z: 0.5 }] });   // a place on the way near the landing
  expect(found.some(h => h.kind === 'breath' && h.pending)).toBe(true);
});

it('shuts a cloud at a fireball landing when the real cloud already lies there (the real one is the zone, once)', async () => {
  const { pendingCloudZones } = await import('../../src/services/minebot/utils/dragonDanger.js');
  const s = endWith(12.5);
  addFireball(s, 78, 12.5);
  expect(pendingCloudZones(s.bot)).toHaveLength(0);
});

it('the hands that walk with walkMovements keep out of the same clouds', async () => {
  const { walkMovements } = await import('../../src/services/minebot/utils/primitives/walk.js');
  const s = endWith(12.5);
  const m = walkMovements(s.bot, false);
  const names = m.getNeighbors({ x: 4, y: 19, z: 0, remainingBlocks: 0 }).map((p: any) => `${p.x},${p.y},${p.z}`);
  expect(names).toContain('3,19,0');
  expect(names).not.toContain('5,19,0');
  // standing in the cloud: no cell is shut by it
  const inside = endWith(12.5, [9.5, 19, 0.5]);
  const mi = walkMovements(inside.bot, false);
  expect(mi.getNeighbors({ x: 9, y: 19, z: 0, remainingBlocks: 0 }).map((p: any) => `${p.x},${p.y},${p.z}`)).toEqual(expect.arrayContaining(['8,19,0', '10,19,0']));
});

it('draws the way again when a cloud comes up on the part of it still ahead, and only then', async () => {
  const { cloudWatcher } = await import('../../src/services/minebot/utils/cloudWay.js');
  const { vi } = await import('vitest');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(10_000);
    const s = endWith(null, [-30.5, 19, 0.5]);
    const movements = goMovements(s.bot, args, digRuleOf(s.bot.registry, []), [], state(), {});
    const set: unknown[] = [];
    (s.bot as any).pathfinder = { movements, setMovements: (m: unknown) => set.push(m) };
    const route = Array.from({ length: 60 }, (_, i) => ({ x: -29.5 + i, y: 19, z: 0.5 }));
    const watch = cloudWatcher(s.bot, () => route);
    expect(watch()).toBe(false);                       // nothing new
    // a cloud well off the way (z far): only written into the movements, no redraw
    (s.bot as any).entities[950] = { id: 950, name: 'area_effect_cloud', position: new Vec3(0.5, 19, 40.5), metadata: (() => { const m: unknown[] = []; m[8] = 3; m[10] = { type: 'dragon_breath' }; return m; })() };
    vi.setSystemTime(10_400);
    expect(watch()).toBe(false);
    expect(set).toHaveLength(0);
    // a cloud on the way ahead of the body: the way is drawn again, once; the next look 0.4 s later does not again
    addCloud(s, 951, 0.5);
    vi.setSystemTime(10_800);
    expect(watch()).toBe(true);
    expect(set).toEqual([movements]);
    expect(cloudZonesCount(movements)).toBe(2);
    vi.setSystemTime(11_200);
    expect(watch()).toBe(false);
    // a cloud behind the body (the part of the way already walked) is no reason to draw it again
    (s.bot as any).entities[951].position = new Vec3(-60.5, 19, 0.5);
    delete (s.bot as any).entities[951];
    delete (s.bot as any).entities[950];
    vi.setSystemTime(12_500);
    expect(watch()).toBe(false);
    const moves = movements.getNeighbors({ x: -2, y: 19, z: 0, remainingBlocks: 0 }).map((p: any) => `${p.x},${p.y},${p.z}`);
    expect(moves).toContain('-1,19,0');                // the cloud that was ahead is gone and the zones followed
  } finally { vi.useRealTimers(); }
});
const cloudZonesCount = (m: any): number => (m.__cloudZones as unknown[]).length;
