import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 11/29, the blaze room (07:59): 16 points were lost in 20 s with bread and beef carried and nothing eaten, the flee began at 7.6, the last stand struck a zombified piglin
// three times (the pack woke and killed the body). Four small changes of the floor: (E) a meal under fire, (B) an earlier retreat in a blaze spawner's room, (C) a blaze before the
// nearest as the last stand's target, (D) no sword's sweep near a calm zombified piglin.
const spawner: { at: Vec3 | null } = { at: null };
vi.mock('../../src/services/minebot/utils/loadedBlockScan.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/loadedBlockScan.js')>();
  return { ...actual, scanLoadedBlocks: vi.fn(() => ({ hits: spawner.at ? [{ name: 'spawner', position: spawner.at, distance: 3 }] : [], columns: 1, reachMetres: 8, sectionsScanned: 1 })) };
});
const {
  floorEatChoice, underFireMeal, eatingWalksAway, spawnerRetreatZone, fleeHealthLimit, fleeThreat, lastStandChoice, sweepFreeWeapon, calmPiglinNear, FLEE_HEALTH, SPAWNER_RETREAT_HEALTH,
} = await import('../../src/services/minebot/utils/floorReflexes.js');

type Cell = { name: string; boundingBox: string };
const STONE: Cell = { name: 'stone', boundingBox: 'block' }, AIR: Cell = { name: 'air', boundingBox: 'empty' };
const mob = (id: number, name: string, at: Vec3, extra: Record<string, unknown> = {}) => ({ id, name, type: 'hostile', position: at, height: 1.8, width: 0.6, ...extra });
const BEEF = { name: 'cooked_beef', type: 10, count: 2 }, BREAD = { name: 'bread', type: 11, count: 2 }, RAW = { name: 'beef', type: 12, count: 3 };
const SWORD = { name: 'iron_sword', type: 20, count: 1 }, AXE = { name: 'stone_axe', type: 21, count: 1 }, PICK = { name: 'iron_pickaxe', type: 22, count: 1 };

/** A body on a flat floor (stone at and under y 64) with the given creatures; the off-hand holds a shield, so the last stand's blow is the (a) hand. */
function room(options: { health?: number; food?: number; items?: any[]; mobs?: any[]; noShield?: boolean } = {}): any {
  const entities: Record<string, any> = {};
  for (const entity of options.mobs ?? []) entities[entity.id] = entity;
  return {
    health: options.health ?? 20, food: options.food ?? 20, game: { dimension: 'the_nether' }, heldItem: null,
    entity: { id: 1, name: 'player', position: new Vec3(0.5, 65, 0.5), onGround: true, yaw: 0, pitch: 0 }, entities,
    registry: { entitiesByName: { blaze: { type: 'hostile' }, zombie: { type: 'hostile' }, zombified_piglin: { type: 'hostile' } } },
    inventory: { items: () => options.items ?? [], slots: Object.assign(new Array(46).fill(null), { 45: { name: 'shield' } }) },
    blockAt: (position: Vec3) => ({ ...(Math.floor(position.y) <= 64 ? STONE : AIR), position: new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)) }),
    setControlState: vi.fn(), look: vi.fn(async () => undefined),
    equip: vi.fn(), consume: vi.fn(), on: vi.fn(), ...(options.noShield ? {} : { activateItem: vi.fn() }),
  };
}
afterEach(() => { spawner.at = null; vi.useRealTimers(); });

describe('E: a meal under fire', () => {
  const crowd = [mob(2, 'zombie', new Vec3(1.5, 65, 0.5)), mob(3, 'blaze', new Vec3(4.5, 66, 0.5))];
  it('hurt (10 or less) with food to gain and enemies at arm\'s length: the cooked meal is chosen (before: none below 6 within 5 m, and none at all above it)', () => {
    for (const health of [10, 8, 5.5, 3]) expect(floorEatChoice(room({ health, food: 17, items: [BREAD, BEEF], mobs: crowd }))?.name, `health ${health}`).toBe('cooked_beef');
    expect(underFireMeal(room({ health: 8, food: 17, mobs: crowd }))).toBe(true);
  });
  it('not above 10 health (the mending meal still waits for a quiet room), not at food 18 or more, not without a threat that reaches the body', () => {
    expect(floorEatChoice(room({ health: 12, food: 15, items: [BEEF], mobs: crowd }))).toBeNull();
    expect(floorEatChoice(room({ health: 8, food: 18, items: [BEEF], mobs: crowd }))).toBeNull();
    expect(underFireMeal(room({ health: 8, food: 17, mobs: [] }))).toBe(false);
    // Quiet room: the old rules (a mending meal for a hurt body with no hostile within 8 m).
    expect(floorEatChoice(room({ health: 8, food: 17, items: [BEEF], mobs: [] }))?.name).toBe('cooked_beef');
  });
  it('cooked food only under fire (raw meat is not worth 1.6 s there); nothing carried is nothing chosen', () => {
    expect(floorEatChoice(room({ health: 8, food: 17, items: [RAW], mobs: crowd }))).toBeNull();
    expect(floorEatChoice(room({ health: 8, food: 17, items: [], mobs: crowd }))).toBeNull();
  });
  it('the body backs away while it eats: forward, no sprint, and the keys are let go when the meal ends', () => {
    vi.useFakeTimers();
    const bot = room({ health: 8, food: 17, mobs: [mob(2, 'zombie', new Vec3(2.5, 65, 0.5))] });
    const stop = eatingWalksAway(bot, bot, 50);
    vi.advanceTimersByTime(120);
    expect(bot.setControlState).toHaveBeenCalledWith('forward', true);
    expect(bot.setControlState).toHaveBeenCalledWith('sprint', false);
    expect(bot.look).toHaveBeenCalled();
    bot.setControlState.mockClear();
    stop();
    expect(bot.setControlState).toHaveBeenCalledWith('forward', false);
  });
});

describe('B: the retreat starts at 14 health in a blaze spawner\'s room', () => {
  const blaze = (at = new Vec3(4.5, 66, 0.5)) => mob(2, 'blaze', at);
  it('a spawner within 8 m and a blaze near: the flee limit is 14, and the spawner is among what it runs from', () => {
    spawner.at = new Vec3(3.5, 65.5, 0.5);
    const bot = room({ health: 12, mobs: [blaze()] });
    expect(spawnerRetreatZone(bot)).not.toBeNull();
    expect(fleeHealthLimit(bot)).toBe(SPAWNER_RETREAT_HEALTH);
    const threat = fleeThreat(bot);
    expect(threat?.threats.length).toBe(2);
    const centre = spawner.at.offset(0.5, 0.5, 0.5);
    expect(threat?.threats.some(at => at.distanceTo(centre) < 1e-6)).toBe(true);
    expect(fleeThreat(room({ health: SPAWNER_RETREAT_HEALTH, mobs: [blaze()] }))).not.toBeNull();
  });
  it('before: 12 health with no spawner near is not a flee; above 14 it is not either; no blaze means no blaze spawner room', () => {
    expect(fleeThreat(room({ health: 12, mobs: [blaze()] }))).toBeNull();
    expect(fleeHealthLimit(room({ health: 12, mobs: [blaze()] }))).toBe(FLEE_HEALTH);
    spawner.at = new Vec3(3.5, 65.5, 0.5);
    expect(fleeThreat(room({ health: 15, mobs: [blaze()] }))).toBeNull();
    expect(spawnerRetreatZone(room({ health: 12, mobs: [mob(3, 'zombie', new Vec3(4.5, 65, 0.5))] }))).toBeNull();
  });
  it('a spawner farther than 8 m is not the room', () => {
    spawner.at = new Vec3(12.5, 65.5, 0.5);
    expect(spawnerRetreatZone(room({ health: 12, mobs: [blaze()] }))).toBeNull();
  });
  it('at the flee\'s own health the spawner is one more thing to run from', () => {
    spawner.at = new Vec3(3.5, 65.5, 0.5);
    expect(fleeThreat(room({ health: 6, mobs: [blaze()] }))?.threats.length).toBe(2);
  });
});

describe('C: the last stand strikes a blaze in reach before the nearest', () => {
  it('a zombie at 1.5 m and a blaze at 3 m: the blaze; the zombie alone: the zombie; a blaze out of reach (4 m): the zombie as before', () => {
    const items = [SWORD];
    const both = lastStandChoice(room({ health: 4, items, mobs: [mob(2, 'zombie', new Vec3(1.5, 65, 0.5)), mob(3, 'blaze', new Vec3(3.4, 65, 0.5))] }));
    expect(both).toMatchObject({ kind: 'hit', target: { id: 3 } });
    expect(lastStandChoice(room({ health: 4, items, mobs: [mob(2, 'zombie', new Vec3(1.5, 65, 0.5))] }))).toMatchObject({ kind: 'hit', target: { id: 2 } });
    expect(lastStandChoice(room({ health: 4, items, mobs: [mob(2, 'zombie', new Vec3(1.5, 65, 0.5)), mob(3, 'blaze', new Vec3(4.2, 65, 0.5))] }))).toMatchObject({ kind: 'hit', target: { id: 2 } });
    // With no shield the blow is the melee hand's (a pack of walkers is refused, the last blow goes to the nearest): the blaze in reach goes first there too.
    const bare = lastStandChoice(room({ health: 4, items, noShield: true, mobs: [mob(2, 'zombie', new Vec3(1.5, 65, 0.5)), mob(3, 'blaze', new Vec3(2.9, 65, 0.5))] })) as any;
    expect(bare?.kind).toBe('melee');
    expect(bare.hand.target.id).toBe(3);
  });
});

describe('D: no sword\'s sweep near a calm zombified piglin', () => {
  const target = mob(2, 'blaze', new Vec3(2.5, 65, 0.5));
  const piglin = (at: Vec3) => mob(3, 'zombified_piglin', at);
  it('a calm piglin within 3 m of the target: the axe (an axe before a pickaxe) instead of the sword; the sword when none is carried', () => {
    const bot = room({ mobs: [target, piglin(new Vec3(3.5, 65, 1.5))] });
    expect(calmPiglinNear(bot, target as never)).toBe(true);
    expect(sweepFreeWeapon(bot, SWORD, [SWORD, PICK, AXE], target as never)?.name).toBe('stone_axe');
    expect(sweepFreeWeapon(bot, SWORD, [SWORD, PICK], target as never)?.name).toBe('iron_pickaxe');
    expect(sweepFreeWeapon(bot, SWORD, [SWORD], target as never)?.name).toBe('iron_sword');
  });
  it('no piglin near the target (or only one far from it): the sword stays; an axe in hand stays; the target itself does not count', () => {
    expect(sweepFreeWeapon(room({ mobs: [target] }), SWORD, [SWORD, AXE], target as never)?.name).toBe('iron_sword');
    expect(sweepFreeWeapon(room({ mobs: [target, piglin(new Vec3(8.5, 65, 0.5))] }), SWORD, [SWORD, AXE], target as never)?.name).toBe('iron_sword');
    expect(sweepFreeWeapon(room({ mobs: [target, piglin(new Vec3(3.5, 65, 1.5))] }), AXE, [SWORD, AXE], target as never)?.name).toBe('stone_axe');
    const piglinTarget = piglin(new Vec3(2.5, 65, 0.5));
    expect(calmPiglinNear(room({ mobs: [piglinTarget] }), piglinTarget as never)).toBe(false);
  });
});
