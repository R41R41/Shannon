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
    expect(routeBackLine(stopsBody('minecraft:the_nether', gated))).toBe('来た道（ゲートから）: (10,64,5)→(40,70,5)[ゲートまで30m]→(80,72,-20)[ゲートまで74m]（3 点・往きは掘 0）');
    expect(routeBackLine(stopsBody('minecraft:the_nether', [gated[0]!, { ...stops[1]!, dug: 6 }]))).toBe('来た道（ゲートから）: (10,64,5)→(40,70,5)[ゲートまで30m]（2 点・往きは掘 6）');
    expect(captureWorldObservation(stopsBody('minecraft:the_nether', gated)).routeBack).toBe('来た道（ゲートから）: (10,64,5)→(40,70,5)[ゲートまで30m]→(80,72,-20)[ゲートまで74m]（3 点・往きは掘 0）');
  });
  it('in the Nether without the gate note (a body that began there) it is no gate: 来た道 alone (1115b c1 read the first stop as a portal)', () => {
    expect(routeBackLine(stopsBody('minecraft:the_nether', stops))).toBe('来た道: (10,64,5)→(40,70,5)[最初の点まで30m]→(80,72,-20)[最初の点まで74m]（3 点・往きは掘 0）');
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
  it('twelve far stops fit the 200 characters the head keeps: the gate, the stops nearest it, …, the newest stop and the counts', () => {
    const far = Array.from({ length: 12 }, (_, i) => ({ x: -1000 - i * 37, y: 64 + i, z: -2000 - i * 41, dug: 1, ...(i ? {} : { note: 'ゲート' }) }));
    const line = routeBackLine(stopsBody('minecraft:the_nether', far))!;
    expect(line.length).toBeLessThanOrEqual(200);
    expect(line.startsWith('来た道（ゲートから）: (-1000,64,-2000)→(-1037,65,-2041)[ゲートまで')).toBe(true);
    expect(line).toContain('→…→');
    expect(line).toContain('(-1407,75,-2451)[ゲートまで');
    expect(line).toContain('（12 点・往きは掘 12）');
  });
  it('keeps the gate and the stops nearer the gate than the body is now when twelve stops run past 200 characters (the far loop goes first)', () => {
    // A loop out to ~390 m and back: the body stands 370 m out, so the stops nearer the gate than that are the way back.
    const pts: Array<[number, number]> = [[0, 0], [60, 20], [120, 40], [180, 60], [240, 80], [300, 100], [360, 120], [420, 140], [380, 100], [340, 80], [300, 60], [350, 120]];
    const route = pts.map(([x, z], i) => ({ x, y: 60 + i, z, dug: 1, ...(i ? {} : { note: 'ゲート' }) }));
    const body = stopsBody('minecraft:the_nether', route, { entity: { position: new Vec3(350.5, 70, 120.5) } });
    const line = routeBackLine(body)!;
    expect(line.length).toBeLessThanOrEqual(200);
    expect(line.startsWith('来た道（ゲートから）: (0,60,0)→')).toBe(true);
    expect(line).toContain('（12 点・往きは掘 12）');
    // the newest stop stays; the farthest loop point (420,140) is gone; the stops near the gate are kept
    expect(line).toContain('(350,71,120)');
    expect(line).not.toContain('(420,67,140)');
    expect(line).toContain('(60,61,20)');
    expect(line).toContain('(120,62,40)');
    // without a position the newest stop stands for the body
    expect(routeBackLine({ ...body, entity: undefined })!.length).toBeLessThanOrEqual(200);
  });
  it('says each stop after the first as its flat distance from the gate, in the order the stops were landed (a walk back toward the gate shows as a shrinking number)', () => {
    const out = [{ x: 0, y: 64, z: 0, dug: 0, note: 'ゲート' }, { x: 0, y: 64, z: 100, dug: 0 }, { x: 0, y: 70, z: 180, dug: 0 }, { x: 0, y: 64, z: 60, dug: 0 }];
    expect(routeBackLine(stopsBody('minecraft:the_nether', out))).toBe('来た道（ゲートから）: (0,64,0)→(0,64,100)[ゲートまで100m]→(0,70,180)[ゲートまで180m]→(0,64,60)[ゲートまで60m]（4 点・往きは掘 0）');
  });
});

// 1126 run 4: the game files a hoglin as "animal" and a ghast, magma cube, slime and phantom as "mob"; only "hostile" reached nearbyThreats.
describe('world threats by the one rule of the body', () => {
  const near = (entities: Array<{ name: string; type: string; at: [number, number, number]; metadata?: unknown[] }>, patch: Record<string, unknown> = {}): any => ({
    entity: { position: new Vec3(0.5, 64, 0.5) }, health: 20, food: 20, game: { dimension: 'minecraft:the_nether' }, username: 'bot',
    registry: { biomes: {}, entitiesByName: { hoglin: { type: 'animal' }, ghast: { type: 'mob' }, magma_cube: { type: 'mob' }, slime: { type: 'mob' }, phantom: { type: 'mob' },
      piglin: { type: 'hostile', metadataKeys: [] }, enderman: { type: 'hostile', metadataKeys: [] }, cow: { type: 'animal' } } },
    blockAt: () => ({ name: 'air', boundingBox: 'empty' }), placeMemory: { routeStops: () => [] },
    entities: Object.fromEntries(entities.map((e, i) => [i + 1, { id: i + 1, name: e.name, type: e.type, metadata: e.metadata, position: new Vec3(...e.at) }])),
    ...patch });
  it('puts a hoglin, ghast, magma cube, slime and phantom among the threats and says them hostile', () => {
    const frame = captureWorldObservation(near([
      { name: 'hoglin', type: 'animal', at: [8, 64, 0] }, { name: 'ghast', type: 'mob', at: [0, 70, 12] }, { name: 'magma_cube', type: 'mob', at: [-6, 64, 0] },
      { name: 'slime', type: 'mob', at: [0, 64, -7] }, { name: 'phantom', type: 'mob', at: [3, 75, 3] }, { name: 'cow', type: 'animal', at: [5, 64, 5] }]));
    expect(frame.nearbyThreats.map(entity => entity.name).sort()).toEqual(['ghast', 'hoglin', 'magma_cube', 'phantom', 'slime']);
    expect(frame.nearbyEntities.find(entity => entity.name === 'hoglin')?.kind).toBe('hostile');
    expect(frame.nearbyEntities.find(entity => entity.name === 'cow')?.kind).toBe('animal');
    expect(frame.nearbyThreats.every(entity => entity.kind === 'hostile')).toBe(true);
  });
  it('keeps a piglin (while she wears gold) and an enderman (unprovoked) neutral, and a hostile the game says so stays hostile', () => {
    const wearing = near([{ name: 'piglin', type: 'hostile', at: [5, 64, 0] }, { name: 'enderman', type: 'hostile', at: [0, 64, 6] }, { name: 'zombie', type: 'hostile', at: [4, 64, 4] }],
      { inventory: { slots: [], items: () => [] }, entity: { position: new Vec3(0.5, 64, 0.5), equipment: [null, null, null, null, { name: 'golden_helmet' }] } });
    const frame = captureWorldObservation(wearing);
    const kinds = Object.fromEntries(frame.nearbyEntities.map(entity => [entity.name, entity.kind]));
    expect(kinds.zombie).toBe('hostile');
    expect(kinds.enderman).toBe('neutral');
    expect(frame.nearbyThreats.map(entity => entity.name)).toContain('zombie');
    expect(frame.nearbyThreats.map(entity => entity.name)).not.toContain('enderman');
  });
  it('the four hoglins of the run: the threats the head reads name all four, with their distances (an animal in the registry, so none before)', () => {
    const frame = captureWorldObservation(near([8, 9, 10, 12].map((d, i) => ({ name: 'hoglin', type: 'animal', at: [d, 64, i] as [number, number, number] }))));
    expect(frame.nearbyThreats).toHaveLength(4);
    expect(frame.nearbyThreats.map(entity => Math.round(entity.distance))).toEqual([8, 9, 10, 12].map((d, i) => Math.round(Math.hypot(d - 0.5, i - 0.5))).sort((a, b) => a - b));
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

describe('world.onFire', () => {
  const burningBody = (flags: unknown[]): any => ({ entity: { position: new Vec3(0.5, 64, 0.5), metadata: flags }, health: 20, food: 20, game: { dimension: 'minecraft:the_nether' }, registry: { biomes: {} },
    blockAt: () => ({ name: 'air', boundingBox: 'empty' }), placeMemory: { routeStops: () => [] } });
  it('is true while the burning flag is set, and absent otherwise', () => {
    expect(captureWorldObservation(burningBody([0x01])).onFire).toBe(true);
    expect(captureWorldObservation(burningBody([0x01 | 0x02])).onFire).toBe(true);
    expect(captureWorldObservation(burningBody([0x02]))).not.toHaveProperty('onFire');
    expect(captureWorldObservation(burningBody([]))).not.toHaveProperty('onFire');
    expect(captureWorldObservation({ health: 20, game: { dimension: 'minecraft:overworld' } } as any)).not.toHaveProperty('onFire');
  });
});
