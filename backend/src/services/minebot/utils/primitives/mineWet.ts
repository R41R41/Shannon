import type { Cell } from '../localMap.js';
import { blockAt, eyeDistance, USE_REACH, type StepContext } from './common.js';
import { holdsWater } from '../waterBlocks.js';
import { DAM_BLOCKS, damBlocksHeld } from './stanch.js';
import { wetFaces } from './wetWall.js';
import { dig } from './dig.js';

/**
 * mine: how wet an ore's surroundings are, read from the loaded world before the cell is chosen (11/29 shoot, 16:24: an iron ore beside a cave of 179 water sources was dug, the hole
 * filled and the body stood with its head under water for 150 s; nothing read the water round the ore before the dig). The water cells in the 5x5x5 round the ore, and the faces of the
 * ore itself that touch water, are counted; an ore with many is taken after the dry ones. When only wet ones are left they are taken all the same (water alone is no reason to give up
 * the ore), with blocks in the pack to seal the faces (the dig hand seals them; a pack with none digs up a few cheap blocks first).
 */
export const WET_RADIUS = 2;
/** Water cells in the 5x5x5 box at which an ore is "wet" (in the 11/29 world 101 of 391 ores near the hole had 10 or more, 236 had none). */
export const WET_HEAVY = 8;
/** Faces of the ore touching water (sides, top, bottom) at which it is wet whatever the box holds. */
export const WET_FACES_HEAVY = 2;
/** The cheap blocks to have in the pack before a wet ore is dug, and the most dug up for them. */
export const WET_BLOCKS_WANTED = 4;
const GATHER_MAX = 4;
const GATHER_MS = 8000;

export interface WetCount { around: number; faces: number }
const FACES: Array<[number, number, number]> = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

/** The water round `cell`: `isWater` reads one cell. Pure. */
export function waterCount(isWater: (cell: Cell) => boolean, cell: Cell): WetCount {
  let around = 0;
  for (let dx = -WET_RADIUS; dx <= WET_RADIUS; dx++) for (let dy = -WET_RADIUS; dy <= WET_RADIUS; dy++) for (let dz = -WET_RADIUS; dz <= WET_RADIUS; dz++) {
    if ((dx || dy || dz) && isWater({ x: cell.x + dx, y: cell.y + dy, z: cell.z + dz })) around++;
  }
  const faces = FACES.filter(([dx, dy, dz]) => isWater({ x: cell.x + dx, y: cell.y + dy, z: cell.z + dz })).length;
  return { around, faces };
}
export const isWetHeavy = (count: WetCount) => count.around >= WET_HEAVY || count.faces >= WET_FACES_HEAVY;
export const wetOfCell = (bot: any, cell: Cell): WetCount => waterCount(at => holdsWater(blockAt(bot, at)), cell);

/** Whether `candidate` is chosen over `current`: a dry ore before a wet one; then the hand's own order (within reach first, then the nearer). */
export function prefers(candidate: { near: boolean; dist: number; heavy: boolean }, current: { near: boolean; dist: number; heavy: boolean } | null): boolean {
  if (!current) return true;
  if (candidate.heavy !== current.heavy) return !candidate.heavy;
  if (candidate.near !== current.near) return candidate.near;
  return candidate.dist < current.dist;
}

const ROCK = new Set<string>(DAM_BLOCKS.filter(name => !/^(?:terracotta|sandstone|red_sandstone|stone_bricks|nether_bricks|end_stone|calcite|smooth_basalt|basalt|blackstone)$/u.test(name)));

/**
 * Cheap rock dug beside the body, dry and within reach, until the pack holds WET_BLOCKS_WANTED (or GATHER_MAX digs, GATHER_MS). A rock with water touching it, lava beside it, or the
 * cell the body stands over is not taken. Returns how many were dug and what the pack holds after.
 */
export async function gatherSealBlocks(ctx: StepContext, feet: Cell): Promise<{ dug: number; held: number }> {
  const bot = ctx.bot;
  const began = Date.now();
  let dug = 0;
  const lava = (cell: Cell) => FACES.some(([dx, dy, dz]) => /lava/u.test(String(blockAt(bot, { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz })?.name)));
  while (damBlocksHeld(bot) < WET_BLOCKS_WANTED && dug < GATHER_MAX && Date.now() - began < GATHER_MS && Date.now() < ctx.deadline) {
    let best: { cell: Cell; d: number } | null = null;
    for (let dx = -3; dx <= 3; dx++) for (let dy = 0; dy <= 2; dy++) for (let dz = -3; dz <= 3; dz++) {
      const cell = { x: feet.x + dx, y: feet.y + dy, z: feet.z + dz };
      if (cell.x === feet.x && cell.z === feet.z) continue;
      const block = blockAt(bot, cell);
      if (!block || block.boundingBox !== 'block' || !ROCK.has(String(block.name))) continue;
      const d = eyeDistance(bot, cell);
      if (d > USE_REACH - 0.5 || (best && d >= best.d)) continue;
      if (wetFaces(bot, cell).length || lava(cell)) continue;
      best = { cell, d };
    }
    if (!best) break;
    const out = await dig(ctx, { at: [best.cell], collect: true });
    if (!out.ok) break;
    dug++;
  }
  return { dug, held: damBlocksHeld(bot) };
}
