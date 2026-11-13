import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';

// Run 10 (261114shannon_endra10): every wait the head sent was "eat, then wait N s to mend"; the body stood the N seconds after health was full,
// and stood hurt at food 17 (no mending) because nothing ate during the wait. The eat is stubbed here: the bar fills and saturation mends.
const meal = vi.hoisted(() => ({ eaten: [] as string[], mendTo: 20 as number | null }));
vi.mock('../../src/services/minebot/utils/primitives/body.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/primitives/body.js')>();
  return { ...actual, eat: vi.fn(async (ctx: any, args: { item: string }) => {
    const bot = ctx.bot;
    if (bot.food >= 20) return { ok: true, goal: 'already', code: 'food_full', text: `満腹（20/20）なので ${args.item} は食べられない（既に済）` };
    meal.eaten.push(args.item);
    bot.food = 20;
    const stack = bot.items.find((item: any) => item.name === args.item);
    if (stack) stack.count -= 1;
    bot.items = bot.items.filter((item: any) => item.count > 0);
    if (meal.mendTo !== null) setTimeout(() => { bot.health = meal.mendTo; }, 60);
    return { ok: true, text: `${args.item} を食べた` };
  }) };
});
const { ACT_HANDS, runAct } = await import('../../src/services/minebot/instantSkills/act.js');
const { mendingMealOf } = await import('../../src/services/minebot/utils/primitives/mendWait.js');

function body(health: number, food: number, items: Array<{ name: string; count: number }> = []) {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, onGround: true, height: 1.8 },
    health, food, game: { dimension: 'the_nether' }, entities: {}, items,
    blockAt: (p: Vec3) => ({ name: Math.floor(p.y) < 64 ? 'netherrack' : 'air', boundingBox: Math.floor(p.y) < 64 ? 'block' : 'empty', diggable: true, hardness: 0.4, position: p.floored() }),
    setControlState: () => undefined, clearControlStates: () => undefined, consume: async () => undefined,
  });
  bot.inventory = { items: () => bot.items, slots: new Array(46).fill(null) };
  return bot;
}
const act = async (bot: any, list: unknown) => {
  const started = Date.now();
  const result = await runAct(bot, ACT_HANDS.parse(list), undefined, undefined, { tickMs: 20 });
  return { ...JSON.parse(result.result), ms: Date.now() - started };
};
const waitLine = (out: any) => out.lines.find((line: any) => line.do === 'wait');

describe('a wait to mend ends at full health and eats while it waits (run 10)', () => {
  it('begun hurt, it ends when health is full, not at its seconds', async () => {
    meal.eaten = [];
    const bot = body(14.4, 20);
    setTimeout(() => { bot.health = 20; }, 150);
    const out = await act(bot, [{ do: 'wait', seconds: 5 }]);
    expect(out.ms).toBeLessThan(1500);
    expect(waitLine(out).status).toBe('done');
    expect(waitLine(out).line).toMatch(/^0\.\d秒待った（体力 14\.4→20 になったので 5 秒の前に切り上げた）/u);
  });

  it('eats when the bar is under 20 (cooked first, never raw or golden), then ends at full health', async () => {
    meal.eaten = []; meal.mendTo = 20;
    const bot = body(7.2, 17, [{ name: 'beef', count: 3 }, { name: 'golden_apple', count: 1 }, { name: 'bread', count: 2 }, { name: 'cooked_beef', count: 1 }]);
    const out = await act(bot, [{ do: 'wait', seconds: 5 }]);
    expect(meal.eaten).toEqual(['cooked_beef']);
    expect(out.ms).toBeLessThan(1500);
    expect(waitLine(out).line).toContain('待つ間に cooked_beef を食べた');
  });

  it('after an eat in the same act, a wait at full health ends at once', async () => {
    meal.eaten = [];
    const bot = body(20, 20, [{ name: 'apple', count: 2 }]);
    const out = await act(bot, [{ do: 'eat', item: 'apple' }, { do: 'wait', seconds: 5 }]);
    expect(out.ms).toBeLessThan(800);
    expect(waitLine(out).line).toMatch(/^0秒待った（体力は 20 のまま。食べた後の回復待ちは要らないので 5 秒の前に切り上げた）/u);
  });

  it('a wait begun unhurt with no eat before it is a plain wait', async () => {
    const bot = body(20, 20);
    const out = await act(bot, [{ do: 'wait', seconds: 0.4 }]);
    expect(out.ms).toBeGreaterThanOrEqual(380);
    expect(waitLine(out).line).toMatch(/^0\.4秒待った/u);
  });

  it('a furnace batch still smelting here keeps the mending wait to its seconds', async () => {
    const bot = body(20, 20, [{ name: 'apple', count: 1 }]);
    bot.activeFurnaces = [{ pos: { x: 1, y: 64, z: 1 }, readyAt: Date.now() + 60_000, dimension: 'the_nether' }];
    const out = await act(bot, [{ do: 'eat', item: 'apple' }, { do: 'wait', seconds: 0.4 }]);
    expect(out.ms).toBeGreaterThanOrEqual(380);
    expect(waitLine(out).line).toMatch(/^0\.4秒待った/u);
  });

  it('a hurt wait with nothing it can eat waits its seconds', async () => {
    const bot = body(12, 17, [{ name: 'beef', count: 4 }, { name: 'rotten_flesh', count: 4 }]);
    const out = await act(bot, [{ do: 'wait', seconds: 0.4 }]);
    expect(out.ms).toBeGreaterThanOrEqual(380);
    expect(waitLine(out).line).toMatch(/^0\.4秒待った（0\.4秒）$/u);
  });

  it('the meal: none when full, unhurt, or with an open threat within 8 m', () => {
    expect(mendingMealOf(body(12, 20, [{ name: 'bread', count: 1 }]))).toBeNull();
    expect(mendingMealOf(body(20, 15, [{ name: 'bread', count: 1 }]))).toBeNull();
    expect(mendingMealOf(body(12, 15, [{ name: 'bread', count: 1 }]))).toBe('bread');
    const near = body(12, 15, [{ name: 'bread', count: 1 }]);
    near.entities = { 3: { id: 3, name: 'zombie', type: 'hostile', position: new Vec3(3.5, 64, 0.5), height: 1.95 } };
    expect(mendingMealOf(near)).toBeNull();
  });
});
