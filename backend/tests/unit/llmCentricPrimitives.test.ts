import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import { installPromptPlace } from '../../src/services/minebot/utils/promptPlace.js';

// The parts of act, one by one (design mb-llm-centric 4: "部品ごとの小さな試験"): what each refuses and how exactly it says so.
// A fake body; the server-confirmed dig and the dig guard's reading of hostiles are replaced, nothing else.
const exposure = vi.hoisted(() => ({ threats: [] as Array<{ name: string; id?: number; distance: number; position: { x: number; y: number; z: number } }> }));
vi.mock('../../src/services/minebot/utils/exposureGuard.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/exposureGuard.js')>();
  return { ...actual, threatsExposedBy: () => exposure.threats };
});
vi.mock('../../src/services/minebot/utils/digBlockVerified.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/digBlockVerified.js')>();
  return { ...actual, digBlockVerified: vi.fn(async (bot: any, block: any) => { bot.__dug.push(`${block.position.x},${block.position.y},${block.position.z}`); bot.__blocks.set(`${block.position.x},${block.position.y},${block.position.z}`, { name: 'air', boundingBox: 'empty' }); return { stateId: 0, blockName: 'air' }; }) };
});

const { dig, exposeAllows } = await import('../../src/services/minebot/utils/primitives/dig.js');
const { place, nearbyPlaceable } = await import('../../src/services/minebot/utils/primitives/place.js');
const { craft } = await import('../../src/services/minebot/utils/primitives/craft.js');
const { whyBlocked, reachFacts } = await import('../../src/services/minebot/utils/primitives/walk.js');
const { aimPitch, bowSpeed } = await import('../../src/services/minebot/utils/primitives/shoot.js');
const { eat } = await import('../../src/services/minebot/utils/primitives/body.js');
const { furnace } = await import('../../src/services/minebot/utils/primitives/furnace.js');
const { chest } = await import('../../src/services/minebot/utils/primitives/chest.js');
const { pillarUp } = await import('../../src/services/minebot/utils/primitives/pillarUp.js');
const { use, lineBlocker } = await import('../../src/services/minebot/utils/primitives/use.js');
const { aroundText } = await import('../../src/services/minebot/utils/actReport.js');
const { bodyReader } = await import('../../src/services/minebot/utils/localMap.js');
const { foodPointsOf } = await import('../../src/services/minebot/utils/foodPoints.js');

function body(items: Array<{ name: string; count: number; type?: number }> = []) {
  const blocks = new Map<string, any>();
  const bot: any = Object.assign(new EventEmitter(), {
    __blocks: blocks, __dug: [] as string[],
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, onGround: true },
    health: 20, food: 20, game: { dimension: 'overworld' }, entities: {},
    registry: { blocksByName: { cobblestone: { id: 1 }, stone: { id: 2 } }, itemsByName: {}, items: {} },
    inventory: { items: () => items, slots: new Array(46).fill(null) },
    heldItem: null,
    blockAt: (p: Vec3) => {
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      const position = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
      if (blocks.has(key)) return { diggable: true, hardness: 1, ...blocks.get(key), position };
      return position.y < 64 ? { name: 'stone', boundingBox: 'block', diggable: true, hardness: 1.5, position } : { name: 'air', boundingBox: 'empty', position };
    },
    setControlState: () => undefined, clearControlStates: () => undefined,
  });
  return bot;
}
const ctx = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } });

describe('dig', () => {
  it('passes an empty cell, refuses a chest without take, bedrock, and a cell out of reach', async () => {
    const bot = body();
    bot.__blocks.set('1,64,0', { name: 'chest', boundingBox: 'block' });
    bot.__blocks.set('0,62,1', { name: 'bedrock', boundingBox: 'block', diggable: false });
    const chestOut = await dig(ctx(bot), { at: [{ x: 1, y: 65, z: 0 }, { x: 1, y: 64, z: 0 }] });
    expect(chestOut.reason).toBe('protected');
    expect(chestOut.text).toContain('(1,65,0) は既に air（掘らずに次へ）');
    // r8: the stop says whose it is not known to be, and names the hand's real field (takeOk; it said "take:true", which no hand has).
    expect(chestOut.text).toContain('誰の物か分からない');
    expect(chestOut.text).toContain('takeOk:true');
    expect((await dig(ctx(bot), { at: [{ x: 0, y: 62, z: 1 }] })).reason).toBe('unbreakable');
    expect((await dig(ctx(bot), { at: [{ x: 0, y: 63, z: 9 }] })).reason).toBe('out_of_reach');
  });
  it('refuses the block under the feet over a dangerous drop', async () => {
    const bot = body();
    for (let y = 50; y < 63; y++) bot.__blocks.set(`0,${y},0`, { name: 'air', boundingBox: 'empty' });
    expect((await dig(ctx(bot), { at: [{ x: 0, y: 63, z: 0 }] })).reason).toBe('footing');
  });
  it('run 58: refuses the block under the feet over water (no damage, but no floor to climb out from), and still digs a block beside it', async () => {
    const bot = body();
    bot.__blocks.set('0,62,0', { name: 'air', boundingBox: 'empty' });
    bot.__blocks.set('0,61,0', { name: 'water', boundingBox: 'empty' });
    bot.__blocks.set('1,62,0', { name: 'water', boundingBox: 'empty' });
    const refused = await dig(ctx(bot), { at: [{ x: 0, y: 63, z: 0 }] });
    expect(refused.reason).toBe('footing');
    expect(refused.text).toContain('下の水 (0,61,0) に落ちる');
    expect(refused.text).toContain('横の固い床へ動いてから');
    expect(bot.__dug).toEqual([]);
    const beside = await dig(ctx(bot), { at: [{ x: 1, y: 63, z: 0 }], collect: false });
    expect(beside.ok).toBe(true);
    expect(bot.__dug).toEqual(['1,63,0']);
  });
  it('says which hostile a dig lets in, from where and how far, and digs with exposeOk (all, or the kind)', async () => {
    const bot = body();
    exposure.threats = [{ name: 'blaze', id: 41, distance: 6.04, position: { x: 5, y: 66, z: 3 } }];
    const refused = await dig(ctx(bot), { at: [{ x: 1, y: 63, z: 0 }] });
    expect(refused.reason).toBe('threat_exposed');
    expect(refused.text).toContain('blaze（id 41、(5,66,3) 自分から東5・南3・上2、6.0m）');
    expect(exposeAllows(['blaze'], 'blaze')).toBe(true);
    expect(exposeAllows(['zombie'], 'blaze')).toBe(false);
    const named = await dig(ctx(bot), { at: [{ x: 1, y: 63, z: 0 }], exposeOk: ['blaze'], collect: false });
    expect(named.ok).toBe(true);
    expect(bot.__dug).toEqual(['1,63,0']);
    expect((await dig(ctx(bot), { at: [{ x: -1, y: 63, z: 0 }], exposeOk: ['zombie'] })).reason).toBe('threat_exposed');
    exposure.threats = [];
  });
});

describe('place', () => {
  it.each([true, false])('rechecks a creature after aiming and before a native placement (enters=%s)', async enters => {
    const item = { name: 'cobblestone', count: 3, type: 1 };
    const bot = body([item]); bot.heldItem = item;
    const creature = { id: 7, name: 'wither_skeleton', width: .7, height: 2.4, position: new Vec3(5, 64, .5) };
    bot.entities[7] = creature;
    bot.lookAt = vi.fn(async () => { if (enters) creature.position = new Vec3(1.5, 64, .5); });
    const native = bot._placeBlockWithOptions = vi.fn(async (reference: any, face: Vec3, options: any) => {
      expect(options.forceLook).toBe('ignore');
      const destination = reference.position.plus(face);
      bot.__blocks.set(`${destination.x},${destination.y},${destination.z}`, { name: 'cobblestone', boundingBox: 'block' });
    });
    installPromptPlace(bot);
    const outcome = await place(ctx(bot), { block: 'cobblestone', at: [{ x: 1, y: 64, z: 0 }] });
    expect(bot.lookAt).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(!enters);
    if (enters) {
      expect(outcome.reason).toBe('creature_in_cell');
      expect(outcome.progress).toMatchObject({ done: 0, left: 1 });
      expect(native).not.toHaveBeenCalled();
    } else expect(native).toHaveBeenCalledTimes(1);
  });

  // S1 lab 11/8: the body stood at x 141.1 and a wall at x 140 was refused as its feet's cell three times while blazes shot in.
  it.each([true, false])('steps to the middle of its own column before a cell only under its box\'s edge (moves=%s)', async moves => {
    const item = { name: 'cobblestone', count: 3, type: 1 };
    const bot = body([item]); bot.heldItem = item;
    bot.entity.position = new Vec3(1.1, 64, 0.5);
    bot.lookAt = vi.fn(async () => undefined);
    const controls: string[] = [];
    bot.setControlState = (control: string, on: boolean) => {
      if (on) controls.push(control);
      if (moves && control === 'forward' && on) bot.entity.position = new Vec3(1.5, 64, 0.5);
    };
    const native = bot._placeBlockWithOptions = vi.fn(async (reference: any, face: Vec3) => {
      const destination = reference.position.plus(face);
      bot.__blocks.set(`${destination.x},${destination.y},${destination.z}`, { name: 'cobblestone', boundingBox: 'block' });
    });
    installPromptPlace(bot);
    const outcome = await place(ctx(bot), { block: 'cobblestone', at: [{ x: 0, y: 64, z: 0 }] });
    expect(controls).toEqual(expect.arrayContaining(['sneak', 'forward']));
    if (moves) {
      expect(outcome.ok).toBe(true);
      expect(native).toHaveBeenCalledTimes(1);
    } else {
      expect(outcome.reason).toBe('body_in_cell');
      expect(native).not.toHaveBeenCalled();
    }
  });

  it('does not step for its own column (the feet\'s cell is refused as before)', async () => {
    const bot = body([{ name: 'cobblestone', count: 3, type: 1 }]);
    const controls: string[] = [];
    bot.setControlState = (control: string, on: boolean) => { if (on) controls.push(control); };
    expect((await place(ctx(bot), { block: 'cobblestone', at: [{ x: 0, y: 64, z: 0 }] })).reason).toBe('body_in_cell');
    expect(controls).toEqual([]);
  });

  it('refuses a taken cell, the body\'s own cell, a cell with nothing to set against, and a block not carried', async () => {
    const stoneItem = [{ name: 'cobblestone', count: 3, type: 1 }];
    const bot = body(stoneItem);
    expect((await place(ctx(bot), { block: 'cobblestone', at: [{ x: 1, y: 63, z: 0 }] })).reason).toBe('occupied');
    expect((await place(ctx(bot), { block: 'cobblestone', at: [{ x: 0, y: 64, z: 0 }] })).reason).toBe('body_in_cell');
    expect((await place(ctx(bot), { block: 'cobblestone', at: [{ x: 2, y: 67, z: 0 }] })).reason).toBe('nothing_to_set_against');
    expect((await place(ctx(body()), { block: 'cobblestone', at: [{ x: 1, y: 64, z: 0 }] })).reason).toBe('missing_item');
    expect((await place(ctx(bot), { block: 'wheat_seeds', at: [{ x: 1, y: 64, z: 0 }] })).reason).toBe('invalid_block');
  });

  // Run 27: six places refused (on her own feet cell, on a rail, in the air) and nothing said why, or what would do.
  it('says why in plain words (her feet, her head, a taken cell, nothing to set against) and names up to three cells nearby that would take it', async () => {
    const bot = body([{ name: 'cobblestone', count: 3, type: 1 }]);
    const feet = await place(ctx(bot), { block: 'cobblestone', at: [{ x: 0, y: 64, z: 0 }] });
    expect(feet.reason).toBe('body_in_cell');
    expect(feet.text).toContain('自分の足のマス');
    expect(feet.text).toContain('近くの置ける所: (-1,64,0) 下の面に, (0,64,-1) 下の面に, (0,64,1) 下の面に');
    const head = await place(ctx(bot), { block: 'cobblestone', at: [{ x: 0, y: 65, z: 0 }] });
    expect(head.reason).toBe('body_in_cell');
    expect(head.text).toContain('自分の頭のマス');
    expect(head.text).toContain('近くの置ける所: ');
    // A taken cell says what it holds; a rail is not air, and a solid neighbour is told from its side.
    bot.__blocks.set('1,64,0', { name: 'rail', boundingBox: 'empty' });
    const rail = await place(ctx(bot), { block: 'cobblestone', at: [{ x: 1, y: 64, z: 0 }] });
    expect(rail.reason).toBe('occupied');
    expect(rail.text).toContain('そのマスは rail');
    expect(rail.text).toContain('近くの置ける所: ');
    expect(rail.text).not.toContain('(1,64,0) 下の面に');
    // The mid-air cell: nothing solid on six sides.
    const air = await place(ctx(bot), { block: 'cobblestone', at: [{ x: 2, y: 67, z: 0 }] });
    expect(air.reason).toBe('nothing_to_set_against');
    expect(air.text).toContain('支えになる面が無い（6面とも空気）');
    expect(air.text).toContain('近くの置ける所: ');
    // The nearest to the asked cell first; none of the body's own cells, none that is not air, none without a solid face.
    const near = nearbyPlaceable(bot, { x: 0, y: 64, z: 0 });
    expect(near).toHaveLength(3);
    expect(near.every(entry => /^\(-?\d+,-?\d+,-?\d+\) (下|北|南|西|東|上)の面に$/u.test(entry))).toBe(true);
    expect(near.join(' ')).not.toContain('(0,64,0)');
    expect(nearbyPlaceable(body(), { x: 0, y: 64, z: 0 }, 0)).toEqual([]);
  });

  it('keeps the act\'s line within 160 characters with the nearby cells, and says what the cell holds once', async () => {
    const { runAct, ACT_HANDS } = await import('../../src/services/minebot/instantSkills/act.js');
    const bot = body([{ name: 'cobblestone', count: 3, type: 1 }]);
    bot.__blocks.set('1,64,0', { name: 'oak_pressure_plate', boundingBox: 'empty' });
    const parse = (result: { result: string }) => JSON.parse(result.result);
    const feet = parse(await runAct(bot, ACT_HANDS.parse([{ do: 'place', block: 'cobblestone', at: [{ x: 0, y: 64, z: 0 }] }])));
    expect(feet.lines[0].line.startsWith('置けない: ')).toBe(true);
    expect(feet.lines[0].line).toContain('自分の足のマス');
    expect(feet.lines[0].line).toContain('近くの置ける所: (-1,64,0) 下の面に');
    expect(feet.lines[0].line.length).toBeLessThanOrEqual(160);
    const taken = parse(await runAct(bot, ACT_HANDS.parse([{ do: 'place', block: 'cobblestone', at: [{ x: 1, y: 64, z: 0 }] }])));
    expect(taken.lines[0].line.match(/そのマスは/gu)).toHaveLength(1);
    expect(taken.lines[0].line).toContain('そのマスは oak_pressure_plate');
    expect(taken.lines[0].line.length).toBeLessThanOrEqual(160);
    // Far from the origin (long coordinates): fewer cells are listed, and the line is still within 160.
    const far = body([{ name: 'cobblestone', count: 3, type: 1 }]);
    far.entity.position = new Vec3(-12345.5, 64, 23456.5);
    far.blockAt = (p: Vec3) => {
      const position = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
      return position.y < 64 ? { name: 'stone', boundingBox: 'block', diggable: true, hardness: 1.5, position } : { name: 'air', boundingBox: 'empty', position };
    };
    const long = parse(await runAct(far, ACT_HANDS.parse([{ do: 'place', block: 'cobblestone', at: [{ x: -12346, y: 64, z: 23456 }] }])));
    expect(long.lines[0].line.length).toBeLessThanOrEqual(160);
    expect(long.lines[0].line).toContain('近くの置ける所: (-12347,64,23456) 下の面に');
  });
});

describe('craft', () => {
  it('needs a table in reach and never sets one down, and names what is short', async () => {
    const bot = body();
    bot.registry.itemsByName = { stone_pickaxe: { id: 10 }, oak_planks: { id: 11 } };
    bot.registry.items = { 12: { name: 'oak_log' } };
    bot.world = { getColumns: () => [] };
    bot.recipesAll = (id: number, _meta: unknown, table: unknown) => id === 10 ? (table === true ? [{ requiresTable: true }] : [])
      : table === null ? [{ result: { count: 4 }, delta: [{ id: 12, count: -1 }, { id: 11, count: 4 }] }] : [];
    const noTable = await craft(ctx(bot), { item: 'stone_pickaxe' });
    expect(noTable.reason).toBe('no_table_in_reach');
    expect(noTable.text).toContain('48m 内に無い');
    const short = await craft(ctx(bot), { item: 'oak_planks', count: 8 });
    expect(short.reason).toBe('missing_material');
    expect(short.text).toContain('oak_log 2（持っている 0／要る 2）');
  });

  it('says the table is missing when a table recipe has all it wants, not the hand recipe\'s shortfall (12/16, nuggets into an ingot)', async () => {
    const bot = body([{ name: 'gold_nugget', count: 10, type: 30 }]);
    bot.registry.itemsByName = { gold_ingot: { id: 20 } };
    bot.registry.items = { 30: { name: 'gold_nugget' }, 31: { name: 'gold_block' } };
    bot.world = { getColumns: () => [] };
    bot.recipesAll = (id: number, _meta: unknown, table: unknown) => id !== 20 ? []
      : table === true ? [{ requiresTable: true, result: { count: 1 }, delta: [{ id: 30, count: -9 }, { id: 20, count: 1 }] }]
        : table === null ? [{ result: { count: 9 }, delta: [{ id: 31, count: -1 }, { id: 20, count: 9 }] }] : [];
    const out = await craft(ctx(bot), { item: 'gold_ingot' });
    expect(out.reason).toBe('no_table_in_reach');
    expect(out.text).toContain('作業台の作り方なら材料はそろっている');
    expect(out.text).toContain('make なら 16m 内の作業台まで歩くか');
    expect(out.text).not.toContain('gold_block');
    const two = await craft(ctx(bot), { item: 'gold_ingot', count: 2 });
    expect(two.reason).toBe('missing_material');
  });
});

describe('walk: what stops a walk on the straight line', () => {
  it('names the wall and the drop', () => {
    const bot = body();
    bot.__blocks.set('3,64,0', { name: 'stone', boundingBox: 'block' });
    bot.__blocks.set('3,65,0', { name: 'stone', boundingBox: 'block' });
    expect(whyBlocked(bot, { x: 0, y: 64, z: 0 }, { x: 6, y: 64, z: 0 })).toMatchObject({ reason: 'wall', at: { x: 3, y: 64, z: 0 } });
    const cliff = body();
    for (let y = 55; y < 64; y++) cliff.__blocks.set(`0,${y},-2`, { name: 'air', boundingBox: 'empty' });
    expect(whyBlocked(cliff, { x: 0, y: 64, z: 0 }, { x: 0, y: 64, z: -5 })).toMatchObject({ reason: 'drop', at: { x: 0, y: 64, z: -2 } });
    const step = body();
    step.__blocks.set('2,64,0', { name: 'stone', boundingBox: 'block' });
    expect(whyBlocked(step, { x: 0, y: 64, z: 0 }, { x: 4, y: 65, z: 0 })).toBeNull();
  });
});

describe('shoot: the arrow\'s fall', () => {
  it('a full draw is speed 3; the aim rises with distance and a far mark is out of reach', () => {
    expect(bowSpeed(1)).toBe(3);
    expect(bowSpeed(0.5)).toBeCloseTo((0.25 + 1) / 3 * 3, 5);
    const near = aimPitch(3, 10, 0)!, far = aimPitch(3, 40, 0)!;
    expect(near.pitch).toBeGreaterThan(0);
    expect(far.pitch).toBeGreaterThan(near.pitch);
    expect(far.ticks).toBeGreaterThan(near.ticks);
    expect(aimPitch(3, 400, 0)).toBeNull();
  });
});

describe('the small parts', () => {
  it('eat refuses at a full bar; furnace and chest refuse what is not one; pillarUp stops at a ceiling; a bucket only fills at a source', async () => {
    const bot = body([{ name: 'bread', count: 2, type: 5 }]);
    // Continue contracts (1): a fed body that cannot eat holds the aim already (ok, goal already, code food_full), not a failure.
    expect(await eat(ctx(bot), { item: 'bread' })).toMatchObject({ ok: true, goal: 'already', code: 'food_full' });
    expect((await furnace(ctx(bot), { at: { x: 1, y: 63, z: 0 } })).reason).toBe('not_furnace');
    expect((await chest(ctx(bot), { at: { x: 1, y: 63, z: 0 } })).reason).toBe('not_container');
    bot.__blocks.set('0,66,0', { name: 'stone', boundingBox: 'block' });
    bot.registry.blocksByName.dirt = { id: 3 };
    const pillar = await pillarUp(ctx(bot), { n: 2, block: 'dirt' });
    expect(pillar.reason).toBe('missing_item');
    const withDirt = body([{ name: 'dirt', count: 4, type: 3 }]);
    withDirt.registry.blocksByName.dirt = { id: 3 };
    withDirt.__blocks.set('0,66,0', { name: 'stone', boundingBox: 'block' });
    const ceiling = await pillarUp(ctx(withDirt), { n: 2, block: 'dirt' });
    expect(ceiling.reason).toBe('ceiling');
    expect(ceiling.text).toContain('(0,66,0)');
    const water = body([{ name: 'bucket', count: 1, type: 7 }]);
    water.heldItem = { name: 'bucket', type: 7 };
    water.__blocks.set('1,64,0', { name: 'water', boundingBox: 'empty', getProperties: () => ({ level: 3 }) });
    const flowing = await use(ctx(water), { item: 'bucket', at: { x: 1, y: 64, z: 0 } });
    expect(flowing.reason).toBe('not_source');
    expect(flowing.text).toContain('流れ 3');
  });
  it('a full bucket at a solid block with a face pours into the cell on that side (stronghold s06: the waterfall down to a cave)', async () => {
    const pour = () => {
      const bot = body([{ name: 'water_bucket', count: 1, type: 8 }]);
      bot.heldItem = { name: 'water_bucket', type: 8 };
      const looked: Vec3[] = [];
      Object.assign(bot, { lookAt: async (p: Vec3) => { looked.push(p); }, _client: { write: () => undefined },
        activateItem: () => { bot.heldItem = { name: 'bucket', type: 7 }; } });
      return { bot, looked };
    };
    const under = pour();
    const feet = await use(ctx(under.bot), { item: 'water_bucket', at: { x: 0, y: 63, z: 0 }, against: 'up' });
    expect(feet).toMatchObject({ ok: true, at: { x: 0, y: 64, z: 0 } });
    expect(under.looked[0]).toMatchObject({ x: 0.5, y: 64, z: 0.5 });
    const hole = pour();
    hole.bot.__blocks.set('1,63,-1', { name: 'air', boundingBox: 'empty' });
    const beside = await use(ctx(hole.bot), { item: 'water_bucket', at: { x: 1, y: 63, z: 0 }, against: 'north' });
    expect(beside).toMatchObject({ ok: true, at: { x: 1, y: 63, z: -1 } });
    expect(hole.looked[0]).toMatchObject({ x: 1.5, y: 63.5, z: 0 });
    const shut = pour();
    const behind = await use(ctx(shut.bot), { item: 'water_bucket', at: { x: 1, y: 63, z: 0 }, against: 'north' });
    expect(behind.reason).toBe('occupied');
    expect(behind.text).toContain('(1,63,-1)');
    const bare = await use(ctx(pour().bot), { item: 'water_bucket', at: { x: 1, y: 63, z: 0 } });
    expect(bare.reason).toBe('occupied');
    expect(bare.text).toContain('face=');
  });
  it('attack hold stands still and strikes only what comes within reach', async () => {
    const { attack } = await import('../../src/services/minebot/utils/primitives/attack.js');
    const bot = body();
    bot.registry.entitiesByName = { blaze: { type: 'hostile' } };
    const near = { id: 5, name: 'blaze', type: 'hostile', height: 1.8, position: new Vec3(2.5, 64, 0.5) };
    const far = { id: 6, name: 'blaze', type: 'hostile', height: 1.8, position: new Vec3(9.5, 64, 0.5) };
    bot.entities = { 5: near, 6: far };
    const struck: number[] = [];
    let moved = false;
    Object.assign(bot, { heldItem: { name: 'iron_sword' }, attack: (entity: any) => { struck.push(entity.id); if (struck.length === 2) bot.emit('entityDead', near); },
      lookAt: async () => undefined, pathfinder: { setGoal: () => undefined }, setControlState: () => { moved = true; } });
    const out = await attack(ctx(bot), { mode: 'hold', target: 'blaze', maxSeconds: 1.5 });
    expect(out.ok).toBe(true);
    expect(new Set(struck)).toEqual(new Set([5]));
    expect(moved).toBe(false);
    expect(out.text).toContain('倒した 1（blaze）');
  });
  it('counts food in points (hunger + saturation)', () => {
    const food = foodPointsOf({ food: 14, foodSaturation: 2, inventory: { items: () => [{ name: 'bread', count: 3 }, { name: 'cooked_mutton', count: 2 }, { name: 'stone', count: 9 }] } });
    expect(food.carried).toBe(64.2);
    expect(food.items).toBe('bread×3(33) cooked_mutton×2(31.2)');
    expect(food.hunger).toBe(14);
  });
});

describe('r2: a stop says what is round it (scene replay 2026-10-21)', () => {
  it('a walk to a cell up a shaft says how far up and how much air is under it', () => {
    const bot = body();
    expect(whyBlocked(bot, { x: 0, y: 64, z: 0 }, { x: 0, y: 67, z: 0 })).toBeNull();
    expect(reachFacts(bot, { x: 0, y: 64, z: 0 }, { x: 0, y: 67, z: 0 })).toBe('着く所は足より3上（walk の段差は1まで）。着く所の下 3 マスが空気（立つ床が無い）');
    expect(reachFacts(bot, { x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 })).toBe('');
  });

  it('end1109o02: an empty bucket finds a source of the same pool in reach and sight; with none, the stop says to go beside one', async () => {
    const { reachableSource } = await import('../../src/services/minebot/utils/primitives/use.js');
    const pool = body([{ name: 'bucket', count: 1, type: 7 }]);
    pool.__blocks.set('1,64,0', { name: 'water', boundingBox: 'empty', getProperties: () => ({ level: 3 }) });
    pool.__blocks.set('2,64,0', { name: 'water', boundingBox: 'empty', getProperties: () => ({ level: 0 }) });
    pool.__blocks.set('2,64,3', { name: 'water', boundingBox: 'empty', getProperties: () => ({ level: 0 }) });
    expect(reachableSource(pool, 'water')).toEqual({ x: 2, y: 64, z: 0 });
    expect(reachableSource(pool, 'lava')).toBeNull();
    const far = body([{ name: 'bucket', count: 1, type: 7 }]);
    far.heldItem = { name: 'bucket', type: 7 };
    far.__blocks.set('7,64,0', { name: 'water', boundingBox: 'empty', getProperties: () => ({ level: 0 }) });
    const out = await use(ctx(far), { item: 'bucket', at: { x: 7, y: 64, z: 0 } });
    expect(out.reason).toBe('out_of_reach');
    expect(out.text).toContain('届く水の源は無い');
  });
  it('a bucket that could not reach its water names the stone between', () => {
    const bot = body();
    bot.__blocks.set('3,64,0', { name: 'water', boundingBox: 'empty' });
    bot.__blocks.set('2,65,0', { name: 'stone', boundingBox: 'block' });
    bot.__blocks.set('2,64,0', { name: 'stone', boundingBox: 'block' });
    expect(lineBlocker(bot, { x: 3, y: 64, z: 0 })).toEqual({ cell: { x: 2, y: 65, z: 0 }, name: 'stone' });
    bot.__blocks.delete('2,65,0'); bot.__blocks.delete('2,64,0');
    expect(lineBlocker(bot, { x: 3, y: 64, z: 0 })).toBeNull();
  });

  it('chest on a furnace says which hand opens it', async () => {
    const bot = body();
    bot.__blocks.set('1,64,0', { name: 'furnace', boundingBox: 'block' });
    const out = await chest(ctx(bot), { at: { x: 1, y: 64, z: 0 } });
    expect(out.ok).toBe(false);
    expect(out.text).toContain('furnace（箱・樽ではない。かまどは furnace の手）');
  });

  it('the 3x3x3 round a stop in the map\'s symbols, top first, north up', () => {
    const bot = body();
    bot.__blocks.set('0,63,0', { name: 'air', boundingBox: 'empty' });
    bot.__blocks.set('1,63,-1', { name: 'water', boundingBox: 'empty', metadata: 0, getProperties: () => ({ level: 0 }) });
    expect(aroundText(bodyReader(bot), { x: 0, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }))
      .toBe('x=-1..1 z=-1..1 y=65: .../.../... y=64: .../.@./... y=63: ##w/#.#/###');
  });
});
describe('r2: a dig down the column under the feet (run 27: fell 19 hearts into a cave)', () => {
  it('refuses a cell under the feet a step below the footing when the fall past it is dangerous, and waits for the body to land first', async () => {
    const bot = body();
    // The cell under the feet already dug (the body not yet dropped into it), the next one stone, then air down to y=40.
    bot.__blocks.set('0,63,0', { name: 'air', boundingBox: 'empty' });
    for (let y = 40; y <= 61; y++) bot.__blocks.set(`0,${y},0`, { name: 'air', boundingBox: 'empty' });
    let landed = false;
    bot.entity.onGround = false;
    setTimeout(() => { bot.entity.onGround = true; landed = true; }, 50);
    const out = await dig(ctx(bot), { at: [{ x: 0, y: 62, z: 0 }] });
    expect(landed).toBe(true);
    expect(out.reason).toBe('footing');
    expect(out.text).toContain('(0,62,0)');
    expect(out.text).toContain('足の下の柱');
    expect(bot.__dug).toEqual([]);
    // A cell lower in the column with stone between is no danger.
    const safe = body();
    safe.entity.position = new Vec3(0.5, 64, 0.5);
    expect((await dig(ctx(safe), { at: [{ x: 1, y: 63, z: 0 }] })).ok).toBe(true);
  });
});
describe('equip with no slot (run 48)', () => {
  it('puts armour on where it is worn, and says so; a slot asked for, or anything that is no armour, is as before', async () => {
    const { armourSlotOf } = await import('../../src/services/minebot/utils/primitives/body.js');
    expect(armourSlotOf('iron_chestplate')).toBe('torso');
    expect(armourSlotOf('iron_helmet')).toBe('head');
    expect(armourSlotOf('turtle_helmet')).toBe('head');
    expect(armourSlotOf('diamond_leggings')).toBe('legs');
    expect(armourSlotOf('golden_boots')).toBe('feet');
    expect(armourSlotOf('elytra')).toBe('torso');
    expect(armourSlotOf('shield')).toBeNull();
    expect(armourSlotOf('iron_pickaxe')).toBeNull();
  });
});
