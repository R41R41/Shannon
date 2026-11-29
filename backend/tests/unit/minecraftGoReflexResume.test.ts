import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import { madeCommand } from './helpers/madeFor.js';

// 11/29 (the End run, Haiku's head): 9 of 16 hands were a go to a shooting spot cut by a reflex, and each time the head chose another spot (back and forth).
// A go a reflex cut is now gone on by the body once the reflex lets go, with the hands after it. The go here is a stand-in: the reflex's lease cuts it (as
// preemptLowerPriorityActions does), or it arrives.
const held = vi.hoisted(() => ({ calls: 0, seconds: [] as Array<number | undefined>, mode: 'cut_once' as 'cut_once' | 'cut_always' | 'wait_stop' }));
vi.mock('../../src/services/minebot/utils/primitives/go.js', async original => {
  const actual = await original<typeof import('../../src/services/minebot/utils/primitives/go.js')>();
  const { StepStopped } = await import('../../src/services/minebot/utils/primitives/common.js');
  return {
    ...actual,
    go: vi.fn(async (ctx: any, options: { seconds?: number }) => {
      held.calls += 1; held.seconds.push(options.seconds);
      if (held.mode === 'wait_stop') {
        ctx.bot.health = 10;
        await new Promise<void>(resolve => { if (ctx.stop.aborted) resolve(); else ctx.stop.addEventListener('abort', () => resolve(), { once: true }); });
        throw new StepStopped('stop_if');
      }
      if (held.mode === 'cut_always' || held.calls === 1) {
        const { preemptLowerPriorityActions } = await import('../../src/services/minebot/execution/ActionExecution.js');
        preemptLowerPriorityActions(ctx.bot, 90, 'floor-dragon');
        await new Promise(resolve => setTimeout(resolve, 20));
        throw new StepStopped('interrupted_by_reflex');
      }
      return { ok: true, code: 'arrived', text: '着いた (10,65,0)', at: { x: 10, y: 65, z: 0 } };
    }),
  };
});

const { NativeCommonFcaBody } = await import('../../src/services/minebot/integration/commonFca/nativeBody.js');
const { default: Act } = await import('../../src/services/minebot/instantSkills/act.js');

function scene(health = 20) {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, name: 'player', position: new Vec3(0.5, 65, 0.5), yaw: 0, pitch: 0, onGround: true },
    health, food: 20, oxygenLevel: 20, game: { dimension: 'the_end' }, entities: {} as Record<string, any>,
    registry: { blocksByName: {}, entitiesByName: {} }, heldItem: null,
    inventory: { items: () => [], slots: new Array(46).fill(null) }, controlState: {} as Record<string, boolean>,
    executingSkill: false, interruptExecution: false, clearControlStates: vi.fn(), look: vi.fn(async () => undefined), lookAt: vi.fn(async () => undefined),
    setControlState: vi.fn(), stopDigging: () => undefined, pathfinder: { stop: () => undefined, setGoal: () => undefined },
    blockAt: (position: Vec3) => ({ name: Math.floor(position.y) < 65 ? 'end_stone' : 'air', boundingBox: Math.floor(position.y) < 65 ? 'block' : 'empty',
      position: new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)) }),
  });
  bot.instantSkills = { getSkills: () => [new Act(bot)] };
  const body = new NativeCommonFcaBody(bot, { serverId: 'home', capture: async () => { throw Error('unused'); } });
  return { bot, body, stop: async () => { await body.dispose(); } };
}
const context = { scopeKey: 'owner', taskId: 'task1', taskRevision: 1, bodyId: 'minecraft:home', sessionId: 'session1', generation: 1, goal: 'test', completionCondition: 'done' };
const command = (body: { observe(): any }, id: string, args: Record<string, unknown>, ms = 30_000) => madeCommand(body, { schemaVersion: 1, id, serverId: 'home', connectionId: 'connection1', kind: 'skill', context,
  lease: { id: 'lease1', generation: 1, holder: 'task1' }, deadlineAt: new Date(Date.now() + ms).toISOString(), skill: 'act', arguments: args }) as never;
const deadline = (ms: number) => { const controller = new AbortController(); setTimeout(() => controller.abort('deadline'), ms).unref(); return controller.signal; };
const reset = (mode: typeof held.mode) => { held.calls = 0; held.seconds = []; held.mode = mode; };
const goThenWait = [{ do: 'go', to: { x: 10, y: 65, z: 0 }, seconds: 40 }, { do: 'wait', seconds: 0.05 }];

describe('a go a reflex cut is gone on by the body after the reflex', () => {
  it('cut once by the dragon reflex: the body goes on, arrives, runs the hand after it, and says so in one receipt', async () => {
    reset('cut_once');
    const { body, stop } = scene();
    const receipt = await body.execute(command(body, 'go1', { hands: goThenWait }), deadline(25_000));
    const json = JSON.parse(receipt.result!);
    expect(held.calls).toBe(2);
    expect(held.seconds[1]).toBeLessThanOrEqual(40);
    expect(held.seconds[1]).toBeGreaterThanOrEqual(35);
    expect(receipt.outcome).toBe('completed');
    expect(json).toMatchObject({ ok: true, done: 2, of: 2 });
    expect(json.lines.map((line: { i: number }) => line.i)).toEqual([1, 2]);
    expect(JSON.stringify(json)).toMatch(/途中で竜の反射に 1 回止められ、反射が終わってから体が同じ go を続けた（竜の息 1/u);
    await stop();
  }, 40_000);

  it('cut every time: gone on 3 times at most, then handed back to the head with the count', async () => {
    reset('cut_always');
    const { body, stop } = scene();
    const receipt = await body.execute(command(body, 'go2', { hands: goThenWait }), deadline(25_000));
    expect(held.calls).toBe(4);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.result!).toMatch(/go が反射で 4 回止められた（竜の息 4）。うち 3 回は反射が終わってから体が続けたが、続けた回数が上限の 3 回に達したため、続けずに頭へ戻した/u);
    await stop();
  }, 40_000);

  it('low health: not gone on, handed back with why', async () => {
    reset('cut_once');
    const { body, stop } = scene(5);
    const receipt = await body.execute(command(body, 'go3', { hands: goThenWait }), deadline(25_000));
    expect(held.calls).toBe(1);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.result!).toMatch(/go が反射で 1 回止められた（竜の息 1）。体力が 5 と低いため、続けずに頭へ戻した/u);
    await stop();
  }, 40_000);

  it('a stop the head wrote (stopIf) is not gone on', async () => {
    reset('wait_stop');
    const { body, stop } = scene();
    const receipt = await body.execute(command(body, 'go4', { hands: goThenWait, stopIf: { hpBelow: 15 } }), deadline(25_000));
    expect(held.calls).toBe(1);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.result!).toMatch(/hpBelow/u);
    expect(receipt.result!).not.toMatch(/続けずに頭へ戻した|同じ go を続けた/u);
    await stop();
  }, 40_000);
});
