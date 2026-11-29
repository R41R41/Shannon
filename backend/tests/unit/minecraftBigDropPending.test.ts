import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { createMotorPort } from '../../src/services/minebot/execution/ActionExecution.js';
import { dragonHazards } from '../../src/services/minebot/utils/dragonDanger.js';
import { bigDropReadiness } from '../../src/services/minebot/utils/fallClutch.js';

// Review of keys (11/30), light 1: the big drop's readiness is asked through the action's motor port. Since the dragon's memory is kept on the body, a cloud that a
// fireball gone from sight is about to lay (`pending`) is seen there too; it is not on the ground yet and must not hold the drop.
function endBody() {
  const bot: any = Object.assign(new EventEmitter(), {
    game: { dimension: 'minecraft:the_end' }, health: 20, food: 20, heldItem: { name: 'water_bucket' },
    entity: { id: 1, position: new Vec3(3.5, 64, 0.5), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: {} as Record<string, any>,
    registry: { entitiesByName: { area_effect_cloud: { metadataKeys: ['radius', 'particle'] } } },
    inventory: { items: () => [{ name: 'water_bucket', slot: 36, count: 1 }], slots: [] },
    blockAt: (p: Vec3) => { const name = p.y < 64 ? 'end_stone' : 'air'; return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }; },
  });
  return bot;
}
const hazardsOf = (who: any) => () => dragonHazards(who, { now: Date.now() });
const landFireball = (bot: any) => {
  bot.entities[77] = { id: 77, name: 'dragon_fireball', position: new Vec3(6.5, 75, 0.5), velocity: new Vec3(0, -0.5, 0), metadata: [] };
  dragonHazards(bot, { now: Date.now() });        // the reflex sees the ball fall
  delete bot.entities[77];                         // gone from sight: its cloud is not among the entities yet
};

describe('the big drop readiness through a motor port', () => {
  it('a cloud still to come (pending) does not hold the drop; the count of every hazard would have', () => {
    const bot = endBody(); landFireball(bot);
    const port = createMotorPort(bot);
    const seen = dragonHazards(port, { now: Date.now() });
    expect(seen.some(hazard => hazard.kind === 'breath' && hazard.pending)).toBe(true);
    expect(bigDropReadiness(port, hazardsOf(port))).toEqual({ ok: true, missing: [] });
    expect(bigDropReadiness(port, () => seen.length).ok).toBe(false);
  });
  it('a cloud that lies under the body still holds it, and so does a ball on its way to it', () => {
    const bot = endBody();
    bot.entities[7] = { id: 7, name: 'area_effect_cloud', position: new Vec3(3.5, 64, 0.5), metadata: [7, { type: 'dragon_breath' }] };
    const port = createMotorPort(bot);
    const held = bigDropReadiness(port, hazardsOf(port));
    expect(held.ok).toBe(false);
    expect(held.missing.join('')).toContain('竜の火の玉');
    delete bot.entities[7];
    bot.entities[78] = { id: 78, name: 'dragon_fireball', position: new Vec3(3.5, 70, 0.5), velocity: new Vec3(0, -0.5, 0), metadata: [] };
    expect(bigDropReadiness(port, hazardsOf(port)).ok).toBe(false);
  });
  it('a plain count is read as before', () => {
    const bot = endBody();
    expect(bigDropReadiness(bot, () => 0).ok).toBe(true);
    expect(bigDropReadiness(bot, () => 2).ok).toBe(false);
  });
});
