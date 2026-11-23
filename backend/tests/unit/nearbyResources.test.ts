import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { caneStandsOf, lavaPoolsOf, nearbyResources, treesOf } from '../../src/services/minebot/utils/nearbyResources.js';

/**
 * Run 7 (11/11): the planner saw "oak_log×12" and one cow at 9.5 m, and took the cow and the minimum of wood. The body lists by purpose, with counts and the nearest few places:
 * trees (touching logs are one tree), food animals, a village's hay and fields, with how far each count reaches. It does not say what is enough.
 */
const require = createRequire(import.meta.url);

function worldWith(blocks: Array<[number, number, number, string]>) {
  const registry = require('prismarine-registry')('1.20.4');
  const Chunk = require('prismarine-chunk')(registry);
  const World = require('prismarine-world')(registry);
  const world = new World(null, null);
  const columns = new Map<string, any>();
  for (const [x, y, z, name] of blocks) {
    const key = `${x >> 4},${z >> 4}`;
    let column = columns.get(key);
    if (!column) { column = new Chunk({ minY: 0, worldHeight: 256 }); columns.set(key, column); }
    // 'lava~3': a fluid at that level (its state is the source's plus the level).
    const [base, level] = name.split('~');
    column.setBlockStateId(new Vec3(x & 15, y, z & 15), level === undefined ? registry.blocksByName[base].defaultState : registry.blocksByName[base].minStateId + Number(level));
  }
  for (const [key, column] of columns) { const [cx, cz] = key.split(',').map(Number); world.sync.setColumn(cx, cz, column); }
  return { registry, world };
}

const bodyIn = (built: ReturnType<typeof worldWith>, feet: Vec3, extra: Record<string, unknown> = {}) => Object.assign(new EventEmitter(), {
  entity: { id: 1, position: feet, yaw: 0, onGround: true }, entities: {}, game: { dimension: 'overworld' }, registry: built.registry, world: built.world.sync,
  blockAt: (position: Vec3, e?: boolean) => built.world.sync.getBlock(position, e), ...extra,
}) as never;
const trunk = (x: number, z: number, y = 40, height = 4): Array<[number, number, number, string]> => Array.from({ length: height }, (_, i) => [x, y + i, z, 'oak_log']);

describe('nearby resources', () => {
  it('lists wood as logs and trees (touching logs are one), the nearest three trees by their foot, and how far the count reaches', () => {
    const built = worldWith([...trunk(5, 3), ...trunk(6, 4), ...trunk(20, 3), ...trunk(30, 9), ...trunk(60, 3)]);
    const list = nearbyResources(bodyIn(built, new Vec3(0.5, 40, 0.5)), 1_000);
    const wood = list.find(entry => entry.purpose === 'wood')!;
    expect(wood).toMatchObject({ kind: 'oak_log', count: 20, trees: 4, range: 128 });
    expect(wood.sites).toHaveLength(3);
    expect(wood.sites[0]).toMatchObject({ x: 5, y: 40, z: 3, note: 'oak_log 幹 8 本' });
    expect(wood.sites[1]).toMatchObject({ x: 20, y: 40, z: 3 });
  });

  it('groups touching logs into one tree with its lowest log as the foot', () => {
    const hits = [[5, 41, 3], [5, 40, 3], [6, 42, 4], [30, 40, 3]].map(([x, y, z]) => ({ name: 'oak_log', position: new Vec3(x, y, z), distance: Math.hypot(x, z) }));
    const trees = treesOf(hits);
    expect(trees).toHaveLength(2);
    expect(trees[0]).toMatchObject({ foot: { x: 5, y: 40, z: 3 }, logs: 3 });
  });

  it('counts food animals within 48 m by kind with their ids, nearest first; none when none is told of', () => {
    const built = worldWith([[3, 39, 3, 'stone']]);
    const entities = {
      7: { id: 7, name: 'cow', position: new Vec3(12, 40, 3) }, 8: { id: 8, name: 'cow', position: new Vec3(20, 40, 3) }, 9: { id: 9, name: 'sheep', position: new Vec3(30, 40, 3) },
      10: { id: 10, name: 'cow', position: new Vec3(90, 40, 3) }, 11: { id: 11, name: 'zombie', position: new Vec3(4, 40, 3) },
    };
    const list = nearbyResources(bodyIn(built, new Vec3(0.5, 40, 0.5), { entities }), 1_000);
    const animals = list.filter(entry => entry.purpose === 'food_animal');
    expect(animals.map(entry => [entry.kind, entry.count])).toEqual([['cow', 2], ['sheep', 1]]);
    expect(animals[0].sites[0]).toMatchObject({ x: 12, y: 40, z: 3, note: '#7' });
    expect(animals[0].range).toBe(48);
    expect(nearbyResources(bodyIn(built, new Vec3(0.5, 40, 0.5)), 1_000).some(entry => entry.purpose === 'food_animal')).toBe(false);
  });

  it('names the standing sugar cane by stand: its root, how high, and whether water touches the soil (the map shows it as grass)', () => {
    const cane = (x: number, z: number, height: number): Array<[number, number, number, string]> => [[x, 39, z, 'sand'], ...Array.from({ length: height }, (_, i): [number, number, number, string] => [x, 40 + i, z, 'sugar_cane'])];
    const built = worldWith([[7, 39, 5, 'water'], ...cane(6, 5, 3), ...cane(6, 6, 1), ...cane(30, 20, 2), [31, 39, 31, 'stone'], [31, 40, 31, 'wheat']]);
    const list = nearbyResources(bodyIn(built, new Vec3(0.5, 40, 0.5)), 1_000);
    const entry = list.find(item => item.purpose === 'plant' && item.kind === 'sugar_cane')!;
    expect(entry).toMatchObject({ count: 3, range: 96 });
    expect(entry.sites[0]).toMatchObject({ x: 6, y: 40, z: 5 });
    expect(entry.sites[0].note).toContain('高さ 3 段');
    expect(entry.sites[0].note).toContain('水に接する');
    // The stand next to it (6,6) is the same field: not named again; the far one is.
    expect(entry.sites).toHaveLength(2);
    expect(entry.sites[1]).toMatchObject({ x: 30, z: 20 });
    expect(entry.sites[1].note).toContain('水に接しない');
    expect(list.find(item => item.purpose === 'plant' && item.kind === 'wheat')).toMatchObject({ count: 1 });
    // No cane: said as none within its range (and no other plant is said).
    expect(nearbyResources(bodyIn(worldWith([[3, 39, 3, 'stone']]), new Vec3(0.5, 40, 0.5)), 1_000).filter(item => item.purpose === 'plant')).toEqual([{ purpose: 'plant', kind: 'sugar_cane', count: 0, range: 96, sites: [] }]);
  });

  it('says the growth of a crop as its stage over the last stage (a young one gives only its seed when dug), and 育った at the last', () => {
    const built = worldWith([[31, 39, 31, 'stone'], [31, 40, 31, 'wheat'], [20, 39, 20, 'stone'], [20, 40, 20, 'beetroots']]);
    const list = nearbyResources(bodyIn(built, new Vec3(0.5, 40, 0.5)), 1_000);
    expect(list.find(item => item.purpose === 'plant' && item.kind === 'wheat')!.sites[0].note).toBe('育ち中 0/7');
    expect(list.find(item => item.purpose === 'plant' && item.kind === 'beetroots')!.sites[0].note).toBe('育ち中 0/3');
    const grown = worldWith([[31, 39, 31, 'stone']]);
    const registry = grown.registry;
    grown.world.sync.setBlockStateId(new Vec3(31, 40, 31), registry.blocksByName.wheat.minStateId + 7);
    expect(nearbyResources(bodyIn(grown, new Vec3(0.5, 40, 0.5)), 1_000).find(item => item.kind === 'wheat')!.sites[0].note).toBe('育った');
  });

  it('groups cane hits by column with the lowest cane as the root', () => {
    const hits = [[6, 41, 5], [6, 40, 5], [6, 42, 5], [9, 40, 5]].map(([x, y, z]) => ({ name: 'sugar_cane', position: new Vec3(x, y, z), distance: Math.hypot(x, z) }));
    expect(caneStandsOf(hits)).toMatchObject([{ root: { x: 6, y: 40, z: 5 }, height: 3 }, { root: { x: 9, y: 40, z: 5 }, height: 1 }]);
  });

  it('lists a village\'s hay and fields up to 128 m, the hay with how much bread it makes', () => {
    const hay: Array<[number, number, number, string]> = [[100, 40, 5, 'hay_block'], [101, 40, 5, 'hay_block'], [110, 40, 20, 'hay_block']];
    const built = worldWith([...hay, [112, 40, 20, 'wheat']]);
    const bot = bodyIn(built, new Vec3(0.5, 40, 0.5), { landmarks: [{ kind: 'village', position: { x: 105, y: 40, z: 10 } }] });
    const list = nearbyResources(bot, 1_000);
    const hayEntry = list.find(entry => entry.purpose === 'food_village' && entry.kind === 'hay_block')!;
    expect(hayEntry).toMatchObject({ count: 3, range: 128 });
    expect(hayEntry.sites[0]).toMatchObject({ x: 100, y: 40, z: 5, note: '作れば最大パン 9' });
    expect(list.some(entry => entry.purpose === 'food_village' && entry.kind === 'wheat')).toBe(true);
    // No village known: no list of its food.
    expect(nearbyResources(bodyIn(built, new Vec3(0.5, 40, 0.5)), 1_000).some(entry => entry.purpose === 'food_village')).toBe(false);
  });
});

// Run 8 (11/13): pools at y 20, -19, -45 and -55 were in sight; the planner was given only the nearest source (27 down across a cave) and took 191 s to reach it.
describe('nearby lava pools', () => {
  const pools = (): Array<[number, number, number, string]> => [
    [6, 38, 0, 'lava'], [7, 38, 0, 'lava'],                       // 2 sources, 2 down, open above
    [20, 10, 0, 'lava'], [20, 11, 0, 'stone'],                     // 1 source, 30 down, covered
    [-30, 60, 5, 'lava'], [-31, 60, 5, 'lava'], [-31, 61, 6, 'lava'], // 3 sources (a corner touch), 20 up
    [3, 40, 3, 'lava~3'], [3, 40, 4, 'lava~2'],                   // flows only: not a pool
    [100, 40, 0, 'lava'],                                          // beyond 96 m
  ];
  it('lists the pools at every height, nearest three by their nearest source, with sources, across, up or down and cover', () => {
    const built = worldWith(pools());
    const lava = nearbyResources(bodyIn(built, new Vec3(0.5, 40, 0.5)), 1_000).find(entry => entry.purpose === 'lava')!;
    expect(lava).toMatchObject({ kind: 'lava', count: 6, pools: 3, range: 96 });
    expect(lava.sites.map(site => [site.x, site.y, site.z])).toEqual([[6, 38, 0], [20, 10, 0], [-30, 60, 5]]);
    expect(lava.sites[0].note).toBe('源 2・足から 水平 6m・高さ -2・覆い ×');
    expect(lava.sites[1].note).toBe('源 1・足から 水平 20m・高さ -30・覆い ○');
    expect(lava.sites[2].note).toContain('源 3・');
    expect(lava.sites[2].note).toContain('高さ +20');
  });
  it('says nothing of lava in the Nether, and says none was seen in the overworld when there is none', () => {
    const built = worldWith(pools());
    const nether = nearbyResources(bodyIn(built, new Vec3(0.5, 40, 0.5), { game: { dimension: 'the_nether' } }), 1_000);
    expect(nether.some(entry => entry.purpose === 'lava')).toBe(false);
    const dry = nearbyResources(bodyIn(worldWith([[3, 39, 3, 'stone']]), new Vec3(0.5, 40, 0.5)), 1_000);
    expect(dry.find(entry => entry.purpose === 'lava')).toEqual({ purpose: 'lava', kind: 'lava', count: 0, pools: 0, range: 96, sites: [] });
  });
  it('groups touching sources into one pool', () => {
    const hits = [[1, 0, 0], [2, 0, 0], [3, 1, 1], [10, 0, 0]].map(([x, y, z]) => ({ name: 'lava', position: new Vec3(x, y, z), distance: Math.hypot(x, y, z) }));
    expect(lavaPoolsOf(hits).map(pool => pool.sources)).toEqual([3, 1]);
  });
});
