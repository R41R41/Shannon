import { Vec3 } from 'vec3';
import { bodyReader, feetCell, type BlockReader, type Cell } from './localMap.js';
import { isLava, isWater, passable, standable } from './walkRules.js';
import { scanLoadedBlocks } from './loadedBlockScan.js';
import { spawnerKind } from './mapMarks.js';

/**
 * Breaking the silverfish spawner of a stronghold's portal room, by the body (11/30; the 11/29 End run: the head asked six times, and no hand ever reached the spawner's block: the body's own
 * reflex laid a cobblestone over it, and the reflexes and the head's watch cut the hand in 0.1 to 0.2 s each time). What it is, where to stand, and whether it should start by itself.
 * The walk to the stand is drawn here, cell by cell, over ground that is neither the frames' ring nor beside lava: the body is never sent over the ring (the 11/29 death: standing on the
 * ring, bitten and pushed into the lava inside it).
 */
export const BREAK_FRAME_M = 16;
export const BREAK_SPAWNER_M = 12;
/** Under this health the body does not start (and a hand that runs is let go): the floor's own reflexes have it. */
export const BREAK_HEALTH = 8;
/** The stand is within this many metres of the spawner's middle (the eye to the middle: the hand reaches about 4.5). */
export const BREAK_STAND_M = 3.5;
export const BREAK_SECONDS = 6;
const SEARCH_RADIUS = 14;
const SEARCH_NODES = 900;
const SIGHT_STEP = 0.25;
const HURTING = new Set(['lava', 'fire', 'soul_fire', 'magma_block', 'cactus', 'campfire', 'soul_campfire', 'sweet_berry_bush', 'wither_rose', 'powder_snow', 'cobweb']);

type Body = {
  entity?: { position: Vec3; onGround?: boolean; isInWater?: boolean; isInLava?: boolean } | null; health?: number; game?: { dimension?: unknown };
  entities?: Record<string, any>; registry: any; world: any; blockAt?(position: Vec3, extraInfos?: boolean): any;
};

export const inOverworld = (bot: { game?: { dimension?: unknown } }): boolean => String(bot.game?.dimension ?? 'overworld').includes('overworld');

const nearCache = new WeakMap<object, { at: number; within: number; from: string; found: Cell | null }>();
const NEAR_CACHE_MS = 800;
/** The nearest silverfish spawner within `within` metres in the loaded chunks (the block entity says what it spawns; with no word, silverfish seen beside it count), or null. Read again after 0.8 s. */
export function silverfishSpawnerNear(bot: Body, within = BREAK_SPAWNER_M): Cell | null {
  const at = bot.entity?.position; if (!at) return null;
  const from = `${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)}`, held = nearCache.get(bot);
  if (held && held.within === within && held.from === from && Date.now() - held.at < NEAR_CACHE_MS) return held.found;
  const found = silverfishSpawnerScan(bot, within);
  nearCache.set(bot, { at: Date.now(), within, from, found });
  return found;
}
function silverfishSpawnerScan(bot: Body, within: number): Cell | null {
  const at = bot.entity!.position;
  let scan: ReturnType<typeof scanLoadedBlocks>;
  try { scan = scanLoadedBlocks(bot as never, ['spawner'], { maxHits: 6, maxDistance: within }); } catch { return null; }
  for (const hit of scan.hits) {
    const cell = { x: hit.position.x, y: hit.position.y, z: hit.position.z };
    if (Math.hypot(cell.x + 0.5 - at.x, cell.y + 0.5 - at.y, cell.z + 0.5 - at.z) > within) continue;
    let kind = '';
    try { kind = spawnerKind(bot as never, hit.position); } catch { kind = ''; }
    if (/silverfish/u.test(kind)) return cell;
  }
  return null;
}

/** The portal frames within `within` metres of the body (nearest first, at most 32). */
export function framesWithin(bot: Body, within = BREAK_FRAME_M): Cell[] {
  const at = bot.entity?.position; if (!at) return [];
  try {
    return scanLoadedBlocks(bot as never, ['end_portal_frame'], { maxHits: 32, maxDistance: within }).hits
      .filter(hit => hit.position.distanceTo(at) <= within).map(hit => ({ x: hit.position.x, y: hit.position.y, z: hit.position.z }));
  } catch { return []; }
}

/**
 * Whether the body starts the break by itself now: the overworld, a portal frame within BREAK_FRAME_M, a silverfish spawner within BREAK_SPAWNER_M, health at BREAK_HEALTH or more, and the body
 * on the ground and not in water or lava. Returns the spawner and the frames, or null.
 */
export function breakWanted(bot: Body): { spawner: Cell; frames: Cell[] } | null {
  const body = bot.entity;
  if (!body?.position || !inOverworld(bot) || (bot.health ?? 20) < BREAK_HEALTH || body.isInWater || body.isInLava || body.onGround !== true) return null;
  const frames = framesWithin(bot);
  if (!frames.length) return null;
  const spawner = silverfishSpawnerNear(bot);
  return spawner ? { spawner, frames } : null;
}

const at = (cell: Cell) => `(${cell.x},${cell.y},${cell.z})`;
const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
const nameOf = (read: BlockReader, x: number, y: number, z: number) => read(x, y, z)?.name ?? '';

/** Lava (or a hurting block) at the cell, or lava in any of the four cells beside it at the feet's level or one under or over. */
function unsafeRun(read: BlockReader, x: number, y: number, z: number): boolean {
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    for (let dy = -1; dy <= 1; dy++) if (isLava(read(x + dx, y + dy, z + dz))) return true;
  }
  return HURTING.has(nameOf(read, x, y, z)) || HURTING.has(nameOf(read, x, y + 1, z)) || HURTING.has(nameOf(read, x, y - 1, z));
}
const onRing = (read: BlockReader, x: number, y: number, z: number) => /^end_portal/u.test(nameOf(read, x, y - 1, z)) || /^end_portal/u.test(nameOf(read, x, y, z));
/** The stricter rule for the cell the body digs from: nothing hurting in the 3×3 round it from one under to two over, nothing over the head that falls, water or lava on neither the feet nor the head. */
function safeStand(read: BlockReader, x: number, y: number, z: number): boolean {
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 2; dy++) {
    const block = read(x + dx, y + dy, z + dz);
    if (isLava(block) || HURTING.has(block?.name ?? '')) return false;
  }
  return !isWater(read(x, y, z)) && !isWater(read(x, y + 1, z)) && !isWater(read(x, y + 2, z)) && !['gravel', 'sand'].includes(nameOf(read, x, y + 2, z));
}

/** Whether a line from the eye at the cell to the spawner's middle crosses no block that stops it (the spawner's own cell does not). */
function sightClear(read: BlockReader, stand: Cell, spawner: Cell): boolean {
  const from = new Vec3(stand.x + 0.5, stand.y + 1.62, stand.z + 0.5), to = new Vec3(spawner.x + 0.5, spawner.y + 0.5, spawner.z + 0.5);
  const length = from.distanceTo(to);
  for (let travelled = SIGHT_STEP; travelled < length; travelled += SIGHT_STEP) {
    const t = travelled / length;
    const x = Math.floor(from.x + (to.x - from.x) * t), y = Math.floor(from.y + (to.y - from.y) * t), z = Math.floor(from.z + (to.z - from.z) * t);
    if (x === spawner.x && y === spawner.y && z === spawner.z) return true;
    if (!passable(read(x, y, z))) return false;
  }
  return true;
}

export interface StandPlan { stand: Cell; path: Cell[]; sight: boolean; frameDistance: number; words: string }

/**
 * Where to stand to break the spawner, and the cells to walk there. The cells walked are found here (a search over standable cells from the feet, one step across, up one or down one or two), and
 * leave out any cell whose floor is a frame or the portal, any beside lava or a hurting block. The stand: within BREAK_STAND_M of the spawner's middle, `safeStand`, and of those the one that is
 * clear to see the spawner, far from the frames' ring, and near (the order of the score below). Null with the reason when there is none.
 */
export function planStand(bot: Body, spawner: Cell, frames: Cell[]): { plan: StandPlan | null; why: string } {
  const read = bodyReader(bot as never), feet = feetCell(bot as never);
  if (!feet) return { plan: null, why: '体の位置が分からない' };
  const middle = new Vec3(spawner.x + 0.5, spawner.y + 0.5, spawner.z + 0.5);
  const seen = new Map<string, { cell: Cell; from: string | null; steps: number }>();
  seen.set(key(feet.x, feet.y, feet.z), { cell: feet, from: null, steps: 0 });
  const queue: Cell[] = [feet];
  const candidates: Array<{ cell: Cell; score: number; sight: boolean; frameDistance: number }> = [];
  const frameDistanceOf = (cell: Cell) => frames.length ? Math.min(...frames.map(frame => Math.hypot(frame.x - cell.x, frame.z - cell.z))) : 0;
  for (let head = 0; head < queue.length && seen.size < SEARCH_NODES; head++) {
    const cell = queue[head], steps = seen.get(key(cell.x, cell.y, cell.z))!.steps;
    const eye = new Vec3(cell.x + 0.5, cell.y + 1.62, cell.z + 0.5);
    if (eye.distanceTo(middle) <= BREAK_STAND_M && safeStand(read, cell.x, cell.y, cell.z) && !onRing(read, cell.x, cell.y, cell.z)) {
      const sight = sightClear(read, cell, spawner), frameDistance = frameDistanceOf(cell);
      candidates.push({ cell, sight, frameDistance, score: frameDistance + (sight ? 6 : 0) - eye.distanceTo(middle) * 0.4 - steps * 0.15 });
    }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const x = cell.x + dx, z = cell.z + dz;
      if (Math.hypot(x - spawner.x, z - spawner.z) > SEARCH_RADIUS) continue;
      for (const dy of [0, 1, -1, -2]) {
        const y = cell.y + dy;
        if (seen.has(key(x, y, z))) continue;
        // One up needs room over the head; a drop needs the cells down the side open.
        if (dy === 1 && !passable(read(cell.x, cell.y + 2, cell.z))) continue;
        if (dy < 0 && !(passable(read(x, cell.y, z)) && passable(read(x, cell.y + 1, z)))) continue;
        if (!standable(read, x, y, z) || onRing(read, x, y, z) || unsafeRun(read, x, y, z)) continue;
        seen.set(key(x, y, z), { cell: { x, y, z }, from: key(cell.x, cell.y, cell.z), steps: steps + 1 });
        queue.push({ x, y, z });
        break;
      }
    }
  }
  if (!candidates.length) return { plan: null, why: `スポナー ${at(spawner)} から ${BREAK_STAND_M} ブロック以内に、枠の輪にも溶岩にも寄らずに歩いて行ける安全な立ち位置が無い` };
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  const path: Cell[] = [];
  for (let k: string | null = key(best.cell.x, best.cell.y, best.cell.z); k;) {
    const node = seen.get(k)!;
    if (node.from) path.unshift(node.cell);
    k = node.from;
  }
  const eyeDistance = new Vec3(best.cell.x + 0.5, best.cell.y + 1.62, best.cell.z + 0.5).distanceTo(middle);
  return { plan: { stand: best.cell, path, sight: best.sight, frameDistance: Math.round(best.frameDistance * 10) / 10,
    words: `立ち位置 ${at(best.cell)}（スポナーまで ${eyeDistance.toFixed(1)}m、${best.sight ? '視線が通る' : '間のブロックは先に掘る'}、枠から ${Math.round(best.frameDistance * 10) / 10}m）` }, why: '' };
}
