import { afterEach, describe, expect, it } from 'vitest';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { mine } from '../../src/services/minebot/utils/primitives/mine.js';

// 11/24 trial, 00:34 (iron 38 below, maxDig 80, 120 s): the way to the ore was cut at the approach's 15 s with a third of it dug, and the vein was left as "cannot be reached".
// A way that was digging when the cap came is walked on. Practice ground (tests/helpers/practiceGround), no API.
let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; });

describe('mine: a long way down to a vein', () => {
  it('walks the whole way when it keeps digging, and mines the vein', async () => {
    const g = createGround({ pathfinder: true, at: [2, 64, 2] }); g.bot.activeFurnaces = []; g.start(); ground = g;
    const ORE = { x: 10, y: 42, z: 12 };
    g.set(10, 42, 12, 'iron_ore'); g.set(10, 43, 12, 'iron_ore'); g.set(11, 42, 12, 'iron_ore'); g.set(10, 41, 12, 'andesite'); g.set(9, 42, 12, 'andesite');
    g.give('stone_pickaxe', 1);
    const outcome = await mine(stepContext(g.bot, undefined, 120), { block: 'iron_ore', at: [ORE], count: 3, canDig: ['stone', 'dirt', 'gravel'], maxDig: 80, seconds: 120 });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain('raw_iron×3');
  }, 200_000);
});
