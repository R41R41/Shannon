import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { createMotorPort, nativeActionHost } from '../../src/services/minebot/execution/ActionExecution.js';
import { hiddenFromRoof, noteHiddenFromRoof } from '../../src/services/minebot/utils/huntEndermanCamp.js';
import { endermanMissCount, endermanStuckAway, noteStuckAngry, pickEnderman, skipForHunt, tallyEndermanFight, withMissStreak } from '../../src/services/minebot/utils/primitives/fight.js';

// 11/30 (bodymap): a motor port is made again for every act, and a note kept under the port was gone at the next act. The hunt's notes are kept under the body itself.
// Each test writes through one port and reads through another made from the same body.
const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
function body() {
  const bot: any = {
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5) }, registry, health: 20, game: { dimension: 'the_nether' },
    entities: { 7: { id: 7, name: 'enderman', position: new Vec3(14.5, 64, 0.5), isValid: true, height: 2.9, width: 0.6, metadata: [0, null, false, false] } } as Record<number, any>,
    inventory: { items: () => [], slots: new Array(46).fill(null) },
    blockAt: (p: Vec3) => {
      const at = p.floored();
      const name = at.y < 64 ? 'warped_nylium' : 'air';
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', position: at };
    },
  };
  return bot;
}
const stop = (id: number, reason: string) => ({ ok: false, reason, text: `fight 止まった ${reason}: enderman #${id} x` });

describe('the hunt notes outlive the act (two ports of one body)', () => {
  it('the two ports are one body', () => {
    const bot = body();
    expect(nativeActionHost(createMotorPort(bot))).toBe(bot);
    expect(createMotorPort(bot)).not.toBe(createMotorPort(bot));
  });

  it('stuck-angry: noted through one port, read through the other', () => {
    const bot = body();
    noteStuckAngry(createMotorPort(bot), 7, { x: 14, y: 64, z: 0 });
    expect(endermanStuckAway(createMotorPort(bot), bot.entities[7])).toBe(true);
  });
  it('stuck-angry: not carried over a death-less change of world (the dimension)', () => {
    const bot = body();
    noteStuckAngry(createMotorPort(bot), 7, { x: 14, y: 64, z: 0 });
    bot.game.dimension = 'overworld';
    expect(endermanStuckAway(createMotorPort(bot), bot.entities[7])).toBe(false);
  });

  it('misses: the count grows across ports, is forgotten after 10 minutes and in another world', () => {
    const bot = body();
    for (let i = 0; i < 3; i++) withMissStreak(createMotorPort(bot), stop(7, 'limit_time') as any);
    expect(endermanMissCount(createMotorPort(bot), 7)).toBe(3);
    expect(endermanMissCount(createMotorPort(bot), 7, Date.now() + 600_001)).toBe(0);
    bot.game.dimension = 'overworld';
    expect(endermanMissCount(createMotorPort(bot), 7)).toBe(0);
  });

  it('tallies: the second hand at one enderman is the second, whichever port the first was through', () => {
    const bot = body();
    expect(tallyEndermanFight(createMotorPort(bot), 7, 1_000, 0).hands).toBe(1);
    expect(tallyEndermanFight(createMotorPort(bot), 7, 1_000, 0).hands).toBe(2);
  });

  it('hidden from the roof: noted through one port, read through the other', () => {
    const bot = body();
    noteHiddenFromRoof(createMotorPort(bot), 7, { x: 0, y: 64, z: 0 }, { x: 14, y: 64, z: 0 });
    expect(hiddenFromRoof(createMotorPort(bot), bot.entities[7])).toEqual({ x: 0, y: 64, z: 0 });
  });

  it('skipped for the hunt: left out of the pick through the other port too', () => {
    const bot = body();
    expect(pickEnderman(createMotorPort(bot))?.id).toBe(7);
    skipForHunt(createMotorPort(bot), 7);
    expect(pickEnderman(createMotorPort(bot))).toBeNull();
  });
});
