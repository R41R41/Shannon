import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { BED_CARRY_NOTE, BED_OLD_RESPAWN_NOTE, installPlaceMemory, RESPAWN_KEPT_GATE_NOTE, RESPAWN_KEPT_NOTE, RESPAWN_NOTE } from '../../src/services/minebot/utils/placeMemory.js';
import { leftNoteAt, oldBedsAround, ownBedsNear, REUSE_BED_M } from '../../src/services/minebot/utils/keptBeds.js';

// 11/30 (reviewer's point 2): a bed left by the gate was not slept in again: every night within 64 m set a new one down and the pack lost one a night (the end fight wants about ten).
// Now a night is slept in a bed the body left before when it can be walked to; a new bed that is left leaves only the one respawn bed in that place (the old one is taken up when it is
// quick, named when it is not). These run the sleep hand the way the body does: one `sleep` after another, each with a motor port of its own over the same body.

vi.mock('../../src/services/minebot/execution/observedWait.js', async (original) => ({ ...(await original() as object), actionDelay: vi.fn(async () => {}) }));
vi.mock('../../src/services/minebot/utils/gotoSafe.js', () => ({ gotoSafe: vi.fn(async () => ({ success: true })) }));

const { gotoSafe } = await import('../../src/services/minebot/utils/gotoSafe.js');
const { default: SleepInBed } = await import('../../src/services/minebot/instantSkills/sleepInBed.js');
const { sleep } = await import('../../src/services/minebot/utils/primitives/sleep.js');

const NIGHT = 14_000;
const MORNING = 1_000;
const key = (cell: { x: number; y: number; z: number }) => `${cell.x},${cell.y},${cell.z}`;
const named = { protocol: { play: { toServer: { types: { packet_entity_action: ['container', [{ name: 'actionId', type: ['mapper', { type: 'varint', mappings: { 0: 'leave_bed', 2: 'stop_sprinting' } }] }]] } } } } };

/** A flat world (stone to y 63, air over it), with the beds the body set down or that the test put there; the body in it; the real place memory and the real sleep skill. */
function setup(options: { x: number; beds?: number; stone?: Array<[number, number, number]> }) {
  const placed = new Map<string, string>();
  const stone = new Set((options.stone ?? []).map(([x, y, z]) => `${x},${y},${z}`));
  const inventory: Array<{ name: string; count: number }> = [{ name: 'white_bed', count: options.beds ?? 3 }];
  const nameAt = (x: number, y: number, z: number) => placed.get(`${x},${y},${z}`) ?? (stone.has(`${x},${y},${z}`) || y <= 63 ? 'stone' : 'air');
  const blockAt = (position: Vec3) => {
    const p = position.floored();
    const name = nameAt(p.x, p.y, p.z);
    return { name, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true, position: p };
  };
  const bedCells = (centre: Vec3, within: number) => [...placed].filter(([, name]) => name.endsWith('_bed'))
    .map(([cell]) => new Vec3(...cell.split(',').map(Number) as [number, number, number])).filter(cell => cell.distanceTo(centre) <= within)
    .sort((a, b) => a.distanceTo(centre) - b.distanceTo(centre));
  const bot: any = Object.assign(new EventEmitter(), {
    username: 'Shannon', health: 20, food: 20, game: { dimension: 'overworld' }, time: { timeOfDay: NIGHT, day: 3 }, isSleeping: false, executingSkill: false, interruptExecution: false,
    entity: { id: 1, name: 'player', position: new Vec3(options.x + 0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true }, entities: {} as Record<string, any>,
    registry: Object.assign({ blocksByName: {}, entitiesByName: {} }, named),
    inventory: { items: () => inventory.filter(item => item.count > 0), slots: new Array(46).fill(null) },
    controlState: {}, clearControlStates: vi.fn(), setControlState: vi.fn(), look: vi.fn(async () => {}), equip: vi.fn(async () => {}), lookAt: vi.fn(async () => {}),
    pathfinder: { stop: () => {} }, blockAt,
    isABed: (block: any) => String(block?.name).endsWith('_bed'),
    findBlock: vi.fn((query: { maxDistance: number }) => { const cell = bedCells(bot.entity.position, query.maxDistance)[0]; return cell ? blockAt(cell) : null; }),
    findBlocks: vi.fn((query: { maxDistance: number; count: number }) => bedCells(bot.entity.position, query.maxDistance).slice(0, query.count)),
    placeBlock: vi.fn(async (reference: any, face: Vec3) => {
      const cell = reference.position.plus(face);
      placed.set(key(cell), 'white_bed');
      inventory[0]!.count--;
    }),
    // The server answers a bed slept in with "respawn point set" as the body lies down; the morning comes with the wake.
    sleep: vi.fn(async () => { bot.emit('message', { translate: 'block.minecraft.set_spawn' }); bot.time.timeOfDay = MORNING; }),
    wake: vi.fn(async () => { bot.isSleeping = false; }),
    once: (event: string, listener: () => void) => { if (event === 'wake') setImmediate(listener); else EventEmitter.prototype.once.call(bot, event, listener); },
  });
  installPlaceMemory(bot);
  const dug: string[] = [];
  const skill: any = new SleepInBed(bot);
  skill.callSkill = vi.fn(async (name: string, ...args: any[]) => {
    if (name !== 'dig-block-at') return { success: false };
    const cell = { x: args[0], y: args[1], z: args[2] };
    dug.push(key(cell));
    placed.set(key(cell), 'air');
    inventory[0]!.count++;
    bot.emit('blockUpdate', { name: 'white_bed' }, { name: 'air', position: new Vec3(cell.x, cell.y, cell.z) });
    return { success: true, result: 'dug' };
  });
  bot.instantSkills = { getSkill: (name: string) => (name === 'sleep-in-bed' ? skill : undefined) };
  // The walks end one cell from the goal (a bed's cell is not stood in); a failing walk leaves the body where it is.
  const walks = { works: true };
  vi.mocked(gotoSafe).mockImplementation((async (_bot: any, goal: any) => {
    if (!walks.works) return { success: false, error: 'no path' };
    bot.entity.position = goal.constructor.name === 'GoalBlock' ? new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5) : new Vec3(goal.x + 1.5, goal.y, goal.z + 0.5);
    return { success: true };
  }) as any);
  const night = async (at?: Vec3) => {
    if (at) bot.entity.position = at;
    bot.time.timeOfDay = NIGHT;
    const out = await sleep({ bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } } as any, {});
    return out;
  };
  const beds = () => [...placed].filter(([, name]) => name.endsWith('_bed')).map(([cell]) => cell);
  const packBeds = () => inventory[0]!.count;
  const memory = () => bot.placeMemory;
  const respawnBeds = () => memory().state.places.filter((place: any) => place.keep === 'respawn');
  return { bot, placed, inventory, skill, night, walks, beds, packBeds, memory, respawnBeds, dug };
}

const GATE = (x: number) => ({ x: x + 20, y: 64, z: 0 });
beforeEach(() => { vi.mocked(gotoSafe).mockClear(); });
afterEach(() => { vi.mocked(gotoSafe).mockImplementation((async () => ({ success: true })) as any); });

describe('a night is slept in the bed the body left, not in a new one', () => {
  it('night 1 leaves a bed by the gate; night 2, 30 m away (past the 16 m search), walks to it and sleeps there: no new bed, the pack keeps its beds', async () => {
    const X = 20_000;
    const w = setup({ x: X, beds: 3 });
    w.memory().remember('nether_portal', GATE(X));
    const first = await w.night();
    expect(first.ok, first.text).toBe(true);
    expect(w.packBeds()).toBe(2);
    expect(w.beds()).toHaveLength(1);
    expect(w.respawnBeds()).toHaveLength(1);
    expect(w.respawnBeds()[0].note).toBe(RESPAWN_KEPT_GATE_NOTE);
    const placeCalls = w.bot.placeBlock.mock.calls.length;
    const second = await w.night(new Vec3(X + 30.5, 64, 0.5));
    expect(second.ok, second.text).toBe(true);
    expect(w.bot.placeBlock.mock.calls.length).toBe(placeCalls);
    expect(w.packBeds()).toBe(2);
    expect(w.beds()).toHaveLength(1);
    expect(second.ok && second.text).toContain('復活用に置いたまま');
    expect(w.respawnBeds()).toHaveLength(1);
    expect(w.respawnBeds()[0].note).toBe(RESPAWN_KEPT_GATE_NOTE);
    expect(w.dug).toEqual([]);
  });

  it('ten nights, each a few tens of metres from the bed: the pack loses the one bed that was set down the first night, and one bed stands in the place (before: one a night)', async () => {
    const X = 21_000;
    const w = setup({ x: X, beds: 12 });
    w.memory().remember('nether_portal', GATE(X));
    await w.night();
    for (let n = 0; n < 9; n++) {
      const out = await w.night(new Vec3(X + 0.5 + [20, -25, 33, 18, -34, 27, 35, -20, 24][n]!, 64, 0.5));
      expect(out.ok, out.text).toBe(true);
    }
    expect(w.packBeds()).toBe(11);
    expect(w.beds()).toHaveLength(1);
    expect(w.respawnBeds()).toHaveLength(1);
  });

  it('a bed that cannot be walked to is not waited for: a new one is set down as before, and is the respawn point; the old one is named, still where it stands', async () => {
    const X = 22_000;
    const w = setup({ x: X, beds: 3 });
    w.memory().remember('nether_portal', GATE(X));
    await w.night();
    const oldBed = w.beds()[0]!;
    w.walks.works = false;
    const out = await w.night(new Vec3(X + 30.5, 64, 0.5));
    expect(out.ok, out.text).toBe(true);
    expect(w.beds()).toHaveLength(2);
    expect(w.packBeds()).toBe(1);
    // One respawn bed, the new one; the one before it is told as an old one and, being 30 m off, is left and named (not taken).
    expect(w.respawnBeds()).toHaveLength(1);
    expect(w.respawnBeds()[0].position.x).toBeGreaterThan(X + 20);
    const before = w.memory().state.places.find((place: any) => key(place.position) === oldBed);
    expect(before.note).toBe(BED_OLD_RESPAWN_NOTE);
    expect(before.keep).toBeUndefined();
    expect(out.ok && out.text).toContain(`${oldBed.split(',').join(', ')}`);
    expect(out.ok && out.text).toContain('残した');
    expect(w.dug).toEqual([]);
  });

  it('a bed 40 m off or more is not walked to (the walk would eat the hand\'s time and the night is out there): a new bed', async () => {
    const X = 23_000;
    const w = setup({ x: X, beds: 3 });
    w.memory().remember('nether_portal', GATE(X));
    await w.night();
    const out = await w.night(new Vec3(X + REUSE_BED_M + 12.5, 64, 0.5));
    expect(out.ok, out.text).toBe(true);
    expect(w.beds()).toHaveLength(2);
    expect(w.packBeds()).toBe(1);
  });

  it('the old bed beside the new one (it could not be used: shut in) is taken up at once, and the memory forgets it; the respawn bed is not touched', async () => {
    const X = 24_000;
    // A bed shut in by rock 10 m east: not reachable, so a new bed is set down by the body; the old one is within 16 m of it and is quick.
    const shut: Array<[number, number, number]> = [];
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (const dy of [0, 1, 2]) if (dx || dz || dy === 2) shut.push([X + 10 + dx, 64 + dy, dz]);
    const w = setup({ x: X, beds: 3, stone: shut });
    w.memory().remember('nether_portal', GATE(X));
    w.placed.set(key({ x: X + 10, y: 64, z: 0 }), 'white_bed');
    w.memory().remember('bed', { x: X + 10, y: 64, z: 0 }, { note: BED_OLD_RESPAWN_NOTE });
    const out = await w.night();
    expect(out.ok, out.text).toBe(true);
    expect(w.dug).toEqual([`${X + 10},64,0`]);
    expect(out.ok && out.text).toContain('拾い直した');
    expect(w.beds()).toHaveLength(1);
    expect(w.respawnBeds()).toHaveLength(1);
    expect(w.memory().state.places.filter((place: any) => place.kind === 'bed')).toHaveLength(1);
    expect(w.packBeds()).toBe(3);
  });
});

describe('which beds are the body\'s to take up', () => {
  const bedPlace = (x: number, extra: Record<string, unknown> = {}) => ({ position: { x, y: 64, z: 0 }, ...extra });
  const bot = (places: unknown[]) => ({ entity: { position: { x: 0, y: 64, z: 0 } }, placeMemory: { recall: () => places } });
  it('only a bed noted as an old respawn bed or one left to carry, and never the respawn point, a bed of nobody\'s note, or the bed just slept in', () => {
    const places = [
      bedPlace(1, { keep: 'respawn', note: RESPAWN_KEPT_GATE_NOTE }),   // the point (the bed just slept in)
      bedPlace(30, { keep: 'respawn', note: 'リスポーン地点' }),            // some other point (a bed the head set and used): the point
      bedPlace(40, { note: BED_OLD_RESPAWN_NOTE }),                      // an old respawn bed
      bedPlace(50, { note: '後で拾うベッド' }),                           // left to carry
      bedPlace(60, { keep: 'respawn', note: '後で拾うベッド' }),          // left to carry but it is the point
      bedPlace(70),                                                      // a village's bed, nobody's note
    ];
    expect(oldBedsAround(bot(places), { x: 1, y: 64, z: 0 }).map(bed => bed.position.x)).toEqual([40, 50]);
    expect(oldBedsAround(bot(places), { x: 1, y: 64, z: 0 }, 45).map(bed => bed.position.x)).toEqual([40]);
  });
  it('left by the body itself: kept, the one before it or one to carry; the server\'s word alone (a village\'s bed slept in) is not', () => {
    const places = [bedPlace(10, { note: BED_OLD_RESPAWN_NOTE }), bedPlace(20), bedPlace(30, { keep: 'respawn', note: RESPAWN_NOTE }), bedPlace(40, { note: BED_CARRY_NOTE }), bedPlace(50, { keep: 'respawn', note: RESPAWN_KEPT_NOTE })];
    expect([10, 20, 30, 40, 50, 60].map(x => leftNoteAt(bot(places), { x, y: 64, z: 0 }))).toEqual([BED_OLD_RESPAWN_NOTE, null, null, BED_CARRY_NOTE, RESPAWN_KEPT_NOTE, null]);
  });
  it('a bed to sleep in is the point, an old one or one to carry (within the walk), not a village\'s', () => {
    const places = [bedPlace(10, { note: BED_OLD_RESPAWN_NOTE }), bedPlace(20), bedPlace(30, { keep: 'respawn', note: 'リスポーン地点' }), bedPlace(50, { note: BED_OLD_RESPAWN_NOTE })];
    expect(ownBedsNear(bot(places), REUSE_BED_M).map(bed => bed.position.x)).toEqual([10, 30]);
  });
});

describe('a bed that is not one set down this night: whose it is was settled before the body lay down', () => {
  const notes = (w: ReturnType<typeof setup>, x: number) => w.memory().state.places.filter((place: any) => place.kind === 'bed' && place.position.x === x).map((place: any) => [place.keep, place.note]);

  it('a village\'s bed: slept in, the respawn point, never noted as left; with the point somewhere else it is not one to take up, and is not dug', async () => {
    const X = 40_000;
    const w = setup({ x: X, beds: 3 });
    w.placed.set(`${X + 4},64,0`, 'red_bed');
    const first = await w.night();
    expect(first.ok, first.text).toBe(true);
    expect(w.bot.placeBlock).not.toHaveBeenCalled();
    expect(first.text).not.toContain('復活用');
    expect(notes(w, X + 4)).toEqual([['respawn', RESPAWN_NOTE]]);
    w.memory().remember('nether_portal', GATE(X + 60));
    const second = await w.night(new Vec3(X + 60.5, 64, 0.5));
    expect(second.ok, second.text).toBe(true);
    expect(w.respawnBeds()).toHaveLength(1);
    expect(w.respawnBeds()[0].note).toBe(RESPAWN_KEPT_GATE_NOTE);
    expect(notes(w, X + 4)).toEqual([[undefined, undefined]]);
    expect(second.text).not.toContain('前の復活用ベッド');
    expect(oldBedsAround(w.bot, { x: X + 10, y: 64, z: 0 })).toEqual([]);
    expect(w.dug).toEqual([]);
    expect(w.beds()).toContain(`${X + 4},64,0`);
  });
  it('one left only to be carried, far from any gate: taken back in the morning (the pack has it again)', async () => {
    const X = 50_000;
    const w = setup({ x: X, beds: 1 });
    w.placed.set(`${X + 4},64,0`, 'white_bed');
    w.memory().remember('bed', { x: X + 4, y: 64, z: 0 }, { note: BED_CARRY_NOTE });
    const out = await w.night();
    expect(out.ok, out.text).toBe(true);
    expect(w.bot.placeBlock).not.toHaveBeenCalled();
    expect(w.dug).toEqual([`${X + 4},64,0`]);
    expect(w.packBeds()).toBe(2);
    expect(out.text).toContain('ベッドは拾い直した');
    expect(w.respawnBeds()).toEqual([]);
  });
  it('one left only to be carried, by the gate, with another bed in the pack: kept as the respawn bed (the rule of a bed set down)', async () => {
    const X = 60_000;
    const w = setup({ x: X, beds: 1 });
    w.placed.set(`${X + 4},64,0`, 'white_bed');
    w.memory().remember('bed', { x: X + 4, y: 64, z: 0 }, { note: BED_CARRY_NOTE });
    w.memory().remember('nether_portal', GATE(X));
    const out = await w.night();
    expect(out.ok, out.text).toBe(true);
    expect(w.dug).toEqual([]);
    expect(out.text).toContain('復活用に置いたまま');
    expect(notes(w, X + 4)).toEqual([['respawn', RESPAWN_KEPT_GATE_NOTE]]);
  });
  it('one left only to be carried, an enemy near at the wake: left where it is, and said so with where it stands', async () => {
    const X = 70_000;
    const w = setup({ x: X, beds: 1 });
    w.placed.set(`${X + 4},64,0`, 'white_bed');
    w.memory().remember('bed', { x: X + 4, y: 64, z: 0 }, { note: BED_CARRY_NOTE });
    // hostileNear asks the game's own table which kinds are hostile.
    w.bot.registry.entitiesByName.zombie = { type: 'hostile' };
    const lie = w.bot.sleep;
    w.bot.sleep = vi.fn(async (...args: unknown[]) => {
      await lie(...args);
      w.bot.entities[5] = { id: 5, name: 'zombie', type: 'hostile', kind: 'Hostile mobs', position: w.bot.entity.position.offset(4, 0, 0), isValid: true, metadata: [] };
    });
    const out = await w.night();
    expect(out.ok, out.text).toBe(true);
    expect(w.dug).toEqual([]);
    expect(out.text).toContain(`ベッドは置いたまま（(${X + 4}, 64, 0)）`);
  });
});
