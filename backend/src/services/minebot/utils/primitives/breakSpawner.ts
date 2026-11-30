import { nativeActionHost } from '../../execution/ActionExecution.js';
import { bodyReader, type Cell } from '../localMap.js';
import { BREAK_HEALTH, BREAK_SECONDS, BREAK_SPAWNER_M, framesWithin, mayBreakSpawner, planStand, silverfishSpawnerNear, spawnerDigSeconds, spawnerSpawns } from '../spawnerBreak.js';
import { dig } from './dig.js';
import { wait, type StepContext, type StepOutcome } from './common.js';
import { walk } from './walk.js';

/**
 * break_spawner: the silverfish spawner of a portal room broken from a safe place (11/30). The hand the head asks for, and the one the body starts itself when it comes into the room
 * (floorReflexes `spawnerTick`): the same walk and dig. The spawner is the one named (`at`) or the nearest within BREAK_SPAWNER_M; the stand is chosen and walked to by `planStand` (never over the
 * frames' ring, never beside lava), the dig starts once the feet are on the ground, and the hand ends when the spawner's cell is no longer a spawner, or after `seconds` (at most six). While it runs
 * the act's hand is `break-spawner`: the melee reflexes start no new hand (floorReflexes `layingNow`), except at or under the flee's line, in lava, in smoke, when burning, or when another kind of enemy is near.
 * Only a silverfish spawner (or one whose kind cannot be read, in the overworld with a portal frame near): a blaze spawner's rods are what the Nether run needs, so `at` naming one is refused (11/30, the fight review F1).
 * `seconds` (at most six) is the dig's; the walk to the stand has its own time (L1). An `at` that is not a spawner, or that cannot be read, is not "already broken" (L2).
 */
export interface BreakSpawnerArgs { at?: Cell; seconds?: number }
export const BREAK_HAND = 'break-spawner';
const GROUND_WAIT_MS = 1500;
const broken = new WeakMap<object, { at: number; cell: Cell }>();
const isSolidName = (name: string) => name !== 'air' && name !== 'cave_air' && name !== 'void_air';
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
  const blockName = read(spawner.x, spawner.y, spawner.z)?.name;
  if (blockName === undefined) return fail('not_loaded', `スポナー ${cellText(spawner)} のマスが読めない（ロードされていない）。近づいてからもう一度`);
  if (blockName !== 'spawner') {
    // Only a cell this body saw as a spawner and has since seen broken is "already broken"; any other cell was never a spawner it could break.
    if (brokenSpawnerAt(bot, spawner) || (args.at === undefined && !isSolidName(blockName))) {
      broken.set(nativeActionHost(bot) as object, { at: Date.now(), cell: spawner });
      return { ok: true, goal: 'already', text: `銀魚のスポナー ${cellText(spawner)} は、もう壊れていた（残りは石レンガから出る銀魚だけ）` };
    }
    return fail('not_a_spawner', `${cellText(spawner)} はスポナーではない（${blockName}）。スポナーのマスを at に渡す`);
  }
  // F1: the kind. A blaze (or any other) spawner is not broken by this hand: the rods are what the Nether run needs.
  if (!mayBreakSpawner(bot, spawner)) {
    const kind = spawnerSpawns(bot, spawner);
    return fail('not_silverfish', `スポナー ${cellText(spawner)} は銀魚のスポナーではない（${kind === 'other' ? 'ほかの種類が湧く' : '種類が読めず、近くに端の門の枠も無い'}）ので壊さない。ブレイズのスポナーを壊すとブレイズロッドが取れなくなる`);
  }
  if (Number(bot.health ?? 20) < BREAK_HEALTH) return fail('low_health', `体力が ${Math.round(Number(bot.health) * 10) / 10} と低い（${BREAK_HEALTH} 未満）ので、スポナーは壊さない。先に体力を戻す`);
  const previousHand = host.actHandNow;
  host.actHandNow = BREAK_HAND;
  host.spawnerHandAt = began;
  // L1: the dig has its own seconds, from the tool the body carries (bare hands take about 7.5 s: more than the six asked for).
  const needS = spawnerDigSeconds(bot, spawner);
  const digMs = Math.min(10_000, Math.max(seconds * 1000, needS > 0 ? (needS + 1) * 1000 : 0));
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
    const afterWalk = read(spawner.x, spawner.y, spawner.z)?.name;
    if (afterWalk !== undefined && afterWalk !== 'spawner') {
      broken.set(nativeActionHost(bot) as object, { at: Date.now(), cell: spawner });
      return { ok: true, goal: 'already', text: `銀魚のスポナー ${cellText(spawner)} は、歩いている間に壊れていた` };
    }
    host.spawnerHandAt = Date.now();
    const digCtx: StepContext = { ...ctx, deadline: Math.min(ctx.deadline, Date.now() + digMs) };
    const dug = await dig(digCtx, { at: [spawner], exposeOk: true, openSight: true, plants: true });
    const took = Math.round((Date.now() - began) / 100) / 10;
    const afterDig = read(spawner.x, spawner.y, spawner.z)?.name;
    if (afterDig !== undefined && afterDig !== 'spawner') {
      broken.set(nativeActionHost(bot) as object, { at: Date.now(), cell: spawner });
      return { ok: true, text: `スポナーを壊した（${cellText(spawner)}、${took} 秒）。ここから銀魚は増えない。石レンガから出る銀魚は残っている`, at: spawner };
    }
    return fail(dug.reason ?? 'not_broken', `スポナー ${cellText(spawner)} を ${took} 秒掘ったが壊れなかった。${dug.text}`);
  // Only this hand's own name is taken away, and only the act's `break_spawner` is put back: an act that does not settle loses the body after 15 s, and the name it left was written back here
  // after it (a `place` written back reads as "laying" to every melee reflex until the next act).
  } finally { if (host.actHandNow === BREAK_HAND) host.actHandNow = previousHand === 'break_spawner' ? previousHand : undefined; }
}

/** Whether the spawner this body broke last (within ten minutes) was the one at `cell`. */
export function brokenSpawnerAt(bot: object, cell: Cell): boolean {
  const before = broken.get(nativeActionHost(bot) as object);
  return !!before && before.cell.x === cell.x && before.cell.y === cell.y && before.cell.z === cell.z && Date.now() - before.at < 600_000;
}
