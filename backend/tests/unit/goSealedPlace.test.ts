import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim } from '../helpers/physicsBody.js';
import { digRuleOf, go, goMovements, sealedAtWords, sealedGoalWords, type GoState } from '../../src/services/minebot/utils/primitives/go.js';
import { LINE_MAX } from '../../src/services/minebot/utils/actReport.js';

// Run 47 (hold 6): a go to (190,-13,180), where the place and the cell over it were clay and the go could dig stone and deepslate only. No search can end in a block that is not dug: each ran
// its 5 s out, six times, 50 s in all. A place that is a block not on the list is said before any search, with the way out: dig it (canDig) or go to a cell beside it.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const ground: Ground = (x, y, z) => {
  if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
  if (y < FLOOR) return 'stone';
  if (x === 5 && z === 0 && (y === FLOOR || y === FLOOR + 1)) return 'clay';
  return 'air';
};
const ctxOf = (sim: Sim) => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'east' as const, base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 60_000): Promise<{ value: T; elapsed: number }> {
  let settled = false, elapsed = 0;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return { value: await promise, elapsed };
}

describe('a place that is a block the go may not dig', () => {
  it('is said at once, with the block, the list and a cell beside it', async () => {
    const sim = makeSim(ground, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    const { value, elapsed } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], canDig: ['stone', 'deepslate'], seconds: 60 } as never));
    expect(value.ok).toBe(false);
    expect(value.text).toMatch(/^go 止まった dead_end: 行き先 \(5,64,0\) は clay で canDig に無い。隣の立てる所 \(\d+,64,-?\d+\)/u);
    expect(value.text).toContain('掘り進むなら canDig に clay（遅い）');
    expect(value.text.length).toBeLessThanOrEqual(LINE_MAX);
    expect(value.text).not.toMatch(/…$/u);
    expect(elapsed).toBeLessThan(1_000);
  });
  it('is gone to when the block may be dug, and when a cell beside it is the place', async () => {
    const dug = makeSim(ground, { start: [0.5, FLOOR, 0.5], digMs: 100 });
    const first = await drive(dug, go(ctxOf(dug) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], canDig: ['clay'], seconds: 60 } as never));
    expect(first.value.ok).toBe(true);
    const beside = makeSim(ground, { start: [0.5, FLOOR, 0.5] });
    const second = await drive(beside, go(ctxOf(beside) as never, { goals: [{ x: 4, y: FLOOR, z: 0 }], canDig: ['stone'], seconds: 60 } as never));
    expect(second.value.ok).toBe(true);
  });
  it('is not a block when it is stood on (a slab) or has room over it', async () => {
    const slab: Ground = (x, y, z) => (x === 5 && z === 0 && y === FLOOR ? 'stone_slab[type=bottom]' : ground(x, y, z) === 'clay' ? 'air' : ground(x, y, z));
    const sim = makeSim(slab, { start: [0.5, FLOOR, 0.5] });
    const { value } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], canDig: ['stone'], seconds: 60 } as never));
    expect(value.text).not.toMatch(/canDig に無い/u);
  });
});

describe('run 7: a place in a village house wall (run 6: a go to a cobblestone cell of a house)', () => {
  // A wall of cobblestone five high at (5,*,0); the roof is open air over it.
  const wall: Ground = (x, y, z) => {
    if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
    if (y < FLOOR) return 'stone';
    if (x === 5 && z === 0 && y >= FLOOR && y <= FLOOR + 4) return 'cobblestone';
    return 'air';
  };
  it('in a village: not raised to the roof; says the cell is a house wall and the way in from outside (range=3, dig takeOk)', async () => {
    const sim = makeSim(wall, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    (sim.bot as any).landmarks = [{ kind: 'village', distance: 5, direction: '東', position: { x: 8, y: FLOOR, z: 0 }, evidence: 'ベッド3台' }];
    const { value } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR + 1, z: 0 }], canDig: ['dirt'], seconds: 30 } as never));
    expect(value.ok).toBe(false);
    expect(value.reason).toBe('dead_end');
    expect(value.text).toContain('村の家のマス');
    expect(value.text).toContain('range=3');
    expect(value.text).toContain('takeOk');
    expect(value.text).not.toContain('→y=');
  });
  it('outside a village the same cell is said as before (canDig), and the raise to the ground over it is kept', async () => {
    const sim = makeSim(wall, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    const { value } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR + 1, z: 0 }], canDig: ['dirt'], seconds: 30 } as never));
    expect(value.text).not.toContain('村の家のマス');
  });
});

describe('run52: the whole arrival radius is buried, not just the named cell', () => {
  const hill: Ground = (x, y, z) => {
    if (Math.abs(x) > 12 || Math.abs(z) > 12) return null;
    // The named place is one level inside a hill; every radius-1 arrival cell is dirt or has dirt at head height.
    return y < FLOOR || (x >= 4 && x <= 6 && Math.abs(z) <= 1 && y <= FLOOR + 1) ? 'dirt' : 'air';
  };
  it('reports the closed arrival space before spending its search timeout, without moving or digging', async () => {
    const sim = makeSim(hill, { start: [0.5, FLOOR, 0.5] });
    const search = vi.spyOn(sim.bot.pathfinder, 'getPathFromTo');
    const { value, elapsed } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], range: 1, seconds: 30, searchMs: 300 }));
    expect(value.reason).toBe('dead_end');
    expect(value.text).toContain('1m以内の到着候補7マス');
    expect(value.text).toContain('dirt');
    expect(value.text).toContain('canDig');
    expect(value.text.length).toBeLessThanOrEqual(LINE_MAX);
    expect(value.text).not.toMatch(/…$/u);
    expect(search).not.toHaveBeenCalled();
    expect(sim.bot.dugBlocks).toEqual([]);
    expect(Math.floor(sim.bot.entity.position.x)).toBe(0);
    expect(elapsed).toBeLessThan(500);
  });
  it('keeps a reachable cell on the exact radius boundary, even when the named place is blocked', async () => {
    const edge: Ground = (x, y, z) => x === 4 && z === 0 && y >= FLOOR ? 'air' : hill(x, y, z);
    const sim = makeSim(edge, { start: [0.5, FLOOR, 0.5] });
    const { value } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], range: 1, seconds: 30 }));
    expect(value.ok).toBe(true);
    expect(Math.floor(sim.bot.entity.position.x)).toBe(4);
  });
  it('does not silently enlarge the radius to a diagonal cell', async () => {
    const diagonal: Ground = (x, y, z) => x === 4 && z === -1 && y >= FLOOR ? 'air' : hill(x, y, z);
    const sim = makeSim(diagonal, { start: [0.5, FLOOR, 0.5] });
    const { value } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], range: 1, seconds: 30, searchMs: 300 }));
    expect(value.reason).toBe('dead_end');
    expect(sealedGoalWords(sim.bot, { x: 5, y: FLOOR, z: 0 }, 1.5, { names: new Set() })).toBeNull();
  });
  it('leaves an unreadable arrival cell unknown rather than proving that all are blocked', () => {
    const unread = makeSim((x, y, z) => x === 4 && y >= FLOOR && z === 0 ? null : hill(x, y, z));
    expect(sealedGoalWords(unread.bot, { x: 5, y: FLOOR, z: 0 }, 1, { names: new Set() })).toBeNull();
  });
  it('keeps a different open goal and does not reject a block the go may dig', async () => {
    const open = makeSim(hill, { start: [0.5, FLOOR, 0.5] });
    const first = await drive(open, go(ctxOf(open) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }, { x: 0, y: FLOOR, z: 4 }], range: 1, seconds: 30 }));
    expect(first.value.ok).toBe(true);
    const dig = makeSim(hill, { start: [0.5, FLOOR, 0.5], digMs: 80 });
    const second = await drive(dig, go(ctxOf(dig) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], range: 1, canDig: ['dirt'], seconds: 30 }));
    expect(second.value.ok).toBe(true);
  });
});

describe('a place beside water or under gravel that the search does not break (run 47, holds 10 and 11)', () => {
  // Deepslate ground; the place (5,64,0) is stone with stone over it; water stands beside the cell over it (6,65,0): breaking that cell would let the flow in, and the search never breaks it.
  const wet: Ground = (x, y, z) => {
    if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
    if (y < FLOOR) return 'stone';
    if (x === 5 && z === 0 && (y === FLOOR || y === FLOOR + 1)) return 'stone';
    if (x === 6 && z === 0 && y === FLOOR + 1) return 'water';
    return 'air';
  };
  const lavaBeside: Ground = (x, y, z) => (wet(x, y, z) === 'water' ? 'lava' : wet(x, y, z));
  it('is said at once: the block, the lava beside it, the way out (the cell name check; the route itself refuses a place next to lava before that)', () => {
    const sim = makeSim(lavaBeside, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    const words = sealedAtWords(sim.bot as never, { x: 5, y: FLOOR, z: 0 }, { names: new Set(['stone']) }) ?? '';
    expect(words).toContain("行き先 (5,64,0)の頭 (5,65,0) の stone は隣の (6,65,0) が lava で掘ると流れ込む");
    expect(words).toContain('溶岩を塞ぐか');
  });
  it('is not sealed by water beside it: the cell may be dug (the body holds the water with its footing and a dam)', () => {
    const sim = makeSim(wet, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    expect(sealedAtWords(sim.bot as never, { x: 5, y: FLOOR, z: 0 }, { names: new Set(['stone']) })).toBeNull();
  });
  it('is under gravel that may not be dug: said; and with gravel in canDig the cell under it is dug', async () => {
    const gravel: Ground = (x, y, z) => (x === 5 && z === 0 && y === FLOOR + 2 ? 'gravel' : wet(x, y, z) === 'water' ? 'air' : wet(x, y, z));
    const refused = makeSim(gravel, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    const first = await drive(refused, go(ctxOf(refused) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], canDig: ['stone'], seconds: 60 } as never));
    expect(first.value.ok).toBe(false);
    expect(first.value.text).toMatch(/の stone は上の \(5,66,0\) が gravel で掘ると落ちてくる/u);
    expect(first.value.text).toContain('canDig に gravel を足す');
    const allowed = makeSim(gravel, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }], digMs: 80 });
    const second = await drive(allowed, go(ctxOf(allowed) as never, { goals: [{ x: 5, y: FLOOR, z: 0 }], canDig: ['stone', 'gravel'], maxDig: 30, seconds: 60 } as never));
    expect(second.value.text).not.toMatch(/落ちてくる|流れ込む/u);
  });
});

// end1108h32 S9 (11/9): two gos to a place 199 m off inside the rock (stone not in canDig, as the S9 knowledge asks) came back dead_end at once:
// the sealed check ran before the walk's raise to the ground over it (buriedSurface). A far place inside the rock is raised first, then walked to.
describe('a far place inside the rock the go may not dig', () => {
  // Open ground to x=80; a hill rises a block a step from x=51 (top y=64) to x=62 (top y=75) and stays at 75 to x=70.
  const hill: Ground = (x, y, z) => {
    if (Math.abs(x) > 80 || Math.abs(z) > 20) return null;
    const top = x >= 51 && x <= 70 && Math.abs(z) <= 10 ? Math.min(75, 63 + (x - 50)) : FLOOR - 1;
    return y <= top ? 'stone' : 'air';
  };
  it('more than 48 m off: raised to the ground over it and walked to, not refused as sealed', async () => {
    const sim = makeSim(hill, { start: [0.5, FLOOR, 0.5] });
    const { value } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 60, y: 62, z: 0 }], canDig: ['dirt'], seconds: 120 } as never), 150_000);
    expect(value.reason).not.toBe('dead_end');
    expect(value.text).toContain('(60,62,0)→y=74');
    expect(value.ok).toBe(true);
    expect(Math.floor(sim.bot.entity.position.y)).toBe(74);
    expect(Math.abs(sim.bot.entity.position.x - 60.5)).toBeLessThan(2);
  });
  // end1109s01b S9: near legs at the height of the feet under a rising hill were refused, and the hint sent stone into canDig (a tunnel).
  it('within 48 m with the ground at most 12 over it: raised too', async () => {
    const sim = makeSim(hill, { start: [30.5, FLOOR, 0.5] });
    const { value } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 60, y: 62, z: 0 }], canDig: ['dirt'], seconds: 90 } as never), 120_000);
    expect(value.reason).not.toBe('dead_end');
    expect(value.text).toContain('(60,62,0)→y=74');
    expect(Math.floor(sim.bot.entity.position.y)).toBe(74);
  });
  it('within 48 m and deeper than 12: still said at once as sealed, the hint naming a place to stand first', async () => {
    const sim = makeSim(hill, { start: [30.5, FLOOR, 0.5] });
    const { value, elapsed } = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 60, y: 55, z: 0 }], canDig: ['dirt'], seconds: 60 } as never));
    expect(value.reason).toBe('dead_end');
    expect(value.text).not.toContain('→y=');
    expect(value.text).toContain('掘り進むなら canDig に stone（遅い）');
    expect(elapsed).toBeLessThan(1_000);
  });
});

// end1108h32 S9: with waterOk a laid step (1 + 2) was cheaper than a swum one (1 + 4), and the search bridged 39 blocks 13 m over a lake.
describe('leave to swim makes a laid step dearer than a swum one', () => {
  it('waterOk: placeCost over liquidCost; without it, laying stays the cheap way over water', () => {
    const sim = makeSim(ground, { start: [0.5, FLOOR, 0.5] });
    const state: GoState = { steps: 0, dug: 0, placed: 0, redraws: 0, veto: null, refused: 0, exposed: new Map(), avoid: new Set(), dugCells: new Set(), laidCells: new Set() };
    const wet = goMovements(sim.bot, { maxDrop: 3, waterOk: true, maxDig: 0, maxPlace: 8, sprint: false }, digRuleOf(sim.bot.registry, []), ['cobblestone'], state);
    expect(wet.placeCost).toBeGreaterThan(wet.liquidCost);
    const dry = goMovements(sim.bot, { maxDrop: 3, waterOk: false, maxDig: 0, maxPlace: 8, sprint: false }, digRuleOf(sim.bot.registry, []), ['cobblestone'], state);
    expect(dry.placeCost).toBeLessThan(dry.liquidCost);
  });
});
