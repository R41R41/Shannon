import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stoppedLine } from '../../src/services/minebot/utils/actReport.js';
import { fight, noteStuckAngry, watchesOnAfter } from '../../src/services/minebot/utils/primitives/fight.js';

// end1108h29 (11/8): 39 of 73 fights came back to the head at once (enderman_not_visible / not_visible) while the body stood under a finished
// roof; each round trip cost a head turn. Under a roof, fight now waits the rest of its seconds for an enderman whose eyes come into sight.
const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
function body(roofed: boolean) {
  const blocks: Record<string, string> = {};
  // A wall of stems at x=6 (z -4..4, up to y 69) between the body and the one enderman: its eyes are hidden from the roof and its edge steps.
  // Wide enough (z -14..14) that no stand within a short walk off the roof sees round it either (huntEndermanCamp sightStand).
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

describe('fight target=enderman under a roof waits for eyes to come into sight', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('under the roof: watches the rest of its seconds (less the 6 s kept back) and says how long, before it comes back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = body(true);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 12 } as any);
    await vi.advanceTimersByTimeAsync(10_000);
    const out = await running;
    expect(out.ok).toBe(false);
    expect((out as any).reason).toBe('enderman_not_visible');
    expect(out.text).toMatch(/屋根の下で [56]\.\d 秒見張ったが、目の見える個体は来なかった/u);
  });

  // end1126b (11/26): the line the head reads is cut at 160 and the deciding words (which one, how far, what hides it) and the watch's note were at its end.
  it('the stop line the head reads keeps what hides the eyes and the watch note, with the closed word 届かない', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = body(false);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 12 } as any);
    await vi.advanceTimersByTimeAsync(10_000);
    const out = await running;
    const line = stoppedLine(out.reason, out.text, undefined, out.cause);
    expect(line.startsWith('対象に届かない')).toBe(true);
    expect(line.length).toBeLessThanOrEqual(340);
    expect(line).toMatch(/最寄りの #7 も [\d.]+m 先で目が隠れている、間に \(6,\d+,0\) warped_stem/u);
    expect(line).toMatch(/その場で [56]\.\d 秒見張ったが/u);
    expect(out.text.match(/最初の止まり/gu)).toBeNull();
  });

  // end1108h31: 32 of 43 such stops came right after go to a roof site where no roof stood yet; the watch now runs there too.
  it('not under a roof: watches where it stands too, and says so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = body(false);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 12 } as any);
    await vi.advanceTimersByTimeAsync(10_000);
    const out = await running;
    expect((out as any).reason).toBe('enderman_not_visible');
    expect(out.text).toMatch(/その場で [56]\.\d 秒見張ったが、目の見える個体は来なかった/u);
  });

  // 11/30: a hunt with a pearl goal tells the numbers of the hunt whole, also when it ends with nothing in sight (and the count is the head's to read).
  it('a hunt with a pearl goal ends with its numbers: kills, pearls against the goal, anger, blows, moves, seconds waited', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = body(true);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 12, pearls: 2 } as any);
    await vi.advanceTimersByTimeAsync(10_000);
    const out = await running;
    expect((out as any).reason).toBe('enderman_not_visible');
    // First in the line: the line is cut at 160 from its end (stoppedLine), and these are what the head reads.
    expect(out.text).toMatch(/^fight 止まった enderman_not_visible: 狩りの数: 倒した 0 体・今回のパール 0 個（持ち物の合計 0 個、目標は合計 2 個）・怒らせた 0 体・打った 0 回・場所を替えた 0 回・待った [56] 秒。/u);
    expect(stoppedLine(out.reason, out.text, undefined, out.cause)).toMatch(/持ち物の合計 0 個、目標は合計 2 個）.*待った [56] 秒。/u);
    expect(stoppedLine(out.reason, out.text)).toMatch(/持ち物の合計 0 個、目標は合計 2 個）.*待った [56] 秒。/u);
  });

  it('a call without a goal is told as before: no hunt numbers on a stop with no kill and no blow', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = body(true);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 12 } as any);
    await vi.advanceTimersByTimeAsync(10_000);
    const out = await running;
    expect(out.text).not.toContain('目標');
    expect(out.text).not.toContain('場所を替えた');
  });

  it('not under a roof: an enderman that walks into sight while it watches is the one fought', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = body(false);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 12 } as any);
    await vi.advanceTimersByTimeAsync(1_000);
    bot.entities[7].position = new Vec3(0.5, 64, 13.5);
    await vi.advanceTimersByTimeAsync(20_000);
    const out = await running;
    expect(out.text).toMatch(/その場で \d+\.\d 秒見張り、#7/u);
  });

  // end1109p03: on nether bridges the nearest was 32-40 m off; six fights each waited their whole 60 s for nothing.
  it('does not watch when no enderman is within 24 m, and says so at once', async () => {
    const bot = body(false);
    bot.entities[7].position = new Vec3(36.5, 64, 0.5);
    const t0 = Date.now();
    const out = await fight(ctx(bot) as any, { target: 'enderman', seconds: 60 } as any);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(out.text).not.toContain('秒見張');
  });

  it('with no kill yet, watches 8 s at most even with 60 s asked (25 s before: 143 s of one hunt went to watching)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = body(true);
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 60 } as any);
    await vi.advanceTimersByTimeAsync(40_000);
    const out = await running;
    expect(out.text).toMatch(/屋根の下で [78]\.\d 秒見張ったが/u);
  });

  it('stops watching at once when health is low', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = body(true); bot.health = 6;
    const out = await fight(ctx(bot) as any, { target: 'enderman', seconds: 12 } as any);
    expect(out.text).not.toContain('秒見張り');
  });
});

// end1108h30 (11/9): #637 stood angry 6 m off the roof and never came; the planner's range (8 m by default) counted 6 m as "near", so the
// did-not-arrive stop never fired, and the head named #637 by its id in ten fights running, 40-60 s each (559 s of the run).
describe('an angry enderman that stood off and never came, named again by its id', () => {
  it('comes back at once as did-not-arrive, saying where it stands and to pick another', async () => {
    const bot = body(true);
    bot.entities[7].position = new Vec3(0.5, 64, 6.5);
    bot.entities[7].metadata = [0, null, true, false];
    noteStuckAngry(bot, 7, { x: 0, y: 64, z: 6 });
    const t0 = Date.now();
    const out = await fight(ctx(bot) as any, { target: '#7', seconds: 60 } as any);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect((out as any).reason).toBe('enderman_did_not_arrive');
    expect(out.text).toContain('怒ったまま来なかった個体');
    expect(out.text).toContain('target=enderman');
  });

  it('an id not noted as stuck is fought as before (no did-not-arrive at once)', async () => {
    const bot = body(false);
    const out = await fight(ctx(bot) as any, { target: '#7', seconds: 12 } as any);
    expect((out as any).reason).not.toBe('enderman_did_not_arrive');
  });
});

// end1109p05: 15 of 28 stops were enderman_did_not_arrive on one #619 in a hollow below; each went back to the head, most moved the roof.
describe("the kind's fight watches on after an angry one that did not come", () => {
  it('watches on after did-not-arrive as after not-visible, and not after other stops', () => {
    expect(watchesOnAfter({ ok: false, reason: 'enderman_did_not_arrive', text: '' } as any)).toBe(true);
    expect(watchesOnAfter({ ok: false, reason: 'not_visible', text: '' } as any)).toBe(true);
    expect(watchesOnAfter({ ok: false, reason: 'enderman_not_visible', text: '' } as any)).toBe(true);
    expect(watchesOnAfter({ ok: false, reason: 'build_stalled', text: '' } as any)).toBe(false);
    expect(watchesOnAfter({ ok: true, reason: 'enderman_did_not_arrive', text: '' } as any)).toBe(false);
  });

  it('does not watch for the stuck one alone (it is passed over by the pick)', async () => {
    const bot = body(false);
    bot.entities[7].metadata = [0, null, true, false];
    noteStuckAngry(bot, 7, { x: 12, y: 64, z: 0 });
    const t0 = Date.now();
    const out = await fight(ctx(bot) as any, { target: 'enderman', seconds: 60 } as any);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(out.text).not.toContain('秒見張');
  });
});

// 11/26 (5th run): fight target=enderman stood 181 s over an angry #41 five below in a pit (box 3.7-4.5 m, inside STUCK_FAR_M): 0 blows, no mark, no early stop.
describe('an angry enderman STUCK_BELOW or more below the feet, inside the box distance of a far one', () => {
  afterEach(() => { vi.useRealTimers(); });
  // The body on a floor at y=68 (feet 69); the enderman at its pit's bottom 5 below, 2 m off the floor's edge (a clear line down the side).
  function pit(feetY = 69) {
    const bot = body(false);
    const base = bot.blockAt;
    bot.blockAt = (p: Vec3) => {
      const at = p.floored();
      if ((at.y === feetY - 1 || at.y === feetY + 2) && Math.abs(at.x) <= 1 && Math.abs(at.z) <= 1) return { name: at.y === feetY + 2 ? 'cobblestone' : 'netherrack', boundingBox: 'block', position: at };
      if (at.x === 6) return { name: 'air', boundingBox: 'empty', position: at };
      return base(p);
    };
    const sword = { name: 'iron_sword', type: 1, count: 1, slot: 36 };
    bot.heldItem = sword;
    Object.assign(bot, { lookAt: async () => {}, look: async () => {}, setControlState: () => {}, clearControlStates: () => {}, swingArm: () => {}, attack: () => {}, setQuickBarSlot: () => {}, equip: async () => {}, getControlState: () => false, pathfinder: { stop: () => {}, setGoal: () => {}, isMoving: () => false } });
    bot.inventory = { items: () => [sword, { name: 'netherrack', type: 2, count: 64, slot: 37 }], slots: new Array(46).fill(null) };
    bot.entity.position = new Vec3(0.5, feetY, 0.5);
    bot.entities[7].position = new Vec3(0.5, feetY - 5, 2.5);
    bot.entities[7].metadata = [0, null, true, false];
    return bot;
  }
  const run = async (bot: any, args: any, ms: number) => {
    const t0 = Date.now();
    const running = fight(ctx(bot) as any, args).then(out => Object.assign(out, { tookMs: Date.now() - t0 }));
    await vi.advanceTimersByTimeAsync(ms);
    await vi.advanceTimersByTimeAsync(130_000);
    return running;
  };

  // 11/29: an angry one in a hole below that the roof cannot strike is given up after BLIND_MS (5 s), not 15 s, and marked (the watch takes another).
  it('(a) 0 blows, angry, 5 below and not struck for 5 s: enderman_did_not_arrive, and it is marked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = pit();
    const out: any = await run(bot, { target: 'enderman', seconds: 120 }, 24_000);
    expect(out.reason).toBe('enderman_did_not_arrive');
    expect(out.tookMs).toBeGreaterThanOrEqual(5_000);
    expect(out.tookMs).toBeLessThan(8_000);
    expect(out.text).toContain('足元より 5 下');
    expect(out.text).toContain('は穴の下で上がってこない。この屋根からは打てない');
  });

  it('(b) after the mark, target=enderman does not pick the same one (nothing else in sight: not visible at once)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = pit();
    const first: any = await run(bot, { target: 'enderman', seconds: 120 }, 24_000);
    expect(first.reason).toBe('enderman_did_not_arrive');
    const second: any = await run(bot, { target: 'enderman', seconds: 60 }, 3_000);
    expect(second.tookMs).toBeLessThan(3_000);
    expect(second.reason).not.toBe('limit_time');
    expect(second.text).not.toContain('は選ばない（そこに居る間');
  });

  it('(c) at the same height and inside 4.5 m, an angry one is not cut short', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = pit(64);
    bot.entities[7].position = new Vec3(0.5, 64, 3.9);
    const out: any = await run(bot, { target: 'enderman', seconds: 30 }, 40_000);
    expect(out.reason).toBe('limit_time');
  });

  // 11/30, run 8a, third try: angry ones 37-52 m off were given up 5.3 s after the stare (the step down alone gives one up after 5 s).
  it('(e) 5 below but 40 m off and not coming: given up by the distance (8 s without a metre), not by the step down (5 s)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = pit();
    bot.entities[7].position = new Vec3(0.5, 64, 40.5);
    const out: any = await run(bot, { target: 'enderman', seconds: 120 }, 24_000);
    expect(out.reason).toBe('enderman_did_not_arrive');
    expect(out.tookMs).toBeGreaterThanOrEqual(8_000);
    expect(out.text).not.toContain('穴の下で上がってこない');
  });
  it('(f) 5 below and coming nearer from 40 m: not given up on the way', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = pit();
    bot.entities[7].position = new Vec3(0.5, 64, 40.5);
    const t0 = Date.now();
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 120 } as any).then(out => Object.assign(out, { tookMs: Date.now() - t0 }));
    for (let i = 1; i <= 12; i++) { await vi.advanceTimersByTimeAsync(1_000); bot.entities[7].position = new Vec3(0.5, 64, 40.5 - 2 * i); }
    await vi.advanceTimersByTimeAsync(130_000);
    const out: any = await running;
    expect(out.reason).toBe('enderman_did_not_arrive');
    expect(out.tookMs).toBeGreaterThan(12_000);
  });

  it('(d) its box distance swinging 3.7-9.4 m does not reset the clock', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bot = pit();
    const t0 = Date.now();
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 120 } as any).then(out => Object.assign(out, { tookMs: Date.now() - t0 }));
    const zs = [2.5, 9.5, 5.5, 8.5, 2.5, 7.5];
    for (let i = 0; i < 30; i++) { bot.entities[7].position = new Vec3(0.5, 64, zs[i % zs.length]); await vi.advanceTimersByTimeAsync(1_000); }
    await vi.advanceTimersByTimeAsync(130_000);
    const out: any = await running;
    expect(out.tookMs).toBeLessThan(18_000);
    expect(out.reason).toBe('enderman_did_not_arrive');
  });
});
