/**
 * The coarse surface map behind long routes (11/30): the overworld's ground in 8x8 cells, 8 bytes a cell, filled a chunk at a time from the chunks the body receives and
 * kept across trips (see coarseMapBot.ts for the body's side: the chunk adapter, the time-sliced pump and the file). A planner (longRoute.ts) reads it as a window of typed arrays.
 *
 * One cell is 8 bytes:  [0] kind (low 3 bits: 0 unseen, 1 land, 2 water, 3 lava) with flags (SHORE, HINT)  [1..2] ground y (int16 LE)  [3] water share (0..255)
 *                       [4] tree share  [5] cliff share  [6] lava share  [7] relief (the ground's spread over the cell, 1/16 block, 255 = 16 blocks)
 * "Seen" is kind != 0. A chunk is 16 wide, so a cell never spans two chunks and one chunk load fills (or leaves alone) four whole cells.
 * 1 km square = 15625 cells = 125 KB.
 */
export const CELL = 8;
export const PAGE_CELLS = 32;
export const CELL_BYTES = 8;
const PAGE_BYTES = PAGE_CELLS * PAGE_CELLS * CELL_BYTES;
/** Pages kept (a page is 256 m square = 8 KB). The least recently used go first. 2048 pages = 16 MB = 134 km square. */
export const MAX_PAGES = 2048;

export const K_UNSEEN = 0, K_LAND = 1, K_WATER = 2, K_LAVA = 3;
export const F_SHORE = 8, F_HINT = 16;
const KIND_MASK = 7;

/** A land cell whose water share is at least this is water (a boat can float in it; 7 m of the 8 is open). */
export const WATER_SHARE = 0.85;
/** A cell with this much lava is not walked through. */
export const LAVA_BLOCK = 0.15;
/** Two sampled neighbours (2 m apart) this far apart in height are a cliff edge. */
export const CLIFF_STEP = 3;

/** What one sampled column of the ground is. `tree`: leaves, a log or something to be walked around stand at the head's height over it. */
export type Sample = { k: 'land' | 'water' | 'lava'; y: number; tree?: boolean };
export type ColumnSampler = (x: number, z: number) => Sample | null;

export interface Cell {
  kind: number; shore: boolean; hint: boolean; y: number;
  water: number; tree: number; cliff: number; lava: number; relief: number;
}

const pageKey = (px: number, pz: number) => (px + 0x8000) * 0x10000 + (pz + 0x8000);
const u8 = (share: number) => Math.max(0, Math.min(255, Math.round(share * 255)));

export class CoarseMap {
  readonly pages = new Map<number, { data: Uint8Array; px: number; pz: number; used: number }>();
  /** Chunks whose cells were rewritten from a sample, and how many of those had already been seen with something else (the world check below). */
  checked = 0;
  mismatched = 0;
  private recent: boolean[] = [];
  private tick = 0;
  dirty = false;

  private page(cx: number, cz: number, make: boolean) {
    const px = Math.floor(cx / PAGE_CELLS), pz = Math.floor(cz / PAGE_CELLS), key = pageKey(px, pz);
    let page = this.pages.get(key);
    if (!page && make) {
      // The new page is the most recently used, so that the eviction below takes the oldest one and not this.
      page = { data: new Uint8Array(PAGE_BYTES), px, pz, used: ++this.tick };
      this.pages.set(key, page);
      if (this.pages.size > MAX_PAGES) this.evict();
    }
    if (page) page.used = ++this.tick;
    return page;
  }

  private evict() {
    let oldest: number | null = null, at = Infinity;
    for (const [key, page] of this.pages) if (page.used < at) { at = page.used; oldest = key; }
    if (oldest !== null) this.pages.delete(oldest);
  }

  private offset(cx: number, cz: number) {
    const lx = ((cx % PAGE_CELLS) + PAGE_CELLS) % PAGE_CELLS, lz = ((cz % PAGE_CELLS) + PAGE_CELLS) % PAGE_CELLS;
    return (lz * PAGE_CELLS + lx) * CELL_BYTES;
  }

  /** The cell holding the block (x, z). */
  static cellOf(x: number): number { return Math.floor(x / CELL); }

  get(cx: number, cz: number): Cell | null {
    const page = this.page(cx, cz, false);
    if (!page) return null;
    const o = this.offset(cx, cz), d = page.data, b0 = d[o]!;
    const kind = b0 & KIND_MASK;
    if (kind === K_UNSEEN) return null;
    return { kind, shore: (b0 & F_SHORE) !== 0, hint: (b0 & F_HINT) !== 0, y: (d[o + 1]! | (d[o + 2]! << 8)) << 16 >> 16,
      water: d[o + 3]! / 255, tree: d[o + 4]! / 255, cliff: d[o + 5]! / 255, lava: d[o + 6]! / 255, relief: d[o + 7]! / 16 };
  }

  set(cx: number, cz: number, c: Cell): void {
    const page = this.page(cx, cz, true)!;
    const o = this.offset(cx, cz), d = page.data;
    const before = d.slice(o, o + CELL_BYTES);
    d[o] = (c.kind & KIND_MASK) | (c.shore ? F_SHORE : 0) | (c.hint ? F_HINT : 0);
    const y = Math.max(-32768, Math.min(32767, Math.round(c.y)));
    d[o + 1] = y & 255; d[o + 2] = (y >> 8) & 255;
    d[o + 3] = u8(c.water); d[o + 4] = u8(c.tree); d[o + 5] = u8(c.cliff); d[o + 6] = u8(c.lava); d[o + 7] = Math.max(0, Math.min(255, Math.round(c.relief * 16)));
    // Only a cell that came out different needs saving (a chunk read again as it was does not).
    for (let i = 0; i < CELL_BYTES; i++) if (before[i] !== d[o + i]) { this.dirty = true; break; }
  }

  /** How many cells have been seen. */
  seenCells(): number {
    let n = 0;
    for (const page of this.pages.values()) for (let o = 0; o < PAGE_BYTES; o += CELL_BYTES) if ((page.data[o]! & KIND_MASK) !== 0) n++;
    return n;
  }

  /**
   * Fills the four cells of chunk (chunkX, chunkZ) from a sampler of columns, one column in `stride` each way (2: sixteen columns a cell). Returns the number of cells written.
   * A cell with no sampled column stays as it was. A chunk seen again is compared first with what the map held (see worldChanged).
   */
  ingestChunk(chunkX: number, chunkZ: number, sample: ColumnSampler, stride = 2): number {
    const n = 16 / stride;
    const grid: Array<Sample | null> = [];
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) grid.push(sample(chunkX * 16 + i * stride, chunkZ * 16 + j * stride));
    let written = 0, compared = 0, differed = 0;
    const per = CELL / stride;
    for (let cj = 0; cj < 2; cj++) for (let ci = 0; ci < 2; ci++) {
      let total = 0, water = 0, lava = 0, land = 0, tree = 0, cliff = 0, sum = 0, sum2 = 0;
      for (let j = 0; j < per; j++) for (let i = 0; i < per; i++) {
        const gi = ci * per + i, gj = cj * per + j, s = grid[gj * n + gi];
        if (!s) continue;
        total++;
        if (s.k === 'water') { water++; continue; }
        if (s.k === 'lava') { lava++; continue; }
        land++; sum += s.y; sum2 += s.y * s.y;
        if (s.tree) tree++;
        const right = gi + 1 < n ? grid[gj * n + gi + 1] : null, down = gj + 1 < n ? grid[(gj + 1) * n + gi] : null;
        if ((right && right.k === 'land' && Math.abs(right.y - s.y) >= CLIFF_STEP) || (down && down.k === 'land' && Math.abs(down.y - s.y) >= CLIFF_STEP)) cliff++;
      }
      if (total === 0) continue;
      const mean = land > 0 ? sum / land : 0;
      const waterShare = water / total, lavaShare = lava / total;
      const cell: Cell = {
        kind: lavaShare >= LAVA_BLOCK ? K_LAVA : waterShare >= WATER_SHARE ? K_WATER : K_LAND,
        shore: waterShare > 0.02 && waterShare < WATER_SHARE, hint: false,
        y: land > 0 ? mean : 62, water: waterShare, lava: lavaShare,
        tree: land > 0 ? tree / land : 0, cliff: land > 0 ? cliff / land : 0,
        relief: land > 1 ? Math.min(15.9, Math.sqrt(Math.max(0, sum2 / land - mean * mean))) : 0,
      };
      const before = this.get(chunkX * 2 + ci, chunkZ * 2 + cj);
      if (before && !before.hint) { compared++; if (differs(before, cell)) differed++; }
      this.set(chunkX * 2 + ci, chunkZ * 2 + cj, cell);
      written++;
    }
    if (compared > 0) this.noteCheck(differed * 2 >= compared);
    return written;
  }

  private noteCheck(mismatch: boolean) {
    this.recent.push(mismatch);
    if (this.recent.length > 32) this.recent.shift();
    this.checked++; if (mismatch) this.mismatched++;
  }

  /**
   * True when most of the chunks seen again lately do not look like what the map holds: the world was made new under the same name. (A felled tree or a dug hole changes a cell or two;
   * a new world changes nearly all.) Needs 12 revisits before it says so.
   */
  worldChanged(): boolean {
    if (this.recent.length < 12) return false;
    return this.recent.filter(Boolean).length / this.recent.length >= 0.6;
  }

  /** Puts every cell `newer` has seen over this map's (a map read from a file, then the cells a body read before the file was bound). */
  overlay(newer: CoarseMap): void {
    for (const page of newer.pages.values()) {
      for (let j = 0; j < PAGE_CELLS; j++) for (let i = 0; i < PAGE_CELLS; i++) {
        const o = (j * PAGE_CELLS + i) * CELL_BYTES;
        if ((page.data[o]! & KIND_MASK) === 0) continue;
        const mine = this.page(page.px * PAGE_CELLS + i, page.pz * PAGE_CELLS + j, true)!;
        // A sketch (a hint) never covers a cell that was really seen.
        if ((page.data[o]! & F_HINT) !== 0 && (mine.data[o]! & KIND_MASK) !== 0 && (mine.data[o]! & F_HINT) === 0) continue;
        mine.data.set(page.data.subarray(o, o + CELL_BYTES), o);
      }
    }
    this.dirty = true;
  }

  clear(): void { this.pages.clear(); this.recent = []; this.checked = 0; this.mismatched = 0; this.dirty = true; }

  /**
   * The cells of a rectangle (cx0.., cz0.., w x h cells) as typed arrays, the planner's view. A cell never seen is kind 0.
   */
  window(cx0: number, cz0: number, w: number, h: number): Window {
    const size = w * h;
    const win: Window = { cx0, cz0, w, h, kind: new Uint8Array(size), flags: new Uint8Array(size), y: new Int16Array(size), water: new Uint8Array(size), tree: new Uint8Array(size),
      cliff: new Uint8Array(size), lava: new Uint8Array(size), relief: new Uint8Array(size) };
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const cx = cx0 + i, cz = cz0 + j;
      const page = this.pages.get(pageKey(Math.floor(cx / PAGE_CELLS), Math.floor(cz / PAGE_CELLS)));
      if (!page) continue;
      const o = this.offset(cx, cz), d = page.data, b0 = d[o]!, id = j * w + i;
      win.kind[id] = b0 & KIND_MASK; win.flags[id] = b0 & ~KIND_MASK;
      win.y[id] = (d[o + 1]! | (d[o + 2]! << 8)) << 16 >> 16;
      win.water[id] = d[o + 3]!; win.tree[id] = d[o + 4]!; win.cliff[id] = d[o + 5]!; win.lava[id] = d[o + 6]!; win.relief[id] = d[o + 7]!;
    }
    return win;
  }

  /**
   * What the place memory already knows by chunk (a biome name for a chunk column) becomes a thin sketch for the cells never seen: an ocean is water, a river a narrow strip. Such a cell is
   * flagged HINT and is overwritten by the first real look. Returns the number of cells set.
   */
  seedFromBiomes(biomes: Record<string, string> | undefined): number {
    if (!biomes) return 0;
    let set = 0;
    for (const [column, biome] of Object.entries(biomes)) {
      const kind = /ocean/u.test(biome) ? 'ocean' : /river/u.test(biome) ? 'river' : null;
      if (!kind) continue;
      const [chunkX, chunkZ] = column.split(',').map(Number);
      if (!Number.isFinite(chunkX) || !Number.isFinite(chunkZ)) continue;
      for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
        if (this.get(chunkX! * 2 + i, chunkZ! * 2 + j)) continue;
        this.set(chunkX! * 2 + i, chunkZ! * 2 + j, kind === 'ocean'
          ? { kind: K_WATER, shore: false, hint: true, y: 62, water: 0.99, tree: 0, cliff: 0, lava: 0, relief: 0 }
          : { kind: K_LAND, shore: true, hint: true, y: 62, water: 0.35, tree: 0, cliff: 0, lava: 0, relief: 0 });
        set++;
      }
    }
    this.dirty = this.dirty || set > 0;
    return set;
  }
}

export interface Window {
  cx0: number; cz0: number; w: number; h: number;
  kind: Uint8Array; flags: Uint8Array; y: Int16Array; water: Uint8Array; tree: Uint8Array; cliff: Uint8Array; lava: Uint8Array; relief: Uint8Array;
}

/** Whether a cell read now is not the cell that was kept: its ground 6 or more blocks off, or its water share half off. */
function differs(a: Cell, b: Cell): boolean {
  if (Math.abs(a.water - b.water) > 0.5) return true;
  return a.water < 0.5 && b.water < 0.5 && Math.abs(a.y - b.y) >= 6;
}

// ---- the file: a short JSON header line, then the pages (x, z, bytes) deflated by the caller.
const MAGIC = 'CMAP1';

/** The map as bytes (uncompressed). `worldKey` names the world it was made in, so that a file of another world is not read back. */
export function serializeMap(map: CoarseMap, worldKey: string): Uint8Array {
  const pages = [...map.pages.values()].filter(page => page.data.some((v, i) => i % CELL_BYTES === 0 && (v & KIND_MASK) !== 0));
  const header = new TextEncoder().encode(`${MAGIC}${JSON.stringify({ v: 1, cell: CELL, worldKey, pages: pages.length })}\n`);
  const out = new Uint8Array(header.length + pages.length * (4 + PAGE_BYTES));
  out.set(header, 0);
  const view = new DataView(out.buffer);
  let at = header.length;
  for (const page of pages) {
    view.setInt16(at, page.px, true); view.setInt16(at + 2, page.pz, true);
    out.set(page.data, at + 4); at += 4 + PAGE_BYTES;
  }
  return out;
}

/** The map from bytes, or null when they are not a map of this cell size and this world (or are cut short). */
export function parseMap(bytes: Uint8Array, worldKey: string): CoarseMap | null {
  const nl = bytes.indexOf(10);
  if (nl < 0) return null;
  const head = new TextDecoder().decode(bytes.subarray(0, nl));
  if (!head.startsWith(MAGIC)) return null;
  let meta: { v?: number; cell?: number; worldKey?: string; pages?: number };
  try { meta = JSON.parse(head.slice(MAGIC.length)); } catch { return null; }
  if (meta.v !== 1 || meta.cell !== CELL || meta.worldKey !== worldKey || !Number.isInteger(meta.pages)) return null;
  if (bytes.length !== nl + 1 + meta.pages! * (4 + PAGE_BYTES)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const map = new CoarseMap();
  let at = nl + 1;
  for (let i = 0; i < meta.pages!; i++) {
    const px = view.getInt16(at, true), pz = view.getInt16(at + 2, true);
    map.pages.set(pageKey(px, pz), { data: bytes.slice(at + 4, at + 4 + PAGE_BYTES), px, pz, used: 0 });
    at += 4 + PAGE_BYTES;
  }
  map.dirty = false;
  return map;
}
