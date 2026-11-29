import type { Cell } from '../localMap.js';
import { nativeActionHost } from '../../execution/ActionExecution.js';
import { PROTECTED_UTILITY_BLOCKS } from '../../constants.js';
import { blockAt } from './common.js';
import { inVillageAt } from './go.js';
import { isOwnLaid } from './ownLaid.js';
import { stationsOf } from './stationLedger.js';

export { forgetOwnLaid, isOwnDam, isOwnLaid, markOwnDam, noteOwnLaid, ownLaidCount, OWN_KEPT, OWN_TTL_MS } from './ownLaid.js';

/**
 * What people built, kept out of the body's hands (11/30, the review of the dig fix: planks and cobblestone are the stuff of every house, and a stair that breaks them "because they are
 * in the way" must not break a village's floor, a friend's wall or a library's boards). Shared by vertical:
 *  - `humanBuiltNear`: why a block of planks or cobblestone is a person's (inside a village, or a thing people use within 8 cells), or null when it is not. What the body laid itself
 *    (its table, furnace, chest, bed, door: ownLaid.ts and the list of work stations) is not "something people use", so the body's own camp never stops the body;
 *  - `actStructureCount`: how many such blocks one act has broken, counted over the whole act (every hand of it), not per hand.
 * What the body laid is told in ownLaid.ts (written by the body's placeBlock, utils/promptPlace).
 */
export const BUILT_NEAR_RADIUS = 8;
/** Things people use or live behind: a bed, a door, glass, a chest, a barrel, a sign, a table, a furnace, a bookshelf, a lantern... */
const PEOPLE_USE = /(?:_bed$|_door$|_trapdoor$|_fence_gate$|glass$|glass_pane$|^chest$|^trapped_chest$|^barrel$|_sign$|_hanging_sign$|^bookshelf$|^chiseled_bookshelf$|^lantern$|^soul_lantern$|^campfire$|^flower_pot$|^painting$|^item_frame$|_banner$|^jukebox$|^note_block$|^hay_block$|_carpet$)/u;
export const isPeopleUse = (name: string) => PROTECTED_UTILITY_BLOCKS.has(name) || PEOPLE_USE.test(name);
/**
 * What natural places hold too: a chest (a dungeon, a stronghold's storeroom, a bastion, a fortress, a buried treasure), a door (a stronghold's cells), a bookshelf (its library). These alone are
 * no sign of a person near, when the place shows itself to be a natural one (below) or is in the Nether or the End. A bed, a table, a furnace, a barrel, glass and the rest always are.
 */
const NATURAL_ALSO = /^(?:chest|trapped_chest|[a-z_]*_door|bookshelf|chiseled_bookshelf)$/u;
/** Blocks that make a place a natural structure: a monster room's or a mineshaft's spawner, a stronghold's cracked, mossy and infested bricks and portal frame, an ancient city's sculk. */
const NATURAL_MARK = /^(?:spawner|end_portal_frame|mossy_stone_bricks|cracked_stone_bricks|infested_[a-z_]+|sculk[a-z_]*|reinforced_deepslate)$/u;

/** A block of people's that the body put down itself: laid by its placeBlock, or one of the work stations on its list (the list is read from the native body). */
function ownedUse(bot: any, cell: Cell, name: string): boolean {
  if (isOwnLaid(bot, cell, name)) return true;
  try {
    const dim = String(bot?.game?.dimension ?? 'unknown');
    return stationsOf(nativeActionHost(bot) as object).some(station => station.x === cell.x && station.y === cell.y && station.z === cell.z && station.dim === dim);
  } catch { return false; }
}

/**
 * Planks, cobblestone and the like are a person's when the cell is in a village, or something people use (that the body did not put down) is within BUILT_NEAR_RADIUS of it. The reason in
 * words, or null. A village that cannot be read (no marks, no villagers known) is not a village: the things near are what is looked at then.
 */
export function humanBuiltNear(bot: any, cell: Cell): string | null {
  try { if (inVillageAt(bot, cell)) return '村の中の物'; } catch { /* no village marks */ }
  const r = BUILT_NEAR_RADIUS;
  let strong: string | null = null, weak: string | null = null, natural = false;
  const dimension = String(bot?.game?.dimension ?? '');
  const elsewhere = dimension !== '' && !/overworld$/u.test(dimension);   // the Nether and the End: a chest or a door there is a fortress's or a bastion's
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
    const at = { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz };
    const name = String(blockAt(bot, at)?.name ?? '');
    if (!name) continue;
    if (NATURAL_MARK.test(name)) { natural = true; continue; }
    if (!isPeopleUse(name) || ownedUse(bot, at, name)) continue;
    const text = `${name} が ${Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz))} マス以内にある人の建物`;
    if (NATURAL_ALSO.test(name)) weak ??= text; else { strong = text; }
    if (strong) return strong;
  }
  if (weak && !natural && !elsewhere) return weak;
  return null;
}

const structure = new WeakMap<object, number>();
/** Blocks of planks and cobblestone broken so far in the act `stop` belongs to (the act's AbortSignal is the same for every hand of it). */
export const actStructureCount = (stop: AbortSignal | undefined): number => (stop ? structure.get(stop) ?? 0 : 0);
export function addActStructure(stop: AbortSignal | undefined, by = 1): void { if (stop) structure.set(stop, (structure.get(stop) ?? 0) + by); }
