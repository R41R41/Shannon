import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeHandsSim, type Ground, type HandsSim, type Stack } from '../helpers/handsSim.js';
import { watchLiquid } from '../helpers/liquidWatch.js';
import { vertical, type VerticalArgs } from '../../src/services/minebot/utils/primitives/vertical.js';
import { chooseToward, MAX_TURNS, nextToward, type AheadKind, type AheadToward } from '../../src/services/minebot/utils/primitives/verticalAhead.js';
import { paceWords } from '../../src/services/minebot/utils/primitives/verticalText.js';
import { noteOwnLaid } from '../../src/services/minebot/utils/primitives/builtGuard.js';
import { noteStation } from '../../src/services/minebot/utils/primitives/stationLedger.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';
import { feetCell } from '../../src/services/minebot/utils/localMap.js';

// 11/30, the second review of the dig fix. The stair that turns away from a cave, a lake or a pool of lava (verticalDig1130 has the first scenes) is looked at again: the turn must not open a hole
// to lava, must not wander, must keep what the head chose with `liquid` (stop, seal), and the body's own camp must not stop it. Small worlds (handsSim: the real client physics); the sim has no
// harm of its own, so tests/helpers/liquidWatch takes 2 off the health on every tick the body is in a liquid.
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
const DIG = ['stone', 'andesite', 'dirt', 'gravel'];

const ctxOf = (sim: HandsSim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'north', base: feetCell(sim.bot)! });
async function drive<T>(sim: HandsSim, promise: Promise<T>, each?: () => void, maxMs = 300_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); each?.(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
const hand = (args: Partial<VerticalArgs> & Pick<VerticalArgs, 'dir' | 'shape' | 'toY'>): VerticalArgs => ({ canDig: DIG, liquid: 'stop', ...args });
const sim0 = (ground: Ground, start: [number, number, number] = [0, 64, 0], items: Stack[] = [PICK]) => makeHandsSim(ground, { start: [start[0] + 0.5, start[1], start[2] + 0.5], items });
const run = (sim: HandsSim, args: VerticalArgs, each?: () => void) => drive(sim, vertical(ctxOf(sim), args), each);

describe('vertical (stairs): lava and water on the way (a turn must not open a hole to lava, nor wander)', () => {
  const both = /^(?:lava|water)$/u;
  it('lava against the second step of the north way: the stair does not turn to it, it turns east, never touches the lava, and says what its first way ran into', async () => {
    // south: lava in the way at the third step (the way opens there); north: its line is rock but there is lava against its second step; east and west are rock.
    const sim = sim0(world('andesite', 64, [cell('lava', 0, 61, 3), cell('lava', 1, 62, -2)]));
    const watch = watchLiquid(sim);
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58 }), watch.each);
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain('向きを南から東へ変えた');
    expect(outcome.text).toContain('溶岩');
    expect(outcome.progress).toMatchObject({ unit: 'step', done: 6, left: 0 });
    expect(feetCell(sim.bot)).toEqual({ x: 6, y: 58, z: 0 });
    expect(watch.seen.inLiquid).toBe(0);
    expect(watch.seen.standAgainst).toBe(0);
    expect(watch.seen.dugAgainst).toEqual([]);
    expect(sim.bot.health).toBe(20);
    expect(sim.bot.placedBlocks).toEqual([]);
  });

  it('lava on both sides of the north way and caves east, west (at the two cells the stair passes) and south: nothing is better, so the way asked for is kept (no turn) and the stair stops at the cave, away from the lava', async () => {
    const flank: Layer = (x, y, z) => (Math.abs(x) === 1 && z < 0 && z >= -8 && y >= 50 && y <= 63 ? 'lava' : undefined);
    const sim = sim0(world('andesite', 64, [flank, column('air', 0, 55, 62, 2), ...[0, 1].flatMap(z => [column('air', 2, 55, 62, z), column('air', -2, 55, 62, z)])]));
    const watch = watchLiquid(sim);
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, canPlace: ['none'] }), watch.each);
    expect(outcome, JSON.stringify({ text: outcome.text, progress: outcome.progress, at: (outcome as any).at, feet: feetCell(sim.bot) })).toMatchObject({ ok: false, code: 'no_floor' });
    expect(outcome.text).not.toContain('向きを');
    expect(outcome.progress).toMatchObject({ unit: 'step', done: 1 });
    expect(feetCell(sim.bot)!.z).toBeGreaterThanOrEqual(0);
    expect(watch.seen.inLiquid).toBe(0);
    expect(watch.seen.standAgainst).toBe(0);
    expect(watch.seen.dugAgainst).toEqual([]);
  });

  it('water in the way to the south and lava against the north way (both liquids): it turns east and says water; nothing of either is touched', async () => {
    const sim = sim0(world('andesite', 64, [cell('water', 0, 62, 2), cell('lava', 1, 62, -2)]));
    const watch = watchLiquid(sim, both);
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, liquid: 'stop' }), watch.each);
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain('向きを南から東へ変えた');
    expect(outcome.text).toContain('水');
    expect(watch.seen.inLiquid).toBe(0);
    expect(watch.seen.standAgainst).toBe(0);
    expect(watch.seen.dugAgainst).toEqual([]);
    expect(sim.nameAt(0, 62, 2)).toBe('water');
    expect(sim.nameAt(1, 62, -2)).toBe('lava');
  });

  /** Lava in the way to the south at the third step, and against the first level of the south way (both sides of its landing); the north way has lava over its second step, the east and west ways have lava against their first. No way round. */
  const noWayRound: Layer[] = [cell('lava', 0, 61, 3), cell('lava', 1, 63, 1), cell('lava', -1, 63, 1), cell('lava', 0, 63, -2)];
  it('liquid=stop keeps its meaning: with no way round, lava against the level it would open stops it (code lava) at once, before that level is dug, and no turn is said', async () => {
    const sim = sim0(world('andesite', 64, noWayRound));
    const watch = watchLiquid(sim);
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, liquid: 'stop' }), watch.each);
    expect(outcome).toMatchObject({ ok: false, code: 'lava' });
    expect([{ x: 1, y: 63, z: 1 }, { x: -1, y: 63, z: 1 }]).toContainEqual(outcome.at);
    expect(outcome.text).not.toContain('向きを');
    expect(outcome.progress).toMatchObject({ unit: 'step', done: 0 });
    expect(sim.bot.dugBlocks).toEqual([]);
    expect(watch.seen.inLiquid).toBe(0);
  });
  it('liquid=seal keeps its meaning: the same lava against the first level is covered with the blocks of canPlace before that level is dug, and the lava is never dug', async () => {
    const sim = sim0(world('andesite', 64, noWayRound), [0, 64, 0], [PICK, { name: 'cobblestone', count: 8 }]);
    const watch = watchLiquid(sim);
    await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 58, liquid: 'seal', canPlace: ['cobblestone'] }), watch.each);
    expect(sim.nameAt(1, 63, 1)).toBe('cobblestone');
    expect(sim.nameAt(-1, 63, 1)).toBe('cobblestone');
    expect(sim.bot.dugBlocks.some((entry: string) => entry.startsWith('lava@'))).toBe(false);
    expect(watch.seen.inLiquid).toBe(0);
    expect(sim.bot.health).toBe(20);
  });

  it('a shaft has no way to turn: lava beside it is sealed and it goes on straight down, with no turn said', async () => {
    const sim = sim0(world('stone', 64, [cell('lava', 1, 63, 0)]), [0, 64, 0], [PICK, { name: 'cobblestone', count: 4 }]);
    const outcome = await run(sim, hand({ dir: 'down', shape: 'shaft', toY: 60, liquid: 'seal', canPlace: ['cobblestone'], canDig: ['stone'] }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).not.toContain('向きを');
    expect(feetCell(sim.bot)).toEqual({ x: 0, y: 60, z: 0 });
    expect(sim.nameAt(1, 63, 0)).toBe('cobblestone');
  });

  it('hidden lava: lava over a gravel block that stands over the first cell of the level is told as lava touching the level, before the gravel is let down', async () => {
    const sim = sim0(world('andesite', 64, [cell('gravel', 0, 66, 1), cell('lava', 0, 67, 1)]));
    const outcome = await run(sim, hand({ dir: 'down', shape: 'stairs', toward: 'south', toY: 60, liquid: 'stop' }));
    expect(outcome).toMatchObject({ ok: false, code: 'lava', at: { x: 0, y: 67, z: 1 } });
    expect(sim.bot.dugBlocks).toEqual([]);
  });

  it('a block sealed over a liquid (the body\'s placeBlock wrote it down as a dam) is not dug back by a later call, unless canDig names it; a bridge block (no liquid) is dug', async () => {
    const dam = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0)]));
    noteOwnLaid(dam.bot, { x: 0, y: 63, z: 0 }, 'cobblestone', true);
    const refused = await run(dam, hand({ dir: 'down', shape: 'shaft', toY: 63, canDig: ['dirt'] }));
    expect(refused).toMatchObject({ ok: false, code: 'cannot_dig' });
    expect(dam.bot.dugBlocks).toEqual([]);
    const named = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0)]));
    noteOwnLaid(named.bot, { x: 0, y: 63, z: 0 }, 'cobblestone', true);
    expect((await run(named, hand({ dir: 'down', shape: 'shaft', toY: 63, canDig: ['dirt', 'cobblestone'] }))).ok).toBe(true);
    const bridge = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0)]));
    noteOwnLaid(bridge.bot, { x: 0, y: 63, z: 0 }, 'cobblestone', false);
    expect((await run(bridge, hand({ dir: 'down', shape: 'shaft', toY: 63, canDig: ['dirt'] }))).ok).toBe(true);
  });
});

describe('vertical: what the body put down itself (table, furnace, chest, bed) is not "something people use": its own camp does not stop it', () => {
  const planksUnder = (extra: Layer[]) => world('stone', 64, [cell('oak_planks', 0, 63, 0), ...extra]);
  const shaft = hand({ dir: 'down', shape: 'shaft', toY: 62, canDig: ['stone', 'dirt'] });
  it('a crafting table of people within 8 cells keeps the planks; the same table written down as the body\'s own does not', async () => {
    const people = sim0(planksUnder([cell('crafting_table', 3, 63, 2)]));
    const refused = await run(people, shaft);
    expect(refused).toMatchObject({ ok: false, code: 'cannot_dig' });
    expect(refused.text).toContain('crafting_table');
    const mine = sim0(planksUnder([cell('crafting_table', 3, 63, 2)]));
    noteOwnLaid(mine.bot, { x: 3, y: 63, z: 2 }, 'crafting_table');
    const allowed = await run(mine, shaft);
    expect(allowed.ok, allowed.text).toBe(true);
  });
  it('a furnace on the list of the work stations (the stock part writes it on the native body) is the body\'s own too', async () => {
    const sim = sim0(planksUnder([cell('furnace', 2, 63, 3)]));
    noteStation(sim.bot, 'furnace', { x: 2, y: 63, z: 3 });
    const allowed = await run(sim, shaft);
    expect(allowed.ok, allowed.text).toBe(true);
  });
  it('a block written down as the body\'s and then another block at that cell (a person\'s chest) is the person\'s again', async () => {
    const sim = sim0(planksUnder([cell('chest', 3, 63, 2)]));
    noteOwnLaid(sim.bot, { x: 3, y: 63, z: 2 }, 'crafting_table');
    const refused = await run(sim, shaft);
    expect(refused).toMatchObject({ ok: false, code: 'cannot_dig' });
    expect(refused.text).toContain('chest');
  });
  it('a chest in a dungeon (a spawner beside it) or in the Nether is a natural one and keeps no cobblestone; a bed or a chest in a house always does', async () => {
    const dig = hand({ dir: 'down', shape: 'shaft', toY: 63, canDig: ['dirt'] });
    const dungeon = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0), cell('chest', 3, 63, 2), cell('spawner', -3, 63, 1)]));
    expect((await run(dungeon, dig)).ok).toBe(true);
    const nether = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0), cell('chest', 3, 63, 2)]));
    (nether.bot as { game: { dimension: string } }).game.dimension = 'the_nether';
    expect((await run(nether, dig)).ok).toBe(true);
    const bedInNether = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0), cell('red_bed', 3, 63, 2)]));
    (bedInNether.bot as { game: { dimension: string } }).game.dimension = 'the_nether';
    expect(await run(bedInNether, dig)).toMatchObject({ ok: false, code: 'cannot_dig' });
    const house = sim0(world('stone', 64, [cell('cobblestone', 0, 63, 0), cell('chest', 3, 63, 2)]));
    expect(await run(house, dig)).toMatchObject({ ok: false, code: 'cannot_dig' });
  });
  it('a village that cannot be read (no marks, no villagers known) is no village: nothing throws, and what is near decides', async () => {
    const sim = sim0(planksUnder([]));
    Object.defineProperty(sim.bot, 'landmarks', { get() { throw new Error('the marks cannot be read'); }, configurable: true });
    const allowed = await run(sim, shaft);
    expect(allowed.ok, allowed.text).toBe(true);
    const near = sim0(planksUnder([cell('white_bed', 3, 63, 2)]));
    Object.defineProperty(near.bot, 'landmarks', { get() { throw new Error('the marks cannot be read'); }, configurable: true });
    expect(await run(near, shaft)).toMatchObject({ ok: false, code: 'cannot_dig' });
  });
});

describe('the pure parts of the turn', () => {
  it('a turn is made at most MAX_TURNS times in a run: a road that bends every five steps is followed for MAX_TURNS corners, and the next corner is not turned', () => {
    // The way the stair is to take: east for five levels, north for five, east, north... Rock only along it (a landing, its floor and its room); everything else is open.
    const legs = 14, length = 5;
    const road = new Map<string, number>();
    let px = 0, pz = 0;
    const heads: AheadToward[] = [];
    for (let leg = 0; leg < legs; leg++) {
      const toward: AheadToward = leg % 2 === 0 ? 'east' : 'north';
      for (let k = 0; k < length; k++) { heads.push(toward); px += toward === 'east' ? 1 : 0; pz += toward === 'north' ? -1 : 0; road.set(`${px},${pz}`, 200 - heads.length); }
    }
    const read = (c: { x: number; y: number; z: number }): AheadKind => { const y = road.get(`${c.x},${c.z}`); return y !== undefined && c.y >= y - 1 && c.y <= y + 1 ? 'rock' : 'open'; };
    const step = (at: { x: number; y: number; z: number }, toward: AheadToward) => ({ x: at.x + (toward === 'east' ? 1 : toward === 'west' ? -1 : 0), y: at.y - 1, z: at.z + (toward === 'south' ? 1 : toward === 'north' ? -1 : 0) });
    let at = { x: 0, y: 200, z: 0 }, toward: AheadToward = 'east', turned = 0, kept = 0;
    for (let level = 0; level < heads.length; level++) {
      const choice = nextToward(read, at, toward, true, 400, turned);
      if (choice.changed) { turned++; toward = choice.toward; }
      else if (toward !== heads[level]) kept++;   // the road bent here and the stair went straight on
      at = step(at, toward);
    }
    expect(MAX_TURNS).toBe(6);
    expect(turned).toBe(MAX_TURNS);
    expect(kept).toBeGreaterThan(0);
    // the same road with no cap turns at every corner: it is the cap that stopped the run above
    let free = { x: 0, y: 200, z: 0 }, way: AheadToward = 'east', all = 0;
    for (let level = 0; level < heads.length; level++) {
      const choice = chooseToward(read, free, way, true, 400);
      if (choice.changed) { all++; way = choice.toward; }
      free = step(free, way);
    }
    expect(all).toBeGreaterThan(MAX_TURNS);
  });

  it('the ways to turn to can be read more strictly than the way asked for (lava against their rock): the strict one is not turned to, the trigger is unchanged', () => {
    const plain = (c: { x: number; y: number; z: number }): AheadKind => (c.z === 2 && c.y <= 61 && c.x === 0 ? 'open' : 'rock');
    // north has "lava against its second step" for the strict reader only
    const strict = (c: { x: number; y: number; z: number }): AheadKind => (plain(c) === 'open' || (c.x === 0 && c.z === -2 && c.y === 62) ? 'open' : 'rock');
    expect(chooseToward(plain, { x: 0, y: 64, z: 0 }, 'south', true, 20)).toMatchObject({ toward: 'north', changed: true });
    expect(chooseToward(plain, { x: 0, y: 64, z: 0 }, 'south', true, 20, strict)).toMatchObject({ toward: 'east', changed: true });
    // when every other way is open within 3 for the strict reader, nothing is better: the way asked for is kept
    const everywhere = (c: { x: number; y: number; z: number }): AheadKind => (plain(c) === 'open' || (c.z !== 2 && c.y <= 62 && c.y >= 60) ? 'open' : 'rock');
    expect(chooseToward(plain, { x: 0, y: 64, z: 0 }, 'south', true, 20, everywhere)).toMatchObject({ toward: 'south', changed: false });
  });

  it('paceWords: a stair that mostly waits for gravel and water to settle is not told to make a better pickaxe', () => {
    const waiting = paceWords({ levels: 5, elapsedMs: 124_000, left: 72, pickaxe: null, waitedMs: 90_000 })!;
    expect(waiting).toContain('待つ時間');
    expect(waiting).not.toContain('強いツルハシ');
    expect(waiting).not.toContain('素手');
    expect(paceWords({ levels: 5, elapsedMs: 124_000, left: 72, pickaxe: null, waitedMs: 4_000 })).toContain('強いツルハシ');
    expect(paceWords({ levels: 5, elapsedMs: 124_000, left: 72, pickaxe: 'iron_pickaxe', waitedMs: 90_000 })).toContain('待つ時間');
  });
});
