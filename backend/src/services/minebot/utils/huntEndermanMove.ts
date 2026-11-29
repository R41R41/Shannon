import pathfinder from 'mineflayer-pathfinder';
import { bodyReader, feetCell } from './localMap.js';
import { sightStand } from './huntEndermanCamp.js';
import { densestGroup, HuntTally, MOVE_BELOW, MOVE_MAX_M, PICK_DY_MAX, pickable, STARE_RANGE_MAX } from './huntEndermanStare.js';
import type { HuntThreat } from './huntDanger.js';
import { inventoryCount, letGo, StepStopped, type StepContext } from './primitives/common.js';
import { goWith, walkMovements } from './primitives/walk.js';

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
  return densestGroup(me, endermenKnown(bot, skip).filter(e => Math.abs(e.position.y - me.y) <= 40));
}

/** One leg of the walk to a group (a look at the creatures about between legs). */
const MOVE_LEG_MS = 5_000;
/**
 * Walks toward `group` (stops 8 m short of its middle, on foot: no dig, no block laid, a drop of two at most), in legs of MOVE_LEG_MS, at most until `endAt` (the hand's own
 * end: it was the act's deadline before, so a walk could outlast the seconds the hand was given) and MOVE_WALK_MS. `watch` is asked between legs: a threat (huntDanger) ends
 * the walk at once and is told back. Says what happened, in plain words. `moved` is true when the body ended at least 8 m nearer and at a height the hunt can use
 * (within PICK_DY_MAX of the group: a plateau above it that the walk could not leave is no arrival).
 */
export async function moveToGroup(ctx: StepContext, group: { x: number; y: number; z: number; n: number; d: number }, options: { endAt?: number; watch?: () => HuntThreat | null } = {}): Promise<{ moved: boolean; words: string; threat?: HuntThreat }> {
  const bot = ctx.bot, navigator = bot.pathfinder, previous = navigator?.movements;
  if (!navigator || !bot.entity?.position) return { moved: false, words: '歩く道具が無い' };
  const stop = Math.min(options.endAt ?? Infinity, ctx.deadline);
  if (stop - Date.now() < 3_000) return { moved: false, words: '手の残り秒数が足りず、群れへは歩かなかった' };
  const before = bot.entity.position.distanceTo({ x: group.x, y: bot.entity.position.y, z: group.z } as any);
  let threat: HuntThreat | null = null;
  const walkEnd = Math.min(Date.now() + MOVE_WALK_MS, stop - 1_000);
  const flat = () => Math.hypot(bot.entity.position.x - group.x, bot.entity.position.z - group.z);
  try {
    try {
      const movements = walkMovements(bot, true);
      movements.canDig = false; movements.maxDropDown = 2;
      navigator.setMovements(movements);
    } catch { /* the walk with the movements it has */ }
    const goal = new goals.GoalNear(Math.floor(group.x), Math.floor(group.y), Math.floor(group.z), 8);
    while (Date.now() + 800 < walkEnd && flat() > 9) {
      if (ctx.stop?.aborted) throw new StepStopped(String(ctx.stop.reason));
      try { await goWith(ctx, goal, Math.min(MOVE_LEG_MS, walkEnd - Date.now()), { opened: [], leaves: 0 }); }
      catch (error) { if (error instanceof StepStopped) throw error; break; }
      threat = options.watch?.() ?? null;
      if (threat) break;
    }
  } finally { letGo(bot); try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
  const feet = feetCell(bot);
  const after = bot.entity.position.distanceTo({ x: group.x, y: bot.entity.position.y, z: group.z } as any);
  const where = feet ? `(${feet.x},${feet.y},${feet.z})` : '';
  if (threat) return { moved: false, threat, words: `群れへ歩く途中で止めた（${Math.round(before)}m→${Math.round(after)}m）` };
  const level = Math.abs(bot.entity.position.y - group.y) <= PICK_DY_MAX;
  const moved = before - after >= 8 && level;
  return { moved, words: moved ? `エンダーマン ${group.n} 体の群れ（${Math.round(group.d)}m 先）の近く ${where} へ歩いた（${Math.round(before)}m→${Math.round(after)}m）`
    : before - after >= 8 ? `群れの近くまで歩いたが、高さが合わず（${Math.round(Math.abs(bot.entity.position.y - group.y))} 差）狙える所ではなかった` : `群れへ歩いたが近づけなかった（${Math.round(before)}m→${Math.round(after)}m）` };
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
