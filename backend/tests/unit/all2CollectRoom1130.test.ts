import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';

// all2 (stock's request): the old skill path's pickup (execution/collectDrops) makes room once for a drop worth keeping when the pack has none, and not for a scrap.
const room = vi.hoisted(() => ({ calls: [] as Array<[string | undefined, number | undefined]>, free: null as null | (() => void) }));
vi.mock('../../src/services/minebot/utils/gotoSafe.js', () => ({ gotoSafe: vi.fn(async () => ({ success: true })) }));
vi.mock('../../src/services/minebot/utils/primitives/packRoom.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/primitives/packRoom.js')>();
  return { ...actual, makeRoomFor: vi.fn(async (_ctx: unknown, item: string | undefined, slots?: number) => { room.calls.push([item, slots]); room.free?.(); return { ok: true, freed: 1, text: '持ち物が満杯だったので netherrack×64 を捨てて空きを作った' }; }) };
});

const { collectDrops } = await import('../../src/services/minebot/execution/collectDrops.js');

const item = (id: number, at: Vec3, name: string) => ({ id, name: 'item', isValid: true, position: at, metadata: [], getDroppedItem: () => ({ name }) });
function scene(dropName: string) {
  const slots: any[] = new Array(46).fill(null);
  for (let slot = 9; slot <= 44; slot++) slots[slot] = { name: 'oak_planks', count: 1 };
  const bot: any = Object.assign(new EventEmitter(), {
    health: 20, food: 20, entity: { id: 1, position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }, entities: { 9: item(9, new Vec3(3.5, 64, 0.5), dropName) },
    registry: { items: {}, itemsByName: {}, blocksByName: {}, entitiesByName: {} },
    inventory: Object.assign(new EventEmitter(), { slots, items: () => slots.slice(9, 45).filter(Boolean) as Array<{ name: string; count: number }> }),
    pathfinder: { stop: vi.fn(), setGoal: vi.fn() }, clearControlStates: vi.fn(),
    blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
  });
  room.free = () => { bot.inventory.slots[9] = null; };
  return bot;
}
const run = (bot: any, name: string) => collectDrops(bot as never, { origins: [new Vec3(3, 64, 0)], expectedItems: [name], beforeInventory: new Map(), beforeEntityIds: new Set(), policy: 'all', timeoutMs: 3000, spawnWaitMs: 0 });

describe('collectDrops with a full pack', () => {
  it('a blaze rod: room is made once for it (one slot), then it is walked to', async () => {
    room.calls = [];
    const bot = scene('blaze_rod');
    await run(bot, 'blaze_rod');
    expect(room.calls).toEqual([['blaze_rod', 1]]);
  });
  it('netherrack (a scrap): no room is made for it', async () => {
    room.calls = [];
    const bot = scene('netherrack');
    await run(bot, 'netherrack');
    expect(room.calls).toEqual([]);
  });
  it('a pack with a free slot: nothing is thrown', async () => {
    room.calls = [];
    const bot = scene('blaze_rod');
    bot.inventory.slots[9] = null;
    await run(bot, 'blaze_rod');
    expect(room.calls).toEqual([]);
  });
});
