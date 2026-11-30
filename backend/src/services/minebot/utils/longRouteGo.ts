/**
 * A far go along the coarse route (11/30). go() calls `goByLongRoute` before its own walk: the body is brought to the end of the route, waypoint by waypoint, by go's own walk (so the
 * fine pathfinding, the reflexes and the digging are all go's), with a boat where the route says water is worth one; go's own walk then does the last stretch.
 * Returns null when the trip is not one for a route (near, not the overworld, no way drawn), so go goes as before. Only a go of the head's own hand, with one place, is to call it
 * (contract-far.md: the go the body runs inside other actions does not).
 *
 * What this adds to go: the way round trees, cliffs and lava drawn on the map, a height to keep (a walk that goes down a cave under a leg's floor is not the way), the boat anywhere on the
 * way (not only at the start), and the trip's clock. What outlasts one action (the trip a reflex or the act's time cut, the boat's pace) is kept on the native body, not on the motor port
 * an action is given.
 */
import { createLogger } from '../../../utils/logger.js';
import { nativeActionHost } from '../execution/ActionExecution.js';
import { CELL } from './coarseMap.js';
import { coarseMapOf, type CoarseHandle } from './coarseMapBot.js';
import { boatPaceOf, boatMakeSeconds } from './boatPlan.js';
import { BOAT_REJOIN_M, boatFromWood, boatHeld, boatModMayBePresent, crossByBoat, floatingBoatNear, type CrossResult } from './boatCrossing.js';
import { inOverworld } from './farLegs.js';
import { lifeOf } from './life.js';
import { carryFits, RouteRun, routeLogLine, routeWords, type Carry, type RouteSummary } from './longRouteRun.js';
import type { StepContext, StepOutcome } from './primitives/common.js';

const log = createLogger('Minebot:LongRoute');

/**
 * A go this far (m, straight) takes the route. Under it the straight walk is as good: for pairs of random points over the explored ground, the route beat the straight line in 2 of 40 at
 * 40 to 64 m, 6 of 40 at 64 to 100, 10 of 40 at 100 to 150, 15 of 40 at 150 to 250 and 27 of 40 at 250 to 500 (by 3 s or more; the medians cross zero at about 150 m).
 */
export const LONG_ROUTE_MIN_M = 150;
/** The most the map is waited for when it is first made and its chunks are still queued (ms). */
export const MAP_WAIT_MS = 400;
/** Seconds a leg's walk may take: the way at 2.5 m/s and 20 s over, at most 90. */
export const legSeconds = (lengthM: number) => Math.min(90, Math.round(20 + lengthM / 2.5));
/** An act with a far go in it may run this long (ms); the skill's own bound (320 s) and the queue's stay as they are. */
export const FAR_ACT_MS = 300_000;
/** The stops of go that are for the body's safety: told to the head as they are, never walked again by the same way. */
export const SAFETY_STOPS: ReadonlySet<string> = new Set(['unsafe', 'lava', 'threat_exposed', 'low_floor', 'no_return']);
/** A walk that says ok but gets no nearer (3 legs, 8 m): counted as a failed leg. */
const NO_PROGRESS_LEGS = 3, NO_PROGRESS_M = 8;

/** The run of a trip a reflex or the act's time cut, kept for the go that follows it (on the native body: each action has its own motor port). */
const carried = new WeakMap<object, { trip: Carry; stay: string }>();
/** The life and the stay in this dimension (''; no record). A death or a portal between two goes makes the second another trip: the clock, the failed legs and the marks were those of another way, from another place. */
const stayOf = (host: object): string => { const view = lifeOf(host)?.view(); return view ? `${view.life}|${view.dimensionSince}` : ''; };
export const carryOf = (bot: object): Carry | undefined => {
  const host = nativeActionHost(bot), kept = carried.get(host);
  return kept && kept.stay === stayOf(host) ? kept.trip : undefined;
};

export type LegWalk = (cell: { x: number; z: number; floorY: number | null; groundY: number | null }, seconds: number) => Promise<StepOutcome>;
export type Pose = { x: number; y: number; z: number };
export interface LongRouteResult {
  summary: RouteSummary; text: string; arrived: boolean;
  /** go stopped for the body's safety: the go returns this as its own outcome and does not walk on. */
  stopped?: StepOutcome;
}

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/** Lets the chunks the body has received but the map has not read yet be read, for at most `maxMs`. */
export async function settleMap(handle: CoarseHandle, maxMs = MAP_WAIT_MS): Promise<void> {
  const until = performance.now() + maxMs;
  while (handle.pending() > 0 && performance.now() < until) { handle.pump(8); await yieldLoop(); }
}

/** How long to count on to get a boat, from what the pack holds and what floats by. */
export function boatSupply(bot: any): number {
  if (!boatModMayBePresent(bot)) return Infinity;
  const wood = boatFromWood(bot);
  return boatMakeSeconds({ held: !!boatHeld(bot), floating: !!floatingBoatNear(bot, BOAT_REJOIN_M), wood: wood?.enough ? 'enough' : wood ? 'some' : 'none' });
}

type Hand = { do?: unknown; to?: unknown; goals?: unknown } & Record<string, unknown>;
/**
 * The time an act with a far go in it is given (ms), or 0: a go hand with one absolute place at least LONG_ROUTE_MIN_M from the body in the overworld, or the place of a trip that was cut. The act's deadline is the longer of this and
 * what it has otherwise.
 */
export function routeActMs(hands: readonly Hand[], bot: any): number {
  const at = bot?.entity?.position;
  if (!at || !inOverworld(bot)) return 0;
  for (const hand of hands) {
    if (hand.do !== 'go') continue;
    const places = Array.isArray(hand.goals) ? hand.goals : [hand.to];
    const place = places.length === 1 ? places[0] as Record<string, unknown> | undefined : undefined;
    if (!place || typeof place.x !== 'number' || typeof place.z !== 'number' || ['front', 'right', 'up'].some(key => place[key] !== undefined)) continue;
    if (Math.hypot(place.x - at.x, place.z - at.z) >= LONG_ROUTE_MIN_M || carryFits(carryOf(bot), { x: place.x, z: place.z }, Date.now())) return FAR_ACT_MS;
  }
  return 0;
}

export async function goByLongRoute(ctx: StepContext, goal: { x: number; y?: number; z: number }, walk: LegWalk, deps: { now?: () => number; emit?: (line: string) => void } = {}): Promise<LongRouteResult | null> {
  const bot = ctx.bot;
  const host = nativeActionHost(bot);
  const feet = bot.entity?.position as Pose | undefined;
  if (!feet || !inOverworld(bot) || typeof bot.world?.getColumns !== 'function') return null;
  const now = deps.now ?? Date.now;
  // A trip that was cut (the act's time, a reflex) goes on from where it is even when what is left is under the distance a trip is begun for: by a go for the same place only. A near go to
  // another place meanwhile (a step aside, a drop) is the ordinary one, and leaves the trip as it is.
  const kept = carryOf(host), stay = stayOf(host);
  if (Math.hypot(goal.x - feet.x, goal.z - feet.z) < LONG_ROUTE_MIN_M && !carryFits(kept, goal, now())) return null;
  const handle = coarseMapOf(bot, deps.now);
  await settleMap(handle);
  const afloat = !!boatHeld(bot) || !!floatingBoatNear(bot, BOAT_REJOIN_M);
  const run = new RouteRun({ map: handle.map, now, params: { vBoat: boatPaceOf(bot), makeSec: boatSupply(bot), boatFromWater: afloat } });
  const first = await run.begin({ x: feet.x, z: feet.z }, goal, kept);
  carried.delete(host);
  if ((!first.ok && first.legs.length === 0) || first.lengthM < 2 * CELL) return null;
  const here = (): { x: number; z: number } => { const p = bot.entity?.position ?? feet; return { x: p.x, z: p.z }; };
  const remaining = () => Math.hypot(goal.x - here().x, goal.z - here().z);
  const notes: string[] = [];
  const marks: number[] = [];
  let stopped: StepOutcome | undefined;
  try {
    for (let leg = run.currentLeg(); leg; leg = run.currentLeg()) {
      if (!inOverworld(bot)) { run.stop('dimension'); break; }
      const left = (ctx.deadline - now()) / 1000;
      if (left < 8) { run.stop('act_time'); break; }
      ctx.progress?.(`遠くへの道：あと ${Math.round(remaining())}m`);
      if (leg.kind === 'boat' && leg.from) {
        const rowed = await rowLeg(ctx, leg, walk, left);
        if (!rowed.walked) await run.legFailed(here());
        else if (rowed.result?.rowed) await run.legDone(here());
        else { if (rowed.result?.said) notes.push(rowed.result.said); await run.boatFailed(here()); }
        continue;
      }
      const out = await walk({ x: leg.to.x, z: leg.to.z, floorY: leg.floorY, groundY: leg.groundY }, Math.max(5, Math.min(legSeconds(leg.lengthM), Math.floor(left) - 3)));
      if (!out.ok && out.reason && SAFETY_STOPS.has(out.reason)) { stopped = out; run.stop('safety'); break; }
      if (!out.ok) { await run.legFailed(here()); continue; }
      marks.push(remaining());
      if (marks.length > NO_PROGRESS_LEGS && marks[marks.length - 1 - NO_PROGRESS_LEGS]! - marks[marks.length - 1]! < NO_PROGRESS_M) { marks.length = 0; await run.legFailed(here()); continue; }
      await run.legDone(here());
    }
  } catch (error) {
    // Cut from outside (a reflex, the command's end): the clock and what was learned wait for the go that follows.
    carried.set(host, { trip: run.carry(), stay });
    throw error;
  }
  const summary = run.summary(here());
  // The act's time ran out: the next go for the same place goes on from where the body is.
  if (summary.reason === 'act_time') carried.set(host, { trip: run.carry(), stay });
  (deps.emit ?? ((line: string) => log.info(line)))(routeLogLine(summary));
  // A way that got nowhere leaves the go as it was (and the boat part of go with it).
  if (!stopped && summary.end !== 'arrived' && summary.progressM === 0) return null;
  const text = stopped ? stopped.text : [routeWords(summary), ...notes].join('。');
  return { summary, text, arrived: summary.end === 'arrived', ...(stopped ? { stopped } : {}) };
}

/** A boat leg: to the shore it goes in from, then the crossing (boatCrossing.ts) to the far shore. `walked` is false when the shore could not be reached (a failed leg, not a boat that cannot be used). */
async function rowLeg(ctx: StepContext, leg: { from?: { x: number; z: number }; to: { x: number; z: number }; groundY: number | null; floorY: number | null }, walk: LegWalk, leftSec: number): Promise<{ walked: boolean; result?: CrossResult }> {
  const bot = ctx.bot;
  const feet = bot.entity.position as Pose;
  if (leg.from && Math.hypot(leg.from.x - feet.x, leg.from.z - feet.z) > 6) {
    const reached = await walk({ x: leg.from.x, z: leg.from.z, floorY: leg.floorY, groundY: leg.groundY }, Math.max(5, Math.min(60, Math.floor(leftSec) - 3)));
    if (!reached.ok) return { walked: false };
  }
  const to = { x: Math.floor(leg.to.x), y: Math.floor(leg.groundY ?? feet.y), z: Math.floor(leg.to.z) };
  const result = await crossByBoat(ctx, to, cell => walk({ x: cell.x, z: cell.z, floorY: null, groundY: null }, 30), { startWithin: 24, minRun: 20, scanM: 400 });
  return { walked: true, result };
}
