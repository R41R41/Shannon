/**
 * 11/30 (the 11/29 shoot: 25 gos stopped at their dig or place limit, 938 s; of the 13 whose shortfall could be read, 11 were short by 8 or fewer: 1, 3, 3, 7, 8, 2, 1, 9, 1, 1, 9, 6, 1): a way that is found and
 * only a few cells over the limit is walked, the body widening the limit itself and saying how much; a way far over it is walked as far as the limit reaches before the stop. Pure.
 */
/** A shortfall of this many cells is widened for (or this share of the limit the go was given, the larger of the two). */
export const STRETCH_CELLS = 8;
export const STRETCH_SHARE = 0.25;
/** All the widenings of one go together stay within this many times what one may be. */
export const STRETCH_TOTAL_TIMES = 2;

/** The most one widening may add to a limit of `original`. */
export const stretchMax = (original: number): number => Math.max(STRETCH_CELLS, Math.floor(original * STRETCH_SHARE));

/**
 * How many cells to widen a limit by for a way `short` cells over it: that many when it is within one widening's reach and the widenings of this go (`already`) stay within STRETCH_TOTAL_TIMES of it; else 0.
 * `original` is the limit the go was given.
 */
export function stretchBy(short: number, original: number, already: number): number {
  if (!(short > 0)) return 0;
  const most = stretchMax(original);
  return short <= most && already + short <= most * STRETCH_TOTAL_TIMES ? short : 0;
}

interface Node { toBreak?: readonly unknown[]; toPlace?: readonly unknown[] }
/**
 * The index of the last node of a way up to which the digs and the places stay within what is left of the limits (`dug` and `placed` already done); -1 when not even the first node does.
 * The way is walked to that node when the whole of it is over the limit.
 */
export function lastNodeWithin(path: readonly Node[], dug: number, placed: number, maxDig: number, maxPlace: number): number {
  let digs = 0, places = 0, last = -1;
  for (let i = 0; i < path.length; i++) {
    digs += path[i]?.toBreak?.length ?? 0;
    places += path[i]?.toPlace?.length ?? 0;
    if (dug + digs > maxDig || placed + places > maxPlace) break;
    last = i;
  }
  return last;
}

/**
 * 11/30: where a stop at a limit leaves the body. From the last node within the limits (`from`) back toward the start, the first node that `steady` accepts (a floor that is there already, not an edge, not
 * lava's side, not water: the caller's reading of the world now); -1 when none is. A node the way would lay its own floor for, or one beside lava, is not a place to be left standing in.
 */
export function lastSteadyNode<N>(path: readonly N[], from: number, steady: (node: N) => boolean): number {
  for (let i = Math.min(from, path.length - 1); i >= 0; i--) if (steady(path[i]!)) return i;
  return -1;
}

/**
 * 12/16 (a through run in the Nether: a go given 100 widened itself to 119 and one given 17 to 24, past the 32 blocks the head's line says to keep, `NETHER_BRIDGE_KEPT` in the head's minecraftLlmcDetour.ts: the same number is held in
 * two places): in the Nether a widening of the place limit is made only when the pack still holds this many blocks after laying all that the limit allows and the widening.
 */
export const NETHER_PLACE_KEPT = 32;
/** `by` (a widening of the place limit) in the Nether: all of it when `stock` less what the limit still allows (`remaining`) and `by` leaves NETHER_PLACE_KEPT, else none. */
export function netherStretch(by: number, stock: number, remaining: number): number {
  return stock - remaining - by >= NETHER_PLACE_KEPT ? by : 0;
}
