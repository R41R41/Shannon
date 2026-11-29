import { Vec3 } from 'vec3';
import type { Cell } from '../localMap.js';
import { nativeActionHost } from '../../execution/ActionExecution.js';

/**
 * The blocks this body put down itself (11/30, the second review of the dig fix). A hand that breaks "what is in the way" must tell what the body laid (a bridge, a roof, a wall, a table,
 * a furnace, a chest, a bed: its own camp) from what people built; the body's own is never a reason to stop, the others' are kept.
 *
 * One place writes it: the body's placeBlock (utils/promptPlace), at the moment the server answered and the block stood. A place that failed, and a block another player laid, never come here.
 * Kept for the native body (nativeActionHost), not for the motor port a hand is given: a port is made again for every action, so a list kept on it would be gone with the action.
 *
 * It does not grow without end and does not outlive the world it was written in:
 *  - at most OWN_KEPT cells (the oldest go first) and each for OWN_TTL_MS only;
 *  - a cell is told with the dimension (the Overworld's cell is not the Nether's);
 *  - a record is dropped when the cell turns into another block (broken, or something else laid there: a block update, or the name no longer the one noted);
 *  - a new connection is a new body, so a new world starts with an empty list.
 * `dam` marks a block laid where a liquid was or against one (a seal, a dam): the hands that dig what the body laid leave those, whoever laid them (the water or lava comes back).
 */
export const OWN_KEPT = 2000;
export const OWN_TTL_MS = 3 * 60 * 60 * 1000;

interface Laid { name: string; at: number; dam: boolean }
const lists = new WeakMap<object, Map<string, Laid>>();
const watching = new WeakSet<object>();

const dimOf = (bot: any) => String(bot?.game?.dimension ?? '');
const keyOf = (bot: any, cell: Cell) => `${dimOf(bot)}|${cell.x},${cell.y},${cell.z}`;
const LIQUID = /^(?:water|lava|flowing_water|flowing_lava|bubble_column)$/u;
const peek = (bot: any, cell: Cell): string => { try { return String(bot?.blockAt?.(new Vec3(cell.x, cell.y, cell.z), false)?.name ?? ''); } catch { return ''; } };
const FACES: Array<[number, number, number]> = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

function listOf(bot: any): Map<string, Laid> {
  const host = nativeActionHost(bot) as object;
  let list = lists.get(host);
  if (!list) { list = new Map(); lists.set(host, list); watch(host); }
  return list;
}
/** A block update that makes the cell another block (broken by anyone, replaced) ends the record; it never needs the cell to be read again. */
function watch(host: any): void {
  if (watching.has(host) || typeof host?.on !== 'function') return;
  watching.add(host);
  host.on('blockUpdate', (_old: any, next: any) => {
    try {
      const at = next?.position;
      if (!at) return;
      const list = lists.get(host);
      if (!list || list.size === 0) return;
      const key = keyOf(host, { x: at.x, y: at.y, z: at.z });
      const was = list.get(key);
      if (was && String(next?.name ?? '') !== was.name) list.delete(key);
    } catch { /* a listener must not stop the body */ }
  });
}

/** The other cells of a thing that is laid in one go and fills more than one cell: the head of a bed, the top of a door, the other half of a chest. */
function partsOf(bot: any, cell: Cell, name: string): Cell[] {
  const found: Cell[] = [];
  if (/_bed$/u.test(name)) for (const [dx, , dz] of FACES.filter(([, dy]) => dy === 0)) { const c = { x: cell.x + dx, y: cell.y, z: cell.z + dz }; if (peek(bot, c) === name) found.push(c); }
  else if (/_door$/u.test(name)) for (const dy of [1, -1]) { const c = { x: cell.x, y: cell.y + dy, z: cell.z }; if (peek(bot, c) === name) found.push(c); }
  else if (name === 'chest' || name === 'trapped_chest') for (const [dx, , dz] of FACES.filter(([, dy]) => dy === 0)) { const c = { x: cell.x + dx, y: cell.y, z: cell.z + dz }; if (peek(bot, c) === name) found.push(c); }
  return found;
}

/**
 * `name` stands at `cell` now, laid by this body. `dam` says it was laid where a liquid was or beside one (read here when not told): such a block is the body's but is not dug back.
 */
export function noteOwnLaid(bot: any, cell: Cell, name?: string, dam?: boolean): void {
  const list = listOf(bot);
  const here = name ?? (peek(bot, cell) || 'unknown');
  const wet = dam ?? FACES.some(([dx, dy, dz]) => LIQUID.test(peek(bot, { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz })));
  const now = Date.now();
  const write = (at: Cell) => {
    const key = keyOf(bot, at);
    list.delete(key);   // a rewritten record is the newest
    list.set(key, { name: here, at: now, dam: wet });
  };
  write(cell);
  for (const part of partsOf(bot, cell, here)) write(part);
  // The oldest are at the front (a Map keeps the order it was written in): expired ones go, and then the oldest while the list is over its size.
  for (const [key, record] of list) { if (now - record.at <= OWN_TTL_MS && list.size <= OWN_KEPT) break; list.delete(key); }
}

/** The record of `cell` when it is still the body's: not expired, and (when `name` is given, or the cell can be read) still the block that was laid. */
function liveRecord(bot: any, cell: Cell, name?: string): Laid | null {
  const list = listOf(bot);
  const key = keyOf(bot, cell);
  const record = list.get(key);
  if (!record) return null;
  if (Date.now() - record.at > OWN_TTL_MS) { list.delete(key); return null; }
  const now = name ?? peek(bot, cell);
  if (now && record.name !== 'unknown' && now !== record.name) { list.delete(key); return null; }
  return record;
}

/** The body laid this block (still standing as laid, within OWN_TTL_MS). */
export const isOwnLaid = (bot: any, cell: Cell, name?: string): boolean => liveRecord(bot, cell, name) !== null;
/** The body laid it to stop a liquid, or against one: it is not dug back. */
export const isOwnDam = (bot: any, cell: Cell, name?: string): boolean => liveRecord(bot, cell, name)?.dam === true;
/** A block the body laid to stop a liquid (a seal): said so, whatever was beside it when it was laid. */
export function markOwnDam(bot: any, cell: Cell): void { const record = liveRecord(bot, cell); if (record) record.dam = true; }
export function forgetOwnLaid(bot: any, cell: Cell): void { listOf(bot).delete(keyOf(bot, cell)); }
/** How many cells are kept for the body (tests). */
export const ownLaidCount = (bot: any): number => listOf(bot).size;
