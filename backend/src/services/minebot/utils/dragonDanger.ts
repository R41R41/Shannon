import { Vec3 } from 'vec3';
import { bodyReader } from './localMap.js';
import { BREATH_RADIUS_MIN, boxCentre, boxesOverlap, bodyBoxAt, flameCloudCentre, inflate, isPerched, partBox, shift, type Box, type P3 } from './dragonParts.js';
import { breathCloudsOf, dragonPhaseOf, endDragonOf, fireballPath, fireballsOf, fountainOf, isEnd, phaseSeconds } from './dragonState.js';
import { landingEtaSeconds, landingZone, landingZoneHit } from './dragonLandingZone.js';
import { atPerch, flightYawDeg, LANDING_EXIT_MARGIN_S, readCharge, zoneExitDistance, zoneExitSeconds, type ChargeFlight } from './dragonStandoff.js';

/**
 * What in the End can hurt the body where it stands, and the zones it has: the dragon's breath lying about (an area effect cloud, treated as
 * at least 7 blocks wide in radius: it grows from 3 to 7 and the client's number is a tick old), the flame it is about to breathe on the perch
 * (phase 5 at once, phase 7 a second and a quarter in: the cloud comes 2.5 blocks past the head ten ticks into phase 5), a fireball's line
 * for the next 40 ticks (within 7 blocks of it), and the perched dragon's own reach: the head and the neck hurt what is within a block of them,
 * the wings knock back and hurt what is within four blocks (and two up and down). The floor reflex (floorReflexes `dragonTick`) steps out of
 * these; the planner is told the same zones in the observation. The zones are the dragon's server rules, read from what the client sees; the
 * parts of a dragon in flight are not aimed at, so the boxes are only drawn for the perched one.
 */
export type HazardKind = 'breath' | 'flame' | 'fireball' | 'head' | 'neck' | 'wing' | 'charge' | 'landing';
export interface Hazard { kind: HazardKind; centre: P3; /** The radius of a round zone (0 for a box). */ radius: number; box?: Box; /** The actual fireball polyline, distinct from its repulsion centre. */ line?: readonly P3[]; why: string; /** A cloud a fireball gone from sight has just laid, not yet among the client's entities (it is laid in the tick the ball goes, its harm comes 20 ticks after): a rise now clears it, a rise before the ball came does not. */ pending?: true }

export { BREATH_RADIUS_MIN };
/** A fireball's line is dangerous within this far (the cloud it lays and the blast round it). */
export const FIREBALL_REACH = 7;
const FIREBALL_TICKS = 40;
/**
 * The cloud a fireball lays is put on the first living thing within 4 blocks of where it lands (DragonFireball.onHit): a body this near the landing is the one it
 * falls on, and it has to step across the line; one farther off runs from where it lands.
 */
const FIREBALL_CAPTURE = 5;
/** A fireball gone from sight has laid, or is laying, its cloud at its landing: the cloud comes into the client's entities a few ticks later (lab: 0.2 s). */
const LANDING_HOLD_MS = 1500;
/** The cloud is a slab half a block high on the ground; the body is clear of it when its feet are over it or its head under it, with a margin. */
const CLOUD_SLAB = 0.5;
const SLAB_MARGIN = 0.3;
/** The head and the neck hurt what is within a block of their box (the dragon hurts what touches the box grown by one); the wings knock back within (4, 2, 4) moved two down. */
const CONTACT = 1.0;
const BOX_MARGIN = 0.1;
/** Phase 7 (roaring) breathes after 2.5 s (40 ticks, and ten into phase 5): the flame is expected from this far into it. */
const ROAR_LEAD_S = 1.25;

const round1 = (value: number) => Math.round(value * 10) / 10;

/** The first solid top below `from` (the cloud lies on the ground there), or `from` itself when nothing is loaded. */
function groundBelow(bot: any, from: P3): number {
  const read = bodyReader(bot);
  for (let y = Math.floor(from.y); y >= from.y - 40; y--) if (read(Math.floor(from.x), y, Math.floor(from.z))?.solid) return y + 1;
  return from.y;
}

/** Whether a cloud of radius `r` at `c` reaches a body at `feet` (the slab and the disc), with `clearance` more round it. */
export function cloudReaches(c: P3, r: number, feet: P3, clearance = 0): boolean {
  if (!(feet.y < c.y + CLOUD_SLAB + SLAB_MARGIN && feet.y + 1.8 > c.y - SLAB_MARGIN)) return false;
  return Math.hypot(feet.x - c.x, feet.z - c.z) <= Math.max(r, BREATH_RADIUS_MIN) + clearance;
}

/** The distance from a point to a polyline (the nearest point on it too). */
function nearestOnPath(points: readonly P3[], p: P3): { distance: number; at: P3 } | null {
  let best: { distance: number; at: P3 } | null = null;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z, len2 = abx * abx + aby * aby + abz * abz;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / len2)) : 0;
    const at = { x: a.x + abx * t, y: a.y + aby * t, z: a.z + abz * t };
    const distance = Math.hypot(p.x - at.x, p.y - at.y, p.z - at.z);
    if (!best || distance < best.distance) best = { distance, at };
  }
  return best;
}

/** A body already inside a fireball's line may walk straight out, never nearer the line or back into it. No entry from outside. */
export function exitsFireballLine(hazard: Hazard, path: readonly P3[]): boolean {
  if (hazard.kind !== 'fireball' || !hazard.line || path.length < 2) return false;
  const distances = path.map(at => nearestOnPath(hazard.line!, { x: at.x, y: at.y + 0.9, z: at.z })?.distance ?? Infinity);
  if (distances[0] > FIREBALL_REACH || distances[distances.length - 1] <= FIREBALL_REACH) return false;
  return distances.every((distance, i) => i === 0 || (distances[i - 1] > FIREBALL_REACH ? distance > FIREBALL_REACH : distance >= distances[i - 1] - 1e-6));
}

/**
 * The point a flee is pushed from for a fireball. Where the ball lands well off the body, that is the landing (lab 2026-11-02: a body that ran from "the nearest point
 * of the line", which lay over it, went toward the landing and had the cloud put on it). Where it lands on the body, a place across the line, 7 blocks off on the other
 * side, so that the push is a sidestep and not a run along the line toward the ball. A ball that lands nowhere in the 40 ticks is run from at its nearest point.
 */
function fireballPush(line: P3[], impact: P3 | null, nearest: P3, feet: P3): P3 {
  if (!impact) return nearest;
  if (Math.hypot(impact.x - feet.x, impact.z - feet.z) > FIREBALL_CAPTURE) return impact;
  const first = line[0], last = line[line.length - 1];
  const dx = last.x - first.x, dz = last.z - first.z, length = Math.hypot(dx, dz);
  if (length < 0.5) return impact; // falling straight down: from where it lands
  const nx = -dz / length, nz = dx / length;
  const side = (feet.x - nearest.x) * nx + (feet.z - nearest.z) * nz >= 0 ? 1 : -1;
  return { x: feet.x - side * nx * FIREBALL_REACH, y: feet.y, z: feet.z - side * nz * FIREBALL_REACH };
}

/** Where each fireball in sight was going to land, as of the last look, and the landings of those that have gone from sight since (kept for LANDING_HOLD_MS). */
const flights = new WeakMap<object, Map<number, { impact: P3 | null; at: number }>>();
const landings = new WeakMap<object, Array<{ impact: P3; at: number }>>();
function landedFireballs(bot: object, flying: Array<{ id: number; impact: P3 | null }>, now: number): Array<{ impact: P3; at: number }> {
  const before = flights.get(bot) ?? new Map<number, { impact: P3 | null; at: number }>();
  const down = (landings.get(bot) ?? []).filter(entry => now - entry.at <= LANDING_HOLD_MS);
  const present = new Set(flying.map(ball => ball.id));
  for (const [id, was] of before) if (!present.has(id) && was.impact && now - was.at <= 1000) down.push({ impact: was.impact, at: now });
  flights.set(bot, new Map(flying.map(ball => [ball.id, { impact: ball.impact, at: now }])));
  landings.set(bot, down);
  return down;
}

/**
 * The dragon in flight, as a line and a width (the 19th and 20th runs, 11/28: a dragon that flies at the body in phase 8 knocked it 14 to 38 blocks up, and nothing here saw it coming).
 * Read from the vanilla 1.21.11 source (decompiled EnderDragon): while the dragon is not sitting or hovering, its head and neck hurt what is within a block of their boxes, and its wings push
 * what is in a box (x and z within 6 of the wing's centre, 4.5 out to each side; from 2 under the dragon's feet to 4 over them). The dragon flies along the line it is going, so the boxes are
 * moved along the line the client has watched it take (its position a moment ago and now), for CHARGE_LOOKAHEAD_S, and the body is a hazard when they would meet it. Only in the phases that
 * were seen to hit the body (0 circling, 1 strafing, 8 charging, and 2 and 3 landing, stopped at the perch): take-off and the sit are the perch's own rules above. Asked for by the floor reflex only (`flight`), not by the
 * routes that test where to stand.
 */
const CHARGE_LOOKAHEAD_S = 2;
const CHARGE_STEP_S = 0.05;
/** Samples older than this tell nothing of where the dragon goes now; a sample younger than CHARGE_MIN_SPAN_S is too close to the position to give a speed. */
const CHARGE_MAX_SPAN_S = 0.8;
const CHARGE_MIN_SPAN_S = 0.12;
const CHARGE_PHASES: ReadonlySet<number> = new Set([0, 1, 8]);
/** The charge (8) is read by simulating the dragon's flight at a target fixed when it began (dragonStandoff), not by a straight line. */
const CHARGING_PHASE = 8;
/**
 * The landing (2 approach, 3 landing) is read the same way (the 21st run, 11/28: the dragon came down on the perch and the body, on the rim at feet 66, took a wing's blow of 5 raw damage
 * at 18:08:44.13 and 44.23 with no zone drawn: the perch block above is only phases 5 to 7). It stops at the perch: its feet came to rest at y 69.78 over (0.87, 0.94), the perch top (69) and
 * 0.78. A projection past that point would draw boxes where the dragon never goes, so the line ends there; without a perch in sight it is the plain line.
 */
const LANDING_PHASES: ReadonlySet<number> = new Set([2, 3]);
const LANDING_REST_Y = 0.78;
const trails = new WeakMap<object, { id: number; samples: Array<{ at: number; p: P3 }> }>();

/** Where the dragon was a moment ago, noted at each look, and the speed it gives in blocks a second (null at the first looks). */
function dragonVelocity(bot: object, dragon: { id: number; position: P3 }, now: number): P3 | null {
  let trail = trails.get(bot);
  if (!trail || trail.id !== dragon.id) { trail = { id: dragon.id, samples: [] }; trails.set(bot, trail); }
  const last = trail.samples[trail.samples.length - 1];
  const here = { x: dragon.position.x, y: dragon.position.y, z: dragon.position.z };
  if (last && now < last.at) trail.samples.length = 0; // a clock that went back
  if (!last || now - last.at >= 40) trail.samples.push({ at: now, p: here });
  else last.p = here;
  trail.samples = trail.samples.filter(sample => now - sample.at <= CHARGE_MAX_SPAN_S * 1000);
  const from = trail.samples.find(sample => (now - sample.at) / 1000 >= CHARGE_MIN_SPAN_S);
  if (!from) return null;
  const span = (now - from.at) / 1000;
  return { x: (here.x - from.p.x) / span, y: (here.y - from.p.y) / span, z: (here.z - from.p.z) / span };
}

/**
 * What the client has watched of the dragon, noted at each look (the floor reflex looks every tick, and each hazard check notes it again; a second note in the same tick only replaces the first):
 * the charge it is making (the target is the body's place when the charge began, as in the game: it does not follow the body), and the positions of the landing approach for its soonest time.
 */
const charges = new WeakMap<object, { id: number; target: P3; lastSeen: number }>();
const approaches = new WeakMap<object, { id: number; samples: Array<{ tick: number; position: P3 }> }>();
const exits = new WeakMap<object, { id: number }>();
/** A charge not looked at for this long is a new one (the phase left and came back). */
const CHARGE_EPISODE_GAP_MS = 1500;
const MS_PER_TICK = 50;

/** Notes the dragon at this look: its flight (velocity), the charge's fixed target, the landing approach. Called by the floor reflex at the start of each tick, and by every hazard check. */
export function noteDragon(bot: any, now: number = Date.now()): void {
  if (!isEnd(bot) || !bot.entity?.position) return;
  const dragon = endDragonOf(bot);
  if (!dragon) return;
  const phase = dragonPhaseOf(bot, dragon), feet = bot.entity.position as P3;
  if (phase !== null && !isPerched(phase)) dragonVelocity(bot, dragon, now);
  const held = charges.get(bot);
  if (phase === CHARGING_PHASE) {
    if (!held || held.id !== dragon.id || now < held.lastSeen || now - held.lastSeen > CHARGE_EPISODE_GAP_MS) charges.set(bot, { id: dragon.id, target: { x: feet.x, y: feet.y, z: feet.z }, lastSeen: now });
    else held.lastSeen = now;
  } else if (held) charges.delete(bot);
  if (phase === 2 || phase === 3) {
    let trail = approaches.get(bot);
    if (!trail || trail.id !== dragon.id) { trail = { id: dragon.id, samples: [] }; approaches.set(bot, trail); }
    const tick = Math.round(now / MS_PER_TICK), last = trail.samples[trail.samples.length - 1];
    if (last && tick < last.tick) trail.samples.length = 0; // a clock that went back
    const here = { x: dragon.position.x, y: dragon.position.y, z: dragon.position.z };
    const again = trail.samples[trail.samples.length - 1];
    if (again && tick === again.tick) again.position = here; else trail.samples.push({ tick, position: here });
    if (trail.samples.length > 40) trail.samples.shift();
  } else approaches.delete(bot);
  if (phase !== 2) exits.delete(bot);
}

/** Where the charge in progress is going: the place the body stood in when the charge began (null when none is being noted). */
export const chargeTargetOf = (bot: object): P3 | null => charges.get(bot)?.target ?? null;

/**
 * The dragon's landing as a time (phase 2), not a line: the body is inside the box the landed dragon would hurt it in (`landingZone`), and the soonest the dragon can be down (landingEtaSeconds) is no more than the
 * walk out of the box plus a second away. Told from the first moment that holds until the body is out (the walk out gets shorter faster than the dragon's soonest time does, so without the hold it would stop in the box).
 * A hazard of its own kind ('landing'): the flee leaves the perch's middle.
 */
function landingExitHazard(bot: any, dragon: any, feet: P3, clearance: number): Hazard | null {
  if (dragonPhaseOf(bot, dragon) !== 2) return null;
  const perch = fountainOf(bot);
  if (!perch) return null;
  const zone = landingZone(perch, Math.max(0.2, clearance));
  const inside = landingZoneHit(zone, feet);
  if (!inside) return null;
  const held = exits.get(bot);
  let eta: { seconds: number; above: number; away: number } | null = null;
  const trail = approaches.get(bot);
  if (trail && trail.id === dragon.id) eta = landingEtaSeconds(trail.samples, perch);
  const exit = zoneExitDistance(zone, feet);
  const walk = zoneExitSeconds(exit ?? 8);
  const due = eta !== null && eta.seconds <= walk + LANDING_EXIT_MARGIN_S;
  const holding = !!held && held.id === dragon.id;
  if (!due && !holding) return null;
  if (!holding) exits.set(bot, { id: dragon.id });
  const centre = { x: perch.x, y: feet.y, z: perch.z };
  const part = inside === 'wing' ? '翼' : inside === 'head' ? '頭' : '首';
  return { kind: 'landing', centre, radius: 0, why: `竜が止まり木へ降りてくる（早ければ約${eta ? round1(eta.seconds) : '?'}秒後）ので、着地した竜の${part}が届く箱の中から出る（出るのに約${round1(walk)}秒）` };
}

function flightHazard(bot: any, dragon: any, positions: readonly P3[], clearance: number, now: number): Hazard | null {
  const phase = dragonPhaseOf(bot, dragon);
  const v = dragonVelocity(bot, dragon, now);
  const landing = phase !== null && LANDING_PHASES.has(phase);
  if (phase === null || !(CHARGE_PHASES.has(phase) || landing)) return null;
  const start = dragon.position as P3, feet = positions[0], bodies = positions.map(bodyBoxAt), grow = BOX_MARGIN + clearance;
  const path: P3[] = [];
  let eta: number | null = null, by: 'wing' | 'head' | 'neck' = 'wing', hx = 0, hz = 0, speed = 0;
  if (phase === CHARGING_PHASE) {
    // The charge is flown at the place the body stood when it began. A dragon seen only at the perch is at rest there; one seen elsewhere with no speed read yet cannot be told from a dragon on any other course.
    const target = charges.get(bot)?.target ?? { x: feet.x, y: feet.y, z: feet.z };
    const moving = !!v && Math.hypot(v.x, v.z) >= 0.4;
    if (!v && !atPerch(bot, start)) return null;
    const flight: ChargeFlight = {
      position: { x: start.x, y: start.y, z: start.z },
      velocity: v ? { x: v.x / 20, y: v.y / 20, z: v.z / 20 } : { x: 0, y: 0, z: 0 },
      yawDeg: flightYawDeg(moving ? Math.atan2(v!.x, v!.z) : Number(dragon.yaw ?? 0)),
    };
    const read = readCharge(flight, target, bodies, grow);
    path.push(...read.path); eta = read.eta; by = read.by; hx = read.heading.x; hz = read.heading.z;
    speed = v ? Math.hypot(v.x, v.y, v.z) : 0;
  } else {
    if (!v) return null;
    const run = Math.hypot(v.x, v.z);
    if (run < 0.4) return null; // hovering about: no line to move the boxes along
    const yaw = Math.atan2(v.x, v.z);
    hx = v.x / run; hz = v.z / run; speed = Math.hypot(v.x, v.y, v.z);
    // The moment the line reaches the perch's point or its resting height (whichever is first), where a landing dragon stops.
    let stopAt = Infinity, restY = -Infinity;
    const perch = landing ? fountainOf(bot) : null;
    if (perch) {
      restY = perch.y + LANDING_REST_Y;
      const ahead = (perch.x - start.x) * hx + (perch.z - start.z) * hz;
      if (ahead > 0) stopAt = ahead / run;
      if (v.y < 0) stopAt = Math.min(stopAt, Math.max(0, (restY - start.y) / v.y));
    }
    for (let t = 0; t <= CHARGE_LOOKAHEAD_S + 1e-9; t += CHARGE_STEP_S) {
      const along = Math.min(t, stopAt);
      const placed = { position: { x: start.x + v.x * along, y: Math.max(restY, start.y + v.y * along), z: start.z + v.z * along }, yaw };
      path.push(placed.position);
      if (eta !== null) continue;
      const zones: Array<['wing' | 'head' | 'neck', Box]> = [
        ['head', inflate(partBox(placed, 'head'), CONTACT + grow)], ['neck', inflate(partBox(placed, 'neck'), CONTACT + grow)],
        ...(['wing1', 'wing2'] as const).map(part => ['wing', shift(inflate(partBox(placed, part), 4 + grow, 2 + grow, 4 + grow), 0, -2, 0)] as ['wing', Box]),
      ];
      const hit = zones.find(([, zone]) => bodies.some(me => boxesOverlap(zone, me)));
      if (hit) { eta = t; by = hit[0]; }
    }
  }
  if (eta === null) return null;
  const near = nearestOnPath(path, { x: feet.x, y: feet.y + 0.9, z: feet.z });
  // The push is from the other side of the line: a sidestep across the dragon's way (the way along it is the way it comes).
  const nx = -hz, nz = hx;
  const side = near && ((feet.x - near.at.x) * nx + (feet.z - near.at.z) * nz) < 0 ? -1 : 1;
  const centre = { x: feet.x - side * nx * FIREBALL_REACH, y: feet.y, z: feet.z - side * nz * FIREBALL_REACH };
  const what = by === 'wing' ? '翼' : by === 'head' ? '頭' : '首';
  return { kind: 'charge', centre, radius: FIREBALL_REACH, line: path, why: `${landing ? '着地する竜' : '飛んでくる竜'}（phase ${phase}、秒速${round1(speed)}m、自分から${round1(Math.hypot(start.x - feet.x, start.z - feet.z))}m）の${what}の箱が約${round1(eta)}秒後に体へ届く（竜の足元は体より${round1(start.y - feet.y)}m上）` };
}

/**
 * The hazards that reach the body now. `clearance` widens every zone (the reflex starts at 0 and runs on until the body is `clearance` clear of
 * them, so that it does not stop on the edge and start again at the next tick).
 */
export function dragonHazards(bot: any, options: { clearance?: number; now?: number; /** Also test a walking route, including zones that do not reach the body yet. */ along?: readonly P3[]; /** Also the dragon in flight (circling, strafing, charging): the floor reflex asks, the routes that choose where to stand do not. */ flight?: boolean } = {}): Hazard[] {
  if (!isEnd(bot) || !bot.entity?.position) return [];
  const clearance = options.clearance ?? 0, now = options.now ?? Date.now();
  const feet = bot.entity.position as P3;
  const positions = options.along ?? [feet];
  const out: Hazard[] = [];
  // 1. the breath lying about
  const clouds = breathCloudsOf(bot);
  for (const cloud of clouds) {
    if (positions.some(at => cloudReaches(cloud.position, cloud.radius ?? 0, at, clearance))) {
      out.push({ kind: 'breath', centre: cloud.position, radius: Math.max(cloud.radius ?? 0, BREATH_RADIUS_MIN), why: `竜の息の雲 (${cloud.position.x.toFixed(0)},${cloud.position.y.toFixed(0)},${cloud.position.z.toFixed(0)}) 半径${round1(Math.max(cloud.radius ?? 0, BREATH_RADIUS_MIN))}` });
    }
  }
  // 2. the dragon on its perch: the flame to come, and its own reach
  const dragon = endDragonOf(bot);
  if (dragon) {
    noteDragon(bot, now);
    const phase = dragonPhaseOf(bot, dragon);
    if (isPerched(phase)) {
      const placed = { position: dragon.position as P3, yaw: Number(dragon.yaw ?? 0) };
      const seconds = phaseSeconds(bot, dragon, phase, now);
      if (phase === 5 || (phase === 7 && seconds >= ROAR_LEAD_S)) {
        const spot = flameCloudCentre(placed);
        const centre = { x: spot.x, y: groundBelow(bot, spot), z: spot.z };
        // Where the real cloud already lies, it is the cloud above that counts.
        const lying = clouds.some(cloud => Math.hypot(cloud.position.x - centre.x, cloud.position.z - centre.z) <= 3);
        if (!lying && positions.some(at => cloudReaches(centre, BREATH_RADIUS_MIN, at, clearance))) {
          out.push({ kind: 'flame', centre, radius: BREATH_RADIUS_MIN, why: `竜が息を吐く（phase ${phase}）頭の2.5先 (${centre.x.toFixed(0)},${centre.y.toFixed(0)},${centre.z.toFixed(0)}) 半径${BREATH_RADIUS_MIN}` });
        }
      }
      const bodies = positions.map(bodyBoxAt);
      const grown = CONTACT + BOX_MARGIN + clearance;
      for (const part of ['head', 'neck'] as const) {
        const zone = inflate(partBox(placed, part), grown);
        if (bodies.some(me => boxesOverlap(zone, me))) out.push({ kind: part, centre: boxCentre(partBox(placed, part)), radius: 0, box: zone, why: `竜の${part === 'head' ? '頭' : '首'}の1マス内` });
      }
      // The wings (a push within (4, 2, 4)) are not a danger while the dragon sits: lab r105, r108, r109 and the basin runs took the push 20+ times at the perch with no damage, and the body stood in the zone
      // to strike (the sit is where the sword reaches). In flight, landing and take-off the wings are not looked at here either way (the perch block is only phases 5 to 7), so only the sitting case is changed.
    } else if (options.flight) {
      const coming = flightHazard(bot, dragon, positions, clearance, now);
      if (coming) out.push(coming);
      const leaving = landingExitHazard(bot, dragon, feet, clearance);
      if (leaving) out.push(leaving);
    }
  }
  // 3. a fireball's line, 40 ticks ahead; and the breath that a fireball gone from sight is laying where it came down
  const read = bodyReader(bot);
  const chest = { x: feet.x, y: feet.y + 0.9, z: feet.z };
  const flying: Array<{ id: number; impact: P3 | null }> = [];
  for (const ball of fireballsOf(bot)) {
    const path = fireballPath(read, ball, FIREBALL_TICKS);
    flying.push({ id: ball.id, impact: path.impact });
    const line = [{ x: ball.position.x, y: ball.position.y, z: ball.position.z }, ...path.points, ...(path.impact ? [path.impact] : [])];
    const near = nearestOnPath(line, chest);
    if (near && (options.along ? positions.some(at => (nearestOnPath(line, { x: at.x, y: at.y + 0.9, z: at.z })?.distance ?? Infinity) <= FIREBALL_REACH + clearance) : near.distance <= FIREBALL_REACH + clearance)) {
      out.push({ kind: 'fireball', centre: fireballPush(line, path.impact, near.at, feet), radius: FIREBALL_REACH, line, why: `竜の火の玉 #${ball.id} の線から${near.distance.toFixed(1)}m（${path.impact ? `着弾 (${path.impact.x.toFixed(0)},${path.impact.y.toFixed(0)},${path.impact.z.toFixed(0)})` : '40tick先まで当たらず'}）` });
    }
  }
  for (const landing of landedFireballs(bot, flying, now)) {
    // Once the cloud itself is in sight it is the cloud above that counts.
    const lying = clouds.some(cloud => Math.hypot(cloud.position.x - landing.impact.x, cloud.position.z - landing.impact.z) <= 4);
    if (!lying && positions.some(at => cloudReaches(landing.impact, BREATH_RADIUS_MIN, at, clearance))) {
      out.push({ kind: 'breath', centre: landing.impact, radius: BREATH_RADIUS_MIN, pending: true, why: `竜の火の玉が (${landing.impact.x.toFixed(0)},${landing.impact.y.toFixed(0)},${landing.impact.z.toFixed(0)}) に落ちた: 息の雲が出る` });
    }
  }
  return out;
}

/** The places the hazards push the body from, for the flee's heading. */
export const hazardCentres = (hazards: Hazard[]): Vec3[] => hazards.map(hazard => new Vec3(hazard.centre.x, hazard.centre.y, hazard.centre.z));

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
