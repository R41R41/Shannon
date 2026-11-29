/**
 * The notes a bed carries in the place memory for the head. The digest shows a note only up to 24 characters (places.ts SHORT_NOTE), so each is short.
 * Kept in one place so that the memory (placeMemory) and the hand that sleeps (sleepInBed, keptBeds) read the same words.
 */
export const RESPAWN_NOTE = 'リスポーン地点';
export const RESPAWN_KEPT_GATE_NOTE = 'ゲート横に復活用・拾わない';
export const RESPAWN_KEPT_STRONGHOLD_NOTE = '要塞前に復活用・拾わない';
/** A bed the body left standing as its respawn point, near neither a gate nor a portal room it can name (a bed that was left before and slept in again). */
export const RESPAWN_KEPT_NOTE = '復活用に置いた・拾わない';
export const BED_OLD_RESPAWN_NOTE = '前の復活用・拾ってよい';
export const BED_CARRY_NOTE = '後で拾うベッド';
/** The notes of a bed that stands as the respawn point on purpose. */
export const KEPT_RESPAWN_NOTES: readonly string[] = [RESPAWN_KEPT_GATE_NOTE, RESPAWN_KEPT_STRONGHOLD_NOTE, RESPAWN_KEPT_NOTE];
