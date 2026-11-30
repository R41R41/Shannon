import { BED_CARRY_NOTE, BED_OLD_RESPAWN_NOTE, KEPT_RESPAWN_NOTES, RESPAWN_NOTE } from './bedNotes.js';

/**
 * 11/30: the beds the body left standing (utils/bedKeep), read back from the place memory so that a night is slept in one of them instead of a new bed being set down
 * (the reviewer's point 2: a bed was left every night within 64 m of the gate and the pack lost one a night, while the end fight wants about ten), and so that the one
 * before the respawn point is taken up when it can be at once.
 *
 * How far a kept bed is walked to (REUSE_BED_M): the sleep hand has 45 s, and the set-down, the sleep and the wake take about 20 of them, so the walk has 15 s
 * (KEPT_WALK_MS). At a walk of 4.3 m/s with the turns of a path (a third more than the straight line) that is about 45 m; 40 keeps a margin, and it is also less than a minute of
 * night in the open (zombies come to the body in the dark). A bed farther than that is not walked to: a new one is set down as before, and it is left standing too.
 */
export const REUSE_BED_M = 40;
export const KEPT_WALK_MS = 15_000;
/** The old bed that is taken up after a new one is left: how far from the new one, and how long the walks and the digs may take together (the hand's time is nearly spent). */
export const RETAKE_OLD_BED_M = 16;
export const RETAKE_BUDGET_MS = 10_000;

export interface RememberedBed { position: { x: number; y: number; z: number }; keep?: string; note?: string; distance?: number }
interface MemoryHost {
  entity?: { position?: { x: number; y: number; z: number } };
  placeMemory?: { recall?(kind?: string, limit?: number): RememberedBed[] };
}
const dist3 = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function beds(bot: unknown): RememberedBed[] {
  try { return (bot as MemoryHost).placeMemory?.recall?.('bed', 80) ?? []; } catch { return []; }
}
/** The notes of a bed this body set down and left: the point on purpose, the one before it, one left only because it could not be taken, or the point the server named (a bed the head set and used). */
const isOwnNote = (note: string | undefined) => !!note && (KEPT_RESPAWN_NOTES.includes(note) || note === BED_OLD_RESPAWN_NOTE || note === BED_CARRY_NOTE || note === RESPAWN_NOTE);

/**
 * The beds the body knows it left or used as its point, within `within` metres of it, nearest first (the nearest is the body's own reading of the memory: it is as far as the body is
 * from them now). A bed it only saw (a village's) has no note and is not in this.
 */
export function ownBedsNear(bot: unknown, within = REUSE_BED_M): RememberedBed[] {
  const here = (bot as MemoryHost).entity?.position;
  return beds(bot).filter(bed => (bed.keep === 'respawn' || isOwnNote(bed.note)) && (here ? dist3(bed.position, here) : bed.distance ?? Infinity) <= within)
    .sort((a, b) => (here ? dist3(a.position, here) - dist3(b.position, here) : (a.distance ?? 0) - (b.distance ?? 0)));
}

/**
 * The note of the bed at `at` when this body left it there itself (on purpose, as the one before it, or only to be carried later), else null. Read BEFORE the body lies down: as it
 * does, the server's word makes the bed the respawn point whoever's it is (keep `respawn`, the plain RESPAWN_NOTE), and a note to carry is gone. A village's bed slept in has only that word:
 * it is slept in again gladly, but it is never noted as left by the body (with the point somewhere else it became one "to take up", and was dug up when it stood near).
 */
export function leftNoteAt(bot: unknown, at: { x: number; y: number; z: number }): string | null {
  return beds(bot).filter(bed => dist3(bed.position, at) <= 1.5 && !!bed.note && (KEPT_RESPAWN_NOTES.includes(bed.note) || bed.note === BED_OLD_RESPAWN_NOTE || bed.note === BED_CARRY_NOTE))
    .sort((a, b) => dist3(a.position, at) - dist3(b.position, at))[0]?.note ?? null;
}

/** True when the memory has a bed of its own within REUSE_BED_M (the sleep hand's "is there somewhere to lie" counts it, as it counts a bed carried). */
export const keptBedNear = (bot: unknown): boolean => ownBedsNear(bot).length > 0;

/** The memory says `at` is the bed the body comes back to (the server's word of the point set was heard there). */
export function isRespawnAt(bot: unknown, at: { x: number; y: number; z: number }): boolean {
  return beds(bot).some(bed => bed.keep === 'respawn' && dist3(bed.position, at) <= 2);
}

/**
 * What the map's line says of the bed at `at`: the note the body left it with, or (`own`: not a village's bed, which is there to be taken) that it is the respawn point, as a bed the head set and used
 * has only the server's word. 11/30: the head counted every bed on the map as one to pick up, and the point goes with the bed.
 */
export function bedMapNote(bot: unknown, at: { x: number; y: number; z: number }, own: boolean): string | null {
  return leftNoteAt(bot, at) ?? (own && isRespawnAt(bot, at) ? `${RESPAWN_NOTE}・拾わない` : null);
}

/**
 * The beds the body left that are no longer the respawn point (told as the one before it, or left to be carried), within `within` of `at`, nearest first. Never the bed at `at`
 * (the one just slept in), never one that is the point, and never a bed without a note of its own (somebody else's).
 */
export function oldBedsAround(bot: unknown, at: { x: number; y: number; z: number }, within = Infinity): RememberedBed[] {
  return beds(bot).filter(bed => bed.keep !== 'respawn' && (bed.note === BED_OLD_RESPAWN_NOTE || bed.note === BED_CARRY_NOTE) && dist3(bed.position, at) > 2 && dist3(bed.position, at) <= within)
    .sort((a, b) => dist3(a.position, at) - dist3(b.position, at));
}
