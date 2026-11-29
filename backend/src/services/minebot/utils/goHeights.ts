/**
 * 11/30 (the 11/29 shoot, a go with its height left out: 71 times, 42 of them in the Nether): the height of a place given without one, chosen where the body can use it.
 *
 * Up to now the height was the stand height nearest the body anywhere in 64 cells of the column, and the top of the ground when there was none. In the Nether a column holds one to three
 * stands, usually 40 cells from the body's cave, and the top of a column is the roof's top (y 128, bedrock under it): eleven goes were sent 15 to 74 cells up or down through rock
 * (q413: 11.5 minutes, two pickaxes; q273 to q278: a bridge of 82 stones in the air and the second death). In the Nether and under the ground the height is now taken within
 * `STAND_NEAR_M` of the body (a fortress's corridor floor in that column first; never a cell at or over the Nether roof), and when none is found the height is left open: the go walks to
 * within `AROUND_XZ_M` of the place (x and z only), at the body's own height, and the line says so. On the ground and in the End the choice is what it was.
 * Pure: the cells are asked through `stands`, so the choice is tested without a world.
 */

/** How far from the body's height (cells) a stand is looked for in the Nether and under the ground. */
export const STAND_NEAR_M = 8;
/** The lowest height the Nether's roof reaches (bedrock from y 127): no place is chosen at or over it. */
export const NETHER_ROOF_Y = 127;
/** How near (metres across, x and z only) a place with no height counts as reached. */
export const AROUND_XZ_M = 5;
/** A height this far (cells) from the body's own is said as "N cells up (down) from now". */
export const FAR_HEIGHT_SAY_M = 8;

export interface HeightPick { y: number; how: 'stand' | 'fortress' }

/**
 * The height of a place in a column within `reach` of the body's height `nearY`: a fortress floor of the column (`fortressYs`, nearest the body) when one is stood on, else the stand nearest
 * the body (the one above first when two are as near). `roofY` (the Nether's) shuts every height at or over it. Null when there is none.
 */
export function pickNearbyStand(opts: { nearY: number; stands: (y: number) => boolean; fortressYs?: readonly number[]; roofY?: number | null; reach?: number }): HeightPick | null {
  const { nearY, stands } = opts;
  const roof = opts.roofY ?? Infinity;
  const reach = opts.reach ?? STAND_NEAR_M;
  const fortress = [...(opts.fortressYs ?? [])].filter(y => y < roof && stands(y))
    .sort((a, b) => Math.abs(a - nearY) - Math.abs(b - nearY) || b - a);
  if (fortress.length) return { y: fortress[0]!, how: 'fortress' };
  for (let d = 0; d <= reach; d++) {
    for (const y of d === 0 ? [nearY] : [nearY + d, nearY - d]) {
      if (y >= roof || !stands(y)) continue;
      return { y, how: 'stand' };
    }
  }
  return null;
}

/** The words for a height that was filled in (said first in a go's line, so short: about 20 characters, 40 at most); a height far from the body's own says how far. */
export function filledHeightWords(x: number, z: number, y: number, nearY: number, how: string): string {
  const far = Math.abs(y - nearY) >= FAR_HEIGHT_SAY_M ? `（今より ${Math.abs(y - nearY)} ${y > nearY ? '上' : '下'}）` : '';
  const why = how === 'fortress' ? '（要塞の床）' : how === 'surface' ? '（地表）' : how === 'here' ? '（列が読めず今の高さ）' : '';
  return `(${x},${z}) の高さは y=${y} に補った${why}${far}`;
}

/** The words for a place whose height was left open: the go ends within `AROUND_XZ_M` of it. */
export function openHeightWords(x: number, z: number): string {
  return `(${x},${z}) は上下 ${STAND_NEAR_M} 以内に立てる所が無く、高さは決めず横 ${AROUND_XZ_M} 以内まで進む`;
}
