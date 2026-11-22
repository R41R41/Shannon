/**
 * Her body going into / out of the game, from the body's side: the request and its follow-up (one at a time, a same-direction repeat folds
 * into it, the other direction is refused, a deadline ends it), the watcher's flag (joined at once, absent only after a while, unknown keeps),
 * and the request to the head (what counts as "cannot be reached").
 */
import { describe, expect, it, vi } from 'vitest';
import {
  headRequester, LIFECYCLE_TEXT, refusalText, ShannonLifecycle,
  type LifecycleHeadBody, type LifecycleHeadReply, type LifecyclePhase, type LifecycleRequestInput,
} from '../../src/services/integration/shannonLifecycle.js';

vi.mock('../../src/utils/logger.js', () => {
  const noop = () => undefined;
  const named = { info: noop, warn: noop, error: noop, debug: noop, success: noop };
  return { createLogger: () => named, logger: named };
});

function setup(reply: LifecycleHeadReply | null | (() => Promise<LifecycleHeadReply | null>) = { ok: true, lifecycleId: 'op-1', state: 'accepted' }) {
  let phase: LifecyclePhase = 'absent';
  let now = 1_000_000;
  const heads: LifecycleHeadBody[] = [];
  const logs: string[] = [];
  const lifecycle = new ShannonLifecycle({
    phase: () => phase,
    head: async (body) => { heads.push(body); return typeof reply === 'function' ? reply() : reply; },
    now: () => now,
    log: line => logs.push(line),
    absentMs: 3000,
  });
  const lines: Array<[boolean, string]> = [];
  const ask = (action: 'login' | 'logout', extra: Partial<LifecycleRequestInput> = {}) => {
    const mine: Array<[boolean, string]> = [];
    const done = lifecycle.request({ action, via: 'mod', actor: 'Rai1241', requestId: 'u1', notify: (end, text) => { mine.push([end, text]); lines.push([end, text]); }, ...extra });
    return { done, mine };
  };
  return {
    lifecycle, heads, logs, lines, ask,
    setPhase(value: LifecyclePhase) { phase = value; },
    advance(ms: number) { now += ms; },
  };
}

describe('ShannonLifecycle: a request', () => {
  it('asks the head (as the mod, with who asked), says it is on its way, and says the end when she is seen in the game', async () => {
    const t = setup();
    const { done, mine } = t.ask('login');
    await done;
    expect(t.heads).toEqual([{ action: 'login', via: 'mod', actor: 'Rai1241', requestId: 'u1' }]);
    expect(mine).toEqual([[false, LIFECYCLE_TEXT.accepted.login]]);
    expect(t.lifecycle.pendingAction()).toBe('login');
    t.advance(5_000);
    t.setPhase('joined');
    t.lifecycle.tick();
    expect(mine).toEqual([[false, LIFECYCLE_TEXT.accepted.login], [true, '入りました']]);
    expect(t.lifecycle.pendingAction()).toBeNull();
    expect(t.logs).toContain('[ShannonLifecycle] done login result=joined ms=5000');
  });

  it('a logout ends at the first time she is seen out (the flag itself waits longer)', async () => {
    const t = setup({ ok: true, lifecycleId: null, state: 'accepted' });
    t.setPhase('joined');
    t.lifecycle.tick();
    expect(t.lifecycle.inGame()).toBe(true);
    const { done, mine } = t.ask('logout');
    await done;
    expect(mine).toEqual([[false, '出ます']]);
    t.setPhase('absent');
    t.lifecycle.tick();
    expect(mine.at(-1)).toEqual([true, '出ました']);
    expect(t.lifecycle.inGame()).toBe(true); // still the debounce
  });

  it('folds a same-direction request into the one in progress (nothing is sent twice) and tells both at the end', async () => {
    const t = setup();
    await t.ask('login').done;
    const second = t.ask('login', { via: 'discord_slash', actor: '111' });
    await second.done;
    expect(t.heads).toHaveLength(1);
    expect(second.mine).toEqual([[false, '入っている途中です']]);
    t.setPhase('joined');
    t.lifecycle.tick();
    expect(second.mine.at(-1)).toEqual([true, '入りました']);
  });

  it('folds a second request that comes while the head is still being asked, too', async () => {
    let release!: (reply: LifecycleHeadReply) => void;
    const t = setup(() => new Promise<LifecycleHeadReply>(resolve => { release = resolve; }));
    const first = t.ask('login');
    const second = t.ask('login');
    await second.done;
    expect(t.heads).toHaveLength(1);
    expect(second.mine).toEqual([[false, '入っている途中です']]);
    release({ ok: true, lifecycleId: 'x', state: 'accepted' });
    await first.done;
    expect(first.mine).toEqual([[false, LIFECYCLE_TEXT.accepted.login]]);
    expect(second.mine.at(-1)).toEqual([false, LIFECYCLE_TEXT.accepted.login]);
  });

  it('refuses the other direction while one is in progress (the leave while she is on her way in, and the join while she is leaving)', async () => {
    const t = setup();
    await t.ask('login').done;
    const leave = t.ask('logout');
    await leave.done;
    expect(leave.mine).toEqual([[true, 'いまは出られません（入っている途中です）']]);
    expect(t.heads).toHaveLength(1);
    t.setPhase('joined');
    t.lifecycle.tick();
    await t.ask('logout').done; // after the join is over, a leave is a request again
    const join = t.ask('login');
    await join.done;
    expect(join.mine).toEqual([[true, 'いまは入れません（出ている途中です）']]);
    expect(t.heads).toHaveLength(2);
  });

  it('a join after the earlier one has ended is a new request to the head (nothing is remembered from the earlier answer)', async () => {
    const t = setup();
    await t.ask('login').done;
    t.setPhase('joined');
    t.lifecycle.tick();
    t.setPhase('absent');
    t.advance(60_000);
    await t.ask('login').done;
    expect(t.heads).toHaveLength(2);
  });

  it('says "already" and holds nothing when the head says she is already there', async () => {
    const t = setup({ ok: true, lifecycleId: null, state: 'already' });
    const { done, mine } = t.ask('login');
    await done;
    expect(mine).toEqual([[true, 'もう入っています']]);
    expect(t.lifecycle.pendingAction()).toBeNull();
    const out = t.ask('logout');
    await out.done;
    expect(out.mine).toEqual([[true, 'もう出ています']]);
  });

  it('follows a join the head says another request has in progress, to its end', async () => {
    const t = setup({ ok: true, lifecycleId: 'op', state: 'pending' });
    const { done, mine } = t.ask('login');
    await done;
    expect(mine).toEqual([[false, '入っている途中です']]);
    t.setPhase('joined');
    t.lifecycle.tick();
    expect(mine.at(-1)).toEqual([true, '入りました']);
  });

  it.each([
    ['server_not_running', 'login', 'サーバーが動いていないので入れません'],
    ['unresolved_operation', 'login', 'いまは入れません（前の操作を待っています）'],
    ['lease_conflict', 'logout', 'いまは出られません（前の操作を待っています）'],
    ['in_progress', 'login', 'いまは入れません（前の操作を待っています）'],
    ['lifecycle_unavailable', 'login', 'いまは入れません（準備ができていません）'],
    ['refused', 'logout', 'いまは出られません（準備ができていません）'],
    ['invalid_input', 'login', 'いまは入れません（準備ができていません）'],
    ['flooded', 'logout', 'いまは出られません（準備ができていません）'],
    ['rate_limited', 'login', 'いまは入れません（準備ができていません）'],
    ['something_new', 'login', 'いまは入れません（準備ができていません）'],
  ] as const)('ends at once with the head\'s refusal %s (%s)', async (code, action, text) => {
    const t = setup({ ok: false, code });
    const { done, mine } = t.ask(action);
    await done;
    expect(mine).toEqual([[true, text]]);
    expect(refusalText(action, code)).toBe(text);
    expect(t.lifecycle.pendingAction()).toBeNull();
    expect(t.logs).toContain(`[ShannonLifecycle] request ${action} via=mod name=Rai1241 result=refused:${code}`);
  });

  it('says the head cannot be reached, and lets the next request go', async () => {
    const t = setup(null);
    const { done, mine } = t.ask('login');
    await done;
    expect(mine).toEqual([[true, '頭につながりません']]);
    expect(t.lifecycle.pendingAction()).toBeNull();
    await t.ask('login').done;
    expect(t.heads).toHaveLength(2);
  });

  it('treats a thrown head call as unreachable', async () => {
    const t = setup(async () => { throw new Error('boom'); });
    const { done, mine } = t.ask('logout');
    await done;
    expect(mine).toEqual([[true, '頭につながりません']]);
  });

  it('ends a join that never completes at 90 s, and a leave at 30 s, with "timed out"', async () => {
    const t = setup();
    const join = t.ask('login');
    await join.done;
    t.advance(89_000);
    t.lifecycle.tick();
    expect(t.lifecycle.pendingAction()).toBe('login');
    t.advance(1_000);
    t.lifecycle.tick();
    expect(join.mine.at(-1)).toEqual([true, '入れませんでした（時間切れ）']);
    expect(t.lifecycle.pendingAction()).toBeNull();
    expect(t.logs.some(line => line.startsWith('[ShannonLifecycle] done login result=timeout'))).toBe(true);

    t.setPhase('joined');
    t.lifecycle.tick();
    const leave = t.ask('logout');
    await leave.done;
    t.advance(30_000);
    t.lifecycle.tick();
    expect(leave.mine.at(-1)).toEqual([true, '出られませんでした（時間切れ）']);
  });

  it('counts the deadline from the head\'s acceptance, not from when the person pressed', async () => {
    let release!: (reply: LifecycleHeadReply) => void;
    const t = setup(() => new Promise<LifecycleHeadReply>(resolve => { release = resolve; }));
    const join = t.ask('login');
    t.advance(8_000); // the head took 8 s
    release({ ok: true, lifecycleId: 'x', state: 'accepted' });
    await join.done;
    t.advance(85_000);
    t.lifecycle.tick();
    expect(t.lifecycle.pendingAction()).toBe('login'); // 85 s after the acceptance
    t.advance(5_000);
    t.lifecycle.tick();
    expect(t.lifecycle.pendingAction()).toBeNull();
  });

  it('a notice that throws does not stop the others', async () => {
    const t = setup();
    await t.ask('login').done;
    const calm: Array<[boolean, string]> = [];
    await t.lifecycle.request({ action: 'login', via: 'mod', actor: 'a', notify: (end, text) => { if (end) throw new Error('screen gone'); calm.push([end, text]); } });
    const last = t.ask('login');
    await last.done;
    t.setPhase('joined');
    expect(() => t.lifecycle.tick()).not.toThrow();
    expect(last.mine.at(-1)).toEqual([true, '入りました']);
  });
});

describe('ShannonLifecycle: the watcher\'s flag', () => {
  it('is up at the first reading of "joined", comes down only after "absent" has lasted, and unknown keeps what was known', () => {
    const t = setup();
    const changes: boolean[] = [];
    t.lifecycle.onInGame(value => changes.push(value));
    t.lifecycle.tick();
    expect(t.lifecycle.inGame()).toBe(false);
    t.setPhase('joined');
    t.lifecycle.tick();
    expect(changes).toEqual([true]);
    t.setPhase('unknown');
    t.advance(10_000);
    t.lifecycle.tick();
    expect(t.lifecycle.inGame()).toBe(true); // unknown keeps it
    t.setPhase('absent');
    t.lifecycle.tick();
    t.advance(2_999);
    t.lifecycle.tick();
    expect(t.lifecycle.inGame()).toBe(true);
    t.advance(1);
    t.lifecycle.tick();
    expect(changes).toEqual([true, false]);
    expect(t.logs).toContain('[ShannonLifecycle] inGame=true (phase=joined)');
    expect(t.logs).toContain('[ShannonLifecycle] inGame=false (phase=absent)');
  });

  it('does not come down when "absent" is broken by an unknown or a joined reading (a reconnect blinks)', () => {
    const t = setup();
    t.setPhase('joined');
    t.lifecycle.tick();
    t.setPhase('absent');
    t.lifecycle.tick();
    t.advance(2_000);
    t.setPhase('unknown');
    t.lifecycle.tick();
    t.advance(2_000);
    t.setPhase('absent');
    t.lifecycle.tick();
    t.advance(2_000);
    t.lifecycle.tick();
    expect(t.lifecycle.inGame()).toBe(true);
    t.advance(1_000);
    t.lifecycle.tick();
    expect(t.lifecycle.inGame()).toBe(false);
  });

  it('is evaluated at start (a body that is already in the game), then once a second; a listener that fails does not stop the others; stop ends it', () => {
    vi.useFakeTimers();
    try {
      let phase: LifecyclePhase = 'joined';
      const lifecycle = new ShannonLifecycle({ phase: () => phase, head: async () => null, log: () => undefined, absentMs: 0 });
      const seen: boolean[] = [];
      lifecycle.onInGame(() => { throw new Error('bad listener'); });
      const off = lifecycle.onInGame(value => seen.push(value));
      lifecycle.start();
      expect(lifecycle.inGame()).toBe(true);
      expect(seen).toEqual([true]);
      phase = 'absent';
      vi.advanceTimersByTime(1_000);
      expect(seen).toEqual([true, false]);
      off();
      phase = 'joined';
      vi.advanceTimersByTime(1_000);
      expect(seen).toEqual([true, false]);
      lifecycle.stop();
      phase = 'absent';
      vi.advanceTimersByTime(5_000);
      expect(lifecycle.inGame()).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('reads a phase source that throws as unknown', () => {
    const lifecycle = new ShannonLifecycle({ phase: () => { throw new Error('no body'); }, head: async () => null, log: () => undefined });
    expect(() => lifecycle.tick()).not.toThrow();
    expect(lifecycle.inGame()).toBe(false);
  });
});

describe('headRequester: the request to the head', () => {
  const body: LifecycleHeadBody = { action: 'login', via: 'mod', actor: 'Rai1241', requestId: 'u1' };
  const link = async () => ({ url: 'http://127.0.0.1:9/', token: 'tok-tok-tok-tok-tok' });
  const answer = (status: number, value: unknown) => vi.fn(async () => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status }));

  it('posts to the lifecycle-request path with the bearer token and only the fields of the request', async () => {
    const fetcher = answer(200, { ok: true, lifecycleId: 'op-9', state: 'accepted' });
    const reply = await headRequester({ link, fetcher: fetcher as never })(body);
    expect(reply).toEqual({ ok: true, lifecycleId: 'op-9', state: 'accepted' });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9/v1/body/minecraft/lifecycle-request');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-tok-tok-tok-tok');
    expect(JSON.parse(String(init.body))).toEqual({ action: 'login', via: 'mod', actor: 'Rai1241', requestId: 'u1' });
  });

  it('passes a refusal (a 200 with ok:false) through', async () => {
    const reply = await headRequester({ link, fetcher: answer(200, { ok: false, code: 'in_progress', message: 'x' }) as never })(body);
    expect(reply).toEqual({ ok: false, code: 'in_progress', message: 'x' });
  });

  it.each([
    ['a status other than 200 (a head that does not know the path)', answer(404, { error: 'nope' })],
    ['a forbidden', answer(403, { code: 'MINECRAFT_LIFECYCLE_DEVICE_DENIED' })],
    ['a server error', answer(502, 'bad gateway')],
    ['an answer that is not JSON', answer(200, 'not json')],
    ['an answer of the wrong shape', answer(200, { ok: true, state: 'maybe' })],
    ['a refusal without a code', answer(200, { ok: false })],
    ['a network error', vi.fn(async () => { throw new Error('ECONNREFUSED'); })],
  ])('cannot be reached on %s', async (_label, fetcher) => {
    expect(await headRequester({ link, fetcher: fetcher as never })(body)).toBeNull();
  });

  it('cannot be reached when there is no link (the companion body is not set up) or reading it fails', async () => {
    const fetcher = answer(200, { ok: true, lifecycleId: null, state: 'already' });
    expect(await headRequester({ link: async () => null, fetcher: fetcher as never })(body)).toBeNull();
    expect(await headRequester({ link: async () => { throw new Error('no token file'); }, fetcher: fetcher as never })(body)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('gives up after the time limit', async () => {
    const slow = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    expect(await headRequester({ link, fetcher: slow as never, timeoutMs: 20 })(body)).toBeNull();
  });
});
