import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The legs of the walk are scripted: each call to goWith takes 5 s of the (fake) clock, lets the script move the body, and says how the leg ended.
const script = vi.hoisted(() => ({ leg: (_n: number): { stuck?: boolean; noPath?: boolean } => ({}), calls: 0, after: (_n: number): void => {} }));
const seen = vi.hoisted(() => ({ ups: [] as unknown[] }));
vi.mock('../../src/services/minebot/utils/huntEndermanCamp.js', async (importOriginal: any) => ({
  ...(await importOriginal()),
  sightStand: (...args: unknown[]) => { seen.ups.push(args[5]); return null; },
}));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({
  walkMovements: () => ({ canDig: true, maxDropDown: 4 }),
  goWith: async () => {
    const n = script.calls++;
    vi.advanceTimersByTime(5_000);
    script.after(n);
    const said = script.leg(n);
    return { reached: false, timedOut: !said.stuck && !said.noPath, stuck: !!said.stuck, error: said.noPath ? new Error('NoPath') : null, search: said.noPath ? { status: 'noPath', nodes: 0 } : { status: 'success', nodes: 20 }, opens: [] };
  },
}));

import { GROUP_FORGET_MS, inFailedGroup, moveTarget, moveToGroup } from '../../src/services/minebot/utils/huntEndermanMove.js';
import { huntWalkEnd, walkDetail } from '../../src/services/minebot/utils/huntStageLog.js';
import { isHuntWalking } from '../../src/services/minebot/utils/huntWalking.js';
import { ENDERMAN_EYE } from '../../src/services/minebot/utils/huntEnderman.js';

// Made-up places only: the body at the origin, a group 90 m east of it.
const GROUP = { x: 90.5, y: 64, z: 0.5, n: 3, d: 90 };
function world() {
  const position = new Vec3(0.5, 64, 0.5);
  const bot: any = {
    entity: { id: 1, position, onGround: true },
    pathfinder: { movements: {}, setMovements() {}, stop() {}, setGoal() {} },
    game: { dimension: 'minecraft:the_nether' },
    edgeGuard: { stops: 0 },
    entities: Object.fromEntries([88, 92, 95].map((x, i) => [i + 10, { id: i + 10, name: 'enderman', position: new Vec3(x + 0.5, 64, 0.5 + i), isValid: true }])),
  };
  const ctx: any = { bot, deadline: Date.now() + 600_000, stop: new AbortController().signal };
  return { bot, ctx, position };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); script.calls = 0; script.leg = () => ({}); script.after = () => {}; });
afterEach(() => { vi.useRealTimers(); });

describe('a walk to a group that goes nowhere ends early', () => {
  it('legs that end stuck twice in a row end the walk (it used all 60 s before)', async () => {
    const { ctx } = world();
    script.leg = () => ({ stuck: true });
    const began = Date.now();
    const out = await moveToGroup(ctx, GROUP);
    expect(Date.now() - began).toBeLessThanOrEqual(15_000);
    expect(script.calls).toBe(2);
    expect(out.moved).toBe(false);
    expect(out.words).toContain('近づけなかった');
    expect(out.words).toContain('行き詰まった');
  });
  it('one stuck leg alone is not the end: the next leg goes on and arrives', async () => {
    const { ctx, position } = world();
    script.leg = n => ({ stuck: n === 1 });
    script.after = n => { if (n >= 2) position.x = Math.min(position.x + 40, 85); };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(true);
    expect(script.calls).toBeGreaterThanOrEqual(4);
  });
  it('no way found twice in a row ends it at once, and the edge guard held at a rim for a minute ends it too', async () => {
    const a = world();
    script.leg = () => ({ noPath: true });
    expect((await moveToGroup(a.ctx, GROUP)).moved).toBe(false);
    expect(script.calls).toBe(2);
    script.calls = 0;
    const b = world();
    // the body jiggles about a rim (never 6 m away) and the guard stops it again and again
    script.after = n => { b.position.x = 0.5 + (n % 2); b.bot.edgeGuard.stops += 20; };
    const began = Date.now();
    await moveToGroup(b.ctx, GROUP);
    expect(Date.now() - began).toBeLessThanOrEqual(20_000);
  });
  it('a body that gains no ground in 30 s with the guard stopping it (a long way round a rim, over 6 m a leg) ends too', async () => {
    const { ctx, position, bot } = world();
    // walks 8 m a leg back and forth along the rim: never loiters, never nearer, the guard stopping it all the time
    script.after = n => { position.z = (n % 2 ? 0 : 8); bot.edgeGuard.stops += 5; };
    const began = Date.now();
    const out = await moveToGroup(ctx, GROUP);
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(out.words).toContain('崖際');
  });
});

describe('a walk that is getting on is not cut', () => {
  it('a way round that first takes the body farther off, with the guard stopping it now and then, still arrives', async () => {
    const { ctx, position, bot } = world();
    script.after = n => { position.x = Math.min(position.x + (n < 4 ? -8 : 25), 85); bot.edgeGuard.stops += n < 4 ? 3 : 0; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(true);
    expect(script.calls).toBeGreaterThanOrEqual(8);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
  });
  it('a danger on the way ends the walk and does not count the group as failed', async () => {
    const { ctx, bot } = world();
    const out = await moveToGroup(ctx, GROUP, { watch: () => ({ kind: 'test' }) as any });
    expect(out.threat).toBeDefined();
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
  });
});

describe('a group that failed is not chosen again at once, and is chosen again in time', () => {
  const pick = (bot: any) => moveTarget(bot, 64, () => false, () => false, 1, true);
  it('no nearer after the walk: left out of the next choice (here there is no other group, so none)', async () => {
    const { ctx, bot } = world();
    script.leg = () => ({ stuck: true });
    expect(pick(bot)?.n).toBe(3);
    await moveToGroup(ctx, GROUP);
    expect(pick(bot)).toBeNull();
  });
  it('a height the stare cannot use also counts as failed', async () => {
    const { ctx, position, bot } = world();
    script.after = () => { position.x = Math.min(position.x + 40, 85); position.y = 64; };
    const high = { ...GROUP, y: 92 };
    const out = await moveToGroup(ctx, high);
    expect(out.words).toContain('高さが合わず');
    expect(pick(bot)).toBeNull();
  });
  it('another group is chosen while the failed one is passed over', async () => {
    const { ctx, bot } = world();
    for (const [i, x] of [-60, -64].entries()) bot.entities[100 + i] = { id: 100 + i, name: 'enderman', position: new Vec3(x + 0.5, 64, 0.5), isValid: true };
    script.leg = () => ({ stuck: true });
    await moveToGroup(ctx, GROUP);
    const next = pick(bot);
    expect(next?.n).toBe(2);
    expect(next!.x).toBeLessThan(0);
  });
  it('after GROUP_FORGET_MS it is chosen again', async () => {
    const { ctx, bot } = world();
    script.leg = () => ({ stuck: true });
    await moveToGroup(ctx, GROUP);
    expect(pick(bot)).toBeNull();
    vi.advanceTimersByTime(GROUP_FORGET_MS - 20_000);
    expect(pick(bot)).toBeNull();
    vi.advanceTimersByTime(21_000);
    expect(pick(bot)?.n).toBe(3);
  });
});

describe('the search says there is no way while the body is still getting on (11/30, run 8a, third try)', () => {
  it('is not the end: the walk goes on and arrives (it ended after two such legs before)', async () => {
    const { ctx, bot, position } = world();
    script.leg = () => ({ noPath: true });
    script.after = () => { position.x += 9; };
    const out = await moveToGroup(ctx, GROUP);
    expect(script.calls).toBeGreaterThan(5);
    expect(out.moved).toBe(true);
    expect(out.useless).toBe(false);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
  });
  it('to and fro with no way found ends after about 15 s, and the group is passed over', async () => {
    const { ctx, bot, position } = world();
    script.leg = () => ({ noPath: true });
    script.after = n => { position.x = n % 2 ? 0.5 : 0.5 - 10; };
    const began = Date.now();
    const out = await moveToGroup(ctx, GROUP);
    expect(Date.now() - began).toBeGreaterThanOrEqual(15_000);
    expect(Date.now() - began).toBeLessThanOrEqual(20_000);
    expect(out.words).toContain('行き詰まった');
    expect(out.useless).toBe(true);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(true);
  });
  it('the same to and fro with a way found (a long way round) is not cut at 15 s', async () => {
    const { ctx, position } = world();
    script.after = n => { position.x = n % 2 ? 0.5 : 0.5 - 10; };
    const began = Date.now();
    await moveToGroup(ctx, GROUP);
    expect(Date.now() - began).toBeGreaterThan(50_000);
  });
  it('12 m nearer and then no way on, still far off: no move, and passed over (it was a move before, and the group stayed open)', async () => {
    const { ctx, bot, position } = world();
    script.leg = n => ({ noPath: n > 0 });
    script.after = n => { if (n === 0) position.x += 12; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(false);
    expect(out.useless).toBe(true);
    expect(out.words).toContain('途中で終わった（90m→78m');
    expect(out.words).toContain('選び直さない');
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(true);
  });
  it('no way on within 24 m of the group is still a move', async () => {
    const { ctx, position } = world();
    script.leg = n => ({ noPath: n > 0 });
    script.after = n => { if (n === 0) position.x += 70; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(true);
    expect(out.useless).toBe(false);
  });
});

describe('the drop the walk to a group may take', () => {
  it("is the walk's own (three cells), not cut to one, and it still does not dig", async () => {
    const { ctx, bot, position } = world();
    const given: any[] = [];
    bot.pathfinder.setMovements = (m: any) => { given.push({ ...m }); };
    script.after = () => { position.x = 85; };
    await moveToGroup(ctx, GROUP);
    expect(given[0]).toMatchObject({ canDig: false, maxDropDown: 4 });
  });
});

describe('a walk that says nothing of the group leaves it open', () => {
  it('cut by the hand running out of time: not marked, and the words do not say it is passed over', async () => {
    const { ctx, bot, position } = world();
    script.after = () => { position.x += 2; };
    ctx.deadline = Date.now() + 12_000;
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(false);
    expect(out.words).not.toContain('選び直さない');
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
  });
  it('still getting on when its minute ran out (at another height on the way): told as not finished, and not marked', async () => {
    const { ctx, bot, position } = world();
    script.after = () => { position.x += 5; position.y = 84; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(false);
    expect(out.words).toContain('途中で終わった');
    expect(out.words).not.toContain('選び直さない');
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
  });
});

describe('a group within 9 m with no eyes in sight', () => {
  it("looks for a stand that sees the enderman's eyes (not the blade height), and passes the group over when there is none", async () => {
    const { ctx, bot } = world();
    seen.ups.length = 0;
    bot.blockAt = () => null;
    bot.entities = { 10: { id: 10, name: 'enderman', position: new Vec3(7.5, 64, 0.5), isValid: true } };
    const out = await moveToGroup(ctx, { x: 7.5, y: 64, z: 0.5, n: 2, d: 7 });
    expect(out.moved).toBe(false);
    expect(script.calls).toBe(0);
    expect(seen.ups).toEqual([ENDERMAN_EYE]);
    expect(inFailedGroup(bot, { position: { x: 7.5, z: 0.5 } })).toBe(true);
  });
});

describe('the walk-end line', () => {
  it('says why, how long and how far, with no coordinates', () => {
    const lines: string[] = [];
    const line = huntWalkEnd('道が無いか行き詰まった', 9.84, 91, 88, l => lines.push(l));
    expect(lines).toEqual([line]);
    expect(line).toBe('🎯 群れへの歩きの終わり: 道が無いか行き詰まった・9.8 秒・91m→88m');
    expect(line).not.toContain('狩りの段階');
    expect(line).not.toMatch(/\(\s*-?\d+\s*,/u);
  });
});

// 11/30, run 8a, fourth try: on a walk along the rim of a shaft over lava, an angry enderman came and the body went over.
describe('the walk to a group and the rim', () => {
  it('is marked while it goes on (the rim hands then count an angry enderman), and no more when it ends: arrived, stuck or thrown', async () => {
    const { bot, ctx, position } = world();
    const during: boolean[] = [];
    script.after = n => { during.push(isHuntWalking(bot)); position.x = Math.min(position.x + 45, 85); };
    await moveToGroup(ctx, GROUP);
    expect(during.length).toBeGreaterThan(0);
    expect(during.every(Boolean)).toBe(true);
    expect(isHuntWalking(bot)).toBe(false);
    script.calls = 0; script.leg = () => ({ stuck: true }); script.after = () => {};
    const second = world();
    await moveToGroup(second.ctx, GROUP);
    expect(isHuntWalking(second.bot)).toBe(false);
    script.calls = 0; script.leg = () => { throw new Error('gone'); };
    const third = world();
    await moveToGroup(third.ctx, GROUP);
    expect(isHuntWalking(third.bot)).toBe(false);
  });
  it('costs more on the cells right beside a long fall or lava, and no more elsewhere', async () => {
    const { bot, ctx, position } = world();
    // A floor at y 63; a shaft 20 deep at x 5 (z 0), a lava pool two down at x 20, a drop of three at x 30.
    bot.blockAt = (at: Vec3) => {
      const x = Math.floor(at.x), y = Math.floor(at.y), z = Math.floor(at.z);
      const air = { name: 'air', boundingBox: 'empty' }, stone = { name: 'stone', boundingBox: 'block' }, lava = { name: 'lava', boundingBox: 'empty' };
      const cell = z !== 0 ? (y < 64 ? stone : air) : x === 5 ? (y < 44 ? stone : air) : x === 20 ? (y < 62 ? lava : air) : x === 30 ? (y < 61 ? stone : air) : y < 64 ? stone : air;
      return { ...cell, position: new Vec3(x, y, z) };
    };
    let used: any = null;
    bot.pathfinder.setMovements = (movements: any) => { used ??= movements; };
    script.after = () => { position.x = 85; };
    await moveToGroup(ctx, GROUP);
    const cost = (x: number) => used.exclusionAreasStep.reduce((sum: number, area: (block: any) => number) => sum + area({ position: new Vec3(x, 64, 0) }), 0);
    expect(cost(4)).toBe(4);
    expect(cost(6)).toBe(4);
    expect(cost(19)).toBe(4);
    expect(cost(29)).toBe(0);
    expect(cost(12)).toBe(0);
  });
});

describe('the end of a walk says how its legs ended', () => {
  it('counts what the search said, the last circle and the stops at a rim, after the metres', () => {
    const detail = walkDetail(new Map([['partial', 5], ['noPath（動けず）', 1]]), 15_200, 4);
    expect(detail).toBe('区間 partial 5、noPath（動けず） 1・最後の円に 15 秒・崖際の停止 4 回');
    expect(huntWalkEnd('同じ所から動けなかった', 30.31, 28, 10, () => {}, detail)).toBe(`🎯 群れへの歩きの終わり: 同じ所から動けなかった・30.3 秒・28m→10m・${detail}`);
  });
  it('adds nothing when no leg was walked', () => {
    expect(walkDetail(new Map(), 0, 0)).toBe('');
    expect(huntWalkEnd('着いた', 1, 11, 6, () => {}, '')).toBe('🎯 群れへの歩きの終わり: 着いた・1.0 秒・11m→6m');
  });
});
