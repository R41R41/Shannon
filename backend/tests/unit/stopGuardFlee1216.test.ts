import { readFileSync } from 'node:fs';
import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { STOP_GUARD_MS, fleeHealthLimit, fleeThreat, stopGuardActive } from '../../src/services/minebot/utils/floorReflexes.js';

// 12/16: a go stopped by stopIf at 10 m of hoglins, and the head's next hand came 12.6 s later; the body had no hand and was pushed off a ledge. After such a stop the flee it already has runs at any health, for a short time.
const hoglin = (at: Vec3) => ({ id: 2, name: 'hoglin', type: 'hostile', position: at, height: 1.4, width: 1.3964 });
const body = (extra: Record<string, unknown> = {}, health = 20): any => ({
  health, food: 20, game: { dimension: 'the_nether' }, entity: { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5), onGround: true },
  entities: { 2: hoglin(new Vec3(6.5, 64, 0.5)) }, registry: { entitiesByName: { hoglin: { type: 'hostile' } } }, inventory: { items: () => [] },
  blockAt: (p: Vec3) => (p.y < 64 ? { name: 'netherrack', boundingBox: 'block', position: p.floored() } : { name: 'air', boundingBox: 'empty', position: p.floored() }), ...extra,
});

describe('the flee after a stopIf stop for an enemy coming near', () => {
  it('at full health the flee does not run from a hoglin 6 m away; right after such a stop it does', () => {
    expect(fleeThreat(body())).toBeNull();
    const stopped = body({ stopGuardAt: Date.now() - 1000 });
    expect(stopGuardActive(stopped)).toBe(true);
    expect(fleeHealthLimit(stopped)).toBe(20);
    expect(fleeThreat(stopped)?.nearest).toBeGreaterThan(5);
  });
  it('it is over after STOP_GUARD_MS, and when the head\'s next act clears the mark', () => {
    expect(stopGuardActive(body({ stopGuardAt: Date.now() - STOP_GUARD_MS - 1 }))).toBe(false);
    expect(fleeThreat(body({ stopGuardAt: Date.now() - STOP_GUARD_MS - 1 }))).toBeNull();
    expect(fleeThreat(body({ stopGuardAt: undefined }))).toBeNull();
  });
  it('act.ts sets the mark at a stopIf stop for an enemy, and clears it when a hand begins', () => {
    const source = readFileSync(new URL('../../src/services/minebot/instantSkills/act.ts', import.meta.url), 'utf8');
    expect(source).toContain("if (code === 'stop_if_hostile') (bot as { stopGuardAt?: number }).stopGuardAt = Date.now();");
    expect(source).toContain('(bot as { stopGuardAt?: number }).stopGuardAt = undefined;');
  });
});
