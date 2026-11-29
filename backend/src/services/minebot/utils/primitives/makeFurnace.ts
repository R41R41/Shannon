import { inventoryCount, StepStopped, type StepContext } from './common.js';
import { furnace } from './furnace.js';
import { syncPack } from './craftSync.js';
import type { Cell } from '../localMap.js';

/**
 * make and the furnaces (11/29 shoot: 20 makes stopped for want of iron ingots; 16 of them were sent before the batch was done, 5 of those with a finished batch
 * in ANOTHER furnace). What a make lacks, a furnace of the body's own may hold, done or due soon: the body takes it and goes on to make, and says how long it waited.
 * A batch more than FURNACE_WAIT_S from done, or a furnace farther than FURNACE_WALK_M, is not waited for: the make stops as before, with the seconds in its line.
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
export interface FurnacePick { pos: Cell; product: string; count: number; waitS: number }

/**
 * Which furnaces to take from so that every thing short is covered, when each batch is done or due within FURNACE_WAIT_S; null when something short
 * is not covered (a make that would still stop is not waited for). The batches are read as `bot.activeFurnaces` keeps them (the body's own).
 */
export function planFurnaceTake(short: Map<string, number>, batches: BatchLike[], now: number, from?: Cell | null): FurnacePick[] | null {
  const picks: FurnacePick[] = [];
  for (const [product, need] of short) {
    const pool = batches.filter(batch => smeltsTo(batch.item) === product)
      .map(batch => ({ batch, waitS: Math.max(0, (batch.readyAt - now) / 1000), far: from ? Math.hypot(batch.pos.x - from.x, batch.pos.y - from.y, batch.pos.z - from.z) : 0 }))
      .filter(entry => entry.waitS <= FURNACE_WAIT_S && entry.far <= FURNACE_WALK_M)
      .sort((a, b) => a.waitS - b.waitS || a.far - b.far);
    let covered = 0;
    for (const entry of pool) {
      if (covered >= need) break;
      picks.push({ pos: entry.batch.pos, product, count: entry.batch.count, waitS: entry.waitS });
      covered += entry.batch.count;
    }
    if (covered < need) return null;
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
  const picks = planFurnaceTake(short, batches, Date.now(), feet);
  if (!picks) return null;
  const words: string[] = [];
  let waitedS = 0;
  const first = picks[0];
  for (const pick of picks) {
    const before = inventoryCount(bot, pick.product);
    const wait = Math.ceil(pick.waitS);
    const took = await furnace(ctx, { at: pick.pos, take: 'output', waitDue: wait + 1 });
    const gained = inventoryCount(bot, pick.product) - before;
    if (pick.waitS > 0.5) waitedS += wait;
    if (gained > 0) words.push(pick === first ? `かまどの焼き上がりを ${pick.waitS > 0.5 ? `${wait} 秒待って、` : ''}${pick.product}×${gained} を取ってから作った`
      : `別のかまど (${pick.pos.x},${pick.pos.y},${pick.pos.z}) の${pick.waitS > 0.5 ? `（${wait} 秒待った）` : '焼けた'} ${pick.product}×${gained} も取った`);
    else words.push(`かまど (${pick.pos.x},${pick.pos.y},${pick.pos.z}) から ${pick.product} は取れなかった（${String(took.text ?? '').slice(0, 50)}）`);
  }
  try { await syncPack(bot); } catch (error) { if (error instanceof StepStopped) throw error; }
  return { words: words.join('。'), waitedS };
}

/**
 * When a make is short of ingots: how many are held, how many raw ones wait in the pack, and whether any furnace of the body's holds a batch (the shoot's four
 * "miscounts": a pickaxe sent with 2 ingots, a helmet after a batch of 3, with no furnace working: the head had counted ingots that were not there).
 */
export function ingotCounts(bot: any, short: Map<string, number>): string {
  const parts: string[] = [];
  for (const [product, need] of short) {
    if (product !== 'iron_ingot' && product !== 'gold_ingot') continue;
    const raw = product === 'iron_ingot' ? 'raw_iron' : 'raw_gold';
    const dimension = String(bot.game?.dimension ?? '');
    const batches = ((bot.activeFurnaces ?? []) as BatchLike[]).filter(batch => batch?.pos && smeltsTo(batch.item) === product && (!batch.dimension || !dimension || batch.dimension === dimension));
    const inFurnaces = batches.reduce((sum, batch) => sum + batch.count, 0);
    parts.push(`${product} は今 ${inventoryCount(bot, product)} 個で、あと ${need} 個足りない（${raw} を持っているのは ${inventoryCount(bot, raw)} 個、かまどで焼いている分は ${inFurnaces} 個）`);
  }
  return parts.length ? `。${parts.join('。')}` : '';
}
