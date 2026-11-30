import pathfinder from 'mineflayer-pathfinder';
import { bodyReader, feetCell } from './localMap.js';
import { sightStand } from './huntEndermanCamp.js';
import { ENDERMAN_EYE, endermanLine } from './huntEnderman.js';
import { huntWalkEnd, walkDetail } from './huntStageLog.js';
import { BodyMap } from '../execution/motorHosts.js';
import { densestGroup, HuntTally, MOVE_BELOW, MOVE_MAX_M, PICK_DY_MAX, pickable, STARE_RANGE_MAX } from './huntEndermanStare.js';
import type { HuntThreat } from './huntDanger.js';
import { setHuntWalking } from './huntWalking.js';
import { besideLongFall, footingAt } from './voidFooting.js';
import { angryComing, angryLeft, angryLeftWords, type AngryOne } from './huntAngryLeft.js';
import { walkStepsFrom } from './probeTools.js';
import { inventoryCount, letGo, StepStopped, type StepContext } from './primitives/common.js';
import { goWith, walkMovements, type GoOutcome } from './primitives/walk.js';
import { closeNearestWalk, newNearestWalk } from './walkNearest.js';
import { seesFrom, SightGoal, sightFarOf, SIGHT_NEAR_M, type SightTarget } from './huntSightGoal.js';
import { countPocketNoted, pocketHeadWords, pocketRecordWords } from './walkPocket.js';

const { goals } = pathfinder;

/**
 * The hunt's moves and its count (hunt, 11/30). The fight hand's loop asks these between fights; nothing here lays a roof (the next fight does, where the body stands).
 * Why: the second hunt of 11/29 spent its first 14.5 minutes at the thin edge of a forest (0-6 endermen in range) and 143 s watching with nothing in sight.
 */

/** How long one move may walk (a leg a minute at most, then it is judged by where the feet are; the hand's own end cuts it sooner). */
const MOVE_WALK_MS = 60_000;

/** The living endermen the body knows of (any distance it is told of: about 128 m), with the stuck-angry ones left to `skip`. */
export function endermenKnown(bot: any, skip: (e: any) => boolean = () => false): any[] {
  return (Object.values(bot.entities ?? {}) as any[]).filter(e => e && e !== bot.entity && e.position && e.isValid !== false
    && String(e.name ?? '').toLowerCase() === 'enderman' && !skip(e));
}

/** How many endermen can be stared at from here (12-64 m, within the height band) and how many are within 64 m at all. */
export function fitCount(bot: any, range: number, skip: (e: any) => boolean = () => false, visible: (e: any) => boolean = () => true): number {
  const me = bot.entity?.position;
  return me ? endermenKnown(bot, skip).filter(e => pickable(me, e, range) && visible(e)).length : 0;
}

/**
 * The hunt is to move and there is a group of two or more within MOVE_MAX_M to go to. To move: fewer than `below` fit ones whose eyes are in sight (`visible`: one
 * behind a hill is no one to stare at, and the old count took it for one) within 64 m, or `force` (the hunt has failed at several in a row: the ones it skipped are
 * left out of the group, so the move is to others). Null: stay, or no group.
 */
export function moveTarget(bot: any, range: number, skip: (e: any) => boolean = () => false, visible: (e: any) => boolean = () => true, below = MOVE_BELOW, force = false): ReturnType<typeof densestGroup> {
  const me = bot.entity?.position;
  if (!me || (!force && fitCount(bot, range, skip, visible) >= below)) return null;
  const known = endermenKnown(bot, skip).filter(e => Math.abs(e.position.y - me.y) <= 40 && !inFailedGroup(bot, e));
  // A group within PICK_DY_MAX of the body's height first (one it can stare at when it gets there); the groups up to 40 off are the fallback, as before. Why: 11/30, run 8a, fifth
  // try: the group the walk went to was 14 below, and a walk to a height the stare cannot use was no use even when it arrived.
  return densestGroup(me, known.filter(e => Math.abs(e.position.y - me.y) <= PICK_DY_MAX)) ?? densestGroup(me, known);
}

/**
 * The groups the hunt walked to and could not use (no way to them, no nearer, or a height the stare cannot use): left out of the next choice of a group, and forgotten
 * after GROUP_FORGET_MS (endermen move: a place is not written off for good). Kept under the body, so the next hand of the hunt knows too. Why: 11/30 (run 8a, second try),
 * 91 m off for 60 s, then 88 m off for 60 s: the same group, picked again at once because the most endermen and then the nearest decide the choice.
 * No coordinates are told anywhere: the mark is a place and a time only.
 */
export const GROUP_FORGET_MS = 120_000, GROUP_NEAR_M = 24;
/** A group the walk could not reach only because the rims were refused (an angry one left) is left out for this long: the hunt goes to another group at once, and comes back to this one soon. */
export const RIM_GROUP_FORGET_MS = 30_000;
const failedGroups = new BodyMap<Array<{ x: number; z: number; until: number; dimension: string }>>();
const dimensionOf = (bot: any): string => String(bot?.game?.dimension ?? '');
export function markGroupFailed(bot: any, group: { x: number; z: number }, now = Date.now(), forgetMs = GROUP_FORGET_MS): void {
  const marks = (failedGroups.get(bot) ?? []).filter(m => m.until > now);
  marks.push({ x: group.x, z: group.z, until: now + forgetMs, dimension: dimensionOf(bot) });
  failedGroups.set(bot, marks);
}
/** Whether an enderman stands within GROUP_NEAR_M of a group that failed and has not been forgotten yet. */
export function inFailedGroup(bot: any, entity: { position: { x: number; z: number } }, now = Date.now()): boolean {
  const marks = failedGroups.get(bot);
  return !!marks?.some(m => m.until > now && m.dimension === dimensionOf(bot) && Math.hypot(entity.position.x - m.x, entity.position.z - m.z) <= GROUP_NEAR_M);
}

/** The walk's route search refused drops into closed pockets: said in the log line (counted places, refused drops, ms). */
const pocketDetail = (said: { counted: number; refused: number; replans: number; ms: number } | null): string => said && said.counted ? `囲いへの降り: 数えた ${said.counted} 回・外した ${said.replans} か所・${Math.round(said.ms)}ms` : '';
/** One leg of the walk to a group (a look at the creatures about between legs). */
const MOVE_LEG_MS = 5_000;
/**
 * A walk that goes nowhere ends before MOVE_WALK_MS (11/30, run 8a, second try: 7 of 24 walks used the whole minute, about 416 s of 859 s, three of them with the edge guard
 * holding the body back the whole way). Four signs, none of them the distance alone (a way round a ravine takes the body farther off for a while):
 * - MOVE_BLOCKED_LEGS legs in a row that ended stuck or with the route search saying there is no way, the body less than MOVE_STILL_M on in each (one such leg is not the end:
 *   the next leg searches again). Why the body's own way counts: a leg ends at once on the search's "no way" while the body is still on the part of a way it was given, so in
 *   the third run 8a two such legs ended the walk after about 2.8 s, 30 times in 12 min, the body 6.5 m nearer on average and still walking;
 * - no way found, leg after leg, for MOVE_NO_WAY_MS without the group MOVE_EDGE_GAIN_M nearer (the body goes to and fro between two ends);
 * - the body has not left a MOVE_LOITER_M circle for MOVE_LOITER_MS (a body held at a rim, or jiggling, has 0.5 m of headway now and then, so goWith's own stuck time never comes);
 * - MOVE_EDGE_MS without the group MOVE_EDGE_GAIN_M nearer while the edge guard held the body back MOVE_EDGE_STOPS times or more.
 * A walk that is getting on is never cut by these, only by MOVE_WALK_MS.
 */
const MOVE_BLOCKED_LEGS = 2, MOVE_STILL_M = 1.5, MOVE_NO_WAY_MS = 15_000;
const MOVE_LOITER_M = 6, MOVE_LOITER_MS = 15_000;
const MOVE_EDGE_MS = 30_000, MOVE_EDGE_STOPS = 8, MOVE_EDGE_GAIN_M = 4;
/**
 * The edge guard held the body back over and over (12/1, run 8a, eighth try: three walks, 153, 157 and 129 stops, about 40 s, the body 0 to 4 m on): MOVE_EDGE_FAST_STOPS stops in
 * MOVE_EDGE_FAST_MS without the group MOVE_EDGE_GAIN_M nearer end the walk as "edge" without the 30 s above, and a walk that ended "no way" with MOVE_EDGE_AS_STOPS or more of the guard's
 * stops in it is told as the edge too: the head read 「道が無い」 for a body that was held at a drop, and the group is left out the same (a walk on to the next one at once).
 */
const MOVE_EDGE_FAST_MS = 10_000, MOVE_EDGE_FAST_STOPS = 60, MOVE_EDGE_AS_STOPS = 20;
/** A way to the cell nearest the group is walked when its end is this much nearer the group than the feet (the search's own answer, noPath, gives it), and no more than that is hoped for from asking again. */
const NEAREST_GAIN_M = 2;
/** The walk looks for a danger and for one in sight twice a second (the lines of sight are the dear part). */
const LOOK_EVERY_MS = 500;
/** A walk that ends where one is in sight counts as a move of the hunt when it took the body this far toward the group (less is where it began). */
const SIGHT_MOVED_M = 6;
import { keepOffLongFalls, type RimKeep } from './huntRimKeep.js';
export { keepOffLongFalls, type RimKeep };
/**
 * How long, all in all, one walk to a group may spend counting the floor of the places its routes drop into (each count has POCKET_MAX_MS of its own), and how many times it
 * may ask for a new route for that. Past either the walk is as it was before the count existed: no drop is refused. About 25 ms for an open place (800 cells), 10 ms for a hollow.
 */
export const POCKET_FILTER_MS = 600, POCKET_REPLANS = 12;
/** The count of the floor for the record at a walk's end is cut at this (ms). */
const FLOOR_END_MS = 40;
/**
 * A drop of this many cells or more is looked at. Two is the first that the body cannot climb back from (a climb is one), but a drop of one is no safe step: in the fifth run's
 * ground the shelf was reached by a drop of two and then two drops of one, and the ledge of the second could not be climbed back (the count says: closed, 2 cells).
 * The count is what decides; a drop of one into open ground is counted once and kept.
 */
const DROP_NO_RETURN = 1;
/**
 * The walk to a group does not step down into a closed pocket that holds nothing of its goal (11/30, run 8a, fifth try: the search took the body to the cell nearest to a group 14
 * below, a shelf of 3 cells, and a hollow of about 240 cells after it, and none of them had a way on). A drop of two or more is one the body cannot climb back from: the cells walked
 * to from where it lands are counted (countPocket, 'out'); closed, and none of them within the goal's range, the drop is no move of this walk's search. (A drop of two or more is
 * one the body cannot climb back from, as the task named it; a drop of one is looked at too, see DROP_NO_RETURN.)
 *
 * The places are counted as the search shows them, not as it makes them: counting each landing the search tries (the route search tries thousands of them over rough ground, 25 ms
 * an open place) used up the time before the search came to the shelf. A search that fails ends in the route to the cell nearest the goal; the last drop on that route is the only
 * one whose place can hold that cell, since what is behind it is a place that was walked to. `check` reads a route that way. A place that closes without the goal is kept (every
 * cell of it), and `getNeighbors` leaves out the drops into it from then on; the caller asks the search to run again. An open place, one that could not be counted (time, cells not
 * loaded), one with the goal in it, and a drop of one are as before. The body itself in a closed pocket: nothing is refused (it is looking for the way out, if there is one).
 * For the walk's own movements only: go and the other hands do not read this. `said` is for the log.
 */
export function keepOutOfPockets(movements: any, bot: any, goal: { isEnd(node: any): boolean }, budgetMs = POCKET_FILTER_MS, counted?: { cell: { x: number; y: number; z: number }; pocket: { state: string } }): { said: { counted: number; refused: number; replans: number; ms: number }; check(route: any[]): boolean } {
  const read = bodyReader(bot), said = { counted: 0, refused: 0, replans: 0, ms: 0 };
  const trapped = new Set<string>(), fine = new Set<string>();
  const keyOf = (c: { x: number; y: number; z: number }) => `${c.x},${c.y},${c.z}`;
  let inside: boolean | undefined;
  const bodyInside = (): boolean => {
    if (inside === undefined) {
      const feet = feetCell(bot);
      // The count made where the walk began is the answer while the body still stands in that cell and it was counted whole (not cut by time): no second count of the same floor.
      if (counted && feet && counted.pocket.state !== 'unknown' && counted.cell.x === feet.x && counted.cell.y === feet.y && counted.cell.z === feet.z) inside = counted.pocket.state === 'closed';
      else { try { inside = !!feet && countPocketNoted(read, [feet], { way: 'out' }, '降り先の確かめの前に、体のいる所').state === 'closed'; } catch { inside = false; } }
    }
    return inside;
  };
  if (typeof movements?.getNeighbors === 'function') {
    const getNeighbors = movements.getNeighbors.bind(movements);
    movements.getNeighbors = (node: any) => {
      const moves = getNeighbors(node) as any[];
      if (!trapped.size) return moves;
      return moves.filter(move => {
        if (node.y - move.y < DROP_NO_RETURN || !trapped.has(keyOf(move))) return true;
        said.refused++;
        return false;
      });
    };
  }
  const check = (route: any[]): boolean => {
    if (said.ms >= budgetMs || said.replans >= POCKET_REPLANS || !Array.isArray(route) || !route.length) return false;
    const feet = feetCell(bot);
    let last = -1;
    for (let i = route.length - 1; i >= 0; i--) {
      const from = i === 0 ? feet?.y : route[i - 1]?.y;
      if (typeof from === 'number' && from - route[i].y >= DROP_NO_RETURN) { last = i; break; }
    }
    if (last < 0) return false;
    const landing = { x: Math.floor(route[last].x), y: Math.floor(route[last].y), z: Math.floor(route[last].z) }, key = keyOf(landing);
    if (fine.has(key) || trapped.has(key)) return false;
    const began = performance.now();
    try {
      if (bodyInside()) { fine.add(key); return false; }
      const pocket = countPocketNoted(read, [landing], { way: 'out' }, '降り先');
      said.counted++;
      if (pocket.state === 'closed' && !pocket.some(cell => goal.isEnd(cell))) {
        // Every cell of a closed pocket without the goal is one that no drop into may use: what is walked to from any of them is part of it.
        for (const cell of pocket.list()) trapped.add(keyOf(cell));
        said.replans++;
        return true;
      }
      fine.add(key);
      return false;
    } catch { return false; }
    finally { said.ms += performance.now() - began; }
  };
  return { said, check };
}
type WalkEnd = 'arrived' | 'time' | 'blocked' | 'loiter' | 'edge' | 'threat' | 'cut' | 'trapped' | 'angry' | 'rim' | 'sight';
const endWords: Record<WalkEnd, string> = { arrived: '着いた', time: '歩く時間が終わった', blocked: '道が無いか行き詰まった', loiter: '同じ所から動けなかった', edge: '崖際で止められ続けた', threat: '危険で止めた', cut: '歩きが途中で切れた', trapped: '歩いて出られない所にいる', angry: '怒った相手が来たので止めた', rim: '怒った相手が残っていて、縁の隣を通れなかった', sight: '目の見える狙える相手が出たので止めた' };
const noWayOf = (out: GoOutcome): boolean => out.search?.status === 'noPath' || /NoPath/iu.test(String((out.error as Error | null)?.message ?? out.error ?? ''));
/** The edge guard's count of the stops it made (a body without it has none). */
const edgeStops = (bot: any): number => Number(bot.edgeGuard?.stops ?? 0);
/**
 * Walks toward `group` (stops 8 m short of its middle, on foot: no dig, no block laid, a drop of three at most, which does no damage), in legs of MOVE_LEG_MS, at most until `endAt` (the hand's own
 * end: it was the act's deadline before, so a walk could outlast the seconds the hand was given) and MOVE_WALK_MS, and not past the signs above. `watch` is asked between legs: a threat (huntDanger) ends
 * the walk at once and is told back (the group is not marked failed then). Says what happened, in plain words.
 * `useless` is true when the group was marked: waiting where the walk ended is no use either. `moved` is true when the body ended at least 8 m nearer and at a height the hunt can use
 * (within PICK_DY_MAX of the group: a plateau above it that the walk could not leave is no arrival). A group the walk showed to be no use is marked (markGroupFailed, below).
 * `trapped` is true when the walk went nowhere and the body stands in a closed pocket of floor (walkPocket: no way out on foot): the way on is the head's (a go that digs), no group is
 * to blame, so none is marked and the hand does not walk to another group (the others are as far). The words say how big the pocket is and how a go gets out.
 * Already within 9 m with no enderman's eyes in sight (the hunt waited 8 s there, again and again: 8 such "walks" of 0 s on 11/30): steps to the nearest stand that sees one (moveToSightOf).
 */
export async function moveToGroup(ctx: StepContext, group: { x: number; y: number; z: number; n: number; d: number }, options: { endAt?: number; watch?: () => HuntThreat | null; /** The endermen the walk may stop for when one is in sight and can be stared at (the hunt's picks, none it has given up on). */ targets?: () => Array<{ id: number; position: { x: number; y: number; z: number } }>; /** The hand's pick range (the head's `range`, at most 64): no walk stops for one farther than that less a margin (sightFarOf). */ range?: number; /** Ones the walk does not stop for when they come, until they are within 4 m (fought again and again with no blow landed). */ passOver?: (id: number) => boolean } = {}): Promise<{ moved: boolean; words: string; sighted?: { id: number; distance: number | null }; threat?: HuntThreat; useless?: boolean; trapped?: boolean; /** The pocket and its way out in one sentence for the head of the hunt's line (walkPocket.pocketHeadWords), when `trapped`. */ pocketWords?: string; angry?: AngryOne; rimBlocked?: boolean }> {
  const bot = ctx.bot, navigator = bot.pathfinder, previous = navigator?.movements;
  if (!navigator || !bot.entity?.position) return { moved: false, words: '歩く道具が無い' };
  const stop = Math.min(options.endAt ?? Infinity, ctx.deadline);
  if (stop - Date.now() < 3_000) return { moved: false, words: '手の残り秒数が足りず、群れへは歩かなかった' };
  const before = bot.entity.position.distanceTo({ x: group.x, y: bot.entity.position.y, z: group.z } as any);
  const began = Date.now();
  if (before <= 9) return await standNear(ctx, group, before);
  // 11/30 fix 8 (C4): the floor under the body at the start and at the end of the walk goes into the line of its end (a record only: nothing is decided by it).
  // A record for the line's end: where the body stands is counted (and its size told) at the start and at the end. The start's count is shared with the drop checks (keepOutOfPockets); the end's is
  // cut at FLOOR_END_MS (it decides nothing: the count of a walk that went nowhere, below, is the whole one), since 42 counts of 80 ms each went on these records in 14 minutes (run 8a, eighth try).
  const floorAt = (reason: string, options: { maxMs?: number } = {}): { words: string; cell: { x: number; y: number; z: number } | null; pocket: ReturnType<typeof countPocketNoted> | null } => {
    try { const here = feetCell(bot); if (!here) return { words: '不明', cell: null, pocket: null }; const pocket = countPocketNoted(bodyReader(bot), [here], { way: 'out', ...options }, reason); return { words: pocketRecordWords(pocket), cell: here, pocket }; }
    catch { return { words: '不明', cell: null, pocket: null }; }
  };
  const startCount = floorAt('群れへの歩きの始め');
  const floorStart = startCount.words;
  let floorEnd: string | null = null;
  let threat: HuntThreat | null = null;
  let ended: WalkEnd = 'time';
  const legs = new Map<string, number>(), stopsBefore = edgeStops(bot);
  let circleAt = began;
  const walkEnd = Math.min(Date.now() + MOVE_WALK_MS, stop - 1_000);
  const flat = () => Math.hypot(bot.entity.position.x - group.x, bot.entity.position.z - group.z);
  // The group's own end (GoalNear 8 m): the pocket test and the arrival test keep it as it was. The walk's goal adds the cells from which an enderman the hunt may go for is in sight (SightGoal).
  const groupGoal = new goals.GoalNear(Math.floor(group.x), Math.floor(group.y), Math.floor(group.z), 8);
  const read = bodyReader(bot);
  // How far a walk may stop for one: the hand's range less a margin. With a range so short that no cell is between the nearest and the farthest, there is no stopping for one and the goal is the group's alone.
  const sightFar = sightFarOf(options.range ?? 64);
  const sightGoal = options.targets && sightFar > SIGHT_NEAR_M ? new SightGoal(Math.floor(group.x), Math.floor(group.y), Math.floor(group.z), 8, read, (x, y, z) => besideRim({ x, y, z }), undefined, sightFar) : null;
  const goal = sightGoal ?? groupGoal;
  const nearest = newNearestWalk();
  // The endermen the walk may stop for, as they stand now (taken again each leg, and at each look of the walk).
  const atStart = new Set<number>();
  const allTargets = (): SightTarget[] => {
    if (!sightGoal || !options.targets) return [];
    const me = bot.entity.position;
    try {
      return options.targets().filter(e => e?.position).map(e => ({ id: e.id, x: e.position.x, y: e.position.y, z: e.position.z }))
        .sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z));
    } catch { return []; }
  };
  // Ones in sight from where the walk begins are not stopped for, by the look or by the goal (three that failed in a row moved the hunt: it is the group that is wanted, and a cell
  // where the walk began would be the end of every such walk).
  if (sightGoal) { const here = feetCell(bot); if (here) for (const t of allTargets()) if (seesFrom(read, { x: here.x + 0.5, y: here.y, z: here.z + 0.5 }, t, sightFar)) atStart.add(t.id); }
  const candidates = (): SightTarget[] => allTargets().filter(t => !atStart.has(t.id));
  let sighted: { id: number; distance: number | null } | null = null, sightHow: 'goal' | 'look' = 'look', lookAt = 0, threatNow: HuntThreat | null = null, searchMs = 0;
  const besideRim = (c: { x: number; y: number; z: number }): boolean => { try { return besideLongFall(read, c.x, c.y, c.z); } catch { return true; } };
  let pockets: ReturnType<typeof keepOutOfPockets> | null = null;
  let rims: RimKeep | null = null;
  // Angry endermen left (huntAngryLeft): the cells beside a long fall are not stepped into while one is (keepOffLongFalls), and one that comes stops the walk (until, below).
  const angryAt = { at: 0, any: false };
  const angryNow = (): boolean => { const t = Date.now(); if (t - angryAt.at >= 250) { angryAt.at = t; angryAt.any = angryLeft(bot, t).length > 0; } return angryAt.any; };
  const approach = angryComing(options.passOver);
  let comes: AngryOne | null = null, modeWas = false;
  setHuntWalking(bot, true);
  try {
    try {
      const movements = walkMovements(bot, true);
      modeWas = angryNow();
      rims = keepOffLongFalls(movements, bot, angryNow);
      pockets = keepOutOfPockets(movements, bot, groupGoal, undefined, startCount.cell && startCount.pocket ? { cell: startCount.cell, pocket: startCount.pocket } : undefined);
      // The walk's own drop is kept (three cells). It was 2 here, but the search counts a drop down to the floor BLOCK it lands on (see walkMovements), so this walk went down
      // one cell only: 30 of the first 40 walks of the third run 8a (11/30) ended on "no way". How many of those the drop alone cost is not known.
      movements.canDig = false;
      navigator.setMovements(movements);
    } catch { /* the walk with the movements it has */ }
    let blocked = 0, anchor = bot.entity.position.clone(), anchorAt = Date.now();
    let best = flat(), bestAt = Date.now(), bestStops = edgeStops(bot), noWayAt = Infinity;
    while (Date.now() + 800 < walkEnd) {
      if (flat() <= 9) { ended = 'arrived'; break; }
      if (ctx.stop?.aborted) throw new StepStopped(String(ctx.stop.reason));
      const legAt = Date.now(), legFrom = bot.entity.position.clone();
      let out: GoOutcome;
      // The goal gets the group's own endermen first (SightGoal reads the first few only: ones near the body that cannot be seen would crowd them out), then the rest, nearest the body first.
      sightGoal?.setTargets((() => {
        const list = candidates(), mine = (t: SightTarget) => Math.hypot(t.x - group.x, t.z - group.z) <= GROUP_NEAR_M && Math.abs(t.y - group.y) <= PICK_DY_MAX;
        return [...list.filter(mine), ...list.filter(t => !mine(t))];
      })());
      try { out = await goWith(ctx, goal, Math.min(MOVE_LEG_MS, walkEnd - Date.now()), { opened: [], leaves: 0 }, {
        keepSearching: true,
        // Every 150 ms: an angry one that comes stops the walk (the rim's own hand starts at 4 m, too late); one that appears (or goes) while the body walks changes the way the route is
        // searched, and the route is searched again when one appears (the one in hand may pass a rim).
        walkNearest: { toward: { x: group.x, z: group.z }, gain: NEAREST_GAIN_M, state: nearest },
        until: () => {
          const now = angryNow();
          if (now && !modeWas) { try { if (navigator.goal === undefined || navigator.goal === goal) navigator.setGoal(goal); } catch { /* the walk goes on as it was */ } }
          modeWas = now;
          comes = approach.check(bot);
          if (comes) return 'angry';
          // Twice a second: a danger (the hunt's own watch) and, for a walk that may stop for one, an enderman now in sight that can be stared at (cheap tests first; the lines are read
          // for the nearest few only, and not for one that was in sight where the walk began).
          const t = Date.now();
          if (t - lookAt < LOOK_EVERY_MS) return null;
          lookAt = t;
          threatNow = options.watch?.() ?? null;
          if (threatNow) return 'threat';
          if (sightGoal) {
            const here = feetCell(bot);
            if (here && !besideRim(here)) {
              for (const target of candidates().slice(0, 8)) {
                if (seesFrom(read, { x: here.x + 0.5, y: here.y, z: here.z + 0.5 }, target, sightFar)) { sighted = { id: target.id, distance: Math.hypot(target.x - bot.entity.position.x, target.z - bot.entity.position.z) }; return 'sight'; }
              }
            }
          }
          return null;
        },
        // The route the search gives (to the goal, or when it fails to the cell nearest it): its last drop that cannot be climbed back is counted; a closed pocket with no goal in it is
        // left out of the search and the search is asked again (on the next turn: this runs inside the pathfinder's own update; not if the leg has ended and the goal is another or none).
        onRoute: (route, status) => { const last = route[route.length - 1]; if ((status !== 'success' || (last && !groupGoal.isEnd(last))) && pockets?.check(route)) queueMicrotask(() => { try { if (navigator.goal === undefined || navigator.goal === goal) navigator.setGoal(goal); } catch { /* the walk goes on as it was */ } }); },
      }); }
      catch (error) { if (error instanceof StepStopped) throw error; ended = 'cut'; break; }
      searchMs += out.searchMs ?? 0;
      if (out.ended === 'angry' && comes) { ended = 'angry'; break; }
      if (out.ended === 'threat' && threatNow) { threat = threatNow; ended = 'threat'; break; }
      if (out.ended === 'sight' && sighted) { ended = 'sight'; break; }
      // The goal reached away from the group is a cell that sees one (SightGoal): the walk is over there.
      if (sightGoal && out.reached && flat() > 9) {
        const here = feetCell(bot), id = here ? sightGoal.seen(here.x, here.y, here.z) : null;
        if (id !== null) { sightHow = 'goal'; const target = candidates().find(t => t.id === id); sighted = { id, distance: target ? Math.hypot(target.x - bot.entity.position.x, target.z - bot.entity.position.z) : null }; ended = 'sight'; break; }
      }
      // The search said again that no way is nearer than where the body stands: it is over, as it is at two such legs in a row (blocked), without waiting for them.
      if (nearest.nomore) { ended = 'blocked'; break; }
      const said = `${out.search?.status ?? '道探しなし'}${out.stuck ? '（動けず）' : ''}`;
      legs.set(said, (legs.get(said) ?? 0) + 1);
      threat = options.watch?.() ?? null;
      if (threat) { ended = 'threat'; break; }
      const now = Date.now(), here = bot.entity.position, noWay = noWayOf(out);
      blocked = (out.stuck || noWay) && here.distanceTo(legFrom) < MOVE_STILL_M ? blocked + 1 : 0;
      if (blocked >= MOVE_BLOCKED_LEGS) { ended = 'blocked'; break; }
      noWayAt = noWay ? Math.min(noWayAt, legAt) : Infinity;
      if (here.distanceTo(anchor) >= MOVE_LOITER_M) { anchor = here.clone(); anchorAt = now; circleAt = now; }
      else if (now - anchorAt >= MOVE_LOITER_MS) { ended = 'loiter'; break; }
      const gap = flat();
      if (gap <= best - MOVE_EDGE_GAIN_M) { best = gap; bestAt = now; bestStops = edgeStops(bot); }
      else if ((now - bestAt >= MOVE_EDGE_MS && edgeStops(bot) - bestStops >= MOVE_EDGE_STOPS) || (now - bestAt >= MOVE_EDGE_FAST_MS && edgeStops(bot) - bestStops >= MOVE_EDGE_FAST_STOPS)) { ended = 'edge'; break; }
      else if (now - Math.max(bestAt, noWayAt) >= MOVE_NO_WAY_MS) { ended = 'blocked'; break; }
    }
    if (ended === 'time' && flat() <= 9) ended = 'arrived';
    if (ended === 'blocked' && edgeStops(bot) - stopsBefore >= MOVE_EDGE_AS_STOPS) ended = 'edge';
  } finally { closeNearestWalk(nearest, bot); setHuntWalking(bot, false); letGo(bot); try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
  const feet = feetCell(bot);
  const after = bot.entity.position.distanceTo({ x: group.x, y: bot.entity.position.y, z: group.z } as any);
  const where = feet ? `(${feet.x},${feet.y},${feet.z})` : '';
  const seconds = (Date.now() - began) / 1000;
  // What the walk did that the line of its end tells (no coordinates): how it ended where one was in sight, the ways walked to the cell nearest the group (and kept from leg to leg),
  // the seconds the route search took, the lines of sight read. The line's own first part (the legs) is as it was.
  const told = (extra = ''): string => walkDetail(legs, Date.now() - circleAt, edgeStops(bot) - stopsBefore, [extra, pocketDetail(pockets?.said ?? null), `床 始め ${floorStart}・終わり ${floorEnd ??= floorAt('群れへの歩きの終わり', { maxMs: FLOOR_END_MS }).words}`,
    sighted ? `見える所: ${ended === 'sight' && sightHow === 'goal' ? '着いて終わった' : '途中で見えて止めた'}（#${sighted.id} まで ${Math.round(sighted.distance ?? 0)}m・歩き始めから ${seconds.toFixed(0)} 秒）` : '',
    nearest.walks ? `道を捨てずに歩いた ${nearest.walks} 回（${(nearest.ms / 1000).toFixed(0)} 秒・${Math.round(nearest.metres)}m・探し直し ${nearest.replans} 回${nearest.nomore ? '・これ以上近づけないと答えた' : ''}）` : '',
    searchMs ? `道探し ${(searchMs / 1000).toFixed(1)} 秒` : '',
    sightGoal && sightGoal.stats.checks ? `視線 ${sightGoal.stats.checks} 回・${Math.round(sightGoal.stats.ms)}ms${sightGoal.stats.over ? '（上限で打ち切り）' : ''}` : ''].filter(Boolean).join('・'));
  if (ended === 'sight' && sighted) {
    // A cell that sees one the hunt may go for: the walk is over (arrived: no group is marked), the fight picks it up from here.
    huntWalkEnd(endWords.sight, seconds, Math.round(before), Math.round(after), undefined, told());
    const progress = before - after;
    return { moved: progress >= SIGHT_MOVED_M, sighted, words: `エンダーマン #${sighted.id}（${Math.round(sighted.distance ?? 0)}m 先）の目が見える所まで歩いた（${Math.round(before)}m→${Math.round(after)}m）` };
  }
  if (ended === 'angry' && comes) {
    const near = comes as AngryOne;
    huntWalkEnd(endWords.angry, seconds, Math.round(before), Math.round(after), undefined, told(`#${near.id} が ${Math.round(near.distance ?? 0)}m`));
    return { moved: false, angry: near, words: `怒ったエンダーマン #${near.id} が ${Math.round(near.distance ?? 0)}m まで近づいたので、群れへ歩くのを止めた（${Math.round(before)}m→${Math.round(after)}m）` };
  }
  if (threat) {
    huntWalkEnd(endWords[ended], seconds, Math.round(before), Math.round(after), undefined, told());
    return { moved: false, threat, words: `群れへ歩く途中で止めた（${Math.round(before)}m→${Math.round(after)}m）` };
  }
  const heightOff = Math.abs(bot.entity.position.y - group.y);
  const level = heightOff <= PICK_DY_MAX;
  // A walk that ended for want of a way on is no move while the group is farther than GROUP_NEAR_M: 9 m nearer of 110 used one of the hunt's three moves and left the group
  // open to be picked again at once.
  const noWayOn = ended === 'blocked' || ended === 'loiter' || ended === 'edge';
  const moved = before - after >= 8 && level && !(noWayOn && after > GROUP_NEAR_M);
  // A walk that went nowhere from a closed pocket of floor (no step the walk can take leads out of it, and nothing of the group's range is in it) says nothing of the group: the
  // trouble is where the body stands. 11/30, run 8a, fifth try: from a hollow of about 240 cells 18 walks ended "no way", each one marked a group that was only out of reach of
  // the hollow, and the head, told only "no way" (30m to 30m), hunted on from the hollow for about 6 minutes.
  let pocket: ReturnType<typeof countPocketNoted> | null = null;
  if (!moved && feet && (noWayOn || ended === 'time')) {
    try { const found = countPocketNoted(bodyReader(bot), [feet], { way: 'out' }, '歩いて進めなかった理由の確かめ'); floorEnd = pocketRecordWords(found); if (found.state === 'closed' && !found.some(cell => goal.isEnd(cell as any))) pocket = found; } catch { /* as if open */ }
  }
  if (pocket) ended = 'trapped';
  // The walk went nowhere while an angry one was left and moves into rims were refused: the walk may have been kept from the only way (not known: the search was not run again without
  // the refusal). Nothing is loosened for it and the group is not marked; the words say why.
  const leftNow = angryLeft(bot), leftCount = leftNow.length;
  const rimBlocked = !moved && !pocket && noWayOn && leftCount > 0 && (rims?.refused ?? 0) > 0;
  if (rimBlocked) ended = 'rim';
  // The log says which ones were counted (12/1, run 8a, eighth try: nine walks ended here and the count could not be told from the log).
  huntWalkEnd(endWords[ended], seconds, Math.round(before), Math.round(after), undefined, told(pocket ? `床 ${pocket.cells} マス` : rimBlocked ? `残っている怒った相手 ${leftCount} 体: ${angryLeftWords(leftNow)}` : ''));
  // Not marked as no use (the rims were refused, the only way may have been one), but left out for a short while: the hunt goes on to another group at once instead of waiting 8 s here.
  if (rimBlocked) markGroupFailed(bot, group, Date.now(), RIM_GROUP_FORGET_MS);
  // The group is left out only when the walk showed it is no use: no way to it (blocked, loiter, edge), a height the stare cannot use where the body came to it, or a
  // whole minute that brought it no nearer. A walk cut by the hand's own end or by an error, or still getting on when its time ran out, says nothing of the group.
  const wholeMinute = walkEnd - began >= MOVE_WALK_MS - 1_000;
  const useless = !moved && !pocket && !rimBlocked && (noWayOn || (ended === 'arrived' && !level)
    || (ended === 'time' && wholeMinute && before - after < 8));
  if (useless) markGroupFailed(bot, group);
  const metres = `${Math.round(before)}m→${Math.round(after)}m`, why = `理由: ${endWords[ended]}（${Math.round(seconds)} 秒）`;
  const later = useless ? '。この群れは 2 分ほど選び直さない' : '';
  // The reason leads (a line is cut from its end): where the body is, then how it gets out, then the walk.
  const words = rimBlocked ? `怒ったエンダーマンが ${leftCount} 体まだ残っていて、縁の隣（深い穴や溶岩の隣）を通らないようにして歩いたが、近づけなかった（縁の隣の手を ${rims?.refused ?? 0} 回外した。縁の隣を通る道しか無かったのかもしれない）。先に倒すか、広い所へ移ってから歩く（${metres}）`
    : pocket ? `歩いて出られない囲いの中にいて、群れへは近づけなかった（${metres}）`
    : moved ? `エンダーマン ${group.n} 体の群れ（${Math.round(group.d)}m 先）の近く ${where} へ歩いた（${metres}）`
    : ended === 'arrived' && level ? `群れの近く（${Math.round(after)}m）まで来た（${metres}）`
    : ended === 'arrived' ? `群れの近くまで歩いたが、高さが合わず（${Math.round(heightOff)} 差）狙える所ではなかった${later}`
    : before - after >= 8 ? `群れへ歩く途中で終わった（${metres}、高さの差 ${Math.round(heightOff)}）。${why}${later}`
    : `群れへ歩いたが近づけなかった（${metres}）。${why}${later}`;
  let pocketWords = '';
  if (pocket && feet) { try { pocketWords = pocketHeadWords(bodyReader(bot), feet, pocket); } catch { pocketWords = ''; } }
  return { moved, words, useless, ...(pocket ? { trapped: true, ...(pocketWords ? { pocketWords } : {}) } : {}), ...(rimBlocked ? { rimBlocked: true } : {}) };
}

/**
 * An angry one comes while the body stands on a rim (a cell beside a long fall or lava, or with a void in the ring round the feet): the body goes first to the nearest stand that is not
 * one, over the cells its own walk reaches (walkStepsFrom: no digging, no placing, one climb up, three down) within RIM_RETREAT_CELLS cells counted, and then it is the hunt's fight that
 * takes the one that came. The way is searched with the rims refused; if that finds nothing, once more as the walk's own movements are (the one that comes is the greater danger).
 * `onRim` false: the body stood on no rim and nothing was done. `moved` false with `onRim` true: no stand within reach, or it was not reached (the reflexes have the body then).
 * No hand of the rim (huntWalking is off here) is contended with: the walk's own flag is cleared when the walk ends.
 */
const RIM_RETREAT_CELLS = 400, RIM_RETREAT_MS = 4_000;
export async function stepOffRim(ctx: StepContext): Promise<{ onRim: boolean; moved: boolean; words: string }> {
  const bot = ctx.bot, navigator = bot.pathfinder, here = feetCell(bot);
  if (!navigator || !here) return { onRim: false, moved: false, words: '' };
  const read = bodyReader(bot);
  const rimAt = (c: { x: number; y: number; z: number }): boolean => { try { return footingAt(read, c).count > 0 || besideLongFall(read, c.x, c.y, c.z); } catch { return true; } };
  if (!rimAt(here)) return { onRim: false, moved: false, words: '' };
  const seen = new Set<string>([`${here.x},${here.y},${here.z}`]);
  let level = [here], stand: { x: number; y: number; z: number } | null = null, counted = 0, steps = 0;
  for (; !stand && level.length && counted < RIM_RETREAT_CELLS; steps++) {
    const next: Array<{ x: number; y: number; z: number }> = [];
    for (const cell of level) {
      walkStepsFrom(read, cell, (x, y, z) => {
        const key = `${x},${y},${z}`;
        if (seen.has(key) || counted >= RIM_RETREAT_CELLS) return;
        seen.add(key); counted++;
        next.push({ x, y, z });
      });
    }
    stand = next.find(cell => !rimAt(cell)) ?? null;
    level = next;
  }
  if (!stand) return { onRim: true, moved: false, words: `縁から離れる安全な足場が歩いて行ける所に無かったので、動かず反射に任せた（調べた ${counted} マス）` };
  const previous = navigator.movements;
  let reached = false;
  try {
    for (const refuse of [true, false]) {
      try {
        const movements = walkMovements(bot, true);
        movements.canDig = false;
        keepOffLongFalls(movements, bot, () => refuse);
        navigator.setMovements(movements);
        const out = await goWith(ctx, new goals.GoalBlock(stand.x, stand.y, stand.z), RIM_RETREAT_MS, { opened: [], leaves: 0 });
        reached = out.reached;
      } catch (error) { if (error instanceof StepStopped) throw error; }
      if (reached) break;
    }
  } finally { letGo(bot); try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
  return reached ? { onRim: true, moved: true, words: `縁の隣から、${steps} 歩ほどの安全な足場へ退いた` }
    : { onRim: true, moved: false, words: `縁の隣から退こうとしたが、安全な足場（${steps} 歩ほど先）に着かなかった` };
}

/** The group is within 9 m already: nothing to walk. With no enderman's eyes in sight, steps to a stand that sees the nearest one; with no such stand, the group is marked.
 * The stand must see its eyes (ENDERMAN_EYE): moveToSightOf's own height is the middle of a blaze. */
async function standNear(ctx: StepContext, group: { x: number; y: number; z: number; n: number; d: number }, before: number): Promise<{ moved: boolean; words: string; useless?: boolean }> {
  const bot = ctx.bot, me = bot.entity.position, began = Date.now();
  const about = endermenKnown(bot).filter(e => Math.hypot(e.position.x - group.x, e.position.z - group.z) <= GROUP_NEAR_M).sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
  const clear = (e: any) => { try { return endermanLine(bodyReader(bot), me, e.position, ENDERMAN_EYE).clear; } catch { return false; } };
  const done = (reason: string, words: string) => { huntWalkEnd(reason, (Date.now() - began) / 1000, Math.round(before), Math.round(bot.entity.position.distanceTo({ x: group.x, y: bot.entity.position.y, z: group.z } as any))); return { moved: false, words }; };
  if (!about.length || about.some(clear)) return done('もう群れの近くで、目も見える', `群れは ${Math.round(before)}m 先で、もう近い`);
  const stand = await moveToSightOf(ctx, about[0].position, ENDERMAN_EYE);
  if (stand) return done('目の見える所へ歩いた', `群れのすぐ近く（${Math.round(before)}m）で目が見えなかったので、見える所 ${stand} へ歩いた`);
  markGroupFailed(bot, group);
  return { useless: true, ...done('近くに目の見える所が無い', `群れのすぐ近く（${Math.round(before)}m）だが、目の見える所が近くに無かった。この群れは 2 分ほど選び直さない`) };
}

export function pearlsHeld(bot: any): number { return inventoryCount(bot, 'ender_pearl'); }

/** Adds a finished fight's own line to the count: kills, swings, an anger the camp tells. Reads the words the fight prints (振り N, 怒らせた, 死んだ). */
export function accountFight(tally: HuntTally, text: string, killed: boolean): void {
  if (killed) tally.kills++;
  tally.blows += Number(/振り (\d+)/u.exec(text)?.[1] ?? 0);
  if (/・怒らせた(?!後)/u.test(text) || killed) tally.angered++;
}

export const HUNT_RANGE_DEFAULT = STARE_RANGE_MAX;

/**
 * A creature behind a wall that the blades do not reach and that does not lose health (a blaze over the spawner room's wall: 90 s of blows through nether bricks on 11/29):
 * walks to the nearest stand (at most 8 steps, no dig, nothing hot or wet near) whose line to the creature's middle is clear. Null when there is none or the walk failed.
 */
export async function moveToSightOf(ctx: StepContext, target: { x: number; y: number; z: number }, up = 0.9): Promise<string | null> {
  const bot = ctx.bot, navigator = bot.pathfinder, previous = navigator?.movements, here = feetCell(bot);
  if (!navigator || !here) return null;
  const stand = sightStand(bodyReader(bot), here, target, 8, () => true, up);
  if (!stand) return null;
  try {
    try {
      const movements = walkMovements(bot, false);
      movements.canDig = false; movements.maxDropDown = 2;
      navigator.setMovements(movements);
    } catch { /* the walk with the movements it has */ }
    await goWith(ctx, new goals.GoalBlock(stand.cell.x, stand.cell.y, stand.cell.z), Math.min(8_000, Math.max(800, ctx.deadline - Date.now())), { opened: [], leaves: 0 });
  } catch (error) { if (error instanceof StepStopped) throw error; /* judged by where the feet are */ }
  finally { letGo(bot); try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
  const now = feetCell(bot);
  return now && now.x === stand.cell.x && now.y === stand.cell.y && now.z === stand.cell.z ? `(${now.x},${now.y},${now.z})（${stand.steps} 歩）` : null;
}
