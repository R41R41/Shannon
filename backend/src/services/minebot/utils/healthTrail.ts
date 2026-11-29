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
type Sample = { at: number; health: number };
const trails = new WeakMap<object, Sample[]>();

/** Notes the body's health now (once per change); the flee asks every tick, so no listener is needed. */
export function noteHealth(bot: { health?: number }, now = Date.now()): void {
  const health = Number(bot.health);
  if (!Number.isFinite(health)) return;
  let trail = trails.get(bot);
  if (!trail) trails.set(bot, trail = []);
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

export function dynamicFleeHealth(bot: { health?: number }, now = Date.now()): number {
  noteHealth(bot, now);
  return fleeLimitFromLoss(trails.get(bot) ?? [], Number(bot.health ?? 20), now);
}
