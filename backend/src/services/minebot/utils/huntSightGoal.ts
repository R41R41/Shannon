import pathfinder from 'mineflayer-pathfinder';
import type { BlockReader } from './localMap.js';
import { ENDERMAN_EYE, endermanLine } from './huntEnderman.js';
import { PICK_DY_MAX, STARE_RANGE_MAX, STARE_RANGE_MIN } from './huntEndermanStare.js';

const { goals } = pathfinder;

/**
 * Where the hunt's walk to a group may end before the group (11/30, run 8a, sixth try: 328 s of 483 s went on the walk to a group, and of 11 walks that came to a group in the
 * fourth to sixth tries one in 11 came to an enderman that could be stared at within 30 s). A cell from which an enderman the hunt may still go for is in sight and can be picked
 * (the fight's own rules: pickable, 12 to 64 m, at most PICK_DY_MAX higher or lower, and its eyes in the line eyesClear reads: endermanLine at ENDERMAN_EYE).
 * The walk moves, and so do they, so the bounds are taken in: SIGHT_NEAR_M is the nearest (the pick's own 12 plus 2) and SIGHT_FAR_M the farthest (64 less 4), and the height off
 * is at most SIGHT_DY_M (8 less 2): a cell that is only just inside has the one it sees out of range by the time the body is there. The cell is no end when it stands beside a
 * long fall (a rim): the hunt does not settle on one.
 * The line is read for the nearest SIGHT_TARGETS only, once per cell (memo), and the whole walk reads lines for SIGHT_BUDGET_MS at most; past that the goal is the group's alone, as it
 * was (`over`). The group's own end (GoalNear 8 m) is kept as it was: this only adds ends.
 */
export const SIGHT_NEAR_M = STARE_RANGE_MIN + 2, SIGHT_MARGIN_M = 4, SIGHT_FAR_M = STARE_RANGE_MAX - SIGHT_MARGIN_M, SIGHT_DY_M = PICK_DY_MAX - 2, SIGHT_TARGETS = 8;
/**
 * The time the lines of sight may take: SIGHT_LEG_MS in one search (a leg: the targets are taken again at each), SIGHT_BUDGET_MS in the whole walk. A line is 0.15 ms (about 190 of them in
 * 29 ms in the made-up world of the repro), a search that reads every cell it pops reads a few thousand, so 250 ms is a search's worth and 1500 ms is six of them; the first budget
 * (600 ms for the whole walk, the memo dropped at each leg) was used up in the second leg of a long walk with nothing in sight. Targets that stood where they stood (SIGHT_STILL_M) keep the memo.
 */
export const SIGHT_LEG_MS = 250, SIGHT_BUDGET_MS = 1500, SIGHT_STILL_M = 0.75;
/** The farthest a walk may stop for one: the hand's own pick range (the head's `range`) less the margin, never beyond SIGHT_FAR_M. Under SIGHT_NEAR_M there is none: the walk is the group's alone. */
export const sightFarOf = (range: number): number => Math.min(SIGHT_FAR_M, Math.min(STARE_RANGE_MAX, range) - SIGHT_MARGIN_M);

export interface SightTarget { id: number; x: number; y: number; z: number }
export interface SightStats { checks: number; ms: number; over: boolean; /** Seconds into the walk when the whole walk's budget ran out (null: it did not). */ overAt: number | null; /** Legs whose own budget ran out. */ legsOver?: number }

/** `a` sees `target` from a body at `at` (feet centre), by the bounds above and a clear line (no rim check). */
export function seesFrom(read: BlockReader, at: { x: number; y: number; z: number }, target: SightTarget, far = SIGHT_FAR_M): boolean {
  const d = Math.hypot(target.x - at.x, target.y - at.y, target.z - at.z);
  if (d < SIGHT_NEAR_M || d > far || Math.abs(target.y - at.y) > SIGHT_DY_M) return false;
  return endermanLine(read, at, target, ENDERMAN_EYE).clear;
}

export class SightGoal extends goals.GoalNear {
  readonly stats: SightStats = { checks: 0, ms: 0, over: false, overAt: null };
  private legMs = 0;
  private readonly began = Date.now();
  private targets: SightTarget[] = [];
  private memo = new Map<string, number | null>();
  /** The target a cell the search ended on sees (for the log): set by isEnd. */
  lastSeen: number | null = null;
  constructor(x: number, y: number, z: number, range: number, private readonly read: BlockReader, private readonly rim: (x: number, y: number, z: number) => boolean, private readonly budgetMs = SIGHT_BUDGET_MS, private readonly far = SIGHT_FAR_M, private readonly legBudgetMs = SIGHT_LEG_MS) {
    super(x, y, z, range);
  }
  /** The endermen the walk may stop for, from where they stand now (taken again at each leg; the cells read for the last ones are forgotten). */
  setTargets(list: SightTarget[]): void {
    const next = list.slice(0, SIGHT_TARGETS);
    const still = next.length === this.targets.length && next.every((t, i) => t.id === this.targets[i].id && Math.hypot(t.x - this.targets[i].x, t.y - this.targets[i].y, t.z - this.targets[i].z) <= SIGHT_STILL_M);
    this.targets = next;
    if (!still) this.memo.clear();
    this.legMs = 0;
  }
  /** The id of the one a body standing in cell (x, y, z) sees, or null. */
  seen(x: number, y: number, z: number): number | null {
    if (!this.targets.length || this.stats.over) return null;
    const key = `${x},${y},${z}`;
    const known = this.memo.get(key);
    if (known !== undefined) return known;
    const at = { x: x + 0.5, y, z: z + 0.5 };
    let found: number | null = null, skipped = false;
    const began = performance.now();
    try {
      for (const target of this.targets) {
        const d = Math.hypot(target.x - at.x, target.y - at.y, target.z - at.z);
        if (d < SIGHT_NEAR_M || d > this.far || Math.abs(target.y - at.y) > SIGHT_DY_M) continue;
        if (this.stats.ms >= this.budgetMs) { this.stats.over = true; this.stats.overAt = (Date.now() - this.began) / 1000; skipped = true; break; }
        if (this.legMs >= this.legBudgetMs) { this.stats.legsOver = (this.stats.legsOver ?? 0) + (this.legMs === Infinity ? 0 : 1); this.legMs = Infinity; skipped = true; break; }
        this.stats.checks++;
        if (endermanLine(this.read, at, target, ENDERMAN_EYE).clear && !this.rim(x, y, z)) { found = target.id; break; }
      }
    } catch { found = null; }
    const took = performance.now() - began;
    this.stats.ms += took;
    if (this.legMs !== Infinity) this.legMs += took;
    if (!skipped) this.memo.set(key, found);
    return found;
  }
  override isEnd(node: { x: number; y: number; z: number }): boolean {
    if (super.isEnd(node as any)) return true;
    const id = this.seen(Math.floor(node.x), Math.floor(node.y), Math.floor(node.z));
    if (id === null) return false;
    this.lastSeen = id;
    return true;
  }
}
