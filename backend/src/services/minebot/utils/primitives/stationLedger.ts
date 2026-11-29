import type { Cell } from '../localMap.js';
import { lifeOf } from '../life.js';
import { nativeActionHost } from '../../execution/ActionExecution.js';

/**
 * The work stations this body set down (run 5, 2026-11-11: five crafting tables and four furnaces placed, one taken back, the rest left standing
 * with 16 planks and 32 cobblestone in them). A small list on the body, in memory: `place` writes it (every station placement ends there, `make` and
 * `smelt` too), `carryAway` (stations.ts) reads it before a hand that moves the body far from one. A station in another life or another dimension
 * is not the body's to carry any more. Never written to a file.
 *
 * The list is kept on the native body, not on the object a hand is given: every command acts through a new motor port (types/skills.ts), and a list keyed on the port was
 * gone with the action that put the station down, so no later hand ever took one back (the 11/29 shoot: five furnaces and sixteen tables placed, none taken up).
 */
export const STATION_BLOCKS = new Set(['crafting_table', 'furnace', 'blast_furnace', 'smoker']);
export const STATION_MAX = 8;
/** Another player this near a station (metres), or seen there in the last PEOPLE_MS, is using it. */
export const PEOPLE_NEAR_M = 6;
export const PEOPLE_MS = 60_000;
const SAMPLE_MS = 1000;

export interface Station { block: string; x: number; y: number; z: number; dim: string; life: number | null; told: boolean;
  /** A furnace whose input or output slot held something when the body last looked (a batch with no `activeFurnaces` entry: the burn was not observed). */
  holds?: boolean;
  /** Pickup attempts that left the station standing (stations.ts gives up after two) and when the last one began. */
  tries?: number; lastTry?: number;
  /** Times the body wanted to take it and could not for a reason that passes (an enemy, low health, the pack): it is left after the second. */
  skips?: number;
  /** When another player was last seen within PEOPLE_NEAR_M of it (a station someone is using is not taken). */
  peopleAt?: number }

/** Keyed on the native body (nativeActionHost): every function here turns the bot it is given into it first. */
const lists = new WeakMap<object, Station[]>();
const dimOf = (bot: any) => String(bot?.game?.dimension ?? 'unknown');
const lifeNumber = (bot: any): number | null => { try { return lifeOf(bot)?.number ?? null; } catch { return null; } };

/** The stations of this life (the list is cleared of other lives'). */
export function stationsOf(given: object): Station[] {
  const bot = nativeActionHost(given);
  const life = lifeNumber(bot);
  const kept = (lists.get(bot) ?? []).filter(station => station.life === life);
  lists.set(bot, kept);
  return kept;
}

/** `block` was set down at `cell` by this body (only the four station kinds are kept). */
export function noteStation(given: object, block: string, cell: Cell): void {
  if (!STATION_BLOCKS.has(block)) return;
  const bot = nativeActionHost(given);
  const kept = stationsOf(bot).filter(station => !(station.x === cell.x && station.y === cell.y && station.z === cell.z && station.dim === dimOf(bot)));
  kept.push({ block, x: cell.x, y: cell.y, z: cell.z, dim: dimOf(bot), life: lifeNumber(bot), told: false });
  while (kept.length > STATION_MAX) kept.shift();
  lists.set(bot, kept);
  watchPeople(bot);
}

/** Other players within PEOPLE_NEAR_M of the station now (`bot.players` entries with an entity, never the body itself). */
export function peopleNear(bot: any, station: { x: number; y: number; z: number }): boolean {
  try {
    return Object.values(bot?.players ?? {}).some((player: any) => player?.entity?.position && player.entity !== bot.entity && player.username !== bot.username
      && Math.hypot(player.entity.position.x - (station.x + 0.5), player.entity.position.y - (station.y + 0.5), player.entity.position.z - (station.z + 0.5)) <= PEOPLE_NEAR_M);
  } catch { return false; }
}

/** Someone is at the station now, or was within the last PEOPLE_MS (sampled once a second while the body has any station). */
export function peopleUsing(bot: any, station: Station, now = Date.now()): boolean {
  return peopleNear(bot, station) || (station.peopleAt !== undefined && now - station.peopleAt <= PEOPLE_MS);
}

const watched = new WeakSet<object>();
/** One light sampler per body: notes when a player stands near a station on the list. It never keeps the process alive and ends with the body. */
function watchPeople(bot: any): void {
  if (watched.has(bot) || typeof bot?.once !== 'function') return;
  watched.add(bot);
  const timer = setInterval(() => {
    try { for (const station of lists.get(bot) ?? []) if (peopleNear(bot, station)) station.peopleAt = Date.now(); } catch { /* one sample */ }
  }, SAMPLE_MS);
  timer.unref?.();
  bot.once('end', () => { clearInterval(timer); watched.delete(bot); });
}

/** What the furnace at `cell` holds, as the body last saw it in its window (written by furnaceWork; a station not in the list is not noted). */
export function noteStationContents(bot: object, cell: Cell, holds: boolean): void {
  const station = stationsOf(bot).find(other => other.x === cell.x && other.y === cell.y && other.z === cell.z && other.dim === dimOf(bot));
  if (station) station.holds = holds;
}

export function forgetStation(given: object, station: Station): void {
  const bot = nativeActionHost(given);
  lists.set(bot, stationsOf(bot).filter(other => other !== station));
}

export const currentDimension = dimOf;
