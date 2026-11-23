import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() }),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock('../../src/services/minebot/config/MinebotConfig.js', () => ({
  CONFIG: { MAX_TASK_QUEUE_SIZE: 3, MINEBOT_API_PORT: 0, UI_MOD_BASE_URL: 'http://127.0.0.1:1', resolveMinecraftName: (name: string) => name },
}));

import {
  MIND_PUSH_HEARTBEAT_MS, MIND_PUSH_MIN_MS, MIND_VIEW_FRESH_MS, UiModMind, mindView, moodKey, moodPush, type MindContext, type MindView,
} from '../../src/services/minebot/integration/commonFca/uiModMind.js';
import { CommonFcaUiModBridge } from '../../src/services/minebot/integration/commonFca/uiModBridge.js';
import type { MinecraftControlCommand } from '../../src/services/minebot/integration/commonFca/minecraftControlContract.js';

const NOW = Date.parse('2026-11-24T10:00:00Z');
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const answer = (fields: Record<string, unknown> = {}) => ({
  schemaVersion: 1, generatedAt: iso(0), pollAfterSeconds: 4,
  feeling: { primary: 'frustrated', intensity: 0.6, cause: '骨を取るのに何度も落ちてしまう', since: iso(-95_000) },
  mood: { valence: -0.4, arousal: 0.7, openness: 0.5 },
  flow: [{ at: iso(-420_000), primary: 'happy', intensity: 0.5 }, { at: iso(-30_000), primary: 'frustrated', intensity: 0.6 }],
  ...fields,
});

describe('reading her mind\'s answer', () => {
  it('takes a well formed answer and puts every time as seconds ago', () => {
    const view = mindView(answer())!;
    expect(view.feeling).toMatchObject({ primary: 'frustrated', intensity: 0.6, cause: '骨を取るのに何度も落ちてしまう' });
    const push = moodPush(view, null, 0);
    expect(push).toMatchObject({ feeling: 'frustrated', sinceSeconds: 95, thinking: '' });
    expect(push.flow).toEqual([{ feeling: 'happy', intensity: 0.5, agoSeconds: 420 }, { feeling: 'frustrated', intensity: 0.6, agoSeconds: 30 }]);
    expect(push.node).toBeUndefined();
    // The answer waited 10 s on this machine: everything is that much older, whatever the other machine's clock says.
    expect(moodPush(view, null, 10_000).flow.map(point => point.agoSeconds)).toEqual([430, 40]);
    expect(moodPush(view, null, 10_000).sinceSeconds).toBe(105);
  });

  it('refuses what is not her mind\'s answer, and drops points and names that are not well formed', () => {
    expect(mindView(null)).toBeNull();
    expect(mindView({ ...answer(), schemaVersion: 2 })).toBeNull();
    expect(mindView(answer({ feeling: { primary: 'bad kind!', intensity: 0.5, cause: '' } }))).toBeNull();
    expect(mindView(answer({ feeling: { primary: 'happy', intensity: 'x', cause: '' } }))).toBeNull();
    const view = mindView(answer({ flow: [{ at: 'no', primary: 'happy', intensity: 1 }, { at: iso(-1000), primary: '<b>', intensity: 1 }, { at: iso(-1000), primary: 'happy', intensity: 9 }] }))!;
    expect(view.flow).toEqual([{ at: iso(-1000), primary: 'happy', intensity: 1 }]);
    // A field it does not know is ignored; a missing reason or time is fine.
    const lean = mindView({ schemaVersion: 1, generatedAt: iso(0), feeling: { primary: 'neutral', intensity: 0, cause: '' }, flow: [], extra: { a: 1 } })!;
    expect(moodPush(lean, null, 0)).toMatchObject({ feeling: 'neutral', sinceSeconds: -1, flow: [] });
    expect(lean.pollAfterSeconds).toBe(4);
  });

  it('adds the line she thinks and the node in hand, each cut to size', () => {
    const view = mindView(answer())!;
    const push = moodPush(view, { thinking: '骨を集めたい', node: { title: '骨を集める', reason: '粉にして肥料にする' } }, 0);
    expect(push).toMatchObject({ thinking: '骨を集めたい', node: { title: '骨を集める', reason: '粉にして肥料にする' } });
    expect(moodPush(view, { thinking: 'あ'.repeat(500), node: null }, 0).thinking).toHaveLength(120);
  });

  it('counts a strength within a twentieth, and the ages, as the same push', () => {
    const view = mindView(answer())!;
    const first = moodKey(moodPush(view, null, 0));
    expect(moodKey(moodPush(view, null, 20_000))).toBe(first);
    expect(moodKey(moodPush({ ...view, feeling: { ...view.feeling, intensity: 0.62 } }, null, 0))).toBe(first);
    expect(moodKey(moodPush({ ...view, feeling: { ...view.feeling, intensity: 0.8 } }, null, 0))).not.toBe(first);
    expect(moodKey(moodPush(view, { thinking: 'x', node: null }, 0))).not.toBe(first);
  });
});

describe('posting the mood to the mod', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  function harness(initial: MindView | null = mindView(answer())) {
    const posts: Array<{ route: string; body: any }> = [];
    const fetcher = vi.fn(async (url: string, init: any) => { posts.push({ route: new URL(url).pathname, body: JSON.parse(init.body) }); return new Response('{}'); });
    const state = { view: initial as MindView | null, context: null as MindContext | null, reads: 0 };
    const logs: string[] = [];
    const mind = new UiModMind({ baseUrl: () => 'http://127.0.0.1:8093', fetcher: fetcher as unknown as typeof fetch, now: () => Date.now(),
      read: async () => { state.reads += 1; return state.view; }, context: () => state.context, log: line => logs.push(line) });
    return { mind, posts, state, logs };
  }
  const flush = () => vi.advanceTimersByTimeAsync(0);

  it('posts once when it first reads, then only when something changed or on the heartbeat', async () => {
    const { mind, posts, state } = harness();
    mind.start();
    await flush();
    expect(posts.map(post => post.route)).toEqual(['/mood']);
    expect(posts[0]!.body).toMatchObject({ feeling: 'frustrated', cause: '骨を取るのに何度も落ちてしまう', sinceSeconds: 95 });
    // Nothing changed: the mind is read again, and nothing is posted until the heartbeat.
    await vi.advanceTimersByTimeAsync(MIND_PUSH_HEARTBEAT_MS - 1000);
    expect(posts).toHaveLength(1);
    expect(state.reads).toBeGreaterThanOrEqual(4);
    await vi.advanceTimersByTimeAsync(2000);
    expect(posts).toHaveLength(2);
    // The heartbeat renews the ages: the same feeling, now older.
    expect(posts[1]!.body.sinceSeconds).toBeGreaterThan(posts[0]!.body.sinceSeconds);
    mind.stop();
  });

  it('posts a change of her thinking soon, but never more often than every three seconds', async () => {
    const { mind, posts, state } = harness();
    mind.start();
    await flush();
    state.context = { thinking: '骨を集めたい', node: { title: '骨を集める' } };
    await vi.advanceTimersByTimeAsync(1000);
    expect(posts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MIND_PUSH_MIN_MS);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body).toMatchObject({ thinking: '骨を集めたい', node: { title: '骨を集める' } });
    state.context = { thinking: 'もう一つ', node: { title: '骨を集める' } };
    await vi.advanceTimersByTimeAsync(1000);
    expect(posts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(MIND_PUSH_MIN_MS);
    expect(posts).toHaveLength(3);
    mind.stop();
  });

  it('stops posting when her mind goes quiet, so the mod hides the mood by itself', async () => {
    const { mind, posts, state, logs } = harness();
    mind.start();
    await flush();
    state.view = null;
    await vi.advanceTimersByTimeAsync(MIND_VIEW_FRESH_MS + 25_000);
    const count = posts.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posts.length).toBe(count);
    expect(logs).toContain('[UiModMind] mind unreadable x3');
    // It is read again, slowly, and posts as soon as the mind answers.
    state.view = mindView(answer({ generatedAt: new Date(Date.now()).toISOString() }));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(posts.length).toBeGreaterThan(count);
    expect(logs).toContain('[UiModMind] mind readable again');
    mind.stop();
  });

  it('with an older mind that has no such route it reads slowly and posts nothing', async () => {
    const { mind, posts, state } = harness(null);
    mind.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(posts).toHaveLength(0);
    expect(state.reads).toBeLessThan(25);
    mind.stop();
  });

  it('logs the feeling\'s kind when it changes, never its reason or her words', async () => {
    const { mind, state, logs } = harness();
    mind.start();
    await flush();
    state.context = { thinking: '秘密の考え', node: null };
    await vi.advanceTimersByTimeAsync(MIND_PUSH_MIN_MS + 1000);
    expect(logs).toEqual(['[UiModMind] mood frustrated']);
    mind.stop();
  });
});

describe('what the bridge hands the mind window', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  const base = (fields: Record<string, unknown> = {}) => ({ scopeKey: 'owner', taskId: 'task1', taskRevision: 1, bodyId: 'minecraft:home', sessionId: 's1', generation: 1,
    goal: 'ケーキを作る', completionCondition: 'ケーキができる', ...fields });
  const command = (fields: Record<string, unknown> = {}): MinecraftControlCommand => ({ schemaVersion: 1, id: 'c1', serverId: 'home', connectionId: 'k1', kind: 'skill',
    context: base(), lease: { id: 'l1', generation: 1, holder: 'task1' }, deadlineAt: iso(60_000), skill: 'mine-block', arguments: { block: 'oak_log' }, ...fields } as MinecraftControlCommand);

  it('has nothing without a current task, then how she sees it going (one line) and the plan node', () => {
    const bridge = new CommonFcaUiModBridge({ baseUrl: () => 'http://127.0.0.1:1', fetcher: (async () => new Response('{}')) as unknown as typeof fetch });
    expect(bridge.mindContext()).toBeNull();
    const plan = { revision: 2, current: 'milk', nodes: [{ id: 'cake', parentId: null, title: 'ケーキを作る', state: 'continue' }, { id: 'milk', parentId: 'cake', title: '牛乳を集める', state: 'continue', reason: '材料が足りない' }] };
    bridge.commandStarted(command({ context: base({ taskState: { progress: '\n  牛が見つかった。\nあとで水を汲む', recentResults: [] }, plan }) }));
    expect(bridge.mindContext()).toEqual({ thinking: '牛が見つかった。 あとで水を汲む', node: { title: '牛乳を集める', reason: '材料が足りない' } });
    bridge.stop();
  });

  it('has the line without a node when the task has no plan', () => {
    const bridge = new CommonFcaUiModBridge({ baseUrl: () => 'http://127.0.0.1:1', fetcher: (async () => new Response('{}')) as unknown as typeof fetch });
    bridge.commandStarted(command({ context: base({ taskState: { progress: '木を集めている', recentResults: [] } }) }));
    expect(bridge.mindContext()).toEqual({ thinking: '木を集めている', node: null });
    bridge.stop();
  });
});
