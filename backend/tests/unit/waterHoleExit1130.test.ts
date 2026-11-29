import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeHandsSim, type Ground, type HandsSim, type Stack } from '../helpers/handsSim.js';
import { exitCandidates, exitWaterHole, maybeExitWaterHole, WaterHoleWatch, waterTopOver, type HoleSample } from '../../src/services/minebot/utils/primitives/waterHoleExit.js';
import { feetCell } from '../../src/services/minebot/utils/localMap.js';

// The way out of a water hole (REPORT chapter 10, G): the 11/29 shoot's 16:24:38 to 16:27:30 (about 150 s with the head under water, the feet on the floor of a hole beside a cave of water)
// is replayed from the ticks (every 0.5 s, coordinates moved to small numbers: fixtures/continue/dig/waterHoleTicks1130.json); the dash across a lake at 18:55:40 to 54 (54 m in 13.5 s) is
// the case that must not start it. The way out itself is tried in a small copy of the hole (handsSim, real client physics).
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

type Rows = Array<[number, number, number, number, number, number, number]>;
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/continue/dig/waterHoleTicks1130.json', import.meta.url)), 'utf8')) as { hole: Rows; dash: Rows };
const sampleOf = (row: Rows[number], extra: Partial<HoleSample> = {}): HoleSample => ({ t: row[0], x: row[1], y: row[2], z: row[3], onGround: row[4] === 1, headWet: row[5] === 1, feetWet: row[6] === 1, digging: false, ...extra });
const firstStart = (rows: Rows, oxygen = 20, extra: Partial<HoleSample> = {}, held = false): number | null => {
  const watch = new WaterHoleWatch();
  for (const row of rows) if (watch.observe(sampleOf(row, extra), oxygen, held).start) return row[0];
  return null;
};

describe('when it starts (the 11/29 ticks)', () => {
  it('the 150 s in the hole at 16:24: it starts within 10 s of the first sample (the exit is then tried)', () => {
    const at = firstStart(fixture.hole);
    expect(at).not.toBeNull();
    expect(at!).toBeLessThanOrEqual(10_000);
    expect(at!).toBeGreaterThanOrEqual(7_000);
  });
  it('the air going (under 14 of 20): the window is 4 s, so it starts earlier', () => {
    const low = firstStart(fixture.hole, 10)!;
    expect(low).toBeLessThan(firstStart(fixture.hole)!);
    expect(low).toBeLessThanOrEqual(6_000);
  });
  it('the dash across a lake at 18:55 (54 m in 13.5 s, head under water part of the way) does not start it', () => {
    expect(firstStart(fixture.dash)).toBeNull();
    expect(Math.hypot(fixture.dash.at(-1)![1] - fixture.dash[0][1], fixture.dash.at(-1)![3] - fixture.dash[0][3])).toBeGreaterThan(20);
  });
  it('digging in the water (an ore beside a pond) and a hand put in the water on purpose do not start it', () => {
    expect(firstStart(fixture.hole, 20, { digging: true })).toBeNull();
    expect(firstStart(fixture.hole, 20, {}, true)).toBeNull();
  });
  it('a body that is dry or has not touched the floor with its head under water does not start it', () => {
    expect(firstStart(fixture.hole, 20, { headWet: false, feetWet: false })).toBeNull();
    expect(firstStart(fixture.hole, 20, { onGround: false })).toBeNull();
  });
  it('after an attempt the next one waits (6 s) and the samples start again', () => {
    const watch = new WaterHoleWatch();
    let first = -1;
    for (const row of fixture.hole) {
      const decision = watch.observe(sampleOf(row), 20, false);
      if (decision.start && first < 0) { first = row[0]; watch.attempted(row[0]); }
      else if (decision.start) expect(row[0] - first).toBeGreaterThanOrEqual(6_000);
    }
    expect(first).toBeGreaterThan(0);
  });
});

/** A hole one block wide in rock, two blocks of water over its floor, air over the water up to y=60 (the shape of 16:24: the floor, the water, the air). */
const holeGround = (extra: Array<(x: number, y: number, z: number) => string | undefined> = []): Ground => (x, y, z) => {
  for (const layer of extra) { const name = layer(x, y, z); if (name !== undefined) return name; }
  if (x === 0 && z === 0 && y >= 49 && y <= 60) return y <= 50 ? 'water' : 'air';
  if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
  return y < 70 ? 'stone' : 'air';
};
const PICK: Stack = { name: 'iron_pickaxe', count: 1 };
const sim0 = (items: Stack[], ground: Ground = holeGround()): HandsSim => makeHandsSim(ground, { start: [0.5, 49, 0.5], items });
async function drive<T>(sim: HandsSim, promise: Promise<T>, maxMs = 120_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

describe('the way out (a copy of the hole)', () => {
  it('the water\'s top over the body', () => {
    const sim = sim0([PICK]);
    expect(waterTopOver(sim.bot, feetCell(sim.bot)!)).toBe(50);
  });
  it('a block in the pack: one is laid in the column at the water\'s top while the body floats over it, and the body stands on it, dry', async () => {
    const sim = sim0([PICK, { name: 'cobblestone', count: 5 }]);
    const began = Date.now();
    const result = await drive(sim, exitWaterHole(sim.bot));
    expect(result.ok).toBe(true);
    expect(Date.now() - began).toBeLessThanOrEqual(20_000);
    expect(feetCell(sim.bot)!.y).toBeGreaterThanOrEqual(51);
    expect(sim.bot.placedBlocks.length + sim.bot.dugBlocks.length).toBeGreaterThan(0);
  });
  it('no block in the pack: the wall at the water\'s height is dug for a foothold (two cells) and the body steps onto it', async () => {
    const sim = sim0([PICK]);
    const began = Date.now();
    const result = await drive(sim, exitWaterHole(sim.bot));
    expect(result.ok).toBe(true);
    expect(result.digs).toBe(2);
    expect(Date.now() - began).toBeLessThanOrEqual(20_000);
    expect(feetCell(sim.bot)!.y).toBeGreaterThanOrEqual(51);
    expect(result.text).toContain('壁を 2 マス掘って足場にした');
  });
  it('the whole chain from the stuck body: the ticker starts it after the window and it is out within 20 s of the body getting stuck', async () => {
    const sim = sim0([PICK, { name: 'cobblestone', count: 5 }]);
    const began = Date.now();
    const promise = (async () => {
      for (;;) {
        const result = await maybeExitWaterHole(sim.bot, { now: Date.now() });
        if (result) return { result, at: Date.now() - began };
        await new Promise<void>(resolve => setTimeout(resolve, 50));
      }
    })();
    const out = await drive(sim, promise);
    expect(out.result.ok).toBe(true);
    expect(out.at).toBeGreaterThanOrEqual(7_000);
    expect(out.at).toBeLessThanOrEqual(20_000);
  });
  it('a body in the water on purpose (a fight) is left alone', async () => {
    const sim = sim0([PICK]);
    (sim.bot as { actHandNow?: string }).actHandNow = 'fight';
    let any = null;
    for (let t = 0; t < 15_000; t += 50) { any = any ?? await maybeExitWaterHole(sim.bot, { now: Date.now() }); sim.tick(); await vi.advanceTimersByTimeAsync(50); }
    expect(any).toBeNull();
  });
  it('a wall with lava beside it or water over it is not a foothold; a wall with no floor at the water\'s height needs a block', () => {
    const cells = new Map<string, string>();
    const set = (x: number, y: number, z: number, name: string) => cells.set(`${x},${y},${z}`, name);
    const bot = { blockAt: (p: { x: number; y: number; z: number }) => { const name = cells.get(`${p.x},${p.y},${p.z}`) ?? 'stone'; return { name, boundingBox: name === 'air' || name === 'water' || name === 'lava' ? 'empty' : 'block', diggable: true }; } };
    for (let y = 49; y <= 50; y++) set(0, y, 0, 'water');
    set(0, 51, 0, 'air');
    // north: lava beside the stand cell; east: no floor (air at the water's height); south and west: plain rock
    set(-1, 51, -1, 'lava');
    set(1, 50, 0, 'air');
    const withBlock = exitCandidates(bot, { x: 0, y: 49, z: 0 }, 50, true).map(candidate => candidate.toward.join(','));
    expect(withBlock).not.toContain('0,-1');
    expect(withBlock).toContain('1,0');
    expect(exitCandidates(bot, { x: 0, y: 49, z: 0 }, 50, false).map(candidate => candidate.toward.join(','))).not.toContain('1,0');
    const sorted = exitCandidates(bot, { x: 0, y: 49, z: 0 }, 50, true);
    expect(sorted.at(-1)!.lay).toBe(true);
  });
});
