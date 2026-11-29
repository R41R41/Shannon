import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeHandsSim, type Ground, type HandsSim, type Stack } from '../helpers/handsSim.js';
import { vertical, type VerticalArgs } from '../../src/services/minebot/utils/primitives/vertical.js';
import { chooseToward, openStep, type AheadKind } from '../../src/services/minebot/utils/primitives/verticalAhead.js';
import { composeVerticalLine, extendedLimit, paceWords, bestPickaxeName } from '../../src/services/minebot/utils/primitives/verticalText.js';
import type { StepContext, StepOutcome } from '../../src/services/minebot/utils/primitives/common.js';
import { clip, LINE_MAX, LINE_MAX_WITH_CAUSE, stoppedLine } from '../../src/services/minebot/utils/actReport.js';
import { feetCell } from '../../src/services/minebot/utils/localMap.js';
import { noteOwnLaid } from '../../src/services/minebot/utils/primitives/builtGuard.js';

// 11/30 dig fixes for the hand `vertical` (REPORT chapter 10): the way ahead is read before a level is taken (a stair turns away from a cave), a deep cave with nothing to lay a floor
// against is bridged from the step's own cell, a stair up in the open climbs on a pillar, a few planks and cobblestone of a built place are dug, the limits are stretched up to twice what
// was asked, and the stop's line puts the reason, the need and what the body did first. The scenes are small copies of the 11/29 shoot's (q125, q260, q263, q539, q7, q480), coordinates moved.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

type Layer = (x: number, y: number, z: number) => string | null | undefined;
const R = 60;
const world = (rock: string, top: number, layers: Layer[] = []): Ground => (x, y, z) => {
  for (const layer of layers) { const name = layer(x, y, z); if (name !== undefined) return name; }
  if (Math.abs(x) > R || Math.abs(z) > R) return null;
  return y < top ? rock : 'air';
};
const cell = (name: string | null, x: number, y: number, z: number): Layer => (a, b, c) => (a === x && b === y && c === z ? name : undefined);
const column = (name: string | null, x: number, y0: number, y1: number, z: number): Layer => (a, b, c) => (a === x && c === z && b >= y0 && b <= y1 ? name : undefined);
const PICK: Stack = { name: 'iron_pickaxe', count: 1 };
const COBBLE: Stack = { name: 'cobblestone', count: 40 };
const DIG = ['stone', 'andesite', 'dirt', 'gravel'];

const ctxOf = (sim: HandsSim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'north', base: feetCell(sim.bot)! });
async function drive<T>(sim: HandsSim, promise: Promise<T>, maxMs = 300_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
const hand = (args: Partial<VerticalArgs> & Pick<VerticalArgs, 'dir' | 'shape' | 'toY'>): VerticalArgs => ({ canDig: DIG, liquid: 'stop', ...args });
const sim0 = (ground: Ground, start: [number, number, number] = [0, 64, 0], items: Stack[] = [PICK]) => makeHandsSim(ground, { start: [start[0] + 0.5, start[1], start[2] + 0.5], items });
const run = (sim: HandsSim, args: VerticalArgs) => drive(sim, vertical(ctxOf(sim), args));
const workOf = (outcome: StepOutcome) => outcome.progress!.work!;

/** A cave that is open in every direction round a rock pillar the stair starts beside (q125, q260: the stair came to the edge of a cavern). */
const cavern: Layer = (x, y, z) => (y >= 55 && y <= 62 && !(x === 0 && z === 0) ? 'air' : undefined);

describe('vertical (stairs): the way ahead is read and a stair turns away from a cave', () => {
  it('a cave two steps to the south: the stair turns north, goes down through rock and says so (q125, q260: no_floor before)', async () => {
    const sim = sim0(world('andesite', 64, [column('air', 0, 55, 62, 2)]));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58 }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain('向きを南から北へ変えた');
    expect(feetCell(sim.bot)!.y).toBeLessThanOrEqual(58);
    expect(feetCell(sim.bot)!.z).toBeLessThan(0);
    expect(sim.bot.dugBlocks.some((entry: string) => /@0,\d+,[2-9]$/u.test(entry))).toBe(false);
  });
  it('a cave in the middle of the way, found while the stair is under way, turns it there', async () => {
    const sim = sim0(world('andesite', 64, [column('air', 0, 52, 60, 6), column('air', 0, 52, 60, 7)]));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 50, maxDig: 200 }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain('向きを南から');
    expect(sim.bot.dugBlocks.some((entry: string) => /@0,\d+,[6-9]$/u.test(entry))).toBe(false);
  });
  it('a cave open on all four sides: the way asked for is kept (nothing is better)', async () => {
    const sim = sim0(world('andesite', 64, [cavern]));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, canPlace: ['none'] }));
    expect(outcome.ok).toBe(false);
    expect(outcome.text).not.toContain('向きを');
  });
});

describe('vertical (stairs down): a deep cave with nothing beside the step to lay a floor against is bridged from the step\'s own cell', () => {
  it('lays the step\'s cell, the floor against its underside, digs the helper out again and goes on (q128, q263, q264: 1 to 3 laid, then no_floor)', async () => {
    const sim = sim0(world('andesite', 64, [cavern]), [0, 64, 0], [PICK, COBBLE]);
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58 }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(workOf(outcome).placedConfirmed).toBeGreaterThanOrEqual(5);
    expect(outcome.text).toContain('深い空きに足場を置いて');
    expect(feetCell(sim.bot)!.y).toBeLessThanOrEqual(58);
    // the helper blocks were dug out again (the body walked through those cells)
    expect(sim.bot.dugBlocks.filter((entry: string) => entry.startsWith('cobblestone@')).length).toBeGreaterThanOrEqual(2);
  });
  it('with nothing it may lay, the stop says why in the first words after the reason (q121, q125: 3 of 8 never tried to lay)', async () => {
    const none = sim0(world('andesite', 64, [cavern]));
    const unnamed = await run(none, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, canPlace: ['none'] }));
    expect(unnamed).toMatchObject({ ok: false, code: 'no_floor' });
    expect(unnamed.text).toContain('置けなかった理由: 置いてよいブロックが指定されていない');
    const empty = sim0(world('andesite', 64, [cavern]));
    const unheld = await run(empty, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, canPlace: ['cobblestone'] }));
    expect(unheld).toMatchObject({ ok: false, code: 'no_floor' });
    expect(unheld.text).toContain('置けなかった理由: 置いてよいブロック（cobblestone）を持っていない');
    // the reason comes before the sides, the place and the counts
    expect(unheld.text.indexOf('置けなかった理由')).toBeLessThan(unheld.text.indexOf('段 '));
    expect(unheld.text.length).toBeLessThanOrEqual(240);
  });
});

describe('vertical (stairs up): in open air the stair climbs on a pillar', () => {
  /** A rock pillar in the open: nothing beside the body to lay a step against (q539, q545, q559: 当てる面が無い). */
  const pillar: Layer = (x, y, z) => (x === 0 && z === 0 && y < 70 ? 'andesite' : undefined);
  it('piles blocks under the feet level after level and reaches the height, saying how many it climbed that way', async () => {
    const sim = sim0(world('andesite', 64, [pillar]), [0, 70, 0], [PICK, COBBLE]);
    const outcome = await run(sim, hand({ dir: 'up', shape: 'stairs', toward: 'south', toY: 74 }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(feetCell(sim.bot)!.y).toBeGreaterThanOrEqual(74);
    expect(outcome.text).toContain('足元に積んで 4 段上った');
    expect(workOf(outcome).placedConfirmed).toBeGreaterThanOrEqual(4);
  });
  it('with no block to lay it is the old no_place, with the sides and the reason', async () => {
    const sim = sim0(world('andesite', 64, [pillar]), [0, 70, 0], [PICK]);
    const outcome = await run(sim, hand({ dir: 'up', shape: 'stairs', toward: 'south', toY: 74 }));
    expect(outcome).toMatchObject({ ok: false, code: 'no_place' });
    expect(outcome.text).toContain('四方 北=空気 東=空気 南=空気 西=空気');
  });
});

describe('vertical: a few planks and cobblestone of a built place are dug without being told (q7 oak_planks, q480 cobblestone)', () => {
  it.each(['oak_planks', 'cobblestone'])('%s under a shaft is dug and told', async name => {
    const sim = sim0(world('stone', 64, [cell(name, 0, 63, 0)]));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'shaft', toY: 60, canDig: ['stone', 'dirt'] }));
    expect(outcome.ok, outcome.text).toBe(true);
    // cobblestone is in the word 'stone' of canDig already (not an "in the way" block); the planks are told as what was broken
    if (name === 'oak_planks') expect(outcome.text).toContain('oak_planks×1');
  });
  it('seven in a row are not: the house is not demolished, the stop says what to add', async () => {
    const sim = sim0(world('stone', 64, [column('oak_planks', 0, 57, 63, 0)]));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'shaft', toY: 50, canDig: ['stone', 'dirt'] }));
    expect(outcome).toMatchObject({ ok: false, code: 'cannot_dig' });
    expect(outcome.text).toContain('canDig に oak_planks を足せば進む');
    expect(sim.bot.dugBlocks.filter((entry: string) => entry.startsWith('oak_planks')).length).toBe(6);
  });
  it('a block that is no building (diamond_block) still asks for the word', async () => {
    const sim = sim0(world('stone', 64, [cell('diamond_block', 0, 63, 0)]));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'shaft', toY: 60, canDig: ['stone', 'dirt'] }));
    expect(outcome).toMatchObject({ ok: false, code: 'cannot_dig' });
  });
});

describe('vertical: what people built is not broken without being named (the review: a village floor, a friend house)', () => {
  const village = (sim: HandsSim) => { (sim.bot as { landmarks?: unknown }).landmarks = [{ kind: 'village', position: { x: 0, y: 64, z: 0 } }]; };
  const shaft = (toY = 60) => hand({ dir: 'down', shape: 'shaft', toY, canDig: ['stone', 'dirt'] });
  it('planks in a village are not dug: the stop says it is a of a village, and which name to add', async () => {
    const sim = sim0(world('stone', 64, [cell('oak_planks', 0, 63, 0)]));
    village(sim);
    const outcome = await run(sim, shaft());
    expect(outcome).toMatchObject({ ok: false, code: 'cannot_dig' });
    expect(outcome.text).toContain('村の中の物');
    expect(outcome.text).toContain('canDig に oak_planks を足す');
    expect(sim.bot.dugBlocks.filter((entry: string) => entry.startsWith('oak_planks')).length).toBe(0);
  });
  it('cobblestone beside a bed (8 cells or less) belongs to a house: not dug; the same cobblestone with nothing built near is', async () => {
    const near = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0), cell('white_bed', 4, 63, 3)]), [0, 64, 0]);
    const refused = await run(near, hand({ dir: 'down', shape: 'shaft', toY: 60, canDig: ['dirt'] }));
    expect(refused).toMatchObject({ ok: false, code: 'cannot_dig' });
    expect(refused.text).toContain('white_bed');
    const far = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0), cell('white_bed', 12, 63, 12)]));
    const allowed = await run(far, hand({ dir: 'down', shape: 'shaft', toY: 62, canDig: ['dirt', 'stone'] }));
    expect(allowed.ok, allowed.text).toBe(true);
  });
  it('a name the planner wrote in canDig is dug in a village as before', async () => {
    const sim = sim0(world('stone', 64, [cell('oak_planks', 0, 63, 0)]));
    village(sim);
    const outcome = await run(sim, hand({ dir: 'down', shape: 'shaft', toY: 62, canDig: ['stone', 'dirt', 'oak_planks'] }));
    expect(outcome.ok, outcome.text).toBe(true);
  });
  it('a block the body laid itself (told to the body, an earlier call) is dug even in a village', async () => {
    const sim = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0)]));
    village(sim);
    noteOwnLaid(sim.bot, { x: 0, y: 63, z: 0 });
    const outcome = await run(sim, hand({ dir: 'down', shape: 'shaft', toY: 62, canDig: ['dirt'] }));
    expect(outcome.ok, outcome.text).toBe(true);
  });
  it('the six are counted over the whole act: two hands of one act break six together, not six each', async () => {
    const sim = sim0(world('stone', 64, [column('oak_planks', 0, 55, 63, 0)]));
    const stop = new AbortController().signal;
    const shared = (): StepContext => ({ ...ctxOf(sim), stop });
    const first = await drive(sim, vertical(shared(), shaft(60)));
    expect(first.ok, first.text).toBe(true);
    const second = await drive(sim, vertical(shared(), shaft(52)));
    expect(second).toMatchObject({ ok: false, code: 'cannot_dig' });
    expect(sim.bot.dugBlocks.filter((entry: string) => entry.startsWith('oak_planks')).length).toBe(6);
  });
});

describe('vertical: liquids are no rock to turn to; a block laid to seal is not dug back; a pillar leaves the hand as it was', () => {
  it('a lake to the north and a cave to the south: the stair does not turn to the lake as to "the longest rock"', async () => {
    const sim = sim0(world('andesite', 64, [column('air', 0, 55, 62, 2), column('water', 0, 55, 62, -2)]));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, liquid: 'stop' }));
    if (outcome.text.includes('向きを')) expect(outcome.text).not.toContain('南から北へ');
    expect(sim.bot.dugBlocks.some((entry: string) => /@0,d+,-2$/u.test(entry))).toBe(false);
  });
  it('water in the next cell, liquid=seal: it is sealed, and the sealed block is not dug back even when canDig names it', async () => {
    const sim = sim0(world('stone', 64, [cell('water', 0, 62, 0)]), [0, 64, 0], [PICK, COBBLE]);
    const outcome = await run(sim, hand({ dir: 'down', shape: 'shaft', toY: 58, liquid: 'seal', canDig: ['stone', 'dirt', 'cobblestone'], canPlace: ['cobblestone'] }));
    expect(outcome.ok).toBe(false);
    expect(sim.bot.dugBlocks.filter((entry: string) => entry.startsWith('cobblestone@')).length).toBe(0);
  });
  it('after a pillar level inside a stair the hand is the hand it was ("vertical", not "vertical-place")', async () => {
    const pillar: Layer = (x, y, z) => (x === 0 && z === 0 && y < 70 ? 'andesite' : undefined);
    const sim = sim0(world('andesite', 64, [pillar]), [0, 70, 0], [PICK, COBBLE]);
    (sim.bot as { actHandNow?: string }).actHandNow = 'vertical';
    const outcome = await run(sim, hand({ dir: 'up', shape: 'stairs', toward: 'south', toY: 72 }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect((sim.bot as { actHandNow?: string }).actHandNow).toBe('vertical');
  });
});

describe('vertical: the limits are stretched up to twice what was asked, and said', () => {
  it('maxDig 4 for a way that needs 6: goes on, says 4 to 6', async () => {
    const sim = sim0(world('andesite', 64));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 61, maxDig: 4 }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(workOf(outcome).dug).toBe(6);
    expect(outcome.text).toContain('掘る数を 4 から 6 に延ばした');
  });
  it('maxDig 1 for a way that needs more than twice: stops and says how many more it needs', async () => {
    const sim = sim0(world('andesite', 64));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, maxDig: 1 }));
    expect(outcome).toMatchObject({ ok: false, code: 'limit_dig' });
    expect(outcome.text).toMatch(/あと約 \d+ 回掘る。maxDig を \d+ 以上にして続きを出す/u);
    expect(workOf(outcome).dug).toBe(1);
  });
  it('maxPlace 2 for a pillar of 4: goes on to 4 and says so; maxPlace 0 is "none" and is not stretched', async () => {
    const sim = sim0(world('andesite', 64), [0, 64, 0], [PICK, COBBLE]);
    const outcome = await run(sim, hand({ dir: 'up', shape: 'pillar', toY: 68, canPlace: ['cobblestone'], maxPlace: 2 }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain('置く数を 2 から 4 に延ばした');
    const zero = sim0(world('andesite', 64), [0, 64, 0], [PICK, COBBLE]);
    const stopped = await run(zero, hand({ dir: 'up', shape: 'pillar', toY: 68, canPlace: ['cobblestone'], maxPlace: 0 }));
    expect(stopped).toMatchObject({ ok: false, code: 'limit_place' });
  });
});

describe('the pure parts', () => {
  const rows = (cave: (x: number, y: number, z: number) => boolean): ((c: { x: number; y: number; z: number }) => AheadKind) => c => (cave(c.x, c.y, c.z) ? 'open' : 'rock');
  it('openStep: the step the way opens on; none within the look', () => {
    const read = rows((x, y, z) => x === 0 && z === 4 && y <= 60);
    expect(openStep(read, { x: 0, y: 64, z: 0 }, 'south', true)).toBe(4);
    expect(openStep(read, { x: 0, y: 64, z: 0 }, 'north', true)).toBeNull();
  });
  it('chooseToward: keeps a way with more than 3 steps of rock; leaves one that opens within 3 for the longest; keeps it when none is better', () => {
    const read = rows((x, y, z) => z === 2 && y <= 61);
    expect(chooseToward(read, { x: 0, y: 64, z: 0 }, 'south', true, 20)).toMatchObject({ toward: 'north', changed: true });
    const far = rows((x, y, z) => z === 5 && y <= 58);
    expect(chooseToward(far, { x: 0, y: 64, z: 0 }, 'south', true, 20)).toMatchObject({ toward: 'south', changed: false });
    const all = rows((x, y) => y <= 62);
    expect(chooseToward(all, { x: 0, y: 64, z: 0 }, 'south', true, 20)).toMatchObject({ toward: 'south', changed: false });
    // a way that opens within 3 steps as well is no way round (north opens at 3 here, the sides at 1): the stair is not moved about
    const near = rows((x, y, z) => (x === 0 && z === 1 && y <= 62) || (x === 0 && z === -3 && y <= 60) || (Math.abs(x) === 1 && z === 0 && y <= 62));
    expect(openStep(near, { x: 0, y: 64, z: 0 }, 'north', true, 10)).toBe(3);
    expect(chooseToward(near, { x: 0, y: 64, z: 0 }, 'south', true, 20)).toMatchObject({ toward: 'south', changed: false });
  });
  it('the way left is the look: a stair with 2 levels to go does not turn for a cave beyond them', () => {
    const read = rows((x, y, z) => z === 5 && y <= 58);
    expect(openStep(read, { x: 0, y: 64, z: 0 }, 'south', true, 2)).toBeNull();
  });
  it('extendedLimit: used + need when that is at most twice what was asked; a limit of 0 is not stretched', () => {
    expect(extendedLimit(4, 4, 2)).toBe(6);
    expect(extendedLimit(4, 4, 5)).toBeNull();
    expect(extendedLimit(0, 0, 1)).toBeNull();
    expect(extendedLimit(200, 200, 150)).toBe(350);
  });
  it('paceWords: from the second level, the whole way at that pace, and the tool when it is slow (q244: 24.8 s a level, bare hands)', () => {
    expect(paceWords({ levels: 1, elapsedMs: 1000, left: 10, pickaxe: null })).toBeNull();
    const slow = paceWords({ levels: 5, elapsedMs: 124_000, left: 72, pickaxe: null })!;
    expect(slow).toContain('1 段 24.8 秒');
    expect(slow).toContain('あと約 1786 秒');
    expect(slow).toContain('素手');
    const fast = paceWords({ levels: 4, elapsedMs: 8_000, left: 20, pickaxe: 'iron_pickaxe' })!;
    expect(fast).not.toContain('遅い');
    expect(paceWords({ levels: 4, elapsedMs: 60_000, left: 20, pickaxe: 'wooden_pickaxe' })).toContain('wooden_pickaxe（弱い）');
    expect(bestPickaxeName({ inventory: { items: () => [{ name: 'stone_pickaxe' }, { name: 'iron_pickaxe' }] } })).toBe('iron_pickaxe');
    expect(bestPickaxeName({ inventory: { items: () => [] } })).toBeNull();
  });
  it('composeVerticalLine: the reason, the need and what it did stay when the line is too long; the way ahead goes first; the line is 240 at most', () => {
    const line = composeVerticalLine({ prefix: 'vertical 止まった no_floor: ', why: '次の足場が air で立てない', hint: '置けなかった理由: 当てる面が無い', notes: ['向きを南から北へ変えた'],
      sides: '四方 北=空気 東=空気 南=空気 西=空気（岩は掘れる）', tail: '(1,2,3) 段 4・掘 5・置 6', ahead: `前方 ${'あ'.repeat(200)}` });
    expect(line.length).toBeLessThanOrEqual(240);
    expect(line).toContain('置けなかった理由: 当てる面が無い');
    expect(line).toContain('向きを南から北へ変えた');
    expect(line).toContain('四方 北=空気');
    expect(line).not.toContain('前方');
    const huge = composeVerticalLine({ prefix: 'vertical 止まった x: ', why: 'い'.repeat(400), hint: '続きを出す', notes: ['延ばした'] });
    expect(huge.length).toBeLessThanOrEqual(240);
    expect(huge).toContain('続きを出す');
    expect(huge).toContain('…');
  });
  it('the hand line is 240 characters (340 with a cause) and a cut keeps its mark', () => {
    expect(LINE_MAX).toBe(240);
    expect(LINE_MAX_WITH_CAUSE).toBe(340);
    expect(clip('あ'.repeat(300))).toHaveLength(240);
    expect(clip('あ'.repeat(300)).endsWith('…')).toBe(true);
    const line = stoppedLine('no_floor', 'あ'.repeat(400), 'air');
    expect(line.length).toBe(240);
    expect(line.endsWith('そのマスは air')).toBe(true);
  });
});
