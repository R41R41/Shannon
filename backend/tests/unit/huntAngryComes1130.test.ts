import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 11/30 (run 8a, fourth and sixth tries): an angry one that was given up on stayed behind, the hunt walked to a group, and the angry one came to the body on a rim. The walk is scripted
// (it stops for the angry one on its n-th call), the rim step is scripted; the hunt around them is the real one.
const script = vi.hoisted(() => ({
  left: 0, walks: 0, rimSteps: 0, onRim: true, rimMoved: true, cameOn: 0, sightOn: -1, opts: [] as any[],
  came: () => ({ id: 7, distance: 8 }) as { id: number; distance: number } | null,
}));
vi.mock('../../src/services/minebot/utils/huntEndermanMove.js', async (importOriginal: any) => ({
  ...(await importOriginal()),
  moveTarget: () => (script.left > 0 ? { x: 90.5, y: 64, z: 0.5, n: 3, d: 90 } : null),
  moveToGroup: async (_ctx: unknown, _group: unknown, options: any) => {
    const n = script.walks++;
    script.opts.push(options);
    script.left--;
    await new Promise(resolve => setTimeout(resolve, 3_000));
    if (n === script.sightOn) return { moved: true, sighted: { id: 7, distance: 30 }, words: '#7 の目が見える所まで歩いた' };
    const near = n === script.cameOn ? script.came() : null;
    return near ? { moved: false, angry: near, words: `怒った #${near.id} が来たので止めた` } : { moved: false, useless: true, words: `歩き ${n + 1}` };
  },
  stepOffRim: async () => { script.rimSteps++; return script.onRim ? { onRim: true, moved: script.rimMoved, words: script.rimMoved ? '縁の隣から退いた' : '動かず反射に任せた' } : { onRim: false, moved: false, words: '' }; },
}));

import { fight } from '../../src/services/minebot/utils/primitives/fight.js';

const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
function body(health = 20) {
  const blocks: Record<string, string> = {};
  for (let y = 64; y <= 69; y++) for (let z = -14; z <= 14; z++) blocks[`6,${y},${z}`] = 'warped_stem';
  return Object.assign(new EventEmitter(), {
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5), height: 1.8, yaw: 0, pitch: 0, onGround: true },
    registry, health, food: 20, game: { dimension: 'the_nether' },
    entities: { 7: { id: 7, name: 'enderman', position: new Vec3(12.5, 64, 0.5), isValid: true, height: 2.9, width: 0.6, metadata: [0, null, false, false] } } as Record<number, any>,
    inventory: { items: () => [], slots: new Array(46).fill(null) },
    blockAt: (p: Vec3) => {
      const at = p.floored();
      const name = blocks[`${at.x},${at.y},${at.z}`] ?? (at.y < 64 ? 'warped_nylium' : 'air');
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', position: at };
    },
  }) as any;
}
const ctx = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 300_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } });
async function hunt(bot = body()) {
  const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 90, pearls: 2 } as any);
  await vi.advanceTimersByTimeAsync(100_000);
  return await running;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  script.left = 0; script.walks = 0; script.rimSteps = 0; script.onRim = true; script.rimMoved = true; script.cameOn = 0; script.sightOn = -1; script.opts = [];
  script.came = () => ({ id: 7, distance: 8 });
});
afterEach(() => { vi.useRealTimers(); });

describe('the hunt when an angry one comes during a walk to a group', () => {
  it('it steps off the rim first, then the hunt fights the one that came (its stop is told with the way it came), and goes on with no group marked', async () => {
    script.left = 1;
    const out = await hunt();
    expect(script.walks).toBe(1);
    expect(script.rimSteps).toBe(1);
    expect(out.text).toContain('怒った #7 が来たので止めた');
    expect(out.text).toContain('縁の隣から退いた');
    expect(out.text).toContain('no_weapon');   // the fight that is started is the one at #7: this made-up body holds no blade, and that is how it ends
  });
  it('the body is on no rim: nothing is stepped, and the fight is still made', async () => {
    script.left = 1; script.onRim = false;
    const out = await hunt();
    expect(script.rimSteps).toBe(1);
    expect(out.text).not.toContain('退いた');
    expect(out.text).toContain('no_weapon');   // the fight that is started is the one at #7: this made-up body holds no blade, and that is how it ends
  });
  it('no safe stand to step to: the body stays and the reflexes have it; the words say so, and the fight is still the hunt\'s', async () => {
    script.left = 1; script.rimMoved = false;
    const out = await hunt();
    expect(out.text).toContain('動かず反射に任せた');
    expect(out.text).toContain('no_weapon');   // the fight that is started is the one at #7: this made-up body holds no blade, and that is how it ends
  });
  it('the health is under the hunt\'s limit: no fight is started for it (said), as no fight is after a reflex then', async () => {
    script.left = 1;
    const out = await hunt(body(8));
    expect(out.text).toContain('下限 12 未満なので、来た怒った相手とは戦い始めない');
  });
  it('a walk that did not meet one is as before (the walk goes on to the next group)', async () => {
    script.left = 2; script.cameOn = 99;
    await hunt();
    expect(script.walks).toBe(2);
    expect(script.rimSteps).toBe(0);
  });
});

describe('the hunt when a walk to a group ends where one is in sight', () => {
  it('the walk is given the endermen it may stop for (not one it has stopped for in this hand), and the body steps off a rim first', async () => {
    script.left = 2; script.sightOn = 0; script.cameOn = 99;
    const out = await hunt();
    expect(script.walks).toBeGreaterThanOrEqual(1);
    expect(script.rimSteps).toBeGreaterThanOrEqual(1);
    expect(out.text).toContain('#7 の目が見える所まで歩いた');
    expect(out.text).toContain('縁の隣から退いた');
    // the first walk may stop for #7 (a target of the hunt); the next one is not asked to stop for it again
    expect(typeof script.opts[0].targets).toBe('function');
    if (script.opts[1]) expect(script.opts[1].targets().map((e: any) => e.id)).not.toContain(7);
  });
  it('a walk is asked to stop for the endermen the pick may go for, and for none that is hidden or has been given up on', async () => {
    script.left = 1; script.cameOn = 99;
    await hunt();
    expect(script.opts[0].targets().map((e: any) => e.id)).toContain(7);
  });
});

describe('the endermen a walk to a group is given (review of 77a927e8)', () => {
  it('the endermen of the group at any distance from the body, and those of the pick; not one far from the group, nor one at a height the stare cannot use; and the hand range', async () => {
    script.left = 1; script.cameOn = 99;
    const bot = body();
    bot.entities[8] = { id: 8, name: 'enderman', position: new Vec3(100.5, 64, 4.5), isValid: true, height: 2.9, width: 0.6, metadata: [0, null, false, false] };
    bot.entities[9] = { id: 9, name: 'enderman', position: new Vec3(140.5, 64, 0.5), isValid: true, height: 2.9, width: 0.6, metadata: [0, null, false, false] };
    bot.entities[10] = { id: 10, name: 'enderman', position: new Vec3(95.5, 80, 0.5), isValid: true, height: 2.9, width: 0.6, metadata: [0, null, false, false] };
    await hunt(bot);
    const ids = script.opts[0].targets().map((e: any) => e.id);
    expect(ids).toContain(8);
    expect(ids).toContain(7);
    expect(ids).not.toContain(9);
    expect(ids).not.toContain(10);
    expect(script.opts[0].range).toBe(64);
  });
});
