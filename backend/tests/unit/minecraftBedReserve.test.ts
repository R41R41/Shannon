import { afterEach, describe, expect, it, vi } from 'vitest';

// The body's own parts (the way, the laying, the burst, the bedsite read) are the existing ones and have their own suites; here they are replaced to see the order and the choices of the booking.
const calls: string[] = [];
const mocks = vi.hoisted(() => ({
  probe: vi.fn(), plan: vi.fn(), go: vi.fn(), place: vi.fn(), burst: vi.fn(), receipt: { current: null as any },
}));
vi.mock('../../src/services/minebot/utils/probeBedsite.js', () => ({ probeBedsite: mocks.probe }));
vi.mock('../../src/services/minebot/utils/routeBudget.js', async original => ({ ...await original<any>(), planFromBody: mocks.plan }));
vi.mock('../../src/services/minebot/utils/primitives/go.js', async original => ({ ...await original<any>(), go: mocks.go }));
vi.mock('../../src/services/minebot/utils/primitives/place.js', async original => ({ ...await original<any>(), place: mocks.place }));
vi.mock('../../src/services/minebot/utils/primitives/bedBurst.js', async original => ({ ...await original<any>(), bedBurst: mocks.burst }));
vi.mock('../../src/services/minebot/utils/bedBurstRuntime.js', () => ({ bedBurstWorld: () => ({ dragon: () => mocks.receipt.current }) }));

import { bedReserve, cancelBedReserve } from '../../src/services/minebot/utils/primitives/bedReserve.js';
import { landingEtaSeconds, landingZone, landingZoneHit, routeThroughZone, windowVerdict } from '../../src/services/minebot/utils/dragonLandingZone.js';
import { bedBurstStopWords } from '../../src/services/minebot/utils/bedBurst.js';
import { handProblem } from '../../src/services/minebot/utils/actHandRules.js';
import { ACT_HANDS, HAND_KINDS } from '../../src/services/minebot/instantSkills/act.js';
import { stepLabel } from '../../src/services/minebot/utils/actLabel.js';

afterEach(() => { vi.clearAllMocks(); calls.length = 0; mocks.receipt.current = null; });

// The 21st run (11/28): landing target (0.5, 69, 0.5), the stand (-0.5, 65, 1.5), the rim of the perch at feet 66.
const target = { x: 0.5, y: 69, z: 0.5 };
const rimStep = (x: number, z: number, seconds = 0.25) => ({ to: { x, y: 66, z }, seconds });
const lowStep = (x: number, y: number, z: number, seconds = 0.25) => ({ to: { x, y, z }, seconds });

describe('where the landed dragon reaches (the 21st run)', () => {
  const zone = landingZone(target);
  it('a body on the rim at feet 66 (head 67.8) is in the wing, neck or head box; at feet 65 (head 66.8), where the stand is, it is clear', () => {
    expect(landingZoneHit(zone, { x: -2.5, y: 66, z: -0.5 })).not.toBeNull();
    expect(landingZoneHit(zone, { x: -0.5, y: 66, z: 1.5 })).not.toBeNull();
    expect(landingZoneHit(zone, { x: -0.5, y: 65, z: 1.5 })).toBeNull();
    expect(landingZoneHit(zone, { x: -2.5, y: 65, z: -0.5 })).toBeNull();
  });
  it('far from the perch (15 blocks) even feet 66 is clear', () => {
    expect(landingZoneHit(zone, { x: 15.5, y: 66, z: 0.5 })).toBeNull();
  });
  it('a walk that crosses the rim says which cells are in a box and when it is out of them', () => {
    const steps = [lowStep(3, 64, -3), lowStep(3, 64, -5), rimStep(0, -5), rimStep(-2, -5), rimStep(-3, -4), rimStep(-4, -3), lowStep(-3, 65, -1), lowStep(-2, 65, 0), lowStep(-1, 65, 1)];
    const through = routeThroughZone({ x: 4, y: 63, z: -2 }, steps, zone);
    expect(through.cells.length).toBeGreaterThan(0);
    expect(through.cells.every(cell => cell.y === 66)).toBe(true);
    // out of the last box one step after the last rim cell: 7 steps of 0.25 s (to the cell after (-4,66,-3))
    expect(through.clearAt).toBeCloseTo(1.8, 1);
  });
  it('a walk that stays at feet 65 or lower never goes into one', () => {
    const through = routeThroughZone({ x: 4, y: 63, z: -2 }, [lowStep(3, 64, -3), lowStep(1, 65, -1), lowStep(-1, 65, 1)], zone);
    expect(through).toEqual({ cells: [], clearAt: 0 });
  });
});

describe('the soonest the dragon is down, from its packets', () => {
  const at = (tick: number, x: number, y: number) => ({ tick, position: { x, y, z: 0.5 } });
  it('68 blocks out and 25 up (the 21st run at 18:08:28): a floor of about 6 seconds, where the dragon took 15', () => {
    const eta = landingEtaSeconds([at(0, 74, 94), at(10, 68.5, 93)], target)!;
    expect(eta.seconds).toBeGreaterThan(5);
    expect(eta.seconds).toBeLessThan(15);
  });
  it('9 blocks over the rest and 6 off (18:08:40.8): under 2 seconds, where the dragon took 3.5', () => {
    const eta = landingEtaSeconds([at(0, 6.7, 79.2), at(10, 5, 78)], target)!;
    expect(eta.seconds).toBeLessThan(3.5);
    expect(eta.seconds).toBeGreaterThan(1);
  });
  it('too few packets say nothing', () => {
    expect(landingEtaSeconds([at(0, 10, 80)], target)).toBeNull();
    expect(landingEtaSeconds([at(0, 10, 80), at(1, 10, 79.9)], target)).toBeNull();
  });
});

describe('whether the burst is begun for a descent', () => {
  const base = { eta: 15, walkSeconds: 4, workSeconds: 3, zoneClearAt: 0 };
  it('goes when the walk is short and never in a box', () => { expect(windowVerdict(base).go).toBe(true); });
  it('lets a walk out of the boxes late go no further than the dragon allows: out of them 1 second before it is down is the least', () => {
    expect(windowVerdict({ ...base, eta: 8, zoneClearAt: 6.5 }).go).toBe(true);
    expect(windowVerdict({ ...base, eta: 8, zoneClearAt: 7.5 }).go).toBe(false);
  });
  it('says in plain words, with the seconds, why it lets a descent go', () => {
    const verdict = windowVerdict({ ...base, eta: 3, zoneClearAt: 4, zoneWhere: '首' });
    expect(verdict.go).toBe(false);
    expect(verdict.why).toMatch(/着地した竜の首が届く所を通る道/u);
    expect(verdict.why).toMatch(/約4秒/u);
    expect(verdict.why).not.toMatch(/[→/]|phase|q\d|stand/u);
  });
  it('a place that is reached many seconds after the dragon is down is let go; a few seconds late is not', () => {
    expect(windowVerdict({ ...base, eta: 4, walkSeconds: 6, workSeconds: 2 }).go).toBe(true);
    expect(windowVerdict({ ...base, eta: 4, walkSeconds: 9, workSeconds: 2 }).go).toBe(false);
  });
  it('a route that digs or lays, an unreadable time, and a blocked place are let go with their reason', () => {
    expect(windowVerdict({ ...base, digs: 2 }).go).toBe(false);
    expect(windowVerdict({ ...base, eta: null }).why).toMatch(/降りるまでの時間/u);
    expect(windowVerdict({ ...base, blocked: '立ち位置が箱の中' })).toEqual({ go: false, why: '立ち位置が箱の中' });
  });
});

describe('the hand', () => {
  it('is one of the act\'s hands, takes count 1〜10 and seconds 10〜150, and on:false takes it back', () => {
    expect(HAND_KINDS).toContain('bed_reserve');
    expect(handProblem({ do: 'bed_reserve', count: 5, seconds: 120 })).toBeNull();
    expect(handProblem({ do: 'bed_reserve' })).toBeNull();
    expect(handProblem({ do: 'bed_reserve', on: false })).toBeNull();
    expect(handProblem({ do: 'bed_reserve', count: 11 })).toMatch(/count は 1〜10/u);
    expect(handProblem({ do: 'bed_reserve', seconds: 9 })).toMatch(/seconds は 10〜150/u);
    expect(handProblem({ do: 'bed_reserve', on: false, count: 2 })).toMatch(/取り消し/u);
    expect(handProblem({ do: 'bed_reserve', at: [{ x: 1, y: 2, z: 3 }] })).toMatch(/at は使えない/u);
    expect(ACT_HANDS.safeParse([{ do: 'bed_reserve', count: 5, seconds: 90 }]).success).toBe(true);
    expect(stepLabel({ do: 'bed_reserve', count: 5, seconds: 90 })).toMatch(/bed_reserve 爆発5回まで 90秒/u);
  });
  it('the older bed_burst hand is kept as it was (the head still gives the cells)', () => {
    expect(handProblem({ do: 'bed_burst', at: [{ x: 1, y: 68, z: 2 }, { x: 0, y: 68, z: 2 }], target: '#43', count: 5, seconds: 50 })).toBeNull();
    expect(handProblem({ do: 'bed_burst', count: 5, seconds: 50 })).toMatch(/at か target|が要る/u);
  });
});

/** A body on the End's floor and a dragon in `phase` that the test moves; the booking looks at both through the real dragonState. */
function fixture(phase: number, obsidian = 12) {
  const dragon: any = { id: 43, name: 'ender_dragon', position: { x: 60, y: 90, z: 0.5 }, yaw: 0, metadata: [] as unknown[] };
  dragon.metadata[16] = phase; dragon.metadata[9] = 200;
  const bot: any = {
    game: { dimension: 'the_end' }, entities: { 43: dragon }, health: 20,
    entity: { position: { x: 8.5, y: 63, z: -8.5, distanceTo: () => 10 }, onGround: true },
    inventory: { items: () => [{ name: 'red_bed', count: 9 }, ...(obsidian ? [{ name: 'obsidian', count: obsidian }] : [])] },
    blockAt: () => ({ name: 'air' }),
  };
  dragon.position.distanceTo = () => 60;
  const ctx = { bot, stop: new AbortController().signal, deadline: Date.now() + 20_000, facing: 'north' as const, base: { x: 8, y: 63, z: -9 }, progress: vi.fn() };
  return { bot, dragon, ctx };
}
const siteReady = () => ({ ready: true, code: undefined, landingTarget: { x: 0.5, y: 69, z: 0.5 }, stand: { x: -0.5, y: 65, z: 1.5 }, footing: [],
  screen: [{ x: 0, y: 65, z: 2 }, { x: 0, y: 66, z: 2 }], options: [{ foot: { x: 1, y: 68, z: 2 }, head: { x: 0, y: 68, z: 2 }, supports: [{ x: 1, y: 67, z: 2 }, { x: 0, y: 67, z: 2 }] }] });
const planOf = (steps: Array<{ to: { x: number; y: number; z: number }; seconds: number }>) => ({ status: 'success', steps,
  totals: { steps: steps.length, walk: steps.length, up: 0, down: 0, dig: 0, place: 0, seconds: Math.round(steps.reduce((sum, s) => sum + s.seconds, 0) * 10) / 10 } });
const farHistory = [{ tick: 0, position: { x: 100.5, y: 110, z: 0.5 } }, { tick: 10, position: { x: 95, y: 108, z: 0.5 } }];
const nearHistory = [{ tick: 0, position: { x: 6.7, y: 79.2, z: 0.5 } }, { tick: 10, position: { x: 5, y: 78, z: 0.5 } }];

function wire(steps = [lowStep(5, 64, -5, 0.5), lowStep(2, 65, -2, 0.5), lowStep(-1, 65, 1, 0.5)], fired = 3) {
  mocks.probe.mockImplementation(async () => siteReady());
  mocks.plan.mockImplementation(() => planOf(steps));
  mocks.go.mockImplementation(async () => { calls.push('go'); return { ok: true, text: '着いた' }; });
  mocks.place.mockImplementation(async (_ctx: any, args: any) => { calls.push(`place ${args.block}×${args.at.length}`); return { ok: true, text: '置いた' }; });
  mocks.burst.mockImplementation(async (_ctx: any, args: any) => { calls.push(`bed_burst ${args.target} ${args.count}`); return { ok: true, code: 'landing_train_finished', text: 'bed_burst', progress: { unit: 'item', done: Math.min(fired, args.count), left: null } }; });
}

describe('the booking: the dragon starts down, the body does the rest', () => {
  it('reads the bedsite, walks to the stand, lays the shield, fires, and says in plain words what it did', async () => {
    const f = fixture(2); wire(); mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    const out = await bedReserve(f.ctx as any, { count: 3, seconds: 10 });
    expect(out.ok).toBe(true);
    expect(out.code).toBe('reserve_done');
    expect(calls).toEqual(['go', 'place obsidian×4', 'bed_burst #43 3']);
    expect(mocks.place.mock.calls[0][1].at.map((p: any) => p.y)).toEqual([65, 66, 67, 67]);
    expect(out.progress).toEqual({ unit: 'item', done: 3, left: 0 });
    expect(out.text).toMatch(/撃った回数 3（予約は 3 回まで）/u);
    expect(out.text).toMatch(/ベッド 3 個が爆発/u);
    expect(out.text).not.toMatch(/→|\/12|phase|stand|q\d+/u);
  });

  it('asks for no more beds in one descent than the burst allows (5), and goes on to the next descent for the rest', async () => {
    const f = fixture(2); wire(undefined, 5); mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    const run = bedReserve(f.ctx as any, { count: 7, seconds: 10 });
    await new Promise(resolve => setTimeout(resolve, 300));
    mocks.receipt.current = { approach: 2, history: farHistory, uses: 0, lastUse: null };
    const out = await run;
    expect(out.ok).toBe(true);
    expect(calls.filter(call => call.startsWith('bed_burst'))).toEqual(['bed_burst #43 5', 'bed_burst #43 2']);
    expect(out.text).toMatch(/撃った回数 7/u);
  });

  it('lets a descent go when the dragon is nearly down and the way is long: it does not move, and says why', async () => {
    const f = fixture(2); wire([lowStep(5, 64, -5, 2), lowStep(2, 65, -2, 2), lowStep(-1, 65, 1, 2)]);
    mocks.receipt.current = { approach: 1, history: nearHistory, uses: 0, lastUse: null };
    const out = await bedReserve(f.ctx as any, { count: 3, seconds: 1 });
    expect(calls).toEqual([]);
    expect(out.ok).toBe(false);
    expect(out.code).toBe('reserve_time_limit');
    expect(out.text).toMatch(/見送った.*立ち位置へ着いて遮蔽を置くのに約/u);
    expect(out.text).toMatch(/撃った回数 0/u);
  });

  it('lets a descent go when the way crosses the rim of the perch (feet 66) and cannot be out of it before the dragon is down (the 21st run)', async () => {
    const f = fixture(2);
    wire([lowStep(3, 64, -3), lowStep(3, 64, -5), rimStep(0, -5), rimStep(-2, -5), rimStep(-3, -4), rimStep(-4, -3), lowStep(-3, 65, -1), lowStep(-2, 65, 0), lowStep(-1, 65, 1)]);
    mocks.receipt.current = { approach: 1, history: nearHistory, uses: 0, lastUse: null };
    const out = await bedReserve(f.ctx as any, { count: 3, seconds: 1 });
    expect(calls).toEqual([]);
    expect(out.text).toMatch(/着地した竜の(翼|首|頭)が届く所を通る道/u);
  });

  it('the same rim walk is taken when the dragon is far enough (it is out of the boxes with time to spare)', async () => {
    const f = fixture(2);
    wire([lowStep(3, 64, -3), lowStep(3, 64, -5), rimStep(0, -5), rimStep(-2, -5), rimStep(-3, -4), rimStep(-4, -3), lowStep(-3, 65, -1), lowStep(-2, 65, 0), lowStep(-1, 65, 1)]);
    mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    const out = await bedReserve(f.ctx as any, { count: 3, seconds: 10 });
    expect(calls[0]).toBe('go');
    expect(out.ok).toBe(true);
  });

  it('does not begin without beds, and not outside the End', async () => {
    const f = fixture(2); f.bot.inventory.items = () => [{ name: 'obsidian', count: 12 }];
    expect(await bedReserve(f.ctx as any, { count: 3, seconds: 10 })).toMatchObject({ ok: false, reason: 'missing_item' });
    const g = fixture(2); g.bot.game.dimension = 'overworld';
    expect(await bedReserve(g.ctx as any, { count: 3, seconds: 10 })).toMatchObject({ ok: false, reason: 'not_in_end' });
  });

  it('a place that needs more obsidian than the pack holds is let go', async () => {
    const f = fixture(2, 2); wire(); mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    const out = await bedReserve(f.ctx as any, { count: 3, seconds: 1 });
    expect(calls).toEqual([]);
    expect(out.text).toMatch(/黒曜石が 4 個要るが、2 個しか持っていない/u);
  });

  it('waits through a dragon that is not coming down, and the booking can be taken back while it waits', async () => {
    const f = fixture(0); wire(); mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    const run = bedReserve(f.ctx as any, { count: 3, seconds: 10 });
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(cancelBedReserve(f.bot)).toMatchObject({ ok: true, text: expect.stringMatching(/取り消した/u) });
    const out = await run;
    expect(out.code).toBe('reserve_cancelled');
    expect(calls).toEqual([]);
    expect(cancelBedReserve(f.bot)).toMatchObject({ ok: true, goal: 'already' });
  });

  it('stops when the act stops it (stopIf, a reflex, the head\'s cancel), saying how many were fired so far', async () => {
    const f = fixture(0); const control = new AbortController();
    const run = bedReserve({ ...f.ctx, stop: control.signal } as any, { count: 3, seconds: 10 });
    await new Promise(resolve => setTimeout(resolve, 200));
    control.abort('stop_if hpBelow');
    await expect(run).rejects.toMatchObject({ name: 'StepStopped', progress: { unit: 'item', done: 0, left: 3 } });
  });

  it('says it when the dragon goes down in the middle', async () => {
    const f = fixture(0);
    const run = bedReserve(f.ctx as any, { count: 3, seconds: 10 });
    await new Promise(resolve => setTimeout(resolve, 200));
    f.dragon.metadata[16] = 9;
    expect((await run).code).toBe('reserve_dragon_down');
  });
});

describe('what the head is told is plain (11/28: "新設黒曜石6/12" was read as "no obsidian")', () => {
  it('a stop of the burst is told in words, with no internal name where it can be said, and the unknown ones keep their word', () => {
    for (const code of ['landing_train_finished', 'landing_window_ended', 'landing_stand_under_wings', 'beds_exhausted', 'landing_hazard']) {
      expect(bedBurstStopWords(code)).not.toMatch(/landing_|[_/→]/u);
    }
    expect(bedBurstStopWords('something_new')).toBe('理由の語 something_new');
    expect(bedBurstStopWords('packet_write_failed:Error')).toMatch(/通信/u);
  });
});
