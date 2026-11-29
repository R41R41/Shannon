import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { makeSim, type Ground, type Sim } from '../helpers/physicsBody.js';
import { fitFrameLines, frameRoomLines, go } from '../../src/services/minebot/utils/primitives/go.js';
import { installPlaceMemory } from '../../src/services/minebot/utils/placeMemory.js';
import type { BlockReader, MapBlock } from '../../src/services/minebot/utils/localMap.js';

// 1113 (the route and the frame): a go that is done leaves stops of the way back; a no_floor says where to stand nearby; the portal room's edge and lava are said after the frames' line.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const ground: Ground = (x, y, z) => (Math.abs(x) > 30 || Math.abs(z) > 30 ? null : y < FLOOR ? 'stone' : 'air');
const ctxOf = (sim: Sim) => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'east' as const, base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 60_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}

describe('N1: a go that is done leaves its landing as a stop of the way back', () => {
  it('records the start (no stop near) and the landing, with the cells dug and laid; a go that fails records nothing', async () => {
    const sim = makeSim(ground, { start: [0.5, FLOOR, 0.5] });
    const stops: Array<[{ x: number; y: number; z: number }, number]> = [];
    (sim.bot as any).placeMemory = { routeStop: (at: any, dug: number) => { stops.push([at, dug]); }, routeStops: () => stops.map(([at]) => at) };
    const out = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 6, y: FLOOR, z: 0 }], seconds: 60 } as never));
    expect(out.ok).toBe(true);
    expect(stops.map(([at, dug]) => [at.x, at.y, at.z, dug])).toEqual([[0, FLOOR, 0, 0], [6, FLOOR, 0, 0]]);
    const before = stops.length;
    const bad = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 6, y: FLOOR + 30, z: 0 }], seconds: 60 } as never));
    expect(bad.ok).toBe(false);
    expect(stops.length).toBe(before);
  });
});

describe('N1: placeMemory keeps the stops per dimension, the latest 12, and begins again in a new dimension', () => {
  function body() {
    const bot: any = Object.assign(new EventEmitter(), { username: 'Shannon', health: 20, game: { dimension: 'minecraft:overworld' }, entity: { position: new Vec3(10.5, 64, 10.5) },
      registry: { blocksByName: {} }, inventory: { slots: [] }, entities: {}, blockAt: (p: Vec3) => ({ name: 'air', position: p }) });
    installPlaceMemory(bot);
    return bot;
  }
  it('orders them from the gate on, drops the oldest beyond 12, and leaves them out of the digest, the map and an unspecific recall', () => {
    const bot = body();
    for (let n = 0; n < 15; n++) { vi.setSystemTime(1_000_000 + n * 1000); bot.placeMemory.routeStop({ x: n * 10, y: 64, z: 0 }, n); }
    const stops = bot.placeMemory.routeStops();
    expect(stops).toHaveLength(12);
    expect(stops[0]).toMatchObject({ x: 30, dug: 3 });
    expect(stops[11]).toMatchObject({ x: 140, dug: 14 });
    expect(Object.keys(bot.placeMemory.digest(10))).not.toContain('route_stop');
    expect(bot.placeMemory.map()).not.toContain('route_stop');
    expect(bot.placeMemory.recall().some((place: any) => place.kind === 'route_stop')).toBe(false);
    expect(bot.placeMemory.recall('route_stop', 20)).toHaveLength(12);
  });
  it('keeps the gate when the stops pass 12 (the oldest after it give way), and a respawn after a death is not noted as a gate', () => {
    vi.setSystemTime(1_000_000);
    const bot = body();
    bot.emit('spawn');
    bot.game.dimension = 'minecraft:the_nether'; bot.entity.position = new Vec3(100.5, 70, 100.5);
    bot.emit('spawn');
    for (let i = 0; i < 12; i++) bot.emit('physicsTick');
    for (let n = 1; n <= 15; n++) { vi.setSystemTime(2_000_000 + n * 1000); bot.placeMemory.routeStop({ x: 100 + n * 10, y: 70, z: 100 }, 0); }
    const stops = bot.placeMemory.routeStops();
    expect(stops).toHaveLength(12);
    expect(stops[0]).toMatchObject({ x: 100, note: 'ゲート' });
    expect(stops[1]).toMatchObject({ x: 150 });
    expect(stops[11]).toMatchObject({ x: 250 });
    bot.emit('death');
    bot.game.dimension = 'minecraft:overworld'; bot.entity.position = new Vec3(12.5, 64, 12.5);
    bot.emit('spawn');
    for (let i = 0; i < 12; i++) bot.emit('physicsTick');
    expect(bot.placeMemory.routeStops().map((s: any) => s.note)).toEqual(['リスポーン']);
  });
  it('a dimension change clears the stops of the dimension it arrives in; the gate it came by is the first stop', () => {
    const bot = body();
    bot.emit('spawn');
    bot.placeMemory.routeStop({ x: 1, y: 64, z: 1 }, 0);
    bot.placeMemory.routeStop({ x: 20, y: 64, z: 1 }, 2);
    expect(bot.placeMemory.routeStops()).toHaveLength(2);
    bot.game.dimension = 'minecraft:the_nether'; bot.entity.position = new Vec3(100.5, 70, 100.5);
    bot.emit('spawn');
    for (let i = 0; i < 12; i++) bot.emit('physicsTick');
    expect(bot.placeMemory.routeStops().map((s: any) => [s.x, s.y, s.z, s.note])).toEqual([[100, 70, 100, 'ゲート']]);
    bot.placeMemory.routeStop({ x: 110, y: 70, z: 100 }, 0);
    // Back in the overworld: the overworld's own stops (cleared on arrival) begin from the gate there.
    bot.game.dimension = 'minecraft:overworld'; bot.entity.position = new Vec3(12.5, 64, 12.5);
    bot.emit('spawn');
    for (let i = 0; i < 12; i++) bot.emit('physicsTick');
    expect(bot.placeMemory.routeStops().map((s: any) => [s.x, s.y, s.z])).toEqual([[12, 64, 12]]);
    // The Nether's are still there until it is entered again.
    bot.game.dimension = 'minecraft:the_nether';
    expect(bot.placeMemory.routeStops()).toHaveLength(2);
  });
});

describe('stops that pile up within 8 m are one stop (1126 run 7)', () => {
  const body = () => {
    const bot: any = Object.assign(new EventEmitter(), { username: 'Shannon', health: 20, game: { dimension: 'minecraft:overworld' }, entity: { position: new Vec3(0.5, 64, 0.5) },
      registry: { blocksByName: {} }, inventory: { slots: [] }, entities: {}, blockAt: (p: Vec3) => ({ name: 'air', position: p }) });
    installPlaceMemory(bot);
    bot.emit('spawn');
    bot.game.dimension = 'minecraft:the_nether';
    bot.emit('spawn');
    return bot;
  };
  it('folds the landings around one spot into the newest, adds their dug cells, and keeps the far points of the way and the first stop', () => {
    vi.setSystemTime(3_000_000);
    const bot = body();
    for (let i = 0; i < 12; i++) bot.emit('physicsTick');
    const at = (n: number, x: number, z: number, dug = 0) => { vi.setSystemTime(3_000_000 + n * 1000); bot.placeMemory.routeStop({ x, y: 64, z }, dug); };
    at(1, 30, 0, 1); at(2, 60, 0, 2);
    // ten landings around the camp, 90 m out, none farther than 8 m from the one before
    for (let k = 0; k < 10; k++) at(3 + k, 90 + (k % 3) * 3, 2 * (k % 4), 1);
    const stops = bot.placeMemory.routeStops();
    expect(stops.map((s: any) => s.x)).toEqual([0, 30, 60, 90]);
    expect(stops[3]).toMatchObject({ dug: 10 });
  });
  it('keeps points 8 m or more apart, and 3D distance counts (a shaft is not folded)', () => {
    vi.setSystemTime(4_000_000);
    const bot = body();
    for (let i = 0; i < 12; i++) bot.emit('physicsTick');
    bot.placeMemory.routeStop({ x: 20, y: 64, z: 0 }, 0);
    bot.placeMemory.routeStop({ x: 20, y: 50, z: 0 }, 0);
    bot.placeMemory.routeStop({ x: 28, y: 50, z: 0 }, 0);
    expect(bot.placeMemory.routeStops().map((s: any) => [s.x, s.y])).toEqual([[0, 64], [20, 64], [20, 50], [28, 50]]);
  });
});

describe('N6: no_floor says where to stand nearby', () => {
  // 11/30: a place in the air 4 m or more over the ground (with nothing to lay) is moved to the nearest stand before the search (goHeights words say so), so it is reached; no_floor stays for a place no stand is near.
  it('moves a place 4 m up in the air to the nearest stand and arrives', async () => {
    const sim = makeSim(ground, { start: [0.5, FLOOR, 0.5] });
    const out = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR + 4, z: 0 }], seconds: 60 } as never));
    expect(out.ok).toBe(true);
  });
  it('says nothing when no cell within 6 m can be stood on (the place high over the ground)', async () => {
    const sim = makeSim(ground, { start: [0.5, FLOOR, 0.5] });
    const out = await drive(sim, go(ctxOf(sim) as never, { goals: [{ x: 5, y: FLOOR + 30, z: 0 }], seconds: 60 } as never));
    expect(out.reason).toBe('no_floor');
    expect(out.text).not.toContain('立てる最寄り');
  });
});

describe('G1: the portal room\'s edge to stand on, and its lava', () => {
  const frame = { x: 0, y: 30, z: 0 };
  const AIR: MapBlock = { name: 'air', solid: false };
  const block = (name: string): MapBlock => ({ name, solid: name !== 'lava' && name !== 'air' });
  const outside = (x: number, y: number, z: number) => Math.abs(x) > 12 || Math.abs(z) > 12 || y < 20 || y > 40;
  const cellsOf = (line: string) => [...line.matchAll(/\((-?\d+),30,(-?\d+)\)/gu)].map(m => [Number(m[1]), Number(m[2])] as const);
  it('names up to three edge cells at least two apart on a dry platform, and says no lava line when there is none', () => {
    const dry: BlockReader = (x, y, z) => (outside(x, y, z) ? null : y === 29 && Math.abs(x) <= 4 && Math.abs(z) <= 4 ? block('stone_bricks') : AIR);
    const lines = frameRoomLines(dry, frame);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('枠の台の縁（立てる）');
    const cells = cellsOf(lines[0]!);
    expect(cells).toHaveLength(3);
    for (const [a, b] of cells) for (const [c, d] of cells) if (a !== c || b !== d) expect(Math.hypot(a - c, b - d)).toBeGreaterThanOrEqual(2);
  });
  it('a stone-brick cell beside lava (the pit in the middle) is not an edge to stand on, and the pit is the lava line', () => {
    const pit: BlockReader = (x, y, z) => (outside(x, y, z) ? null : y === 29 && Math.abs(x) <= 1 && Math.abs(z) <= 1 ? block('lava') : y === 29 && Math.abs(x) <= 4 && Math.abs(z) <= 4 ? block('stone_bricks') : AIR);
    const lines = frameRoomLines(pit, frame);
    expect(lines).toHaveLength(2);
    for (const [x, z] of cellsOf(lines[0]!)) expect(Math.max(Math.abs(x), Math.abs(z))).toBeGreaterThanOrEqual(3);
    expect(lines[1]).toBe('溶岩: (0,29,0) 付近 9 マス');
  });
  it('a go arrival keeps the room lines whole within the act 160 (the frames line said short beside them)', () => {
    const base = 'go 着いた (-1234,30,5678) 道 85 歩・掘 12・置 0・引き直し 1 回・iron_pickaxe 残り 180';
    const long = 'エンドポータルの枠が見えている（12 個）: いちばん近い (-1240,28,5690) は 12m 北・高さ -2。要塞はここ';
    const short = 'エンドポータルの枠 12 個: 近い (-1240,28,5690) 12m 北・高さ -2';
    const room = ['枠の台の縁（立てる）: (-1238,28,5688)・(-1242,28,5688)・(-1240,28,5686)', '溶岩: (-1240,25,5690) 付近 30 マス / (-1236,25,5690) 付近 8 マス'];
    expect(fitFrameLines(base, long, short, [])).toBe(`${base}。${long}`);
    const text = fitFrameLines(base, long, short, room);
    expect(text.length).toBeLessThanOrEqual(150);
    expect(text).toContain(`。${short}。枠の台の縁（立てる）: (-1238,28,5688)`);
    // Every coordinate said is whole.
    for (const part of text.split('(').slice(1)) if (/^-?\d/u.test(part)) expect(part).toMatch(/^-?\d+,-?\d+,-?\d+\)/u);
  });
  it('lava under the floor is a lump of its own, said by its middle and size, while the floor above it is still an edge', () => {
    const wet: BlockReader = (x, y, z) => (outside(x, y, z) ? null : y === 29 && Math.abs(x) <= 4 && Math.abs(z) <= 4 ? block('stone_bricks') : y === 28 && Math.abs(x) <= 4 && Math.abs(z) <= 4 ? block('lava') : AIR);
    const lines = frameRoomLines(wet, frame);
    expect(lines[0]).toContain('枠の台の縁（立てる）');
    expect(lines[1]).toBe('溶岩: (0,28,0) 付近 81 マス');
  });
});
