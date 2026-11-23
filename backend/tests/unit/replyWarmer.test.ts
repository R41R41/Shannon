import { describe, expect, it, vi } from 'vitest';
import { REPLY_WARM_EVERY_MS, VoiceReplyWarmer } from '../../src/services/discord/voice/replyWarmer.js';
import { createShannonCoreVoiceClient } from '../../src/services/integration/shannonCoreVoiceClient.js';

/** The head's first-reply warm-up (2026-11-24): asked when a room opens and again while it stands; never in a call's way. */
function timers() {
  const works = new Map<number, () => void>();
  let next = 1;
  return { works, setTimer: (work: () => void) => { works.set(next, work); return next++; }, clearTimer: (timer: unknown) => { works.delete(timer as number); },
    fire: () => { for (const work of [...works.values()]) work(); } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const ok = { status: 'ok' as const, warmed: true, audiences: [{ audience: 'owner_alone', warmed: true, cacheWrite: 14_733, milliseconds: 1_600 }] };

describe('the reply warmer', () => {
  it('asks the head when the room opens, with whether others are in the call, and again on every period', async () => {
    const t = timers();
    let others = false;
    const warm = vi.fn(async () => ok);
    const log = vi.fn();
    const warmer = new VoiceReplyWarmer({ client: { warm }, others: () => others, log, setTimer: t.setTimer, clearTimer: t.clearTimer });
    warmer.start();
    await settle();
    expect(warm).toHaveBeenCalledTimes(1);
    expect(warm).toHaveBeenLastCalledWith({ others: false });
    others = true;
    t.fire();
    await settle();
    expect(warm).toHaveBeenCalledTimes(2);
    expect(warm).toHaveBeenLastCalledWith({ others: true });
    expect(log.mock.calls[0]![0]).toContain('owner_alone:cacheWrite=14733 1600ms');
    warmer.stop();
    expect(t.works.size).toBe(0);
    expect(REPLY_WARM_EVERY_MS).toBe(25 * 60_000);
  });

  it('asks once at a time, and not at all after the room is closed', async () => {
    const t = timers();
    let release: (value: typeof ok) => void = () => undefined;
    const warm = vi.fn(() => new Promise<typeof ok>(resolve => { release = resolve; }));
    const warmer = new VoiceReplyWarmer({ client: { warm }, others: () => false, log: () => undefined, setTimer: t.setTimer, clearTimer: t.clearTimer });
    warmer.start();
    t.fire();
    expect(warm).toHaveBeenCalledTimes(1);
    release(ok);
    await settle();
    warmer.stop();
    warmer.warm('periodic');
    expect(warm).toHaveBeenCalledTimes(1);
  });

  it('is only a log line when the head says no, has no route, or fails', async () => {
    const t = timers();
    const log = vi.fn();
    const answers = [async () => ({ status: 'unavailable' as const, reason: 'http' as const, httpStatus: 404 }), async () => { throw new Error('socket'); }];
    const warm = vi.fn(async () => answers[0]!());
    const warmer = new VoiceReplyWarmer({ client: { warm }, others: () => false, log, setTimer: t.setTimer, clearTimer: t.clearTimer });
    warmer.start();
    await settle();
    expect(log.mock.calls[0]![0]).toContain('not done: http 404');
    warm.mockImplementation(async () => answers[1]!());
    t.fire();
    await settle();
    expect(log.mock.calls[1]![0]).toContain('failed: socket');
    warmer.stop();
  });
});

describe('the client\'s warm', () => {
  const configuration = { url: 'http://127.0.0.1:4319/v1/platform/turns', token: 'a'.repeat(32), timeoutMs: 3_000,
    bindingsJson: JSON.stringify([{ platform: 'discord', conversationIdPrefix: 'discord:111:', ownerUserId: '333' }]) };

  it('posts others to /v1/platform/voice/warm and reads the audiences back', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ warmed: true, reply: [{ audience: 'guest', warmed: true, cacheRead: 0, cacheWrite: 9000, milliseconds: 4100, input: 48 }, { nope: 1 }] }), { status: 200 }));
    const client = createShannonCoreVoiceClient(configuration, fetcher as unknown as typeof fetch)!;
    const result = await client.warm({ others: true });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4319/v1/platform/voice/warm');
    expect(JSON.parse(String(init.body))).toEqual({ others: true });
    expect(result).toEqual({ status: 'ok', warmed: true, audiences: [{ audience: 'guest', warmed: true, cacheRead: 0, cacheWrite: 9000, milliseconds: 4100 }] });
  });

  it('answers unavailable for a head without the route', async () => {
    const client = createShannonCoreVoiceClient(configuration, (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch)!;
    expect(await client.warm()).toEqual({ status: 'unavailable', reason: 'http', httpStatus: 404 });
  });
});
