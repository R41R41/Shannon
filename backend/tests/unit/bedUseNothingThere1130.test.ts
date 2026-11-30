import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeHandsSim, type Ground } from '../helpers/handsSim.js';
import { use } from '../../src/services/minebot/utils/primitives/use.js';
import { bedHeadFact, place } from '../../src/services/minebot/utils/primitives/place.js';
import { closedWord, stoppedLine } from '../../src/services/minebot/utils/actReport.js';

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
  it('clicks as before and, when no bed comes, says there is none and that no respawn point was set', async () => {
    const bed = { name: 'white_bed', count: 10, type: 7 };
    const { bot, clicks } = room([bed]);
    bot.heldItem = bed;
    const out = await use(ctx(bot), { item: 'white_bed', at: { x: 2, y: 64, z: 0 } });
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('no_bed_there');
    expect(out.text).toContain('にベッドは無い');
    expect(out.text).toContain('復活地点は決まらなかった');
    expect(out.text).toContain('cave_air');
    expect(clicks).toEqual(['2,64,0']);
  });

  it('says the click laid the bed, and that this use set no respawn point', async () => {
    const bed = { name: 'white_bed', count: 10, type: 7 };
    const solid: Record<string, string> = {};
    const { bot } = room([bed], solid);
    bot.heldItem = bed;
    bot.activateBlock = async () => { solid['2,64,0'] = 'white_bed'; bed.count -= 1; };
    const out = await use(ctx(bot), { item: 'white_bed', at: { x: 2, y: 64, z: 0 } });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('今 white_bed');
    expect(out.text).toContain('復活地点は決まっていない');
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

describe('the line of a bed that did not come', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('tells the head cell before the rest, so a line cut from the back keeps it', async () => {
    const floor = 64;
    const ground: Ground = (x, y, z) => (Math.abs(x) > 30 || Math.abs(z) > 30 ? null : y < floor ? 'mossy_stone_bricks' : 'air');
    const sim = makeHandsSim(ground, { start: [0.5, floor, 0.5], items: [{ name: 'white_bed', count: 3 }] });
    sim.bot.placeBlock = async () => { throw new Error('No block has been placed : the server did not answer within 1500ms (something may be standing in that cell)'); };
    let settled = false;
    const work = place({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'south', base: { x: 0, y: floor, z: 0 } },
      { block: 'white_bed', at: [{ x: 2, y: floor, z: 0 }] });
    work.then(() => { settled = true; }, () => { settled = true; });
    for (let elapsed = 0; elapsed < 30_000 && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
    const out = await work;
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('not_placed');
    const text = String(out.text), head = text.indexOf('頭の側は体の向き');
    expect(head).toBeGreaterThan(0);
    expect(head).toBeLessThan(text.indexOf('に当てた'));
    expect(head).toBeLessThan(text.indexOf('did not answer'));
    expect(stoppedLine(out.reason, text, 'air')).toContain('頭の側は体の向き');
  });

  it('has its own word for a bed that is not there, not the plain one for no path', () => {
    expect(closedWord('no_bed_there')).toBe('置けない');
  });
});
