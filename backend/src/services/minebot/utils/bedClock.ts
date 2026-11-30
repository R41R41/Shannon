/**
 * The time the body lies in a bed waiting for the morning (owner, 2026-12-01: with other players on the server she was up before they had lain down). The night passes only when all of
 * them lie, which may take minutes. The clocks that cut what the body does (a command's `maxMs`, an act's time, an action's own timeout, the start-by of what waits behind) do not run
 * while she lies there, so none of them gets her up; they run on as before once she is up, so a body that hangs awake is cut in the same time as before. The head stops its own clock by
 * the observation's `sleepingInBed` (nativeBody). An older head does not, and its cancel gets her up as it did.
 *
 * Only the small map keyed by the native body is imported (a port and its body are one here): the execution layer and the bed's parts both use this file.
 */
import { BodyMap } from '../execution/motorHosts.js';

interface Rest { since: number | null; total: number }
const rests = new BodyMap<Rest>();

/** The body lies down to wait for the morning. Call what it returns when the wait is over. */
export function lieDown(body: object): () => void {
  const rest = rests.get(body) ?? { since: null, total: 0 };
  rests.set(body, rest);
  if (rest.since !== null) return () => undefined;
  rest.since = Date.now();
  let over = false;
  return () => {
    if (over) return;
    over = true;
    rest.total += Math.max(0, Date.now() - rest.since!);
    rest.since = null;
  };
}

/** Whether the body lies in a bed now, waiting for the morning. */
export const liesInBed = (body: object): boolean => (rests.get(body)?.since ?? null) !== null;

/** All the time the body has lain in a bed waiting for the morning (ms; it never goes down). A clock takes the difference between two reads off what has passed. */
export function sleptMs(body: object): number {
  const rest = rests.get(body);
  return rest ? rest.total + (rest.since === null ? 0 : Math.max(0, Date.now() - rest.since)) : 0;
}

/**
 * A timeout that does not count the time lain in a bed: when it comes due, the time slept since it was set (or since it last came due) is waited for again. With no sleep in between it is
 * a plain timeout. `slept`: `sleptMs` of the body. Returns what clears it.
 */
export function awakeTimeout(slept: () => number, ms: number, done: () => void): () => void {
  let seen = slept();
  let timer: ReturnType<typeof setTimeout>;
  const arm = (left: number): void => {
    timer = setTimeout(() => {
      const now = slept(), more = now - seen;
      seen = now;
      if (more > 0) arm(more); else done();
    }, left);
  };
  arm(ms);
  return () => clearTimeout(timer);
}
