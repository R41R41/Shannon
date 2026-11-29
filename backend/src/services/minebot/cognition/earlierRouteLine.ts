/**
 * 11/30: the way the body went before, said to the head after the way back (world.routeBack) has nothing to say. The body keeps the stops of a way gone earlier in the
 * dimension (placeMemory.earlierRoutes) instead of wiping them when it comes into the dimension again; after a death in the Nether the first descent (the surface to the
 * gate, dug by hand) is still there, and this line says it, so a new stair is not dug (11/29: about 15 minutes).
 *
 * One short sentence (about 80 characters) for the newest way that joins where the body is (a stop within 64 m of it): when it was walked, where it began and ended, the stop
 * nearest to the body and how far it is, what was dug. The blocks may have changed (a stair can have been filled, a gate burnt): it says to check as one goes. It is short because
 * the head keeps only the first 200 characters of world.routeBack and the way gone now shares them (worldFrame.composeRouteBack makes room for this one first, so it is never cut).
 */
export interface EarlierRouteSource {
  earlierRoutes?(): Array<{ stops: Array<{ x: number; y: number; z: number; dug: number }>; endedMinAgo: number; nearest: { x: number; y: number; z: number; metres: number }; joins: boolean }>;
}

/** The sentence, or undefined when no earlier way joins. */
export function earlierRouteLine(bot: unknown): string | undefined {
  const memory = (bot as { placeMemory?: EarlierRouteSource } | undefined)?.placeMemory;
  const way = memory?.earlierRoutes?.().find(candidate => candidate.joins && candidate.stops.length > 0);
  if (!way) return undefined;
  const at = (stop: { x: number; y: number; z: number }) => `(${stop.x},${stop.y},${stop.z})`;
  const first = way.stops[0]!, last = way.stops[way.stops.length - 1]!;
  const dug = way.stops.reduce((sum, stop) => sum + stop.dug, 0);
  const when = way.endedMinAgo < 1 ? 'さっき' : `約${way.endedMinAgo}分前`;
  const ends = way.stops.length > 1 ? `${at(first)}→${at(last)}` : at(first);
  return `前の道（${when}）: ${ends}、近い点${at(way.nearest)}まで${way.nearest.metres}m（${dug > 0 ? `掘った所${dug}。` : ''}通りながら確かめる）`;
}
