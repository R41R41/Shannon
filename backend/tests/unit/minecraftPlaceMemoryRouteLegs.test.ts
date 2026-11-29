import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { installPlaceMemory, ROUTE_LEGS_KEPT } from '../../src/services/minebot/utils/placeMemory.js';

/**
 * 11/30 (the way gone before): the stops of a dimension's way are no longer wiped when the body comes into it again (a gate, or a respawn after a death). 11/29:
 * a first descent dug about a hundred blocks from the surface to the gate; after a death in the Nether the body came back in the overworld, the way was wiped, and a
 * new stair was dug (about 15 minutes). Positions below are shifted to small numbers.
 */
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] }); vi.setSystemTime(1_000_000); });
afterEach(() => { vi.useRealTimers(); });

function body() {
  const bot: any = Object.assign(new EventEmitter(), { username: 'Shannon', health: 20, game: { dimension: 'minecraft:overworld' }, entity: { position: new Vec3(0.5, 64, 0.5) },
    registry: { blocksByName: {} }, inventory: { slots: [] }, entities: {}, blockAt: (p: Vec3) => ({ name: 'air', position: p }) });
  installPlaceMemory(bot);
  return bot;
}
const arrive = (bot: any, dimension: string, at: [number, number, number], afterDeath = false) => {
  if (afterDeath) bot.emit('death');
  bot.game.dimension = dimension; bot.entity.position = new Vec3(...at);
  bot.emit('spawn');
  for (let i = 0; i < 12; i++) bot.emit('physicsTick');
};

describe('the way gone before is kept, per dimension', () => {
  it('keeps the first descent (surface to the gate) when a death in the Nether brings the body back, and says that it joins', () => {
    const bot = body();
    bot.emit('spawn');
    // The first descent: the surface, a stair dug on the way, the gate.
    bot.placeMemory.routeStop({ x: 20, y: 49, z: 0 }, 0);
    bot.placeMemory.routeStop({ x: 45, y: 20, z: 0 }, 60);
    bot.placeMemory.routeStop({ x: 70, y: -24, z: 0 }, 40);
    arrive(bot, 'minecraft:the_nether', [70.5, 70, 0.5]);
    vi.setSystemTime(1_000_000 + 20 * 60_000);
    // Death in the Nether, back at the spawn of the world, 24 m (flat) from the stair's head.
    arrive(bot, 'minecraft:overworld', [-4.5, 66, 0.5], true);
    expect(bot.placeMemory.routeStops().map((stop: any) => [stop.x, stop.y, stop.z, stop.note])).toEqual([[-5, 66, 0, 'リスポーン']]);
    const earlier = bot.placeMemory.earlierRoutes();
    expect(earlier).toHaveLength(1);
    expect(earlier[0].stops.map((stop: any) => [stop.x, stop.y, stop.z, stop.dug])).toEqual([[20, 49, 0, 0], [45, 20, 0, 60], [70, -24, 0, 40]]);
    expect(earlier[0].joins).toBe(true);
    expect(earlier[0].nearest).toMatchObject({ x: 20, y: 49, z: 0, metres: 30 });
  });

  it('says a way does not join when the body begins far from every stop of it', () => {
    const bot = body();
    bot.emit('spawn');
    bot.placeMemory.routeStop({ x: 20, y: 49, z: 0 }, 0);
    bot.placeMemory.routeStop({ x: 45, y: 20, z: 0 }, 60);
    arrive(bot, 'minecraft:the_nether', [70.5, 70, 0.5]);
    arrive(bot, 'minecraft:overworld', [1500.5, 70, 1500.5], true);
    const earlier = bot.placeMemory.earlierRoutes();
    expect(earlier).toHaveLength(1);
    expect(earlier[0].joins).toBe(false);
    expect(earlier[0].nearest.metres).toBeGreaterThan(1000);
  });

  it('a respawn in the same dimension also begins a new way and keeps the old one (the stops before the death are not the way the body came now)', () => {
    const bot = body();
    bot.emit('spawn');
    bot.placeMemory.routeStop({ x: 100, y: 64, z: 0 }, 0);
    bot.placeMemory.routeStop({ x: 150, y: 64, z: 0 }, 5);
    arrive(bot, 'minecraft:overworld', [0.5, 66, 0.5], true);
    expect(bot.placeMemory.routeStops().map((stop: any) => stop.note)).toEqual(['リスポーン']);
    expect(bot.placeMemory.earlierRoutes()[0].stops.map((stop: any) => stop.x)).toEqual([100, 150]);
  });

  it('a gate used again begins a new way and the old way of that dimension stays, joined at the same gate', () => {
    const bot = body();
    bot.emit('spawn');
    arrive(bot, 'minecraft:the_nether', [100.5, 70, 100.5]);
    bot.placeMemory.routeStop({ x: 140, y: 70, z: 100 }, 3);
    bot.placeMemory.routeStop({ x: 200, y: 70, z: 100 }, 0);
    arrive(bot, 'minecraft:overworld', [0.5, 64, 0.5]);
    arrive(bot, 'minecraft:the_nether', [102.5, 70, 100.5]);
    expect(bot.placeMemory.routeStops().map((stop: any) => [stop.x, stop.note])).toEqual([[102, 'ゲート']]);
    const earlier = bot.placeMemory.earlierRoutes();
    expect(earlier).toHaveLength(1);
    expect(earlier[0].joins).toBe(true);
    expect(earlier[0].stops.map((stop: any) => stop.x)).toEqual([100, 140, 200]);
  });

  it('keeps the newest ways only, and the old stops never reach the digest, the map or an unspecific recall', () => {
    const bot = body();
    bot.emit('spawn');
    for (let leg = 0; leg < ROUTE_LEGS_KEPT + 2; leg++) {
      bot.placeMemory.routeStop({ x: 10 * leg, y: 64, z: 0 }, 0);
      arrive(bot, 'minecraft:overworld', [0.5, 66, 0.5], true);
    }
    const earlier = bot.placeMemory.earlierRoutes();
    expect(earlier).toHaveLength(ROUTE_LEGS_KEPT);
    expect(earlier.map((leg: any) => leg.stops.some((stop: any) => stop.x === 40))).toEqual([true, false, false]);
    expect(Object.keys(bot.placeMemory.digest(10))).not.toContain('route_old');
    expect(bot.placeMemory.map()).not.toContain('route_old');
    expect(bot.placeMemory.recall().some((place: any) => place.kind.startsWith('route_'))).toBe(false);
  });

  it('a new stop near an old one is its own stop (it is not folded into the old way)', () => {
    const bot = body();
    bot.emit('spawn');
    bot.placeMemory.routeStop({ x: 30, y: 64, z: 0 }, 9);
    arrive(bot, 'minecraft:overworld', [0.5, 66, 0.5], true);
    bot.placeMemory.routeStop({ x: 31, y: 64, z: 0 }, 0);
    expect(bot.placeMemory.routeStops().map((stop: any) => [stop.x, stop.dug])).toEqual([[0, 0], [31, 0]]);
    expect(bot.placeMemory.earlierRoutes()[0].stops.map((stop: any) => [stop.x, stop.dug])).toEqual([[30, 9]]);
  });

  it('is empty before any way was left', () => {
    const bot = body();
    bot.emit('spawn');
    expect(bot.placeMemory.earlierRoutes()).toEqual([]);
  });
});
