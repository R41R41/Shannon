import { CoarseMap, K_LAND, K_LAVA, K_WATER, type Cell } from '../../src/services/minebot/utils/coarseMap.js';

export const LAND: Cell = { kind: K_LAND, shore: false, hint: false, y: 64, water: 0, tree: 0, cliff: 0, lava: 0, relief: 0 };
export const SEA: Cell = { kind: K_WATER, shore: false, hint: false, y: 62, water: 1, tree: 0, cliff: 0, lava: 0, relief: 0 };
export const LAVA: Cell = { kind: K_LAVA, shore: false, hint: false, y: 30, water: 0, tree: 0, cliff: 0, lava: 1, relief: 0 };
/** Rock that is all cliff: slow to cross, never blocked. */
export const CRAG: Cell = { ...LAND, y: 90, cliff: 1, relief: 8 };

/** A map from a function over cells (a block of cx0..cx1, cz0..cz1); null leaves a cell unseen. */
export function paint(cx0: number, cx1: number, cz0: number, cz1: number, cell: (cx: number, cz: number) => Cell | null, map = new CoarseMap()): CoarseMap {
  for (let cz = cz0; cz <= cz1; cz++) for (let cx = cx0; cx <= cx1; cx++) { const c = cell(cx, cz); if (c) map.set(cx, cz, c); }
  return map;
}

/** The centre of a cell in blocks. */
export const at = (cx: number, cz: number) => ({ x: cx * 8 + 4, z: cz * 8 + 4 });
