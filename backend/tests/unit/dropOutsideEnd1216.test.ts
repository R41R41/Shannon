import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { EventEmitter } from 'node:events';
import { go } from '../../src/services/minebot/utils/primitives/go.js';
import { fallIsDangerous } from '../../src/services/minebot/utils/edgeGuard.js';

// 12/16: a go's maxDrop above 10 was kept for the End. Outside it (the Nether bridge that ran out of blocks) the drop is let by its damage alone.
function body(dimension: string, health: number) {
  return Object.assign(new EventEmitter(), {
    game: { dimension }, health, food: 20, heldItem: null,
    entity: { id: 1, position: new Vec3(0.5, 104, 0.5), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: {},
    inventory: { items: () => [], slots: [] }, quickBarSlot: 0,
    blockAt: (p: Vec3) => ({ name: p.y < 104 ? 'netherrack' : 'air', boundingBox: p.y < 104 ? 'block' : 'empty', position: p.floored(), shapes: p.y < 104 ? [[0, 0, 0, 1, 1, 1]] : [] }),
  }) as any;
}
const goAsking = (maxDrop: number) => ({ to: { x: 3, y: 64, z: 0 }, maxDrop, seconds: 5 });

describe('a go with maxDrop above 10 outside the End', () => {
  it('the edge guard lets a 13 fall at health 20 (damage 10, 10 left) and holds a 24 fall (damage 21)', () => {
    expect(fallIsDangerous(13, 20, 14, false)).toBe(false);
    expect(fallIsDangerous(24, 20, 25, false)).toBe(true);
  });
  it('the End water-clutch allowance is not counted on outside the End: a 40 fall at health 20 is held with clutch false, let with it', () => {
    expect(fallIsDangerous(40, 20, 41, true)).toBe(false);
    expect(fallIsDangerous(40, 20, 41, false)).toBe(true);
  });
  it('a go with maxDrop 13 at health 20 in the Nether is not stopped for the drop', async () => {
    const outcome = await go({ bot: body('minecraft:the_nether', 20), deadline: Date.now() + 200, stop: new AbortController().signal } as any, goAsking(13) as any).catch(() => ({ reason: 'threw', text: '' }));
    expect(outcome.reason).not.toBe('drop_not_ready');
  });
  it('a go with maxDrop 24 at health 20 in the Nether says how far it falls, the damage and the health left', async () => {
    const outcome = await go({ bot: body('minecraft:the_nether', 20) } as any, goAsking(24) as any);
    expect(outcome.reason).toBe('drop_not_ready');
    for (const part of ['24 段', '被害 21', '体力 20 では足りず尽きる', '15 段まで']) expect(outcome.text).toContain(part);
  });
  it('the Overworld is the same as the Nether', async () => {
    const outcome = await go({ bot: body('minecraft:overworld', 12) } as any, goAsking(13) as any);
    expect(outcome.reason).toBe('drop_not_ready');
    expect(outcome.text).toContain('体力 12 から 2');
    expect(outcome.text).toContain('10 段まで');
  });
});
