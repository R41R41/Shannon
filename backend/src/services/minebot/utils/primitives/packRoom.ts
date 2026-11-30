import { freeSlots, inventoryCount, StepStopped, type StepContext } from './common.js';
import { drop } from './body.js';
import { noteBodyThrown } from '../packEvents.js';

/**
 * packRoom: the body makes the room for what it must pick up (11/29 shoot: the pack held 34 of 36 slots, eight of them beds, and a blaze rod and a
 * wither skull lay on the floor at 16:52, a warped nylium at 17:01). Before, the planner threw things away by hand, 14 drop hands and 33 s.
 *
 * What may be thrown is a list (never "everything but a list of keeps"): scraps, soil and rock that is not the scaffold, netherrack, and the
 * scaffold (cobblestone, cobbled deepslate) above what a Nether trip uses (about 90 a trip in the shoot, so 100 stay), and gravel last (flint for arrows). A blaze rod, a pearl, an eye,
 * a bed, food, a tool, armour, ore, a table are not in the list and are never thrown. Whole slots go first from the smallest heap, so one or two
 * slots are freed with the fewest items.
 */
export interface RoomStack { name: string; count: number }
export interface RoomPlanFacts {
  /** Slots that must come free (1 or 2). */
  slots: number;
  /** The scaffold blocks (cobblestone and cobbled deepslate together) that stay. */
  scaffoldKeep: number;
}
/** Cobblestone a Nether trip uses (90 to 94 a trip in the shoot): this many stay whatever the room says. */
export const SCAFFOLD_KEEP = 100;
const SLOT = 64;

const SCRAPS = /^(rotten_flesh|spider_eye|poisonous_potato|leaf_litter|wheat_seeds|beetroot_seeds|pumpkin_seeds|melon_seeds|torchflower_seeds|pitcher_pod|short_grass|tall_grass|fern|large_fern|dead_bush|vine|glow_lichen|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|[a-z]+_tulip)$|_sapling$|_propagule$/u;
const ROCK = new Set(['dirt', 'coarse_dirt', 'rooted_dirt', 'mud', 'granite', 'diorite', 'andesite', 'tuff', 'sand', 'red_sand', 'basalt', 'smooth_basalt', 'calcite', 'dripstone_block', 'pointed_dripstone', 'deepslate', 'stone', 'crimson_nylium', 'warped_nylium', 'soul_soil']);
const SCAFFOLD = ['cobblestone', 'cobbled_deepslate'];

/** Whether the body would throw a drop of this kind to make room for something else (a scrap or rock is not worth making room for). */
export const isLowValue = (name: string): boolean => SCRAPS.test(name) || ROCK.has(name) || name === 'netherrack' || SCAFFOLD.includes(name) || name === 'blackstone' || name === 'gravel';

const slotsOf = (count: number) => Math.ceil(Math.max(0, count) / SLOT);

/** The throws (whole slots, smallest heap first within each class) that free `slots` slots; empty when the list cannot free one. */
export function planRoom(stacks: RoomStack[], facts: RoomPlanFacts, forItem?: string): Array<{ item: string; count: number }> {
  const held = new Map<string, number>();
  for (const stack of stacks) held.set(stack.name, (held.get(stack.name) ?? 0) + stack.count);
  const scaffold = SCAFFOLD.reduce((total, name) => total + (held.get(name) ?? 0), 0);
  const out: Array<{ item: string; count: number }> = [];
  let freed = 0;
  const take = (item: string, count: number) => {
    if (count <= 0 || item === forItem) return;
    const before = slotsOf(held.get(item) ?? 0);
    const after = slotsOf((held.get(item) ?? 0) - count);
    if (before - after <= 0) return;
    freed += before - after;
    held.set(item, (held.get(item) ?? 0) - count);
    out.push({ item, count });
  };
  const names = (test: (name: string) => boolean) => [...held.keys()].filter(test).sort((a, b) => (held.get(a) ?? 0) - (held.get(b) ?? 0));
  for (const group of [names(name => SCRAPS.test(name)), names(name => ROCK.has(name)), names(name => name === 'netherrack')]) {
    for (const item of group) { if (freed >= facts.slots) break; take(item, held.get(item) ?? 0); }
    if (freed >= facts.slots) break;
  }
  if (freed < facts.slots) {
    // The scaffold above what a trip uses, as many as whole slots free; the smaller heap first.
    let spare = scaffold - facts.scaffoldKeep;
    for (const item of names(name => SCAFFOLD.includes(name))) {
      if (freed >= facts.slots || spare <= 0) break;
      const have = held.get(item) ?? 0;
      // Throw the partial stack (the count beyond whole slots) first, else a whole slot of it.
      const count = Math.min(spare, have % SLOT === 0 ? SLOT : have % SLOT);
      take(item, count);
      spare -= count;
    }
  }
  // Gravel last: the flint for arrows comes out of it.
  for (const item of names(name => name === 'gravel')) { if (freed >= facts.slots) break; take(item, held.get(item) ?? 0); }
  return freed >= 1 ? out : [];
}

let making = false;
export interface RoomOutcome { ok: boolean; freed: number; text: string }
/**
 * Throws what planRoom picks (through the drop hand's own way: a pit, the checks) so that `slots` slots are free, at most 10 s. Says what was thrown.
 * One at a time: a drop that picks a stray up again goes through the pickup, and that must not start another room.
 */
export async function makeRoomFor(ctx: StepContext, forItem: string | undefined, slots = 1): Promise<RoomOutcome> {
  const bot = ctx.bot;
  if (making || ctx.stop.aborted) return { ok: false, freed: 0, text: '' };
  const before = freeSlots(bot);
  const items = (bot.inventory?.items?.() ?? []) as Array<{ name: string; count: number }>;
  const planned = planRoom(items.map(item => ({ name: String(item.name), count: Number(item.count) })), { slots, scaffoldKeep: SCAFFOLD_KEEP }, forItem);
  const plan = planned.map(entry => ({ ...entry, have: inventoryCount(bot, entry.item) }));
  if (!plan.length) return { ok: false, freed: 0, text: '' };
  making = true;
  try {
    const sub: StepContext = { ...ctx, deadline: Math.min(ctx.deadline, Date.now() + 10_000) };
    const thrown = await drop(sub, { items: plan.map(entry => ({ item: entry.item, count: entry.count })) });
    const freed = Math.max(0, freeSlots(bot) - before);
    // What went is counted from the pack (the drop keeps a block or two of what it throws to cover its hole).
    const gone = plan.map(entry => ({ item: entry.item, count: Math.max(0, entry.have - inventoryCount(bot, entry.item)) })).filter(entry => entry.count > 0);
    // The hand that runs tells these as thrown by the body (utils/packEvents), not as a loss with no reason.
    for (const entry of gone) noteBodyThrown(bot, entry.item, entry.count);
    const words = gone.map(entry => `${entry.item}×${entry.count}`).join('・');
    if (gone.length) return { ok: true, freed, text: `持ち物が満杯だったので ${words} を捨てて空きを作った` };
    return { ok: false, freed: 0, text: `持ち物の空きを作ろうとしたが何も捨てられなかった（${String(thrown.text).slice(0, 40)}）` };
  } catch (error) {
    if (error instanceof StepStopped) throw error;
    return { ok: false, freed: 0, text: '' };
  } finally { making = false; }
}
