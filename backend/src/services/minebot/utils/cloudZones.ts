import { bodyReader } from './localMap.js';
import { BREATH_RADIUS_MIN, type P3 } from './dragonParts.js';
import { breathCloudsOf, fireballPath, fireballsOf, isEnd } from './dragonSight.js';
import { BodyMap } from '../execution/motorHosts.js';

/**
 * The dragon's breath as a route search (the walk's rule) reads it: the clouds that lie, the ones a fireball is about to lay, and the test of a cell against them. Kept apart from dragonDanger,
 * which pulls in the dragon's whole state (and through it the walking stack): `walkMovements` reads this and must not.
 */

/** A fireball's line is read this many ticks ahead. */
export const FIREBALL_TICKS = 40;

/** A fireball gone from sight has laid, or is laying, its cloud at its landing: the cloud comes into the client's entities a few ticks later (lab: 0.2 s). */
export const LANDING_HOLD_MS = 1500;

/** The cloud is a slab half a block high on the ground; the body is clear of it when its feet are over it or its head under it, with a margin. */
const CLOUD_SLAB = 0.5;
const SLAB_MARGIN = 0.3;

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Whether a cloud of radius `r` at `c` reaches a body at `feet` (the slab and the disc), with `clearance` more round it. */
export function cloudReaches(c: P3, r: number, feet: P3, clearance = 0): boolean {
  if (!(feet.y < c.y + CLOUD_SLAB + SLAB_MARGIN && feet.y + 1.8 > c.y - SLAB_MARGIN)) return false;
  return Math.hypot(feet.x - c.x, feet.z - c.z) <= Math.max(r, BREATH_RADIUS_MIN) + clearance;
}

/** (Keyed by the native body: the floor reflex writes them through the body, a walk reads them through its motor port.) Where each fireball in sight was going to land, as of the last look, and the landings of those that have gone from sight since (kept for LANDING_HOLD_MS). */
export const flights = new BodyMap<Map<number, { impact: P3 | null; at: number }>>();
export const landings = new BodyMap<Array<{ impact: P3; at: number }>>();

/**
 * The dragon's breath lying in the world as a route search wants it (the End only): where each cloud is and how far it reaches (7 at least: it grows from 3, and the
 * client's number is a tick old). A `go` that is drawn again after the floor reflex has lifted the body over a cloud must not walk it back down into the cloud (lab 2026-11-02, w10:
 * the second `go` stepped into the cloud, was cut by the reflex a second time, and the body lost 6).
 */
export function lyingCloudZones(bot: any): Array<{ centre: P3; radius: number }> {
  if (!isEnd(bot)) return [];
  try {
    return breathCloudsOf(bot).map(cloud => ({ centre: { x: cloud.position.x, y: cloud.position.y, z: cloud.position.z }, radius: Math.max(cloud.radius ?? 0, BREATH_RADIUS_MIN) }));
  } catch { return []; }
}

/** Whether a body with its feet in the cell (x, y, z) would stand in one of these clouds (the slab and the disc, a half block more round it): the cloud in words, or null. */
export function cloudZoneAtCell(zones: ReadonlyArray<{ centre: P3; radius: number }>, x: number, y: number, z: number, clearance = 0.5): string | null {
  const feet = { x: x + 0.5, y, z: z + 0.5 };
  for (const zone of zones) {
    if (cloudReaches(zone.centre, zone.radius, feet, clearance)) return `竜の息の雲 (${zone.centre.x.toFixed(0)},${zone.centre.y.toFixed(0)},${zone.centre.z.toFixed(0)}) 半径${round1(zone.radius)}`;
  }
  return null;
}

/** A round cloud as a route search wants it: where it is and how far it reaches. */
export interface CloudZone { centre: P3; radius: number }

/**
 * The breath that is about to lie in the world, for a route search (the End only): where each fireball in sight is going to land, where one that has just gone from sight came down
 * (its cloud is not among the client's entities for a few ticks), each as a cloud of the smallest size. It only reads: `landedFireballs` writes down what it has seen for the floor
 * reflex's own look, and a route search that called it would take the landings away from the reflex. Where the real cloud already lies at a landing, the real one is the zone.
 */
export function pendingCloudZones(bot: any, now = Date.now()): CloudZone[] {
  if (!isEnd(bot)) return [];
  try {
    const read = bodyReader(bot);
    const clouds = breathCloudsOf(bot);
    const impacts: P3[] = [];
    const present = new Set<number>();
    for (const ball of fireballsOf(bot)) {
      present.add(ball.id);
      const path = fireballPath(read, ball, FIREBALL_TICKS);
      if (path.impact) impacts.push(path.impact);
    }
    // A ball the reflex last saw and that is gone now, before the reflex has written the landing down.
    for (const [id, was] of flights.get(bot) ?? []) if (!present.has(id) && was.impact && now - was.at <= 1000) impacts.push(was.impact);
    for (const entry of landings.get(bot) ?? []) if (now - entry.at <= LANDING_HOLD_MS) impacts.push(entry.impact);
    const zones: CloudZone[] = [];
    for (const impact of impacts) {
      if (clouds.some(cloud => Math.hypot(cloud.position.x - impact.x, cloud.position.z - impact.z) <= 4)) continue;
      if (zones.some(zone => Math.hypot(zone.centre.x - impact.x, zone.centre.z - impact.z) <= 1)) continue;
      zones.push({ centre: { x: impact.x, y: impact.y, z: impact.z }, radius: BREATH_RADIUS_MIN });
    }
    return zones;
  } catch { return []; }
}

/**
 * Every cloud a walk keeps out of: the breath that lies and the breath that is about to (a fireball's landing). A cloud that already reaches the body is left out: the way out
 * of it is the first thing to find, and the other clouds, the perch and the landing stay shut (the 24th run's finding: a body in one cloud had every other cloud dropped).
 */
export function cloudsToAvoid(bot: any, now = Date.now()): CloudZone[] {
  const zones = [...lyingCloudZones(bot), ...pendingCloudZones(bot, now)];
  const feet = bot.entity?.position as P3 | undefined;
  return feet ? zones.filter(zone => !cloudReaches(zone.centre, zone.radius, feet, 0)) : zones;
}
