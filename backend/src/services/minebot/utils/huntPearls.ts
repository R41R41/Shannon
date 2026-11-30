import { Vec3 } from 'vec3';
import { BodyMap, BodySet, nativeActionHost } from '../execution/motorHosts.js';
import { lifeOf } from './life.js';
import type { Cell } from './localMap.js';

/**
 * The pearls an enderman hunt must not lose (11/30 fix 8, B). In the third to seventh tries 37 endermen were killed, 16 pearls fell and 10 were taken: four of the six lost lay farther than the 8 m
 * the pickup looked at (it looked round the BODY; the line that tells the head the drops looked round the PLACE OF DEATH, 6 m), one was a walk that did not arrive, one was an enderman a reflex killed
 * (nothing picked up after a reflex). A pearl is worth about five minutes of hunting (0.2 a minute), so a trip of 20 s is worth it; the numbers are below, with their reason.
 */

/** Where a kill's drops are looked for: round the body, round the place of death, and (pearls only) as far as a trip of PEARL_TRIP_S allows (below). */
export const BODY_SEARCH_M = 8, DEATH_SEARCH_M = 6, PEARL_SEARCH_M = 32;
/** A dropped item lives 5 minutes (the game's own life): a pearl is remembered no longer than that, and none is kept for a body that has died or left the dimension. */
export const DROP_LIFE_MS = 300_000;
/**
 * The longest trip for one pearl, from the distance. A round trip may take PEARL_TRIP_S (20 s: a pearl is five minutes of hunting, the walk to a roof and back 20 s is a twentieth of that). A
 * walk (no sprint, no dig, no drop of more than two: `walkTo`) makes WALK_MPS = 4.3 m/s on the level (the body's own walking speed); the path is DETOUR = 1.3 times the straight line (the
 * cost of round-about ground, taken from the 15 m pearl the head fetched in 3.2 s on the third try, which is 4.7 m/s straight). Taking PICK_S = 2 s for the pickup and the turn, one way may
 * take (PEARL_TRIP_S - PICK_S) / 2 = 9 s, which is 9 x 4.3 / 1.3 = 29 m straight: PEARL_WALK_M. A pearl 30 to 32 m off is seen and remembered, and walked to when the body is nearer.
 */
export const WALK_MPS = 4.3, DETOUR = 1.3, PEARL_TRIP_S = 20, PICK_S = 2;
export const PEARL_WALK_M = Math.floor(((PEARL_TRIP_S - PICK_S) / 2) * WALK_MPS / DETOUR);
/** The time one way to a pearl `distance` m off may take (the walk's own limit): the estimate and 1.5 s over, at least the 3.5 s the near pickup always had. */
export const walkMsFor = (distance: number): number => Math.max(3_500, Math.ceil(distance * DETOUR / WALK_MPS * 1000) + 1_500);
/** The time for the way home (sprinting, 5.6 m/s): the estimate and 1.5 s over, between the 5 s the camp always gave and 9 s. */
export const homeMsFor = (distance: number): number => Math.min(9_000, Math.max(5_000, Math.ceil(distance * DETOUR / 5.6 * 1000) + 1_500));

/** The item entities, and those not in `baseline` within `radius` of `near` (huntBarter's, kept here so that the floor's reflexes do not pull in the walk's go). */
const itemIds = (bot: any): Set<number> => new Set(((Object.values(bot.entities ?? {}) as any[]).filter(entity => entity?.name === 'item' || entity?.displayName === 'Item')).map(entity => entity.id));
const itemsSince = (bot: any, baseline: ReadonlySet<number>, near: Vec3, radius: number): any[] => (Object.values(bot.entities ?? {}) as any[])
  .filter(entity => (entity?.name === 'item' || entity?.displayName === 'Item') && entity.position && !baseline.has(entity.id) && entity.position.distanceTo(near) <= radius)
  .sort((a, b) => a.position.distanceTo(near) - b.position.distanceTo(near));

export const isPearlEntity = (entity: any): boolean => { try { return entity?.getDroppedItem?.()?.name === 'ender_pearl'; } catch { return false; } };

export interface RememberedDrop {
  id: number;
  /** The cell the pearl lay in when it was seen. */
  at: Cell;
  /** The roof the hunt came from (to walk back under), or null when no roof is known (a pearl a reflex's kill dropped). */
  roof: Cell | null;
  until: number;
  /** Walks that did not arrive: a second one forgets the pearl. */
  tries: number;
}
const epochOf = (bot: any): string => `${lifeOf(nativeActionHost(bot))?.number ?? 0}|${String(bot?.game?.dimension ?? '')}`;
const MAX_REMEMBERED = 12;
const memory = new BodyMap<{ epoch: string; drops: RememberedDrop[] }>();

/** The pearls kept, the nearest to `from` first when it is given; the old, the other life's and the other dimension's are dropped on the way. */
export function rememberedPearls(bot: any, now = Date.now(), from?: { x: number; y: number; z: number }): RememberedDrop[] {
  const held = memory.get(bot);
  if (!held) return [];
  if (held.epoch !== epochOf(bot)) { memory.delete(bot); return []; }
  held.drops = held.drops.filter(drop => now <= drop.until);
  const list = [...held.drops];
  if (from) list.sort((a, b) => Math.hypot(a.at.x + 0.5 - from.x, a.at.y - from.y, a.at.z + 0.5 - from.z) - Math.hypot(b.at.x + 0.5 - from.x, b.at.y - from.y, b.at.z + 0.5 - from.z));
  return list;
}
/** A pearl to walk to later. The same pearl (its id) is kept once, with the place it was last seen at. */
export function rememberPearl(bot: any, drop: { id: number; at: Cell; roof?: Cell | null; tries?: number }, now = Date.now()): void {
  let held = memory.get(bot);
  if (!held || held.epoch !== epochOf(bot)) { held = { epoch: epochOf(bot), drops: [] }; memory.set(bot, held); }
  const entry: RememberedDrop = { id: drop.id, at: { x: drop.at.x, y: drop.at.y, z: drop.at.z }, roof: drop.roof ? { ...drop.roof } : null, until: now + DROP_LIFE_MS, tries: drop.tries ?? 0 };
  const index = held.drops.findIndex(other => other.id === drop.id);
  if (index >= 0) { const old = held.drops[index]; held.drops[index] = { ...entry, until: old.until, roof: entry.roof ?? old.roof, tries: Math.max(old.tries, entry.tries) }; }
  else held.drops.push(entry);
  while (held.drops.length > MAX_REMEMBERED) held.drops.shift();
}
export function forgetPearl(bot: any, id: number): void {
  const held = memory.get(bot);
  if (held) held.drops = held.drops.filter(drop => drop.id !== id);
}
export function clearRememberedPearls(bot: any): void { memory.delete(bot); }

/**
 * B3: an enderman the body struck (a reflex's blow, or another hand's: both go through `strikeReady`) and that died: the new pearls round its place of death are remembered, to be walked to at the hunt's
 * next quiet moment (`pickUpRemembered`; the reflex itself never walks to them). An enderman nobody of the body struck (another player's kill, a fall) is not remembered. The item list as it was at the first blow
 * is the baseline: what lies there afterwards and was not there is the kill's. The scan waits ITEM_WAIT_MS for the death's item packets.
 */
const STRUCK_KEEP_MS = 20_000, ITEM_WAIT_MS = 700;
const struckAt = new BodyMap<Map<number, { at: number; baseline: Set<number> }>>();
const listening = new BodySet();
export function noteBodyStruck(bot: any, target: { id?: number; name?: string | null } | null | undefined, now = Date.now()): void {
  try {
    if (!target || typeof target.id !== 'number' || String(target.name ?? '').toLowerCase() !== 'enderman') return;
    const host = nativeActionHost(bot);
    let seen = struckAt.get(host);
    if (!seen) { seen = new Map(); struckAt.set(host, seen); }
    for (const [id, entry] of seen) if (now - entry.at > STRUCK_KEEP_MS) seen.delete(id);
    const old = seen.get(target.id);
    seen.set(target.id, { at: now, baseline: old?.baseline ?? itemIds(host) });
    if (!listening.has(host) && typeof host.on === 'function') {
      listening.add(host);
      host.on('entityDead', (entity: any) => onDead(host, entity));
    }
  } catch { /* a report must not change what the blow did */ }
}
function onDead(host: any, entity: any): void {
  try {
    const entry = typeof entity?.id === 'number' ? struckAt.get(host)?.get(entity.id) : undefined;
    if (!entry || Date.now() - entry.at > STRUCK_KEEP_MS || !entity.position) return;
    const diedAt = new Vec3(entity.position.x, entity.position.y, entity.position.z);
    struckAt.get(host)?.delete(entity.id);
    setTimeout(() => {
      try {
        const me = host.entity?.position;
        const pearls = itemsSince(host, entry.baseline, diedAt, DEATH_SEARCH_M).filter(isPearlEntity)
          .concat(me ? itemsSince(host, entry.baseline, me, PEARL_SEARCH_M).filter(isPearlEntity) : []);
        for (const pearl of pearls) rememberPearl(host, { id: pearl.id, at: { x: Math.floor(pearl.position.x), y: Math.floor(pearl.position.y + 1e-3), z: Math.floor(pearl.position.z) }, roof: null });
      } catch { /* nothing remembered */ }
    }, ITEM_WAIT_MS);
  } catch { /* nothing remembered */ }
}
