import { burningInSight, hostileWithin } from '../floorReflexes.js';
import { itemFoodPoints } from '../foodPoints.js';
import { RAW_FOOD } from '../nightGate.js';
import { eat } from './body.js';
import { wait, type StepContext } from './common.js';

/**
 * The wait hand as a mending wait (run 10, 261114shannon_endra10: of the seven waits the head sent, all seven were "eat, then wait N s to mend",
 * 95 s waited in all). The body did the N seconds as told: health came to 20 a few seconds in (cooked beef's saturation mends a point every half
 * second) and the rest was stood through (B: wait 20 at 14.4, full at about 4 s, 17 s stood); or the bar fell to 17, where health no longer comes
 * back, and the body stood hurt (D: wait 20 at 7.2 / 17, 20 s and not a point back), because the floor's mending meal does not cut a running act.
 * A player waiting to mend eats when the bar is not full and goes as soon as health is full. So does this wait, when it is begun hurt or after an
 * eat in the same act: it eats when hurt and the bar is under 20 (cooked food first, as the floor's mending meal), and ends at full health. A
 * furnace batch still smelting here keeps the wait to its seconds (that wait may be the furnace's). A wait begun unhurt with no eat before it is
 * a plain wait, as before.
 */
const FULL_HEALTH = 20;
const POLL_MS = 250;
/** A meal (1.6 s) is begun only with this much of the wait left. */
const MEAL_ROOM_MS = 1000;
/** The floor's mending meal keeps 8 m from an open threat (`MEND_HOSTILE_NEAR`), and the burning one in a shooter's sight above 5 health. */
const MEND_HOSTILE_NEAR = 8;
const BURNING_MEAL_HEALTH = 5;
/** Never eaten to mend: what poisons or teleports, the last resort, and the golden apples (kept for a fight). */
const NOT_FOR_MENDING = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit', 'suspicious_stew', 'golden_apple', 'enchanted_golden_apple']);

/** What to eat now while waiting to mend, or null: hurt with the bar under 20, cooked (not raw) food, the most filling first. */
export function mendingMealOf(bot: any): string | null {
  const health = Number(bot.health ?? FULL_HEALTH), food = Number(bot.food ?? 20);
  if (!(health < FULL_HEALTH && food < 20) || bot.entity?.isInLava) return null;
  try { if (hostileWithin(bot, MEND_HOSTILE_NEAR, true, true)) return null; } catch { return null; }
  try { if (health > BURNING_MEAL_HEALTH && burningInSight(bot)) return null; } catch { /* unread: not burning */ }
  const names = [...new Set(((bot.inventory?.items?.() ?? []) as Array<{ name: string }>).map(item => item.name))]
    .filter(name => !NOT_FOR_MENDING.has(name) && !RAW_FOOD.has(name) && itemFoodPoints(bot, name) > 0)
    .sort((a, b) => itemFoodPoints(bot, b) - itemFoodPoints(bot, a));
  return names[0] ?? null;
}

/** A furnace batch in this dimension not yet due: the wait may be for it. */
function furnaceSmelting(bot: any, now: number): boolean {
  const here = String(bot.game?.dimension ?? '');
  return (Array.isArray(bot.activeFurnaces) ? bot.activeFurnaces : [])
    .some((batch: any) => Number.isFinite(batch?.readyAt) && batch.readyAt > now && !(batch.dimension && here && batch.dimension !== here));
}

export interface MendWait {
  waitedMs: number;
  /** Ended at full health before its seconds. */
  healed: boolean;
  /** Health when the wait began. */
  from: number;
  /** What it ate while waiting, in order. */
  meals: string[];
}

/** Waits `ms`; begun hurt or after an eat (`afterEat`), a mending wait: eats when hurt and not full, ends at full health. */
export async function mendWait(ctx: StepContext, ms: number, options: { afterEat?: boolean } = {}): Promise<MendWait> {
  const bot = ctx.bot, start = Date.now(), end = start + Math.max(0, ms);
  const from = Number(bot.health ?? FULL_HEALTH), meals: string[] = [];
  if (!(from < FULL_HEALTH || options.afterEat)) {
    await wait(ctx, ms);
    return { waitedMs: Date.now() - start, healed: false, from, meals };
  }
  const refused = new Set<string>();
  for (;;) {
    const now = Date.now();
    if (Number(bot.health ?? FULL_HEALTH) >= FULL_HEALTH && !furnaceSmelting(bot, now)) return { waitedMs: now - start, healed: now < end, from, meals };
    if (now >= end) break;
    const meal = end - now >= MEAL_ROOM_MS && typeof bot.consume === 'function' ? mendingMealOf(bot) : null;
    if (meal && !refused.has(meal)) {
      const eaten = await eat(ctx, { item: meal });
      if (eaten.ok && eaten.goal !== 'already') meals.push(meal);
      else refused.add(meal);
      continue;
    }
    await wait(ctx, Math.min(POLL_MS, end - now));
  }
  return { waitedMs: Date.now() - start, healed: false, from, meals };
}
