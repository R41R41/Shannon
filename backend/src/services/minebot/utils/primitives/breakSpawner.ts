import { nativeActionHost } from '../../execution/ActionExecution.js';
import { bodyReader, type Cell } from '../localMap.js';
import { BREAK_HEALTH, BREAK_SECONDS, BREAK_SPAWNER_M, framesWithin, planStand, silverfishSpawnerNear } from '../spawnerBreak.js';
import { dig } from './dig.js';
import { wait, type StepContext, type StepOutcome } from './common.js';
import { walk } from './walk.js';

/**
 * break_spawner: the silverfish spawner of a portal room broken from a safe place (11/30). The hand the head asks for, and the one the body starts itself when it comes into the room
 * (floorReflexes `spawnerTick`): the same walk and dig. The spawner is the one named (`at`) or the nearest within BREAK_SPAWNER_M; the stand is chosen and walked to by `planStand` (never over the
 * frames' ring, never beside lava), the dig starts once the feet are on the ground, and the hand ends when the spawner's cell is no longer a spawner, or after `seconds` (at most six). While it runs
 * the act's hand is `break-spawner`: the melee reflexes start no new hand (floorReflexes `layingNow`), except at under BREAK_HEALTH, in lava, in smoke or when burning.
 */
export interface BreakSpawnerArgs { at?: Cell; seconds?: number }
export const BREAK_HAND = 'break-spawner';
const GROUND_WAIT_MS = 1500;
const broken = new WeakMap<object, { at: number; cell: Cell }>();
const cellText = (cell: Cell) => `(${cell.x},${cell.y},${cell.z})`;
const fail = (reason: string, text: string): StepOutcome => ({ ok: false, reason, text });

export async function breakSpawner(ctx: StepContext, args: BreakSpawnerArgs): Promise<StepOutcome> {
  const bot = ctx.bot, host = nativeActionHost(bot) as { actHandNow?: string; spawnerHandAt?: number };
  const read = bodyReader(bot);
  const seconds = Math.max(1, Math.min(BREAK_SECONDS, args.seconds ?? BREAK_SECONDS));
  const began = Date.now();
  const spawner = args.at ?? silverfishSpawnerNear(bot, BREAK_SPAWNER_M);
  if (!spawner) {
    const before = broken.get(nativeActionHost(bot) as object);
    if (before && Date.now() - before.at < 600_000) return { ok: true, goal: 'already', text: `銀魚のスポナーは、もう壊れていた（${cellText(before.cell)}。残りは石レンガから出る銀魚だけ）` };
    return fail('no_spawner', `${BREAK_SPAWNER_M} ブロック以内に銀魚のスポナーが見つからない（遠いか、ロードされていない）`);
  }
  if (read(spawner.x, spawner.y, spawner.z)?.name !== 'spawner') {
    broken.set(nativeActionHost(bot) as object, { at: Date.now(), cell: spawner });
    return { ok: true, goal: 'already', text: `銀魚のスポナー ${cellText(spawner)} は、もう壊れていた（残りは石レンガから出る銀魚だけ）` };
  }
  if (Number(bot.health ?? 20) < BREAK_HEALTH) return fail('low_health', `体力が ${Math.round(Number(bot.health) * 10) / 10} と低い（${BREAK_HEALTH} 未満）ので、スポナーは壊さない。先に体力を戻す`);
  const previousHand = host.actHandNow;
  host.actHandNow = BREAK_HAND;
  host.spawnerHandAt = began;
  try {
    const { plan, why } = planStand(bot, spawner, framesWithin(bot, 24));
    if (!plan) return fail('no_stand', why);
    if (plan.path.length) {
      const walked = await walk(ctx, { path: plan.path, sprint: false });
      if (!walked.ok) return fail(walked.reason ?? 'walk_failed', `スポナー ${cellText(spawner)} の立ち位置へ歩けなかった: ${walked.text}`);
    }
    // The dig begins on the ground (in the air it takes five times as long).
    const groundBy = Date.now() + GROUND_WAIT_MS;
    while (bot.entity?.onGround !== true && Date.now() < groundBy) await wait(ctx, 50);
    if (bot.entity?.onGround !== true) return fail('not_on_ground', 'スポナーの前で足が地面につかなかったので掘り始めなかった');
    if (read(spawner.x, spawner.y, spawner.z)?.name !== 'spawner') {
      broken.set(nativeActionHost(bot) as object, { at: Date.now(), cell: spawner });
      return { ok: true, goal: 'already', text: `銀魚のスポナー ${cellText(spawner)} は、歩いている間に壊れていた` };
    }
    const left = Math.max(1000, seconds * 1000 - (Date.now() - began));
    const digCtx: StepContext = { ...ctx, deadline: Math.min(ctx.deadline, Date.now() + left) };
    const dug = await dig(digCtx, { at: [spawner], exposeOk: true, openSight: true, plants: true });
    const took = Math.round((Date.now() - began) / 100) / 10;
    if (read(spawner.x, spawner.y, spawner.z)?.name !== 'spawner') {
      broken.set(nativeActionHost(bot) as object, { at: Date.now(), cell: spawner });
      return { ok: true, text: `スポナーを壊した（${cellText(spawner)}、${took} 秒）。ここから銀魚は増えない。石レンガから出る銀魚は残っている`, at: spawner };
    }
    return fail(dug.reason ?? 'not_broken', `スポナー ${cellText(spawner)} を ${took} 秒掘ったが壊れなかった。${dug.text}`);
  } finally { host.actHandNow = previousHand; }
}

/** Whether the spawner this body broke last (within ten minutes) was the one at `cell`. */
export function brokenSpawnerAt(bot: object, cell: Cell): boolean {
  const before = broken.get(nativeActionHost(bot) as object);
  return !!before && before.cell.x === cell.x && before.cell.y === cell.y && before.cell.z === cell.z && Date.now() - before.at < 600_000;
}
