import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 11/30, the fight review (F1 to F6, L1 to L6) and the hunt review's finding 1 (the head's fight holds only the kind it names).
const scan = vi.hoisted(() => ({ spawner: null as null | { x: number; y: number; z: number }, frames: [] as Array<{ x: number; y: number; z: number }> }));
vi.mock('../../src/services/minebot/utils/loadedBlockScan.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/loadedBlockScan.js')>();
  return { ...actual, scanLoadedBlocks: vi.fn((_bot: unknown, names: Iterable<string>, options: { maxDistance?: number } = {}) => {
    const wanted = new Set(names), hits: Array<{ name: string; position: Vec3; distance: number }> = [];
    if (wanted.has('spawner') && scan.spawner) hits.push({ name: 'spawner', position: new Vec3(scan.spawner.x, scan.spawner.y, scan.spawner.z), distance: 3 });
    if (wanted.has('end_portal_frame')) for (const frame of scan.frames) hits.push({ name: 'end_portal_frame', position: new Vec3(frame.x, frame.y, frame.z), distance: 5 });
    return { hits: hits.filter(hit => hit.distance <= (options.maxDistance ?? Infinity)), columns: 1, reachMetres: 20, sectionsScanned: 1 };
  }) };
});
const hands = vi.hoisted(() => ({ walks: 0, digs: 0, onDig: null as null | (() => void) }));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({ walk: vi.fn(async () => { hands.walks++; return { ok: true, text: 'walked' }; }) }));
vi.mock('../../src/services/minebot/utils/primitives/dig.js', () => ({ dig: vi.fn(async () => { hands.digs++; hands.onDig?.(); return { ok: true, text: 'dug' }; }) }));

const owner = await import('../../src/services/minebot/utils/combatOwner.js');
const floor = await import('../../src/services/minebot/utils/floorReflexes.js');
const { floorConfig } = await import('../../src/services/minebot/utils/floorConfig.js');
const { installHitRecord } = await import('../../src/services/minebot/utils/hitRecord.js');
const trail = await import('../../src/services/minebot/utils/healthTrail.js');
const { fightOdds, blowOf } = await import('../../src/services/minebot/combat/fightOdds.js');
const { dropDangerWhy } = await import('../../src/services/minebot/execution/dropDanger.js');
const { breakSpawner } = await import('../../src/services/minebot/utils/primitives/breakSpawner.js');
const { breakWanted, mayBreakSpawner, spawnerSpawns, silverfishSpawnerNear } = await import('../../src/services/minebot/utils/spawnerBreak.js');
const { createMotorPort } = await import('../../src/services/minebot/execution/ActionExecution.js');
const { handProblem } = await import('../../src/services/minebot/utils/actHandRules.js');
const { strikeSweepFree } = await import('../../src/services/minebot/utils/primitives/meleeWeapon.js');

const IRON_SWORD = { name: 'iron_sword', type: 1, count: 1 }, STONE_SWORD = { name: 'stone_sword', type: 2, count: 1 };
const STONE_AXE = { name: 'stone_axe', type: 3, count: 1 }, IRON_AXE = { name: 'iron_axe', type: 4, count: 1 }, PICK = { name: 'iron_pickaxe', type: 5, count: 1 };

const mob = (id: number, name: string, x: number, z = 0.5, extra: Record<string, unknown> = {}) => ({ id, name, type: 'hostile', health: 100, height: name === 'enderman' ? 2.9 : 1.95, width: 0.6,
  position: new Vec3(x, 64, z), metadata: [] as unknown[], isValid: true, ...extra });

/** A body that goes through the real reflex entrance (installFloorReflexes, one physics tick at a time), with the hit record installed from the server's damage packets. */
function fixture(enemies: any[], options: { items?: any[]; health?: number; dimension?: string; held?: any; food?: number; world?: (x: number, y: number, z: number) => string | null } = {}) {
  // Every listener the body registered for a packet hears it (the hit record and the floor's own both listen for damage_event).
  const listeners: Record<string, Array<(packet: any) => void>> = {};
  const handlers: Record<string, (packet: any) => void> = new Proxy({}, { get: (_target, event: string) => (packet: any) => { for (const listener of listeners[event] ?? []) listener(packet); } });
  const swordAndSuch = options.items ?? [IRON_SWORD];
  const world = options.world ?? ((_x: number, y: number) => (y <= 63 ? 'stone' : null));
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, metadata: [0], velocity: new Vec3(0, 0, 0) },
    health: options.health ?? 20, food: options.food ?? 20, game: { dimension: options.dimension ?? 'overworld', difficulty: 'normal' }, entities: Object.fromEntries(enemies.map(entity => [entity.id, entity])),
    inventory: { items: () => swordAndSuch, slots: new Array(46).fill(null) },
    heldItem: options.held ?? swordAndSuch[0] ?? null, controlState: {}, usingHeldItem: false,
    registry: { entitiesByName: Object.fromEntries(enemies.map(entity => [entity.name, { type: entity.type }])), blocksByName: {}, items: {} },
    _client: { on: (event: string, listener: (packet: any) => void) => { (listeners[event] ??= []).push(listener); } },
    setControlState: vi.fn((key: string, value: boolean) => { bot.controlState[key] = value; }), getControlState: vi.fn(() => false),
    clearControlStates: vi.fn(() => { bot.controlState = {}; }), stopDigging: vi.fn(),
    look: vi.fn(), lookAt: vi.fn(async () => undefined),
    equip: vi.fn(async (item: any, destination: string) => { if (destination !== 'off-hand') bot.heldItem = item; }),
    activateItem: vi.fn(), deactivateItem: vi.fn(), attack: vi.fn(),
    world: {},
    blockAt: (p: Vec3) => {
      const at = p.floored(), name = world(at.x, at.y, at.z);
      return { name: name ?? 'air', boundingBox: name ? 'block' : 'empty', diggable: true, hardness: 1.5, position: at };
    },
  });
  installHitRecord(bot);
  installFloorReflexes(bot);
  return { bot, handlers };
}
function installFloorReflexes(bot: any) { floor.installFloorReflexes(bot, floorConfig({}), { fleeTickMs: 1 }); }
const entries = (bot: any) => bot.reflexLedger.entriesSince(0) as Array<{ kind: string; detail: string; outcome: string }>;
const idle = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms));
/** The server says an entity struck the body (the ids of the packet are the game's plus one), and the health that fell with it. */
function struck(bot: any, handlers: Record<string, (packet: any) => void>, by: number | null, health: number): void {
  handlers.damage_event({ entityId: 1, sourceCauseId: by === null ? 0 : by + 1, sourceDirectId: by === null ? 0 : by + 1 });
  bot.health = health; bot.emit('health');
}
const gold = { name: 'golden_helmet', count: 1 };
/** Spaced clock for the owner's reads (it keeps a 40 ms cache of who breaks in). */
const nowAt = (() => { let n = Date.now(); return () => (n += 100); })();
afterEach(() => { scan.spawner = null; scan.frames = []; hands.walks = 0; hands.digs = 0; hands.onDig = null; vi.useRealTimers(); vi.restoreAllMocks(); delete process.env.MINEBOT_HEAD_COMBAT_OWNER; });

describe('the head\'s fight holds the kind it names, not every other enemy (hunt review, finding 1)', () => {
  it('a hunt of an enderman: calm things far off, a golden piglin, a zombified piglin that has not struck hold nothing; a piglin or a hoglin within 8 m breaks in', () => {
    const { bot } = fixture([mob(5, 'enderman', 6)]);
    owner.markHeadCombat(bot, 'fight', ['enderman'], Date.now(), 5);
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(true);
    expect(owner.isHeadCombatRunning(bot, nowAt())).toBe(true);
    bot.entities[10] = mob(10, 'piglin', 20);                                                    // far: the hold stays
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(true);
    bot.entities[10].position = new Vec3(5, 64, 0.5);                                            // 4.5 m, no gold: it goes for the body
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(false);
    expect(owner.isHeadCombatRunning(bot, nowAt())).toBe(false);
    bot.inventory.slots[5] = gold;                                                               // a golden piece: it leaves the body alone
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(true);
    bot.entities[11] = mob(11, 'zombified_piglin', 3);                                          // no anger to read: only a blow counts
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(true);
    bot.entities[12] = mob(12, 'hoglin', 6);
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(false);
  });
  it('an enemy that has struck breaks in at any distance (an archer\'s arrows); the one the fight names does not', () => {
    const { bot, handlers } = fixture([mob(5, 'enderman', 6), mob(20, 'skeleton', 14), mob(21, 'enderman', 12)]);
    owner.markHeadCombat(bot, 'fight', ['enderman'], Date.now(), 5);
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(true);
    struck(bot, handlers, 21, 17);                                                              // the named kind struck: still the fight's
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(true);
    struck(bot, handlers, 20, 14);
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(false);
    expect(owner.breakInEnemy(bot, ['enderman'], Date.now() + 120)).toMatch(/skeleton/u);
  });
  it('a name that only holds the named one is another kind: a brute, a zombified piglin that has struck and a wither skeleton break in; a zombie villager and a cave spider do not', () => {
    const cases: Array<[string, string, boolean]> = [['piglin', 'piglin_brute', true], ['skeleton', 'wither_skeleton', true], ['guardian', 'elder_guardian', true],
      ['zombie', 'zombie_villager', false], ['spider', 'cave_spider', false], ['piglin_brute', 'piglin_brute', false], ['wither_skeleton', 'wither_skeleton', false]];
    for (const [target, other, breaksIn] of cases) {
      const { bot } = fixture([mob(5, target, 3), mob(6, other, 5)]);
      owner.markHeadCombat(bot, 'fight', [target], Date.now(), 5);
      expect(owner.isHeadCombatActive(bot, nowAt()), `${target}, ${other}`).toBe(!breaksIn);
      expect(owner.isHeadCombatRunning(bot, nowAt()), `${target}, ${other}`).toBe(!breaksIn);
      expect(owner.headFightsKind(bot, other), `${target}, ${other}`).toBe(!breaksIn);
      expect(owner.headFightsKind(bot, target)).toBe(true);
    }
    const { bot, handlers } = fixture([mob(5, 'piglin', 3), mob(6, 'zombified_piglin', 4)]);
    owner.markHeadCombat(bot, 'fight', ['piglin'], Date.now(), 5);
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(true);                                   // it has not struck
    struck(bot, handlers, 6, 15);
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(false);
  });
  it('a fight with no kind (`*`, an #id attack), the dragon and the crystals hold as before, whatever comes', () => {
    for (const kinds of [['*'], ['ender_dragon'], ['end_crystal']]) {
      const { bot } = fixture([mob(10, 'piglin', 3), mob(11, 'hoglin', 4)]);
      owner.markHeadCombat(bot, 'fight', kinds, Date.now());
      expect(owner.isHeadCombatActive(bot, nowAt()), kinds.join()).toBe(true);
      expect(owner.isHeadCombatRunning(bot, nowAt()), kinds.join()).toBe(true);
      expect(owner.headFightsKind(bot, 'piglin'), kinds.join()).toBe(false);                    // the hold is whole: no per-kind filter is needed
    }
  });
  it('the hand has ended (the grace of 20 s): the same rule, and the named kinds are still the fight\'s', () => {
    const { bot } = fixture([mob(5, 'enderman', 6)]);
    const t0 = Date.now();
    const end = owner.markHeadCombat(bot, 'fight', ['enderman'], t0, 5); end();
    expect(owner.isHeadCombatActive(bot, t0 + 5_000)).toBe(true);
    bot.entities[10] = mob(10, 'piglin_brute', 5);
    expect(owner.isHeadCombatActive(bot, t0 + 5_100)).toBe(false);
    expect(owner.headFightsKind(bot, 'enderman', t0 + 5_000)).toBe(true);
    expect(owner.headFightsKind(bot, 'piglin_brute', t0 + 5_000)).toBe(false);
    expect(owner.isHeadCombatActive(bot, t0 + 25_000)).toBe(false);                             // the grace is over
    // The 16-metre grace of the named target still decides (the target far off: no hold).
    delete bot.entities[10]; bot.entities[5].position = new Vec3(40, 64, 0.5);
    expect(owner.isHeadCombatActive(bot, t0 + 5_200)).toBe(false);
  });
  it('through the reflex entrance: three piglins and a brute come on an enderman hunt: the body strikes the piglins (not the enderman), and flees when the fall of health says so', async () => {
    const enderman = mob(5, 'enderman', 7, 3);
    const crowd = [mob(10, 'piglin', 2.6, 0.5), mob(11, 'piglin', 4.0, 1.5), mob(12, 'piglin', 4.0, -0.5), mob(13, 'piglin_brute', 6, 0.5)];
    const { bot, handlers } = fixture([enderman, ...crowd], { items: [IRON_SWORD] });
    owner.markHeadCombat(bot, 'fight', ['enderman'], Date.now(), 5);
    bot.emit('physicsTick');
    await idle(200);
    // Held before the review: nothing at all. Now the reflexes run: the ledger carries the engagement rule's word for the piglins, and the enderman is not among them.
    const told = entries(bot).filter(entry => ['melee', 'melee_none', 'flee'].includes(entry.kind));
    expect(told.length).toBeGreaterThan(0);
    expect(told.some(entry => /enderman/u.test(entry.detail) && entry.kind !== 'flee')).toBe(false);
    expect(bot.attack.mock.calls.every(([target]: [any]) => target.id !== 5)).toBe(true);
    // The fall of health of the record (blows of 3.7): the flee runs at 9.3, over the fixed 8.
    // (the body reads its health at every tick, 50 ms apart; the test reads it the same way at each step)
    for (const [by, health] of [[10, 16.3], [11, 12.6], [10, 9.3]] as Array<[number, number]>) { struck(bot, handlers, by, health); floor.fleeHealthLimit(bot); bot.emit('physicsTick'); await idle(60); }
    await idle(250);
    // The line rose with the fall (over 8), and the reflexes acted on the piglins at 9.3 (a blow back or a step away: the body was not held), none of it on the enderman.
    expect(floor.fleeHealthLimit(bot)).toBeGreaterThan(8);
    await vi.waitFor(() => expect(entries(bot).some(entry => (entry.kind === 'melee' || entry.kind === 'flee') && /piglin/u.test(entry.detail) && /体力(9.3|1[0-6])/u.test(entry.detail))).toBe(true), { timeout: 3000, interval: 20 });
    expect(entries(bot).some(entry => /enderman/u.test(entry.detail) && entry.kind === 'melee')).toBe(false);
  });
  it('through the reflex entrance: only the named enderman near: nothing is struck by the reflexes (the hunt\'s hand strikes it); without the mark it would be', async () => {
    const angry = (id: number) => mob(id, 'enderman', 2.6, 0.5, { metadata: [0, 0, true] });
    const make = () => { const f = fixture([angry(5)], { items: [IRON_SWORD] }); f.bot.registry.entitiesByName.enderman = { type: 'hostile', metadataKeys: ['a', 'b', 'creepy'] }; return f; };
    const held = make();
    owner.markHeadCombat(held.bot, 'fight', ['enderman'], Date.now(), 5);
    held.bot.emit('physicsTick'); await idle(250);
    expect(held.bot.attack).not.toHaveBeenCalled();
    const free = make();
    free.bot.emit('physicsTick'); await idle(250);
    expect(entries(free.bot).length).toBeGreaterThan(0);
  });
  it('the switch MINEBOT_HEAD_COMBAT_OWNER=off still turns it all off', () => {
    const { bot } = fixture([mob(5, 'enderman', 6)]);
    owner.markHeadCombat(bot, 'fight', ['enderman'], Date.now(), 5);
    process.env.MINEBOT_HEAD_COMBAT_OWNER = 'off';
    expect(owner.isHeadCombatActive(bot, nowAt())).toBe(false);
    expect(owner.headFightsKind(bot, 'enderman')).toBe(false);
  });
});

describe('F1: only a silverfish spawner is broken (a blaze spawner\'s rods are what the Nether run needs)', () => {
  const SPAWNER = { x: 0, y: 64, z: 5 };
  const withKind = (id: string | null, dimension = 'overworld') => {
    const { bot } = fixture([], { dimension, items: [PICK], world: (x, y, z) => (x === SPAWNER.x && y === SPAWNER.y && z === SPAWNER.z ? 'spawner' : y <= 63 ? 'stone_bricks' : null) });
    const base = bot.blockAt;
    bot.blockAt = (p: Vec3) => {
      const block = base(p);
      return block.name === 'spawner' && id ? { ...block, blockEntity: { SpawnData: { entity: { id: `minecraft:${id}` } } } } : block;
    };
    return bot;
  };
  it('reads the kind: silverfish, another, or unknown', () => {
    expect(spawnerSpawns(withKind('silverfish'), SPAWNER)).toBe('silverfish');
    expect(spawnerSpawns(withKind('blaze', 'the_nether'), SPAWNER)).toBe('other');
    expect(spawnerSpawns(withKind(null), SPAWNER)).toBe('unknown');
  });
  it('`break_spawner` with `at` on a blaze spawner is refused with the reason, and nothing is dug; a silverfish one goes on', async () => {
    scan.frames = [{ x: 3, y: 64, z: 0 }];
    const blaze = withKind('blaze', 'the_nether');
    const refused = await breakSpawner({ bot: blaze, stop: new AbortController().signal, deadline: Date.now() + 5000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as never, { at: SPAWNER });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe('not_silverfish');
    expect(refused.text).toMatch(/ブレイズロッド/u);
    expect(hands.digs).toBe(0);
    // Even in the overworld with a frame near, a blaze kind that can be read is refused.
    const blazeHere = await breakSpawner({ bot: withKind('blaze'), stop: new AbortController().signal, deadline: Date.now() + 5000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as never, { at: SPAWNER });
    expect(blazeHere.reason).toBe('not_silverfish');
    expect(hands.digs).toBe(0);
  });
  it('seconds out of 1 to 6 turn nothing back (the hand holds the dig to that); two cells do', () => {
    for (const seconds of [undefined, 1, 6, 8, 30, 0]) expect(handProblem({ do: 'break_spawner', ...(seconds === undefined ? {} : { seconds }), at: [{ x: 1, y: 2, z: 3 }] }), String(seconds)).toBeNull();
    expect(handProblem({ do: 'break_spawner', at: [{ x: 1, y: 2, z: 3 }, { x: 2, y: 2, z: 3 }] })).toMatch(/マス 1 つ/u);
  });
  it('a kind that cannot be read: only in the overworld with a portal frame within 24 m', () => {
    scan.frames = [{ x: 3, y: 64, z: 0 }];
    expect(mayBreakSpawner(withKind(null), SPAWNER)).toBe(true);
    expect(mayBreakSpawner(withKind(null, 'the_nether'), SPAWNER)).toBe(false);
    scan.frames = [];
    expect(mayBreakSpawner(withKind(null), SPAWNER)).toBe(false);
    expect(mayBreakSpawner(withKind('silverfish'), SPAWNER)).toBe(true);
  });
  it('L2: a cell that is not a spawner, or cannot be read, is not "already broken"', async () => {
    scan.frames = [{ x: 3, y: 64, z: 0 }];
    const bot = withKind('silverfish');
    const ctx = { bot, stop: new AbortController().signal, deadline: Date.now() + 5000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as never;
    const stone = await breakSpawner(ctx, { at: { x: 1, y: 63, z: 1 } });
    expect(stone.ok).toBe(false); expect(stone.reason).toBe('not_a_spawner');
    const unloaded = withKind('silverfish'); const read = unloaded.blockAt; unloaded.blockAt = (p: Vec3) => (p.floored().z === SPAWNER.z ? null : read(p));
    const gone = await breakSpawner({ ...(ctx as object), bot: unloaded } as never, { at: SPAWNER });
    expect(gone.ok).toBe(false); expect(gone.reason).toBe('not_loaded');
  });
  it('L1: bare hands (about 7.5 s) are not a start by itself; a pickaxe is', () => {
    scan.frames = [{ x: 3, y: 64, z: 0 }]; scan.spawner = SPAWNER;
    const bot = withKind('silverfish');
    const digs = (seconds: number) => { const base = bot.blockAt; bot.blockAt = (p: Vec3) => { const block = base(p); return block.name === 'spawner' ? { ...block, digTime: () => seconds * 1000 } : block; }; };
    digs(1.25);
    expect(breakWanted(bot, 8)).not.toBeNull();
    digs(7.5);
    expect(breakWanted(bot, 8)).toBeNull();
    void silverfishSpawnerNear;
  });
});

describe('F2: the body breaks above the flee\'s line and gives way to other enemies, without giving up', () => {
  const SPAWNER = { x: 0, y: 64, z: 5 };
  const frames = [{ x: 3, y: 64, z: 0 }, { x: 4, y: 64, z: 0 }];
  const room = (enemies: any[], health = 20) => {
    const f = fixture(enemies, { items: [PICK], health, world: (x, y, z) => (x === SPAWNER.x && y === SPAWNER.y && z === SPAWNER.z ? 'spawner' : y <= 63 ? 'stone_bricks' : null) });
    const base = f.bot.blockAt;
    f.bot.blockAt = (p: Vec3) => { const block = base(p); return block.name === 'spawner' ? { ...block, blockEntity: { SpawnData: { entity: { id: 'minecraft:silverfish' } } } } : block; };
    return f;
  };
  it('after a fall of health the flee\'s line rises: at 11 with a line of 12 the break does not start; the hold ends there too', async () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const { bot, handlers } = room([mob(30, 'zombie', 9)], 20);
    floor.fleeHealthLimit(bot);
    for (const health of [16.3, 12.6, 9.3]) { struck(bot, handlers, 30, health); floor.fleeHealthLimit(bot); }
    bot.health = 11;
    expect(floor.fleeHealthLimit(bot)).toBeGreaterThan(8);
    bot.entities = {};
    bot.emit('physicsTick'); await idle(150);
    expect(entries(bot).filter(entry => entry.kind === 'spawner')).toHaveLength(0);
    bot.actHandNow = 'break-spawner'; bot.spawnerHandAt = Date.now();
    expect(floor.layingNow(bot)).toBe(false);
  });
  it('another kind of enemy near, or one that has struck: the break does not start and the hold ends; the room\'s own silverfish do not count', () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const calm = room([mob(31, 'silverfish', 2)]);
    calm.bot.actHandNow = 'break-spawner'; calm.bot.spawnerHandAt = Date.now();
    expect(floor.layingNow(calm.bot)).toBe(true);
    expect(breakWanted(calm.bot, 8)).not.toBeNull();
    const zombie = room([mob(32, 'zombie', 5)]);
    zombie.bot.actHandNow = 'break-spawner'; zombie.bot.spawnerHandAt = Date.now();
    expect(floor.layingNow(zombie.bot)).toBe(false);
    expect(breakWanted(zombie.bot, 8)).toBeNull();
    const far = room([mob(33, 'skeleton', 14)]);
    far.bot.actHandNow = 'break-spawner'; far.bot.spawnerHandAt = Date.now();
    expect(floor.layingNow(far.bot)).toBe(true);
    struck(far.bot, far.handlers, 33, 16);
    expect(floor.layingNow(far.bot)).toBe(false);
  });
  it('pushed beside lava, the hold ends and the reflexes have the body (11/30 review)', () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const { bot } = room([mob(34, 'silverfish', 2)]);
    bot.actHandNow = 'break-spawner'; bot.spawnerHandAt = Date.now();
    expect(floor.layingNow(bot)).toBe(true);
    const feet = bot.entity.position.floored(), base = bot.blockAt;
    bot.blockAt = (p: Vec3) => (p.floored().equals(feet.offset(1, -1, 0)) ? { ...base(p), name: 'lava', boundingBox: 'empty', shapes: [] } : base(p));
    expect(floor.layingNow(bot)).toBe(false);
  });
  it('L3: a death clears the tries and the waits', async () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const { bot } = room([]);
    bot.emit('physicsTick'); await idle(400);
    expect(bot.floorReflexes.spawner).toBeDefined();
    bot.floorReflexes.spawner.giveUps = 2; bot.floorReflexes.spawner.nextAt = Date.now() + 600_000;
    bot.emit('death');
    expect(bot.floorReflexes.spawner).toBeUndefined();
  });
});

describe('F3: health that fell for a reason that is not a fight does not lift the flee\'s line', () => {
  const near = () => ({ 2: mob(2, 'zombie', 3.5) });
  const body = (extra: Record<string, unknown> = {}) => {
    const { bot, handlers } = fixture([]);
    Object.assign(bot, extra);
    return { bot, handlers };
  };
  it('a fall of 9 with nobody near, the body\'s own bed blast, fire and lava: the line stays 8; the blows of a creature, or an unnamed fall with an enemy near, count', () => {
    const t = 5_000_000;
    // Nobody near, no record (a fall reads 'environment'): not a fight.
    const fall = body();
    trail.noteHealth(fall.bot, t); fall.bot.health = 11; fall.bot.emit('health');
    expect(trail.dynamicFleeHealth(fall.bot, t + 100)).toBe(8);
    // The record says it was the body's own bed: the same.
    const bed = body();
    trail.noteHealth(bed.bot, t); bed.handlers.damage_event({ entityId: 1, sourceCauseId: 0, sourceDirectId: 0 });
    bed.bot.health = 11; bed.bot.emit('health');
    // (the record names an unnamed hit by what the body's state says; with an enemy in sight this reads 'environment', so ask for the blast's own mark)
    expect(trail.dynamicFleeHealth(bed.bot, t + 100)).toBe(8);
    // A creature struck: counts.
    const hit = body({ entities: { 20: mob(20, 'piglin', 6) } });
    trail.noteHealth(hit.bot, t); hit.bot.entity.position = new Vec3(0.5, 64, 0.5);
    struck(hit.bot, hit.handlers, 20, 11);
    expect(trail.dynamicFleeHealth(hit.bot, t + 100)).toBeGreaterThan(8);
    // An unnamed fall with an enemy within 8 m: counts.
    const withEnemy = body({ entities: near() });
    trail.noteHealth(withEnemy.bot, t); withEnemy.bot.health = 11; withEnemy.bot.emit('health');
    expect(trail.dynamicFleeHealth(withEnemy.bot, t + 100)).toBeGreaterThan(8);
  });
  it('the End: the body\'s own bed blast with the dragon near does not lift the line, and the bed hand is not cut by a flee (through the reflex entrance)', async () => {
    const { bot, handlers } = fixture([mob(40, 'ender_dragon', 5, 0.5, { type: 'hostile' })], { dimension: 'the_end', items: [IRON_SWORD] });
    const { noteOwnBedBlast } = await import('../../src/services/minebot/utils/hitRecord.js');
    bot.actHandNow = 'bed_burst';
    for (const health of [20, 11.2, 20, 10.5]) {
      handlers.damage_event({ entityId: 1, sourceCauseId: 0, sourceDirectId: 0 });
      noteOwnBedBlast(bot, 8);
      bot.health = health; bot.emit('health'); bot.emit('physicsTick'); await idle(60);
    }
    expect(trail.dynamicFleeHealth(bot, Date.now())).toBe(8);
    expect(bot.floorReflexes.engagements.flee ?? 0).toBe(0);
  });
});

describe('F4: a blow waits the wait of the weapon in the hand, and a swap starts it again', () => {
  const io = (bot: any) => {
    const log = { waits: [] as number[], attacks: 0, equips: [] as string[] };
    return { log, io: {
      equip: async (item: any) => { log.equips.push(item.name); bot.heldItem = item; },
      delay: async (ms: number) => { log.waits.push(ms); }, attack: () => { log.attacks++; },
    } };
  };
  it('the Nether: the sword in hand and a stone axe carried: the swap to the axe waits the axe\'s 1.27 s (not the sword\'s 0.65 s), and so does the next blow', async () => {
    const target = mob(5, 'blaze', 3);
    const { bot } = fixture([target], { dimension: 'the_nether', items: [IRON_SWORD, STONE_AXE], held: IRON_SWORD });
    const { log, io: hooks } = io(bot);
    const held = await floor.strikeReady(bot, bot, IRON_SWORD as never, target as never, hooks);
    expect(held).toBe('stone_axe');
    expect(log.equips).toEqual(['stone_axe']);
    expect(log.waits[0]).toBeGreaterThan(1000);
    expect(log.waits[0]).toBeLessThanOrEqual(floor.SWING_WAIT_CAP_MS);
    const before = Date.now();
    await floor.strikeReady(bot, bot, IRON_SWORD as never, target as never, hooks);
    expect(log.equips).toEqual(['stone_axe']);                                                   // no swap back and forth
    expect(log.waits[1]).toBeGreaterThan(1000);
    expect(floor.blowReadyAt(bot, 'stone_axe')).toBeGreaterThanOrEqual(before + 1200);
  });
  it('the overworld: a calm piglin near the target turns the sword into the axe; once it is gone the axe stays for SWAP_HOLD_MS (no swap each tick), then the sword returns', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    const target = mob(5, 'zombie', 3), piglin = mob(6, 'piglin', 5);
    const { bot } = fixture([target, piglin], { items: [IRON_SWORD, STONE_AXE], held: IRON_SWORD });
    bot.inventory.slots[5] = gold;
    const { log, io: hooks } = io(bot);
    await floor.strikeReady(bot, bot, IRON_SWORD as never, target as never, hooks);
    expect(log.equips).toEqual(['stone_axe']);
    delete bot.entities[6];                                                                      // the piglin walks off
    vi.setSystemTime(Date.now() + 1500);
    await floor.strikeReady(bot, bot, IRON_SWORD as never, target as never, hooks);
    expect(log.equips).toEqual(['stone_axe']);                                                   // held: not swapped back yet
    vi.setSystemTime(Date.now() + floor.SWAP_HOLD_MS);
    await floor.strikeReady(bot, bot, IRON_SWORD as never, target as never, hooks);
    expect(log.equips).toEqual(['stone_axe', 'iron_sword']);
  });
  it('the clock is the native body\'s: a motor port made again for the next hand reads the same one', async () => {
    const target = mob(5, 'zombie', 2.5);
    const { bot } = fixture([target], { dimension: 'the_nether', items: [IRON_SWORD, STONE_AXE], held: IRON_SWORD });
    const first = createMotorPort(bot), second = createMotorPort(bot);
    expect(first).not.toBe(second);
    const ctx = (port: any) => ({ bot: port, stop: new AbortController().signal, deadline: Date.now() + 5000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as never);
    vi.useFakeTimers();
    const done = strikeSweepFree(ctx(first), target as never);
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    vi.useRealTimers();
    // The swap and the blow were noted on the native body, whichever port made them.
    expect(floor.blowReadyAt(bot, 'stone_axe')).toBeGreaterThan(Date.now());
    expect(bot.attack).toHaveBeenCalled();
  });
  it('kill seconds by weapon (the table of the report): the axe is slower per blow and fewer blows; the sword in hand is no better than the axe against the Nether\'s mobs at this wait', () => {
    const seconds = (weapon: string, mobName: string) => fightOdds({ health: 20, armourPoints: 0, weapon, enemies: [{ name: mobName }] }).killSeconds;
    for (const mobName of ['blaze', 'piglin', 'hoglin']) {
      const sword = seconds('iron_sword', mobName), axe = seconds('stone_axe', mobName), ironAxe = seconds('iron_axe', mobName);
      expect(sword).toBeGreaterThan(0); expect(axe).toBeGreaterThan(0);
      expect(ironAxe).toBeLessThanOrEqual(axe);
    }
    expect(blowOf('stone_axe').wait).toBeGreaterThan(blowOf('iron_sword').wait);
    // The odds use the weapon that is swung: a blaze at 14 health in the Nether with a stone axe carried is counted with the axe (a loss of about 10.5: not winnable); the overworld with the sword is.
    const blaze = mob(5, 'blaze', 3);
    const nether = fixture([blaze], { dimension: 'the_nether', items: [IRON_SWORD, STONE_AXE], held: IRON_SWORD, health: 14 }).bot;
    const overworld = fixture([blaze], { items: [IRON_SWORD, STONE_AXE], held: IRON_SWORD, health: 14 }).bot;
    expect(floor.losingFight(nether, [{ entity: blaze as never, distance: 3 }])).toMatch(/勝てない/u);
    expect(floor.losingFight(overworld, [{ entity: blaze as never, distance: 3 }])).toBe('');
  });
});

describe('F5: "cannot be won" is no strike only when the body can run; with no way out it strikes first', () => {
  const hoglins = () => [mob(10, 'hoglin', 2.6, 0.5, { health: 40 }), mob(11, 'hoglin', 2.6, 1.5, { health: 40 })];
  it('open ground: the hoglins are not struck first (13 health, a stone sword): the ledger says why', async () => {
    const { bot } = fixture(hoglins(), { items: [STONE_SWORD], health: 13 });
    bot.emit('physicsTick'); await idle(250);
    expect(bot.attack).not.toHaveBeenCalled();
    expect(entries(bot).some(entry => /勝てない見込み/u.test(entry.detail))).toBe(true);
  });
  it('the flee was just refused (no safe way to run): the same enemies are struck first, as before', async () => {
    const { bot } = fixture(hoglins(), { items: [STONE_SWORD], health: 13 });
    bot.floorReflexes.fleeRefusedUntil = Date.now() + 5000;
    bot.emit('physicsTick'); await idle(300);
    expect(bot.attack).toHaveBeenCalled();
  });
});

describe('F6: the walk for drops is let go of for a lost fight or the flee\'s line, and only then', () => {
  it('the shoot\'s death (three piglins and a brute near the drops) is let go; one zombie, health 14, a point lost: the pearl is picked up', () => {
    const piglin = (id: number, x: number, z: number) => mob(id, 'piglin', x, z);
    const { bot: crowd } = fixture([piglin(2, 5, 0.5), piglin(3, 6, 1.5), piglin(4, 6, -0.5), mob(5, 'piglin_brute', 7, 0.5)], { items: [IRON_SWORD] });
    expect(dropDangerWhy(crowd as never, 20)).toMatch(/勝てない/u);
    const { bot: one } = fixture([mob(6, 'zombie', 5)], { items: [IRON_SWORD], health: 14 });
    expect(dropDangerWhy(one as never, 14)).toBeNull();
    const { bot: lost } = fixture([], { items: [IRON_SWORD], health: 17 });
    expect(dropDangerWhy(lost as never, 20)).toBeNull();
    const { bot: line } = fixture([mob(6, 'zombie', 5)], { items: [IRON_SWORD], health: 8 });
    expect(dropDangerWhy(line as never, 20)).toMatch(/逃げ始める線/u);
  });
});

describe('L5: no sprint, no sweep: a hungry body strikes in the air; the bystanders spared include an enderman that is not angry and a spider by day', () => {
  it('food 6 or less: the jump key, not the sprint key, is held for the blow', async () => {
    const { bot } = fixture([], { food: 5 });
    await floor.sweepWithout(bot, true, () => undefined);
    expect(bot.setControlState).toHaveBeenCalledWith('jump', true);
    expect(bot.setControlState).not.toHaveBeenCalledWith('sprint', true);
    const fed = fixture([], { food: 20 });
    await floor.sweepWithout(fed.bot, true, () => undefined);
    expect(fed.bot.setControlState).toHaveBeenCalledWith('sprint', true);
  });
  it('an enderman that is not angry and a spider in daylight are spared near the target; an angry enderman, a spider at night and the target itself are not', () => {
    const target = mob(5, 'zombie', 3);
    const calm = fixture([target, mob(6, 'enderman', 5)]).bot;
    expect(floor.calmNear(calm, target as never)).toEqual(['enderman']);
    const angryEnder = fixture([target, mob(6, 'enderman', 5, 0.5, { metadata: [0, 0, true] })]).bot;
    angryEnder.registry.entitiesByName.enderman = { type: 'hostile', metadataKeys: ['a', 'b', 'creepy'] };
    expect(floor.calmNear(angryEnder, target as never)).toEqual([]);
    const day = fixture([target, mob(7, 'spider', 5)]).bot; day.time = { isDay: true };
    expect(floor.calmNear(day, target as never)).toEqual(['spider']);
    day.time = { isDay: false };
    expect(floor.calmNear(day, target as never)).toEqual([]);
    // The hunted enderman itself is not a bystander: the blow at it is the blow it always was.
    const ender = mob(8, 'enderman', 4);
    expect(floor.calmNear(fixture([ender]).bot, ender as never)).toEqual([]);
  });
});

describe('the flee\'s line through the reflex entrance (the case llmcR9Body no longer shows)', () => {
  it('one blow of 6.5 (15.5 to 9) among three zombies: the flee runs at 9 (the line is 10 after it), not only at 8 or less', async () => {
    const crowd = [mob(10, 'zombie', 2.6, 0.5), mob(11, 'zombie', 3.0, 1.5), mob(12, 'zombie', 3.0, -0.5)];
    const { bot, handlers } = fixture(crowd, { items: [IRON_SWORD], health: 15.5 });
    floor.fleeHealthLimit(bot);
    bot.emit('physicsTick'); await idle(50);
    struck(bot, handlers, 10, 9);
    floor.fleeHealthLimit(bot);
    bot.emit('physicsTick'); await idle(300);
    expect(bot.floorReflexes.engagements.flee ?? 0).toBeGreaterThan(0);   // a flee episode began (its ledger line is written when it ends)
  });
  it('the same blow with no creature near and no record of a creature (a fall): the line stays 8 and nothing flees', async () => {
    const { bot } = fixture([], { items: [IRON_SWORD], health: 15.5 });
    bot.emit('physicsTick'); await idle(50);
    bot.health = 9; bot.emit('health');
    bot.emit('physicsTick'); await idle(200);
    expect(floor.fleeHealthLimit(bot)).toBe(8);
    expect(bot.floorReflexes.engagements.flee ?? 0).toBe(0);
  });
});
