import { describe, expect, it, vi } from 'vitest';
import { CommonFcaControlLoop, type CommonFcaActuator } from '../../src/services/minebot/integration/commonFca/controlLoop.js';
import type { MinecraftControlCommand } from '../../src/services/minebot/integration/commonFca/minecraftControlContract.js';
const NOW = Date.parse('2026-10-09T10:00:00Z');
const context = { scopeKey: 'owner', taskId: 'task1', taskRevision: 1, bodyId: 'minecraft:home', sessionId: 'session1', generation: 1, goal: 'test', completionCondition: 'done' };
const command = (id: string, fields = {}): MinecraftControlCommand => ({ schemaVersion: 1, id, serverId: 'home', connectionId: 'connection1',
  kind: 'skill', context, lease: { id: 'lease1', generation: 1, holder: 'task1' }, deadlineAt: new Date(NOW + 1000).toISOString(), skill: 'get-health', arguments: {}, ...fields });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function fixture() {
  const requests: any[] = [], responses: any[] = [];
  let sequence = 0;
  const actuator: CommonFcaActuator = { skills: [], observe: () => ({ schemaVersion: 1, bodyId: 'minecraft:home', sequence: ++sequence,
    stateAt: new Date(NOW).toISOString(), receivedAt: new Date(NOW).toISOString(), state: {}, facts: {}, connected: true }),
    candidates: () => [], execute: vi.fn(async c => ({ id: c.id, connectionId: c.connectionId, outcome: 'completed', inputsReleased: true, observedAt: new Date(NOW).toISOString() })),
    release: vi.fn(async () => true) };
  let clock = NOW;
  const loop = new CommonFcaControlLoop({ baseUrl: 'http://127.0.0.1:3000', token: 'fake-device-token', serverId: 'home', connectionId: 'connection1',
    now: () => clock, actuator, fetcher: vi.fn(async (_, init) => { requests.push(JSON.parse(init!.body as string));
      const response = responses.shift(); if (response instanceof Error) throw response;
      return new Response(JSON.stringify({ schemaVersion: 1, mode: 'common-fca', commands: [], cancel: [], acknowledged: [], ...response })); }) });
  return { loop, requests, responses, actuator, advance: (ms: number) => { clock += ms; } };
}
import { z } from 'zod';
import { EventEmitter } from 'node:events';
import { madeCommand } from './helpers/madeFor.js';
import { Vec3 } from 'vec3';
import { NativeCommonFcaBody } from '../../src/services/minebot/integration/commonFca/nativeBody.js';
import { skillInputWords, SkillInputError } from '../../src/services/minebot/integration/commonFca/skillCatalog.js';

const other = { ...context, sessionId: 'session-b', taskId: 'task-b' };
const otherLease = { id: 'lease-b', generation: 1, holder: 'task-b' };

describe('thru 4: a hand with a wrong input shape holds nothing', () => {
  it('names the field and runs nothing (a skill input that fails its schema)', () => {
    const schema = z.object({ x: z.number(), y: z.number(), z: z.number() }).strict();
    const result = schema.safeParse({ x: 1, z: 2 });
    expect(result.success).toBe(false);
    const words = skillInputWords('probe', (result as any).error)!;
    expect(words).toContain('probe');
    expect(words).toContain('「y」');
    expect(words).toContain('何も実行していません');
    expect(skillInputWords('probe', new Error('other'))).toBeNull();
    expect(new SkillInputError('x').words).toBe('x');
  });
  it('the native body answers a wrong-shaped input as a known failure that holds nothing, and says which field', async () => {
    const run = vi.fn(async () => ({ success: true, result: 'health 20' }));
    const query = { skillName: 'get-health', description: 'test skill', isToolForLLM: true, maxDurationMs: 1000, params: [], run };
    const bot: any = Object.assign(new EventEmitter(), { entity: { id: 1, position: new Vec3(0, 65, 0), yaw: 0, pitch: 0, onGround: true },
      health: 20, food: 20, oxygenLevel: 20, game: { dimension: 'overworld' }, entities: {}, inventory: { items: () => [] }, controlState: {},
      instantSkills: { getSkills: () => [query] }, executingSkill: false, interruptExecution: false,
      clearControlStates: vi.fn(), setControlState: vi.fn(), look: vi.fn(async () => {}), attack: vi.fn() });
    const body = new NativeCommonFcaBody(bot, { serverId: 'home', capture: async () => ({ dataUrl: 'data:image/jpeg;base64,YQ==', capturedAt: new Date().toISOString() }) });
    body.bindConnection('connection1');
    const receipt = await body.execute({ schemaVersion: 1, id: 'one', serverId: 'home', connectionId: 'connection1', kind: 'skill', context,
      lease: { id: 'lease1', generation: 1, holder: 'task1' }, deadlineAt: new Date(Date.now() + 2000).toISOString(), skill: 'get-health', arguments: { bogus: 1 } } as any, new AbortController().signal);
    expect(receipt).toMatchObject({ outcome: 'failed', inputsReleased: true, failureType: 'invalid_input', recoverable: true });
    expect(receipt.result).toContain('bogus');
    expect(receipt.result).toContain('何も実行していません');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('thru 4: a held body can be freed by a cleanup of another lease', () => {
  it('a stop of another lease frees a held body and gives the old owner back', async () => {
    const f = fixture(); f.actuator.execute = vi.fn(async c => ({ id: c.id, connectionId: c.connectionId, outcome: 'unknown', inputsReleased: false, observedAt: new Date(NOW).toISOString() }));
    f.responses.push({ commands: [command('probe-1')] }); await f.loop.poll(); await tick();
    // Held, owner is lease1. A stop from lease-b used to be refused for good.
    f.responses.push({ commands: [command('stop-b', { kind: 'stop', context: other, lease: otherLease, stop: { context: other, requestId: 'r1', reason: 'handoff' } })] });
    await f.loop.poll(); await tick();
    f.responses.push({}); await f.loop.poll();
    const stop = f.requests.at(-1).receipts.find((r: any) => r.id === 'stop-b');
    expect(stop).toMatchObject({ outcome: 'completed', inputsReleased: true, stop: { requestId: 'r1', state: 'stopped' } });
    f.actuator.execute = vi.fn(async c => ({ id: c.id, connectionId: c.connectionId, outcome: 'completed', inputsReleased: true, observedAt: new Date(NOW).toISOString() }));
    f.responses.push({ commands: [command('next-b', { context: other, lease: otherLease })] }); await f.loop.poll(); await tick();
    expect(f.actuator.execute).toHaveBeenCalledTimes(1);
    await f.loop.stop();
  });
  it('a stop of another lease on a body that is not held is still refused, and the refusal carries its stop field', async () => {
    const f = fixture(); let done!: () => void;
    f.actuator.execute = vi.fn(async c => { await new Promise<void>(r => { done = r; }); return { id: c.id, connectionId: c.connectionId, outcome: 'completed', inputsReleased: true, observedAt: new Date(NOW).toISOString() }; });
    f.responses.push({ commands: [command('running')] }); await f.loop.poll(); await tick();
    f.responses.push({ commands: [command('stop-b', { kind: 'stop', context: other, lease: otherLease, stop: { context: other, requestId: 'r2', reason: 'handoff' } })] });
    await f.loop.poll(); await tick();
    f.responses.push({}); await f.loop.poll();
    const refused = f.requests.at(-1).receipts.find((r: any) => r.id === 'stop-b');
    expect(refused).toMatchObject({ result: 'BODY_COMMAND_REFUSED', inputsReleased: false, stop: { requestId: 'r2', state: 'unknown', inputsReleased: false } });
    done(); await tick(); await f.loop.stop();
  });
});

describe('thru 4: a check before running that refuses a command holds nothing', () => {
  const make = () => {
    const run = vi.fn(async () => ({ success: true, result: 'health 20' }));
    const query = { skillName: 'get-health', description: 'test skill', isToolForLLM: true, maxDurationMs: 1000, params: [], run };
    const bot: any = Object.assign(new EventEmitter(), { entity: { id: 1, position: new Vec3(0, 65, 0), yaw: 0, pitch: 0, onGround: true },
      health: 20, food: 20, oxygenLevel: 20, game: { dimension: 'overworld' }, entities: {}, inventory: { items: () => [] }, controlState: {},
      instantSkills: { getSkills: () => [query] }, executingSkill: false, interruptExecution: false,
      clearControlStates: vi.fn(), setControlState: vi.fn(), look: vi.fn(async () => {}), attack: vi.fn() });
    const body = new NativeCommonFcaBody(bot, { serverId: 'home', capture: async () => ({ dataUrl: 'data:image/jpeg;base64,YQ==', capturedAt: new Date().toISOString() }) });
    body.bindConnection('connection1');
    return { body, run };
  };
  const cmd = (fields: object) => ({ schemaVersion: 1, id: 'one', serverId: 'home', connectionId: 'connection1', kind: 'skill', context,
    lease: { id: 'lease1', generation: 1, holder: 'task1' }, deadlineAt: new Date(Date.now() + 2000).toISOString(), skill: 'get-health', arguments: {}, ...fields }) as any;
  it('an unknown skill name and a deadline already past are known failures, released', async () => {
    const { body, run } = make();
    const unknown = await body.execute(madeCommand(body, cmd({ skill: 'no-such-hand' })), new AbortController().signal);
    expect(unknown).toMatchObject({ outcome: 'failed', inputsReleased: true, failureType: 'invalid_input' });
    const late = await body.execute(madeCommand(body, cmd({ deadlineAt: new Date(Date.now() - 1000).toISOString() })), new AbortController().signal);
    expect(late).toMatchObject({ outcome: 'failed', inputsReleased: true, failureType: 'deadline' });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('thru 4: a control loop made for a bot that had ended', () => {
  it('stopped at once, it does not hold the body even when nothing can be released', async () => {
    const f = fixture(); f.actuator.release = vi.fn(async () => false);
    expect(await f.loop.stop('bot_end', true)).toBe(true);
    expect(f.loop.leaseHeld).toBe(false);
    const g = fixture(); g.actuator.release = vi.fn(async () => false);
    expect(await g.loop.stop('bot_end')).toBe(false);
  });
});
