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
export const SIGHT_NEAR_M = STARE_RANGE_MIN + 2, SIGHT_FAR_M = STARE_RANGE_MAX - 4, SIGHT_DY_M = PICK_DY_MAX - 2, SIGHT_TARGETS = 8, SIGHT_BUDGET_MS = 600;

export interface SightTarget { id: number; x: number; y: number; z: number }
export interface SightStats { checks: number; ms: number; over: boolean }

/** `a` sees `target` from a body at `at` (feet centre), by the bounds above and a clear line (no rim check). */
export function seesFrom(read: BlockReader, at: { x: number; y: number; z: number }, target: SightTarget): boolean {
  const d = Math.hypot(target.x - at.x, target.y - at.y, target.z - at.z);
  if (d < SIGHT_NEAR_M || d > SIGHT_FAR_M || Math.abs(target.y - at.y) > SIGHT_DY_M) return false;
  return endermanLine(read, at, target, ENDERMAN_EYE).clear;
}

export class SightGoal extends goals.GoalNear {
  readonly stats: SightStats = { checks: 0, ms: 0, over: false };
  private targets: SightTarget[] = [];
  private memo = new Map<string, number | null>();
  /** The target a cell the search ended on sees (for the log): set by isEnd. */
  lastSeen: number | null = null;
  constructor(x: number, y: number, z: number, range: number, private readonly read: BlockReader, private readonly rim: (x: number, y: number, z: number) => boolean, private readonly budgetMs = SIGHT_BUDGET_MS) {
    super(x, y, z, range);
  }
  /** The endermen the walk may stop for, from where they stand now (taken again at each leg; the cells read for the last ones are forgotten). */
  setTargets(list: SightTarget[]): void { this.targets = list.slice(0, SIGHT_TARGETS); this.memo.clear(); }
  /** The id of the one a body standing in cell (x, y, z) sees, or null. */
  seen(x: number, y: number, z: number): number | null {
    if (!this.targets.length || this.stats.over) return null;
    const key = `${x},${y},${z}`;
    const known = this.memo.get(key);
    if (known !== undefined) return known;
    const at = { x: x + 0.5, y, z: z + 0.5 };
    let found: number | null = null;
    const began = performance.now();
    try {
      for (const target of this.targets) {
        const d = Math.hypot(target.x - at.x, target.y - at.y, target.z - at.z);
        if (d < SIGHT_NEAR_M || d > SIGHT_FAR_M || Math.abs(target.y - at.y) > SIGHT_DY_M) continue;
        if (this.stats.ms >= this.budgetMs) { this.stats.over = true; break; }
        this.stats.checks++;
        if (endermanLine(this.read, at, target, ENDERMAN_EYE).clear && !this.rim(x, y, z)) { found = target.id; break; }
      }
    } catch { found = null; }
    this.stats.ms += performance.now() - began;
    this.memo.set(key, found);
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
