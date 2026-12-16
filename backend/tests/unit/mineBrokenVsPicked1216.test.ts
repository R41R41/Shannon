import { afterEach, describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { mine } from '../../src/services/minebot/utils/primitives/mine.js';

// 12/16 (the Nether check run): a reply said "done 14" and the pack held 2 more; the head could not tell the blocks broken from the items picked up. The reply now says both.
let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; });
const open = () => { ground?.stop(); ground = createGround({ pathfinder: true }); ground.bot.activeFurnaces = []; ground.start(); return ground; };
const cell = (x: number, y: number, z: number) => ({ x, y, z });

describe('mine: the blocks broken and the items picked up are said apart', () => {
  it('a drop that could not be picked up: "broke 1, took 0"', async () => {
    const g = open();
    g.fill([11, 64, 5], [13, 68, 12], 'stone');
    g.set(11, 65, 8, 'iron_ore');
    g.set(12, 66, 8, 'air');
    g.give('stone_pickaxe', 1);
    const realDig = g.bot.dig;
    g.bot.dig = async (block: any) => {
      const before = new Set(g.dropped().map((entity: any) => entity.id));
      await realDig(block);
      if (block.name !== 'iron_ore') return;
      for (const entity of g.dropped() as any[]) {
        if (before.has(entity.id)) continue;
        delete (g.bot.entities as any)[entity.id];
        g.drop('raw_iron', 1, new Vec3(12, 66, 8));
      }
    };
    const outcome = await mine(stepContext(g.bot, undefined, 100), { block: 'iron_ore', at: [cell(11, 65, 8)], count: 1, maxDig: 0, seconds: 90 });
    expect(g.countOf('raw_iron')).toBe(0);
    expect(outcome.text).toContain('壊したのは 1 個で、拾えたのは 0 個（1 個ぶんは拾えていない）');
  }, 120_000);

  it('when all that was broken is picked up, nothing is added', async () => {
    const g = open();
    g.fill([11, 64, 5], [13, 68, 12], 'stone');
    g.set(11, 65, 8, 'iron_ore');
    g.give('stone_pickaxe', 1);
    const outcome = await mine(stepContext(g.bot, undefined, 100), { block: 'iron_ore', at: [cell(11, 65, 8)], count: 1, seconds: 90 });
    expect(outcome.text).not.toContain('壊したのは');
  }, 120_000);
});
