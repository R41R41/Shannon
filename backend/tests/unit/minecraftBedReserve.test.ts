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

import { bedReserve, cancelBedReserve, dropBedReserve, resumeBedReserve, suspendedBedReserve } from '../../src/services/minebot/utils/primitives/bedReserve.js';
import { isBedReserveOnly } from '../../src/services/minebot/integration/commonFca/nativeBody.js';
import { StepStopped } from '../../src/services/minebot/utils/primitives/common.js';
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

describe('a reflex that takes the body (11/28): the booking waits for it and goes on with what is left', () => {
  const settle = (ms = 250) => new Promise(resolve => setTimeout(resolve, ms));

  it('a reflex stop while the booking watches ends the act with a plain word of what is left, and keeps the booking for the body to start again', async () => {
    const f = fixture(0); wire(); const control = new AbortController();
    const run = bedReserve({ ...f.ctx, stop: control.signal } as any, { count: 4, seconds: 60 });
    await settle(200);
    control.abort('interrupted_by_reflex');
    const error: any = await run.catch(e => e);
    expect(error).toBeInstanceOf(StepStopped);
    expect(error.name).toBe('StepStopped');
    expect(error.summary).toMatch(/反射のため止まった。残りは 4 回・あと約 [0-9]+ 秒。この予約だけの命令なら、体は反射が終わった後にその場で見張りを再開する/u);
    expect(error.progress).toEqual({ unit: 'item', done: 0, left: 4 });
    expect(suspendedBedReserve(f.bot)).toMatchObject({ left: 4, fired: 0 });
    dropBedReserve(f.bot);
    expect(suspendedBedReserve(f.bot)).toBeNull();
  });

  it('the body starts it again after the reflex: the same booking goes on (the count, the time), fires at the next descent and tells that a reflex stopped it', async () => {
    const f = fixture(0); wire(undefined, 3); const control = new AbortController();
    const first = bedReserve({ ...f.ctx, stop: control.signal } as any, { count: 3, seconds: 60 });
    await settle(200);
    control.abort('interrupted_by_reflex');
    await first.catch(() => undefined);
    expect(resumeBedReserve(f.bot)).toBe(true);
    f.dragon.metadata[16] = 2; mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    const out = await bedReserve(f.ctx as any, { count: 5, seconds: 5 });
    expect(out.ok).toBe(true);
    expect(out.code).toBe('reserve_done');
    expect(out.text).toMatch(/予約は 3 回まで/u);
    expect(out.text).toMatch(/反射が体を動かしたのは 1 回/u);
    expect(calls).toEqual(['go', 'place obsidian×4', 'bed_burst #43 3']);
  });

  it('a reflex in the middle of a descent: what was done stays, the descent is tried again after the reflex while the dragon is still coming down', async () => {
    const f = fixture(2); wire(); mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    mocks.go.mockImplementationOnce(async () => { calls.push('go'); throw new StepStopped('interrupted_by_reflex'); });
    const first: any = await bedReserve(f.ctx as any, { count: 3, seconds: 60 }).catch(e => e);
    expect(first).toBeInstanceOf(StepStopped);
    expect(first.summary).toMatch(/残りは 3 回/u);
    expect(resumeBedReserve(f.bot)).toBe(true);
    const out = await bedReserve(f.ctx as any, { count: 3, seconds: 60 });
    expect(out.ok).toBe(true);
    expect(calls).toEqual(['go', 'go', 'place obsidian×4', 'bed_burst #43 3']);
    expect(out.text).toMatch(/反射が体を動かしたため、この降下は途中で止まった/u);
    expect(out.text).toMatch(/撃った回数 3/u);
  });

  it('a walk that returns "not ok" because the act was stopped from above is a stop, not a failed walk', async () => {
    const f = fixture(2); wire(); const control = new AbortController();
    mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    mocks.go.mockImplementationOnce(async () => { control.abort('interrupted_by_reflex'); return { ok: false, text: '止められた' }; });
    const error: any = await bedReserve({ ...f.ctx, stop: control.signal } as any, { count: 3, seconds: 60 }).catch(e => e);
    expect(error).toBeInstanceOf(StepStopped);
    expect(suspendedBedReserve(f.bot)).toMatchObject({ left: 3 });
    dropBedReserve(f.bot);
  });

  it('a burst that could not see its explosions (goal unknown) is told as "not confirmed, the beds may have been used", with the beds the pack lost; a burst that really fired none is told as none', async () => {
    const f = fixture(2); wire(); mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    let beds = 9; f.bot.inventory.items = () => [{ name: 'red_bed', count: beds }, { name: 'obsidian', count: 12 }];
    mocks.burst.mockImplementationOnce(async () => { calls.push('bed_burst'); beds = 7; return { ok: false, goal: 'unknown', code: 'unknown', reason: 'unknown', text: 'ベッド爆破: 爆発を確かめられたのは 0 回', progress: { unit: 'item', done: 0, left: null } }; });
    const out = await bedReserve(f.ctx as any, { count: 3, seconds: 2 });
    expect(out.text).toMatch(/爆発を確かめられなかった。ベッドは使われたかもしれない（持ち物のベッドは 2 個減った/u);
    expect(out.text).not.toMatch(/1 個も爆発しなかった/u);
    expect(out.text).toMatch(/撃った回数 0/u);
    const g = fixture(2); wire(); mocks.receipt.current = { approach: 1, history: farHistory, uses: 0, lastUse: null };
    mocks.burst.mockImplementationOnce(async () => ({ ok: false, code: 'landing_target_changed', reason: 'landing_target_changed', text: 'ベッド爆破: 爆発を確かめられたのは 0 回', progress: { unit: 'item', done: 0, left: null } }));
    const none = await bedReserve(g.ctx as any, { count: 3, seconds: 2 });
    expect(none.text).toMatch(/ベッドは 1 個も爆発しなかった（持ち物のベッドは減らなかった）/u);
  });

  it('the mark of a resume that nobody used runs out: a later, new booking is then a new one, and a mark used at once still resumes', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(0); wire(); const control = new AbortController();
      const first = bedReserve({ ...f.ctx, stop: control.signal } as any, { count: 4, seconds: 60 });
      await vi.advanceTimersByTimeAsync(200);
      control.abort('interrupted_by_reflex');
      await first.catch(() => undefined);
      expect(resumeBedReserve(f.bot)).toBe(true);
      await vi.advanceTimersByTimeAsync(11_000); // the act never began
      f.ctx.deadline = Date.now() + 20_000;
      const second = bedReserve(f.ctx as any, { count: 2, seconds: 5 });
      await vi.advanceTimersByTimeAsync(6_000);
      const out = await second;
      expect(out.text).toMatch(/予約は 2 回まで/u); // its own count, not the cut booking's 4
      expect(out.text).not.toMatch(/反射が体を動かしたのは/u);
    } finally { vi.useRealTimers(); }
  });

  it('a stop that is not a reflex (a cancel by the head, stopIf, a hit) ends the booking: nothing is kept', async () => {
    for (const reason of ['cancelled', 'stop_if_hp', 'damage_taken']) {
      const f = fixture(0); const control = new AbortController();
      const run = bedReserve({ ...f.ctx, stop: control.signal } as any, { count: 3, seconds: 60 });
      await settle(150);
      control.abort(reason);
      const error: any = await run.catch(e => e);
      // the booking ends, and the head is told why in plain words (not the act's code)
      expect(error.summary).toMatch(/予約は.*ので終わった。撃った回数 0/u);
      expect(error.summary).toMatch(reason === 'damage_taken' ? /被弾で体力が 4 以上減った/u : reason === 'stop_if_hp' ? /体力が、頭の決めた止める線を下回った/u : /命令が取り消された/u);
      expect(error.summary).not.toMatch(/damage_taken|stop_if_hp|cancelled/u);
      expect(suspendedBedReserve(f.bot)).toBeNull();
      expect(resumeBedReserve(f.bot)).toBe(false);
    }
  });

  it('a booking that is cut with too little time left is not kept (a descent cannot be made in it); one that was cancelled is let go at once', async () => {
    const f = fixture(0); const control = new AbortController();
    const run = bedReserve({ ...f.ctx, stop: control.signal } as any, { count: 3, seconds: 10 });
    await settle(2300);
    control.abort('interrupted_by_reflex');
    await run.catch(() => undefined);
    expect(suspendedBedReserve(f.bot)).toBeNull();
    const g = fixture(0); const second = new AbortController();
    const again = bedReserve({ ...g.ctx, stop: second.signal } as any, { count: 3, seconds: 60 });
    await settle(150);
    second.abort('interrupted_by_reflex');
    await again.catch(() => undefined);
    expect(cancelBedReserve(g.bot)).toMatchObject({ ok: true, text: expect.stringMatching(/取り消した/u) });
    expect(suspendedBedReserve(g.bot)).toBeNull();
  });

  it('a new booking by the head is a new one (a cut one is not carried over without the body), and a live one still refuses a second', async () => {
    const f = fixture(0); const control = new AbortController();
    const run = bedReserve({ ...f.ctx, stop: control.signal } as any, { count: 4, seconds: 60 });
    await settle(150);
    control.abort('interrupted_by_reflex');
    await run.catch(() => undefined);
    const fresh = bedReserve({ ...f.ctx } as any, { count: 2, seconds: 1 });
    const twice = await bedReserve({ ...f.ctx } as any, { count: 2, seconds: 1 });
    expect(twice).toMatchObject({ ok: false, reason: 'already_reserved' });
    const out = await fresh;
    expect(out.text).toMatch(/予約は 2 回まで/u);
  });

  it('only an act that is the booking alone is started again by the body', () => {
    expect(isBedReserveOnly([[{ do: 'bed_reserve', count: 5, seconds: 120 }]])).toBe(true);
    expect(isBedReserveOnly({ hands: [{ do: 'bed_reserve' }] })).toBe(true);
    expect(isBedReserveOnly([[{ do: 'bed_reserve', on: false }]])).toBe(false);
    expect(isBedReserveOnly([[{ do: 'go', goals: [] }, { do: 'bed_reserve' }]])).toBe(false);
    expect(isBedReserveOnly([[{ do: 'bed_burst' }]])).toBe(false);
  });
});
