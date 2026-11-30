import { createLogger } from '../../../utils/logger.js';
import { nativeActionHost } from '../execution/ActionExecution.js';

/**
 * The hunt's stages in the body's own log (11/30, run 8a: one fight hand ran 294 s and ended roof_failed, and the log said nothing of the 280 s in between).
 * One line each time the stage changes (search, move, roof, stare, walk out, back, wait, fight, pick-up, end), with the seconds the last stage took.
 * Nothing here decides anything: it only says where the hunt is, so the next run shows where its time goes.
 */
const log = createLogger('Minebot:Hunt');

interface Last { stage: string; at: number }
const lastStage = new WeakMap<object, Last>();

/** A line sink for tests; the default is the body's log. */
export type StageSink = (line: string) => void;

/**
 * Says the stage when it differs from the last one told for this body. Returns the line (null when the stage is the same one).
 * `detail` is plain words (who, how far, why), never coordinates.
 */
export function huntStage(bot: object, stage: string, detail = '', sink: StageSink = line => log.info(line), now = Date.now()): string | null {
  const host = nativeActionHost(bot);
  const last = lastStage.get(host);
  if (last && last.stage === stage) return null;
  lastStage.set(host, { stage, at: now });
  const took = last ? `（前の「${last.stage}」は ${((now - last.at) / 1000).toFixed(1)} 秒）` : '';
  const line = `🎯 狩りの段階: ${stage}${detail ? `・${detail}` : ''}${took}`;
  sink(line);
  return line;
}

/** A hand's start or end: the next stage is told again even when it equals the last one of the hand before. */
export function resetHuntStage(bot: object): void { lastStage.delete(nativeActionHost(bot)); }

/**
 * The end of a walk to a group, one line of its own (not a stage: the stage lines keep their form for the tools that read them): why it ended, how long it took,
 * and the metres to the group before and after. Plain words, no coordinates. `detail` (walkDetail) goes after them.
 */
export function huntWalkEnd(reason: string, seconds: number, from: number, to: number, sink: StageSink = line => log.info(line), detail = ''): string {
  const line = `🎯 群れへの歩きの終わり: ${reason}・${seconds.toFixed(1)} 秒・${from}m→${to}m${detail ? `・${detail}` : ''}`;
  sink(line);
  return line;
}

/**
 * How a walk's legs ended, counted: what the route search last said in each (success, partial, timeout, noPath …) and whether the leg ended stuck, with the seconds in the last
 * circle and the edge guard's stops. Why: 11/30, run 8a, fourth try: eight walks (260 s) ended "not out of one place" and nothing in the log said what held the body there.
 */
export function walkDetail(legs: ReadonlyMap<string, number>, circleMs: number, stops: number, extra = ''): string {
  if (!legs.size) return extra;
  return `区間 ${[...legs].map(([word, n]) => `${word} ${n}`).join('、')}・最後の円に ${Math.round(circleMs / 1000)} 秒・崖際の停止 ${stops} 回${extra ? `・${extra}` : ''}`;
}
