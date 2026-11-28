import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import { madeCommand } from './helpers/madeFor.js';

// 11/28 (the 21st run): a reflex took the body from the act that held the bed booking, the act ended with it, and the head, whose turn takes 4 to 11 seconds, had to book again.
// The act that is the booking alone is now started again by the body itself when the reflex lets go. The booking's own state is the unit suite's (minecraftBedReserve.test.ts);
// here the booking is a stand-in that is cut by a reflex the first time, to see the body wait for the reflex, start the act again, and tell it in the one receipt.
const held = vi.hoisted(() => ({ calls: 0, suspended: false, resumed: 0, dropped: 0, mode: 'cut_once' as 'cut_once' | 'cut_always' }));
vi.mock('../../src/services/minebot/utils/primitives/bedReserve.js', async () => {
  const { StepStopped } = await import('../../src/services/minebot/utils/primitives/common.js');
  return {
    bedReserve: vi.fn(async () => {
      held.calls += 1;
      if (held.mode === 'cut_always' || held.calls === 1) { held.suspended = true; throw new StepStopped('interrupted_by_reflex'); }
      held.suspended = false;
      return { ok: true, code: 'reserve_done', text: 'ベッド爆破の予約は済んだ。撃った回数 3（予約は 3 回まで）', progress: { unit: 'item', done: 3, left: 0 } };
    }),
    cancelBedReserve: vi.fn(() => ({ ok: true, text: 'x' })),
    suspendedBedReserve: vi.fn(() => held.suspended ? { left: 3, fired: 0, leftSeconds: 100 } : null),
    resumeBedReserve: vi.fn(() => { if (!held.suspended) return false; held.resumed += 1; return true; }),
    bedReserveNotResumedWhy: vi.fn(() => null),
    dropBedReserve: vi.fn(() => { held.suspended = false; held.dropped += 1; }),
  };
});

const { NativeCommonFcaBody } = await import('../../src/services/minebot/integration/commonFca/nativeBody.js');
const { default: Act } = await import('../../src/services/minebot/instantSkills/act.js');

function scene() {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, name: 'player', position: new Vec3(0.5, 65, 0.5), yaw: 0, pitch: 0, onGround: true },
    health: 20, food: 20, oxygenLevel: 20, game: { dimension: 'the_end' }, entities: {} as Record<string, any>,
    registry: { blocksByName: {}, entitiesByName: {} }, heldItem: null,
    inventory: { items: () => [], slots: new Array(46).fill(null) }, controlState: {} as Record<string, boolean>,
    executingSkill: false, interruptExecution: false, clearControlStates: vi.fn(), look: vi.fn(async () => undefined), lookAt: vi.fn(async () => undefined),
    setControlState: vi.fn(), stopDigging: () => undefined, pathfinder: { stop: () => undefined, setGoal: () => undefined },
    blockAt: (position: Vec3) => ({ name: 'air', boundingBox: 'empty', position: new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)) }),
  });
  bot.instantSkills = { getSkills: () => [new Act(bot)] };
  const body = new NativeCommonFcaBody(bot, { serverId: 'home', capture: async () => { throw Error('unused'); } });
  return { bot, body, stop: async () => { await body.dispose(); } };
}
const context = { scopeKey: 'owner', taskId: 'task1', taskRevision: 1, bodyId: 'minecraft:home', sessionId: 'session1', generation: 1, goal: 'test', completionCondition: 'done' };
const command = (body: { observe(): any }, id: string, hands: unknown[], ms = 30_000) => madeCommand(body, { schemaVersion: 1, id, serverId: 'home', connectionId: 'connection1', kind: 'skill', context,
  lease: { id: 'lease1', generation: 1, holder: 'task1' }, deadlineAt: new Date(Date.now() + ms).toISOString(), skill: 'act', arguments: { hands } }) as never;
const deadline = (ms: number) => { const controller = new AbortController(); setTimeout(() => controller.abort('deadline'), ms).unref(); return controller.signal; };

describe('the booking is started again by the body after a reflex (bed_reserve alone in the act)', () => {
  it('cut by a reflex the first time: the body starts the act again and the head gets one receipt, saying so', async () => {
    held.calls = 0; held.suspended = false; held.resumed = 0; held.dropped = 0; held.mode = 'cut_once';
    const { body, stop } = scene();
    const receipt = await body.execute(command(body, 'book', [{ do: 'bed_reserve', count: 3, seconds: 100 }]), deadline(25_000));
    const json = JSON.parse(receipt.result!);
    expect(held.calls).toBe(2);
    expect(held.resumed).toBe(1);
    expect(receipt).toMatchObject({ outcome: 'completed', inputsReleased: true });
    expect(json).toMatchObject({ ok: true, done: 1, of: 1 });
    expect(json.afterReflex).toMatch(/ベッド爆破の予約が反射のため 1 回止まり、そのたびに反射が放された後で体が再開した（反射を待った時間は合わせて [0-9.]+秒）/u);
    expect(json.lines[0].line).toMatch(/撃った回数 3/u);
    await stop();
  }, 40_000);

  it('cut every time: it is started again a few times at most, then the head gets the stop and the booking is forgotten (the receipt says what is left)', async () => {
    held.calls = 0; held.suspended = false; held.resumed = 0; held.dropped = 0; held.mode = 'cut_always';
    const { body, stop } = scene();
    const receipt = await body.execute(command(body, 'book2', [{ do: 'bed_reserve', count: 3, seconds: 100 }]), deadline(25_000));
    expect(held.calls).toBe(7);
    expect(held.resumed).toBe(6);
    expect(held.dropped).toBeGreaterThanOrEqual(1);
    expect(held.suspended).toBe(false);
    expect(receipt.outcome).toBe('failed');
    expect(JSON.parse(receipt.result!).afterReflex).toMatch(/ベッド爆破の予約は、反射が 6 回続けて入ったため、再開しないで捨てた/u);
    await stop();
  }, 40_000);

  it('an act with other hands is not started again (its hands would be done twice)', async () => {
    held.calls = 0; held.suspended = false; held.resumed = 0; held.dropped = 0; held.mode = 'cut_once';
    const { body, stop } = scene();
    const receipt = await body.execute(command(body, 'book3', [{ do: 'wait', seconds: 0.05 }, { do: 'bed_reserve', count: 3, seconds: 100 }]), deadline(25_000));
    expect(held.calls).toBe(1);
    expect(held.resumed).toBe(0);
    expect(receipt.outcome).toBe('failed');
    await stop();
  }, 40_000);
});
