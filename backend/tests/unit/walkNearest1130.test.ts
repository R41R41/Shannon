import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pathfinder from 'mineflayer-pathfinder';
import { goWith } from '../../src/services/minebot/utils/primitives/walk.js';
import { newNearestWalk } from '../../src/services/minebot/utils/walkNearest.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// 11/30 (run 8a, sixth try): mineflayer-pathfinder answers noPath (or timeout) with the way to the cell it could reach nearest the goal, and walks it; goto ended on the answer and the
// goal was dropped with it, 115 times in one walk. goWith's walkNearest keeps the way, asks again when it is walked, and says when no way is nearer.
const FLOOR = 64;
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

type Answer = { at: number; moveTo?: number; status?: string; path?: Array<{ x: number; y: number; z: number }>; end?: boolean; arrive?: boolean };
/** A body whose route search is scripted per goal set: the n-th setGoal (a goal, not null) plays plans[n]. `end` is the way being walked to its end (the body at its last cell, not moving). */
function scripted(plans: Answer[][]) {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0.5, FLOOR, 0.5), velocity: new Vec3(0, 0, 0), onGround: true },
    registry: {}, game: { dimension: 'overworld' }, blockAt: () => null,
  });
  const goal = new pathfinder.goals.GoalBlock(40, FLOOR, 0);
  const sets: unknown[] = [];
  let moving = false, setCount = 0, last: Array<{ x: number; y: number; z: number }> = [];
  bot.pathfinder = {
    goal: null as unknown,
    stop: vi.fn(() => { moving = false; bot.emit('path_stop'); }),
    isMoving: () => moving,
    setGoal: (g: any) => {
      sets.push(g);
      bot.pathfinder.goal = g;
      moving = false;
      if (!g) return;
      bot.emit('goal_updated', g);
      const plan = plans[setCount++] ?? [];
      for (const answer of plan) setTimeout(() => {
        if (bot.pathfinder.goal !== g) return;
        if (answer.arrive) { bot.entity.position = new Vec3(40.5, FLOOR, 0.5); moving = false; bot.emit('goal_reached', g); return; }
        if (answer.end) { bot.entity.position = new Vec3(last[last.length - 1].x + 0.5, FLOOR, 0.5); moving = false; return; }
        if (answer.moveTo !== undefined) bot.entity.position = new Vec3(answer.moveTo + 0.5, FLOOR, 0.5);
        last = answer.path ?? [];
        moving = last.length > 0;
        bot.emit('path_update', { status: answer.status ?? 'success', path: last });
      }, answer.at);
    },
  };
  const ctx: StepContext = { bot, stop: new AbortController().signal, deadline: Date.now() + 120_000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } };
  return { bot, goal, ctx, sets };
}
const run = async <T>(promise: Promise<T>, ms: number): Promise<T> => { await vi.advanceTimersByTimeAsync(ms); return promise; };
const way = (to: number) => [{ x: to, y: FLOOR, z: 0 }];
const near = () => ({ toward: { x: 40, z: 0 }, gain: 2, state: newNearestWalk() });

describe('walkNearest: the way to the cell nearest the goal is walked and asked for again', () => {
  it('noPath with a way that brings the body nearer: the walk goes on (no error), the way ends, the search is asked again, and the second answer arrives', async () => {
    const { ctx, goal, sets } = scripted([[{ at: 100, status: 'noPath', path: way(12) }, { at: 1500, end: true }], [{ at: 200, arrive: true }]]);
    const walkNearest = near();
    const out = await run(goWith(ctx, goal, 8000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 4000);
    expect(out.reached).toBe(true);
    expect(out.error).toBeNull();
    expect(walkNearest.state).toMatchObject({ walks: 1, replans: 1, nomore: false });
    expect(walkNearest.state.ms).toBeGreaterThan(1000);
    expect(walkNearest.state.metres).toBeGreaterThan(10);
    expect(sets.filter(Boolean)).toHaveLength(2);
    expect(out.nearest).toBe(walkNearest.state);
    expect(out.searchMs).toBeGreaterThan(0);
  });
  it('a timeout with a way is the same', async () => {
    const { ctx, goal } = scripted([[{ at: 100, status: 'timeout', path: way(9) }, { at: 1200, end: true }], [{ at: 200, arrive: true }]]);
    const out = await run(goWith(ctx, goal, 8000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest: near() }), 3000);
    expect(out.reached).toBe(true);
  });
  it('noPath whose way is not 2 m nearer than the feet: it ends at once as noPath, and says no way is nearer', async () => {
    const { ctx, goal } = scripted([[{ at: 100, status: 'noPath', path: way(1) }]]);
    const walkNearest = near();
    const out = await run(goWith(ctx, goal, 8000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 2000);
    expect(out.reached).toBe(false);
    expect((out.error as Error)?.name).toBe('NoPath');
    expect(walkNearest.state.nomore).toBe(true);
  });
  it('the second answer is noPath again with no gain: it ends, nomore (the walk ends at once, without the 15 s of waiting)', async () => {
    const { ctx, goal } = scripted([[{ at: 100, status: 'noPath', path: way(12) }, { at: 1500, end: true }], [{ at: 200, status: 'noPath', path: way(13) }]]);
    const walkNearest = near();
    const out = await run(goWith(ctx, goal, 8000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 4000);
    expect(out.reached).toBe(false);
    expect((out.error as Error)?.name).toBe('NoPath');
    expect(walkNearest.state).toMatchObject({ walks: 1, replans: 1, nomore: true });
  });
  it('a leg that runs out of its time while the body moves along the way keeps the goal and the way; the next leg goes on with them (no new search)', async () => {
    const { ctx, goal, sets } = scripted([[{ at: 100, status: 'noPath', path: way(12) }, { at: 6000, end: true }], [{ at: 200, arrive: true }]]);
    const walkNearest = near();
    const first = await run(goWith(ctx, goal, 2000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 3000);
    expect(first.timedOut).toBe(true);
    expect(sets.filter(Boolean)).toHaveLength(1);
    expect(sets[sets.length - 1]).toBe(goal);   // not dropped (no setGoal(null) after it)
    const second = await run(goWith(ctx, goal, 8000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 6000);
    expect(sets.filter(Boolean).length).toBeLessThanOrEqual(2);
    expect(second.reached).toBe(true);
  });
  it('without walkNearest a noPath answer with a way ends the walk and drops the goal, as it did', async () => {
    const { ctx, goal, sets } = scripted([[{ at: 100, status: 'noPath', path: way(12) }]]);
    const out = await run(goWith(ctx, goal, 8000, { opened: [], leaves: 0 }, { keepSearching: true }), 2000);
    expect((out.error as Error)?.name).toBe('NoPath');
    expect(sets[sets.length - 1]).toBeNull();
  });
  it('a leg that ends on its time while still searching drops the goal, as before', async () => {
    const { ctx, goal, sets } = scripted([[{ at: 100, status: 'partial', path: [] }]]);
    const out = await run(goWith(ctx, goal, 1500, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest: near() }), 3000);
    expect(out.timedOut).toBe(true);
    expect(sets[sets.length - 1]).toBeNull();
  });

  // The search ran while the body walked a partial way to the cell nearest then; the answer comes from a body that is somewhere else.
  it('a bad answer from a body that walked 2 m or more since the search began: the search is asked once more, from where it is, and a good answer then is walked', async () => {
    const { ctx, goal, sets } = scripted([[{ at: 300, moveTo: 6, status: 'noPath', path: way(7) }], [{ at: 200, status: 'noPath', path: way(30), moveTo: 6 }, { at: 1500, end: true }], [{ at: 200, arrive: true }]]);
    const walkNearest = near();
    const out = await run(goWith(ctx, goal, 9000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 5000);
    expect(out.reached).toBe(true);
    expect(sets.filter(Boolean).length).toBeGreaterThanOrEqual(2);
    expect(walkNearest.state.nomore).toBe(false);
    expect(walkNearest.state.walks).toBe(1);
  });
  it('a second bad answer ends the walk: the search is asked once more, not again and again (two searches, then nomore)', async () => {
    const { ctx, goal, sets } = scripted([[{ at: 300, moveTo: 6, status: 'noPath', path: way(7) }], [{ at: 200, moveTo: 12, status: 'noPath', path: way(13) }], [{ at: 200, moveTo: 18, status: 'noPath', path: way(19) }]]);
    const walkNearest = near();
    const out = await run(goWith(ctx, goal, 9000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 4000);
    expect((out.error as Error)?.name).toBe('NoPath');
    expect(walkNearest.state.nomore).toBe(true);
    expect(walkNearest.state.replans).toBe(1);
    expect(sets.filter(Boolean)).toHaveLength(2);
  });
  it('an empty way with noPath (the feet are the nearest) ends at once as nomore from a body that had not moved; it was a plain end with no error before', async () => {
    const { ctx, goal } = scripted([[{ at: 100, status: 'noPath', path: [] }]]);
    const walkNearest = near();
    const out = await run(goWith(ctx, goal, 8000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 2000);
    expect((out.error as Error)?.name).toBe('NoPath');
    expect(walkNearest.state.nomore).toBe(true);
  });
  it('an empty way with noPath from a body that walked meanwhile: asked once more, then ends', async () => {
    const { ctx, goal, sets } = scripted([[{ at: 300, moveTo: 5, status: 'noPath', path: [] }], [{ at: 200, status: 'noPath', path: [] }]]);
    const walkNearest = near();
    const out = await run(goWith(ctx, goal, 8000, { opened: [], leaves: 0 }, { keepSearching: true, walkNearest }), 3000);
    expect((out.error as Error)?.name).toBe('NoPath');
    expect(sets.filter(Boolean)).toHaveLength(2);
    expect(walkNearest.state.nomore).toBe(true);
  });
});
