import { Vec3 } from 'vec3';
import { feetCell, type BlockReader, type Cell } from '../localMap.js';
import { dropBurns, dropBurnsIn, dropRisk } from '../dropFate.js';
import { ownedAt } from '../ownedBlocks.js';
import { blocksKeepDrop } from './dropGuard.js';
import { waterReachesBody } from './wetWall.js';
import { blackBoxOf } from '../blackbox.js';
import { blockInSight } from '../probeTools.js';
import { cellText, freeSlots, inventoryCount, stopped, USE_REACH, wait, waitUntil, type StepContext, type StepOutcome } from './common.js';
import { dig } from './dig.js';
import { digRuleOf, go } from './go.js';
import { place } from './place.js';
import { use } from './use.js';
import { withinTake } from './pickup.js';
import { dimensionOf } from './walk.js';
import { isWater } from '../walkRules.js';
import { OBSIDIAN_DEFAULTS, OBSIDIAN_LIMITS } from '../obsidianContract.js';
export { OBSIDIAN_DEFAULTS, OBSIDIAN_LIMITS, obsidianProblem } from '../obsidianContract.js';
import { BUCKET_REACH, DIG_REACH_PLAN, FACES, OPPOSITE, clickLands, dist, eyeAtCell, eyeTo, footingBlock, isLavaSource, isOpenCell, isSolid, isWaterSource, keyOf, limitedContext,
  moveTo, rayFirst, readerOf, sameCell, shift, standCells, standHazard, timeIsUp, type Face } from './handSupport.js';

/**
 * obsidian: lava sources the planner named, made into obsidian with the water bucket and mined (contract hands-contract.md 1, 2026-10-26; run 39:
 * 446 s and no obsidian, the water hand stopped 11 times as not_filled, target_unstandable and not_arrived).
 *
 * The planner decides WHICH lava sources (`at`, 1 to 24 cells), how many obsidian (`count`), the limit (`seconds`) and what may be laid for a footing
 * (`canPlace`, `maxPlace`). The body works out the small moves: where to stand, where to pour, the wait for the lava to set, the dig, the pick-up
 * of the drop and the water back into the bucket. It never looks for lava beyond the cells it was given.
 *
 * What makes lava obsidian is water at the cell above it or beside it (not below): a source gives obsidian, a flowing cell cobblestone. So the water is
 * poured into a cell that touches the source (`direct`) or one or two cells from such a cell on a floor, from where it runs in (`flow`), from a place
 * where a click on the face of a solid block next to that cell lands (the ray the server walks from the eye, checked here). The body stands where
 * no lava is within a cell of its feet, head or the cell over it (the rim of a pool, a cell down and aside, is fine), and the water stays over the
 * hole until the obsidian is out, so that the lava round it is set by the water and does not run in.
 */
export interface ObsidianArgs { at: Cell[]; count?: number; seconds?: number; canPlace?: string[]; maxPlace?: number; /** What may be dug to make a way to a source shut in rock (default: stone, deepslate, dirt). */ canDig?: string[]; /** How many blocks the way in to a source shut in rock may dig (default 30). */ maxDig?: number }

/** How many places to stand and pour from are tried for one source before it is given up. */
const MAX_TRIES = 5;
const MAX_DIG_TRIES = 4;
/** The core of a stop's reason kept before the numbers (the act line is cut at 160 characters). */
const CORE_CHARS = 70;
/** The lava sources round the named ones noted at the start (for the obsidian that one pour sets beside them), how far from a named one they are looked for, and how many are kept. */
const GROWN_RADIUS = 6;
const GROWN_CAP = 64;
/** Run 47 (hold 7): what the hand may dig to make a way to a lava source shut in rock when the planner named nothing. */
const DEFAULT_CARVE = ['stone', 'deepslate', 'dirt'];
/** ... and how many blocks that way may dig: the approach through rock and the tunnel (run 47: the first guess, 12, was too few for 16). */
const DEFAULT_CARVE_DIG = 30;
/** The longest the lava is given to set once the water is in (the game does it in a few ticks; the flow in a second). */
const SET_WAIT_MS = 3500;
const SPREAD_MIN_MS = 2000;
const SPREAD_MAX_MS = 3000;
const SPREAD_QUIET_MS = 500;
const PICKUP_WAIT_MS = 2500;
/** The longest the hole is given to fill with water (which sets the lava round it), and the water round it to run dry once its source is taken. */
const HOLE_WAIT_MS = 2500;
const DROP_WAIT_MS = 1200;
const SCOOP_GRACE_S = 8;
/** The water is left to set the lava round the block before it is judged whether the drop would burn. */
const SETTLE_BEFORE_DIG_MS = 600;
const DRY_WAIT_MS = 4000;
const PICKS = ['diamond_pickaxe', 'netherite_pickaxe'];

export interface PourSpot { pour: Cell; ref: Cell; side: Face; kind: 'direct' | 'flow' }
export interface Footing { floor: Cell; from: Cell; against: Face }
export interface Plan extends PourSpot { stand: Cell; footing?: Footing; score: number }

const HORIZONTAL: Face[] = ['north', 'south', 'west', 'east'];
const FEEDS: Face[] = ['up', 'north', 'south', 'west', 'east'];
const CONTACTS: Face[] = ['up', 'north', 'south', 'west', 'east'];

/** The cells water may be poured in so that it reaches the lava `lava` (above it or beside it), and the solid face each is poured against. */
export function pourSpots(read: BlockReader, lava: Cell): PourSpot[] {
  const found: PourSpot[] = [];
  const seen = new Set<string>();
  const floored = (cell: Cell) => { const under = read(cell.x, cell.y - 1, cell.z); return !!under && !isOpenCell(under); };
  const add = (pour: Cell, kind: 'direct' | 'flow') => {
    for (const side of FACES) {
      const ref = shift(pour, side);
      if (sameCell(ref, lava) || !isSolid(read(ref.x, ref.y, ref.z))) continue;
      const key = `${keyOf(pour)}|${side}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ pour, ref, side, kind });
    }
  };
  for (const face of CONTACTS) {
    const contact = shift(lava, face);
    if (!isOpenCell(read(contact.x, contact.y, contact.z))) continue;
    add(contact, 'direct');
    // The water runs level over floored cells, one or two from the contact.
    let frontier = [contact];
    const visited = new Set<string>([keyOf(contact)]);
    for (let depth = 1; depth <= 2; depth++) {
      const next: Cell[] = [];
      for (const cell of frontier) for (const direction of HORIZONTAL) {
        const around = shift(cell, direction);
        if (visited.has(keyOf(around)) || sameCell(around, lava)) continue;
        visited.add(keyOf(around));
        if (!isOpenCell(read(around.x, around.y, around.z)) || !floored(around)) continue;
        next.push(around);
        add(around, 'flow');
      }
      frontier = next;
    }
  }
  return found;
}

/** Whether a dig of `target` can be begun from `stand`: within reach, and the eye sees a face of it. */
function diggableFrom(read: BlockReader, stand: Cell, target: Cell): boolean {
  if (eyeTo(stand, target) > DIG_REACH_PLAN) return false;
  return blockInSight(read, eyeAtCell(stand), target).visible;
}
/** Whether a bucket aimed at the middle of `cell` from `stand` finds that cell's source first (nothing solid in front of it). */
function scoopFrom(read: BlockReader, stand: Cell, cell: Cell): boolean {
  if (eyeTo(stand, cell) > BUCKET_REACH) return false;
  const hit = rayFirst(read, eyeAtCell(stand), [cell.x + 0.5, cell.y + 0.5, cell.z + 0.5], true);
  return !!hit && hit.fluid && sameCell(hit.cell, cell);
}

/** The nearest lava to a cell within `radius` (Chebyshev), or Infinity. */
function lavaWithin(read: BlockReader, cell: Cell, radius: number): number {
  let nearest = Infinity;
  for (let dx = -radius; dx <= radius; dx++) for (let dy = -radius; dy <= radius; dy++) for (let dz = -radius; dz <= radius; dz++) {
    if (read(cell.x + dx, cell.y + dy, cell.z + dz)?.name === 'lava') nearest = Math.min(nearest, Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)));
  }
  return nearest;
}

export interface PlanOptions { from: Cell; excluded: Set<string>; footingOk: boolean; /** Stands with lava round them count too (to tell lava_danger from nowhere to stand). */ ignoreHazard?: boolean }

/** Every way to pour and to dig that the ground allows for one lava source, best first. */
export function planPours(read: BlockReader, lava: Cell, options: PlanOptions): Plan[] {
  const spots = pourSpots(read, lava);
  if (!spots.length) return [];
  const plans: Plan[] = [];
  const stands = standCells(read, lava, 6, lava.y - 1, lava.y + 4, false, options.ignoreHazard);
  const closeToLava = new Map<string, boolean>();
  const evaluate = (stand: Cell, extra: number, footing?: Footing) => {
    if (!diggableFrom(read, stand, lava)) return;
    const eye = eyeAtCell(stand);
    const standKey = keyOf(stand);
    let close = closeToLava.get(standKey);
    if (close === undefined) { close = lavaWithin(read, stand, 2) <= 2; closeToLava.set(standKey, close); }
    for (const spot of spots) {
      if (sameCell(spot.pour, stand) || sameCell(spot.pour, { ...stand, y: stand.y + 1 })) continue;
      if (!clickLands(read, eye, spot.ref, OPPOSITE[spot.side])) continue;
      const key = `${standKey}|${keyOf(spot.pour)}|${spot.side}`;
      if (options.excluded.has(key)) continue;
      const score = dist(stand, options.from) + (spot.kind === 'flow' ? 6 : 0) + (stand.y <= lava.y ? 8 : 0) + (close ? 3 : 0) + extra
        + (scoopFrom(read, stand, spot.pour) ? 0 : 3);
      plans.push({ ...spot, stand, ...(footing ? { footing } : {}), score });
    }
  };
  for (const stand of stands) evaluate(stand, 0);
  if (options.footingOk) {
    // One cell beyond a stand where the floor is missing: the block laid from the stand beside it (against the floor it stands on) makes it one.
    const standing = new Set(stands.map(keyOf));
    for (const from of stands) for (const direction of HORIZONTAL) {
      const stand = shift(from, direction);
      const floor = { x: stand.x, y: stand.y - 1, z: stand.z };
      if (standing.has(keyOf(stand)) || !isOpenCell(read(stand.x, stand.y, stand.z)) || !isOpenCell(read(stand.x, stand.y + 1, stand.z))
        || !isOpenCell(read(floor.x, floor.y, floor.z)) || standHazard(read, stand)) continue;
      evaluate(stand, 10 + dist(from, options.from) * 0.5, { floor, from, against: OPPOSITE[direction] });
    }
  }
  return plans.sort((a, b) => a.score - b.score);
}

const pickOf = (bot: any): string | null => PICKS.find(name => inventoryCount(bot, name) > 0) ?? null;

/** Connected surfaces among the named cells only; water may set other cells, but they are never added to the dig list. */
function poolsOf(cells: Cell[]): Cell[][] {
  const left = new Map(cells.map(cell => [keyOf(cell), cell]));
  const pools: Cell[][] = [];
  for (const seed of cells) {
    if (!left.delete(keyOf(seed))) continue;
    const pool = [seed];
    for (let i = 0; i < pool.length; i++) for (const face of HORIZONTAL) {
      const key = keyOf(shift(pool[i]!, face));
      const next = left.get(key);
      if (next) { left.delete(key); pool.push(next); }
    }
    pools.push(pool);
  }
  return pools;
}

/** A reason split into its core (the first sentence, cut at its last clause break within CORE_CHARS when longer) and the rest. */
export function reasonParts(text: string): { core: string; rest: string } {
  const stop1 = text.indexOf('。');
  const sentence = stop1 < 0 ? text : text.slice(0, stop1);
  let cut = sentence.length;
  if (cut > CORE_CHARS) {
    const breaks = ['、', '（', ': '].map(mark => sentence.lastIndexOf(mark, CORE_CHARS)).filter(at => at >= 20);
    cut = breaks.length ? Math.max(...breaks) : CORE_CHARS;
  }
  const rest = (cut < sentence.length ? text.slice(cut) : stop1 < 0 ? '' : text.slice(stop1 + 1)).replace(/^[、。:：\s]+/u, '');
  return { core: sentence.slice(0, cut), rest };
}

interface Counts { obsidian: number; pours: number; restands: number; placed: number; notes: string[] }
/** Why a source was not made into obsidian: a closed code and a few words. */
interface Why { code: string; text: string; at?: Cell }

export async function obsidian(parent: StepContext, args: ObsidianArgs): Promise<StepOutcome> {
  const bot = parent.bot;
  const obsidianAtStart = inventoryCount(bot, 'obsidian');
  const sources = [...new Map((args.at ?? []).map(cell => [keyOf(cell), cell] as const)).values()];
  if (!sources.length || sources.length > OBSIDIAN_LIMITS.sources) return stopped(bot, 'invalid_input', 'obsidian には at（溶岩の源のマス 1〜24 個）が要る');
  const want = Math.max(1, Math.min(64, Math.floor(args.count ?? sources.length)));
  const seconds = Math.max(5, Math.min(OBSIDIAN_LIMITS.seconds, args.seconds ?? OBSIDIAN_DEFAULTS.seconds));
  const maxPlace = Math.max(0, Math.min(100, Math.floor(args.maxPlace ?? OBSIDIAN_DEFAULTS.maxPlace)));
  const ctx = limitedContext(parent, seconds);
  const counts: Counts = { obsidian: 0, pours: 0, restands: 0, placed: 0, notes: [] };
  const read = readerOf(bot);
  const stop = (code: string, text: string, at?: Cell): StepOutcome => {
    // The last scoop can move through a drop after collection stopped. A stop must report the inventory at its end, not before water recovery.
    counts.obsidian = Math.max(0, inventoryCount(bot, 'obsidian') - obsidianAtStart);
    // Run 48 (hold 3): the numbers come early (the act cuts a line at 160 characters from the back, and the count was what was cut).
    // 1111 (run 7): and the core of the reason comes before them (one sentence, at most CORE_CHARS), the rest after: the planner read the numbers but not why, and probed in between.
    const { core, rest } = reasonParts(text);
    return stopped(bot, code, `obsidian 止まった ${code}: ${core}。黒曜石 ${counts.obsidian} 個・水の注ぎ ${counts.pours} 回・立ち直し ${counts.restands} 回${rest ? `。${rest}` : ''}`, at);
  };

  // What each cell the planner named holds now: a lava source (to be set), obsidian already (only mined), anything else (not used, and said).
  const live: Cell[] = [], mineOnly: Cell[] = [], skipped: string[] = [];
  for (const cell of sources) {
    const block = read(cell.x, cell.y, cell.z);
    if (!block) skipped.push(`${cellText(cell)} は未ロード`);
    else if (isLavaSource(block)) live.push(cell);
    else if (block.name === 'obsidian') mineOnly.push(cell);
    else skipped.push(`${cellText(cell)} は ${block.name}${block.name === 'lava' ? `（流れ ${block.level}。源ではない）` : ''}`);
  }
  if (!live.length && !mineOnly.length) return stop('no_lava', `溶岩の源のマスが無い: ${skipped.join('、')}`, sources[0]);
  if (live.length && !inventoryCount(bot, 'water_bucket')) {
    return stop('no_bucket', inventoryCount(bot, 'bucket') ? '水の入ったバケツが無い（空の bucket だけ。先に水源で汲む）' : '水の入ったバケツ（water_bucket）を持っていない', live[0]);
  }
  // Water does not stay in the Nether: it steams away where it is poured (the bucket comes back empty). Set obsidian there is dug only where blocks keep its drop.
  const inNether = dimensionOf(bot).includes('nether');
  /** Water can be poured here and now (a water bucket held, not in the Nether). */
  const waterUsable = () => !inNether && inventoryCount(bot, 'water_bucket') > 0;
  if (live.length && inNether) return stop('stuck', 'ネザーでは水を注いでも蒸発して溶岩が固まらない（オーバーワールドの溶岩で）', live[0]);
  const pick = pickOf(bot);
  if (!pick) return stop('no_tool', 'ダイヤのツルハシ（diamond_pickaxe か netherite_pickaxe）を持っていない', live[0] ?? mineOnly[0]);
  // Run 46 (hold 6): the pack was full (36 of 36); two obsidian were made and dug, and neither could be picked up (no free slot, no obsidian stack to join): 117 s, 0 obsidian.
  // A pack that cannot take the obsidian is said before anything is poured or dug.
  const obsidianRoom = (): boolean => {
    if (freeSlots(bot) > 0) return true;
    return ((bot.inventory?.slots ?? []) as Array<{ name?: string; count?: number } | null | undefined>).some((item, slot) => slot >= 9 && slot <= 44 && item?.name === 'obsidian' && (item.count ?? 0) < 64);
  };
  const fullWords = () => `持ち物が満杯（${36 - freeSlots(bot)}/36）で黒曜石を拾えない。drop で空ける`;
  if (!obsidianRoom()) return stop('inventory_full', fullWords(), live[0] ?? mineOnly[0]);
  const bucketsAtStart = inventoryCount(bot, 'water_bucket');
  const foot = footingBlock(bot, args.canPlace);
  const footingLeft = () => (foot ? Math.max(0, Math.min(maxPlace - counts.placed, inventoryCount(bot, foot))) : 0);
  /**
   * Run 8 (11/13, six obsidian burnt): the blocks the planner let the hand lay (canPlace, not obsidian, nothing that falls) also put out the lava round a block before it is dug,
   * within the same maxPlace. With none, the lava round it is set by the hand's own water (the cover), as before.
   */
  const guardBlocks = (args.canPlace ?? []).filter(name => !['obsidian', 'crying_obsidian'].includes(name) && !/(sand|gravel|concrete_powder|anvil)$/u.test(name));
  const placesLeft = () => Math.max(0, maxPlace - counts.placed);
  /** Whether blocks alone keep the drop of `cell` (no lava right under it, blocks held and allowed for every cell to fill). */
  const stoneKeeps = (cell: Cell) => blocksKeepDrop(bot, dropRisk(bot as never, new Vec3(cell.x, cell.y, cell.z)), guardBlocks, placesLeft());
  /** The cells blocks would be laid in to keep the drop of `cell` (the lava round it, the air over lava under it), when blocks can keep it. */
  const guardTargets = (cell: Cell): Cell[] => {
    const risk = dropRisk(bot as never, new Vec3(cell.x, cell.y, cell.z));
    if (!stoneKeeps(cell)) return [];
    return [...risk.around.map(at => ({ x: at.x, y: at.y, z: at.z })), ...(risk.under === 'fall' ? [{ x: cell.x, y: cell.y - 1, z: cell.z }] : [])];
  };
  /** Whether the drop of `cell` would burn and only water over it keeps it. */
  const needsWater = (cell: Cell) => dropBurns(dropRisk(bot as never, new Vec3(cell.x, cell.y, cell.z))) && !stoneKeeps(cell);
  const gained = () => Math.max(0, inventoryCount(bot, 'obsidian') - obsidianAtStart);

  const failures: Why[] = [];
  let waterLeft: Cell | null = null;
  /** Run 47 (hold 12): the waits the hand makes (for lava to set, water to run dry, a hole to fill, a drop to come) are told in the result with their reason and length, so that a quiet stretch is explained. */
  const waited = new Map<string, number>();
  const waitFor = async (label: string, context: StepContext, until: () => boolean, ms: number): Promise<boolean> => {
    const began = Date.now();
    let met = false;
    try { met = await waitUntil(context, until, ms, 100); return met; } finally {
      const took = Date.now() - began;
      waited.set(label, (waited.get(label) ?? 0) + took);
      // The real seconds of every wait go to the black box only (not into the act's line): what the caps cost, and whether the wait ended by its condition.
      blackBoxOf(bot)?.note('obsidian_wait', { label, ms: took, cap: ms, met });
    }
  };

  /** Give one pour 2–3 s to spread, ending after the named obsidian count has stopped increasing. */
  const spreadWater = async (pool: Cell[]): Promise<void> => {
    const began = Date.now();
    let last = -1, changedAt = began;
    await waitFor('湖面が固まるのを', ctx, () => {
      const hard = pool.filter(cell => read(cell.x, cell.y, cell.z)?.name === 'obsidian').length;
      if (hard > last) {
        last = hard; changedAt = Date.now();
        ctx.progress?.(`湖面 ${hard}/${pool.length}・回収 ${gained()}/${want}`);
      }
      // Every named cell set: only the short quiet is waited (what the same flow sets beside them shows within it), not the whole minimum.
      return timeIsUp(ctx) || ((hard >= pool.length || Date.now() - began >= SPREAD_MIN_MS) && Date.now() - changedAt >= SPREAD_QUIET_MS);
    }, SPREAD_MAX_MS);
  };

  /** Moves off a cell that has lava round it now. */
  const clearOfLava = async (): Promise<Why | null> => {
    const here = feetCell(bot)!;
    const said = standHazard(read, here);
    if (!said) return null;
    const away = standCells(read, here, 5, here.y - 2, here.y + 2).sort((a, b) => dist(a, here) - dist(b, here))[0];
    if (!away) return { code: 'lava_danger', text: `立つ所の周りに溶岩（${said}）。離れられる所が無い`, at: here };
    const moved = await moveTo(ctx, away);
    return moved ? { code: 'lava_danger', text: `溶岩が近い（${said}）のに離れられなかった: ${moved.text.slice(0, 60)}`, at: here } : null;
  };

  /** The water sources within 6 cells of `centre`. */
  const watersAround = (centre: Cell): Cell[] => {
    const out: Cell[] = [];
    for (let dx = -6; dx <= 6; dx++) for (let dy = -6; dy <= 6; dy++) for (let dz = -6; dz <= 6; dz++) {
      const cell = { x: centre.x + dx, y: centre.y + dy, z: centre.z + dz };
      if (isWaterSource(read(cell.x, cell.y, cell.z))) out.push(cell);
    }
    return out;
  };

  /** Whether lava lies where it would run into the hole at `cell`: over it or level with it (lava below does not rise). */
  const lavaFeeds = (cell: Cell): boolean => FEEDS.some(face => { const next = shift(cell, face); return read(next.x, next.y, next.z)?.name === 'lava'; });

  /** Whether any water stands within three cells of `cell` (a flood that has not run dry). */
  const waterNear = (cell: Cell): boolean => {
    for (let dx = -3; dx <= 3; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -3; dz <= 3; dz++) if (read(cell.x + dx, cell.y + dy, cell.z + dz)?.name === 'water') return true;
    return false;
  };

  /** The water poured: the source it made (where the click landed), or the stop. */
  const pourWater = async (plan: Plan): Promise<{ cell: Cell } | { stop: StepOutcome }> => {
    const before = new Set(watersAround(plan.stand).map(keyOf));
    const poured = await use(ctx, { item: 'water_bucket', at: plan.pour, against: plan.side });
    if (!poured.ok) return { stop: poured };
    counts.pours++;
    if (isWaterSource(read(plan.pour.x, plan.pour.y, plan.pour.z))) return { cell: plan.pour };
    // The click landed on another face than the one aimed at: the source is wherever the water stands now.
    const fresh = watersAround(plan.stand).filter(cell => !before.has(keyOf(cell)))[0];
    return fresh ? { cell: fresh } : { stop: stopped(bot, 'not_poured', `${cellText(plan.pour)} に水を注いだはずが、水の源が見えない`, plan.pour) };
  };

  /** The water in the bucket again: from where the body stands, else from a place that reaches it. */
  const scoopBack = async (cell: Cell): Promise<boolean> => {
    // The water is taken back even when the hand's own time is up (a few seconds' grace): a bucket left empty in the world is the worse stop.
    const c = timeIsUp(ctx) ? limitedContext(parent, SCOOP_GRACE_S) : ctx;
    for (let attempt = 0; attempt < 3 && !timeIsUp(c); attempt++) {
      if (!isWaterSource(read(cell.x, cell.y, cell.z))) return inventoryCount(bot, 'water_bucket') >= bucketsAtStart;
      const here = feetCell(bot)!;
      if (!scoopFrom(read, here, cell)) {
        const from = standCells(read, cell, 4, cell.y - 3, cell.y + 3, true).filter(stand => scoopFrom(read, stand, cell)).sort((a, b) => dist(a, here) - dist(b, here))[0];
        if (!from) return false;
        if (await moveTo(c, from)) { counts.restands++; continue; }
      }
      const taken = await use(c, { item: 'bucket', at: cell });
      if (taken.ok && inventoryCount(bot, 'water_bucket') >= bucketsAtStart) return true;
    }
    return inventoryCount(bot, 'water_bucket') >= bucketsAtStart;
  };

  /** Whether the drop of the block at `cell` would land where the body cannot take it: a fall of two or more cells, or a landing with lava beside it (water is a landing the drop floats in). */
  const dropLostBelow = (cell: Cell): boolean => {
    let y = cell.y - 1;
    while (y > cell.y - 12 && isOpenCell(read(cell.x, y, cell.z)) && read(cell.x, y, cell.z)?.name !== 'water') y--;
    if (y === cell.y - 1) return false;
    if (read(cell.x, y, cell.z)?.name === 'lava') return false;
    const landing = y + 1;
    if (cell.y - landing >= 2) return true;
    return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => read(cell.x + dx!, landing, cell.z + dz!)?.name === 'lava');
  };

  /**
   * 1113 (run 9, 2084 s and 2106 s: unreachable twice): a place that reaches the lava but that the walk cannot get to (rock between, no way round) is gone to by digging a way, as a person
   * does, within the hand's canDig and maxDig (the defaults of the shut-source tunnel). Null when the body is there; else the walk's own stop (the way could not be dug either).
   */
  let carvedIn = 0;
  const approach = async (stand: Cell): Promise<StepOutcome | null> => {
    const walked = await moveTo(ctx, stand);
    if (!walked || carvedIn >= 2 || timeIsUp(ctx)) return walked;
    carvedIn++;
    const gone = await go(ctx, { goals: [stand], range: 0, canDig: args.canDig?.length ? args.canDig : DEFAULT_CARVE, maxDig: Math.max(1, Math.min(100, Math.floor(args.maxDig ?? DEFAULT_CARVE_DIG))), maxPlace: 0,
      seconds: Math.max(8, Math.min(30, Math.floor((ctx.deadline - Date.now()) / 1000))) });
    if (!gone.ok) return walked;
    counts.notes.push(`${cellText(stand)} へ掘って近づいた`);
    return moveTo(ctx, stand);
  };

  /**
   * The obsidian at `lava` dug, from a place that reaches it and is clear of lava; null when it is, else why not. `cover`: the hand's own water left over the hole,
   * dug from a stand it does not run onto (wetWall.waterReachesBody, the check the drop's guard makes before it pours: feet level with the water on open ground, over it in a tunnel).
   */
  const mineAt = async (lava: Cell, cover: Cell | null = null): Promise<Why | null> => {
    const covered = !!cover;
    const refused = new Set<string>();
    let last: Why = { code: 'unreachable', text: `${cellText(lava)} を掘れる所に立てない（届く 4.8m 内に、見えて、溶岩の無い立てる所が無い）`, at: lava };
    for (let attempt = 0; attempt < MAX_DIG_TRIES; attempt++) {
      if (timeIsUp(ctx)) return { code: 'limit_time', text: '時間切れ（掘る前）', at: lava };
      const here = feetCell(bot)!;
      // Run 8: where blocks are to put out the lava round the block (no water over it), a stand that reaches those cells too (the guard lays from where the body stands).
      const guardCells = covered ? [] : guardTargets(lava);
      // 1113 (M1): where the drop of the block would fall where the hand cannot take it (a hole under it, lava beside where it lands), a block is laid under it first (the guard's own way for lava,
      // extended to a fall), from a stand that reaches that cell. Not laid when none may be: the drop is then taken where it lands (collect walks or digs to it).
      const catchCell = { x: lava.x, y: lava.y - 1, z: lava.z };
      const wantCatch = !covered && !!foot && footingLeft() > 0 && !guardTargets(lava).some(cell => sameCell(cell, catchCell)) && isOpenCell(read(catchCell.x, catchCell.y, catchCell.z)) && dropLostBelow(lava);
      const guardOut = (stand: Cell) => guardCells.some(cell => eyeTo(stand, cell) > USE_REACH) || (wantCatch && eyeTo(stand, catchCell) > USE_REACH);
      const rank = (stand: Cell) => (sameCell(stand, here) && !guardOut(stand) ? -100 : 0) + (stand.y > lava.y ? 0 : 8) + (isWater(read(stand.x, stand.y, stand.z)) ? 20 : 0)
        + (guardOut(stand) ? 12 : 0) + Math.hypot(stand.x - here.x, stand.z - here.z);
      const reaching = standCells(read, lava, 6, lava.y - 1, lava.y + 4, true).filter(cell => !refused.has(keyOf(cell)) && diggableFrom(read, cell, lava));
      const stand = reaching.filter(cell => !cover || !waterReachesBody(bot, cover, cell, 0)).sort((a, b) => rank(a) - rank(b))[0];
      if (!stand && cover && reaching.length) {
        return { code: 'lava_danger', text: `${cellText(lava)} を掘れる所は、周りの溶岩を固めるためにかけた水 ${cellText(cover)} が体に流れる所だけ（足が水と同じ高さ・囲まれた所なら水より 1 段上の立ち位置が要る）`, at: lava };
      }
      if (!stand) return last;
      const moved = await approach(stand);
      if (moved) { refused.add(keyOf(stand)); counts.restands++; last = { code: 'unreachable', text: `${cellText(stand)} に着けない: ${moved.text.slice(0, 70)}`, at: stand }; continue; }
      // 1113 (M1): the block laid under it (see wantCatch above), from the stand that reaches that cell.
      if (wantCatch && eyeTo(stand, catchCell) <= USE_REACH) {
        const laid = await place(ctx, { block: foot!, at: [catchCell] });
        if (laid.ok) { counts.placed++; counts.notes.push(`落とし物が落ちる ${cellText(catchCell)} を ${foot} で受けた`); }
      }
      // Run 8: the drop kept from lava (dropGuard, within canPlace and maxPlace); under the hand's own water ('covered') that water is the cover and is neither sealed nor plugged.
      const dug = await dig(ctx, { at: [lava], tool: pick, collect: false, keepDrop: covered ? 'try' : 'require', ...(covered ? { keepWater: true } : {}),
        guardBlocks, guardMaxPlace: placesLeft(), onGuardPlaced: count => { counts.placed += count; } });
      if (dug.ok) return null;
      // The lava is under the block wherever the body stands: no other stand is tried.
      if (dug.reason === 'drop_would_burn') return { code: 'lava_danger', text: `${cellText(lava)} は落とし物が溶岩で焼けるので掘らなかった（${dug.text.slice(0, 70)}）`, at: lava };
      if (dug.reason === 'lava_behind' || dug.reason === 'footing') {
        refused.add(keyOf(stand)); counts.restands++;
        last = { code: 'lava_danger', text: `${cellText(lava)} を掘ると隣の溶岩が流れ込む（${dug.text.slice(0, 70)}）`, at: lava };
        continue;
      }
      if (dug.reason === 'out_of_reach' || dug.reason === 'not_visible') { refused.add(keyOf(stand)); counts.restands++; last = { code: 'unreachable', text: dug.text.slice(0, 90), at: lava }; continue; }
      if (dug.reason === 'timeout' || dug.reason === 'dig_failed' || dug.reason === 'dig_unconfirmed') { last = { code: 'stuck', text: dug.text.slice(0, 90), at: lava }; continue; }
      return { code: 'stuck', text: dug.text.slice(0, 90), at: lava };
    }
    return last;
  };

  /** The drop of the obsidian dug: walked to where the body's box takes it (a cell clear of lava), and waited for. */
  const collect = async (lava: Cell, knownIds: Set<number>, beforeDig: number): Promise<void> => {
    // Run 47 (hold 12): the drop of obsidian dug over a hole falls into it: any obsidian that came after the dig within 12 cells counts, not only 4.
    const items = () => (Object.values(bot.entities ?? {}) as any[]).filter(entity => entity?.position && (entity.name === 'item' || entity.displayName === 'Item')
      && !knownIds.has(Number(entity.id)) && Math.hypot(entity.position.x - lava.x - 0.5, entity.position.y - lava.y - 0.5, entity.position.z - lava.z - 0.5) <= 12
      && ((): boolean => { try { return entity.getDroppedItem?.()?.name === 'obsidian'; } catch { return false; } })());
    // The drop of a block already dug is taken even when the hand's own time has run out (a few seconds' grace).
    const c = timeIsUp(ctx) ? limitedContext(parent, SCOOP_GRACE_S) : ctx;
    // The drop appears a tick or two after the block goes.
    const taken = () => inventoryCount(bot, 'obsidian') > beforeDig;
    await waitFor('落とし物が現れるのを', c, () => items().length > 0 || taken(), DROP_WAIT_MS);
    let dug = false;
    for (let round = 0; round < 4 && !timeIsUp(c); round++) {
      if (taken()) return;
      const item = items()[0];
      // Run 49 hold 2: the entity can disappear before the inventory packet arrives. Only the actual increase counts, including after a go to the drop.
      if (!item) { await waitFor('持ち物への反映を', c, taken, PICKUP_WAIT_MS); return; }
      if (!withinTake(bot.entity.position, item.position)) {
        const here = feetCell(bot)!;
        const at = item.position;
        const cellOfItem = { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
        const spot = standCells(read, cellOfItem, 2, cellOfItem.y - 2, cellOfItem.y + 1, true)
          .filter(stand => withinTake({ x: stand.x + 0.5, y: stand.y, z: stand.z + 0.5 }, at)).sort((a, b) => dist(a, here) - dist(b, here))[0];
        const walked = spot ? await moveTo(c, spot) : null;
        if (spot && !walked) { /* at the spot: waited for below */ }
        else if (!dug && obsidianRoom()) {
          // No place the walk reaches: a way is dug to the cell the drop lies in (a hole under where the block was), as a person digs down to it.
          dug = true;
          if (spot) counts.restands++;
          const words = args.canDig?.length ? args.canDig : DEFAULT_CARVE;
          const gone = await go(c, { goals: [cellOfItem], canDig: words, maxDig: Math.max(1, Math.min(100, Math.floor(args.maxDig ?? DEFAULT_CARVE_DIG))), maxPlace: 0, seconds: Math.max(8, Math.min(30, Math.floor((c.deadline - Date.now()) / 1000))) });
          if (!gone.ok) { counts.notes.push(`落とし物 ${cellText(cellOfItem)} へ掘って行けない: ${gone.text.slice(0, 60)}`); return; }
          counts.restands++;
          continue;
        } else { counts.notes.push(`落とし物 ${cellText(cellOfItem)} は${obsidianRoom() ? '溶岩を避けた立ち位置から拾えない' : '持ち物が満杯で拾えない'}`); return; }
      }
      await waitFor('拾うのを', c, taken, PICKUP_WAIT_MS);
      if (taken() || !bot.entities?.[item.id]) return;
    }
  };

  /** The obsidian lying in the world after the hand (where, and how many), or null: told in the result when it was made and not taken. */
  const lyingObsidian = (around: Cell, knownIds: Set<number>): { count: number; at: Cell } | null => {
    let count = 0, at: Cell | null = null;
    for (const entity of Object.values(bot.entities ?? {}) as any[]) {
      if (!entity?.position || knownIds.has(Number(entity.id)) || !(entity.name === 'item' || entity.displayName === 'Item')) continue;
      let stack: { name?: string; count?: number } | null = null;
      try { stack = entity.getDroppedItem?.() ?? null; } catch { stack = null; }
      if (stack?.name !== 'obsidian' || Math.hypot(entity.position.x - around.x, entity.position.y - around.y, entity.position.z - around.z) > 24) continue;
      count += Math.max(1, Number(stack.count ?? 1));
      at ??= { x: Math.floor(entity.position.x), y: Math.floor(entity.position.y), z: Math.floor(entity.position.z) };
    }
    return count && at ? { count, at } : null;
  };

  /**
   * Run 47 (hold 7): a lava source with rock on every face (up, north, east, west, down; the south one flowing) has nowhere to pour water into and no place to stand that sees it: the hand
   * ended at once with "unreachable" (0 pours, 20 ms). A person digs a way in from the side: a tunnel at the level over the source, two cells long, ending over the rock beside the source,
   * and then the cell over the source itself (lava does not climb into it). Water poured into that cell turns the source to obsidian. The cells are chosen so that no lava or water lies beside
   * them (nothing runs into the tunnel), and the floor under each is rock. Null when the way is made (the plan is then drawn again), else why it cannot be made, naming the cells.
   */
  const carveWay = async (lava: Cell): Promise<Why | null> => {
    const words = args.canDig?.length ? args.canDig : DEFAULT_CARVE;
    const rule = digRuleOf(bot.registry, words);
    const here = feetCell(bot)!;
    const nameOf = (cell: Cell) => read(cell.x, cell.y, cell.z)?.name ?? '未ロード';
    const mayBe = (cell: Cell) => { const block = read(cell.x, cell.y, cell.z); return !!block && (isOpenCell(block) || (isSolid(block) && rule.names.has(block.name))); };
    // The cell over the source may hold obsidian this hand set (water poured earlier, the lava under it set, the face closed over it): it holds a diamond or netherite pick, so it is dug open as a person does.
    const mayBeOver = (cell: Cell) => mayBe(cell) || read(cell.x, cell.y, cell.z)?.name === 'obsidian';
    const wet = (cell: Cell) => [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, 0, 0]].some(([dx, dy, dz]) => { const block = read(cell.x + dx!, cell.y + dy!, cell.z + dz!); return block?.name === 'lava' || block?.name === 'water'; });
    const over = shift(lava, 'up');
    const reasons: string[] = [];
    const ways: Array<{ k1: Cell; k2: Cell; score: number }> = [];
    for (const side of HORIZONTAL) {
      const k1 = shift(over, side), k2 = shift(k1, side);
      const needs: Array<[Cell, string, ((cell: Cell) => boolean)?]> = [[over, '源の真上', mayBeOver], [k1, '通路'], [shift(k1, 'up'), '通路の上'], [k2, '立ち位置'], [shift(k2, 'up'), '立ち位置の上']];
      const shut = needs.find(([cell, , allowed]) => !(allowed ?? mayBe)(cell));
      if (shut) { reasons.push(`${side === 'north' ? '北' : side === 'south' ? '南' : side === 'west' ? '西' : '東'}は ${cellText(shut[0])}（${shut[1]}）が ${nameOf(shut[0])}`); continue; }
      const floorless = [k1, k2].find(cell => !isSolid(read(cell.x, cell.y - 1, cell.z)));
      if (floorless) { reasons.push(`${cellText({ ...floorless, y: floorless.y - 1 })} が ${nameOf({ ...floorless, y: floorless.y - 1 })}で床にならない`); continue; }
      const wetCell = [k1, shift(k1, 'up'), k2, shift(k2, 'up')].find(wet);
      if (wetCell) { reasons.push(`${cellText(wetCell)} の隣に水か溶岩がある`); continue; }
      ways.push({ k1, k2, score: dist(k2, here) });
    }
    ways.sort((a, b) => a.score - b.score);
    const way = ways[0];
    if (!way) {
      const rock = FACES.map(face => { const cell = shift(lava, face); return `${cellText(cell)} ${nameOf(cell)}`; }).slice(0, 6).join('・');
      return { code: 'unreachable', text: `${cellText(lava)} は岩に囲まれ（${rock}）、掘って面と立ち位置を作る道も無い: ${reasons.slice(0, 4).join('、') || '掘ってよい物（canDig）に無い'}`, at: lava };
    }
    const maxDig = Math.max(1, Math.min(100, Math.floor(args.maxDig ?? DEFAULT_CARVE_DIG)));
    const arrived = await go(ctx, { goals: [way.k2], canDig: words, maxDig, maxPlace: 0, seconds: Math.max(10, Math.min(40, Math.floor((ctx.deadline - Date.now()) / 1000))) });
    if (!arrived.ok) {
      const needed = /掘る所が (\d+)/u.exec(arrived.text)?.[1];
      if (arrived.reason === 'limit_dig' && needed) return { code: 'unreachable', text: `${cellText(way.k2)} まで掘ると 掘る所が ${needed} 要り、上限 ${maxDig} を超える。maxDig=${Number(needed) + 2} なら作れる（obsidian の maxDig）`, at: way.k2 };
      return { code: 'unreachable', text: `${cellText(way.k2)} まで掘って近づけない: ${arrived.text.slice(0, 80)}`, at: way.k2 };
    }
    // Only what is still shut is dug (a cell already open is not asked of dig: a partial stop with nothing to dig).
    const shutCells = [way.k1, shift(way.k1, 'up')].filter(cell => !isOpenCell(read(cell.x, cell.y, cell.z)));
    if (shutCells.length) {
      const opened = await dig(ctx, { at: shutCells, collect: false });
      if (!opened.ok) return { code: 'unreachable', text: `面を掘れなかった: ${opened.text.slice(0, 80)}`, at: shutCells[0] };
    }
    if (read(over.x, over.y, over.z)?.name === 'obsidian') {
      // The obsidian over the source is over lava: what is dug there falls into the lava and burns (no water is poured yet). It is dug open to make the face, not counted as taken.
      const own = await dig(ctx, { at: [over], ...(pickOf(bot) ? { tool: pickOf(bot)! } : {}), collect: false });
      if (!own.ok) return { code: 'unreachable', text: `源の真上の黒曜石 ${cellText(over)} を掘れなかった: ${own.text.slice(0, 80)}`, at: over };
      counts.notes.push(`源の真上の黒曜石 ${cellText(over)} を掘って開けた（溶岩の上なので落とし物は焼ける。持ち物には入らない）`);
    } else if (!isOpenCell(read(over.x, over.y, over.z))) {
      const opened = await dig(ctx, { at: [over], collect: false });
      if (!opened.ok) return { code: 'unreachable', text: `面を掘れなかった: ${opened.text.slice(0, 80)}`, at: over };
    }
    counts.notes.push(`${cellText(lava)} は岩に囲まれていたので、${cellText(way.k2)} から ${cellText(way.k1)} と ${cellText(over)} を掘って面を作った`);
    return null;
  };

  /** With a pool, only set its surface and recover water; otherwise mine one cell with the existing drop protection. */
  const oneSource = async (lava: Cell, pool?: Cell[]): Promise<Why | null> => {
    let waterCell: Cell | null = null;
    let setHard = read(lava.x, lava.y, lava.z)?.name === 'obsidian';
    // Run 8: water is poured over set obsidian only where blocks cannot keep its drop (lava right under it, or no block allowed or held). Never in the Nether:
    // the water boils away and the bucket is lost (1111 review); the dig then keeps the drop with blocks or refuses and says why.
    let needsCover = setHard && needsWater(lava) && waterUsable();
    const excluded = new Set<string>();
    let last: Why = { code: 'unreachable', text: `${cellText(lava)} に水を注げる所へ行けない`, at: lava };
    let carved = false;
    for (let attempt = 0; attempt < MAX_TRIES && (!setHard || needsCover); attempt++) {
      if (timeIsUp(ctx)) return { code: 'limit_time', text: '時間切れ', at: lava };
      const now = read(lava.x, lava.y, lava.z);
      if (now?.name === 'obsidian') setHard = true;
      // A source the hand's own guard filled with a block (it lay beside a block dug before): not a failure, left quietly.
      else if (now && ownedAt(bot, lava, String(now.name))) return { code: 'crushed', text: `${cellText(lava)} は先に ${now.name} で埋めた`, at: lava };
      else if (!isLavaSource(now)) return { code: 'no_lava', text: `${cellText(lava)} は今 ${now?.name ?? '未ロード'}（溶岩の源ではない）`, at: lava };
      const here = feetCell(bot)!;
      const plans = planPours(read, lava, { from: here, excluded, footingOk: footingLeft() > 0 });
      // Pour over the surface when possible, so water can spread across the whole pool.
      const plan = (pool ? plans.find(candidate => candidate.pour.y === lava.y + 1) : undefined) ?? plans[0];
      if (!plan) {
        if (attempt > 0) return last;
        const dangerous = planPours(read, lava, { from: here, excluded, footingOk: false, ignoreHazard: true })[0];
        if (!dangerous && !carved) {
          carved = true;
          const made = await carveWay(lava);
          if (made) return made;
          last = { code: 'unreachable', text: `${cellText(lava)} の面と立ち位置を掘って作ったが、水を注げる所が見つからない`, at: lava };
          attempt = -1;
          continue;
        }
        return dangerous
          ? { code: 'lava_danger', text: `${cellText(lava)} に届く立てる所（${cellText(dangerous.stand)} など）は溶岩の隣（${standHazard(read, dangerous.stand) ?? '溶岩'}）だけ`, at: dangerous.stand }
          : { code: 'unreachable', text: `${cellText(lava)} に水を注ぎ、掘れる立ち位置が見つからない（届く範囲に、見えて当てる面のある立てる所が無い${foot ? '' : '。足場を置くなら canPlace'}）`, at: lava };
      }
      const planKey = `${keyOf(plan.stand)}|${keyOf(plan.pour)}|${plan.side}`;
      const refuse = (why: Why) => { excluded.add(planKey); counts.restands++; last = why; };
      if (plan.footing) {
        const aside = await moveTo(ctx, plan.footing.from);
        if (aside) { refuse({ code: 'unreachable', text: `${cellText(plan.footing.from)} に着けない: ${aside.text.slice(0, 70)}`, at: plan.footing.from }); continue; }
        const laid = await place(ctx, { block: foot!, at: [plan.footing.floor], against: plan.footing.against });
        if (!laid.ok) { refuse({ code: 'unreachable', text: `足場を置けなかった: ${laid.text.slice(0, 70)}`, at: plan.footing.floor }); continue; }
        counts.placed++;
      }
      const moved = await moveTo(ctx, plan.stand);
      if (moved) { refuse({ code: 'unreachable', text: `${cellText(plan.stand)} に着けない: ${moved.text.slice(0, 70)}`, at: plan.stand }); continue; }
      const hazard = await clearOfLava();
      if (hazard) return hazard;
      const poured = await pourWater(plan);
      if ('stop' in poured) { refuse({ code: 'stuck', text: `水を注げなかった: ${poured.stop.text.slice(0, 80)}`, at: plan.pour }); continue; }
      waterCell = poured.cell;
      waterLeft = poured.cell;
      if (setHard) { needsCover = false; break; }
      if (pool) await spreadWater(pool);
      const hardened = pool ? read(lava.x, lava.y, lava.z)?.name === 'obsidian'
        : await waitFor('溶岩が固まるのを', ctx, () => read(lava.x, lava.y, lava.z)?.name === 'obsidian', SET_WAIT_MS);
      if (hardened) { setHard = true; break; }
      // The lava did not set: the water is taken back and the next place is tried.
      const after = read(lava.x, lava.y, lava.z);
      if (await scoopBack(poured.cell)) waterLeft = null;
      refuse({ code: 'stuck', text: `水を注いだが ${cellText(lava)} は ${after?.name ?? '未ロード'} のまま固まらなかった（注いだ ${cellText(poured.cell)}）`, at: lava });
      if (after && after.name !== 'lava') return { code: 'no_lava', text: `${cellText(lava)} は ${after.name} になった（溶岩の源ではなくなった）`, at: lava };
    }
    if (!setHard) return last;
    if (pool && waterCell) {
      if (!await scoopBack(waterCell)) return { code: 'stuck', text: '湖面を固めたが水をバケツに戻せなかった', at: waterCell };
      waterLeft = null;
      // Drain once for this surface, then mine the named obsidian consecutively. Unsafe drops still use the cover path below.
      await waitFor('水が引くのを', ctx, () => timeIsUp(ctx) || pool.every(cell => !waterNear(cell)), DRY_WAIT_MS);
      return null;
    }
    // The lava is obsidian. Where the drop would not burn (no lava over it, beside it or under it), the water is taken back at once, as a person does
    // (a flooded pit slows the dig about fivefold and pushes the body out of reach) and the block is dug dry. Where lava could run into the hole or lies
    // under it, the water stays over the hole while it is dug: the hole fills, which sets the lava round it, and only then the water is taken.
    const knownIds = new Set((Object.values(bot.entities ?? {}) as any[]).map(entity => Number(entity?.id)));
    const water = waterCell ?? waterLeft;
    if (water) await wait(ctx, SETTLE_BEFORE_DIG_MS);
    const covered = !!water && needsWater(lava);
    if (!covered && water) {
      if (await scoopBack(water)) waterLeft = null;
      await waitFor('水が引くのを', ctx, () => !waterNear(lava), DRY_WAIT_MS);
    }
    if (!obsidianRoom()) { if (waterLeft && await scoopBack(waterLeft)) waterLeft = null; return { code: 'inventory_full', text: fullWords(), at: lava }; }
    const beforeDig = inventoryCount(bot, 'obsidian');
    const failure = await mineAt(lava, covered ? water : null);
    if (failure) {
      if (waterLeft && await scoopBack(waterLeft)) waterLeft = null;
      return failure;
    }
    if (covered) {
      const held = await waitFor('穴に水が満ちるのを', ctx, () => !lavaFeeds(lava), HOLE_WAIT_MS);
      if (held) {
        if (await scoopBack(water!)) waterLeft = null;
        await waitFor('水が引くのを', ctx, () => !waterNear(lava), DRY_WAIT_MS);
      }
    }
    await collect(lava, knownIds, beforeDig);
    const leftLying = lyingObsidian(lava, knownIds);
    if (leftLying && gained() < want) counts.notes.push(`作った黒曜石 ${leftLying.count} 個が ${cellText(leftLying.at)} に落ちたまま（拾えていない）`);
    if (water && waterLeft && await scoopBack(water)) waterLeft = null;
    return null;
  };

  const order = [...mineOnly, ...live].sort((a, b) => {
    const here = bot.entity.position;
    return Math.hypot(a.x + 0.5 - here.x, a.z + 0.5 - here.z) - Math.hypot(b.x + 0.5 - here.x, b.z + 0.5 - here.z);
  });
  // The lava sources round the named ones as they were at the start (at most GROWN_CAP, the nearest first): one pour sets the ones beside the first too, and what the hand's own water set is
  // dug on, within the same pool, as a person digs every block the flow made (not given to the planner as more cells, not looked for beyond the lava that stood beside the named ones).
  const namedKeys = new Set(order.map(keyOf));
  const lavaAtStart: Cell[] = [];
  if (live.length) {
    const seen = new Set<string>();
    for (const named of order) for (let dx = -GROWN_RADIUS; dx <= GROWN_RADIUS; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -GROWN_RADIUS; dz <= GROWN_RADIUS; dz++) {
      const cell = { x: named.x + dx, y: named.y + dy, z: named.z + dz };
      const key = keyOf(cell);
      if (namedKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      if (isLavaSource(read(cell.x, cell.y, cell.z))) lavaAtStart.push(cell);
    }
    lavaAtStart.sort((a, b) => Math.min(...order.map(named => dist(a, named))) - Math.min(...order.map(named => dist(b, named))));
    lavaAtStart.length = Math.min(lavaAtStart.length, GROWN_CAP);
  }
  const grownDone = new Set<string>();
  /** The cells dug by this hand so far (the pack shows them a moment later than the dig: the count of obsidian made is not read from the pack alone). */
  let mined = 0;
  /** The cells of the start's lava that are obsidian now and touch the pool (or one already taken in): added to what is dug. */
  const addGrown = (pool: Cell[], pending: Map<string, Cell>): void => {
    if (!lavaAtStart.length || Math.max(gained(), mined) >= want) return;
    const touching = new Set(pool.map(keyOf));
    for (const key of grownDone) touching.add(key);
    for (let grew = true; grew;) {
      grew = false;
      for (const cell of lavaAtStart) {
        const key = keyOf(cell);
        if (grownDone.has(key) || read(cell.x, cell.y, cell.z)?.name !== 'obsidian') continue;
        if (!FACES.some(face => touching.has(keyOf(shift(cell, face))))) continue;
        grownDone.add(key); touching.add(key); pending.set(key, cell); grew = true;
      }
    }
  };
  for (const pool of poolsOf(order)) {
    const pending = new Map(pool.map(cell => [keyOf(cell), cell]));
    const triedPours = new Set<string>();
    while (pending.size && gained() < want) {
      const here = feetCell(bot)!;
      // Run 8: 0 set and nothing burns its drop, 1 set and its drop kept by blocks or water (held, or standing in the world), 2 set and nothing keeps it (dug last, and then
      // not dug: said), 3 still lava.
      const stage = (cell: Cell) => {
        if (read(cell.x, cell.y, cell.z)?.name !== 'obsidian') return 3;
        if (!dropBurnsIn(bot as never, new Vec3(cell.x, cell.y, cell.z))) return 0;
        return !needsWater(cell) || waterUsable() || waterLeft ? 1 : 2;
      };
      // Take the safe, solidified edge first. Re-evaluate after each dig/pour: both footing and lava change.
      const remaining = [...pending.values()].filter(cell => stage(cell) < 3 || !triedPours.has(keyOf(cell)))
        .sort((a, b) => stage(a) - stage(b) || dist(a, here) - dist(b, here));
      const lava = remaining[0];
      if (!lava) break;
      if (timeIsUp(ctx)) { if (waterLeft) await scoopBack(waterLeft); return stop('limit_time', `${seconds} 秒の上限に達した`, lava); }
      if (!obsidianRoom()) { if (waterLeft) await scoopBack(waterLeft); return stop('inventory_full', fullWords(), lava); }
      ctx.progress?.(`${cellText(lava)} (${gained()}/${want})`);
      const spread = pool.length > 1 && isLavaSource(read(lava.x, lava.y, lava.z));
      const failure = await oneSource(lava, spread ? pool : undefined);
      counts.obsidian = gained();
      // Counted as mined (run 8: a cell whose drop would burn is no longer dug: the dig keeps the drop or refuses).
      if (!spread && !failure) mined++;
      if (!spread) pending.delete(keyOf(lava));
      else if (failure) triedPours.add(keyOf(lava)); // Another pour may still set this cell; it can then be mined.
      if (!failure || failure.code !== 'limit_time') addGrown(pool, pending);
      if (failure?.code === 'limit_time') { if (waterLeft) await scoopBack(waterLeft); return stop('limit_time', `${seconds} 秒の上限に達した`, lava); }
      if (failure?.code === 'inventory_full') { if (waterLeft) await scoopBack(waterLeft); return stop('inventory_full', failure.text, lava); }
      if (failure && failure.code !== 'crushed') failures.push(failure);
      if (spread && waterLeft) {
        // Do not begin another batch with an unrecovered source somewhere else.
        if (await scoopBack(waterLeft)) waterLeft = null;
        else return stop('stuck', '湖面に注いだ水を回収できなかった', waterLeft);
      }
    }
  }
  counts.obsidian = gained();
  // Run 46 (hold 7): a source of water left over the pool sank the next stand (two deep, the swim reflex stopping every dig): whatever ended the hand, the water is taken back once more.
  if (waterLeft && await scoopBack(waterLeft)) waterLeft = null;

  const waterBack = inventoryCount(bot, 'water_bucket') >= bucketsAtStart;
  if (grownDone.size) counts.notes.push(`水が固めた隣の黒曜石 ${grownDone.size} 個も続けて掘った`);
  counts.obsidian = gained();
  if (!waterBack && waterLeft) counts.notes.push(`水が ${cellText(waterLeft)} に残った`);
  const waitedWords = [...waited.entries()].filter(([, ms]) => ms >= 1500).map(([label, ms]) => `${label}待った ${(ms / 1000).toFixed(1)} 秒`).join('・');
  const extras = [counts.placed ? `足場 ${counts.placed} 個` : '', ...skipped.map(text => `飛ばした ${text}`), ...counts.notes, waitedWords].filter(Boolean).join('・');
  if (counts.obsidian >= want) {
    if (!waterBack) return stop('stuck', `黒曜石は取れたが水をバケツに戻せなかった${extras ? `（${extras}）` : ''}`, waterLeft ?? order[0]);
    return { ok: true, text: `obsidian 済 黒曜石 ${counts.obsidian} 個・水の注ぎ ${counts.pours} 回・立ち直し ${counts.restands} 回・水回収済${extras ? `・${extras}` : ''}`, at: order[order.length - 1] };
  }
  if (timeIsUp(ctx) && !failures.length) return stop('limit_time', `${seconds} 秒の上限に達した${extras ? `（${extras}）` : ''}`, order[0]);
  // 1113 (M1): made and not taken is told before "the sources are used up": the planner read "no lava" as nothing left and went to look for more lava, not for the obsidian lying there.
  const lyingLeft = lyingObsidian(order[0] ?? sources[0]!, new Set<number>());
  const base: Why = failures[0] ?? { code: 'no_lava', text: `挙げた溶岩の源 ${order.length} 個を使い切った`, at: order[0] };
  const why: Why = base.code === 'no_lava' && lyingLeft
    ? { code: 'no_lava', text: `源は使い切っていない、黒曜石 ${lyingLeft.count} 個が ${cellText(lyingLeft.at)} に未回収（pickup target で拾う）。${base.text}`, at: lyingLeft.at }
    : base;
  // design-water-refill (run 8): what was set and not dug, and whether the water is in the bucket, so the planner tells "made but not dug" from "no water to make it".
  const setLeft = [...order, ...lavaAtStart].filter(cell => read(cell.x, cell.y, cell.z)?.name === 'obsidian').length;
  const setWords = setLeft ? `。固まって掘れていない黒曜石 ${setLeft} マス・水入りバケツ ${inventoryCount(bot, 'water_bucket') > 0 ? 'あり' : 'なし'}` : '';
  return stop(why.code, `${why.text}${failures.length > 1 ? `（ほか ${failures.length - 1} 個も）` : ''}${extras ? `。${extras}` : ''}${waterBack ? '' : '。水は戻せていない'}${setWords}（${want} 個のうち ${counts.obsidian} 個）`, why.at);
}
