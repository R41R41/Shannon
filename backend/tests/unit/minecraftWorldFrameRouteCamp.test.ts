import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { campSitesLines, captureWorldObservation, routeBackLine } from '../../src/services/minebot/cognition/worldFrame.js';
import { campSite } from '../../src/services/minebot/utils/huntCamp.js';
import { ground, SPAWNER } from './fixtures/blazeSpawnerRoom.js';

// 1113 N1 (world.routeBack) and N2 (world.campSites): the shapes the head reads, and when they are not said.
const stopsBody = (dimension: string, stops: Array<{ x: number; y: number; z: number; dug: number }>, patch: Record<string, unknown> = {}): any => ({
  entity: { position: new Vec3(10.5, 64, -3.2) }, health: 20, food: 20, game: { dimension }, registry: { biomes: {} },
  blockAt: () => ({ name: 'air', boundingBox: 'empty' }), placeMemory: { routeStops: () => stops }, ...patch });

describe('world.routeBack (N1)', () => {
  const stops = [{ x: 10, y: 64, z: 5, dug: 0 }, { x: 40, y: 70, z: 5, dug: 0 }, { x: 80, y: 72, z: -20, dug: 0 }];
  const gated = [{ ...stops[0]!, note: 'ゲート' }, ...stops.slice(1)] as typeof stops;
  it('is one line from the gate on in the Nether, with the count and the digs on the way', () => {
    expect(routeBackLine(stopsBody('minecraft:the_nether', gated))).toBe('来た道（ゲートから）: (10,64,5)→(40,70,5)→(80,72,-20)（3 点・往きは掘 0）');
    expect(routeBackLine(stopsBody('minecraft:the_nether', [gated[0]!, { ...stops[1]!, dug: 6 }]))).toBe('来た道（ゲートから）: (10,64,5)→(40,70,5)（2 点・往きは掘 6）');
    expect(captureWorldObservation(stopsBody('minecraft:the_nether', gated)).routeBack).toBe('来た道（ゲートから）: (10,64,5)→(40,70,5)→(80,72,-20)（3 点・往きは掘 0）');
  });
  it('in the Nether without the gate note (a body that began there) it is no gate: 来た道 alone (1115b c1 read the first stop as a portal)', () => {
    expect(routeBackLine(stopsBody('minecraft:the_nether', stops))).toBe('来た道: (10,64,5)→(40,70,5)→(80,72,-20)（3 点・往きは掘 0）');
    expect(captureWorldObservation(stopsBody('minecraft:the_nether', stops.slice(0, 1))).routeBack).toBe('来た道: (10,64,5)（1 点・往きは掘 0）');
    expect(routeBackLine(stopsBody('minecraft:the_nether', [{ ...stops[0]!, note: 'リスポーン' } as any, ...stops.slice(1)]))).toMatch(/^来た道（リスポーンから）: /u);
  });
  it('outside the Nether it is said from three stops; with none (or two there) it is absent', () => {
    expect(routeBackLine(stopsBody('minecraft:overworld', stops))).toContain('（3 点・往きは掘 0）');
    expect(routeBackLine(stopsBody('minecraft:overworld', stops.slice(0, 2)))).toBeUndefined();
    expect(routeBackLine(stopsBody('minecraft:the_nether', []))).toBeUndefined();
    expect(captureWorldObservation(stopsBody('minecraft:overworld', stops.slice(0, 2)))).not.toHaveProperty('routeBack');
    expect(routeBackLine({ game: { dimension: 'minecraft:the_nether' } })).toBeUndefined();
  });
  it('says the gate only for a first stop that is one (the overworld before any gate, or a respawn, is not)', () => {
    expect(routeBackLine(stopsBody('minecraft:overworld', stops))).toMatch(/^来た道: /u);
    expect(routeBackLine(stopsBody('minecraft:overworld', [{ ...stops[0]!, note: 'ゲート' } as any, ...stops.slice(1)]))).toMatch(/^来た道（ゲートから）: /u);
    expect(routeBackLine(stopsBody('minecraft:overworld', [{ ...stops[0]!, note: 'リスポーン' } as any, ...stops.slice(1)]))).toMatch(/^来た道（リスポーンから）: /u);
  });
  it('twelve far stops fit the 200 characters the head keeps: the gate, …, and the newest stops with the counts', () => {
    const far = Array.from({ length: 12 }, (_, i) => ({ x: -1000 - i * 37, y: 64 + i, z: -2000 - i * 41, dug: 1, ...(i ? {} : { note: 'ゲート' }) }));
    const line = routeBackLine(stopsBody('minecraft:the_nether', far))!;
    expect(line.length).toBeLessThanOrEqual(200);
    expect(line.startsWith('来た道（ゲートから）: (-1000,64,-2000)→…→')).toBe(true);
    expect(line).toContain('(-1407,75,-2451)（12 点・往きは掘 12）');
  });
});

describe('world.campSites (N2)', () => {
  /** A body in the lab fortress's spawner room, the ground read through blockAt. */
  const inFortress = (at: Vec3, dimension = 'minecraft:the_nether'): any => {
    const read = ground();
    return {
      entity: { position: at }, health: 20, food: 20, game: { dimension }, registry: { biomes: {} },
      blockAt: (position: Vec3) => { const block = read(position.x, position.y, position.z); return block ? { name: block.name, boundingBox: block.solid ? 'block' : 'empty', position } : null; },
      placeMemory: { recall: (kind?: string) => (kind === 'spawner' ? [{ kind: 'blaze_spawner', position: { ...SPAWNER } }] : []), routeStops: () => [] },
    };
  };
  it('says the top two camp cells in the order of probe kind=camp (a roof first), one line each', () => {
    const bot = inFortress(new Vec3(-99.5, 56, -113.5));
    const lines = campSitesLines(bot);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/^野営 \(-?\d+,\d+,-?\d+\) (屋根あり|屋根なし) 壁 \d 床 y=55 湧き場まで [\d.]+m$/u);
    const expected = campSite(ground(), SPAWNER, 4).cells.slice(0, 2);
    expect(lines[0]).toContain(`(${expected[0]!.x},${expected[0]!.y},${expected[0]!.z})`);
    expect(lines[1]).toContain(`(${expected[1]!.x},${expected[1]!.y},${expected[1]!.z})`);
    expect(captureWorldObservation(bot).campSites).toEqual(lines);
  });
  it('is not said outside the Nether, beyond 24 m of the spawner, or when the spawner is not in what is loaded', () => {
    expect(campSitesLines(inFortress(new Vec3(-99.5, 56, -113.5), 'minecraft:overworld'))).toEqual([]);
    expect(campSitesLines(inFortress(new Vec3(-99.5 + 30, 56, -113.5)))).toEqual([]);
    const gone = inFortress(new Vec3(-99.5, 56, -113.5));
    const blockAt = gone.blockAt;
    gone.blockAt = (position: Vec3) => (position.x === SPAWNER.x && position.y === SPAWNER.y && position.z === SPAWNER.z ? { name: 'air', boundingBox: 'empty', position } : blockAt(position));
    expect(campSitesLines(gone)).toEqual([]);
    expect(captureWorldObservation(gone)).not.toHaveProperty('campSites');
  });
  it('reads again only after 2 s (or when the body or spawner moved)', () => {
    const bot = inFortress(new Vec3(-99.5, 56, -113.5));
    let reads = 0;
    const blockAt = bot.blockAt;
    bot.blockAt = (position: Vec3) => { reads++; return blockAt(position); };
    campSitesLines(bot, 1000);
    const first = reads;
    campSitesLines(bot, 1500);
    expect(reads - first).toBeLessThan(first / 4);
    campSitesLines(bot, 3500);
    expect(reads - first).toBeGreaterThan(first / 2);
  });
});
