import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { digsLeftOf, mine } from '../../src/services/minebot/utils/primitives/mine.js';
import * as goModule from '../../src/services/minebot/utils/primitives/go.js';

// 11/30, the second review (light 10): go says "掘る所が N" in two ways. The first check says how many digs are LEFT; the stop at the limit on the way says the whole of the way's digs,
// counting what that go had dug already. mine adds what it has dug to N to see whether the way fits in twice the limit asked, so the second kind counted that go's digs twice and gave up early.
vi.mock('../../src/services/minebot/utils/primitives/go.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/primitives/go.js')>();
  return { ...actual, go: vi.fn() };
});

let ground: Ground | null = null;
beforeEach(() => { vi.mocked(goModule.go).mockReset(); });
afterEach(() => { ground?.stop(); ground = null; });
const cell = (x: number, y: number, z: number) => ({ x, y, z });
const build = () => {
  ground?.stop();
  const g = createGround({ pathfinder: true }); g.bot.activeFurnaces = []; g.start(); ground = g;
  g.fill([11, 64, 5], [19, 68, 12], 'stone');
  g.set(17, 64, 8, 'iron_ore');
  g.give('stone_pickaxe', 1); g.give('iron_pickaxe', 1);
  return g;
};
const ORE = cell(17, 64, 8);
const limit = (text: string, dug: number) => ({ ok: false, reason: 'limit_dig', text, data: { work: { dug } } });
const other = { ok: false, reason: 'unreachable', text: 'go 止まった unreachable: 道が無い', data: { work: { dug: 0 } } };

describe('digsLeftOf: the digs go still needs, whichever way it said it', () => {
  it('"left": as said; "the whole, with what was dug": what that go dug is taken off; nothing said: NaN', () => {
    expect(digsLeftOf('go 止まった limit_dig: この道は掘る所が 5 あり、上限 3 の残り 3 を超える', 0)).toBe(5);
    expect(digsLeftOf('go 止まった limit_dig: 計画の道は掘る所が 7 あり、上限 3 の残り 1 を超える', 2)).toBe(7);
    expect(digsLeftOf('go 止まった limit_dig: 掘る数の上限 3 に着いた（この道は掘る所が 9）', 3)).toBe(6);
    expect(digsLeftOf('go 止まった limit_dig: 掘る数の上限 3 に着いた（この道は掘る所が 2）', 3)).toBe(0);
    expect(Number.isNaN(digsLeftOf('go 止まった unreachable: 道が無い', 0))).toBe(true);
  });
});

describe('mine: the road\'s limit is stretched up to twice what was asked, by what is LEFT to dig', () => {
  it('"left" kind (the plan says 5 digs, the limit asked 3): the limit goes to 5 and the way is walked on with it', async () => {
    const g = build();
    vi.mocked(goModule.go).mockResolvedValueOnce(limit('go 止まった limit_dig: この道は掘る所が 5 あり、上限 3 の残り 3 を超える', 0) as never).mockResolvedValue(other as never);
    await mine(stepContext(g.bot, undefined, 100), { block: 'iron_ore', at: [ORE], count: 1, canDig: ['stone'], maxDig: 3, seconds: 30 });
    const asks = vi.mocked(goModule.go).mock.calls.map(call => (call[1] as { maxDig?: number }).maxDig);
    expect(asks[0]).toBe(3);
    expect(asks[1]).toBe(5);
  }, 60_000);

  it('"the whole" kind (2 dug already by that go, the way 5 in all, the limit asked 3): 3 are left, 2 + 3 = 5 fit in twice the limit, so the way is walked on with the 3 that are left', async () => {
    const g = build();
    vi.mocked(goModule.go).mockResolvedValueOnce(limit('go 止まった limit_dig: 掘る数の上限 3 に着いた（この道は掘る所が 5）', 2) as never).mockResolvedValue(other as never);
    await mine(stepContext(g.bot, undefined, 100), { block: 'iron_ore', at: [ORE], count: 1, canDig: ['stone'], maxDig: 3, seconds: 30 });
    const asks = vi.mocked(goModule.go).mock.calls.map(call => (call[1] as { maxDig?: number }).maxDig);
    expect(asks[0]).toBe(3);
    expect(asks[1]).toBe(3);   // 5 in all, 2 dug: the limit became 5 and 3 of it are left (counted twice it was 7 > 6: no second walk)
  }, 60_000);

  it('a way that needs more than twice the limit is not walked on: one walk, and the line says how many to ask for', async () => {
    const g = build();
    vi.mocked(goModule.go).mockResolvedValue(limit('go 止まった limit_dig: この道は掘る所が 9 あり、上限 3 の残り 3 を超える', 0) as never);
    const outcome = await mine(stepContext(g.bot, undefined, 100), { block: 'iron_ore', at: [ORE], count: 1, canDig: ['stone'], maxDig: 3, seconds: 30 });
    const asks = vi.mocked(goModule.go).mock.calls.map(call => (call[1] as { maxDig?: number }).maxDig);
    expect(asks[0]).toBe(3);
    expect(asks.filter(value => value === 9 || value === 5).length).toBe(0);
    expect(outcome.reason).toBe('limit_dig');
    expect(Number(/maxDig=(\d+)/u.exec(outcome.text)?.[1])).toBeGreaterThanOrEqual(9);
  }, 60_000);
});
