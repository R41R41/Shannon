import { toldVelocity } from './toldVelocity.js';
import type { BlockReader } from './localMap.js';
import type { P3 } from './dragonParts.js';

/**
 * What the client sees of the End's dragon fight at its lightest (the dimension, the dragon's breath that lies, a fireball and its line). Kept apart from dragonState, which pulls in the
 * dragon's approach and so the whole walking stack: the route search's cloud rule (cloudZones) reads these and must not.
 */
type Bot = any;
export const isEnd = (bot: Bot): boolean => String(bot?.game?.dimension ?? '').replace(/^minecraft:/u, '') === 'the_end';

/** Where a field sits in an entity's metadata, from the game's data for this version (1.21.4 / 1.21.11: phase 16, beam_target 8, radius 8, particle 10). */
const FALLBACK: Record<string, number> = { 'ender_dragon.phase': 16, 'end_crystal.beam_target': 8, 'area_effect_cloud.radius': 8, 'area_effect_cloud.particle': 10 };
export function metaIndex(bot: Bot, entityName: string, key: string): number {
  const keys = bot?.registry?.entitiesByName?.[entityName]?.metadataKeys;
  const at = Array.isArray(keys) ? keys.indexOf(key) : -1;
  return at >= 0 ? at : FALLBACK[`${entityName}.${key}`] ?? -1;
}

const solid = (block: ReturnType<BlockReader>) => !!block && block.solid === true;

const isBreath = (bot: Bot, value: unknown): boolean => {
  const v = value as any;
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return /(^|:)dragon_breath$/u.test(v);
  if (typeof v === 'number') return v === bot?.registry?.particlesByName?.dragon_breath?.id;
  return [v.type, v.name, v.particle, v.type?.name].some(label => typeof label === 'string' && /(^|:)dragon_breath$/u.test(label));
};
export interface CloudView { id: number; position: P3; radius: number | null }
/** The dragon's breath that lies in the world now (area effect clouds of the dragon_breath particle). */
export function breathCloudsOf(bot: Bot): CloudView[] {
  const particle = metaIndex(bot, 'area_effect_cloud', 'particle'), radius = metaIndex(bot, 'area_effect_cloud', 'radius');
  const out: CloudView[] = [];
  for (const entity of Object.values(bot?.entities ?? {}) as any[]) {
    if (entity?.name !== 'area_effect_cloud' || !entity.position || !isBreath(bot, particle >= 0 ? entity.metadata?.[particle] : undefined)) continue;
    const r = radius >= 0 ? Number(entity.metadata?.[radius]) : Number.NaN;
    out.push({ id: entity.id, position: entity.position, radius: Number.isFinite(r) && r > 0 ? r : null });
  }
  return out;
}

/** A dragon's fireball: where it is and how it moves now (blocks a tick, the speed the server told: utils/toldVelocity). */
export interface FireballView { id: number; position: P3; velocity: P3 }
export function fireballsOf(bot: Bot): FireballView[] {
  const out: FireballView[] = [];
  for (const entity of Object.values(bot?.entities ?? {}) as any[]) {
    if (entity?.name !== 'dragon_fireball' || !entity.position) continue;
    const told = toldVelocity(bot, entity.id) ?? entity.velocity;
    if (!told || !(Math.hypot(told.x, told.y, told.z) > 1e-6)) continue;
    out.push({ id: entity.id, position: entity.position, velocity: told });
  }
  return out;
}

/** Where a fireball goes in the next ticks: it speeds (s + 0.1) * 0.95 a tick along its line, and stops at the first solid cell. */
export function fireballPath(read: BlockReader, ball: FireballView, ticks = 40): { points: P3[]; impact: P3 | null } {
  const speed0 = Math.hypot(ball.velocity.x, ball.velocity.y, ball.velocity.z);
  const dir = { x: ball.velocity.x / speed0, y: ball.velocity.y / speed0, z: ball.velocity.z / speed0 };
  const points: P3[] = [];
  let p = { x: ball.position.x, y: ball.position.y, z: ball.position.z }, speed = speed0;
  for (let tick = 0; tick < ticks; tick++) {
    for (let sub = 1; sub <= 3; sub++) {
      const q = { x: p.x + dir.x * speed * sub / 3, y: p.y + dir.y * speed * sub / 3, z: p.z + dir.z * speed * sub / 3 };
      if (solid(read(Math.floor(q.x), Math.floor(q.y), Math.floor(q.z)))) return { points, impact: q };
    }
    p = { x: p.x + dir.x * speed, y: p.y + dir.y * speed, z: p.z + dir.z * speed };
    points.push(p);
    speed = (speed + 0.1) * 0.95;
  }
  return { points, impact: null };
}
