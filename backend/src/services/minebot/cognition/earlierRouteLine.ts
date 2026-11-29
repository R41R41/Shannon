/**
 * 11/30: the way the body went before, said to the head after the way back (world.routeBack) has nothing to say. The body keeps the stops of a way gone earlier in the
 * dimension (placeMemory.earlierRoutes) instead of wiping them when it comes into the dimension again; after a death in the Nether the first descent (the surface to the
 * gate, dug by hand) is still there, and this line says it, so a new stair is not dug (11/29: about 15 minutes).
 *
 * Only the newest way that joins where the body is (a stop within 64 m of it) is said, as plain words: when it was walked, how far its nearest stop is, its stops from the
 * first to the last, and what was dug on it. The blocks may have changed (a stair can have been filled, a gate burnt): the line says so, and the head checks as it goes.
 */
export interface EarlierRouteSource {
  earlierRoutes?(): Array<{ stops: Array<{ x: number; y: number; z: number; dug: number }>; endedMinAgo: number; nearest: { x: number; y: number; z: number; metres: number }; joins: boolean }>;
}
/** The most stops written out (the first, the last and some between). */
const SHOWN_STOPS = 4;

/** The line, or undefined when no earlier way joins. `room` is how many characters may be used (the head keeps the first 200 of world.routeBack, with the way back before this). */
export function earlierRouteLine(bot: unknown, room = 200): string | undefined {
  const memory = (bot as { placeMemory?: EarlierRouteSource } | undefined)?.placeMemory;
  const way = memory?.earlierRoutes?.().find(candidate => candidate.joins && candidate.stops.length > 0);
  if (!way) return undefined;
  const at = (stop: { x: number; y: number; z: number }) => `(${stop.x},${stop.y},${stop.z})`;
  const picked = way.stops.length <= SHOWN_STOPS ? way.stops.map((_, i) => i)
    : [0, ...Array.from({ length: SHOWN_STOPS - 2 }, (_, k) => Math.round(((k + 1) * (way.stops.length - 1)) / (SHOWN_STOPS - 1))), way.stops.length - 1];
  const cells: string[] = [];
  const shown = [...new Set(picked)];
  shown.forEach((i, n) => { if (n && i - shown[n - 1]! > 1) cells.push('…'); cells.push(at(way.stops[i]!)); });
  const dug = way.stops.reduce((sum, stop) => sum + stop.dug, 0);
  const when = way.endedMinAgo < 1 ? 'さっき' : `約 ${way.endedMinAgo} 分前`;
  const line = `前に通った道（${when}・いまの位置から一番近い点は ${at(way.nearest)} で ${way.nearest.metres}m）: ${cells.join('→')}（${way.stops.length} 点・そのとき掘った所 ${dug}。ブロックが変わっていないか、通りながら確かめる）`;
  return line.length <= room ? line : undefined;
}
