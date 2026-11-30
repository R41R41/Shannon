import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The walk to a group is scripted (3 s of the fake clock each); the hunt around it is the real one. `left` is how many groups there are still to go to.
const script = vi.hoisted(() => ({ left: 0, walks: 0, answer: (_n: number): { moved: boolean; useless?: boolean; trapped?: boolean } => ({ moved: false, useless: true }) }));
vi.mock('../../src/services/minebot/utils/huntEndermanMove.js', async (importOriginal: any) => ({
  ...(await importOriginal()),
  moveTarget: () => (script.left > 0 ? { x: 90.5, y: 64, z: 0.5, n: 3, d: 90 } : null),
  moveToGroup: async () => {
    const n = script.walks++;
    script.left--;
    await new Promise(resolve => setTimeout(resolve, 3_000));
    return { ...script.answer(n), words: `歩き ${n + 1}` };
  },
}));

import { fight } from '../../src/services/minebot/utils/primitives/fight.js';

// Made-up places only. The one enderman stands behind a wall (its eyes are never in sight), as in fightRoofWatch.
const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
function body() {
  const blocks: Record<string, string> = {};
  for (let y = 64; y <= 69; y++) for (let z = -14; z <= 14; z++) blocks[`6,${y},${z}`] = 'warped_stem';
  return Object.assign(new EventEmitter(), {
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5), height: 1.8, yaw: 0, pitch: 0, onGround: true },
    registry, health: 20, food: 20, game: { dimension: 'the_nether' },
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
/** The seconds the hunt took, on the fake clock. */
async function hunt(): Promise<number> {
  const began = Date.now();
  let endedAt = 0;
  const running = fight(ctx(body()) as any, { target: 'enderman', seconds: 90, pearls: 2 } as any).then(out => { endedAt = Date.now(); return out; });
  await vi.advanceTimersByTimeAsync(100_000);
  await running;
  return (endedAt - began) / 1000;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); script.left = 0; script.walks = 0; script.answer = () => ({ moved: false, useless: true }); });
afterEach(() => { vi.useRealTimers(); });

// 11/30 (run 8a, third try): a walk of about 3 s that found no way, then 8 s of waiting where it stood, over and over.
describe('the watch after a walk to a group', () => {
  it('three groups there is no way to: on to the next at once, and one watch after the last of them', async () => {
    script.left = 3;
    const seconds = await hunt();
    expect(script.walks).toBe(3);
    // 3 walks of 3 s and one watch of 8 s (three watches would be 33 s)
    expect(seconds).toBeGreaterThanOrEqual(16);
    expect(seconds).toBeLessThanOrEqual(22);
  });
  it('a group walked to is watched for at, as before', async () => {
    script.left = 2;
    script.answer = () => ({ moved: true, useless: false });
    const seconds = await hunt();
    expect(script.walks).toBe(2);
    expect(seconds).toBeGreaterThanOrEqual(21);
  });
  it('a walk that says nothing of the group (the time ran out) is followed by the watch too', async () => {
    script.left = 2;
    script.answer = () => ({ moved: false });
    const seconds = await hunt();
    expect(script.walks).toBe(2);
    expect(seconds).toBeGreaterThanOrEqual(21);
  });
  // 11/30, run 8a, fifth try: the body stood in a hollow it could not walk out of, so every group was out of reach, and each one was walked to in turn (and marked).
  it('a walk that went nowhere from a closed pocket of floor: no other group is walked to in this hand, and the watch goes as it did', async () => {
    script.left = 3;
    script.answer = () => ({ moved: false, useless: false, trapped: true });
    const seconds = await hunt();
    expect(script.walks).toBe(1);
    // one walk of 3 s and the watch of 8 s
    expect(seconds).toBeGreaterThanOrEqual(10);
    expect(seconds).toBeLessThanOrEqual(14);
  });
  it('no more than six walks in one hand, however many groups there are', async () => {
    script.left = 50;
    await hunt();
    expect(script.walks).toBe(6);
  });
});
