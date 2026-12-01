import { describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';

// 11/30: a bed slept in by the gate or the stronghold's portal room is left standing as the respawn point; elsewhere it is taken back, as since run 17
// (the only bed was left where it was slept in, and the next night had none). On 11/29 all five deaths came back at the world's start.

vi.mock('../../src/services/minebot/execution/observedWait.js', async (original) => ({
  ...(await original() as object), actionDelay: vi.fn(async () => {}),
}));
vi.mock('../../src/services/minebot/utils/digBlockVerified.js', () => ({ digBlockVerified: vi.fn(async () => undefined) }));
// The gate and the frames are looked for by the chunks' palettes (never by a findBlock of 64 m): the fake body says what it has loaded.
vi.mock('../../src/services/minebot/utils/loadedBlockScan.js', async (original) => ({
  ...(await original() as object),
  scanLoadedBlocks: vi.fn((bot: { seenBlocks?: Record<string, { x: number; y: number; z: number } | null | undefined> }, names: Iterable<string>) => ({
    hits: [...names].flatMap(name => (bot.seenBlocks?.[name] ? [{ name, position: bot.seenBlocks[name], distance: 1 }] : [])), columns: 1, reachMetres: 64, sectionsScanned: 1 })),
}));
vi.mock('../../src/services/minebot/utils/toolChoice.js', () => ({ chooseTool: () => null }));
vi.mock('../../src/services/minebot/utils/setMovements.js', () => ({ buildMovements: (_bot: unknown, ...profile: unknown[]) => ({ profile }) }));

const { default: SleepInBed } = await import('../../src/services/minebot/instantSkills/sleepInBed.js');
const { anchorNear, bedsInPack, decideBedKeep, ANCHOR_M } = await import('../../src/services/minebot/utils/bedKeep.js');

type Item = { name: string; count: number; type: number };
const solid = { name: 'stone', boundingBox: 'block', diggable: true, shapes: [[0, 0, 0, 1, 1, 1]] };
const air = { name: 'air', boundingBox: 'empty', shapes: [] };
/** A body that sets a bed down on flat ground and sleeps; `portalAt` puts a lit nether portal there (a block it can see); `pack` is what it holds besides the bed. */
function sleeper(options: { dimension?: string; portalAt?: Vec3 | null; framesAt?: Vec3 | null; pack?: Item[]; zombieAt?: Vec3 | null; remembered?: Array<{ kind: string; at: Vec3 }> } = {}) {
  const inventory: Item[] = [{ name: 'red_bed', count: 1, type: 900 }, ...(options.pack ?? [])];
  let bedAt = new Vec3(1, 64, 0);
  let bedPlaced = false;
  const noteBedLeft = vi.fn();
  const bot: any = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 }, entities: options.zombieAt ? { 9: { name: 'zombie', position: options.zombieAt } } : {},
    time: { timeOfDay: 14000 }, game: { dimension: options.dimension ?? 'overworld' },
    isSleeping: false, isABed: (block: any) => block?.name?.endsWith('_bed'),
    registry: { blocksByName: {}, entitiesByName: { zombie: { type: 'hostile' } } },
    seenBlocks: { nether_portal: options.portalAt, end_portal_frame: options.framesAt },
    inventory: { items: () => inventory },
    placeMemory: { noteBedLeft, recall: (kind?: string) => (options.remembered ?? []).filter(place => place.kind === kind).map(place => ({ position: place.at })) },
    blockAt: (pos: Vec3) => { const p = pos.floored(); if (bedPlaced && p.equals(bedAt)) return { name: 'red_bed', boundingBox: 'block', position: p };
      return { ...(p.y < 64 ? solid : air), position: p }; },
    findBlock: vi.fn(() => (bedPlaced ? { name: 'red_bed', position: bedAt } : null)),
    equip: vi.fn(async () => {}), lookAt: vi.fn(async () => {}), pathfinder: { stop: () => {} },
    placeBlock: vi.fn(async (reference: any, face: Vec3) => { bedAt = reference.position.plus(face); bedPlaced = true; const index = inventory.findIndex(item => item.name === 'red_bed'); inventory.splice(index, 1); }),
    // The morning comes with the wake (12/1: a wake with the night's hour is not a morning).
    sleep: vi.fn(async () => { bot.time.timeOfDay = 1000; }),
    once: (event: string, listener: () => void) => { if (event === 'wake') setImmediate(listener); },
    removeListener: () => {},
  };
  const skill: any = new SleepInBed(bot);
  const calls: string[] = [];
  skill.callSkill = vi.fn(async (name: string, ...args: unknown[]) => {
    calls.push(`${name}:${args.join(',')}`);
    if (name === 'dig-block-at') { inventory.push({ name: 'red_bed', count: 1, type: 900 }); return { success: true, result: '' }; }
    return { success: true, result: '' };
  });
  return { bot, skill, calls, noteBedLeft, inventory };
}
const WOOL_AND_PLANKS: Item[] = [{ name: 'white_wool', count: 3, type: 1 }, { name: 'oak_planks', count: 7, type: 2 }];

describe('a bed slept in is left standing by the gate and the stronghold, taken back elsewhere', () => {
  it('by the gate, with another bed in the pack: left standing as the respawn bed, told to the map and the head, not dug', async () => {
    const { skill, calls, noteBedLeft } = sleeper({ portalAt: new Vec3(8, 64, 3), pack: [{ name: 'white_bed', count: 3, type: 901 }] });
    const result: any = await skill.runImpl();
    expect(result.success).toBe(true);
    expect(result.bedLeft).toBe(true);
    expect(result.bedKept).toBe('gate');
    expect(result.result).toContain('復活用のベッドとして置いたまま');
    expect(result.result).toContain('拾わない');
    expect(calls.some(call => call.startsWith('dig-block-at'))).toBe(false);
    expect(noteBedLeft).toHaveBeenCalledWith(expect.objectContaining({ y: 64 }), 'respawn', 'gate');
  });

  it('by the gate with the only bed and no wool or planks: taken back (the next night must not be left without one), and says why', async () => {
    const { skill, calls, noteBedLeft } = sleeper({ portalAt: new Vec3(8, 64, 3) });
    const result: any = await skill.runImpl();
    expect(result.bedKept).toBeUndefined();
    expect(calls.some(call => call.startsWith('dig-block-at'))).toBe(true);
    expect(result.result).toContain('ベッドは拾い直しました');
    expect(result.result).toContain('次の夜に寝る所が無くなる');
    expect(noteBedLeft).not.toHaveBeenCalled();
  });

  it('by the gate with the only bed but wool and planks for the next one: left standing', async () => {
    const { skill, calls } = sleeper({ portalAt: new Vec3(8, 64, 3), pack: WOOL_AND_PLANKS });
    const result: any = await skill.runImpl();
    expect(result.bedKept).toBe('gate');
    expect(result.result).toContain('羊毛と板で次のベッドが作れる');
    expect(calls.some(call => call.startsWith('dig-block-at'))).toBe(false);
  });

  it('the only bed, wool and 5 planks, no table to use: taken back (a table is 4 more planks); with a table in the pack the same 5 planks keep it', async () => {
    const five: Item[] = [{ name: 'white_wool', count: 3, type: 1 }, { name: 'oak_planks', count: 5, type: 2 }];
    const without = sleeper({ portalAt: new Vec3(8, 64, 3), pack: five });
    expect((await without.skill.runImpl() as any).bedKept).toBeUndefined();
    expect(without.calls.some(call => call.startsWith('dig-block-at'))).toBe(true);
    const withTable = sleeper({ portalAt: new Vec3(8, 64, 3), pack: [...five, { name: 'crafting_table', count: 1, type: 3 }] });
    expect((await withTable.skill.runImpl() as any).bedKept).toBe('gate');
  });

  it('11/29 death 2: a bed slept in 37 m (flat) from the gate on the way down is left standing', async () => {
    const { skill } = sleeper({ portalAt: new Vec3(38, 14, -37), pack: [{ name: 'white_bed', count: 7, type: 901 }] });
    expect((await skill.runImpl() as any).bedKept).toBe('gate');
  });

  it('by the stronghold\'s portal room (its frames seen): left standing, said as the portal room', async () => {
    const { skill } = sleeper({ framesAt: new Vec3(30, 60, 5), pack: [{ name: 'white_bed', count: 2, type: 901 }] });
    const result: any = await skill.runImpl();
    expect(result.bedKept).toBe('stronghold');
    expect(result.result).toContain('要塞のポータル部屋');
  });

  it('far from any gate or portal room: taken back as it always was', async () => {
    const { skill, calls, noteBedLeft } = sleeper({ portalAt: new Vec3(ANCHOR_M + 40, 64, 0), pack: [{ name: 'white_bed', count: 3, type: 901 }] });
    const result: any = await skill.runImpl();
    expect(result.bedKept).toBeUndefined();
    expect(result.result).toContain('ベッドは拾い直しました');
    expect(calls.some(call => call.startsWith('dig-block-at'))).toBe(true);
    expect(noteBedLeft).not.toHaveBeenCalled();
  });

  it('a gate only remembered (out of sight) counts too', async () => {
    const { skill } = sleeper({ remembered: [{ kind: 'nether_portal', at: new Vec3(15, 64, 5) }], pack: [{ name: 'white_bed', count: 3, type: 901 }] });
    const result: any = await skill.runImpl();
    expect(result.bedKept).toBe('gate');
  });

  it('an enemy that is near at the wake: left standing to be picked up later, noted as a bed to carry and not as the respawn', async () => {
    const { bot, skill, noteBedLeft } = sleeper({ portalAt: new Vec3(8, 64, 3), pack: [{ name: 'white_bed', count: 3, type: 901 }] });
    // The zombie comes while the body sleeps (the skill's own check before lying down saw none).
    bot.sleep = vi.fn(async () => { bot.entities[9] = { name: 'zombie', type: 'hostile', position: new Vec3(3, 64, 2) }; bot.time.timeOfDay = 1000; });
    const result: any = await skill.runImpl();
    expect(result.success).toBe(true);
    expect(result.bedLeft).toBe(true);
    expect(result.bedKept).toBeUndefined();
    expect(result.result).toContain('敵が近いので');
    expect(noteBedLeft).toHaveBeenCalledWith(expect.anything(), 'carry', undefined);
  });
});

describe('bedKeep: the rule on its own', () => {
  const at = { x: 0, y: 64, z: 0 };
  const bare = (patch: Record<string, unknown> = {}) => ({ game: { dimension: 'overworld' }, inventory: { items: () => [] as Item[] }, ...patch });

  it('never in the Nether or the End, whatever stands by', () => {
    for (const dimension of ['the_nether', 'the_end']) {
      const bot = { ...bare(), game: { dimension }, inventory: { items: () => [{ name: 'white_bed', count: 5, type: 1 }] },
        seenBlocks: { nether_portal: { x: 2, y: 64, z: 2 } } };
      expect(decideBedKeep(bot as never, at)).toEqual({ keep: false, why: null, text: '' });
    }
  });

  it('counts the pack: beds held; 3 wool of one colour and the planks (a log is 4 planks), 3 with a table near or carried, 7 without one', () => {
    const pack = (...items: Item[]) => ({ inventory: { items: () => items } });
    const wool = (count: number): Item => ({ name: 'white_wool', count, type: 3 });
    const planks = (count: number): Item => ({ name: 'oak_planks', count, type: 2 });
    expect(bedsInPack(pack({ name: 'red_bed', count: 2, type: 1 }, { name: 'oak_log', count: 1, type: 2 }, wool(2), { name: 'red_wool', count: 1, type: 4 }))).toEqual({ held: 2, craftable: false });
    // no table: 7 planks (3 and the 4 of a table), a log counted as its 4
    expect(bedsInPack(pack({ name: 'oak_log', count: 1, type: 2 }, wool(3)))).toEqual({ held: 0, craftable: false });
    expect(bedsInPack(pack({ name: 'oak_log', count: 1, type: 2 }, planks(3), wool(3)))).toEqual({ held: 0, craftable: true });
    expect(bedsInPack(pack({ name: 'oak_log', count: 2, type: 2 }, wool(3)))).toEqual({ held: 0, craftable: true });
    expect(bedsInPack(pack(planks(6), wool(3)))).toEqual({ held: 0, craftable: false });
    expect(bedsInPack(pack(planks(7), wool(3)))).toEqual({ held: 0, craftable: true });
    expect(bedsInPack(pack(planks(2), { name: 'crafting_table', count: 1, type: 5 }, wool(3)))).toEqual({ held: 0, craftable: false });
    // a mushroom's stem is no wood
    expect(bedsInPack(pack({ name: 'mushroom_stem', count: 4, type: 6 }, wool(3)))).toEqual({ held: 0, craftable: false });
    // a table in the pack: 3 planks are enough
    expect(bedsInPack(pack(planks(3), { name: 'crafting_table', count: 1, type: 5 }, wool(3)))).toEqual({ held: 0, craftable: true });
    // a table standing near: 3 planks are enough; one that is not found is none
    const near = (found: boolean) => ({ ...pack(planks(3), wool(3)), registry: { blocksByName: { crafting_table: { id: 21 } } }, findBlock: vi.fn(() => (found ? { position: { x: 3, y: 64, z: 0 } } : null)) });
    expect(bedsInPack(near(true) as never)).toEqual({ held: 0, craftable: true });
    expect(bedsInPack(near(false) as never)).toEqual({ held: 0, craftable: false });
    expect(bedsInPack({})).toEqual({ held: 0, craftable: false });
  });

  it('finds the gate by sight or by memory and the portal room by frames or the stronghold, within the ranges', () => {
    const seeing = (name: string, position: { x: number; y: number; z: number } | null) => ({ ...bare(), seenBlocks: { [name]: position }, findBlock: vi.fn(() => null) });
    const gate = seeing('nether_portal', { x: ANCHOR_M - 4, y: 64, z: 0 });
    expect(anchorNear(gate as never, at)).toBe('gate');
    expect(gate.findBlock).not.toHaveBeenCalled();
    expect(anchorNear(seeing('nether_portal', { x: ANCHOR_M + 6, y: 64, z: 0 }) as never, at)).toBeNull();
    expect(anchorNear(seeing('end_portal_frame', { x: 35, y: 30, z: 0 }) as never, at)).toBe('stronghold');
    expect(anchorNear({ ...bare(), placeMemory: { recall: (kind?: string) => (kind === 'stronghold' ? [{ position: { x: 30, y: 30, z: 20 } }] : []) } } as never, at)).toBe('stronghold');
    expect(anchorNear(bare() as never, at)).toBeNull();
  });
});
