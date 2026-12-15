import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';

// 12/16: a make waits for the furnace when the COUNT it is short of is done within 30 s, not only when the whole batch is. The numbers are scenes of the 11/29 shoot
// (iron ingots short while a bigger batch smelted), with every cell moved to small ones.

const furnaceCalls: Array<Record<string, unknown>> = [];
let giveIngots = 0;
vi.mock('../../src/services/minebot/utils/primitives/furnace.js', () => ({
  furnace: vi.fn(async (_ctx: unknown, args: Record<string, unknown>) => {
    furnaceCalls.push({ ...args, at: Date.now() });
    packOf.iron_ingot = (packOf.iron_ingot ?? 0) + giveIngots;
    return { ok: true, text: 'taken' };
  }),
}));
vi.mock('../../src/services/minebot/utils/primitives/craftSync.js', () => ({ syncPack: vi.fn(async () => undefined), resolveWoodName: (_bot: unknown, name: string) => name }));

const { ingotCounts, planFurnaceTake, takeFromFurnaces, FURNACE_WAIT_S, itemReadySeconds } = await import('../../src/services/minebot/utils/primitives/makeFurnace.js');
const { missingContext } = await import('../../src/services/minebot/utils/primitives/make.js');
const { stoppedLine } = await import('../../src/services/minebot/utils/actReport.js');
const { furnace: furnaceMock } = await import('../../src/services/minebot/utils/primitives/furnace.js');

const packOf: Record<string, number> = {};
const cell = (x: number, y: number, z: number) => ({ x, y, z });
const now = 5_000_000;
const batch = (x: number, item: string, count: number, inS: number) => ({ pos: cell(x, 64, 0), item, count, readyAt: now + inS * 1000, dimension: 'overworld' });
const here = cell(0, 64, 0);

describe('the short count decides the wait, not the whole batch', () => {
  it('the items of a batch are done one smelting time apart, back from the time it is all done', () => {
    expect(itemReadySeconds(batch(3, 'raw_iron', 4, 35), now, 10)).toEqual([5, 15, 25, 35]);
    expect(itemReadySeconds(batch(3, 'raw_iron', 4, 12), now, 10)).toEqual([0, 0, 2, 12]);
    expect(itemReadySeconds(batch(3, 'raw_iron', 4, 12), now, 5)).toEqual([0, 2, 7, 12]);
  });

  // [short count, items in the batch, seconds to all done]: before the fix every one of these stopped (all done is past 30 s); now the short count is done in 30 s or less.
  it.each([
    [4, 9, 75, 25], [3, 8, 60, 10], [2, 6, 58, 18], [4, 5, 40, 30], [1, 3, 49, 29],
  ])('short %i of a batch of %i that is all done in %i s: waits %i s and takes it', (short, items, allDone, wantWait) => {
    const plan = planFurnaceTake(new Map([['iron_ingot', short]]), [batch(5, 'raw_iron', items, allDone)], now, here);
    expect(plan).toEqual([{ pos: cell(5, 64, 0), product: 'iron_ingot', count: short, waitS: wantWait, whole: false }]);
    expect(allDone).toBeGreaterThan(FURNACE_WAIT_S);   // the 11/30 rule would have said no
  });

  it('a count that is done later than 30 s still stops (the make is not held for it)', () => {
    expect(planFurnaceTake(new Map([['iron_ingot', 5]]), [batch(5, 'raw_iron', 9, 75)], now, here)).toBeNull();   // the fifth is done in 35 s
    expect(planFurnaceTake(new Map([['iron_ingot', 3]]), [batch(5, 'raw_iron', 3, 100)], now, here)).toBeNull();
    expect(planFurnaceTake(new Map([['iron_ingot', 4]]), [batch(5, 'raw_iron', 3, 5)], now, here)).toBeNull();   // the furnace holds fewer than the short count
  });

  it('what is done already counts, and the furnaces are put together', () => {
    const plan = planFurnaceTake(new Map([['iron_ingot', 6]]), [batch(5, 'raw_iron', 4, 22), batch(9, 'raw_iron', 3, 0)], now, here);
    // 4 items due in 22 s are done at 0, 2, 12 and 22 s (10 s each); with the 3 done in the other furnace, the six are done when the third of these is: 12 s.
    expect(plan?.map(pick => [pick.pos.x, pick.count, pick.waitS, pick.whole])).toEqual([[9, 3, 0, true], [5, 3, 12, false]]);
  });

  it('a blast furnace or smoker is read at 5 s an item, and a furnace out of the 24 m is not counted', () => {
    const fast = planFurnaceTake(new Map([['iron_ingot', 4]]), [batch(5, 'raw_iron', 8, 40)], now, here, () => 5);
    expect(fast?.[0].waitS).toBe(20);   // 8 items, 5 s each, all done in 40 s: the fourth is done 20 s before the last
    expect(planFurnaceTake(new Map([['iron_ingot', 1]]), [batch(40, 'raw_iron', 4, 0)], now, here)).toBeNull();
  });
});

describe('takeFromFurnaces: waits for the counted items only, and takes what is done', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); furnaceCalls.length = 0; for (const key of Object.keys(packOf)) delete packOf[key]; });
  afterEach(() => { vi.useRealTimers(); });
  const world = (batches: any[]) => ({
    entity: { position: new Vec3(0.5, 64, 0.5) }, game: { dimension: 'overworld' }, blockAt: () => ({ name: 'furnace' }),
    inventory: { items: () => Object.entries(packOf).map(([name, count]) => ({ name, count })) }, activeFurnaces: batches,
  });
  const context = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 120_000 }) as any;

  it('short 4 of a batch of 9 that is all done in 75 s: waits about 25 s (not 75), then takes the output', async () => {
    giveIngots = 4;
    const bot = world([batch(5, 'raw_iron', 9, 75)]);
    const run = takeFromFurnaces(context(bot), new Map([['iron_ingot', 4]]), here);
    await vi.advanceTimersByTimeAsync(40_000);
    const gain = await run;
    expect(gain?.words).toContain('25 秒待った');
    expect(gain?.words).toContain('iron_ingot×4');
    expect(furnaceCalls).toHaveLength(1);
    expect(furnaceCalls[0]).toMatchObject({ take: 'output' });
    expect(furnaceCalls[0].waitDue).toBeUndefined();   // the furnace's own wait would stand until all 9 were done
    expect((furnaceCalls[0].at as number) - now).toBeGreaterThanOrEqual(25_000);
    expect((furnaceCalls[0].at as number) - now).toBeLessThan(27_000);
  });

  it('a whole batch is left to the furnace\'s own wait, as before', async () => {
    giveIngots = 3;
    const bot = world([batch(5, 'raw_iron', 3, 12)]);
    const gain = await takeFromFurnaces(context(bot), new Map([['iron_ingot', 3]]), here);
    expect(gain?.words).toContain('iron_ingot×3');
    expect(furnaceCalls[0]).toMatchObject({ take: 'output', waitDue: 13 });
  });

  it('a count that is not done within 30 s returns null at once and calls no furnace', async () => {
    const bot = world([batch(5, 'raw_iron', 9, 95)]);
    expect(await takeFromFurnaces(context(bot), new Map([['iron_ingot', 6]]), here)).toBeNull();
    expect(furnaceCalls).toHaveLength(0);
  });
});

describe('the stopped line puts what the head decides on before the long strings of cells', () => {
  const bot = (readyIn: number, held: number): any => ({
    entity: { position: new Vec3(0.5, 64, 0.5) }, game: { dimension: 'overworld' }, blockAt: () => null,
    inventory: { items: () => [{ name: 'iron_ingot', count: held }, { name: 'raw_iron', count: 0 }] },
    activeFurnaces: [{ pos: { x: 3, y: 64, z: 0 }, item: 'raw_iron', count: 9, readyAt: Date.now() + readyIn, dimension: 'overworld' }, { pos: { x: -3, y: 64, z: 2 }, item: 'beef', count: 6, readyAt: Date.now() + 20_000, dimension: 'overworld' }],
  });
  const lineOf = (host: any, need: number) => {
    const lacking = `iron_ingot×${need}`;
    const text = `make 止まった missing: ${lacking}${missingContext(host, lacking, ingotCounts(host, new Map([['iron_ingot', need]])).replace(/^。/u, ''))}（作る物 iron_pickaxe×1 と途中の物の分。何も作っていない。持っている oak_log×12 stick×4 cobblestone×40）`;
    return stoppedLine('missing', text, 'air');
  };

  it('a count 35 s away says the number short, the number held, the number done, the seconds, and that make does not wait; the repeat advice survives the cut', () => {
    const host = bot(80_000, 2);
    lineOf(host, 5);   // the first stop at this place
    const line = lineOf(host, 5);
    expect(line.length).toBeLessThanOrEqual(240);
    expect(line).toContain('iron_ingot は今 2 個で、あと 5 個足りない');
    expect(line).toContain('うち出来上がり 1 個');
    expect(line).toContain('足りない分がかまどで出来上がるまで、あと約 40 秒（30 秒より先なので、make は待たずに止まる）');
    expect(line).toContain('もう一度');
  });

  it('a count done now, a furnace that cannot cover it, and no furnace', () => {
    expect(ingotCounts(bot(80_000, 0), new Map([['iron_ingot', 1]]))).toContain('もうかまどで出来上がっている');
    expect(ingotCounts(bot(80_000, 0), new Map([['iron_ingot', 12]]))).toContain('かまどの分を全部足しても、あと 3 個足りない');
    const none: any = { game: { dimension: 'overworld' }, activeFurnaces: [], inventory: { items: () => [] } };
    expect(ingotCounts(none, new Map([['iron_ingot', 2]]))).not.toContain('出来上がるまで');
  });
});

describe('review fixes (12/16)', () => {
  const host = (batches: any[], held = 2): any => ({
    entity: { position: new Vec3(0.5, 64, 0.5) }, game: { dimension: 'overworld' }, blockAt: () => null,
    inventory: { items: () => [{ name: 'iron_ingot', count: held }] }, activeFurnaces: batches,
  });
  const fullLine = (bot: any, need: number, words: string, again: string) => {
    const lacking = `iron_ingot×${need}`;
    const text = `${words ? `${words}が、まだ足りない。` : ''}${lacking}${missingContext(bot, lacking, ingotCounts(bot, new Map([['iron_ingot', need]])).replace(/^。/u, ''))}（作る物 iron_pickaxe×1 と途中の物の分。何も作っていない。持っている oak_log×12 stick×4 cobblestone×40）`;
    // what act.ts puts after the text: the repeat count and the cell the stop was at
    return stoppedLine('missing', text, 'cobblestone', undefined, again);
  };

  // The line as act.ts makes it for a make: no cell (make has no `at`), the repeat count at the end (stoppedLine: 240, minus the word and the count).
  const actLine = (bot: any, short: Array<[string, number]>, words: string, tries: number) => {
    const lacking = short.map(([name, n]) => `${name}×${n}`).join('・');
    const text = `${lacking}${missingContext(bot, lacking, ingotCounts(bot, new Map(short)).replace(/^。/u, ''), words ? `この make で、${words}` : '')}（作る物 iron_pickaxe×1 と途中の物の分。何も作っていない。持っている oak_log×12 stick×4 cobblestone×40 raw_iron×5）`;
    return stoppedLine('missing', text, undefined, undefined, tries > 1 ? `（同じ所・同じ理由で${tries}回目）` : '');
  };
  const two = (inS: number) => [{ pos: { x: 3, y: 64, z: 0 }, item: 'raw_iron', count: 6, readyAt: Date.now() + inS * 1000, dimension: 'overworld' }, { pos: { x: -3, y: 64, z: 2 }, item: 'raw_iron', count: 6, readyAt: Date.now() + (inS + 50) * 1000, dimension: 'overworld' }];

  it.each([
    ['iron only, no take', [['iron_ingot', 4]], '', 0, 3],
    ['a part taken once', [['iron_ingot', 4]], 'iron_ingot×3 を取った（25 秒待った）', 0, 3],
    ['taken from two furnaces', [['iron_ingot', 4]], 'iron_ingot×3 を取った（25 秒待った）。別のかまどの iron_ingot×2 も取った（12 秒待った）', 0, 12],
    ['raw iron held and ten short', [['iron_ingot', 12]], 'iron_ingot×3 を取った（25 秒待った）', 4, 12],
    ['iron and cobblestone short', [['iron_ingot', 4], ['cobblestone', 13]], 'iron_ingot×3 を取った（25 秒待った）。別のかまどの iron_ingot×2 も取った（12 秒待った）', 3, 11],
  ] as Array<[string, Array<[string, number]>, string, number, number]>)('M1: %s: the short count, the seconds and the advice stay in 240 characters with the act\'s repeat count', (_name, short, words, rawHeld, tries) => {
    const bot = host(two(80), 2); bot.inventory = { items: () => [{ name: 'iron_ingot', count: 2 }, ...(rawHeld ? [{ name: 'raw_iron', count: rawHeld }] : [])] };
    actLine(bot, short, words, tries - 1);   // the stop before this one at the place
    const line = actLine(bot, short, words, tries);
    expect(line.length).toBeLessThanOrEqual(240);
    expect(line).toContain(`あと ${short[0][1]} 個足りない`);
    expect(line).toContain('あと約');
    expect(line).toContain('もう一度');
    expect(line).toContain(`${tries}回目`);
    expect(line.indexOf('もう一度')).toBeLessThan(line.indexOf('取った') < 0 ? 9999 : line.indexOf('取った'));   // the advice is before what was taken
  });

  it('the advice does not say "wait" when another thing is short too (a wait would not make it)', () => {
    const bot = host(two(20), 2);
    missingContext(bot, 'iron_ingot×4・cobblestone×3');
    expect(missingContext(bot, 'iron_ingot×4・cobblestone×3')).toContain('ほかの足りない物を先に集めてから、もう一度');
    expect(missingContext(bot, 'iron_ingot×4・cobblestone×3')).not.toContain('焼き上がる約');
  });

  it('M3: furnaces farther than the walk are said apart, and never counted in the done and short', () => {
    const far = { pos: { x: 60, y: 64, z: 0 }, item: 'raw_iron', count: 9, readyAt: Date.now() + 5_000, dimension: 'overworld' };
    const words = ingotCounts(host([far]), new Map([['iron_ingot', 4]]));
    expect(words).toContain('24 m より遠いかまどに 9 個');
    expect(words).toContain('かまどで焼いている分は 0 個');
    expect(words).not.toContain('出来上がるまで');
  });

  it('minor 3 and 4: the advice carries the short count\'s seconds; a second thing short says make does not wait', () => {
    const bot = host([{ pos: { x: 3, y: 64, z: 0 }, item: 'raw_iron', count: 9, readyAt: Date.now() + 75_000, dimension: 'overworld' }, { pos: { x: -3, y: 64, z: 2 }, item: 'beef', count: 6, readyAt: Date.now() + 200_000, dimension: 'overworld' }]);
    missingContext(bot, 'iron_ingot×4');
    expect(missingContext(bot, 'iron_ingot×4')).toContain('約25秒後');
    expect(ingotCounts(bot, new Map([['iron_ingot', 4], ['cobblestone', 3]]))).toContain('ほかにも足りない物があるので、make は待たずに止まる');
    expect(ingotCounts(bot, new Map([['iron_ingot', 4]]))).not.toContain('ほかにも');
  });

  describe('takeFromFurnaces', () => {
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); furnaceCalls.length = 0; for (const key of Object.keys(packOf)) delete packOf[key]; });
    afterEach(() => { vi.useRealTimers(); });
    const live = (bot: any) => { bot.inventory = { items: () => Object.entries(packOf).map(([name, count]) => ({ name, count })) }; return bot; };
    const ctxOf = (bot: any, deadlineS = 120) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + deadlineS * 1000 }) as any;

    it('minor 1: the walk to a far furnace is taken off the wait for part of a batch', async () => {
      giveIngots = 2;
      const bot = live(host([{ pos: { x: 20, y: 64, z: 0 }, item: 'raw_iron', count: 9, readyAt: now + 75_000, dimension: 'overworld' }]));
      const run = takeFromFurnaces(ctxOf(bot), new Map([['iron_ingot', 4]]), here);
      await vi.advanceTimersByTimeAsync(40_000);
      await run;
      // 25 s to the fourth ingot, a 20 m walk (about 3.4 s at 5 m/s past the reach) is within it
      expect((furnaceCalls[0].at as number) - now).toBeLessThan(23_000);
    });

    it('minor 2: with no time left the body does not wait, and the words say why', async () => {
      giveIngots = 0;
      const bot = host([{ pos: { x: 5, y: 64, z: 0 }, item: 'raw_iron', count: 9, readyAt: now + 75_000, dimension: 'overworld' }]);
      const gain = await takeFromFurnaces(ctxOf(bot, 10), new Map([['iron_ingot', 4]]), here);
      expect(gain?.words).toContain('時間が足りず、出来上がりを待たなかった');
      expect(furnaceCalls).toHaveLength(1);
    });

    it('two picks: the second wait is the time left after the first, and a taken batch is told by its own words', async () => {
      giveIngots = 2;
      const bot = live(host([{ pos: { x: 5, y: 64, z: 0 }, item: 'raw_iron', count: 3, readyAt: now + 22_000, dimension: 'overworld' }, { pos: { x: 9, y: 64, z: 0 }, item: 'raw_iron', count: 6, readyAt: now + 40_000, dimension: 'overworld' }]));
      const run = takeFromFurnaces(ctxOf(bot), new Map([['iron_ingot', 5]]), here);
      await vi.advanceTimersByTimeAsync(60_000);
      const gain = await run;
      expect(furnaceCalls.length).toBe(2);
      expect(gain?.words).not.toMatch(/\(\d+,\d+,\d+\)/u);
      expect(gain?.words).toContain('別のかまどの');
    });
  });
});
