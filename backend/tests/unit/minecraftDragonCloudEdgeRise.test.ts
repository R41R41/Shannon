import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as danger from '../../src/services/minebot/utils/dragonDanger.js';
import { installFloorReflexes, runDragonRetreat } from '../../src/services/minebot/utils/floorReflexes.js';
import { floorConfig } from '../../src/services/minebot/utils/floorConfig.js';
import { pillarUp } from '../../src/services/minebot/utils/primitives/pillarUp.js';

vi.mock('../../src/services/minebot/utils/primitives/pillarUp.js', () => ({ pillarUp: vi.fn(async () => ({ ok: true, text: 'ok' })) }));
afterEach(() => { vi.restoreAllMocks(); });

const realHazards = danger.dragonHazards;
const block = (name: string, position: Vec3) => ({ name, position, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] });
/**
 * Run 24's dip, with made-up coordinates: the body stands on a plateau (floor top y=65) at (0,0); south of it is a two-cell dip (x=0, z=1..2, floor top y=64) whose far wall is a step higher again.
 * The cloud lies on the body and its centre is north of it, so "straight away from the centre" is south, into the dip. Level plateau lies to the east and west.
 * With `boxed` the plateau around the body is walls three high: no walk, only the rise.
 */
function fixture(boxed: boolean) {
  let yaw = 0;
  const keys: Array<[string, boolean]> = [];
  const top = (x: number, z: number) => x === 0 && z === 0 ? 65 : x === 0 && (z === 1 || z === 2) ? 64 : boxed ? 67 : 65;
  const bot: any = Object.assign(new EventEmitter(), {
    game: { dimension: 'minecraft:the_end' }, health: 20, food: 20,
    entity: { id: 1, position: new Vec3(0.5, 65, 0.5), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: {},
    registry: { entitiesByName: { area_effect_cloud: { metadataKeys: ['radius', 'particle'] } } },
    inventory: { items: () => [{ name: 'obsidian', type: 1, count: 3 }], slots: [] },
    blockAt: (p: Vec3) => block(p.y < top(p.x, p.z) ? 'end_stone' : 'air', p),
    look: vi.fn((y: number) => { yaw = y; }),
    setControlState: vi.fn((key: string, value: boolean) => {
      keys.push([key, value]);
      if (key === 'forward' && value) {
        const next = bot.entity.position.offset(-Math.sin(yaw) * 0.6, 0, -Math.cos(yaw) * 0.6);
        // The body walks on the floor it meets: a step higher is a wall (no jump), a step lower is a drop.
        const floor = top(Math.floor(next.x), Math.floor(next.z));
        if (floor - bot.entity.position.y <= 0.6) bot.entity.position = new Vec3(next.x, floor, next.z);
      }
    }),
    clearControlStates: vi.fn(), equip: vi.fn(async () => undefined), consume: vi.fn(async () => undefined),
  });
  bot.entities[20] = { id: 20, name: 'area_effect_cloud', position: new Vec3(0.5, 65, -2.5), metadata: [7, { type: 'dragon_breath' }] };
  return { bot, keys };
}

describe('a walk in a cloud must reach the cloud edge, else the rise', () => {
  it('without the edge check the ordinary walk goes into the dip and is blocked (the old behaviour is kept)', async () => {
    const f = fixture(false);
    const done = await runDragonRetreat(f.bot, f.bot, 1);
    expect(done.ended).toBe('blocked');
  });

  it('with the edge check, takes the lane to the east that reaches the cloud edge', async () => {
    const f = fixture(false);
    const done = await runDragonRetreat(f.bot, f.bot, 1, true);
    expect([done.ended, f.bot.entity.position.x, f.bot.entity.position.y, f.bot.entity.position.z, done.moved].join(' ')).toBe('x');
    expect(f.bot.entity.position.x).toBeGreaterThan(6);
    expect(realHazards(f.bot).some(h => h.kind === 'breath')).toBe(false);
    expect(f.keys.filter(([k, v]) => (k === 'jump' || k === 'sprint') && v)).toEqual([]);
  });

  it('with no lane, the reflex rises at once (a short wait for the place) instead of shuffling in the cloud', async () => {
    vi.mocked(pillarUp).mockClear();
    const f = fixture(true);
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    f.bot.emit('physicsTick');
    const end = Date.now() + 3000;
    while (!vi.mocked(pillarUp).mock.calls.length && Date.now() < end) { f.bot.emit('physicsTick'); await new Promise(resolve => setTimeout(resolve, 10)); }
    expect(pillarUp).toHaveBeenCalled();
    expect(vi.mocked(pillarUp).mock.calls[0][1]).toMatchObject({ n: 1, placeTimeoutMs: 350 });
  });
});
