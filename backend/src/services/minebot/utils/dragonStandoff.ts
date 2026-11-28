import { bodyBoxAt, boxesOverlap, inflate, partBox, shift, type Box, type P3 } from './dragonParts.js';
import { dragonPhaseOf, endDragonOf, fountainOf, isEnd, phaseSeconds } from './dragonState.js';
import { landingZoneHit, type LandingZone } from './dragonLandingZone.js';

/**
 * Three things the body does before the dragon gets to it (the 19th to 24th runs, 11/28 and 11/29): it does not let the dragon charge at all, it leaves the landing box before the dragon is down,
 * and it reads a charge by the way the dragon really flies (it speeds up and turns; a straight line drawn from its speed a moment ago was late by 0.5 to 0.8 s).
 *
 * 1. The perch scan. Vanilla (decompiled SittingScanningPhase, phase 6): every tick the dragon looks for the closest attackable player within 20 blocks (the distance is the 3D one, from the dragon)
 *    whose height is within 10 of the dragon's. From the 100th tick on with nobody there it looks for a player within 150 and, if there is one, charges at where that player stands. So a body that
 *    stays within 20 (and 10 up or down) of the dragon while it scans is never charged at; it is attacked from the perch instead.
 * 2. The landing box (dragonLandingZone): in phase 2 (17 to 21 s) a body inside it walks out in time, the time it takes plus a second before the soonest the dragon can be down.
 * 3. The charge (phase 8, ChargingPlayerPhase): the target is where the player stood when the charge began and does not follow. The dragon's flight (the same tick rule the 22nd run was replayed with)
 *    is simulated from where it is, how it moves and which way it faces, and the first moment a head, neck or wing box meets the body is the time told.
 */

// ===== 1. the perch scan =====

/** Vanilla's own limits: the player counts as near when within 20 (3D) of the dragon and no more than 10 above or below it. */
export const SCAN_NEAR_M = 20;
export const SCAN_NEAR_DY = 10;
/** The body starts back when it is farther than this from the dragon (3D) or higher or lower than SCAN_START_DY: 3 blocks inside vanilla's limit, for the walk back and a tick's delay. */
export const SCAN_START_M = 17;
export const SCAN_START_DY = 9;
/** It is back when it is within this, and the run goes toward a point this far from the dragon (the horizontal part of it, at the body's own height). */
export const SCAN_ARRIVE_M = 15.5;
export const SCAN_GOAL_M = 14.5;
/** A sprint covers 5.6 blocks a second, a walk 4.3: the seconds a walk back takes are told from the sprint (the body sprints back). */
export const SPRINT_MPS = 5.6;
export const WALK_MPS = 4.3;
/** The scan without a player near lasts 100 ticks; a body may be a little late (the dragon's tick is read from the client's, and a sprint starts at once). */
export const SCAN_SECONDS = 5;
export const SCAN_ARRIVE_SLACK_S = 0.5;

export interface ScanNeed {
  /** The 3D distance to the dragon, and how far the dragon is above the body (negative when below it). */
  distance: number; dy: number;
  /** Where to go: a point on the way to the dragon at the body's height. */
  goal: P3;
  /** The dragon's own position (the scan's centre) and the horizontal distance to it. */
  centre: P3; horizontal: number;
  /** Seconds the walk back takes at a sprint, and the seconds of the scan that are over (phase 6 lasts 5 s with nobody near). */
  walkSeconds: number;
}

/** Whether `feet` is inside what the dragon's scan counts as near (the scan's own rule, no margin). */
export const scanSeesBody = (feet: P3, dragon: P3): boolean => Math.hypot(feet.x - dragon.x, feet.y - dragon.y, feet.z - dragon.z) <= SCAN_NEAR_M && Math.abs(feet.y - dragon.y) <= SCAN_NEAR_DY;

/** The part of the check that needs no bot: where the body stands against where the dragon sits. Null when the body is inside the margin (or no walk can help). */
export function scanNeedOf(feet: P3, dragon: P3, started = false): ScanNeed | null {
  const dx = dragon.x - feet.x, dz = dragon.z - feet.z, horizontal = Math.hypot(dx, dz), dy = dragon.y - feet.y;
  const distance = Math.hypot(horizontal, dy);
  // Already running: until it is within SCAN_ARRIVE_M (a little inside the line it started at, so that it does not stop on the edge and start again).
  const far = started ? distance > SCAN_ARRIVE_M : distance > SCAN_START_M;
  const high = Math.abs(dy) > SCAN_START_DY && horizontal > 3;
  if (!far && !high) return null;
  // A walk cannot change the height: with only the height wrong, the walk is to the dragon's foot.
  if (horizontal < 2) return null;
  const goalH = Math.sqrt(Math.max(0, SCAN_GOAL_M * SCAN_GOAL_M - dy * dy));
  const back = Math.max(0, horizontal - goalH);
  const k = horizontal > 0 ? back / horizontal : 0;
  return { distance, dy, horizontal, centre: { ...dragon }, goal: { x: feet.x + dx * k, y: feet.y, z: feet.z + dz * k }, walkSeconds: Math.round(back / SPRINT_MPS * 10) / 10 };
}

/** The scan check for a body in the End: the dragon is scanning on its perch (phase 6) and the body is farther than the margin from it. */
export function perchScanNeed(bot: any, started = false): ScanNeed | null {
  if (!isEnd(bot) || !bot.entity?.position) return null;
  const dragon = endDragonOf(bot);
  if (!dragon || dragonPhaseOf(bot, dragon) !== 6) return null;
  const need = scanNeedOf(bot.entity.position as P3, dragon.position as P3, started);
  if (!need || started) return need;
  // A walk that cannot come inside the 20 blocks before the 100th tick (5 s of the scan; the seconds already gone are as this body has watched them) only brings the body nearer to a charge
  // that is aimed at where it stands, with less time to see it coming (a far body may still step aside): it is not begun.
  const inside = Math.sqrt(Math.max(0, (SCAN_NEAR_M - 1) ** 2 - need.dy * need.dy));
  const seconds = Math.max(0, need.horizontal - inside) / SPRINT_MPS + LANDING_REACT_S;
  const left = SCAN_SECONDS - phaseSeconds(bot, dragon, 6);
  return seconds <= left + SCAN_ARRIVE_SLACK_S ? need : null;
}

// ===== 2. the landing box =====

/** Seconds a walk takes to be clear of the box once it starts (a tick of the reflex and the body's turn to the heading), and the room the plan keeps after it (the task's one second). */
export const LANDING_REACT_S = 0.3;
export const LANDING_EXIT_MARGIN_S = 1.0;

/**
 * The shortest straight walk out of the landing box from `feet`, in blocks (0 when outside it): the first distance along any of sixteen headings (a quarter block at a time) where the body is clear of every
 * box, and half a block more. Null when no heading leaves it within `reach` (the box is not that big, so null means the zone is not in the world the body knows).
 */
export function zoneExitDistance(zone: LandingZone, feet: P3, reach = 16): number | null {
  if (landingZoneHit(zone, feet) === null) return 0;
  let best: number | null = null;
  for (let k = 0; k < 16; k++) {
    const a = k * Math.PI / 8, hx = Math.sin(a), hz = Math.cos(a);
    for (let d = 0.25; d <= reach + 1e-9; d += 0.25) {
      if (landingZoneHit(zone, { x: feet.x + hx * d, y: feet.y, z: feet.z + hz * d }) === null) {
        if (best === null || d < best) best = d;
        break;
      }
    }
  }
  return best === null ? null : best + 0.5;
}

/** The seconds a body needs to walk out of the box: the distance at a walking pace, and the reaction. */
export const zoneExitSeconds = (distance: number): number => Math.round((distance / WALK_MPS + LANDING_REACT_S) * 10) / 10;

// ===== 3. the charge =====

/** A dragon's flight as the tick rule carries it: position, speed in blocks per tick and the way it faces (the game's yaw in degrees: it faces (sin yaw, -cos yaw)). */
export interface ChargeFlight { position: P3; velocity: P3; yawDeg: number }
export const CHARGE_SIM_HORIZON_S = 3;
const wrapDeg = (angle: number): number => { let a = ((angle % 360) + 360) % 360; if (a >= 180) a -= 360; return a; };
const rad = (deg: number): number => deg * Math.PI / 180;
/** The game's yaw (degrees) of a heading given as `atan2(x, z)`, the way the rest of this module reads a flight (the mineflayer yaw of a dragon flying that way is this heading too). */
export const flightYawDeg = (heading: number): number => 180 - heading * 180 / Math.PI;
/** The heading (`atan2(x, z)`, what the boxes are placed by) of a game yaw in degrees. */
export const headingOfYaw = (yawDeg: number): number => Math.atan2(Math.sin(rad(yawDeg)), -Math.cos(rad(yawDeg)));

/**
 * The dragon flying at a fixed target tick by tick (decompiled EnderDragonEntity.tickMovement with ChargingPlayerPhase: the height eases toward the target, the speed gains up to 0.06 a tick by how well
 * the dragon faces it, the turn is steered at the target, and what is left of the speed after the drag follows how well the flight lines up with the way it faces). The first element is the start;
 * each next one is one tick later; it stops where the charge ends (ten ticks after the dragon is within 10 blocks of the target). It reproduces the 22nd run's charge: about 24 blocks a second once it has run 20 ticks, from rest.
 */
export function simulateCharge(start: ChargeFlight, target: P3, ticks: number): ChargeFlight[] {
  let { x, y, z } = start.position, { x: vx, y: vy, z: vz } = start.velocity, yaw = start.yawDeg, yawAcc = 0, nearAt = -1;
  const out: ChargeFlight[] = [{ position: { x, y, z }, velocity: { x: vx, y: vy, z: vz }, yawDeg: yaw }];
  for (let tick = 1; tick <= ticks; tick++) {
    const d = target.x - x, e = target.y - y, i = target.z - z, j = d * d + e * e + i * i, l = Math.hypot(d, i);
    // The charge ends (ChargingPlayerPhase) ten ticks after the dragon is within 10 blocks of the target, or beyond 150: after that it flies the holding pattern, which is not simulated.
    if (nearAt < 0 && (j < 100 || j > 22500)) nearAt = tick;
    if (nearAt >= 0 && tick - nearAt >= 10) break;
    const climb = l > 0 ? Math.max(-3, Math.min(3, e / l)) : e;
    vy += climb * 0.01;
    const length = Math.sqrt(j) || 1;
    const toward = { x: d / length, y: (target.y - y) / length, z: i / length };
    const yr0 = rad(yaw), fx = Math.sin(yr0), fz = -Math.cos(yr0), fl = Math.sqrt(fx * fx + vy * vy + fz * fz) || 1;
    const lined = Math.max(((fx / fl) * toward.x + (vy / fl) * toward.y + (fz / fl) * toward.z + 0.5) / 1.5, 0);
    if (Math.abs(d) > 1e-5 || Math.abs(i) > 1e-5) {
      const turn = Math.max(-50, Math.min(50, wrapDeg(180 - Math.atan2(d, i) * 180 / Math.PI - yaw)));
      yawAcc *= 0.8;
      const run = Math.hypot(vx, vz) + 1, g = Math.min(run, 40);
      yawAcc += turn * (0.7 / g / run);
      yaw += yawAcc * 0.1;
    }
    const near = 2 / (j + 1);
    const gain = 0.06 * (lined * near + (1 - near));
    const yr = rad(yaw);
    vx += Math.sin(yr) * gain; vz += -Math.cos(yr) * gain;
    x += vx; y += vy; z += vz;
    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
    const along = (vx * Math.sin(yr) + vz * -Math.cos(yr)) / speed;
    const keep = 0.8 + 0.15 * (along + 1) / 2;
    vx *= keep; vy *= 0.91; vz *= keep;
    out.push({ position: { x, y, z }, velocity: { x: vx, y: vy, z: vz }, yawDeg: yaw });
  }
  return out;
}

/** The boxes of a dragon at a position facing a heading: what hurts (head and neck within a block, the wings' push) the way the flight hazard draws them. */
export function flightZones(position: P3, heading: number, grow: number): Array<['wing' | 'head' | 'neck', Box]> {
  const placed = { position, yaw: heading };
  return [
    ['head', inflate(partBox(placed, 'head'), 1 + grow)], ['neck', inflate(partBox(placed, 'neck'), 1 + grow)],
    ...(['wing1', 'wing2'] as const).map(part => ['wing', shift(inflate(partBox(placed, part), 4 + grow, 2 + grow, 4 + grow), 0, -2, 0)] as ['wing' | 'head' | 'neck', Box]),
  ];
}

export interface ChargeReading {
  /** Seconds until a box of the dragon first meets a body, and which part. Null when none does within the horizon. */
  eta: number | null; by: 'wing' | 'head' | 'neck';
  /** Where the dragon is at each tick (the line), and the way it flies at the end of the first tick (for the sidestep). */
  path: P3[]; heading: { x: number; z: number };
}

/** The charge simulated from `start` to `target`: the time a box first meets any of the bodies (their feet are `bodies`). */
export function readCharge(start: ChargeFlight, target: P3, bodies: readonly Box[], grow: number, horizonS = CHARGE_SIM_HORIZON_S): ChargeReading {
  const flight = simulateCharge(start, target, Math.ceil(horizonS * 20));
  let eta: number | null = null, by: 'wing' | 'head' | 'neck' = 'wing';
  for (let k = 0; k < flight.length; k++) {
    if (eta !== null) break;
    const step = flight[k];
    const hit = flightZones(step.position, headingOfYaw(step.yawDeg), grow).find(([, zone]) => bodies.some(me => boxesOverlap(zone, me)));
    if (hit) { eta = k / 20; by = hit[0]; }
  }
  const next = flight[1] ?? flight[0], run = Math.hypot(next.velocity.x, next.velocity.z);
  const heading = run > 1e-6 ? { x: next.velocity.x / run, z: next.velocity.z / run } : { x: Math.sin(headingOfYaw(start.yawDeg)), z: Math.cos(headingOfYaw(start.yawDeg)) };
  return { eta, by, path: flight.map(step => step.position), heading };
}

/** A body's box at its feet, for a caller that holds only feet. */
export const bodiesAt = (positions: readonly P3[]): Box[] => positions.map(bodyBoxAt);

/** The dragon is on or at its perch (within a few blocks of the pillar's top): at rest there, as a charge begins. */
export function atPerch(bot: any, position: P3): boolean {
  const perch = fountainOf(bot);
  return !!perch && Math.hypot(position.x - perch.x, position.z - perch.z) <= 4 && Math.abs(position.y - perch.y) <= 6;
}
