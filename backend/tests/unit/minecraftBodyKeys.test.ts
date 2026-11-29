import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { BodyMap, BodySet, motorHosts, nativeActionHost } from '../../src/services/minebot/execution/motorHosts.js';
import { createMotorPort, nativeActionHost as nativeFromExecution } from '../../src/services/minebot/execution/ActionExecution.js';
import { installLife, lifeOf } from '../../src/services/minebot/utils/life.js';
import { installHitRecord, takeOwnBedBlastDamage } from '../../src/services/minebot/utils/hitRecord.js';
import { ModSession } from '../../src/services/minebot/utils/dragonBedMod.js';
import { installRespawnTracker, settleAfterRespawn, sinceRespawnMs } from '../../src/services/minebot/utils/respawnSettle.js';
import { dugCellName, noteDugCell } from '../../src/services/minebot/utils/primitives/dugCells.js';
import { chargeTargetOf, dragonHazards, noteDragon, pendingCloudZones } from '../../src/services/minebot/utils/dragonDanger.js';
import { phaseSeconds } from '../../src/services/minebot/utils/dragonState.js';
import { installPackTap, trackPack } from '../../src/services/minebot/utils/packEvents.js';
import { waterDigWords } from '../../src/services/minebot/utils/waterDigWords.js';
import { blackBoxOf, installBlackBox } from '../../src/services/minebot/utils/blackbox.js';
import { bedBurstWorld } from '../../src/services/minebot/utils/bedBurstRuntime.js';
import { use } from '../../src/services/minebot/utils/primitives/use.js';
import { makeHandsSim } from '../helpers/handsSim.js';

/**
 * 11/29 filming: every skill run makes a new motor port (`createMotorPort`), so a WeakMap keyed by the port forgot everything by the next action (the furnaces and tables
 * laid in one action were never taken back by the next). A memory that lives longer than one action is keyed by the native body (BodyMap). Each test here writes through
 * one port (or the body) and reads through another port made from the same body, the way two consecutive actions do. Tests that built the body themselves and gave it
 * to the code natively could not see this.
 */
const dirs: string[] = [];
const temp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bodykeys-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

/** A body, and two ports made from it as two actions do (a third is made by `again()`). */
const portsOf = <T extends object>(bot: T) => ({ first: createMotorPort(bot), second: createMotorPort(bot), again: () => createMotorPort(bot) });
const plainBot = () => Object.assign(new EventEmitter(), { health: 20, food: 20, entities: {} as Record<string, any>, game: { dimension: 'minecraft:overworld' } }) as any;

describe('the container', () => {
  it('turns a port into its body, and leaves a body alone', () => {
    const bot = plainBot(), port = createMotorPort(bot);
    expect(port).not.toBe(bot);
    expect(nativeActionHost(port)).toBe(bot);
    expect(nativeActionHost(bot)).toBe(bot);
    expect(nativeFromExecution).toBe(nativeActionHost);
    expect(motorHosts.get(port)).toBe(bot);
  });

  it('BodyMap and BodySet read the same entry from the body and from any port, and keep bodies apart', () => {
    const bot = plainBot(), other = plainBot(), { first, second } = portsOf(bot);
    const map = new BodyMap<number>(), set = new BodySet();
    map.set(first, 4); set.add(first);
    expect(map.get(second)).toBe(4); expect(map.get(bot)).toBe(4); expect(map.has(second)).toBe(true);
    expect(set.has(second)).toBe(true); expect(set.has(bot)).toBe(true);
    expect(map.get(other)).toBeUndefined(); expect(map.get(createMotorPort(other))).toBeUndefined(); expect(set.has(other)).toBe(false);
    map.set(bot, 9);
    expect(map.get(first)).toBe(9);
    expect(map.delete(second)).toBe(true); expect(map.get(bot)).toBeUndefined();
    expect(set.delete(first)).toBe(true); expect(set.has(bot)).toBe(false);
  });
});

describe('7. the life keeper (lifeOf)', () => {
  const keeperOf = (bot: any) => installLife(bot, { file: path.join(temp(), 'life.json'), key: () => 'body-a' });

  it('is found from every port, whoever installed it', () => {
    const bot = plainBot(), { first, second } = portsOf(bot);
    expect(lifeOf(first)).toBeNull();
    const keeper = keeperOf(bot);
    expect(lifeOf(first)).toBe(keeper); expect(lifeOf(second)).toBe(keeper); expect(lifeOf(bot)).toBe(keeper);
    expect(installLife(first)).toBe(keeper);
    const early = plainBot(), earlyKeeper = keeperOf(createMotorPort(early));
    expect(lifeOf(early)).toBe(earlyKeeper);
  });

  it('does not mix two bodies, and reads the new number after a death through a port made after it', () => {
    const bot = plainBot(), other = plainBot();
    const keeper = keeperOf(bot); installLife(other, { file: path.join(temp(), 'life.json'), key: () => 'body-b' });
    const before = lifeOf(createMotorPort(bot))!.number;
    bot.emit('death');
    expect(lifeOf(createMotorPort(bot))!.number).toBe(before + 1);
    expect(lifeOf(createMotorPort(other))).not.toBe(keeper);
    expect(lifeOf(createMotorPort(other))!.number).toBe(before);
  });
});

describe('1. the hit record: the body\'s own bed blast is taken off once, whoever asks', () => {
  const line = (ev: string, id: number, d: Record<string, unknown>) => `[dragonbed] ${JSON.stringify({ ev, id, d })}`;
  function body(clock: { t: number }) {
    const client = new EventEmitter();
    const bot: any = Object.assign(new EventEmitter(), {
      entity: { id: 7, position: new Vec3(0.5, 65, 0.5), metadata: [0], effects: {} },
      blockAt: () => ({ name: 'air' }), food: 20, oxygenLevel: 20, health: 20, _client: client, entities: {} as Record<string, any>,
    });
    installHitRecord(bot, () => clock.t);
    const mod = new ModSession(bot);
    const hurt = (to: number) => { bot.health = to; bot.emit('health'); };
    const damageEvent = (cause = 0) => client.emit('damage_event', { entityId: 7, sourceCauseId: cause, sourceDirectId: cause });
    const blast = (damage: number) => bot.emit('messagestr', line('bed', 3, { n: 1, playerDamage: damage }));
    bot.emit('messagestr', line('reserved', 3, { count: 2 }));
    return { bot, client, mod, hurt, damageEvent, blast };
  }

  it('the MOD\'s line heard by the body is taken by a later action\'s port, once', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, blast, hurt, damageEvent } = body(clock);
    const { first, second } = portsOf(bot);
    blast(4.8);
    // the line alone is not taken (no fall of health is paired with it yet); the fall that follows pairs it
    expect(takeOwnBedBlastDamage(first)).toBe(0);
    damageEvent(); hurt(15.2);
    expect(takeOwnBedBlastDamage(first)).toBeCloseTo(4.8);
    expect(takeOwnBedBlastDamage(second)).toBe(0);
    expect(takeOwnBedBlastDamage(bot)).toBe(0);
  });

  it('a check that comes late (the event loop was held up) still takes the blast that was felt, once', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, hurt, damageEvent, blast } = body(clock);
    damageEvent(); hurt(15.2); clock.t += 40; blast(4.8);
    clock.t += 4_000;
    expect(takeOwnBedBlastDamage(createMotorPort(bot))).toBeCloseTo(4.8);
    expect(takeOwnBedBlastDamage(createMotorPort(bot))).toBe(0);
  });

  it('the MOD\'s line before the health update is paired with the fall, and a late check has it', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, hurt, damageEvent, blast } = body(clock);
    blast(4.8); clock.t += 60; damageEvent(); hurt(15.2);
    clock.t += 3_000;
    expect(takeOwnBedBlastDamage(createMotorPort(bot))).toBeCloseTo(4.8);
    expect(takeOwnBedBlastDamage(createMotorPort(bot))).toBe(0);
  });

  it('a blast that was never felt is not kept for ever', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, blast } = body(clock);
    blast(5);
    clock.t += 2_000;
    expect(takeOwnBedBlastDamage(createMotorPort(bot))).toBe(0);
  });

  it('takes off only the blast\'s share when a dragon\'s blow came with it (the blow stays counted)', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, hurt, damageEvent, blast } = body(clock);
    bot.entities = { 41: { name: 'ender_dragon' } };
    // 20 -> 12: the blast's 5 and the dragon's 3 in one health update
    damageEvent(); damageEvent(42); hurt(12); clock.t += 30; blast(5);
    const taken = takeOwnBedBlastDamage(createMotorPort(bot));
    expect(taken).toBeCloseTo(5);
    // the act's rule: highWater 20 - taken, never below the health now: the dragon's 3 stays in the fall that the stop counts
    expect(Math.max(12, 20 - taken) - 12).toBeCloseTo(3);
    expect(takeOwnBedBlastDamage(createMotorPort(bot))).toBe(0);
  });

  it('a blow with no blast at all is not taken off, and two blasts are two shares', () => {
    const clock = { t: 1_700_000_000_000 };
    const { bot, hurt, damageEvent, blast } = body(clock);
    damageEvent(); hurt(14);
    expect(takeOwnBedBlastDamage(createMotorPort(bot))).toBe(0);
    clock.t += 5_000; hurt(20);
    damageEvent(); hurt(15); clock.t += 20; blast(5);
    clock.t += 800;
    damageEvent(); hurt(10.5); clock.t += 20; blast(4.5);
    expect(takeOwnBedBlastDamage(createMotorPort(bot))).toBeCloseTo(9.5);
  });

  it('keeps two bodies apart', () => {
    const clock = { t: 1_700_000_000_000 };
    const one = body(clock), two = body(clock);
    one.blast(5); one.damageEvent(); one.hurt(15);
    two.damageEvent(); two.hurt(15);
    expect(takeOwnBedBlastDamage(createMotorPort(two.bot))).toBe(0);
    expect(takeOwnBedBlastDamage(createMotorPort(one.bot))).toBeCloseTo(5);
  });
});

describe('5. the respawn wait: kept on the body, and not made while something presses it', () => {
  const quick = { minAfterMs: 120, quietMs: 60, maxWaitMs: 600 };
  const body = () => {
    const bot: any = Object.assign(new EventEmitter(), { entity: { position: new Vec3(0, 64, 0), metadata: [0], isInLava: false }, entities: {} as Record<string, any>, oxygenLevel: 20 });
    installRespawnTracker(bot);
    return bot;
  };

  it('waits for a walk asked of a later action\'s port, and tells the time since the respawn', async () => {
    const bot = body(); bot.emit('respawn');
    const port = createMotorPort(bot);
    expect(sinceRespawnMs(port)).not.toBeNull();
    const waited = await settleAfterRespawn(port, quick);
    expect(waited).not.toBeNull();
    expect(waited!.waitedMs).toBeGreaterThanOrEqual(100);
    expect(await settleAfterRespawn(createMotorPort(plainBot()), quick)).toBeNull();
  });

  it('does not wait with a hostile within 12 m, nor with the body burning, in lava or short of breath', async () => {
    const press: Array<(bot: any) => void> = [
      bot => { bot.entities[5] = { id: 5, name: 'zombie', type: 'hostile', position: new Vec3(6, 64, 0) }; },
      bot => { bot.entity.metadata[0] = 1; },
      bot => { bot.entity.isInLava = true; },
      bot => { bot.oxygenLevel = 12; },
    ];
    for (const apply of press) {
      const bot = body(); bot.emit('respawn'); apply(bot);
      const started = Date.now();
      expect(await settleAfterRespawn(createMotorPort(bot), quick)).toBeNull();
      expect(Date.now() - started).toBeLessThan(80);
    }
  });

  it('waits when the hostile is far, and leaves the wait at once when something reaches the body in the middle of it', async () => {
    const far = body(); far.emit('respawn'); far.entities[5] = { id: 5, name: 'zombie', type: 'hostile', position: new Vec3(40, 64, 0) };
    expect(await settleAfterRespawn(createMotorPort(far), quick)).not.toBeNull();
    const bot = body(); bot.emit('respawn');
    setTimeout(() => { bot.entity.metadata[0] = 1; }, 60);
    const started = Date.now();
    const out = await settleAfterRespawn(createMotorPort(bot), { minAfterMs: 1_000, quietMs: 60, maxWaitMs: 3_000 });
    expect(out).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(600);
  });
});

describe('9. the cells this body dug', () => {
  it('a later action\'s hand is told "already dug" for the cell an earlier one took, and not after a death', () => {
    const bot = plainBot(), other = plainBot();
    installLife(bot, { file: path.join(temp(), 'life.json'), key: () => 'dug-a' });
    const { first, second } = portsOf(bot);
    noteDugCell(first, { x: 3, y: 60, z: 4 }, 'oak_log');
    expect(dugCellName(second, { x: 3, y: 60, z: 4 })).toBe('oak_log');
    expect(dugCellName(bot, { x: 3, y: 60, z: 4 })).toBe('oak_log');
    expect(dugCellName(createMotorPort(other), { x: 3, y: 60, z: 4 })).toBeNull();
    bot.emit('death');
    expect(dugCellName(createMotorPort(bot), { x: 3, y: 60, z: 4 })).toBeNull();
  });

  it('the same coordinates in another dimension are not the cell that was dug', () => {
    const bot: any = plainBot();
    bot.game = { dimension: 'minecraft:overworld' };
    noteDugCell(createMotorPort(bot), { x: 3, y: 60, z: 4 }, 'oak_log');
    expect(dugCellName(createMotorPort(bot), { x: 3, y: 60, z: 4 })).toBe('oak_log');
    bot.game.dimension = 'minecraft:the_nether';
    expect(dugCellName(createMotorPort(bot), { x: 3, y: 60, z: 4 })).toBeNull();
    bot.game.dimension = 'minecraft:overworld';
    expect(dugCellName(createMotorPort(bot), { x: 3, y: 60, z: 4 })).toBeNull();
  });
});

describe('10. 11. the dragon\'s history and the fireballs that landed', () => {
  /** The End as the stand-off tests see it (end stone to y 63, bedrock pillar at 0, 0 to y 67), a dragon at the perch, and a body on a shelf inside the landing box. */
  function endBody(phase: number, at = new Vec3(6.5, 66, 0.5)) {
    const dragon: any = { id: 24, name: 'ender_dragon', position: new Vec3(0.5, 68, 0.5), yaw: Math.PI / 2, metadata: [] as unknown[] };
    dragon.metadata[16] = phase;
    const solid = (p: Vec3) => (p.y < 64 || (p.y < 66 && p.y >= 64 && Math.abs(p.x) <= 20 && Math.abs(p.z) <= 20)) ? 'end_stone' : p.x === 0 && p.z === 0 && p.y >= 64 && p.y <= 67 ? 'bedrock' : 'air';
    const bot: any = Object.assign(new EventEmitter(), {
      game: { dimension: 'minecraft:the_end' }, health: 20, food: 20,
      entity: { id: 1, position: at, onGround: true, velocity: new Vec3(0, 0, 0) }, entities: { 24: dragon }, registry: { entitiesByName: {} },
      inventory: { items: () => [], slots: [] },
      blockAt: (p: Vec3) => { const name = solid(p); return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }; },
    });
    return { bot, dragon };
  }

  /** The landing approach of the stand-off tests, looked at by `who(step)`: the first second the body is told to leave the landing box. */
  const approach = (who: (bot: any, step: number) => any) => {
    const f = endBody(2);
    let told: number | null = null;
    for (let k = 0; k <= 120; k += 3) {
      const t = k / 20;
      f.dragon.position = new Vec3(0.87, 80 - Math.min(12, 4 * t), 70.5 - 12 * t);
      const found = dragonHazards(who(f.bot, k), { now: 20_000 + k * 50, flight: true }).find(h => h.kind === 'landing');
      if (found && told === null) told = t;
    }
    return told;
  };

  it('the landing warning comes at the same time when every look is through a new port (an action each) as through the body', () => {
    const viaBody = approach(bot => bot);
    expect(viaBody).not.toBeNull();
    expect(approach(bot => createMotorPort(bot))).toBe(viaBody);
    // the reflex looks through the body and a walk's check through ports, in turn
    expect(approach((bot, step) => step % 2 === 0 ? bot : createMotorPort(bot))).toBe(viaBody);
  });

  it('a charge noted by the reflex (body) is the target a walk\'s port reads; another body has none', () => {
    const f = endBody(8, new Vec3(30.5, 64, 0.5)), other = endBody(8);
    noteDragon(f.bot, 10_000);
    expect(chargeTargetOf(createMotorPort(f.bot))).toEqual({ x: 30.5, y: 64, z: 0.5 });
    expect(chargeTargetOf(createMotorPort(other.bot))).toBeNull();
    f.bot.entity.position = new Vec3(10.5, 64, 0.5);
    noteDragon(createMotorPort(f.bot), 10_100);
    expect(chargeTargetOf(f.bot)).toEqual({ x: 30.5, y: 64, z: 0.5 });
  });

  it('the time in a phase is counted across actions', () => {
    const f = endBody(6);
    expect(phaseSeconds(f.bot, f.dragon, 6, 1_000)).toBe(0);
    expect(phaseSeconds(createMotorPort(f.bot), f.dragon, 6, 3_500)).toBeCloseTo(2.5);
    expect(phaseSeconds(createMotorPort(f.bot), f.dragon, 6, 4_000)).toBeCloseTo(3);
  });

  it('a fireball the reflex saw land is still a cloud for a walk\'s port a moment later', () => {
    const f = endBody(0, new Vec3(3.5, 64, 0.5));
    f.bot.entities[77] = { id: 77, name: 'dragon_fireball', position: new Vec3(12.5, 75, 0.5), velocity: new Vec3(0, -0.5, 0), metadata: [] };
    expect(pendingCloudZones(createMotorPort(f.bot))).toHaveLength(1);
    dragonHazards(f.bot, { now: Date.now() });
    delete f.bot.entities[77];
    expect(pendingCloudZones(createMotorPort(f.bot))).toHaveLength(1);
    expect(pendingCloudZones(createMotorPort(endBody(0).bot))).toHaveLength(0);
  });
});

describe('14. what the reflexes did to the pack', () => {
  it("a meal a reflex ate in the middle of a hand is the reflex's, not the hand's, when the hand is told through a port", async () => {
    const items = [{ name: 'bread', count: 3 }, { name: 'stone', count: 5 }];
    const bot: any = Object.assign(new EventEmitter(), {
      inventory: { items: () => items.filter(item => item.count > 0) }, heldItem: { name: 'bread' },
      consume: async () => { items[0].count -= 1; },
    });
    installPackTap(bot);
    const hand = trackPack(createMotorPort(bot));
    await bot.consume();
    items[1].count -= 2;
    const told: Array<{ item: string; count: number; reason: string }> = [];
    hand.finish({ loss: 'placed' }, event => told.push(event as never));
    expect(told).toEqual([{ item: 'stone', count: -2, reason: 'placed' }]);
  });
});

describe('15. the words that count a repeat', () => {
  it('"the second time at the same place" is said when the second action says it', () => {
    const bot: any = Object.assign(new EventEmitter(), {
      entity: { position: new Vec3(2.5, 64, 2.5), isInWater: true }, oxygenLevel: 10,
      blockAt: () => ({ name: 'water' }),
    });
    const { first, second } = portsOf(bot);
    const one = waterDigWords(first, 'dig', '反射: 泳ぎ（呼吸）');
    const two = waterDigWords(second, 'dig', '反射: 泳ぎ（呼吸）');
    expect(one).not.toContain('回目');
    expect(two).toContain('同じ所で 2 回目');
    const elsewhere: any = Object.assign(new EventEmitter(), { entity: { position: new Vec3(2.5, 64, 2.5), isInWater: true }, oxygenLevel: 10, blockAt: () => ({ name: 'water' }) });
    expect(waterDigWords(createMotorPort(elsewhere), 'dig', '反射: 泳ぎ（呼吸）')).not.toContain('回目');
  });
});

describe('16. the black box and the bed-burst world', () => {
  it('a note made through a hand\'s port lands in the body\'s box', () => {
    const clock = { t: 1_000_000 };
    const bot: any = Object.assign(new EventEmitter(), {
      entity: { id: 1, position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, yaw: 0, pitch: 0 }, health: 20, food: 20,
      game: { dimension: 'overworld' }, controlState: {}, entities: {}, inventory: { slots: new Array(46).fill(null) }, heldItem: null,
      dig: async () => undefined, placeBlock: async () => undefined, attack: () => undefined,
      pathfinder: { getPathFromTo: function* () { yield { result: { status: 'success', visitedNodes: 1, time: 1, path: [] } }; } },
    });
    const box = installBlackBox(bot, temp(), () => clock.t);
    const port = createMotorPort(bot);
    expect(blackBoxOf(port)).toBe(box);
    blackBoxOf(createMotorPort(bot))?.note('place_hand_fixed', { from: 'empty', to: 'dirt' });
    expect(box.snapshot('x', 'y').events.some(event => event.k === 'place_hand_fixed')).toBe(true);
    expect(blackBoxOf(createMotorPort(plainBot()))).toBeNull();
  });

  it('one world per body however it is asked for (a probe asks through a port every action)', () => {
    const client: any = Object.assign(new EventEmitter(), { write: () => undefined });
    const bot: any = Object.assign(new EventEmitter(), { _client: client, entities: {}, game: { dimension: 'minecraft:the_end' } });
    const world = bedBurstWorld(bot);
    expect(bedBurstWorld(createMotorPort(bot))).toBe(world);
    expect(bedBurstWorld(createMotorPort(bot))).toBe(world);
    expect(client.listenerCount('entity_metadata')).toBe(1);
    world.stop();
    expect(bedBurstWorld(createMotorPort(bot))).not.toBe(world);
  });
});

describe('15. the bucket that could not fill: the count of "the same place" is kept across actions', () => {
  it('the second action that cannot fill at the same cell says it is the second time', async () => {
    // lava behind a wall of stone: the click along the look finds the wall first
    const wall = (x: number, y: number, z: number) => x >= 1 && x <= 2 && z === 0 && y >= 64 && y <= 66;
    const sim = makeHandsSim((x, y, z) => (y < 64 || wall(x, y, z) ? 'stone' : x === 3 && y === 64 && z === 0 ? 'lava' : null), { start: [0.5, 64, 0.5], items: [{ name: 'bucket', count: 1 }] });
    const ctxOf = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } });
    const at = { x: 3, y: 64, z: 0 };
    const one = await use(ctxOf(createMotorPort(sim.bot)), { item: 'bucket', at });
    const two = await use(ctxOf(createMotorPort(sim.bot)), { item: 'bucket', at });
    expect(one.ok, one.text).toBe(false);
    expect(one.text).not.toContain('同じ座標で');
    expect(two.ok, two.text).toBe(false);
    expect(two.text).toContain('同じ座標で 2 回目');
  }, 30_000);
});
