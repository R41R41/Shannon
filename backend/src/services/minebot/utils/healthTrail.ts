/**
 * How fast the body's health has been falling, from the health it had in the last few seconds (11/30, the 11/29 death by piglins: a blow was 3.7 and one came every second, and the
 * flee waited for a fixed 8 or less, which the body reached 1 s before it died). The flee starts at the health that three more seconds of the same fall would take to zero from the
 * floor's own limit, between FLEE_FLOOR (the fixed limit it had) and FLEE_CEILING.
 */
export const LOSS_WINDOW_MS = 4000;
export const LOSS_LOOKAHEAD_S = 3;
/** The shortest time a fall is read over: one blow of 4.5 taken at once is 2 a second, not 4.5 (a single hit does not start the flee above its old limit). */
export const LOSS_MIN_S = 2;
export const FLEE_FLOOR = 8;
export const FLEE_CEILING = 12;
import { isThreatEntity } from './hostileMobHints.js';
import { recentHitsOf } from './hitRecord.js';
import { nativeActionHost } from '../execution/ActionExecution.js';
type Sample = { at: number; health: number };
/** 11/30 (F3): health that fell for a reason that is not a fight is not read as one: a fall of 9 must not lift the flee's line to 12 for the next four seconds. */
const NOT_A_FIGHT = /^(lava|in_fire|on_fire|hot_floor|wither|poison|starve|drown|suffocation|own_bed_explosion)/u;
/** A blow is read for this long after the fall of health it caused (the server's damage packet comes just before the health update). */
const BLOW_READ_MS = 2000;
/** An unnamed fall (no record of who, or 'environment') counts only with an enemy this near. */
export const UNNAMED_FALL_ENEMY_M = 8;
interface TrailBody {
  health?: number;
  entity?: { position?: { distanceTo(other: unknown): number } } | null;
  entities?: Record<string, { name?: string | null; type?: string | null; metadata?: unknown[]; position?: unknown; isValid?: boolean } | undefined>;
  registry?: { entitiesByName?: Record<string, { type?: string } | undefined> } | null;
}
/**
 * Whether a fall of health just now counts toward the flee's line (a fight): a blow with an attacker (a creature, an arrow's shooter) does; a fall that the record names as lava, fire, a burn, poison, hunger, drowning, a
 * suffocation or the body's own bed blast does not; one with no record or only 'environment' (a fall, which reads so) counts only with a threat within UNNAMED_FALL_ENEMY_M. Read-only over `hitRecord`.
 */
export function fallIsAFight(bot: TrailBody, now = Date.now()): boolean {
  let recent: Array<{ at: string; attackerId: number | null; attackerType: string }> = [];
  try { recent = recentHitsOf(nativeActionHost(bot as object)).filter(hit => Math.abs(Date.now() - Date.parse(hit.at)) <= BLOW_READ_MS); } catch { recent = []; }
  if (recent.some(hit => hit.attackerId !== null)) return true;
  if (recent.length && recent.every(hit => NOT_A_FIGHT.test(hit.attackerType))) return false;
  const at = bot.entity?.position;
  if (!at) return false;
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity?.position || entity.isValid === false) continue;
    const name = String(entity.name ?? '').toLowerCase();
    if (!name || !isThreatEntity({ name, type: entity.type, metadata: entity.metadata }, bot.registry?.entitiesByName?.[name]?.type, now, bot as never)) continue;
    try { if (at.distanceTo(entity.position) <= UNNAMED_FALL_ENEMY_M) return true; } catch { /* a position that cannot be measured is not near */ }
  }
  return false;
}
const trails = new WeakMap<object, Sample[]>();

/** Notes the body's health now (once per change); the flee asks every tick, so no listener is needed. */
export function noteHealth(bot: TrailBody, now = Date.now()): void {
  const health = Number(bot.health);
  if (!Number.isFinite(health)) return;
  // The trail is the native body's, whichever view of it asks (a port made again for each hand has no trail of its own).
  const key = nativeActionHost(bot as object);
  let trail = trails.get(key);
  if (!trail) trails.set(key, trail = []);
  // A fall that was not a fight is taken out of the trail: the samples before it come down by it, so that no fall is seen between them and now.
  if (trail.length && health < trail[trail.length - 1].health && !fallIsAFight(bot, now)) {
    const drop = trail[trail.length - 1].health - health;
    for (const sample of trail) sample.health -= drop;
  }
  if (!trail.length || trail[trail.length - 1].health !== health) trail.push({ at: now, health });
  while (trail.length > 1 && now - trail[1].at > LOSS_WINDOW_MS) trail.shift();
}

/** Health lost per second over the window: the fall from the highest health in it to now, over the time since it first fell (at least LOSS_MIN_S: one blow is not a rate). */
export function lossPerSecond(samples: readonly Sample[], health: number, now: number): number {
  let peak = health, peakAt = now;
  for (const sample of samples) {
    if (sample.health > peak) { peak = sample.health; peakAt = sample.at; }
  }
  // The time at which it last held that peak: the next sample after it is when it first fell.
  const fell = samples.find(sample => sample.at > peakAt && sample.health < peak);
  const since = fell ? fell.at : now;
  return Math.max(0, peak - health) / Math.max(LOSS_MIN_S, (now - Math.min(since, now)) / 1000);
}

/** The health at or below which the flee starts, from the fall of the last seconds. */
export function fleeLimitFromLoss(samples: readonly Sample[], health: number, now: number): number {
  const wanted = Math.ceil(lossPerSecond(samples, health, now) * LOSS_LOOKAHEAD_S);
  return Math.min(FLEE_CEILING, Math.max(FLEE_FLOOR, wanted));
}

export function dynamicFleeHealth(bot: TrailBody, now = Date.now()): number {
  noteHealth(bot, now);
  return fleeLimitFromLoss(trails.get(nativeActionHost(bot as object)) ?? [], Number(bot.health ?? 20), now);
}
