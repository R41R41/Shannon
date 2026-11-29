import { actionSignal } from '../execution/ActionExecution.js';
import type { Vec3 } from 'vec3';
import { noteOwnLaid } from './primitives/ownLaid.js';

/**
 * A placement the server refuses is not answered: nothing says "no". The library waits five seconds for the
 * block to change, and nothing can call that wait off. A cell with a mob standing in it is refused, so the
 * wait came exactly when a mob was on the body: paid run L77t was sealing a shaft over itself with a wither
 * skeleton at its shoulder, the emergency layer cancelled the shelter to strike back, and the body stood for
 * 3.3 seconds more inside that wait (the action could not end, so the next could not begin). It was struck
 * four times in them and struck back once.
 *
 * Here the wait is the body's own: it ends when the server answers, when the answer is overdue (a placement
 * the server takes is answered within a tick or two), or at once when the action it belongs to is cancelled.
 * The library's own wait is left to run out behind, harmlessly: it only listens.
 */
export const PLACE_ANSWER_MS = 1500;

interface PlacingBot {
  _placeBlockWithOptions?: (reference: unknown, face: unknown, options?: unknown) => Promise<void>;
  placeBlock?: (reference: { position: Vec3 }, face: Vec3, beforeSend?: () => void) => Promise<void>;
  lookAt?: (point: Vec3) => Promise<void>;
  blockAt?: (point: Vec3) => { name?: string } | null | undefined;
  heldItem?: { name?: string } | null;
  promptPlace?: { unanswered: number; interrupted: number };
}

/**
 * 11/30: the one place that knows a block of this body's was really put down (the server answered and the block stood): it is written to the list of what the body laid itself
 * (primitives/ownLaid), whichever hand or reflex laid it. A place that failed, or timed out, is not written; a block another player laid never passes here.
 */
function noteLaid(bot: PlacingBot, reference: unknown, face: unknown, wasLiquid: boolean, held: string | null): void {
  try {
    const at = (reference as { position?: Vec3 } | null)?.position, side = face as Vec3 | null;
    if (!at || !side) return;
    const dest = at.plus ? at.plus(side) : at;
    const name = String(bot.blockAt?.(dest)?.name ?? held ?? '');
    if (!name || /^(?:air|cave_air|void_air)$/u.test(name)) return;
    noteOwnLaid(bot, { x: Math.floor(dest.x), y: Math.floor(dest.y), z: Math.floor(dest.z) }, name, wasLiquid ? true : undefined);
  } catch { /* the list is a help: a place never fails for it */ }
}

export function installPromptPlace(target: unknown, answerMs = PLACE_ANSWER_MS): void {
  const bot = target as PlacingBot;
  if (bot.promptPlace || typeof bot._placeBlockWithOptions !== 'function') return;
  const native = bot._placeBlockWithOptions.bind(bot);
  const state = bot.promptPlace = { unanswered: 0, interrupted: 0 };
  const place = (reference: unknown, face: unknown, options?: unknown): Promise<void> => {
    // The action this call belongs to, read now: the wait below is outside the call's own chain.
    const signal = actionSignal(bot as object);
    // What the cell held and what the hand held when the place went out (a liquid in the cell: a seal, which is not dug back).
    let wasLiquid = false;
    try {
      const at = (reference as { position?: Vec3 } | null)?.position, side = face as Vec3 | null;
      wasLiquid = !!at && !!side && /^(?:water|lava|flowing_water|flowing_lava|bubble_column)$/u.test(String(bot.blockAt?.(at.plus ? at.plus(side) : at)?.name ?? ''));
    } catch { wasLiquid = false; }
    const held = bot.heldItem?.name ?? null;
    const pending = native(reference, face, options);
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      };
      const abort = () => { state.interrupted++; finish(new Error('Action interrupted')); };
      const timer = setTimeout(() => {
        state.unanswered++;
        finish(new Error(`No block has been placed : the server did not answer within ${answerMs}ms (something may be standing in that cell)`));
      }, answerMs);
      pending.then(() => { const first = !settled; finish(); if (first) noteLaid(bot, reference, face, wasLiquid, held); }, error => finish(error));
      if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    });
  };
  bot._placeBlockWithOptions = place;
  bot.placeBlock = async (reference, face, beforeSend) => {
    if (beforeSend && bot.lookAt) {
      // Native placement normally awaits this look before sending. Recheck the changing world AFTER it,
      // then skip the native look so a creature cannot enter during a second look wait.
      await bot.lookAt(reference.position.offset(.5 + face.x * .5, .5 + face.y * .5, .5 + face.z * .5));
      if (actionSignal(bot as object)?.aborted) throw new Error('Action interrupted');
      beforeSend();
      return place(reference, face, { swingArm: 'right', forceLook: 'ignore' });
    }
    beforeSend?.();
    return place(reference, face, { swingArm: 'right' });
  };
}

export function promptPlacePlugin(bot: unknown): void { installPromptPlace(bot); }
