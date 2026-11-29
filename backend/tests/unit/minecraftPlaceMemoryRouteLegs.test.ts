import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

describe('the ways gone before in their own file (a rollback must not show their stops as places)', () => {
  const withTempFile = (run: (file: string) => void) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'places-routes-'));
    try { run(path.join(directory, 'world.json')); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  };
  /** A body bound to `file` that walked a way in the Nether, came back by a death, so the way is a way gone before. */
  const walked = (file: string, stops: number[] = [100, 140, 200]) => {
    const bot = body();
    bot.emit('spawn');
    bot.placeMemory.persistTo(file);
    for (const x of stops) bot.placeMemory.routeStop({ x, y: 64, z: 0 }, 2);
    arrive(bot, 'minecraft:overworld', [0.5, 66, 0.5], true);
    return bot;
  };
  const kindsIn = (file: string): string[] => (JSON.parse(fs.readFileSync(file, 'utf8')).places as Array<{ kind: string }>).map(place => place.kind);

  it('writes them to <file>.routes and never to the places file; a body that reads the files has them back with their leg numbers', () => {
    withTempFile(file => {
      const bot = walked(file);
      bot.placeMemory.flush();
      expect(kindsIn(file)).not.toContain('route_old');
      expect(kindsIn(`${file}.routes`)).toEqual(['route_old', 'route_old', 'route_old']);
      const next = body();
      next.emit('spawn');
      next.placeMemory.persistTo(file);
      const earlier = next.placeMemory.earlierRoutes();
      expect(earlier).toHaveLength(1);
      expect(earlier[0].stops.map((stop: any) => stop.x)).toEqual([100, 140, 200]);
    });
  });

  it('the places file reads as it did before this change: only the kinds a version that does not know route_old understands (the way now stays where it was)', () => {
    withTempFile(file => {
      const bot = walked(file);
      bot.placeMemory.routeStop({ x: 5, y: 64, z: 5 }, 0);
      bot.placeMemory.flush();
      const kinds = kindsIn(file);
      expect(kinds.every(kind => kind !== 'route_old')).toBe(true);
      expect(kinds).toContain('route_stop');
    });
  });

  it('moves what the version that wrote them into the places file left there: read once, out of the places file at the next save, into the routes file', () => {
    withTempFile(file => {
      const bot = walked(file);
      bot.placeMemory.flush();
      // The places file as the earlier version wrote it: the ways inside it, no routes file.
      const ways = JSON.parse(fs.readFileSync(`${file}.routes`, 'utf8')).places;
      const placesFile = JSON.parse(fs.readFileSync(file, 'utf8'));
      placesFile.places.push(...ways);
      fs.writeFileSync(file, JSON.stringify(placesFile));
      fs.rmSync(`${file}.routes`);
      const next = body();
      next.emit('spawn');
      next.placeMemory.persistTo(file);
      expect(next.placeMemory.earlierRoutes()[0].stops.map((stop: any) => stop.x)).toEqual([100, 140, 200]);
      next.placeMemory.flush();
      expect(kindsIn(file)).not.toContain('route_old');
      expect(kindsIn(`${file}.routes`)).toHaveLength(3);
      // and once more, nothing is doubled
      const again = body();
      again.emit('spawn');
      again.placeMemory.persistTo(file);
      expect(again.placeMemory.earlierRoutes()).toHaveLength(1);
      expect(again.placeMemory.earlierRoutes()[0].stops).toHaveLength(3);
    });
  });

  it('a save stopped half way: a temporary file left over is not read, and a routes file that cannot be read starts empty without stopping the places', () => {
    withTempFile(file => {
      const bot = walked(file);
      bot.placeMemory.flush();
      fs.writeFileSync(`${file}.routes.4242.tmp`, '{"version":1,"places":[');
      const next = body();
      next.emit('spawn');
      next.placeMemory.persistTo(file);
      expect(next.placeMemory.earlierRoutes()).toHaveLength(1);
      fs.writeFileSync(`${file}.routes`, '{"version":1,"pla');
      const broken = body();
      broken.emit('spawn');
      broken.placeMemory.persistTo(file);
      expect(broken.placeMemory.earlierRoutes()).toEqual([]);
      // The places themselves (here the way now) are read all the same.
      expect(broken.placeMemory.routeStops().length).toBeGreaterThan(0);
    });
  });

  it('joins when the files were written by someone else meanwhile: the ways of both are there, each with its own leg (not folded into one)', () => {
    withTempFile(file => {
      const first = walked(file, [100, 140, 200]);
      first.placeMemory.flush();
      // Another body (another process) adds a second way and saves.
      const other = body();
      other.emit('spawn');
      other.placeMemory.persistTo(file);
      for (const x of [300, 340]) other.placeMemory.routeStop({ x, y: 64, z: 0 }, 1);
      arrive(other, 'minecraft:overworld', [0.5, 66, 0.5], true);
      other.placeMemory.flush();
      // The first body learns something and saves over a file that changed since it read it.
      first.placeMemory.routeStop({ x: 7, y: 64, z: 7 }, 0);
      first.placeMemory.flush();
      const read = body();
      read.emit('spawn');
      read.placeMemory.persistTo(file);
      const legs = read.placeMemory.state.places.filter((place: any) => place.kind === 'route_old');
      expect([...new Set(legs.map((place: any) => place.leg))].sort()).toEqual([1, 2]);
      expect(legs.map((place: any) => place.position.x).sort((a: number, b: number) => a - b)).toEqual([0, 100, 140, 200, 300, 340]);
      expect(legs.every((place: any) => typeof place.leg === 'number')).toBe(true);
    });
  });

  it('after a join the ways of a dimension are still at most ROUTE_LEGS_KEPT', () => {
    withTempFile(file => {
      const bot = body();
      bot.emit('spawn');
      bot.placeMemory.persistTo(file);
      for (let leg = 0; leg < ROUTE_LEGS_KEPT + 2; leg++) {
        bot.placeMemory.routeStop({ x: 10 * leg, y: 64, z: 0 }, 0);
        arrive(bot, 'minecraft:overworld', [0.5, 66, 0.5], true);
        bot.placeMemory.flush();
      }
      const read = body();
      read.emit('spawn');
      read.placeMemory.persistTo(file);
      expect(read.placeMemory.earlierRoutes()).toHaveLength(ROUTE_LEGS_KEPT);
    });
  });
});
