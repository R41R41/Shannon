import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 11/30 (run 8a, sixth try): 328 s of 483 s went on the walk to a group, and the walk looked at nothing but the group. It now ends in a cell that sees an enderman the hunt may go for
// (SightGoal), stops for one that comes in sight, and for a danger, within half a second; and a walk the search says has no way nearer ends at once.
const script = vi.hoisted(() => ({
  movements: {} as any, calls: 0, goals: [] as any[], options: [] as any[], ends: [] as any[],
  leg: (_n: number, _look: () => string | null, _options: any, _goal: any): { noPath?: boolean; reached?: boolean } => ({ noPath: true }),
}));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({
  walkMovements: () => script.movements,
  goWith: async (_ctx: unknown, goal: unknown, _ms: number, _notes: unknown, options: any) => {
    const n = script.calls++;
    script.goals.push(goal); script.options.push(options);
    vi.advanceTimersByTime(1_000);
    let ended: string | undefined;
    const look = () => { const why = options?.until?.() ?? null; if (why && !ended) ended = why; return why; };
    const said = script.leg(n, look, options, goal);
    if (ended) return { reached: false, timedOut: false, stuck: false, error: new Error('PathStopped'), search: null, opens: [], ended };
    return { reached: !!said.reached, timedOut: !said.noPath && !said.reached, stuck: false, error: said.noPath ? new Error('NoPath') : null, search: said.noPath ? { status: 'noPath', nodes: 0 } : { status: 'success', nodes: 20 }, opens: [] };
  },
}));
vi.mock('../../src/services/minebot/utils/huntStageLog.js', async (importOriginal: any) => {
  const real = await importOriginal();
  return { ...real, huntWalkEnd: (...args: any[]) => { script.ends.push(args); return real.huntWalkEnd(...args); } };
});

import { inFailedGroup, moveToGroup } from '../../src/services/minebot/utils/huntEndermanMove.js';
import { SIGHT_FAR_M, SIGHT_NEAR_M, SightGoal } from '../../src/services/minebot/utils/huntSightGoal.js';
import { bodyReader } from '../../src/services/minebot/utils/localMap.js';

// Made-up world: ground at y 63 (feet at 64); a lava shaft at x 10..12, z -1..1 (cells at its sides are rims); an optional wall (z -3..3, x = WALL, 6 high).
const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
let WALL: number | null = null;
/** A closed pit 5 x 5 and 7 deep at x 2..6, z -2..2 (its floor at y 56). */
let PIT = false;
const inPit = (x: number, z: number) => x >= 2 && x <= 6 && Math.abs(z) <= 2;
const inShaft = (x: number, z: number) => x >= 10 && x <= 12 && Math.abs(z) <= 1;
function world(feet = { x: 0, y: 64, z: 0 }) {
  const position = new Vec3(feet.x + 0.5, feet.y, feet.z + 0.5);
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, position, onGround: true },
    pathfinder: { movements: {}, setMovements() {}, stop() {}, setGoal: vi.fn(), goal: undefined as unknown },
    game: { dimension: 'minecraft:the_nether' }, registry, edgeGuard: { stops: 0 }, entities: {} as Record<number, any>,
    blockAt: (p: Vec3) => {
      const at = p.floored();
      let name = 'air';
      if (at.y <= 63) name = inShaft(at.x, at.z) ? (at.y === 63 ? 'lava' : 'air') : 'stone';
      if (PIT && inPit(at.x, at.z) && at.y > 56 && at.y <= 63) name = 'air';
      if (WALL !== null && at.x === WALL && at.y >= 64 && at.y <= 69 && Math.abs(at.z) <= 3) name = 'stone';
      return { name, boundingBox: name === 'air' || name === 'lava' ? 'empty' : 'block', position: at };
    },
  });
  const ctx: any = { bot, deadline: Date.now() + 600_000, stop: new AbortController().signal };
  return { bot, ctx, position };
}
const enderman = (id: number, x: number, y: number, z: number) => ({ id, name: 'enderman', position: new Vec3(x, y, z), isValid: true, metadata: [0, null, false, false] });
const move = (x: number, y: number, z: number) => Object.assign(new Vec3(x, y, z), {});
const GROUP = { x: 90.5, y: 64, z: 0.5, n: 3, d: 90 };

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000);
  script.calls = 0; script.goals = []; script.options = []; script.ends = []; WALL = null; PIT = false;
  script.movements = { canDig: true, maxDropDown: 4 };
  script.leg = () => ({ noPath: true });
});
afterEach(() => { vi.useRealTimers(); });

describe('SightGoal: the group\'s own end, and the cells that see one the hunt may go for', () => {
  const goalFor = (bot: any, budget?: number) => { const read = bodyReader(bot); return new SightGoal(90, 64, 0, 8, read, () => false, budget); };
  const targets = (...list: Array<[number, number, number, number]>) => list.map(([id, x, y, z]) => ({ id, x, y, z }));
  it('the group\'s end is as it was (8 m of the group), with no target', () => {
    const { bot } = world();
    const goal = goalFor(bot);
    expect(goal.isEnd({ x: 85, y: 64, z: 0 })).toBe(true);
    expect(goal.isEnd({ x: 70, y: 64, z: 0 })).toBe(false);
  });
  it('a cell with a clear line to one 14 to 60 m off and at most 6 higher or lower is an end; the bounds are taken in on both sides', () => {
    const { bot } = world();
    const goal = goalFor(bot);
    // the cell (0, 64, 0): its centre is 0.5; a target d m east of it, dy higher
    for (const [d, dy, ok] of [[30, 0, true], [SIGHT_NEAR_M - 0.5, 0, false], [SIGHT_NEAR_M + 0.5, 0, true], [SIGHT_FAR_M + 1, 0, false], [SIGHT_FAR_M - 1, 0, true], [30, 6, true], [30, 7, false]] as const) {
      const each = goalFor(bot);
      each.setTargets(targets([5, 0.5 + d, 64 + dy, 0.5]));
      expect(each.isEnd({ x: 0, y: 64, z: 0 }), `d ${d} dy ${dy}`).toBe(ok);
    }
  });
  it('a wall between: not an end; the same cell with the wall gone is', () => {
    const w = world();
    const goal = goalFor(w.bot);
    goal.setTargets(targets([5, 40.5, 64, 0.5]));
    WALL = 15;
    expect(goal.isEnd({ x: 0, y: 64, z: 0 })).toBe(false);
    WALL = null;
    const open = goalFor(w.bot);
    open.setTargets(targets([5, 40.5, 64, 0.5]));
    expect(open.isEnd({ x: 0, y: 64, z: 0 })).toBe(true);
    expect(open.lastSeen).toBe(5);
  });
  it('a cell beside a long fall is no end, however clear the line', () => {
    const { bot } = world();
    const read = bodyReader(bot);
    const goal = new SightGoal(90, 64, 0, 8, read, (x, y, z) => x === 9 && y === 64 && z === 0);
    goal.setTargets(targets([5, 40.5, 64, 0.5]));
    expect(goal.isEnd({ x: 9, y: 64, z: 0 })).toBe(false);
    expect(goal.isEnd({ x: 8, y: 64, z: 0 })).toBe(true);
  });
  it('each cell is read once, and the lines are read for a budget of time; past it the goal is the group\'s alone', () => {
    const { bot } = world();
    const goal = goalFor(bot);
    goal.setTargets(targets([5, 40.5, 64, 0.5]));
    goal.isEnd({ x: 0, y: 64, z: 0 }); goal.isEnd({ x: 0, y: 64, z: 0 });
    expect(goal.stats.checks).toBe(1);
    const none = goalFor(bot, -1);
    none.setTargets(targets([5, 40.5, 64, 0.5]));
    expect(none.isEnd({ x: 0, y: 64, z: 0 })).toBe(false);
    expect(none.stats.over).toBe(true);
    expect(none.isEnd({ x: 85, y: 64, z: 0 })).toBe(true);
  });
  it('only the nearest SIGHT_TARGETS (8) are looked at', () => {
    const { bot } = world();
    const goal = goalFor(bot);
    goal.setTargets(Array.from({ length: 12 }, (_, i) => ({ id: i + 1, x: 40.5, y: 64, z: 0.5 + i })));
    goal.isEnd({ x: 0, y: 64, z: 0 });
    expect(goal.lastSeen).toBe(1);
    expect(goal.stats.checks).toBe(1);
  });
});

describe('the walk to a group ends where one is in sight, and stops for one that comes in sight', () => {
  const targets = (bot: any) => () => Object.values(bot.entities) as any[];
  it('the leg reaches a cell that sees one: the walk is over there, arrived, no group is marked, and the line of its end says so', async () => {
    const { ctx, bot, position } = world();
    bot.entities[5] = enderman(5, 40.5, 64, 0.5);
    position.x = -25.5;   // the walk begins where #5 is 66 m off (out of the bounds): nothing is in sight yet
    script.leg = (_n, _look, _o, goal) => { position.x = 0.5; expect(goal.isEnd({ x: 0, y: 64, z: 0 })).toBe(true); return { reached: true }; };
    const out = await moveToGroup(ctx, GROUP, { targets: targets(bot) });
    expect(out.sighted).toMatchObject({ id: 5 });
    expect(out.moved).toBe(true);
    expect(out.useless).toBeUndefined();
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
    expect(out.words).toContain('#5');
    expect(out.words).not.toMatch(/\(-?\d+,\s*-?\d+,\s*-?\d+\)/u);
    const line = script.ends[script.ends.length - 1];
    expect(line[0]).toBe('目の見える狙える相手が出たので止めた');
    expect(line[5]).toContain('見える所: 着いて終わった');
    expect(line[5]).toContain('視線');
  });
  it('one comes in sight while the body walks: stopped within half a second of it, ended "stopped for it" in the line, no group marked', async () => {
    const { ctx, bot, position } = world({ x: -25, y: 64, z: 0 });
    bot.entities[5] = enderman(5, 40.5, 64, 0.5);
    script.leg = (_n, look) => {
      for (let i = 0; i < 3; i++) { vi.advanceTimersByTime(250); expect(look()).toBeNull(); }
      position.x = 0.5;
      vi.advanceTimersByTime(600);
      expect(look()).toBe('sight');
      return { noPath: false };
    };
    const out = await moveToGroup(ctx, GROUP, { targets: targets(bot) });
    expect(out.sighted?.id).toBe(5);
    expect(script.calls).toBe(1);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
    expect(script.ends[script.ends.length - 1][5]).toContain('途中で見えて止めた');
  });
  it('one in sight where the walk began is not stopped for (three that failed in a row move the hunt)', async () => {
    const { ctx, bot } = world();
    bot.entities[5] = enderman(5, 30.5, 64, 0.5);
    script.leg = (_n, look) => { for (let i = 0; i < 6; i++) { vi.advanceTimersByTime(500); expect(look()).toBeNull(); } return { noPath: true }; };
    const out = await moveToGroup(ctx, GROUP, { targets: targets(bot) });
    expect(out.sighted).toBeUndefined();
  });
  it('no target given, or one that is not in the list the hunt gave: the walk does not stop for it (as before)', async () => {
    const { ctx, bot, position } = world({ x: -25, y: 64, z: 0 });
    bot.entities[5] = enderman(5, 40.5, 64, 0.5);
    script.leg = (_n, look) => { position.x = 0.5; vi.advanceTimersByTime(600); expect(look()).toBeNull(); return { noPath: true }; };
    expect((await moveToGroup(ctx, GROUP)).sighted).toBeUndefined();
    script.calls = 0;
    expect((await moveToGroup(ctx, GROUP, { targets: () => [] })).sighted).toBeUndefined();
    expect(script.goals[0].constructor.name).toBe('GoalNear');
  });
  it('on a rim the walk does not stop for one in sight (it goes on to a cell that is none)', async () => {
    const { ctx, bot, position } = world({ x: -25, y: 64, z: 0 });
    bot.entities[5] = enderman(5, 40.5, 64, 0.5);
    script.leg = (_n, look) => {
      position.x = 9.5;   // beside the shaft
      vi.advanceTimersByTime(600);
      expect(look()).toBeNull();
      position.x = 0.5;
      vi.advanceTimersByTime(600);
      expect(look()).toBe('sight');
      return { noPath: false };
    };
    const out = await moveToGroup(ctx, GROUP, { targets: targets(bot) });
    expect(out.sighted?.id).toBe(5);
  });
  it('a danger is seen by the same look (twice a second), and the walk does not wait for the end of its leg', async () => {
    const { ctx, bot } = world();
    let danger: any = null;
    script.leg = (_n, look) => { vi.advanceTimersByTime(600); expect(look()).toBeNull(); danger = { name: 'piglin', how: 'near' }; vi.advanceTimersByTime(600); expect(look()).toBe('threat'); return { noPath: false }; };
    const out = await moveToGroup(ctx, GROUP, { watch: () => danger, targets: targets(bot) });
    expect(out.threat).toMatchObject({ name: 'piglin' });
    expect(script.calls).toBe(1);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
  });
  it('the search says no way is nearer: the walk ends at once as blocked (marked as before), not after two legs or fifteen seconds', async () => {
    const { ctx, bot } = world();
    script.leg = (_n, _look, options) => { options.walkNearest.state.nomore = true; return { noPath: true }; };
    const out = await moveToGroup(ctx, GROUP, { targets: targets(bot) });
    expect(script.calls).toBe(1);
    expect(out.moved).toBe(false);
    expect(out.useless).toBe(true);
    expect(out.words).toContain('行き詰まった');
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(true);
  });
  it('the leg is asked with the group\'s own pocket test untouched, and the nearest walk on (the way is kept)', async () => {
    const { ctx, bot } = world();
    script.leg = () => ({ noPath: true });
    await moveToGroup(ctx, GROUP, { targets: targets(bot) });
    expect(script.options[0].walkNearest).toMatchObject({ gain: 2, toward: { x: GROUP.x, z: GROUP.z } });
    expect(script.options[0].keepSearching).toBe(true);
    expect(move(0, 0, 0)).toBeDefined();
  });
});

describe('the targets of the walk, its range and its start (review of 77a927e8)', () => {
  const targets = (bot: any) => () => Object.values(bot.entities) as any[];
  it('a target 100 m from the body is the goal own from the start: the cell that sees it ends the search (the group is 116 m off, the pick range does not matter here)', async () => {
    const { ctx, bot } = world({ x: -25, y: 64, z: 0 });
    bot.entities[5] = enderman(5, 75.5, 64, 0.5);
    script.leg = (_n, _look, _o, goal) => {
      expect(goal.isEnd({ x: -25, y: 64, z: 0 })).toBe(false);
      expect(goal.isEnd({ x: 30, y: 64, z: 0 })).toBe(true);
      return { noPath: true };
    };
    await moveToGroup(ctx, { ...GROUP, x: 100.5 }, { targets: targets(bot) });
    expect(script.calls).toBeGreaterThanOrEqual(1);
  });
  it('range 40: no walk stops for one 45 m off (it would not be picked), and one 30 m off is; range 17: the goal is the own goal of the group and nothing stops it', async () => {
    const { ctx, bot, position } = world({ x: -25, y: 64, z: 0 });
    bot.entities[5] = enderman(5, 20.5, 64, 0.5);   // 45 m from x -25
    script.leg = (_n, look, _o, goal) => {
      position.x = -25.5 + 0;
      vi.advanceTimersByTime(600);
      expect(look()).toBeNull();
      expect(goal.isEnd({ x: -25, y: 64, z: 0 })).toBe(false);
      position.x = -9.5;   // 30 m
      vi.advanceTimersByTime(600);
      expect(look()).toBe('sight');
      return { noPath: false };
    };
    const out = await moveToGroup(ctx, GROUP, { targets: targets(bot), range: 40 });
    expect(out.sighted?.id).toBe(5);
    script.calls = 0;
    const second = world({ x: -25, y: 64, z: 0 });
    second.bot.entities[5] = enderman(5, -5.5, 64, 0.5);   // 20 m
    script.leg = (_n, look) => { vi.advanceTimersByTime(600); expect(look()).toBeNull(); return { noPath: true }; };
    const out2 = await moveToGroup(second.ctx, GROUP, { targets: targets(second.bot), range: 17 });
    expect(out2.sighted).toBeUndefined();
    expect(script.goals[script.goals.length - 1].constructor.name).toBe('GoalNear');
  });
  it('one in sight where the walk began is no end of the goal either (the cell it began in is not the end of a walk that was begun to move the hunt)', async () => {
    const { ctx, bot } = world();
    bot.entities[5] = enderman(5, 30.5, 64, 0.5);
    bot.entities[6] = enderman(6, 20.5, 64, 12.5);
    WALL = null;
    script.leg = (_n, _look, _o, goal) => {
      expect(goal.isEnd({ x: 0, y: 64, z: 0 })).toBe(false);   // #5 is in sight from here: left out; #6 too (both 20 m off or more, clear)
      return { noPath: true };
    };
    await moveToGroup(ctx, GROUP, { targets: targets(bot) });
    expect(script.calls).toBeGreaterThanOrEqual(1);
  });
  it('a route that is a success and does not end at the group (it ends where one is in sight) is looked at for a closed pit it drops into, as a route with no way was', async () => {
    PIT = true;
    const { ctx, bot } = world({ x: 10, y: 64, z: 0 });
    bot.entities[5] = enderman(5, 40.5, 64, 0.5);
    const into = move(3, 57, 0), elsewhere = move(20, 64, 0);
    script.movements = { canDig: true, getNeighbors: () => [into, elsewhere] };
    let before = -1, after = -1;
    script.leg = (n, _look, options) => {
      if (n > 0) return { noPath: true };
      before = script.movements.getNeighbors(move(3, 64, 0)).length;
      options.onRoute([move(10, 64, 0), move(3, 64, 0), move(3, 57, 0)], 'success');
      return { noPath: false, reached: false };
    };
    await moveToGroup(ctx, GROUP, { targets: targets(bot) });
    await Promise.resolve();
    after = script.movements.getNeighbors(move(3, 64, 0)).length;
    expect(before).toBe(2);
    expect(after).toBe(1);
  });
  it('a success that ends at the group (a pit with the group in it) is walked into, as before', async () => {
    PIT = true;
    const { ctx, bot } = world({ x: 10, y: 64, z: 0 });
    script.movements = { canDig: true, getNeighbors: () => [move(3, 57, 0), move(20, 64, 0)] };
    script.leg = (_n, _look, options) => { options.onRoute([move(10, 64, 0), move(3, 64, 0), move(3, 57, 0)], 'success'); return { noPath: true }; };
    await moveToGroup(ctx, { x: 4.5, y: 57, z: 0.5, n: 3, d: 12 }, { targets: targets(bot) });
    expect(script.movements.getNeighbors(move(3, 64, 0)).length).toBe(2);
  });
});

describe('SightGoal: the time the lines may take', () => {
  const read = () => bodyReader(world().bot);
  const T = (x: number, z = 0.5, id = 5) => ({ id, x, y: 64, z });
  it('a leg has its own budget: its cells are read until it is used up, the next leg reads again, and a cell skipped for the budget is not remembered as unseen', () => {
    const goal = new SightGoal(90, 64, 0, 8, read(), () => false, 1500, 60, -1);
    goal.setTargets([T(40.5)]);
    expect(goal.isEnd({ x: 0, y: 64, z: 0 })).toBe(false);   // the leg's budget is none: not read
    expect(goal.stats.checks).toBe(0);
    expect(goal.stats.over).toBe(false);
    const fresh = new SightGoal(90, 64, 0, 8, read(), () => false, 1500, 60, 250);
    fresh.setTargets([T(40.5)]);
    expect(fresh.isEnd({ x: 0, y: 64, z: 0 })).toBe(true);
  });
  it('the whole walk has a budget of its own; past it nothing is read and it says when (in seconds) it ran out', () => {
    const goal = new SightGoal(90, 64, 0, 8, read(), () => false, -1);
    goal.setTargets([T(40.5)]);
    expect(goal.isEnd({ x: 0, y: 64, z: 0 })).toBe(false);
    expect(goal.stats.over).toBe(true);
    expect(goal.stats.overAt).not.toBeNull();
  });
  it('targets that stood where they stood keep what was read; one that moved more than a metre drops it', () => {
    const goal = new SightGoal(90, 64, 0, 8, read(), () => false);
    goal.setTargets([T(40.5)]);
    goal.isEnd({ x: 0, y: 64, z: 0 });
    expect(goal.stats.checks).toBe(1);
    goal.setTargets([T(40.9)]);
    goal.isEnd({ x: 0, y: 64, z: 0 });
    expect(goal.stats.checks).toBe(1);
    goal.setTargets([T(43.5)]);
    goal.isEnd({ x: 0, y: 64, z: 0 });
    expect(goal.stats.checks).toBe(2);
  });
  it('the farthest it looks is the one it was given', () => {
    const goal = new SightGoal(90, 64, 0, 8, read(), () => false, 1500, 36);
    goal.setTargets([T(45.5)]);
    expect(goal.isEnd({ x: 0, y: 64, z: 0 })).toBe(false);
    goal.setTargets([T(30.5)]);
    expect(goal.isEnd({ x: 0, y: 64, z: 0 })).toBe(true);
  });
});

describe('the goal reads the endermen of the group first', () => {
  it('ten endermen near the body that cannot be seen do not crowd out the two of the group 90 m off: the walk ends where one of the group is in sight', async () => {
    const { ctx, bot } = world();
    // ten that stand 10 m from the cell read below (under SIGHT_NEAR_M: never an end), nearer the body than the group's two
    for (let i = 0; i < 10; i++) bot.entities[20 + i] = enderman(20 + i, 40.5, 64, -3 + i * 0.5);
    bot.entities[5] = enderman(5, 85.5, 64, 2.5);
    bot.entities[6] = enderman(6, 88.5, 64, -2.5);
    let seen: number | null = null;
    script.leg = (_n, _look, _o, goal) => { seen = goal.seen(30, 64, 0); return { noPath: true }; };
    await moveToGroup(ctx, GROUP, { targets: () => Object.values(bot.entities) as any[] });
    expect([5, 6]).toContain(seen);
  });
});
