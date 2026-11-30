import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 11/30 (run 8a, fourth and sixth tries): an angry one that stayed behind came to the body on the rim of a shaft with lava under it. The walk to a group keeps off the rims while one is
// left, and stops for one that comes. The route search and its walk are scripted: goWith runs the walk's own look (`until`) as the real one does every 150 ms.
const script = vi.hoisted(() => ({
  movements: {} as any, calls: 0, goals: [] as any[], options: [] as any[],
  /** What one call does: may move the body, call the walk's look and ask for neighbours, and says how the leg ended. */
  leg: (_n: number, _look: () => string | null): { noPath?: boolean; reached?: boolean } => ({ noPath: true }),
}));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({
  walkMovements: () => script.movements,
  goWith: async (_ctx: unknown, goal: unknown, _ms: number, _notes: unknown, options: any) => {
    const n = script.calls++;
    script.goals.push(goal); script.options.push(options);
    vi.advanceTimersByTime(1_000);
    let ended: string | undefined;
    const look = () => { const why = options?.until?.() ?? null; if (why && !ended) ended = why; return why; };
    const said = script.leg(n, look);
    if (ended) return { reached: false, timedOut: false, stuck: false, error: new Error('PathStopped'), search: null, opens: [], ended };
    return { reached: !!said.reached, timedOut: !said.noPath && !said.reached, stuck: false, error: said.noPath ? new Error('NoPath') : null, search: said.noPath ? { status: 'noPath', nodes: 0 } : { status: 'success', nodes: 20 }, opens: [] };
  },
}));

import { inFailedGroup, keepOffLongFalls, moveToGroup, stepOffRim } from '../../src/services/minebot/utils/huntEndermanMove.js';

// Made-up world: ground at y 63 (feet at 64), a lava shaft 3 wide at x 10..12 (cells with lava at y 63 and nothing above), z -1..1.
const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
const inShaft = (x: number, z: number) => x >= 10 && x <= 12 && Math.abs(z) <= 1;
function world(feet = { x: 0, y: 64, z: 0 }) {
  const position = new Vec3(feet.x + 0.5, feet.y, feet.z + 0.5);
  const setGoal = vi.fn();
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, position, onGround: true },
    pathfinder: { movements: {}, setMovements() {}, stop() {}, setGoal, goal: undefined as unknown },
    game: { dimension: 'minecraft:the_nether' }, registry, edgeGuard: { stops: 0 }, entities: {} as Record<number, any>,
    blockAt: (p: Vec3) => {
      const at = p.floored();
      let name = 'air';
      if (at.y <= 63) name = inShaft(at.x, at.z) ? (at.y === 63 ? 'lava' : 'air') : 'stone';
      return { name, boundingBox: name === 'air' || name === 'lava' ? 'empty' : 'block', position: at };
    },
  });
  const ctx: any = { bot, deadline: Date.now() + 600_000, stop: new AbortController().signal };
  return { bot, ctx, position, setGoal };
}
const enderman = (id: number, x: number, y: number, z: number, angry = true) => ({ id, name: 'enderman', position: new Vec3(x, y, z), isValid: true, metadata: [0, null, angry, false] });
const move = (x: number, y: number, z: number) => Object.assign(new Vec3(x, y, z), {});
const GROUP = { x: 90.5, y: 64, z: 0.5, n: 3, d: 90 };

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000);
  script.calls = 0; script.goals = []; script.options = [];
  script.movements = { canDig: true, maxDropDown: 4 };
  script.leg = () => ({ noPath: true });
});
afterEach(() => { vi.useRealTimers(); });

describe('keepOffLongFalls: no step into a rim while an angry one is left', () => {
  // (9,64,0) is beside the shaft (10,64,0): a rim. (8,64,0) is not.
  const rim = move(9, 64, 0), plain = move(8, 64, 0), upRim = move(9, 65, 0), sideRim = move(9, 64, -1);
  const fake = (list: Vec3[]) => ({ getNeighbors: vi.fn((_node: Vec3) => list) });
  it('no angry one: every move is kept, as before (the cell beside a long fall costs 4)', () => {
    const { bot } = world();
    const movements: any = fake([rim, plain]);
    const keep = keepOffLongFalls(movements, bot, () => false);
    expect(movements.getNeighbors(move(5, 64, 0))).toHaveLength(2);
    expect(keep.refused).toBe(0);
    const cost = movements.exclusionAreasStep[0];
    expect(cost({ position: rim })).toBe(4);
    expect(cost({ position: plain })).toBe(0);
  });
  it('an angry one: a move into a rim is refused, whatever the move (a step across, a climb, a step along the rim), and the others are kept', () => {
    const { bot } = world();
    const movements: any = fake([rim, plain, upRim, sideRim]);
    const keep = keepOffLongFalls(movements, bot, () => true);
    const kept = movements.getNeighbors(move(5, 64, 0));
    expect(kept.map((m: Vec3) => `${m.x},${m.y},${m.z}`)).toEqual(['8,64,0']);
    expect(keep.refused).toBe(3);
  });
  it('the look is made at each search: an angry one that comes (or goes) while the body walks changes the next search', () => {
    const { bot } = world();
    let angry = false;
    const movements: any = fake([rim, plain]);
    keepOffLongFalls(movements, bot, () => angry);
    expect(movements.getNeighbors(move(5, 64, 0))).toHaveLength(2);
    angry = true;
    expect(movements.getNeighbors(move(5, 64, 0))).toHaveLength(1);
    angry = false;
    expect(movements.getNeighbors(move(5, 64, 0))).toHaveLength(2);
  });
  it('the body starts on a rim: it may leave through rim cells near where it stands, not along the rim for ever', () => {
    const { bot } = world({ x: 9, y: 64, z: 0 });
    const movements: any = fake([rim, plain]);
    const keep = keepOffLongFalls(movements, bot, () => true);
    // next to where it stands: both kept (every next cell of a one-wide ledge is a rim too: it is not shut in)
    expect(movements.getNeighbors(move(9, 64, 0))).toHaveLength(2);
    expect(movements.getNeighbors(move(7, 64, 2))).toHaveLength(2);
    expect(keep.refused).toBe(0);
    // 5 cells off, a rim cell is refused as for any other body
    expect(movements.getNeighbors(move(9, 64, 5))).toHaveLength(1);
    expect(keep.refused).toBe(1);
  });
  it('the body starts on a plain: nothing is let through near it', () => {
    const { bot } = world({ x: 5, y: 64, z: 0 });
    const movements: any = fake([rim, plain]);
    keepOffLongFalls(movements, bot, () => true);
    expect(movements.getNeighbors(move(5, 64, 0))).toHaveLength(1);
  });
});

describe('a walk to a group with an angry one left', () => {
  it('no angry one: a walk with no way is marked as before (the group is passed over)', async () => {
    const { ctx, bot } = world();
    script.movements = { canDig: true, getNeighbors: () => [move(9, 64, 0)] };
    script.leg = () => { script.movements.getNeighbors(move(5, 64, 0)); return { noPath: true }; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(false);
    expect(out.rimBlocked).toBeUndefined();
    expect(out.useless).toBe(true);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(true);
  });
  it('an angry one left, and the walk found no way after rims were refused: the group is left out for a short while only (not as no use), the walk is not loosened, and the words say why', async () => {
    const { ctx, bot } = world();
    bot.entities[7] = enderman(7, 30.5, 64, 0.5);
    script.movements = { canDig: true, getNeighbors: () => [move(9, 64, 0), move(8, 64, 0)] };
    script.leg = () => { script.movements.getNeighbors(move(5, 64, 0)); return { noPath: true }; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(false);
    expect(out.rimBlocked).toBe(true);
    expect(out.useless).toBe(false);
    // left out for RIM_GROUP_FORGET_MS (30 s) so that the hunt goes to another group at once, and not for the 2 minutes of a group that is no use
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(true);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } }, Date.now() + 31_000)).toBe(false);
    expect(out.words).toMatch(/^怒ったエンダーマンが 1 体まだ残っていて、縁の隣/u);
    expect(out.words).toContain('先に倒すか、広い所へ移ってから歩く');
    expect(out.words).not.toMatch(/\(-?\d+,\s*-?\d+,\s*-?\d+\)/u);
    expect(script.calls).toBeLessThanOrEqual(3);
  });
  // 11/30 run 8a, eighth try: three walks with 153, 157 and 129 stops of the edge guard, the body 0 to 4 m on, were told 「道が無いか行き詰まった」.
  it('no way, with the edge guard holding the body back many times: told as the edge, not as no way, and the group is passed over', async () => {
    const { ctx, bot } = world();
    script.movements = { canDig: true, getNeighbors: () => [move(8, 64, 0)] };
    script.leg = () => { bot.edgeGuard.stops += 40; return { noPath: true }; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.moved).toBe(false);
    expect(out.useless).toBe(true);
    expect(out.words).toContain('理由: 崖際で止められ続けた');
    expect(out.words).not.toContain('道が無いか行き詰まった');
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(true);
  });
  it('no way with few stops of the edge guard is still no way', async () => {
    const { ctx, bot } = world();
    script.movements = { canDig: true, getNeighbors: () => [move(8, 64, 0)] };
    script.leg = () => { bot.edgeGuard.stops += 2; return { noPath: true }; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.words).toContain('理由: 道が無いか行き詰まった');
  });
  it('an angry one left, but nothing was refused (the walk had no rim to pass): the walk is judged as before', async () => {
    const { ctx, bot } = world();
    bot.entities[7] = enderman(7, 30.5, 64, 0.5);
    script.movements = { canDig: true, getNeighbors: () => [move(8, 64, 0)] };
    script.leg = () => { script.movements.getNeighbors(move(5, 64, 0)); return { noPath: true }; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.rimBlocked).toBeUndefined();
    expect(out.useless).toBe(true);
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(true);
  });
  it('one appears while the walk goes: the route is searched again once, with the rims refused; one that goes (killed) lifts the refusal at the next search', async () => {
    const { ctx, bot, setGoal } = world();
    script.movements = { canDig: true, getNeighbors: () => [move(9, 64, 0), move(8, 64, 0)] };
    let before = -1, during = -1;
    script.leg = (n, look) => {
      if (n === 0) {
        look();
        bot.entities[7] = enderman(7, 40.5, 64, 0.5);
        vi.advanceTimersByTime(300);
        look(); look();
        during = script.movements.getNeighbors(move(5, 64, 0)).length;
        delete bot.entities[7]; bot.emit('entityDead', { id: 7 });
        vi.advanceTimersByTime(300);
        look();
        before = script.movements.getNeighbors(move(5, 64, 0)).length;
      }
      return { noPath: true };
    };
    const out = await moveToGroup(ctx, GROUP);
    // the one that was angry is gone when the walk ends: what the walk found after is no rim's doing
    expect(out.rimBlocked).toBeUndefined();
    expect(during).toBe(1);
    expect(before).toBe(2);
    expect(setGoal.mock.calls.filter(call => call[0])).toHaveLength(1);
  });
  it('one that comes stops the walk at once: the group is not marked, no leg is waited for, and the words say who came', async () => {
    const { ctx, bot } = world();
    bot.entities[7] = enderman(7, 30.5, 64, 0.5);
    script.leg = (_n, look) => {
      look();
      vi.advanceTimersByTime(300);
      bot.entities[7].position = new Vec3(8.5, 64, 0.5);
      look();
      return { noPath: false };
    };
    const began = Date.now();
    const out = await moveToGroup(ctx, GROUP);
    expect(out.angry).toMatchObject({ id: 7 });
    expect(out.moved).toBe(false);
    expect(out.useless).toBeUndefined();
    expect(inFailedGroup(bot, { position: { x: 92, z: 0 } })).toBe(false);
    expect(out.words).toContain('#7');
    expect(out.words).toContain('群れへ歩くのを止めた');
    expect(script.calls).toBe(1);
    expect(Date.now() - began).toBeLessThan(5_000);
  });
  it('one that is not angry, or one that stands still within 12 m, does not stop it', async () => {
    const { ctx, bot } = world();
    bot.entities[7] = enderman(7, 6.5, 64, 0.5, false);
    bot.entities[8] = enderman(8, 8.5, 58, 0.5);
    script.leg = (_n, look) => { for (let i = 0; i < 6; i++) { vi.advanceTimersByTime(150); look(); } return { noPath: true }; };
    const out = await moveToGroup(ctx, GROUP);
    expect(out.angry).toBeUndefined();
  });
});

describe('stepOffRim: from the rim to a stand that is none', () => {
  it('the body is not on a rim: nothing is done', async () => {
    const { ctx } = world({ x: 3, y: 64, z: 0 });
    const out = await stepOffRim(ctx);
    expect(out).toMatchObject({ onRim: false, moved: false });
    expect(script.calls).toBe(0);
  });
  it('on a rim: it walks to the nearest stand that is no rim (none of the cells beside the shaft), without digging', async () => {
    const { ctx } = world({ x: 9, y: 64, z: 0 });
    script.leg = () => ({ reached: true });
    const out = await stepOffRim(ctx);
    expect(out).toMatchObject({ onRim: true, moved: true });
    expect(script.calls).toBe(1);
    expect(script.goals[0].x).toBeLessThan(9);
    expect(script.movements.canDig).toBe(false);
  });
  it('no stand within reach (a pillar in the lava): not moved, said, and the reflexes keep the body', async () => {
    const pillar = world({ x: 0, y: 64, z: 0 });
    pillar.bot.blockAt = (p: Vec3) => {
      const at = p.floored();
      const name = at.x === 0 && at.z === 0 && at.y <= 63 ? 'stone' : at.y === 63 ? 'lava' : 'air';
      return { name, boundingBox: name === 'stone' ? 'block' : 'empty', position: at };
    };
    const out = await stepOffRim(pillar.ctx);
    expect(out).toMatchObject({ onRim: true, moved: false });
    expect(out.words).toContain('反射に任せた');
    expect(script.calls).toBe(0);
  });
  it('a stand was found but not reached: said, not moved, asked twice (first with the rims refused, then as the walk\'s own movements are)', async () => {
    const { ctx } = world({ x: 9, y: 64, z: 0 });
    script.leg = () => ({ noPath: true });
    const out = await stepOffRim(ctx);
    expect(out).toMatchObject({ onRim: true, moved: false });
    expect(out.words).toContain('着かなかった');
    expect(script.calls).toBe(2);
  });
});
