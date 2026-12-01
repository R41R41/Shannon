import { lieDown } from './bedClock.js';

/**
 * Lying in a bed until the morning (owner, 2026-12-01). The body got up by a clock of its own (10 s after it lay down, 15 s in the use hand), so with other players on the server
 * she was out of the bed before they had lain down, and the night never passed. The wake event alone does not say it either: the server sends the same wake for the morning, a hit
 * and a broken bed (mineflayer's entityWake has no reason), and a wake in the middle of the night was told to the head as "slept to the morning". Here the morning is read from the
 * world: the hour is out of the night and there is no thunderstorm. Until then the body stays in the bed, and the clocks that would cut the wait do not run (utils/bedClock).
 */

/** The game's own hours for lying down (mineflayer's bed.js and the server); a thunderstorm is the other time one may. */
export const NIGHT_FROM = 12542;
export const NIGHT_TO = 23459;
export const isNight = (timeOfDay: number) => timeOfDay >= NIGHT_FROM && timeOfDay <= NIGHT_TO;

/** How often the bed is looked at: a stop, a wake and the hour are seen within this. */
const LOOK_MS = 200;
/**
 * After a wake the hour here may still be the night's. The server sends its hour about once a second, and later than that when it runs slowly (a review on 12/1: more than 3 s at
 * fewer than 7 ticks a second, and a morning was told as a wake in the night). What it sends after the wake is the hour that goes with the wake, so this many of them decide it
 * (one more than needed). With none, the wake is called one in the night after WAKE_HOUR_MS.
 */
const WAKE_HOURS = 2;
const WAKE_HOUR_MS = 10_000;
/** The morning by the hour with no wake heard: the body is said to be through the night after this (its caller gets it up). */
const NO_WAKE_MS = 2_000;
/** The hour not moving for this long (the daylight cycle is off): no morning will come. */
export const HOUR_STOPPED_MS = 60_000;
/** A bound no real night reaches: a whole day of the game (a night is 546 s at 20 ticks a second, and twice that on a server at half speed). */
export const SLEEP_MOST_MS = 1_200_000;
/** The caller is told that the body is still waiting: first after this, then at each of the next. */
const FIRST_WORD_MS = 10_000;
const NEXT_WORD_MS = 60_000;

/**
 * How the wait ended. `morning`: out of the night (the body may still lie in the bed when no wake was heard). `woken`: got up in the night (a hit, the bed gone, another's doing).
 * `stopped`: the caller's stop. `out_of_time` and `hour_stopped`: still in the bed, the time it may take is over or the hour does not move.
 */
export type SleepEnd = 'morning' | 'woken' | 'stopped' | 'out_of_time' | 'hour_stopped';

export interface SleeperBot {
  isSleeping?: boolean;
  health?: number;
  isRaining?: boolean;
  thunderState?: number;
  time?: { timeOfDay?: number };
  once(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

export interface SleepWait {
  /** The most the wait may take (ms); none: SLEEP_MOST_MS, so that only the morning, a wake, a stop or an hour that does not move ends it. */
  mostMs?: number;
  stopped?: () => boolean;
  /** Called while it waits, with the seconds of the night left by the hour (null by day, in a storm). */
  waiting?: (nightLeft: number | null) => void;
}

const hourOf = (bot: Pick<SleeperBot, 'time'>) => Number(bot.time?.timeOfDay ?? -1);

/** Out of the night and no thunderstorm: what the server itself gets the sleepers up for. */
export function isMorning(bot: Pick<SleeperBot, 'time' | 'isRaining' | 'thunderState'>): boolean {
  const hour = hourOf(bot);
  return hour >= 0 && !isNight(hour) && !(!!bot.isRaining && Number(bot.thunderState ?? 0) > 0);
}

/** The seconds of the night left at the game's own pace (20 ticks a second); null when it is not night. */
export function nightSecondsLeft(bot: Pick<SleeperBot, 'time'>): number | null {
  const hour = hourOf(bot);
  return isNight(hour) ? Math.ceil((NIGHT_TO + 1 - hour) / 20) : null;
}

const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** Waits in the bed the body has just lain down in. Nothing here gets the body up: the caller does, by how it ended. */
export async function sleepUntilMorning(bot: SleeperBot, options: SleepWait = {}): Promise<SleepEnd> {
  const began = Date.now(), health = Number(bot.health ?? 20), until = began + (options.mostMs ?? SLEEP_MOST_MS);
  let woke = false, lay = !!bot.isSleeping;
  let hour = hourOf(bot), hourAt = began, morningAt: number | null = null, nextWord = began + FIRST_WORD_MS;
  const onWake = () => { woke = true; };
  const up = lieDown(bot);
  try {
    bot.once('wake', onWake);
    for (;;) {
      if (options.stopped?.()) return 'stopped';
      lay ||= !!bot.isSleeping;
      if (woke || (lay && !bot.isSleeping)) return await wokenFor(bot, health, options);
      const now = Date.now();
      if (hourOf(bot) !== hour) { hour = hourOf(bot); hourAt = now; }
      if (isMorning(bot)) {
        morningAt ??= now;
        if (now - morningAt >= NO_WAKE_MS) return 'morning';
      } else morningAt = null;
      if (now >= until) return 'out_of_time';
      if (now - hourAt >= HOUR_STOPPED_MS) return 'hour_stopped';
      if (now >= nextWord) {
        nextWord = now + NEXT_WORD_MS;
        try { options.waiting?.(nightSecondsLeft(bot)); } catch { /* a word never ends the sleep */ }
      }
      await pause(LOOK_MS);
    }
  } finally { up(); bot.removeListener('wake', onWake); }
}

/**
 * A wake: the morning when the hour says so, else one in the night (WAKE_HOURS hours sent after the wake, or none in WAKE_HOUR_MS). A body that lost health is not kept waiting for
 * the hour (something is hitting it).
 */
async function wokenFor(bot: SleeperBot, health: number, options: SleepWait): Promise<SleepEnd> {
  const until = Date.now() + WAKE_HOUR_MS;
  let hours = 0;
  const onTime = () => { hours += 1; if (hours < WAKE_HOURS) bot.once('time', onTime); };
  try {
    bot.once('time', onTime);
    for (;;) {
      if (isMorning(bot)) return 'morning';
      if (Number(bot.health ?? health) < health || hours >= WAKE_HOURS || Date.now() >= until) return 'woken';
      if (options.stopped?.()) return 'stopped';
      await pause(Math.min(100, LOOK_MS));
    }
  } finally { bot.removeListener('time', onTime); }
}
