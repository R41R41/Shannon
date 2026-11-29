import { describe, expect, it } from 'vitest';
import { carryOf, goByLongRoute, legSeconds, LONG_ROUTE_MIN_M, type LegWalk } from '../../src/services/minebot/utils/longRouteGo.js';
import { StepStopped, type StepContext } from '../../src/services/minebot/utils/primitives/common.js';

/** A body in the overworld on flat ground (stone to y 63) over chunks 0..40 by -4..4, standing at the start. */
function fakeWorld(x = 4, z = 4) {
  const ground = { minY: -64, sections: Array.from({ length: 24 }, () => ({ isEmpty: () => false })), getBlockStateId: (p: { y: number }) => (p.y <= 63 ? 1 : 0) };
  const columns: Array<{ chunkX: number; chunkZ: number; column: typeof ground }> = [];
  for (let cx = 0; cx <= 40; cx++) for (let cz = -4; cz <= 4; cz++) columns.push({ chunkX: cx, chunkZ: cz, column: ground });
  const bot: any = {
    username: 'Me', game: { dimension: 'overworld' }, entity: { position: { x, y: 64, z } }, entities: {},
    registry: { blocksByStateId: { 0: { name: 'air' }, 1: { name: 'stone' } } },
    world: { getColumns: () => columns, getColumn: (cx: number, cz: number) => (cx >= 0 && cx <= 40 && cz >= -4 && cz <= 4 ? ground : null) },
    inventory: { items: () => [] },
    on: () => {},
  };
  const ctx = { bot, stop: new AbortController().signal, deadline: Date.now() + 3_600_000, facing: 'north' as const, base: { x, y: 64, z } } as unknown as StepContext;
  return { bot, ctx };
}

describe('a far go along the route', () => {
  it('leaves a near go to the go itself', async () => {
    const { ctx } = fakeWorld();
    const walk: LegWalk = async () => { throw new Error('no walk expected'); };
    expect(await goByLongRoute(ctx, { x: 4 + LONG_ROUTE_MIN_M - 20, z: 4 }, walk)).toBeNull();
  });

  it('leaves the Nether and the End to the go too', async () => {
    const { ctx, bot } = fakeWorld();
    bot.game.dimension = 'the_nether';
    expect(await goByLongRoute(ctx, { x: 500, z: 4 }, async () => ({ ok: true, text: '' }))).toBeNull();
  });

  it('walks the waypoints to the goal with the floor of each, says what it did, and writes the one log line', async () => {
    const { ctx, bot } = fakeWorld();
    const walked: Array<{ x: number; z: number; floorY: number | null; seconds: number }> = [];
    const walk: LegWalk = async (cell, seconds) => { walked.push({ ...cell, seconds }); bot.entity.position.x = cell.x; bot.entity.position.z = cell.z; return { ok: true, text: '' }; };
    const lines: string[] = [];
    const result = await goByLongRoute(ctx, { x: 404, z: 4 }, walk, { emit: line => lines.push(line) });
    expect(result?.arrived).toBe(true);
    expect(walked.length).toBeGreaterThanOrEqual(6);
    expect(walked.every(w => w.floorY === 57)).toBe(true);
    expect(walked.every(w => w.seconds >= 20 && w.seconds <= 90)).toBe(true);
    expect(Math.abs(walked[walked.length - 1]!.x - 404)).toBeLessThan(16);
    expect(result?.text).toMatch(/遠くへの道を地図で決め/u);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/^longroute end=arrived predicted=\d+s actual=\d+s /u);
    expect(lines[0]).not.toMatch(/404/u);
  });

  it('a leg the walk cannot do ends the trip with the way it got and why, and the go goes on by itself after', async () => {
    const { ctx, bot } = fakeWorld();
    let calls = 0;
    const walk: LegWalk = async cell => {
      calls++;
      if (calls <= 2) { bot.entity.position.x = cell.x; bot.entity.position.z = cell.z; return { ok: true, text: '' }; }
      return { ok: false, text: 'no way', reason: 'no_path' };
    };
    const result = await goByLongRoute(ctx, { x: 404, z: 4 }, walk, { emit: () => {} });
    expect(result?.arrived).toBe(false);
    expect(result?.summary.end).toBe('gave_up');
    expect(result?.summary.progressM).toBeGreaterThan(100);
    expect(result?.text).toMatch(/止めた.*残り \d+m.*理由：/u);
  });

  it('a go cut from outside keeps the trip for the go that follows, which goes on with its clock', async () => {
    const { ctx, bot } = fakeWorld();
    let calls = 0;
    const cutting: LegWalk = async cell => {
      calls++;
      if (calls === 3) throw new StepStopped('reflex');
      bot.entity.position.x = cell.x; bot.entity.position.z = cell.z;
      return { ok: true, text: '' };
    };
    await expect(goByLongRoute(ctx, { x: 404, z: 4 }, cutting, { emit: () => {} })).rejects.toBeInstanceOf(StepStopped);
    expect(carryOf(bot)).toBeDefined();
    const walk: LegWalk = async cell => { bot.entity.position.x = cell.x; bot.entity.position.z = cell.z; return { ok: true, text: '' }; };
    const result = await goByLongRoute(ctx, { x: 404, z: 4 }, walk, { emit: () => {} });
    expect(result?.summary.resumed).toBe(true);
    expect(result?.arrived).toBe(true);
    expect(carryOf(bot)).toBeUndefined();
  });

  it('a leg gets seconds from its length: 20 and then 0.4 s a metre, at most 90', () => {
    expect(legSeconds(64)).toBe(46);
    expect(legSeconds(1000)).toBe(90);
  });
});
