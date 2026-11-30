/**
 * When a boat pays (11/30), and how fast it really is. Pure numbers, so go's long route (longRoute.ts) and the crossing (boatCrossing.ts) use the same ones.
 *
 * A boat costs a fixed part (put in `tBoard`, make one when none is held, get out and take it back `tOut`) and then 1/vBoat a metre. It pays over water when that is less than the best other way:
 * swimming (1/vSwim a metre), or walking round the water (the water's length plus the detour, at vWalk).
 */
import { nativeActionHost } from '../execution/ActionExecution.js';

export interface BoatSpeeds {
  vBoat: number; vSwim: number; vWalk: number;
  /** Seconds to put the boat in, to get out and strike it back into the pack, and to get a boat when none is held. */
  tBoard: number; tOut: number; makeSec: number;
}

/** What the trial logs of the MOD and the shoot gave (see the report): the rowed pace, the dash swim, the walk of the whole-go median. */
export const BOAT_DEFAULTS: BoatSpeeds = { vBoat: 5.2, vSwim: 3.5, vWalk: 3.9, tBoard: 3, tOut: 5, makeSec: 0 };

export interface WaterWorth { use: boolean; boatSec: number; otherSec: number; other: 'swim' | 'land' }

/**
 * Whether to row a stretch of water `waterM` m long, against the other ways. `landDetourM`: the extra metres a walk round it takes (0: a way as long as the crossing; null: no way round).
 */
export function waterWorth(waterM: number, landDetourM: number | null, speeds: Partial<BoatSpeeds> = {}): WaterWorth {
  const s = { ...BOAT_DEFAULTS, ...speeds };
  const boatSec = s.tBoard + s.makeSec + s.tOut + waterM / s.vBoat;
  const swimSec = waterM / s.vSwim;
  const landSec = landDetourM === null ? Infinity : (waterM + landDetourM) / s.vWalk;
  const other = landSec < swimSec ? 'land' : 'swim';
  const otherSec = Math.min(swimSec, landSec);
  return { use: boatSec < otherSec, boatSec, otherSec, other };
}

/** The shortest stretch of water a boat beats the other way on (Infinity when it never does). */
export function boatBreakEvenM(landDetourM: number | null, speeds: Partial<BoatSpeeds> = {}): number {
  const s = { ...BOAT_DEFAULTS, ...speeds };
  const overhead = s.tBoard + s.makeSec + s.tOut;
  const swimGain = 1 / s.vSwim - 1 / s.vBoat;
  const swimM = swimGain > 0 ? overhead / swimGain : Infinity;
  if (landDetourM === null) return swimM;
  // Walking: (m + detour) / vWalk against overhead + m / vBoat.
  const walkGain = 1 / s.vWalk - 1 / s.vBoat;
  const landM = walkGain > 0 ? (overhead - landDetourM / s.vWalk) / walkGain : Infinity;
  // The boat has to beat both ways, so it takes the longer of the two waters.
  return Math.max(0, swimM, landM);
}

// ---- the rowed pace, learned. Seeded with the trial's 5.2 m/s counted as 3 trips; each leg rowed (LEARN_MIN_M or more) moves it, at most 20 trips count.
const PRIOR_TRIPS = 3, MAX_TRIPS = 20;
/** Only a leg about as long as the crossing's own (80 m) counts: a short one is mostly the wait for the MOD's answer and the turn, and would pull the pace down below the swim's, where no boat is planned and none could teach it back. */
const LEARN_MIN_M = 70;
export interface PaceBook { mps: number; trips: number }
/** Kept on the native body (`nativeActionHost`): each action gets its own motor port, so a record keyed by the port would be lost at the next action. */
const books = new WeakMap<object, PaceBook>();
const fallback: PaceBook = { mps: BOAT_DEFAULTS.vBoat, trips: PRIOR_TRIPS };

export function boatPaceOf(bot?: object | null): number {
  return Math.round(((bot ? books.get(nativeActionHost(bot)) : null) ?? fallback).mps * 100) / 100;
}

/**
 * A leg rowed: `metres` over the water in `seconds` (from the MOD's answer to its end). Counts only a leg long enough to say something (70 m, 5 s) and a pace a boat can have (2.5 to 9.5 m/s:
 * the trial's 4.0 over a short leg and 5.4 over a long one are in it; a boat stuck for a minute is not). Returns the pace now.
 */
export function noteBoatTrip(bot: object, metres: number, seconds: number): number {
  const host = nativeActionHost(bot);
  const book = books.get(host) ?? { mps: BOAT_DEFAULTS.vBoat, trips: PRIOR_TRIPS };
  books.set(host, book);
  if (metres >= LEARN_MIN_M && seconds >= 5) {
    const pace = metres / seconds;
    if (pace >= 2.5 && pace <= 9.5) {
      book.mps = (book.mps * book.trips + pace) / (book.trips + 1);
      book.trips = Math.min(MAX_TRIPS, book.trips + 1);
    }
  }
  return boatPaceOf(bot);
}

/** How long to count on to get a boat, from what the body has: one held (0), one floating by (1), wood for one (about 4 with the table), none (Infinity: no boat is planned). */
export function boatMakeSeconds(has: { held: boolean; floating: boolean; wood: 'enough' | 'some' | 'none' }): number {
  if (has.held) return 0;
  if (has.floating) return 1;
  return has.wood === 'enough' ? 4 : Infinity;
}
