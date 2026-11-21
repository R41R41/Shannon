import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() }),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock('../../src/services/minebot/config/MinebotConfig.js', () => ({
  CONFIG: { MAX_TASK_QUEUE_SIZE: 3, MINEBOT_API_PORT: 0, UI_MOD_BASE_URL: 'http://127.0.0.1:1', resolveMinecraftName: (name: string) => name },
}));
// The walk up to a creature is a real route search in the game: here a stand-in the tests steer.
const walk = vi.hoisted(() => ({ goWith: vi.fn() }));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/services/minebot/utils/primitives/walk.js')>()), goWith: walk.goWith, walkMovements: () => ({}),
}));

import { CompanionBodyClient, queueSnapshot, type QueueEntryView, type QueueSnapshot } from '../../src/services/minebot/integration/CompanionBodyClient.js';
import { CommonFcaUiModBridge } from '../../src/services/minebot/integration/commonFca/uiModBridge.js';
import { createFcaUiControls, type FcaUiControlsOptions } from '../../src/services/minebot/integration/commonFca/uiModControls.js';
import { MinebotHttpServer } from '../../src/services/minebot/http/MinebotHttpServer.js';
import { use } from '../../src/services/minebot/utils/primitives/use.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

const entry = (id: string, seq: number, state: QueueEntryView['state'], pos: number, extra: Partial<QueueEntryView> = {}): QueueEntryView =>
  ({ id, seq, goal: `依頼${seq}`, state, pos, origin: 'mod', createdAt: '2026-11-21T00:00:00Z', ...extra });
const snapshot = (rev: number, entries: QueueEntryView[], extra: Partial<QueueSnapshot> = {}): QueueSnapshot => ({ rev, autoRun: true, entries, recent: [], ...extra });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

describe('CompanionBodyClient queue', () => {
  const make = (fetcher: typeof fetch) => new CompanionBodyClient({ baseUrl: 'http://127.0.0.1:9', token: 't'.repeat(20), serverId: 'home', fetcher });

  it('posts an operation with only what it names and reads the head\'s code and queue', async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const client = make((async (url: string, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return json({ ok: true, code: 'ok', queue: snapshot(3, [entry('a', 1, 'running', 0)]) }); }) as any);
    const reply = await client.queue('add', { goal: 'ケーキを作る', placement: 'next', requestId: 'r1' });
    expect(calls[0].url).toBe('http://127.0.0.1:9/v1/body/minecraft/queue');
    expect(calls[0].body).toEqual({ op: 'add', goal: 'ケーキを作る', placement: 'next', requestId: 'r1' });
    expect(reply).toMatchObject({ ok: true, code: 'ok', queue: { rev: 3, entries: [{ id: 'a', state: 'running' }] } });
    await client.queue('move', { id: 'a', before: null });
    expect(calls[1].body).toEqual({ op: 'move', id: 'a', before: null });
  });

  it('takes a refusal with a body as an answer, and a missing or malformed answer as unreachable', async () => {
    expect(await make((async () => json({ ok: false, code: 'queue_full' }, 409)) as any).queue('add', { goal: 'x' })).toEqual({ ok: false, code: 'queue_full' });
    expect(await make((async () => json({ ok: true, code: 'ok', waiting: 'body' })) as any).queue('start')).toEqual({ ok: true, code: 'ok', waiting: 'body' });
    expect(await make((async () => json({ error: 'nope' }, 404)) as any).queue('stop')).toBeNull();
    expect(await make((async () => { throw new Error('down'); }) as any).queue('stop')).toBeNull();
  });

  it('reads the queue, with `since` and the unchanged answer, and null from an older head', async () => {
    const urls: string[] = [];
    const client = make((async (url: string) => { urls.push(url); return url.endsWith('since=4') ? json({ rev: 4, unchanged: true }) : json(snapshot(4, [entry('a', 1, 'queued', 0)])); }) as any);
    expect(await client.queueSnapshot()).toMatchObject({ rev: 4, entries: [{ id: 'a' }] });
    expect(await client.queueSnapshot(4)).toEqual({ rev: 4, unchanged: true });
    expect(urls).toEqual(['http://127.0.0.1:9/v1/body/minecraft/queue', 'http://127.0.0.1:9/v1/body/minecraft/queue?since=4']);
    expect(await make((async () => json({}, 404)) as any).queueSnapshot()).toBeNull();
  });

  it('keeps of a queue only the lines that are well formed', () => {
    const view = queueSnapshot({ rev: 2, autoRun: 'yes', entries: [{ id: 'a', seq: 1, goal: 'g', state: 'queued', pos: 0, origin: 'chat', createdAt: 'x' }, { id: 'b', state: 'weird' }, null], recent: 'no' });
    expect(view).toEqual({ rev: 2, autoRun: false, entries: [entry('a', 1, 'queued', 0, { goal: 'g', origin: 'chat', createdAt: 'x' })], recent: [] });
    expect(queueSnapshot({ entries: [] })).toBeNull();
  });
});

describe('the mod\'s controls on her mind\'s queue', () => {
  const view = snapshot(5, [entry('run', 1, 'running', 0, { taskId: 'task-run' }), entry('w1', 2, 'queued', 1), entry('w2', 3, 'queued', 2), entry('held', 4, 'paused', 3)]);

  function setup(options: Partial<FcaUiControlsOptions> = {}, reply: (op: string, args: any) => any = () => ({ ok: true, code: 'ok' })) {
    const order: string[] = [];
    const lines: string[] = [];
    const told: string[] = [];
    const said: string[] = [];
    const changed: Array<QueueSnapshot | undefined> = [];
    const base: FcaUiControlsOptions = {
      say: async (_speaker, message) => { said.push(message); return true; }, uuidOf: () => 'uuid', humans: () => ['Rai1241'],
      abortActive: () => { order.push('abort'); return 1; }, currentTaskId: () => 'task-run', taskList: () => ({}), tell: message => { told.push(message); },
      log: line => lines.push(line),
      queue: async (op, args) => { order.push(`${op}:${JSON.stringify(args)}`); return reply(op, args); },
      queueView: () => view, queueChanged: queue => { changed.push(queue); }, ...options };
    return { controls: createFcaUiControls(base), order, lines, told, said, changed };
  }

  it('adds a request with a placement and an id of its own, and refuses an empty one or a bad placement', async () => {
    const { controls, order } = setup();
    expect(await controls.queueAction('add', { goal: '  ケーキを\n作って ', placement: 'next' })).toMatchObject({ success: true });
    const sent = JSON.parse(order[0].slice('add:'.length));
    expect(sent).toMatchObject({ goal: 'ケーキを 作って', placement: 'next' });
    expect(sent.requestId).toMatch(/^ui-mod:[0-9a-f-]{36}$/);
    expect(await controls.queueAction('add', { goal: '   ' })).toMatchObject({ success: false, status: 400 });
    expect(await controls.queueAction('add', { goal: 'x', placement: 'later' as any })).toMatchObject({ success: false, status: 400 });
    expect(order).toHaveLength(1);
  });

  it('shares one id between the same request pressed twice with none sent, and refuses a move that names no place', async () => {
    const { controls, order } = setup();
    await controls.queueAction('add', { goal: 'ケーキを作って' });
    await controls.queueAction('add', { goal: 'ケーキを作って' });
    await controls.queueAction('add', { goal: '木を集めて' });
    const ids = order.map(line => JSON.parse(line.slice('add:'.length)).requestId);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(await controls.queueAction('move', { id: 'w1' })).toMatchObject({ success: false, status: 400 });
    expect(order).toHaveLength(3);
  });

  it('clips a goal to 120 characters', async () => {
    const { controls, order } = setup();
    await controls.queueAction('add', { goal: 'あ'.repeat(300) });
    expect(JSON.parse(order[0].slice('add:'.length)).goal).toHaveLength(120);
  });

  it('puts the running request down in her mind first and stops the commands after, for stop, and for what puts the running request down, but not for what leaves it alone', async () => {
    const stop = setup();
    await stop.controls.queueAction('stop', {});
    expect(stop.order).toEqual(['stop:{}', 'abort']);
    const hold = setup();
    await hold.controls.queueAction('hold', { id: 'task-run' });
    expect(hold.order).toEqual(['hold:{"id":"run"}', 'abort']);
    const other = setup();
    await other.controls.queueAction('hold', { id: 'w1' });
    await other.controls.queueAction('cancel', { id: 'w2' });
    expect(other.order).toEqual(['hold:{"id":"w1"}', 'cancel:{"id":"w2"}']);
    const now = setup();
    await now.controls.queueAction('cancel', {});
    expect(now.order).toEqual(['cancel:{}', 'abort']);
    const startOther = setup();
    await startOther.controls.queueAction('start', { id: 'w2' });
    expect(startOther.order).toEqual(['start:{"id":"w2"}', 'abort']);
    const startRunning = setup();
    await startRunning.controls.queueAction('start', { id: 'run' });
    expect(startRunning.order).toEqual(['start:{"id":"run"}']);
    const resume = setup();
    await resume.controls.queueAction('resume', { id: 'held' });
    expect(resume.order).toEqual(['resume:{"id":"held"}']);
  });

  it('moves a request before another (the id of a running task named by its task id), or to the end', async () => {
    const { controls, order } = setup();
    await controls.queueAction('move', { id: 'w2', before: 'w1' });
    await controls.queueAction('move', { id: 'w1', before: null });
    expect(order).toEqual(['move:{"id":"w2","before":"w1"}', 'move:{"id":"w1","before":null}']);
    expect(await controls.queueAction('move', {})).toMatchObject({ status: 400 });
    expect(await controls.queueAction('delete', {})).toMatchObject({ status: 400 });
    expect(await controls.queueAction('resume', {})).toMatchObject({ status: 400 });
  });

  it('cancels a request that runs before it deletes it, with the commands stopped', async () => {
    const { controls, order } = setup({}, op => (op === 'delete' && !order.includes('cancel:{"id":"run"}') ? { ok: false, code: 'running' } : { ok: true, code: 'ok' }));
    expect(await controls.queueAction('delete', { id: 'run' })).toMatchObject({ success: true });
    expect(order).toEqual(['delete:{"id":"run"}', 'cancel:{"id":"run"}', 'abort', 'delete:{"id":"run"}']);
    const idle = setup();
    expect(await idle.controls.queueAction('delete', { id: 'w1' })).toMatchObject({ success: true });
    expect(idle.order).toEqual(['delete:{"id":"w1"}']);
  });

  it('says the head\'s refusals in words and its silence as no mind, and hands the answered queue to the view', async () => {
    const full = setup({}, () => ({ ok: false, code: 'queue_full' }));
    expect(await full.controls.queueAction('add', { goal: 'x' })).toMatchObject({ success: false, status: 409, result: expect.stringContaining('いっぱい') });
    expect(await setup({}, () => ({ ok: false, code: 'not_found' })).controls.queueAction('cancel', { id: 'zz' })).toMatchObject({ status: 404 });
    const silent = setup({ queue: async () => null });
    expect(await silent.controls.queueAction('stop', {})).toMatchObject({ success: false, status: 503 });
    const fresh = snapshot(6, [entry('w1', 2, 'queued', 0)]);
    const answered = setup({}, () => ({ ok: true, code: 'ok', queue: fresh }));
    expect(await answered.controls.queueAction('add', { goal: 'x' })).toMatchObject({ success: true, queue: { rev: 6 } });
    expect(answered.changed).toEqual([fresh]);
    expect(silent.changed).toEqual([]);
  });

  it('answers 501 when her mind has no queue at all', async () => {
    const { controls } = setup({ queue: undefined });
    expect(await controls.queueAction('stop', {})).toMatchObject({ success: false, status: 501 });
  });

  it('maps the quick orders: stop holds the list (commands first), resume starts it, cancel stays the direct stop of the shown task', async () => {
    const stop = setup();
    expect(await stop.controls.command('STOP', 'Rai1241')).toMatchObject({ success: true });
    expect(stop.order).toEqual(['stop:{}', 'abort']);
    expect(stop.told).toEqual(['止まったよ。']);
    expect(stop.said).toEqual([]);
    const resume = setup();
    await resume.controls.command('RESUME', 'Rai1241');
    expect(resume.order).toEqual(['start:{}']);
    expect(resume.said).toEqual([]);
    const stopTask = vi.fn(async (id: string) => ({ stopped: [id], open: 0 }));
    const cancel = setup({ stopTask });
    await cancel.controls.command('CANCEL', 'Rai1241');
    expect(stopTask).toHaveBeenCalledWith('task-run');
    expect(cancel.order).toEqual(['abort']);
  });

  it('says stop and resume to her as before when her mind\'s queue is not reached', async () => {
    const down = setup({ queue: async () => null });
    expect(await down.controls.command('STOP', 'Rai1241')).toMatchObject({ success: true, result: 'sent to her mind' });
    expect(await down.controls.command('RESUME', 'Rai1241')).toMatchObject({ success: true, result: 'sent to her mind' });
    expect(down.said).toEqual(['止まって', '続けて']);
  });

  it('deletes by an entry\'s id or by the task id of the old list\'s row, and orders next right behind the running one', async () => {
    const byTask = setup();
    expect(await byTask.controls.taskAction('delete', 'task-run')).toMatchObject({ success: true });
    expect(byTask.order[0]).toBe('delete:{"id":"run"}');
    const byEntry = setup();
    await byEntry.controls.taskAction('delete', 'w2');
    expect(byEntry.order).toEqual(['delete:{"id":"w2"}']);
    const next = setup();
    expect(await next.controls.taskAction('prioritize', 'w2')).toMatchObject({ success: true });
    expect(next.order).toEqual(['move:{"id":"w2","before":"w1"}']);
    const already = setup();
    expect(await already.controls.taskAction('prioritize', 'w1')).toMatchObject({ success: true, result: '次に走るよ。' });
    expect(already.order).toEqual([]);
    expect(await setup().controls.taskAction('prioritize', 'unknown')).toMatchObject({ status: 404 });
  });

  it('takes the old row of the running task the old way while the queue does not list it', async () => {
    const stopTask = vi.fn(async (id: string) => ({ stopped: [id], open: 1 }));
    const { controls, order } = setup({ queueView: () => null, stopTask });
    expect(await controls.taskAction('delete', 'task-run')).toEqual({ success: true, result: 'stopped' });
    expect(order).toEqual(['abort']);
    expect(await controls.taskAction('prioritize', 'task-run')).toMatchObject({ status: 404 });
  });

  it('writes content-free log lines for the queue operations', async () => {
    const { controls, lines } = setup();
    await controls.queueAction('add', { goal: 'ひみつの依頼' });
    await controls.queueAction('cancel', { id: 'w1' });
    expect(lines.join('\n')).not.toContain('ひみつ');
    expect(lines).toContain('UI_MOD queue op=cancel id=w1 reached=1 code=ok');
  });
});

describe('the queue in what the bridge shows the mod', () => {
  const NOW = Date.parse('2026-11-21T10:00:00Z');
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });
  const modSpy = () => {
    const posts: Array<{ route: string; body: any }> = [];
    const fetcher = vi.fn(async (url: string, init: any) => { posts.push({ route: new URL(url).pathname, body: JSON.parse(init.body) }); return new Response('{}'); });
    return { fetcher: fetcher as unknown as typeof fetch, posts, lists: () => posts.filter(post => post.route === '/task_list').map(post => post.body) };
  };

  it('adds the queue to the /task_list push and keeps `tasks` in the old shape', async () => {
    const spy = modSpy();
    const reads: Array<number | undefined> = [];
    const first = snapshot(1, [entry('a', 1, 'running', 0)]);
    const bridge = new CommonFcaUiModBridge({ baseUrl: () => 'http://127.0.0.1:8086', fetcher: spy.fetcher,
      queue: { snapshot: async since => { reads.push(since); return since === 1 ? { rev: 1, unchanged: true as const } : first; } } });
    bridge.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.queueView()).toEqual(first);
    expect(spy.lists().at(-1)).toMatchObject({ tasks: [], emergencyTask: null, currentTaskId: null, queue: { rev: 1, autoRun: true, entries: [{ id: 'a', state: 'running' }], recent: [] } });
    const pushes = spy.lists().length;
    await vi.advanceTimersByTimeAsync(4100);
    expect(reads).toEqual([undefined, 1, 1]);
    expect(spy.lists().length).toBe(pushes);
    bridge.stop();
  });

  it('shows a changed queue on the next read, takes an answered queue at once, and ignores an older revision', async () => {
    const spy = modSpy();
    let next: QueueSnapshot | { rev: number; unchanged: true } | null = snapshot(1, [entry('a', 1, 'queued', 0)]);
    const bridge = new CommonFcaUiModBridge({ baseUrl: () => 'http://127.0.0.1:8086', fetcher: spy.fetcher, queue: { snapshot: async () => next } });
    bridge.start();
    await vi.advanceTimersByTimeAsync(100);
    next = snapshot(2, [entry('a', 1, 'running', 0)]);
    await vi.advanceTimersByTimeAsync(2100);
    expect(spy.lists().at(-1).queue.rev).toBe(2);
    bridge.queueChanged(snapshot(3, [entry('b', 2, 'queued', 0)]));
    await vi.advanceTimersByTimeAsync(10);
    expect(spy.lists().at(-1).queue).toMatchObject({ rev: 3, entries: [{ id: 'b' }] });
    bridge.queueChanged(snapshot(2, [entry('a', 1, 'done', 0)]));
    expect(bridge.queueView()?.rev).toBe(3);
    bridge.stop();
  });

  it('shows no queue while her mind has none, and slows the reads then, and comes back when one answers', async () => {
    const spy = modSpy();
    let reads = 0;
    let answer: QueueSnapshot | null = null;
    const bridge = new CommonFcaUiModBridge({ baseUrl: () => 'http://127.0.0.1:8086', fetcher: spy.fetcher, queue: { snapshot: async () => { reads++; return answer; } } });
    bridge.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(bridge.queueView()).toBeNull();
    expect(bridge.taskList()).not.toHaveProperty('queue');
    expect(reads).toBeLessThan(8);
    answer = snapshot(1, []);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(bridge.queueView()).toEqual(answer);
    bridge.stop();
  });

  it('is given the queue source after it was made', async () => {
    const spy = modSpy();
    const bridge = new CommonFcaUiModBridge({ baseUrl: () => 'http://127.0.0.1:8086', fetcher: spy.fetcher });
    bridge.start();
    bridge.attachQueue({ snapshot: async () => snapshot(7, []) });
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.queueView()?.rev).toBe(7);
    bridge.stop();
  });
});

describe('the HTTP routes of the queue', () => {
  let server: MinebotHttpServer | null = null;
  afterEach(async () => { server?.getServer()?.closeAllConnections(); await server?.stop(); server = null; });

  async function start(queue?: (op: string, args: any) => Promise<any>) {
    const ops: string[] = [];
    const said: string[] = [];
    const controls = createFcaUiControls({ say: async (_s, message) => { said.push(message); return true; }, uuidOf: () => 'uuid', humans: () => ['Rai1241'],
      abortActive: () => 0, currentTaskId: () => 'task1', taskList: () => ({ tasks: [] }), tell: () => {},
      ...(queue ? { queue: async (op, args) => { ops.push(`${op}:${JSON.stringify(args)}`); return queue(op, args); }, queueView: () => snapshot(1, [entry('w1', 1, 'queued', 0)]) } : {}) });
    server = new MinebotHttpServer({} as any, async () => {}, async () => {}, { machineToken: () => 'm'.repeat(32) });
    server.setFcaControls(controls);
    server.start(0);
    const http = server.getServer() as Server;
    await once(http, 'listening');
    const port = (http.address() as any).port;
    const call = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${'m'.repeat(32)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { call, ops, said };
  }

  it('POST /queue runs an operation and answers success, the words and the queue', async () => {
    const fresh = snapshot(2, [entry('w1', 1, 'queued', 0)]);
    const { call, ops } = await start(async () => ({ ok: true, code: 'ok', queue: fresh }));
    const response = await call('/queue', { op: 'add', goal: 'ケーキを作って', placement: 'now', sender: 'Rai1241' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, queue: { rev: 2 } });
    expect(ops[0]).toMatch(/^add:\{"goal":"ケーキを作って","placement":"now","requestId":"ui-mod:/);
    expect((await call('/queue', { op: 'move', id: 'w1', before: null })).status).toBe(200);
    expect(ops[1]).toBe('move:{"id":"w1","before":null}');
  });

  it('refuses an unknown op or placement, passes the head\'s refusals as their status, and says 501 without a queue', async () => {
    const { call } = await start(async (op) => ({ ok: false, code: op === 'cancel' ? 'not_found' : 'bad_state' }));
    expect((await call('/queue', { op: 'explode' })).status).toBe(400);
    expect((await call('/queue', { op: 'add', goal: 'x', placement: 'later' })).status).toBe(400);
    expect((await call('/queue', { op: 'cancel', id: 'zz' })).status).toBe(404);
    expect((await call('/queue', { op: 'hold', id: 'w1' })).status).toBe(409);
    const none = await start();
    expect((await none.call('/queue', { op: 'stop' })).status).toBe(501);
  });

  it('/task_continue resumes the named request, starts the list without one, and means the old resume when her mind has no queue', async () => {
    const { call, ops } = await start(async () => ({ ok: true, code: 'ok' }));
    expect((await call('/task_continue', { taskId: 'w1' })).status).toBe(200);
    expect((await call('/task_continue', { sender: 'Rai1241' })).status).toBe(200);
    expect(ops).toEqual(['resume:{"id":"w1"}', 'start:{}']);
    await server?.stop(); server = null;
    const old = await start();
    expect((await old.call('/task_continue', { taskId: 'w1', sender: 'Rai1241' })).status).toBe(200);
    expect(old.said).toEqual(['続けて']);
  });
});

describe('use: the bucket on a cow', () => {
  beforeEach(() => { walk.goWith.mockReset(); });
  const KEYS = ['shared_flags', 'air', 'custom_name'];
  /** A body holding `buckets` empty buckets, with a cow at `at`; a click on the cow gives milk when `gives` (after `delayMs`). */
  function world(options: { at?: Vec3; gives?: boolean; delayMs?: number; buckets?: number; name?: string } = {}) {
    const cow: any = { id: 9, name: options.name ?? 'cow', type: 'passive', position: (options.at ?? new Vec3(102.5, 70, 100.5)).clone(), height: 1.4, isValid: true, metadata: KEYS.map(() => 0) };
    const pack = new Map<string, number>([['bucket', options.buckets ?? 3]]);
    const bot: any = Object.assign(new EventEmitter(), {
      registry: { entitiesByName: {} }, entity: { position: new Vec3(100.5, 70, 100.5), yaw: 0, pitch: 0, onGround: true }, entities: { 9: cow } as Record<string, any>,
      heldItem: { name: 'bucket', count: options.buckets ?? 3 }, clicks: 0,
      inventory: { slots: [], items: () => [...pack].filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) },
      lookAt: async () => undefined, look: async () => undefined, setControlState: () => undefined, clearControlStates: () => undefined,
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }), pathfinder: { movements: null, setMovements: () => undefined, setGoal: () => undefined, stop: () => undefined, goto: async () => undefined },
      useOn: (target: any) => {
        bot.clicks++;
        if (target !== cow || !options.gives) return;
        setTimeout(() => { pack.set('bucket', (pack.get('bucket') ?? 0) - 1); pack.set('milk_bucket', (pack.get('milk_bucket') ?? 0) + 1); }, options.delayMs ?? 50);
      },
    });
    return { bot, cow, pack };
  }
  const context = (bot: any): StepContext => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'north', base: { x: 100, y: 70, z: 100 } });

  it('says the milk came, from the pack, and what the pack holds now', async () => {
    const { bot } = world({ gives: true });
    const result = await use(context(bot), { item: 'bucket', entity: 'cow' });
    expect(result.ok).toBe(true);
    expect(result.text).toContain('牛乳が入った');
    expect(result.text).toContain('milk_bucket 0→1');
    expect(result.text).toContain('バケツ 2');
  });

  it('waits for a slow answer of the server, up to a second and a half', async () => {
    const { bot } = world({ gives: true, delayMs: 900 });
    expect((await use(context(bot), { item: 'bucket', entity: 'cow' })).ok).toBe(true);
  });

  it('stops with not_milked and the pack as it is when no milk came (a calf, a click that did nothing)', async () => {
    const { bot } = world({ gives: false });
    const result = await use(context(bot), { item: 'bucket', entity: 'cow' });
    expect(result).toMatchObject({ ok: false, reason: 'not_milked' });
    expect(result.text).toContain('milk_bucket は 0 個のまま');
    expect(result.text).toContain('バケツは 3 個');
  });

  it('counts a mooshroom as a giver of milk, and any other item or creature as the plain use it was', async () => {
    const mooshroom = world({ gives: true, name: 'mooshroom' });
    expect((await use(context(mooshroom.bot), { item: 'bucket', entity: 'mooshroom' })).text).toContain('牛乳が入った');
    const pig = world({ name: 'pig' });
    const result = await use(context(pig.bot), { item: 'bucket', entity: 'pig' });
    expect(result).toMatchObject({ ok: true });
    expect(result.text).toContain('使った');
    expect(result.text).not.toContain('牛乳');
  });

  it('walks up to a cow past 4 m, then milks it, and says it walked', async () => {
    const { bot, cow } = world({ gives: true, at: new Vec3(107.5, 70, 100.5) });
    walk.goWith.mockImplementation(async () => { bot.entity.position = new Vec3(105.5, 70, 100.5); return { reached: true, timedOut: false, stuck: false, error: null, search: null, opens: [] }; });
    const result = await use(context(bot), { item: 'bucket', entity: 'cow' });
    expect(walk.goWith).toHaveBeenCalledTimes(1);
    expect(walk.goWith.mock.calls[0][1]).toMatchObject({ x: Math.floor(cow.position.x), z: Math.floor(cow.position.z) });
    expect(result.ok).toBe(true);
    expect(result.text).toContain('離れていたので近づいた');
  });

  it('still says out_of_reach when the walk could not get there, and does not click', async () => {
    const { bot } = world({ gives: true, at: new Vec3(112.5, 70, 100.5) });
    walk.goWith.mockResolvedValue({ reached: false, timedOut: true, stuck: false, error: null, search: null, opens: [] });
    const result = await use(context(bot), { item: 'bucket', entity: 'cow' });
    expect(result).toMatchObject({ ok: false, reason: 'out_of_reach' });
    expect(bot.clicks).toBe(0);
  });
});
