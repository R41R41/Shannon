import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import { engageRead, installFloorReflexes } from '../../src/services/minebot/utils/floorReflexes.js';
import { floorConfig } from '../../src/services/minebot/utils/floorConfig.js';

// 12/1 (the nether run's death): small magma cubes (one blow each) stood around the body; 4 within 4 m was over the rule's count of 2,
// so the body struck nothing for 5.5 s while the head's next hand was on its way, and went from 11.6 to 1.1 health.
// The count caps (2 near, 4 wide) are kept for the enemies that take more than one blow; an enemy that one blow kills is left out of the caps
// and weighed by the odds (`losingFight`) as before.
const SWORD = { name: 'iron_sword', type: 20, count: 1 };
const cube = (id: number, x: number, z: number, health: number | undefined = 1) => ({ id, name: 'magma_cube', type: 'hostile', ...(health === undefined ? {} : { health }),
  height: 0.5, width: 0.5, position: new Vec3(x, 64, z), metadata: [] as unknown[] });
const zombie = (id: number, x: number, z: number) => ({ id, name: 'zombie', type: 'hostile', health: 20, height: 1.95, width: 0.6, position: new Vec3(x, 64, z), metadata: [] as unknown[] });

function fixture(enemies: any[], options: { health?: number; armour?: boolean } = {}) {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, metadata: [0] },
    health: options.health ?? 11.6, food: 20, game: { dimension: 'the_nether' }, entities: Object.fromEntries(enemies.map(entity => [entity.id, entity])),
    inventory: { items: () => [SWORD], slots: new Array(46).fill(null) },
    heldItem: SWORD, controlState: {}, usingHeldItem: false,
    registry: { entitiesByName: Object.fromEntries(enemies.map(entity => [entity.name, { type: entity.type }])) },
    _client: { on: () => undefined },
    setControlState: vi.fn((key: string, value: boolean) => { bot.controlState[key] = value; }),
    clearControlStates: vi.fn(() => { bot.controlState = {}; }), stopDigging: vi.fn(),
    look: vi.fn((yaw: number) => { bot.entity.yaw = yaw; }), lookAt: vi.fn(async () => undefined),
    equip: vi.fn(async () => undefined), activateItem: vi.fn(), deactivateItem: vi.fn(), attack: vi.fn(),
    blockAt: (p: Vec3) => {
      const at = p.floored();
      const name = at.y < 64 ? 'stone' : 'air';
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true, hardness: 1.5, position: at };
    },
  });
  // The run's armour: an iron helmet and chestplate.
  if (options.armour !== false) { bot.inventory.slots[5] = { name: 'iron_helmet', count: 1 }; bot.inventory.slots[6] = { name: 'iron_chestplate', count: 1 }; }
  installFloorReflexes(bot, floorConfig({}), { fleeTickMs: 1 });
  return bot;
}
const idle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
// Four small cubes within 4 m (sizes 1 and 2: health 1 and 4) and two more within 8 m: the run's scene at 07:24:25.
const scene = () => [cube(10, 2.0, 0.5, 4), cube(11, 2.2, 1.2, 1), cube(12, 1.5, -0.4, 1), cube(13, 2.6, 0.0, 1), cube(14, 6.0, 0.5, 1), cube(15, 6.5, 1.5, 4)];

describe('small enemies that one blow kills are not held to the count of the rule', () => {
  it('four one-blow cubes within 4 m and six within 8 m, health 11.6, iron armour: the rule holds', () => {
    expect(engageRead(fixture(scene()), undefined)).toMatchObject({ n4: 4, n8: 6, inRule: true, why: '' });
  });

  it('and the body strikes first (before: nothing struck, the engagement rule said skip)', async () => {
    const bot = fixture(scene());
    bot.attack.mockImplementation((entity: any) => { delete bot.entities[entity.id]; });
    bot.emit('physicsTick');
    await vi.waitFor(() => expect(bot.attack).toHaveBeenCalled());
    await idle();
  });

  it('a cube whose health is not known is not counted as one that dies in one blow: the count holds', () => {
    const read = engageRead(fixture([cube(10, 2.0, 0.5, undefined), cube(11, 2.2, 1.2, undefined), cube(12, 1.5, -0.4, undefined)]), undefined);
    expect(read).toMatchObject({ n4: 3, inRule: false });
    expect(read.why).toContain('4m内の敵が3体');
  });

  it('a cube of 16 health (a big one) takes more than one blow: three of them are over the count', () => {
    const read = engageRead(fixture([cube(10, 2.0, 0.5, 16), cube(11, 2.2, 1.2, 16), cube(12, 1.5, -0.4, 16)]), undefined);
    expect(read).toMatchObject({ n4: 3, inRule: false });
  });

  it('too many of them still lose: the odds (not the count) say no, with the cost in words', () => {
    const crowd = Array.from({ length: 9 }, (_, index) => cube(20 + index, 2.0 + (index % 3) * 0.3, -1 + index * 0.3, 1));
    const read = engageRead(fixture(crowd, { armour: false }), undefined);
    expect(read.inRule).toBe(false);
    expect(read.why).toContain('勝てない見込み');
  });
});

describe('what the count was for stays', () => {
  it('three zombies within 4 m (the 11/10 pack): outside the rule, as before, at any health', () => {
    for (const health of [20, 11.6, 6]) {
      const read = engageRead(fixture([zombie(7, 2.5, 0.2), zombie(8, 2.5, 0.6), zombie(9, 2.5, 1.0)], { health }), undefined);
      expect(read).toMatchObject({ n4: 3, inRule: false });
      expect(read.why).toContain('4m内の敵が3体（2体まで）');
    }
  });

  it('two zombies and a one-blow cube near: the zombies fill the count of two, the cube does not add to it', () => {
    const read = engageRead(fixture([zombie(7, 2.5, 0.2), zombie(8, 2.5, 0.6), cube(9, 2.4, 1.0, 1)], { health: 20 }), undefined);
    expect(read.n4).toBe(3);
    expect(read.inRule).toBe(true);
  });

  it('three zombies and a cube: still over the count of two', () => {
    const read = engageRead(fixture([zombie(7, 2.5, 0.2), zombie(8, 2.5, 0.6), zombie(9, 2.5, 1.0), cube(10, 2.4, 1.4, 1)], { health: 20 }), undefined);
    expect(read.inRule).toBe(false);
  });

  it('an enderman that is calm is no enemy to the rule, with cubes or without: nothing new is struck', async () => {
    const ender = { id: 30, name: 'enderman', type: 'hostile', health: 40, height: 2.9, width: 0.6, position: new Vec3(2.4, 64, 0.5), metadata: [] as unknown[] };
    const bot = fixture([ender, cube(10, 2.0, 1.0, 1), cube(11, 2.2, 1.4, 1), cube(12, 1.5, -0.4, 1)]);
    expect(engageRead(bot, undefined).near.map(threat => threat.entity.name)).not.toContain('enderman');
    bot.attack.mockImplementation((entity: any) => { delete bot.entities[entity.id]; });
    bot.emit('physicsTick');
    await vi.waitFor(() => expect(bot.attack).toHaveBeenCalled());
    await idle(200);
    expect(bot.attack.mock.calls.every(([entity]: [any]) => entity.name === 'magma_cube')).toBe(true);
  });
});
