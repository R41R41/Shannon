import type { Vec3 } from 'vec3';
import { isThreat } from '../utils/floorReflexes.js';

/**
 * A walk to pick up drops is not a place to take blows (11/30, the 11/29 death by piglins: the walk to the drops of an enderman took 2.8 s, three blows of 3.7 landed, and no reflex
 * moved the body: no blow back, no step back). The pickup is let go of when, during the walk, the body is struck, or its health is under DROP_HEALTH with an enemy near,
 * or two enemies are near. The reflexes then have the body at once (nothing here holds it), and the drops left on the ground are kept for later (`leftDropsOf`).
 */
export const DROP_HEALTH = 15;
/** An enemy within this many metres counts as one that has the body in its sights while the body walks for drops. */
export const DROP_ENEMY_M = 10;
export const DROP_HURT = 1;

type Body = { health?: number; entity?: { position: Vec3 }; entities?: Record<string, any> };
export function enemiesNear(bot: Body, within = DROP_ENEMY_M): number {
  const at = bot.entity?.position; if (!at) return 0;
  let n = 0;
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || entity === bot.entity || !entity.position || entity.name === 'item') continue;
    if (entity.position.distanceTo(at) > within) continue;
    try { if (isThreat(bot as never, entity)) n++; } catch { /* an unreadable creature is not counted */ }
  }
  return n;
}

/** Why the pickup is let go of, in plain words, or null when it goes on. `startHealth` is the health when the pickup began. */
export function dropDangerWhy(bot: Body, startHealth: number): string | null {
  const health = Number(bot.health ?? 20);
  if (startHealth - health >= DROP_HURT) return `拾いに歩く間に打たれた（体力 ${Math.round(startHealth * 10) / 10} → ${Math.round(health * 10) / 10}）`;
  const enemies = enemiesNear(bot);
  if (enemies >= 2) return `${enemies} 体の敵に狙われている`;
  if (enemies >= 1 && health < DROP_HEALTH) return `体力が ${Math.round(health * 10) / 10} と低く、敵が近い`;
  return null;
}

export interface LeftDrop { x: number; y: number; z: number; name: string | null }
const left = new WeakMap<object, { at: number; why: string; drops: LeftDrop[] }>();
/** Remembers the drops let go of (and why), for the head to fetch after things have calmed down. */
export function rememberLeftDrops(bot: object, why: string, drops: LeftDrop[]): void { left.set(bot, { at: Date.now(), why, drops }); }
/** The drops the last pickup let go of, when it was within `maxAgeMs`. */
export function leftDropsOf(bot: object, maxAgeMs = 300_000): { at: number; why: string; drops: LeftDrop[] } | null {
  const held = left.get(bot);
  return held && Date.now() - held.at <= maxAgeMs ? held : null;
}
/** The words that say what was left, to put in the pickup's result (the places are whole blocks). */
export function leftDropsWords(held: { why: string; drops: LeftDrop[] }): string {
  const places = held.drops.slice(0, 4).map(drop => `${drop.name ?? '落とし物'} (${drop.x},${drop.y},${drop.z})`).join('、');
  return `落とし物の回収を途中でやめた（${held.why}）。残り ${held.drops.length} 個の場所: ${places}。落ち着いてから、その場所へ行って拾う`;
}

/** Whether a roof stands over the cell (a cell with a block two or three above it): the body returns to one when it lets the drops go. */
export function roofedAt(bot: { blockAt?: (position: Vec3) => { boundingBox?: string } | null }, at: Vec3): boolean {
  try {
    for (const rise of [2, 3]) { const block = bot.blockAt?.(at.offset(0, rise, 0)); if (block && block.boundingBox === 'block') return true; }
  } catch { /* unreadable */ }
  return false;
}
