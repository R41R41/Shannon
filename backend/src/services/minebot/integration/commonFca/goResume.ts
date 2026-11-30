import type { ActReport } from '../../utils/actReport.js';
import { isThreat } from '../../utils/floorReflexes.js';
import { breathCloudsOf } from '../../utils/dragonSight.js';
import { huntThreat, threatWords } from '../../utils/huntDanger.js';

/**
 * 11/29 (the End run, Haiku's head): a go to a shooting spot was cut by the body's reflex (the dragon's breath, the melee step) in 9 of 16 hands, and every time the
 * head thought 4 to 11 s and chose another spot, back and forth. The owner chose: a go a reflex cut is gone on by the body, once the reflex has let go (the same
 * `reflexHeld` the command's wait uses: no new yardstick), with the same place, the same leave and what is left of its seconds, and the hands after it after it.
 * A stop the head wrote itself (stopIf) is never gone on: that is the head's own stopping place.
 *
 * 11/30 (review of the hunt): the same for the kind's hunt, `fight target=enderman` (the hand that stares, strikes and picks up for many minutes). A floor reflex that came for
 * a piglin cut it, and the hand ended with the head still thinking (4 to 11 s): the hunt was cut into pieces. It is gone on from after the reflex with what is left of its
 * seconds (its pearls are a total carried, so they stay as asked), while the health is at the hand's limit (retreatHp, 12 when none) and nothing but an enderman is after the body (huntDanger).
 */
/** The kind's hunt: a fight hand at `enderman` by kind (not an id, not a flight, not a den). */
export function huntHand(hand: { do?: unknown; target?: unknown; stance?: unknown; den?: unknown } | undefined): boolean {
  return !!hand && hand.do === 'fight' && typeof hand.target === 'string' && /^(minecraft:)?enderman$/iu.test(hand.target.trim()) && hand.stance !== 'flee' && hand.den === undefined;
}
export const GO_RESUME_MAX = 3;
/** At or below this health a cut go is handed back to the head (going on is the head's call there). */
export const GO_RESUME_HP_FLOOR = 6;
/** A threat this near (the melee reflex's ground) still there after the reflex let go: handed back. */
export const GO_RESUME_MELEE_M = 4;
/** A go left with less than this of its seconds is not gone on (go takes 5 to 120). */
export const GO_RESUME_MIN_SECONDS = 5;
/** The hunt's own limit health when its hand named none (fight's HUNT_RETREAT_HP). */
export const HUNT_RESUME_HP = 12;

type Hand = { do?: unknown; to?: unknown; goals?: unknown; rel?: unknown; seconds?: unknown; dependsOn?: unknown } & Record<string, unknown>;
export type ReflexKind = 'dragon' | 'melee' | 'other';
const KIND_WORDS: Record<ReflexKind, string> = { dragon: '竜の息', melee: '敵', other: 'その他' };
const KIND_REFLEX: Record<ReflexKind, string> = { dragon: '竜の反射', melee: '近接の敵の反射', other: '反射' };

/** Which reflex the act's stop names (its stoppedWhy is the reflex's label). */
export function reflexKindOf(why: string | undefined): ReflexKind {
  const text = String(why ?? '');
  if (/竜|dragon/u.test(text)) return 'dragon';
  if (/近接の敵|melee/u.test(text)) return 'melee';
  return 'other';
}

const absolutePlace = (spec: unknown): boolean => !!spec && typeof spec === 'object'
  && ['front', 'right', 'up'].every(key => (spec as Record<string, unknown>)[key] === undefined)
  && typeof (spec as { x?: unknown }).x === 'number' && typeof (spec as { z?: unknown }).z === 'number';

/**
 * The go hand (its index in `hands`) a reflex cut in the middle, when it may be gone on: one pass, the act stopped by a reflex, the stopped hand a go cut from outside,
 * its places absolute (a relative place would be read again from where the reflex left the body), and every hand before it done.
 */
export function reflexCutGo(report: ActReport, hands: readonly Hand[], repeat: unknown): { index: number } | null {
  if (report.stoppedBy !== 'reflex' || report.doneMet || (typeof repeat === 'number' && repeat > 1)) return null;
  const line = report.lines.find(entry => entry.status === 'stopped');
  if (!line || (line.do !== 'go' && line.do !== 'fight') || line.end !== 'cut' || line.pass !== undefined) return null;
  const index = line.i - 1, hand = hands[index];
  if (!hand) return null;
  if (line.do === 'fight') {
    if (!huntHand(hand)) return null;
  } else {
    if (hand.do !== 'go' || hand.rel) return null;
    const places = Array.isArray(hand.goals) ? hand.goals : [hand.to];
    if (!places.length || !places.every(absolutePlace)) return null;
  }
  if (report.lines.some(entry => entry.i < line.i && entry.status !== 'done')) return null;
  return { index };
}

type Body = { health?: number; entity?: { position?: { x: number; y: number; z: number; distanceTo?(other: unknown): number } }; entities?: Record<string, unknown> };
/** Why going on would be unsafe now, in plain words, or null when the go may go on. */
export function resumeBlocked(bot: Body, hand: Hand, pearlsHeld = 0): string | null {
  const health = Number(bot.health ?? 20);
  if (huntHand(hand)) {
    const floor = typeof hand.retreatHp === 'number' ? hand.retreatHp : HUNT_RESUME_HP;
    if (health < floor) return `体力が ${Math.round(health * 10) / 10} と、狩りの下限 ${floor} より低いため`;
    if (typeof hand.pearls === 'number' && pearlsHeld >= hand.pearls) return '持ち物のパールが目標の合計に届いていたため';
    const threat = huntThreat(bot);
    return threat ? `${threatWords(threat)}ため` : null;
  }
  if (health <= GO_RESUME_HP_FLOOR) return `体力が ${Math.round(health * 10) / 10} と低いため`;
  const at = bot.entity?.position;
  if (!at) return '体が無いため';
  const near = (Object.values(bot.entities ?? {}) as any[]).filter(entity => entity?.position && entity !== bot.entity
    && Math.hypot(entity.position.x - at.x, entity.position.y - at.y, entity.position.z - at.z) <= GO_RESUME_MELEE_M && (() => { try { return isThreat(bot as never, entity); } catch { return false; } })());
  if (near.length) {
    const first = near[0];
    return `近接の敵（${first.name} ${Math.hypot(first.position.x - at.x, first.position.y - at.y, first.position.z - at.z).toFixed(1)}m）がまだ近いため`;
  }
  let clouds: ReturnType<typeof breathCloudsOf> = [];
  try { clouds = breathCloudsOf(bot); } catch { clouds = []; }
  const places = (Array.isArray(hand.goals) ? hand.goals : [hand.to]) as Array<{ x: number; y?: number; z: number }>;
  for (const place of places) {
    const px = place.x + 0.5, pz = place.z + 0.5, py = typeof place.y === 'number' ? place.y : at.y;
    const cloud = clouds.find(c => Math.hypot(c.position.x - px, c.position.z - pz) <= (c.radius ?? 3) + 0.5 && Math.abs(c.position.y - py) <= 2);
    if (cloud) return `行き先 (${place.x},${typeof place.y === 'number' ? place.y : '-'},${place.z}) が竜の息の雲の中のため`;
  }
  return null;
}

/** The hands to run again: the cut go with what is left of its seconds, then the hands after it (their `dependsOn` numbered anew; a hand before the go was done). */
export function resumeHands(hands: readonly Hand[], index: number, elapsedSeconds: number): { hands: Hand[]; seconds: number } {
  const go = hands[index];
  const total = typeof go.seconds === 'number' ? go.seconds : 60;
  const seconds = Math.max(0, Math.floor(total - elapsedSeconds));
  const rest = hands.slice(index + 1).map(hand => {
    if (!Array.isArray(hand.dependsOn)) return hand;
    const dependsOn = (hand.dependsOn as unknown[]).filter((t): t is number => typeof t === 'number' && t > index).map(t => t - index);
    const { dependsOn: _old, ...others } = hand;
    return dependsOn.length ? { ...others, dependsOn } : others;
  });
  return { hands: [{ ...go, seconds }, ...rest], seconds };
}

/**
 * The kills and pearls a cut hunt's line told (its own run's, and the ones an earlier merge put in front of it), added up, as words for the front of the line of the run that
 * went on: that run counts only its own. Empty when there are none. Why: 11/30 (run 8a, third try) a hunt cut after three kills came back to the head as "one killed".
 */
export function huntSoFar(line: string): string {
  const own = /狩りのここまで: 倒した (\d+) 体・今回のパール (\d+) 個/u.exec(line);
  const carried = /反射で切られる前に倒した (\d+) 体・拾ったパール (\d+) 個/u.exec(line);
  const kills = Number(own?.[1] ?? 0) + Number(carried?.[1] ?? 0), pearls = Number(own?.[2] ?? 0) + Number(carried?.[2] ?? 0);
  return kills || pearls ? `反射で切られる前に倒した ${kills} 体・拾ったパール ${pearls} 個（この後の数には入っていない）。` : '';
}

/** The report of the runs so far and the run that went on from the hand `cutAt` (1-based, in the head's numbering): one report in the head's numbering. */
export function mergeResumed(before: ActReport, after: ActReport, cutAt: number): ActReport {
  const kept = before.lines.filter(line => line.i < cutAt);
  const soFar = huntSoFar(before.lines.find(line => line.i === cutAt)?.line ?? '');
  const lines = [...kept, ...after.lines.map((line, n) => ({ ...line, i: line.i + cutAt - 1, ...(n === 0 && soFar ? { line: `${soFar}${line.line}` } : {}) }))];
  return { ...after, startedAt: before.startedAt, lines, of: before.of, done: kept.filter(line => line.status === 'done').length + after.done,
    ok: after.ok && kept.every(line => line.status === 'done'), events: [...(before.events ?? []), ...(after.events ?? [])] };
}

const countWords = (kinds: readonly ReflexKind[]) => (['dragon', 'melee', 'other'] as const)
  .map(kind => [kind, kinds.filter(k => k === kind).length] as const).filter(([, n]) => n > 0).map(([kind, n]) => `${KIND_WORDS[kind]} ${n}`).join('・');

/** The receipt's first words for a go the body went on (and, when it was handed back after all, why). */
export function goResumeWords(kinds: readonly ReflexKind[], resumes: number, waitedMs: number, handedBack: string, what = 'go'): string {
  const main = kinds.length && kinds.every(kind => kind === kinds[0]) ? KIND_REFLEX[kinds[0]] : '反射';
  if (handedBack) {
    const cuts = `${what} が反射で ${kinds.length} 回止められた（${countWords(kinds)}）`;
    return resumes > 0 ? `${cuts}。うち ${resumes} 回は反射が終わってから体が続けたが、${handedBack}、続けずに頭へ戻した` : `${cuts}。${handedBack}、続けずに頭へ戻した`;
  }
  return `途中で${main}に ${resumes} 回止められ、反射が終わってから体が同じ ${what} を続けた（${countWords(kinds)}、反射を待った時間 ${(waitedMs / 1000).toFixed(1)}秒）`;
}
