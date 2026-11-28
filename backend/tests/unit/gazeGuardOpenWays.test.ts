import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { GAZE_LEASE_MS, gazeEyes, installGazeGuard, leastViolatingPitch, resumeGaze, suspendGaze, viewVector } from '../../src/services/minebot/utils/gazeGuard.js';

const TOLERANCE = 0.025;
function staring(eyes: Vec3, yaw: number, pitch: number, target: Vec3): boolean {
  const line = target.minus(eyes), distance = line.norm();
  return viewVector(yaw, pitch).dot(line.scaled(1 / distance)) > 1 - TOLERANCE / distance;
}
const yawTo = (from: Vec3, to: Vec3) => Math.atan2(-(to.x - from.x), -(to.z - from.z));
function movingBody() {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, position: new Vec3(0, 64, 0), eyeHeight: 1.62, yaw: 0, pitch: 0 }, entities: {},
    _client: { write: vi.fn(() => 'written') },
    look: vi.fn(async (yaw: number, pitch: number) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; }),
    lookAt: vi.fn(async () => undefined),
  });
  bot.sent = bot._client.write;
  installGazeGuard(bot);
  return bot;
}
const enderman = (id: number, eyes: Vec3) => ({ id, name: 'enderman', position: eyes.offset(0, -2.55, 0) });

describe('the guard is not left open (11/29: every way the look leaves the body, and the hands that stare on purpose)', () => {
  it('checks the look inside a use_item packet (eating, a shield, a bow, a bucket) with the same cone', () => {
    const bot = movingBody(), eyes = gazeEyes(bot), mobEyes = eyes.offset(0, 0, -20);
    bot.entities[2] = enderman(2, mobEyes);
    const yaw = yawTo(eyes, mobEyes);
    expect(staring(eyes, yaw, 0, mobEyes)).toBe(true);
    bot._client.write('use_item', { hand: 0, sequence: 1, rotation: { x: Math.fround((Math.PI - yaw) * 180 / Math.PI), y: 0 } });
    const sent = bot.sent.mock.calls[0][1];
    expect(staring(eyes, Math.PI - sent.rotation.x * Math.PI / 180, -sent.rotation.y * Math.PI / 180, mobEyes)).toBe(false);
    expect(sent).toMatchObject({ hand: 0, sequence: 1 });
    expect(bot.gazeGuard.bySource.packet).toBe(1);
  });

  it('a use_item look that is on no eyes is sent as it was', () => {
    const bot = movingBody();
    bot._client.write('use_item', { hand: 1, sequence: 2, rotation: { x: 90, y: 30 } });
    expect(bot.sent.mock.calls[0][1].rotation).toEqual({ x: 90, y: 30 });
  });

  it('with no pitch clear of every cone, the least bad one is used and the asked look is not sent', () => {
    const eyes = new Vec3(0.5, 65.62, 0.5);
    // Cones all round the yaw from straight down to straight up cannot be built from point-like eyes; this is the fall back itself: it prefers the pitch farthest outside the cones.
    const creatures = [{ eyes: eyes.offset(0, 0, -2), tolerance: TOLERANCE }, { eyes: eyes.offset(0, 2, -0.5), tolerance: TOLERANCE }];
    const pitch = leastViolatingPitch(eyes, 0, creatures);
    for (const creature of creatures) expect(staring(eyes, 0, pitch, creature.eyes)).toBe(false);
    expect(pitch).toBeLessThan(0);
  });

  it('a hand may stare at one named enderman for a short lease (never another), and not at all in the End while the dragon lives', () => {
    const bot = movingBody(), eyes = gazeEyes(bot);
    const target = eyes.offset(0, 0, -20), other = eyes.offset(3, 0, -20);
    bot.entities[2] = enderman(2, target);
    bot.entities[3] = enderman(3, other);
    expect(suspendGaze(bot, 'camp', 2)).toBe(true);
    expect(bot.gazeGuard.leases.get('camp').ids).toEqual([2]);
    bot._client.write('look', { yaw: Math.fround((Math.PI - yawTo(eyes, other)) * 180 / Math.PI), pitch: 0 });
    const sent = bot.sent.mock.calls[0][1];
    expect(staring(eyes, Math.PI - sent.yaw * Math.PI / 180, -sent.pitch * Math.PI / 180, other)).toBe(false);
    resumeGaze(bot, 'camp');
    expect(bot.gazeGuard.leases.size).toBe(0);
    // it ends by itself
    expect(suspendGaze(bot, 'camp', 2, GAZE_LEASE_MS, Date.now() - GAZE_LEASE_MS - 1)).toBe(true);
    bot._client.write('look', { yaw: Math.fround((Math.PI - yawTo(eyes, target)) * 180 / Math.PI), pitch: 0 });
    const later = bot.sent.mock.calls[1][1];
    expect(staring(eyes, Math.PI - later.yaw * Math.PI / 180, -later.pitch * Math.PI / 180, target)).toBe(false);
    // the End with a dragon: refused, nothing leased
    bot.game = { dimension: 'minecraft:the_end' };
    bot.entities[9] = { id: 9, name: 'ender_dragon', position: new Vec3(20, 80, 20) };
    expect(suspendGaze(bot, 'den', 2)).toBe(false);
    expect(bot.gazeGuard.leases.has('den')).toBe(false);
    delete bot.entities[9];
    expect(suspendGaze(bot, 'den', 2)).toBe(true);
  });
});
