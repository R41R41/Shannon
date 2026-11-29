/**
 * 11/30 (the 11/29 shoot: 229 route searches ran out of their 1.5 s, about half of them the kind that is solved with the heuristic weighted): a place farther than WEIGHT_FAR_M has the router's guess of what is left
 * (its heuristic) multiplied by FAR_WEIGHT, so it looks at fewer cells that lead nowhere. Only for a walk with nothing hurtful about (an escape or a fight keeps the plain search: its way must be the cheapest), and only
 * for a far place (a near one is solved plain, and a weight there gives up exactness for nothing). With the body's own dig, lava and edge costs on the 11/29 world the weight 1.5 changed a way's cost by 1.9 % on average
 * (at most 12 %): see the go's report. Pure.
 */
export const WEIGHT_FAR_M = 30;
export const FAR_WEIGHT = 1.5;

/** The weight for a place `distance` metres off: FAR_WEIGHT when it is farther than WEIGHT_FAR_M and the walk is calm, else 1. */
export function searchWeight(distance: number, calm: boolean): number {
  return calm && distance > WEIGHT_FAR_M ? FAR_WEIGHT : 1;
}

/** The goal with its guess multiplied by `weight` (the goal itself when the weight is 1). The goal's other parts (where it ends, whether it changed) are the goal's own. */
export function weightedGoal<G extends { heuristic: (node: any) => number }>(goal: G, weight: number): G {
  if (weight === 1) return goal;
  const weighted = Object.create(goal) as G;
  const plain = goal.heuristic.bind(goal);
  weighted.heuristic = (node: any) => plain(node) * weight;
  return weighted;
}
