import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pathfinder from 'mineflayer-pathfinder';
import { makeHandsSim, type Ground, type HandsSim } from '../helpers/handsSim.js';
import { goWith, gotoSearching } from '../../src/services/minebot/utils/primitives/walk.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// 11/30 (run 8a, fifth try): mineflayer-pathfinder's goto ends on any path_update with an empty path, a search that is only partly done (status partial: one 40 ms slice ran
// out) included, and the goal is dropped with it. goWith's keepSearching waits for the next slice of the same search instead.
const FLOOR = 64;
const flat: Ground = (x, y, z) => Math.abs(x) > 40 || Math.abs(z) > 40 ? null : y < FLOOR ? 'stone' : 'air';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/**
 * A body whose route search is scripted: setGoal starts the script (path_update answers at given times, then the goal reached), and its goto is the library's own
 * (lib/goto.js), so what the old goWith did is what the library does.
 */
const libraryGoto = createRequire(import.meta.url)('mineflayer-pathfinder/lib/goto.js') as (bot: any, goal: any) => Promise<void>;
type Answer = { at: number; status: string; path?: Array<{ x: number; y: number; z: number }>; arrive?: boolean };
function scripted(answers: Answer[]) {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0.5, FLOOR, 0.5), velocity: new Vec3(0, 0, 0), onGround: true },
    registry: {}, game: { dimension: 'overworld' }, blockAt: () => null,
  });
  const goal = new pathfinder.goals.GoalBlock(8, FLOOR, 0);
  const sets: unknown[] = [];
  let current: unknown = null;
  bot.pathfinder = {
    stop: vi.fn(() => bot.emit('path_stop')),
    goto: (g: any) => libraryGoto(bot, g),
    setGoal: (g: any) => {
      sets.push(g);
      current = g;
      if (!g) return;
      bot.emit('goal_updated', g);
      for (const answer of answers) setTimeout(() => {
        if (current !== g) return;   // a goal let go is no longer searched for
        if (answer.arrive) { bot.entity.position = new Vec3(8.5, FLOOR, 0.5); bot.emit('goal_reached', g); return; }
        // moving along: the body makes headway as the pathfinder would have it
        if (answer.path?.length) bot.entity.position = new Vec3(answer.path[0].x + 0.5, FLOOR, 0.5);
        bot.emit('path_update', { status: answer.status, path: answer.path ?? [] });
      }, answer.at);
    },
  };
  const ctx: StepContext = { bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } };
  return { bot, goal, ctx, sets };
}
const run = async <T>(promise: Promise<T>, ms: number): Promise<T> => { await vi.advanceTimersByTimeAsync(ms); return promise; };

describe('goWith keepSearching', () => {
  it('without it a partial answer with an empty path ends the walk where it stands, goal dropped (as it did)', async () => {
    const { ctx, goal, bot } = scripted([{ at: 100, status: 'partial' }, { at: 300, status: 'partial', path: [{ x: 1, y: FLOOR, z: 0 }] }, { at: 600, arrive: true }]);
    const out = await run(goWith(ctx, goal, 3000, { opened: [], leaves: 0 }), 1000);
    expect(out.reached).toBe(false);
    expect(out.error).toBeNull();
    expect(out.search).toMatchObject({ status: 'partial', nodes: 0 });
    expect(bot.entity.position.x).toBeLessThan(2);
  });

  it('with it the search goes on over the next slices, and the body walks the way that is found', async () => {
    const { ctx, goal } = scripted([{ at: 100, status: 'partial' }, { at: 300, status: 'partial' }, { at: 500, status: 'partial', path: [{ x: 1, y: FLOOR, z: 0 }] }, { at: 900, arrive: true }]);
    const out = await run(goWith(ctx, goal, 3000, { opened: [], leaves: 0 }, { keepSearching: true }), 1500);
    expect(out.reached).toBe(true);
    expect(out.stuck).toBe(false);
    expect(out.error).toBeNull();
  });

  it('a search with no step for longer than the stuck time (4 s) is not stuck for it', async () => {
    const { ctx, goal } = scripted([{ at: 500, status: 'partial' }, { at: 1500, status: 'partial' }, { at: 2500, status: 'partial' }, { at: 3500, status: 'partial' }, { at: 4500, status: 'partial' },
      { at: 5200, status: 'success', path: [{ x: 1, y: FLOOR, z: 0 }] }, { at: 6000, arrive: true }]);
    const out = await run(goWith(ctx, goal, 9000, { opened: [], leaves: 0 }, { keepSearching: true }), 7000);
    expect(out.stuck).toBe(false);
    expect(out.reached).toBe(true);
    // the same search without the option is over at its first answer
    const old = scripted([{ at: 500, status: 'partial' }, { at: 6000, arrive: true }]);
    const early = await run(goWith(old.ctx, old.goal, 9000, { opened: [], leaves: 0 }), 7000);
    expect(early.reached).toBe(false);
  });

  it('no way (noPath, an empty path): the leg ends as it did, and the outcome says noPath', async () => {
    const { ctx, goal } = scripted([{ at: 100, status: 'partial' }, { at: 250, status: 'noPath' }]);
    const out = await run(goWith(ctx, goal, 3000, { opened: [], leaves: 0 }, { keepSearching: true }), 600);
    expect(out.reached).toBe(false);
    expect(out.error).toBeNull();
    expect(out.search?.status).toBe('noPath');
  });

  it('noPath with a route that is not empty (the way to the cell nearest the goal) is the library error NoPath, as before', async () => {
    const { ctx, goal } = scripted([{ at: 100, status: 'noPath', path: [{ x: 1, y: FLOOR, z: 0 }] }]);
    const out = await run(goWith(ctx, goal, 3000, { opened: [], leaves: 0 }, { keepSearching: true }), 600);
    expect((out.error as Error).name).toBe('NoPath');
    expect(out.search?.status).toBe('noPath');
  });

  it('a time out of the search (timeout, an empty path) ends the leg without an error too, as before', async () => {
    const { ctx, goal } = scripted([{ at: 100, status: 'timeout' }]);
    const out = await run(goWith(ctx, goal, 3000, { opened: [], leaves: 0 }, { keepSearching: true }), 600);
    expect(out.error).toBeNull();
    expect(out.search?.status).toBe('timeout');
  });

  it('a search that is not over by the leg time ends the leg timed out, with the goal let go and no listeners left', async () => {
    const { ctx, goal, bot, sets } = scripted([{ at: 100, status: 'partial' }, { at: 400, status: 'partial' }]);
    const out = await run(goWith(ctx, goal, 1_500, { opened: [], leaves: 0 }, { keepSearching: true }), 3000);
    expect(out.timedOut).toBe(true);
    expect(out.reached).toBe(false);
    expect(sets.at(-1)).toBeNull();
    for (const event of ['path_update', 'goal_updated', 'goal_reached', 'path_stop']) expect(bot.listenerCount(event)).toBe(0);
  });

  it('the stop signal ends it at once (an error is thrown), and nothing is left listening', async () => {
    const { ctx, goal, bot } = scripted([{ at: 100, status: 'partial' }, { at: 1000, status: 'partial' }]);
    const stop = new AbortController();
    const running = goWith({ ...ctx, stop: stop.signal }, goal, 20_000, { opened: [], leaves: 0 }, { keepSearching: true });
    const caught = running.catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(300);
    stop.abort('test');
    expect(await caught).toBeInstanceOf(Error);
    for (const event of ['path_update', 'goal_updated', 'goal_reached', 'path_stop']) expect(bot.listenerCount(event)).toBe(0);
  });

  it('a goWith without the option is the old one: the library goto does the walk', async () => {
    const { ctx, goal, bot } = scripted([{ at: 100, status: 'success', path: [{ x: 1, y: FLOOR, z: 0 }] }, { at: 300, arrive: true }]);
    const out = await run(goWith(ctx, goal, 3000, { opened: [], leaves: 0 }), 600);
    expect(out.reached).toBe(true);
    expect(bot.listenerCount('goal_updated')).toBe(0);
  });
});

describe('goWith keepSearching in a sim of the real pathfinder', () => {
  const ctxOf = (sim: HandsSim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } });
  async function drive<T>(sim: HandsSim, promise: Promise<T>): Promise<T> {
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    for (let elapsed = 0; elapsed < 30_000 && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
    if (!settled) throw new Error('SEARCH_SIMULATION_NOT_SETTLED');
    return promise;
  }

  it('the walk to a goal in the open goes on as it did, with a search that thinks a little each slice', async () => {
    const sim = makeHandsSim(flat);
    sim.bot.pathfinder.tickTimeout = 0.011;
    const seen: string[] = [];
    sim.bot.on('path_update', (results: any) => seen.push(results.status));
    const events = ['path_update', 'goal_updated', 'goal_reached', 'path_stop'];
    const before = events.map(event => sim.bot.listenerCount(event));
    const out = await drive(sim, goWith(ctxOf(sim), new pathfinder.goals.GoalBlock(12, FLOOR, 0), 20_000, { opened: [], leaves: 0 }, { keepSearching: true }));
    expect(seen.length).toBeGreaterThan(5);
    expect(out.reached).toBe(true);
    expect(out.stuck).toBe(false);
    expect(events.map(event => sim.bot.listenerCount(event))).toEqual(before);
  });
});

describe('gotoSearching', () => {
  const fake = () => Object.assign(new EventEmitter(), { pathfinder: { setGoal: vi.fn() } });

  it('an empty partial answer waits; an empty answer of any other status ends it without an error; a goal reached ends it', async () => {
    const bot = fake(), the = {};
    const { done } = gotoSearching(bot, the);
    let state = 'pending';
    done.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    bot.emit('path_update', { status: 'partial', path: [] });
    await vi.advanceTimersByTimeAsync(5);
    expect(state).toBe('pending');
    bot.emit('path_update', { status: 'partial', path: [{ x: 1, y: 64, z: 0 }] });
    await vi.advanceTimersByTimeAsync(5);
    expect(state).toBe('pending');
    bot.emit('path_update', { status: 'noPath', path: [] });
    await vi.advanceTimersByTimeAsync(5);
    expect(state).toBe('resolved');
    expect(bot.listenerCount('path_update')).toBe(0);
    const second = gotoSearching(bot, the);
    bot.emit('goal_reached');
    await vi.advanceTimersByTimeAsync(5);
    await second.done;
    expect(bot.listenerCount('goal_reached')).toBe(0);
  });

  it('noPath and timeout with a route that is not empty reject, as goto does; a changed goal and a stopped path reject too', async () => {
    for (const [event, args, name] of [
      ['path_update', [{ status: 'noPath', path: [{ x: 1 }] }], 'NoPath'],
      ['path_update', [{ status: 'timeout', path: [{ x: 1 }] }], 'Timeout'],
      ['goal_updated', [{}], 'GoalChanged'],
      ['path_stop', [], 'PathStopped'],
    ] as const) {
      const bot = fake();
      const { done } = gotoSearching(bot, {});
      const caught = done.catch((error: Error) => error.name);
      bot.emit(event, ...args);
      await vi.advanceTimersByTimeAsync(5);
      expect(await caught).toBe(name);
    }
  });

  it('the same goal set again is no change; cancel takes the listeners off and settles', async () => {
    const bot = fake(), the = {};
    const { done, cancel } = gotoSearching(bot, the);
    bot.emit('goal_updated', the);
    expect(bot.listenerCount('goal_updated')).toBe(1);
    cancel();
    expect(bot.listenerCount('goal_updated')).toBe(0);
    expect(bot.listenerCount('path_update')).toBe(0);
    await vi.advanceTimersByTimeAsync(5);
    await done;
  });
});
