import { gazeLeaseIds, gazeSuspendRefusal, resumeGaze, suspendGaze } from './gazeGuard.js';
import { endermenWalkTo, POCKET_MAX_MS, roofApproach } from './walkPocket.js';
import { goOutOk, inCone, SNEAK_SPEED, mutualSight, PICK_DY_MAX, roofWalkable, sidestepCells, StareClock, STARE_CONE_MS, STARE_TRIES, BLIND_WATCH_MS } from './huntEndermanStare.js';
import { Vec3 } from 'vec3';
import pathfinder from 'mineflayer-pathfinder';
import { ENDERMAN_ANGRY_STRIKE_HEIGHTS, ENDERMAN_EYE, ENDERMAN_LEGS, endermanLine, atRoofCentre, endermanAngry, endermanStrikePoint, endermanView,
  planRoof, noteRoofHunt, roofBlockFor, roofBlocksHeld, roofCellOccupied, roofExitCandidates, roofExitForSight, roofExitStep, roofInterior, roofInteriorStep, roofSites,
  type EndermanLine, type EndermanView, type RoofPlan, type RoofWorld } from './huntEnderman.js';
import { bodyReader, feetCell, type BlockReader, type Cell } from './localMap.js';
import { huntCandidates } from './huntEndermanProbe.js';
/** The item entities not in `baseline`, within `radius` of `near`, nearest first (huntBarter's, kept here so the camp does not pull in the walk's go). */
function itemsSince(bot: any, baseline: ReadonlySet<number>, near: Vec3, radius: number): any[] {
  return (Object.values(bot.entities ?? {}) as any[]).filter(entity => (entity?.name === 'item' || entity?.displayName === 'Item') && entity.position
    && !baseline.has(entity.id) && entity.position.distanceTo(near) <= radius).sort((a, b) => a.position.distanceTo(near) - b.position.distanceTo(near));
}
import { nativeActionHost } from '../execution/ActionExecution.js';
import { huntStage } from './huntStageLog.js';
import { reflexHeld } from './floorReflexes.js';
import { isHostileEntity } from './hostileMobHints.js';
import { dropDangerWhy, rememberLeftDrops } from '../execution/dropDanger.js';
import { dropsOf } from './primitives/dropWatch.js';
import { recentHitsOf } from './hitRecord.js';
import { PLACE_REPLACEABLE, place } from './primitives/place.js';
import { removeRoofSupport } from './huntEndermanSupport.js';
import { dig } from './primitives/dig.js';
import { cellText, guard, inventoryCount, letGo, StepStopped, stopped, wait, type StepContext, type StepOutcome } from './primitives/common.js';
import { goWith, walkMovements } from './primitives/walk.js';
import { keepOffLongFalls } from './huntRimKeep.js';
import { angryLeft } from './huntAngryLeft.js';
import { BODY_SEARCH_M, DEATH_SEARCH_M, PEARL_SEARCH_M, PEARL_TRIP_S, PEARL_WALK_M, forgetPearl, homeMsFor, isPearlEntity, rememberPearl, rememberedPearls, walkMsFor } from './huntPearls.js';

const { goals } = pathfinder;

/**
 * The live part of the enderman hunt (S2, 2026-11-02; the plan and the reasons are in huntEnderman.ts): build the roof over the body, stare the enderman in the
 * eye from under it, and hold the hole. The fight hand (primitives/fight) asks this for one step at a time and does the blows, the shield and the counts itself.
 *
 * Built before it is angered: a blow costs 7 points and a push. After building, the eye ray gates provoking; the approach and lower-body ray are recorded
 * for diagnostics only, since an angry enderman can teleport here. The same target is retained through every phase and any small recovery inside the standing roof.
 */

/** The longest the roof is worked on (a body that cannot lay it in this is not going to). */
const BUILD_MS = 14_000;
/** A cell that will not be laid in this many tries is the plan's to mend: once, and then the hand says why. */
const CELL_TRIES = 2;
/**
 * The existing sight budget (BLIND_WATCH_MS: 8 s, as the fight's own watch; 11/29 spent 143 s watching with nothing in sight). Recovery spends this
 * budget too; a step never restarts it.
 */
const SIGHT_MS = BLIND_WATCH_MS;
/**
 * end1109p05 (11/9): under one roof the camp's own cap hid #411's eyes and no step out from under it saw them (出られる 3 方向のどこからも目が見えない),
 * yet the head named #411 by its id six times, 8 s each, 0 blows: the 160-character line cut the reason off at 「出られる…」, and the live state's
 * 「#411 見える（射線の中）」 (it sees some part of her body) read as "its eyes are in sight". Such a one is noted with the roof: while it stays within
 * HIDDEN_NEAR_M of where it stood and the body under that roof, the kind's pick passes over it and its id is answered at once with the reason.
 */
const HIDDEN_NEAR_M = 4, HIDDEN_FORGET_MS = 120_000;
const hiddenUnderRoof = new WeakMap<object, Map<number, { roof: Cell; at: Cell; until: number }>>();
export function noteHiddenFromRoof(bot: any, id: number, roof: Cell, at: Cell, now = Date.now()): void {
  let seen = hiddenUnderRoof.get(nativeActionHost(bot));
  if (!seen) { seen = new Map(); hiddenUnderRoof.set(nativeActionHost(bot), seen); }
  seen.set(id, { roof: { ...roof }, at: { ...at }, until: now + HIDDEN_FORGET_MS });
}
/** The roof `entity` was found hidden from, while the body is still under it (its feet within the 3x3) and the enderman near where it stood; else null. */
export function hiddenFromRoof(bot: any, entity: any, now = Date.now()): Cell | null {
  const mark = entity ? hiddenUnderRoof.get(nativeActionHost(bot))?.get(entity.id) : undefined;
  const feet = feetCell(bot), p = entity?.position;
  if (!mark || now > mark.until || !feet || !p) return null;
  if (feet.y !== mark.roof.y || Math.abs(feet.x - mark.roof.x) > 1 || Math.abs(feet.z - mark.roof.z) > 1) return null;
  return Math.hypot(p.x - mark.at.x - 0.5, p.y - mark.at.y, p.z - mark.at.z - 0.5) <= HIDDEN_NEAR_M ? mark.roof : null;
}
/** The words for one hidden from this roof: what to do first (the line is cut from the back), then why. */
export function hiddenFromRoofWords(id: number, roof: Cell, why: string): string {
  return `この屋根 ${cellText(roof)} の下からは #${id} を狙えない: 別の個体を fight target=enderman で呼ぶ（#${id} はこの屋根では選ばない）か、probe kind=roofsite で屋根の場所を変える。`
    + `live の「見える（射線の中）」は相手から体のどこかが見えることで、こちらの目と相手の目の線ではない（${why}）`;
}
/** An enderman closer than this and angry is the fight's, not the building's (it reaches the body in a second). */
const CONTACT = 4.2;
const RECOVERY_LIMIT = 2, RECOVERY_MS = 3_000, RECOVERY_STEP_MS = 1_800;
/** A blow's reach (fight's REACH), the farthest an angry one is stepped toward, how long it stands there first, the steps a hand. */
const REACH_M = 3.0, REACH_FAR_M = 4.5, REACH_WAIT_MS = 1_500, REACH_STEPS = 2;
/** At most once per stare (including the existing one interrupted-stare retry), independently of interior recovery. */
const ROOF_EXIT_LIMIT = 2;
/** The exit crosses two cells in one segment, with the existing per-cell movement bound. This never renews SIGHT_MS. */
const ROOF_EXIT_STEP_MS = 2 * RECOVERY_STEP_MS;
/**
 * The exterior stare's distances (Codex's pre-deploy review 5, 11/5). The step back is two cells at a sneak (about 1.5 s); an angry enderman walks some 4 m a
 * second. Out only when the target is EXIT_MIN_GAP or more from the exit cell and nothing else hostile is within EXIT_CLEAR of it; back at once when the target
 * comes within EXIT_ABORT of the body. A way back that is blocked or pushed off is walked round once (HOME_WALK_MS) before the hand stops.
 */
const EXIT_MIN_GAP = 10, EXIT_CLEAR = 8, EXIT_ABORT = 7, HOME_WALK_MS = 3_000;
/**
 * The walk out to a stand that sees the eyes (the owner's 11/29 trial, warped forest: 13 minutes, two pearls; about 255 s of it under one roof
 * waiting for eyes that never came into its sight, and the two-cell exit saw none either). The roof centre is kept; a stand within SIGHT_STAND_STEPS
 * walked cells (no dig, no block laid, no drop, nothing hot or wet near) whose line to the target's eyes is clear is walked to, the eyes are stared
 * at until it is angry or STARE_CONE_MS in the cone, and the body runs back to the centre and holds. The exit's distances keep it safe. SIGHT_TRIPS a target
 * in one fight (resetSightTrips at the fight's start).
 */
export const SIGHT_STAND_STEPS = 10;
/** The line to an angry one's body opened by digging (lineToOpen): at most this many blocks a time, and this many in one camp. */
const OPEN_LINE_STEP = 2, OPEN_LINE_TOTAL = 6;
const UNBREAKABLE = /bedrock|obsidian|barrier|end_portal|end_gateway|command_block|structure_block|jigsaw|reinforced_deepslate|spawner|chest|shulker_box/u;
const SIGHT_TRIPS = 2, SIGHT_STEP_MS = 650, SIGHT_OUT_BASE_MS = 2_000, SIGHT_STARE_CAP_MS = 2_000, SIGHT_BACK_MS = 7_000;
const sightTrips = new WeakMap<object, Map<number, number>>();
/** The fight's start: every target may be walked out to SIGHT_TRIPS times again. */
export function resetSightTrips(bot: object): void { sightTrips.delete(nativeActionHost(bot)); }
function sightTripsOf(bot: object, id: number): number { return sightTrips.get(nativeActionHost(bot))?.get(id) ?? 0; }
function countSightTrip(bot: object, id: number): void {
  const host = nativeActionHost(bot);
  let trips = sightTrips.get(host);
  if (!trips) sightTrips.set(host, trips = new Map());
  trips.set(id, (trips.get(id) ?? 0) + 1);
}
/** 11/30: the exits and walks out no longer refuse for a piglin that is merely near: `isHostileEntity` already says which ones go for the body (a piglin at a body without gold, a brute, a hoglin, one that has struck). */
const SIGHT_UNSAFE = /lava|fire|magma|water|powder_snow|cactus|sweet_berry|wither_rose|campfire|cobweb/u;
const passable = (read: BlockReader, x: number, y: number, z: number) => {
  const b = read(x, y, z);
  return !!b && b.solid === false && !SIGHT_UNSAFE.test(String(b.name ?? ''));
};
/** A cell the body may stand in on the walk: feet and head free, a solid floor, nothing hot or wet beside the feet or under the floor's sides. */
function sightCellSafe(read: BlockReader, c: Cell): boolean {
  if (!passable(read, c.x, c.y, c.z) || !passable(read, c.x, c.y + 1, c.z)) return false;
  const floor = read(c.x, c.y - 1, c.z);
  if (!floor || floor.solid !== true || SIGHT_UNSAFE.test(String(floor.name ?? ''))) return false;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [-1, 0]) {
    if (/lava|fire|magma/u.test(String(read(c.x + dx, c.y + dy, c.z + dz)?.name ?? ''))) return false;
  }
  return true;
}
/**
 * The nearest stand (fewest walked cells, at most `limit`) from the roof centre `home` whose line to `target`'s eyes is clear and that `accept` takes.
 * Walked cells are level or one up or down (a drop of one), never the roof's own 3x3 (the step inside it is the recovery's). Null when none.
 */
export function sightStand(read: BlockReader, home: Cell, target: { x: number; y: number; z: number }, limit = SIGHT_STAND_STEPS,
  accept: (cell: Cell) => boolean = () => true, up = ENDERMAN_EYE): { cell: Cell; steps: number } | null {
  const key = (c: Cell) => `${c.x},${c.y},${c.z}`;
  const seen = new Set([key(home)]);
  let frontier: Cell[] = [home];
  for (let steps = 1; steps <= limit && frontier.length; steps++) {
    const next: Cell[] = [];
    for (const from of frontier) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1, -1]) {
      const to = { x: from.x + dx, y: from.y + dy, z: from.z + dz };
      if (seen.has(key(to))) continue;
      // Up: room over the head where it stands; down: room over the head of the lower cell's column at the upper height.
      if (dy === 1 && !passable(read, from.x, from.y + 2, from.z)) continue;
      if (dy === -1 && !passable(read, to.x, to.y + 2, to.z)) continue;
      if (!sightCellSafe(read, to)) continue;
      seen.add(key(to));
      next.push(to);
    }
    for (const c of next) {
      if (c.y === home.y && Math.abs(c.x - home.x) <= 1 && Math.abs(c.z - home.z) <= 1) continue;
      if (accept(c) && endermanLine(read, { x: c.x + 0.5, y: c.y, z: c.z + 0.5 }, target, up).clear) return { cell: c, steps };
    }
    frontier = next;
  }
  return null;
}
/** Whether walking out to `stand` is safe now: the target EXIT_MIN_GAP or more off it and no other enderman or hostile within EXIT_CLEAR. */
function sightStandClear(bot: any, targetId: number, targetAt: Vec3, stand: Cell): boolean {
  const at = new Vec3(stand.x + 0.5, stand.y, stand.z + 0.5);
  if (targetAt.distanceTo(at) < EXIT_MIN_GAP) return false;
  return !(Object.values(bot.entities ?? {}) as any[]).some(e => e && e.id !== targetId && e !== bot.entity && e.position && e.isValid !== false
    && (e.name === 'enderman' || isHostileEntity(e, bot)) && e.position.distanceTo(at) < EXIT_CLEAR);
}
/** The stand a fight under the roof at `roof` would walk out to for `entity` (fight's pick, when no eyes are seen from the roof), or null. Cached 2 s. */
const standCache = new WeakMap<object, Map<string, { at: number; stand: { cell: Cell; steps: number } | null }>>();
export function sightStandFor(bot: any, roof: Cell, entity: any, now = Date.now()): { cell: Cell; steps: number } | null {
  if (!entity?.position) return null;
  const p = entity.position, k = `${roof.x},${roof.y},${roof.z}|${entity.id}|${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  let cache = standCache.get(bot);
  if (!cache) standCache.set(bot, cache = new Map());
  const hit = cache.get(k);
  if (hit && now - hit.at < 2_000) return hit.stand;
  for (const [key, value] of cache) if (now - value.at >= 2_000) cache.delete(key);
  const all = Object.values(bot.entities ?? {});
  const stand = sightStand(bodyReader(bot), roof, p, SIGHT_STAND_STEPS,
    c => !roofCellOccupied(all, bot.entity.id, c) && sightStandClear(bot, entity.id, p, c));
  cache.set(k, { at: now, stand });
  return stand;
}

/**
 * After a kill under the roof: the drops within PICKUP_RADIUS are picked up (pearls first) when nothing else hostile is within PICKUP_CLEAR, and the
 * body walks back to the roof centre (the owner's 11/29 trial: a pearl lay 2 m off for 95 s, the line only told of it). PICKUP_MS for all of it.
 */
const PICKUP_RADIUS = BODY_SEARCH_M, PICKUP_CLEAR = 6, PICKUP_MS = 9_000, PICKUP_ITEM_MS = 3_500;
/**
 * 11/30 fix 8 (B1): a hand that walks to a far pearl may take longer than the 9 s a roof's own 8 m needs: a trip is PEARL_TRIP_S (20 s) in all, of which the way home is at most 9 s (huntPearls.homeMsFor),
 * so the way out, the wait for the item and the turn have what is left. B2: the longest wait at the place for the item to be takeable (about 0.5 s after it appears in the game).
 */
const FAR_PICKUP_MS = (PEARL_TRIP_S - 9) * 1000, PICK_WAIT_MS = 800;
/**
 * 11/30 (A2): the walk out for drops stops when the body is struck, when its health is under PICKUP_HP, or when two or more angry creatures are within
 * PICKUP_THREAT_M (the first death of 11/29 lost 11 health on the way to a drop, and no reflex began). The drop's place is kept in the result and for
 * the hunt's next quiet moment (pickUpRemembered).
 */
const PICKUP_HP = 12, PICKUP_THREAT_M = 16;
/** How many angry endermen and hostile creatures (not the one just killed) are within PICKUP_THREAT_M. */
export function angryNear(bot: any, exceptId: number | null = null): number {
  const me = bot.entity?.position;
  if (!me) return 0;
  return (Object.values(bot.entities ?? {}) as any[]).filter(e => e && e !== bot.entity && e.id !== exceptId && e.position && e.isValid !== false
    && e.position.distanceTo(me) <= PICKUP_THREAT_M
    && ((e.name === 'enderman' && endermanAngry(bot.registry, e)) || (e.name !== 'enderman' && e.type !== 'player' && isHostileEntity(e, bot)))).length;
}
/**
 * Whether the walk out for drops must stop now: health under the hunt's own line (PICKUP_HP, or the retreatHp the head gave), a creature's blow that took health since `since` (when given),
 * two or more angry about, or the pickup rule of execution/dropDanger (health at the flee's line, enemies that cannot be beaten). Health lost by a fall, fire or hunger does not end it.
 * The struck rule is the hunt's alone: its roof is a few steps off, what struck is fought from under it (the owner's way to hunt), and the drop's place is kept and walked to after. With
 * the line of 12 alone the first blow (20 to 13) did not turn the body, and the first death of 11/29 was three blows on the way to a drop.
 */
export function pickupUnsafe(bot: any, hp0: number, exceptId: number | null = null, limit = PICKUP_HP, since: number | null = null): string | null {
  const hp = Number(bot.health ?? 20);
  if (hp < limit) return `体力 ${hp.toFixed(1)} が ${limit} 未満`;
  // The server names who struck (utils/hitRecord): a fall or fire names nobody, and a blow the shield took costs no health.
  const blows = since === null ? [] : recentHitsOf(bot).filter(hit => hit.attackerId !== null && hit.damage > 0 && Date.parse(hit.at) >= since);
  if (blows.length) {
    const by = blows[blows.length - 1].attackerType;
    return `${by === 'entity_gone' ? '姿の見えない相手' : by} に打たれた（体力 ${hp.toFixed(1)}）`;
  }
  if (angryNear(bot, exceptId) >= 2) return `${PICKUP_THREAT_M}m 内に怒った敵が 2 体以上`;
  // The pickup's own reading of the enemies about (execution/dropDanger: two near, or one near at low health), the one the planner's pickup walk uses too.
  const near = dropDangerWhy(bot, hp0);
  if (near) return near;
  return null;
}
/**
 * The pearls kept (huntPearls: several, for 5 minutes at the longest), walked to when it is quiet (health at PICKUP_HP or more, no angry one near), nearest first, then back under the roof.
 * A pearl that is no longer there is forgotten on the spot; one the walk did not reach is tried once more and then forgotten; one farther than the trip allows from here stays kept until the body is
 * nearer. The hand's own time (`ctx.deadline`) is never passed (`walkTo` takes the shorter). Null: nothing to do.
 */
export async function pickUpRemembered(ctx: StepContext, limit = PICKUP_HP): Promise<string | null> {
  const bot = ctx.bot;
  const now = Date.now();
  let list = rememberedPearls(bot, now, bot.entity?.position);
  for (const drop of list) if (!bot.entities?.[drop.id]) forgetPearl(bot, drop.id);
  list = list.filter(drop => !!bot.entities?.[drop.id]);
  if (!list.length) return null;
  if (pickupUnsafe(bot, Number(bot.health ?? 20), null, limit) || reflexHeld(bot)) return null;
  const began = Date.now(), pearls0 = inventoryCount(bot, 'ender_pearl');
  const hp0 = Number(bot.health ?? 20), since = began;
  const told: string[] = [];
  let roof: Cell | null = null, visited = 0;
  for (const drop of list) {
    if (visited >= 3 || ctx.stop?.aborted || Date.now() + 1_500 >= Math.min(ctx.deadline, began + PEARL_TRIP_S * 1000)) break;
    const entity = bot.entities?.[drop.id];
    if (!entity?.position) { forgetPearl(bot, drop.id); continue; }
    const gap = entity.position.distanceTo(bot.entity.position);
    if (gap > PEARL_WALK_M) continue;
    visited++;
    const at: Cell = { x: Math.floor(entity.position.x), y: Math.floor(entity.position.y + 1e-3), z: Math.floor(entity.position.z) };
    // The walk is watched as the kill's own pickup is (100 ms: struck, under the line, a second angry one near ends it and the goal is let go).
    let cut = '';
    const watcher = setInterval(() => {
      const why = pickupUnsafe(bot, hp0, null, limit, since);
      if (why && !cut) { cut = why; try { bot.pathfinder?.setGoal(null); } catch { /* stopped */ } }
    }, 100);
    const had = inventoryCount(bot, 'ender_pearl');
    try { await walkTo(ctx, at, walkMsFor(gap), false, 1, gap > PICKUP_RADIUS); } finally { clearInterval(watcher); }
    if (!cut) {
      const waitUntil = Math.min(ctx.deadline, Date.now() + PICK_WAIT_MS);
      while (bot.entities?.[drop.id] && Date.now() < waitUntil && inventoryCount(bot, 'ender_pearl') <= had) await wait(ctx, 50);
    }
    if (drop.roof) roof = drop.roof;
    const took = inventoryCount(bot, 'ender_pearl') > had;
    if (took || !bot.entities?.[drop.id]) forgetPearl(bot, drop.id);
    else if (cut) { told.push(`パール #${drop.id} へ行く途中で止め（${cut}）`); break; }
    else if (drop.tries >= 1) { forgetPearl(bot, drop.id); told.push(`パール #${drop.id} へ 2 回行ったが着けず、あきらめた`); }
    else rememberPearl(bot, { id: drop.id, at, roof: drop.roof, tries: drop.tries + 1 });
  }
  if (!visited && !told.length) return null;
  const got = Math.max(0, inventoryCount(bot, 'ender_pearl') - pearls0);
  let home = false;
  if (roof) {
    const feet = feetCell(bot);
    const back = feet ? Math.hypot(feet.x - roof.x, feet.y - roof.y, feet.z - roof.z) : 0;
    home = await walkTo(ctx, roof, homeMsFor(back), true, 0, back > PICKUP_RADIUS);
  }
  if (roof && !home) roofToReturn.set(nativeActionHost(bot), { cell: { ...roof }, until: Date.now() + 60_000 });
  return `覚えていたパール ${visited} 個の所へ行き${told.length ? `（${told.join('・')}）` : ''}、パール ${got} 個${roof ? (home ? '・屋根の下へ戻った' : '・屋根へ戻れなかった') : ''}`;
}
/** A roof the hand left for drops and could not walk back to: the next fight of the same hand walks to it first instead of laying another. */
const roofToReturn = new WeakMap<object, { cell: Cell; until: number }>();
export function clearRoofToReturn(bot: object): void { roofToReturn.delete(nativeActionHost(bot)); }
/**
 * The roof this hand left (for drops) whose nine caps still stand, within 12 m: walked back to (no dig, no block laid) before a new roof is laid.
 * Null when there is none or the body already stands under a roof; else the words.
 */
export async function walkBackToOwnRoof(ctx: StepContext): Promise<string | null> {
  const bot = ctx.bot, host = nativeActionHost(bot), mark = roofToReturn.get(host);
  roofToReturn.delete(host);
  const feet = feetCell(bot);
  if (!mark || !feet || Date.now() > mark.until) return null;
  const world = roofWorldOf(bot), c = mark.cell;
  if (feet.x === c.x && feet.y === c.y && feet.z === c.z) return null;
  // 11/30 fix 8 (B1): a roof up to the length of a pearl's trip is walked back to (a walk of up to 9 s; laying a new one takes about as long and spends the blocks), farther than that a new one is laid.
  const gap = Math.hypot(feet.x - c.x, feet.y - c.y, feet.z - c.z);
  if (gap > PEARL_WALK_M) return null;
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (world.solid(c.x + dx, c.y + 2, c.z + dz) !== true) return null;
  const home = await walkTo(ctx, c, homeMsFor(gap), true, 0, gap > PICKUP_RADIUS);
  return home ? `前に作った屋根 ${cellText(c)} へ戻った` : null;
}
/**
 * `keepRim` (11/30 fix 8, D1): the walk does not step into a cell beside a long fall or lava while an angry enderman is left (the walk to a group's own rule, huntRimKeep). It is asked for the walks of more than the
 * 8 m a roof's pickup always made: a pearl up to 29 m off and the way back from it. 4th and 6th tries died to an angry one that was left behind and caught the body on a rim far from its roof. With no way that
 * keeps off the rims the walk is not made (it ends where it is, and the caller counts a try and keeps the pearl). Under 8 m, or with none angry, the walk is as it was.
 */
async function walkTo(ctx: StepContext, cell: Cell, ms: number, sprint: boolean, near = 0, keepRim = false): Promise<boolean> {
  const bot = ctx.bot, navigator = bot.pathfinder, previous = navigator?.movements;
  if (!navigator) return false;
  try {
    try {
      const movements = walkMovements(bot, sprint);
      movements.canDig = false; movements.maxDropDown = 2;
      if (keepRim) { let at = 0, any = false; keepOffLongFalls(movements, bot, () => { const t = Date.now(); if (t - at >= 250) { at = t; any = angryLeft(bot, t).length > 0; } return any; }); }
      navigator.setMovements(movements);
    } catch { /* the walk with the movements it has */ }
    const goal = near > 0 ? new goals.GoalNear(cell.x, cell.y, cell.z, near) : new goals.GoalBlock(cell.x, cell.y, cell.z);
    await goWith(ctx, goal, Math.min(ms, Math.max(300, ctx.deadline - Date.now())), { opened: [], leaves: 0 });
  } catch (error) { if (error instanceof StepStopped) throw error; /* judged by where the feet are */ }
  finally { letGo(bot); try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
  const feet = feetCell(bot);
  if (!feet) return false;
  if (near > 0) return Math.hypot(feet.x - cell.x, feet.y - cell.y, feet.z - cell.z) <= near + 0.5;
  return feet.x === cell.x && feet.y === cell.y && feet.z === cell.z;
}

export interface CampObservation extends EndermanView {
  at: number;
  phase: EndermanCamp['phase'];
  targetId: number;
  targetPosition: Cell;
  position: Cell;
}
export interface CampObservationRecord {
  targetId: number;
  roofCell: Cell;
  afterBuild: CampObservation | null;
  latest: CampObservation | null;
  recovery: Array<{ from: Cell; to: Cell; at: number; result: 'moving' | 'arrived' | 'stopped' }>;
  exits: Array<{ from: Cell; to: Cell; at: number; result: 'moving' | 'staring' | 'returning' | 'returned' | 'stopped';
    reason: 'angry' | 'stared' | 'not_visible' | 'near' | null; homeWalk?: 'arrived' | 'failed' }>;
  /** The walks out to a stand that sees the eyes (SIGHT_STAND_STEPS), and back. */
  sights: Array<{ from: Cell; to: Cell; steps: number; at: number; result: 'moving' | 'staring' | 'returning' | 'returned' | 'stopped';
    reason: 'angry' | 'stared' | 'not_visible' | 'near' | 'not_reached' | null; homeWalk?: 'arrived' | 'failed' }>;
  stareAt: number | null;
  stareEndedAt: number | null;
  angryAt: number | null;
  legsAt: number | null;
  verifiedCaps: number;
  capsPlaced: number;
  supportsRemoved: number;
}
// Body diagnostics only, outside the head/act contract. Ports and the raw bot share the same key.
const observations = new WeakMap<object, CampObservationRecord>();
export function endermanCampObservation(bot: object): CampObservationRecord | null { return observations.get(nativeActionHost(bot)) ?? null; }
export function clearEndermanCampObservation(bot: object): void { observations.delete(nativeActionHost(bot)); }

// end1109p10 (11/9): about 570 s of 23 min went on roof material (wart and netherrack dug a block at a time, drops fetched from holes) while the
// 64 kit cobblestone stood in roofs left after fights that failed, never taken back. The blocks a camp laid and left, so the shortage line names them first.
const LAID_KEEP = 81;
const laidRoofs = new WeakMap<object, Map<string, { cell: Cell; name: string }>>();
export function noteRoofLaid(bot: object, cell: Cell, name: string): void {
  const host = nativeActionHost(bot);
  let laid = laidRoofs.get(host);
  if (!laid) laidRoofs.set(host, laid = new Map());
  const key = `${cell.x},${cell.y},${cell.z}`;
  laid.delete(key);
  laid.set(key, { cell: { x: cell.x, y: cell.y, z: cell.z }, name });
  while (laid.size > LAID_KEEP) laid.delete(laid.keys().next().value as string);
}
export function forgetRoofLaid(bot: object, cell: Cell): void { laidRoofs.get(nativeActionHost(bot))?.delete(`${cell.x},${cell.y},${cell.z}`); }
/** The blocks a camp laid that still stand as laid, not the roof over the feet nor the floor under the 3x3 about them. */
function ownRoofLeft(bot: object, read: BlockReader, here: Cell): Cell[] {
  const laid = laidRoofs.get(nativeActionHost(bot));
  if (!laid) return [];
  const left: Cell[] = [];
  for (const { cell, name } of laid.values()) {
    const dx = cell.x - here.x, dy = cell.y - here.y, dz = cell.z - here.z;
    if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && dy >= -1 && dy <= 3) continue;
    if (String(read(cell.x, cell.y, cell.z)?.name ?? '') === name) left.push(cell);
  }
  return left;
}

/** The roof's world as the body reads it (what a block stops, what a block can be put into). */
export function roofWorldOf(bot: any): RoofWorld {
  const read = (x: number, y: number, z: number) => { try { return bot.blockAt?.(new Vec3(x, y, z), false) ?? null; } catch { return null; } };
  return {
    solid: (x, y, z) => { const block = read(x, y, z); return block ? block.boundingBox === 'block' : null; },
    replaceable: (x, y, z) => { const block = read(x, y, z); return !!block && PLACE_REPLACEABLE.has(String(block.name)) && block.name !== 'water' && block.name !== 'lava'; },
  };
}

/** How far the body walks to a roof site. */
const SITE_RADIUS = 7;
const SITE_WALK_MS = 9_000;

/**
 * The body stands where no roof can be made (a step beside it, a plant that is not to be built over): the nearest cell within SITE_RADIUS where the plan stands and the
 * blocks carried are enough is walked to. Says where it went, or that there is none.
 */
export async function moveToRoofSite(ctx: StepContext, target: any): Promise<{ moved: boolean; text: string; cell?: Cell }> {
  const bot = ctx.bot;
  const here = feetCell(bot)!;
  const world = roofWorldOf(bot);
  const at = target.position;
  const dx = at.x - (here.x + 0.5), dz = at.z - (here.z + 0.5), length = Math.hypot(dx, dz);
  const sites = roofSites(world, here, SITE_RADIUS, length > 0.5 ? { x: dx / length, z: dz / length } : undefined, 8)
    .filter(site => site.blocks === 0 || roofBlocksHeld(bot).total >= site.blocks);
  if (!sites.length) return { moved: false, text: `半径${SITE_RADIUS}mに屋根を作れる平らな所が無い（持っている建築用ブロックで足りる所も）` };
  const navigator = bot.pathfinder;
  const previous = navigator?.movements;
  try {
    navigator?.setMovements(walkMovements(bot, false));
    for (const site of sites.slice(0, 3)) {
      const gone = await goWith(ctx, new goals.GoalBlock(site.cell.x, site.cell.y, site.cell.z), Math.min(SITE_WALK_MS, Math.max(500, ctx.deadline - Date.now())), { opened: [], leaves: 0 });
      letGo(bot);
      const now = feetCell(bot);
      if (now && now.x === site.cell.x && now.y === site.cell.y && now.z === site.cell.z && !planRoof(world, now).problems.length) {
        return { moved: true, text: `屋根を作れる所 ${cellText(now)} へ ${site.distance}m 歩いた（ブロック ${site.blocks} 個）`, cell: now };
      }
      if (gone.timedOut || gone.error) continue;
    }
  } finally { try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
  return { moved: false, text: `屋根を作れる所は半径${SITE_RADIUS}mに ${sites.length} か所あったが、歩いて着けなかった` };
}

export type CampStep = { kind: 'fight' } | { kind: 'wait' } | { kind: 'stop'; outcome: StepOutcome };

export class EndermanCamp {
  phase: 'build' | 'provoke' | 'hold' = 'build';
  plan: RoofPlan;
  block: { name: string; count: number } | null;
  laid = 0;
  angeredAt = 0;
  private cell: Cell;
  private began = Date.now();
  private tries = new Map<string, number>();
  private staredSince = 0;
  private restares = 0;
  private blindSince = 0;
  private replans = 0;
  private readonly targetId: number;
  private standing: Cell;
  private recoveryBegan = 0;
  private shift: { from: Cell; to: Cell; at: number } | null = null;
  private recoveryEnded = false;
  private recoveryBlocker: EndermanLine | null = null;
  private readonly observation: CampObservationRecord;
  private temporary = new Map<string, { cell: Cell; name: string }>();
  private centringSince = 0;
  private exit: { to: Cell; stage: 'out' | 'stare' | 'back'; at: number } | null = null;
  private exitStare = -1;
  private exitRefused: string | null = null;
  private sight: { to: Cell; steps: number; stage: 'out' | 'stare' | 'back'; at: number; centring: number; walked: boolean } | null = null;
  private sightRefused: string | null = null;
  /** The stare is counted in ms in the cone (huntEndermanStare); only the anger flag says it worked. A missed one is followed by a step sideways, STARE_TRIES in all. */
  private clock = new StareClock();
  private stareTries = 0;
  private sidesteps = 0;
  /** Exits made for a stare that missed (not for hidden eyes): they do not use up the exits ROOF_EXIT_LIMIT lets a hidden target have. */
  private sideExits = 0;
  private dugCells = 0;
  private dugNames = new Map<string, number>();
  /** One sneaking step under the roof toward an angry enderman that stopped just out of a blow's reach (end1109p02: four fights of 20-40 s at 3.5-3.9 m, no swing). */
  private reach: { from: Cell; to: Cell; at: number } | null = null;
  private reachSteps = 0;
  private reachFarSince = 0;
  /** The health under which the body does not walk out for drops: the hand's retreatHp (12 when the planner named none). */
  pickupHp = PICKUP_HP;

  constructor(private readonly ctx: StepContext, private readonly target: any) {
    const bot = ctx.bot;
    this.cell = feetCell(bot)!;
    this.standing = this.cell;
    this.targetId = target.id;
    this.plan = this.planFrom(this.cell);
    this.block = roofBlockFor(bot, this.plan.placements.length);
    if (!this.plan.placements.length) this.phase = 'provoke';
    this.observation = { targetId: this.targetId, roofCell: { ...this.cell }, afterBuild: null, latest: null, recovery: [], exits: [], sights: [],
      stareAt: null, stareEndedAt: null, angryAt: null, legsAt: null, verifiedCaps: 0, capsPlaced: 0, supportsRemoved: 0 };
    observations.set(nativeActionHost(bot), this.observation);
  }

  private worldOf(): RoofWorld { return roofWorldOf(this.ctx.bot); }
  private planFrom(cell: Cell): RoofPlan {
    const at = this.target.position;
    const dx = at.x - (cell.x + 0.5), dz = at.z - (cell.z + 0.5), length = Math.hypot(dx, dz);
    return planRoof(this.worldOf(), cell, length > 0.5 ? { x: dx / length, z: dz / length } : undefined, at, true);
  }

  /** What stops the hunt before anything is done: no site, or not enough to build with. Null when it can begin. */
  check(): { code: string; text: string; cause?: string } | null {
    const bot = this.ctx.bot;
    noteRoofHunt(nativeActionHost(bot));
    if (this.plan.problems.length) {
      return { code: 'no_site', text: `ここには屋根の穴を作れない: ${this.plan.problems.join('。')}（${cellText(this.cell)}。平らな床の上か、2 マスの高さの所へ動いてから）` };
    }
    const need = this.plan.placements.length;
    const held = roofBlocksHeld(bot);
    if (need > 0 && held.total < need) {
      const kinds = held.kinds.map(kind => `${kind.name}×${kind.count}`).join('・');
      // end1109p10: this line led with the kinds the roof takes and was cut at 160 before the cells to dig (「ここから手の届く warp…」) every time.
      // The shortage is the root cause (kept whole); the way on (the cells, her own left roofs first) leads the text, the kinds come last.
      const way = netherrackNear(bot, need - held.total).replace(/^。/u, '');
      return {
        code: 'missing_item',
        cause: `屋根に建築用ブロックが ${need} 個要る。あと ${need - held.total} 個（持っているのは${kinds ? ` ${kinds}` : ' なし'}）`,
        text: `${way ? `${way}。` : ''}種類は混ぜてよい（丸石・ネザーラック・ナイリウム・wart ブロック・幹・板など。黒曜石は使わない）`,
      };
    }
    if (String(bot.inventory?.slots?.[5]?.name ?? '') === 'carved_pumpkin') {
      return { code: 'pumpkin', text: 'くり抜きかぼちゃを被っているとエンダーマンは怒らない（外してから）' };
    }
    return null;
  }

  /** The cells still to lay, in the plan's order. Once all nine caps stand, supports are only for removal. */
  private remaining(): Cell[] {
    const bot = this.ctx.bot;
    const capsComplete = this.capsStanding() === 9;
    return this.plan.placements.filter(c => {
      if (capsComplete && this.plan.supports.some(s => s.x === c.x && s.y === c.y && s.z === c.z)) return false;
      const block = bot.blockAt?.(new Vec3(c.x, c.y, c.z), false);
      return !block || block.boundingBox !== 'block';
    });
  }

  /** The look held off the target's eyes by the body's gaze guard is let go for that one enderman while the hand stares (a short lease that ends by itself), and put back.
   * False: refused (the End with a living dragon), so the hand must not stare. */
  private guard(on: boolean): boolean {
    // The target and any other enderman whose cone lies across the line to it (one pushed the look off #13993 on 11/29), three at most.
    if (!on) return suspendGaze(this.ctx.bot, 'camp', gazeLeaseIds(this.ctx.bot, this.targetId));
    resumeGaze(this.ctx.bot, 'camp');
    return true;
  }
  /** Sample the clock: is the look in the cone now (the game's own test, the body's yaw and pitch, standing eyes), and is it angry. */
  private stareSample(live: any, now: number): 'angry' | 'missed' | 'keep' {
    const bot = this.ctx.bot, p = bot.entity.position;
    const look = inCone(new Vec3(p.x, p.y + 1.62, p.z), bot.entity.yaw, bot.entity.pitch, live.position);
    return this.clock.sample(now, look, this.angeredAt > 0 || endermanAngry(bot.registry, live));
  }
  private stareDone(): boolean { return this.clock.missed; }
  /** The body stands under the finished roof (the nine caps up, a roof interior cell): nothing gets at it from above and the roof is what keeps an angry enderman off. */
  insideRoof(): boolean {
    if (this.phase === 'build') return false;
    const feet = feetCell(this.ctx.bot);
    if (!feet || Math.abs(feet.x - this.cell.x) > 1 || Math.abs(feet.z - this.cell.z) > 1 || feet.y !== this.cell.y) return false;
    try { return this.capsStanding() === 9 && roofInterior(bodyReader(this.ctx.bot), this.cell, feet); } catch { return false; }
  }
  /** Back to the roof's centre (an exit, a walk out, or a push left the body outside it): the walk of HOME_WALK_MS and more, no dig, no block laid. True when under the roof. */
  async goHome(ms = HOME_WALK_MS + 2_000): Promise<boolean> {
    if (this.insideRoof()) return true;
    this.stopShift(); this.stopReach(); this.stopExit(); this.stopSight(); this.guard(true);
    if (this.phase === 'build' || this.capsStanding() !== 9) return false;
    await walkTo(this.ctx, this.cell, ms, true);
    return this.insideRoof();
  }
  /** Put everything back (the hand's end). */
  release(): void { this.stopShift(); this.stopReach(); this.stopExit(); this.stopSight(); this.guard(true); }

  private stopReach(): void {
    if (!this.reach) return;
    for (const name of ['forward', 'sneak']) { try { this.ctx.bot.setControlState(name, false); } catch { /* lease ended */ } }
    this.reach = null;
  }

  /**
   * hold: an angry target that stays just out of a blow's reach (past REACH_M, within REACH_FAR_M) for REACH_WAIT_MS is met with one straight, sneaking
   * step to the neighbouring roof cell from which its legs are struck: the cell is under the same cap (roofInteriorStep), so the step never leaves the
   * roof. At most REACH_STEPS a hand. Null: nothing to do here (the fight goes on).
   */
  private stepToReach(live: any, now: number, box: number, angry: boolean): CampStep | null {
    const bot = this.ctx.bot, read = bodyReader(bot);
    if (this.reach) {
      const p = bot.entity.position, { from, to } = this.reach, alongX = from.x !== to.x;
      const along = alongX ? p.x : p.z, across = alongX ? p.z : p.x, b = (alongX ? to.x : to.z) + 0.5;
      const feet = feetCell(bot);
      if (now - this.reach.at >= RECOVERY_STEP_MS || reflexHeld(bot) || bot.entity.onGround !== true || Math.abs(p.y - from.y) > 0.1
        || Math.abs(across - ((alongX ? from.z : from.x) + 0.5)) > 0.2 || !roofInteriorStep(read, this.cell, from, to)) {
        this.stopReach(); this.reachSteps = REACH_STEPS;
        if (feet && [from, to].some(c => c.x === feet.x && c.y === feet.y && c.z === feet.z)) { this.standing = feet; return null; }
        return this.failure('roof_failed', 'moved', '屋根内で相手へ 1 歩寄る途中に道から外れた', feet ?? this.cell);
      }
      if (Math.abs(along - b) < 0.12) { this.stopReach(); this.standing = to; return null; }
      try { void Promise.resolve(bot.lookAt(new Vec3(to.x + 0.5, p.y + 1.62, to.z + 0.5), true)).catch(() => undefined); } catch { /* the next tick ends it */ }
      const dx = to.x + 0.5 - p.x, dz = to.z + 0.5 - p.z;
      const dot = (-Math.sin(bot.entity.yaw) * dx - Math.cos(bot.entity.yaw) * dz) / Math.hypot(dx, dz);
      bot.setControlState('sprint', false); bot.setControlState('jump', false);
      bot.setControlState('sneak', true); bot.setControlState('forward', dot > 0.98);
      return { kind: 'wait' };
    }
    if (!angry || box <= REACH_M || box > REACH_FAR_M || this.reachSteps >= REACH_STEPS || this.strikePoint(live)) { this.reachFarSince = 0; return null; }
    this.reachFarSince ||= now;
    if (now - this.reachFarSince < REACH_WAIT_MS) return null;
    const from = this.standing, p = bot.entity.position;
    if (Math.abs(p.x - (from.x + 0.5)) > 0.2 || Math.abs(p.z - (from.z + 0.5)) > 0.2) return null;
    let best: { to: Cell; d: number } | null = null;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const to = { x: from.x + dx, y: from.y, z: from.z + dz };
      if (!roofInteriorStep(read, this.cell, from, to) || this.shiftOccupied(to)) continue;
      const at = new Vec3(to.x + 0.5, to.y, to.z + 0.5);
      if (!endermanStrikePoint(read, at, live.position, ENDERMAN_ANGRY_STRIKE_HEIGHTS)) continue;
      const d = Math.hypot(live.position.x - at.x, live.position.z - at.z);
      if (!best || d < best.d) best = { to, d };
    }
    this.reachSteps++;
    if (!best) return null;
    this.reach = { from: { ...from }, to: best.to, at: now };
    this.guard(true);
    return { kind: 'wait' };
  }

  /** Keep centring inside this single known cell. An angry target never authorizes movement out of the protected centre. */
  private async centre(now: number, angry: boolean): Promise<CampStep | null> {
    const bot = this.ctx.bot, p = bot.entity.position, c = this.standing;
    if (atRoofCentre(p, c)) { this.centringSince = 0; return null; }
    if (angry || this.angeredAt || bot.entity.onGround !== true || Math.abs(p.y - c.y) > 0.1
      || Math.floor(p.x) !== c.x || Math.floor(p.z) !== c.z || (this.centringSince && now - this.centringSince > 2_000)) {
      return this.failure('roof_failed', 'moved', '屋根中央の各軸±0.2mに留まれない。場所・対象を選び直す', feetCell(bot) ?? c);
    }
    this.centringSince ||= now;
    this.guard(true);
    const turn = await guard(this.ctx, Promise.resolve(bot.lookAt(new Vec3(c.x + 0.5, p.y + 1.62, c.z + 0.5), true)), 300);
    if (!turn || reflexHeld(bot)) return this.failure('roof_failed', 'moved', '屋根中央へ向き直れなかった', c);
    try {
      bot.setControlState('sprint', false); bot.setControlState('jump', false);
      bot.setControlState('sneak', true); bot.setControlState('forward', true);
      await wait(this.ctx, 50);
    } finally {
      for (const name of ['forward', 'sneak']) { try { bot.setControlState(name, false); } catch { /* lease ended */ } }
    }
    return { kind: 'wait' };
  }

  private capsStanding(): number {
    const world = this.worldOf(); let count = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (world.solid(this.cell.x + dx, this.cell.y + 2, this.cell.z + dz) === true) count++;
    this.observation.verifiedCaps = count;
    return count;
  }

  private async legs(live: any, now: number): Promise<void> {
    this.guard(true);
    this.observation.stareEndedAt ??= this.observation.stareAt === null ? null : now;
    const turned = await guard(this.ctx, Promise.resolve(this.ctx.bot.lookAt(live.position.offset(0, ENDERMAN_LEGS, 0), true)), 300);
    if (turned) this.observation.legsAt ??= now;
  }

  /** Building, with not one cap laid and no standing roof to use (the plan has placements) and no temporary pillar up: there is no roof whose centre the body should stand at. */
  private noRoofYet(): boolean { return this.phase === 'build' && this.laid === 0 && this.plan.placements.length > 0 && this.temporary.size === 0; }

  /** Rechecked by fight after turning, since the same target may teleport during the turn. */
  strikePoint(live: any): Vec3 | null {
    // 11/30 fix 8 (7th run, 21:28:21 to 27): `advance` hands a close angry enderman to the fight before any roof is laid, but the strike needed the roof's centre (±0.2 m): the body stood
    // beside it, 0.4 to 1.7 m from the enderman that was hitting it, struck nothing for 6.45 s and gave the enderman up as "did not come". With no roof laid and none standing there is no centre to be at.
    // The reach, the eye-contact and the legs' height tests (`endermanStrikePoint`) are as before; with a roof (laid or standing) the strike is from its centre as before.
    if (!this.noRoofYet() && !atRoofCentre(this.ctx.bot.entity.position, this.standing)) return null;
    const angry = !!this.angeredAt || endermanAngry(this.ctx.bot.registry, live);
    return endermanStrikePoint(bodyReader(this.ctx.bot), this.ctx.bot.entity.position, live.position, angry ? ENDERMAN_ANGRY_STRIKE_HEIGHTS : undefined);
  }

  /** The roof and the anger, as the line tells them. */
  describe(angry: boolean): string {
    const roof = this.plan.placements.length ? `屋根 ${this.laid}/${this.plan.placements.length}` : '屋根は既にある';
    const verified = this.observation.verifiedCaps === 9 ? `・天井9/9・仮柱撤去 ${this.observation.supportsRemoved}` : '';
    const shifts = this.observation.recovery;
    const exits = this.observation.exits;
    const exitResult = { moving: '外へ移動中', staring: '注視中', returning: '中央へ戻り中', returned: '中央へ戻った', stopped: '中断' };
    return `${roof}・${this.angeredAt ? '怒らせた' : angry ? '怒っている' : '怒っていない'}${verified}${shifts.length ? `・屋根内の微動 ${shifts.length}/${RECOVERY_LIMIT}（${shifts[shifts.length - 1].result}）` : ''}${exits.length ? `・屋根外の注視 ${exits.length}/${ROOF_EXIT_LIMIT}（${exitResult[exits[exits.length - 1].result]}）` : ''}${this.sightWords()}${this.dugWords()}`;
  }

  private observe(live: any, now: number): CampObservation {
    const bot = this.ctx.bot;
    const position = bot.entity.position;
    const view = { ...endermanView(bodyReader(bot), position, live.position), position: { x: position.x, y: position.y, z: position.z },
      targetPosition: { x: live.position.x, y: live.position.y, z: live.position.z },
      targetId: this.targetId, phase: this.phase, at: now };
    this.observation.latest = view;
    if (atRoofCentre(position, this.cell)) this.observation.afterBuild ??= view;
    return view;
  }

  private stopShift(): void {
    if (!this.shift) return;
    for (const name of ['forward', 'sneak']) { try { this.ctx.bot.setControlState(name, false); } catch { /* release even after cancellation */ } }
    const last = this.observation.recovery[this.observation.recovery.length - 1];
    if (last?.result === 'moving') last.result = 'stopped';
    this.shift = null;
  }

  private shiftOccupied(to: Cell): boolean {
    const bot = this.ctx.bot;
    return roofCellOccupied(Object.values(bot.entities ?? {}), bot.entity.id, to);
  }

  private stopExitMotion(): void {
    for (const name of ['forward', 'sneak']) { try { this.ctx.bot.setControlState(name, false); } catch { /* lease ended */ } }
  }

  private stopExit(): void {
    if (!this.exit) return;
    this.stopExitMotion();
    const last = this.observation.exits[this.observation.exits.length - 1];
    if (last.result !== 'returned') last.result = 'stopped';
    this.exit = null;
  }

  private exitOccupied(to: Cell, destination: Cell): boolean {
    const p = this.ctx.bot.entity.position, alongX = to.x !== this.cell.x;
    const start = Math.floor(alongX ? p.x : p.z), end = alongX ? destination.x : destination.z;
    for (let i = 0; i <= 2; i++) {
      const c = { x: this.cell.x + (to.x - this.cell.x) * i / 2, y: this.cell.y, z: this.cell.z + (to.z - this.cell.z) * i / 2 };
      const along = alongX ? c.x : c.z;
      if (along >= Math.min(start, end) && along <= Math.max(start, end) && this.shiftOccupied(c)) return true;
    }
    return false;
  }

  /**
   * Whether the step out from under the roof may be taken and, when not, why in words for the stop (end1108h29: about eight not_visible stops all read
   * 屋根外の注視 0/2 and nothing said why the step was never tried). why null with no `to`: the eyes are already clear.
   */
  private exitRefusal(live: any, view: CampObservation): { why: string | null; to?: Cell } {
    if (this.angeredAt) return { why: '怒らせた後' };
    if (this.observation.stareEndedAt !== null) return { why: '注視は済んだ' };
    if (this.exitStare === this.restares) return { why: 'この注視では出た後' };
    if (this.observation.exits.length >= ROOF_EXIT_LIMIT + this.sideExits) return { why: '回数の上限' };
    if (!atRoofCentre(this.ctx.bot.entity.position, this.cell)) return { why: '屋根の中央にいない' };
    if (view.eyes.clear) return { why: null };
    const read = bodyReader(this.ctx.bot);
    const to = roofExitForSight(read, this.cell, live.position, view.eyes, c => this.shiftOccupied(c))[0];
    if (!to) {
      const anchor = this.cell;
      const cap = view.eyes.between.some(({ at }) => at.y === anchor.y + 2 && Math.abs(at.x - anchor.x) <= 1 && Math.abs(at.z - anchor.z) <= 1);
      const terrain = view.eyes.between.some(({ at }) => Math.abs(at.x - anchor.x) > 2 || Math.abs(at.z - anchor.z) > 2);
      if (!cap && !terrain) return { why: '線を塞ぐのは屋根の脚か 2 マス内の物で、外へ一歩出ても変わらない' };
      const steps = [[2, 0], [-2, 0], [0, 2], [0, -2]].map(([x, z]) => ({ x: anchor.x + x, y: anchor.y, z: anchor.z + z }));
      const walkable = steps.filter(c => roofExitStep(read, anchor, c));
      if (!walkable.length) return { why: '4 方向の 2 マス先に、平らな床と空いた通り道が無い' };
      const seeing = walkable.filter(c => endermanLine(read, { x: c.x + 0.5, y: c.y, z: c.z + 0.5 }, live.position, ENDERMAN_EYE).clear);
      if (!seeing.length) return { why: `出られる ${walkable.length} 方向のどこからも目が見えない` };
      return { why: '出口の通り道に別の生き物' };
    }
    // Out from under the roof only while the way back is shorter than any coming (Codex's pre-deploy review 5, 11/5): the target at least EXIT_MIN_GAP off
    // the exit cell, and no other enderman or hostile already near it.
    const exitAt = new Vec3(to.x + 0.5, to.y, to.z + 0.5);
    if (live.position.distanceTo(exitAt) < EXIT_MIN_GAP) return { why: `対象が出口から ${EXIT_MIN_GAP}m 内` };
    // The way back is sneaked (two cells, about 1.5 s): the target must be that much farther from the roof than it walks in that time and the margin.
    if (!goOutOk(2, Math.hypot(live.position.x - (this.cell.x + 0.5), live.position.z - (this.cell.z + 0.5)), SNEAK_SPEED)) return { why: `忍び足で戻る間に着かれる（対象が屋根から ${Math.round(Math.hypot(live.position.x - (this.cell.x + 0.5), live.position.z - (this.cell.z + 0.5)))}m）` };
    const bot = this.ctx.bot;
    if ((Object.values(bot.entities ?? {}) as any[]).some(e => e && e.id !== this.targetId && e !== bot.entity && e.position && e.isValid !== false
      && (e.name === 'enderman' || isHostileEntity(e, bot)) && e.position.distanceTo(exitAt) < EXIT_CLEAR)) return { why: `出口の ${EXIT_CLEAR}m 内に別の敵` };
    return { why: null, to };
  }

  /** Before confirmed anger, a clear exit ray may go round a cap or terrain hiding this same target. */
  private startExit(live: any, view: CampObservation, now: number): boolean {
    const refusal = this.exitRefusal(live, view);
    if (refusal.why !== null || !refusal.to) { this.exitRefused = refusal.why; return false; }
    this.exitRefused = null;
    const to = refusal.to;
    this.exitStare = this.restares;
    this.exit = { to, stage: 'out', at: now };
    this.observation.exits.push({ from: { ...this.cell }, to, at: now, result: 'moving', reason: null });
    return true;
  }

  /**
   * A stare that missed (700 ms in the cone, no anger): the step sideways. A roof's own cells are never a place to stand but the centre (roofInterior wants a cap
   * over each of the nine cells round it), so the step is the two-cell exit that turns the look most: out, a new stare there, and back (the exit's own distances
   * and the way back's time, goOutOk: the run back is 1 s shorter than the enderman's way in). False: none is safe, and the stare is made again from here.
   */
  private startSideExit(live: any, now: number): boolean {
    if (this.angeredAt || this.exit || this.sight || this.shift || this.reach) return false;
    if (!atRoofCentre(this.ctx.bot.entity.position, this.cell)) return false;
    const read = bodyReader(this.ctx.bot), here = Math.atan2(live.position.z - (this.cell.z + 0.5), live.position.x - (this.cell.x + 0.5));
    const side = (c: Cell) => Math.abs(Math.sin(Math.atan2(c.z - this.cell.z, c.x - this.cell.x) - here));
    const to = roofExitCandidates(read, this.cell, live.position).filter(c => !this.exitOccupied(c, c)).sort((a, b) => side(b) - side(a))[0];
    if (!to) return false;
    const at = new Vec3(to.x + 0.5, to.y, to.z + 0.5);
    if (live.position.distanceTo(at) < EXIT_MIN_GAP) return false;
    if (!goOutOk(2, Math.hypot(live.position.x - (this.cell.x + 0.5), live.position.z - (this.cell.z + 0.5)), SNEAK_SPEED)) return false;
    const bot = this.ctx.bot;
    if ((Object.values(bot.entities ?? {}) as any[]).some(e => e && e.id !== this.targetId && e !== bot.entity && e.position && e.isValid !== false
      && (e.name === 'enderman' || isHostileEntity(e, bot)) && e.position.distanceTo(at) < EXIT_CLEAR)) return false;
    this.sideExits++;
    this.blindSince = now;
    this.restares++; this.exitStare = this.restares;
    this.exit = { to, stage: 'out', at: now };
    this.observation.exits.push({ from: { ...this.cell }, to, at: now, result: 'moving', reason: null });
    return true;
  }

  private async returnFromExit(live: any, now: number, reason: 'angry' | 'stared' | 'not_visible' | 'near'): Promise<void> {
    if (!this.exit || this.exit.stage === 'back') return;
    this.stopExitMotion();
    this.exit.stage = 'back'; this.exit.at = now;
    const last = this.observation.exits[this.observation.exits.length - 1];
    last.result = 'returning'; last.reason = reason;
    await this.legs(live, now);
  }

  /** Out, a short stationary stare, then the same straight corridor back. Combat is withheld until the original centre is verified. */
  private async advanceExit(live: any, now: number): Promise<CampStep | null> {
    try { return await this.stepExit(live, now); }
    catch { return this.exitStuck('屋根外の注視から中央へ戻る操作を続けられなかった'); }
  }

  /**
   * The straight way back is gone (pushed off it, something in it, the step ran out): the roof centre is walked to once by the walk (no dig, no block laid,
   * HOME_WALK_MS) before the hand stops; an angry enderman is not waited out in the open (Codex's pre-deploy review 5, 11/5). Null: home again, the camp goes on.
   */
  private async exitStuck(text: string): Promise<CampStep | null> {
    const bot = this.ctx.bot, last = this.observation.exits[this.observation.exits.length - 1];
    this.stopExitMotion(); this.guard(true);
    if (!reflexHeld(bot) && !this.ctx.stop.aborted && Date.now() + 500 < this.ctx.deadline) {
      const navigator = bot.pathfinder, previous = navigator?.movements;
      try {
        navigator?.setMovements(walkMovements(bot, false));
        await goWith(this.ctx, new goals.GoalBlock(this.cell.x, this.cell.y, this.cell.z), Math.min(HOME_WALK_MS, Math.max(500, this.ctx.deadline - Date.now())), { opened: [], leaves: 0 });
      } catch { /* judged by where the feet are */ }
      finally { letGo(bot); try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
      const feet = feetCell(bot);
      if (feet && feet.x === this.cell.x && feet.y === this.cell.y && feet.z === this.cell.z) {
        if (last) { last.result = 'returned'; last.homeWalk = 'arrived'; }
        this.stopExit(); this.standing = this.cell;
        return null;
      }
    }
    if (last) last.homeWalk = 'failed';
    return this.failure('roof_failed', 'moved', `${text}。屋根の中央 ${cellText(this.cell)} へ歩いても戻れなかった`, feetCell(bot) ?? this.cell);
  }

  private async stepExit(live: any, now: number): Promise<CampStep | null> {
    const exit = this.exit;
    if (!exit) return null;
    const bot = this.ctx.bot, p = bot.entity.position;
    if (this.angeredAt) await this.returnFromExit(live, now, 'angry');
    // The target coming near while the body is out: back at once, angry or not (the way back takes about 1.5 s).
    else if (exit.stage !== 'back' && live.position.distanceTo(p) < EXIT_ABORT) await this.returnFromExit(live, now, 'near');
    if (exit.stage === 'out' && (now - exit.at >= ROOF_EXIT_STEP_MS || now - this.blindSince > SIGHT_MS)) {
      await this.returnFromExit(live, now, 'not_visible');
    }
    const alongX = exit.to.x !== this.cell.x;
    const along = alongX ? p.x : p.z, across = alongX ? p.z : p.x;
    const a = (alongX ? this.cell.x : this.cell.z) + 0.5, b = (alongX ? exit.to.x : exit.to.z) + 0.5;
    let destination = exit.stage === 'back' ? this.cell : exit.to;
    if (reflexHeld(bot) || bot.entity.onGround !== true || Math.abs(p.y - this.cell.y) > 0.1
      || along < Math.min(a, b) - 0.15 || along > Math.max(a, b) + 0.15
      || Math.abs(across - ((alongX ? this.cell.z : this.cell.x) + 0.5)) > 0.2
      || !roofExitStep(bodyReader(bot), this.cell, exit.to) || this.exitOccupied(exit.to, destination)) {
      return this.exitStuck('屋根外の注視から中央へ戻る平らな道・立ち位置を確認できない');
    }
    if (exit.stage === 'back' && atRoofCentre(p, this.cell)) {
      this.observation.exits[this.observation.exits.length - 1].result = 'returned';
      this.stopExit(); this.standing = this.cell;
      // Only an interrupted stare gets the already bounded retry. A completed stare is never repeated.
      if (!this.angeredAt && this.staredSince && this.observation.stareEndedAt !== null
        && !this.stareDone() && this.restares < 1) {
        this.restares++; this.staredSince = 0; this.observation.stareEndedAt = null;
      } else if (!this.angeredAt && this.staredSince && this.stareDone()) {
        // A finished stare from outside that did not anger it is one try spent; another go out is allowed (STARE_TRIES in all).
        this.stareTries++; this.restares++; this.clock.reset(); this.staredSince = 0; this.observation.stareEndedAt = null;
      }
      this.observe(live, now);
      return null;
    }
    if (exit.stage === 'out' && atRoofCentre(p, exit.to)) {
      this.stopExitMotion(); exit.stage = 'stare';
      this.observation.exits[this.observation.exits.length - 1].result = 'staring';
    }
    if (exit.stage === 'stare') {
      const view = this.observe(live, now);
      if (!view.eyes.clear || now - this.blindSince > SIGHT_MS) await this.returnFromExit(live, now, 'not_visible');
      else if (this.staredSince && this.stareDone()) await this.returnFromExit(live, now, 'stared');
      else {
        if (!this.guard(false)) { await this.returnFromExit(live, now, 'not_visible'); return { kind: 'wait' }; }
        this.staredSince ||= now; this.observation.stareAt ??= now;
        let stay = true;
        try {
          const turned = await guard(this.ctx, Promise.resolve(bot.lookAt(live.position.offset(0, ENDERMAN_EYE, 0), true)), 300);
          this.stareSample(live, now);
          // The stare that reaches STARE_CONE_MS is over at once: the way back begins in this same step (as the check at its top does).
          if (this.stareDone()) { await this.returnFromExit(live, now, 'stared'); stay = false; }
          else if (!turned) await this.returnFromExit(live, now, 'not_visible');
        }
        catch { await this.returnFromExit(live, now, 'not_visible'); }
        if (stay) return { kind: 'wait' };
      }
    }
    destination = exit.stage === 'back' ? this.cell : exit.to;
    if (now - exit.at >= ROOF_EXIT_STEP_MS) return this.exitStuck('屋根外の注視の一歩を終えて中央へ戻れなかった');
    this.guard(true);
    this.stopExitMotion();
    const turned = await guard(this.ctx, Promise.resolve(bot.lookAt(new Vec3(destination.x + 0.5, p.y + 1.62, destination.z + 0.5), true)), 300);
    if (!turned || reflexHeld(bot) || this.ctx.stop.aborted || Date.now() >= this.ctx.deadline
      || !roofExitStep(bodyReader(bot), this.cell, exit.to) || this.exitOccupied(exit.to, destination)) return this.exitStuck('屋根外の注視から中央へ向き直れなかったか、戻る道が変わった');
    if (exit.stage === 'out' && endermanAngry(bot.registry, live)) {
      await this.returnFromExit(live, now, 'angry');
      return { kind: 'wait' };
    }
    bot.setControlState('sprint', false); bot.setControlState('jump', false);
    bot.setControlState('sneak', true); bot.setControlState('forward', true);
    return { kind: 'wait' };
  }

  private sightWords(): string {
    const sights = this.observation.sights;
    if (!sights.length) return '';
    const last = sights[sights.length - 1];
    const result = { moving: '歩いて出ている途中', staring: '目を見ている途中', returning: '屋根へ戻る途中', returned: '屋根の中央へ戻った', stopped: '中断' }[last.result];
    const why = { angry: '怒った', stared: '目を見終えた', not_visible: '目が見えなくなった', near: '相手が近づいた', not_reached: '着けなかった' };
    return `・目の見える所へ歩いて睨む ${sights.length}/${SIGHT_TRIPS}（${last.steps} マス先・${last.reason ? `${why[last.reason]}・` : ''}${result}）`;
  }

  /** Whether the walk out to a stand that sees the eyes may be taken (SIGHT_STAND_STEPS) and, when not, why in plain words. */
  private sightRefusal(live: any, view: CampObservation): { why: string | null; stand?: { cell: Cell; steps: number } } {
    const bot = this.ctx.bot;
    if (this.angeredAt) return { why: '怒らせた後' };
    if (this.exit || this.shift || this.reach) return { why: '屋根の中で動いている途中' };
    if (sightTripsOf(bot, this.targetId) >= SIGHT_TRIPS) return { why: `この個体へは ${SIGHT_TRIPS} 回歩いて出た後` };
    if (!bot.pathfinder?.setGoal) return { why: '歩く道具が無い' };
    if (!atRoofCentre(bot.entity.position, this.cell)) return { why: '屋根の中央にいない' };
    if (view.eyes.clear) return { why: '目は屋根の下から見えている' };
    const read = bodyReader(bot), all = Object.values(bot.entities ?? {});
    const free = (c: Cell) => !roofCellOccupied(all, bot.entity.id, c);
    const fromRoof = Math.hypot(live.position.x - (this.cell.x + 0.5), live.position.z - (this.cell.z + 0.5));
    // Out only when the run back (stand to the roof) is 1 s shorter than the time the enderman takes to come (it jumps to 16 m first when farther), at most 15 m out.
    const stand = sightStand(read, this.cell, live.position, SIGHT_STAND_STEPS, c => free(c) && sightStandClear(bot, this.targetId, live.position, c)
      && goOutOk(Math.hypot(c.x - this.cell.x, c.z - this.cell.z) + 1, fromRoof));
    if (stand) return { why: null, stand };
    if (!sightStand(read, this.cell, live.position, SIGHT_STAND_STEPS, free)) return { why: `歩いて ${SIGHT_STAND_STEPS} マス内に目の見える立ち位置が無い` };
    return { why: `目の見える立ち位置はあるが、相手がそこから ${EXIT_MIN_GAP}m 内か、${EXIT_CLEAR}m 内に別の敵がいる` };
  }

  private startSight(live: any, view: CampObservation, now: number): boolean {
    const refusal = this.sightRefusal(live, view);
    if (refusal.why !== null || !refusal.stand) { this.sightRefused = refusal.why; return false; }
    this.sightRefused = null;
    const { cell: to, steps } = refusal.stand;
    countSightTrip(this.ctx.bot, this.targetId);
    // A fresh stare at the stand: a cut or finished one under the roof does not hold this one back.
    this.staredSince = 0; this.observation.stareEndedAt = null;
    this.sight = { to, steps, stage: 'out', at: now, centring: 0, walked: false };
    huntStage(this.ctx.bot, '目の見える所へ歩いて出る', `対象 #${this.targetId}・${steps} マス先`);
    this.observation.sights.push({ from: { ...this.cell }, to, steps, at: now, result: 'moving', reason: null });
    this.guard(true);
    this.sightGoal(to, false);
    return true;
  }

  private sightPrevious: any = undefined;
  /** The walk's goal (no dig, a drop of one at most, no block laid), or none. */
  private sightGoal(to: Cell | null, sprint: boolean): void {
    const bot = this.ctx.bot, navigator = bot.pathfinder;
    if (!navigator) return;
    if (!to) { try { navigator.setGoal(null); } catch { /* stopped */ } return; }
    try {
      if (this.sightPrevious === undefined) this.sightPrevious = navigator.movements ?? null;
      const movements = walkMovements(bot, sprint);
      movements.canDig = false; movements.maxDropDown = 2;
      navigator.setMovements(movements);
    } catch { /* the goal with the movements it has */ }
    try { navigator.setGoal(new goals.GoalBlock(to.x, to.y, to.z), false); } catch { /* the next tick judges by the feet */ }
  }

  private stopSight(): void {
    if (!this.sight) return;
    this.sightGoal(null, false);
    try { if (this.sightPrevious) this.ctx.bot.pathfinder?.setMovements(this.sightPrevious); } catch { /* kept */ }
    this.sightPrevious = undefined;
    for (const name of ['forward', 'sneak', 'sprint']) { try { this.ctx.bot.setControlState(name, false); } catch { /* lease ended */ } }
    const last = this.observation.sights[this.observation.sights.length - 1];
    if (last && last.result !== 'returned') last.result = 'stopped';
    this.sight = null;
  }

  private async advanceSight(live: any, now: number): Promise<CampStep | null> {
    try { return await this.stepSight(live, now); }
    catch { return this.sightStuck('目の見える所から屋根の中央へ戻る操作を続けられなかった'); }
  }

  /** Out to the stand, a stare until angry or STARE_CONE_MS in the cone, then a run back to the centre. Null: home again at the centre, the camp goes on. */
  private async stepSight(live: any, now: number): Promise<CampStep | null> {
    const sight = this.sight;
    if (!sight) return null;
    const bot = this.ctx.bot, p = bot.entity.position, last = this.observation.sights[this.observation.sights.length - 1];
    const same = (a: Cell | null, b: Cell) => !!a && a.x === b.x && a.y === b.y && a.z === b.z;
    const back = (reason: NonNullable<typeof last.reason>) => {
      if (sight.stage === 'back') return;
      sight.stage = 'back'; sight.at = now; sight.centring = 0;
      last.result = 'returning'; last.reason = reason;
      huntStage(bot, '屋根の中央へ走って戻る', `対象 #${this.targetId}・理由 ${reason}`);
      this.guard(true);
      this.sightGoal(this.cell, true);
    };
    if (sight.stage !== 'back') {
      if (this.angeredAt || endermanAngry(bot.registry, live)) back('angry');
      // The target coming near while the body is out: back at once, angry or not.
      else if (live.position.distanceTo(p) < EXIT_ABORT) back('near');
    }
    const feet = feetCell(bot);
    if (sight.stage === 'out') {
      if (same(feet, sight.to) && bot.entity.onGround === true) {
        this.sightGoal(null, false);
        sight.stage = 'stare'; sight.at = now; last.result = 'staring';
        huntStage(bot, '歩いて出た先で睨む', `対象 #${this.targetId}`);
      } else if (now - sight.at > SIGHT_OUT_BASE_MS + sight.steps * SIGHT_STEP_MS
        || (feet && Math.hypot(feet.x - this.cell.x, feet.z - this.cell.z) > SIGHT_STAND_STEPS + 3)) back('not_reached');
      else return { kind: 'wait' };
    }
    if (sight.stage === 'stare') {
      const view = this.observe(live, now);
      if (!view.eyes.clear) back('not_visible');
      else if (this.staredSince && this.stareDone()) back('stared');
      else if (now - sight.at > SIGHT_STARE_CAP_MS || !this.guard(false)) back('not_visible');
      else {
        this.staredSince ||= now; this.observation.stareAt ??= now;
        try { await guard(this.ctx, Promise.resolve(bot.lookAt(live.position.offset(0, ENDERMAN_EYE, 0), true)), 300); } catch { /* the next tick */ }
        this.stareSample(live, now);
        if (!this.stareDone()) return { kind: 'wait' };
        back('stared');
      }
    }
    // Back: the walk to the centre's cell, then a short sneak onto its centre (the hold needs ±0.2 m).
    const homeFeet = feetCell(bot);
    if (same(homeFeet, this.cell) && bot.entity.onGround === true) {
      const p = bot.entity.position;
      if (atRoofCentre(p, this.cell)) return this.sightHome(live, now);
      this.sightGoal(null, false);
      sight.centring ||= now;
      if (now - sight.centring > 1_500) return this.sightStuck('屋根の中央の±0.2m に戻れなかった');
      const c = this.cell;
      const turned = await guard(this.ctx, Promise.resolve(bot.lookAt(new Vec3(c.x + 0.5, p.y + 1.62, c.z + 0.5), true)), 300);
      if (!turned) return this.sightStuck('屋根の中央へ向き直れなかった');
      bot.setControlState('sprint', false); bot.setControlState('jump', false);
      bot.setControlState('sneak', true); bot.setControlState('forward', true);
      return { kind: 'wait' };
    }
    if (now - sight.at > SIGHT_BACK_MS) return this.sightStuck('目の見える所から屋根の中央へ走って戻れなかった');
    return { kind: 'wait' };
  }

  private sightHome(live: any, now: number): null {
    const last = this.observation.sights[this.observation.sights.length - 1];
    last.result = 'returned';
    const stared = last.reason === 'stared' && !!this.staredSince;
    this.stopSight(); this.standing = this.cell;
    if (!this.angeredAt) {
      // A stare that did not anger it counts as one try; the stares from here start their time again (a cut one is not a try).
      if (stared) this.stareTries++;
      this.clock.reset(); this.staredSince = 0; this.observation.stareEndedAt = null;
    }
    this.observe(live, now);
    return null;
  }

  /** The run back failed: the centre is walked to once (no dig, no block laid) before the hand stops, as the exit's way back. */
  private async sightStuck(text: string): Promise<CampStep | null> {
    const bot = this.ctx.bot, sight = this.sight, last = this.observation.sights[this.observation.sights.length - 1];
    this.sightGoal(null, false);
    for (const name of ['forward', 'sneak', 'sprint']) { try { bot.setControlState(name, false); } catch { /* lease ended */ } }
    this.guard(true);
    if (sight && !sight.walked && !reflexHeld(bot) && !this.ctx.stop.aborted && Date.now() + 500 < this.ctx.deadline) {
      sight.walked = true;
      if (await walkTo(this.ctx, this.cell, HOME_WALK_MS, true)) {
        if (last) last.homeWalk = 'arrived';
        sight.stage = 'back'; sight.at = Date.now(); sight.centring = 0;
        return { kind: 'wait' };
      }
    }
    if (last) last.homeWalk = 'failed';
    return this.failure('roof_failed', 'moved', `${text}。屋根の中央 ${cellText(this.cell)} へ歩いても戻れなかった`, feetCell(bot) ?? this.cell);
  }

  /**
   * The blocks to dig (nearest the body first, at most OPEN_LINE_STEP) so that a line from the eye to a point on an angry target's body within reach
   * comes clear, or null when none can be opened so (the owner, 11/29: "an angry enderman, a block between us, and no blow; dig the block").
   * Never the roof's caps (feet+2 over the 3x3) nor any cell of its plan (legs and supports), never the floor or below (no fall made), never a
   * block beside lava or water, never one that does not break. The caps stay, so the cap height still keeps a 2.9-tall enderman out.
   */
  lineToOpen(live: any): { cells: Cell[]; names: string[] } | null {
    const bot = this.ctx.bot, read = bodyReader(bot), c = this.cell;
    if (!atRoofCentre(bot.entity.position, this.standing) || this.exit || this.sight || this.dugCells >= OPEN_LINE_TOTAL) return null;
    const from = bot.entity.position, eye = new Vec3(from.x, from.y + 1.62, from.z), p = live.position;
    const x = Math.max(p.x - 0.29, Math.min(p.x + 0.29, from.x)), z = Math.max(p.z - 0.29, Math.min(p.z + 0.29, from.z));
    const inPlan = (q: Cell) => this.plan.placements.some(k => k.x === q.x && k.y === q.y && k.z === q.z);
    const cap = (q: Cell) => q.y === c.y + 2 && Math.abs(q.x - c.x) <= 1 && Math.abs(q.z - c.z) <= 1;
    const wetNear = (q: Cell) => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
      .some(([dx, dy, dz]) => /lava|water/u.test(String(read(q.x + dx, q.y + dy, q.z + dz)?.name ?? '')));
    let best: { cells: Cell[]; names: string[]; d: number } | null = null;
    for (const up of ENDERMAN_ANGRY_STRIKE_HEIGHTS) {
      const point = new Vec3(x, p.y + up, z);
      if (point.distanceTo(eye) > REACH_M) continue;
      const line = endermanLine(read, from, point, 0);
      if (line.clear || line.between.length > OPEN_LINE_STEP) continue;
      const cells = line.between.map(b => b.at);
      if (cells.some(q => q.y < c.y || cap(q) || inPlan(q) || wetNear(q) || UNBREAKABLE.test(String(read(q.x, q.y, q.z)?.name ?? '')) || read(q.x, q.y, q.z)?.solid !== true)) continue;
      const near = (q: Cell) => Math.hypot(q.x + 0.5 - eye.x, q.y + 0.5 - eye.y, q.z + 0.5 - eye.z);
      cells.sort((a, b) => near(a) - near(b));
      if (!best || cells.length < best.cells.length) best = { cells, names: cells.map(q => String(read(q.x, q.y, q.z)?.name ?? '')), d: point.distanceTo(eye) };
    }
    return best ? { cells: best.cells, names: best.names } : null;
  }
  /** Dig the blocks `lineToOpen` names (the weapon is taken up again by the fight before its blow). False when nothing was opened. */
  async openLine(live: any): Promise<boolean> {
    const open = this.lineToOpen(live);
    if (!open) return false;
    let opened = false;
    for (let i = 0; i < open.cells.length; i++) {
      const q = open.cells[i];
      const result = await dig(this.ctx, { at: [q], collect: false, exposeOk: ['enderman'] });
      if (!result.ok) break;
      opened = true; this.dugCells++;
      this.dugNames.set(open.names[i], (this.dugNames.get(open.names[i]) ?? 0) + 1);
    }
    return opened;
  }
  /** The blocks dug to open the line to the legs, in words: 「間の netherrack を 1 マス掘った」. */
  private dugWords(): string {
    if (!this.dugNames.size) return '';
    return `・間の ${[...this.dugNames].map(([name, n]) => `${name} を ${n} マス`).join('・')}掘って打つ線を通した`;
  }

  /**
   * After the kill: the fresh drops within PICKUP_RADIUS of the body (pearls first, at most three stacks) are picked up: from a cell of the roof
   * whoever is about, from out past it only when no angry enderman or hostile creature is within PICKUP_CLEAR; then back to the roof centre.
   * The words are plain, for the head's line.
   */
  async collectDrops(baseline: ReadonlySet<number>, diedAt?: { x: number; y: number; z: number }): Promise<{ pearls: number; words: string; found?: Array<{ name: string; distance: number }>; pearlsBefore?: number; pearlsAfter?: number }> {
    const bot = this.ctx.bot, began = Date.now();
    let until = Math.min(this.ctx.deadline, began + PICKUP_MS);
    const pearls0 = inventoryCount(bot, 'ender_pearl');
    const picked = () => Math.max(0, inventoryCount(bot, 'ender_pearl') - pearls0);
    this.release();
    const threat = (): any => (Object.values(bot.entities ?? {}) as any[]).find(e => e && e.id !== this.targetId && e !== bot.entity && e.position && e.isValid !== false
      && e.position.distanceTo(bot.entity.position) <= PICKUP_CLEAR
      && ((e.name === 'enderman' && endermanAngry(bot.registry, e)) || (e.name !== 'enderman' && isHostileEntity(e, bot))));
    const isPearl = isPearlEntity;
    const away = (e: any): number => e.position.distanceTo(bot.entity.position);
    const diedPoint = diedAt ? new Vec3(diedAt.x + 0.5, diedAt.y, diedAt.z + 0.5) : null;
    // 11/30 fix 8 (B1): round the body (8 m), round the place of death (6 m: the circle the head's line of drops reads) and, for a pearl alone, as far as the trip's own limit (PEARL_SEARCH_M).
    const fresh = () => {
      const all = new Map<number, any>();
      for (const e of [...itemsSince(bot, baseline, bot.entity.position, PICKUP_RADIUS), ...(diedPoint ? itemsSince(bot, baseline, diedPoint, DEATH_SEARCH_M) : []),
        ...itemsSince(bot, baseline, bot.entity.position, PEARL_SEARCH_M).filter(isPearl)]) all.set(e.id, e);
      return [...all.values()].sort((a, b) => Number(isPearl(b)) - Number(isPearl(a)) || away(a) - away(b));
    };
    let why = '';
    let drops = fresh();
    // The death's item packets come with it, but a pearl may trail a tick or two.
    for (let i = 0; i < 3 && !drops.some(isPearl) && Date.now() + 200 < until; i++) { await wait(this.ctx, 100); drops = fresh(); }
    const found = drops.slice(0, 6).map(e => { let name = '落とし物'; try { name = String(e.getDroppedItem?.()?.name ?? name); } catch { /* not yet */ } return { name, distance: Math.round(away(e) * 10) / 10 }; });
    if (!drops.length) return { pearls: 0, words: '落とし物は見つからなかった', found, pearlsBefore: pearls0, pearlsAfter: pearls0 };
    // A pearl farther than the walk to a roof's 8 m is walked to when it is within PEARL_WALK_M (a trip of PEARL_TRIP_S in all, huntPearls.ts); the time of the hand grows to hold it.
    const farPearl = (e: any) => isPearl(e) && away(e) > PICKUP_RADIUS && away(e) <= PEARL_WALK_M;
    if (drops.some(farPearl)) until = Math.min(this.ctx.deadline, Math.max(until, began + FAR_PICKUP_MS));
    // 11/29 trial (86102855): two kills with three or four angry endermen about the roof; every pickup was refused for "an angry one within 6 m",
    // and the pearl was picked up later by the head's own pickup. An angry enderman (2.9 tall) cannot come under the two-high cap, so a drop the
    // body takes from a cell of the roof's own 3x3 (the item pickup reaches about a block past the body) is taken whoever is about. Only a drop
    // that needs a walk out from under the roof waits for no other foe within PICKUP_CLEAR.
    const c = this.cell;
    const fromRoof = (p: { x: number; y: number; z: number }) => p.y >= c.y - 0.5 && p.y <= c.y + 1.5
      && Math.max(Math.abs(Math.floor(p.x) - c.x), Math.abs(Math.floor(p.z) - c.z)) <= 2;
    const clamp = (v: number) => Math.max(-1, Math.min(1, v));
    const since = Date.now();
    let skipped = '', hp0 = Number(bot.health ?? 20), cutWhy = '', cutAt: Cell | null = null;
    const cellOf = (e: any): Cell => ({ x: Math.floor(e.position.x), y: Math.floor(e.position.y + 1e-3), z: Math.floor(e.position.z) });
    const stillLying = () => drops.filter(one => bot.entities?.[one.id]);
    const failedWalk = new Set<number>(), farWords: string[] = [];
    /** Said with the number and the distance, and the height when it differs by two or more (what the head reads when a pearl is in sight and not taken). No full-width brackets: the chained line cuts a reason at the first. */
    const seenWords = (e: any, gap: number, dy: number): string => { return `パール #${e.id}・体から ${gap.toFixed(0)}m${Math.abs(dy) >= 2 ? `・${dy > 0 ? `${dy} 上` : `${-dy} 下`}` : ''}`; };
    for (const drop of drops.slice(0, 3)) {
      if (!bot.entities?.[drop.id]) continue;
      // Not a pearl and not within the body's 8 m (it lay only in the circle of death): not worth a walk.
      if (!isPearl(drop) && away(drop) > PICKUP_RADIUS) continue;
      if (Date.now() + 1_500 >= until) { why = '拾う時間が尽きた'; break; }
      if (reflexHeld(bot) || this.ctx.stop.aborted) { why = '体を反射か停止が握った'; break; }
      const at = cellOf(drop);
      // How far and how high it lay when it was seen (the body moves while it walks).
      const gap0 = away(drop), dy0 = Math.round(drop.position.y - bot.entity.position.y);
      // Beyond the trip the limit allows from here: remembered, walked to when the body is nearer (huntPearls: the pearl lives 5 minutes).
      if (isPearl(drop) && away(drop) > PEARL_WALK_M) { farWords.push(`${seenWords(drop, gap0, dy0)} の所にある。覚えたので、静かになったら取りに行く`); continue; }
      const pearlsHere = inventoryCount(bot, 'ender_pearl');
      if (fromRoof(drop.position)) {
        // The roof's cell nearest the drop: the body never leaves the cap.
        const step = { x: c.x + clamp(at.x - c.x), y: c.y, z: c.z + clamp(at.z - c.z) };
        const feet = feetCell(bot);
        if (!feet || feet.x !== step.x || feet.y !== step.y || feet.z !== step.z) await walkTo(this.ctx, step, Math.min(PICKUP_ITEM_MS, until - Date.now() - 1_000), false);
      } else {
        const unsafe = pickupUnsafe(bot, hp0, this.targetId, this.pickupHp, since);
        if (unsafe) { cutWhy = unsafe; cutAt = at; break; }
        const other = threat();
        if (other) {
          if (isPearl(drop)) skipped = `${seenWords(drop, gap0, dy0)} が屋根の外 ${cellText(at)} にあり、${PICKUP_CLEAR}m 内に別の敵 ${other.name ?? '生き物'} #${other.id} がいる`;
          continue;
        }
        // The walk is watched: struck, hurt past the line, or a second angry one near ends it at once (the goal is let go; the body then goes home).
        let cut = '';
        const watcher = setInterval(() => {
          const why = pickupUnsafe(bot, hp0, this.targetId, this.pickupHp, since);
          if (why && !cut) { cut = why; try { bot.pathfinder?.setGoal(null); } catch { /* stopped */ } }
        }, 100);
        try { await walkTo(this.ctx, at, Math.min(walkMsFor(away(drop)), until - Date.now() - 1_000), false, 1, away(drop) > PICKUP_RADIUS); } finally { clearInterval(watcher); }
        if (cut) { cutWhy = cut; cutAt = at; break; }
      }
      // 11/30 fix 8 (B2): a dropped item cannot be taken for about half a second after it appears: up to PICK_WAIT_MS is waited at the place, and the pack's pearls (not the item's presence) say whether it was taken.
      const waitUntil = Math.min(this.ctx.deadline, Date.now() + PICK_WAIT_MS);
      while (bot.entities?.[drop.id] && Date.now() < waitUntil && !(isPearl(drop) && inventoryCount(bot, 'ender_pearl') > pearlsHere)) await wait(this.ctx, 50);
      if (bot.entities?.[drop.id] && isPearl(drop) && inventoryCount(bot, 'ender_pearl') <= pearlsHere) { why = `${seenWords(drop, gap0, dy0)} の所 ${cellText(at)} へ歩いて着けなかった`; failedWalk.add(drop.id); }
    }
    why ||= skipped || farWords.join('・');
    // 11/30 fix 8 (B1): every pearl still lying that was seen is kept (its number and place, for 5 minutes), whatever stopped the walk; the next quiet moment walks to it (`pickUpRemembered`).
    for (const e of stillLying()) if (isPearl(e)) rememberPearl(bot, { id: e.id, at: cellOf(e), roof: { ...this.cell }, tries: failedWalk.has(e.id) ? 1 : 0 });
    if (cutWhy && cutAt) {
      // Back under the roof, the place kept (told, and walked to when it is quiet).
      // What was left is told with its name and place (the head fetches it when it is quiet), and kept on the body (leftDropsOf).
      const left = dropsOf(stillLying());
      if (left.length) { try { rememberLeftDrops(bot, cutWhy, left); } catch { /* the words below still say it */ } }
      why = `落とし物へ歩く途中で止めた（${cutWhy}）。拾わずに残した物と場所: ${(left.length ? left.map(one => `${one.name ?? '落とし物'} (${one.x},${one.y},${one.z})`) : [cellText(cutAt)]).join('、')}。覚えておいた`;
    }
    const n = picked();
    // Back under the roof for the next one (the next fight of this hand starts there, with no roof to lay). A far trip gets the time its distance needs (huntPearls.homeMsFor).
    const feet = feetCell(bot);
    let home = !!feet && feet.x === this.cell.x && feet.y === this.cell.y && feet.z === this.cell.z;
    if (!home && !reflexHeld(bot) && !this.ctx.stop.aborted) {
      const back = feet ? Math.hypot(feet.x - this.cell.x, feet.y - this.cell.y, feet.z - this.cell.z) : 0;
      home = await walkTo(this.ctx, this.cell, homeMsFor(back), true, 0, back > PICKUP_RADIUS);
    }
    if (!home) roofToReturn.set(nativeActionHost(bot), { cell: { ...this.cell }, until: Date.now() + 60_000 });
    const back = home ? '屋根の下へ戻った' : `屋根 ${cellText(this.cell)} の下へ戻れなかった`;
    const detail = { found, pearlsBefore: pearls0, pearlsAfter: inventoryCount(bot, 'ender_pearl') };
    if (n > 0) return { pearls: n, words: `パールを ${n} 個拾って${back}${why ? `（${why}）` : ''}`, ...detail };
    return { pearls: 0, words: `パールは拾えなかった（${why || '落とし物にパールが無かった'}）・${back}`, ...detail };
  }

  /** Starts only for a roof block on this target's eye ray and an already protected adjacent cell with a clear eye ray. */
  private recover(live: any, view: CampObservation, now: number): boolean {
    if (this.recoveryEnded || this.observation.recovery.length >= RECOVERY_LIMIT + this.sidesteps
      || (this.recoveryBegan && now - this.recoveryBegan >= RECOVERY_MS)) return false;
    const first = view.eyes.between[0];
    if (!first || Math.abs(first.at.x - this.cell.x) > 2 || Math.abs(first.at.z - this.cell.z) > 2
      || first.at.y < this.cell.y || first.at.y > this.cell.y + 2
      || !(first.name === 'cobblestone' || this.plan.placements.some(c => c.x === first.at.x && c.y === first.at.y && c.z === first.at.z))) return false;
    const read = bodyReader(this.ctx.bot), from = this.standing, position = view.position;
    // Start near a cell centre. The swept body must remain within the two verified columns.
    if (Math.abs(position.x - (from.x + 0.5)) > 0.2 || Math.abs(position.z - (from.z + 0.5)) > 0.2) return false;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const to = { x: from.x + dx, y: from.y, z: from.z + dz };
      if (!roofInteriorStep(read, this.cell, from, to) || this.shiftOccupied(to)) continue;
      const next = endermanView(read, { x: to.x + 0.5, y: to.y, z: to.z + 0.5 }, live.position);
      if (!next.eyes.clear) continue;
      this.recoveryBegan ||= now;
      this.recoveryBlocker = view.eyes;
      this.shift = { from: { ...from }, to, at: now };
      this.observation.recovery.push({ from: { ...from }, to, at: now, result: 'moving' });
      return true;
    }
    return false;
  }

  /** A single straight, sneaking step; never hand a goal to a pathfinder that could leave the roof to go round a support. */
  private moveShift(now: number): void {
    const shift = this.shift;
    if (!shift) return;
    const bot = this.ctx.bot, p = bot.entity.position, { from, to } = shift;
    const alongX = from.x !== to.x;
    const along = alongX ? p.x : p.z, across = alongX ? p.z : p.x;
    const a = (alongX ? from.x : from.z) + 0.5, b = (alongX ? to.x : to.z) + 0.5;
    if (now - shift.at >= RECOVERY_STEP_MS || now - this.recoveryBegan >= RECOVERY_MS || now >= this.ctx.deadline
      || this.ctx.stop.aborted || reflexHeld(bot) || bot.entity.onGround !== true || Math.abs(p.y - from.y) > 0.1
      || along < Math.min(a, b) - 0.15 || along > Math.max(a, b) + 0.15 || Math.abs(across - ((alongX ? from.z : from.x) + 0.5)) > 0.2
      || !roofInteriorStep(bodyReader(bot), this.cell, from, to) || this.shiftOccupied(to)) {
      this.recoveryEnded = true; this.stopShift(); return;
    }
    if (Math.abs(along - b) < 0.12) {
      this.observation.recovery[this.observation.recovery.length - 1].result = 'arrived';
      this.standing = to; this.stopShift(); return;
    }
    try { void Promise.resolve(bot.lookAt(new Vec3(to.x + 0.5, p.y + 1.62, to.z + 0.5), true)).catch(() => undefined); } catch { this.recoveryEnded = true; this.stopShift(); return; }
    const dx = to.x + 0.5 - p.x, dz = to.z + 0.5 - p.z;
    const dot = (-Math.sin(bot.entity.yaw) * dx - Math.cos(bot.entity.yaw) * dz) / Math.hypot(dx, dz);
    bot.setControlState('sprint', false); bot.setControlState('jump', false);
    bot.setControlState('sneak', true); bot.setControlState('forward', dot > 0.98);
  }

  private notVisible(view: CampObservation, now: number, box: number): CampStep {
    this.guard(true); this.staredSince = 0; this.blindSince ||= now;
    const line = this.recoveryEnded && view.eyes.clear ? this.recoveryBlocker ?? view.eyes : view.eyes, first = line.between[0];
    if (now - this.blindSince > SIGHT_MS || this.recoveryEnded) {
      // Before giving the target up: a walk out to a stand that sees its eyes (the step under the roof and the two-cell exit found none).
      const liveNow = this.ctx.bot.entities?.[this.targetId] ?? this.target;
      if (!this.sight && !view.eyes.clear && liveNow?.position) { try { if (this.startSight(liveNow, view, now)) return { kind: 'wait' }; } catch { /* stops below */ } }
      // The step out may never have been weighed (the recovery under the roof held every tick): weigh it now, for the words only.
      if (this.exitRefused === null && !this.observation.exits.length && !view.eyes.clear) {
        const live = this.ctx.bot.entities?.[this.targetId] ?? this.target;
        try { if (live?.position) this.exitRefused = this.exitRefusal(live, view).why ?? '出られた（屋根内の微動を先に使い切った）'; } catch { /* words only */ }
      }
      // The own cap hides the eyes and no step out sees them: this target cannot be had from this roof. The way on first, the cause kept whole.
      const anchor = this.cell;
      const capHides = !!first && first.at.y === anchor.y + 2 && Math.abs(first.at.x - anchor.x) <= 1 && Math.abs(first.at.z - anchor.z) <= 1;
      const live = this.ctx.bot.entities?.[this.targetId] ?? this.target;
      if (capHides && this.exitRefused && !this.exitRefused.startsWith('出られた') && live?.position) {
        const at = { x: Math.floor(live.position.x), y: Math.floor(live.position.y + 1e-3), z: Math.floor(live.position.z) };
        noteHiddenFromRoof(this.ctx.bot, this.targetId, anchor, at, now);
        const cause = `自分の屋根の蓋 ${cellText(first.at)} が #${this.targetId} の目（屋根の床より ${(live.position.y + ENDERMAN_EYE - anchor.y).toFixed(1)} 上・${box.toFixed(1)}m）を隠し、屋根の外へは: ${this.exitRefused}${this.sightRefused ? `。歩いて出る先は: ${this.sightRefused}` : ''}`;
        return { kind: 'stop', outcome: { ...this.failureOutcome('not_visible', hiddenFromRoofWords(this.targetId, anchor, `${now - this.blindSince}ms 見た・微動 ${this.observation.recovery.length}/${RECOVERY_LIMIT}・屋根外の注視 ${this.observation.exits.length}/${ROOF_EXIT_LIMIT}`), feetCell(this.ctx.bot) ?? anchor, cause), code: 'enderman_not_visible' } };
      }
      return this.failure('enderman_not_visible', 'not_visible', `エンダーマンの目が見えない（${now - this.blindSince}ms/${SIGHT_MS}ms。間に ${first ? `${cellText(first.at)} ${first.name} ほか ${line.between.length - 1}` : 'なし'}。${box.toFixed(1)}m。対象 #${this.targetId}、微動 ${this.observation.recovery.length}/${RECOVERY_LIMIT}、屋根外の注視 ${this.observation.exits.length}/${ROOF_EXIT_LIMIT}${this.exitRefused ? `、出ない理由: ${this.exitRefused}` : ''}${this.sightRefused ? `、歩いて出ない理由: ${this.sightRefused}` : ''}${this.observation.sights.length ? `、目の見える所へ歩いて出た ${this.observation.sights.length} 回` : ''}）。屋根内で線を戻せない`, feetCell(this.ctx.bot) ?? this.cell);
    }
    return { kind: 'wait' };
  }

  /** The camp's stage, told once each time it changes (huntStageLog): where the hunt's seconds go. */
  private tellStage(angry: boolean, box: number): void {
    const sight = this.sight, exit = this.exit;
    const words = sight
      ? { out: '目の見える所へ歩いて出る', stare: '歩いて出た先で睨む', back: '屋根の中央へ走って戻る' }[sight.stage as 'out' | 'stare' | 'back'] ?? '歩いて睨む'
      : exit ? (exit.stage === 'back' ? '屋根の外から戻る' : '屋根の外へ出て睨む')
      : this.phase === 'build' ? '屋根を建てる'
      : this.phase === 'hold' ? (angry ? '屋根の下で怒った相手を待つ・打つ' : '屋根の下で待つ')
      : this.shift ? '屋根の中で位置をずらす' : '屋根の下で睨む';
    huntStage(this.ctx.bot, words, `対象 #${this.targetId}・${box.toFixed(0)}m`);
  }

  private failure(code: string, reason: string, text: string, at?: Cell): CampStep {
    huntStage(this.ctx.bot, `屋根の手が止まった: ${reason}`, `対象 #${this.targetId}`);
    return { kind: 'stop', outcome: { ...this.failureOutcome(reason, text, at), code } };
  }

  private failureOutcome(reason: string, text: string, at?: Cell, cause?: string): StepOutcome {
    this.stopShift(); this.stopExit(); this.stopSight(); this.guard(true);
    return stopped(this.ctx.bot, reason, text, at, undefined, cause);
  }

  /** One step of the camp. `box` is the distance to the enderman's box, `angry` its `creepy` flag. */
  async advance(live: any, now: number, box: number, angry: boolean): Promise<CampStep> {
    const bot = this.ctx.bot;
    angry ||= endermanAngry(bot.registry, live);
    if (live?.id !== this.targetId || live?.isValid === false || !live?.position) return this.failure('target_lost', 'lost', `対象 #${this.targetId} が見えない。同じ対象以外へ乗り換えない`);
    if (this.ctx.stop.aborted || now >= this.ctx.deadline) return this.failure('limit_time', 'limit_time', '狩りの停止・期限に達した');
    this.tellStage(angry, box);
    if (angry && this.exit) this.stopExitMotion();
    if (angry && !this.angeredAt) { this.angeredAt = now; this.observation.angryAt = now; await this.legs(live, now); }

    if (this.phase === 'build') {
      // A close angry target may interrupt building only before any temporary support stands.
      if (angry && box <= CONTACT) return this.temporary.size
        ? this.failure('roof_failed', 'support_unsafe', '仮の柱が残っているため戦闘へ進めない。敵対中は柱を掘らない', this.cell)
        : { kind: 'fight' };
      if (now - this.began > BUILD_MS) return this.failure('roof_failed', 'build_stalled', `屋根を ${BUILD_MS / 1000} 秒で建て終えられなかった（${this.laid}/${this.plan.placements.length}）。場所を変えるか、ブロックを増やして呼び直す`, this.cell);
      // Preserve the existing pre-placement replan if pushed into another cell; once anything is laid, never relocate the plan.
      const feet = feetCell(bot);
      if (feet && (feet.x !== this.cell.x || feet.z !== this.cell.z || feet.y !== this.cell.y)) {
        if (this.laid > 0 || this.replans > 1) return this.failure('roof_failed', 'moved', `屋根を建てている間に ${cellText(this.cell)} から ${cellText(feet)} へ動かされた（${this.laid}/${this.plan.placements.length}）`, feet);
        this.cell = feet; this.standing = feet; this.observation.roofCell = { ...feet }; this.plan = this.planFrom(feet); this.replans++;
        if (this.plan.problems.length) return this.failure('no_site', 'no_site', `ここには屋根の穴を作れない: ${this.plan.problems.join('。')}`, feet);
        return { kind: 'wait' };
      }
      const centring = await this.centre(now, angry);
      if (centring) return centring;
      const left = this.remaining();
      if (!left.length) {
        if (this.capsStanding() !== 9) return this.failure('roof_failed', 'roof_incomplete', '下面2mの屋根9個を確認できない', this.cell);
        const temporary = [...this.temporary.entries()].reverse()[0];
        if (temporary) {
          const [key, support] = temporary, block = bot.blockAt(new Vec3(support.cell.x, support.cell.y, support.cell.z), false);
          if (!block || (block.boundingBox === 'block' && block.name !== support.name)) return this.failure('roof_failed', 'support_changed', '仮の柱が変化したため撤去を止めた', support.cell);
          if (block.boundingBox === 'block') {
            if (angry) return this.failure('roof_failed', 'support_unsafe', '敵対中は仮の柱を掘らない', support.cell);
            const removed = await removeRoofSupport(this.ctx, this.cell, support.cell, live, this.began + BUILD_MS, support.name);
            if (!removed.ok) return this.failure('roof_failed', 'support_not_removed', `仮の柱を外せない: ${removed.text}`, support.cell);
            this.observation.supportsRemoved++;
          }
          forgetRoofLaid(bot, support.cell);
          this.temporary.delete(key);
          return { kind: 'wait' };
        }
        this.phase = angry ? 'hold' : 'provoke'; this.observe(live, now); return { kind: 'wait' };
      }
      const next = left[0];
      const k = `${next.x},${next.y},${next.z}`;
      const tried = this.tries.get(k) ?? 0;
      if (tried >= CELL_TRIES) {
        const again = this.replans < 2 ? this.planFrom(this.cell) : null;
        if (again && !again.problems.length && again.placements.length) { this.plan = again; this.tries.clear(); this.replans++; return { kind: 'wait' }; }
        return this.failure('roof_failed', 'not_placed', `屋根の ${cellText(next)} に置けない（${this.laid}/${this.plan.placements.length}）`, next);
      }
      this.tries.set(k, tried + 1);
      // Each cell takes whatever roof kind is in hand (end1109p09: kinds mixed).
      if (!this.block || inventoryCount(bot, this.block.name) < 1) this.block = roofBlockFor(bot, 1);
      if (!this.block || inventoryCount(bot, this.block.name) < 1) return this.failure('roof_failed', 'missing_item', `屋根の途中でブロックが尽きた（${this.laid}/${this.plan.placements.length}）`, next);
      const result = await place(this.ctx, { block: this.block.name, at: [next] });
      if (result.ok) {
        this.laid++;
        noteRoofLaid(bot, next, this.block.name);
        if (next.y === this.cell.y + 2 && Math.abs(next.x - this.cell.x) <= 1 && Math.abs(next.z - this.cell.z) <= 1) this.observation.capsPlaced++;
        if (this.plan.supports.some(c => c.x === next.x && c.y === next.y && c.z === next.z)) this.temporary.set(k, { cell: next, name: this.block.name });
      }
      else await wait(this.ctx, 120);
      return { kind: 'wait' };
    }

    if (this.phase === 'provoke' && angry) { this.phase = 'hold'; this.guard(true); this.blindSince = 0; huntStage(this.ctx.bot, '屋根の下で怒った相手を待つ・打つ', `対象 #${this.targetId}`); }
    if (this.exit) {
      const step = await this.advanceExit(live, now);
      if (step) return step;
    }
    if (this.sight) {
      const step = await this.advanceSight(live, now);
      if (step) return step;
    }
    // A missing/reset flag after confirmed anger is not permission to stare at this same nearby target again.
    let view = this.observe(live, now);
    // Once angered, stop the recovery turn immediately and hold the verified swept space.
    if (this.shift && angry) {
      const feet = feetCell(bot), { from, to } = this.shift;
      if (!feet || ![from, to].some(c => c.x === feet.x && c.y === feet.y && c.z === feet.z)
        || !roofInteriorStep(bodyReader(bot), this.cell, from, to) || !roofInterior(bodyReader(bot), this.cell, feet)) {
        return this.failure('roof_failed', 'moved', '微動中に確認した屋根内の道から動かされた', feet ?? this.cell);
      }
      this.standing = feet; this.stopShift();
    }
    if (this.shift) {
      this.guard(true);
      this.moveShift(now);
      view = this.observe(live, now);
      if (this.shift) return this.notVisible(view, now, box);
      if (this.recoveryEnded) return this.notVisible(view, now, box);
    }
    if (this.phase === 'hold') {
      const reached = this.stepToReach(live, now, box, angry);
      if (reached) return reached;
    }
    const feet = feetCell(bot);
    if (!feet || feet.x !== this.standing.x || feet.y !== this.standing.y || feet.z !== this.standing.z) return this.failure('roof_failed', 'moved', '屋根内の確認した立ち位置から動かされた', feet ?? this.cell);
    const centring = await this.centre(now, angry);
    if (centring) return centring;
    if (this.capsStanding() !== 9) return this.failure('roof_failed', 'roof_incomplete', '屋根9個の保護が失われた', this.cell);

    if (this.phase === 'provoke') {
      // 11/30: a stare is counted in ms in the cone and succeeds only when the anger flag shows (advance() has moved to hold by then); STARE_CONE_MS in the
      // cone with no anger is a miss, followed by one step sideways inside the roof and a new stare; STARE_TRIES misses and the hand gives this one up.
      if (this.stareTries >= STARE_TRIES) return this.failure('enderman_not_angry', 'not_provoked', `${STARE_TRIES} 回目を見ても敵対を確認できない（${box.toFixed(1)}m・各 ${STARE_CONE_MS}ms）。この個体は諦める`, this.cell);
      // Before and during the stare: the eye line is clear (the roof's own caps are in it), both ways, within the gaze's reach (64 m; the body stands, 51 sneaking).
      const sees = view.eyes.clear && mutualSight(bodyReader(bot), bot.entity.position, live.position).clear;
      if (!sees) {
        // Losing sight ends the stare, but must not consume the branch for the bounded recovery (including its return step).
        if (this.staredSince) {
          await this.legs(live, now);
          // A stare cut short by the line (not a finished one) may be taken once more after the bounded recovery; a finished stare is never repeated.
          if (!this.stareDone() && this.restares < 1 && this.observation.angryAt === null) {
            this.restares++; this.staredSince = 0; this.observation.stareEndedAt = null;
          }
        }
        // The line was cut: what was counted in the cone before it is not a stare the enderman saw, and the cut stretch is not counted when the line is back.
        if (!this.stareDone()) this.clock.reset();
        this.blindSince ||= now;
        // Under the roof first (a step inside it), out past its edge only when that finds no line (Codex's pre-deploy review 5, 11/5).
        if (now - this.blindSince <= SIGHT_MS && this.recover(live, view, now)) this.moveShift(now);
        else if (now - this.blindSince <= SIGHT_MS && this.startExit(live, view, now)) return (await this.advanceExit(live, now)) ?? { kind: 'wait' };
        // Neither finds a line: a walk out (SIGHT_STAND_STEPS at most) to a stand that sees the eyes, a stare there, and a run back to the centre.
        else if (now - this.blindSince <= SIGHT_MS && this.startSight(live, view, now)) return (await this.advanceSight(live, now)) ?? { kind: 'wait' };
        return this.notVisible(view, now, box);
      }
      if (!this.guard(false)) return this.failure('enderman_provoke_refused', 'refused', `${gazeSuspendRefusal(bot)}。怒らせる手は使わない`, this.cell);
      this.blindSince = 0;
      this.staredSince ||= now;
      this.observation.stareAt ??= now;
      try { await guard(this.ctx, Promise.resolve(bot.lookAt(live.position.offset(0, ENDERMAN_EYE, 0), true)), 300); } catch { /* the port is no longer ours */ }
      if (this.stareSample(live, now) === 'missed') {
        // In the cone for STARE_CONE_MS and still calm: one try spent. A step sideways to the roof cell that turns the look most, and again.
        this.stareTries++; this.clock.reset(); this.staredSince = 0; this.observation.stareEndedAt = now;
        if (this.stareTries >= STARE_TRIES) return this.failure('enderman_not_angry', 'not_provoked', `${STARE_TRIES} 回目を見ても敵対を確認できない（${box.toFixed(1)}m・各 ${STARE_CONE_MS}ms）。この個体は諦める`, this.cell);
        const read = bodyReader(bot), side = sidestepCells(read, this.cell, this.standing, live.position, c => this.shiftOccupied(c))[0];
        if (side) {
          this.guard(true);
          this.sidesteps++;
          this.shift = { from: { ...this.standing }, to: side, at: now };
          this.observation.recovery.push({ from: { ...this.standing }, to: side, at: now, result: 'moving' });
          this.moveShift(now);
        } else if (this.startSideExit(live, now)) return (await this.advanceExit(live, now)) ?? { kind: 'wait' };
      }
      return { kind: 'wait' };
    }

    // hold delegates range, sight and prolonged obstruction to the existing fight loop. The observed route is not a prerequisite for teleporting here.
    await this.legs(live, now);
    return { kind: 'fight' };
  }
}

/** A roof site and how many endermen's eyes are seen from it. */
/**
 * Where to dig the blocks a roof lacks, after the shortage words: the nearest bare netherrack within 6 m. h28 (11/8): the 128 cobblestone of the kit
 * were gone after 16 minutes of roofs and pillars, and the planner, told only "8 blocks needed, you have netherrack×2", stood in a netherrack world and
 * called fight again five times. Netherrack breaks almost at once with an iron or diamond pickaxe.
 */
// end1109p09 (11/9, warped forest): the floor was warped_nylium and the trees wart blocks; only netherrack was looked for, so the line named one cell
// 7 m off again and again. Nylium dug without silk touch drops netherrack; a wart block drops itself and the roof takes it.
const ROOF_SOURCES = new Set(['netherrack', 'warped_nylium', 'crimson_nylium', 'warped_wart_block', 'nether_wart_block']);
// end1109p11: the nylium dug came back as nylium, not netherrack; either is a roof block, so the line names the block only.
const sourceWord = (name: string) => name;
export function netherrackNear(bot: any, short: number): string {
  const here = feetCell(bot);
  if (!here || short <= 0) return '';
  const read = bodyReader(bot);
  let best: { cell: Cell; d: number; name: string } | null = null;
  for (let dx = -6; dx <= 6; dx++) for (let dy = -3; dy <= 4; dy++) for (let dz = -6; dz <= 6; dz++) {
    const cell = { x: here.x + dx, y: here.y + dy, z: here.z + dz };
    const name = String(read(cell.x, cell.y, cell.z)?.name ?? '');
    if (!ROOF_SOURCES.has(name)) continue;
    const bare = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([x, y, z]) => read(cell.x + x, cell.y + y, cell.z + z)?.solid === false);
    if (!bare) continue;
    const d = Math.hypot(dx, dy - 1, dz);
    if (!best || d < best.d - 1e-9 || (Math.abs(d - best.d) < 1e-9 && name === 'netherrack')) best = { cell, d, name };
  }
  // end1109p10: her own roofs left after failed fights come first: in reach, at the head of the cells to dig; farther (within 32 m), where they stand.
  const own = bot.entity?.position ? ownRoofLeft(bot, read, here) : [];
  const eye = bot.entity?.position?.offset(0, 1.62, 0);
  const bare = (cell: Cell) => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([x, y, z]) => read(cell.x + x, cell.y + y, cell.z + z)?.solid === false);
  const eyeD = (cell: Cell) => eye ? Math.hypot(cell.x + 0.5 - eye.x, cell.y + 0.5 - eye.y, cell.z + 0.5 - eye.z) : Infinity;
  const ownReach = own.filter(cell => eyeD(cell) <= 4.5 && bare(cell)).sort((a, b) => eyeD(a) - eyeD(b)).slice(0, Math.min(short + 2, 16));
  const ownFar = farOwnRoof(own.filter(cell => !ownReach.includes(cell)), here);
  const farWords = ownFar ? `。前に自分で張った屋根の ${ownFar.n} 個が ${cellText(ownFar.cell)}（${ownFar.d.toFixed(0)}m）に残る（寄れば dig 1 手で回収）` : '';
  if (!best && !ownReach.length) return ownFar ? farWords : '。6m 内に掘れる netherrack は見えない';
  // end1108h29 (11/8): the head dug one far cell at a time and 7 roofs stopped missing_item (about 154 s); the drops of cells dug out of a
  // stand's reach fell into the nylium. The cells the hand reaches from here, in one dig (dig picks up what falls within 2.5 m of a dug cell).
  const rest = best && bot.entity?.position ? reachableNetherrack(bot, read, here, Math.max(0, Math.min(short + 2, 16) - ownReach.length)) : [];
  const reach = [...ownReach, ...rest];
  const names = [...new Set(rest.map(cell => String(read(cell.x, cell.y, cell.z)?.name ?? '')))];
  const label = [...(ownReach.length ? ['前に自分で張った屋根'] : []), ...names].join('・');
  // At most 8 cells named: the line is cut at its end and a cell cut in half is worse than none.
  const reachWords = `。ここから手の届く ${label} ${reach.length} マスを 1 手で: dig の at に ${reach.slice(0, 8).map(cellText).join('・')}（落ちた分は dig が拾う。ツルハシですぐ掘れる）`;
  if (reach.length >= Math.min(short, 4) || ownReach.length) return reachWords;
  const near = `。近くの ${sourceWord(best!.name)} ${cellText(best!.cell)}（${best!.d.toFixed(1)}m）などを dig で ${short} 個以上掘ってから（ツルハシですぐ掘れる）`;
  // A left roof that alone covers the shortage is one walk and one dig; it leads.
  return ownFar && ownFar.n >= short ? `${farWords}${near}` : `${near}${farWords}`;
}
/** The nearest of her own left roof blocks within 32 m, and how many stand within 3 of it (one roof's worth). */
function farOwnRoof(own: Cell[], here: Cell): { cell: Cell; d: number; n: number } | null {
  let nearest: { cell: Cell; d: number } | null = null;
  for (const cell of own) {
    const d = Math.hypot(cell.x - here.x, cell.y - here.y, cell.z - here.z);
    if (d <= 32 && (!nearest || d < nearest.d)) nearest = { cell, d };
  }
  if (!nearest) return null;
  const at = nearest.cell;
  return { ...nearest, n: own.filter(c => Math.max(Math.abs(c.x - at.x), Math.abs(c.y - at.y), Math.abs(c.z - at.z)) <= 3).length };
}
/** Netherrack the hand reaches from where the body stands (eye within 4.5 m, a face bare), never the floor under the 3x3 about the feet; nearest first. */
function reachableNetherrack(bot: any, read: BlockReader, here: Cell, limit: number): Cell[] {
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const found: Array<{ cell: Cell; d: number }> = [];
  for (let dx = -5; dx <= 5; dx++) for (let dy = -4; dy <= 5; dy++) for (let dz = -5; dz <= 5; dz++) {
    if (dy < 0 && Math.abs(dx) <= 1 && Math.abs(dz) <= 1) continue;
    const cell = { x: here.x + dx, y: here.y + dy, z: here.z + dz };
    const d = Math.hypot(cell.x + 0.5 - eye.x, cell.y + 0.5 - eye.y, cell.z + 0.5 - eye.z);
    if (d > 4.5 || !ROOF_SOURCES.has(String(read(cell.x, cell.y, cell.z)?.name ?? ''))) continue;
    if (![[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([x, y, z]) => read(cell.x + x, cell.y + y, cell.z + z)?.solid === false)) continue;
    found.push({ cell, d });
  }
  return found.sort((a, b) => a.d - b.d).slice(0, limit).map(f => f.cell);
}
/**
 * floor: the block under the site's feet. treeTop: that block is part of a tree (a huge fungus's wart cap, shroomlight or stem; an overworld log or
 * leaves), not the ground. Why: run 10 (11/14, warped forest) stood on fungus caps 6-8 above the nylium for 4 minutes with 0 kills: the caps are
 * open, so they won on openness, while an enderman on the ground does not climb a cap and finds no room to teleport beside one. It angered one
 * there, then dug down into the cap where two stood and died in 7 s. A hunter stands on the ground with a two-high roof.
 */
export interface EndermanRoofSite {
  cell: Cell; blocks: number; distance: number; seen: number; seenIds: number[]; open: number; above: number; floor: string; treeTop: boolean;
  /**
   * Set only when the ground an enderman walks to the site from is a closed pocket (walkPocket 'in'): how many of the endermen within reach of the site (`of`) stand in it (`comers`).
   * 0 of them: none of those in sight can walk to this site (it is read after the ones they can, not left out).
   */
  walk?: { comers: number; of: number; cells: number };
}
const TREE_PART = /(_wart_block|_stem|_hyphae|_log|_wood|_leaves|^shroomlight|^mushroom_stem|_mushroom_block)$/u;
export function isTreeTopFloor(name: string): boolean { return TREE_PART.test(String(name ?? '').replace(/^minecraft:/u, '')); }
/** How many points a tree-top site loses: more than full openness gives (100/25), so ground with a roof wins whenever there is some in reach. */
const TREE_TOP_PENALTY = 5;
/** The world as it reads once the roof over `cell` is complete (its temporary supports gone), or null when no roof can be planned there. */
function completedRoof(world: RoofWorld, read: BlockReader, cell: Cell): { plan: ReturnType<typeof planRoof>; future: BlockReader } | null {
  const plan = planRoof(world, cell, undefined, undefined, true);
  if (plan.problems.length) return null;
  const key = (c: Cell) => `${c.x},${c.y},${c.z}`;
  const temporary = new Set(plan.supports.map(key));
  const completed = new Set(plan.placements.filter(c => !temporary.has(key(c))).map(key));
  return { plan, future: (x, y, z) => completed.has(`${x},${y},${z}`) ? { name: 'cobblestone', solid: true, top: 1 } : read(x, y, z) };
}
/**
 * The roof the body would lay where it stands, before any is laid: the endermen (of `entities`) whose eyes its completed roof would see (from the
 * centre or a step out, as probe kind=roofsite counts them), and its openness. Null when no roof can be planned here. Why: end1109p08b (11/9, warped
 * forest) walked to the site the stop line named 10 times and `fight target=enderman` stopped there at once each time (no eyes from the bare spot;
 * the site's count was from the roof's step out), 680 s without a kill.
 */
export function roofHereSight<T extends { id: number; position: any }>(bot: any, entities: T[]): { seen: T[]; open: number } | null {
  const here = feetCell(bot);
  if (!here) return null;
  const done = completedRoof(roofWorldOf(bot), bodyReader(bot), here);
  if (!done) return null;
  const all = Object.values(bot.entities ?? {});
  const from = { x: here.x + 0.5, y: here.y, z: here.z + 0.5 };
  const ids = new Set(huntCandidates(done.future, from, entities as any[], here, cell => roofCellOccupied(all, bot.entity.id, cell)).map(e => Number(e.id)));
  return { seen: entities.filter(e => ids.has(Number(e.id))), open: roofSiteOpenness(done.future, here) };
}
/**
 * How open a roof site is: the share (0-100) of eye lines from the completed roof to an enderman's eye height at 12 and 24 m in 16 directions that no
 * block cuts. Why: the count of eyes seen now is a snapshot of wanderers (end1109p02, warped forest: the best site saw 1 of 9, and 17 of the first
 * 21 fights found no eyes in sight); a clearing keeps bringing them into view, which is what a hunter picks a spot for.
 */
const OPEN_DISTANCES = [12, 24], OPEN_DIRECTIONS = 16;
export function roofSiteOpenness(read: BlockReader, cell: Cell): number {
  const from = { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 };
  let clear = 0, all = 0;
  for (let i = 0; i < OPEN_DIRECTIONS; i++) {
    const a = (i / OPEN_DIRECTIONS) * Math.PI * 2;
    for (const d of OPEN_DISTANCES) {
      all++;
      if (endermanLine(read, from, { x: from.x + Math.sin(a) * d, y: cell.y, z: from.z - Math.cos(a) * d }, ENDERMAN_EYE).clear) clear++;
    }
  }
  return Math.round((clear / all) * 100);
}
/**
 * probe kind=roofsite (S6, 11/5): where the completed completeNine roof would see the most endermen. Keep the existing roofSites positions, then read the
 * permanent plan with temporary supports removed. Count EYES at 8-48 m from its centre or the existing known exit geometry, most first, then fewest blocks,
 * then nearest. Read only; the planner chooses one and walks there before `fight target=enderman`. Why: in c1's warped forest the body built where it stood
 * and 1,029 of 1,037 calls found no eyes in sight (the lab, 25 minutes, six kills).
 */
/**
 * end1109p10: endermanRoofSites held the event loop 1.4-2.6 s, 24 times (the fight's stop line reads it up to three times; each of 300 sites
 * completes a roof and reads a line to every enderman), and the reflexes waited behind it. The same read within ROOF_SITES_CACHE_MS from the same
 * feet cell is given again, and the sites are read nearest first only until roofSitesBudget.stopMs (the probe's own read: roofSitesBudget.probeMs).
 */
const ROOF_SITES_CACHE_MS = 2_000;
/** The read budgets (ms). Held in an object only so that a test can read a small world whole on a slow machine; nothing else changes them. */
export const roofSitesBudget = { stopMs: 300, probeMs: 800 };
const roofSitesCache = new WeakMap<object, Map<string, { at: number; value: { sites: EndermanRoofSite[]; endermen: number } }>>();
/** The ground read for one site may take this long at most, and at least this many sites are read before the deadline counts. */
const ROOF_WALK_SITE_MS = 120, ROOF_WALK_MIN = 6;
/** The count of the way an enderman walks to a site (walkPocket): the share of what is left of the read's budget it may use, and how many sites it is made for. */
const ROOF_WAY_SHARE = 0.25, ROOF_WAY_SITES = 4;
export function endermanRoofSites(bot: any, radius = 16, limit = 5, seenCap = Infinity, around?: Cell): { sites: EndermanRoofSite[]; endermen: number } {
  const feetNow = feetCell(bot);
  if (!feetNow) return { sites: [], endermen: 0 };
  const key = [radius, limit, seenCap, around ? `${around.x},${around.y},${around.z}` : '', feetNow.x, feetNow.y, feetNow.z].join('|');
  const now = Date.now();
  let cache = roofSitesCache.get(bot);
  if (!cache) { cache = new Map(); roofSitesCache.set(bot, cache); }
  const hit = cache.get(key);
  if (hit && now - hit.at < ROOF_SITES_CACHE_MS) return hit.value;
  const value = readRoofSites(bot, radius, limit, seenCap, around, now + (seenCap === Infinity ? roofSitesBudget.probeMs : roofSitesBudget.stopMs));
  for (const [k, v] of cache) if (now - v.at >= ROOF_SITES_CACHE_MS) cache.delete(k);
  cache.set(key, { at: now, value });
  return value;
}
function readRoofSites(bot: any, radius: number, limit: number, seenCap: number, around: Cell | undefined, deadline: number): { sites: EndermanRoofSite[]; endermen: number } {
  // around: read the sites round another cell (an enderman's feet) instead of the body's; distance is then from that cell.
  const bodyFeet = feetCell(bot);
  if (!bodyFeet) return { sites: [], endermen: 0 };
  const here = around ?? bodyFeet;
  const read = bodyReader(bot), world = roofWorldOf(bot);
  const at = bot.entity.position;
  const endermen = (Object.values(bot.entities ?? {}) as any[]).filter(e => e?.name === 'enderman' && e.position && e.isValid !== false && e.position.distanceTo(at) <= 64);
  const reach = Math.max(4, Math.min(24, Math.round(radius)));
  const all = roofSites(world, here, reach, undefined, 2000);
  // Where the endermen stand (the median of their feet): end1109p02, a roof 8 above them on a hill, and three angry ones stood 7 m off for 15 s each.
  const feet = endermen.map(e => Math.floor(e.position.y)).sort((a, b) => a - b);
  const level = feet.length ? feet[Math.floor(feet.length / 2)] : null;
  // roofSites reads 2 up and down from the feet only: end1109p08b (warped forest, the body on ledges 3-10 above them) never had a site at their
  // level, every site lost its points for height or saw none, and five angry ones stood below for 15 s each. Their level is read as well.
  if (level !== null && Math.abs(level - here.y) > 2) {
    const have = new Set(all.map(s => `${s.cell.x},${s.cell.y},${s.cell.z}`));
    for (const site of roofSites(world, { x: here.x, y: level, z: here.z }, reach, undefined, 2000)) {
      if (have.has(`${site.cell.x},${site.cell.y},${site.cell.z}`)) continue;
      all.push({ ...site, distance: Math.round(Math.hypot(site.cell.x - here.x, site.cell.y - here.y, site.cell.z - here.z) * 10) / 10 });
    }
  }
  // The nearest first when there are very many (each site reads a line to every enderman).
  const entities = Object.values(bot.entities ?? {});
  const occupied = (cell: Cell) => roofCellOccupied(entities, bot.entity.id, cell);
  let late = false;
  const sites = all.sort((a, b) => a.distance - b.distance).slice(0, 300).flatMap((site, index) => {
    // The nearest are read first; past the budget the rest are left (at least 20 are read, so a slow world still has a site to name).
    if (late || (index >= 20 && index % 10 === 0 && Date.now() > deadline)) { late = true; return []; }
    const done = completedRoof(world, read, site.cell);
    if (!done) return [];
    const { plan, future } = done;
    const from = { x: site.cell.x + 0.5, y: site.cell.y, z: site.cell.z + 0.5 };
    // seenCap: a caller that only needs a good site, not the full count (the fight's stop line), reads at most that many eyes per site.
    const visible = new Set(huntCandidates(future, from, endermen, site.cell, occupied, seenCap).map(e => Number(e.id)));
    const seenIds = endermen.filter(e => visible.has(Number(e.id))).map(e => Number(e.id));
    const floor = String(read(site.cell.x, site.cell.y - 1, site.cell.z)?.name ?? 'unknown').replace(/^minecraft:/u, '');
    return [{ cell: site.cell, blocks: plan.placements.length, distance: site.distance, seen: seenIds.length, seenIds, open: roofSiteOpenness(future, site.cell),
      above: level === null ? 0 : site.cell.y - level, floor, treeTop: isTreeTopFloor(floor) }];
  });
  // The eyes seen now and the openness together (a fully open site counts as four eyes): the snapshot alone chose a thicket that saw one.
  // A site more than 2 above where they stand loses three points a block: an angry enderman walks to her, it does not climb a hill or a tower
  // (end1109p03: a site 4-8 above that saw 5 eyes won at one point a block; #416 and #789 stood angry below for 15 s each, four fights).
  // A tree top loses TREE_TOP_PENALTY: its openness is height over the forest, not a clearing they walk into (run 10, see EndermanRoofSite).
  const worth = (s: EndermanRoofSite) => s.seen + s.open / 25 - 3 * Math.max(0, s.above - 2) - (s.treeTop ? TREE_TOP_PENALTY : 0);
  sites.sort((a, b) => worth(b) - worth(a) || a.blocks - b.blocks || a.distance - b.distance);
  // 11/30: a site more than PICK_DY_MAX above or below where they stand is never chosen (9-13 off took 25-128 s or never: the plateau hut of 11/29 sat about 27 above
  // the forest), nor one whose ground does not walk out to the 10-16 m ring they jump to (a tree top, a plateau with a cliff all round). Only the best few are read for this.
  // Each read of the ground has its own cap (ROOF_WALK_SITE_MS) and the whole has the deadline: at least ROOF_WALK_MIN sites are read, then the clock decides.
  // 11/30, run 8a, fifth try: the sites read round a hollow of about 300 cells of floor were in the hollow, and an enderman had no way to walk into it (three angry ones
  // stood off for 8 s each: "no way to the roof"). A site whose ground an enderman walks to it from is a closed pocket that none of the endermen in range stand in is read
  // after the others (not left out: the count may be wrong, and a hunt with nothing else still has it). Each count is cut at its own time and at the read's deadline: past it
  // the order is as it was.
  const fit: EndermanRoofSite[] = [], behind: EndermanRoofSite[] = [];
  let read1 = 0, counted = 0;
  // The counts have a share of the read's own budget (a quarter of what is left when they begin) and each its own cap; at most ROOF_WAY_SITES sites are counted.
  const wayUntil = Date.now() + Math.max(0, (deadline - Date.now()) * ROOF_WAY_SHARE);
  // Closed ground no enderman of the read stands on (walkPocket 'in'). A site whose whole ring lies on one of them has nobody walking to it either: whatever walks to a ring cell of
  // it walks to a cell of that ground (a way is a chain of steps), so the count of the first such site answers for the rest of its hollow, and they are not counted again.
  const empty: Array<{ has(cell: Cell): boolean; cells: number }> = [];
  const noOne = (site: EndermanRoofSite, cells: number): EndermanRoofSite => ({ ...site, walk: { comers: 0, of: endermen.length, cells } });
  for (const site of sites) {
    if (fit.length >= limit) break;
    if (level !== null && Math.abs(site.above) > PICK_DY_MAX) continue;
    if (read1 >= ROOF_WALK_MIN && Date.now() > deadline) break;
    read1++;
    if (!roofWalkable(read, site.cell, undefined, Math.min(deadline + 200, Date.now() + ROOF_WALK_SITE_MS))) continue;
    if (endermen.length) {
      try {
        const ring = roofApproach(read, site.cell);
        const ground = ring.length ? empty.find(g => ring.every(cell => g.has(cell))) : undefined;
        if (ground) { behind.push(noOne(site, ground.cells)); continue; }
        const left = Math.min(POCKET_MAX_MS, wayUntil - Date.now());
        if (ring.length && left > 5 && counted < ROOF_WAY_SITES) {
          counted++;
          const way = endermenWalkTo(read, site.cell, endermen.map(e => e.position), { maxMs: left });
          if (way.state === 'closed') {
            if (way.comers === 0) { empty.push({ has: way.pocket.has, cells: way.cells }); behind.push(noOne(site, way.cells)); continue; }
            fit.push({ ...site, walk: { comers: way.comers, of: way.of, cells: way.cells } });
            continue;
          }
        }
      } catch { /* the order as it was */ }
    }
    fit.push(site);
  }
  return { sites: [...fit, ...behind].slice(0, limit), endermen: endermen.length };
}
