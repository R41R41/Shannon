import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { use } from '../../src/services/minebot/utils/primitives/use.js';
import { bedHeadFact } from '../../src/services/minebot/utils/primitives/place.js';

// 11/30 stage 10: the bed was not laid (the server did not answer), and the use that followed said "used" over an empty cell. The numbers here are made up.
function room(items: Array<{ name: string; count: number; type?: number }>, solid: Record<string, string> = {}) {
  const keyOf = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const clicks: string[] = [];
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, onGround: true }, health: 20, food: 20, game: { dimension: 'overworld' }, entities: {},
    registry: { blocksByName: {}, itemsByName: {}, items: {} },
    inventory: { items: () => items.filter(item => item.count > 0), slots: new Array(46).fill(null) },
    heldItem: null as any,
    blockAt: (p: Vec3) => {
      const position = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
      const name = solid[keyOf(position)] ?? (position.y < 63 ? 'stone' : 'cave_air');
      return { name, boundingBox: name === 'cave_air' ? 'empty' : 'block', position };
    },
    activateBlock: async (block: any) => { clicks.push(keyOf(block.position)); },
    activateItem: () => { clicks.push('air'); }, deactivateItem: () => undefined,
    equip: async (item: any) => { bot.heldItem = item; },
    setControlState: () => undefined, clearControlStates: () => undefined,
  });
  return { bot, clicks };
}
const ctx = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } });

describe('use of a bed item on a cell that holds no bed', () => {
  it('says there is no bed there and that no respawn point was set, and clicks nothing', async () => {
    const bed = { name: 'white_bed', count: 10, type: 7 };
    const { bot, clicks } = room([bed]);
    bot.heldItem = bed;
    const out = await use(ctx(bot), { item: 'white_bed', at: { x: 2, y: 64, z: 0 } });
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('no_bed_there');
    expect(out.text).toContain('にベッドは無い');
    expect(out.text).toContain('復活地点は決まらなかった');
    expect(out.text).toContain('cave_air');
    expect(clicks).toEqual([]);
  });

  it('leaves another item on an empty cell as it was (still a plain click that is told)', async () => {
    const stick = { name: 'stick', count: 3, type: 9 };
    const { bot } = room([stick]);
    bot.heldItem = stick;
    const out = await use(ctx(bot), { item: 'stick', at: { x: 2, y: 64, z: 0 } });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('使った');
  });
});

describe('a bed that did not come says where its head would lie', () => {
  it('names the cell past the target in the way the body faces and what it holds', () => {
    // yaw 0 faces north (z decreasing): the head cell is one north of the target.
    const { bot } = room([], { '2,64,-1': 'mossy_stone_bricks' });
    const fact = bedHeadFact(bot, { x: 2, y: 64, z: 0 }, 'white_bed');
    expect(fact).toContain('2 マス');
    expect(fact).toContain('北');
    expect(fact).toContain('mossy_stone_bricks');
  });

  it('says nothing for a block that is not a bed', () => {
    const { bot } = room([]);
    expect(bedHeadFact(bot, { x: 2, y: 64, z: 0 }, 'cobblestone')).toBe('');
  });
});
