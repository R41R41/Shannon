import { afterEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// The walk is replaced by a step that puts the feet on the goal's cell and takes up the item entities within a block of it (the pickup).
vi.mock('../../src/services/minebot/utils/primitives/walk.js', async importOriginal => ({
  ...await importOriginal<object>(),
  goWith: vi.fn(async (ctx: StepContext, goal: any) => {
    const bot: any = ctx.bot;
    if (bot.walkBlocked) return { reached: false, timedOut: true };
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    bot.takeItemsNear?.();
    return { reached: true };
  }),
}));
// The dig opens the cell (the server's answer is not what is tested here).
vi.mock('../../src/services/minebot/utils/primitives/dig.js', () => ({ dig: vi.fn(async (ctx: StepContext, args: { at: Array<{ x: number; y: number; z: number }> }) => {
  const c = args.at[0];
  (ctx.bot as any).fixtureBlocks[`${c.x},${c.y},${c.z}`] = 'air';
  return { ok: true, text: 'fixture dig' };
}) }));
// The body's log lines of the hunt's stages are kept here (huntStageLog): the other loggers say nothing.
const stageLines: string[] = [];
vi.mock('../../src/utils/logger.js', async importOriginal => ({
  ...await importOriginal<object>(),
  createLogger: (name: string) => ({ info: (line: string) => { if (name === 'Minebot:Hunt') stageLines.push(line); }, warn: () => undefined, error: () => undefined, debug: () => undefined, success: () => undefined }),
}));
import { EndermanCamp, endermanCampObservation, resetSightTrips, sightStand, SIGHT_STAND_STEPS } from '../../src/services/minebot/utils/huntEndermanCamp.js';
import { atRoofCentre, endermanLine, ENDERMAN_EYE } from '../../src/services/minebot/utils/huntEnderman.js';
import { bodyReader } from '../../src/services/minebot/utils/localMap.js';
import { chainedKills } from '../../src/services/minebot/utils/primitives/fight.js';

/**
 * A roof over (0,0,0) (caps at y=2), a stone floor under y=0, a wall of stems at x=6 (z -3..3, y 0..4) that hides the target's eyes from the roof
 * and from its two-cell exits. The pathfinder's goal puts the feet on the goal cell at once (the walk is not what is tested here).
 */
function field(extra: Record<string, string> = {}, wall = 3) {
  const blocks: Record<string, string> = { ...extra };
  for (let y = 0; y <= 4; y++) for (let z = -wall; z <= wall; z++) blocks[`6,${y},${z}`] ??= 'warped_stem';
  const items: Array<{ name: string; count: number }> = [{ name: 'cobblestone', count: 64 }];
  const bot: any = {
    entity: { id: 1, position: new Vec3(0.5, 0, 0.5), onGround: true, yaw: 0 }, entities: {}, registry: {},
    gazeGuard: { enabled: true }, inventory: { slots: [], items: () => items }, fixtureBlocks: blocks, items,
    blockAt: (p: Vec3) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      const name = blocks[`${x},${y},${z}`] ?? (y < 0 ? 'stone' : y === 2 && Math.abs(x) <= 1 && Math.abs(z) <= 1 ? 'cobblestone' : 'air');
      return { name, position: new Vec3(x, y, z), boundingBox: name === 'air' || name === 'lava' || name === 'water' ? 'empty' : 'block' };
    },
    lookAt: vi.fn(async (p: Vec3) => {
      // The body turns to the point (the look the stare is counted from: its yaw and pitch).
      const d = p.minus(bot.entity.position.offset(0, 1.62, 0));
      bot.entity.yaw = Math.atan2(-d.x, -d.z); bot.entity.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z));
    }),
    setControlState: vi.fn(),
    pathfinder: {
      movements: null, goals: [] as any[],
      setMovements(m: any) { this.movements = m; },
      setGoal(g: any) { this.goals.push(g); if (g && !bot.walkBlocked) bot.entity.position = new Vec3(g.x + 0.5, g.y, g.z + 0.5); },
    },
    takeItemsNear() {
      for (const e of Object.values(bot.entities) as any[]) {
        if (e.name !== 'item' || e.position.distanceTo(bot.entity.position) > 1.5) continue;
        const stack = e.getDroppedItem();
        const have = items.find(i => i.name === stack.name);
        if (have) have.count += stack.count; else items.push({ ...stack });
        delete bot.entities[e.id];
      }
    },
  };
  const live: any = { id: 200, name: 'enderman', position: new Vec3(14.5, 0, 0.5), isValid: true };
  bot.entities[live.id] = live;
  const ctx: StepContext = { bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, base: { x: 0, y: 0, z: 0 }, facing: 'north' };
  resetSightTrips(bot);
  return { bot, ctx, live, blocks };
}
afterEach(() => { vi.clearAllMocks(); });

describe('the camp tells each stage of the hunt once, in the body log', () => {
  it('walk out, stare, run back and hold each come as one line, without coordinates, and the stop comes with its reason', async () => {
    stageLines.length = 0;
    const f = field(), camp = new EndermanCamp(f.ctx, f.live), t0 = Date.now();
    try {
      await camp.advance(f.live, t0, 14, false);
      await camp.advance(f.live, t0 + 100, 14, false);
      await camp.advance(f.live, t0 + 800, 14, false);
      let held = await camp.advance(f.live, t0 + 900, 9, true);
      for (let i = 1; held.kind !== 'fight' && i < 4; i++) held = await camp.advance(f.live, t0 + 900 + i * 100, 9, true);
      expect(stageLines.some(l => l.includes('歩いて出た先で睨む'))).toBe(true);
      expect(stageLines.some(l => l.includes('屋根の中央へ走って戻る'))).toBe(true);
      expect(stageLines.some(l => l.includes('屋根の下で怒った相手を待つ'))).toBe(true);
      // One line per change: the same stage over many ticks is not told again.
      for (const l of stageLines) expect(stageLines.filter(m => m.split('（')[0] === l.split('（')[0]).length).toBeLessThanOrEqual(2);
      expect(stageLines.join(' | ')).not.toMatch(/-?\d+, ?-?\d+, ?-?\d+/u);
    } finally { camp.release(); }
  });
});

describe('sightStand: the nearest stand a short walk off the roof that sees the eyes', () => {
  it('finds one round the wall within the walk limit, outside the roof, with a clear line to the eyes', () => {
    const f = field(), read = bodyReader(f.bot);
    const stand = sightStand(read, { x: 0, y: 0, z: 0 }, f.live.position)!;
    expect(stand).not.toBeNull();
    expect(stand.steps).toBeLessThanOrEqual(SIGHT_STAND_STEPS);
    expect(Math.max(Math.abs(stand.cell.x), Math.abs(stand.cell.z))).toBeGreaterThan(1);
    expect(endermanLine(read, { x: stand.cell.x + 0.5, y: stand.cell.y, z: stand.cell.z + 0.5 }, f.live.position, ENDERMAN_EYE).clear).toBe(true);
    // From the roof centre itself the eyes stay hidden.
    expect(endermanLine(read, { x: 0.5, y: 0, z: 0.5 }, f.live.position, ENDERMAN_EYE).clear).toBe(false);
  });

  it('none when the wall is too wide to see round within the walk limit', () => {
    const f = field({}, 14);
    expect(sightStand(bodyReader(f.bot), { x: 0, y: 0, z: 0 }, f.live.position)).toBeNull();
  });

  it('never a cell beside lava, nor one over a drop', () => {
    const f = field(), read = bodyReader(f.bot);
    const first = sightStand(read, { x: 0, y: 0, z: 0 }, f.live.position)!;
    const lava = field({ [`${first.cell.x + 1},0,${first.cell.z}`]: 'lava' });
    const again = sightStand(bodyReader(lava.bot), { x: 0, y: 0, z: 0 }, lava.live.position);
    expect(again?.cell).not.toEqual(first.cell);
    const hole = field({ [`${first.cell.x},-1,${first.cell.z}`]: 'air' });
    const third = sightStand(bodyReader(hole.bot), { x: 0, y: 0, z: 0 }, hole.live.position);
    expect(third?.cell).not.toEqual(first.cell);
  });
});

describe('EndermanCamp: out to a stand that sees the eyes, a stare, back to the roof centre, then the hold', () => {
  it('walks out when neither the step under the roof nor the two-cell exit sees the eyes, stares, runs back and holds', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live), t0 = Date.now();
    try {
      expect((await camp.advance(f.live, t0, 14, false)).kind).toBe('wait');
      const record = endermanCampObservation(f.bot)!;
      expect(record.sights).toHaveLength(1);
      expect(record.sights[0].result).toBe('staring');
      expect(record.stareAt).not.toBeNull();
      // The roof centre is kept: the stand is outside it.
      expect(atRoofCentre(f.bot.entity.position, { x: 0, y: 0, z: 0 })).toBe(false);
      // After STARE_CONE_MS (700 ms in the cone) it runs back to the centre (the goal is the roof's cell).
      await camp.advance(f.live, t0 + 800, 14, false);
      expect(record.sights[0]).toMatchObject({ result: 'returned', reason: 'stared' });
      // A stare that did not anger it is one try spent: the next walk out begins at once (SIGHT_TRIPS in all).
      expect(record.sights).toHaveLength(2);
      // Angry now: the second walk turns back at once and the hold begins from the centre.
      let held = await camp.advance(f.live, t0 + 900, 9, true);
      for (let i = 1; held.kind !== 'fight' && i < 4; i++) held = await camp.advance(f.live, t0 + 900 + i * 100, 9, true);
      expect(record.sights[1]).toMatchObject({ reason: 'angry' });
      expect(held.kind).toBe('fight');
      expect(camp.phase).toBe('hold');
      expect(camp.describe(true)).toContain('目の見える所へ歩いて睨む 2/2');
    } finally { camp.release(); }
  });

  it('back at once when the target comes within the abort distance while out, and at most two walks for one target', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live), t0 = Date.now();
    try {
      await camp.advance(f.live, t0, 14, false);
      const record = endermanCampObservation(f.bot)!;
      expect(record.sights).toHaveLength(1);
      // It teleports near the body: back to the centre.
      const p = f.bot.entity.position;
      f.live.position = new Vec3(p.x + 3, 0, p.z);
      await camp.advance(f.live, t0 + 100, 3, false);
      expect(record.sights[0]).toMatchObject({ result: 'returned', reason: 'near' });
      // Away again (still hidden from the roof): the second walk.
      f.live.position = new Vec3(14.5, 0, 0.5);
      await camp.advance(f.live, t0 + 9_000, 14, false);
      expect(record.sights).toHaveLength(2);
      f.live.position = new Vec3(f.bot.entity.position.x + 3, 0, f.bot.entity.position.z);
      await camp.advance(f.live, t0 + 9_100, 3, false);
      f.live.position = new Vec3(14.5, 0, 0.5);
      // No third: the stop says why.
      await camp.advance(f.live, t0 + 18_000, 14, false);
      const last = await camp.advance(f.live, t0 + 27_000, 14, false);
      expect(record.sights).toHaveLength(2);
      expect(last.kind).toBe('stop');
      if (last.kind === 'stop') expect(last.outcome.text + (last.outcome.cause ?? '')).toContain('2 回歩いて出た後');
    } finally { camp.release(); }
  });

  it('does not walk out when another hostile stands near the stand', async () => {
    const f = field(), stand = sightStand(bodyReader(f.bot), { x: 0, y: 0, z: 0 }, f.live.position)!;
    f.bot.entities[300] = { id: 300, name: 'enderman', position: new Vec3(stand.cell.x + 2.5, 0, stand.cell.z + 0.5), isValid: true };
    const camp = new EndermanCamp(f.ctx, f.live), t0 = Date.now();
    try {
      await camp.advance(f.live, t0, 14, false);
      const record = endermanCampObservation(f.bot)!;
      // The nearest stand is refused; a farther one with nobody near may be taken, never the refused one.
      for (const s of record.sights) expect(s.to).not.toEqual(stand.cell);
    } finally { camp.release(); }
  });
});

describe('EndermanCamp.collectDrops: the pearl picked up right after the kill', () => {
  const pearl = (id: number, at: Vec3) => ({ id, name: 'item', position: at, isValid: true, getDroppedItem: () => ({ name: 'ender_pearl', count: 1 }) });

  it('walks to the pearl, takes it and walks back under the roof', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live), before = new Set<number>();
    delete f.bot.entities[200];
    f.bot.entities[500] = pearl(500, new Vec3(2.5, 0, 3.5));
    const out = await camp.collectDrops(before);
    expect(out.pearls).toBe(1);
    expect(out.words).toBe('パールを 1 個拾って屋根の下へ戻った');
    expect(f.bot.entity.position.x).toBeCloseTo(0.5);
    expect(f.bot.entity.position.z).toBeCloseTo(0.5);
  });

  const angryNear = (f: ReturnType<typeof field>) => {
    f.bot.registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
    f.bot.entities[301] = { id: 301, name: 'enderman', position: new Vec3(4.5, 0, 0.5), isValid: true, metadata: [0, null, true, false] };
  };
  // 11/29 trial (86102855): three or four angry ones about the roof refused every pickup; the pearl waited for the head's own pickup.
  it('with an angry enderman within 6 m, still takes a pearl reachable from a cell of the roof (it cannot come under the cap)', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    delete f.bot.entities[200];
    f.bot.entities[500] = pearl(500, new Vec3(2.3, 0, 1.5));
    angryNear(f);
    const walk = (await import('../../src/services/minebot/utils/primitives/walk.js')).goWith as any;
    const out = await camp.collectDrops(new Set());
    expect(out.pearls).toBe(1);
    expect(out.words).toBe('パールを 1 個拾って屋根の下へ戻った');
    // Every cell walked to is under the cap (the roof's own 3x3).
    const goals = walk.mock.calls.map((call: any[]) => call[1]);
    expect(goals.length).toBeGreaterThan(0);
    for (const g of goals) expect(Math.max(Math.abs(g.x), Math.abs(g.z))).toBeLessThanOrEqual(1);
  });

  it('does not walk out from under the roof for a pearl past it while an angry enderman is within 6 m, and says why', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    delete f.bot.entities[200];
    f.bot.entities[500] = pearl(500, new Vec3(2.5, 0, 3.5));
    angryNear(f);
    const out = await camp.collectDrops(new Set());
    expect(out.pearls).toBe(0);
    // all2: the pickup rule of execution/dropDanger (an angry enderman near, a fight that cannot be won) now cuts the walk before the hunt's own "another foe within 6 m" skip;
    // the pearl stays either way, and the line names it with its place.
    expect(out.words).toMatch(/^パールは拾えなかった（落とし物へ歩く途中で止めた（.*）。拾わずに残した物と場所: ender_pearl \(2,0,3\)。覚えておいた）・屋根の下へ戻った$/u);
    expect(f.bot.entity.position.x).toBeCloseTo(0.5);
  });

  it('says where the pearl lay when the walk could not reach it, and that it could not come back', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    delete f.bot.entities[200];
    f.bot.entities[500] = pearl(500, new Vec3(2.5, 0, 3.5));
    f.bot.walkBlocked = true;
    f.bot.entity.position = new Vec3(1.5, 0, 1.5);
    const out = await camp.collectDrops(new Set());
    expect(out.pearls).toBe(0);
    expect(out.words).toMatch(/^パールは拾えなかった（パール #500・体から 2m の所 \(2,0,3\) へ歩いて着けなかった）・屋根 \(0,0,0\) の下へ戻れなかった$/u);
  });

  it('several kills in one fight: the pearls picked up are summed in the line', () => {
    const kill = (id: number) => ({ ok: true, code: 'target_killed', text: `fight 済 enderman #${id} 死んだ・落とし物 ender_pearl×1・パールを 1 個拾って屋根の下へ戻った・与えた打撃 5・受けた体力 0` } as any);
    expect(chainedKills([kill(1), kill(2)])).toContain('・落とし物 ender_pearl×2・その場で拾ったパール 計 2 個・受けた体力 0');
    const missed = { ok: true, code: 'target_killed', text: 'fight 済 enderman #3 死んだ・落とし物 ender_pearl×1・パールは拾えなかった（パールの所 (1,0,1) へ歩いて着けなかった）・屋根の下へ戻った・受けた体力 0' } as any;
    expect(chainedKills([missed, missed])).toContain('・その場で拾ったパール 計 0 個（拾えなかった訳: パールの所 (1,0,1) へ歩いて着けなかった）');
  });
});

describe('EndermanCamp.lineToOpen / openLine: the block between the body and an angry enderman is dug, never the roof or the floor', () => {
  // The target angry just past the roof's edge, a two-high wall at x=2 (feet and head height) shutting every line to its body within reach.
  function walled(extra: Record<string, string> = {}) {
    const f = field({ '2,0,0': 'netherrack', '2,1,0': 'netherrack', ...extra });
    f.live.position = new Vec3(3.2, 0, 0.5);
    return f;
  }
  const capsStand = (f: ReturnType<typeof field>) => {
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) expect(f.bot.blockAt(new Vec3(x, 2, z)).boundingBox).toBe('block');
  };

  it('names one wall block beside the feet (nearest first) and digs it; the caps all stand, so the 2-high room still keeps a 2.9-tall enderman out', async () => {
    const f = walled(), camp = new EndermanCamp(f.ctx, f.live);
    const open = camp.lineToOpen(f.live)!;
    expect(open).not.toBeNull();
    expect(open.cells.length).toBeGreaterThanOrEqual(1);
    expect(open.cells.length).toBeLessThanOrEqual(2);
    for (const c of open.cells) { expect(c.x).toBe(2); expect(c.y).toBeGreaterThanOrEqual(0); }
    expect(open.names.every(n => n === 'netherrack')).toBe(true);
    expect(camp.strikePoint(f.live)).toBeNull();
    expect(await camp.openLine(f.live)).toBe(true);
    camp.angeredAt = Date.now();
    expect(camp.strikePoint(f.live)).not.toBeNull();
    expect(camp.describe(true)).toMatch(/間の netherrack を [12] マス掘って打つ線を通した/u);
    capsStand(f);
    // The room under the cap: floor at y=0, cap at y=2: two high, less than an enderman's 2.9.
    expect(2 - 0).toBeLessThan(2.9);
  });

  it('never digs a block beside water or lava', () => {
    const f = walled({ '3,0,0': 'water', '3,1,0': 'lava', '2,0,1': 'water', '2,1,1': 'water', '2,0,-1': 'water', '2,1,-1': 'water' });
    expect(new EndermanCamp(f.ctx, f.live).lineToOpen(f.live)).toBeNull();
  });

  it('opens nothing for one in a hole below (the line runs through the floor): that is the give-up, not a dig', () => {
    const f = field({ '2,-1,0': 'air', '2,-2,0': 'air', '2,-3,0': 'air' });
    f.live.position = new Vec3(2.5, -3, 0.5);
    expect(new EndermanCamp(f.ctx, f.live).lineToOpen(f.live)).toBeNull();
  });
});
