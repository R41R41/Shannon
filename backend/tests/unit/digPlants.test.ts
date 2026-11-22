import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeHandsSim, type Ground, type HandsSim } from '../helpers/handsSim.js';
import { dig, isBreakablePlant, unripeCrop } from '../../src/services/minebot/utils/primitives/dig.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// A dig that names a plant (sugar cane, grass) used to be passed by as "already open" (',' on the map): no cane, no wheat seeds.
// With `plants` (the planner's hand) the plant is broken and the words say what fell; without it (the walk's own digs) the old skip stays.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const ground: Ground = (x, y, z) => {
  if (Math.abs(x) > 40 || Math.abs(z) > 40) return null;
  if (y < FLOOR) return 'dirt';
  if (x === 2 && z === 0 && y >= FLOOR && y <= FLOOR + 2) return 'sugar_cane';
  if (x === 2 && z === 2 && y === FLOOR) return 'short_grass';
  if (x === 2 && z === -2 && y === FLOOR) return 'short_grass';
  return 'air';
};
const ctxOf = (sim: HandsSim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: HandsSim, promise: Promise<T>, maxMs = 60_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

describe('dig: plants named by the planner are broken', () => {
  it('breaks the grass and reports the seed that fell (name and count)', async () => {
    const sim = makeHandsSim(ground, { items: [] });
    const realDig = sim.bot.dig;
    sim.bot.dig = async (block: any) => {
      await realDig(block);
      // the sim drops the block's own name; the game drops the seed (some of the time)
      for (const entity of Object.values(sim.bot.entities) as any[]) if (entity.name === 'item' && entity.getDroppedItem().name === 'short_grass') entity.getDroppedItem = () => ({ name: 'wheat_seeds', count: 1 });
    };
    const out = await drive(sim, dig(ctxOf(sim), { at: [{ x: 2, y: FLOOR, z: 2 }], plants: true }));
    expect(out.ok).toBe(true);
    expect(out.goal).toBeUndefined();
    expect(sim.world.nameAt(2, FLOOR, 2)).toBe('air');
    expect(out.text).toContain('short_grass を壊した');
    expect(out.text).toContain('wheat_seeds+1');
  });

  it('says nothing fell when a grass drops nothing', async () => {
    const sim = makeHandsSim(ground, { items: [] });
    const realDig = sim.bot.dig;
    sim.bot.dig = async (block: any) => { await realDig(block); for (const id of Object.keys(sim.bot.entities)) if ((sim.bot.entities as any)[id].name === 'item') delete (sim.bot.entities as any)[id]; };
    const out = await drive(sim, dig(ctxOf(sim), { at: [{ x: 2, y: FLOOR, z: -2 }], plants: true }));
    expect(out.ok).toBe(true);
    expect(sim.world.nameAt(2, FLOOR, -2)).toBe('air');
    expect(out.text).toContain('落ちた物は無かった');
  });

  it('breaking the foot of a cane stand takes the stand above it and counts them', async () => {
    const sim = makeHandsSim(ground, { items: [] });
    const realDig = sim.bot.dig;
    sim.bot.dig = async (block: any) => {
      await realDig(block);
      for (let y = FLOOR + 1; y <= FLOOR + 2; y++) { sim.world.set(2, y, 0, 'air'); (sim.bot as any).spawnDropForTest?.('sugar_cane', 2, y, 0); }
    };
    const out = await drive(sim, dig(ctxOf(sim), { at: [{ x: 2, y: FLOOR, z: 0 }], plants: true, collect: false }));
    expect(out.ok).toBe(true);
    expect(out.text).toContain('サトウキビを壊した（その上の 2 本も一緒に落ちた）');
    expect(out.text).toContain('根元の 1 つ上を壊すと根が残って伸び続ける');
    expect(sim.world.nameAt(2, FLOOR + 2, 0)).toBe('air');
  });

  it('without plants the walk\'s own dig still passes a plant by (the old behaviour)', async () => {
    const sim = makeHandsSim(ground, { items: [] });
    const out = await drive(sim, dig(ctxOf(sim), { at: [{ x: 2, y: FLOOR, z: 2 }], collect: false }));
    expect(out.ok).toBe(true);
    expect(out.goal).toBe('already');
    expect(sim.world.nameAt(2, FLOOR, 2)).toBe('short_grass');
  });

  it('air and water are still passed by even with plants', async () => {
    const sim = makeHandsSim(ground, { items: [] });
    const out = await drive(sim, dig(ctxOf(sim), { at: [{ x: 4, y: FLOOR, z: 0 }], plants: true, collect: false }));
    expect(out.ok).toBe(true);
    expect(out.goal).toBe('already');
  });
});

describe('isBreakablePlant', () => {
  const walk = { boundingBox: 'empty', hardness: 0, diggable: true };
  it('takes a plant and leaves air, water, lava, markers, undiggable and solid cells', () => {
    expect(isBreakablePlant({ ...walk, name: 'short_grass' })).toBe(true);
    for (const name of ['air', 'water', 'lava', 'light']) expect(isBreakablePlant({ ...walk, name })).toBe(false);
    expect(isBreakablePlant({ ...walk, name: 'bubble_column', diggable: false })).toBe(false);
    expect(isBreakablePlant({ ...walk, name: 'portal', hardness: -1 })).toBe(false);
    expect(isBreakablePlant({ ...walk, name: 'snow', boundingBox: 'block' })).toBe(false);
  });
});

describe('a dig of a crop that is not grown says what it did', () => {
  const crop = (name: string, age: number) => ({ name, getProperties: () => ({ age }) });
  const bot = { registry: { blocksByName: { wheat: { states: [{ name: 'age', num_values: 8 }] }, beetroots: { states: [{ name: 'age', num_values: 4 }] } } } };
  it('a young wheat: the stage, that only a seed came, and the ways on (not refused: the words come after)', () => {
    const words = unripeCrop(bot, crop('wheat', 2));
    expect(words).toContain('育ち 2/7');
    expect(words).toContain('種 1 個');
    expect(words).toContain('骨粉を use');
  });
  it('a grown wheat, a beetroot at its last stage and a block with no stage say nothing', () => {
    expect(unripeCrop(bot, crop('wheat', 7))).toBe('');
    expect(unripeCrop(bot, crop('beetroots', 3))).toBe('');
    expect(unripeCrop(bot, { name: 'stone', getProperties: () => ({}) })).toBe('');
    expect(unripeCrop(bot, crop('carrots', 1))).toBe('');
  });
});
