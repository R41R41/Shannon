import { nativeActionHost } from '../execution/ActionExecution.js';
import { isThreat, reflexHeld } from './floorReflexes.js';
import { recentHitsOf } from './hitRecord.js';
import { threatExposure } from './threatExposure.js';
import { StepStopped, wait, type StepContext } from './primitives/common.js';

/**
 * Who else is after the body while it hunts endermen (11/30, review of the hunt hand: the 11/29 death in the Nether, and "a hunt that goes on while piglins come").
 * The hunt stares, strikes and waits; it never looked at anything but its endermen, and the planner's fight mark stopped the floor's reflexes for every enemy
 * (combatOwner). A threat here is what the floor already calls one (`isThreat`: a piglin at a body without gold, a brute, a hoglin, a zombified piglin that has struck,
 * an angry enderman, the hostile kinds); the enderman itself is the hunt's own business and never counts. Gold armour and a calm zombified piglin are not threats.
 */
/** How near each kind must be to count: a walker in 8 m, the heavy ones (their blow takes half the health) in 10 m, shooters (arrows, fire) in 16 m. */
export const THREAT_NEAR_M = 8;
export const THREAT_HEAVY_M = 10;
export const THREAT_SHOT_M = 16;
const HEAVY = new Set(['piglin_brute', 'hoglin', 'zoglin']);
const SHOOTERS = new Set(['skeleton', 'stray', 'bogged', 'blaze', 'ghast']);
/** How long the hand stands aside for the reflexes before it gives the body back to the planner with `danger`. */
export const THREAT_YIELD_MS = 10_000;
/** How long a blow taken while the hand stands aside counts: the one that gave it may be dead or gone by then (the floor's reflex is there to kill it). One still about counts as near. */
export const STRUCK_FRESH_MS = 2_000;

export interface HuntThreat { name: string; id: number | null; distance: number | null; how: 'near' | 'struck' }

export const threatRange = (name: string): number => HEAVY.has(name) ? THREAT_HEAVY_M : SHOOTERS.has(name) ? THREAT_SHOT_M : THREAT_NEAR_M;

/**
 * The nearest creature that is after the body (not an enderman), or the one that struck it since `since` (ms since the epoch; 0: not looked at). Null when none.
 * "Near" is by the kind's own range and only when it can see or walk to the body (a walled-off one does not count).
 */
export function huntThreat(bot: any, since = 0, now = Date.now()): HuntThreat | null {
  const me = bot?.entity?.position;
  if (!me) return null;
  let best: HuntThreat | null = null;
  for (const entity of Object.values(bot.entities ?? {}) as any[]) {
    if (!entity || entity === bot.entity || !entity.position || entity.isValid === false) continue;
    const name = String(entity.name ?? '').toLowerCase();
    if (!name || name === 'enderman' || name === 'item' || entity.type === 'player') continue;
    const distance = entity.position.distanceTo(me);
    if (distance > threatRange(name)) continue;
    let threat = false;
    try { threat = isThreat(bot, entity); } catch { threat = false; }
    if (!threat) continue;
    try { if (threatExposure(bot, entity) === 'sealed') continue; } catch { /* unknown: it counts */ }
    if (!best || distance < (best.distance ?? Infinity)) best = { name, id: typeof entity.id === 'number' ? entity.id : null, distance, how: 'near' };
  }
  if (best) return best;
  if (since > 0) {
    try {
      const hit = recentHitsOf(nativeActionHost(bot)).filter(entry => entry.attackerId !== null && entry.attackerType !== 'enderman'
        && Date.parse(entry.at) >= since).pop();
      if (hit) {
        const entity = bot.entities?.[hit.attackerId as number];
        return { name: hit.attackerType, id: hit.attackerId, distance: entity?.position ? entity.position.distanceTo(me) : null, how: 'struck' };
      }
    } catch { /* the record is not there */ }
  }
  return null;
}

export function threatWords(threat: HuntThreat): string {
  const where = threat.distance === null ? '' : ` ${Math.round(threat.distance * 10) / 10}m`;
  return `${threat.how === 'struck' ? 'エンダーマン以外に打たれた' : 'エンダーマン以外の敵が近い'}（${threat.name}${threat.id === null ? '' : ` #${threat.id}`}${where}）`;
}

/**
 * Stands aside while a threat is about: waits (200 ms steps) while a reflex holds the body or the threat is still near, for `windowMs` at most.
 * Clear: no reflex holds the body, nothing is near, and no blow in the last STRUCK_FRESH_MS (one taken before the wait began is the reflex's, not looked at again).
 * A reflex that takes a lease cuts the act itself (StepStopped): that rises to the caller, and the act layer goes on with the hunt after the reflex (goResume).
 */
export async function waitOutThreat(ctx: StepContext, bot: any, windowMs = THREAT_YIELD_MS, endAt = Infinity): Promise<{ clear: boolean; threat: HuntThreat | null; waitedMs: number }> {
  const began = Date.now(), until = Math.min(began + windowMs, endAt);
  const about = () => huntThreat(bot, Math.max(began, Date.now() - STRUCK_FRESH_MS));
  let threat: HuntThreat | null = about();
  while (Date.now() < until) {
    if (ctx.stop?.aborted) throw new StepStopped(String(ctx.stop.reason));
    if (Number(bot.health ?? 20) <= 0) break;
    if (!reflexHeld(bot) && !threat) break;
    await wait(ctx, 200);
    threat = about();
  }
  const last = about(), clear = !reflexHeld(bot) && !last;
  return { clear, threat: clear ? null : last ?? threat, waitedMs: Date.now() - began };
}
