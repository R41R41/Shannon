import { BodyMap } from '../execution/motorHosts.js';
import { endermanAngry } from './huntEnderman.js';

/**
 * The angry endermen the hunt has left (11/30, run 8a, fourth and sixth tries). Both times an angry one given up on (it did not come to the roof) stayed behind when the hunt walked to a
 * group, came to the body on the rim of a shaft with lava under it and the body went over. The walk to a group now knows of them: it keeps off the rims while one is about, and stops
 * for one that comes.
 *
 * "Left" is: angry now and within ANGRY_NEAR_M of the body, or noted by the hunt (an angry one that did not come: noteStuckAngry) and still seen. One that was angry when last seen and is
 * not in the entity list any more (out of the loaded ground, or gone to another place by a teleport) counts for ANGRY_FRESH_MS after that, since it comes back by a teleport as it went; one
 * that died (entityDead) or is no longer angry when seen is dropped at once, and a walk is never held for an old one for ever.
 * When it is not known (an entity that cannot be read), the angry one is counted: the cost of counting one that is not there is a walk that keeps off the rims for a minute, the cost of
 * missing one is the fourth and sixth tries' death.
 */
export const ANGRY_NEAR_M = 48, ANGRY_FRESH_MS = 60_000;

interface Seen { at: number; dimension: string; /** How it was last counted: 'angry' (the flag read now), 'noted' (the hunt's note) or 'unread' (angry by default: the entity could not be read). */ why: 'angry' | 'noted' | 'unread' }
/**
 * Ones that died (entityDead) stay out for DEAD_KEEP_MS even while the list still holds them: the entity shows its flags through the death animation (about a second, health not
 * always read as 0) and it is gone from the list only after, so the look just after a kill put it back in the memory and a walk was kept off the rims for the minute after it
 * (12/1, run 8a, eighth try: 8 of the 9 walks that ended "the rim" began within 60 s of a kill, the first four with no angry one left but the one just killed).
 */
const DEAD_KEEP_MS = 10 * 60_000;
const memory = new BodyMap<{ seen: Map<number, Seen>; dead: Map<number, number>; listening: boolean; dimension: string }>();
const dimensionOf = (bot: any): string => { try { return String(bot?.game?.dimension ?? ''); } catch { return ''; } };

function stateOf(bot: any): { seen: Map<number, Seen>; dead: Map<number, number>; listening: boolean; dimension: string } {
  let state = memory.get(bot);
  const dimension = dimensionOf(bot);
  if (!state || state.dimension !== dimension) { state = { seen: new Map(), dead: new Map(), listening: state?.listening ?? false, dimension }; memory.set(bot, state); }
  if (!state.listening && typeof bot?.on === 'function') {
    state.listening = true;
    // A kill (or any death) ends the note: the body's own list drops the entity a moment later, but not at once.
    try { bot.on('entityDead', (entity: any) => { const now = memory.get(bot); if (now && typeof entity?.id === 'number') { now.seen.delete(entity.id); now.dead.set(entity.id, Date.now()); } }); } catch { /* the entity list is read as well */ }
  }
  return state;
}

/** The hunt notes this one as angry now (an angry one that did not come). */
export function rememberAngry(bot: any, id: number, now = Date.now()): void {
  const state = stateOf(bot);
  if (state.dead.has(id)) return;
  state.seen.set(id, { at: now, dimension: dimensionOf(bot), why: 'noted' });
}

/** The hunt knows this one is dead (a kill it counted): it is no angry one left, whether or not the entity list has dropped it yet. */
export function forgetAngry(bot: any, id: number, now = Date.now()): void {
  const state = stateOf(bot);
  state.seen.delete(id);
  state.dead.set(id, now);
}

export interface AngryOne { id: number; /** Metres from the body now; null when it is not in the entity list (last seen angry). */ distance: number | null; /** Why it is counted (see Seen.why); 'remembered' is one not in the list now (seen angry within ANGRY_FRESH_MS). */ why: 'angry' | 'noted' | 'unread' | 'remembered'; /** Seconds since it was last seen angry or noted. */ ageS: number }

/** One line for the log: how many are left, and for each its number, distance, the reason it is counted and how long ago it was last seen angry. */
export function angryLeftWords(list: AngryOne[]): string {
  const reasons = { angry: '今怒っている', noted: '狩りが覚えている（近づかなかった相手）', unread: '怒りが読めない', remembered: '見えなくなったが 1 分以内に怒っていた' };
  return list.slice(0, 4).map(one => `#${one.id}（${one.distance === null ? '見えない' : `${Math.round(one.distance)}m`}・${reasons[one.why]}・${Math.round(one.ageS)} 秒前）`).join('、') + (list.length > 4 ? ` ほか ${list.length - 4} 体` : '');
}

/** The angry endermen the hunt has left, the nearest first (see above). */
export function angryLeft(bot: any, now = Date.now()): AngryOne[] {
  const me = bot?.entity?.position;
  if (!me) return [];
  const state = stateOf(bot);
  const found: AngryOne[] = [];
  const present = new Set<number>();
  for (const entity of Object.values(bot.entities ?? {}) as any[]) {
    if (!entity || entity === bot.entity || entity.name !== 'enderman' || !entity.position || typeof entity.id !== 'number') continue;
    present.add(entity.id);
    if (state.dead.has(entity.id)) { state.seen.delete(entity.id); continue; }
    if (entity.isValid === false || Number(entity.health) <= 0) { state.seen.delete(entity.id); continue; }
    let angry = true, why: 'angry' | 'unread' = 'angry';
    try { angry = endermanAngry(bot.registry, entity); } catch { angry = true; why = 'unread'; }
    if (!angry) { state.seen.delete(entity.id); continue; }
    state.seen.set(entity.id, { at: now, dimension: state.dimension, why });
    const distance = entity.position.distanceTo(me);
    if (distance <= ANGRY_NEAR_M) found.push({ id: entity.id, distance, why, ageS: 0 });
  }
  for (const [id, at] of state.dead) if (now - at > DEAD_KEEP_MS) state.dead.delete(id);
  for (const [id, seen] of state.seen) {
    if (present.has(id)) continue;
    if (now - seen.at > ANGRY_FRESH_MS) { state.seen.delete(id); continue; }
    found.push({ id, distance: null, why: seen.why === 'noted' ? 'noted' : 'remembered', ageS: (now - seen.at) / 1000 });
  }
  return found.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
}

/**
 * A walk's look for an angry one that comes: the nearest within COMES_NEAR_M that has closed in by COMES_CLOSING_M since it was first seen within COMES_WINDOW_MS ago, or is
 * within COMES_CLOSE_M. Why not the distance alone: one that cannot come (it stands in a hollow 5 below, held at a roof it could not climb) stays at the same distance for minutes and
 * would stop every walk.
 * One `passOver` names (fought again and again with no blow landed, fight.ts noHitPass) is not told for closing in from farther than COMES_CLOSE_M (12/1, run 8a, eighth try: the walk
 * stopped for #1093 at 5, 12 and 10 m, and none of the roofs built for it led to a blow). Within COMES_CLOSE_M it is told as any other: from there it strikes, and a blow beside lava is
 * what the two deaths were (the fourth and the sixth try).
 * Why COMES_NEAR_M is 12: the one at the sixth try's death crossed 2.4 m in 0.23 s (about 10 m/s, the log's own times), and the body needs about a second from the stop to a safe
 * stand (the next look is 150 ms off; a step or two). 4 m, where the rim's own hand starts, was too late.
 */
export const COMES_NEAR_M = 12, COMES_CLOSE_M = 4, COMES_CLOSING_M = 1, COMES_WINDOW_MS = 1500;
export function angryComing(passOver: (id: number) => boolean = () => false): { check(bot: any, now?: number): AngryOne | null } {
  const samples = new Map<number, Array<{ at: number; distance: number }>>();
  // One within COMES_CLOSE_M when the walk began (an angry one left right by, a roof's stuck one) is told only when it closes in, until it has been seen farther than that once: the 4 m
  // rule would stop each walk at its first look and the hunt would fight it for 20 s again and again. One that appears within 4 m later (a teleport) is told at once.
  const close = new Set<number>();
  let first = true;
  return {
    check(bot: any, now = Date.now()): AngryOne | null {
      let best: AngryOne | null = null;
      const all = angryLeft(bot, now);
      if (first) { first = false; for (const one of all) if (one.distance !== null && one.distance <= COMES_CLOSE_M) close.add(one.id); }
      for (const one of all) {
        if (one.distance === null) continue;
        if (close.has(one.id) && one.distance > COMES_CLOSE_M) close.delete(one.id);
        const list = (samples.get(one.id) ?? []).filter(sample => now - sample.at <= COMES_WINDOW_MS);
        list.push({ at: now, distance: one.distance });
        samples.set(one.id, list);
        if (one.distance > COMES_NEAR_M) continue;
        const earliest = list[0];
        const closing = earliest.distance - one.distance >= COMES_CLOSING_M && now - earliest.at >= 200 && !(one.distance > COMES_CLOSE_M && passOver(one.id));
        if ((closing || (one.distance <= COMES_CLOSE_M && !close.has(one.id))) && (!best || one.distance < (best.distance ?? Infinity))) best = one;
      }
      return best;
    },
  };
}
