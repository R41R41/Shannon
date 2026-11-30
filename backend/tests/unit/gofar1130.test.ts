import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim } from '../helpers/physicsBody.js';
import { ACT_HANDS, runAct } from '../../src/services/minebot/instantSkills/act.js';
import { cancelActiveActions, createMotorPort, executeAction } from '../../src/services/minebot/execution/ActionExecution.js';
import { fillGoHeights, go } from '../../src/services/minebot/utils/primitives/go.js';
import { carryOf } from '../../src/services/minebot/utils/longRouteGo.js';
import { boatModMayBePresent, noteBoatModMissing } from '../../src/services/minebot/utils/boatCrossing.js';
import { StepStopped, type StepContext } from '../../src/services/minebot/utils/primitives/common.js';
import { LINE_MAX } from '../../src/services/minebot/utils/actReport.js';

// 11/30: the far route (utils/longRouteGo) as go() takes it from the head's own hand, through the act the way the body runs it (executeAction with a motor port of its own for each act).
// The body walks by the real physics and the real route search (tests/helpers/physicsBody); the coarse map is read from columns made from the same ground.
const seen = vi.hoisted(() => ({ routeLines: [] as string[], deadlines: [] as number[], swimDuringLegs: [] as boolean[] }));
vi.mock('../../src/utils/logger.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/utils/logger.js')>();
  return { ...real, createLogger: (prefix: string, service?: any) => { const logger = real.createLogger(prefix, service); return prefix === 'Minebot:LongRoute' ? { ...logger, info: (message: string) => { seen.routeLines.push(message); } } : logger; } };
});
vi.mock('../../src/services/minebot/utils/longRouteGo.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/services/minebot/utils/longRouteGo.js')>();
  return { ...real, goByLongRoute: (ctx: StepContext, goal: any, walk: any, deps?: any) => {
    seen.deadlines.push(ctx.deadline - Date.now());
    // What the body has on while a leg is walked (the sprint-swim's mark).
    return real.goByLongRoute(ctx, goal, (cell: any, seconds: number) => { seen.swimDuringLegs.push(!!(ctx.bot as any).__sprintSwim); return walk(cell, seconds); }, deps);
  } };
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); seen.routeLines.length = 0; seen.deadlines.length = 0; seen.swimDuringLegs.length = 0; });
afterEach(() => { vi.useRealTimers(); });

const R = 330;
const flat: Ground = (x, y, z) => (Math.abs(x) > R || Math.abs(z) > R ? null : y < 64 ? 'stone' : 'air');
type Layer = (x: number, y: number, z: number) => string | null | undefined;
const over = (base: Ground, ...layers: Layer[]): Ground => (x, y, z) => { for (const layer of layers) { const name = layer(x, y, z); if (name !== undefined) return name; } return base(x, y, z); };
const box = (name: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Layer => (x, y, z) => (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1 ? name : undefined);

/** A sim body with a world the coarse map can read (its chunks as columns of the same ground), a name, and no chat. */
function body(ground: Ground, options: Parameters<typeof makeSim>[1] = {}): Sim {
  const sim = makeSim(ground, options);
  const bot: any = sim.bot, registry: any = bot.registry;
  const idOf = (name: string | null) => (name === null ? 0 : registry.blocksByName[name.replace(/\[.*$/u, '')]?.defaultState ?? 0);
  const lim = Math.floor(R / 16);
  const columns = new Map<string, any>();
  const column = (cx: number, cz: number) => {
    const key = `${cx},${cz}`;
    if (!columns.has(key)) columns.set(key, { minY: -64, sections: Array.from({ length: 24 }, (_, i) => ({ isEmpty: () => -64 + 16 * i >= 80 })), getBlockStateId: (p: { x: number; y: number; z: number }) => idOf(ground(cx * 16 + p.x, p.y, cz * 16 + p.z)) });
    return columns.get(key);
  };
  const list: Array<{ chunkX: number; chunkZ: number; column: any }> = [];
  for (let cx = -lim; cx <= lim; cx++) for (let cz = -lim; cz <= lim; cz++) list.push({ chunkX: cx, chunkZ: cz, column: column(cx, cz) });
  bot.username = 'Me';
  bot.world = { getColumns: () => list, getColumn: (cx: number, cz: number) => (Math.abs(cx) <= lim && Math.abs(cz) <= lim ? column(cx, cz) : null) };
  return sim;
}

async function drive<T>(sim: Sim, promise: Promise<T>, each?: (elapsedMs: number) => void, maxMs = 330_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); each?.(elapsed); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
/** An act the way the body runs it: a motor port of its own for each. */
const act = (sim: Sim, hands: unknown, each?: (elapsedMs: number) => void) => drive(sim, executeAction(sim.bot, 'act', 320_000, async () => runAct(createMotorPort(sim.bot), ACT_HANDS.parse(hands)), { waitForQuiescence: true }), each);
const json = (result: { result: unknown }) => JSON.parse(String(result.result));
const ctxOf = (sim: Sim, stop = new AbortController().signal): StepContext => ({ bot: createMotorPort(sim.bot), stop, deadline: Date.now() + 320_000, facing: 'north', base: { x: 0, y: 64, z: 0 } });
const x = (sim: Sim) => sim.bot.entity.position.x as number;

describe('which go takes the far route', () => {
  it('a go of the act 150 m or more off takes it, and arrives', async () => {
    const sim = body(flat);
    await act(sim, [{ do: 'go', to: { x: 3, y: 64, z: 0 }, seconds: 20 }]); // what the body installs for good on its first act is not a leak of the go
    const baseline = { tick: sim.bot.listenerCount('physicsTick') };
    const result = await act(sim, [{ do: 'go', to: { x: 200, y: 64, z: 0 } }]);
    expect(json(result).ok).toBe(true);
    expect(x(sim)).toBeGreaterThan(197);
    expect(seen.routeLines.length, JSON.stringify(seen.routeLines)).toBe(1);
    expect(seen.routeLines[0]).toMatch(/^longroute end=arrived predicted=\d+s actual=\d+s ratio=/u);
    expect(carryOf(sim.bot)).toBeUndefined();
    // The sprint-swim is on for every leg walked, and off when the go is over (M1).
    expect(seen.swimDuringLegs.length).toBeGreaterThan(2);
    expect(seen.swimDuringLegs.every(Boolean)).toBe(true);
    expect((sim.bot as any).__sprintSwim).toBeFalsy();
    expect(sim.bot.listenerCount('physicsTick')).toBe(baseline.tick);
  });

  it('a go under 150 m does not (the route is asked for and says no)', async () => {
    const sim = body(flat);
    const result = await act(sim, [{ do: 'go', to: { x: 100, y: 64, z: 0 }, seconds: 60 }]);
    expect(json(result).ok).toBe(true);
    expect(seen.routeLines.length).toBe(0);
  });

  it('a go the body calls inside other actions (no routeOk) does not, however far', async () => {
    const sim = body(flat);
    const outcome = await drive(sim, go(ctxOf(sim), { goals: [{ x: 200, y: 64, z: 0 }], seconds: 120 }));
    expect(outcome.ok).toBe(true);
    expect(seen.routeLines.length).toBe(0);
    expect(seen.deadlines.length).toBe(0);
  });

  it('a go with two places does not', async () => {
    const sim = body(flat);
    await act(sim, [{ do: 'go', goals: [{ x: 200, y: 64, z: 0 }, { x: 5, y: 64, z: 5 }], seconds: 60 }]);
    expect(seen.routeLines.length).toBe(0);
    expect(seen.deadlines.length).toBe(0);
  });

  it('the Nether and the End do not', async () => {
    for (const dimension of ['the_nether', 'the_end']) {
      const sim = body(flat);
      sim.bot.game.dimension = dimension;
      await act(sim, [{ do: 'go', to: { x: 200, y: 64, z: 0 }, seconds: 5 }]);
      expect(seen.routeLines.length).toBe(0);
    }
  });
});

describe('the act\'s time', () => {
  it('is 300 s for an act with a far go in it and 180 s for the rest', async () => {
    const far = body(flat);
    await act(far, [{ do: 'go', to: { x: 200, y: 64, z: 0 } }]);
    const near = body(flat);
    await act(near, [{ do: 'go', to: { x: 60, y: 64, z: 0 } }]);
    expect(seen.deadlines.length).toBe(2);
    expect(seen.deadlines[0]).toBeGreaterThan(299_000);
    expect(seen.deadlines[0]).toBeLessThanOrEqual(300_000);
    expect(seen.deadlines[1]).toBeGreaterThan(179_000);
    expect(seen.deadlines[1]).toBeLessThanOrEqual(180_000);
  });

  /** A go of the act's own kind (routeOk) run the way the body runs an action (a motor port of its own), with the deadline the act would have given it. */
  const goCut = (sim: Sim, to: { x: number; y: number; z: number }, deadlineMs: number, stop = new AbortController().signal) => {
    const got: { outcome?: Awaited<ReturnType<typeof go>> } = {};
    const done = executeAction(sim.bot, 'act', 320_000, async () => {
      got.outcome = await go({ ...ctxOf(sim, stop), deadline: Date.now() + deadlineMs }, { goals: [to], routeOk: true, seconds: 120 });
      return { success: got.outcome.ok, result: got.outcome.text };
    }, { waitForQuiescence: true });
    return { done, got };
  };

  it("the act's time spent stops the trip with where it got and that the same go goes on; the next go, with a port of its own, goes on from there", async () => {
    const sim = body(flat);
    const first = goCut(sim, { x: 300, y: 64, z: 0 }, 40_000);
    await drive(sim, first.done);
    const cut = first.got.outcome!;
    expect(cut.ok).toBe(false);
    expect(cut.reason).toBe('timeout');
    expect(cut.text.length).toBeLessThanOrEqual(LINE_MAX);
    expect(cut.text).not.toMatch(/…$/u);
    expect(cut.text.startsWith('go 止まった timeout: ')).toBe(true);
    expect(cut.text).toMatch(/進んだところ/u);
    expect(cut.text).toMatch(/同じ行き先の go をもう一度/u);
    expect(x(sim)).toBeGreaterThan(30);
    expect(x(sim)).toBeLessThan(250);
    expect(carryOf(sim.bot)).toBeDefined();
    const stoppedAt = x(sim);
    const second = goCut(sim, { x: 300, y: 64, z: 0 }, 320_000);
    await drive(sim, second.done);
    expect(second.got.outcome!.ok).toBe(true);
    expect(x(sim)).toBeGreaterThan(297);
    expect(stoppedAt).toBeLessThan(x(sim));
    expect(seen.routeLines[seen.routeLines.length - 1], JSON.stringify(seen.routeLines)).toMatch(/end=arrived.* resumed /u);
    expect(carryOf(sim.bot)).toBeUndefined();
  });

  it('a trip that runs past its own time (1.5 times what was predicted and 60 s) says where it got in a line within the limit of a stopped line, and the next act goes on', async () => {
    const sim = body(flat);
    let shifted = false;
    const first = await act(sim, [{ do: 'go', to: { x: 300, y: 64, z: 0 } }], elapsed => { if (!shifted && elapsed > 6_000) { shifted = true; vi.setSystemTime(Date.now() + 295_000); } });
    const cut = json(first);
    expect(cut.ok).toBe(false);
    const line: string = cut.lines[0].line;
    expect(line.length).toBeLessThanOrEqual(LINE_MAX);
    expect(line).not.toMatch(/…$/u);
    expect(line.startsWith('go 止まった ')).toBe(true);
    expect(Math.abs(cut.at.x - x(sim))).toBeLessThan(2);
    expect(x(sim)).toBeGreaterThan(20);
    expect(x(sim)).toBeLessThan(290);
    const second = await act(sim, [{ do: 'go', to: { x: 300, y: 64, z: 0 } }]);
    expect(json(second).ok).toBe(true);
    expect(x(sim)).toBeGreaterThan(297);
  });

  it('a reflex that cuts the trip leaves no key held, no goal and no listener, and the same go goes on from there', async () => {
    const sim = body(flat);
    await act(sim, [{ do: 'go', to: { x: 3, y: 64, z: 0 }, seconds: 20 }]);
    const baseline = { tick: sim.bot.listenerCount('physicsTick'), messages: sim.bot.listenerCount('messagestr') };
    const first = await act(sim, [{ do: 'go', to: { x: 300, y: 64, z: 0 } }], elapsed => { if (elapsed === 6_000) cancelActiveActions(sim.bot, 'reflex'); });
    expect(first.success).toBe(false);
    expect(Object.values(sim.control).some(Boolean)).toBe(false);
    expect((sim.bot as any).pathfinder.goal ?? null).toBeNull();
    expect((sim.bot as any).__sprintSwim).toBeFalsy();
    expect(sim.bot.listenerCount('physicsTick')).toBe(baseline.tick);
    expect(sim.bot.listenerCount('messagestr')).toBe(baseline.messages);
    expect(carryOf(sim.bot)).toBeDefined();
    const second = await act(sim, [{ do: 'go', to: { x: 300, y: 64, z: 0 } }]);
    expect(json(second).ok).toBe(true);
    expect(seen.routeLines[seen.routeLines.length - 1], JSON.stringify(seen.routeLines)).toMatch(/resumed/u);
  });

  it("a go cut from outside while it runs on its own (not through the act's hands) is let go the same way", async () => {
    const sim = body(flat);
    const abort = new AbortController();
    let cut = false;
    const run = goCut(sim, { x: 300, y: 64, z: 0 }, 320_000, abort.signal);
    await drive(sim, run.done, elapsed => { if (elapsed >= 6_000 && !cut) { cut = true; abort.abort('cut'); } });
    expect(run.got.outcome).toBeUndefined();
    expect(Object.values(sim.control).some(Boolean)).toBe(false);
    expect((sim.bot as any).pathfinder.goal ?? null).toBeNull();
    expect(carryOf(sim.bot)).toBeDefined();
  });
});

describe('the sea in the way', () => {
  // A sea 100 m across (water to y 62, the bank 1 higher), a stone floor under it.
  // The far bank has a beach (3 cells whose top is the water's own level) so that a swimmer comes out on foot, as at a real shore.
  const sea: Ground = over(flat, (px, y) => (px >= 60 && px <= 160 ? (y <= 56 ? 'stone' : y <= 62 ? 'water' : 'air') : px >= 161 && px <= 163 ? (y <= 62 ? 'stone' : 'air') : undefined));

  it('with no boat in the pack the body swims or walks the sea and arrives', async () => {
    const sim = body(sea);
    const result = await act(sim, [{ do: 'go', to: { x: 220, y: 64, z: 0 }, waterOk: true }]);
    expect(json(result).ok, JSON.stringify(json(result).lines)).toBe(true);
    expect(x(sim)).toBeGreaterThan(217);
  }, 240_000);

  it('with a boat in the pack and a MOD that does not answer, the body goes on without the boat', async () => {
    const sim = body(sea, { items: [{ name: 'oak_boat', count: 1 }] });
    (sim.bot as any).chat = vi.fn();
    const result = await act(sim, [{ do: 'go', to: { x: 220, y: 64, z: 0 }, waterOk: true }]);
    expect(json(result).ok, JSON.stringify(json(result).lines)).toBe(true);
    expect(x(sim)).toBeGreaterThan(217);
    expect((sim.bot as any).chat).toHaveBeenCalled();
    expect(Object.values(sim.control).some(Boolean)).toBe(false);
  }, 240_000);

  it('with a MOD that answers and a boat that cannot be put on the water, the body swims on', async () => {
    const sim = body(sea, { items: [{ name: 'oak_boat', count: 1 }] });
    const bot: any = sim.bot;
    bot.chat = vi.fn((text: string) => { if (/^\/botboat status/u.test(text)) setTimeout(() => bot.emit('messagestr', 'BOTBOAT_STATUS bot=Me state=idle', 'game_info'), 50); });
    const result = await act(sim, [{ do: 'go', to: { x: 220, y: 64, z: 0 }, waterOk: true }]);
    expect(json(result).ok, JSON.stringify(json(result).lines)).toBe(true);
    expect(x(sim)).toBeGreaterThan(217);
    expect(bot.vehicle).toBeFalsy();
    expect(Object.values(sim.control).some(Boolean)).toBe(false);
  }, 240_000);

  it('a body that has found the MOD missing keeps that for the next act (the note is on the native body, not on a port)', () => {
    const sim = body(flat);
    noteBoatModMissing(createMotorPort(sim.bot));
    expect(boatModMayBePresent(createMotorPort(sim.bot))).toBe(false);
    expect(boatModMayBePresent(sim.bot)).toBe(false);
  });
});

describe('the height of a far leg', () => {
  it('a leg\'s floor keeps the body from going down a long slope into a cave toward a place that is not loaded', async () => {
    // The ground slopes down 20 over the first 40 m (a cave mouth that goes on); the place is 30 m past the loaded ground.
    const slope: Ground = (px, y, z) => {
      if (Math.abs(px) > 40 || Math.abs(z) > 40) return null;
      const top = px <= 0 ? 64 : Math.max(44, 64 - px / 2);
      return y < top ? 'stone' : 'air';
    };
    const withFloor = makeSim(slope, { start: [0.5, 64, 0.5] });
    const kept = await drive(withFloor, go(ctxOf(withFloor), { goals: [{ x: 70, y: 64, z: 0 }], floorY: 58, seconds: 40 }));
    expect(kept.ok).toBe(false);
    expect(withFloor.bot.entity.position.y).toBeGreaterThanOrEqual(57);
    const free = makeSim(slope, { start: [0.5, 64, 0.5] });
    await drive(free, go(ctxOf(free), { goals: [{ x: 70, y: 64, z: 0 }], seconds: 40 }));
    expect(free.bot.entity.position.y).toBeLessThan(57);
  });
});

describe('the height of a far leg (M4, M5)', () => {
  it("a column with a cave under a hill gets the ground's height for a leg, not the cave's, when the body is down in the cave", () => {
    // Stone to y 63 everywhere but a cave 38 to 42 under the column at x 30; the body stands in the cave of the column it is in.
    const hill: Ground = (px, y, z) => (Math.abs(px) > 60 || Math.abs(z) > 60 ? null : y >= 38 && y <= 42 ? 'air' : y < 64 ? 'stone' : 'air');
    const sim = makeSim(hill, { start: [0.5, 38, 0.5] });
    const near = fillGoHeights(sim.bot, [{ x: 30, z: 0 }]);
    expect(near.goals[0]!.y).toBeLessThan(50);
    const ground = fillGoHeights(sim.bot, [{ x: 30, z: 0 }], 64);
    expect(ground.goals[0]!.y).toBe(64);
  });

  it('a leg that climbs is not stopped by its floor: the floor is 6 under the lowest ground of the leg, not under where the body stands', async () => {
    const rise: Ground = (px, y, z) => {
      if (Math.abs(px) > 40 || Math.abs(z) > 40) return null;
      const top = px <= 0 ? 64 : Math.min(90, 64 + px * 0.6);
      return y < top ? 'stone' : 'air';
    };
    const sim = makeSim(rise, { start: [0.5, 64, 0.5] });
    await drive(sim, go(ctxOf(sim), { goals: [{ x: 70, y: 90, z: 0 }], floorY: 58, seconds: 60 }));
    expect(sim.bot.entity.position.y).toBeGreaterThan(80);
  });
});

describe('a safety stop of a leg reaches the head', () => {
  it('a body standing on magma is told so, with where the trip was, and the trip is not walked again', async () => {
    const hot = over(flat, box('magma_block', 0, 0, 63, 63, 0, 0));
    const sim = body(hot);
    const result = await act(sim, [{ do: 'go', to: { x: 200, y: 64, z: 0 } }]);
    const out = json(result);
    expect(out.ok).toBe(false);
    expect(out.lines[0].line).toMatch(/遠くへの道の途中（残り 200m）/u);
    expect(out.lines[0].line).toMatch(/^go 止まった unsafe/u);
    expect(out.lines[0].line.length).toBeLessThanOrEqual(LINE_MAX);
    expect(out.lines[0].line).not.toMatch(/…$/u);
    expect(seen.routeLines.length).toBe(1);
  });
});
