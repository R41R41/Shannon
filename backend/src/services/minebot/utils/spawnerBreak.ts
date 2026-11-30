import { Vec3 } from 'vec3';
import { bodyReader, feetCell, type BlockReader, type Cell } from './localMap.js';
import { isLava, isWater, passable, standable } from './walkRules.js';
import { scanLoadedBlocks } from './loadedBlockScan.js';
import { spawnerKind } from './mapMarks.js';
import { digMsWithBestTool } from './bestToolDigTime.js';
import { recentHitsOf } from './hitRecord.js';
import { nativeActionHost } from '../execution/ActionExecution.js';
import { isThreatEntity } from './hostileMobHints.js';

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
/** The walk to the stand is not counted in the dig's seconds (L1): the hand and the body's own start allow this much for it besides. */
export const BREAK_WALK_MS = 4000;
/** The body starts by itself only when the dig takes at most this many seconds with the best tool it carries (bare hands: about 7.5 s, which a 6 s hold cannot finish). */
export const BREAK_AUTO_DIG_S = 5;
/** What a silverfish spawner's room is full of: the creatures that bite the body there and do not change what the hand does (the reflexes are not held back for others). */
const ROOM_MOBS = new Set(['silverfish', 'endermite']);
/** Another creature is this near (metres), or has struck the body within OTHER_STRUCK_MS: the reflexes against it go first, and the break waits (F2). */
export const OTHER_ENEMY_M = 6;
export const OTHER_STRUCK_MS = 2500;
const SEARCH_RADIUS = 14;
const SEARCH_NODES = 900;
const SIGHT_STEP = 0.25;
const HURTING = new Set(['lava', 'fire', 'soul_fire', 'magma_block', 'cactus', 'campfire', 'soul_campfire', 'sweet_berry_bush', 'wither_rose', 'powder_snow', 'cobweb']);

type Body = {
  entity?: { position: Vec3; onGround?: boolean; isInWater?: boolean; isInLava?: boolean } | null; health?: number; game?: { dimension?: unknown };
  entities?: Record<string, any>; registry: any; world: any; blockAt?(position: Vec3, extraInfos?: boolean): any;
};

export const inOverworld = (bot: { game?: { dimension?: unknown } }): boolean => String(bot.game?.dimension ?? 'overworld').includes('overworld');

const nearCache = new WeakMap<object, Map<number, { at: number; from: string; found: Cell | null }>>();
const NEAR_CACHE_MS = 800;
/** The nearest silverfish spawner within `within` metres in the loaded chunks (the block entity says what it spawns; with no word, silverfish seen beside it count), or null. Read again after 0.8 s. */
export function silverfishSpawnerNear(bot: Body, within = BREAK_SPAWNER_M): Cell | null {
  const at = bot.entity?.position; if (!at) return null;
  // L4: one slot for each `within` (the reflexes ask 12 and 16, the act 10: one slot overwritten by each turn made every look a full scan).
  const from = `${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)}`;
  let slots = nearCache.get(bot);
  if (!slots) nearCache.set(bot, slots = new Map());
  const held = slots.get(within);
  if (held && held.from === from && Date.now() - held.at < NEAR_CACHE_MS) return held.found;
  const found = silverfishSpawnerScan(bot, within);
  slots.set(within, { at: Date.now(), from, found });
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
 * What the spawner at `cell` spawns, as far as it can be read (F1): 'silverfish' (the block entity says so, or only silverfish stand beside it), 'other' (another kind: a blaze's, a zombie's: breaking it
 * costs what it gives, as a blaze spawner's rods), or 'unknown' (nothing is loaded to read, nothing is beside it).
 */
export function spawnerSpawns(bot: Body, cell: Cell): 'silverfish' | 'other' | 'unknown' {
  let kind = '';
  try { kind = spawnerKind(bot as never, new Vec3(cell.x, cell.y, cell.z)); } catch { kind = ''; }
  const named = /^湧く: (.+)$/u.exec(kind);
  if (named) return named[1] === 'silverfish' ? 'silverfish' : 'other';
  const beside = /^近くに (.+)$/u.exec(kind)?.[1]?.split('・') ?? [];
  if (beside.length && beside.every(name => name === 'silverfish')) return 'silverfish';
  return beside.length ? 'other' : 'unknown';
}
/**
 * Whether the hand `break_spawner` (or a `dig`) may treat the spawner at `cell` as the portal room's: its kind reads silverfish; or it cannot be read and the body is in the overworld with a portal frame within
 * 24 m. Never one that reads another kind (a blaze spawner's rods are what the Nether run needs).
 */
export function mayBreakSpawner(bot: Body, cell: Cell): boolean {
  const kind = spawnerSpawns(bot, cell);
  if (kind === 'silverfish') return true;
  return kind === 'unknown' && inOverworld(bot) && framesWithin(bot, 24).length > 0;
}
/** Seconds the best tool carried takes for the spawner's block (0: not known: a block that cannot say). */
export function spawnerDigSeconds(bot: Body, cell: Cell): number {
  try { return digMsWithBestTool(bot as never, bot.blockAt?.(new Vec3(cell.x, cell.y, cell.z))) / 1000; } catch { return 0; }
}
/**
 * F2: a creature that is not the room's own (not a silverfish or an endermite) is within OTHER_ENEMY_M and a threat, or has struck the body within OTHER_STRUCK_MS: the reflexes against it go first, the break
 * is not started and one that runs yields (and is not counted as given up). Names it, or null.
 */
export function otherEnemyBreaking(bot: Body, now = Date.now()): string | null {
  const at = bot.entity?.position; if (!at) return null;
  try {
    for (const hit of recentHitsOf(nativeActionHost(bot as object))) {
      if (hit.attackerId === null || ROOM_MOBS.has(hit.attackerType) || Math.abs(Date.now() - Date.parse(hit.at)) > OTHER_STRUCK_MS) continue;
      return `${hit.attackerType} に打たれた`;
    }
  } catch { /* no record: only the creatures near count */ }
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity?.position || entity === bot.entity || entity.isValid === false) continue;
    const name = String(entity.name ?? '').toLowerCase();
    if (!name || ROOM_MOBS.has(name) || !isThreatEntity({ name, type: entity.type, metadata: entity.metadata }, bot.registry?.entitiesByName?.[name]?.type, now, bot as never)) continue;
    try { if (at.distanceTo(entity.position) <= OTHER_ENEMY_M) return `${name} が ${Math.round(at.distanceTo(entity.position) * 10) / 10}m に居る`; } catch { /* unmeasurable */ }
  }
  return null;
}

/**
 * Whether the body starts the break by itself now: the overworld, a portal frame within BREAK_FRAME_M, a silverfish spawner within BREAK_SPAWNER_M, health at BREAK_HEALTH or more, and the body
 * on the ground and not in water or lava. Returns the spawner and the frames, or null.
 */
export function breakWanted(bot: Body, above = BREAK_HEALTH - 1e-6): { spawner: Cell; frames: Cell[] } | null {
  const body = bot.entity;
  // F2: above the flee's line (`above`), not just 8; with another kind of enemy near the reflexes against it go first.
  if (!body?.position || !inOverworld(bot) || (bot.health ?? 20) < BREAK_HEALTH || (bot.health ?? 20) <= above || body.isInWater || body.isInLava || body.onGround !== true) return null;
  if (otherEnemyBreaking(bot)) return null;
  // Beside lava the hands at a rim come first; the body starts when its feet are away from it.
  if (pushedToLava(bot)) return null;
  const frames = framesWithin(bot);
  // With the portal lit the way on is through it: a hand that goes there is not cut for the spawner.
  if (!frames.length || portalLit(bot)) return null;
  const spawner = silverfishSpawnerNear(bot);
  if (!spawner) return null;
  // L1: bare hands (about 7.5 s) cannot finish in the hold: the body does not start by itself then (the head's own hand may, with more seconds).
  const seconds = spawnerDigSeconds(bot, spawner);
  if (seconds > BREAK_AUTO_DIG_S) return null;
  return { spawner, frames };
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
/**
 * The feet are beside lava (or on a hurting block). The stand and the way to it never are, so while the spawner is broken this says the bites have pushed the body there (about half a block each; the
 * 11/29 death: six bites in 5.6 s, all east, into the lava): the break gives way to the hands at a rim.
 */
export function pushedToLava(bot: Body): boolean {
  try {
    const feet = feetCell(bot as never);
    return !!feet && unsafeRun(bodyReader(bot as never), feet.x, feet.y, feet.z);
  } catch { return false; }
}
/** The end portal is lit: its blocks are loaded within BREAK_FRAME_M. */
export function portalLit(bot: Body): boolean {
  try { return scanLoadedBlocks(bot as never, ['end_portal'], { maxHits: 1, maxDistance: BREAK_FRAME_M }).hits.length > 0; } catch { return false; }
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
    const node: { cell: Cell; from: string | null; steps: number } = seen.get(k)!;
    if (node.from) path.unshift(node.cell);
    k = node.from;
  }
  const eyeDistance = new Vec3(best.cell.x + 0.5, best.cell.y + 1.62, best.cell.z + 0.5).distanceTo(middle);
  return { plan: { stand: best.cell, path, sight: best.sight, frameDistance: Math.round(best.frameDistance * 10) / 10,
    words: `立ち位置 ${at(best.cell)}（スポナーまで ${eyeDistance.toFixed(1)}m、${best.sight ? '視線が通る' : '間のブロックは先に掘る'}、枠から ${Math.round(best.frameDistance * 10) / 10}m）` }, why: '' };
}
