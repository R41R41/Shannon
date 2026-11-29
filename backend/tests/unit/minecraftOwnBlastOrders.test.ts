import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { createMotorPort } from '../../src/services/minebot/execution/ActionExecution.js';
import { installHitRecord, takeOwnBedBlastDamage } from '../../src/services/minebot/utils/hitRecord.js';
import { ModSession } from '../../src/services/minebot/utils/dragonBedMod.js';

// Review of keys (11/30), middle 1: the MOD's line and the health update arrive in either order, and the act's 100 ms check may fall between them.
// `stopsAt` follows the same arithmetic as the act's `hurtOrFall` (instantSkills/act.ts: highWater, the take of the own blast above
// OWN_BLAST_HP_FLOOR, the 4-health stop after HURT_GRACE_MS) with the check every 100 ms, and says when the act would stop (or null).
const line = (ev: string, d: Record<string, unknown>) => `[dragonbed] ${JSON.stringify({ ev, id: 3, d })}`;
const HP_FLOOR = 10, GRACE = 250;
type Ev = { t: number; do: 'row' | 'fall'; value: number };

function stopsAt(events: Ev[], until = 1_500, start = 20): { stop: number | null; taken: number[] } {
  const clock = { t: 1_700_000_000_000 };
  const client = new EventEmitter();
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 7, position: new Vec3(0.5, 65, 0.5), metadata: [0], effects: {} },
    blockAt: () => ({ name: 'air' }), food: 20, oxygenLevel: 20, health: start, _client: client, entities: {},
  });
  installHitRecord(bot, () => clock.t);
  new ModSession(bot);
  bot.emit('messagestr', line('reserved', { count: 3 }));
  const port = createMotorPort(bot);
  const t0 = clock.t;
  let highWater = start, hurtAt: number | null = null, stop: number | null = null;
  const taken: number[] = [];
  for (let step = 0; step <= until && stop === null; step += 5) {
    clock.t = t0 + step;
    for (const ev of events.filter(e => e.t === step)) {
      if (ev.do === 'row') bot.emit('messagestr', line('bed', { n: 1, playerDamage: ev.value }));
      else { client.emit('damage_event', { entityId: 7, sourceCauseId: 0, sourceDirectId: 0 }); bot.health = ev.value; bot.emit('health'); }
    }
    if (step % 100 !== 0) continue;
    const health = Number(bot.health);
    highWater = Math.max(highWater, health);
    const own = takeOwnBedBlastDamage(port);
    taken.push(own);
    if (own > 0 && health > HP_FLOOR) highWater = Math.max(health, highWater - own);
    if (highWater - health >= 4) { hurtAt ??= step; if (step - hurtAt >= GRACE) stop = step; } else hurtAt = null;
  }
  return { stop, taken };
}

describe('the own blast is taken off whatever order the line, the health update and the check come in', () => {
  it('line, check, fall: the check in between does not use the credit up', () => {
    expect(stopsAt([{ t: 95, do: 'row', value: 4.8 }, { t: 105, do: 'fall', value: 15.2 }]).stop).toBeNull();
  });
  it('line, fall, check', () => {
    expect(stopsAt([{ t: 30, do: 'row', value: 4.8 }, { t: 50, do: 'fall', value: 15.2 }]).stop).toBeNull();
  });
  it('fall, line, check', () => {
    expect(stopsAt([{ t: 30, do: 'fall', value: 15.2 }, { t: 50, do: 'row', value: 4.8 }]).stop).toBeNull();
  });
  it('fall, check, line: the line comes within the grace of the stop', () => {
    expect(stopsAt([{ t: 30, do: 'fall', value: 15.2 }, { t: 150, do: 'row', value: 4.8 }]).stop).toBeNull();
  });
  it('the line only, no fall comes: nothing is taken, and the credit is gone when its window is up', () => {
    const run = stopsAt([{ t: 0, do: 'row', value: 4.8 }, { t: 2_000, do: 'fall', value: 15.2 }], 3_000);
    expect(run.taken.every(own => own === 0)).toBe(true);
    // a blow that came after the window is a blow: the stale credit does not hide it
    expect(run.stop).not.toBeNull();
  });
  it('the blast and a dragon\'s blow in one health update: only the blast\'s share is taken off', () => {
    // 20 -> 11 = 4.8 of the blast + 4.2 of the dragon; 4.2 is a blow and stops the act
    const run = stopsAt([{ t: 30, do: 'fall', value: 11 }, { t: 50, do: 'row', value: 4.8 }]);
    expect(run.taken.reduce((a, b) => a + b, 0)).toBeCloseTo(4.8);
    expect(run.stop).not.toBeNull();
    // 20 -> 12.5 = 4.8 + 2.7: a blow under the stop is not counted
    expect(stopsAt([{ t: 30, do: 'fall', value: 12.5 }, { t: 50, do: 'row', value: 4.8 }]).stop).toBeNull();
  });
  it('a dragon\'s blow inside the credit window is paired with it, and never more than the credit is taken', () => {
    const run = stopsAt([{ t: 0, do: 'row', value: 4.8 }, { t: 700, do: 'fall', value: 15 }]);
    // the line's 1.5 s window still holds at 700 ms, so the fall is paired with it: the cost of the order-free pairing, capped at the credit
    expect(run.taken.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(4.8 + 1e-9);
  });
  it('two blasts in a row are two shares', () => {
    const run = stopsAt([
      { t: 30, do: 'row', value: 4.8 }, { t: 50, do: 'fall', value: 15.2 },
      { t: 805, do: 'row', value: 4.8 }, { t: 815, do: 'fall', value: 10.4 },
    ]);
    expect(run.stop).toBeNull();
    expect(run.taken.reduce((a, b) => a + b, 0)).toBeCloseTo(9.6);
  });
  it('is never taken off twice: a later drop of the same size stops the act', () => {
    const run = stopsAt([{ t: 30, do: 'row', value: 4.8 }, { t: 50, do: 'fall', value: 15.2 }, { t: 600, do: 'fall', value: 11 }]);
    expect(run.taken.filter(own => own > 0)).toHaveLength(1);
    expect(run.stop).not.toBeNull();
  });
});
