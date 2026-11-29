import { feetCell, type Cell } from '../localMap.js';
import { Vec3 } from 'vec3';
import { holdsWater } from '../waterBlocks.js';
import { digCell } from '../tunnelWalk.js';
import { nativeActionHost } from '../../execution/ActionExecution.js';
import { waterLevel } from './stanch.js';

/**
 * Out of a water hole by the body's own hands (11/29 shoot, 16:24:38 to 16:27:30: a hole dug beside a cave of water filled to the brim, the body stood on its floor with its head under
 * water and bobbed up and down for about 150 s; the planner tried vertical, go, dig and jump, each stopped at once). Nothing owned the way out: the breathing reflex only brings air.
 *
 * `WaterHoleWatch` says when a body is stuck in such a hole: its feet touch the ground, its head is under water, and for 8 s (4 s when the air is going) it has hardly gone anywhere. A body
 * that swims on (a dash across a lake: metres a second), one that is digging in the water (a vein of ore beside a pond), one the planner put in the water on purpose (a fight, a bucket) is not.
 * `exitWaterHole` is the way out: up to the surface, then the nearest wall at the height of the surface is dug into a foothold (two cells, the one the body stands in and the one over it),
 * and when the wall has no floor there one block of the pack is laid for it, whatever `canPlace` was (the planner's list is for the planner's own work; this is the body's escape).
 * It starts only for a body that is doing something and cannot get on (a go, walk, vertical, mine or dig hand running for half the window), or that is pushed on by flowing water with no hand
 * running; a body that merely stands in a pool while the planner thinks does not start it. The records it keeps (the window, the running mark) are kept per body (`nativeActionHost`), not per
 * motor port (a port is made again for every action).
 * `maybeExitWaterHole` is the one call a ticker makes. Nothing here is switched on or off: it only acts for a body that is stuck.
 */
export const HOLE_WINDOW_MS = 8000;
/** The air is going (a bubble count of this or less of 20): the window is shorter, since the way out takes the breath that is left. */
export const HOLE_LOW_AIR = 14;
export const HOLE_WINDOW_LOW_AIR_MS = 4000;
/** The most the body may have gone from where the window began, in metres, and still be "hardly gone anywhere". */
export const HOLE_DRIFT = 1.5;
/** At least this share of the window the feet or the head are in water. */
export const HOLE_WET_SHARE = 0.6;
/** The body touched the ground with its head under water within this long before now. */
const HOLE_TOUCH_MS = 2000;
/** After an attempt that got the body out the next one waits this long; after one that did not, 30 s, then 60 s, then 120 s (until the body is out). */
const HOLE_COOLDOWN_MS = 6000;
export const HOLE_FAIL_COOLDOWNS_MS = [30_000, 60_000, 120_000] as const;
/** The share of the window a moving or digging hand must have been running for the body to count as "working at getting on". */
export const HOLE_HAND_SHARE = 0.5;
/** The hands that walk or dig: a body stuck in water under one of these is not standing still on purpose. */
export const MOVING_HANDS = new Set(['go', 'walk', 'vertical', 'vertical-place', 'mine', 'dig', 'jump', 'place', 'pickup', 'collect']);
/** The whole exit takes at most this long (ms), and is let go when the air is at or under HOLE_YIELD_OXYGEN or the health under HOLE_YIELD_HEALTH or falls from where it began. */
export const HOLE_EXIT_BUDGET_MS = 10_000;
export const HOLE_YIELD_OXYGEN = 6;
export const HOLE_YIELD_HEALTH = 8;
/** What the body lays for its escape when the wall has no floor at the water's height, in the order of liking. */
export const ESCAPE_BLOCKS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'stone', 'deepslate', 'netherrack', 'andesite', 'diorite', 'granite', 'tuff', 'sandstone', 'oak_planks'] as const;
/** The hands that put a body in water on purpose or are the body's own business there. */
export const INTENT_HANDS = new Set(['fight', 'hunt', 'fill', 'use', 'shoot', 'eat', 'sleep', 'bed_burst', 'bed_reserve', 'craft', 'furnace', 'chest', 'attack']);

export interface HoleSample { t: number; x: number; y: number; z: number; onGround: boolean; headWet: boolean; feetWet: boolean; digging: boolean; /** The hand running now ('' when none). */ hand: string; /** The water at the feet or head is a flow (level 1 or more), not a source. */ flowing: boolean }
export interface HoleDecision { start: boolean; why: string }

/** One sample of the body (null while its place or the world is not known). */
export function holeSample(bot: any, now: number): HoleSample | null {
  const p = bot?.entity?.position;
  if (!p || ![p.x, p.y, p.z].every(Number.isFinite)) return null;
  const at = (dy: number) => bot.blockAt?.({ x: Math.floor(p.x), y: Math.floor(p.y + dy), z: Math.floor(p.z) }, false) ?? bot.blockAt?.(p.offset?.(0, dy, 0));
  let headWet = false, feetWet = false, flowing = false;
  try {
    headWet = holdsWater(at(1.62)); feetWet = holdsWater(at(0.1));
    if (headWet || feetWet) flowing = [0.1, 1.62].some(dy => { const level = waterLevel(bot, { x: Math.floor(p.x), y: Math.floor(p.y + dy), z: Math.floor(p.z) }); return level !== null && level > 0; });
  } catch { /* an unreadable world is no water */ }
  return { t: now, x: p.x, y: p.y, z: p.z, onGround: bot.entity.onGround === true, headWet, feetWet, digging: !!bot.targetDigBlock, hand: String((nativeActionHost(bot) as { actHandNow?: string }).actHandNow ?? ''), flowing };
}

export class WaterHoleWatch {
  private samples: HoleSample[] = [];
  private lastAttempt = -Infinity;
  private cooldown = HOLE_COOLDOWN_MS;
  private fails = 0;
  /** Feeds one sample; says whether the body is stuck in a hole now. `held` is true while another owner is in the water on purpose (a hand of INTENT_HANDS) or a reflex holds the body. */
  observe(sample: HoleSample, oxygen = 20, held = false): HoleDecision {
    const s = this.samples;
    s.push(sample);
    while (s.length && sample.t - s[0].t > HOLE_WINDOW_MS + 4000) s.shift();
    if (!sample.headWet && !sample.feetWet) this.fails = 0, this.cooldown = HOLE_COOLDOWN_MS;   // out of the water: the next hole starts afresh
    if (held) return { start: false, why: 'held' };
    if (sample.t - this.lastAttempt < this.cooldown) return { start: false, why: 'cooldown' };
    const window = oxygen < HOLE_LOW_AIR ? HOLE_WINDOW_LOW_AIR_MS : HOLE_WINDOW_MS;
    const inWindow = s.filter(entry => sample.t - entry.t <= window);
    // The window must be covered by samples (a body watched for 3 s is not 8 s stuck): the oldest sample is within a tick or two of the window's start.
    if (!inWindow.length || sample.t - inWindow[0].t < window * 0.9) return { start: false, why: 'short' };
    if (inWindow.some(entry => entry.digging)) return { start: false, why: 'digging' };
    const first = inWindow[0];
    const drift = Math.max(...inWindow.map(entry => Math.hypot(entry.x - first.x, entry.z - first.z)));
    if (drift > HOLE_DRIFT) return { start: false, why: 'moving' };
    const wet = inWindow.filter(entry => entry.headWet || entry.feetWet).length / inWindow.length;
    if (wet < HOLE_WET_SHARE) return { start: false, why: 'dry' };
    const touched = s.some(entry => sample.t - entry.t <= HOLE_TOUCH_MS && entry.onGround && entry.headWet);
    if (!touched) return { start: false, why: 'no_floor_touch' };
    // Doing something and not getting on, or pushed on by a flow with no hand running; standing in a pool while the planner thinks is neither.
    const working = inWindow.filter(entry => MOVING_HANDS.has(entry.hand)).length / inWindow.length >= HOLE_HAND_SHARE;
    const pushed = !working && inWindow.filter(entry => entry.flowing).length / inWindow.length >= HOLE_WET_SHARE;
    if (!working && !pushed) return { start: false, why: 'idle' };
    return { start: true, why: `足が地面について頭が水中のまま ${Math.round((sample.t - first.t) / 1000)} 秒、${drift.toFixed(1)} m しか動いていない（${working ? `${sample.hand || '手'}が動いているのに` : '流れる水に押されて'}）` };
  }
  attempted(now: number) { this.lastAttempt = now; this.samples = []; }
  /**
   * The attempt's end: a failed one lengthens the wait before the next (30 s, 60 s, 120 s); one that got the body out puts it back; one that another owner cut off ('cut': a flee, a fight,
   * a stronger reflex took the body) is not the exit's failure and leaves the wait as it was.
   */
  finished(result: boolean | 'cut', now: number) {
    this.lastAttempt = now; this.samples = [];
    if (result === 'cut') return;
    if (result) { this.fails = 0; this.cooldown = HOLE_COOLDOWN_MS; return; }
    this.fails++;
    this.cooldown = HOLE_FAIL_COOLDOWNS_MS[Math.min(this.fails, HOLE_FAIL_COOLDOWNS_MS.length) - 1];
  }
}

/** Kept per body (the native one), not per motor port: a port is made again for every action, so a record kept on it would start empty every time. */
const watches = new WeakMap<object, WaterHoleWatch>();
const running = new WeakSet<object>();

// ---- the way out ----
const key = (c: Cell) => `${c.x},${c.y},${c.z}`;
const SIDES: Array<[number, number]> = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const FALLING = /^(?:gravel|sand|red_sand|suspicious_sand|suspicious_gravel|.*_concrete_powder)$/u;
/** The only blocks the exit digs: rock and earth that nobody built (never planks, glass, bricks, a wall of stone bricks, a furnace or a bed: the water of a person's well, pool or channel is not for the body to break). */
const NATURAL = /^(?:stone|dirt|coarse_dirt|grass_block|podzol|mycelium|rooted_dirt|gravel|sand|red_sand|sandstone|red_sandstone|clay|netherrack|deepslate|tuff|andesite|diorite|granite|calcite|basalt|blackstone|dripstone_block|moss_block|mud)$/u;
const solidAt = (block: any) => !!block && block.boundingBox === 'block' && !holdsWater(block) && !/lava/u.test(String(block.name));

export interface ExitCandidate { stand: Cell; head: Cell; floor: Cell; digs: Cell[]; lay: boolean; toward: [number, number] }

/**
 * The foothold to dig: for each side of the surface cell the body swims up to, the cell over the water's top level (`stand`, and the one over it for the head) must be air or
 * rock that may be dug (no lava or water beside it that would run in, no falling block over it), and the cell at the water's level under it (`floor`) must be rock, or air
 * that a block can be laid in (`lay`). Fewest cells to dig first, a floor that is there before one that must be laid.
 */
export function exitCandidates(bot: any, column: Cell, waterTop: number, canLay: boolean): ExitCandidate[] {
  const read = (c: Cell) => bot.blockAt?.({ x: c.x, y: c.y, z: c.z });
  const out: ExitCandidate[] = [];
  for (const [dx, dz] of SIDES) {
    const stand: Cell = { x: column.x + dx, y: waterTop + 1, z: column.z + dz };
    const head: Cell = { ...stand, y: stand.y + 1 };
    const floor: Cell = { ...stand, y: waterTop };
    const digs: Cell[] = [];
    let bad = false;
    for (const cell of [stand, head]) {
      const block = read(cell);
      if (!block) { bad = true; break; }
      if (holdsWater(block) || /lava/u.test(String(block.name))) { bad = true; break; }
      if (block.boundingBox === 'block') {
        if (!NATURAL.test(String(block.name)) || block.diggable === false) { bad = true; break; }
        digs.push(cell);
      }
      // Water or lava touching the cell from the side or from over it would run into the foothold.
      for (const [ox, oy, oz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]] as const) {
        const next = { x: cell.x + ox, y: cell.y + oy, z: cell.z + oz };
        if (next.x === column.x && next.z === column.z) continue;   // the column the body is in
        const around = read(next);
        if (!around) continue;
        if (/lava/u.test(String(around.name)) || (holdsWater(around) && next.y >= waterTop + 1)) { bad = true; break; }
      }
      if (bad) break;
    }
    if (bad) continue;
    if (FALLING.test(String(read({ x: head.x, y: head.y + 1, z: head.z })?.name))) continue;
    const floorBlock = read(floor);
    if (!floorBlock) continue;
    let lay = false;
    if (!solidAt(floorBlock)) {
      if (/lava/u.test(String(floorBlock.name)) || !canLay) continue;
      lay = true;
    }
    out.push({ stand, head, floor, digs, lay, toward: [dx, dz] });
  }
  return out.sort((a, b) => (a.lay ? 1 : 0) - (b.lay ? 1 : 0) || a.digs.length - b.digs.length);
}

/** The water's top level over the body: from its feet or head cell up while the cells hold water; null when neither holds water. */
export function waterTopOver(bot: any, feet: Cell): number | null {
  const read = (y: number) => bot.blockAt?.({ x: feet.x, y, z: feet.z });
  let y = holdsWater(read(feet.y)) ? feet.y : holdsWater(read(feet.y + 1)) ? feet.y + 1 : null;
  if (y === null) return null;
  while (y - feet.y < 40 && holdsWater(read(y + 1))) y++;
  return y;
}

export interface HoleExitResult { ok: boolean; text: string; digs?: number; laid?: boolean }
export interface HoleExitOptions {
  /** True while a reflex or another owner has taken the body: the exit lets go. */
  yields?: () => boolean;
  signal?: AbortSignal;
  /** The most the whole exit may take (ms). */
  budgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const pickEscapeBlock = (bot: any): string | null => {
  const held = new Set<string>((bot.inventory?.items?.() ?? []).map((item: any) => String(item.name)));
  return ESCAPE_BLOCKS.find(name => held.has(name)) ?? null;
};

/** One block laid in the column's cell at the water's top level while the body floats over it. */
async function platformInColumn(bot: any, column: Cell, top: number, name: string,
  io: { stopped: () => boolean; sleep: (ms: number) => Promise<void>; release: () => void }): Promise<{ ok: boolean; why: string }> {
  const cell: Cell = { x: column.x, y: top, z: column.z };
  const refs: Array<[number, number, number]> = [[0, -1, 0], [0, 0, -1], [1, 0, 0], [0, 0, 1], [-1, 0, 0]];
  const found = refs.map(([ox, oy, oz]) => ({ at: { x: cell.x + ox, y: cell.y + oy, z: cell.z + oz }, face: new Vec3(-ox, -oy, -oz) })).find(entry => solidAt(bot.blockAt?.(entry.at)));
  if (!found) return { ok: false, why: '水面の高さの足元にも横にも当てる面が無い' };
  const item = (bot.inventory?.items?.() ?? []).find((entry: any) => entry.name === name);
  if (!item) return { ok: false, why: `${name} を持っていない` };
  try {
    await bot.equip?.(item, 'hand');
    bot.setControlState?.('jump', true);
    // The feet must be over the cell's top (the server refuses a block where the body is) and not rising fast.
    for (let tick = 0; tick < 100 && !io.stopped(); tick++) {
      await io.sleep(40);
      const p = bot.entity?.position, vy = bot.entity?.velocity?.y ?? 0;
      if (!p || p.y < top + 1.0 || vy > 0.12) continue;
      await bot.placeBlock(bot.blockAt(found.at), found.face);
      await io.sleep(200);
      if (solidAt(bot.blockAt?.(cell))) { io.release(); await io.sleep(400); return { ok: true, why: '' }; }
    }
  } catch (error) {
    return { ok: false, why: String((error as Error)?.message ?? error).slice(0, 60) };
  } finally { io.release(); }
  return { ok: false, why: '浮いている間に足場を置けなかった' };
}

/**
 * The way out of a water hole. The hand is given back at the end: what the body held before (a sword, a pickaxe) is taken in hand again when the exit ends by itself (out, no way, out of
 * time, the air or health low), after the block it laid or the pickaxe it dug with. When another owner cut it off (the signal is aborted) the hand is theirs and is left as it is; the
 * keys the exit held down are let go in the exit itself, and the action layer lets them all go when the exit is cut.
 */
export async function exitWaterHole(bot: any, options: HoleExitOptions = {}): Promise<HoleExitResult> {
  const heldBefore = String(bot.heldItem?.name ?? '') || null;
  try { return await exitWaterHoleWork(bot, options); }
  finally {
    if (heldBefore && !options.signal?.aborted) {
      try {
        if (String(bot.heldItem?.name ?? '') !== heldBefore) {
          const again = (bot.inventory?.items?.() ?? []).find((item: any) => item.name === heldBefore);
          if (again) await bot.equip?.(again, 'hand');
        }
      } catch { /* the hand is not given back when the body is no longer this exit's: the new owner has it */ }
    }
  }
}

async function exitWaterHoleWork(bot: any, options: HoleExitOptions): Promise<HoleExitResult> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const deadline = now() + Math.min(options.budgetMs ?? HOLE_EXIT_BUDGET_MS, HOLE_EXIT_BUDGET_MS);
  const healthAtStart = Number(bot.health ?? 20);
  /** The air going, the health low or lower than it was: the breathing and retreat reflexes have the body, not this exit. */
  const vitalsLow = () => Number(bot.oxygenLevel ?? 20) <= HOLE_YIELD_OXYGEN || Number(bot.health ?? 20) < HOLE_YIELD_HEALTH || Number(bot.health ?? 20) < healthAtStart;
  const stopped = () => options.signal?.aborted === true || options.yields?.() === true || vitalsLow() || now() >= deadline;
  const stoppedWhy = () => (vitalsLow() ? '（空気か体力が危ないので呼吸・退避に任せた）' : now() >= deadline ? '（10 秒の予算を使い切った）' : '');
  const release = () => { try { for (const name of ['jump', 'forward', 'back', 'left', 'right', 'sprint', 'sneak']) bot.setControlState?.(name, false); } catch { /* the port is gone */ } };
  const feet = feetCell(bot);
  if (!feet) return { ok: false, text: '水の穴から出る: 体の位置が分からない' };
  const top = waterTopOver(bot, feet);
  if (top === null) return { ok: true, text: '水の穴から出る: 今は水の中ではない' };
  const lay = pickEscapeBlock(bot);
  const column = { x: feet.x, y: feet.y, z: feet.z };
  // A rock roof over the water: there is no surface to rise to, so no block is laid in the column and no time is spent rising; the wall is dug at once.
  const roofed = [1, 2].some(dy => { const over = bot.blockAt?.({ x: column.x, y: top + dy, z: column.z }); return !!over && over.boundingBox === 'block' && !holdsWater(over); });
  const dryAfter = () => {
    const after = feetCell(bot);
    return !!after && !holdsWater(bot.blockAt?.({ x: after.x, y: after.y, z: after.z })) && !holdsWater(bot.blockAt?.({ x: after.x, y: after.y + 1, z: after.z }));
  };
  // The quick way (about 3 s): one block laid in the column's own cell at the water's top level, against the floor or a wall at that level, while the body floats over it; the body
  // lands on it with its head in the air. The way by digging (below) takes about 10 s a cell in water, so it is the way when no block is held or this one failed.
  let quickWhy = '';
  if (lay && !roofed) {
    const quick = await platformInColumn(bot, column, top, lay, { stopped, sleep, release });
    if (quick.ok && dryAfter()) return { ok: true, text: `水の穴から出た（水面 y=${top} の高さに ${lay} を 1 個置いて、その上に立った）`, digs: 0, laid: true };
    quickWhy = quick.why;
    if (stopped()) return { ok: false, text: `水の穴から出る: ${quickWhy || '中断した'}${stoppedWhy()}`, digs: 0, laid: quick.ok };
  }
  const candidates = exitCandidates(bot, column, top, lay !== null);
  if (!candidates.length) return { ok: false, text: `水の穴から出る: 水面 y=${top} の高さに足場を置けず${quickWhy ? `（${quickWhy}）` : ''}、掘って足場にできる壁も無い（四方とも水・溶岩・掘れない物・床なし）` };
  const choice = candidates[0];
  let digs = 0, laid = false;
  try {
    // Up to the surface: the head over the water (jump held; the water carries the body up). Under a roof there is none to rise to.
    bot.setControlState?.('jump', true);
    for (let i = 0; i < 60 && !stopped() && !roofed; i++) {
      await sleep(50);
      const p = bot.entity?.position;
      if (p && p.y >= top + 0.9) break;
    }
    if (stopped()) return { ok: false, text: `水の穴から出る: 水面へ上がる途中で中断した${stoppedWhy()}` };
    // The foothold: the cell the body will stand in, then the one over it.
    for (const cell of choice.digs) {
      if (stopped()) return { ok: false, text: `水の穴から出る: 壁を掘る途中で中断した${stoppedWhy()}`, digs };
      bot.setControlState?.('jump', true);
      const ok = await digCell(bot, cell);
      digs++;
      if (!ok) return { ok: false, text: `水の穴から出る: ${cell.x},${cell.y},${cell.z} を持っている道具では掘れない`, digs };
    }
    if (choice.lay && lay) {
      const refCell = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].map(([ox, oy, oz]) => ({ x: choice.floor.x + ox, y: choice.floor.y + oy, z: choice.floor.z + oz }))
        .filter(cell => !(cell.x === column.x && cell.z === column.z))
        .find(cell => solidAt(bot.blockAt?.(cell)));
      if (!refCell) return { ok: false, text: '水の穴から出る: 足場の床に当てる面が無い', digs };
      const reference = bot.blockAt(refCell);
      const item = (bot.inventory?.items?.() ?? []).find((entry: any) => entry.name === lay);
      if (item) await bot.equip?.(item, 'hand');
      const face = { x: choice.floor.x - refCell.x, y: choice.floor.y - refCell.y, z: choice.floor.z - refCell.z };
      await bot.placeBlock(reference, face as never);
      laid = true;
    }
    // Onto it: toward the stand cell's middle, jumping out of the water.
    const centre = { x: choice.stand.x + 0.5, z: choice.stand.z + 0.5 };
    for (let i = 0; i < 80 && !stopped(); i++) {
      const p = bot.entity?.position;
      if (!p) break;
      const here = feetCell(bot);
      if (here && key(here) === key(choice.stand)) break;
      await bot.look?.(Math.atan2(-(centre.x - p.x), -(centre.z - p.z)), 0, true);
      bot.setControlState?.('forward', true);
      bot.setControlState?.('jump', true);
      await sleep(50);
    }
  } finally { release(); }
  const dry = dryAfter();
  return dry
    ? { ok: true, text: `水の穴から出た（水面 y=${top} の横の壁を ${digs} マス掘って足場にした${laid ? `・${lay} を 1 個置いた` : ''}）`, digs, laid }
    : { ok: false, text: `水の穴から出る: 足場を作ったが水から出られなかった（掘 ${digs}${laid ? '・置 1' : ''}）${stoppedWhy()}`, digs, laid };
}

/** The priority the exit takes the body at: over the planner's act (0), under the meal (200), the flee (250), the retreat (350) and the clutch (380) of the floor reflexes. */
export const WATER_HOLE_EXIT_PRIORITY = 120;

/**
 * For the floor reflexes' tick: samples the body and says whether it is stuck in a water hole now (and notes the attempt, so the next waits). `held` is true while another owner has the body (a fight
 * of the head, a dragon-dodging fort, a reflex that holds, a safety reflex); the breathing and lava reflexes, a boat and the hands of INTENT_HANDS are seen here as well. Call it last, after every
 * other gate: a start is noted as an attempt whether or not the caller then goes on.
 */
export function waterHoleExitWanted(bot: any, now = Date.now(), held = false): HoleDecision {
  const native = nativeActionHost(bot) as any;
  const sample = holeSample(native, now);
  if (!sample) return { start: false, why: 'no_body' };
  let watch = watches.get(native);
  if (!watch) { watch = new WaterHoleWatch(); watches.set(native, watch); }
  const hand = sample.hand;
  const owned = held || INTENT_HANDS.has(hand) || running.has(native) || native.breathingReflex?.engaged === true || native.lavaReflex?.engaged === true || !!native.vehicle;
  const decision = watch.observe(sample, Number(native.oxygenLevel ?? 20), owned);
  if (decision.start) watch.attempted(now);
  return decision;
}

const finish = (bot: any, result: boolean | 'cut', now = Date.now()) => { watches.get(nativeActionHost(bot) as object)?.finished(result, now); };

/** The exit as a reflex's work: `port` is the motor port of the action that holds the body (createMotorPort(bot)). */
export async function runWaterHoleExit(bot: any, port: any = bot, signal?: AbortSignal): Promise<{ success: boolean; result: string }> {
  const native = nativeActionHost(bot) as object;
  running.add(native);
  try {
    const out = await exitWaterHole(port, { signal });
    finish(bot, out.ok || signal?.aborted !== true ? out.ok : 'cut');
    return { success: out.ok, result: out.text };
  } catch (error) {
    // A body taken by a stronger owner refuses the port ('Motor owner expired'): that is a cut, not a failed exit.
    finish(bot, signal?.aborted === true || /Motor owner expired|Action interrupted/u.test(String((error as Error)?.message)) ? 'cut' : false);
    return { success: false, result: `水の穴から出る: ${String((error as Error)?.message ?? error).slice(0, 80)}` };
  } finally { running.delete(native); }
}

/** One call for a ticker that owns the body itself (tests, a probe): samples, and when it is stuck runs the exit. Null when nothing was done. */
export async function maybeExitWaterHole(bot: any, input: { held?: boolean; yields?: () => boolean; signal?: AbortSignal; now?: number } = {}): Promise<HoleExitResult | null> {
  const native = nativeActionHost(bot) as object;
  if (running.has(native) || input.held === true) return null;
  if (!waterHoleExitWanted(bot, input.now ?? Date.now(), false).start) return null;
  running.add(native);
  try { const out = await exitWaterHole(bot, { yields: input.yields, signal: input.signal }); finish(bot, out.ok || input.signal?.aborted !== true ? out.ok : 'cut'); return out; }
  catch (error) { finish(bot, input.signal?.aborted === true ? 'cut' : false); return { ok: false, text: `水の穴から出る: ${String((error as Error)?.message ?? error).slice(0, 80)}` }; }
  finally { running.delete(native); }
}
