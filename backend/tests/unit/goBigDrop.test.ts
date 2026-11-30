import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { go, goProblem } from '../../src/services/minebot/utils/primitives/go.js';
import { bigDropReadiness } from '../../src/services/minebot/utils/fallClutch.js';
import { dragonHazards } from '../../src/services/minebot/utils/dragonDanger.js';
import { FLOOR_CARRY_PRIORITY, FLOOR_CLUTCH_PRIORITY, FLOOR_EAT_PRIORITY, FLOOR_FLEE_PRIORITY, FLOOR_RETREAT_PRIORITY, FLOOR_SCOOP_PRIORITY } from '../../src/services/minebot/utils/floorReflexes.js';

const bucket = { name: 'water_bucket', slot: 38, count: 1 };
function body(patch: Record<string, unknown> = {}) {
  const cloud: Record<number, unknown> = {};
  const bot: any = Object.assign(new EventEmitter(), {
    game: { dimension: 'minecraft:the_end' }, health: 20, food: 20, heldItem: null,
    entity: { id: 1, position: new Vec3(0.5, 104, 0.5), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: cloud,
    inventory: { items: () => [bucket], slots: [] }, quickBarSlot: 0,
    blockAt: (p: Vec3) => ({ name: p.y < 104 ? 'end_stone' : 'air', boundingBox: p.y < 104 ? 'block' : 'empty', position: p.floored(), shapes: p.y < 104 ? [[0, 0, 0, 1, 1, 1]] : [] }),
  }, patch);
  return bot;
}
const target = { to: { x: 3, y: 64, z: 0 }, maxDrop: 45 };

describe('go with maxDrop above 10: for the End with the water-bucket clutch ready, and says what is missing otherwise', () => {
  it('the hand check allows 70 and refuses 71', () => {
    expect(goProblem({ to: { x: 1, y: 1, z: 1 }, maxDrop: 70 })).toBeNull();
    expect(goProblem({ to: { x: 1, y: 1, z: 1 }, maxDrop: 71 })).toContain('maxDrop');
  });
  it('readiness: ready with the bucket in the hotbar, health 18 and no hazard', () => {
    expect(bigDropReadiness(body())).toEqual({ ok: true, missing: [] });
    expect(bigDropReadiness(body({ health: 18 })).ok).toBe(true);
  });
  it.each([
    ['no bucket', { inventory: { items: () => [], slots: [] } }, '持っていない'],
    ['the bucket in the pack', { inventory: { items: () => [{ ...bucket, slot: 12 }], slots: [] } }, '荷の中'],
    ['health 17', { health: 17 }, '体力'],
    ['the Overworld', { game: { dimension: 'minecraft:overworld' } }, 'エンド以外'],
    ['the Nether', { game: { dimension: 'minecraft:the_nether' } }, 'エンド以外'],
  ])('refuses with the missing condition and the three other ways (%s)', async (_label, patch, word) => {
    const bot = body(patch);
    const outcome = await go({ bot } as any, target as any);
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('drop_not_ready');
    expect(outcome.text).toContain(word);
    for (const way of ['掘って降りる', '足場を逆にたどる', '待つ']) expect(outcome.text).toContain(way);
  });
  it('a dragon hazard on the body (a breath cloud lying under it) refuses it', async () => {
    const bot = body();
    bot.entities[7] = { id: 7, name: 'area_effect_cloud', position: new Vec3(0.5, 104, 0.5), metadata: [7, { type: 'dragon_breath' }] };
    bot.registry = { entitiesByName: { area_effect_cloud: { metadataKeys: ['radius', 'particle'] } } };
    const outcome = await go({ bot } as any, target as any);
    expect(outcome.reason).toBe('drop_not_ready');
    expect(outcome.text).toContain('竜の火の玉');
  });
  it('a cloud still to come (a fireball that has just landed and gone from sight) does not refuse it', async () => {
    const bot = body();
    bot.registry = { entitiesByName: { area_effect_cloud: { metadataKeys: ['radius', 'particle'] } } };
    bot.entities[77] = { id: 77, name: 'dragon_fireball', position: new Vec3(4.5, 115, 0.5), velocity: new Vec3(0, -0.5, 0), metadata: [] };
    dragonHazards(bot);
    delete bot.entities[77];
    expect(dragonHazards(bot).some(hazard => hazard.kind === 'breath' && hazard.pending)).toBe(true);
    const outcome = await go({ bot, deadline: Date.now() + 200, stop: new AbortController().signal } as any, { ...target, seconds: 5 } as any).catch(() => ({ ok: false, reason: 'threw', text: '' }));
    expect(outcome.reason).not.toBe('drop_not_ready');
  });
  it('a plain go (maxDrop 10 or below) is not held by this check, in any dimension', async () => {
    const bot = body({ game: { dimension: 'minecraft:overworld' }, inventory: { items: () => [], slots: [] } });
    const outcome = await go({ bot, deadline: Date.now() + 200, stop: new AbortController().signal } as any, { to: { x: 3, y: 64, z: 0 }, maxDrop: 10, seconds: 5 } as any).catch(() => ({ ok: false, reason: 'threw', text: '' }));
    expect(outcome.reason).not.toBe('drop_not_ready');
  });
});

describe('the clutch holds the body over every other floor reflex while it falls', () => {
  it('its lease priority is above the dragon retreat, the flee and the rest (the retreat cannot take the motor from it)', () => {
    for (const other of [FLOOR_RETREAT_PRIORITY, FLOOR_FLEE_PRIORITY, FLOOR_EAT_PRIORITY, FLOOR_SCOOP_PRIORITY, FLOOR_CARRY_PRIORITY]) expect(FLOOR_CLUTCH_PRIORITY).toBeGreaterThan(other);
  });
});
