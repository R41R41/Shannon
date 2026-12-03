import type { Vec3 } from 'vec3';
import { bodyReader, type Cell } from '../localMap.js';
import { planLob, type LobPlan, type LobPoint, type SolidAt } from './lobShot.js';

/**
 * Lobbing an arrow over a wall onto one cell (the half that touches the body: lobShot.ts is the arithmetic). See lobShot.ts for what was
 * measured on 12/3 and why the draw and the arc are chosen as they are.
 *
 * The draw: a part draw's range moves by 4 to 5 blocks for one tick, so the release is timed on the SERVER's ticks, not by a wait. The
 * server tells the body its hand is in use (an entity_metadata of the body, key 8, bit 1) at the end of the tick that took the use, and
 * the release is processed in the tick the packet arrives in, so a release sent 50 x (n - 1) + 22 ms after that packet falls in the middle
 * of the gap before the n-th tick after it: the draw is n ticks and a jitter of 20 ms either way does not change it. (On the PC test
 * server: 29 of 30 draws of 11 ticks were 11 with this; counting the body's own physics ticks gave 18 of 30.)
 */
export const EYE_BELOW = 0.1;
export const EYE_HEIGHT = 1.62 - EYE_BELOW;
/** Where in the gap before a tick the release is sent after the ticks counted from the use's own packet (the gap is ~45 ms of the 50). */
export const RELEASE_PHASE_MS = 22;

export function solidReaderOf(bot: any): SolidAt {
  const read = bodyReader(bot);
  return (x, y, z) => { const block = read(x, y, z); return block ? block.solid === true : null; };
}

/** The point an arrow is aimed down on: the middle of a solid cell's open top face, else the middle of the cell. */
export function goalPointOf(bot: any, cell: Cell): LobPoint {
  const read = bodyReader(bot);
  const here = read(cell.x, cell.y, cell.z), above = read(cell.x, cell.y + 1, cell.z);
  const top = here?.solid === true && above?.solid !== true;
  return { x: cell.x + 0.5, y: top ? cell.y + 1 : cell.y + 0.5, z: cell.z + 0.5 };
}

export interface LobAim { plan: LobPlan; goal: LobPoint; cell: Cell; eyes: LobPoint; shift: { x: number; z: number } }

/** The best plan to bring an arrow down on `cell` from where the body stands (null when none does). */
export function lobAimFor(bot: any, cell: Cell, shift: { x: number; z: number } = { x: 0, z: 0 }): LobAim | null {
  const feet = bot.entity?.position as Vec3 | undefined;
  if (!feet) return null;
  const eyes: LobPoint = { x: feet.x, y: feet.y + EYE_HEIGHT, z: feet.z };
  const goal = goalPointOf(bot, cell);
  const best = planLob(eyes, goal, cell, solidReaderOf(bot), { shift })[0];
  return best ? { plan: best, goal, cell, eyes, shift } : null;
}

/** performance.now() when the server's metadata says the body's hand is in use (null when it does not within `timeoutMs`). Armed before the use is sent. */
export function useStartedAt(bot: any, timeoutMs = 300): Promise<number | null> {
  return new Promise(resolve => {
    const client = bot._client;
    if (!client?.on) { resolve(null); return; }
    let done = false;
    const finish = (at: number | null) => { if (done) return; done = true; clearTimeout(timer); client.removeListener('entity_metadata', onMeta); resolve(at); };
    const onMeta = (packet: any) => {
      if (packet?.entityId !== bot.entity?.id) return;
      if ((packet.metadata ?? []).some((entry: any) => entry?.key === 8 && typeof entry.value === 'number' && (entry.value & 1) === 1)) finish(performance.now());
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    client.on('entity_metadata', onMeta);
  });
}

/** Busy-waits the last few milliseconds up to `at` (performance.now()): a timer is only good to a few ms, and the window is ~45 wide. */
export function spinUntil(at: number): void {
  while (performance.now() < at) { /* the last few ms */ }
}

export interface ArrowLanding {
  /** Where the arrow's own entity ended (the server's position: it matched to 1e-4 on the test server). */
  x: number; y: number; z: number;
  /** The server told it was stopped (in a block); false when only the last known place could be read. */
  landed: boolean;
  /** performance.now() when the arrow was first seen (the end of the tick it was let go in), null when it never was. */
  spawnedAt: number | null;
}

/** Watches for the arrow that leaves the bow near `near`; `landing` resolves when the server says it has stopped, or at the timeout. */
export function watchArrow(bot: any, near: LobPoint): { landing(timeoutMs: number): Promise<ArrowLanding | null>; stop(): void } {
  const client = bot._client;
  let id: number | null = null, spawnedAt: number | null = null, finish: ((landed: boolean) => void) | null = null, stopped = false;
  const onSpawn = (entity: any) => {
    if (id !== null || !['arrow', 'spectral_arrow'].includes(String(entity?.name ?? '')) || !entity.position) return;
    if (Math.hypot(entity.position.x - near.x, entity.position.y - near.y, entity.position.z - near.z) > 5) return;
    id = entity.id; spawnedAt = performance.now();
  };
  const onMeta = (packet: any) => {
    if (id === null || packet?.entityId !== id) return;
    // The in-ground flag (key 10) comes after the move that puts the arrow where it stopped, in the same tick.
    if ((packet.metadata ?? []).some((entry: any) => entry?.key === 10 && entry.value === true)) finish?.(true);
  };
  bot.on?.('entitySpawn', onSpawn);
  client?.on?.('entity_metadata', onMeta);
  const stop = () => { if (stopped) return; stopped = true; bot.removeListener?.('entitySpawn', onSpawn); client?.removeListener?.('entity_metadata', onMeta); };
  const read = (landed: boolean): ArrowLanding | null => {
    const at = id === null ? null : bot.entities?.[id]?.position;
    return at ? { x: at.x, y: at.y, z: at.z, landed, spawnedAt } : null;
  };
  return {
    stop,
    landing: timeoutMs => new Promise(resolve => {
      const timer = setTimeout(() => { finish = null; stop(); resolve(read(false)); }, timeoutMs);
      finish = landed => { clearTimeout(timer); finish = null; stop(); resolve(read(landed)); };
    }),
  };
}

/**
 * What the shots before taught (the half of a human's correction that is not luck): each landing is compared with where the arrow was aimed.
 * One arrow tells little (the scatter is ~0.4 block), so the aim is moved only once two or more draws as planned agree on a lean larger
 * than the scatter explains (the lean's size over 2.2 x 0.45 / sqrt(count)): then the aim point is moved the other way by that lean.
 */
const SCATTER_PRIOR = 0.45, LEAN_SIGMAS = 2.2, SHIFT_MAX = 3, MEMORY_MS = 10 * 60_000;
interface LobMemory { key: string; at: number; errors: Array<{ x: number; z: number }>; shift: { x: number; z: number } }
const memories = new WeakMap<object, LobMemory>();

function memoryKey(eyes: LobPoint, cell: Cell): string {
  return `${Math.round(eyes.x * 4) / 4},${Math.round(eyes.y * 4) / 4},${Math.round(eyes.z * 4) / 4}>${cell.x},${cell.y},${cell.z}`;
}

export function shiftFor(bot: object, eyes: LobPoint, cell: Cell): { x: number; z: number } {
  const memory = memories.get(bot), key = memoryKey(eyes, cell);
  return memory && memory.key === key && Date.now() - memory.at < MEMORY_MS ? memory.shift : { x: 0, z: 0 };
}

export function forgetLob(bot: object): void { memories.delete(bot); }

/** One landing measured against the aim point (`aim` = the goal and the shift it was shot with). Returns the aim shift to use from now on. */
export function noteLobLanding(bot: object, aim: LobAim, landing: { x: number; z: number }, asPlanned: boolean): { x: number; z: number } {
  const key = memoryKey(aim.eyes, aim.cell);
  let memory = memories.get(bot);
  if (!memory || memory.key !== key || Date.now() - memory.at >= MEMORY_MS) memory = { key, at: Date.now(), errors: [], shift: { x: 0, z: 0 } };
  memory.at = Date.now();
  if (asPlanned) {
    memory.errors.push({ x: landing.x - (aim.goal.x + aim.shift.x), z: landing.z - (aim.goal.z + aim.shift.z) });
    if (memory.errors.length > 4) memory.errors.shift();
    const count = memory.errors.length;
    const lean = { x: memory.errors.reduce((s, e) => s + e.x, 0) / count, z: memory.errors.reduce((s, e) => s + e.z, 0) / count };
    const size = Math.hypot(lean.x, lean.z);
    if (count >= 2 && size > LEAN_SIGMAS * SCATTER_PRIOR / Math.sqrt(count)) {
      const k = Math.min(1, SHIFT_MAX / size);
      memory.shift = { x: -lean.x * k, z: -lean.z * k };
    }
  }
  memories.set(bot, memory);
  return memory.shift;
}

/** Whether a landing is inside the cell (the arrow rests a few hundredths short of the face it met, and above a top face). */
export function landedIn(cell: Cell, landing: { x: number; y: number; z: number }): boolean {
  return landing.x >= cell.x && landing.x < cell.x + 1 && landing.z >= cell.z && landing.z < cell.z + 1 && landing.y >= cell.y - 0.2 && landing.y <= cell.y + 1.3;
}
