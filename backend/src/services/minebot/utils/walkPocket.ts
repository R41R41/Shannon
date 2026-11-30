import { createLogger } from '../../../utils/logger.js';
import type { BlockReader, Cell } from './localMap.js';
import { walkStepsFrom } from './probeTools.js';
import { climbRise, enterable, floorOf, isClimbable as isClimbableCell, isWater, MAX_CLIMB, MAX_FALL, passable, standable } from './walkRules.js';

const log = createLogger('Minebot:Pocket');

/**
 * How many cells of floor a body can walk on from a place (or to a place) without digging or laying a block: counted up to a limit of cells and of time.
 * Why (11/30, run 8a, fifth try): 18 of 21 walks to a group ended on "no way". The body had walked down into a hollow with about 300 cells of floor and no way
 * up (a drop it could take and no step it could climb), and everything after was the search running out of cells there; nothing said so to the head, which hunted
 * from the hollow for about 6 minutes. The count answers three things: is the place a closed pocket (the hunt's walk does not step down into one that holds
 * nothing of its goal), is the body in one (so the reason for a walk that went nowhere is the place, not the group), and can an enderman walk to a roof site
 * (a site in a pocket that no enderman stands in brings nobody).
 *
 * Two ways:
 *  - 'out'  the cells the body can walk TO from the start, by the walk's own rule (probeTools.walkStepsFrom: the rule probe path's search uses; one step up,
 *           a drop of three, the safe parkour, swimming and ladders) AND the diagonal steps of the route search (11/30 fix 8, C3: probe path's search does not take them, this count does,
 *           because in the 7th run five of six places counted closed had a diagonal way out). A drop may be possible where a climb back is not, so 'out' and 'in' differ.
 *  - 'in'   the cells from which an enderman can walk TO the start. An enderman steps up one and comes down three at most (the ordinary mob's fall); it does
 *           not parkour. Its height (2.9) and its dislike of water are NOT used to shut a way: not knowing them exactly, the count errs to "it can come"
 *           (a wider set, so a pocket is called closed less often, never more).
 *
 * Three answers: 'closed' (every reachable cell was counted and the walk ends in walls), 'open' (the limit of cells was passed: it goes on, so it is no pocket),
 * 'unknown' (time ran out, or a cell next to the walk is not loaded). Callers treat 'unknown' as 'open': they act as they did before the count existed.
 */
export type PocketState = 'closed' | 'open' | 'unknown';
export interface Pocket {
  state: PocketState;
  /** Cells counted (all of them when closed, the limit's worth when open). */
  cells: number;
  /** The extent of the cells counted along each axis (east-west, north-south, up-down), in cells. */
  width: { x: number; z: number; y: number };
  /** Whether a cell is among those counted (a closed pocket's whole floor). */
  has(cell: Cell): boolean;
  /** Whether any of the cells counted passes `test` (a closed pocket's whole floor; the limit's worth of an open one). */
  some(test: (cell: Cell) => boolean): boolean;
  /** The cells counted. */
  list(): Cell[];
  /**
   * The cells counted that the start is walked back from as well (steps across and one step up, each of which has its way back: 'out' from one start only). What is walked to from
   * any of them is exactly what is walked to from the start, so one count answers for all of them.
   */
  both(): Cell[];
  /** Why 'unknown'. */
  unknownBecause?: 'time' | 'unloaded';
  /** Milliseconds the count took (11/30 fix 8, C4). */
  ms?: number;
}

/**
 * The limits. 800 cells: counted on the fifth run's ground, the hollow closes at 242 cells for the body ('out') and 298 for an enderman ('in'), a third of the limit; a floor of
 * 800 cells (a 28 by 28 square) is room enough to hunt in, so a count that passes it says "open" (it is no trap, and a count that went on would only cost). With the body's own
 * reader (shared blocks, symbols kept) the count takes about 0.03 ms a cell: 800 cells are about 25 ms, the hollow about 10 ms. 100 ms of time: the count runs inside a route
 * search and inside the roof sites' read (300 / 800 ms budgets), so a slow count (a cold read of the world) is cut and says "unknown".
 */
export const POCKET_MAX_CELLS = 800;
export const POCKET_MAX_MS = 100;

/**
 * A cell as one number (x and z within a million, y within -64..960): the count's sets and memo are keyed by it. A string key (`x,y,z`) was built for every read and every neighbour,
 * more than twice the time of the sets alone in a count of 800 cells (11/30, run 8a, eighth try: the count took 80 ms on average, 22% of them cut at the 100 ms limit).
 */
const keyOf = (x: number, y: number, z: number): number => ((x + 1_048_576) * 2_097_152 + (z + 1_048_576)) * 1024 + (y + 64);

/**
 * The cells an enderman can step from to reach `c` (its own way back from c: one up, three down; the walk's rule for what is standable). Read the other way round
 * from walkStepsFrom: that gives where a body goes from c, this gives who can come to c.
 */
export function comeStepsTo(read: BlockReader, c: Cell, from: (x: number, y: number, z: number) => void): void {
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const x = c.x + dx, z = c.z + dz;
    // From beside: the same level.
    if (standable(read, x, c.y, z)) from(x, c.y, z);
    // From a cell down: one step up (room over its head, the climb the route search allows).
    if (standable(read, x, c.y - 1, z) && passable(read(x, c.y + 1, z)) && climbRise(read, x, c.y - 1, z, c.x, c.z) <= MAX_CLIMB + 1e-9) from(x, c.y - 1, z);
    // From above: a drop of up to MAX_FALL into c's column (the cells it falls through are open; at the edge it steps off, feet and head clear).
    for (let k = 1; k <= MAX_FALL; k++) {
      const y = c.y + k;
      if (!enterable(read(c.x, y - 1, c.z))) break;
      if (passable(read(c.x, y, c.z)) && passable(read(c.x, y + 1, c.z)) && standable(read, x, y, z)) from(x, y, z);
    }
  }
  // Up and down a ladder or in water: the neighbours above and below that move in those.
  const here = read(c.x, c.y, c.z);
  const below = read(c.x, c.y - 1, c.z), above = read(c.x, c.y + 1, c.z);
  if ((isWater(below) || isClimbableCell(below)) && standable(read, c.x, c.y - 1, c.z)) from(c.x, c.y - 1, c.z);
  if ((isWater(here) || isClimbableCell(here)) && (isWater(above) || isClimbableCell(above)) && standable(read, c.x, c.y + 1, c.z)) from(c.x, c.y + 1, c.z);
}

/** Counts the floor a body can walk to ('out') or an enderman can walk from ('in') starting from `sources`, up to the limits. */
export function countPocket(read: BlockReader, sources: Cell[], options: { way: 'out' | 'in'; maxCells?: number; maxMs?: number; /** Ends the count 'open' as soon as a cell counted passes this test (a cell that proves the place is not shut in: an enderman stands there). */ stopAt?: (x: number, y: number, z: number) => boolean }): Pocket {
  const maxCells = options.maxCells ?? POCKET_MAX_CELLS, maxMs = options.maxMs ?? POCKET_MAX_MS;
  const startedAt = performance.now(), until = startedAt + maxMs;
  let unloaded = false;
  // Each cell is read once per count: the steps read the same neighbours again and again, and a read of the world (bodyReader) is the count's cost.
  const memo = new Map<number, ReturnType<BlockReader>>();
  const look: BlockReader = (x, y, z) => {
    const k = keyOf(x, y, z);
    let block = memo.get(k);
    if (block === undefined) { block = read(x, y, z); memo.set(k, block); if (!block) unloaded = true; }
    return block;
  };
  const seen = new Set<number>(), queue: Cell[] = [];
  const add = (x: number, y: number, z: number) => {
    const k = keyOf(x, y, z);
    if (seen.has(k)) return;
    seen.add(k); queue.push({ x, y, z });
  };
  // Cells that are walked to from the start and back (a step across, a step up of one: the way back is the step across or the drop of one). Found along the first way a cell was reached.
  const together = new Set<number>();
  let from: Cell | null = null, fromTogether = false;
  let stopped = false;
  const addFrom = (x: number, y: number, z: number) => {
    const fresh = !seen.has(keyOf(x, y, z));
    add(x, y, z);
    if (fresh && options.stopAt?.(x, y, z)) stopped = true;
    // (11/30 fix 8, C3: also for a cell first reached by a diagonal step and met again by a step across or up from a cell of this set: the diagonals reach a cell before the four-way step does.)
    if (from && fromTogether && Math.abs(x - from.x) + Math.abs(z - from.z) === 1 && (y === from.y || y === from.y + 1)) together.add(keyOf(x, y, z));
  };
  for (const source of sources) add(source.x, source.y, source.z);
  if (options.way === 'out' && sources.length === 1) together.add(keyOf(sources[0].x, sources[0].y, sources[0].z));
  // 'out' counts the diagonal steps of the route search too (probeTools.diagonalStepsFrom, 11/30 fix 8 C3); 'in' does not (an enderman's diagonal needs both sides open, and two four-way steps reach the same cell).
  const step = options.way === 'out' ? (readCell: BlockReader, cell: Cell, to: (x: number, y: number, z: number) => void) => walkStepsFrom(readCell, cell, to, { diagonal: true }) : comeStepsTo;
  let state: PocketState = 'closed', unknownBecause: Pocket['unknownBecause'];
  for (let i = 0; i < queue.length; i++) {
    if (stopped || queue.length > maxCells) { state = 'open'; break; }
    if ((i & 15) === 0 && performance.now() > until) { state = 'unknown'; unknownBecause = 'time'; break; }
    from = queue[i]; fromTogether = together.has(keyOf(from.x, from.y, from.z));
    step(look, from, addFrom);
  }
  // A cell beside the walk that is not loaded might be the way on: the count says it does not know (a closed pocket is only one that was read whole).
  if (state === 'closed' && unloaded) { state = 'unknown'; unknownBecause = 'unloaded'; }
  // The extent along each axis, read once from the cells counted (it was kept up with six comparisons for every cell added).
  const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
  for (const c of queue) { if (c.x < box.x0) box.x0 = c.x; if (c.x > box.x1) box.x1 = c.x; if (c.y < box.y0) box.y0 = c.y; if (c.y > box.y1) box.y1 = c.y; if (c.z < box.z0) box.z0 = c.z; if (c.z > box.z1) box.z1 = c.z; }
  const width = queue.length ? { x: box.x1 - box.x0 + 1, z: box.z1 - box.z0 + 1, y: box.y1 - box.y0 + 1 } : { x: 0, z: 0, y: 0 };
  return { state, cells: queue.length, width, has: cell => seen.has(keyOf(cell.x, cell.y, cell.z)), some: test => queue.some(test), list: () => queue.slice(), both: () => queue.filter(cell => together.has(keyOf(cell.x, cell.y, cell.z))), ms: performance.now() - startedAt, ...(unknownBecause ? { unknownBecause } : {}) };
}

/**
 * The size of a count in a few words for a record (11/30 fix 8, C4): "閉 25 マス" (closed, every cell counted), "開 800 マス以上" (open: the limit of cells was passed), "不明 40 マス（時間切れ）".
 * No coordinates. `ms` is not part of it (it is told on its own line, `countPocketNoted`).
 */
export function pocketRecordWords(pocket: Pocket): string {
  if (pocket.state === 'closed') return `閉 ${pocket.cells} マス`;
  if (pocket.state === 'open') return `開 ${pocket.cells} マス以上`;
  return `不明 ${pocket.cells} マス（${pocket.unknownBecause === 'unloaded' ? '隣に読み込まれていない所' : '時間切れ'}）`;
}
/** countPocket, with one line in the log for the count (11/30 fix 8, C4): what it was for, the size, the milliseconds and, when unknown, why. Nothing else is changed. */
export function countPocketNoted(read: BlockReader, sources: Cell[], options: Parameters<typeof countPocket>[2], reason: string): Pocket {
  const pocket = countPocket(read, sources, options);
  try { log.info(`🧱 床の数え（${reason}）: ${options.way === 'out' ? '歩いて出る' : '歩いて来る'}・${pocketRecordWords(pocket)}・${Math.round(pocket.ms ?? 0)}ms`); } catch { /* a record */ }
  return pocket;
}

/** What a pocket is in the words the head reads: "歩いて行ける床は約 300 マス（東西 22・南北 24・上下 11）". */
export function pocketSizeWords(pocket: Pocket): string {
  const count = pocket.cells < 30 ? `${pocket.cells} マス` : `約 ${Math.round(pocket.cells / 10) * 10} マス`;
  return `${count}（東西 ${pocket.width.x}・南北 ${pocket.width.z}・上下 ${pocket.width.y}）`;
}
/** The most the words of a closed pocket and its way out may hold at the head of a line (11/30 fix 8, C1). */
export const POCKET_HEAD_MAX = 120;
/** Blocks a go is not told to dig through. */
const NOT_DUG = new Set(['bedrock', 'obsidian', 'crying_obsidian', 'barrier', 'end_portal_frame', 'reinforced_deepslate', 'command_block', 'end_portal', 'nether_portal']);
/**
 * The names of the blocks round the feet that a go may be told to dig (the solid blocks in the eight cells beside the feet and the head, and the one under the feet; at most three, nearest kinds first),
 * read from the ground. Empty when none is read (nothing is guessed).
 */
export function diggableAround(read: BlockReader, feet: Cell): string[] {
  const names: string[] = [];
  const look = (x: number, y: number, z: number) => {
    const block = read(x, y, z);
    if (block && floorOf(block) && !NOT_DUG.has(block.name) && !names.includes(block.name)) names.push(block.name);
  };
  look(feet.x, feet.y - 1, feet.z);
  for (const dy of [0, 1]) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) look(feet.x + dx, feet.y + dy, feet.z + dz);
  return names.slice(0, 3);
}
/**
 * The pocket and the way out in one sentence for the head of a line (11/30 fix 8, C1 and C2; the 7th run's lines were cut before the way out): the size, then the go to give, with its arguments written as
 * they are given. At most POCKET_HEAD_MAX characters, no full stop inside (the caller puts one after it), no coordinates. `lead` 'here': the body is in it ("囲いの中: ..."); 'arrived': a go got the body into it
 * ("着いた所は、..."). The names to dig are those read round the feet; when none was read the sentence says so in words and does not guess one.
 */
export function pocketHeadWords(read: BlockReader, feet: Cell, pocket: Pocket, lead: 'here' | 'arrived' = 'here'): string {
  const count = pocket.cells < 30 ? `${pocket.cells} マス` : `約 ${Math.round(pocket.cells / 10) * 10} マス`;
  const names = diggableAround(read, feet);
  const dig = names.length ? `go に canDig [${names.map(name => `"${name}"`).join(',')}]・maxDig 50` : 'go に canDig（足元の周りの石のブロック名）・maxDig 50';
  const start = lead === 'here' ? '囲いの中: ' : '着いた所は、';
  const wide = `（東西 ${pocket.width.x}・南北 ${pocket.width.z}）`;
  const full = `${start}歩いて行ける床が${count}${wide}だけで歩いては出られない・出方: ${dig} を付けて掘る`;
  if (full.length <= POCKET_HEAD_MAX) return full;
  const short = `${start}歩いて行ける床が${count}だけで歩いては出られない・出方: ${dig} を付けて掘る`;
  return short.length <= POCKET_HEAD_MAX ? short : `${start}歩いては出られない（床 ${count}）・出方: ${dig}`.slice(0, POCKET_HEAD_MAX);
}
/**
 * The sentence a go's arrival line takes when the go dug or laid its way into a closed place (11/30 fix 8, C2; the 7th run: a go dug the body into a pocket of 160 cells and said only that it had arrived).
 * `began`: the count of the floor where the go began (null when it was not counted: a go that may neither dig nor lay), `worked`: the cells dug and laid. The count is made here ('out', 100 ms at most) and only when
 * something was dug or laid. Said when the place is closed (every cell counted) and smaller than where the go began (open, closed with more cells, or counted only in part with more cells than this); '' for open, unknown (time, a cell not loaded: the arrival's own count),
 * a place that is not smaller, and a go that dug and laid nothing: a house or a mine entered would say it every time.
 */
export function arrivalPocketWords(read: BlockReader, began: Pocket | null, here: Cell, worked: number): string {
  if (!(worked > 0) || !began) return '';
  const now = countPocketNoted(read, [here], { way: 'out' }, 'go が着いた所');
  log.info(`🧱 go の着いた所の床: 始め ${pocketRecordWords(began)}・着いた所 ${pocketRecordWords(now)}`);
  // A start count cut by time (or by a cell not loaded) still says the floor was at least `cells` large: a place closed at fewer cells than that is smaller. 11/30, run 8a, eighth try: the go that
  // laid 14 blocks began at "不明 800 マス（時間切れ）" and ended in a closed 33-cell bridge, and no sentence came (the start's 'unknown' ended it before the count).
  if (now.state !== 'closed' || began.cells <= now.cells) return '';
  return `${pocketHeadWords(read, here, now, 'arrived')}。`;
}
/** How a body gets out of a pocket it cannot walk out of, as probe kind=roofsite says it (maxDig 40〜60・maxPlace 24〜30, canDig with the stone round the feet): one way of saying it for the head. */
export const POCKET_WAY_OUT = '掘る・置くを許した go（maxDig 40〜60・maxPlace 24〜30、canDig に足元の周りの石も入れる）なら出られるかもしれない';

/**
 * The cells an enderman stands in to come at a roof (about the cell `roof`: the roof is a 3 by 3 hole, so it comes to the ring two cells out; one cell up or down from the roof's
 * level, the first it can stand in, as the camp's walkableAround reads the ring). Empty when none of the ring can be stood in.
 */
export function roofApproach(read: BlockReader, roof: Cell): Cell[] {
  const cells: Cell[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (Math.max(Math.abs(dx), Math.abs(dz)) !== 2) continue;
    for (const dy of [0, 1, -1]) {
      if (standable(read, roof.x + dx, roof.y + dy, roof.z + dz)) { cells.push({ x: roof.x + dx, y: roof.y + dy, z: roof.z + dz }); break; }
    }
  }
  return cells;
}

/** The feet cell of a creature standing at a position (its box is in the cell its feet are in). */
export const feetOf = (position: { x: number; y: number; z: number }): Cell => ({ x: Math.floor(position.x), y: Math.floor(position.y + 1e-3), z: Math.floor(position.z) });

export interface EndermenWay {
  /** 'closed': the cells an enderman walks to the roof from were all counted (`cells` of them); 'open': they go on (or could not be counted): nothing is known of any one enderman that was not met. */
  state: PocketState;
  cells: number;
  /** The endermen asked about, and how many of them stand where the roof can be walked to from ('closed' only; `of` otherwise: no enderman is ruled out). */
  of: number;
  comers: number;
  /** Every one of them was met on the way (so each has a way to the roof, shown), whatever the ground does after. */
  all: boolean;
  pocket: Pocket;
}
/**
 * Whether the endermen can walk to a roof at `roof` (the count 'in' from the roof's ring). A closed count rules out the ones that stand outside it. An open one rules out none,
 * and so does an unknown one (time, cells not loaded): every one of them "can come", which is what the callers did before this existed. The count ends early only when it has met
 * every one of the endermen (the ground is then not shut in against any of them); one met among several does not end it, so a closed count still says how many can come.
 */
export function endermenWalkTo(read: BlockReader, roof: Cell, endermen: Array<{ x: number; y: number; z: number }>, options: { maxMs?: number; maxCells?: number } = {}): EndermenWay {
  const where = endermen.map(feetOf);
  const keysOf = where.map(cell => new Set<number>([0, 1, -1].map(dy => keyOf(cell.x, cell.y + dy, cell.z))));
  const met = new Set<number>();
  const pocket = countPocket(read, roofApproach(read, roof), {
    way: 'in', ...options,
    stopAt: (x, y, z) => {
      const key = keyOf(x, y, z);
      keysOf.forEach((keys, i) => { if (keys.has(key)) met.add(i); });
      return where.length > 0 && met.size === where.length;
    },
  });
  const all = where.length > 0 && met.size === where.length;
  if (pocket.state !== 'closed') return { state: pocket.state, cells: pocket.cells, of: where.length, comers: where.length, all, pocket };
  const comers = where.filter(cell => [0, 1, -1].some(dy => pocket.has({ x: cell.x, y: cell.y + dy, z: cell.z }))).length;
  return { state: 'closed', cells: pocket.cells, of: where.length, comers, all: comers === where.length && where.length > 0, pocket };
}
