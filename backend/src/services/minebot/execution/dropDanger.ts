import type { Vec3 } from 'vec3';
import { nativeActionHost } from './ActionExecution.js';
import { fleeHealthLimit, isThreat, losingFight } from '../utils/floorReflexes.js';
import { recentHitsOf } from '../utils/hitRecord.js';

/**
 * A walk to pick up drops is not a place to take blows (11/30, the 11/29 death by piglins: the walk to the drops of an enderman took 2.8 s, three blows of 3.7 landed, and no reflex
 * moved the body: no blow back, no step back). The pickup is let go of when, during the walk, enemies that are after the body are near and the fight against them cannot be won (the same count
 * as the engagement rule's: `losingFight`), or when the health is at or under the line the flee itself starts at (`fleeHealthLimit`: 8 to 12, higher after a fall of health) with an enemy
 * near or a creature's blow just taken (an arrow, a fireball). Low health alone is not a reason: with no food left it does not come back, and the drops are what is wanted (the meat of a hunt). The reflexes then have
 * the body at once (nothing here holds it), and the drops left on the ground are kept for later (`leftDropsOf`).
 * What it does not do (the fight review, F6): let go for one enemy that can be beaten, for a point of health lost, or for a health that is merely under 15: a pearl or a rod above the flee's line is picked up.
 */
/** An enemy within this many metres counts as one that is after the body while it walks for drops (a piglin covers it in about 1.4 s). */
export const DROP_ENEMY_M = 10;
/** A creature's blow this recent counts as an enemy that is after the body, though none is near (ms). */
export const DROP_STRUCK_MS = 3_000;

type Body = { health?: number; entity?: { position: Vec3 }; entities?: Record<string, any> };
/** The creatures that are a threat to the body within `within` metres (nearest first), as the engagement rule reads them. */
export function enemiesAround(bot: Body, within = DROP_ENEMY_M): Array<{ entity: any; distance: number }> {
  const at = bot.entity?.position; if (!at) return [];
  const out: Array<{ entity: any; distance: number }> = [];
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || entity === bot.entity || !entity.position || entity.name === 'item') continue;
    const distance = entity.position.distanceTo(at);
    if (distance > within) continue;
    try { if (isThreat(bot as never, entity)) out.push({ entity, distance }); } catch { /* an unreadable creature is not counted */ }
  }
  return out.sort((a, b) => a.distance - b.distance);
}
export function enemiesNear(bot: Body, within = DROP_ENEMY_M): number { return enemiesAround(bot, within).length; }

/** Why the pickup is let go of, in plain words, or null when it goes on. `startHealth` is the health when the pickup began (told in the words, not a reason on its own). */
export function dropDangerWhy(bot: Body, startHealth: number): string | null {
  const health = Number(bot.health ?? 20);
  const line = fleeHealthLimit(bot as never);
  const lost = startHealth - health > 0.05 ? `（拾い始めから ${Math.round((startHealth - health) * 10) / 10} 減った）` : '';
  const enemies = enemiesAround(bot);
  if (health <= line) {
    const struck = () => recentHitsOf(bot).some(hit => hit.attackerId !== null && Date.now() - Date.parse(hit.at) <= DROP_STRUCK_MS);
    const by = enemies.length ? `敵が ${enemies.length} 体近い` : struck() ? '打たれたばかり' : '';
    if (by) return `体力が ${Math.round(health * 10) / 10} と、逃げ始める線（${line}）以下で、${by}${lost}`;
  }
  if (!enemies.length) return null;
  const odds = losingFight(bot as never, enemies as never, true);
  return odds ? `襲ってくる敵が ${enemies.length} 体近く、${odds}${lost}` : null;
}

export interface LeftDrop { x: number; y: number; z: number; name: string | null }
/** Kept on the native body: each command has a motor port of its own, and a record on the port is gone with it. */
const left = new WeakMap<object, { at: number; why: string; drops: LeftDrop[] }>();
/** Remembers the drops let go of (and why), for the head to fetch after things have calmed down. */
export function rememberLeftDrops(bot: object, why: string, drops: LeftDrop[]): void { left.set(nativeActionHost(bot), { at: Date.now(), why, drops }); }
/** The drops the last pickup let go of, when it was within `maxAgeMs`. */
export function leftDropsOf(bot: object, maxAgeMs = 300_000): { at: number; why: string; drops: LeftDrop[] } | null {
  const held = left.get(nativeActionHost(bot));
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
