import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The legs of the walk are scripted as in huntGroupWalk1130: each call to goWith takes 5 s of the (fake) clock, lets the script move the body, and says how the leg ended.
const script = vi.hoisted(() => ({ leg: (_n: number): { stuck?: boolean; noPath?: boolean } => ({}), calls: 0, options: [] as unknown[] }));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({
  walkMovements: () => ({ canDig: true, maxDropDown: 4 }),
  goWith: async (_ctx: unknown, _goal: unknown, _ms: number, _notes: unknown, options: unknown) => {
    const n = script.calls++;
    script.options.push(options);
    vi.advanceTimersByTime(5_000);
    const said = script.leg(n);
    return { reached: false, timedOut: !said.stuck && !said.noPath, stuck: !!said.stuck, error: said.noPath ? new Error('NoPath') : null, search: said.noPath ? { status: 'noPath', nodes: 0 } : { status: 'success', nodes: 20 }, opens: [] };
  },
}));

// 11/30 fix 8 (C4): the line of a walk's end is caught as it is made.
const walkEnds = vi.hoisted(() => [] as string[]);
vi.mock('../../src/services/minebot/utils/huntStageLog.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/huntStageLog.js')>();
  return { ...actual, huntWalkEnd: (reason: string, seconds: number, from: number, to: number, _sink?: unknown, detail = '') => actual.huntWalkEnd(reason, seconds, from, to, line => walkEnds.push(line), detail) };
});
import { walkDetail } from '../../src/services/minebot/utils/huntStageLog.js';
import { inFailedGroup, keepOutOfPockets, moveTarget, moveToGroup, POCKET_FILTER_MS, POCKET_REPLANS } from '../../src/services/minebot/utils/huntEndermanMove.js';

// Made-up worlds only: ground at y 63 (feet at 64) with a square hollow cut into it; a plain everywhere else.
const FLOOR = 63;
type Shape = (x: number, y: number, z: number) => boolean;
const hollow = (depth: number, at = { x: 0, z: 0 }): Shape => (x, y, z) => y <= FLOOR && !(Math.abs(x - at.x) <= 2 && Math.abs(z - at.z) <= 2 && y > FLOOR - depth);
function worldBot(solid: Shape, feet: { x: number; y: number; z: number }, unloaded: (x: number, y: number, z: number) => boolean = () => false) {
  return {
    entity: { id: 1, position: new Vec3(feet.x + 0.5, feet.y, feet.z + 0.5), onGround: true },
    pathfinder: { movements: {}, setMovements() {}, stop() {}, setGoal() {} },
    game: { dimension: 'minecraft:the_nether' },
    edgeGuard: { stops: 0 },
    entities: {} as Record<number, any>,
    blockAt: (p: Vec3) => {
      const at = p.floored();
      if (unloaded(at.x, at.y, at.z)) return null;
      const name = solid(at.x, at.y, at.z) ? 'stone' : 'air';
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', position: at };
    },
  } as any;
}
const inHollow = (x: number, y: number, z: number) => Math.abs(x) <= 2 && Math.abs(z) <= 2 && y <= FLOOR;
const cell = (x: number, y: number, z: number) => Object.assign(new Vec3(x, y, z), {});
/** A route from the plain, over the rim and down into the hollow (3 deep), as the route search gives it (nodes are the feet cells). */
const intoHollow = [cell(10, 64, 0), cell(3, 64, 0), cell(2, 61, 0), cell(1, 61, 0)];
const fakeMovements = (moves: Vec3[]) => ({ getNeighbors: vi.fn((_node: Vec3) => moves) });
/** A goal far east of the hollow, as a GoalNear 8 is: ends within 8 cells of it. */
const farGoal = { isEnd: (node: { x: number; y: number; z: number }) => Math.hypot(node.x - 90, node.y - 64, node.z) <= 8 };
const goalInHollow = { isEnd: (node: { x: number; y: number; z: number }) => Math.hypot(node.x, node.y - 61, node.z) <= 8 };

describe('keepOutOfPockets: a drop into a closed place with none of the goal in it is no move of the search', () => {
  it('the route that ends in a hollow is read, the hollow is left out, and the drops into any cell of it are taken from the search', () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    const into = cell(2, 61, 0), elsewhere = cell(20, 64, 0), otherDrop = cell(-2, 61, 2), edge = cell(3, 64, 0);
    const movements = fakeMovements([into, elsewhere, otherDrop]);
    const { said, check } = keepOutOfPockets(movements, bot, farGoal);
    // nothing is refused before a route has been read
    expect(movements.getNeighbors(edge)).toHaveLength(3);
    expect(check(intoHollow)).toBe(true);
    expect(said).toMatchObject({ counted: 1, replans: 1 });
    // a cell of the hollow the first landing never stood on is shut too (everything walked to from it is the hollow)
    expect(movements.getNeighbors(edge)).toEqual([elsewhere]);
    expect(said.refused).toBe(2);
    // a step across the rim, no drop, is as before
    expect(movements.getNeighbors(cell(4, 64, 0)).length).toBe(1);
  });

  // 11/30 run 8a, eighth try: the floor under the body was counted at the walk's start and again at once for the drop checks: 42 counts of 80 ms went on records and repeats in 14 minutes.
  it('the count made where the walk began answers "is the body in a closed place" while it stands in that cell, and the same count is not made twice', () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    const same = { x: 10, y: 64, z: 0 };
    // counted whole and closed: the body is inside, no drop is refused and no landing is counted
    const shut = keepOutOfPockets(fakeMovements([]), bot, farGoal, undefined, { cell: same, pocket: { state: 'closed' } });
    expect(shut.check(intoHollow)).toBe(false);
    expect(shut.said.counted).toBe(0);
    // counted whole and open: the body is outside, the landing is counted as it was
    const wide = keepOutOfPockets(fakeMovements([]), bot, farGoal, undefined, { cell: same, pocket: { state: 'open' } });
    expect(wide.check(intoHollow)).toBe(true);
    expect(wide.said.counted).toBe(1);
    // cut by time, or the body has moved since: counted again where it stands (outside here)
    const cut = keepOutOfPockets(fakeMovements([]), bot, farGoal, undefined, { cell: same, pocket: { state: 'unknown' } });
    expect(cut.check(intoHollow)).toBe(true);
    const moved = keepOutOfPockets(fakeMovements([]), bot, farGoal, undefined, { cell: { x: 0, y: 61, z: 0 }, pocket: { state: 'closed' } });
    expect(moved.check(intoHollow)).toBe(true);
  });

  it('the same landing is not counted again, however often the route is read', () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    const { said, check } = keepOutOfPockets(fakeMovements([]), bot, farGoal);
    expect(check(intoHollow)).toBe(true);
    expect(check(intoHollow)).toBe(false);
    expect(check(intoHollow)).toBe(false);
    expect(said.counted).toBe(1);
  });

  it('a hollow with the goal in it is gone down into as before', () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    const movements = fakeMovements([cell(2, 61, 0)]);
    const { said, check } = keepOutOfPockets(movements, bot, goalInHollow);
    expect(check(intoHollow)).toBe(false);
    expect(movements.getNeighbors(cell(3, 64, 0))).toHaveLength(1);
    expect(said).toMatchObject({ counted: 1, replans: 0, refused: 0 });
  });

  it('a drop into open ground (a step of three down on a plain that goes on) is as before', () => {
    const step: Shape = (x, y) => y <= (x < 0 ? FLOOR - 3 : FLOOR);   // the west of x=0 is three lower: a ledge
    const bot = worldBot(step, { x: 10, y: 64, z: 0 });
    const route = [cell(1, 64, 0), cell(-1, 61, 0), cell(-5, 61, 0)];
    const { said, check } = keepOutOfPockets(fakeMovements([cell(-1, 61, 0)]), bot, farGoal);
    expect(check(route)).toBe(false);
    expect(said).toMatchObject({ counted: 1, replans: 0 });
  });

  it('a body that is in a closed place itself is let look for the way out: nothing is refused', () => {
    const bot = worldBot(hollow(3), { x: 0, y: 61, z: 0 });
    const movements = fakeMovements([cell(-1, 61, 1)]);
    const { said, check } = keepOutOfPockets(movements, bot, farGoal);
    // a drop inside the hollow (from a step of the hollow's own, made-up) is no ground for a refusal
    expect(check([cell(1, 61, 0), cell(2, 59, 0)])).toBe(false);
    expect(movements.getNeighbors(cell(1, 61, 0))).toHaveLength(1);
    expect(said.refused).toBe(0);
  });

  it('a place that cannot be counted (cells not loaded) is not refused', () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    const unloadedBot = worldBot(hollow(3), { x: 10, y: 64, z: 0 }, (x, y) => x === 3 && y >= 61 && y <= 62);
    const { said, check } = keepOutOfPockets(fakeMovements([cell(2, 61, 0)]), unloadedBot, farGoal);
    expect(check(intoHollow)).toBe(false);
    expect(said.replans).toBe(0);
    expect(keepOutOfPockets(fakeMovements([]), bot, farGoal).check(intoHollow)).toBe(true);
  });

  it('no more counting past its time, and no more new routes asked for than POCKET_REPLANS', () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    expect(keepOutOfPockets(fakeMovements([]), bot, farGoal, 0).check(intoHollow)).toBe(false);
    expect(POCKET_FILTER_MS).toBeGreaterThan(0);
    // many hollows in a row: the route is asked for again at most POCKET_REPLANS times
    const many: Shape = (x, y, z) => { for (let k = 0; k < POCKET_REPLANS + 4; k++) if (!hollow(3, { x: k * 10, z: 0 })(x, y, z)) return false; return y <= FLOOR; };
    const manyBot = worldBot(many, { x: 5, y: 64, z: 0 });
    const { said, check } = keepOutOfPockets(fakeMovements([]), manyBot, farGoal);
    let asked = 0;
    for (let k = 0; k < POCKET_REPLANS + 4; k++) if (check([cell(k * 10 + 3, 64, 0), cell(k * 10 + 2, 61, 0)])) asked++;
    expect(asked).toBeLessThanOrEqual(POCKET_REPLANS);
    expect(said.replans).toBe(asked);
  });

  it('a movement set with no way to list its moves (a stub) is left as it is', () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    const stub: any = { canDig: true };
    expect(() => keepOutOfPockets(stub, bot, farGoal)).not.toThrow();
    expect(stub.getNeighbors).toBeUndefined();
  });
});

describe('the walk to a group from a closed place', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); script.calls = 0; script.options = []; script.leg = () => ({}); });
  afterEach(() => { vi.useRealTimers(); });
  const GROUP = { x: 90.5, y: 64, z: 0.5, n: 3, d: 90 };
  const ctxOf = (bot: any): any => ({ bot, deadline: Date.now() + 600_000, stop: new AbortController().signal });
  const groupBy = (bot: any) => { bot.entities = Object.fromEntries([88, 92, 95].map((x, i) => [i + 10, { id: i + 10, name: 'enderman', position: new Vec3(x + 0.5, 64, 0.5 + i), isValid: true }])); };

  it('the walk goes on searching (keepSearching) and is given the route reader', async () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    script.leg = () => ({ noPath: true });
    await moveToGroup(ctxOf(bot), GROUP);
    const options = script.options[0] as any;
    expect(options.keepSearching).toBe(true);
    expect(typeof options.onRoute).toBe('function');
  });

  it('two legs of no way from the floor of a hollow: no group is to blame (not marked), and the words say where the body is and how a go gets out', async () => {
    const bot = worldBot(hollow(3), { x: 0, y: 61, z: 0 });
    groupBy(bot);
    script.leg = () => ({ noPath: true });
    const out = await moveToGroup(ctxOf(bot), GROUP);
    expect(out.moved).toBe(false);
    expect(out.trapped).toBe(true);
    expect(out.useless).toBeFalsy();
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
    expect(moveTarget(bot, 64, () => false, () => false, 1, true)?.n).toBe(3);
    // 11/30 fix 8 (C1): the pocket and the way out are one short sentence of their own (`pocketWords`, for the head of the hunt's line); the walk's words do not say it again
    expect(out.pocketWords).toBe('囲いの中: 歩いて行ける床が25 マス（東西 5・南北 5）だけで歩いては出られない・出方: go に canDig ["stone"]・maxDig 50 を付けて掘る');
    expect(out.pocketWords!.length).toBeLessThanOrEqual(120);
    expect(out.words).toBe('歩いて出られない囲いの中にいて、群れへは近づけなかった（90m→90m）');
    expect(out.words).not.toContain('maxDig');
    expect(out.words).not.toContain('選び直さない');
  });

  it('C4: the line of the walk\'s end tells the floor at the start and at the end (closed, open) and keeps the form tools/walkstat.py reads', async () => {
    walkEnds.length = 0;
    const bot = worldBot(hollow(3), { x: 0, y: 61, z: 0 });
    groupBy(bot);
    script.leg = () => ({ noPath: true });
    await moveToGroup(ctxOf(bot), GROUP);
    expect(walkEnds).toHaveLength(1);
    expect(walkEnds[0]).toMatch(/床 始め 閉 25 マス・終わり 閉 25 マス/u);
    // the form walkstat.py reads: reason, seconds, metres to the group before and after
    expect(walkEnds[0]).toMatch(/群れへの歩きの終わり: ([^・]+)・([0-9.]+) 秒・(\d+)m→(\d+)m/u);
    expect(walkEnds[0]).not.toMatch(/\(\s*-?\d+\s*,/u);
    walkEnds.length = 0;
    const plain = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    groupBy(plain);
    script.leg = () => ({ noPath: true });
    await moveToGroup(ctxOf(plain), GROUP);
    expect(walkEnds[0]).toMatch(/床 始め 開 \d+ マス以上・終わり 開 \d+ マス以上/u);
  });

  it('the same legs on open ground are as they were: the group is marked and the words are the walk\'s', async () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    groupBy(bot);
    script.leg = () => ({ noPath: true });
    const out = await moveToGroup(ctxOf(bot), GROUP);
    expect(out.trapped).toBeUndefined();
    expect(out.useless).toBe(true);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(true);
    expect(out.words).toContain('近づけなかった');
    expect(out.words).toContain('2 分ほど選び直さない');
  });

  it('a closed place that has the group in it is no trap (the walk found no way for another reason)', async () => {
    const bot = worldBot(hollow(3), { x: 0, y: 61, z: 0 });
    script.leg = () => ({ noPath: true });
    // the group is 12 m off, and the hollow's far cells are within the goal's 8 of it
    bot.entity.position = new Vec3(-2 + 0.5, 61, 0.5);
    const out = await moveToGroup(ctxOf(bot), { x: 10.5, y: 61, z: 0.5, n: 2, d: 12 });
    expect(out.trapped).toBeUndefined();
  });

  it('a cell next to the place that is not loaded: not called a trap', async () => {
    const bot = worldBot(hollow(3), { x: 0, y: 61, z: 0 }, (x, y) => x === 3 && y >= 61 && y <= 63);
    script.leg = () => ({ noPath: true });
    const out = await moveToGroup(ctxOf(bot), GROUP);
    expect(out.trapped).toBeUndefined();
  });

  it('a walk that made headway and arrived is told as it was (no trap, no pocket in the log line)', async () => {
    const bot = worldBot(hollow(3), { x: 10, y: 64, z: 0 });
    script.leg = () => ({});
    const walk = moveToGroup(ctxOf(bot), GROUP);
    bot.entity.position.x = 85;
    const out = await walk;
    expect(out.trapped).toBeUndefined();
    expect(out.moved).toBe(true);
  });

  it('the log line carries what the pocket count did, after the legs', () => {
    expect(walkDetail(new Map([['noPath', 2]]), 10_000, 0, '囲いへの降り: 数えた 3 回・外した 2 か所・40ms')).toBe('区間 noPath 2・最後の円に 10 秒・崖際の停止 0 回・囲いへの降り: 数えた 3 回・外した 2 か所・40ms');
    expect(walkDetail(new Map(), 0, 0, '床 25 マス')).toBe('床 25 マス');
    expect(walkDetail(new Map(), 0, 0)).toBe('');
  });
});

describe('the choice of a group goes by the height of the body first', () => {
  const body = (me: number, groups: Array<{ x: number; y: number; n: number }>) => {
    const bot: any = { entity: { position: new Vec3(0.5, me, 0.5) }, entities: {} as Record<number, any>, game: { dimension: 'x' } };
    let id = 1;
    for (const g of groups) for (let i = 0; i < g.n; i++) bot.entities[id++] = { id, name: 'enderman', position: new Vec3(g.x + i, g.y, 0.5), isValid: true };
    return bot;
  };
  const pick = (bot: any) => moveTarget(bot, 64, () => false, () => false, 1, true);

  it('a smaller group at the body\'s height is chosen before a bigger one 14 below', () => {
    const chosen = pick(body(64, [{ x: 60, y: 50, n: 4 }, { x: -50, y: 66, n: 2 }]));
    expect(chosen?.n).toBe(2);
    expect(chosen!.x).toBeLessThan(0);
  });

  it('with no group at its height the others are chosen as they were (up to 40 off)', () => {
    const chosen = pick(body(64, [{ x: 60, y: 50, n: 3 }, { x: -50, y: 30, n: 2 }]));
    expect(chosen?.n).toBe(3);
    expect(pick(body(64, [{ x: 60, y: 10, n: 3 }]))).toBeNull();
  });

  it('two at its height are a group as before; the most endermen then the nearest still decide among the level ones', () => {
    const chosen = pick(body(64, [{ x: 100, y: 66, n: 2 }, { x: 40, y: 62, n: 3 }, { x: -30, y: 64, n: 3 }]));
    expect(chosen?.n).toBe(3);
    expect(Math.abs(chosen!.x)).toBeLessThan(45);
  });
});
