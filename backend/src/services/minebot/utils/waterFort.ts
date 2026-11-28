import type { BlockReader, Cell, MapBlock } from './localMap.js';

/**
 * The water fort: an enderman that is after the body cannot enter water (vanilla 1.21.11: the water node's path penalty is -1, and it is hurt by water), so a
 * pond laid on flat ground leaves it standing at the shore. These are the pure parts (where a pond will spread, which cells of it are out of the enderman's
 * reach, where to stand to be in reach of the sword); the hand that pours, fights and takes the water up is `utils/waterFortRun`.
 *
 * Facts used (decompiled 1.21.11, 11/28 research): one source spreads to 7 cells (manhattan) on flat ground, one ring per 5 ticks; an enderman's melee reaches 1.4283 from
 * the middle of its box on each axis (box 0.6 wide, 2.9 tall: the whole height is in reach); the server accepts a player's blow from an eye less than 6 from the box,
 * the body uses FORT_STRIKE_EYE_M of that.
 */
export const FORT_MIN_RADIUS = 4;
export const FORT_MAX_RADIUS = 7;
/** Cells (largest axis) between the body's cell and the nearest land cell: an enderman at the very edge of that cell is still 2.5 from the body's middle, past its 1.43 reach plus a margin. */
export const FORT_SAFE_AXIS = 3;
/** 0.7 short of the server's 6.0 (the body's blows landed from 5.67 on the dragon, 11/2; not yet measured on an enderman). From a safe cell of a full pond the enderman at the very edge of the bank is 4.7 off. */
export const FORT_STRIKE_EYE_M = 5.3;
export const FORT_EYE = 1.62;
export const FORT_WINDOW = 9;
const ENDERMAN_HALF = 0.3, ENDERMAN_HEIGHT = 2.9;

const OPEN_NAMES = new Set(['air', 'cave_air', 'void_air']);
const key = (x: number, z: number) => `${x},${z}`;

/** A full block to pour onto and to hold the pond (the reader's word that it stops a body). */
export const isFortFloor = (block: MapBlock | null): boolean => !!block && block.solid === true && !/water|lava/u.test(block.name);
/** A cell the water can fill (air or a plant it washes away); lava and solid blocks are not. */
export const isFortOpen = (block: MapBlock | null): boolean => !!block && !block.solid && !/lava/u.test(block.name)
  && (block.name === 'water' || OPEN_NAMES.has(block.name) || block.solid === false);

/**
 * How far a source poured in the cell `feet` (floor at feet.y - 1) would spread as a flat pond: the largest r (to FORT_MAX_RADIUS) for which every cell within r (manhattan)
 * has a full floor under it and two open cells over it. Zero when any cell within 8 has no full floor (the water would run to the hole, thinning the pond on that side)
 * or the cell is not loaded.
 */
export function pondRadius(read: BlockReader, feet: Cell): number {
  let radius = FORT_MAX_RADIUS, blocked = false;
  for (let r = 0; r <= 8; r++) {
    for (let dx = -r; dx <= r; dx++) {
      const dz = r - Math.abs(dx);
      for (const sz of dz === 0 ? [0] : [-dz, dz]) {
        const x = feet.x + dx, z = feet.z + sz;
        if (!isFortFloor(read(x, feet.y - 1, z))) return 0;
        if (r <= FORT_MAX_RADIUS && !blocked && !(isFortOpen(read(x, feet.y, z)) && isFortOpen(read(x, feet.y + 1, z)))) {
          if (r === 0) return 0;
          radius = Math.min(radius, r - 1); blocked = true;
        }
      }
    }
  }
  return radius;
}

/** The cells of `feet`'s height that hold water now, within the window. */
export function waterCells(read: BlockReader, feet: Cell, window = FORT_WINDOW): Set<string> {
  const out = new Set<string>();
  for (let x = feet.x - window; x <= feet.x + window; x++) for (let z = feet.z - window; z <= feet.z + window; z++) {
    if (read(x, feet.y, z)?.name === 'water') out.add(key(x, z));
  }
  return out;
}

/** The cells of the pond whose largest-axis distance to every cell that is not water (land, wall, anything past the window) is at least FORT_SAFE_AXIS. */
export function safeCells(water: ReadonlySet<string>, feet: Cell, window = FORT_WINDOW): Cell[] {
  const land: Array<[number, number]> = [];
  for (let x = feet.x - window; x <= feet.x + window; x++) for (let z = feet.z - window; z <= feet.z + window; z++) if (!water.has(key(x, z))) land.push([x, z]);
  const out: Cell[] = [];
  for (const id of water) {
    const [x, z] = id.split(',').map(Number) as [number, number];
    if (Math.abs(x - feet.x) > window - 1 || Math.abs(z - feet.z) > window - 1) continue;
    if (land.every(([lx, lz]) => Math.max(Math.abs(lx - x), Math.abs(lz - z)) >= FORT_SAFE_AXIS)) out.push({ x, y: feet.y, z });
  }
  return out;
}

/** The distance from a point to an enderman's box (feet position given). */
export function eyeToBox(eye: { x: number; y: number; z: number }, feet: { x: number; y: number; z: number }): number {
  const dx = Math.max(feet.x - ENDERMAN_HALF - eye.x, 0, eye.x - (feet.x + ENDERMAN_HALF));
  const dy = Math.max(feet.y - eye.y, 0, eye.y - (feet.y + ENDERMAN_HEIGHT));
  const dz = Math.max(feet.z - ENDERMAN_HALF - eye.z, 0, eye.z - (feet.z + ENDERMAN_HALF));
  return Math.hypot(dx, dy, dz);
}

/**
 * Where to stand: of the safe cells, the one from which the nearest enderman is in reach of the sword (eye to box within FORT_STRIKE_EYE_M), nearest to 3.4 so as
 * to stay well out of its own reach, ties to the cell nearer the pond's middle (the weaker current). With none in reach, the safe cell nearest the enderman: it is
 * waiting at the shore and will not come in. Null: no safe cell.
 */
export function standCell(safe: readonly Cell[], endermen: ReadonlyArray<{ x: number; y: number; z: number }>, middle: Cell): { cell: Cell; inReach: boolean } | null {
  if (!safe.length) return null;
  if (!endermen.length) return { cell: [...safe].sort((a, b) => spread(a, middle) - spread(b, middle))[0]!, inReach: false };
  let best: { cell: Cell; score: number; spread: number } | null = null, nearest: { cell: Cell; d: number } | null = null;
  for (const cell of safe) {
    const eye = { x: cell.x + 0.5, y: cell.y + FORT_EYE, z: cell.z + 0.5 };
    const d = Math.min(...endermen.map(e => eyeToBox(eye, e)));
    if (!nearest || d < nearest.d) nearest = { cell, d };
    if (d <= FORT_STRIKE_EYE_M - 0.2) {
      const score = Math.abs(d - 3.4), s = spread(cell, middle);
      if (!best || score < best.score - 1e-6 || (Math.abs(score - best.score) <= 1e-6 && s < best.spread)) best = { cell, score, spread: s };
    }
  }
  return best ? { cell: best.cell, inReach: true } : { cell: nearest!.cell, inReach: false };
}
const spread = (a: Cell, b: Cell) => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);

/** Whether a blow from the eye reaches the enderman: within FORT_STRIKE_EYE_M. */
export const inStrikeReach = (eye: { x: number; y: number; z: number }, feet: { x: number; y: number; z: number }): boolean => eyeToBox(eye, feet) <= FORT_STRIKE_EYE_M;
