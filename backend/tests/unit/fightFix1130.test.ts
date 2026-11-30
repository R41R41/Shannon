import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 11/30: the fixes for the 11/29 End run's three deaths and the portal room's spawner. The scenes are the record's (coordinates moved to small numbers):
// death 1 (piglins angered by a sword's sweep, a 2.8 s walk for drops), death 2 (two hoglins, a stone sword, 13 health), death 3 (silverfish pushing the body
// off the ring of lava), and the six tries at the spawner.
const scan = vi.hoisted(() => ({ spawner: null as null | { x: number; y: number; z: number }, frames: [] as Array<{ x: number; y: number; z: number }>, lit: false }));
vi.mock('../../src/services/minebot/utils/loadedBlockScan.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/loadedBlockScan.js')>();
  return { ...actual, scanLoadedBlocks: vi.fn((_bot: unknown, names: Iterable<string>, options: { maxDistance?: number } = {}) => {
    const wanted = new Set(names), hits: Array<{ name: string; position: Vec3; distance: number }> = [];
    if (wanted.has('spawner') && scan.spawner) hits.push({ name: 'spawner', position: new Vec3(scan.spawner.x, scan.spawner.y, scan.spawner.z), distance: 3 });
    if (wanted.has('end_portal') && scan.lit) hits.push({ name: 'end_portal', position: new Vec3(2, 64, 2), distance: 4 });
    if (wanted.has('end_portal_frame')) for (const frame of scan.frames) hits.push({ name: 'end_portal_frame', position: new Vec3(frame.x, frame.y, frame.z), distance: 5 });
    return { hits: hits.filter(hit => hit.distance <= (options.maxDistance ?? Infinity)), columns: 1, reachMetres: 20, sectionsScanned: 1 };
  }) };
});
const walkMock = vi.hoisted(() => ({ calls: [] as Array<{ path?: Array<{ x: number; y: number; z: number }> }> }));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({ walk: vi.fn(async (_ctx: unknown, args: { path?: Array<{ x: number; y: number; z: number }> }) => { walkMock.calls.push(args); return { ok: true, text: 'walked' }; }) }));
const digMock = vi.hoisted(() => ({ onDig: null as null | (() => void) }));
vi.mock('../../src/services/minebot/utils/primitives/dig.js', () => ({ dig: vi.fn(async () => { digMock.onDig?.(); return { ok: true, text: 'dug' }; }) }));

const { sweepFreeWeapon, sweepStillThreatens, sweepWithout, calmPiglinNear, SWEEP_GUARD_M, layingNow, SPAWNER_HOLD_MS, engageRead, meleeChoice, bestMeleeWeapon } = await import('../../src/services/minebot/utils/floorReflexes.js');
const { dynamicFleeHealth, fleeLimitFromLoss, FLEE_FLOOR, FLEE_CEILING } = await import('../../src/services/minebot/utils/healthTrail.js');
const { fightOdds, blowOf } = await import('../../src/services/minebot/combat/fightOdds.js');
const { damageAtDifficulty, getMobProfile } = await import('../../src/services/minebot/combat/MobProfiles.js');
const { dropDangerWhy, leftDropsWords, rememberLeftDrops, leftDropsOf, roofedAt } = await import('../../src/services/minebot/execution/dropDanger.js');
const { planStand, breakWanted, pushedToLava, silverfishSpawnerNear } = await import('../../src/services/minebot/utils/spawnerBreak.js');
const { breakSpawner } = await import('../../src/services/minebot/utils/primitives/breakSpawner.js');
const { createMotorPort } = await import('../../src/services/minebot/execution/ActionExecution.js');

const IRON_SWORD = { name: 'iron_sword', type: 1, count: 1 }, STONE_SWORD = { name: 'stone_sword', type: 2, count: 1 };
const STONE_AXE = { name: 'stone_axe', type: 3, count: 1 }, WOODEN_AXE = { name: 'wooden_axe', type: 4, count: 1 }, PICK = { name: 'iron_pickaxe', type: 5, count: 1 };

type Cell = { name: string; boundingBox: string };
const SOLID = (name: string): Cell => ({ name, boundingBox: 'block' }), AIR: Cell = { name: 'air', boundingBox: 'empty' };
const creature = (id: number, name: string, at: Vec3, extra: Record<string, unknown> = {}) => ({ id, name, type: 'hostile', position: at, height: 1.8, width: 0.6, metadata: [] as unknown[], ...extra });

/** A body with a block reader over `world(x, y, z)` (a name; air where it returns null). */
function body(options: { dimension?: string; items?: any[]; mobs?: any[]; health?: number; at?: Vec3; world?: (x: number, y: number, z: number) => string | null; difficulty?: string; held?: any } = {}): any {
  const entities: Record<string, any> = {};
  for (const mob of options.mobs ?? []) entities[mob.id] = mob;
  const world = options.world ?? ((_x, y) => (y <= 63 ? 'stone' : null));
  return {
    health: options.health ?? 20, food: 20, game: { dimension: options.dimension ?? 'overworld', difficulty: options.difficulty ?? 'normal' }, heldItem: options.held ?? null,
    entity: { id: 1, name: 'player', position: options.at ?? new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0, pitch: 0, velocity: new Vec3(0, 0, 0) }, entities,
    registry: { entitiesByName: { zombie: { type: 'hostile' }, hoglin: { type: 'hostile' }, silverfish: { type: 'hostile' }, zombified_piglin: { type: 'hostile' }, piglin: { type: 'hostile' }, enderman: { type: 'hostile' } }, blocksByName: {}, items: {} },
    world: {}, inventory: { items: () => options.items ?? [], slots: new Array(46).fill(null) },
    blockAt: (position: Vec3) => {
      const at = position.floored(), name = world(at.x, at.y, at.z);
      return { ...(name ? SOLID(name) : AIR), position: at };
    },
    setControlState: vi.fn(), getControlState: vi.fn(() => false), look: vi.fn(), lookAt: vi.fn(async () => undefined), equip: vi.fn(), on: vi.fn(),
  };
}
afterEach(() => { scan.spawner = null; scan.frames = []; walkMock.calls = []; digMock.onDig = null; vi.useRealTimers(); });

describe('A1: a weapon that does not sweep (death 1: the sweep at an enderman angered the piglins round it)', () => {
  // The record: 17:04:44 and 17:04:45, an iron sword's blows at an enderman, piglins about it; a stone axe was carried.
  const enderman = creature(5, 'enderman', new Vec3(2.5, 64, 0.5));
  const piglinAt = (id: number, at: Vec3, name = 'piglin') => creature(id, name, at);
  it('the Nether: an axe of stone or better is the weapon, even with no piglin in sight', () => {
    const bot = body({ dimension: 'the_nether', mobs: [enderman] });
    expect(sweepFreeWeapon(bot, IRON_SWORD, [IRON_SWORD, STONE_AXE], enderman as never)?.name).toBe('stone_axe');
    // A wooden axe is a weaker blow than the sword: not the base.
    expect(sweepFreeWeapon(bot, IRON_SWORD, [IRON_SWORD, WOODEN_AXE], enderman as never)?.name).toBe('iron_sword');
  });
  it('the overworld: the sword, unless a calm creature of any piglin kind (or a golem, a wolf ...) is near the TARGET', () => {
    const calm = body({ mobs: [enderman] });
    expect(sweepFreeWeapon(calm, IRON_SWORD, [IRON_SWORD, STONE_AXE], enderman as never)?.name).toBe('iron_sword');
    for (const name of ['piglin', 'piglin_brute', 'zombified_piglin', 'iron_golem', 'wolf']) {
      const bot = body({ mobs: [enderman, piglinAt(6, new Vec3(5.0, 64, 0.5), name)] });
      expect(calmPiglinNear(bot, enderman as never)).toBe(true);
      expect(sweepFreeWeapon(bot, IRON_SWORD, [IRON_SWORD, STONE_AXE], enderman as never)?.name).toBe('stone_axe');
    }
  });
  it('distance is from the target, not the body: a piglin 7 m from the body but 2.5 m from the target counts; one near the body but 9 m from the target does not', () => {
    const farFromBody = body({ at: new Vec3(-4.5, 64, 0.5), mobs: [enderman, piglinAt(6, new Vec3(5.0, 64, 0.5))] });
    expect(calmPiglinNear(farFromBody, enderman as never)).toBe(true);
    const nearBody = body({ at: new Vec3(11.5, 64, 0.5), mobs: [enderman, piglinAt(6, new Vec3(11.0, 64, 0.5))] });
    expect(calmPiglinNear(nearBody, enderman as never)).toBe(false);
    expect(SWEEP_GUARD_M).toBe(4);
  });
  it('17:04:45: the piglin came from 2.2 m to 1.1 m in 0.55 s; the weapon is read again at the swing, so a piglin that came inside the guard turns the sword into the axe', () => {
    const bot = body({ mobs: [enderman, piglinAt(6, new Vec3(2.5 + 5.0, 64, 0.5))] });
    expect(sweepFreeWeapon(bot, IRON_SWORD, [IRON_SWORD, STONE_AXE], enderman as never)?.name).toBe('iron_sword');
    (bot.entities[6] as any).position = new Vec3(2.5 + 1.1, 64, 0.5);
    expect(sweepFreeWeapon(bot, IRON_SWORD, [IRON_SWORD, STONE_AXE], enderman as never)?.name).toBe('stone_axe');
  });
  it('with no axe the sword is kept, and the blow is struck sprinting (the game does not sweep a sprinting blow); a pickaxe is no swap', async () => {
    const bot = body({ mobs: [enderman, piglinAt(6, new Vec3(4.5, 64, 0.5))] });
    expect(sweepFreeWeapon(bot, IRON_SWORD, [IRON_SWORD, PICK], enderman as never)?.name).toBe('iron_sword');
    expect(sweepStillThreatens(bot, IRON_SWORD, enderman as never)).toBe(true);
    expect(sweepStillThreatens(bot, STONE_AXE, enderman as never)).toBe(false);
    const order: string[] = [];
    bot.setControlState = vi.fn((key: string, value: boolean) => order.push(`${key}:${value}`));
    await sweepWithout(bot, true, () => order.push('attack'));
    expect(order).toEqual(['sprint:true', 'attack', 'sprint:false']);
    const plain: string[] = [];
    await sweepWithout(bot, false, () => plain.push('attack'));
    expect(plain).toEqual(['attack']);
  });
  it('bestMeleeWeapon is unchanged: a sword before an axe', () => {
    expect(bestMeleeWeapon([STONE_AXE, IRON_SWORD] as never)?.name).toBe('iron_sword');
  });
});

describe('A2: a walk for drops is let go of when it costs health (death 1: 2.8 s, three blows of 3.7, no reflex)', () => {
  const zombie = (id: number, at: Vec3) => creature(id, 'zombie', at);
  // 11/30, the fight review (F6): let go for a fight that cannot be won or a health at the flee's line, not for one beatable enemy, a point of health lost, or a health merely under 15.
  it('a lost fight or the flee line: let go; one beatable enemy, a point lost, health 14: not', () => {
    const piglin = (id: number, at: Vec3) => creature(id, 'piglin', at);
    expect(dropDangerWhy(body({ health: 20 }), 20)).toBeNull();
    expect(dropDangerWhy(body({ health: 16.3, items: [IRON_SWORD] }), 20)).toBeNull();                       // a point (or three) lost, nobody near
    expect(dropDangerWhy(body({ health: 14, items: [IRON_SWORD], mobs: [zombie(2, new Vec3(5, 64, 0.5))] }), 14)).toBeNull();   // one zombie, beatable: the pearl is picked up
    expect(dropDangerWhy(body({ health: 20, items: [IRON_SWORD], mobs: [zombie(2, new Vec3(30, 64, 0.5))] }), 20)).toBeNull();
    expect(dropDangerWhy(body({ health: 8, items: [IRON_SWORD], mobs: [zombie(2, new Vec3(5, 64, 0.5))] }), 20)).toMatch(/逃げ始める線（\d+）以下で、敵が 1 体近い/u);
    expect(dropDangerWhy(body({ health: 4, items: [IRON_SWORD] }), 20)).toBeNull();                          // low with nobody about: the meat that gives the health back is picked up
    // The 11/29 scene: three piglins and a brute near the drops of an enderman: let go.
    const crowd = body({ health: 20, items: [IRON_SWORD], mobs: [piglin(2, new Vec3(5, 64, 0.5)), piglin(3, new Vec3(6, 64, 1.5)), piglin(4, new Vec3(6, 64, -0.5)), creature(5, 'piglin_brute', new Vec3(7, 64, 0.5))] });
    expect(dropDangerWhy(crowd, 20)).toMatch(/勝てない/u);
    // Bare hands against two zombies: not winnable.
    expect(dropDangerWhy(body({ health: 20, mobs: [zombie(2, new Vec3(5, 64, 0.5)), zombie(3, new Vec3(6, 64, 0.5))] }), 20)).toMatch(/勝てない/u);
  });
  it('what was left is remembered with the places and the reason, and said in the dig result', () => {
    const bot = body();
    rememberLeftDrops(bot, '2 体の敵に狙われている', [{ x: 3, y: 64, z: 1, name: 'ender_pearl' }]);
    const held = leftDropsOf(bot)!;
    expect(held.drops).toHaveLength(1);
    expect(leftDropsWords(held)).toMatch(/ender_pearl \(3,64,1\)/u);
    expect(leftDropsWords(held)).toMatch(/落ち着いてから/u);
    expect(leftDropsOf(bot, -1)).toBeNull();
  });
  it('what was left by one command is still there for the next (each has a port of its own)', () => {
    const bot = body() as any, first = createMotorPort(bot), second = createMotorPort(bot);
    expect(first).not.toBe(second);
    rememberLeftDrops(first, '体力が低い', [{ x: 3, y: 64, z: 1, name: 'blaze_rod' }]);
    expect(leftDropsOf(second)?.drops[0].name).toBe('blaze_rod');
    expect(leftDropsOf(bot)?.drops).toHaveLength(1);
    expect(leftDropsOf(body() as any)).toBeNull();
  });
  it('a roof over the start is a place to go back to', () => {
    const covered = body({ world: (_x, y) => (y <= 63 || y === 66 ? 'stone' : null) });
    expect(roofedAt(covered, new Vec3(0, 64, 0))).toBe(true);
    expect(roofedAt(body(), new Vec3(0, 64, 0))).toBe(false);
  });
  it('the flee starts at the health three more seconds of the same fall would take, from 8 to 12 (death 1: blows of 3.7 each second)', () => {
    // The record's blows (seconds from the first): 0 (20 → 16.3), 1.1 (→ 12.7), 2.18 (→ 9.3), 5.42 (→ 5.6, blow after 3.2 s with none).
    const t0 = 1_000_000, samples: Array<{ at: number; health: number }> = [{ at: t0 - 5000, health: 20 }];
    const limitAt = (seconds: number, health: number) => fleeLimitFromLoss(samples, health, t0 + seconds * 1000);
    samples.push({ at: t0, health: 16.3 });
    // One blow is not a rate (read over at least 2 s): the old limit.
    expect(limitAt(0, 16.3)).toBe(8);
    samples.push({ at: t0 + 1100, health: 12.7 });
    expect(limitAt(1.1, 12.7)).toBe(11);
    samples.push({ at: t0 + 2180, health: 9.3 });
    // 9.3 is under 12: the flee starts at the third blow, 3.2 s before the old limit of 8 was reached at 5.6; at the first and the second blow it does not (16.3 and 12.7 are over their limits).
    expect(9.3 <= limitAt(2.18, 9.3)).toBe(true);
    expect(limitAt(2.18, 9.3)).toBe(12);
    expect(16.3 <= limitAt(0, 16.3)).toBe(false);
    expect(12.7 <= limitAt(1.1, 12.7)).toBe(false);
    // A slow fall (1.5 every 3 s) stays at the old limit; a body that has been healthy has the floor.
    const slow = [{ at: 0, health: 20 }, { at: 3000, health: 18.5 }, { at: 6000, health: 17 }];
    expect(fleeLimitFromLoss(slow, 17, 6000)).toBe(FLEE_FLOOR);
    expect(fleeLimitFromLoss([{ at: 0, health: 20 }], 20, 5000)).toBe(FLEE_FLOOR);
    expect(FLEE_CEILING).toBe(12);
    // A big blow at once reads as a fall: 15.5 to 9 in one blow puts the limit at 10 (the flee goes first there, where the fixed limit would have let a blow back go on).
    expect(fleeLimitFromLoss([{ at: 0, health: 15.5 }, { at: 100, health: 9 }], 9, 300)).toBe(10);
    // Through the body: the trail is made as the flee asks.
    // (the falls are the blows of a creature near: a fall of health with no creature near is not a fight, F3)
    const bot = { health: 20, entity: { position: new Vec3(0.5, 64, 0.5) }, entities: { 2: creature(2, 'zombie', new Vec3(3.5, 64, 0.5)) }, registry: { entitiesByName: { zombie: { type: 'hostile' } } } } as any;
    expect(dynamicFleeHealth(bot, 1000)).toBe(FLEE_FLOOR);
    bot.health = 16.3; expect(dynamicFleeHealth(bot, 2000)).toBe(8); bot.health = 12.7; expect(dynamicFleeHealth(bot, 3100)).toBe(11); bot.health = 9.3;
    expect(dynamicFleeHealth(bot, 4180)).toBe(12);
  });
});

describe('A3: the fight is counted before it is taken (death 2: two hoglins, a stone sword, 13 health, easy)', () => {
  const hoglin = (id: number, z: number) => creature(id, 'hoglin', new Vec3(3.0, 64, z), { health: 40 });
  const zombie = (id: number, z: number) => creature(id, 'zombie', new Vec3(3.0, 64, z), { health: 20 });
  it('numbers: a stone sword takes 16 blows for two hoglins; the damage on easy is 2.5 to 5 (the record), not 6', () => {
    const odds = fightOdds({ health: 13, armourPoints: 0, weapon: 'stone_sword', difficulty: 'easy', enemies: [{ name: 'hoglin', health: 40 }, { name: 'hoglin', health: 40 }] });
    expect(odds.winnable).toBe(false);
    expect(odds.killSeconds).toBeGreaterThan(10);
    expect(odds.surviveSeconds).toBeLessThan(5);
    expect(damageAtDifficulty(6, 'easy')).toBe(4);
    expect(damageAtDifficulty(6, 'normal')).toBe(6);
    expect(damageAtDifficulty(6, 'hard')).toBe(9);
    expect(getMobProfile('hoglin', 'easy').damage).toBe(4);
    expect(getMobProfile('hoglin').damage).toBe(6);
    expect(getMobProfile('creeper', 'easy').damage).toBe(22);
    expect(blowOf('stone_sword')).toEqual({ damage: 5, wait: 0.625 });
  });
  it('the engagement rule: death 2 is not fought; ordinary enemies are judged as before', () => {
    const read = (mobs: any[], options: Parameters<typeof body>[0] = {}) => engageRead(body({ items: [STONE_SWORD], held: STONE_SWORD, ...options, mobs }), undefined);
    const death2 = read([hoglin(10, 0.5), hoglin(11, 1.0)], { health: 13, difficulty: 'easy' });
    expect(death2.n4).toBe(2);
    expect(death2.inRule).toBe(false);
    expect(death2.why).toMatch(/勝てない見込み/u);
    // The same two with an iron sword and iron armour on a full body: counted again as a fight that can be won? (they still cost more than a full body can pay with stone)
    expect(read([zombie(10, 0.5)], { health: 20 }).inRule).toBe(true);
    expect(read([zombie(10, 0.5), zombie(11, 1.0)], { health: 20 }).inRule).toBe(true);
    expect(read([zombie(10, 0.5)], { health: 5 }).inRule).toBe(true);
    expect(read([zombie(10, 0.5), zombie(11, 1.0), zombie(12, 1.5)], { health: 20 }).why).toMatch(/4m内の敵が3体/u);
  });
});

describe('A5: at a rim (death 3: silverfish bit six times in 5.6 s, each a push of half a block, east, over the ring of lava)', () => {
  // A strip of floor three wide (x -1 to 1), nothing east of it: the voids are the cells at x 2.
  const strip = (x: number, y: number) => (y <= 63 && x >= -1 && x <= 1 ? 'stone' : null);
  const silverfish = (id: number, at: Vec3) => creature(id, 'silverfish', at, { health: 8, width: 0.4, height: 0.3 });
  const silverfishNear = (bot: any) => Object.values(bot.entities).map((entity: any) => ({ entity, distance: entity.position.distanceTo(bot.entity.position) })) as any[];
  it('pushed outward twice with less than a block to the edge: one step inward on the ground, before anything else', () => {
    const bot = body({ at: new Vec3(1.5, 64, 0.5), world: (x, y) => strip(x, y), items: [IRON_SWORD], mobs: [silverfish(7, new Vec3(1.5, 64, -1.3))] });
    const now = Date.now();
    bot.knockBrace = { enabled: true, launches: 2, braced: 0, ticks: 0, pushes: [{ at: now - 1500, x: 1, z: 0 }, { at: now - 300, x: 1, z: 0 }] };
    const choice = meleeChoice(bot, silverfishNear(bot));
    expect(choice.hand?.kind).toBe('step');
    expect((choice.hand as any).to.x).toBeLessThan(1);
    expect(choice.hand?.detail).toMatch(/内側へ戻る/u);
  });
  it('with no such pushes, weak melee enemies at the rim are struck back with the blade (it used to choose nothing)', () => {
    // A plank of floor one cell wide (no step toward fewer voids, no block carried, the silverfish on the only cell beside the body): what death 3 had.
    const bot = body({ at: new Vec3(1.5, 64, 0.5), world: (x, y, z) => (z === 0 ? strip(x, y) : null), items: [IRON_SWORD], mobs: [silverfish(7, new Vec3(0.9, 64, 0.5))] });
    const choice = meleeChoice(bot, silverfishNear(bot));
    expect(choice.hand?.kind).toBe('hit');
    expect(choice.hand?.detail).toMatch(/縁で silverfish/u);
  });
  it('a pair of pushes the other way, or old ones, do not count as outward', () => {
    const bot = body({ at: new Vec3(1.5, 64, 0.5), world: (x, y) => strip(x, y), items: [IRON_SWORD], mobs: [silverfish(7, new Vec3(1.5, 64, -1.3))] });
    const now = Date.now();
    bot.knockBrace = { enabled: true, launches: 2, braced: 0, ticks: 0, pushes: [{ at: now - 9000, x: 1, z: 0 }, { at: now - 300, x: -1, z: 0 }] };
    expect(meleeChoice(bot, silverfishNear(bot)).hand?.detail ?? '').not.toMatch(/内側へ戻る/u);
  });
  it('a heavy enemy at the rim is not struck back (the old rule stays for it)', () => {
    const hoglin = creature(8, 'hoglin', new Vec3(0.9, 64, 0.5), { health: 40 });
    const bot = body({ at: new Vec3(1.5, 64, 0.5), world: (x, y) => strip(x, y), items: [IRON_SWORD], mobs: [hoglin] });
    expect(meleeChoice(bot, silverfishNear(bot)).hand?.kind).not.toBe('hit');
  });
});

describe('E: the portal room spawner', () => {
  // A room: floor at y 63 from x -6 to 6, z -6 to 6; the ring of frames at the middle (x 0..4, z 0..4 border, y 64) with lava inside at y 63; the spawner at (-3, 65, 5), a stone column under it.
  const frames = [] as Array<{ x: number; y: number; z: number }>;
  for (let i = 0; i <= 4; i++) for (const [x, z] of [[i, 0], [i, 4], [0, i], [4, i]]) if (!frames.some(f => f.x === x && f.z === z)) frames.push({ x, y: 64, z });
  const SPAWNER = { x: -3, y: 65, z: 5 };
  const room = (x: number, y: number, z: number): string | null => {
    if (frames.some(f => f.x === x && f.z === z && f.y === y)) return 'end_portal_frame';
    if (x >= 1 && x <= 3 && z >= 1 && z <= 3 && y === 63) return 'lava';
    if (x === SPAWNER.x && z === SPAWNER.z && y === SPAWNER.y) return 'spawner';
    if (x === SPAWNER.x && z === SPAWNER.z && y < SPAWNER.y && y >= 62) return 'stone_bricks';
    if (y <= 63 && x >= -6 && x <= 6 && z >= -6 && z <= 7) return 'stone_bricks';
    if (y >= 68 && x >= -6 && x <= 6 && z >= -6 && z <= 7) return 'stone_bricks';
    return null;
  };
  const stateOf = (extra: Parameters<typeof body>[0] = {}) => body({ at: new Vec3(5.5, 64, 2.5), world: room, items: [{ name: 'iron_pickaxe', type: 9, count: 1 }], ...extra });

  it('breakWanted: the frame, the spawner, health, the ground, the overworld; every one of them', () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const bot = stateOf();
    bot.blockAt = ((original: any) => (p: Vec3) => { const block = original(p); return block.name === 'spawner' ? { ...block, blockEntity: { SpawnData: { entity: { id: 'minecraft:silverfish' } } } } : block; })(bot.blockAt);
    expect(breakWanted(bot)?.spawner).toEqual(SPAWNER);
    expect(breakWanted(Object.assign(bot, { health: 7.9 }))).toBeNull();
    bot.health = 20; bot.entity.onGround = false;
    expect(breakWanted(bot)).toBeNull();
    bot.entity.onGround = true; bot.entity.isInWater = true;
    expect(breakWanted(bot)).toBeNull();
    bot.entity.isInWater = false; bot.game.dimension = 'the_nether';
    expect(breakWanted(bot)).toBeNull();
    bot.game.dimension = 'overworld'; scan.frames = [];
    expect(breakWanted(bot)).toBeNull();
    // (the spawner is read again after 0.8 s or when the body has moved a cell)
    scan.frames = frames; scan.spawner = null; bot.entity.position = new Vec3(5.5, 64, 3.5);
    expect(breakWanted(bot)).toBeNull();
    // A spawner of another kind is not it.
    scan.spawner = SPAWNER;
    const blaze = stateOf();
    blaze.blockAt = ((original: any) => (p: Vec3) => { const block = original(p); return block.name === 'spawner' ? { ...block, blockEntity: { SpawnData: { entity: { id: 'minecraft:blaze' } } } } : block; })(blaze.blockAt);
    expect(silverfishSpawnerNear(blaze)).toBeNull();
  });

  it('breakWanted: not beside lava, not with the portal lit (11/30 review)', () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const told = (at: Vec3, world = room) => {
      const bot = stateOf({ at, world });
      bot.blockAt = ((original: any) => (p: Vec3) => { const block = original(p); return block.name === 'spawner' ? { ...block, blockEntity: { SpawnData: { entity: { id: 'minecraft:silverfish' } } } } : block; })(bot.blockAt);
      return bot;
    };
    expect(breakWanted(told(new Vec3(5.5, 64, 2.5)))).not.toBeNull();
    scan.lit = true;
    try { expect(breakWanted(told(new Vec3(5.5, 64, 2.5)))).toBeNull(); } finally { scan.lit = false; }
    // A pool of lava in the floor beside the feet.
    const pool = (x: number, y: number, z: number) => (x === 6 && y === 63 && z === 2 ? 'lava' : room(x, y, z));
    const beside = told(new Vec3(5.5, 64, 2.5), pool);
    expect(pushedToLava(beside)).toBe(true);
    expect(breakWanted(beside)).toBeNull();
    expect(pushedToLava(told(new Vec3(5.5, 64, 4.5), pool))).toBe(false);
  });

  it('planStand: within 3.5 m of the spawner, not on the ring, no lava round it, a walk that never touches the ring or the lava, and far from the ring', () => {
    const bot = stateOf();
    const { plan, why } = planStand(bot, SPAWNER, frames);
    expect(why).toBe('');
    expect(plan).not.toBeNull();
    const eye = new Vec3(plan!.stand.x + 0.5, plan!.stand.y + 1.62, plan!.stand.z + 0.5);
    expect(eye.distanceTo(new Vec3(SPAWNER.x + 0.5, SPAWNER.y + 0.5, SPAWNER.z + 0.5))).toBeLessThanOrEqual(3.5);
    for (const cell of [...plan!.path, plan!.stand]) {
      expect(room(cell.x, cell.y - 1, cell.z)).not.toBe('end_portal_frame');
      expect(room(cell.x, cell.y, cell.z)).not.toBe('end_portal_frame');
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) expect(room(cell.x + dx, cell.y - 1, cell.z + dz)).not.toBe('lava');
    }
    expect(plan!.frameDistance).toBeGreaterThan(2);
  });

  it('planStand: says why when there is no stand', () => {
    const none = body({ at: new Vec3(5.5, 64, 2.5), world: (x, y, z) => (y <= 63 && x >= 3 ? 'stone' : x === SPAWNER.x && y === SPAWNER.y && z === SPAWNER.z ? 'spawner' : null) });
    const { plan, why } = planStand(none, SPAWNER, frames);
    expect(plan).toBeNull();
    expect(why).toMatch(/安全な立ち位置が無い/u);
  });

  it('the hand: walks the planned way, digs only when on the ground, and says the spawner is gone; the actHandNow is the spawner hand while it runs and restored after', async () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const bot = stateOf();
    bot.blockAt = ((original: any) => (p: Vec3) => { const block = original(p); return block.name === 'spawner' ? { ...block, blockEntity: { SpawnData: { entity: { id: 'minecraft:silverfish' } } } } : block; })(bot.blockAt);
    let gone = false;
    const reader = bot.blockAt;
    bot.blockAt = (p: Vec3) => { const at = p.floored(); return gone && at.x === SPAWNER.x && at.y === SPAWNER.y && at.z === SPAWNER.z ? { name: 'air', boundingBox: 'empty', position: at } : reader(p); };
    let handDuring = '';
    digMock.onDig = () => { handDuring = String((bot as any).actHandNow ?? ''); gone = true; };
    const ctx = { bot, stop: new AbortController().signal, deadline: Date.now() + 20_000, facing: 'north' as const, base: { x: 5, y: 64, z: 2 } };
    const outcome = await breakSpawner(ctx as never, {});
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toMatch(/スポナーを壊した/u);
    expect(handDuring).toBe('break-spawner');
    expect((bot as any).actHandNow).toBeUndefined();
    // A name left by an act that lost the body without settling is not written back after the hand; the act's own hand is.
    for (const [before, after] of [['place', undefined], ['break_spawner', 'break_spawner']] as const) {
      gone = false; (bot as any).actHandNow = before;
      await breakSpawner({ ...ctx } as never, { at: SPAWNER });
      expect((bot as any).actHandNow).toBe(after);
    }
    const path = walkMock.calls[0]?.path ?? [];
    expect(path.length).toBeGreaterThan(0);
    for (const cell of path) expect(room(cell.x, cell.y - 1, cell.z)).not.toBe('end_portal_frame');
    // Already gone: ends at once, ok, and says so.
    const again = await breakSpawner(ctx as never, { at: SPAWNER });
    expect(again.ok).toBe(true);
    expect(again.goal).toBe('already');
  });

  it('the hand: low health is not started; a spawner not broken in the time says so', async () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const mark = (bot: any) => { bot.blockAt = ((original: any) => (p: Vec3) => { const block = original(p); return block.name === 'spawner' ? { ...block, blockEntity: { SpawnData: { entity: { id: 'minecraft:silverfish' } } } } : block; })(bot.blockAt); return bot; };
    const low = mark(stateOf({ health: 6 }));
    const lowOutcome = await breakSpawner({ bot: low, stop: new AbortController().signal, deadline: Date.now() + 9000, facing: 'north', base: { x: 5, y: 64, z: 2 } } as never, { at: SPAWNER });
    expect(lowOutcome).toMatchObject({ ok: false, reason: 'low_health' });
    const stays = mark(stateOf());
    const outcome = await breakSpawner({ bot: stays, stop: new AbortController().signal, deadline: Date.now() + 9000, facing: 'north', base: { x: 5, y: 64, z: 2 } } as never, { at: SPAWNER });
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toMatch(/壊れなかった/u);
  });

  it('layingNow: the spawner hands hold the melee hands off for 6 s, but not at under 8 health, in lava or burning; the laying hands as before', () => {
    const bot: any = body();
    for (const hand of ['place', 'pillarUp', 'vertical-place']) { bot.actHandNow = hand; expect(layingNow(bot)).toBe(true); }
    for (const hand of ['break-spawner', 'dig-spawner', 'break_spawner']) {
      bot.actHandNow = hand; bot.spawnerHandAt = Date.now() - 1000; bot.health = 20; bot.entity.isInLava = false;
      expect(layingNow(bot)).toBe(true);
      bot.spawnerHandAt = Date.now() - SPAWNER_HOLD_MS - 500;
      expect(layingNow(bot)).toBe(false);
      bot.spawnerHandAt = Date.now(); bot.health = 7.9;
      expect(layingNow(bot)).toBe(false);
      bot.health = 20; bot.entity.isInLava = true;
      expect(layingNow(bot)).toBe(false);
      bot.entity.isInLava = false;
    }
    bot.actHandNow = 'dig';
    expect(layingNow(bot)).toBe(false);
    bot.actHandNow = undefined;
    expect(layingNow(bot)).toBe(false);
  });

  it('the melee reflex lays no block in the spawner\'s column (the record: a cobblestone over the spawner, then the dig struck it)', () => {
    scan.spawner = SPAWNER;
    // A silverfish one cell from the body, toward the spawner's column; the body stands in the column next to it (x -4).
    const silverfish = creature(7, 'silverfish', new Vec3(-2.5, 65, 5.5), { health: 8, width: 0.4, height: 0.3 });
    const bot = stateOf({ at: new Vec3(-4.5, 65, 5.5), mobs: [silverfish], items: [{ name: 'cobblestone', type: 11, count: 30 }] });
    bot.blockAt = ((original: any) => (p: Vec3) => { const block = original(p); return block.name === 'spawner' ? { ...block, blockEntity: { SpawnData: { entity: { id: 'minecraft:silverfish' } } } } : block; })(bot.blockAt);
    const threats = [{ entity: silverfish as any, distance: 2 }];
    const choice = meleeChoice(bot, threats, { beingHit: true });
    const cells = choice.hand?.kind === 'block' ? [choice.hand.cell, (choice.hand as any).upper, ...((choice.hand as any).cells ?? [])].filter(Boolean) : [];
    for (const cell of cells) expect(!(cell.x === SPAWNER.x && cell.z === SPAWNER.z)).toBe(true);
  });
});
