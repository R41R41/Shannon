import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { meleeChoice, meleeThreatsNear, FLEE_HEALTH } from '../../src/services/minebot/utils/floorReflexes.js';

const SWORD = { name: 'wooden_sword', type: 20, count: 1 };
const SHIELD = { name: 'shield', type: 21, count: 1 };
const COBBLE = { name: 'cobblestone', type: 1, count: 32 };
const mob = (id: number, name: string, x = 2.6, z = 0.5) => ({ id, name, type: 'hostile', health: 100, height: 1.4, width: 0.9, position: new Vec3(x, 64, z) });

/** A flat stone floor under y=64; `high` puts a two-block rise two cells behind (its walkable top is feet + 2). */
function fixture(enemies: any[], options: { shield?: boolean; high?: boolean; items?: any[]; health?: number } = {}) {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, metadata: [0] },
    health: options.health ?? 20, food: 20, game: { dimension: 'the_nether' }, entities: Object.fromEntries(enemies.map(entity => [entity.id, entity])),
    inventory: { items: () => options.items ?? [SWORD, COBBLE], slots: new Array(46).fill(null) },
    heldItem: SWORD, controlState: {}, usingHeldItem: false,
    registry: { entitiesByName: Object.fromEntries(enemies.map(entity => [entity.name, { type: 'hostile' }])), blocksByName: { cobblestone: { id: 1 } } },
    setControlState: vi.fn(), clearControlStates: vi.fn(), stopDigging: vi.fn(), look: vi.fn(), lookAt: vi.fn(async () => undefined),
    equip: vi.fn(async () => undefined), activateItem: vi.fn(), deactivateItem: vi.fn(), attack: vi.fn(),
    blockAt: (p: Vec3) => {
      const at = p.floored();
      const solid = at.y < 64 || (options.high && at.z === -2 && at.x === 0 && at.y < 66);
      const name = solid ? 'stone' : 'air';
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true, hardness: 1.5, position: at };
    },
    placeBlock: vi.fn(async () => undefined),
  });
  if (options.shield !== false) bot.inventory.slots[45] = SHIELD;
  return bot;
}

afterEach(() => { vi.useRealTimers(); });

describe('a blow back at a group goes on while it works', () => {
  const pack = () => [mob(7, 'hoglin', 1.7, 0.5), mob(8, 'hoglin', 1.9, 1.2), mob(9, 'hoglin', 2.4, 0.2)];
  const choose = (bot: any, options: object) => meleeChoice(bot, meleeThreatsNear(bot), options).hand;

  it('keeps the blow when the last hand was a blow and the body took no damage (the 2 s window has run out)', () => {
    const bot = fixture(pack());
    expect(choose(bot, { hands: 1, holdingBack: true })).toMatchObject({ kind: 'hit', crowd: true });
  });

  it('without a hurt or a held blow the group still gets the barrier, not a blow', () => {
    const bot = fixture(pack());
    expect(choose(bot, { hands: 1 })?.kind).not.toBe('hit');
  });
});

describe('a pillar is not chosen where the ground beside it is as high', () => {
  const wither = () => [mob(7, 'wither_skeleton', 1.9)];
  const choose = (bot: any) => meleeChoice(bot, meleeThreatsNear(bot), { beingHit: true });

  it('still piles up on flat ground', () => {
    expect(choose(fixture(wither(), { shield: false })).hand).toMatchObject({ kind: 'pillar', n: 3 });
  });

  it('does not pile up when the top would be level with a rise within two metres, and says why', () => {
    const answer = choose(fixture(wither(), { shield: false, high: true }));
    expect(answer.hand?.kind).not.toBe('pillar');
    expect(answer.hand?.kind).toBe('step'); // falls to the existing hand (the reason is kept in why only when no hand is left)
  });
});

describe('a pillar or a barrier under way gives the body up at the flee health', () => {
  it('stops the pillar when health falls to FLEE_HEALTH from above it', async () => {
    vi.useFakeTimers();
    const bot = fixture([mob(7, 'zombie')], { health: 15 });
    vi.resetModules();
    vi.doMock('../../src/services/minebot/utils/primitives/pillarUp.js', () => ({
      pillarUp: (ctx: any) => new Promise(resolve => {
        const done = () => resolve({ ok: false, text: 'placement_interrupted' });
        if (ctx.stop.aborted) done(); else ctx.stop.addEventListener('abort', done);
        setTimeout(() => resolve({ ok: true, text: 'timed out' }), 5000);
      }),
    }));
    const mod = await import('../../src/services/minebot/utils/floorReflexes.js');
    const running = mod.runMelee(bot, bot, { kind: 'pillar', block: 'cobblestone', n: 3, detail: '' });
    await vi.advanceTimersByTimeAsync(1000);
    bot.health = FLEE_HEALTH + 1;
    await vi.advanceTimersByTimeAsync(300);
    bot.health = FLEE_HEALTH;
    await vi.advanceTimersByTimeAsync(150);
    const result = await running;
    expect(result.success).toBe(false);
    expect(result.result).toContain('low_health');
    vi.doUnmock('../../src/services/minebot/utils/primitives/pillarUp.js');
  });

  it('leaves a pillar alone that was chosen at or under that health', async () => {
    vi.useFakeTimers();
    const bot = fixture([mob(7, 'zombie')], { health: 6 });
    vi.resetModules();
    vi.doMock('../../src/services/minebot/utils/primitives/pillarUp.js', () => ({
      pillarUp: (ctx: any) => new Promise(resolve => { setTimeout(() => resolve({ ok: !ctx.stop.aborted, text: 'went up' }), 1000); }),
    }));
    const mod = await import('../../src/services/minebot/utils/floorReflexes.js');
    const running = mod.runMelee(bot, bot, { kind: 'pillar', block: 'cobblestone', n: 3, detail: '' });
    bot.health = 4;
    await vi.advanceTimersByTimeAsync(1200);
    expect((await running).success).toBe(true);
    vi.doUnmock('../../src/services/minebot/utils/primitives/pillarUp.js');
  });
});
