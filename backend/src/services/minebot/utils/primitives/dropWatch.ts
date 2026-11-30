import { dropDangerWhy, leftDropsWords, rememberLeftDrops, type LeftDrop } from '../../execution/dropDanger.js';
import { StepStopped, type StepContext } from './common.js';

/**
 * The watch over a walk for drops (11/30, the 11/29 death by piglins: the walk to an enderman's drops took 2.8 s, three blows landed, and nothing moved the body).
 * Every 100 ms (and whenever asked) it reads execution/dropDanger's one rule: the health at or under the line the flee starts at with an enemy about, or enemies after
 * the body that cannot be beaten. Nothing wider (one enemy that can be beaten, a point of health lost, low health with nobody about: the pearl, the rod or the meat is picked up). When the rule says
 * so it takes the goal away and lets go of the keys at once, so that the walk ends and the reflexes have the body. `stop()` ends the timer however the walk ended
 * (it returned, threw, or was aborted): callers put it in a `finally`.
 */
export interface DropWatch {
  /** Why the pickup is let go of, or null while it goes on. Once the rule has said so, the same words stay. */
  why(): string | null;
  /** Aborts once the rule has said so: what ends a `go` (underWatch below). */
  readonly signal: AbortSignal;
  stop(): void;
}

export function startDropWatch(bot: any, startHealth: number = Number(bot?.health ?? 20)): DropWatch {
  let danger: string | null = null;
  const ending = new AbortController();
  const look = (): string | null => {
    if (danger) return danger;
    try { danger = dropDangerWhy(bot, startHealth); } catch { danger = null; }
    if (danger) { ending.abort('drop_danger'); try { bot.pathfinder?.stop?.(); bot.pathfinder?.setGoal?.(null); bot.clearControlStates?.(); } catch { /* the walk ends by itself */ } }
    return danger;
  };
  const timer: any = setInterval(look, 100);
  timer.unref?.();
  return { why: look, signal: ending.signal, stop: () => clearInterval(timer) };
}

/**
 * A `go` under the watch (the walk into the rock for a drop: mine's and the pick-up's own). A plain walk (goWith) ends when its goal is taken away, but go draws its way again and walks
 * on, and the watch takes the goal away only once: it is ended by its own stop signal. Null when the watch ended it; a stop of the act's own is thrown on as before.
 */
export async function underWatch<T>(ctx: StepContext, watch: DropWatch, hand: (under: StepContext) => Promise<T>): Promise<T | null> {
  try { return await hand({ ...ctx, stop: AbortSignal.any([ctx.stop, watch.signal]) }); }
  catch (error) {
    if (error instanceof StepStopped && watch.signal.aborted && !ctx.stop.aborted) return null;
    throw error;
  }
}

/** The drops of these entities, as places (whole blocks) and names, the name read before the pickup. */
export function dropsOf(entities: Array<any>): LeftDrop[] {
  const out: LeftDrop[] = [];
  for (const entity of entities) {
    const at = entity?.position;
    if (!at) continue;
    let name: string | null = null;
    try { name = entity.getDroppedItem?.()?.name ?? null; } catch { name = null; }
    out.push({ x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z), name });
  }
  return out;
}

/** Keeps what was left (on the native body: leftDropsOf reads it later) and returns the words for the head's result: what, where, and why. */
export function leaveDrops(bot: any, why: string, entities: Array<any>): string {
  const drops = dropsOf(entities);
  try { rememberLeftDrops(bot, why, drops); } catch { /* the words below still go to the head */ }
  return leftDropsWords({ why, drops });
}
