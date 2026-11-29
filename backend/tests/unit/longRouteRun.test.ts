import { describe, expect, it } from 'vitest';
import { LEG_TRIES, RouteRun, routeLogLine, routeWords, TRIP_FAILS } from '../../src/services/minebot/utils/longRouteRun.js';
import { at, LAND, paint, SEA } from './coarseTerrain.helper.js';

const clock = () => { let t = 1_000_000; return { now: () => t, advance: (sec: number) => { t += sec * 1000; } }; };

/** Walks every leg the run gives, the body arriving exactly at each waypoint. */
async function walkAll(run: RouteRun, onLeg?: () => void) {
  let guard = 0, here = { x: 0, z: 0 };
  for (let leg = run.currentLeg(); leg && guard++ < 100; leg = run.currentLeg()) { here = { x: leg.to.x, z: leg.to.z }; onLeg?.(); await run.legDone(here); }
  return here;
}

describe('a trip along a route', () => {
  it('walks the legs to the goal, draws the way again as it goes, and ends arrived with the numbers of the trip', async () => {
    const c = clock();
    const run = new RouteRun({ map: paint(0, 80, -5, 5, () => LAND), now: c.now });
    await run.begin(at(0, 0), at(70, 0));
    expect(run.state).toBe('going');
    const here = await walkAll(run, () => c.advance(15));
    const summary = run.summary(here);
    expect(summary.end).toBe('arrived');
    expect(summary.progressM).toBeGreaterThan(540);
    expect(summary.progressM).toBeLessThan(590);
    expect(summary.predictedSec).toBeGreaterThan(130);
    expect(summary.predictedSec).toBeLessThan(155);
    expect(summary.actualSec).toBeGreaterThan(100);
    expect(summary.replans).toBeGreaterThanOrEqual(5); // a redraw after each leg of 64 m or more
    expect(summary.fails).toBe(0);
    expect(summary.remainingM).toBe(0);
  });

  it('a trip over the sea goes in a boat leg and counts the boarding and the water rowed', async () => {
    const map = paint(0, 90, -50, 50, cx => (cx >= 30 && cx < 50 ? SEA : LAND));
    const run = new RouteRun({ map, now: clock().now, params: { makeSec: 0 } });
    await run.begin(at(5, 0), at(80, 0));
    const here = await walkAll(run);
    const summary = run.summary(here);
    expect(summary.boardings).toBe(1);
    expect(summary.kinds.boat).toBeGreaterThan(130);
  });
});

describe('a leg that fails', () => {
  // Unseen ground: the way does not change with the cost of a cell, so the same leg comes back.
  const bare = () => paint(0, 0, 0, 0, () => LAND);

  it('is drawn again from where the body is, and a leg that fails three times ends the trip with where it got to', async () => {
    const run = new RouteRun({ map: bare(), now: clock().now });
    await run.begin(at(0, 0), at(30, 0));
    const here = at(0, 0);
    for (let n = 1; n < LEG_TRIES; n++) { await run.legFailed(here); expect(run.state).toBe('going'); }
    await run.legFailed(here);
    expect(run.state).toBe('gave_up');
    const summary = run.summary(here);
    expect(summary.reason).toBe('leg_failed');
    expect(summary.fails).toBe(LEG_TRIES);
    expect(summary.remainingM).toBeGreaterThan(0);
    expect(routeWords(summary)).toMatch(/止めた.*残り \d+m.*同じ区間が 3 回進めなかった/u);
  });

  it('twelve failures of boats and legs in one trip end it', async () => {
    const run = new RouteRun({ map: bare(), now: clock().now });
    await run.begin(at(0, 0), at(30, 0));
    for (let n = 0; n < TRIP_FAILS; n++) await run.boatFailed({ x: 4, z: 4 });
    expect(run.state).toBe('gave_up');
    expect(run.summary({ x: 4, z: 4 }).reason).toBe('too_many');
  });

  it('a boat that could not be had plans the rest of the trip without one', async () => {
    const map = paint(0, 90, -50, 50, cx => (cx >= 30 && cx < 50 ? SEA : LAND));
    const run = new RouteRun({ map, now: clock().now, params: { makeSec: 0 } });
    await run.begin(at(5, 0), at(80, 0));
    expect(run.currentPlan!.boardings).toBe(1);
    await run.boatFailed(at(5, 0));
    expect(run.currentPlan!.boardings).toBe(0);
    expect(run.state).toBe('going');
  });
});

describe('the clock', () => {
  it('ends the trip when it takes more than 1.5 times the predicted seconds and 60 more, and says so', async () => {
    const c = clock();
    const run = new RouteRun({ map: paint(0, 80, -5, 5, () => LAND), now: c.now });
    await run.begin(at(0, 0), at(70, 0));
    const budget = run.summary(at(0, 0)).budgetSec;
    expect(budget).toBeGreaterThan(run.summary(at(0, 0)).predictedSec * 1.5);
    c.advance(budget + 5);
    const leg = run.currentLeg()!;
    await run.legDone({ x: leg.to.x, z: leg.to.z });
    expect(run.state).toBe('gave_up');
    expect(run.summary(leg.to).reason).toBe('time');
  });

  it('can be stopped for the time the act was given', async () => {
    const run = new RouteRun({ map: paint(0, 80, -5, 5, () => LAND), now: clock().now });
    await run.begin(at(0, 0), at(70, 0));
    run.stop('act_time');
    expect(run.currentLeg()).toBeNull();
    expect(routeWords(run.summary(at(0, 0)))).toMatch(/この指示に許された時間が尽きた/u);
  });
});

describe('a reflex that cut the go', () => {
  it('is gone on from where the body stands, with the clock, the failures and the penalties of the trip', async () => {
    const c = clock();
    const map = paint(0, 80, -5, 5, () => LAND);
    const first = new RouteRun({ map, now: c.now });
    await first.begin(at(0, 0), at(70, 0));
    const leg = first.currentLeg()!;
    await first.legFailed({ x: 4, z: 4 }); // one failure on the way
    c.advance(40);
    const carry = first.carry();
    expect(carry.usedSec).toBe(40);
    c.advance(30); // the reflex's wait: not counted
    const second = new RouteRun({ map, now: c.now });
    await second.begin({ x: leg.to.x, z: leg.to.z }, at(70, 0), carry);
    const summary = second.summary({ x: leg.to.x, z: leg.to.z });
    expect(summary.resumed).toBe(true);
    expect(summary.actualSec).toBe(40);
    expect(summary.fails).toBe(1);
    expect(summary.budgetSec).toBe(first.summary(at(0, 0)).budgetSec);
  });

  it('is not gone on for another place, or after ten minutes', async () => {
    const c = clock();
    const map = paint(0, 80, -5, 5, () => LAND);
    const first = new RouteRun({ map, now: c.now });
    await first.begin(at(0, 0), at(70, 0));
    const carry = first.carry();
    const other = new RouteRun({ map, now: c.now });
    await other.begin(at(0, 0), at(20, 0), carry);
    expect(other.summary(at(0, 0)).resumed).toBe(false);
    c.advance(11 * 60);
    const late = new RouteRun({ map, now: c.now });
    await late.begin(at(0, 0), at(70, 0), carry);
    expect(late.summary(at(0, 0)).resumed).toBe(false);
  });

  it('resume draws the way again from where it is and counts nothing against the trip', async () => {
    const run = new RouteRun({ map: paint(0, 80, -5, 5, () => LAND), now: clock().now });
    await run.begin(at(0, 0), at(70, 0));
    await run.resume(at(20, 2));
    expect(run.summary(at(20, 2)).fails).toBe(0);
    expect(run.currentLeg()!.to.x).toBeGreaterThan(at(20, 2).x);
  });
});

describe('what the trip says', () => {
  it('a trip done says predicted and real seconds, and the log line has them with no place in it', async () => {
    const c = clock();
    const run = new RouteRun({ map: paint(0, 80, -5, 5, () => LAND), now: c.now });
    await run.begin(at(0, 0), at(70, 0));
    const here = await walkAll(run, () => c.advance(14));
    const summary = run.summary(here);
    expect(routeWords(summary)).toMatch(/遠くへの道を地図で決め、\d+m を \d+ 秒で進んだ（予想 \d+ 秒/u);
    const line = routeLogLine(summary);
    expect(line).toMatch(/^longroute end=arrived predicted=\d+s actual=\d+s ratio=\d\.\d\d land=\d+m swim=\d+m boat=\d+m legs=\d+ replans=\d+ fails=0 boardings=0 remaining=0m$/u);
  });
});
