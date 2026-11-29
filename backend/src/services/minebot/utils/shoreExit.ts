import { Vec3 } from 'vec3';

/**
 * 11/30 (the 11/29 shoot, 18:55:54 to 59): a 54 m swim ended well, and then the last 3 m to the bank took 5 s: the heading (yaw) turned back and forth between 0 and pi as the route search took the body
 * over from the face swim, and the run key dropped. From the water, 4 m or less from a dry place across and not much higher or lower, the body now keeps its heading at that place (forward and jump, no sprint:
 * the push up the bank is a jump) until it is out of the water, steering from where it is each pulse. Only a straight line of water and then a floor, nothing hurtful beside it. Else the route search's.
 */
export const SHORE_M = 4;
const DRY_OPEN = /^(?:air|cave_air|void_air|short_grass|tall_grass|grass|fern|snow)$/u;
const HARM = new Set(['lava', 'magma_block', 'cactus', 'fire', 'soul_fire', 'sweet_berry_bush', 'wither_rose']);

export interface ShoreControls { yaw: number; forward: boolean; jump: boolean; sneak: boolean; sprint: boolean }

export function shoreControls(bot: any, target: { x: number; y: number; z: number }, allowed: (x: number, y: number, z: number) => boolean = () => true): ShoreControls | null {
  const p = bot.entity?.position;
  if (!p || ![p.x, p.y, p.z, target.x, target.y, target.z].every(Number.isFinite)) return null;
  const nameAt = (x: number, y: number, z: number): string | null => { try { return bot.blockAt?.(new Vec3(x, y, z), false)?.name ?? null; } catch { return null; } };
  const dx = target.x - p.x, dz = target.z - p.z, dy = target.y - p.y;
  const across = Math.hypot(dx, dz);
  if (across > SHORE_M || across < 0.35 || dy > 2.2 || dy < -3) return null;
  const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
  // In the water now: the feet or the head cell.
  if (nameAt(fx, fy, fz) !== 'water' && nameAt(fx, fy + 1, fz) !== 'water') return null;
  // The line to the place: each 0.25 m, the cell is water at the feet's height, or a dry cell (feet and head open) with a floor under it within one cell up or down of the feet's height; nothing hurtful beside it.
  const steps = Math.ceil(across / 0.25);
  let landed = false;
  for (let i = 1; i <= steps; i++) {
    const x = Math.floor(p.x + (dx * i) / steps), z = Math.floor(p.z + (dz * i) / steps);
    let ok = false;
    for (const y of [fy, fy + 1, fy - 1]) {
      const feet = nameAt(x, y, z), head = nameAt(x, y + 1, z), floor = nameAt(x, y - 1, z);
      if (feet === null || head === null) return null;
      const dry = DRY_OPEN.test(feet) && DRY_OPEN.test(head) && floor !== null && !DRY_OPEN.test(floor) && floor !== 'water' && !HARM.has(floor);
      if ((feet === 'water' && (head === 'water' || DRY_OPEN.test(head))) || dry) {
        if (!allowed(x, y, z)) return null;
        for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) if (HARM.has(nameAt(x + ox, y, z + oz) ?? '')) return null;
        if (dry) landed = true;
        ok = true;
        break;
      }
    }
    if (!ok) return null;
  }
  if (!landed) return null;
  return { yaw: Math.atan2(-dx, -dz), forward: true, jump: true, sneak: false, sprint: false };
}
