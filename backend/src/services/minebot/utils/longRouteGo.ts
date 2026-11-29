/**
 * A far go along the coarse route (11/30). go() calls `goByLongRoute` before its own walk, the way it calls the boat part: the body is brought to the end of the route, waypoint by waypoint,
 * by go's own walk (so the fine pathfinding, the reflexes and the digging are all go's), with a boat where the route says water is worth one; go's own walk then does the last stretch.
 * Returns null when the trip is not one for a route (near, not the overworld), so go goes as before.
 *
 * What this adds to go: the way round trees, cliffs and lava drawn on the map, a height to keep (a walk that goes down a cave under a leg's floor is not the way), the boat anywhere on the
 * way (not only at the start), and the trip's clock. A reflex that cuts the go leaves the trip's clock and what it learned in `carryOf(bot)`, and the go the body runs again after the
 * reflex goes on from there.
 */
import { createLogger } from '../../../utils/logger.js';
import { coarseMapOf, type CoarseHandle } from './coarseMapBot.js';
import { boatPaceOf, boatMakeSeconds } from './boatPlan.js';
import { BOAT_REJOIN_M, boatFromWood, boatHeld, boatModMayBePresent, crossByBoat, floatingBoatNear, type CrossResult } from './boatCrossing.js';
import { inOverworld } from './farLegs.js';
import { RouteRun, routeLogLine, routeWords, type Carry, type RouteSummary } from './longRouteRun.js';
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

/** The run of a trip a reflex or the end of the command cut, kept for the go that follows it. */
const carried = new WeakMap<object, Carry>();
export const carryOf = (bot: object): Carry | undefined => carried.get(bot);

export type LegWalk = (cell: { x: number; z: number; floorY: number | null }, seconds: number) => Promise<StepOutcome>;
export type Pose = { x: number; y: number; z: number };
export interface LongRouteResult { summary: RouteSummary; text: string; arrived: boolean }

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

export async function goByLongRoute(ctx: StepContext, goal: { x: number; y?: number; z: number }, walk: LegWalk, deps: { now?: () => number; emit?: (line: string) => void } = {}): Promise<LongRouteResult | null> {
  const bot = ctx.bot;
  const feet = bot.entity?.position as Pose | undefined;
  if (!feet || !inOverworld(bot) || typeof bot.world?.getColumns !== 'function') return null;
  if (Math.hypot(goal.x - feet.x, goal.z - feet.z) < LONG_ROUTE_MIN_M) return null;
  const handle = coarseMapOf(bot, deps.now);
  await settleMap(handle);
  const now = deps.now ?? Date.now;
  const run = new RouteRun({ map: handle.map, now, params: { vBoat: boatPaceOf(bot), makeSec: boatSupply(bot) } });
  const first = await run.begin({ x: feet.x, z: feet.z }, goal, carried.get(bot));
  carried.delete(bot);
  if (!first.ok && first.legs.length === 0) return null;
  const here = (): { x: number; z: number } => { const p = bot.entity?.position ?? feet; return { x: p.x, z: p.z }; };
  try {
    for (let leg = run.currentLeg(); leg; leg = run.currentLeg()) {
      const left = (ctx.deadline - now()) / 1000;
      if (left < 8) { run.stop('act_time'); break; }
      ctx.progress?.(`遠くへの道：あと ${Math.round(Math.hypot(goal.x - here().x, goal.z - here().z))}m`);
      if (leg.kind === 'boat' && leg.from) {
        const crossed = await rowLeg(ctx, leg, walk, left);
        if (crossed.rowed) await run.legDone(here());
        else await run.boatFailed(here());
        continue;
      }
      const out = await walk({ x: leg.to.x, z: leg.to.z, floorY: leg.floorY }, Math.max(5, Math.min(legSeconds(leg.lengthM), Math.floor(left) - 3)));
      if (out.ok) await run.legDone(here());
      else await run.legFailed(here());
    }
  } catch (error) {
    // Cut from outside (a reflex, the command's end): the clock and what was learned wait for the go that follows.
    carried.set(bot, run.carry());
    throw error;
  }
  const summary = run.summary(here());
  (deps.emit ?? ((line: string) => log.info(line)))(routeLogLine(summary));
  return { summary, text: routeWords(summary), arrived: summary.end === 'arrived' };
}

/** A boat leg: to the shore it goes in from, then the crossing (boatCrossing.ts) to the far shore. */
async function rowLeg(ctx: StepContext, leg: { from?: { x: number; z: number }; to: { x: number; z: number }; groundY: number | null; floorY: number | null }, walk: LegWalk, leftSec: number): Promise<CrossResult> {
  const bot = ctx.bot;
  const feet = bot.entity.position as Pose;
  if (leg.from && Math.hypot(leg.from.x - feet.x, leg.from.z - feet.z) > 6) {
    const reached = await walk({ x: leg.from.x, z: leg.from.z, floorY: leg.floorY }, Math.max(5, Math.min(60, Math.floor(leftSec) - 3)));
    if (!reached.ok) return { rowed: false, said: '' };
  }
  const to = { x: Math.floor(leg.to.x), y: Math.floor(leg.groundY ?? feet.y), z: Math.floor(leg.to.z) };
  return crossByBoat(ctx, to, cell => walk({ x: cell.x, z: cell.z, floorY: null }, 30), { startWithin: 24, minRun: 20, scanM: 400 });
}
