import { bedExplodesHere, isBedName } from './bedRules.js';
import { scanLoadedBlocks } from './loadedBlockScan.js';

/**
 * 11/30: whether a bed the body set down and slept in is taken back after the wake, or left as the place it comes back to when it dies.
 *
 * The rule before was "taken back every morning, unless an enemy is near" (run 17: the only bed was left where it was slept in, and the next night had none). It
 * held the pack's beds but cost every respawn point: on 11/29 all five deaths came back at the world's start, and the first two cost about 37 minutes to stand up again
 * (75 m of surface and 88 m of stair before the gate, with a bare pack).
 *
 * A bed is left standing when BOTH hold:
 *   - it stands by a place the body will want to come back to after dying: a nether portal (the gate) or the stronghold's portal room (frames), within ANCHOR_M;
 *   - the next night is not put at risk (run 17's reason): the pack still holds another bed, or has what a bed is made of (3 wool of one colour and 3 planks, 7 when no crafting table is near or carried; logs count as 4 planks each).
 * Otherwise it is taken back as before. A bed is never left as a respawn point in the Nether or the End (it blows up there; sleep refuses them first, this too).
 * Only one bed is the respawn point at a time (the game's rule: the last one slept in); the one before it is told to the head as one that may be taken
 * when the body is by it again (placeMemory.noteBedLeft).
 */
/**
 * How near (metres, flat) a portal or portal room must be for the bed to be left. 64, not the few blocks "in front of" it: the 11/29 bed that was slept in and picked up on the
 * way down the second time stood 37 m (flat) from the gate, and a respawn there would have been a minute from the gate and not the 160 m of the world's start. A spot is
 * up to 10 steps from the body, the gate's own platform is wide, and the portal room's frames are seen from far.
 */
export const ANCHOR_M = 64;
export const ANCHOR_STRONGHOLD_M = 64;

export interface BedKeepBot {
  game?: { dimension?: unknown };
  inventory?: { items?(): Array<{ name: string; count: number }> };
  registry?: { blocksByName?: Record<string, { id: number } | undefined> };
  findBlock?(options: { matching: number | number[]; maxDistance: number }): { position: { x: number; y: number; z: number } } | null;
  placeMemory?: { recall?(kind?: string, limit?: number): Array<{ position: { x: number; y: number; z: number }; distance?: number }> };
  entity?: { position?: { x: number; y: number; z: number } };
}
export interface BedKeepDecision { keep: boolean; why: 'gate' | 'stronghold' | null; text: string }

const flat = (a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z);

/** What the portal (gate) and the portal room near `at` are, as far as the body sees them or remembers them. */
export function anchorNear(bot: BedKeepBot, at: { x: number; y: number; z: number }): 'gate' | 'stronghold' | null {
  // By the chunks' palettes: a `findBlock` of 64 m that finds nothing (most nights) stops the body for the better part of a second, just as it wakes.
  const seen = (name: string, maxDistance: number): boolean => {
    try { return scanLoadedBlocks(bot as never, [name], { maxHits: 1, maxDistance }).hits.some(hit => flat(hit.position, at) <= maxDistance); } catch { return false; }
  };
  const remembered = (kind: string, within: number): boolean => {
    try { return (bot.placeMemory?.recall?.(kind, 12) ?? []).some(place => flat(place.position, at) <= within); } catch { return false; }
  };
  if (seen('nether_portal', ANCHOR_M) || remembered('nether_portal', ANCHOR_M)) return 'gate';
  if (seen('end_portal_frame', ANCHOR_STRONGHOLD_M) || remembered('end_portal_frame', ANCHOR_STRONGHOLD_M) || remembered('stronghold', ANCHOR_STRONGHOLD_M)) return 'stronghold';
  return null;
}

/** How far (metres) a crafting table counts as "near" for making the next bed: the body's search for a bed is 16 too. */
export const TABLE_NEAR_M = 16;
/** A bed is 3 wool of one colour and 3 planks; a crafting table (when none is near or carried) is 4 planks more; a log makes 4 planks. */
export const BED_PLANKS = 3;
export const TABLE_PLANKS = 4;

/**
 * Beds the pack holds now (the one set down is not in it), and whether it has what one is made of: 3 wool of one colour and the planks (logs counted as the planks they make,
 * 4 each): 3 when a crafting table is near or in the pack, 7 (3 and the 4 of a table) when there is none to use.
 */
export function bedsInPack(bot: BedKeepBot): { held: number; craftable: boolean } {
  const items = bot.inventory?.items?.() ?? [];
  const held = items.filter(item => isBedName(item.name)).reduce((sum, item) => sum + item.count, 0);
  const wool = new Map<string, number>();
  for (const item of items) if (/_wool$/u.test(item.name)) wool.set(item.name, (wool.get(item.name) ?? 0) + item.count);
  const planks = items.filter(item => /_planks$/u.test(item.name)).reduce((sum, item) => sum + item.count, 0)
    + 4 * items.filter(item => /_(log|stem|hyphae|wood)$/u.test(item.name) && item.name !== 'mushroom_stem').reduce((sum, item) => sum + item.count, 0);
  if (!([...wool.values()].some(count => count >= 3))) return { held, craftable: false };
  // Looked for only when it can change the answer (the planks are enough with a table, not without one).
  if (planks < BED_PLANKS) return { held, craftable: false };
  return { held, craftable: planks >= BED_PLANKS + TABLE_PLANKS || tableAtHand(bot, items) };
}

/** A crafting table in the pack, or standing within TABLE_NEAR_M. */
function tableAtHand(bot: BedKeepBot, items: Array<{ name: string; count: number }>): boolean {
  if (items.some(item => item.name === 'crafting_table' && item.count > 0)) return true;
  try {
    const id = bot.registry?.blocksByName?.crafting_table?.id;
    return id !== undefined && !!bot.findBlock?.({ matching: id, maxDistance: TABLE_NEAR_M });
  } catch { return false; }
}

/** The decision for a bed standing at `at` after the body woke in it. */
export function decideBedKeep(bot: BedKeepBot, at: { x: number; y: number; z: number }): BedKeepDecision {
  if (bedExplodesHere(bot)) return { keep: false, why: null, text: '' };
  const why = anchorNear(bot, at);
  if (!why) return { keep: false, why: null, text: '' };
  const place = why === 'gate' ? 'ゲート（ネザーポータル）' : '要塞のポータル部屋';
  const pack = bedsInPack(bot);
  if (pack.held < 1 && !pack.craftable) {
    return { keep: false, why: null, text: `${place}のそばだが、持っているベッドがこれ 1 台で羊毛と板も足りない。次の夜に寝る所が無くなるので拾い直す（復活地点は世界の出発点になる）` };
  }
  const next = pack.held >= 1 ? `持ち物にまだベッドが ${pack.held} 台あるので次の夜は寝られる` : '持ち物の羊毛と板で次のベッドが作れるので次の夜は寝られる';
  return { keep: true, why, text: `${place}のそばなので、復活用のベッドとして置いたまま（拾わない。死んだらここに復活する。${next}）` };
}
