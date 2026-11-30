import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { makeHandsSim, type Ground, type HandsSim } from '../helpers/handsSim.js';
import { createGround, stepContext } from '../helpers/practiceGround.js';
import { StepStopped, type StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// 11/30: `go` draws its way again when its goal is taken away, so the watch over a walk for drops must end it by its stop signal (the walk into the rock: mine's and the pick-up's own).
// And the hunt's walk out for a pearl: a creature's blow sends the body back under its roof, a fall does not.
const goMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/minebot/utils/primitives/go.js', async original => ({ ...(await original<Record<string, unknown>>()), go: goMock }));
const { pickup } = await import('../../src/services/minebot/utils/primitives/pickup.js');
const { mine } = await import('../../src/services/minebot/utils/primitives/mine.js');
const { pickupUnsafe } = await import('../../src/services/minebot/utils/huntEndermanCamp.js');
const { installHitRecord } = await import('../../src/services/minebot/utils/hitRecord.js');
const { dropDangerWhy } = await import('../../src/services/minebot/execution/dropDanger.js');

const FLOOR = 64;
const zombie = (id: number, x: number, z: number) => ({ id, name: 'zombie', type: 'hostile', health: 20, height: 1.95, width: 0.6, position: new Vec3(x, FLOOR, z), velocity: new Vec3(0, 0, 0), metadata: [] as unknown[], isValid: true });
/** A go that walks until it is told to stop (it never ends by itself). */
const endlessGo = (began: () => void) => async (ctx: StepContext) => {
  began();
  return new Promise<never>((_, reject) => {
    const stop = () => reject(new StepStopped(String(ctx.stop.reason)));
    if (ctx.stop.aborted) stop(); else ctx.stop.addEventListener('abort', stop, { once: true });
  });
};

describe('the watch ends a go that walks for a drop', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); goMock.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });
  const world: Ground = (x, y, z) => (Math.abs(x) > 30 || Math.abs(z) > 30 ? null : x === 0 && y === FLOOR + 1 && z === 3 ? 'stone' : y < FLOOR ? 'stone' : 'air');
  const scene = () => {
    const sim = makeHandsSim(world, { start: [0.5, FLOOR, 0.5], items: [{ name: 'stone_pickaxe', count: 1 }] });
    sim.bot.entities[921] = { id: 921, name: 'item', displayName: 'Item', type: 'other', position: new Vec3(0.5, FLOOR + 0.1, 3.5), velocity: new Vec3(0, 0, 0), getDroppedItem: () => ({ name: 'raw_iron', count: 1 }), metadata: [] };
    return sim;
  };
  const drive = async <T>(sim: HandsSim, promise: Promise<T>) => {
    let settled = false, elapsed = 0;
    const result: { value?: T; error?: unknown } = {};
    promise.then(value => { result.value = value; settled = true; }, error => { result.error = error; settled = true; });
    for (; elapsed < 60_000 && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
    return { ...result, settled };
  };

  it('pickup: the body is struck low while go digs to the drop: the go ends, the drop is told, and no timer is left', async () => {
    const sim = scene(), timers = vi.getTimerCount();
    let beganAt = 0;
    goMock.mockImplementation(endlessGo(() => { beganAt = Date.now(); sim.bot.entities[31] = zombie(31, 4.5, 4.5); sim.bot.health = 6; }));
    const out = await drive(sim, pickup({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 120_000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } }, { ids: [921] }));
    expect(goMock).toHaveBeenCalledTimes(1);
    expect(out.error).toBeUndefined();
    expect(out.value).toMatchObject({ ok: false, reason: 'danger' });
    expect(out.value!.text).toMatch(/raw_iron \(0,64,3\)/u);
    expect(Date.now() - beganAt).toBeLessThan(1_000);
    expect(vi.getTimerCount()).toBe(timers);
  }, 60_000);

  it('pickup: a stop of the act itself is thrown on, as before', async () => {
    const sim = scene(), act = new AbortController();
    goMock.mockImplementation(endlessGo(() => { setTimeout(() => act.abort('act_stop'), 200); }));
    const out = await drive(sim, pickup({ bot: sim.bot, stop: act.signal, deadline: Date.now() + 120_000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } }, { ids: [921] }));
    expect(goMock).toHaveBeenCalledTimes(1);
    expect(out.error).toBeInstanceOf(StepStopped);
    expect((out.error as StepStopped).why).toBe('act_stop');
  }, 60_000);
});

describe('the watch ends mine\'s walk into the rock for a drop', () => {
  it('the health falls to the flee line while go digs to the drop: the hand ends with danger and the drop\'s place', async () => {
    goMock.mockReset();
    const g = createGround({ pathfinder: true });
    try {
      g.bot.activeFurnaces = []; g.start();
      g.fill([11, 64, 5], [13, 68, 12], 'stone');
      g.set(11, 65, 8, 'iron_ore');
      g.set(12, 66, 8, 'air');
      g.give('stone_pickaxe', 1);
      const realDig = g.bot.dig;
      g.bot.dig = async (block: any) => {
        const before = new Set(g.dropped().map((entity: any) => entity.id));
        await realDig(block);
        if (block.name !== 'iron_ore') return;
        for (const entity of g.dropped() as any[]) {
          if (before.has(entity.id)) continue;
          delete (g.bot.entities as any)[entity.id];
          g.drop('raw_iron', 1, new Vec3(12, 66, 8));
        }
      };
      goMock.mockImplementation(endlessGo(() => { (g.bot.entities as any)[31] = zombie(31, 8.5, 12.5); g.bot.health = 6; }));
      const out = await mine(stepContext(g.bot, undefined, 60), { block: 'iron_ore', at: [{ x: 11, y: 65, z: 8 }], count: 1, seconds: 50 });
      expect(goMock).toHaveBeenCalledTimes(1);
      expect(out.reason, out.text).toBe('danger');
      expect(out.text).toContain('落とし物へ岩を掘って近づく途中で引いた');
      expect(out.text).toMatch(/raw_iron \(12,66,8\)/u);
    } finally { g.stop(); }
  }, 90_000);
});

describe('the hunt\'s walk out for a pearl: a creature\'s blow sends it back under the roof', () => {
  const body = () => {
    const client = new EventEmitter(), events = new EventEmitter();
    const bot: any = {
      health: 20, entity: { id: 1, position: new Vec3(0.5, 64, 0.5) }, registry: { entitiesByName: {} }, game: { dimension: 'the_nether' }, inventory: { items: () => [], slots: [] },
      entities: { 9: { id: 9, name: 'enderman', type: 'hostile', position: new Vec3(30.5, 64, 0.5), metadata: [], isValid: true } },
      _client: client, on: (event: string, listener: (...args: any[]) => void) => events.on(event, listener), blockAt: () => null,
    };
    installHitRecord(bot);
    const struck = (by: number | null, health: number) => {
      client.emit('damage_event', { entityId: 1, sourceCauseId: by === null ? 0 : by + 1, sourceDirectId: 0 });
      bot.health = health; events.emit('health');
    };
    return { bot, struck };
  };
  it('a blow that took health since the walk began ends it, at 17 of 20 too; one before it, a fall, and a blow the shield took do not', () => {
    const since = Date.now() - 1_000;
    const hit = body();
    hit.struck(9, 17);
    expect(pickupUnsafe(hit.bot, 20, null, 12, since)).toBe('enderman に打たれた（体力 17.0）');
    expect(pickupUnsafe(hit.bot, 20, null, 12)).toBeNull();                       // not asked (the look before the walk)
    expect(pickupUnsafe(hit.bot, 20, null, 12, Date.now() + 1_000)).toBeNull();   // the blow came before this walk
    const fell = body();
    fell.struck(null, 17);
    expect(pickupUnsafe(fell.bot, 20, null, 12, since)).toBeNull();
    const shield = body();
    shield.struck(9, 20);
    expect(pickupUnsafe(shield.bot, 20, null, 12, since)).toBeNull();
    const gone = body();
    gone.struck(77, 16);                                                          // an arrow whose shooter is out of sight
    expect(pickupUnsafe(gone.bot, 20, null, 12, since)).toBe('姿の見えない相手 に打たれた（体力 16.0）');
    expect(pickupUnsafe(Object.assign(body().bot, { health: 11 }), 20, null, 12, since)).toContain('12 未満');
  });
  it('any pick-up: low health is a reason with a blow just taken, not with a fall or with nothing about', () => {
    const shot = body();
    shot.struck(77, 6);
    expect(dropDangerWhy(shot.bot, 20)).toMatch(/以下で、打たれたばかり/u);
    const fell = body();
    fell.struck(null, 6);
    expect(dropDangerWhy(fell.bot, 20)).toBeNull();
    expect(dropDangerWhy(Object.assign(body().bot, { health: 4 }), 20)).toBeNull();
  });
});
