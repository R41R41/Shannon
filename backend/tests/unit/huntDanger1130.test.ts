import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { THREAT_HEAVY_M, THREAT_NEAR_M, THREAT_SHOT_M, huntThreat, threatWords, waitOutThreat } from '../../src/services/minebot/utils/huntDanger.js';
import { installHitRecord } from '../../src/services/minebot/utils/hitRecord.js';
import { isHeadCombatActive } from '../../src/services/minebot/utils/combatOwner.js';
import { fight } from '../../src/services/minebot/utils/primitives/fight.js';

// 11/30 review of the hunt hand: while it stared, struck and waited it looked at nothing but its endermen, and the planner's fight mark held the floor's
// reflexes for every enemy. Another creature after the body now makes it stand aside (the mark down, the reflexes free), go on when it has passed, or hand back `danger`.
const mob = (id: number, name: string, x: number, z = 0.5, y = 64, extra: object = {}) => ({ id, name, position: new Vec3(x, y, z), isValid: true, height: 1.9, width: 0.6, metadata: [], ...extra });
function plain(extra: Record<string, unknown> = {}) {
  const bot: any = { entity: { id: 1, position: new Vec3(0.5, 64, 0.5) }, entities: {} as Record<number, any>, registry: {}, health: 20,
    inventory: { slots: new Array(46).fill(null), items: () => [] }, game: { dimension: 'the_nether' }, ...extra };
  return bot;
}

describe('huntThreat: who counts', () => {
  it('a piglin counts within 8 m, not beyond (a body without gold)', () => {
    const bot = plain();
    bot.entities[9] = mob(9, 'piglin', 6.5);
    expect(huntThreat(bot)).toMatchObject({ name: 'piglin', id: 9, how: 'near' });
    bot.entities[9].position = new Vec3(THREAT_NEAR_M + 1.5, 64, 0.5);
    expect(huntThreat(bot)).toBeNull();
  });
  it('a brute and a hoglin count within 10 m', () => {
    const bot = plain();
    bot.entities[9] = mob(9, 'piglin_brute', 9.5);
    expect(huntThreat(bot)?.name).toBe('piglin_brute');
    bot.entities[9] = mob(9, 'hoglin', 9.5);
    expect(huntThreat(bot)?.name).toBe('hoglin');
    bot.entities[9].position = new Vec3(THREAT_HEAVY_M + 1.5, 64, 0.5);
    expect(huntThreat(bot)).toBeNull();
  });
  it('a shooter counts within 16 m', () => {
    const bot = plain();
    bot.entities[9] = mob(9, 'skeleton', 15.5);
    expect(huntThreat(bot)?.name).toBe('skeleton');
    bot.entities[9].position = new Vec3(THREAT_SHOT_M + 2.5, 64, 0.5);
    expect(huntThreat(bot)).toBeNull();
  });
  it('with a piece of gold on, a piglin is not one (a brute still is)', () => {
    const bot = plain();
    bot.inventory.slots[8] = { name: 'golden_boots' };
    bot.entities[9] = mob(9, 'piglin', 3.5);
    expect(huntThreat(bot)).toBeNull();
    bot.entities[10] = mob(10, 'piglin_brute', 4.5);
    expect(huntThreat(bot)?.name).toBe('piglin_brute');
  });
  it('a calm zombified piglin is not one; an enderman never is, angry or not', () => {
    const bot = plain();
    bot.entities[9] = mob(9, 'zombified_piglin', 2.5);
    bot.entities[10] = mob(10, 'enderman', 3.5, 0.5, 64, { metadata: [0, null, true, false] });
    expect(huntThreat(bot)).toBeNull();
  });
  it('the nearest is named, with its distance, in words', () => {
    const bot = plain();
    bot.entities[9] = mob(9, 'zombie', 6.5);
    bot.entities[10] = mob(10, 'piglin', 3.5);
    const threat = huntThreat(bot)!;
    expect(threat.id).toBe(10);
    expect(threatWords(threat)).toBe('エンダーマン以外の敵が近い（piglin #10 3m）');
  });
  it('one that struck the body counts from the moment asked for, an enderman\'s blow does not', () => {
    const bot = plain();
    const listeners: Record<string, Array<(packet: any) => void>> = {};
    bot._client = { on: (event: string, fn: (packet: any) => void) => { (listeners[event] ??= []).push(fn); } };
    installHitRecord(bot);
    bot.entities[9] = mob(9, 'piglin', 40.5);
    bot.entities[10] = mob(10, 'enderman', 2.5);
    const before = Date.now() - 1_000;
    listeners.damage_event[0]({ entityId: 1, sourceCauseId: 11, sourceDirectId: 0 });
    expect(huntThreat(bot, before)).toBeNull();
    listeners.damage_event[0]({ entityId: 1, sourceCauseId: 10, sourceDirectId: 0 });
    const struck = huntThreat(bot, before)!;
    expect(struck).toMatchObject({ name: 'piglin', id: 9, how: 'struck' });
    expect(threatWords(struck)).toContain('エンダーマン以外に打たれた');
    expect(huntThreat(bot, Date.now() + 1)).toBeNull();
  });
});

describe('waitOutThreat', () => {
  afterEach(() => { vi.useRealTimers(); });
  const ctxOf = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 120_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } });

  it('is clear at once when nothing is about and no reflex has the body', async () => {
    const bot = plain();
    const out = await waitOutThreat(ctxOf(bot) as any, bot, 5_000);
    expect(out).toMatchObject({ clear: true, threat: null });
    expect(out.waitedMs).toBeLessThan(500);
  });
  it('waits while a reflex has the body and is clear when it is let go', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = plain();
    bot.floorReflexes = { busy: 'eat', retreat: { engaged: false } };
    const running = waitOutThreat(ctxOf(bot) as any, bot, 10_000);
    await vi.advanceTimersByTimeAsync(2_000);
    bot.floorReflexes.busy = null;
    await vi.advanceTimersByTimeAsync(1_000);
    const out = await running;
    expect(out.clear).toBe(true);
    expect(out.waitedMs).toBeGreaterThanOrEqual(2_000);
    expect(out.waitedMs).toBeLessThan(4_000);
  });
  it('a blow taken while standing aside does not hold the hunt back once its giver is gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = plain();
    const listeners: Record<string, Array<(packet: any) => void>> = {};
    bot._client = { on: (event: string, fn: (packet: any) => void) => { (listeners[event] ??= []).push(fn); } };
    installHitRecord(bot);
    bot.entities[9] = mob(9, 'piglin', 3.5);
    const running = waitOutThreat(ctxOf(bot) as any, bot, 10_000);
    await vi.advanceTimersByTimeAsync(1_000);
    listeners.damage_event[0]({ entityId: 1, sourceCauseId: 10, sourceDirectId: 0 });
    await vi.advanceTimersByTimeAsync(500);
    delete bot.entities[9];
    await vi.advanceTimersByTimeAsync(10_000);
    const out = await running;
    expect(out).toMatchObject({ clear: true, threat: null });
    expect(out.waitedMs).toBeGreaterThanOrEqual(2_500);
    expect(out.waitedMs).toBeLessThan(4_500);
  });
  it('blows that keep coming from one not seen are still a threat when the window ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = plain();
    const listeners: Record<string, Array<(packet: any) => void>> = {};
    bot._client = { on: (event: string, fn: (packet: any) => void) => { (listeners[event] ??= []).push(fn); } };
    installHitRecord(bot);
    bot.entities[9] = mob(9, 'skeleton', 40.5);
    // A reflex has the body while the blows come (the wait would be over at once with nothing about) and lets go just before the window ends.
    bot.floorReflexes = { busy: 'eat', retreat: { engaged: false } };
    const running = waitOutThreat(ctxOf(bot) as any, bot, 6_000);
    for (let i = 0; i < 6; i++) {
      listeners.damage_event[0]({ entityId: 1, sourceCauseId: 10, sourceDirectId: 0 });
      await vi.advanceTimersByTimeAsync(i < 5 ? 1_000 : 500);
    }
    bot.floorReflexes.busy = null;
    await vi.advanceTimersByTimeAsync(1_000);
    const out = await running;
    expect(out.clear).toBe(false);
    expect(out.threat).toMatchObject({ name: 'skeleton', how: 'struck' });
    expect(out.waitedMs).toBeGreaterThanOrEqual(6_000);
  });
  it('says what is still there when the window ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = plain();
    bot.entities[9] = mob(9, 'piglin_brute', 5.5);
    const running = waitOutThreat(ctxOf(bot) as any, bot, 3_000);
    await vi.advanceTimersByTimeAsync(4_000);
    const out = await running;
    expect(out.clear).toBe(false);
    expect(out.threat).toMatchObject({ name: 'piglin_brute', id: 9 });
  });
});

// The body of fightRoofWatch: a wall of stems at x=6 hides the one enderman, so the hunt only watches; the other creatures are what these tests add.
const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
function huntBody(roofed: boolean) {
  const blocks: Record<string, string> = {};
  for (let y = 64; y <= 69; y++) for (let z = -14; z <= 14; z++) blocks[`6,${y},${z}`] = 'warped_stem';
  if (roofed) for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) blocks[`${x},66,${z}`] = 'cobblestone';
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5), height: 1.8, yaw: 0, pitch: 0, onGround: true },
    registry, health: 20, food: 20, game: { dimension: 'the_nether' },
    entities: { 7: { id: 7, name: 'enderman', position: new Vec3(12.5, 64, 0.5), isValid: true, height: 2.9, width: 0.6, metadata: [0, null, false, false] } } as Record<number, any>,
    inventory: { items: () => [], slots: new Array(46).fill(null) },
    blockAt: (p: Vec3) => {
      const at = p.floored();
      const name = blocks[`${at.x},${at.y},${at.z}`] ?? (at.y < 64 ? 'warped_nylium' : 'air');
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', position: at };
    },
  });
  return bot;
}
const ctx = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 120_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } });

describe('the hunt stands aside for another creature, and goes on (the watch between fights)', () => {
  afterEach(() => { vi.useRealTimers(); });
  const run = async (bot: any, args: any, ms: number) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const t0 = Date.now();
    const running = fight(ctx(bot) as any, args).then(out => Object.assign(out, { tookMs: Date.now() - t0 }));
    await vi.advanceTimersByTimeAsync(ms);
    await vi.advanceTimersByTimeAsync(130_000);
    return running as Promise<any>;
  };

  it('a piglin that stays near: the hand ends with danger, naming it, after about 10 s of leaving the body to the floor', async () => {
    const bot = huntBody(true);
    bot.entities[9] = mob(9, 'piglin', 0.5, 5.5);
    const out = await run(bot, { target: 'enderman', seconds: 40, pearls: 2 }, 15_000);
    expect(out.reason).toBe('danger');
    expect(out.code).toBe('hunt_danger');
    expect(out.text).toContain('piglin #9');
    expect(out.text).toContain('狩りの途中で');
    expect(out.tookMs).toBeGreaterThanOrEqual(9_000);
    expect(out.tookMs).toBeLessThan(13_000);
  });

  it('a brute 9.5 m off is one; a piglin 9.5 m off is not (8 m)', async () => {
    const brute = huntBody(true);
    brute.entities[9] = mob(9, 'piglin_brute', 0.5, 9.5);
    expect((await run(brute, { target: 'enderman', seconds: 40, pearls: 2 }, 15_000)).reason).toBe('danger');
    const piglin = huntBody(true);
    piglin.entities[9] = mob(9, 'piglin', 0.5, 9.5);
    expect((await run(piglin, { target: 'enderman', seconds: 40, pearls: 2 }, 15_000)).reason).toBe('enderman_not_visible');
  });

  it('with a piece of gold on, a piglin beside the body does not stop the hunt', async () => {
    const bot = huntBody(true);
    bot.inventory.slots[8] = { name: 'golden_boots' };
    bot.entities[9] = mob(9, 'piglin', 0.5, 3.5);
    const out = await run(bot, { target: 'enderman', seconds: 40, pearls: 2 }, 15_000);
    expect(out.reason).toBe('enderman_not_visible');
    expect(out.text).not.toContain('danger');
  });

  it('a reflex that has the body is waited out and the hunt goes on after it (the note says so)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = huntBody(true);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 40, pearls: 2 } as any);
    await vi.advanceTimersByTimeAsync(700);
    bot.floorReflexes = { busy: 'eat', retreat: { engaged: false } };
    await vi.advanceTimersByTimeAsync(2_000);
    bot.floorReflexes.busy = null;
    await vi.advanceTimersByTimeAsync(40_000);
    const out: any = await running;
    expect(out.reason).toBe('enderman_not_visible');
    expect(out.text).toContain('反射 floor-eat が体を握ったので反射に任せ');
  });

  it('pearls is the total carried: five carried and six asked for, the sixth one ends the hunt (the numbers come first in the line)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = huntBody(true);
    let carried = 5;
    bot.inventory.items = () => [{ name: 'ender_pearl', count: carried }];
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 40, pearls: 6 } as any);
    await vi.advanceTimersByTimeAsync(700);
    bot.floorReflexes = { busy: 'eat', retreat: { engaged: false } };
    await vi.advanceTimersByTimeAsync(1_000);
    carried = 6;
    bot.floorReflexes.busy = null;
    await vi.advanceTimersByTimeAsync(40_000);
    const out: any = await running;
    expect(out.text).toContain('目標のパールに届いた');
    expect(out.text).toMatch(/^fight 止まった [a-z_]+: 狩りの数: 倒した 0 体・今回のパール 1 個（持ち物の合計 6 個、目標は合計 6 個）/u);
  });

  it('with the total already carried no fight is begun', async () => {
    const bot = huntBody(true);
    bot.inventory.items = () => [{ name: 'ender_pearl', count: 12 }];
    const out: any = await fight(ctx(bot) as any, { target: 'enderman', seconds: 40, pearls: 12 } as any);
    expect(out).toMatchObject({ ok: true, goal: 'already' });
    expect(out.text).toContain('持ち物に 12 個あり、目標の合計 12 個にもう届いている');
  });

  it('struck by something that is not an enderman, and nothing near: the floor is given a moment and the hunt goes on', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = huntBody(true);
    const listeners: Record<string, Array<(packet: any) => void>> = {};
    bot._client = { on: (event: string, fn: (packet: any) => void) => { (listeners[event] ??= []).push(fn); } };
    installHitRecord(bot);
    bot.entities[9] = mob(9, 'piglin', 0.5, 40.5);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 40, pearls: 2 } as any);
    await vi.advanceTimersByTimeAsync(700);
    listeners.damage_event[0]({ entityId: 1, sourceCauseId: 10, sourceDirectId: 0 });
    await vi.advanceTimersByTimeAsync(40_000);
    const out: any = await running;
    expect(out.reason).toBe('enderman_not_visible');
    expect(out.text).toContain('エンダーマン以外に打たれた（piglin #9');
    expect(out.text).toContain('反射に任せ');
  });

  // 11/30 review: "no block to lay a roof with" and "no place" failed at once and the hunt tried again forty times.
  it('no block for the roof: the reason comes back at once (no more rounds)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = huntBody(false);
    const sword = { name: 'iron_sword', type: 1, count: 1, slot: 36 };
    Object.assign(bot, { heldItem: sword, lookAt: async () => {}, setControlState: () => {}, clearControlStates: () => {}, equip: async () => {}, getControlState: () => false, pathfinder: { stop: () => {}, setGoal: () => {}, isMoving: () => false } });
    bot.inventory = { items: () => [sword], slots: new Array(46).fill(null) };
    bot.entities[7].position = new Vec3(-12.5, 64, 0.5);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 60, pearls: 3 } as any);
    await vi.advanceTimersByTimeAsync(3_000);
    const out: any = await running;
    expect(out.reason).toBe('missing_item');
    expect(out.text).not.toContain('秒見張');
  });
});

// The roof's blow: a sword's sweep wakes the calm piglins round the target (the 11/29 End run, the first death of the Nether trial); in the Nether, with no axe, the blow is struck sprinting.
describe('the blow from under the roof', () => {
  afterEach(() => { vi.useRealTimers(); });
  function roofed(dimension: string, held: string, items: string[]) {
    const bot = huntBody(false);
    const base = bot.blockAt;
    bot.blockAt = (p: Vec3) => {
      const at = p.floored();
      if ((at.y === 63 || at.y === 66) && Math.abs(at.x) <= 1 && Math.abs(at.z) <= 1) return { name: at.y === 66 ? 'cobblestone' : 'netherrack', boundingBox: 'block', position: at };
      if (at.x === 6) return { name: 'air', boundingBox: 'empty', position: at };
      return base(p);
    };
    const stacks = items.map((name, i) => ({ name, type: 1, count: 1, slot: 36 + i }));
    let sprint = false;
    const blows: boolean[] = [];
    Object.assign(bot, {
      game: { dimension }, heldItem: stacks.find(item => item.name === held), lookAt: async () => {}, look: async () => {}, swingArm: () => {}, setQuickBarSlot: () => {}, equip: async () => {}, clearControlStates: () => {},
      setControlState: (key: string, value: boolean) => { if (key === 'sprint') sprint = value; }, getControlState: () => false,
      attack: () => { blows.push(sprint); }, pathfinder: { stop: () => {}, setGoal: () => {}, isMoving: () => false },
    });
    bot.inventory = { items: () => stacks, slots: new Array(46).fill(null) };
    bot.entities[7].position = new Vec3(0.5, 64, 2.4);
    bot.entities[7].metadata = [0, null, true, false];
    return { bot, blows };
  }
  const strike = async (bot: any) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const running = fight(ctx(bot) as any, { target: '#7', seconds: 8 } as any);
    await vi.advanceTimersByTimeAsync(12_000);
    return running as Promise<any>;
  };

  it('a sword in the Nether (no axe carried): every blow is struck sprinting', async () => {
    const { bot, blows } = roofed('the_nether', 'iron_sword', ['iron_sword']);
    await strike(bot);
    expect(blows.length).toBeGreaterThan(0);
    expect(blows.every(sprinting => sprinting)).toBe(true);
  });
  it('an axe in the Nether: the blow is struck as it is (an axe does not sweep)', async () => {
    const { bot, blows } = roofed('the_nether', 'stone_axe', ['iron_sword', 'stone_axe']);
    await strike(bot);
    expect(blows.length).toBeGreaterThan(0);
    expect(blows.every(sprinting => !sprinting)).toBe(true);
  });
  it('a sword in the overworld with nothing calm by the target: as it is', async () => {
    const { bot, blows } = roofed('overworld', 'iron_sword', ['iron_sword']);
    await strike(bot);
    expect(blows.length).toBeGreaterThan(0);
    expect(blows.every(sprinting => !sprinting)).toBe(true);
  });

  // The fight's own loop: a piglin comes while the blows go; the mark comes down, the floor has the body; gone again, the mark goes up and the hand goes on.
  it('a piglin that comes and goes: the mark is down while it is near, up again after, and the hand goes on (limit_time, not danger)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { bot } = roofed('the_nether', 'iron_sword', ['iron_sword']);
    const running = fight(ctx(bot) as any, { target: '#7', seconds: 25 } as any);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(isHeadCombatActive(bot)).toBe(true);
    bot.entities[9] = mob(9, 'piglin', 0.5, 6.5);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isHeadCombatActive(bot)).toBe(false);
    delete bot.entities[9];
    await vi.advanceTimersByTimeAsync(1_500);
    expect(isHeadCombatActive(bot)).toBe(true);
    await vi.advanceTimersByTimeAsync(40_000);
    const out: any = await running;
    expect(out.reason).toBe('limit_time');
    expect(out.text).toContain('ので反射に任せ');
  });
  it('a piglin that stays: danger, naming it, and the mark is not left up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { bot } = roofed('the_nether', 'iron_sword', ['iron_sword']);
    bot.entities[9] = mob(9, 'piglin', 0.5, 6.5);
    const running = fight(ctx(bot) as any, { target: '#7', seconds: 40 } as any);
    await vi.advanceTimersByTimeAsync(20_000);
    const out: any = await running;
    expect(out.reason).toBe('danger');
    expect(out.text).toContain('piglin #9');
    expect(isHeadCombatActive(bot)).toBe(false);
  });
});
