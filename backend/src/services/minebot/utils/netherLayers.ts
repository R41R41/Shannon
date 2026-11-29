/**
 * The Nether's ground for a long route (11/30). In the Nether a column has no one surface: of the places a body can stand (a solid block with two free blocks over it) a column has none for
 * 26% of the ground, one for 43% and two or more for 31% (601 chunks of the shoot's Nether). So a cell of 8x8 holds up to three floors, each a height and the share of its columns that
 * stand at it, and the route goes from floor to floor of neighbouring cells where the step is one a body takes (up 4, down 6 by default: with 2 and 4 only 12 of 40 pairs 60 to 120 m apart had a route, with 4 and 6, 27).
 *
 * Kept in memory for the body's life in the Nether only. Not used by go yet (see the report: the Nether's slowness was digging, fights and waiting, and the route does not make those go away).
 */
export const NETHER_CELL = 8;
export const MAX_FLOORS = 3;
/** Floors of one column within this many blocks of each other are one floor of the cell. */
const MERGE_GAP = 2;
/** A floor is kept when at least this share of the cell's sampled columns stand at it. */
const MIN_SHARE = 0.12;

export interface Floor { y: number; share: number }
/** The standable heights of one column, as a list (the sampler's answer). */
export type FloorSampler = (x: number, z: number) => number[] | null;

const key = (cx: number, cz: number) => (cx + 0x8000) * 0x10000 + (cz + 0x8000);

export class NetherLayers {
  readonly cells = new Map<number, Floor[]>();

  floorsOf(cx: number, cz: number): Floor[] | undefined { return this.cells.get(key(cx, cz)); }

  /** Reads the four cells of a chunk, one column in `stride` each way. */
  ingestChunk(chunkX: number, chunkZ: number, sample: FloorSampler, stride = 2): number {
    const per = NETHER_CELL / stride;
    let written = 0;
    for (let cj = 0; cj < 2; cj++) for (let ci = 0; ci < 2; ci++) {
      let total = 0;
      const ys: number[] = [];
      for (let j = 0; j < per; j++) for (let i = 0; i < per; i++) {
        const x = chunkX * 16 + ci * NETHER_CELL + i * stride, z = chunkZ * 16 + cj * NETHER_CELL + j * stride;
        const floors = sample(x, z);
        if (floors === null) continue;
        total++;
        // One floor of each column counts once for its cluster: a column's floors are taken as they are.
        for (const y of floors) ys.push(y);
      }
      if (total === 0) continue;
      this.cells.set(key(chunkX * 2 + ci, chunkZ * 2 + cj), clusterFloors(ys, total));
      written++;
    }
    return written;
  }
}

/** The floors of a cell from the heights found in its columns: clusters of heights (gap over 2 splits), the three biggest that hold MIN_SHARE of the columns, highest first. */
export function clusterFloors(heights: number[], columns: number): Floor[] {
  const sorted = [...heights].sort((a, b) => b - a);
  const clusters: number[][] = [];
  for (const y of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && last[last.length - 1]! - y <= MERGE_GAP) last.push(y); else clusters.push([y]);
  }
  return clusters.map(c => ({ y: c[Math.floor(c.length / 2)]!, share: Math.min(1, c.length / columns) })).filter(f => f.share >= MIN_SHARE)
    .sort((a, b) => b.share - a.share).slice(0, MAX_FLOORS).sort((a, b) => b.y - a.y);
}

export interface NetherParams { vWalk: number; up: number; down: number; /** The most a step between the floors of two cells goes up and down (blocks). */ stepUp: number; stepDown: number; /** Cost of a sparse floor: 1 + sparse * (1 - share). */ sparse: number; nodeLimit: number }
export const NETHER_DEFAULTS: NetherParams = { vWalk: 3.9, up: 0.45, down: 0.12, stepUp: 4, stepDown: 6, sparse: 1.5, nodeLimit: 120_000 };

export interface NetherPlan { ok: boolean; predictedSec: number; lengthM: number; cells: Array<{ cx: number; cz: number; y: number }>; expanded: number; ms: number }

const NB: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];

/** A* over (cell, floor) from a stand at (x, y, z) to one at (gx, gy, gz), the nearest floors to those heights. */
export function planNether(layers: NetherLayers, from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }, params: Partial<NetherParams> = {}): NetherPlan {
  const p = { ...NETHER_DEFAULTS, ...params };
  const started = performance.now();
  const nearest = (cx: number, cz: number, y: number): number => {
    const floors = layers.floorsOf(cx, cz); if (!floors?.length) return -1;
    let best = 0; for (let i = 1; i < floors.length; i++) if (Math.abs(floors[i]!.y - y) < Math.abs(floors[best]!.y - y)) best = i;
    return best;
  };
  const sc = { cx: Math.floor(from.x / NETHER_CELL), cz: Math.floor(from.z / NETHER_CELL) }, gc = { cx: Math.floor(to.x / NETHER_CELL), cz: Math.floor(to.z / NETHER_CELL) };
  const sf = nearest(sc.cx, sc.cz, from.y), gf = nearest(gc.cx, gc.cz, to.y);
  const fail: NetherPlan = { ok: false, predictedSec: 0, lengthM: 0, cells: [], expanded: 0, ms: 0 };
  if (sf < 0 || gf < 0) return fail;
  const id = (cx: number, cz: number, f: number) => `${cx},${cz},${f}`;
  const dist = new Map<string, number>(), prev = new Map<string, string>();
  const heap: Array<[number, string, number, number, number]> = [];
  const push = (e: [number, string, number, number, number]) => { heap.push(e); let i = heap.length - 1; while (i > 0) { const q = (i - 1) >> 1; if (heap[q]![0] <= e[0]) break; heap[i] = heap[q]!; i = q; } heap[i] = e; };
  const pop = () => { const top = heap[0]!; const last = heap.pop()!; if (heap.length) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= heap.length) break; if (c + 1 < heap.length && heap[c + 1]![0] < heap[c]![0]) c++; if (heap[c]![0] >= last[0]) break; heap[i] = heap[c]!; i = c; } heap[i] = last; } return top; };
  const h = (cx: number, cz: number) => Math.hypot(cx - gc.cx, cz - gc.cz) * NETHER_CELL / p.vWalk * 0.999;
  const s0 = id(sc.cx, sc.cz, sf); dist.set(s0, 0); push([h(sc.cx, sc.cz), s0, sc.cx, sc.cz, sf]);
  const g0 = id(gc.cx, gc.cz, gf);
  let expanded = 0, found = false;
  while (heap.length && expanded < p.nodeLimit) {
    const [f, here, cx, cz, fl] = pop();
    const d = dist.get(here)!; if (f > d + h(cx, cz) + 1e-6) continue;
    expanded++;
    if (here === g0) { found = true; break; }
    const floor = layers.floorsOf(cx, cz)![fl]!;
    for (const [dx, dz] of NB) {
      const nx = cx + dx, nz = cz + dz, floors = layers.floorsOf(nx, nz); if (!floors) continue;
      const len = NETHER_CELL * (dx && dz ? 1.4142 : 1);
      for (let k = 0; k < floors.length; k++) {
        const g = floors[k]!, dy = g.y - floor.y;
        if (dy > p.stepUp || -dy > p.stepDown) continue;
        const sparse = 1 + p.sparse * (1 - Math.min(floor.share, g.share));
        const cost = (len / p.vWalk) * sparse + (dy > 0 ? dy * p.up : -dy * p.down);
        const to2 = id(nx, nz, k), nd = d + cost;
        if (nd < (dist.get(to2) ?? Infinity)) { dist.set(to2, nd); prev.set(to2, here); push([nd + h(nx, nz), to2, nx, nz, k]); }
      }
    }
  }
  if (!found) return { ...fail, expanded, ms: performance.now() - started };
  const cells: NetherPlan['cells'] = [];
  for (let at: string | undefined = g0; at; at = prev.get(at)) { const [cx, cz, fl] = at.split(',').map(Number); cells.push({ cx: cx!, cz: cz!, y: layers.floorsOf(cx!, cz!)![fl!]!.y }); }
  cells.reverse();
  let lengthM = 0;
  for (let i = 1; i < cells.length; i++) lengthM += Math.hypot(cells[i]!.cx - cells[i - 1]!.cx, cells[i]!.cz - cells[i - 1]!.cz) * NETHER_CELL;
  return { ok: true, predictedSec: Math.round(dist.get(g0)! * 10) / 10, lengthM: Math.round(lengthM), cells, expanded, ms: Math.round((performance.now() - started) * 10) / 10 };
}
