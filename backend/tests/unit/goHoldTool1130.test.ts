import { describe, expect, it } from 'vitest';
import { createGround, stepContext } from '../helpers/practiceGround.js';
import { go } from '../../src/services/minebot/utils/primitives/go.js';

// 11/30 (17 digs of the 11/29 shoot, about 100 s: granite and diorite dug with dirt in the hand): go digs by the route executor, which changes the hand itself and throws a failed change
// away. The hand is looked at right before every dig, and the go's own pick of the tool is put back when the go ends.
describe('go looks at the hand right before each dig of its way', () => {
  it('the change of the hand that fails once (a late server) does not leave the rock to the dirt: every block is dug with the pickaxe', async () => {
    const g = createGround({ pathfinder: true, at: [8, 64, 8] });
    try {
      g.bot.activeFurnaces = []; g.start();
      // A closed box of rock, three by three inside: the only way out is a dig.
      g.fill([6, 64, 6], [10, 67, 10], 'stone');
      g.fill([7, 64, 7], [9, 66, 9], 'air');
      g.give('stone_pickaxe', 1); g.give('dirt', 8);
      const own = g.bot.pathfinder.bestHarvestTool;
      const real = g.bot.equip;
      await real(g.slots.find((slot: any) => slot?.name === 'dirt'));
      let late = 1;
      g.bot.equip = async (item: any, where: any) => { if (late > 0 && /pickaxe/u.test(String(item?.name))) { late--; throw new Error('the server was late'); } return real(item, where); };
      const out = await go(stepContext(g.bot, undefined, 60), { goals: [{ x: 13, y: 64, z: 8 }], range: 0, canDig: ['stone'], maxDig: 8, seconds: 45 });
      expect(out.ok, out.text).toBe(true);
      expect(late).toBe(0);
      expect(g.dugLog.length).toBeGreaterThan(1);
      expect(g.dugLog.map(dug => dug.tool), JSON.stringify(g.dugLog)).toEqual(g.dugLog.map(() => 'stone_pickaxe'));
      expect(g.bot.pathfinder.bestHarvestTool).toBe(own);
    } finally { g.stop(); }
  }, 90_000);
});
