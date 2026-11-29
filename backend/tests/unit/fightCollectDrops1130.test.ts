import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';

// 11/30: the walk for drops is let go of when the body is struck (the 11/29 death by piglins: the walk for an enderman's drops took 2.8 s, three blows of 3.7 landed).
const walks = vi.hoisted(() => ({ calls: 0, onWalk: null as null | (() => void) }));
vi.mock('../../src/services/minebot/utils/gotoSafe.js', () => ({ gotoSafe: vi.fn(async () => { walks.calls++; walks.onWalk?.(); return { success: false, reason: 'cut' }; }) }));

const { collectDrops } = await import('../../src/services/minebot/execution/collectDrops.js');
const { leftDropsOf, leftDropsWords } = await import('../../src/services/minebot/execution/dropDanger.js');

const item = (id: number, at: Vec3, name = 'ender_pearl') => ({ id, name: 'item', isValid: true, position: at, metadata: [], getDroppedItem: () => ({ name }) });
function scene(options: { mobs?: any[] } = {}) {
  const entities: Record<string, any> = { 9: item(9, new Vec3(6.5, 64, 0.5)) };
  for (const mob of options.mobs ?? []) entities[mob.id] = mob;
  return Object.assign(new EventEmitter(), {
    health: 20, food: 20, entity: { id: 1, position: new Vec3(0.5, 64, 0.5), onGround: true }, entities,
    registry: { items: {}, blocksByName: {}, entitiesByName: { zombie: { type: 'hostile' } } },
    inventory: Object.assign(new EventEmitter(), { items: () => [] as Array<{ name: string; count: number }> }),
    pathfinder: { stop: vi.fn(), setGoal: vi.fn() }, clearControlStates: vi.fn(),
    blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
  });
}
const run = (bot: any) => collectDrops(bot as never, { origins: [new Vec3(6, 64, 0)], expectedItems: ['ender_pearl'], beforeInventory: new Map(), beforeEntityIds: new Set(), policy: 'all', timeoutMs: 4000, spawnWaitMs: 0 });

describe('A2: a pickup is let go of in danger, and what was left is kept', () => {
  it('a crowd comes on the way: the walk ends at once, no second walk, and the drop is remembered with its place and the reason', async () => {
    walks.calls = 0;
    const bot: any = scene();
    // Three zombies come in while the body walks (bare hands: the fight cannot be won).
    walks.onWalk = () => { for (const id of [30, 31, 32]) bot.entities[id] = { id, name: 'zombie', type: 'hostile', position: new Vec3(5, 64, id - 30), metadata: [] }; };
    expect(await run(bot)).toEqual([]);
    expect(walks.calls).toBe(1);
    const held = leftDropsOf(bot)!;
    expect(held.drops).toEqual([{ x: 6, y: 64, z: 0, name: 'ender_pearl' }]);
    expect(held.why).toMatch(/勝てない/u);
    expect(leftDropsWords(held)).toMatch(/ender_pearl \(6,64,0\)/u);
    walks.onWalk = null;
  });

  it('two enemies near at the start: it does not walk at all', async () => {
    walks.calls = 0;
    const bot: any = scene({ mobs: [{ id: 20, name: 'zombie', type: 'hostile', position: new Vec3(4.5, 64, 0.5), metadata: [] }, { id: 21, name: 'zombie', type: 'hostile', position: new Vec3(4.5, 64, 2.5), metadata: [] }] });
    await run(bot);
    expect(walks.calls).toBe(0);
    expect(leftDropsOf(bot)?.why).toMatch(/勝てない/u);
  });

  it('calm: it walks as before', async () => {
    walks.calls = 0;
    const bot: any = scene();
    await run(bot);
    expect(walks.calls).toBeGreaterThan(0);
    expect(leftDropsOf(bot)).toBeNull();
  });
});
