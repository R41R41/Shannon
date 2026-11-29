import { nativeActionHost } from '../execution/ActionExecution.js';
import { equipToHandVerified } from './equipVerified.js';
import { eyeInWater } from './digTimeIn.js';
import { blackBoxOf } from './blackbox.js';
import { canHarvest, chooseTool, wearCostSeconds, type BlockLike, type ToolLike } from './toolChoice.js';

/**
 * What is in the hand when a block is dug, in one place (11/30, from the 11/29 shoot: a seal laid dirt into the hand and the dig that followed took 7.5 s
 * for granite, 17 times in 108 s; a body dug eight logs with the mutton it had just eaten in its hand).
 *
 * Every dig path used to pick its tool by itself, and what came after (a block laid, a meal, a reflex's sword, a tool that broke) was nobody's. The check is asked
 * right before the dig, by the verified dig itself (digBlockVerified), so a caller that forgets it, or that does something between its pick and its dig, is still right.
 *
 * Changing the hand takes time (a tool in the hotbar is a quick bar slot, one in the pack is a window click and the server's word: 50 to 600 ms), so the tool the
 * choice names (utils/toolChoice: the cheapest in time and wear, never the best in the bag) is taken only when what the dig saves, in the same cost, is more than the change.
 * A held tool that is as good, or better in time, stays. A block that drops nothing without its tool takes that tool whatever the time.
 */

/** A tool in the hotbar is brought to the hand by choosing its slot. */
export const SWITCH_HOTBAR_MS = 120;
/** A tool in the pack comes through a window click, then waits for the server to say the hand changed. */
export const SWITCH_PACK_MS = 450;
/** A change straight back to the tool left a moment ago (two tools taking turns) must save this many times the change. */
export const SWITCH_FLAP_FACTOR = 2.5;
export const SWITCH_FLAP_WINDOW_MS = 3000;
/** How long the change may take when the tool only saves time (it is dug on with what is held after this); a tool the block needs is given the whole of the equip's own tries. */
export const SWITCH_SPEED_BUDGET_MS = 700;

const HOTBAR_START = 36;
const HOTBAR_END = 44;

type Item = ToolLike & { slot?: number; enchants?: Array<{ name?: string; lvl?: number }>; count?: number };

/** Silk touch and fortune are why a tool was named: they are never taken by the choice, and the one in the hand is kept. */
export function isNamedTool(item: Item | null | undefined): boolean {
  let list: Array<{ name?: string }> = [];
  try { list = (item?.enchants ?? []) as Array<{ name?: string }>; } catch { list = []; }
  return list.some(enchant => /(^|:)(silk_touch|fortune)$/u.test(String(enchant?.name ?? '')));
}

/** How long the change to this tool takes (s). */
export function switchSeconds(tool: Item | null | undefined): number {
  const slot = tool?.slot;
  const inHotbar = typeof slot === 'number' && slot >= HOTBAR_START && slot <= HOTBAR_END;
  return (inHotbar || !tool ? SWITCH_HOTBAR_MS : SWITCH_PACK_MS) / 1000;
}

function enchantsFor(bot: any, item: Item | null | undefined): unknown[] {
  let enchants: unknown[] = [];
  try { enchants = [...(item?.enchants ?? [])]; } catch { enchants = []; }
  try {
    const slot = bot.getEquipmentDestSlot?.('head');
    const helmet = slot === undefined ? null : bot.inventory?.slots?.[slot];
    if (helmet?.enchants) enchants = enchants.concat(helmet.enchants);
  } catch { /* no helmet read */ }
  return enchants;
}

/** The block's dig time (s) with this item (null: the bare hand) by the game's rules: the eyes in water, the feet off the ground, haste and fatigue, the item's enchantments. Infinity when it cannot be read. */
export function digSecondsWith(bot: any, block: BlockLike, item: Item | null | undefined): number {
  try {
    const ms = Number(block.digTime(item ? item.type : null, false, eyeInWater(bot), bot?.entity?.onGround === false, enchantsFor(bot, item), bot?.entity?.effects ?? {}));
    return Number.isFinite(ms) ? ms / 1000 : Infinity;
  } catch { return Infinity; }
}

/** The cost the tool choice weighs: the dig time plus what a use of the tool is worth (nothing when every second is breath: `fast`). */
function costOf(bot: any, block: BlockLike, item: Item | null | undefined, fast: boolean): number {
  return digSecondsWith(bot, block, item) + (fast ? 0 : wearCostSeconds(item));
}

interface LastSwitch { at: number; from: number | null; to: number | null }
const lastSwitches = new WeakMap<object, LastSwitch>();
/** The memory is on the native body: a port is made anew for every skill, and would forget at each. */
function memoryKey(bot: any): object { try { return nativeActionHost(bot) as object; } catch { return bot as object; } }

export interface SwitchOptions {
  /** A body in water or off its feet: every second is breath, the quickest tool whatever it wears. */
  fast?: boolean;
  now?: number;
}

/** True when the hand should change from what it holds to `target` for this block. `target` is what the tool choice named (null: nothing to change to). */
export function worthSwitching(bot: any, block: BlockLike, target: Item | null | undefined, options: SwitchOptions = {}): boolean {
  if (!target || typeof block?.digTime !== 'function') return false;
  const held = (bot?.heldItem ?? null) as Item | null;
  if (held && held.type === target.type && (held.slot === undefined || target.slot === undefined || held.slot === target.slot || held.name === target.name)) return false;
  // What only the tool lets drop: taken whatever the time.
  if (block.harvestTools && !canHarvest(block, held) && canHarvest(block, target)) return true;
  // The silk touch or fortune tool in the hand was put there on purpose, and breaks what it should: it stays.
  if (held && isNamedTool(held) && canHarvest(block, held)) return false;
  const fast = options.fast === true;
  const saved = costOf(bot, block, held, fast) - costOf(bot, block, target, fast);
  if (!Number.isFinite(saved)) return Number.isFinite(costOf(bot, block, target, fast));
  const last = lastSwitches.get(memoryKey(bot));
  const now = options.now ?? Date.now();
  const flapping = !!last && now - last.at < SWITCH_FLAP_WINDOW_MS && last.from === target.type;
  return saved > switchSeconds(target) * (flapping ? SWITCH_FLAP_FACTOR : 1);
}

/** What the hand holds that is not a tool and not a weapon: food, a block, a bed. By hand it digs as it would with nothing, but it looks wrong in the film. */
export function junkInHand(bot: any): boolean {
  const held = bot?.heldItem as Item | null | undefined;
  const name = String(held?.name ?? '');
  if (!name) return false;
  if (bot?.registry?.foodsByName?.[name]) return true;
  if (/(^|_)bed$/u.test(name)) return true;
  if (/_(pickaxe|axe|shovel|hoe|sword)$/u.test(name) || /^(bow|crossbow|shield|trident|mace|shears|fishing_rod|flint_and_steel|elytra|totem_of_undying|ender_pearl|torch)$/u.test(name) || /bucket$/u.test(name)) return false;
  return !!bot?.registry?.blocksByName?.[name];
}

/** Nothing in the hand: another (empty) hotbar slot chosen when there is one (no click, no wait), else the hand's item put away. */
export async function emptyTheHand(bot: any, unequipMs = 1500): Promise<boolean> {
  if (!bot?.heldItem) return true;
  const slots: any[] = bot.inventory?.slots ?? [];
  for (let slot = HOTBAR_START; slot <= HOTBAR_END; slot++) {
    if (slots[slot]) continue;
    try { bot.setQuickBarSlot(slot - HOTBAR_START); } catch { break; }
    return !bot.heldItem;
  }
  if (typeof bot.unequip !== 'function') return false;
  try { await Promise.race([Promise.resolve(bot.unequip('hand')), new Promise(resolve => setTimeout(resolve, unequipMs))]); } catch { /* dug with what is held */ }
  return !bot.heldItem;
}

export interface HeldReport {
  /** What came of the check: nothing to change, a tool taken, a tool that could not be taken, the hand emptied. */
  did: 'kept' | 'switched' | 'failed' | 'emptied';
  held: string;
  detail?: string;
  ms?: number;
}

/** The tool the choice names for this block from what the body carries (the named tools are left out; the one in the hand is judged apart). */
export function targetFor(bot: any, block: BlockLike, fast = false): Item | null {
  const items = ((bot?.inventory?.items?.() ?? []) as Item[]).filter(item => !isNamedTool(item));
  return chooseTool(block, items, { requireHarvest: !!block.harvestTools, effects: bot?.entity?.effects ?? {}, fastest: fast }) as Item | null;
}

/** Puts `target` in the hand and checks that it is there (equipVerified), noting the change for the next check. Never throws for a tool that would not come (the dig goes on with the hand as it is). */
export async function takeTool(bot: any, target: Item, options: { needed: boolean }): Promise<HeldReport> {
  const from = (bot?.heldItem?.type ?? null) as number | null;
  const started = Date.now();
  // A window another hand left open takes the clicks of the change.
  if (bot?.currentWindow && typeof bot.closeWindow === 'function' && !(typeof target.slot === 'number' && target.slot >= HOTBAR_START && target.slot <= HOTBAR_END)) {
    try { bot.closeWindow(bot.currentWindow); } catch { /* the equip below tells */ }
  }
  const outcome = await equipToHandVerified(bot, target, options.needed ? {} : { budgetMs: SWITCH_SPEED_BUDGET_MS });
  const ms = Date.now() - started;
  if (outcome.held) lastSwitches.set(memoryKey(bot), { at: Date.now(), from, to: target.type });
  try { blackBoxOf(nativeActionHost(bot))?.note('hold', { to: target.name, from, ok: outcome.held, ms, detail: outcome.held ? undefined : outcome.detail }); } catch { /* a note is never the stop */ }
  return outcome.held ? { did: 'switched', held: target.name ?? '', ms } : { did: 'failed', held: bot?.heldItem?.name ?? '素手', detail: outcome.detail, ms };
}

/**
 * The check, right before a dig: the hand is changed to the tool the choice names when that pays, and left as it is when it does not (or cannot be
 * changed: the dig is not refused for it). A tool the caller named itself is not to be changed: such a caller does not ask (digBlockVerified's keepHeld).
 */
export async function holdForDig(bot: any, block: BlockLike & { name?: string }, options: { /** The caller's own pick of the tool (the go's route executor chooses by its own costs): taken in place of the choice's. */ pick?: (block: BlockLike) => Item | null | undefined } = {}): Promise<HeldReport> {
  const held = bot?.heldItem?.name ?? '素手';
  if (!bot || typeof block?.digTime !== 'function' || typeof bot.inventory?.items !== 'function') return { did: 'kept', held };
  const fast = eyeInWater(bot) || bot.entity?.onGround === false;
  let target: Item | null;
  try { target = options.pick ? (options.pick(block) ?? null) : targetFor(bot, block, fast); } catch { return { did: 'kept', held }; }
  if (!worthSwitching(bot, block, target, { fast })) return { did: 'kept', held };
  const needed = !!block.harvestTools && !canHarvest(block, bot.heldItem);
  return takeTool(bot, target!, { needed });
}
