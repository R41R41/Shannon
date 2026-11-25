import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() }),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock('../../src/services/minebot/config/MinebotConfig.js', () => ({
  CONFIG: { MAX_TASK_QUEUE_SIZE: 3, MINEBOT_API_PORT: 0, UI_MOD_BASE_URL: 'http://127.0.0.1:1', resolveMinecraftName: (name: string) => name },
}));

import { CompanionBodyClient, type PlanOpReply } from '../../src/services/minebot/integration/CompanionBodyClient.js';
import { createFcaUiControls, type FcaUiControlsOptions } from '../../src/services/minebot/integration/commonFca/uiModControls.js';
import { MinebotHttpServer } from '../../src/services/minebot/http/MinebotHttpServer.js';

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

describe('CompanionBodyClient planOp', () => {
  const make = (fetcher: typeof fetch) => new CompanionBodyClient({ baseUrl: 'http://127.0.0.1:9', token: 't'.repeat(20), serverId: 'home', fetcher });

  it('posts the op, the node and the task to the head\'s plan route and reads its code and node', async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const client = make((async (url: string, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return json({ ok: true, code: 'ok', node: { id: 'p2.1', title: '小麦集め' } }); }) as any);
    expect(await client.planOp('skip', ' p2.1 ', 'task-1')).toEqual({ ok: true, code: 'ok', node: { id: 'p2.1', title: '小麦集め' } });
    expect(calls[0]).toEqual({ url: 'http://127.0.0.1:9/v1/body/minecraft/plan', body: { op: 'skip', node: 'p2.1', task: 'task-1' } });
    await client.planOp('hold', 'p3');
    expect(calls[1].body).toEqual({ op: 'hold', node: 'p3' });
  });

  it('takes a refusal as an answer, an older head (404) as unsupported, and a lost call as unreachable', async () => {
    expect(await make((async () => json({ ok: false, code: 'no_such_node' })) as any).planOp('skip', 'x')).toEqual({ ok: false, code: 'no_such_node' });
    expect(await make((async () => json({ error: 'NOT_FOUND' }, 404)) as any).planOp('skip', 'x')).toEqual({ ok: false, code: 'unsupported' });
    expect(await make((async () => { throw new Error('down'); }) as any).planOp('skip', 'x')).toBeNull();
    expect(await make((async () => json({ nope: 1 })) as any).planOp('skip', 'x')).toBeNull();
  });
});

describe('the mod\'s buttons on one node of a plan', () => {
  function setup(reply: PlanOpReply | null | ((op: string, node: string, task?: string) => PlanOpReply | null), withPlanOp = true) {
    const calls: string[] = [];
    const changed: unknown[] = [];
    const options: FcaUiControlsOptions = {
      say: async () => true, uuidOf: () => 'uuid', humans: () => ['Rai1241'], abortActive: () => { calls.push('abort'); return 1; }, currentTaskId: () => 'task-run',
      taskList: () => ({}), tell: () => {}, queueChanged: queue => { changed.push(queue ?? 'reread'); },
      ...(withPlanOp ? { planOp: async (op, node, task) => { calls.push(`${op}:${node}:${task ?? '-'}`); return typeof reply === 'function' ? reply(op, node, task) : reply; } } : {}) };
    return { controls: createFcaUiControls(options), calls, changed };
  }

  it('sends the node to her mind and says what was done with the node\'s title, then has the plan read again; no commands are stopped here (her mind cuts the acts of the node)', async () => {
    const { controls, calls, changed } = setup({ ok: true, code: 'ok', node: { id: 'p2.1', title: '小麦集め' } });
    expect(await controls.planAction('skip', 'p2.1', 'task-run')).toEqual({ success: true, result: '「小麦集め」を飛ばしたよ。' });
    expect((await controls.planAction('hold', 'p2.1')).result).toBe('「小麦集め」を止めたよ。');
    expect((await controls.planAction('resume', 'p2.1')).result).toBe('「小麦集め」を再開するよ。');
    expect(calls).toEqual(['skip:p2.1:task-run', 'hold:p2.1:-', 'resume:p2.1:-']);
    expect(changed).toEqual(['reread', 'reread', 'reread']);
  });

  it('turns her mind\'s refusals into words and statuses, and says plainly when her mind cannot do it', async () => {
    expect(await setup({ ok: false, code: 'node_done' }).controls.planAction('skip', 'p1')).toMatchObject({ success: false, status: 409, result: expect.stringContaining('済んでいる') });
    expect(await setup({ ok: false, code: 'no_such_node' }).controls.planAction('skip', 'p1')).toMatchObject({ success: false, status: 404 });
    expect(await setup({ ok: false, code: 'unsupported' }).controls.planAction('skip', 'p1')).toMatchObject({ success: false, status: 501, result: expect.stringContaining('まだ使えません') });
    expect(await setup(null).controls.planAction('skip', 'p1')).toMatchObject({ success: false, status: 503 });
    expect(await setup(null, false).controls.planAction('skip', 'p1')).toMatchObject({ success: false, status: 501, result: expect.stringContaining('まだ使えません') });
    expect(await setup({ ok: true, code: 'ok' }).controls.planAction('drop' as never, 'p1')).toMatchObject({ success: false, status: 400 });
    expect(await setup({ ok: true, code: 'ok' }).controls.planAction('skip', '   ')).toMatchObject({ success: false, status: 400 });
  });
});

describe('POST /plan_op', () => {
  let server: MinebotHttpServer | null = null;
  afterEach(async () => { server?.getServer()?.closeAllConnections(); await server?.stop(); server = null; });

  async function start(planOp?: (op: string, node: string, task?: string) => Promise<PlanOpReply | null>) {
    const controls = createFcaUiControls({ say: async () => true, uuidOf: () => 'uuid', humans: () => [], abortActive: () => 0, currentTaskId: () => 'task1', taskList: () => ({ tasks: [] }),
      tell: () => {}, ...(planOp ? { planOp } : {}) });
    server = new MinebotHttpServer({} as any, async () => {}, async () => {}, { machineToken: () => 'm'.repeat(32) });
    server.setFcaControls(controls);
    server.start(0);
    const http = server.getServer() as Server;
    await once(http, 'listening');
    const port = (http.address() as any).port;
    return (body: unknown) => fetch(`http://127.0.0.1:${port}/plan_op`, { method: 'POST', headers: { authorization: `Bearer ${'m'.repeat(32)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  it('answers success with the words, the head\'s refusals with their status, and 400 for a bad request, 501 without the route', async () => {
    const seen: string[] = [];
    const call = await start(async (op, node, task) => { seen.push(`${op}:${node}:${task ?? '-'}`); return node === 'gone' ? { ok: false, code: 'no_such_node' } : { ok: true, code: 'ok', node: { id: node, title: '骨集め' } }; });
    const ok = await call({ op: 'skip', node: 'p3.2', taskId: 'task1', sender: 'Rai1241' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ success: true, result: '「骨集め」を飛ばしたよ。' });
    expect((await call({ op: 'skip', node: 'gone' })).status).toBe(404);
    expect((await call({ op: 'drop', node: 'p1' })).status).toBe(400);
    expect((await call({ op: 'skip' })).status).toBe(400);
    expect(seen).toEqual(['skip:p3.2:task1', 'skip:gone:-']);
    await server?.stop(); server = null;
    const none = await start();
    expect((await none({ op: 'skip', node: 'p1' })).status).toBe(501);
  });
});
