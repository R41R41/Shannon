import { nativeActionHost } from '../execution/ActionExecution.js';

/**
 * The bodies the hunt is walking to a group (moveToGroup). No hand of the hunt fights on that walk, so an angry enderman that comes near is not "fought by choice" there, and
 * the rim's hands (a step off it, a block between) take it as they take any other enemy. Why: 11/30, run 8a, fourth try. An angry one given up behind a wall was 3.5 m from the
 * body on its walk along the rim of a shaft with lava under it, and the body went over within a second: most likely one blow (20 to 17.795 is an easy enderman's blow at 15
 * armour, to the digit). The engagement rule had left it to the rim's hands, and those had left it to the hunt, as its kind.
 */
const walking = new WeakSet<object>();
export function setHuntWalking(bot: object, on: boolean): void {
  const host = nativeActionHost(bot);
  if (on) walking.add(host); else walking.delete(host);
}
export function isHuntWalking(bot: object): boolean { return walking.has(nativeActionHost(bot)); }
