import type { Cell } from '../localMap.js';

/**
 * vertical (stairs): what lies 6 to 10 steps ahead in each direction, read from the loaded world before a level is taken (11/29 shoot: 10 of 33 verticals stopped no_floor,
 * 266 s, the stair had run into a cave that the loaded chunks already showed). A stair that has air (a cave) or a liquid within `NEAR_STEPS` steps turns to the direction whose
 * rock runs longest; with no direction better it goes on as it was. Pure: the caller gives the reader.
 */
export type AheadToward = 'north' | 'east' | 'south' | 'west';
/** `rock`: solid and may be dug; `open`: air, a liquid, or a solid the hand may not break (the way ends there); `unknown`: not loaded (not a reason to turn). */
export type AheadKind = 'rock' | 'open' | 'unknown';
export type AheadReader = (cell: Cell) => AheadKind;

export const AHEAD_STEPS = 10;
/** An opening within this many steps makes the direction worth leaving. */
export const NEAR_STEPS = 3;
/** Turns one run may make (a stair that keeps meeting caves must not wander). */
export const MAX_TURNS = 6;

const TOWARD: Record<AheadToward, [number, number]> = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };
const NAMES: Record<AheadToward, string> = { north: '北', east: '東', south: '南', west: '西' };
export const towardWord = (toward: AheadToward) => NAMES[toward];

/** The step on which the way opens (1 from) and the cell that opens it, or null when `steps` steps run through rock. The cells of a step are its landing, the floor under it and the room over it. */
export function openAt(read: AheadReader, from: Cell, toward: AheadToward, down: boolean, steps = AHEAD_STEPS): { step: number; cell: Cell } | null {
  const [dx, dz] = TOWARD[toward];
  for (let k = 1; k <= steps; k++) {
    const to: Cell = { x: from.x + dx * k, y: from.y + (down ? -k : k), z: from.z + dz * k };
    // The room over the landing is air at the mouth of a stair on the surface: only the landing and its floor say that a cave is there.
    for (const cell of [to, { ...to, y: to.y - 1 }, { ...to, y: to.y + 1 }]) {
      if (read(cell) === 'open' && (cell === to || cell.y < to.y || k > 1)) return { step: k, cell };
    }
  }
  return null;
}
/** The step on which the way opens (1 from), or null when `steps` steps run through rock. */
export const openStep = (read: AheadReader, from: Cell, toward: AheadToward, down: boolean, steps = AHEAD_STEPS): number | null => openAt(read, from, toward, down, steps)?.step ?? null;

export interface AheadChoice { toward: AheadToward; changed: boolean; /** The step the first direction opens on (null: none within the look). */ was: number | null; now: number | null }

/**
 * The direction to take from `from`: the one asked for when it runs through rock for more than NEAR_STEPS steps; otherwise the one whose first opening is the furthest
 * (a run with no opening is the furthest) when that one has more than NEAR_STEPS steps of rock, and the one asked for otherwise. Ties keep the way asked for, then the order north, east, south, west.
 * `alt` is how the ways to turn TO are read (default: as the way asked for is): the caller can make it stricter, so that a way whose rock has lava beside it is not turned to
 * (the trigger, the way asked for opening within NEAR_STEPS, is read with `read` alone).
 */
export function chooseToward(read: AheadReader, from: Cell, asked: AheadToward, down: boolean, left: number, alt: AheadReader = read): AheadChoice {
  const steps = Math.max(1, Math.min(AHEAD_STEPS, left));
  const was = openStep(read, from, asked, down, steps);
  if (was === null || was > NEAR_STEPS) return { toward: asked, changed: false, was, now: was };
  let best: AheadToward = asked, bestAt = was;
  for (const toward of ['north', 'east', 'south', 'west'] as const) {
    if (toward === asked) continue;
    const at = openStep(alt, from, toward, down, steps);
    const reach = at === null ? Infinity : at;
    if (reach > bestAt) { best = toward; bestAt = reach; }
  }
  // A way that opens within NEAR_STEPS as well is no way round: turning to it only moves the stair about (it is bridged where it stands instead).
  if (best === asked || bestAt <= NEAR_STEPS) return { toward: asked, changed: false, was, now: was };
  return { toward: best, changed: true, was, now: Number.isFinite(bestAt) ? bestAt : null };
}

/**
 * The turn a run makes at `from`: chooseToward, except that a run that has already turned MAX_TURNS times goes on as it is (a stair that keeps meeting caves, lakes and pools of lava
 * must not wander; the level it meets next is stopped or sealed by the liquid option as it always was). `turned` is how many turns the run has made.
 */
export function nextToward(read: AheadReader, from: Cell, asked: AheadToward, down: boolean, left: number, turned: number, alt: AheadReader = read): AheadChoice {
  if (turned >= MAX_TURNS) return { toward: asked, changed: false, was: null, now: null };
  return chooseToward(read, from, asked, down, left, alt);
}
