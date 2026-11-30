import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMotorPort, executeAction } from '../../src/services/minebot/execution/ActionExecution.js';
import { awakeTimeout, liesInBed, lieDown, sleptMs } from '../../src/services/minebot/utils/bedClock.js';

// 12/1: the clocks that cut what the body does leave out the time she lies in a bed waiting for the morning (the others on the server may take minutes to go to bed).
// They run on once she is up, so a body that hangs awake is cut in the same time as before.

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
const host = (): any => Object.assign(new EventEmitter(), { executingSkill: false, interruptExecution: false, clearControlStates: vi.fn(), stopDigging: vi.fn(),
  deactivateItem: vi.fn(), pathfinder: { stop: vi.fn(), setGoal: vi.fn() } });

describe('the time lain in a bed', () => {
  it('is counted while she lies there, kept when she is up, and is one for a body and a port over it', async () => {
    const bot = host();
    expect([sleptMs(bot), liesInBed(bot)]).toEqual([0, false]);
    const up = lieDown(createMotorPort(bot));
    await vi.advanceTimersByTimeAsync(3000);
    expect([sleptMs(bot), liesInBed(bot)]).toEqual([3000, true]);
    up();
    up();
    await vi.advanceTimersByTimeAsync(5000);
    expect([sleptMs(bot), liesInBed(bot)]).toEqual([3000, false]);
    const again = lieDown(bot);
    await vi.advanceTimersByTimeAsync(1000);
    again();
    expect(sleptMs(bot)).toBe(4000);
    expect(sleptMs(host())).toBe(0);
  });
});

describe('a timeout that leaves the sleep out', () => {
  it('with no sleep it is a plain timeout, and cleared it never comes', async () => {
    const bot = host(), done = vi.fn(), never = vi.fn();
    awakeTimeout(() => sleptMs(bot), 1000, done);
    const clear = awakeTimeout(() => sleptMs(bot), 1000, never);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    clear();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([done.mock.calls.length, never.mock.calls.length]).toEqual([1, 0]);
  });

  it('300 ms awake, 5 minutes in the bed, 400 ms awake, 2 minutes in the bed: it comes 300 ms after that', async () => {
    const bot = host(), done = vi.fn();
    awakeTimeout(() => sleptMs(bot), 1000, done);
    await vi.advanceTimersByTimeAsync(300);
    const first = lieDown(bot);
    await vi.advanceTimersByTimeAsync(300_000);
    first();
    await vi.advanceTimersByTimeAsync(400);
    const second = lieDown(bot);
    await vi.advanceTimersByTimeAsync(120_000);
    second();
    await vi.advanceTimersByTimeAsync(299);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('cleared while she sleeps it never comes', async () => {
    const bot = host(), done = vi.fn();
    const clear = awakeTimeout(() => sleptMs(bot), 1000, done);
    const up = lieDown(bot);
    await vi.advanceTimersByTimeAsync(50_000);
    clear();
    up();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(done).not.toHaveBeenCalled();
  });
});

describe('an action and the part it runs', () => {
  const sleeper = (bot: any, sleepMs: number, afterMs: number) => async () => {
    const up = lieDown(bot);
    await pause(sleepMs);
    up();
    await pause(afterMs);
    return { success: true, result: 'up' };
  };

  it('neither is cut while she lies in the bed (both have 1 s, she sleeps 5 minutes)', async () => {
    const bot = host();
    const run = executeAction(bot, 'act', 1000, () => executeAction(bot, 'sleep-in-bed', 1000, sleeper(bot, 300_000, 500)));
    await vi.advanceTimersByTimeAsync(301_000);
    expect(await run).toMatchObject({ success: true, result: 'up' });
  });

  it('it is cut at its time once she is up, as before (a body that hangs awake)', async () => {
    const bot = host();
    const run = executeAction(bot, 'act', 1000, sleeper(bot, 300_000, 60_000));
    let ended = false;
    void run.then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(300_900);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await run).toMatchObject({ success: false, failureType: 'timeout' });
    await vi.advanceTimersByTimeAsync(60_000);
  });

  it('a reader beside the sleep keeps its own time', async () => {
    const bot = host();
    const up = lieDown(bot);
    const run = executeAction(bot, 'get-health', 1000, async () => { await pause(60_000); return { success: true, result: 'late' }; });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await run).toMatchObject({ success: false, failureType: 'timeout' });
    up();
    await vi.advanceTimersByTimeAsync(60_000);
  });
});
