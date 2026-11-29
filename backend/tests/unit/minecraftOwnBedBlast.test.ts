import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { installHitRecord, OWN_BED_BLAST, takeOwnBedBlastDamage } from '../../src/services/minebot/utils/hitRecord.js';
import { ModSession } from '../../src/services/minebot/utils/dragonBedMod.js';

// Run 27 (11/29): the MOD's blast of the body's own bed named no attacker, so the hit read `environment` and the body said something had
// hurt it; and the act's hurt stop ended three bookings on their first bed (20 → 15).
function body(clock: { t: number }) {
  const client = new EventEmitter();
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 7, position: new Vec3(0.5, 65, 0.5), metadata: [0], effects: {} },
    blockAt: () => ({ name: 'air' }), food: 20, oxygenLevel: 20, health: 20, _client: client, entities: {},
  });
  const record = installHitRecord(bot, () => clock.t);
  const mod = new ModSession(bot);
  return { bot, client, record, mod };
}
const line = (ev: string, id: number, d: Record<string, unknown>) => `[dragonbed] ${JSON.stringify({ ev, id, d })}`;

describe('the blast of the body\'s own bed', () => {
  it('relabels the unnamed hit that came just before the MOD\'s bed line', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, client, record } = body(clock);
    bot.emit('messagestr', line('reserved', 3, { count: 2 }));
    client.emit('damage_event', { entityId: 7, sourceCauseId: 0, sourceDirectId: 0 });
    clock.t += 40;
    bot.emit('messagestr', line('bed', 3, { n: 1, playerDamage: 4.8 }));
    expect(record.recent().map(hit => hit.attackerType)).toEqual([OWN_BED_BLAST]);
  });

  it('names a hit that comes after the bed line, and leaves a named attacker and an older hit alone', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, client, record } = body(clock);
    bot.entities = { 41: { name: 'ender_dragon' } };
    client.emit('damage_event', { entityId: 7, sourceCauseId: 0, sourceDirectId: 0 });
    clock.t += 5_000;
    bot.emit('messagestr', line('reserved', 3, { count: 2 }));
    bot.emit('messagestr', line('bed', 3, { n: 1, playerDamage: 4.8 }));
    clock.t += 30;
    client.emit('damage_event', { entityId: 7, sourceCauseId: 0, sourceDirectId: 0 });
    client.emit('damage_event', { entityId: 7, sourceCauseId: 42, sourceDirectId: 42 });
    expect(record.recent().map(hit => hit.attackerType)).toEqual(['environment', OWN_BED_BLAST, 'ender_dragon']);
  });

  it('a bed line of another booking is not the body\'s own', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, client, record } = body(clock);
    bot.emit('messagestr', line('reserved', 3, { count: 2 }));
    client.emit('damage_event', { entityId: 7, sourceCauseId: 0, sourceDirectId: 0 });
    bot.emit('messagestr', line('bed', 9, { n: 1, playerDamage: 4.8 }));
    expect(record.recent().map(hit => hit.attackerType)).toEqual(['environment']);
  });

  it('hands the act the blast\'s damage once, within the window', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot } = body(clock);
    bot.emit('messagestr', line('reserved', 3, { count: 2 }));
    bot.emit('messagestr', line('bed', 3, { n: 1, playerDamage: 4.8 }));
    expect(takeOwnBedBlastDamage(bot)).toBe(0);
    bot.health = 15.2; bot.emit('health');
    expect(takeOwnBedBlastDamage(bot)).toBeCloseTo(4.8);
    expect(takeOwnBedBlastDamage(bot)).toBe(0);
    bot.emit('messagestr', line('bed', 3, { n: 2, playerDamage: 5 }));
    clock.t += 2_000;
    expect(takeOwnBedBlastDamage(bot)).toBe(0);
  });
});
