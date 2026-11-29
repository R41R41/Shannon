import { Vec3 } from 'vec3';
import { ENDERMAN_EYE, endermanLine, looksAtEyes, roofInteriorStep, type Cell3 } from './huntEnderman.js';
import type { BlockReader } from './localMap.js';

/**
 * The stare and the pick of the enderman hunt (hunt, 11/30; the reasons are in review-20261129/findings/enderman.md and verify2.md).
 * Pure: the camp (huntEndermanCamp) and the fight hand ask these; nothing here moves the body.
 *
 * 11/29: the camp judged a stare by a 500 ms wall clock and never looked at the anger. The game wants the look inside the cone, an unbroken line both
 * ways, for about 6 game ticks (0.3-0.45 s seen); one frame of the body lasted 150 ms at times, so the time is counted in ms, and only the anger flag
 * (`creepy`) says it worked.
 */

/** In the cone this long (ms, summed) with no anger: the stare failed, a step sideways and again. Seen angry 314-444 ms after the first frame in the cone. */
export const STARE_CONE_MS = 700;
/** Stares from one stand, then the next enderman (the third sideways stare is the last). */
export const STARE_TRIES = 3;
/** A stare that has gone this long (ms, wall clock) without STARE_CONE_MS in the cone is a miss too (the look was pushed off, the target moved): it never hangs. */
export const STARE_WALL_MS = 2_500;
/** The sneak shrinks the gaze reach from 64 to 51: the stare is made standing. */
export const STARE_RANGE_MIN = 12, STARE_RANGE_MAX = 64;
/** Higher or lower than this and an enderman is not picked (9-13 off: 25-128 s or never; the 17 near ones: median 3.8 s). Within PREFER_DY first. */
export const PICK_DY_MAX = 8, PICK_DY_PREFER = 3;
/** An angry one that gains no metre in this long is let go (15 s before: 15 of 17 level ones came within 8.1 s). */
export const ANGRY_STUCK_MS = 8_000;
/** Nothing in sight: this long under the roof, then the hunt moves (25 s before; 143 s went to watching in one hunt). */
export const BLIND_WATCH_MS = 8_000;
/** The body steps out of the roof no farther than this to stare (about 3 s at a run), and goes only when the way back is this much shorter than the way it comes. */
export const OUT_MAX_M = 15, RETURN_MARGIN_MS = 1_000;
/** Enderman speeds (means of the 11/29 record: 3-6, median 4.5 m/s), the run back (5 m/s), the teleport in (30 ticks) and where it lands (16 m). */
/** The way back from the two-cell exit is sneaked, not run (about 1.3 m/s: 1.5 s for two cells; the estimate had been the run's 0.4 s). */
export const SNEAK_SPEED = 1.3;
export const ENDER_SPEED = 4.5, RUN_SPEED = 5, TELEPORT_MS = 1_500, TELEPORT_TO_M = 16;
/** Fewer than this many fit endermen within 64 m and the hunt moves, at most this far, and at most this often a hunt. */
export const MOVE_BELOW = 2, MOVE_MAX_M = 128, MOVES_MAX = 3;

/** Half the cone's angle (rad) at distance d, as the game measures it: dot > 1 - 0.025 / d. */
export function coneHalfAngle(d: number): number { return Math.acos(Math.max(-1, 1 - 0.025 / Math.max(d, 1e-6))); }

/**
 * Counts the time the look is in the cone, in ms (not frames: one frame took 150 ms in the record). `sample` is called each time the loop looks;
 * the state at the last sample holds until the next. Anger ends it for good ('angry'); STARE_CONE_MS in the cone with no anger is 'missed'.
 */
/** Two samples farther apart than this are not one look: the loop did not look between them (a cut line is reset by the camp when it sees it; this is the second guard). That stretch counts neither as time in the cone nor toward the wall. */
export const STARE_GAP_MS = 2_000;
export class StareClock {
  private last = 0;
  private lastIn = false;
  private beganAt = 0;
  /** A miss has been called (700 ms in the cone, or the wall-clock cap) and not yet reset. */
  missed = false;
  inConeMs = 0;
  firstInAt = 0;
  angryAt = 0;
  samples = 0;
  sample(now: number, inCone: boolean, angry: boolean): 'angry' | 'missed' | 'keep' {
    this.samples++;
    this.beganAt ||= now;
    if (this.last && now - this.last > STARE_GAP_MS) this.beganAt += now - this.last;
    else if (this.last && this.lastIn) this.inConeMs += Math.max(0, now - this.last);
    if (inCone && !this.firstInAt) this.firstInAt = now;
    this.last = now; this.lastIn = inCone;
    if (angry) { this.angryAt ||= now; return 'angry'; }
    this.missed = this.inConeMs >= STARE_CONE_MS || now - this.beganAt >= STARE_WALL_MS;
    return this.missed ? 'missed' : 'keep';
  }
  /** A new stare (after a step sideways): the time starts again. */
  reset(): void { this.missed = false; this.beganAt = 0; this.last = 0; this.lastIn = false; this.inConeMs = 0; this.firstInAt = 0; this.angryAt = 0; this.samples = 0; }
}

/**
 * Whether the stare can work from `from` (feet) at an enderman at `target` (feet): the eye line is clear both ways (the game asks the enderman to see
 * the player as well; the line between two eyes is the same one, but the roof's own caps and a block laid since are in `read`), within the gaze's range.
 */
export function mutualSight(read: BlockReader, from: Cell3, target: Cell3, sneaking = false): { clear: boolean; distance: number; between: Array<{ name: string }> } {
  const eyeUp = sneaking ? 1.27 : 1.62;
  const distance = Math.hypot(target.x - from.x, target.y + ENDERMAN_EYE - (from.y + eyeUp), target.z - from.z);
  const there = endermanLine(read, from, target, ENDERMAN_EYE);
  // The reverse ray: from the enderman's eyes to the player's eyes (the same cells in the other order; unloaded cells block both).
  const back = endermanLine(read, { x: target.x, y: target.y + ENDERMAN_EYE - 1.62, z: target.z }, { x: from.x, y: from.y, z: from.z }, eyeUp);
  const range = sneaking ? STARE_RANGE_MAX * 0.8 : STARE_RANGE_MAX;
  const between = [...there.between, ...back.between].map(b => ({ name: String(b.name) }));
  return { clear: there.clear && back.clear && distance <= range, distance, between };
}

/** Whether the look (yaw, pitch) of a body whose eyes are at `eye` is in the cone of the enderman at `target` (feet): the game's own test, no line. */
export function inCone(eye: Vec3, yaw: number, pitch: number, target: Cell3): boolean { return looksAtEyes(eye, yaw, pitch, target); }

/**
 * The roof cells next to `standing` where a sideways stare can be made: one cardinal step within the roof (roofInteriorStep), the line to the eyes
 * clear from there, no creature in it (`occupied`). Those whose line turns the look most come first (a stare from the same angle is no different).
 */
export function sidestepCells(read: BlockReader, roof: Cell3, standing: Cell3, target: Cell3, occupied: (cell: Cell3) => boolean = () => false): Cell3[] {
  const here = Math.atan2(target.z - (standing.z + 0.5), target.x - (standing.x + 0.5));
  const turn = (c: Cell3) => Math.abs(Math.atan2(Math.sin(Math.atan2(target.z - (c.z + 0.5), target.x - (c.x + 0.5)) - here), Math.cos(Math.atan2(target.z - (c.z + 0.5), target.x - (c.x + 0.5)) - here)));
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => ({ x: standing.x + dx, y: standing.y, z: standing.z + dz }))
    .filter(to => roofInteriorStep(read, roof, standing, to) && !occupied(to)
      && mutualSight(read, { x: to.x + 0.5, y: to.y, z: to.z + 0.5 }, target).clear)
    .sort((a, b) => turn(b) - turn(a));
}

export interface PickEntity { id: number; position: { x: number; y: number; z: number } }
/**
 * Whether an enderman may be picked to stare at from `here`: 12-64 m (the range the planner may narrow), at most PICK_DY_MAX higher or lower.
 * Then the order: within PICK_DY_PREFER first, those within 30 m before the rest, the nearest first.
 */
export function pickable(here: { x: number; y: number; z: number }, e: PickEntity, range = STARE_RANGE_MAX): boolean {
  const d = Math.hypot(e.position.x - here.x, e.position.y - here.y, e.position.z - here.z);
  return d >= STARE_RANGE_MIN && d <= Math.min(STARE_RANGE_MAX, Math.max(STARE_RANGE_MIN, range)) && Math.abs(e.position.y - here.y) <= PICK_DY_MAX;
}
export function pickOrder(here: { x: number; y: number; z: number }) {
  const d = (e: PickEntity) => Math.hypot(e.position.x - here.x, e.position.y - here.y, e.position.z - here.z);
  const level = (e: PickEntity) => Math.abs(e.position.y - here.y) <= PICK_DY_PREFER ? 0 : 1;
  return (a: PickEntity, b: PickEntity) => level(a) - level(b) || Number(d(a) > 30) - Number(d(b) > 30) || d(a) - d(b);
}

/** About how long an angry enderman `d` metres from the roof takes to reach it (ms): over TELEPORT_TO_M it first jumps to that distance (a mean, no dice). */
export function arrivalMs(d: number): number {
  return d > TELEPORT_TO_M ? TELEPORT_MS + (TELEPORT_TO_M / ENDER_SPEED) * 1000 : (d / ENDER_SPEED) * 1000;
}
/**
 * Whether to step out of the roof to `standDistance` metres off it (at most OUT_MAX_M) and stare at an enderman `targetFromRoof` metres from the roof:
 * only when the run back is RETURN_MARGIN_MS or more shorter than the time the enderman takes (a stare of STARE_CONE_MS and the run both before it comes).
 */
export function goOutOk(standDistance: number, targetFromRoof: number, speed = RUN_SPEED): boolean {
  if (standDistance > OUT_MAX_M) return false;
  const back = (standDistance / speed) * 1000;
  return back + RETURN_MARGIN_MS <= arrivalMs(targetFromRoof);
}

/** Cells the enderman walks: a floor, three free cells over it, steps of one up or down. */
function walkable(read: BlockReader, c: Cell3): boolean {
  const floor = read(c.x, c.y - 1, c.z);
  if (!floor || floor.solid !== true || /lava|magma|fire|cactus|water/u.test(String(floor.name))) return false;
  for (let dy = 0; dy < 3; dy++) { const b = read(c.x, c.y + dy, c.z); if (!b || b.solid === true || /lava|fire|water/u.test(String(b.name))) return false; }
  return true;
}
/**
 * The cells an enderman can walk to round the roof (within `radius`, 16 by default: nearer than that it walks, farther it jumps to 16 m and walks):
 * breadth first from the cells at the roof's edge, ±1 a step, 3 free cells over a floor. A cliff or a wall of trees shrinks it.
 */
export function walkableAround(read: BlockReader, roof: Cell3, radius = TELEPORT_TO_M, budget = 4_000, until = Infinity): Set<string> {
  const key = (c: Cell3) => `${c.x},${c.y},${c.z}`;
  const seen = new Set<string>(), queue: Cell3[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (Math.max(Math.abs(dx), Math.abs(dz)) !== 2) continue;
    for (const dy of [0, 1, -1]) { const c = { x: roof.x + dx, y: roof.y + dy, z: roof.z + dz }; if (walkable(read, c) && !seen.has(key(c))) { seen.add(key(c)); queue.push(c); break; } }
  }
  for (let i = 0; i < queue.length && i < budget; i++) {
    // The clock is looked at every 32 cells (a read of the world is slow when many sites are weighed): past `until` the area read so far stands (a ring short of cells fails).
    if (i % 32 === 0 && Date.now() > until) break;
    const c = queue[i];
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1, -1]) {
      const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz };
      if (Math.hypot(n.x - roof.x, n.z - roof.z) > radius || seen.has(key(n)) || !walkable(read, n)) continue;
      if (dy === 1 && !walkable(read, { x: c.x, y: c.y + 1, z: c.z })) continue;
      seen.add(key(n)); queue.push(n); break;
    }
  }
  return seen;
}
/**
 * Whether a roof here can bring them in: the ground round it reaches out to the 10-16 m ring (the cells they jump to), with at least RING_MIN cells there,
 * and, for a target within 16 m, its own cell is in the walk. A roof on a tree top or a high plateau (a cliff all round) has no such ring.
 */
export const RING_MIN = 12;
export function roofWalkable(read: BlockReader, roof: Cell3, target?: Cell3, until = Infinity): boolean {
  const area = walkableAround(read, roof, TELEPORT_TO_M, 4_000, until);
  let ring = 0;
  for (const k of area) { const [x, , z] = k.split(',').map(Number); if (Math.hypot(x - roof.x, z - roof.z) >= 10) ring++; }
  if (ring < RING_MIN) return false;
  if (!target || Math.hypot(target.x - roof.x - 0.5, target.z - roof.z - 0.5) > TELEPORT_TO_M) return true;
  const t = { x: Math.floor(target.x), y: Math.floor(target.y + 1e-3), z: Math.floor(target.z) };
  return [0, 1, -1].some(dy => area.has(`${t.x},${t.y + dy},${t.z}`));
}

/** The numbers of one hunt, told back whole (also when it stops half way). */
export class HuntTally {
  kills = 0; pearls = 0; angered = 0; blows = 0; moves = 0; waitedMs = 0;
  /**
   * `pearls` is what this hand got; `held` (all the pearls carried now) and `wantPearls` (the hand's `pearls`) are both totals carried, and each is said
   * in its own words: "6 (of 12)" beside the six just got read as six short.
   */
  words(wantPearls?: number, held?: number): string {
    const goal = wantPearls ? `（${held === undefined ? '' : `持ち物の合計 ${held} 個、`}目標は合計 ${wantPearls} 個）` : '';
    return `倒した ${this.kills} 体・今回のパール ${this.pearls} 個${goal}・怒らせた ${this.angered} 体・打った ${this.blows} 回・場所を替えた ${this.moves} 回・待った ${Math.round(this.waitedMs / 1000)} 秒`;
  }
}

/**
 * Where the hunt moves when fewer than MOVE_BELOW fit endermen stand within 64 m: the middle of the densest group of level ones within MOVE_MAX_M
 * (the most endermen within 24 m and at most PICK_DY_MAX off the group's own height; a tie goes to the nearer). Null: no group of 2 or more.
 */
export function densestGroup(here: { x: number; y: number; z: number }, endermen: PickEntity[], radius = 24): { x: number; y: number; z: number; n: number; d: number } | null {
  let best: { x: number; y: number; z: number; n: number; d: number } | null = null;
  const far = endermen.filter(e => Math.hypot(e.position.x - here.x, e.position.z - here.z) <= MOVE_MAX_M);
  for (const centre of far) {
    const group = far.filter(e => Math.hypot(e.position.x - centre.position.x, e.position.z - centre.position.z) <= radius && Math.abs(e.position.y - centre.position.y) <= PICK_DY_MAX);
    if (group.length < 2) continue;
    const x = group.reduce((s, e) => s + e.position.x, 0) / group.length, z = group.reduce((s, e) => s + e.position.z, 0) / group.length;
    const y = group.map(e => e.position.y).sort((a, b) => a - b)[Math.floor(group.length / 2)];
    const d = Math.hypot(x - here.x, z - here.z);
    if (!best || group.length > best.n || (group.length === best.n && d < best.d)) best = { x, y, z, n: group.length, d };
  }
  return best;
}
