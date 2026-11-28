import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import { NativeGoalEvidence } from '../../src/services/minebot/integration/commonFca/goalEvidence.js';
import { ModSession } from '../../src/services/minebot/utils/dragonBedMod.js';

// Run 27 (11/29): the dragonbed MOD's beds, laid and woken as the body's own action, killed the dragon; they pass neither activateBlock nor
// the bed-use watch, so the body never counted a blow of its own and the head waited for boss.verified that never came.
const context = { scopeKey: 'owner', taskId: 'dragon-task', taskRevision: 1, bodyId: 'minecraft:home', sessionId: 'session1', generation: 1,
  goal: 'エンダードラゴンを倒して', completionCondition: 'native proof' };
function fixture() {
  let now = Date.parse('2026-11-29T05:00:00Z');
  const target = { id: 17, name: 'ender_dragon', uuid: 'dragon-one', position: new Vec3(1, 65, 0) };
  const bot: any = Object.assign(new EventEmitter(), { entity: { id: 1, position: new Vec3(0, 65, 0), yaw: 0, pitch: 0, onGround: true },
    entities: { 17: target }, game: { dimension: 'minecraft:the_end' }, health: 20, food: 20, oxygenLevel: 20, controlState: {},
    inventory: { items: () => [] }, attack: vi.fn(), activateBlock: vi.fn(), _client: new EventEmitter(), clearControlStates: vi.fn(),
    instantSkills: { getSkills: () => [] } });
  const evidence = new NativeGoalEvidence(bot, () => now);
  const mod = new ModSession(bot);
  const command = (): any => ({ id: 'reserve-one', context, connectionId: 'connection1', deadlineAt: new Date(now + 600_000).toISOString() });
  return { bot, target, evidence, mod, command, advance: (ms: number) => { now += ms; } };
}
const line = (ev: string, id: number, d: Record<string, unknown>) => `[dragonbed] ${JSON.stringify({ ev, id, d })}`;

describe('the MOD\'s bed is the body\'s own blow on the dragon', () => {
  it('a bed line of the body\'s own booking that hurt the dragon, then the death: verified', () => {
    const f = fixture(); f.evidence.begin(f.command());
    f.bot.emit('messagestr', line('reserved', 4, { count: 3 }), 'system');
    f.bot.emit('messagestr', line('bed', 4, { n: 1, dragonDamage: 30.6, playerDamage: 4.8 }), 'system');
    f.advance(4_000); f.bot.emit('entityDead', f.target);
    expect(f.evidence.snapshot().boss).toMatchObject({ verified: true, witness: { via: ['explosion'] } });
    f.mod.dispose(); f.evidence.dispose();
  });

  it('a player saying a MOD line, a bed that missed, and another booking\'s bed are not the body\'s blow', () => {
    for (const [said, position] of [
      [line('bed', 4, { n: 1, dragonDamage: 30 }), 'chat'],
      [line('bed', 4, { n: 1, dragonDamage: 0 }), 'system'],
      [line('bed', 9, { n: 1, dragonDamage: 30 }), 'system'],
    ] as const) {
      const f = fixture(); f.evidence.begin(f.command());
      f.bot.emit('messagestr', line('reserved', 4, { count: 3 }), 'system');
      f.bot.emit('messagestr', said, position);
      f.advance(1_000); f.bot.emit('entityDead', f.target);
      expect(f.evidence.snapshot().boss.verified).toBe(false);
      f.mod.dispose(); f.evidence.dispose();
    }
  });

  it('stops hearing once disposed', () => {
    const f = fixture(); f.evidence.begin(f.command()); f.evidence.dispose();
    f.bot.emit('messagestr', line('reserved', 4, { count: 3 }), 'system');
    f.bot.emit('messagestr', line('bed', 4, { n: 1, dragonDamage: 30 }), 'system');
    f.bot.emit('entityDead', f.target);
    expect(f.evidence.snapshot().boss.verified).toBe(false);
    f.mod.dispose();
  });
});
