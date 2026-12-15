import { Vec3 } from 'vec3';
import { inventoryCount, StepStopped, wait, type StepContext } from './common.js';
import { furnace } from './furnace.js';
import { syncPack } from './craftSync.js';
import { feetCell, type Cell } from '../localMap.js';

/**
 * make and the furnaces (11/29 shoot: 20 makes stopped for want of iron ingots; 16 of them were sent before the batch was done, 5 of those with a finished batch
 * in ANOTHER furnace). What a make lacks, a furnace of the body's own may hold, done or due soon: the body takes it and goes on to make, and says how long it waited.
 * 12/16: the wait is for the COUNT the make is short of, not for the whole batch (11/30 waited only when the furnace's whole content was done within the limit): the batch
 * is read item by item from the time it is all done (an item every smelting time of the furnace, back from readyAt), and the make waits when the short count is done within
 * FURNACE_WAIT_S. A count not done by then, or a furnace farther than FURNACE_WALK_M, is not waited for: the make stops as before, with the counts and the seconds in its line.
 */
export const FURNACE_WAIT_S = 30;
export const FURNACE_WALK_M = 24;

/** What a furnace turns its input into (the things a make is short of in the shoot: ingots; the rest are cheap to add). */
const SMELTS_TO: Record<string, string> = {
  raw_iron: 'iron_ingot', iron_ore: 'iron_ingot', deepslate_iron_ore: 'iron_ingot',
  raw_gold: 'gold_ingot', gold_ore: 'gold_ingot', deepslate_gold_ore: 'gold_ingot', nether_gold_ore: 'gold_nugget',
  raw_copper: 'copper_ingot', copper_ore: 'copper_ingot', deepslate_copper_ore: 'copper_ingot',
  cobblestone: 'stone', sand: 'glass',
};
export const smeltsTo = (input: string): string | null => SMELTS_TO[input] ?? null;

export interface BatchLike { pos: Cell; item: string; count: number; readyAt: number; dimension?: string; smeltSecondsEach?: number }
/** `count` is how many items of the batch are counted on (the short count, at most the batch); `waitS` the seconds until those are done; `whole` that they are the whole batch. */
export interface FurnacePick { pos: Cell; product: string; count: number; waitS: number; whole: boolean }

/**
 * Seconds a furnace takes for one item: 10, and 5 for a blast furnace and a smoker. The batch says so when it was written with the number (12/16); an older one does not, and the block at its
 * place does. Unknown reads as 10, which counts MORE items as done than a blast furnace has made (the same seconds left over a longer time each): only where the block is not read.
 */
export const SMELT_SEC_DEFAULT = 10;
export const SMELT_SEC_FAST = 5;
export function smeltSecondsOf(bot: any, batch: BatchLike): number {
  if (Number(batch.smeltSecondsEach) > 0) return Number(batch.smeltSecondsEach);
  return smeltSecondsAt(bot, batch.pos);
}
export function smeltSecondsAt(bot: any, pos: Cell): number {
  try {
    const name = String(bot?.blockAt?.(new Vec3(pos.x, pos.y, pos.z), false)?.name ?? '');
    return name === 'blast_furnace' || name === 'smoker' ? SMELT_SEC_FAST : SMELT_SEC_DEFAULT;
  } catch { return SMELT_SEC_DEFAULT; }
}

/** The seconds from `now` at which each item of the batch is done, earliest first: the last at readyAt, the one before a smelting time earlier, and so on (none below 0). */
export function itemReadySeconds(batch: BatchLike, now: number, secEach: number): number[] {
  const left = (batch.readyAt - now) / 1000;
  const count = Math.max(0, Math.round(batch.count));
  return Array.from({ length: count }, (_, index) => Math.max(0, left - (count - 1 - index) * secEach));
}

/**
 * Which furnaces to take from so that every thing short is covered, when the short count is done within FURNACE_WAIT_S (items done already count; the furnaces are put
 * together); null when something short is not covered in time (a make that would still stop is not waited for). The batches are read as `bot.activeFurnaces` keeps them
 * (the body's own); `secOf` says how long a batch's furnace takes for one item (10 s when it is not given).
 */
export function planFurnaceTake(short: Map<string, number>, batches: BatchLike[], now: number, from?: Cell | null, secOf: (batch: BatchLike) => number = () => SMELT_SEC_DEFAULT): FurnacePick[] | null {
  const picks: FurnacePick[] = [];
  for (const [product, need] of short) {
    const items: Array<{ batch: BatchLike; t: number; far: number }> = [];
    for (const batch of batches) {
      if (smeltsTo(batch.item) !== product) continue;
      const far = from ? Math.hypot(batch.pos.x - from.x, batch.pos.y - from.y, batch.pos.z - from.z) : 0;
      if (far > FURNACE_WALK_M) continue;
      for (const t of itemReadySeconds(batch, now, secOf(batch))) items.push({ batch, t, far });
    }
    items.sort((a, b) => a.t - b.t || a.far - b.far);
    const counted = items.slice(0, Math.max(1, Math.round(need)));
    if (counted.length < need || counted[counted.length - 1].t > FURNACE_WAIT_S) return null;
    const byBatch = new Map<BatchLike, { count: number; waitS: number }>();
    for (const entry of counted) {
      const had = byBatch.get(entry.batch);
      byBatch.set(entry.batch, { count: (had?.count ?? 0) + 1, waitS: Math.max(had?.waitS ?? 0, entry.t) });
    }
    // The done ones first: the body takes them on the way and waits last.
    picks.push(...[...byBatch].map(([batch, got]) => ({ pos: batch.pos, product, count: got.count, waitS: got.waitS, whole: got.count >= batch.count })).sort((a, b) => a.waitS - b.waitS));
  }
  return picks.length ? picks : null;
}

export interface FurnaceGain { words: string; waitedS: number }
/**
 * Takes what the plan names, waiting for the batches due. Returns what to say (the seconds waited and the ingots taken), or null when no furnace covers what is short.
 * A furnace that cannot be reached or does not give what it was to is only told; the make then plans again from the pack and stops by its own count.
 */
export async function takeFromFurnaces(ctx: StepContext, short: Map<string, number>, feet: Cell | null): Promise<FurnaceGain | null> {
  const bot = ctx.bot;
  const dimension = String(bot.game?.dimension ?? '');
  const batches = ((bot.activeFurnaces ?? []) as BatchLike[]).filter(batch => batch?.pos && (!batch.dimension || !dimension || batch.dimension === dimension));
  const started = Date.now();
  const picks = planFurnaceTake(short, batches, started, feet, batch => smeltSecondsOf(bot, batch));
  if (!picks) return null;
  const words: string[] = [];
  let waitedS = 0;
  const first = picks[0];
  for (const pick of picks) {
    const before = inventoryCount(bot, pick.product);
    // The seconds are counted from when the plan was made (the picks before this one took their time): what is left to wait now.
    const leftS = Math.max(0, pick.waitS - (Date.now() - started) / 1000);
    const waitSec = Math.ceil(leftS);
    let took;
    let noTime = false;
    if (pick.whole) took = await furnace(ctx, { at: pick.pos, take: 'output', waitDue: waitSec + 1 });
    else {
      // Only part of the batch is wanted: the furnace's own wait would stand until the whole batch is done, so the body waits until the counted items are done and then takes
      // what is in the output. The walk to the furnace is done within that wait (its time is taken off), the way the furnace's own wait is after the walk.
      const at = feetCell(bot);
      const walkS = at ? Math.max(0, Math.hypot(pick.pos.x - at.x, pick.pos.y - at.y, pick.pos.z - at.z) - 3) / WALK_M_PER_S : 0;
      const standS = Math.max(0, leftS - walkS);
      if (standS > 0) {
        if (standS * 1000 + 700 < ctx.deadline - Date.now()) await wait(ctx, standS * 1000 + 700); else noTime = true;
      }
      took = await furnace(ctx, { at: pick.pos, take: 'output' });
    }
    const gained = inventoryCount(bot, pick.product) - before;
    if (pick.waitS > 0.5) waitedS += waitSec;
    // Coordinates are not in these words: the line they go in is cut from the back, and the places are in the line's own later part.
    if (gained > 0) words.push(pick === first ? `${pick.product}×${gained} を取った${pick.waitS > 0.5 ? `（${waitSec} 秒待った）` : ''}`
      : `別のかまどの ${pick.product}×${gained} も取った${pick.waitS > 0.5 ? `（${waitSec} 秒待った）` : ''}`);
    else words.push(`${pick.product} は取れなかった（${noTime ? '時間が足りず、出来上がりを待たなかった' : String(took.text ?? '').slice(0, 50)}）`);
  }
  try { await syncPack(bot); } catch (error) { if (error instanceof StepStopped) throw error; }
  return { words: words.join('。'), waitedS };
}

/** How fast the body walks to a furnace, in metres a second: the walk's time is taken off a wait for part of a batch (the walk is about 4.3 m/s and a sprint 5.6: the wait is a little long on a bent way, and a sprint's early arrival of under half a second is within the 0.7 s added to the wait). */
const WALK_M_PER_S = 5;

/** Whether a make short of `short` is waited for: every thing short is done in the furnaces within FURNACE_WAIT_S (planFurnaceTake finds a plan). */
export function waitCovers(bot: any, short: Map<string, number>, now = Date.now()): boolean {
  return !!planFurnaceTake(short, ((bot.activeFurnaces ?? []) as BatchLike[]).filter(batch => batch?.pos), now, feetCell(bot), batch => smeltSecondsOf(bot, batch));
}

/**
 * What is held and how long until `need` of `product` are done in the body's furnaces within FURNACE_WALK_M: `seconds` is when the need-th is done (null: the furnaces together
 * do not hold that many), `done` how many are done now, `near` and `far` the items smelting in the furnaces within and beyond the walk.
 */
export function furnaceFacts(bot: any, product: string, need: number, now = Date.now()): { seconds: number | null; done: number; near: number; far: number } {
  const feet = feetCell(bot);
  const dimension = String(bot.game?.dimension ?? '');
  const batches = ((bot.activeFurnaces ?? []) as BatchLike[]).filter(batch => batch?.pos && smeltsTo(batch.item) === product && (!batch.dimension || !dimension || batch.dimension === dimension));
  const isNear = (batch: BatchLike) => !feet || Math.hypot(batch.pos.x - feet.x, batch.pos.y - feet.y, batch.pos.z - feet.z) <= FURNACE_WALK_M;
  const near = batches.filter(isNear);
  const times = near.flatMap(batch => itemReadySeconds(batch, now, smeltSecondsOf(bot, batch))).sort((a, b) => a - b);
  return {
    seconds: times.length >= need && times.length > 0 ? times[Math.max(0, Math.round(need) - 1)] : null,
    done: times.filter(t => t <= 0.5).length,
    near: times.length,
    far: batches.filter(batch => !isNear(batch)).reduce((sum, batch) => sum + batch.count, 0),
  };
}

/**
 * When a make is short of ingots: how many are held, how many raw ones wait in the pack, what the body's furnaces hold (the shoot's four "miscounts": a pickaxe sent with 2
 * ingots, a helmet after a batch of 3, with no furnace working: the head had counted ingots that were not there), and (12/16) how many of that are done now and in how many
 * seconds the short count is done: the head's next move turns on it, and 28 of the shoot's stops never had it. Plain words, no fractions.
 */
export function ingotCounts(bot: any, short: Map<string, number>): string {
  const parts: string[] = [];
  const now = Date.now();
  for (const [product, need] of short) {
    if (product !== 'iron_ingot' && product !== 'gold_ingot') continue;
    const raw = product === 'iron_ingot' ? 'raw_iron' : 'raw_gold';
    const facts = furnaceFacts(bot, product, need, now);
    let when = '';
    if (facts.near > 0) {
      if (facts.seconds === null) when = `。かまどの分を全部足しても、あと ${need - facts.near} 個足りない`;
      else {
        const seconds = Math.ceil(facts.seconds);
        // A make that is short of something else too does not wait (planFurnaceTake covers every thing short or none): the line says so, so that the seconds are not read as "wait and it can be made".
        const covered = seconds <= FURNACE_WAIT_S && waitCovers(bot, short, now);
        when = seconds <= 0 ? '。足りない分は、もうかまどで出来上がっている' : `。足りない分がかまどで出来上がるまで、あと約 ${seconds} 秒${seconds > FURNACE_WAIT_S ? `（${FURNACE_WAIT_S} 秒より先なので、make は待たずに止まる）` : !covered ? '（ほかにも足りない物があるので、make は待たずに止まる）' : ''}`;
      }
    }
    const rawHeld = inventoryCount(bot, raw);
    // Zero counts are left out of the brackets but the furnaces' (a furnace that holds nothing is a fact): the line is cut from the back.
    const inside = [rawHeld > 0 ? `${raw} を持っているのは ${rawHeld} 個` : '', `かまどで焼いている分は ${facts.near} 個`, facts.done > 0 ? `うち出来上がり ${facts.done} 個` : '', facts.far > 0 ? `${FURNACE_WALK_M} m より遠いかまどに ${facts.far} 個` : ''].filter(Boolean);
    parts.push(`${product} は今 ${inventoryCount(bot, product)} 個で、あと ${need} 個足りない（${inside.join('、')}）${when}`);
  }
  return parts.length ? `。${parts.join('。')}` : '';
}
