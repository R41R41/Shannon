import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';

vi.mock('../../src/config/env.js', () => ({ config: {} }));

import { ReconnectBudget, reconnectKindOfEnd, reconnectKindOfKick } from '../../src/services/minebot/utils/reconnectPolicy.js';
import { dipsBelowLine, FAR_LEG_M, goalTarget, lineHeight, nextLeg, rockShare } from '../../src/services/minebot/utils/farLegs.js';
import { STALL_WORKER_SOURCE, botLoopWatch, installBotLoopWatch, loopWatchOptions } from '../../src/services/minebot/utils/eventLoopWatch.js';
import { installRespawnTracker, settleAfterRespawn, sinceRespawnMs } from '../../src/services/minebot/utils/respawnSettle.js';
import { gotoSafe } from '../../src/services/minebot/utils/gotoSafe.js';
import pathfinder from 'mineflayer-pathfinder';
const { goals } = pathfinder;

describe('run 20: the body goes back in by itself after a connection that ended without anyone stopping it', () => {
  it('answers the silence kick, the chat-signature kick, and a socket that closed; not a kick that says the body is not wanted', () => {
    expect(reconnectKindOfKick('disconnect.timeout')).toBe('timeout');
    expect(reconnectKindOfKick('Timed out')).toBe('timeout');
    expect(reconnectKindOfKick('chat_validation_failed')).toBe('chat_validation');
    expect(reconnectKindOfKick('multiplayer.disconnect.duplicate_login')).toBeNull();
    expect(reconnectKindOfKick('multiplayer.disconnect.banned')).toBeNull();
    expect(reconnectKindOfKick('multiplayer.disconnect.not_whitelisted')).toBeNull();
    expect(reconnectKindOfKick('multiplayer.disconnect.kicked')).toBeNull();
    // A kick for how the body stood or spoke (a block the server never had under it, too many lines, idle): back in, like a silence kick.
    expect(reconnectKindOfKick('multiplayer.disconnect.flying')).toBe('play_rule');
    expect(reconnectKindOfKick('disconnect.spam')).toBe('play_rule');
    expect(reconnectKindOfKick('multiplayer.disconnect.idling')).toBe('play_rule');
    // The reason as the client hands it over when it is not plain text (the whole component, as JSON).
    expect(reconnectKindOfKick(JSON.stringify({ type: 'compound', value: { translate: { type: 'string', value: 'multiplayer.disconnect.flying' } } }))).toBe('play_rule');
    expect(reconnectKindOfKick('')).toBeNull();
    expect(reconnectKindOfEnd('socketClosed')).toBe('connection_lost');
    expect(reconnectKindOfEnd('read ECONNRESET')).toBe('connection_lost');
    expect(reconnectKindOfEnd('disconnect.quitting')).toBeNull();
    expect(reconnectKindOfEnd('isolated progressive trial complete')).toBeNull();
    expect(reconnectKindOfEnd(undefined)).toBeNull();
  });

  it('waits longer each time, gives up after five tries in a window, and forgets them once the body has stayed up', () => {
    const budget = new ReconnectBudget(15 * 60_000, 120_000);
    const delays: number[] = [];
    let now = 1_000_000;
    for (let i = 0; i < 5; i++) { const plan = budget.next(now, 'timeout'); expect(plan.allowed).toBe(true); delays.push(plan.delayMs); now += 1000; }
    expect(delays).toEqual([8000, 15000, 30000, 60000, 90000]);
    expect(budget.next(now, 'timeout').allowed).toBe(false);
    // Joined and stable for two minutes: a fresh start.
    budget.noteSpawned(now); now += 130_000;
    expect(budget.next(now, 'connection_lost')).toMatchObject({ allowed: true, delayMs: 8000, attempt: 1 });
    // A play-rule kick starts at the same first pause and grows the same way, inside the same five tries.
    const rule = new ReconnectBudget();
    expect(rule.next(0, 'play_rule').delayMs).toBe(8000); expect(rule.next(1, 'play_rule').delayMs).toBe(15000);
    // The chat-signature kick keeps its short pause.
    const chat = new ReconnectBudget();
    chat.next(0, 'chat_validation'); expect(chat.next(1, 'chat_validation').delayMs).toBe(8000);
  });
});

describe('run 20: a far walk is planned a leg at a time', () => {
  const loadedAround = (limit: number) => (position: { x: number; z: number }) => Math.hypot(position.x, position.z) <= limit ? { name: 'stone' } : null;
  const botAt = (x: number, z: number, limit = 80) => ({ entity: { position: { x, y: 70, z } }, blockAt: loadedAround(limit) as any });

  it('reads the ground position out of the goals that have one', () => {
    expect(goalTarget(new goals.GoalNear(10, 5, 20, 2) as any)).toEqual({ x: 10, y: 5, z: 20 });
    expect(goalTarget(new goals.GoalNearXZ(10, 20, 2) as any)).toMatchObject({ x: 10, z: 20 });
    expect(goalTarget(new goals.GoalY(40) as any)).toBeNull();
  });

  it('leaves a near goal alone (up to a leg and a half) and legs a far one on the line, on ground that is loaded', () => {
    const bot = botAt(0, 0, 80);
    const near = new goals.GoalNearXZ(90, 0, 3) as any;
    expect(nextLeg(bot, near).final).toBe(true);
    const far = new goals.GoalNear(400, 70, 0, 2) as any;
    const leg = nextLeg(bot, far);
    expect(leg.final).toBe(false);
    // The full leg (64 m) is inside the loaded ring (80 m): the point is 64 m along the line.
    expect(leg.via).toEqual({ x: FAR_LEG_M, z: 0 });
    expect((leg.goal as any).constructor.name).toBe('GoalNearXZ');
    // Ground loaded only 40 m out: the point comes back to ground that is.
    expect(nextLeg(botAt(0, 0, 40), far).via!.x).toBeLessThanOrEqual(40);
    // Another try at the same place turns the line a little.
    const turned = nextLeg(bot, far, 1);
    expect(turned.via!.z).not.toBe(0);
    // Nothing a leg can be: the goal as asked (a height goal is about no ground position).
    expect(nextLeg(bot, new goals.GoalY(10) as any).final).toBe(true);
    expect(nextLeg(bot, far, 0, 0).final).toBe(true);
  });

  it('through rock the legs are 20 m, keep the height of the line, and the real goal is only the last', () => {
    const solid = { name: 'deepslate', boundingBox: 'block' };
    const rockBot: any = { entity: { position: { x: 0.5, y: -58, z: 0.5 } }, blockAt: () => solid };
    const goal = new goals.GoalNear(90, -21, 0, 2) as any;
    const leg = nextLeg(rockBot, goal);
    expect(leg).toMatchObject({ final: false, rock: true });
    expect((leg.goal as any).constructor.name).toBe('GoalNear');
    // 20 m along a line 90 m long and 37 m up: about 18 m across and 8 m up.
    expect(leg.via!.x).toBeGreaterThan(15); expect(leg.via!.x).toBeLessThan(21);
    expect(leg.via!.y).toBeGreaterThan(-54); expect(leg.via!.y).toBeLessThan(-48);
    // Within 30 m of the goal it is the goal itself.
    rockBot.entity.position = { x: 70.5, y: -30, z: 0.5 };
    expect(nextLeg(rockBot, goal).final).toBe(true);
    // A goal about no height (an XZ goal) keeps to the level.
    rockBot.entity.position = { x: 0.5, y: -58, z: 0.5 };
    const level = nextLeg(rockBot, new goals.GoalNearXZ(90, 0, 3) as any);
    expect(level.rock).toBe(true);
    expect((level.goal as any).constructor.name).toBe('GoalNearXZ');
    // Open ground (nothing to dig): the longer legs.
    expect(nextLeg({ entity: rockBot.entity, blockAt: () => ({ name: 'air', boundingBox: 'empty' }) }, goal).rock).toBe(false);
    // end1108c S9: under the open sky, a place at about the body's height behind a hill is walked over the ground, not through it; a place
    // well below (a stronghold) still gets the rock legs, and so does a body already under the ground.
    const hillBot: any = { entity: { position: { x: 0.5, y: 69, z: 0.5 } },
      blockAt: (p: { x: number; y: number; z: number }) => (p.y >= 71 && p.x <= 0 && p.x >= 0) ? null : p.y <= 90 ? solid : null };
    const hillGoal = new goals.GoalNear(120, 69, 0, 4) as any;
    const over = nextLeg(hillBot, hillGoal);
    expect(over.rock).toBe(false);
    expect((over.goal as any).constructor.name).toBe('GoalNearXZ');
    expect(nextLeg(hillBot, new goals.GoalNear(90, 30, 0, 2) as any).rock).toBe(true);
    hillBot.blockAt = (p: { y: number }) => p.y <= 90 ? solid : null;
    expect(nextLeg(hillBot, hillGoal).rock).toBe(true);
    // Leaves over the head are still the open sky.
    hillBot.blockAt = (p: { x: number; y: number }) => p.x === 0 && p.y >= 71 && p.y <= 90 ? (p.y === 74 ? { name: 'oak_leaves', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }) : p.y <= 90 ? solid : null;
    expect(nextLeg(hillBot, hillGoal).rock).toBe(false);
    // The rock share counts a cell as dug when the feet or the head cell is solid.
    expect(rockShare(rockBot, { x: 0, y: -58, z: 0 }, { x: 10, y: -58, z: 0 })).toBe(1);
    expect(rockShare({ entity: rockBot.entity, blockAt: () => null }, { x: 0, y: -58, z: 0 }, { x: 10, y: -58, z: 0 })).toBe(0);
  });

  it('end1108f S9: over open ground a leg is the ground at its point, and a body under the ground going far climbs to the surface first', () => {
    const stone = { name: 'stone', boundingBox: 'block' }, air = { name: 'air', boundingBox: 'empty' };
    // Ground at y 69 (top block), a ravine down to y 10 at x 60..70, loaded within 200 m.
    const world = (p: { x: number; y: number; z: number }) => {
      if (Math.hypot(p.x, p.z) > 200) return null;
      const top = p.x >= 60 && p.x <= 70 ? 10 : 62;
      return p.y <= top ? stone : air;
    };
    const surface: any = { entity: { position: { x: 0, y: 63, z: 0 } }, blockAt: world };
    const far = new goals.GoalNear(600, 63, 0, 2) as any;
    const leg = nextLeg(surface, far);
    expect(leg).toMatchObject({ final: false, rock: false, via: { x: FAR_LEG_M, y: 11, z: 0 } });
    expect((leg.goal as any).constructor.name).toBe('GoalNear');
    // Off the ravine the point's height is the ground's.
    expect(nextLeg(surface, far, 1).via!.y).toBe(63);
    // 88 m under the ground, 600 m from the crossing: up 8 over the next 16 m, not along the shallow line.
    const deep: any = { entity: { position: { x: 0.5, y: -25, z: 0.5 } }, blockAt: world };
    const climb = nextLeg(deep, far);
    expect(climb).toMatchObject({ final: false, rock: true, via: { y: -17 } });
    expect(climb.via!.x).toBeGreaterThanOrEqual(16); expect(climb.via!.x).toBeLessThanOrEqual(17);
    expect((climb.goal as any).constructor.name).toBe('GoalNear');
    // Near the top the leg ends at the surface, and a goal about no height climbs the same way.
    deep.entity.position = { x: 0.5, y: 58, z: 0.5 };
    expect(nextLeg(deep, far).via!.y).toBe(63);
    deep.entity.position = { x: 0.5, y: -25, z: 0.5 };
    expect(nextLeg(deep, new goals.GoalNearXZ(600, 0, 3) as any).via!.y).toBe(-17);
    // A place well below (a stronghold) keeps the rock legs along the line, and the Nether (a roof) keeps the old legs.
    expect(nextLeg(deep, new goals.GoalNear(600, -60, 0, 2) as any).via!.y).toBeLessThan(-25);
    const nether: any = { ...deep, game: { dimension: 'the_nether' } };
    expect(nextLeg(nether, far).via!.y).toBeLessThan(-21);
    // The Nether keeps the height of the line to a place named with a height (the leg is a goal with a y), and the body's own height for one that names none.
    expect((nextLeg({ ...surface, game: { dimension: 'the_nether' } }, far).goal as any).constructor.name).toBe('GoalNear');
  });

  it('11/26 run 6: in the Nether a far leg keeps the line height, and a way that dips far below the line is not walked to', () => {
    const open: any = { entity: { position: { x: 170.5, y: 71, z: -351.5 } }, game: { dimension: 'the_nether' },
      blockAt: (p: { x: number; z: number }) => Math.hypot(p.x - 170, p.z + 351) <= 90 ? { name: 'air', boundingBox: 'empty' } : null };
    // A place 358 m off and 25 below (the way back to the gate): the first leg is 64 m on and about 4.5 down, with the height in the goal.
    const gate = () => new goals.GoalNear(24.5, 46, -23.5, 3) as any;
    const leg = nextLeg(open, gate());
    expect(leg).toMatchObject({ final: false, rock: false });
    expect((leg.goal as any).constructor.name).toBe('GoalNear');
    expect(leg.via!.y).toBeGreaterThanOrEqual(65); expect(leg.via!.y).toBeLessThanOrEqual(67);
    expect((leg.goal as any).y).toBe(leg.via!.y);
    // A goal about x and z only keeps the body's own height; a place higher than the body raises the leg.
    expect(nextLeg(open, new goals.GoalNearXZ(24, -24, 3) as any).via!.y).toBe(71);
    expect(nextLeg(open, new goals.GoalNear(24.5, 100, -23.5, 3) as any).via!.y).toBeGreaterThan(71);
    // Another try turns the line but keeps the height; the overworld is as it was.
    expect(nextLeg(open, gate(), 1).via!.y).toBe(leg.via!.y);
    expect((nextLeg({ ...open, game: { dimension: 'overworld' } }, gate()).goal as any).constructor.name).toBe('GoalNearXZ');
    // The measure: the line from (170,71,-351) to (24,46,-24).
    const here = { x: 170.5, y: 71, z: -351.5 }, aim = { x: 24.5, y: 46, z: -23.5 };
    expect(dipsBelowLine(here, aim, { x: 96, y: 33, z: -240 })).toBe(true);
    expect(dipsBelowLine(here, aim, { x: 119, y: 62, z: -297 })).toBe(false);
    expect(dipsBelowLine(here, aim, { x: 96, y: 60, z: -240 })).toBe(false);
    // A place that is itself low lowers the line: the same descent is the way there, not a dip.
    expect(dipsBelowLine(here, { ...aim, y: 20 }, { x: 96, y: 45, z: -240 })).toBe(false);
    expect(dipsBelowLine(here, { ...aim, y: 20 }, { x: 40, y: 25, z: -60 })).toBe(false);
    expect(lineHeight(71, 46, 358, 0)).toBe(71);
    expect(lineHeight(71, 46, 358, 400)).toBe(46);
    expect(lineHeight(71, null, 358, 100)).toBe(71);
  });

  function walker(position: Vec3) {
    const asked: string[] = [];
    const bot: any = {
      entity: { position, yaw: 0, onGround: true },
      blockAt: loadedAround(100),
      clearControlStates: vi.fn(), setControlState: vi.fn(), stopDigging: vi.fn(),
      pathfinder: {
        isMining: () => false, isBuilding: () => false, isMoving: () => true, stop: vi.fn(), setGoal: vi.fn(),
        goto: async (goal: any) => {
          asked.push(`${goal.constructor.name}(${goal.x},${goal.z})`);
          await new Promise(resolve => setTimeout(resolve, 5));
          // The body arrives at the goal it was given (the middle of its range).
          bot.entity.position = new Vec3(goal.x + 0.5, position.y, goal.z + 0.5);
        },
      },
    };
    return { bot, asked };
  }

  it('gotoSafe walks a 300 m goal as legs and ends on the goal itself', async () => {
    const { bot, asked } = walker(new Vec3(0.5, 70, 0.5));
    const result = await gotoSafe(bot, new goals.GoalNearXZ(300, 0, 3) as any, { timeoutMs: 10_000 });
    expect(result.success).toBe(true);
    expect(asked.length).toBeGreaterThanOrEqual(4);
    expect(asked.slice(0, -1).every(line => line.startsWith('GoalNearXZ('))).toBe(true);
    expect(asked[asked.length - 1]).toBe('GoalNearXZ(300,0)');
    // No leg is longer than the legs' length (plus the reach of the point); the last may be a leg and a half.
    let previous = 0;
    asked.forEach((line, index) => {
      const x = Number(/\((-?\d+),/.exec(line)![1]);
      expect(x - previous).toBeLessThanOrEqual(index === asked.length - 1 ? FAR_LEG_M * 1.5 + 7 : FAR_LEG_M + 7);
      previous = x;
    });
  });

  it('gotoSafe asks for a near goal as one goal, as before', async () => {
    const { bot, asked } = walker(new Vec3(0.5, 70, 0.5));
    expect((await gotoSafe(bot, new goals.GoalNear(50, 70, 0, 2) as any, { timeoutMs: 5000 })).success).toBe(true);
    expect(asked).toEqual(['GoalNear(50,0)']);
  });

  it('gotoSafe asks the search again from where the body stands when it gave up after the body had got on (run 20: "no path" after 26 m)', async () => {
    const { bot, asked } = walker(new Vec3(0.5, 70, 0.5));
    const original = bot.pathfinder.goto;
    let gaveUp = 0;
    bot.pathfinder.goto = async (goal: any) => {
      if (gaveUp++ < 2) { bot.entity.position = new Vec3(bot.entity.position.x + 5, 70, bot.entity.position.z); asked.push('moved-then-gave-up'); throw new Error('Took to long to decide path to goal!'); }
      return original(goal);
    };
    const result = await gotoSafe(bot, new goals.GoalNear(40, 70, 0, 2) as any, { timeoutMs: 10_000 });
    expect(result.success).toBe(true);
    expect(asked.filter(line => line === 'moved-then-gave-up')).toHaveLength(2);
    // Without getting on, the first answer stands.
    const still = walker(new Vec3(0.5, 70, 0.5));
    still.bot.pathfinder.goto = async () => { throw new Error('No path to the goal!'); };
    expect(await gotoSafe(still.bot, new goals.GoalNear(40, 70, 0, 2) as any, { timeoutMs: 10_000 })).toMatchObject({ success: false, error: 'no_path' });
  });

  it('gotoSafe tries a line turned away when the first leg has no path, then gives the search\'s answer', async () => {
    const { bot, asked } = walker(new Vec3(0.5, 70, 0.5));
    let refusals = 2;
    const original = bot.pathfinder.goto;
    bot.pathfinder.goto = async (goal: any) => {
      if (refusals-- > 0) { asked.push('refused'); throw new Error('No path'); }
      return original(goal);
    };
    const result = await gotoSafe(bot, new goals.GoalNearXZ(300, 0, 3) as any, { timeoutMs: 10_000 });
    expect(result.success).toBe(true);
    expect(asked.filter(line => line === 'refused')).toHaveLength(2);
    // A walk that nothing allows ends with "no path", after five different lines.
    const stuckWalker = walker(new Vec3(0.5, 70, 0.5));
    stuckWalker.bot.pathfinder.goto = async () => { stuckWalker.asked.push('refused'); throw new Error('No path'); };
    const failed = await gotoSafe(stuckWalker.bot, new goals.GoalNearXZ(300, 0, 3) as any, { timeoutMs: 10_000 });
    expect(failed).toMatchObject({ success: false, error: 'no_path' });
    expect(stuckWalker.asked).toHaveLength(5);
  });
});

describe('run 20: the event loop is watched, and the worker that samples a stuck thread is valid', () => {
  it('reads the switches, and turns everything off with MINEBOT_LOOP_WATCH=off', () => {
    expect(loopWatchOptions({ MINEBOT_LOOP_WATCH: 'off' } as any)).toBeNull();
    expect(loopWatchOptions({} as any)).toMatchObject({ warnMs: 1000, stallSampleMs: 1200, stallFile: null });
    expect(loopWatchOptions({ MINEBOT_LOOP_LAG_WARN_MS: '1500', MINEBOT_LOOP_STALL_SAMPLE_MS: '0' } as any)).toMatchObject({ warnMs: 1500, stallSampleMs: 0 });
  });

  it('the worker source compiles', () => {
    expect(() => new vm.Script(STALL_WORKER_SOURCE)).not.toThrow();
  });

  it('keeps the longest gap between physics ticks and the chunks, names a slow handler, and undoes itself', () => {
    const bot: any = new EventEmitter();
    bot._client = new EventEmitter();
    bot.entity = { position: new Vec3(1, 2, 3) };
    const watch = installBotLoopWatch(bot, { warnMs: 100000, stallSampleMs: 0, stallFile: null })!;
    expect(botLoopWatch(bot)).toBe(watch);
    bot.emit('physicsTick');
    const spin = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end); };
    bot.on('physicsTick', () => spin(130));
    bot.emit('physicsTick');
    bot.emit('chunkColumnLoad', {}); bot.emit('chunkColumnLoad', {});
    bot._client.on('packet', () => spin(120));
    bot._client.emit('packet', {}, { name: 'map_chunk' });
    const taken = watch.take();
    expect(taken.chunkLoads).toBe(2);
    expect(taken.slow.some(([name, ms]) => name === 'physicsTick' && ms >= 100)).toBe(true);
    expect(taken.slow.some(([name]) => name === 'packet:map_chunk')).toBe(true);
    expect(watch.take()).toMatchObject({ chunkLoads: 0, slow: [] });
    // Ending the connection removes the watch and the wrappers.
    bot.emit('end');
    expect(botLoopWatch(bot)).toBeUndefined();
    expect(bot.emit.toString()).not.toContain('performance');
  });
});

describe('run 20: a walk asked for just after a respawn waits for the chunks to settle', () => {
  beforeEach(() => { vi.useRealTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not wait when nothing respawned, or a long time ago', async () => {
    const bot: any = new EventEmitter();
    expect(await settleAfterRespawn(bot)).toBeNull();
    installRespawnTracker(bot);
    expect(await settleAfterRespawn(bot)).toBeNull();
    expect(sinceRespawnMs(bot)).toBeNull();
  });

  it('waits until the chunks have been quiet, but never longer than the cap', async () => {
    const bot: any = new EventEmitter();
    installRespawnTracker(bot);
    bot.emit('respawn');
    const timer = setInterval(() => bot.emit('chunkColumnLoad', {}), 30);
    const started = Date.now();
    const busy = await settleAfterRespawn(bot, { minAfterMs: 50, quietMs: 200, maxWaitMs: 500 });
    clearInterval(timer);
    expect(busy!.waitedMs).toBeGreaterThanOrEqual(450);
    expect(Date.now() - started).toBeLessThan(900);
    // Quiet chunks: the wait ends once the quiet time and the minimum have passed.
    const quiet = await settleAfterRespawn(bot, { minAfterMs: 50, quietMs: 150, maxWaitMs: 2000 });
    expect(quiet!.waitedMs).toBeLessThan(400);
    expect(sinceRespawnMs(bot)).toBeGreaterThan(0);
  });
});
