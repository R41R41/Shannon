import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommonFcaUiModBridge, aimOf, thoughtOf, waitingFor } from '../../src/services/minebot/integration/commonFca/uiModBridge.js';
import type { MinecraftControlCommand } from '../../src/services/minebot/integration/commonFca/minecraftControlContract.js';

// What she thinks, on the task tab: the model's `thought` (in the command's context) and each act's `why` (in its arguments), kept by the bridge
// and posted beside the tree. Display only: nothing here goes back into what the body does.
const NOW = Date.parse('2026-11-25T10:00:00Z');
const plan = { revision: 2, current: 'p2.1', nodes: [
  { id: 'p1', parentId: null, title: '盾を作る', state: 'done' as const },
  { id: 'p2', parentId: null, title: '骨粉を集める', state: 'continue' as const },
  { id: 'p2.1', parentId: 'p2', title: '夜に近くの骸骨を倒す', state: 'continue' as const },
] };
const context = (fields: Record<string, unknown> = {}) => ({ scopeKey: 'owner', taskId: 'task1', taskRevision: 1, bodyId: 'minecraft:home', sessionId: 'session1',
  generation: 1, goal: 'スケルトンを倒して骨粉を手に入れる', completionCondition: '骨粉が手に入る', plan, ...fields });
const act = (id: string, args: Record<string, unknown>, thought?: string, extra: Record<string, unknown> = {}): MinecraftControlCommand => ({ schemaVersion: 1, id, serverId: 'home',
  connectionId: 'k1', kind: 'skill', skill: 'act', lease: { id: 'l1', generation: 1, holder: 'task1' }, deadlineAt: new Date(NOW + 60_000).toISOString(),
  context: context({ taskState: { phase: 'executing', progress: '', recentResults: [], ...(thought !== undefined ? { thought } : {}) } }),
  arguments: args, ...extra } as unknown as MinecraftControlCommand);
const receipt = (id: string, fields = {}) => ({ id, connectionId: 'k1', outcome: 'completed' as const, inputsReleased: true, observedAt: new Date(NOW).toISOString(), ...fields });

function modSpy() {
  const posts: Array<{ route: string; body: any }> = [];
  const fetcher = vi.fn(async (url: string, init: any) => { posts.push({ route: new URL(url).pathname, body: JSON.parse(init.body) }); return new Response('{}'); });
  const last = (route: string) => posts.filter(post => post.route === route).at(-1)?.body;
  return { fetcher: fetcher as unknown as typeof fetch, posts, last };
}
const flush = async () => { await vi.advanceTimersByTimeAsync(600); };
const make = (spy = modSpy(), source?: EventEmitter) => ({ spy, bridge: new CommonFcaUiModBridge({ baseUrl: () => 'http://127.0.0.1:1', fetcher: spy.fetcher, ...(source ? { source } : {}) }) });

describe('reading the command', () => {
  it('splits a why into its text, the plan node\'s tag and the urgent mark', () => {
    const of = (why: unknown) => aimOf({ kind: 'skill', skill: 'act', arguments: { why } } as never);
    expect(of('[p2.1] 夜の骸骨待ち')).toEqual({ text: '夜の骸骨待ち', node: 'p2.1', urgent: false });
    expect(of('[急] ゾンビを倒し食べる')).toEqual({ text: 'ゾンビを倒し食べる', node: null, urgent: true });
    expect(of('[急ぎ] 離れる')).toEqual({ text: '離れる', node: null, urgent: true });
    expect(of('鉄を探す')).toEqual({ text: '鉄を探す', node: null, urgent: false });
    expect(of('[p1]')).toBeNull();
    expect(of(5)).toBeNull();
    expect(aimOf({ kind: 'skill', skill: 'act', arguments: { hands: [] } } as never)).toBeNull();
    expect(aimOf({ kind: 'reflex', operation: { candidate: { label: '溶岩から逃げる' } } } as never)).toEqual({ text: '反射: 溶岩から逃げる', node: null, urgent: true });
  });
  it('takes the thought as one line of at most 90 characters, and nothing when there is none', () => {
    expect(thoughtOf(act('c', {}, '夜まで\n34秒。\t盾を作って待つ。'))).toBe('夜まで 34秒。 盾を作って待つ。');
    expect(thoughtOf(act('c', {}, 'あ'.repeat(200)))).toHaveLength(90);
    expect(thoughtOf(act('c', {}, '   '))).toBeNull();
    expect(thoughtOf(act('c', {}))).toBeNull();
    expect(thoughtOf({ context: context({ taskState: { thought: 7 } }) } as never)).toBeNull();
  });
  it('says what the body waits for while a wait, a sleep or a smelt is the hand being done', () => {
    expect(waitingFor({ do: 'wait', seconds: 30 })).toBe('待つ 30秒');
    expect(waitingFor({ do: 'sleep' })).toBe('朝まで寝る');
    expect(waitingFor({ do: 'smelt' })).toBe('かまどの焼き上がり');
    expect(waitingFor({ do: 'dig' })).toBeNull();
    expect(waitingFor(undefined)).toBeNull();
  });
});

describe('what the task tab is sent of her thinking', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends the thought, the aim of the act that runs and the node\'s title; currentThinking is the thought', async () => {
    const { spy, bridge } = make();
    bridge.commandStarted(act('c1', { hands: [{ do: 'wait', seconds: 30 }], why: '[p2.1] 夜の骸骨待ち' }, '夜まであと少し。骸骨が来るまで盾を持って待つ。'));
    await flush();
    const tree = spy.last('/task');
    expect(tree.currentThinking).toBe('夜まであと少し。骸骨が来るまで盾を持って待つ。');
    expect(tree.thought).toEqual({ text: '夜まであと少し。骸骨が来るまで盾を持って待つ。', node: 'p2.1', nodeTitle: '夜に近くの骸骨を倒す', agoSeconds: 0 });
    expect(tree.thoughts).toHaveLength(1);
    expect(tree.aim).toEqual({ text: '夜の骸骨待ち', node: 'p2.1', nodeTitle: '夜に近くの骸骨を倒す', urgent: false, agoSeconds: 0 });
    expect(tree.next).toEqual([]);
    bridge.stop();
  });

  it('without a thought the aim stands in (why, the tag taken off); without either, the task\'s progress as before', async () => {
    const { spy, bridge } = make();
    bridge.commandStarted(act('c1', { hands: [{ do: 'wait', seconds: 5 }], why: '[p2.1] 夜の骸骨待ち' }));
    await flush();
    expect(spy.last('/task').currentThinking).toBe('夜の骸骨待ち');
    expect(spy.last('/task').thought).toBeNull();
    bridge.commandEnded(act('c1', {}), receipt('c1'));
    bridge.stop();
    const again = make();
    again.bridge.commandStarted({ ...act('m1', { block: 'oak_log' }), skill: 'mine-block', context: context({ taskState: { phase: 'executing', progress: '3/10', recentResults: [] }, plan: undefined }) } as never);
    await flush();
    expect(again.spy.last('/task').currentThinking).toBe('3/10');
    expect(again.spy.last('/task').aim).toBeNull();
    again.bridge.stop();
  });

  it('keeps the thoughts newest first, each with how long ago; the same words again are one thought; at most 8', async () => {
    const { spy, bridge } = make();
    for (let i = 1; i <= 10; i += 1) {
      bridge.commandStarted(act(`c${i}`, { hands: [{ do: 'wait', seconds: 1 }], why: `[p2.1] 手${i}` }, `考え${i}`));
      bridge.commandEnded(act(`c${i}`, {}), receipt(`c${i}`));
      await vi.advanceTimersByTimeAsync(10_000);
    }
    bridge.commandStarted(act('c11', { hands: [{ do: 'wait', seconds: 1 }], why: '[p2.1] 手11' }, '考え10'));
    await flush();
    const tree = spy.last('/task');
    expect(tree.thoughts).toHaveLength(8);
    expect(tree.thoughts.map((item: any) => item.text)).toEqual(['考え10', '考え9', '考え8', '考え7', '考え6', '考え5', '考え4', '考え3']);
    expect(tree.thoughts[0].agoSeconds).toBeGreaterThanOrEqual(0);
    expect(tree.thoughts[1].agoSeconds).toBeGreaterThan(tree.thoughts[0].agoSeconds - 1);
    expect(tree.thoughts[7].agoSeconds).toBeGreaterThan(tree.thoughts[0].agoSeconds);
    bridge.stop();
  });

  it('shows the acts that wait as the next moves, with their aim, and the thought of a waiting act as the newest', async () => {
    const { spy, bridge } = make();
    bridge.commandStarted(act('c1', { hands: [{ do: 'dig', at: [{ x: 1, y: 2, z: 3 }] }], why: '[p2.1] 骸骨の近くを掘る' }, '骨が足りない。骸骨を探す。'));
    bridge.commandQueued(act('c2', { hands: [{ do: 'wait', seconds: 20 }], why: '[p2.1] 骸骨が来るまで待つ' }, '来なければ洞窟へ行く。', { queue: { item: 'q2', after: 'q1', node: 'p2.1', maxMs: 20_000, startBy: new Date(NOW + 5000).toISOString(), queue: 'q' } }));
    await flush();
    const tree = spy.last('/task');
    expect(tree.thought.text).toBe('来なければ洞窟へ行く。');
    expect(tree.thoughts.map((item: any) => item.text)).toEqual(['来なければ洞窟へ行く。', '骨が足りない。骸骨を探す。']);
    expect(tree.aim.text).toBe('骸骨の近くを掘る');
    expect(tree.next).toEqual([{ text: '骸骨が来るまで待つ', node: 'p2.1', nodeTitle: '夜に近くの骸骨を倒す', urgent: false }]);
    bridge.stop();
  });

  it('lists the recent acts with what came of them: done with the result, an error with its reason, the one that runs', async () => {
    const { spy, bridge } = make();
    bridge.commandStarted(act('c1', { hands: [{ do: 'dig', at: [{ x: 1, y: 2, z: 3 }] }], why: '[p2.1] 掘る' }));
    bridge.commandEnded(act('c1', {}), receipt('c1', { result: '3個掘った' }));
    await vi.advanceTimersByTimeAsync(7000);
    bridge.commandStarted(act('c2', { hands: [{ do: 'walk', to: { x: 4, y: 5, z: 6 } }], why: '[急] 逃げる' }));
    bridge.commandEnded(act('c2', {}), receipt('c2', { outcome: 'failed', result: '届かなかった', failureType: 'unreachable' }));
    await vi.advanceTimersByTimeAsync(3000);
    bridge.commandStarted(act('c3', { hands: [{ do: 'wait', seconds: 9 }], why: '[p2.1] 待つ' }));
    await flush();
    const moves = spy.last('/task').moves;
    expect(moves.map((move: any) => [move.text, move.state, move.result, move.urgent])).toEqual([
      ['待つ', 'running', '', false], ['逃げる', 'error', 'unreachable', true], ['掘る', 'done', '3個掘った', false]]);
    expect(moves[0].agoSeconds).toBeLessThanOrEqual(1);
    expect(moves[1].agoSeconds).toBeGreaterThanOrEqual(3);
    expect(moves[2].agoSeconds).toBeGreaterThanOrEqual(10);
    bridge.stop();
  });

  it('says what the body waits for while a wait is the hand under way, and stops saying it when the hand is done', async () => {
    const source = new EventEmitter();
    const { spy, bridge } = make(modSpy(), source);
    bridge.start();
    bridge.commandStarted(act('c1', { hands: [{ do: 'dig', at: [{ x: 1, y: 2, z: 3 }] }, { do: 'wait', seconds: 30 }], why: '[p2.1] 夜の骸骨待ち' }));
    source.emit('minebotActStep', { index: 0, status: 'completed', detail: '掘った' });
    source.emit('minebotActStep', { index: 1, status: 'in_progress', detail: '' });
    await flush();
    expect(spy.last('/task').waits).toEqual(['夜の骸骨待ち（待つ 30秒）']);
    source.emit('minebotActStep', { index: 1, status: 'completed', detail: '' });
    await flush();
    expect(spy.last('/task').waits).toEqual([]);
    bridge.stop();
  });

  it('hands the mind view the same thought (the Feelings tab\'s line), else the aim, else the progress', () => {
    const { bridge } = make();
    bridge.commandStarted(act('c1', { hands: [{ do: 'wait', seconds: 5 }], why: '[p2.1] 待つ' }, '骸骨を待つ。'));
    expect(bridge.mindContext()).toEqual({ thinking: '骸骨を待つ。', node: { title: '夜に近くの骸骨を倒す' } });
    bridge.stop();
    const second = make();
    second.bridge.commandStarted(act('c1', { hands: [{ do: 'wait', seconds: 5 }], why: '[p2.1] 待つ' }));
    expect(second.bridge.mindContext()?.thinking).toBe('待つ');
    second.bridge.stop();
  });

  it('keeps an old body\'s fields as they were: the tree, the steps and the log lines are the same with or without a thought', async () => {
    const withThought = make(), without = make();
    const args = { hands: [{ do: 'wait', seconds: 5 }], why: '[p2.1] 待つ' };
    withThought.bridge.commandStarted(act('c1', args, '考え'));
    without.bridge.commandStarted(act('c1', args));
    await flush();
    const pick = (tree: any) => ({ goal: tree.goal, status: tree.status, currentSubTaskId: tree.currentSubTaskId, planRevision: tree.planRevision, tasks: tree.hierarchicalSubTasks });
    expect(pick(withThought.spy.last('/task'))).toEqual(pick(without.spy.last('/task')));
    withThought.bridge.stop(); without.bridge.stop();
  });
});
