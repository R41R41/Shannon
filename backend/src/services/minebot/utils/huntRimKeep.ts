import { bodyReader, feetCell } from './localMap.js';
import { besideLongFall } from './voidFooting.js';

// Moved out of huntEndermanMove.ts (11/30 fix 8, D1) so that the camp's pearl walks can keep off the rims too without importing the walk to a group (which imports the camp).

/** What a cell right beside a long fall or lava adds to this walk's cost (a step is 1): a way a cell or two farther in is taken, and the rim still is when there is no other way. */
export const RIM_STEP_COST = 4;

/**
 * While an angry enderman is left (huntAngryLeft) the walk does not step into a rim at all. Why: 11/30, run 8a, fourth and sixth tries: an angry one that stayed behind came to the
 * body on the rim of a shaft with lava under it, and the body went over (a cost of 4 a cell had not kept the walk off it: a way round costs more than that over a long ground).
 * The refusal is made on the list of moves, not in the step cost, because the route search's own check of a cost over 100 does not reach every move (mineflayer-pathfinder
 * lib/movements.js): a step forward and a diagonal one add the cost of the cell they come to; a drop (getMoveDropDown), a way straight down, a climb and a parkour jump do not add
 * the cost of the cell they land on. The list sees every move's end. Not refused: a move out of the cells round the place the body stands on when that is a rim (RIM_LEAVE_M), so that a
 * body on a one-wide pillar, whose every next cell is a rim too, is not shut in: it may walk off through rim cells until it is RIM_LEAVE_M from where it began, and no farther.
 * With no angry one left nothing is refused and the cost is as it was. `refused` counts the moves refused, for the words.
 */
export const RIM_LEAVE_M = 3;
export interface RimKeep { refused: number }
export function keepOffLongFalls(movements: any, bot: any, refuse: () => boolean = () => false): RimKeep {
  const read = bodyReader(bot), kept = new Map<string, number>(), keep: RimKeep = { refused: 0 };
  const rimOf = (x: number, y: number, z: number): boolean => {
    const key = `${x},${y},${z}`;
    let cost = kept.get(key);
    if (cost === undefined) {
      try { cost = besideLongFall(read, x, y, z) ? RIM_STEP_COST : 0; } catch { cost = 0; }
      kept.set(key, cost);
    }
    return cost > 0;
  };
  movements.exclusionAreasStep = [...(movements.exclusionAreasStep ?? []), (block: any) => {
    const p = block?.position;
    if (!p) return 0;
    return rimOf(p.x, p.y, p.z) ? RIM_STEP_COST : 0;
  }];
  if (typeof movements?.getNeighbors === 'function') {
    const getNeighbors = movements.getNeighbors.bind(movements);
    movements.getNeighbors = (node: any) => {
      const moves = getNeighbors(node) as any[];
      if (!moves.length || !refuse()) return moves;
      const start = feetCell(bot);
      const leaving = !!start && Math.abs(node.x - start.x) <= RIM_LEAVE_M && Math.abs(node.z - start.z) <= RIM_LEAVE_M && Math.abs(node.y - start.y) <= RIM_LEAVE_M && rimOf(start.x, start.y, start.z);
      if (leaving) return moves;
      return moves.filter(move => {
        if (!rimOf(move.x, move.y, move.z)) return true;
        keep.refused++;
        return false;
      });
    };
  }
  return keep;
}
