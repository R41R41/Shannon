import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { makeSim, type Ground, type Sim, type Stack } from '../helpers/physicsBody.js';
import { go, isDigHandOnly, sealedAtWords } from '../../src/services/minebot/utils/primitives/go.js';
import { make } from '../../src/services/minebot/utils/primitives/make.js';
import { bedNameWords } from '../../src/services/minebot/utils/primitives/bedWords.js';
import { fireSleepDue, settleSleepBooking, sleep, sleepBookingFacts } from '../../src/services/minebot/utils/primitives/sleep.js';

// 12/16 (the Haiku run): four body-side lines the head read wrongly. Coordinates are made up.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
type Layer = (x: number, y: number, z: number) => string | null | undefined;
const over = (base: Ground, ...layers: Layer[]): Ground => (x, y, z) => { for (const layer of layers) { const name = layer(x, y, z); if (name !== undefined) return name; } return base(x, y, z); };
const flat: Ground = (x, y, z) => (Math.abs(x) > 40 || Math.abs(z) > 40 ? null : y < FLOOR ? 'stone' : 'air');
const box = (name: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Layer => (x, y, z) => (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1 ? name : undefined);
const ctxOf = (sim: Sim) => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'east' as const, base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 400_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

describe('B1: a go whose place is a block only the dig hand digs', () => {
  it('names the dig hand and a cell beside it, not "add it to canDig"', async () => {
    const ground = over(flat, box('gold_ore', 5, 5, FLOOR, FLOOR + 1, 0, 0));
    const sim = makeSim(ground, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    const out = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], canDig: ['stone'], seconds: 60 } as never));
    expect(out.ok).toBe(false);
    expect(out.text).toContain('gold_ore は dig の手で掘る');
    expect(out.text).toMatch(/go の行き先は隣の立てる所 \(\d+,64,-?\d+\)にする/u);
    expect(out.text).toContain('canPlace で積む');
    expect(out.text).not.toContain('掘り進むなら canDig に gold_ore');
  });
  it('keeps the old advice for rock, earth and sand', () => {
    const sim = makeSim(over(flat, box('clay', 5, 5, FLOOR, FLOOR + 1, 0, 0)), { start: [0.5, FLOOR, 0.5] });
    const words = sealedAtWords(sim.bot, { x: 5, y: FLOOR, z: 0 }, { names: new Set(['stone']) });
    expect(words).toContain('掘り進むなら canDig に clay');
  });
  it('is the same list as the head\'s guard: ore, containers, furnaces, beds, doors, obsidian, spawners, bedrock, liquids', () => {
    for (const name of ['gold_ore', 'nether_gold_ore', 'deepslate_diamond_ore', 'ancient_debris', 'chest', 'barrel', 'furnace', 'blast_furnace', 'red_bed', 'oak_door', 'obsidian',
      'crying_obsidian', 'spawner', 'bedrock', 'lava', 'water', 'ender_chest', 'crafting_table', 'oak_sign', 'nether_portal']) expect(isDigHandOnly(name), name).toBe(true);
    for (const name of ['stone', 'dirt', 'sand', 'gravel', 'netherrack', 'cobblestone', 'oak_planks', 'oak_log', 'clay']) expect(isDigHandOnly(name), name).toBe(false);
  });
});

describe('B2: a go stopped at its place limit says so first', () => {
  it('names the limit, the number, and what the pack still holds', async () => {
    const gap = over(flat, box('air', 10, 29, 40, FLOOR + 6, -41, 41));
    const items: Stack[] = [{ name: 'cobblestone', count: 64 }];
    const sim = makeSim(gap, { items });
    const out = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 38, y: FLOOR, z: 0 }], canPlace: ['cobblestone'], maxPlace: 4 } as never));
    expect(out.reason).toBe('limit_place');
    expect(out.text).toContain('置く数の上限（maxPlace 4）');
    // The way's size is known: the numbers side by side, and the maxPlace that would do (100 at most).
    expect(out.text).toMatch(/この道に要るのは (\d+) 個で、持ち物に積める物は 64 個ある。maxPlace を \d+ にすれば続く/u);
    // The facts that say why come before the hint (a line may be cut at its end).
    expect(out.text.indexOf('持ち物に積める物'), out.text).toBeLessThan(200);
  });
});

describe('B2b: the place limit does not promise what a bigger maxPlace cannot do', () => {
  const gap = over(flat, box('air', 10, 29, 40, FLOOR + 6, -41, 41));
  it('says how many blocks are short when the pack holds fewer than the way needs', async () => {
    const sim = makeSim(gap, { items: [{ name: 'cobblestone', count: 2 }] });
    const out = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 38, y: FLOOR, z: 0 }], canPlace: ['cobblestone'], maxPlace: 1 } as never));
    expect(out.reason).toBe('limit_place');
    expect(out.text, out.text).toMatch(/持ち物に積める物は 2 個。積める物があと \d+ 個足りない/u);
    expect(out.text).not.toContain('maxPlace を増やせば続く');
  });
});

describe('B4b: a permissions stop with only dig-hand blocks', () => {
  it('does not end on "there is a way"', async () => {
    // A small closed room: a wall of ore across it, the place beyond. Nothing outside is ground, so the search ends at once.
    const room: Ground = (x, y, z) => (x < -3 || x > 12 || Math.abs(z) > 2 || y > FLOOR + 6 ? null : y < FLOOR ? 'stone' : x === 6 ? 'gold_ore' : 'air');
    const wall = room;
    const sim = makeSim(wall, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    const out = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 10, y: FLOOR, z: 0 }], canDig: ['stone'], seconds: 60 } as never));
    expect(out.ok, out.text).toBe(false);
    expect(out.text).toContain('gold_ore は dig の手で掘る');
    expect(out.text).not.toMatch(/道がある/u);
  });
});

describe('B3: make "bed"', () => {
  const botWith = (items: Array<{ name: string; count: number }>) => ({ registry: { itemsByName: {} }, inventory: { items: () => items } });
  it('names the beds the wool in the pack makes, and the planks it takes', () => {
    const words = bedNameWords(botWith([{ name: 'white_wool', count: 3 }, { name: 'red_wool', count: 5 }, { name: 'black_wool', count: 2 }, { name: 'oak_planks', count: 2 }]), 'bed')!;
    expect(words).toContain('羊毛の色で決まる');
    expect(words).toContain('red_bed（red_wool が 5 個）');
    expect(words).toContain('white_bed（white_wool が 3 個）');
    expect(words).not.toContain('black_bed');
    expect(words).toContain('板は 3 個要る（今 2 個）');
  });
  it('with no wool: wool 3 and planks 3, the name by the colour', () => {
    const words = bedNameWords(botWith([{ name: 'oak_planks', count: 9 }]), 'bed')!;
    expect(words).toContain('羊毛 3 と板 3 で作る');
    expect(words).toContain('white_bed など');
  });
  it('is only for the bare word bed', () => {
    expect(bedNameWords(botWith([]), 'white_bed')).toBeNull();
    expect(bedNameWords(botWith([]), 'stick')).toBeNull();
  });
  it('the make refusal carries it', async () => {
    const bot: any = { ...botWith([{ name: 'white_wool', count: 3 }]), game: { dimension: 'minecraft:overworld' }, entity: { position: { x: 0, y: 64, z: 0 } } };
    const out = await make({ bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as never, { item: 'bed' });
    expect(out.ok).toBe(false);
    expect(out.text).toContain('bed は物の名前ではない');
    expect(out.text).toContain('white_bed');
  });
});

describe('B4: the sleep booking in the observation', () => {
  const NIGHT = 13000;
  const bodyAt = (dimension = 'minecraft:overworld') => {
    const bot: any = Object.assign(new EventEmitter(), {
      entity: { id: 1, name: 'player', position: { x: 0.5, y: 64, z: 0.5 } }, game: { dimension }, time: { timeOfDay: 10_542 }, entities: {},
      inventory: { items: () => [{ name: 'white_bed', count: 1 }] }, isABed: () => false, findBlock: () => null, health: 20,
    });
    return bot;
  };
  it('is false with no booking, true with one, and says since when', async () => {
    const bot = bodyAt();
    expect(sleepBookingFacts(bot)).toEqual({ sleepBooked: false });
    bot.sleepDue = { since: Date.now() - 30_000, misses: 0, sawNight: false, dimension: 'minecraft:overworld' };
    expect(sleepBookingFacts(bot)).toEqual({ sleepBooked: true, sleepBookedSec: 30 });
  });
  it('a portal clears it at once, says why for ten minutes, and the next hand\'s result says it too', async () => {
    const bot = bodyAt();
    bot.sleepDue = { since: Date.now() - 5_000, misses: 0, sawNight: false, dimension: 'minecraft:overworld' };
    bot.game = { dimension: 'minecraft:the_nether' };
    expect(sleepBookingFacts(bot)).toEqual({ sleepBooked: false, sleepBookingDropped: 'dimension', sleepBookingDroppedSec: 0 });
    expect(bot.sleepDue).toBeNull();
    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect(sleepBookingFacts(bot)).toMatchObject({ sleepBooked: false, sleepBookingDropped: 'dimension', sleepBookingDroppedSec: 540 });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(sleepBookingFacts(bot)).toEqual({ sleepBooked: false });
  });
  it('fireSleepDue says the drop in the hand\'s result when the booking was still there', async () => {
    const bot = bodyAt('minecraft:the_nether');
    bot.sleepDue = { since: Date.now() - 5_000, misses: 0, sawNight: false, dimension: 'minecraft:overworld' };
    bot.time.timeOfDay = NIGHT;
    const line = await fireSleepDue({ bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as never, 'mine', 0);
    expect(line).toContain('次元が変わったので寝る予約を消した');
    expect(bot.sleepDue).toBeNull();
  });
  it('a new booking forgets the old drop; an old booking (25 minutes) is dropped as expired', async () => {
    const bot = bodyAt();
    bot.sleepDue = { since: Date.now() - 26 * 60_000, misses: 0, sawNight: false, dimension: 'minecraft:overworld' };
    expect(settleSleepBooking(bot)).toEqual({ why: 'expired' });
    expect(bot.sleepDropped?.why).toBe('expired');
    const skill: any = { bot: 'host', runImpl: vi.fn(async () => ({ success: true, nightPassed: true })) };
    bot.instantSkills = { getSkill: () => skill };
    expect((await sleep({ bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as never, {})).ok).toBe(true);
    expect(bot.sleepDropped).toBeNull();
    expect(sleepBookingFacts(bot)).toMatchObject({ sleepBooked: true });
  });
});
