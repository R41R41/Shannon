import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { use } from '../../src/services/minebot/utils/primitives/use.js';
import { composterLevel, composterText, growthOf, growthText } from '../../src/services/minebot/utils/primitives/growthReading.js';

// `use` of bone meal on a crop, and of anything on a composter: the line says the stage before and after, and whether the meal was spent.
function garden(items: Array<{ name: string; count: number; type?: number }>, start: Record<string, { name: string; props: Record<string, number> }>) {
  const state = new Map(Object.entries(start));
  const keyOf = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const clicks: string[] = [];
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, onGround: true }, health: 20, food: 20, game: { dimension: 'overworld' }, entities: {},
    registry: { blocksByName: { wheat: { states: [{ name: 'age', num_values: 8 }] }, composter: { states: [{ name: 'level', num_values: 9 }] } }, itemsByName: {}, items: {} },
    inventory: { items: () => items.filter(item => item.count > 0), slots: new Array(46).fill(null) },
    heldItem: null as any,
    blockAt: (p: Vec3) => {
      const key = keyOf(p), position = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
      const entry = state.get(key);
      if (entry) return { name: entry.name, boundingBox: entry.name === 'composter' ? 'block' : 'empty', position, getProperties: () => ({ ...entry.props }) };
      return position.y < 63 ? { name: 'stone', boundingBox: 'block', position } : { name: 'air', boundingBox: 'empty', position };
    },
    activateBlock: async (block: any) => { clicks.push(keyOf(block.position)); handler(block); },
    setControlState: () => undefined, clearControlStates: () => undefined,
  });
  let handler: (block: any) => void = () => undefined;
  return { bot, state, clicks, onClick: (fn: (block: any) => void) => { handler = fn; } };
}
const ctx = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } });

describe('bone meal on a crop', () => {
  it('says the stage before and after and that a meal was spent', async () => {
    const meal = { name: 'bone_meal', count: 4, type: 5 };
    const g = garden([meal], { '1,64,0': { name: 'wheat', props: { age: 2 } } });
    g.bot.heldItem = meal;
    g.onClick(() => { meal.count -= 1; g.state.set('1,64,0', { name: 'wheat', props: { age: 5 } }); });
    const out = await use(ctx(g.bot), { item: 'bone_meal', at: { x: 1, y: 64, z: 0 } });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('骨粉を使った');
    expect(out.text).toContain('育ち 2/7→5/7');
    expect(out.text).toContain('bone_meal 残り3（前は4）');
  });
  it('says a full grown crop took nothing and the meal is kept', async () => {
    const meal = { name: 'bone_meal', count: 4, type: 5 };
    const g = garden([meal], { '1,64,0': { name: 'wheat', props: { age: 7 } } });
    g.bot.heldItem = meal;
    const out = await use(ctx(g.bot), { item: 'bone_meal', at: { x: 1, y: 64, z: 0 } });
    expect(out.text).toContain('骨粉は減らなかった');
    expect(out.text).toContain('育ち切っている 7/7');
    expect(out.text).toContain('bone_meal 残り4（前は4）');
  });
});

describe('composter', () => {
  it('reads the level going up, and a bone meal coming out of a full one', async () => {
    const seeds = { name: 'wheat_seeds', count: 9, type: 6 };
    const g = garden([seeds], { '1,64,0': { name: 'composter', props: { level: 3 } } });
    g.bot.heldItem = seeds;
    g.onClick(() => { seeds.count -= 1; g.state.set('1,64,0', { name: 'composter', props: { level: 4 } }); });
    const up = await use(ctx(g.bot), { item: 'wheat_seeds', at: { x: 1, y: 64, z: 0 } });
    expect(up.text).toContain('composter の level 3→4');
    g.state.set('1,64,0', { name: 'composter', props: { level: 8 } });
    g.onClick(() => { g.state.set('1,64,0', { name: 'composter', props: { level: 0 } }); });
    const full = await use(ctx(g.bot), { item: 'wheat_seeds', at: { x: 1, y: 64, z: 0 } });
    expect(full.text).toContain('骨粉が 1 個出た');
    expect(full.text).toContain("pickup item=bone_meal");
  });
  it('says when the level did not move', () => {
    expect(composterText(3, 3, false)).toContain('level は 3 のまま');
    expect(composterText(7, 7, false)).toContain('level 7 なので何も入れられなかった');
  });
});

describe('growth reading', () => {
  it('reads age and its last stage, and nothing from a block without one', () => {
    const bot = { registry: { blocksByName: { wheat: { states: [{ name: 'age', num_values: 8 }] } } } };
    expect(growthOf(bot, { name: 'wheat', getProperties: () => ({ age: 3 }) })).toEqual({ age: 3, max: 7 });
    expect(growthOf(bot, { name: 'stone', getProperties: () => ({}) })).toBeNull();
    expect(composterLevel({ name: 'dirt' })).toBeNull();
    expect(growthText({ age: 6, max: 7 }, { age: 7, max: 7 })).toContain('育ち切った');
  });
});
