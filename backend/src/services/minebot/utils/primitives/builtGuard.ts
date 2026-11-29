import type { Cell } from '../localMap.js';
import { nativeActionHost } from '../../execution/ActionExecution.js';
import { PROTECTED_UTILITY_BLOCKS } from '../../constants.js';
import { blockAt } from './common.js';
import { inVillageAt } from './go.js';

/**
 * What people built, kept out of the body's hands (11/30, the review of the dig fix: planks and cobblestone are the stuff of every house, and a stair that breaks them "because they are
 * in the way" must not break a village's floor, a friend's wall or a library's boards). Three small things shared by vertical, the water-hole exit and mine:
 *  - `humanBuiltNear`: why a block of planks or cobblestone is a person's (inside a village, or a thing people use within 8 cells), or null when it is not;
 *  - `ownLaidOf`: the cells this body laid itself (a bridge's helper block), told per body and not per call, so a later call may dig them again;
 *  - `actStructureCount`: how many such blocks one act has broken, counted over the whole act (every hand of it), not per hand.
 */
export const BUILT_NEAR_RADIUS = 8;
/** Things people use or live behind: a bed, a door, glass, a chest, a barrel, a sign, a table, a furnace, a bookshelf, a lantern... */
const PEOPLE_USE = /(?:_bed$|_door$|_trapdoor$|_fence_gate$|glass$|glass_pane$|^chest$|^trapped_chest$|^barrel$|_sign$|_hanging_sign$|^bookshelf$|^chiseled_bookshelf$|^lantern$|^soul_lantern$|^campfire$|^flower_pot$|^painting$|^item_frame$|_banner$|^jukebox$|^note_block$|^hay_block$|_carpet$)/u;
export const isPeopleUse = (name: string) => PROTECTED_UTILITY_BLOCKS.has(name) || PEOPLE_USE.test(name);

/** Planks, cobblestone and the like are a person's when the cell is in a village, or something people use is within BUILT_NEAR_RADIUS of it. The reason in words, or null. */
export function humanBuiltNear(bot: any, cell: Cell): string | null {
  try { if (inVillageAt(bot, cell)) return '村の中の物'; } catch { /* no village marks */ }
  const r = BUILT_NEAR_RADIUS;
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
    const name = String(blockAt(bot, { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz })?.name ?? '');
    if (name && isPeopleUse(name)) return `${name} が ${Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz))} マス以内にある人の建物`;
  }
  return null;
}

const OWN_KEPT = 2000;
const own = new WeakMap<object, Set<string>>();
const ownKey = (bot: any, cell: Cell) => `${String(bot?.game?.dimension ?? '')}|${cell.x},${cell.y},${cell.z}`;
/** The cells this body laid itself (kept for the body, the most recent OWN_KEPT). The key is the body, not the motor port a hand gets (a port is made again for every action). */
export function noteOwnLaid(bot: any, cell: Cell): void {
  const host = nativeActionHost(bot) as object;
  let set = own.get(host);
  if (!set) { set = new Set(); own.set(host, set); }
  set.add(ownKey(bot, cell));
  if (set.size > OWN_KEPT) set.delete(set.values().next().value as string);
}
export const isOwnLaid = (bot: any, cell: Cell): boolean => own.get(nativeActionHost(bot) as object)?.has(ownKey(bot, cell)) === true;
export function forgetOwnLaid(bot: any, cell: Cell): void { own.get(nativeActionHost(bot) as object)?.delete(ownKey(bot, cell)); }

const structure = new WeakMap<object, number>();
/** Blocks of planks and cobblestone broken so far in the act `stop` belongs to (the act's AbortSignal is the same for every hand of it). */
export const actStructureCount = (stop: AbortSignal | undefined): number => (stop ? structure.get(stop) ?? 0 : 0);
export function addActStructure(stop: AbortSignal | undefined, by = 1): void { if (stop) structure.set(stop, (structure.get(stop) ?? 0) + by); }
