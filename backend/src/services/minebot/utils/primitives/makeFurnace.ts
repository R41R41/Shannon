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

export interface BatchLike { pos: Cell; item: string; count: number; readyAt: number; dimension?: string }
/** `count` is how many items of the batch are counted on (the short count, at most the batch); `waitS` the seconds until those are done; `whole` that they are the whole batch. */
export interface FurnacePick { pos: Cell; product: string; count: number; waitS: number; whole: boolean }

/** Seconds a furnace takes for one item: 10, and 5 for a blast furnace and a smoker. The batch does not say which furnace it is, so the block at its place does; unknown reads as 10 (the slower: fewer items counted as done). */
export const SMELT_SEC_DEFAULT = 10;
export const SMELT_SEC_FAST = 5;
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
  const picks = planFurnaceTake(short, batches, started, feet, batch => smeltSecondsAt(bot, batch.pos));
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
    if (pick.whole) took = await furnace(ctx, { at: pick.pos, take: 'output', waitDue: waitSec + 1 });
    else {
      // Only part of the batch is wanted: the furnace's own wait would stand until the whole batch is done, so the body waits until the counted items are done and then takes what is in the output.
      if (leftS > 0 && leftS * 1000 + 700 < ctx.deadline - Date.now()) await wait(ctx, leftS * 1000 + 700);
      took = await furnace(ctx, { at: pick.pos, take: 'output' });
    }
    const gained = inventoryCount(bot, pick.product) - before;
    if (pick.waitS > 0.5) waitedS += waitSec;
    if (gained > 0) words.push(pick === first ? `かまどの焼き上がりを ${pick.waitS > 0.5 ? `${waitSec} 秒待って、` : ''}${pick.product}×${gained} を取ってから作った`
      : `別のかまど (${pick.pos.x},${pick.pos.y},${pick.pos.z}) の${pick.waitS > 0.5 ? `（${waitSec} 秒待った）` : '焼けた'} ${pick.product}×${gained} も取った`);
    else words.push(`かまど (${pick.pos.x},${pick.pos.y},${pick.pos.z}) から ${pick.product} は取れなかった（${String(took.text ?? '').slice(0, 50)}）`);
  }
  try { await syncPack(bot); } catch (error) { if (error instanceof StepStopped) throw error; }
  return { words: words.join('。'), waitedS };
}

/**
 * When a make is short of ingots: how many are held, how many raw ones wait in the pack, what the body's furnaces hold (the shoot's four "miscounts": a pickaxe sent with 2
 * ingots, a helmet after a batch of 3, with no furnace working: the head had counted ingots that were not there), and (12/16) how many of that are done now and in how many
 * seconds the short count is done: the head's next move turns on it, and 28 of the shoot's stops never had it. Plain words, no fractions.
 */
export function ingotCounts(bot: any, short: Map<string, number>): string {
  const parts: string[] = [];
  const now = Date.now();
  const feet = feetCell(bot);
  for (const [product, need] of short) {
    if (product !== 'iron_ingot' && product !== 'gold_ingot') continue;
    const raw = product === 'iron_ingot' ? 'raw_iron' : 'raw_gold';
    const dimension = String(bot.game?.dimension ?? '');
    const batches = ((bot.activeFurnaces ?? []) as BatchLike[]).filter(batch => batch?.pos && smeltsTo(batch.item) === product && (!batch.dimension || !dimension || batch.dimension === dimension));
    const inFurnaces = batches.reduce((sum, batch) => sum + batch.count, 0);
    const near = batches.filter(batch => !feet || Math.hypot(batch.pos.x - feet.x, batch.pos.y - feet.y, batch.pos.z - feet.z) <= FURNACE_WALK_M);
    const times = near.flatMap(batch => itemReadySeconds(batch, now, smeltSecondsAt(bot, batch.pos))).sort((a, b) => a - b);
    const doneNow = times.filter(t => t <= 0.5).length;
    let when = '';
    if (inFurnaces > 0) {
      if (times.length < need) when = `。かまどの分を全部足しても、あと ${need - times.length} 個足りない`;
      else {
        const seconds = Math.ceil(times[Math.max(0, Math.round(need) - 1)]);
        when = seconds <= 0 ? '。足りない分は、もうかまどで出来上がっている' : `。足りない分がかまどで出来上がるまで、あと約 ${seconds} 秒${seconds > FURNACE_WAIT_S ? `（${FURNACE_WAIT_S} 秒より先なので、make は待たずに止まる）` : ''}`;
      }
    }
    parts.push(`${product} は今 ${inventoryCount(bot, product)} 個で、あと ${need} 個足りない（${raw} を持っているのは ${inventoryCount(bot, raw)} 個、かまどで焼いている分は ${inFurnaces} 個、そのうち出来上がっている分は ${doneNow} 個）${when}`);
  }
  return parts.length ? `。${parts.join('。')}` : '';
}
