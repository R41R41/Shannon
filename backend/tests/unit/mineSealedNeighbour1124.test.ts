import { afterEach, describe, expect, it } from 'vitest';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { mine } from '../../src/services/minebot/utils/primitives/mine.js';

// 11/24 trial, 00:32 (iron 7 below the ground, canDig stone and dirt): a rock beside the ore that canDig does not name (andesite) was raised by go to the ground over it, the
// body "arrived" there, and mine said "went beside it, cannot reach or see" and left the ore. The cells beside an ore that the hand may not dig are not goals.
// Practice ground (tests/helpers/practiceGround), no API.
let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; });
const ORE = { x: 10, y: 57, z: 8 };

const build = () => {
  ground?.stop();
  const g = createGround({ pathfinder: true, at: [2, 64, 2] }); g.bot.activeFurnaces = []; g.start(); ground = g;
  g.set(ORE.x, ORE.y, ORE.z, 'iron_ore');
  g.set(ORE.x, ORE.y - 1, ORE.z, 'andesite');
  g.set(ORE.x, ORE.y, ORE.z + 1, 'andesite');
  g.give('stone_pickaxe', 1);
  return g;
};

describe('mine: the cells beside an ore that the hand may not dig', () => {
  it('walks to a cell beside the ore that it may dig, and mines it (not to the ground over a rock it may not dig)', async () => {
    const g = build();
    const outcome = await mine(stepContext(g.bot, undefined, 90), { block: 'iron_ore', at: [ORE], count: 1, canDig: ['stone', 'dirt'], seconds: 90 });
    console.log(outcome.ok, outcome.reason, outcome.text);
    expect(outcome.ok).toBe(true);
  }, 200_000);

  it('says the rock that canDig lacks when every cell beside the ore is a rock it may not dig', async () => {
    const g = build();
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, -1]]) g.set(ORE.x + dx, ORE.y + dy, ORE.z + dz, 'andesite');
    const outcome = await mine(stepContext(g.bot, undefined, 90), { block: 'iron_ore', at: [ORE], count: 1, canDig: ['stone', 'dirt'], seconds: 90 });
    console.log(outcome.ok, outcome.reason, outcome.text);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain('andesite');
    expect(outcome.text).toContain('canDig');
  }, 200_000);

  // 12/16: the closing 「（鉱石は岩の中にある）」 was said for a log walled in by leaves too, and the head read it as the wrong scene.
  it('says 「鉱石は岩の中にある」 only when the block to mine is an ore', async () => {
    const g = build();
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, -1]]) g.set(ORE.x + dx, ORE.y + dy, ORE.z + dz, 'andesite');
    const ore = await mine(stepContext(g.bot, undefined, 90), { block: 'iron_ore', at: [ORE], count: 1, canDig: ['stone', 'dirt'], seconds: 90 });
    expect(ore.text).toContain('鉱石は岩の中にある');
    g.set(ORE.x, ORE.y, ORE.z, 'oak_log');
    const log = await mine(stepContext(g.bot, undefined, 90), { block: 'oak_log', at: [ORE], count: 1, canDig: ['stone', 'dirt'], seconds: 90 });
    expect(log.text).toContain('canDig');
    expect(log.text).not.toContain('鉱石は岩の中にある');
  }, 200_000);
});
