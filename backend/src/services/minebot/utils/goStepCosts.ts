/**
 * 11/30 (the 11/29 shoot): what a step of a go's route costs for the ground it stands on and the creatures near it. Pure (cells are read through a reader, creatures are a list), so the numbers are
 * tested and measured on a saved world without a body. Each is a cost, never a ban: with no other way the step is still taken. Added once to a move (the router's own exclusion lists are asked
 * twice for the cell a walk steps into, and for its head cell too).
 *
 * - An edge (the death in the portal room: the body stood on the frames' ring, silverfish pushed it, lava): a cell beside lava below the feet's height or beside a hole 3 or more deep costs
 *   EDGE_COST more, EDGE_COST_FOE when a hostile is within EDGE_FOE_M; the top of an end portal frame costs FRAME_TOP_COST. (Lava at the feet's own height and above is `lavaBesideStepCost`'s.)
 * - A drop onto strong creatures (death 2: ten cells down beside a hoglin): a move that falls two or more and lands within DROP_FOE_M of a creature that is dangerous to fight costs more, so another
 *   way down or a stair is taken first; with no other way it is taken.
 */
export type Reader = (x: number, y: number, z: number) => string | null;
export interface Foe { x: number; y: number; z: number; name: string }

export const EDGE_COST = 6;
export const EDGE_COST_FOE = 12;
export const FRAME_TOP_COST = 30;
export const EDGE_FOE_M = 12;
/** A hole this deep (cells of open air or lava under the neighbour's floor level) makes the cell beside it an edge. */
export const EDGE_PIT_DEPTH = 3;
export const DROP_FOE_M = 8;
export const DROP_FOE_BASE_COST = 10;
export const DROP_FOE_PER_CELL = 2;

/** The creatures that are dangerous to fight with what the body has (the Nether's, the pillager side, the warden). */
export const STRONG_FOES: ReadonlySet<string> = new Set(['hoglin', 'zoglin', 'piglin_brute', 'wither_skeleton', 'ravager', 'warden', 'vindicator', 'evoker', 'blaze']);

const OPEN = /^(?:air|cave_air|void_air)$/u;
const NO_FLOOR = /^(?:air|cave_air|void_air|lava|water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/u;
const open = (name: string | null) => name !== null && OPEN.test(name);

/**
 * 11/30 (fix1130-gofar, the Nether's near moves): a cell beside a hole costs `holeCost` (EDGE_COST unless the caller says otherwise); a cell beside lava below the feet and the frames' top keep their own costs. On the saved Nether world
 * (207 near moves of 8 to 30 m) the cost on every cell beside a hole made the search 1.9 times as large as before the edge costs, for 4.9 times the slowest tenth: the Nether's caverns are open at the side of most cells. The
 * caller passes EDGE_COST_HOLE_NETHER for a calm walk there. With a hostile within EDGE_FOE_M both kinds cost EDGE_COST_FOE, as before.
 * 3 and not 2 (with the near weight of goSearchWeight): over the 205 moves the search is 1.03 of the nodes and 1.06 of the time it was before the edge costs (0.94 and 0.95 with 2, about 15 ms less a move), and the ways
 * keep farther off: 269 cells beside a hole (577 before the edge costs, 355 with 2), 43 drops of 3 or more (49, 50), none beside lava (2, 2).
 */
export const EDGE_COST_HOLE_NETHER = 3;

/** What a step that ends with its feet at (x, y, z) costs for the edge it is on (0 when it is on none). `foeNear`: a hostile is within EDGE_FOE_M of the cell. */
export function edgeStepCost(read: Reader, x: number, y: number, z: number, foeNear: boolean, holeCost = EDGE_COST): number {
  const floor = read(x, y - 1, z);
  if (floor === null) return 0;
  if (floor === 'end_portal_frame') return FRAME_TOP_COST;
  if (NO_FLOOR.test(floor)) return 0;
  let cost = 0;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const nx = x + dx, nz = z + dz;
    // Lava under the neighbour's feet level (its floor and the two under it).
    let lava = false;
    for (let down = 1; down <= EDGE_PIT_DEPTH && !lava; down++) lava = read(nx, y - down, nz) === 'lava';
    if (lava) { cost = Math.max(cost, foeNear ? EDGE_COST_FOE : EDGE_COST); continue; }
    // A hole: the neighbour's feet cell and the cells under it, EDGE_PIT_DEPTH of them, open.
    let hole = open(read(nx, y, nz));
    for (let down = 1; hole && down <= EDGE_PIT_DEPTH; down++) hole = open(read(nx, y - down, nz));
    if (hole) cost = Math.max(cost, foeNear ? EDGE_COST_FOE : holeCost);
  }
  return cost;
}

/** The creatures of `entities` that count as foes for a step's cost, within `range` of `from`: the listed hostile ones (`isThreat`) and the dangerous ones named in STRONG_FOES. */
export function foesOf(entities: Iterable<any>, from: { x: number; y: number; z: number }, range: number, isThreat: (entity: any) => boolean): { hostile: Foe[]; strong: Foe[] } {
  const hostile: Foe[] = [], strong: Foe[] = [];
  for (const entity of entities) {
    const p = entity?.position;
    if (!p || entity.type === 'player' || entity.name === 'item') continue;
    if (Math.abs(p.x - from.x) > range || Math.abs(p.z - from.z) > range || Math.abs(p.y - from.y) > range) continue;
    const name = String(entity.name ?? '').toLowerCase();
    const foe = { x: p.x, y: p.y, z: p.z, name };
    if (STRONG_FOES.has(name)) { strong.push(foe); hostile.push(foe); } else if (isThreat(entity)) hostile.push(foe);
  }
  return { hostile, strong };
}

/** Whether a creature of `foes` is within `range` (metres, across and up and down) of the cell. */
export function foeWithin(foes: readonly Foe[], x: number, y: number, z: number, range: number): boolean {
  return foes.some(foe => Math.hypot(foe.x - (x + 0.5), foe.y - y, foe.z - (z + 0.5)) <= range);
}

/** What a move that falls from `from` to `to` costs for the strong creatures near where it lands (0 for a fall of one cell or none, or with none near). */
export function dropFoeCost(from: { y: number }, to: { x: number; y: number; z: number }, strong: readonly Foe[]): number {
  const fall = from.y - to.y;
  if (fall < 2 || !strong.length) return 0;
  return foeWithin(strong, to.x, to.y, to.z, DROP_FOE_M) ? DROP_FOE_BASE_COST + DROP_FOE_PER_CELL * fall : 0;
}
