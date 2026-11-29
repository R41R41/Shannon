import { describe, expect, it } from 'vitest';
import { lastNodeWithin, STRETCH_CELLS, stretchBy, stretchMax } from '../../src/services/minebot/utils/goBudget.js';
import { FAR_WEIGHT, NETHER_NEAR_WEIGHT, searchWeight, WEIGHT_FAR_M, weightedGoal } from '../../src/services/minebot/utils/goSearchWeight.js';
import { shoreControls, SHORE_M } from '../../src/services/minebot/utils/shoreExit.js';

// 11/30: 25 gos stopped at their dig or place limit in the 11/29 shoot (938 s). The shortfalls that could be read (13): 1, 3, 3, 7, 8, 2, 1, 9, 1, 1, 9, 6, 1 (limits 40 to 120; 11 of them 8 or fewer).
describe('stretching a limit', () => {
  const shortfalls = [1, 3, 3, 7, 8, 2, 1, 9, 1, 1, 9, 6, 1];
  it('widens for all 13 recorded shortfalls on the default limit of 40 (8, or a quarter: 10)', () => {
    expect(stretchMax(40)).toBe(10);
    expect(shortfalls.filter(short => stretchBy(short, 40, 0) === short)).toHaveLength(13);
    expect(shortfalls.filter(short => short <= STRETCH_CELLS)).toHaveLength(11);
  });
  it('a quarter of a big limit counts too (limit 120: 30), and a small limit still gets 8 (limit 12)', () => {
    expect(stretchBy(25, 120, 0)).toBe(25);
    expect(stretchBy(31, 120, 0)).toBe(0);
    expect(stretchBy(8, 12, 0)).toBe(8);
    expect(stretchBy(9, 12, 0)).toBe(0);
  });
  it('the widenings of one go together stay within twice one (a way that keeps needing more is stopped)', () => {
    expect(stretchBy(8, 40, 0)).toBe(8);
    expect(stretchBy(8, 40, 8)).toBe(8);
    expect(stretchBy(8, 40, 16)).toBe(0);
    expect(stretchBy(0, 40, 0)).toBe(0);
    expect(stretchBy(-3, 40, 0)).toBe(0);
  });
  it('a way far over a limit is walked as far as the limit reaches (the last node within it)', () => {
    const path = [{}, { toBreak: [1, 2] }, { toBreak: [3, 4] }, { toBreak: [5, 6] }, { toBreak: [7] }];
    expect(lastNodeWithin(path, 0, 0, 4, 0)).toBe(2);
    expect(lastNodeWithin(path, 1, 0, 4, 0)).toBe(1);
    expect(lastNodeWithin(path, 0, 0, 100, 0)).toBe(4);
    expect(lastNodeWithin([{ toBreak: [1, 2, 3] }], 0, 0, 2, 0)).toBe(-1);
    expect(lastNodeWithin([{}, { toPlace: [1] }, { toPlace: [1, 2] }], 0, 0, 0, 2)).toBe(1);
  });
});

describe('the far weight', () => {
  const goal = { heuristic: (node: { x: number }) => Math.abs(node.x - 10), isEnd: (node: { x: number }) => node.x === 10, tag: 'g' };
  it('1.5 for a place over 30 m with nothing hostile about; 1 for a near place, or when a hostile is near', () => {
    expect(WEIGHT_FAR_M).toBe(30);
    expect(searchWeight(31, true)).toBe(FAR_WEIGHT);
    expect(searchWeight(30, true)).toBe(1);
    expect(searchWeight(80, false)).toBe(1);
    expect(FAR_WEIGHT).toBe(1.5);
  });
  it('in the Nether the weight is the same at any distance, for a calm walk only', () => {
    expect(NETHER_NEAR_WEIGHT).toBe(1.5);
    expect(searchWeight(8, true, true)).toBe(NETHER_NEAR_WEIGHT);
    expect(searchWeight(30, true, true)).toBe(NETHER_NEAR_WEIGHT);
    expect(searchWeight(80, true, true)).toBe(NETHER_NEAR_WEIGHT);
    expect(searchWeight(8, false, true)).toBe(1);
    expect(searchWeight(8, true, false)).toBe(1);
  });
  it('multiplies the guess and nothing else; weight 1 is the goal itself', () => {
    const weighted = weightedGoal(goal, 1.5);
    expect(weighted.heuristic({ x: 0 })).toBe(15);
    expect(weighted.isEnd({ x: 10 })).toBe(true);
    expect(weighted.tag).toBe('g');
    expect(goal.heuristic({ x: 0 })).toBe(10);
    expect(weightedGoal(goal, 1)).toBe(goal);
  });
});

describe('the last metres to a bank', () => {
  const FLOOR = 64;
  // Water at x<=2 (cells y 62 and 63, floor at 61), a bank from x=3 (stone to y 63, feet at 64).
  const ground = (x: number, y: number): string => (x <= 2 ? (y <= 61 ? 'stone' : y <= 63 ? 'water' : 'air') : y <= 63 ? 'stone' : 'air');
  const botAt = (x: number, y: number, z: number) => ({ entity: { position: { x, y, z } }, blockAt: (p: { x: number; y: number; z: number }) => ({ name: ground(p.x, p.y) }) });
  const target = { x: 4.5, y: FLOOR, z: 0.5 };
  it('keeps one heading at the bank from every point of the last 4 m, forward and jump, no sprint', () => {
    const yaws = [0.5, 1.0, 1.5, 2.0].map(x => shoreControls(botAt(x, 63.2, 0.5), target));
    for (const controls of yaws) expect(controls).toMatchObject({ forward: true, jump: true, sprint: false });
    const spread = Math.max(...yaws.map(c => c!.yaw)) - Math.min(...yaws.map(c => c!.yaw));
    expect(spread).toBeLessThan(0.05);
  });
  it('hands back to the route search farther than 4 m, from dry land, or with a hazard beside the line', () => {
    expect(SHORE_M).toBe(4);
    expect(shoreControls(botAt(-3.5, 63.2, 0.5), target)).toBeNull();
    expect(shoreControls(botAt(3.5, 64, 0.5), target)).toBeNull();
    expect(shoreControls(botAt(0.5, 63.2, 0.5), target, () => false)).toBeNull();
    const lavaBeside = { entity: { position: { x: 1.5, y: 63.2, z: 0.5 } }, blockAt: (p: { x: number; y: number; z: number }) => ({ name: p.z === 1 && p.y === 64 && p.x === 3 ? 'lava' : ground(p.x, p.y) }) };
    expect(shoreControls(lavaBeside, target)).toBeNull();
  });
});
