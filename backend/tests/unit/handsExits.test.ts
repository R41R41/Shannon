import { afterEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';

// Round 9 -> 10, hands' exits: exposeOk on mine, digging to a furnace, where a drop fell, and the enderman fight's longer seconds.
const digCalls: Array<{ exposeOk?: unknown }> = [];
vi.mock('../../src/services/minebot/utils/primitives/dig.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/services/minebot/utils/primitives/dig.js')>();
  return { ...real, dig: (ctx: any, args: any) => { digCalls.push({ exposeOk: args.exposeOk }); return real.dig(ctx, args); } };
});
const { mine, fellWhere } = await import('../../src/services/minebot/utils/primitives/mine.js');
const { furnace } = await import('../../src/services/minebot/utils/primitives/furnace.js');
const { handProblem } = await import('../../src/services/minebot/utils/actHandRules.js');
const { fightSecondsMax } = await import('../../src/services/minebot/utils/primitives/fight.js');
const { runAct, ACT_HANDS } = await import('../../src/services/minebot/instantSkills/act.js');

let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; digCalls.length = 0; });
const open = (options: Parameters<typeof createGround>[0] = {}) => { ground?.stop(); ground = createGround({ pathfinder: true, ...options }); ground.bot.activeFurnaces = []; ground.start(); return ground; };

describe('mine passes exposeOk to its digs', () => {
  it('hands the dig hand the same exposeOk (true or a kind list), and nothing when none was given', async () => {
    const g = open();
    g.fill([11, 64, 5], [13, 68, 12], 'stone'); g.set(11, 64, 8, 'iron_ore'); g.give('stone_pickaxe', 1);
    await mine(stepContext(g.bot), { block: 'iron_ore', at: [{ x: 11, y: 64, z: 8 }], count: 1, exposeOk: ['zombie'] });
    expect(digCalls.length).toBeGreaterThan(0);
    expect(digCalls.every(call => Array.isArray(call.exposeOk) && (call.exposeOk as string[])[0] === 'zombie')).toBe(true);
    digCalls.length = 0;
    g.set(11, 64, 9, 'iron_ore');
    await mine(stepContext(g.bot), { block: 'iron_ore', at: [{ x: 11, y: 64, z: 9 }], count: 1 });
    expect(digCalls.length).toBeGreaterThan(0);
    expect(digCalls.every(call => call.exposeOk === undefined)).toBe(true);
  }, 60_000);
});

describe('fellWhere: where a drop that could not be picked lies', () => {
  const bot = (blocks: Record<string, string>) => ({ blockAt: (p: Vec3) => { const at = p.floored(); const name = blocks[`${at.x},${at.y},${at.z}`] ?? 'stone';
    return { name, boundingBox: name === 'air' ? 'empty' : 'block', position: at }; } });
  it('names the air bottom and the nearest floor to stand on when the ore had air under it', () => {
    // ore dug at (5,20,5); air (5,19..17); floor at y=16 (stone); the standing cell is the bottom of the air
    const air: Record<string, string> = {};
    for (const y of [19, 18, 17]) air[`5,${y},5`] = 'air';
    air['5,20,5'] = 'air';
    const text = fellWhere(bot(air), [{ x: 5, y: 20, z: 5 }], []);
    expect(text).toBe('落ちた先 (5,17,5)・立てる所 (5,17,5)');
  });
  it('uses the drop entity\'s own cell when it lies there', () => {
    const air: Record<string, string> = { '5,20,5': 'air', '5,19,5': 'air', '5,18,5': 'air', '6,18,5': 'air', '6,19,5': 'air' };
    const text = fellWhere(bot(air), [{ x: 5, y: 20, z: 5 }], [{ position: new Vec3(6.5, 18.2, 5.5) }]);
    expect(text).toContain('落ちた先 (6,18,5)');
  });
  it('says nothing when the ore has rock under it', () => {
    expect(fellWhere(bot({ '5,20,5': 'air' }), [{ x: 5, y: 20, z: 5 }], [])).toBe('');
  });
});

describe('furnace with canDig digs its way, without it goes as before', () => {
  it('a furnace behind stone: take without canDig cannot get near; with canDig it digs in and takes', async () => {
    const g = open();
    g.fill([14, 63, 5], [20, 68, 12], 'stone'); g.set(17, 64, 8, 'furnace'); g.give('stone_pickaxe', 1);
    const at = { x: 17, y: 64, z: 8 };
    const without = await furnace(stepContext(g.bot), { at, take: 'output' });
    expect(without.ok).toBe(false);
    expect(g.dugLog.length).toBe(0);
    g.bot.entity.position.set(11.5, 64, 8.5); g.bot.entity.velocity?.set?.(0, 0, 0); // the first call may have walked a little; start the second from the same place
    const withDig = await furnace({ ...stepContext(g.bot), deadline: Date.now() + 90_000 }, { at, take: 'output', canDig: ['stone'], maxDig: 12 });
    expect(g.dugLog.length).toBeGreaterThan(0);
    expect(withDig.reason).not.toBe('unreachable');
  }, 120_000);
});

describe('act rules for the hands that dig their way', () => {
  it('furnace, chest and make take canDig and maxDig in go\'s shape', () => {
    expect(handProblem({ do: 'make', item: 'stick', canDig: ['stone'], maxDig: 8 })).toBeNull();
    expect(handProblem({ do: 'furnace', at: [1, 2, 3], canDig: ['Stone!'] })).toContain('canDig');
    expect(handProblem({ do: 'chest', at: [1, 2, 3], canDig: ['stone'], maxDig: 999 })).toContain('maxDig');
    expect(handProblem({ do: 'furnace', maxDig: 5 })).toContain('canDig');
    expect(handProblem({ do: 'furnace', at: [1, 2, 3] })).toBeNull();
  });
  it('mine and vertical take exposeOk (the head sends it on both; the field table refused it)', () => {
    expect(handProblem({ do: 'mine', block: 'iron_ore', at: [{ x: 1, y: 2, z: 3 }], exposeOk: true })).toBeNull();
    expect(handProblem({ do: 'mine', block: 'iron_ore', at: [{ x: 1, y: 2, z: 3 }], exposeOk: ['zombie'] })).toBeNull();
    expect(handProblem({ do: 'vertical', dir: 'down', shape: 'shaft', toY: 12, canDig: ['stone'], liquid: 'seal', exposeOk: true })).toBeNull();
  });
});

describe('fight seconds', () => {
  it('300 for the kind enderman only (the pearl hunt; 150 until 11/30), 60 for every other target', () => {
    expect(fightSecondsMax({ target: 'enderman' })).toBe(300);
    expect(fightSecondsMax({ target: 'minecraft:Enderman' })).toBe(300);
    expect(fightSecondsMax({ target: 'zombie' })).toBe(60);
    expect(fightSecondsMax({ target: 7 })).toBe(60);
    expect(fightSecondsMax({ target: 7, longSeconds: true })).toBe(300);
  });
  it('the act accepts seconds 300 for enderman and still refuses 100 for zombie', async () => {
    const g = open();
    const report = async (hand: unknown) => JSON.parse((await runAct(g.bot, ACT_HANDS.parse([hand]))).result);
    const zombie = await report({ do: 'fight', target: 'zombie', seconds: 100 });
    expect(JSON.stringify(zombie)).toContain('5〜60');
    const enderman = await report({ do: 'fight', target: 'enderman', seconds: 300 });
    expect(JSON.stringify(enderman)).not.toContain('5〜60');
    expect(JSON.stringify(enderman)).not.toContain('5〜300');
  }, 60_000);
});
