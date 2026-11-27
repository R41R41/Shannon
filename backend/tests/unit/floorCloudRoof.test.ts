import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import * as danger from '../../src/services/minebot/utils/dragonDanger.js';
import { equipToHandVerified } from '../../src/services/minebot/utils/equipVerified.js';
import { coverChoice, installFloorReflexes, pillarBlockAt, riseWayAt, runDragonRetreat, shootersInReach, type FloorBody } from '../../src/services/minebot/utils/floorReflexes.js';
import { floorConfig } from '../../src/services/minebot/utils/floorConfig.js';
import { pillarUp } from '../../src/services/minebot/utils/primitives/pillarUp.js';
import { walk } from '../../src/services/minebot/utils/primitives/walk.js';
import { dig } from '../../src/services/minebot/utils/primitives/dig.js';

vi.mock('../../src/services/minebot/utils/primitives/pillarUp.js', () => ({ pillarUp: vi.fn(async () => ({ ok: true, text: 'ok' })) }));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({ walk: vi.fn(async () => ({ ok: true, text: 'ok' })) }));
vi.mock('../../src/services/minebot/utils/primitives/dig.js', () => ({ dig: vi.fn(async () => ({ ok: true, text: 'ok' })) }));

type Blocks = Map<string, string>;
const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
const SOLID = new Set(['end_stone', 'obsidian', 'cobblestone', 'acacia_planks', 'stone']);
const cellAt = (blocks: Blocks, p: Vec3) => {
  const at = p.floored(), name = blocks.get(key(at.x, at.y, at.z)) ?? 'air';
  return { name, boundingBox: SOLID.has(name) ? 'block' : 'empty', shapes: SOLID.has(name) ? [[0, 0, 0, 1, 1, 1]] : [], position: at };
};

/** An end-island pillar top: a disc of end stone, void around it. Every number is relative to the centre. */
function pillarTop(radius = 5.5) {
  const blocks: Blocks = new Map();
  for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) if (Math.hypot(x + 0.5, z + 0.5) <= radius) blocks.set(key(x, 62, z), 'end_stone');
  return blocks;
}
function walker(blocks: Blocks, at: Vec3, items: Array<{ name: string; count: number }> = []) {
  let yaw = 0;
  const yaws: number[] = [];
  const free = (x: number, z: number) => [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]].every(([dx, dz]) => !cellAt(blocks, new Vec3(x + dx!, 63.5, z + dz!)).shapes.length);
  const bot: any = Object.assign(new EventEmitter(), {
    game: { dimension: 'minecraft:the_end' }, health: 20, food: 20,
    entity: { id: 1, position: at.clone(), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: {},
    registry: { entitiesByName: { area_effect_cloud: { metadataKeys: ['radius', 'particle'] } } },
    inventory: { items: () => items, slots: [] },
    blockAt: (p: Vec3) => cellAt(blocks, p),
    look: (y: number) => { yaw = y; },
    setControlState: (control: string, value: boolean) => {
      if (control !== 'forward' || !value) return;
      yaws.push(yaw);
      const p = bot.entity.position, dx = -Math.sin(yaw) * 0.2, dz = -Math.cos(yaw) * 0.2;
      if (free(p.x + dx, p.z + dz)) bot.entity.position = p.offset(dx, 0, dz);
      else if (free(p.x + dx, p.z)) bot.entity.position = p.offset(dx, 0, 0);
      else if (free(p.x, p.z + dz)) bot.entity.position = p.offset(0, 0, dz);
    },
    clearControlStates: () => undefined,
  });
  return { bot, yaws };
}
const lyingCloud = (bot: any, at: Vec3) => { bot.entities[20] = { id: 20, name: 'area_effect_cloud', position: at, metadata: [7, { type: 'dragon_breath' }] }; };
const turn = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

describe('a cloud that lies over a short pillar top: the walk out is one heading, not two that cancel', () => {
  it('walks to the cloud edge and ends clear, with a heading that does not turn back (the pillar is shorter than the 5 m look-ahead)', async () => {
    const f = walker(pillarTop(), new Vec3(1.5, 63, 1.5));
    lyingCloud(f.bot, new Vec3(-2, 63, -4));
    expect(danger.dragonHazards(f.bot).some(h => h.kind === 'breath')).toBe(true);
    const done = await runDragonRetreat(f.bot, f.bot, 1);
    expect(done.ended).toBe('clear');
    expect(done.moved).toBeGreaterThan(1.5);
    expect(f.yaws.filter((y, i) => i > 0 && turn(y, f.yaws[i - 1]!) > 0.5)).toEqual([]);
    expect(danger.dragonHazards(f.bot).some(h => h.kind === 'breath')).toBe(false);
  });
  it('on open ground the ordinary straight-away heading is kept (no cloud-escape detour)', async () => {
    const f = walker(pillarTop(40), new Vec3(1.5, 63, 1.5));
    lyingCloud(f.bot, new Vec3(-2, 63, -4));
    const done = await runDragonRetreat(f.bot, f.bot, 1);
    expect(done.ended).toBe('clear');
    const away = Math.atan2(-(1.5 + 2), -(1.5 + 4)); // straight away from the cloud centre, as the game's yaw
    expect(turn(f.yaws[0]!, away)).toBeLessThan(0.05);
  });
});

describe('the cover lays no roof or wall round a body that a breath cloud is on or near', () => {
  const field = (cloud?: { centre: { x: number; y: number; z: number }; radius: number }) => {
    const blocks: Blocks = new Map();
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) blocks.set(key(x, 63, z), 'stone');
    const bot: any = {
      game: { dimension: 'minecraft:the_end' }, health: 20, food: 20, heldItem: null,
      entity: { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5), onGround: true }, entities: {},
      inventory: { items: () => [{ name: 'obsidian', count: 6 }], slots: [] },
      blockAt: (p: Vec3) => { const c = cellAt(blocks, p); return { ...c, solid: c.boundingBox === 'block' }; },
      setControlState: () => undefined, look: () => undefined, on: () => undefined,
    };
    bot.entities[2] = { id: 2, name: 'blaze', position: new Vec3(8.5, 66, 0.5), height: 1.8 };
    return { choose: (more = {}) => coverChoice(bot as FloorBody, shootersInReach(bot, bot.entity.position), 0, { noDig: true, steps: 2, ...(cloud ? { clouds: [cloud] } : {}), ...more }) };
  };
  it('without a cloud the corner is built as before', () => {
    expect(field().choose().cover).toMatchObject({ kind: 'seal', block: 'obsidian' });
  });
  it('a cloud on the body: no roof, no corner; the reason says why', () => {
    const choice = field({ centre: { x: 0.5, y: 64, z: 0.5 }, radius: 7 }).choose();
    expect(choice.cover).toBeNull();
    expect(choice.why).toContain('雲が近い');
  });
  it('a cloud whose edge is three blocks off counts as near; one farther does not', () => {
    expect(field({ centre: { x: 10.5, y: 64, z: 0.5 }, radius: 7 }).choose().cover).toBeNull();
    expect(field({ centre: { x: 12.5, y: 64, z: 0.5 }, radius: 7 }).choose().cover).toMatchObject({ kind: 'seal' });
  });
});

describe('the rise out of a cloud: what it puts, what it does first, and the real reason when it cannot', () => {
  const standing = (extra: Record<string, string> = {}, items = [{ name: 'obsidian', count: 6 }, { name: 'cobblestone', count: 2 }, { name: 'end_stone', count: 2 }]) => {
    const blocks: Blocks = new Map();
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) blocks.set(key(x, 62, z), 'end_stone');
    for (const [k, v] of Object.entries(extra)) blocks.set(k, v);
    return { bot: walker(blocks, new Vec3(0.5, 63, 0.5), items).bot as FloorBody };
  };
  const feet = { x: 0, y: 63, z: 0 };
  it('puts end stone, then cobblestone, and obsidian last; the ordinary pillar keeps the End\'s own two first', () => {
    const f = standing();
    expect(riseWayAt(f.bot, feet)).toEqual({ block: 'end_stone' });
    expect(pillarBlockAt(f.bot, feet, undefined, { rise: true })).toBe('end_stone');
    expect(riseWayAt(f.bot, feet, [{ name: 'obsidian', count: 9 }, { name: 'cobblestone', count: 1 }] as any)).toEqual({ block: 'cobblestone' });
    expect(riseWayAt(f.bot, feet, [{ name: 'obsidian', count: 9 }] as any)).toEqual({ block: 'obsidian' });
    expect(pillarBlockAt(f.bot, feet)).toBe('obsidian');
  });
  it('a roof over the head and room beside: turn and step there first', () => {
    const way = riseWayAt(standing({ [key(0, 65, 0)]: 'obsidian' }).bot, feet) as any;
    expect(way.block).toBe('end_stone');
    expect(Math.abs(way.stepTo.x - feet.x) + Math.abs(way.stepTo.z - feet.z)).toBe(1);
  });
  it('a roof and every side shut: a placed cobblestone roof is broken, an obsidian one is not', () => {
    const walls: Record<string, string> = {};
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) walls[key(dx!, 64, dz!)] = 'obsidian';
    const broken = riseWayAt(standing({ ...walls, [key(0, 65, 0)]: 'cobblestone' }).bot, feet) as any;
    expect(broken.block).toBe('end_stone'); expect(broken.roof).toEqual([{ x: 0, y: 65, z: 0 }]);
    const shut = riseWayAt(standing({ ...walls, [key(0, 65, 0)]: 'obsidian' }).bot, feet) as any;
    expect(shut.block).toBeNull();
    expect(shut.why).toContain('頭の上 (0,65,0) が obsidian で上がれない');
    expect(shut.why).toContain('丸石 2'); expect(shut.why).toContain('エンドストーン 2');
    expect(shut.why).not.toContain('手に入れる');
  });
  it('nothing to put: the old word (get blocks)', () => {
    const none = riseWayAt(standing({}, []).bot, feet) as any;
    expect(none.block).toBeNull(); expect(none.why).toContain('足元に積めるブロックが無い');
  });
});

describe('a pack tool equipped over the water bucket the hand was left on', () => {
  it('selects another hotbar slot first, so that the bucket is not put in the pack', async () => {
    const slots: any[] = new Array(46).fill(null);
    slots[36] = { name: 'iron_sword', type: 1 }; slots[37] = { name: 'water_bucket', type: 2 }; slots[38] = { name: 'cobblestone', type: 3 };
    const selected: number[] = [];
    const bot: any = {
      quickBarSlot: 1, inventory: { slots, items: () => slots.filter(Boolean) },
      setQuickBarSlot(slot: number) { selected.push(slot); bot.quickBarSlot = slot; },
      async equip() { bot.heldItem = { type: 9, name: 'diamond_pickaxe' }; },
      heldItem: slots[37],
    };
    const outcome = await equipToHandVerified(bot, { type: 9, name: 'diamond_pickaxe', slot: 20 });
    expect(outcome.held).toBe(true);
    expect(selected[0]).not.toBe(1);
    expect(slots[36 + selected[0]!]?.name).not.toBe('water_bucket');
  });
});

describe('the floor in a cloud it cannot walk out of, under a roof it made: the rise does what riseWayAt says first', () => {
  const small = (extra: Record<string, string>, items: Array<{ name: string; count: number }>) => {
    const blocks: Blocks = new Map();
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) blocks.set(key(x, 62, z), 'end_stone');
    for (const [k, v] of Object.entries(extra)) blocks.set(k, v);
    const f = walker(blocks, new Vec3(0.5, 63, 0.5), items);
    f.bot.setQuickBarSlot = () => undefined; f.bot.equip = async () => undefined; f.bot.consume = async () => undefined;
    lyingCloud(f.bot, new Vec3(0.5, 63, 0.5));
    return f;
  };
  const run = async (f: ReturnType<typeof small>) => {
    vi.mocked(pillarUp).mockClear(); vi.mocked(walk).mockClear(); vi.mocked(dig).mockClear();
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    f.bot.emit('physicsTick');
    const end = Date.now() + 2500;
    while (vi.mocked(pillarUp).mock.calls.length < 1 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setTimeout(resolve, 100));
  };
  const items = [{ name: 'obsidian', count: 4 }, { name: 'cobblestone', count: 2 }];
  it('an obsidian roof over the head with room on one side: it steps there, then lays the block (cobblestone, not obsidian)', async () => {
    const f = small({ [key(0, 65, 0)]: 'obsidian' }, items);
    await run(f);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(dig).not.toHaveBeenCalled();
    expect(vi.mocked(pillarUp).mock.calls[0]![1]).toEqual({ n: 1, block: 'cobblestone' });
  });
  it('a cobblestone roof and the neighbours roofed too: it breaks the roof, then lays the block', async () => {
    const roofs: Record<string, string> = { [key(0, 65, 0)]: 'cobblestone' };
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) roofs[key(dx!, 65, dz!)] = 'obsidian';
    const f = small(roofs, items);
    await run(f);
    expect(walk).not.toHaveBeenCalled();
    expect(vi.mocked(dig).mock.calls[0]![1]).toMatchObject({ at: [{ x: 0, y: 65, z: 0 }] });
    expect(pillarUp).toHaveBeenCalledTimes(1);
  });
  it('an obsidian roof and the neighbours roofed: nothing is broken or moved; the note names the real cause', async () => {
    const roofs: Record<string, string> = { [key(0, 65, 0)]: 'obsidian' };
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) roofs[key(dx!, 65, dz!)] = 'obsidian';
    const f = small(roofs, items);
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    vi.mocked(pillarUp).mockClear(); vi.mocked(dig).mockClear(); vi.mocked(walk).mockClear();
    f.bot.emit('physicsTick');
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(pillarUp).not.toHaveBeenCalled(); expect(dig).not.toHaveBeenCalled(); expect(walk).not.toHaveBeenCalled();
    const note = f.bot.reflexLedger.entriesSince(0).find((entry: any) => entry.kind === 'cover_none');
    expect(note?.detail).toContain('頭の上');
    expect(note?.detail).not.toContain('手に入れる');
  });
});
