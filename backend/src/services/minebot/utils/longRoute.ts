/**
 * The coarse route (11/30): an A* over the coarse surface map (coarseMap.ts) from here to a place far away, in seconds of walking, swimming and rowing. It says where the ground
 * goes (not through caves: the map holds the surface only), where the sea or a lake is worth a boat, and what the trip should take. The walk itself stays go's: the route is handed
 * over as waypoints of at most `legM` m, each with the height of the ground there.
 *
 * Costs (seconds a metre unless said): land (1 + 1.5 tree + 2.5 cliff + 0.12 relief) / 3.9, up 0.45 s a block and down 0.12 s a block; swimming 1/3.5; a cell part water costs by its share; lava (15% or
 * more of a cell) is not crossed; a cell not seen costs as land (a sea is never assumed rowable where it has not been seen). A boat costs 1/vBoat on water, `tBoard` to put in and `tOut` to get out
 * and take back, and the making of one when none is held. The search is sliced (`step`), so one slice never holds the loop longer than asked.
 */
import { CELL, F_HINT, K_LAVA, K_UNSEEN, K_WATER, LAVA_BLOCK, WATER_SHARE, type CoarseMap, type Window } from './coarseMap.js';

export interface RouteParams {
  vWalk: number; vSwim: number; vBoat: number; tBoard: number; tOut: number;
  /** Seconds to get a boat when none is held (0 held, a few with wood in the pack, more with a tree to cut, Infinity with no way to have one: no boat). */
  makeSec: number;
  treeK: number; cliffK: number; reliefK: number; up: number; down: number;
  /** A waypoint at most this far along the way from the last. */
  legM: number;
  /** Farther than this the plan goes as far as this and the rest is planned from there. */
  horizonM: number;
  /** Cells of margin around the box of the two ends. */
  marginCells: number;
  /** A boat is held or floats by: the first water cell may be boarded from where the body is in it (after a reflex or a drowned took it off a boat). */
  boatFromWater?: boolean;
  /** Cells not seen are walls (for measuring a map that is all there is; a body leaves them as land). */
  unseenBlocked?: boolean;
  /** Cell -> times its cost (a leg that failed there). */
  penalty?: Map<number, number>;
}

export const ROUTE_DEFAULTS: RouteParams = {
  vWalk: 3.9, vSwim: 3.5, vBoat: 5.2, tBoard: 3, tOut: 5, makeSec: 0,
  treeK: 1.5, cliffK: 2.5, reliefK: 0.12, up: 0.45, down: 0.12, legM: 64, horizonM: 1500, marginCells: 40,
};

export const cellKey = (cx: number, cz: number) => (cx + 0x8000) * 0x10000 + (cz + 0x8000);

export interface RouteLeg {
  kind: 'walk' | 'boat' | 'descend';
  /** Where the leg ends (for a boat: the far shore's land cell). x, z are block coordinates of the cell's centre. */
  to: { x: number; z: number };
  /** The ground's height there (the block under the feet), when the map knows it. */
  groundY: number | null;
  /** Under this a walk is going down a cave or a crack (6 blocks under the surface). */
  floorY: number | null;
  /** The lowest ground of the leg: its start's and each cell's (what floorY is 6 under). */
  groundMin?: number | null;
  /** The leg's length along the way, in m, and the water in it for a boat. */
  lengthM: number;
  waterM?: number;
  /** Of a walk leg: the metres through water (swum) and through cells not seen yet. */
  swimM?: number;
  unseenM?: number;
  /** For a boat: the land cell it is put in from. */
  from?: { x: number; z: number };
  /** The cells the leg crosses (their cost is raised when it fails). */
  cells: number[];
}

export interface RoutePlan {
  ok: boolean;
  /** The goal was not reached: the way ends at the nearest place the search got to. */
  partial: boolean;
  reason?: string;
  predictedSec: number;
  lengthM: number;
  /** Metres of the way by what it crosses. */
  kinds: { land: number; swim: number; boat: number; unseen: number };
  legs: RouteLeg[];
  boardings: number;
  expanded: number;
  ms: number;
  slices: number;
  /** The goal asked for was farther than the horizon: this plan goes part of the way. */
  horizon: boolean;
}

/** How far under the surface a walk may go on a leg (blocks) before it is a cave and not the way. */
export const CAVE_DEPTH = 6;

class Heap {
  private keys: number[] = []; private vals: number[] = [];
  get size() { return this.keys.length; }
  push(key: number, val: number) {
    const k = this.keys, v = this.vals; let i = k.length; k.push(key); v.push(val);
    while (i > 0) { const p = (i - 1) >> 1; if (k[p]! <= key) break; k[i] = k[p]!; v[i] = v[p]!; i = p; }
    k[i] = key; v[i] = val;
  }
  pop(): [number, number] {
    const k = this.keys, v = this.vals; const rk = k[0]!, rv = v[0]!; const lk = k.pop()!, lv = v.pop()!; const n = k.length;
    if (n > 0) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && k[c + 1]! < k[c]!) c++; if (k[c]! >= lk) break; k[i] = k[c]!; v[i] = v[c]!; i = c; } k[i] = lk; v[i] = lv; }
    return [rk, rv];
  }
}

// Cell classes inside the search.
const U = 0, LAND = 1, WATER = 2, BLOCK = 3;
const NB: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];

export class RouteSearch {
  readonly params: RouteParams;
  private win: Window;
  private cls: Uint8Array;
  private landSec: Float32Array;
  private waterShare: Float32Array;
  /** Cells whose water is only a guess from a biome name: no boat is rowed there. */
  private noBoat: Uint8Array;
  private dist: Float64Array; private prev: Int32Array;
  private heap = new Heap();
  private expanded = 0; private slices = 0; private ms = 0;
  private startId: number; private goalId: number;
  private found = -1; private finished = false; private bestH = Infinity; private bestSt = -1;
  private vmax: number;
  private goalNote: string | undefined;
  private horizon: boolean;
  private goalY: number | null;

  constructor(map: CoarseMap, start: { x: number; z: number }, goal: { x: number; z: number; y?: number | null }, params: Partial<RouteParams> = {}) {
    const p = this.params = { ...ROUTE_DEFAULTS, ...params };
    let gx = goal.x, gz = goal.z;
    const total = Math.hypot(gx - start.x, gz - start.z);
    this.horizon = total > p.horizonM;
    if (this.horizon) { gx = start.x + ((gx - start.x) / total) * p.horizonM; gz = start.z + ((gz - start.z) / total) * p.horizonM; }
    this.goalY = this.horizon ? null : (typeof goal.y === 'number' ? goal.y : null);
    const sc = { cx: Math.floor(start.x / CELL), cz: Math.floor(start.z / CELL) }, gc = { cx: Math.floor(gx / CELL), cz: Math.floor(gz / CELL) };
    const cx0 = Math.min(sc.cx, gc.cx) - p.marginCells, cz0 = Math.min(sc.cz, gc.cz) - p.marginCells;
    const w = Math.abs(sc.cx - gc.cx) + 1 + 2 * p.marginCells, h = Math.abs(sc.cz - gc.cz) + 1 + 2 * p.marginCells;
    this.win = map.window(cx0, cz0, w, h);
    const n = w * h;
    this.cls = new Uint8Array(n); this.landSec = new Float32Array(n); this.waterShare = new Float32Array(n); this.noBoat = new Uint8Array(n);
    this.classify();
    this.dist = new Float64Array(n * 2).fill(Infinity); this.prev = new Int32Array(n * 2).fill(-1);
    this.vmax = Math.max(p.vWalk, p.vSwim, Number.isFinite(p.makeSec) ? p.vBoat : 0);
    this.startId = this.idOf(sc.cx, sc.cz);
    // A start or goal inside the box is guaranteed by the margin. A goal in a blocked cell (lava) moves to the nearest cell that is not.
    this.goalId = this.idOf(gc.cx, gc.cz);
    if (this.cls[this.goalId] === BLOCK) { const near = this.nearestOpen(this.goalId); if (near >= 0) { this.goalId = near; this.goalNote = 'goal_moved'; } }
    if (this.cls[this.startId] === BLOCK) this.cls[this.startId] = LAND;
    this.dist[this.startId * 2] = 0;
    this.heap.push(this.h(this.startId), this.startId * 2);
  }

  private idOf(cx: number, cz: number) { return (cz - this.win.cz0) * this.win.w + (cx - this.win.cx0); }
  private centre(id: number): [number, number] {
    const w = this.win.w; return [(this.win.cx0 + (id % w)) * CELL + CELL / 2, (this.win.cz0 + Math.floor(id / w)) * CELL + CELL / 2];
  }

  private classify() {
    const { win, params: p } = this, pen = p.penalty;
    for (let id = 0; id < win.kind.length; id++) {
      const kind = win.kind[id]!;
      const water = win.water[id]! / 255, lava = win.lava[id]! / 255;
      this.waterShare[id] = water;
      if (win.flags[id]! & F_HINT) this.noBoat[id] = 1;
      if (kind === K_UNSEEN) { this.cls[id] = p.unseenBlocked ? BLOCK : U; this.landSec[id] = 1 / p.vWalk; continue; }
      if (kind === K_LAVA || lava >= LAVA_BLOCK) { this.cls[id] = BLOCK; continue; }
      this.cls[id] = kind === K_WATER || water >= WATER_SHARE ? WATER : LAND;
      const relief = Math.min(win.relief[id]! / 16, 8) / (CELL / 4);
      let land = (1 + p.treeK * (win.tree[id]! / 255) + p.cliffK * (win.cliff[id]! / 255) + p.reliefK * relief) / p.vWalk;
      if (pen) { const m = pen.get(cellKey(win.cx0 + (id % win.w), win.cz0 + Math.floor(id / win.w))); if (m) land *= m; }
      this.landSec[id] = land;
    }
  }

  private nearestOpen(id: number): number {
    const w = this.win.w, h = this.win.h, ix = id % w, iz = Math.floor(id / w);
    for (let r = 1; r <= 6; r++) {
      let best = -1, bestD = Infinity;
      for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const x = ix + dx, z = iz + dz; if (x < 0 || z < 0 || x >= w || z >= h) continue;
        const j = z * w + x; if (this.cls[j] === BLOCK) continue;
        const d = dx * dx + dz * dz; if (d < bestD) { bestD = d; best = j; }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  /** Seconds a metre across cell `id` on foot (or swimming). */
  private footSec(id: number): number {
    const c = this.cls[id]!;
    if (c === WATER) return 1 / this.params.vSwim;
    const water = this.waterShare[id]!;
    return water > 0 ? (1 - water) * this.landSec[id]! + water / this.params.vSwim : this.landSec[id]!;
  }

  private h(id: number): number {
    const [x, z] = this.centre(id), [gx, gz] = this.centre(this.goalId);
    return (Math.hypot(x - gx, z - gz) / this.vmax) * 0.999;
  }

  /** Works at most `ms` ms; true when the search is over (found, or nothing more to try). */
  step(ms: number): boolean {
    if (this.finished) return true;
    const started = performance.now(), until = started + ms;
    const { win, params: p } = this, w = win.w, h = win.h;
    const boatOk = Number.isFinite(p.makeSec);
    this.slices++;
    let n = 0;
    while (this.heap.size) {
      if ((++n & 127) === 0 && performance.now() >= until) { this.ms += performance.now() - started; return false; }
      const [f, st] = this.heap.pop(); const id = st >> 1, mode = st & 1;
      if (f > this.dist[st]! + this.h(id) + 1e-6) continue;
      this.expanded++;
      if (id === this.goalId) { this.found = st; this.finished = true; break; }
      const hh = this.h(id); if (hh < this.bestH) { this.bestH = hh; this.bestSt = st; }
      const ix = id % w, iz = Math.floor(id / w), ci = this.cls[id]!;
      for (const [dx, dz] of NB) {
        const jx = ix + dx, jz = iz + dz; if (jx < 0 || jz < 0 || jx >= w || jz >= h) continue;
        const j = jz * w + jx, cj = this.cls[j]!;
        if (cj === BLOCK) continue;
        if (dx && dz && (this.cls[iz * w + jx] === BLOCK || this.cls[jz * w + ix] === BLOCK)) continue;
        // A boat does not slip through the corner of two cells that touch at a point: one of the two beside must be water.
        if (mode === 1 && dx && dz && this.cls[iz * w + jx] !== WATER && this.cls[jz * w + ix] !== WATER) continue;
        const len = CELL * (dx && dz ? 1.4142 : 1);
        const d0 = this.dist[st]!;
        if (mode === 1) {
          if (cj === WATER) { if (!this.noBoat[j]) this.relax(st, j * 2 + 1, d0 + len / p.vBoat, j); continue; }
          // Out of the boat onto land (a cell part water counts as land to stand on); the boat is struck and taken back.
          this.relax(st, j * 2, d0 + p.tOut + len * this.footSec(j), j);
          continue;
        }
        // On foot (or swimming). Into water from a shore: the boat may be put in.
        if (boatOk && cj === WATER && !this.noBoat[j] && (ci !== WATER || (p.boatFromWater === true && id === this.startId))) this.relax(st, j * 2 + 1, d0 + p.tBoard + p.makeSec + len / p.vBoat, j);
        let cost = len * 0.5 * (this.footSec(id) + this.footSec(j));
        if (ci !== U && cj !== U && ci !== WATER && cj !== WATER) { const dy = win.y[j]! - win.y[id]!; cost += dy > 0 ? dy * p.up : -dy * p.down; }
        this.relax(st, j * 2, d0 + cost, j);
      }
    }
    this.finished = true;
    this.ms += performance.now() - started;
    return true;
  }

  private relax(from: number, to: number, nd: number, cell: number) {
    if (nd < this.dist[to]!) { this.dist[to] = nd; this.prev[to] = from; this.heap.push(nd + this.h(cell), to); }
  }

  result(): RoutePlan {
    const p = this.params;
    const ok = this.found >= 0;
    const endSt = ok ? this.found : this.bestSt;
    const empty: RoutePlan = { ok: false, partial: false, reason: 'no_route', predictedSec: 0, lengthM: 0, kinds: { land: 0, swim: 0, boat: 0, unseen: 0 }, legs: [], boardings: 0, expanded: this.expanded, ms: this.ms, slices: this.slices, horizon: this.horizon };
    if (endSt < 0) return empty;
    const states: number[] = [];
    for (let st = endSt; st >= 0; st = this.prev[st]!) states.push(st);
    states.reverse();
    const kinds = { land: 0, swim: 0, boat: 0, unseen: 0 };
    let boardings = 0, lengthM = 0;
    const legs: RouteLeg[] = [];
    // The walk's waypoints every legM along the way; a boat run is its own leg.
    let sinceWay = 0, legCells: number[] = [], legLen = 0, legSwim = 0, legUnseen = 0, legMin: number | null = null;
    const cellX = (id: number) => this.win.cx0 + (id % this.win.w), cellZ = (id: number) => this.win.cz0 + Math.floor(id / this.win.w);
    const groundOf = (id: number): number | null => (this.cls[id] === U ? null : this.win.y[id]!);
    const lower = (id: number) => { const g = groundOf(id); if (g !== null) legMin = legMin === null ? g : Math.min(legMin, g); };
    lower(states[0]! >> 1);
    const pushWalk = (id: number, kind: RouteLeg['kind'] = 'walk') => {
      const [x, z] = this.centre(id), g = groundOf(id);
      legs.push({ kind, to: { x, z }, groundY: g, floorY: legMin === null ? (g === null ? null : g - CAVE_DEPTH) : legMin - CAVE_DEPTH, groundMin: legMin, lengthM: Math.round(legLen), swimM: Math.round(legSwim), unseenM: Math.round(legUnseen), cells: legCells });
      legCells = []; legLen = 0; sinceWay = 0; legSwim = 0; legUnseen = 0; legMin = g;
    };
    let boat: { from: number; waterM: number; cells: number[]; len: number } | null = null;
    for (let i = 0; i < states.length; i++) {
      const id = states[i]! >> 1, mode = states[i]! & 1;
      if (i > 0) {
        const prevId = states[i - 1]! >> 1, prevMode = states[i - 1]! & 1;
        const dx = cellX(id) - cellX(prevId), dz = cellZ(id) - cellZ(prevId);
        const len = CELL * (dx && dz ? 1.4142 : 1);
        lengthM += len;
        let eSwim = 0, eUnseen = 0;
        if (mode === 1) { kinds.boat += len; }
        else {
          const c = this.cls[id]!;
          if (c === U) { eUnseen = len; kinds.unseen += len; } else if (c === WATER) { eSwim = len; kinds.swim += len; } else { const w = this.waterShare[id]!; eSwim = len * w; kinds.swim += eSwim; kinds.land += len * (1 - w); }
        }
        if (mode === 1 && prevMode === 0) {
          boardings++;
          // Waypoint at the shore the boat goes in from (the walk before it ends there).
          if (legLen > 0) { pushWalk(prevId); }
          boat = { from: prevId, waterM: len, cells: [id], len };
        } else if (mode === 1) { boat!.waterM += len; boat!.cells.push(id); boat!.len += len; }
        else if (prevMode === 1 && boat) {
          const [fx, fz] = this.centre(boat.from), [tx, tz] = this.centre(id), g = groundOf(id);
          legs.push({ kind: 'boat', from: { x: fx, z: fz }, to: { x: tx, z: tz }, groundY: g, floorY: g === null ? null : g - CAVE_DEPTH, lengthM: Math.round(boat.len + len), waterM: Math.round(boat.waterM), cells: boat.cells });
          boat = null; legCells = []; legLen = 0; sinceWay = 0; legMin = g;
          continue;
        }
        if (mode === 0) {
          lower(id); legCells.push(cellKey(cellX(id), cellZ(id))); legLen += len; sinceWay += len; legSwim += eSwim; legUnseen += eUnseen;
          if (sinceWay >= p.legM && i < states.length - 1) pushWalk(id);
        }
      } else if (mode === 0) legCells.push(cellKey(cellX(id), cellZ(id)));
    }
    if (boat) { // the way ends on the water (a goal in a lake): the leg ends at the last water cell
      const last = states[states.length - 1]! >> 1, [tx, tz] = this.centre(last), [fx, fz] = this.centre(boat.from);
      legs.push({ kind: 'boat', from: { x: fx, z: fz }, to: { x: tx, z: tz }, groundY: null, floorY: null, lengthM: Math.round(boat.len), waterM: Math.round(boat.waterM), cells: boat.cells });
    } else if (legCells.length || legs.length === 0) pushWalk(states[states.length - 1]! >> 1);
    // A goal under the surface: the last leg is to come down at.
    const lastLeg = legs[legs.length - 1]!;
    if (ok && !this.horizon && this.goalY !== null && lastLeg.groundY !== null && this.goalY < lastLeg.groundY - CAVE_DEPTH && lastLeg.kind === 'walk') lastLeg.kind = 'descend';
    const reason = ok ? this.goalNote : 'goal_not_reached';
    return { ok, partial: !ok, ...(reason ? { reason } : {}), predictedSec: Math.round(this.dist[endSt]! * 10) / 10, lengthM: Math.round(lengthM),
      kinds: { land: Math.round(kinds.land), swim: Math.round(kinds.swim), boat: Math.round(kinds.boat), unseen: Math.round(kinds.unseen) },
      legs, boardings, expanded: this.expanded, ms: Math.round(this.ms * 10) / 10, slices: this.slices, horizon: this.horizon };
  }
}

/** The longest one slice works, in ms: under one tick (50 ms) with room for the rest of the body's work. */
export const ROUTE_SLICE_MS = 12;

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/** Plans a route, in slices of ROUTE_SLICE_MS with a turn of the event loop between them. */
export async function planRoute(map: CoarseMap, start: { x: number; z: number }, goal: { x: number; z: number; y?: number | null }, params: Partial<RouteParams> = {}, sliceMs = ROUTE_SLICE_MS): Promise<RoutePlan & { maxSliceMs: number }> {
  const search = new RouteSearch(map, start, goal, params);
  let maxSlice = 0;
  for (;;) {
    const at = performance.now();
    const done = search.step(sliceMs);
    maxSlice = Math.max(maxSlice, performance.now() - at);
    if (done) break;
    await yieldLoop();
  }
  return { ...search.result(), maxSliceMs: Math.round(maxSlice * 10) / 10 };
}

/** Whether a walk's tip at height `tipY` goes down the way a cave goes, under a leg that has a floor. */
export function dropsBelowLeg(tipY: number, leg: Pick<RouteLeg, 'floorY'>): boolean {
  return leg.floorY !== null && tipY < leg.floorY;
}
