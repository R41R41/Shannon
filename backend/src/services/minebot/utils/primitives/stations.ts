import type { Cell } from '../localMap.js';
import { blockAt, eyeDistance, freeSlots, inventoryCount, DIG_REACH, type StepContext } from './common.js';
import { dig } from './dig.js';
import { furnaceBusy } from './furnace.js';
import { go } from './go.js';
import { pickup } from './pickup.js';
import { currentDimension, forgetStation, peopleUsing, stationsOf, type Station } from './stationLedger.js';
import { nativeActionHost } from '../../execution/ActionExecution.js';
import { woodNear } from '../treeSearch.js';
import { make } from './make.js';
import { tableInReach } from './craft.js';
import { makeRoomFor } from './packRoom.js';
import { pickaxeCount, spareKit, spareDueOf, woodCount, SPARE_STONE_PICKAXES, STONE_PICKAXE_USES } from '../stockFacts.js';

/**
 * carryAway (run 5, 2026-11-11: four crafting tables and four furnaces left standing, 16 planks and 32 cobblestone with them): before a hand that
 * takes the body far from a station it set down, the body digs the station up and takes it into the pack, as a player picks up the table he put
 * down. The planner is not asked and nothing waits: it is a dig and a pickup (about 1 s), capped, and the hand runs as it was sent whatever
 * comes of it.
 *
 * Leaves it: the hand's target is within LEAVE_M of it (a walk back over that is shorter than the dig, and she uses it again), a furnace that has
 * a batch in it or waiting to be taken (`activeFurnaces`: the planner's job list owns it), a station a hand of this act names, a hostile within
 * 8 m, health under 8, the body in liquid or in the air, the station out of the body's 8 m, no pickaxe for a furnace, no room in the pack.
 * 11/30 (the 11/29 shoot made 14 tables, took back none, went into the Nether with 0-4 logs and was by hand for 8 minutes): a crafting table is taken too, when
 * the body has no wood to make another (it is in the Nether or the End, or about to enter a gate, or holds under TABLE_WOOD_ENOUGH logs' worth of wood, or fewer than
 * TABLE_LOGS_NEAR logs stand near): the hand goes beyond LEAVE_M (10 m) of it and no later hand of the act uses it. It is the first hand that leaves the table that takes it,
 * while the body is still beside it: kept to 24 m, a 15 m walk left it as "near" and the next hand found it out of reach and forgot it. A gate, and a table the body put
 * down only to make a spare pickaxe, wait for no distance.
 * A table that is left because it can be made again (wood on hand and trees near on the surface) is forgotten, as the 11/11 rule (28e6eede: dig 3.75 s against a new table in 2 s)
 * had it. A table someone is using (a player within 6 m, or seen there in the last 60 s) is judged once more before the next hand that goes far; then it is forgotten. One with an
 * enemy, low health, liquid or air around the body is kept, and so is a wanted one out of the body's 8 m (a hand back beside it takes it). A pack with no room throws one slot's
 * worth of the lowest-value things first (packRoom).
 * A station is forgotten once it is in the pack or its block is gone; one that stays standing after an attempt is kept (a later hand tries again, never inside
 * 15 s of the last try, and twice at most). The time given to one is the dig's own time (`bot.digTime`) and what the pickup settle takes.
 */
export const LEAVE_M = 10;
/** A crafting table the body can make again is judged (and forgotten) only when the next hand goes beyond this many metres of it; one it cannot make again, beyond LEAVE_M. */
export const TABLE_LEAVE_M = 24;
/** Wood (in logs: a log or a stem 1, four planks 1, eight sticks 1) under which a table is taken back: a table made again needs a log. */
export const TABLE_WOOD_ENOUGH = 6;
/** Logs standing near (woodNear, 24 m) under which a table is taken back. */
export const TABLE_LOGS_NEAR = 8;
export const TAKE_RANGE_M = 8;
/** The time one station may take: its dig time and the collect and pickup after it, never under STATION_MIN_MS nor over STATION_MAX_MS (a table dug by hand is 3.75 s). */
export const STATION_MIN_MS = 6000;
export const STATION_MAX_MS = 10000;
export const STATION_EXTRA_MS = 3500;
export const WALK_EXTRA_MS = 3000;
export const HAND_MS = 22000;
export const RETRY_GAP_MS = 15000;
export const MAX_TRIES = 2;
export const SAFE_HOSTILE_M = 8;
export const SAFE_HP = 8;

export interface StationFacts {
  station: Station;
  /** The cells the hand is going to (a go's goals, a walk's end, a dig's cells, a vertical's end). */
  targets: Cell[];
  /** The cells later hands of this act name. */
  named: Cell[];
  /** The distance (m) from the body's feet to the station. */
  fromBody: number;
  sameDimension: boolean;
  busyFurnace: boolean;
  hostileNear: boolean;
  lowHealth: boolean;
  inLiquidOrAir: boolean;
  hasPickaxe: boolean;
  packFull: boolean;
  /** Wood held, in logs (stockFacts.woodCount). Absent: none. */
  woodEquivalent?: number;
  /** Logs standing within 24 m (treeSearch.woodNear). Absent: none seen. */
  logsNear?: number;
  /** The body is in the Nether or the End. */
  nether?: boolean;
  /** The hand goes into a gate (a nether or End portal, its frame). */
  gate?: boolean;
  /** Another player is at the station or was in the last 60 s. */
  peopleUsing?: boolean;
  /** A later hand of the act makes or crafts (it would use a table). */
  laterUsesTable?: boolean;
  /** The body put this table down a moment ago, only to make a spare pickaxe before this hand. */
  justPlaced?: boolean;
}
/** `defer`: not now, for a reason that passes; the station is kept and judged again before the next far hand (stations.ts forgets it after the second). */
export type StationVerdict = { do: 'take'; room?: boolean } | { do: 'keep'; why: string; forget: boolean; say?: string; defer?: boolean };

/** Whether a crafting table is worth taking back: gone for good (Nether, End, a gate) or no wood to make another. */
export function tableWantedBack(facts: StationFacts): boolean {
  return facts.nether === true || facts.gate === true || (facts.woodEquivalent ?? 0) < TABLE_WOOD_ENOUGH || (facts.logsNear ?? 0) < TABLE_LOGS_NEAR;
}

const centre = (cell: { x: number; y: number; z: number }) => ({ x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 });
const sameCell = (a: Cell, b: Cell) => a.x === b.x && a.y === b.y && a.z === b.z;
const nameOf = (station: Station) => `${station.block}(${station.x},${station.y},${station.z})`;

/** What to do with one station before a hand (pure: the facts are read by carryAway). */
export function judgeStation(facts: StationFacts): StationVerdict {
  const { station } = facts;
  if (!facts.sameDimension) return { do: 'keep', why: 'dimension', forget: true };
  if (station.block === 'crafting_table') return judgeTable(facts);
  if (!facts.targets.length) return { do: 'keep', why: 'no_target', forget: false };
  if (facts.named.some(cell => sameCell(cell, station)) || facts.targets.some(cell => sameCell(cell, station))) return { do: 'keep', why: 'named', forget: false };
  const from = centre(station);
  const nearest = Math.min(...facts.targets.map(cell => { const c = centre(cell); return Math.hypot(c.x - from.x, c.y - from.y, c.z - from.z); }));
  if (nearest <= LEAVE_M) return { do: 'keep', why: 'near', forget: false };
  if (station.block !== 'crafting_table' && facts.busyFurnace) {
    return { do: 'keep', why: 'smelting', forget: false, say: `${nameOf(station)} は焼き途中・出来上がり待ちなので置いたまま` };
  }
  if (facts.fromBody > TAKE_RANGE_M) return { do: 'keep', why: 'far', forget: true };
  if (facts.peopleUsing) return { do: 'keep', why: 'people', forget: false, defer: true };
  if (facts.hostileNear) return { do: 'keep', why: 'hostile', forget: false, say: `${nameOf(station)} は敵が近いので置いたまま` };
  if (facts.lowHealth || facts.inLiquidOrAir) return { do: 'keep', why: 'unsafe', forget: false };
  if (!facts.hasPickaxe) return { do: 'keep', why: 'no_pickaxe', forget: false };
  if (facts.packFull) return { do: 'keep', why: 'pack_full', forget: false };
  return { do: 'take' };
}

/**
 * A crafting table. One the body can make again (wood on hand and trees near on the surface) is left and forgotten past TABLE_LEAVE_M: a new one costs a log and 2 s. One it
 * cannot make again is taken by the first hand that goes beyond LEAVE_M of it, while the body is still beside it; out of reach it is kept, not forgotten. Through a gate neither
 * a distance nor a later hand keeps it (what stays here is left for good, and the later hand runs on the other side). A table the body put down a moment ago only for a
 * spare pickaxe is taken up again wherever the hand goes.
 */
function judgeTable(facts: StationFacts): StationVerdict {
  const { station } = facts;
  if (!facts.targets.length) return { do: 'keep', why: 'no_target', forget: false };
  if (facts.named.some(cell => sameCell(cell, station)) || facts.targets.some(cell => sameCell(cell, station))) return { do: 'keep', why: 'named', forget: false };
  const from = centre(station);
  const nearest = Math.min(...facts.targets.map(cell => { const c = centre(cell); return Math.hypot(c.x - from.x, c.y - from.y, c.z - from.z); }));
  const wanted = facts.justPlaced === true || tableWantedBack(facts);
  if (!facts.gate && !facts.justPlaced && nearest <= (wanted ? LEAVE_M : TABLE_LEAVE_M)) return { do: 'keep', why: 'near', forget: false };
  if (!facts.gate && facts.laterUsesTable) return { do: 'keep', why: 'later_use', forget: false };
  if (!wanted) return { do: 'keep', why: 'recraft', forget: true };
  if (facts.fromBody > TAKE_RANGE_M) return { do: 'keep', why: 'far', forget: false };
  if (facts.peopleUsing) return { do: 'keep', why: 'people', forget: false, defer: true };
  if (facts.hostileNear) return { do: 'keep', why: 'hostile', forget: false, say: `${nameOf(station)} は敵が近いので置いたまま` };
  if (facts.lowHealth || facts.inLiquidOrAir) return { do: 'keep', why: 'unsafe', forget: false };
  if (facts.packFull) return { do: 'take', room: true };
  return { do: 'take' };
}

const isHostile = (bot: any, entity: any) => bot.registry?.entitiesByName?.[entity?.name]?.type === 'hostile';
const GATE_BLOCKS = new Set(['nether_portal', 'end_portal', 'end_portal_frame']);
export interface CarryOptions {
  /** A later hand of this act makes or crafts (it would use a table at the place). */
  laterUsesTable?: boolean;
}
function readFacts(ctx: StepContext, station: Station, targets: Cell[], named: Cell[], options: CarryOptions = {}): StationFacts {
  const bot = ctx.bot;
  const at = bot.entity?.position;
  const from = centre(station);
  const items = (bot.inventory?.items?.() ?? []) as Array<{ name: string; count: number }>;
  const busy = furnaceBusy(bot, station);
  const holding = station.holds === true;
  const stackable = items.some(item => item.name === station.block && item.count < 64);
  return {
    station, targets, named,
    fromBody: at ? Math.hypot(at.x - from.x, at.y - from.y, at.z - from.z) : Infinity,
    sameDimension: station.dim === currentDimension(bot),
    busyFurnace: busy || holding,
    hostileNear: !!at && Object.values(bot.entities ?? {}).some((entity: any) => entity && entity !== bot.entity && entity.position && isHostile(bot, entity)
      && entity.position.distanceTo(at) <= SAFE_HOSTILE_M),
    lowHealth: Number(bot.health ?? 20) < SAFE_HP,
    inLiquidOrAir: !!(bot.entity?.isInWater || bot.entity?.isInLava || bot.entity?.onGround === false),
    hasPickaxe: items.some(item => /_pickaxe$/u.test(item.name)),
    packFull: freeSlots(bot) === 0 && !stackable,
    woodEquivalent: woodCount(items).equivalent,
    logsNear: (() => { try { return woodNear(bot)?.logs ?? 0; } catch { return 0; } })(),
    nether: /nether|the_end/u.test(String(bot.game?.dimension ?? '')),
    gate: targets.some(cell => GATE_BLOCKS.has(String(blockAt(bot, cell)?.name ?? ''))),
    peopleUsing: peopleUsing(bot, station),
    laterUsesTable: options.laterUsesTable === true,
  };
}

/** A context whose stop is the act's or the time given (a slow dig is cut here and never takes the hand's time). */
function limited(ctx: StepContext, ms: number): { ctx: StepContext; done: () => void } {
  const control = new AbortController();
  const relay = () => control.abort(ctx.stop.reason);
  if (ctx.stop.aborted) control.abort(ctx.stop.reason); else ctx.stop.addEventListener('abort', relay, { once: true });
  const timer = setTimeout(() => control.abort('station_time'), Math.max(0, ms));
  return { ctx: { ...ctx, stop: control.signal, deadline: Math.min(ctx.deadline, Date.now() + ms) }, done: () => { clearTimeout(timer); ctx.stop.removeEventListener('abort', relay); } };
}

/** How long one station may take: the dig's own time (with the tool held now) and the collect and pickup after it. */
export function stationMs(bot: any, station: Station): number {
  let dig = 0;
  try { const block = blockAt(bot, station); dig = typeof bot.digTime === 'function' && block ? Number(bot.digTime(block)) || 0 : 0; } catch { dig = 0; }
  return Math.max(STATION_MIN_MS, Math.min(STATION_MAX_MS, Math.round(dig) + STATION_EXTRA_MS));
}

/** What came of one attempt: in the pack, the block gone (dropped, not taken), or still standing. */
type TakeState = 'carried' | 'gone' | 'standing';

/** What carryAway tells: the words for the hand's line, and (for the black box, never the planner) one short verdict per station: `block(x,y,z):why`, with the dig's reason when a take failed. */
export interface CarryReport { words: string; trace: string[] }

/** Digs the station up and takes it into the pack; says what came of it. Walks beside it first when it is out of the hand's reach. */
async function takeUp(ctx: StepContext, station: Station, ms: number): Promise<{ text: string; state: TakeState; why?: string }> {
  const bot = ctx.bot;
  const cell = { x: station.x, y: station.y, z: station.z };
  const had = inventoryCount(bot, station.block);
  let why = '';
  const run = limited(ctx, ms);
  try {
    if (eyeDistance(bot, cell) > DIG_REACH - 1) {
      const beside = [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([dx, dz]) => [0, -1, 1].map(dy => ({ x: cell.x + dx, y: cell.y + dy, z: cell.z + dz })));
      await go(run.ctx, { goals: beside, range: 1, maxDrop: 3, seconds: Math.max(1, Math.min(3, Math.floor(ms / 1000) - 3)) });
    }
    const dug = await dig(run.ctx, { at: [cell], take: true, collect: true });
    if (!dug.ok) why = `dig ${String(dug.reason ?? 'failed')} ${String(dug.text ?? '').slice(0, 40)}`.trim();
    if (inventoryCount(bot, station.block) <= had) {
      const picked = await pickup(run.ctx, { item: station.block, radius: 4, canDig: [] });
      if (!picked.ok && !why) why = `pickup ${String(picked.reason ?? 'failed')}`;
    }
  } catch { /* the time or the act's stop: said from the pack below */ }
  finally { run.done(); }
  // The time ran out between the break and the pickup: the block is gone and its drop lies near; a short pickup (its own 2 s, the act's stop only) takes it.
  if (inventoryCount(bot, station.block) <= had && blockAt(bot, cell)?.name !== station.block && !ctx.stop.aborted) {
    const rest = limited(ctx, 2000);
    try { await pickup(rest.ctx, { item: station.block, radius: 4, canDig: [] }); } catch { /* the pack is read below */ }
    finally { rest.done(); }
  }
  const name = nameOf(station);
  if (inventoryCount(bot, station.block) > had) return { text: `出る前に ${name} を拾って持った`, state: 'carried' };
  const standing = blockAt(bot, cell)?.name === station.block;
  return standing ? { text: `${name} は拾えず置いたまま${why ? `（${why.split(' ').slice(0, 2).join(' ')}）` : ''}`, state: 'standing', why }
    : { text: `${name} は掘ったが拾えていない（近くに落ちていれば pickup で）`, state: 'gone', why };
}

/** The pickaxes: a spare stone one is made at the table before the body leaves it (11/29: the iron pickaxe broke at 18:00 with no table and two planks; 8 minutes by hand). */
const nextTopUp = new WeakMap<object, number>();
export const TOPUP_GAP_MS = 20_000;
/** After a top-up that made nothing (no place for the table, the time ran out) it is not tried again for this long: each try may take TOPUP_MS of a hand. */
export const TOPUP_FAILED_GAP_MS = 120_000;
export const TOPUP_MS = 9000;
async function topUpPickaxes(ctx: StepContext, targets: Cell[], gate: boolean): Promise<string> {
  const bot = ctx.bot;
  const host = nativeActionHost(bot as object);     // the gap outlives the action: ctx.bot is a new port each time
  try {
    const items = (bot.inventory?.items?.() ?? []) as Array<{ name: string; count: number; maxDurability?: number; durabilityUsed?: number }>;
    const count = pickaxeCount(items);
    if (!spareDueOf(count)) return '';
    const at = bot.entity?.position;
    if (!at || Date.now() < (nextTopUp.get(host) ?? 0)) return '';
    // Only when the hand really leaves the place (a target within LEAVE_M is the same work); a gate is leaving always.
    const nearest = Math.min(...targets.map(cell => Math.hypot(cell.x + 0.5 - at.x, cell.y + 0.5 - at.y, cell.z + 0.5 - at.z)));
    if (!gate && !(nearest > LEAVE_M)) return '';
    const atHand = !!tableInReach(bot);
    const carried = inventoryCount(bot, 'crafting_table') > 0;
    // At a table: whenever a spare is due (what the planner is told, spareDueOf). With only a carried table (it is put down and taken again): only when the pickaxes are nearly spent.
    if (!(atHand || (carried && count.usesLeftTotal < STONE_PICKAXE_USES))) return '';
    const kit = spareKit(items, Math.max(1, SPARE_STONE_PICKAXES - count.stone));
    if (kit.canMake < 1) return '';
    if (Number(bot.health ?? 20) < SAFE_HP || bot.entity?.isInWater || bot.entity?.isInLava) return '';
    if (Object.values(bot.entities ?? {}).some((entity: any) => entity && entity !== bot.entity && entity.position && isHostile(bot, entity) && entity.position.distanceTo(at) <= SAFE_HOSTILE_M)) return '';
    nextTopUp.set(host, Date.now() + TOPUP_GAP_MS);
    const run = limited(ctx, TOPUP_MS);
    let made = false;
    try { made = (await make(run.ctx, { item: 'stone_pickaxe', count: kit.canMake })).ok === true; } catch { made = false; } finally { run.done(); }
    if (!made && !ctx.stop.aborted) nextTopUp.set(host, Date.now() + TOPUP_FAILED_GAP_MS);
    const now = pickaxeCount((bot.inventory?.items?.() ?? []) as typeof items).stone;
    return made ? `作業台のそばを離れる前に、石のツルハシを ${now} 本まで作った（予備。壊れた時にその場で替えられる）` : '';
  } catch { return ''; }
}

/**
 * Before a hand whose body goes to `targets`: the stations set down that are left behind are taken up (see the head of this file). Returns the words
 * for the hand's line ('' when nothing was done or said). Never throws and never fails the hand.
 * `options.laterUsesTable`: a later hand of the act makes or crafts (a table stays). The spare stone pickaxes are made first, at the table, while the body is still beside it.
 */
export async function carryAway(ctx: StepContext, targets: Cell[], named: Cell[] = [], options: CarryOptions = {}): Promise<CarryReport> {
  const bot = ctx.bot;
  const words: string[] = [];
  const trace: string[] = [];
  try {
    if (!targets.length || ctx.stop.aborted) return { words: '', trace };
    const started = Date.now();
    const gate = targets.some(cell => GATE_BLOCKS.has(String(blockAt(bot, cell)?.name ?? '')));
    const before = new Set(stationsOf(bot));
    const spare = await topUpPickaxes(ctx, targets, gate);
    // What the top-up put down is the table the body carries: it goes back into the pack.
    const laid = new Set(stationsOf(bot).filter(station => !before.has(station)));
    if (spare) { words.push(spare); trace.push('spare_pickaxes:made'); }
    for (const station of stationsOf(bot)) {
      if (station.dim !== currentDimension(bot)) { forgetStation(bot, station); continue; }
      const here = blockAt(bot, station);
      if (here && here.name !== station.block) { forgetStation(bot, station); continue; }
      const verdict = judgeStation({ ...readFacts(ctx, station, targets, named, options), justPlaced: laid.has(station) });
      if (verdict.do === 'keep') {
        trace.push(`${nameOf(station)}:${verdict.why}${verdict.forget ? '(forgotten)' : ''}`);
        if (verdict.forget) forgetStation(bot, station);
        else if (verdict.defer && deferred(bot, station)) trace.push(`${nameOf(station)}:given_up`);
        if (verdict.say && !station.told) { station.told = true; words.push(verdict.say); }
        continue;
      }
      if (station.lastTry && Date.now() - station.lastTry < RETRY_GAP_MS) { trace.push(`${nameOf(station)}:retry_gap`); continue; }
      let left = HAND_MS - (Date.now() - started);
      if (left < 800 || ctx.stop.aborted) { trace.push(`${nameOf(station)}:hand_time`); break; }
      if (verdict.room) {
        const room = await makeRoomFor(ctx, station.block, 1);
        if (room.text) words.push(room.text);
        if (!room.ok) { trace.push(`${nameOf(station)}:pack_full`); deferred(bot, station); continue; }
        left = HAND_MS - (Date.now() - started);
        if (left < 800) { trace.push(`${nameOf(station)}:hand_time`); break; }
      }
      station.lastTry = Date.now();
      const taken = await takeUp(ctx, station, Math.min(stationMs(bot, station) + (eyeDistance(bot, station) > DIG_REACH - 1 ? WALK_EXTRA_MS : 0), left));
      words.push(taken.text);
      trace.push(`${nameOf(station)}:take→${taken.state}${taken.why ? ` ${taken.why}` : ''}`);
      if (taken.state === 'standing') { station.tries = (station.tries ?? 0) + 1; if (station.tries >= MAX_TRIES) forgetStation(bot, station); }
      else forgetStation(bot, station);
    }
  } catch { /* a help: the hand runs as it was sent */ }
  return { words: words.join('。'), trace };
}

/** A station that could not be taken for a reason that passes is kept for one more judgment; after the second it is forgotten. True when forgotten. */
function deferred(bot: object, station: Station): boolean {
  station.skips = (station.skips ?? 0) + 1;
  if (station.skips < MAX_SKIPS) return false;
  forgetStation(bot, station);
  return true;
}
export const MAX_SKIPS = 2;
