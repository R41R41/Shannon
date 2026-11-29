import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim } from '../helpers/physicsBody.js';
import { go, type GoArgs } from '../../src/services/minebot/utils/primitives/go.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// try1124b (the owner's test of 11/24, a cake request): 7 of the 14 go refusals (no_floor, dead_end) named a cell one stands in 1 to 2 m from the place, and each cost the head a full decision.
// A place that is not stood in, with no blocks to lay, is walked to the nearest cell one stands in within 2 m (the line says so); a place with nothing near stops at once, as before.
const FLOOR = 64;
const R = 24;
// Flat stone up to y=63 (feet at y=64); a pool of water at x 5..8, z -2..2 with its surface at y=63 (the water cells y=62..63, the floor under them at y=61).
const flat: Ground = (x, y, z) => {
  if (Math.abs(x) > R || Math.abs(z) > R) return null;
  if (x >= 5 && x <= 8 && Math.abs(z) <= 2 && y >= 62 && y <= 63) return 'water';
  if (x >= 5 && x <= 8 && Math.abs(z) <= 2 && y < 62) return 'stone';
  return y < FLOOR ? 'stone' : 'air';
};
const ctxOf = (sim: Sim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'north', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 60_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

describe('try1124b: a go to a place that is not stood in goes to the nearest cell one stands in (within 2 m)', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('walks to the cell 2 m under a place in the air and says where it put the place', async () => {
    const sim = makeSim(flat, { start: [0.5, FLOOR, 0.5], items: [] });
    const args: GoArgs = { goals: [{ x: 4, y: FLOOR + 2, z: 0 }], seconds: 30 };
    const outcome = await drive(sim, go(ctxOf(sim), args));
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toMatch(/^go 着いた/u);
    expect(outcome.text).toContain('立てない行き先を最寄りの立てる所へ寄せた: (4,66,0)→(4,64,0)');
  });

  it('walks to the shore for a place on the face of a pool when waterOk is not given', async () => {
    const sim = makeSim(flat, { start: [0.5, FLOOR, 0.5], items: [] });
    const outcome = await drive(sim, go(ctxOf(sim), { goals: [{ x: 5, y: FLOOR, z: 0 }], seconds: 30 }));
    expect(outcome.text).toContain('立てない行き先を最寄りの立てる所へ寄せた: (5,64,0)→(4,64,0)');
    expect(outcome.ok).toBe(true);
  });

  // 11/30 (B4): a place in the air 4 or more cells over the ground (8 when blocks are held to lay for it) is moved to the nearest cell one stands in within 12 m before the search, and the line says so.
  it('moves a place 6 up in the air to the ground under it and says so (11/30)', async () => {
    const sim = makeSim(flat, { start: [0.5, FLOOR, 0.5], items: [] });
    const outcome = await drive(sim, go(ctxOf(sim), { goals: [{ x: 4, y: FLOOR + 6, z: 0 }], seconds: 30 }));
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toContain('立てない行き先を最寄りの立てる所へ寄せた: (4,70,0)→(4,64,0)（宙）');
  });

  it('still stops at once as no_floor when no cell one stands in is within 12 m (a place 30 up in the air)', async () => {
    const sim = makeSim(flat, { start: [0.5, FLOOR, 0.5], items: [] });
    const outcome = await drive(sim, go(ctxOf(sim), { goals: [{ x: 4, y: FLOOR + 30, z: 0 }], seconds: 30 }));
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toMatch(/^go 止まった no_floor: 行き先 \(4,94,0\) は宙/u);
  });
});
