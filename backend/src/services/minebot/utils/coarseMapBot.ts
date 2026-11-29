/**
 * The body's side of the coarse surface map (coarseMap.ts): reads each chunk the body receives into cells, a little at a time so the body's loop is not held, and keeps the map in a file
 * beside the place memory's. Overworld only (the Nether has no sky to read a surface from; see netherLayers.ts).
 *
 * `coarseMapOf(bot)` makes it on first use, and takes the columns already loaded. `bindCoarseMapFile(bot, file, worldKey)` (called where the place memory is bound to its file) reads the
 * file, if it is of the same world, and starts saving to it.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { CoarseMap, parseMap, serializeMap, type ColumnSampler, type Sample } from './coarseMap.js';

/** What a block is for the surface: air and small plants are passed, leaves and logs are a tree over the ground, the rest of the solid ones are ground. */
export const C_PASS = 0, C_SOLID = 1, C_WATER = 2, C_LAVA = 3, C_TREE = 4, C_HAZARD = 5;
const PASS_NAME = /^(air|cave_air|void_air|short_grass|grass|tall_grass|fern|large_fern|dead_bush|vine|snow|light|structure_void|moss_carpet|[a-z_]*carpet|[a-z_]*sapling|[a-z_]*flower|poppy|dandelion|[a-z_]*tulip|azure_bluet|cornflower|lily_of_the_valley|allium|oxeye_daisy|blue_orchid|lilac|rose_bush|peony|sunflower|pitcher_plant|pink_petals|leaf_litter|bush|firefly_bush|brown_mushroom|red_mushroom|sugar_cane|lily_pad|torch|wall_torch|cobweb|glow_lichen|hanging_roots|spore_blossom|sweet_berry_bush)$/u;
const TREE_NAME = /(?:_leaves|_log|_wood|_stem|_hyphae|_mushroom_block|mushroom_stem|bamboo|bamboo_block)$/u;
const HAZARD_NAME = /^(cactus|magma_block|campfire|soul_campfire|powder_snow|wither_rose|fire)$/u;

export function blockClass(name: string): number {
  if (name === 'water' || name === 'bubble_column' || name === 'kelp' || name === 'kelp_plant' || name === 'seagrass' || name === 'tall_seagrass') return C_WATER;
  if (name === 'lava') return C_LAVA;
  if (PASS_NAME.test(name)) return C_PASS;
  if (TREE_NAME.test(name)) return C_TREE;
  if (HAZARD_NAME.test(name)) return C_HAZARD;
  return C_SOLID;
}

interface ColumnLike {
  minY?: number;
  sections?: Array<{ isEmpty?: () => boolean } | null | undefined>;
  getBlockStateId(pos: { x: number; y: number; z: number }): number;
}
export interface RegistryLike { blocksByStateId?: Record<number, { name?: string } | undefined> }

/** A state id -> class table, filled as ids are met. */
export function classTable(registry: RegistryLike) {
  const table = new Int8Array(1 << 16).fill(-1);
  return (stateId: number): number => {
    if (stateId < 0 || stateId >= table.length) return C_SOLID;
    let c = table[stateId]!;
    if (c < 0) { c = blockClass(String(registry.blocksByStateId?.[stateId]?.name ?? 'stone')); table[stateId] = c; }
    return c;
  };
}

/**
 * A sampler of the ground of one loaded column: from the top of its highest section down, past air and plants, trees (leaves and logs) and, for the water, down to the water's face.
 * The ground is the first solid block; a tree stands over it when leaves or logs sit at its head's height (the next two blocks), as a hazard (cactus, magma) is counted as one too.
 */
export function columnSampler(column: ColumnLike, classOf: (stateId: number) => number): ColumnSampler {
  const minY = typeof column.minY === 'number' ? column.minY : -64;
  const sections = column.sections ?? [];
  let top = minY;
  for (let i = sections.length - 1; i >= 0; i--) {
    const section = sections[i];
    if (section && !(typeof section.isEmpty === 'function' && section.isEmpty())) { top = minY + (i + 1) * 16 - 1; break; }
  }
  return (x: number, z: number): Sample | null => {
    const lx = ((x % 16) + 16) % 16, lz = ((z % 16) + 16) % 16;
    let obstructed = false;
    for (let y = top; y >= minY; y--) {
      const c = classOf(column.getBlockStateId({ x: lx, y, z: lz }));
      if (c === C_PASS) continue;
      if (c === C_TREE) { obstructed = true; continue; }
      if (c === C_WATER) return { k: 'water', y };
      if (c === C_LAVA) return { k: 'lava', y };
      // A solid block (or a hazard): the ground. The tree counts only when it is at the head's height over it.
      let tree = c === C_HAZARD;
      if (obstructed || c === C_HAZARD) {
        for (const above of [y + 1, y + 2]) { const a = classOf(column.getBlockStateId({ x: lx, y: above, z: lz })); if (a === C_TREE || a === C_HAZARD) tree = true; }
      }
      return { k: 'land', y, ...(tree ? { tree: true } : {}) };
    }
    return null;
  };
}

/** The most one pump step works, in ms; the rest waits for the next turn of the loop. */
export const PUMP_STEP_MS = 3;

export interface CoarseHandle {
  map: CoarseMap;
  /** Chunks waiting to be read. */
  pending(): number;
  /** Reads waiting chunks for at most `ms`; true while more wait. */
  pump(ms?: number): boolean;
  /** Starts reading the file (off the loop); resolves when the map has what the file held. */
  bindFile(file: string, worldKey: string): Promise<void>;
  /** Saves when the map has changed since it was last saved; compresses and writes off the loop, one save at a time. */
  flush(): Promise<void>;
  /** The save for the body's end: all in one go, since nothing runs after it. */
  flushNow(): void;
}

type BotLike = {
  world?: { getColumns?(): Array<{ chunkX: number | string; chunkZ: number | string; column: any }>; getColumn?(x: number, z: number): any };
  registry?: RegistryLike;
  game?: { dimension?: string };
  on?(event: string, listener: (...args: any[]) => void): unknown;
  placeMemory?: { state?: { biomes?: Record<string, Record<string, string>> } };
  coarseMap?: CoarseHandle;
};

const SAVE_EVERY_MS = 120_000;
const deflate = promisify(zlib.deflate), inflate = promisify(zlib.inflate);

export function coarseMapOf(bot: BotLike, now: () => number = Date.now): CoarseHandle {
  if (bot.coarseMap) return bot.coarseMap;
  let map = new CoarseMap();
  let classOf: ((id: number) => number) | null = null;
  const queue = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let file: string | null = null, worldKey = '', savedAt = now(), saving = false;
  const overworld = () => !/nether|the_end/u.test(String(bot.game?.dimension ?? 'overworld'));
  const enqueue = (cx: number, cz: number) => { if (overworld()) { queue.add(`${cx},${cz}`); schedule(); } };
  const schedule = () => { if (!timer && queue.size) { timer = setTimeout(() => { timer = null; handle.pump(PUMP_STEP_MS); schedule(); }, 0); (timer as any)?.unref?.(); } };
  const handle: CoarseHandle = {
    get map() { return map; },
    pending: () => queue.size,
    pump(ms = PUMP_STEP_MS) {
      const until = performance.now() + ms;
      classOf ??= classTable(bot.registry ?? {});
      while (queue.size && performance.now() < until) {
        const key = queue.values().next().value as string;
        queue.delete(key);
        const [cx, cz] = key.split(',').map(Number);
        let column: any = null;
        try { column = bot.world?.getColumn?.(cx!, cz!); } catch { column = null; }
        if (!column?.sections) continue;
        try { map.ingestChunk(cx!, cz!, columnSampler(column, classOf)); } catch { /* a column that changed under the read */ }
        if (map.worldChanged()) { map.clear(); }
      }
      if (file && map.dirty && !saving && now() - savedAt > SAVE_EVERY_MS) void handle.flush();
      return queue.size > 0;
    },
    async bindFile(target, key) {
      if (file === target && worldKey === key) return;
      // Another world's map is not carried into this one's file.
      if (worldKey && worldKey !== key) map = new CoarseMap();
      file = target; worldKey = key;
      try {
        const bytes = await fs.promises.readFile(target);
        const loaded = parseMap(await inflate(bytes), key);
        // What this body has read before the file was read is newer than the file's cells: it is put over them.
        if (loaded && file === target) { loaded.overlay(map); map = loaded; }
      } catch { /* no file, or one that cannot be read: the map starts as it is */ }
      seed();
    },
    async flush() {
      if (!file || saving || !map.dirty) return;
      saving = true;
      const target = file;
      try {
        const bytes = serializeMap(map, worldKey);
        map.dirty = false;
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        const temporary = `${target}.${process.pid}.tmp`;
        await fs.promises.writeFile(temporary, await deflate(bytes), { mode: 0o600 });
        await fs.promises.rename(temporary, target);
        savedAt = now();
      } catch { map.dirty = true; /* a save that failed is tried again at the next one */ }
      finally { saving = false; }
    },
    flushNow() {
      if (!file || !map.dirty) return;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, zlib.deflateSync(serializeMap(map, worldKey)), { mode: 0o600 });
        fs.renameSync(temporary, file);
        map.dirty = false; savedAt = now();
      } catch { /* the body is ending */ }
    },
  };
  // The place memory keeps a biome name per chunk and dimension; the overworld's (whatever the dimension is called there) is the first sketch of the map.
  const seed = () => { try { for (const [where, columns] of Object.entries(bot.placeMemory?.state?.biomes ?? {})) if (!/nether|the_end/u.test(where)) map.seedFromBiomes(columns); } catch { /* no biome memory */ } };
  seed();
  bot.coarseMap = handle;
  if (typeof bot.on === 'function') {
    bot.on('chunkColumnLoad', (corner: { x: number; z: number } | undefined) => { if (corner) enqueue(Math.floor(corner.x / 16), Math.floor(corner.z / 16)); });
    bot.on('end', () => handle.flushNow());
  }
  // The columns loaded already.
  try { for (const entry of bot.world?.getColumns?.() ?? []) enqueue(Number(entry.chunkX), Number(entry.chunkZ)); } catch { /* none */ }
  return handle;
}

/** Called where the place memory is bound to its file: the coarse map's file lies beside it, named for the same world. */
export function bindCoarseMapFile(bot: BotLike, file: string, worldKey: string): Promise<void> { return coarseMapOf(bot).bindFile(file, worldKey); }
