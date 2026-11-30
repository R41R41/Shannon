import { createLogger } from '../../../utils/logger.js';
import { nativeActionHost } from '../execution/ActionExecution.js';
import type { BlockReader, Cell } from './localMap.js';
import { angryLeft } from './huntAngryLeft.js';
import { countPocket, feetOf, roofApproach, type Pocket } from './walkPocket.js';

const log = createLogger('Minebot:Reach');

/**
 * What the pick knows before it angers one (12/1, run 8a, ninth try): 15 of the stares ended "angry, did not come" and each one added an angry enderman that stayed 2-7 m off, behind
 * the walls the reflex had laid, so that the walk to another group was held at the rim again and again (12 walks of 0.2 s) and the next stare added one more. The roof's sites were read
 * for "can an enderman walk to it" (huntEndermanCamp, walkPocket.endermenWalkTo) and kept as a fallback; the pick, which chooses whom to anger, never asked.
 *
 * Two things, both said only when they are certain:
 *  - unwalkableAmong: the ground an enderman walks to the roof from was counted WHOLE (a closed count, every cell read) and the enderman does not stand on it. An open count, one cut by
 *    time and one with a cell not loaded say nothing (an enderman also comes by a teleport, and a count that went on may reach it): no one is left out then.
 *  - pileHeld: two or more angry ones are within PILE_NEAR_M and none of them is in the pick (it passed them over: they did not come, or no blow landed). A new stare would add one more at
 *    the rim, which is what the fourth and sixth tries' deaths were; the pick takes none for PILE_HOLD_MS at most, so that the angry ones come (they do, by a teleport) and are fought
 *    under the roof, and is as it was after that.
 */
export const REACH_MAX_MS = 60, REACH_KEEP_MS = 15_000;
export const PILE_MAX = 2, PILE_NEAR_M = 12, PILE_HOLD_MS = 45_000;

interface Counted { key: string; at: number; pocket: Pocket | null }
const counted = new WeakMap<object, Counted>();
const holds = new WeakMap<object, { since: number }>();
const refusals = new WeakMap<object, string | null>();

const keyOfCell = (c: Cell) => `${c.x},${c.y},${c.z}`;

/**
 * The ids among `entities` that cannot walk to a roof at `at` (the cell the roof is, or would be, centred on): only those the count says so of, see above. The count is made once for
 * REACH_KEEP_MS for one cell (a roof does not move); `ms` of a fresh count is logged. Never throws.
 */
export function unwalkableAmong(bot: any, read: BlockReader, at: Cell, entities: Array<{ id: number; position: { x: number; y: number; z: number } }>, now = Date.now()): Set<number> {
  const out = new Set<number>();
  if (!entities.length) return out;
  try {
    const host = nativeActionHost(bot);
    const key = keyOfCell(at);
    let hold = counted.get(host);
    if (!hold || hold.key !== key || now - hold.at > REACH_KEEP_MS) {
      const began = performance.now();
      // The count does not end at the first enderman met (endermenWalkTo's stopAt): it answers for every enderman, for the whole REACH_KEEP_MS.
      const way = countPocket(read, roofApproach(read, at), { way: 'in', maxMs: REACH_MAX_MS });
      // No cell of the ring that can be stood in: nothing was counted, and nothing is said of anyone.
      hold = { key, at: now, pocket: way.state === 'closed' && way.cells > 0 ? way : null };
      counted.set(host, hold);
      try { log.info(`🧭 怒らせる前の確かめ: 屋根まで歩いて来られる床は ${way.state === 'closed' ? `閉 ${way.cells} マス` : way.state === 'open' ? `開 ${way.cells} マス以上` : `不明 ${way.cells} マス`}・${Math.round(performance.now() - began)}ms・相手 ${entities.length} 体`); } catch { /* a record */ }
    }
    const pocket = hold.pocket;
    if (!pocket) return out;
    for (const entity of entities) {
      const cell = feetOf(entity.position);
      if (![0, 1, -1].some(dy => pocket.has({ x: cell.x, y: cell.y + dy, z: cell.z }))) out.add(entity.id);
    }
  } catch { out.clear(); }
  return out;
}

/** True when the pick must not anger a new one now (see above). `pile`: the angry ones within PILE_NEAR_M. Starts the hold on its first true and ends it when the pile is gone. */
export function pileHeld(bot: any, now = Date.now()): { held: boolean; pile: number } {
  try {
    const host = nativeActionHost(bot);
    const pile = angryLeft(bot, now).filter(one => one.why === 'angry' && one.distance !== null && one.distance <= PILE_NEAR_M).length;
    if (pile < PILE_MAX) { holds.delete(host); return { held: false, pile }; }
    let hold = holds.get(host);
    if (!hold) { hold = { since: now }; holds.set(host, hold); }
    return { held: now - hold.since < PILE_HOLD_MS, pile };
  } catch { return { held: false, pile: 0 }; }
}

/** The words of the last pick that took nobody for one of the two reasons above (null when the last pick took someone, or was refused for none of them). */
export const noteRefusal = (bot: any, words: string | null): void => { refusals.set(nativeActionHost(bot), words); };
export const refusalWords = (bot: any): string | null => refusals.get(nativeActionHost(bot)) ?? null;
