/**
 * A short wait after a respawn (or a change of dimension), before a long walk is planned.
 *
 * Run 20 (2026-10-20): the body died, came back 400 m from where it had died, and was told at once to walk to its
 * death place. The server sends the whole ring of chunks around a new position in the first seconds, the body reads
 * each (place memory, path search resets on every new chunk beside the search), and 21 s later the server dropped the
 * connection for silence. Whatever took the 70 s, planning a route across ground that is still arriving cannot have
 * helped: the chunk-loaded resets throw the search away again and again. So a walk asked for in the first seconds
 * after a respawn waits for the chunks to stop arriving (at most a few seconds), then starts.
 */
import { actionDelay } from '../execution/observedWait.js';
import { BodyMap } from '../execution/motorHosts.js';
import { isThreatEntity } from './hostileMobHints.js';

interface Tracker { respawnedAt: number; lastChunkAt: number; chunks: number }
interface Trackable {
  on(event: string, listener: (...args: any[]) => void): unknown;
}

/** Keyed by the native body: the tracker is installed on it, and a walk asks through its motor port. */
const trackers = new BodyMap<Tracker>();
/** A hostile this close, or the body burning, in lava or short of breath: the walk starts at once (the wait is for a body with nothing else to do). */
const PRESSED_ENEMY_M = 12;

export interface SettleOptions {
  /** A respawn this recent (ms) is waited for. */
  withinMs?: number;
  /** The chunks must have been quiet this long (ms). */
  quietMs?: number;
  /** At least this long (ms) since the respawn: the first chunks are not in yet. */
  minAfterMs?: number;
  /** Never wait longer than this (ms). */
  maxWaitMs?: number;
}

export function installRespawnTracker(bot: Trackable): void {
  if (trackers.has(bot)) return;
  const tracker: Tracker = { respawnedAt: 0, lastChunkAt: 0, chunks: 0 };
  trackers.set(bot, tracker);
  const arrived = () => { tracker.respawnedAt = Date.now(); tracker.lastChunkAt = Date.now(); tracker.chunks = 0; };
  bot.on('respawn', arrived);
  bot.on('spawn', arrived);
  bot.on('chunkColumnLoad', () => { tracker.lastChunkAt = Date.now(); tracker.chunks++; });
}

/** Milliseconds since the body last respawned, or null when it never has (or nothing tracks it). */
export function sinceRespawnMs(bot: object): number | null {
  const tracker = trackers.get(bot);
  return tracker && tracker.respawnedAt ? Date.now() - tracker.respawnedAt : null;
}

/** Whether something presses the body now: a hostile within PRESSED_ENEMY_M, fire or lava on it, or breath running out. Nothing to wait for the chunks then. */
export function bodyIsPressed(bot: object): boolean {
  try {
    const body = bot as { entity?: { position?: { distanceTo(other: unknown): number }; metadata?: unknown[]; isInLava?: boolean }; entities?: Record<string, any>; oxygenLevel?: number };
    if (body.entity?.isInLava === true) return true;
    if ((Number(body.entity?.metadata?.[0] ?? 0) & 0x01) !== 0) return true;
    if (typeof body.oxygenLevel === 'number' && body.oxygenLevel < 20) return true;
    const here = body.entity?.position;
    if (!here) return false;
    return Object.values(body.entities ?? {}).some(entity => entity && entity !== body.entity && entity.position
      && here.distanceTo(entity.position) <= PRESSED_ENEMY_M && isThreatEntity(entity, null, Date.now(), body as never));
  } catch { return false; }
}

/**
 * Waits, when the body respawned a moment ago, until the chunks around the new position have stopped arriving.
 * Returns what it waited for, or null when it did not wait. Never throws except the action's own interruption.
 */
export async function settleAfterRespawn(bot: object, options: SettleOptions = {}): Promise<{ waitedMs: number; chunks: number } | null> {
  const tracker = trackers.get(bot);
  if (process.env.MINEBOT_RESPAWN_SETTLE === 'off') return null;
  const { withinMs = 20_000, quietMs = 600, minAfterMs = 1_500, maxWaitMs = 6_000 } = options;
  if (!tracker || !tracker.respawnedAt || Date.now() - tracker.respawnedAt > withinMs) return null;
  if (bodyIsPressed(bot)) return null;
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    if (bodyIsPressed(bot)) break;
    const now = Date.now();
    if (now - tracker.respawnedAt >= minAfterMs && now - tracker.lastChunkAt >= quietMs) break;
    await actionDelay(bot, 100);
  }
  return { waitedMs: Date.now() - startedAt, chunks: tracker.chunks };
}
