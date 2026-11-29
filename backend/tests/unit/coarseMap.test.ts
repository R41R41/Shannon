import { describe, expect, it } from 'vitest';
import { CoarseMap, K_LAND, K_LAVA, K_WATER, parseMap, serializeMap, type Sample } from '../../src/services/minebot/utils/coarseMap.js';
import { blockClass, columnSampler, coarseMapOf, C_HAZARD, C_LAVA, C_PASS, C_SOLID, C_TREE, C_WATER } from '../../src/services/minebot/utils/coarseMapBot.js';

const flat = (y = 64): ((x: number, z: number) => Sample) => () => ({ k: 'land', y });

describe('the coarse map reads a chunk into four 8x8 cells', () => {
  it('flat ground is land at its height with nothing in the way', () => {
    const map = new CoarseMap();
    expect(map.ingestChunk(3, -2, flat(70))).toBe(4);
    const cell = map.get(6, -4)!;
    expect(cell).toMatchObject({ kind: K_LAND, y: 70, water: 0, tree: 0, cliff: 0, lava: 0, shore: false, hint: false });
    expect(cell.relief).toBe(0);
    expect(map.get(7, -3)?.kind).toBe(K_LAND);
    expect(map.get(8, -4)).toBeNull();
    expect(map.seenCells()).toBe(4);
  });

  it('water is water, a part of water makes a shore with the share', () => {
    const map = new CoarseMap();
    // The chunk's west half water, east half land: its western cells are water, its eastern land.
    map.ingestChunk(0, 0, x => (x < 8 ? { k: 'water', y: 62 } : { k: 'land', y: 64 }));
    expect(map.get(0, 0)).toMatchObject({ kind: K_WATER, shore: false });
    expect(map.get(0, 0)!.water).toBeGreaterThan(0.99);
    expect(map.get(1, 0)).toMatchObject({ kind: K_LAND, water: 0 });
    // A river 4 blocks wide through a cell.
    map.ingestChunk(1, 0, x => (x % 8 >= 2 && x % 8 < 6 ? { k: 'water', y: 62 } : { k: 'land', y: 64 }));
    const river = map.get(2, 0)!;
    expect(river.kind).toBe(K_LAND);
    expect(river.shore).toBe(true);
    expect(river.water).toBeGreaterThan(0.3);
    expect(river.water).toBeLessThan(0.7);
  });

  it('lava from 15% of a cell makes it a lava cell', () => {
    const map = new CoarseMap();
    map.ingestChunk(0, 0, x => (x % 8 < 2 ? { k: 'lava', y: 30 } : { k: 'land', y: 64 }));
    expect(map.get(0, 0)!.kind).toBe(K_LAVA);
    expect(map.get(0, 0)!.lava).toBeGreaterThan(0.15);
  });

  it('counts trees, cliff edges and the spread of the ground', () => {
    const map = new CoarseMap();
    map.ingestChunk(0, 0, (x, z) => ({ k: 'land', y: 64, ...(x % 4 === 0 && z % 4 === 0 ? { tree: true } : {}) }));
    expect(map.get(0, 0)!.tree).toBeGreaterThan(0.2);
    expect(map.get(0, 0)!.tree).toBeLessThan(0.3);
    // A wall: ground 10 blocks higher from x = 12.
    const wall = new CoarseMap();
    wall.ingestChunk(0, 0, x => ({ k: 'land', y: x < 12 ? 64 : 74 }));
    expect(wall.get(1, 0)!.cliff).toBeGreaterThan(0.1);
    expect(wall.get(1, 0)!.relief).toBeGreaterThan(3);
    expect(wall.get(0, 0)!.cliff).toBe(0);
  });

  it('keeps a negative height, and a chunk with nothing to sample stays unseen', () => {
    const map = new CoarseMap();
    map.ingestChunk(0, 0, flat(-20));
    expect(map.get(0, 0)!.y).toBe(-20);
    expect(map.ingestChunk(5, 5, () => null)).toBe(0);
    expect(map.get(10, 10)).toBeNull();
  });

  it('hands a window of typed arrays to the planner', () => {
    const map = new CoarseMap();
    map.ingestChunk(0, 0, flat(66));
    const win = map.window(-1, -1, 4, 4);
    expect(win.kind[0]).toBe(0);
    expect(win.kind[1 * 4 + 1]).toBe(K_LAND);
    expect(win.y[1 * 4 + 1]).toBe(66);
    expect(win.kind[3 * 4 + 3]).toBe(0);
  });
});

describe('the world check', () => {
  const sample = (y: number) => (): Sample => ({ k: 'land', y });
  it('a world made new under the same name is noticed after a dozen chunks that do not look the same', () => {
    const map = new CoarseMap();
    for (let i = 0; i < 20; i++) map.ingestChunk(i, 0, sample(64));
    for (let i = 0; i < 11; i++) map.ingestChunk(i, 0, sample(95));
    expect(map.worldChanged()).toBe(false);
    map.ingestChunk(11, 0, sample(95));
    expect(map.worldChanged()).toBe(true);
  });

  it('a few changed chunks (a felled wood, a dug pit) are not a new world', () => {
    const map = new CoarseMap();
    for (let i = 0; i < 20; i++) map.ingestChunk(i, 0, sample(64));
    for (let i = 0; i < 20; i++) map.ingestChunk(i, 0, i < 3 ? sample(80) : sample(64));
    expect(map.worldChanged()).toBe(false);
  });
});

describe('the file', () => {
  it('writes and reads back the same cells, and refuses another world, a cut file and a stranger', () => {
    const map = new CoarseMap();
    map.ingestChunk(-40, 17, (x, z) => ({ k: x % 3 ? 'land' : 'water', y: 60 + (z % 5) }));
    map.ingestChunk(90, -3, flat(100));
    const bytes = serializeMap(map, 'world-a');
    const back = parseMap(bytes, 'world-a')!;
    expect(back.seenCells()).toBe(map.seenCells());
    expect(back.get(-80, 34)).toEqual(map.get(-80, 34));
    expect(back.get(181, -5)).toEqual(map.get(181, -5));
    expect(parseMap(bytes, 'world-b')).toBeNull();
    expect(parseMap(bytes.slice(0, bytes.length - 5), 'world-a')).toBeNull();
    expect(parseMap(new TextEncoder().encode('not a map'), 'world-a')).toBeNull();
  });

  it('a square of 1,024 m is 128 KB of cells', () => {
    const map = new CoarseMap();
    for (let cx = 0; cx < 64; cx++) for (let cz = 0; cz < 64; cz++) map.ingestChunk(cx, cz, flat());
    expect(map.seenCells()).toBe(128 * 128);
    // 1024 m square, in pages of 256 m: 16 pages of 8 KB.
    expect(map.pages.size).toBe(16);
    expect(serializeMap(map, 'w').length).toBeLessThan(16 * 8200 + 100);
  });

  it('puts what a body read over what a file said', () => {
    const old = new CoarseMap(), newer = new CoarseMap();
    old.ingestChunk(0, 0, flat(60)); old.ingestChunk(1, 0, flat(60));
    newer.ingestChunk(1, 0, flat(75));
    old.overlay(newer);
    expect(old.get(0, 0)!.y).toBe(60);
    expect(old.get(2, 0)!.y).toBe(75);
  });

  it('a sketch from the biome memory does not cover a cell read from the file', () => {
    const old = new CoarseMap(), sketch = new CoarseMap();
    old.ingestChunk(0, 0, flat(60));
    sketch.seedFromBiomes({ '0,0': 'ocean', '1,0': 'ocean' });
    old.overlay(sketch);
    expect(old.get(0, 0)).toMatchObject({ kind: K_LAND, hint: false });
    expect(old.get(2, 0)).toMatchObject({ kind: K_WATER, hint: true });
  });
});

describe('what the place memory already knows by chunk', () => {
  it('an ocean is water and a river a strip, until the first real look', () => {
    const map = new CoarseMap();
    expect(map.seedFromBiomes({ '0,0': 'deep_ocean', '1,0': 'river', '2,0': 'plains' })).toBe(8);
    expect(map.get(0, 0)).toMatchObject({ kind: K_WATER, hint: true });
    expect(map.get(2, 0)).toMatchObject({ kind: K_LAND, hint: true, shore: true });
    expect(map.get(4, 0)).toBeNull();
    map.ingestChunk(0, 0, flat(64));
    expect(map.get(0, 0)).toMatchObject({ kind: K_LAND, hint: false });
    // Looking over a hint is not a mismatch.
    expect(map.checked).toBe(0);
  });
});

describe('reading the ground of a loaded column', () => {
  // A column whose blocks come from a function of (x, y, z); state ids are the class numbers themselves.
  const column = (blocks: (x: number, y: number, z: number) => number, topSection = 5) => ({
    minY: -64,
    sections: Array.from({ length: 24 }, (_, i) => (i <= topSection + 4 ? { isEmpty: () => false } : { isEmpty: () => true })),
    getBlockStateId: (p: { x: number; y: number; z: number }) => blocks(p.x, p.y, p.z),
  });
  const id = (c: number) => c;

  it('finds the ground under air and plants, and water by its face', () => {
    const sampler = columnSampler(column((x, y) => (x < 8 ? (y <= 63 ? C_SOLID : C_PASS) : y <= 40 ? C_SOLID : y <= 62 ? C_WATER : C_PASS)), id);
    expect(sampler(3, 3)).toEqual({ k: 'land', y: 63 });
    expect(sampler(12, 3)).toEqual({ k: 'water', y: 62 });
  });

  it('a log or leaves at the head over the ground is a tree; a canopy high above is not', () => {
    const trunk = columnSampler(column((_x, y) => (y <= 63 ? C_SOLID : y <= 65 ? C_TREE : C_PASS)), id);
    expect(trunk(1, 1)).toEqual({ k: 'land', y: 63, tree: true });
    const canopy = columnSampler(column((_x, y) => (y <= 63 ? C_SOLID : y >= 69 && y <= 71 ? C_TREE : C_PASS)), id);
    expect(canopy(1, 1)).toEqual({ k: 'land', y: 63 });
  });

  it('lava and a hazard', () => {
    expect(columnSampler(column((_x, y) => (y <= 30 ? C_SOLID : y <= 40 ? C_LAVA : C_PASS)), id)(0, 0)).toEqual({ k: 'lava', y: 40 });
    expect(columnSampler(column((_x, y) => (y < 63 ? C_SOLID : y === 63 ? C_HAZARD : C_PASS)), id)(0, 0)).toEqual({ k: 'land', y: 63, tree: true });
  });

  it('a column with nothing in it gives no sample, and a section list that is all empty is not scanned', () => {
    expect(columnSampler(column(() => C_PASS), id)(0, 0)).toBeNull();
    const reads: number[] = [];
    const empty = { minY: -64, sections: Array.from({ length: 24 }, () => ({ isEmpty: () => true })), getBlockStateId: (p: { y: number }) => { reads.push(p.y); return C_PASS; } };
    columnSampler(empty, id)(0, 0);
    expect(reads.length).toBeLessThan(5);
  });

  it('names blocks by what they are for the surface', () => {
    expect(blockClass('stone')).toBe(C_SOLID);
    expect(blockClass('grass_block')).toBe(C_SOLID);
    expect(blockClass('short_grass')).toBe(C_PASS);
    expect(blockClass('oak_leaves')).toBe(C_TREE);
    expect(blockClass('spruce_log')).toBe(C_TREE);
    expect(blockClass('water')).toBe(C_WATER);
    expect(blockClass('seagrass')).toBe(C_WATER);
    expect(blockClass('lava')).toBe(C_LAVA);
    expect(blockClass('cactus')).toBe(C_HAZARD);
  });
});

describe('the body fills the map from the chunks it receives', () => {
  const makeBot = (dimension = 'overworld') => {
    const handlers: Record<string, Array<(...args: any[]) => void>> = {};
    const columns = new Map<string, any>();
    const bot: any = {
      game: { dimension },
      registry: { blocksByStateId: { 1: { name: 'stone' }, 0: { name: 'air' } } },
      world: {
        getColumns: () => [...columns].map(([k, column]) => { const [chunkX, chunkZ] = k.split(',').map(Number); return { chunkX, chunkZ, column }; }),
        getColumn: (x: number, z: number) => columns.get(`${x},${z}`),
      },
      on: (event: string, fn: (...args: any[]) => void) => { (handlers[event] ??= []).push(fn); },
    };
    const ground = (top: number) => ({ minY: -64, sections: Array.from({ length: 24 }, () => ({ isEmpty: () => false })), getBlockStateId: (p: { y: number }) => (p.y <= top ? 1 : 0) });
    return { bot, columns, emit: (e: string, ...a: any[]) => (handlers[e] ?? []).forEach(h => h(...a)), ground };
  };

  it('takes the columns already loaded and the ones that arrive, a little at a time', () => {
    const { bot, columns, emit, ground } = makeBot();
    columns.set('0,0', ground(70));
    const handle = coarseMapOf(bot);
    expect(handle.pending()).toBe(1);
    expect(handle.pump(50)).toBe(false);
    expect(handle.map.get(0, 0)).toMatchObject({ kind: K_LAND, y: 70 });
    columns.set('2,0', ground(80));
    emit('chunkColumnLoad', { x: 32, z: 0 });
    expect(handle.pending()).toBe(1);
    handle.pump(50);
    expect(handle.map.get(4, 0)!.y).toBe(80);
    expect(coarseMapOf(bot)).toBe(handle);
  });

  it('reads nothing in the Nether', () => {
    const { bot, columns, emit, ground } = makeBot('minecraft:the_nether');
    const handle = coarseMapOf(bot);
    columns.set('0,0', ground(70));
    emit('chunkColumnLoad', { x: 0, z: 0 });
    expect(handle.pending()).toBe(0);
  });
});
