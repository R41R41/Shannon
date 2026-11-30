import pathfinder from 'mineflayer-pathfinder';
import { bodyReader, feetCell } from './localMap.js';
import { sightStand } from './huntEndermanCamp.js';
import { ENDERMAN_EYE, endermanLine } from './huntEnderman.js';
import { huntWalkEnd, walkDetail } from './huntStageLog.js';
import { nativeActionHost } from '../execution/ActionExecution.js';
import { densestGroup, HuntTally, MOVE_BELOW, MOVE_MAX_M, PICK_DY_MAX, pickable, STARE_RANGE_MAX } from './huntEndermanStare.js';
import type { HuntThreat } from './huntDanger.js';
import { setHuntWalking } from './huntWalking.js';
import { besideLongFall } from './voidFooting.js';
import { inventoryCount, letGo, StepStopped, type StepContext } from './primitives/common.js';
import { goWith, walkMovements, type GoOutcome } from './primitives/walk.js';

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
  return densestGroup(me, endermenKnown(bot, skip).filter(e => Math.abs(e.position.y - me.y) <= 40 && !inFailedGroup(bot, e)));
}

/**
 * The groups the hunt walked to and could not use (no way to them, no nearer, or a height the stare cannot use): left out of the next choice of a group, and forgotten
 * after GROUP_FORGET_MS (endermen move: a place is not written off for good). Kept under the body, so the next hand of the hunt knows too. Why: 11/30 (run 8a, second try),
 * 91 m off for 60 s, then 88 m off for 60 s: the same group, picked again at once because the most endermen and then the nearest decide the choice.
 * No coordinates are told anywhere: the mark is a place and a time only.
 */
export const GROUP_FORGET_MS = 120_000, GROUP_NEAR_M = 24;
const failedGroups = new WeakMap<object, Array<{ x: number; z: number; until: number; dimension: string }>>();
const dimensionOf = (bot: any): string => String(bot?.game?.dimension ?? '');
export function markGroupFailed(bot: any, group: { x: number; z: number }, now = Date.now()): void {
  const host = nativeActionHost(bot);
  const marks = (failedGroups.get(host) ?? []).filter(m => m.until > now);
  marks.push({ x: group.x, z: group.z, until: now + GROUP_FORGET_MS, dimension: dimensionOf(bot) });
  failedGroups.set(host, marks);
}
/** Whether an enderman stands within GROUP_NEAR_M of a group that failed and has not been forgotten yet. */
export function inFailedGroup(bot: any, entity: { position: { x: number; z: number } }, now = Date.now()): boolean {
  const marks = failedGroups.get(nativeActionHost(bot));
  return !!marks?.some(m => m.until > now && m.dimension === dimensionOf(bot) && Math.hypot(entity.position.x - m.x, entity.position.z - m.z) <= GROUP_NEAR_M);
}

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
/** What a cell right beside a long fall or lava adds to this walk's cost (a step is 1): a way a cell or two farther in is taken, and the rim still is when there is no other way. */
const RIM_STEP_COST = 4;
function keepOffLongFalls(movements: any, bot: any): void {
  const read = bodyReader(bot), kept = new Map<string, number>();
  movements.exclusionAreasStep = [...(movements.exclusionAreasStep ?? []), (block: any) => {
    const p = block?.position;
    if (!p) return 0;
    const key = `${p.x},${p.y},${p.z}`;
    let cost = kept.get(key);
    if (cost === undefined) {
      try { cost = besideLongFall(read, p.x, p.y, p.z) ? RIM_STEP_COST : 0; } catch { cost = 0; }
      kept.set(key, cost);
    }
    return cost;
  }];
}
type WalkEnd = 'arrived' | 'time' | 'blocked' | 'loiter' | 'edge' | 'threat' | 'cut';
const endWords: Record<WalkEnd, string> = { arrived: '着いた', time: '歩く時間が終わった', blocked: '道が無いか行き詰まった', loiter: '同じ所から動けなかった', edge: '崖際で止められ続けた', threat: '危険で止めた', cut: '歩きが途中で切れた' };
const noWayOf = (out: GoOutcome): boolean => out.search?.status === 'noPath' || /NoPath/iu.test(String((out.error as Error | null)?.message ?? out.error ?? ''));
/** The edge guard's count of the stops it made (a body without it has none). */
const edgeStops = (bot: any): number => Number(bot.edgeGuard?.stops ?? 0);
/**
 * Walks toward `group` (stops 8 m short of its middle, on foot: no dig, no block laid, a drop of three at most, which does no damage), in legs of MOVE_LEG_MS, at most until `endAt` (the hand's own
 * end: it was the act's deadline before, so a walk could outlast the seconds the hand was given) and MOVE_WALK_MS, and not past the signs above. `watch` is asked between legs: a threat (huntDanger) ends
 * the walk at once and is told back (the group is not marked failed then). Says what happened, in plain words.
 * `useless` is true when the group was marked: waiting where the walk ended is no use either. `moved` is true when the body ended at least 8 m nearer and at a height the hunt can use
 * (within PICK_DY_MAX of the group: a plateau above it that the walk could not leave is no arrival). A group the walk showed to be no use is marked (markGroupFailed, below).
 * Already within 9 m with no enderman's eyes in sight (the hunt waited 8 s there, again and again: 8 such "walks" of 0 s on 11/30): steps to the nearest stand that sees one (moveToSightOf).
 */
export async function moveToGroup(ctx: StepContext, group: { x: number; y: number; z: number; n: number; d: number }, options: { endAt?: number; watch?: () => HuntThreat | null } = {}): Promise<{ moved: boolean; words: string; threat?: HuntThreat; useless?: boolean }> {
  const bot = ctx.bot, navigator = bot.pathfinder, previous = navigator?.movements;
  if (!navigator || !bot.entity?.position) return { moved: false, words: '歩く道具が無い' };
  const stop = Math.min(options.endAt ?? Infinity, ctx.deadline);
  if (stop - Date.now() < 3_000) return { moved: false, words: '手の残り秒数が足りず、群れへは歩かなかった' };
  const before = bot.entity.position.distanceTo({ x: group.x, y: bot.entity.position.y, z: group.z } as any);
  const began = Date.now();
  if (before <= 9) return await standNear(ctx, group, before);
  let threat: HuntThreat | null = null;
  let ended: WalkEnd = 'time';
  const legs = new Map<string, number>(), stopsBefore = edgeStops(bot);
  let circleAt = began;
  const walkEnd = Math.min(Date.now() + MOVE_WALK_MS, stop - 1_000);
  const flat = () => Math.hypot(bot.entity.position.x - group.x, bot.entity.position.z - group.z);
  setHuntWalking(bot, true);
  try {
    try {
      const movements = walkMovements(bot, true);
      keepOffLongFalls(movements, bot);
      // The walk's own drop is kept (three cells). It was 2 here, but the search counts a drop down to the floor BLOCK it lands on (see walkMovements), so this walk went down
      // one cell only: 30 of the first 40 walks of the third run 8a (11/30) ended on "no way". How many of those the drop alone cost is not known.
      movements.canDig = false;
      navigator.setMovements(movements);
    } catch { /* the walk with the movements it has */ }
    const goal = new goals.GoalNear(Math.floor(group.x), Math.floor(group.y), Math.floor(group.z), 8);
    let blocked = 0, anchor = bot.entity.position.clone(), anchorAt = Date.now();
    let best = flat(), bestAt = Date.now(), bestStops = edgeStops(bot), noWayAt = Infinity;
    while (Date.now() + 800 < walkEnd) {
      if (flat() <= 9) { ended = 'arrived'; break; }
      if (ctx.stop?.aborted) throw new StepStopped(String(ctx.stop.reason));
      const legAt = Date.now(), legFrom = bot.entity.position.clone();
      let out: GoOutcome;
      try { out = await goWith(ctx, goal, Math.min(MOVE_LEG_MS, walkEnd - Date.now()), { opened: [], leaves: 0 }); }
      catch (error) { if (error instanceof StepStopped) throw error; ended = 'cut'; break; }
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
      else if (now - bestAt >= MOVE_EDGE_MS && edgeStops(bot) - bestStops >= MOVE_EDGE_STOPS) { ended = 'edge'; break; }
      else if (now - Math.max(bestAt, noWayAt) >= MOVE_NO_WAY_MS) { ended = 'blocked'; break; }
    }
    if (ended === 'time' && flat() <= 9) ended = 'arrived';
  } finally { setHuntWalking(bot, false); letGo(bot); try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
  const feet = feetCell(bot);
  const after = bot.entity.position.distanceTo({ x: group.x, y: bot.entity.position.y, z: group.z } as any);
  const where = feet ? `(${feet.x},${feet.y},${feet.z})` : '';
  const seconds = (Date.now() - began) / 1000;
  huntWalkEnd(endWords[ended], seconds, Math.round(before), Math.round(after), undefined, walkDetail(legs, Date.now() - circleAt, edgeStops(bot) - stopsBefore));
  if (threat) return { moved: false, threat, words: `群れへ歩く途中で止めた（${Math.round(before)}m→${Math.round(after)}m）` };
  const heightOff = Math.abs(bot.entity.position.y - group.y);
  const level = heightOff <= PICK_DY_MAX;
  // A walk that ended for want of a way on is no move while the group is farther than GROUP_NEAR_M: 9 m nearer of 110 used one of the hunt's three moves and left the group
  // open to be picked again at once.
  const noWayOn = ended === 'blocked' || ended === 'loiter' || ended === 'edge';
  const moved = before - after >= 8 && level && !(noWayOn && after > GROUP_NEAR_M);
  // The group is left out only when the walk showed it is no use: no way to it (blocked, loiter, edge), a height the stare cannot use where the body came to it, or a
  // whole minute that brought it no nearer. A walk cut by the hand's own end or by an error, or still getting on when its time ran out, says nothing of the group.
  const wholeMinute = walkEnd - began >= MOVE_WALK_MS - 1_000;
  const useless = !moved && (noWayOn || (ended === 'arrived' && !level)
    || (ended === 'time' && wholeMinute && before - after < 8));
  if (useless) markGroupFailed(bot, group);
  const metres = `${Math.round(before)}m→${Math.round(after)}m`, why = `理由: ${endWords[ended]}（${Math.round(seconds)} 秒）`;
  const later = useless ? '。この群れは 2 分ほど選び直さない' : '';
  const words = moved ? `エンダーマン ${group.n} 体の群れ（${Math.round(group.d)}m 先）の近く ${where} へ歩いた（${metres}）`
    : ended === 'arrived' && level ? `群れの近く（${Math.round(after)}m）まで来た（${metres}）`
    : ended === 'arrived' ? `群れの近くまで歩いたが、高さが合わず（${Math.round(heightOff)} 差）狙える所ではなかった${later}`
    : before - after >= 8 ? `群れへ歩く途中で終わった（${metres}、高さの差 ${Math.round(heightOff)}）。${why}${later}`
    : `群れへ歩いたが近づけなかった（${metres}）。${why}${later}`;
  return { moved, words, useless };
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
