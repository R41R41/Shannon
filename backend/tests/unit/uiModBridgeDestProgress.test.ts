import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommonFcaUiModBridge, destOf, progressOf } from '../../src/services/minebot/integration/commonFca/uiModBridge.js';
import type { MinecraftControlCommand } from '../../src/services/minebot/integration/commonFca/minecraftControlContract.js';

// 11/30 (contract-mod): aim.dest (the end point of the hand that runs) and aim.progress (a count the body already has), both left out when not known. Positions are small numbers.
const NOW = Date.parse('2026-11-30T10:00:00Z');
const context = () => ({ scopeKey: 'owner', taskId: 'task1', taskRevision: 1, bodyId: 'minecraft:home', sessionId: 's1', generation: 1, goal: '要塞へ行く', completionCondition: '着く' });
const act = (id: string, args: Record<string, unknown>): MinecraftControlCommand => ({ schemaVersion: 1, id, serverId: 'home', connectionId: 'k1', kind: 'skill', skill: 'act',
  lease: { id: 'l1', generation: 1, holder: 'task1' }, deadlineAt: new Date(NOW + 60_000).toISOString(), context: context(), arguments: args } as unknown as MinecraftControlCommand);
const reflex = (id: string): MinecraftControlCommand => ({ schemaVersion: 1, id, serverId: 'home', connectionId: 'k1', kind: 'reflex', context: context(),
  operation: { candidate: { label: '溶岩から逃げる' } } } as unknown as MinecraftControlCommand);
const receipt = (id: string, outcome = 'completed') => ({ id, connectionId: 'k1', outcome, inputsReleased: true, observedAt: new Date(NOW).toISOString() });

function setup(patch: Record<string, unknown> = {}) {
  const posts: Array<{ route: string; body: any }> = [];
  const fetcher = vi.fn(async (url: string, init: any) => { posts.push({ route: new URL(url).pathname, body: JSON.parse(init.body) }); return new Response('{}'); });
  const body: any = Object.assign(new EventEmitter(), { game: { dimension: 'overworld' }, inventory: { items: () => [] as any[] } }, patch);
  const bridge = new CommonFcaUiModBridge({ baseUrl: () => 'http://127.0.0.1:1', fetcher: fetcher as unknown as typeof fetch, source: body });
  bridge.start();
  const aim = () => posts.filter(post => post.route === '/task').at(-1)?.body.aim;
  return { bridge, body, aim, posts };
}
const flush = async () => { await vi.advanceTimersByTimeAsync(600); };
const GO = { do: 'go', to: { x: 120, y: 64, z: -30 } };

describe('destOf: the end point of the hand that runs', () => {
  it('a go: its to, with the world; a height only when it gave one', () => {
    expect(destOf(GO, 'minecraft:overworld')).toEqual({ x: 120, y: 64, z: -30, dimension: 'minecraft:overworld' });
    expect(destOf({ do: 'go', to: { x: 120, z: -30 } }, 'minecraft:the_nether')).toEqual({ x: 120, z: -30, dimension: 'minecraft:the_nether' });
    expect(destOf({ do: 'go', to: { x: 120, z: -30 } }, undefined)).toEqual({ x: 120, z: -30 });
  });
  it('the world is sent with the namespace the mod compares exactly: the body names it bare (overworld, the_nether, the_end), and one already named is not doubled', () => {
    for (const world of ['overworld', 'the_nether', 'the_end']) {
      expect(destOf(GO, world)?.dimension).toBe(`minecraft:${world}`);
      expect(destOf(GO, `minecraft:${world}`)?.dimension).toBe(`minecraft:${world}`);
    }
    expect(destOf(GO, '')).not.toHaveProperty('dimension');
  });
  it('a walk: its to, else the last point of its path', () => {
    expect(destOf({ do: 'walk', to: { x: 5, y: 60, z: 6 } }, 'w')).toMatchObject({ x: 5, y: 60, z: 6 });
    expect(destOf({ do: 'walk', path: [{ x: 1, y: 1, z: 1 }, { x: 9, y: 2, z: 8 }] }, 'w')).toMatchObject({ x: 9, y: 2, z: 8 });
  });
  it('nothing for a hand that goes nowhere in particular, goals, a spot relative to the feet or the facing, or a spot without x and z', () => {
    expect(destOf({ do: 'dig', at: [{ x: 1, y: 2, z: 3 }] }, 'w')).toBeNull();
    expect(destOf({ do: 'go', goals: [{ x: 1, z: 2 }, { x: 5, z: 6 }] }, 'w')).toBeNull();
    expect(destOf({ ...GO, rel: true }, 'w')).toBeNull();
    expect(destOf({ do: 'go', to: { front: 3, right: 0, up: 0 } }, 'w')).toBeNull();
    expect(destOf({ do: 'go', to: { x: Number.NaN, z: 1 } }, 'w')).toBeNull();
    expect(destOf(undefined, 'w')).toBeNull();
  });
});

describe('progressOf: only a count the body has', () => {
  it('the pearls in the pack against the hunt\'s goal, held at the goal', () => {
    const hunt = { do: 'fight', target: 'enderman', pearls: 12 };
    expect(progressOf(hunt, [], [{ name: 'ender_pearl', count: 5 }, { name: 'ender_pearl', count: 2 }, { name: 'dirt', count: 64 }])).toEqual({ done: 7, total: 12, unit: '個' });
    expect(progressOf(hunt, [], [{ name: 'ender_pearl', count: 20 }])).toEqual({ done: 12, total: 12, unit: '個' });
    expect(progressOf(hunt, [], [])).toEqual({ done: 0, total: 12, unit: '個' });
  });
  it('an act of two hands or more: the hands done of those asked; one hand or none: nothing', () => {
    expect(progressOf({ do: 'go' }, [{ status: 'completed' }, { status: 'completed' }, { status: 'in_progress' }, { status: 'pending' }], undefined)).toEqual({ done: 2, total: 4, unit: '手' });
    expect(progressOf({ do: 'go' }, [{ status: 'in_progress' }], undefined)).toBeNull();
    expect(progressOf({ do: 'go' }, undefined, undefined)).toBeNull();
  });
  it('no pearls goal, an out-of-range one, another target, or no pack: no pearl count', () => {
    expect(progressOf({ do: 'fight', target: 'enderman' }, undefined, [])).toBeNull();
    expect(progressOf({ do: 'fight', target: 'enderman', pearls: 0 } as never, undefined, [])).toBeNull();
    expect(progressOf({ do: 'fight', target: 'enderman', pearls: 99 } as never, undefined, [])).toBeNull();
    expect(progressOf({ do: 'fight', target: 'zombie', pearls: 5 } as never, undefined, [])).toBeNull();
    expect(progressOf({ do: 'fight', target: 'enderman', pearls: 5 } as never, undefined, undefined)).toBeNull();
  });
});

describe('what the task push carries in aim', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('while a go runs: dest is its end point and the world; progress counts the hands of the act', async () => {
    const { bridge, body, aim } = setup();
    bridge.commandStarted(act('c1', { hands: [{ do: 'dig', at: [{ x: 1, y: 1, z: 1 }] }, GO], why: '要塞へ向かう' }));
    body.emit('minebotActStep', { index: 0, status: 'in_progress' });
    body.emit('minebotActStep', { index: 0, status: 'completed' });
    body.emit('minebotActStep', { index: 1, status: 'in_progress' });
    await flush();
    expect(aim().dest).toEqual({ x: 120, y: 64, z: -30, dimension: 'minecraft:overworld' });
    expect(aim().progress).toEqual({ done: 1, total: 2, unit: '手' });
    bridge.stop();
  });

  it('when the next hand begins the end point is that hand\'s; a hand that goes nowhere has none', async () => {
    const { bridge, body, aim } = setup();
    bridge.commandStarted(act('c1', { hands: [GO, { do: 'go', to: { x: 300, z: 40 } }, { do: 'wait', seconds: 5 }], why: '行く' }));
    body.emit('minebotActStep', { index: 0, status: 'in_progress' });
    await flush();
    expect(aim().dest).toMatchObject({ x: 120, z: -30 });
    body.emit('minebotActStep', { index: 0, status: 'completed' });
    body.emit('minebotActStep', { index: 1, status: 'in_progress' });
    await flush();
    expect(aim().dest).toEqual({ x: 300, z: 40, dimension: 'minecraft:overworld' });
    body.emit('minebotActStep', { index: 1, status: 'completed' });
    body.emit('minebotActStep', { index: 2, status: 'in_progress' });
    await flush();
    expect(aim()).not.toHaveProperty('dest');
    bridge.stop();
  });

  it('when the act is cancelled or ends, the aim goes with it (no old end point stays)', async () => {
    const { bridge, body, aim, posts } = setup();
    bridge.commandStarted(act('c1', { hands: [GO], why: '行く' }));
    body.emit('minebotActStep', { index: 0, status: 'in_progress' });
    await flush();
    expect(aim().dest).toBeDefined();
    bridge.commandEnded(act('c1', {}), receipt('c1', 'cancelled') as never);
    await flush();
    const last = posts.filter(post => post.route === '/task').at(-1)!.body;
    expect(last.aim).toBeNull();
    bridge.stop();
  });

  it('while a reflex holds the body there is no end point, and it is back when the reflex lets go', async () => {
    const { bridge, body, aim } = setup();
    bridge.commandStarted(act('c1', { hands: [GO], why: '行く' }));
    body.emit('minebotActStep', { index: 0, status: 'in_progress' });
    bridge.commandStarted(reflex('r1'));
    await flush();
    expect(aim()).not.toHaveProperty('dest');
    bridge.commandEnded(reflex('r1'), receipt('r1') as never);
    await flush();
    expect(aim().dest).toMatchObject({ x: 120, z: -30 });
    bridge.stop();
  });

  it('carries the world the body is in (another world for the mod to compare), and nothing for the pearls when the hunt has no goal', async () => {
    const { bridge, body, aim } = setup({ game: { dimension: 'the_nether' } });
    bridge.commandStarted(act('c1', { hands: [GO], why: '行く' }));
    body.emit('minebotActStep', { index: 0, status: 'in_progress' });
    await flush();
    expect(aim().dest.dimension).toBe('minecraft:the_nether');
    expect(aim()).not.toHaveProperty('progress');
    bridge.stop();
  });

  it('a hunt with a pearls goal counts the pearls in the pack; no count is sent without a goal and without hands', async () => {
    const { bridge, body, aim } = setup({ inventory: { items: () => [{ name: 'ender_pearl', count: 4 }] } });
    bridge.commandStarted(act('c1', { hands: [{ do: 'fight', target: 'enderman', pearls: 12, seconds: 300 }], why: 'パールを集める' }));
    body.emit('minebotActStep', { index: 0, status: 'in_progress' });
    await flush();
    expect(aim().progress).toEqual({ done: 4, total: 12, unit: '個' });
    expect(aim()).not.toHaveProperty('dest');
    bridge.commandEnded(act('c1', {}), receipt('c1') as never);
    bridge.commandStarted(act('c2', { hands: [{ do: 'wait', seconds: 5 }], why: '待つ' }));
    await flush();
    expect(aim()).not.toHaveProperty('progress');
    bridge.stop();
  });
});
