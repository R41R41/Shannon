/**
 * Lobbing an arrow over a wall onto one cell (the planning half: no body is touched here).
 *
 * 12/3 (20 lobs by the live body onto one cell 29 blocks off behind a wall 8 high: none hit). What was found on a PC test server of 1.21.11 with
 * the real bow (2026-12-03):
 *  - The arrow's flight is what shoot.ts already computes: it leaves at the eyes less a tenth (the feet + 1.52, at the feet's x and z),
 *    each tick moves by the velocity, then drag 0.99, then gravity 0.05. Arrows summoned with a given velocity landed within 0.05 of it.
 *  - What is not computed is the game's scatter: each of the three components of the aim's unit vector gets a triangular noise (the mode
 *    0, half width 0.0172275, so sigma 0.00703) and the sum is multiplied by the speed. The speed moves by about 0.7 %, and a sideways
 *    component by 0.4 degree: at 82 degrees (the full-draw lob) that is 2.9 degrees of yaw, 1.4 blocks across a 29 block flight. Measured
 *    from 8 arrows: yaw sigma 2.6 degrees, landing x sigma 1.3. The nearer the arrow goes to straight up the worse it is.
 *  - The draw is counted in the server's ticks, and the power (f^2 + 2f) / 3 (f = ticks / 20) sets the speed; the range goes by about the
 *    square of it (0.6 block a percent at 29 blocks): one tick more or less of a part draw is 4 to 5 blocks. A full draw (20 ticks) does not care, but the only full-draw
 *    arc over a wall 8 high onto 29 blocks is the near-vertical one.
 * So the arc is chosen by the odds of the hit, not by the first pitch that reaches: over the draws of 6 to 20 ticks and the two pitches
 * that reach, the one whose landings (the scatter sampled, the wall and the ground read as the arrow meets them) fall most on the cell.
 * For 29 blocks over a wall of 8 that is the 11 tick draw at 56 degrees: planned at 57 % a shot, measured 24 of 36 and 15 of 24 on the test
 * server (the real scatter is about a tenth smaller than the model's); the full draw at 81 degrees: planned 8 %, measured 1 to 4 of 24.
 */
const DRAG = 0.99;
const GRAVITY = 0.05;
/** The half width of the triangular noise on each component of the aim's unit vector (the game's 0.0172275 x the bow's divergence 1.0). */
export const ARROW_SPREAD = 0.0172275;
/** The ticks of a full draw (the power is at its top from here). */
export const FULL_DRAW_TICKS = 20;
/** Shorter draws than this are not planned: the bow's power is tiny and the draw's one tick is a large share of it. */
export const MIN_DRAW_TICKS = 6;
/** The chance a release is read one tick early or late by the server (measured: 1 of 30 with the release timed on the server's own tick). */
const TICK_SLIP = 0.04;

export interface LobPoint { x: number; y: number; z: number }
/** Whether the cell is solid to an arrow; null when it is not loaded (taken as open). */
export type SolidAt = (x: number, y: number, z: number) => boolean | null;

/** The arrow's speed (blocks a tick) after a draw of this many server ticks (the game: power = (f^2 + 2f) / 3, f = ticks / 20, at most 1). */
export function drawSpeed(ticks: number): number {
  const f = Math.min(Math.max(ticks, 0) / FULL_DRAW_TICKS, 1);
  return Math.min(1, (f * f + 2 * f) / 3) * 3;
}

/** The yaw (mineflayer's: 0 looks north, the arrow goes by (-sin, -cos)) that looks from `from` toward `to`. */
export function yawToward(from: LobPoint, to: LobPoint): number {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

/** The volume a hit is counted in: a cell (a point's integer coordinates), or a box (a cell's size centred on an aim point that a shift moved off the cell). */
export interface LobBox { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }

export interface LobFlight {
  /** The arrow went into the goal cell (a solid one: it was the first thing it met). */
  hit: boolean;
  /** Where it ended: the sample that met the solid cell (or the goal), or where it was when it fell away. */
  end: LobPoint;
  /** The solid cell it met first (null when it hit the goal, or fell away without meeting any). */
  met: LobPoint | null;
  /** Ticks in the air. */
  ticks: number;
}

/**
 * One arrow let go at the eyes. `noise` is the game's scatter for it (three numbers added to the aim's unit vector), or none. The path is
 * read every ~0.35 block along each tick (an arrow goes up to 3 blocks a tick) for the cell it is in: the goal cell is a hit (a solid goal
 * is the first thing the arrow meets: the cell is its landing's), another solid cell stops it.
 */
export function flyArrow(eyes: LobPoint, speed: number, pitch: number, yaw: number, goalCell: LobPoint | LobBox, solidAt: SolidAt,
  noise: readonly [number, number, number] | null = null, maxTicks = 300): LobFlight {
  const horizontal = Math.cos(pitch);
  const dx = -Math.sin(yaw) * horizontal + (noise?.[0] ?? 0), dy = Math.sin(pitch) + (noise?.[1] ?? 0), dz = -Math.cos(yaw) * horizontal + (noise?.[2] ?? 0);
  let vx = dx * speed, vy = dy * speed, vz = dz * speed;
  let x = eyes.x, y = eyes.y, z = eyes.z;
  const box: LobBox = 'x0' in goalCell ? goalCell : { x0: goalCell.x, x1: goalCell.x + 1, y0: goalCell.y, y1: goalCell.y + 1, z0: goalCell.z, z1: goalCell.z + 1 };
  const floor = Math.min(eyes.y, box.y0) - 40;
  for (let tick = 1; tick <= maxTicks; tick++) {
    const length = Math.hypot(vx, vy, vz), steps = Math.max(2, Math.ceil(length / 0.35));
    for (let s = 1; s <= steps; s++) {
      const px = x + vx * s / steps, py = y + vy * s / steps, pz = z + vz * s / steps;
      const cx = Math.floor(px), cy = Math.floor(py), cz = Math.floor(pz);
      if (px >= box.x0 && px < box.x1 && py >= box.y0 && py < box.y1 && pz >= box.z0 && pz < box.z1) return { hit: true, end: { x: px, y: py, z: pz }, met: null, ticks: tick };
      if (solidAt(cx, cy, cz) === true) return { hit: false, end: { x: px, y: py, z: pz }, met: { x: cx, y: cy, z: cz }, ticks: tick };
    }
    x += vx; y += vy; z += vz; vx *= DRAG; vy = vy * DRAG - GRAVITY; vz *= DRAG;
    if (y < floor) break;
  }
  return { hit: false, end: { x, y, z }, met: null, ticks: maxTicks };
}

/**
 * Where an arrow of `speed` let go at `pitch` comes down through the height `rise` (from the eyes) on its way down: the horizontal distance
 * (read on the tick's own segment) and the ticks; null when it never comes down to it (it does not get that high, or is over the edge of what
 * is read). The ascending crossing is not taken: an arrow is lobbed onto a cell, it falls on it.
 */
function descendingRange(speed: number, pitch: number, rise: number): { range: number; ticks: number } | null {
  let vx = Math.cos(pitch) * speed, vy = Math.sin(pitch) * speed, x = 0, y = 0, apex = false;
  for (let tick = 1; tick <= 300; tick++) {
    const ny = y + vy;
    if (apex && ny <= rise && y > rise) return { range: x + vx * (y - rise) / (y - ny), ticks: tick };
    if (vy <= 0) apex = true;
    x += vx; y = ny; vx *= DRAG; vy = vy * DRAG - GRAVITY;
    if (y < rise - 60) return null;
  }
  return null;
}

/** The pitches (radians) that bring an arrow of `speed` down on a point `horizontal` out and `rise` over the eyes: the low arc and the high one. */
export function pitchesDownOn(speed: number, horizontal: number, rise: number): Array<{ pitch: number; ticks: number }> {
  const out: Array<{ pitch: number; ticks: number }> = [];
  const STEP = 0.25 * Math.PI / 180;
  const gapAt = (pitch: number): number | null => { const at = descendingRange(speed, pitch, rise); return at ? at.range - horizontal : null; };
  let before: { pitch: number; gap: number } | null = null;
  for (let pitch = -30 * Math.PI / 180; pitch <= 89.5 * Math.PI / 180 + 1e-9; pitch += STEP) {
    const gap = gapAt(pitch);
    if (gap === null) { before = null; continue; }
    if (before && (before.gap > 0) !== (gap > 0)) {
      let lo = before.pitch, hi = pitch;
      const loPositive = before.gap > 0;
      for (let i = 0; i < 40; i++) {
        const mid = (lo + hi) / 2, g = gapAt(mid);
        if (g !== null && (g > 0) === loPositive) lo = mid; else hi = mid;
      }
      const at = descendingRange(speed, (lo + hi) / 2, rise);
      if (at) out.push({ pitch: (lo + hi) / 2, ticks: at.ticks });
    }
    before = { pitch, gap };
  }
  return out;
}

export interface LobPlan {
  /** The draw to hold, in server ticks, and the arrow's speed it gives. */
  drawTicks: number;
  speed: number;
  pitch: number;
  yaw: number;
  /** Which of the two arcs that reach (the lower, or the one that goes up nearly straight). */
  arc: 'low' | 'high';
  /** The ticks the arrow is in the air (nominal), and the height of its top over the eyes. */
  flightTicks: number;
  top: number;
  /** Of the sampled scatter, the share that ends in the goal cell (with a slip of the release by a tick counted), and the share that ends in another solid cell (the wall, or the ground beside the goal). */
  hit: number;
  elsewhere: number;
  /** The spread of where the sampled arrows came down (blocks, across and along the aim). */
  spread: { across: number; along: number };
}

export interface LobOptions {
  /** The draws tried (default every tick from MIN_DRAW_TICKS to a full one). */
  draws?: number[];
  /** How many scatter samples rank the draws (default 96); the best few are ranked again with more. */
  samples?: number;
  /** Moves where the aim goes (blocks, in the world's x and z) without changing which cell counts as the hit: what the shots before it taught. */
  shift?: { x: number; z: number };
  /** The chance the release is read a tick off (default TICK_SLIP). */
  slip?: number;
}

/** A small seeded generator, so the same plan comes out twice (the samples are shared by every candidate: the ranking does not wobble). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function scatterSamples(count: number, seed = 20261203): Array<[number, number, number]> {
  const rand = seeded(seed), tri = () => (rand() - rand()) * ARROW_SPREAD;
  return Array.from({ length: count }, () => [tri(), tri(), tri()] as [number, number, number]);
}

interface Trial { hit: number; elsewhere: number; spread: { across: number; along: number } }

function trial(eyes: LobPoint, goalCell: LobPoint | LobBox, speed: number, pitch: number, yaw: number, solidAt: SolidAt, noise: ReadonlyArray<[number, number, number]>): Trial {
  let hits = 0, elsewhere = 0;
  const ends: Array<[number, number]> = [];
  const ax = -Math.sin(yaw), az = -Math.cos(yaw);
  for (const sample of noise) {
    const flight = flyArrow(eyes, speed, pitch, yaw, goalCell, solidAt, sample);
    if (flight.hit) hits++; else if (flight.met) elsewhere++;
    ends.push([(flight.end.x - eyes.x) * ax + (flight.end.z - eyes.z) * az, (flight.end.x - eyes.x) * -az + (flight.end.z - eyes.z) * ax]);
  }
  const mean = (i: 0 | 1) => ends.reduce((sum, e) => sum + e[i], 0) / ends.length;
  const sd = (i: 0 | 1) => { const m = mean(i); return Math.sqrt(ends.reduce((sum, e) => sum + (e[i] - m) ** 2, 0) / ends.length); };
  return { hit: hits / noise.length, elsewhere: elsewhere / noise.length, spread: { along: sd(0), across: sd(1) } };
}

/**
 * The plans that bring an arrow down on `goal` (the point a hit is aimed at: the middle of a solid cell's top face, or of an air cell) in the
 * cell `goalCell`, best first. Nothing is returned when no draw and arc reaches it with the wall and ground between read as they are.
 */
export function planLob(eyes: LobPoint, goal: LobPoint, goalCell: LobPoint, solidAt: SolidAt, options: LobOptions = {}): LobPlan[] {
  const shift = options.shift ?? { x: 0, z: 0 };
  const aim: LobPoint = { x: goal.x + shift.x, y: goal.y, z: goal.z + shift.z };
  const yaw = yawToward(eyes, aim), horizontal = Math.hypot(aim.x - eyes.x, aim.z - eyes.z), rise = aim.y - eyes.y;
  const aimCell: LobBox = { x0: aim.x - 0.5, x1: aim.x + 0.5, y0: goalCell.y, y1: goalCell.y + 1, z0: aim.z - 0.5, z1: aim.z + 0.5 };
  const quick = scatterSamples(options.samples ?? 96), slip = options.slip ?? TICK_SLIP;
  // Every read is kept: the samples of every candidate pass the same cells.
  const known = new Map<string, boolean | null>();
  const read: SolidAt = (x, y, z) => {
    const key = `${x},${y},${z}`;
    let value = known.get(key);
    if (value === undefined) { value = solidAt(x, y, z); known.set(key, value); }
    return value;
  };
  const found: Array<LobPlan & { quick: number }> = [];
  for (const ticks of options.draws ?? Array.from({ length: FULL_DRAW_TICKS - MIN_DRAW_TICKS + 1 }, (_, i) => MIN_DRAW_TICKS + i)) {
    const speed = drawSpeed(ticks);
    const arcs = pitchesDownOn(speed, horizontal, rise);
    arcs.forEach(reach => {
      // The plan believes an arrow comes down where it is aimed: a shift (what earlier shots taught) is the caller's belief about a lean the plan cannot see, so the odds are counted against a cell's size centred on the aim point.
      const nominal = flyArrow(eyes, speed, reach.pitch, yaw, aimCell, read);
      if (!nominal.hit) return;
      const run = trial(eyes, aimCell, speed, reach.pitch, yaw, read, quick);
      if (run.hit <= 0) return;
      found.push({
        drawTicks: ticks, speed, pitch: reach.pitch, yaw, arc: reach.pitch > Math.PI / 4 ? 'high' : 'low',
        flightTicks: reach.ticks, top: topOf(speed, reach.pitch), hit: run.hit, elsewhere: run.elsewhere, spread: run.spread, quick: run.hit,
      });
    });
  }
  found.sort((a, b) => b.quick - a.quick || a.flightTicks - b.flightTicks);
  // The best few again: more samples, and a release a tick off counted (the draw's own tick shifts the range by metres).
  const more = scatterSamples(Math.max(256, (options.samples ?? 96) * 3), 7), finalists = found.slice(0, 5);
  for (const plan of finalists) {
    const exact = trial(eyes, aimCell, plan.speed, plan.pitch, plan.yaw, read, more);
    const early = plan.drawTicks > MIN_DRAW_TICKS ? trial(eyes, aimCell, drawSpeed(plan.drawTicks - 1), plan.pitch, plan.yaw, read, more.slice(0, 96)).hit : 0;
    const late = plan.drawTicks < FULL_DRAW_TICKS ? trial(eyes, aimCell, drawSpeed(plan.drawTicks + 1), plan.pitch, plan.yaw, read, more.slice(0, 96)).hit : exact.hit;
    plan.hit = (1 - 2 * slip) * exact.hit + slip * early + slip * late;
    plan.elsewhere = exact.elsewhere; plan.spread = exact.spread;
  }
  finalists.sort((a, b) => b.hit - a.hit || a.flightTicks - b.flightTicks);
  return finalists.map(({ quick: _quick, ...plan }) => plan);
}

/** The height of the arrow's top over the eyes (nominal flight). */
function topOf(speed: number, pitch: number): number {
  let vy = Math.sin(pitch) * speed, y = 0, top = 0;
  for (let tick = 0; tick < 300 && (vy > 0 || tick < 2); tick++) { y += vy; vy = vy * DRAG - GRAVITY; top = Math.max(top, y); }
  return top;
}
