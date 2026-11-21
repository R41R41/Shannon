import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { installEntitySyncRepair, pitchFromNotchian, yawFromNotchian } from '../../src/services/minebot/utils/entitySyncRepair.js';
import { gazeDirection, probeGaze } from '../../src/services/minebot/utils/probeTools.js';
import type { BlockReader } from '../../src/services/minebot/utils/localMap.js';

const require = createRequire(import.meta.url);
const conversions = require('mineflayer/lib/conversions.js') as { fromNotchianYaw(degrees: number): number; fromNotchianPitch(degrees: number): number };

type SyncPacket = { entityId: number; yaw: number; pitch: number };

/**
 * The order of a real login: the repair is installed when `createBot` returns, Mineflayer's plugins (its own sync handler: the packet's degrees go in as they are,
 * entities.js) load after that, and the first spawn comes last. `emit` is then the server's packet.
 */
function bodyWithMineflayersHandler() {
  const bot = Object.assign(new EventEmitter(), { entities: { 7: { yaw: 0, pitch: 0 } } as Record<number, { yaw: number; pitch: number }>, _client: new EventEmitter() });
  return {
    bot,
    entities: bot.entities,
    install() { installEntitySyncRepair(bot as never); },
    pluginsLoad() { bot._client.on('sync_entity_position', (packet: SyncPacket) => { bot.entities[packet.entityId]!.yaw = packet.yaw; bot.entities[packet.entityId]!.pitch = packet.pitch; }); },
    spawn() { bot.emit('spawn'); },
    emit: (packet: object) => bot._client.emit('sync_entity_position', packet),
  };
}
function loggedIn() { const body = bodyWithMineflayersHandler(); body.install(); body.pluginsLoad(); body.spawn(); return body; }

describe('the look of an entity after a position sync', () => {
  it('converts the same way Mineflayer converts a notchian look', () => {
    for (const [yaw, pitch] of [[0, 0], [120.9, 12.6], [-90, -45], [179, 89.9], [-179.5, -89.9], [450, 5]] as const) {
      expect(yawFromNotchian(yaw)).toBeCloseTo(conversions.fromNotchianYaw(yaw), 12);
      expect(pitchFromNotchian(pitch)).toBeCloseTo(conversions.fromNotchianPitch(pitch), 12);
    }
  });

  it('stores radians after Mineflayer stored the packet\'s degrees (the lab person who was only teleported: yaw 120.9, pitch 12.6 in F3)', () => {
    const bot = loggedIn();
    bot.emit({ entityId: 7, yaw: 120.9, pitch: 12.6 });
    expect(bot.entities[7]!.yaw).toBeCloseTo(conversions.fromNotchianYaw(120.9), 9);
    expect(bot.entities[7]!.pitch).toBeCloseTo(conversions.fromNotchianPitch(12.6), 9);
    expect(Math.abs(bot.entities[7]!.pitch)).toBeLessThan(Math.PI / 2);
  });

  it("runs after Mineflayer's handler although it was installed before it (a listener added at once would be overwritten)", () => {
    const body = bodyWithMineflayersHandler();
    body.install();
    body.pluginsLoad();
    body.emit({ entityId: 7, yaw: 120.9, pitch: 12.6 });         // before the first spawn: nothing repairs yet
    body.spawn();
    body.emit({ entityId: 7, yaw: 120.9, pitch: 12.6 });
    expect(body.entities[7]!.pitch).toBeCloseTo(conversions.fromNotchianPitch(12.6), 9);
    body.spawn();                                                 // a respawn does not add a second copy
    expect(body.bot._client.listenerCount('sync_entity_position')).toBe(2);
  });

  it('leaves the entities it does not know and numbers it cannot read alone', () => {
    const client = new EventEmitter();
    const bot = Object.assign(new EventEmitter(), { entities: { 7: { yaw: 0.5, pitch: 0.25 } } as Record<number, { yaw: number; pitch: number }>, _client: client });
    installEntitySyncRepair(bot as never);
    bot.emit('spawn');
    expect(() => client.emit('sync_entity_position', { entityId: 99, yaw: 1, pitch: 2 })).not.toThrow();
    client.emit('sync_entity_position', { entityId: 7, yaw: Number.NaN, pitch: 3 });
    expect(bot.entities[7]).toEqual({ yaw: 0.5, pitch: 0.25 });
  });

  it('lets the gaze probe read the right block for a person only synced (down 12.6°, 3.6 m from a plank top 0.6 m under the eye)', () => {
    const bot = loggedIn();
    // The person stands at (8.5, -60, -0.5), eye 1.62 up; the plank is the block (5,-60,-3), its top at y -59; the look is toward (5.5, -59.03, -2.5).
    const eye: [number, number, number] = [8.5, -58.38, -0.5];
    const target = [5.5, -59.03, -2.5];
    const dx = target[0]! - eye[0], dy = target[1]! - eye[1], dz = target[2]! - eye[2];
    const yawF3 = (((180 - Math.atan2(-dx, -dz) * 180 / Math.PI) + 180) % 360 + 360) % 360 - 180; // mineflayer yaw -> F3
    const pitchF3 = -Math.atan2(dy, Math.hypot(dx, dz)) * 180 / Math.PI;
    bot.emit({ entityId: 7, yaw: yawF3, pitch: pitchF3 });
    const read: BlockReader = (x, y, z) => (y < -60 ? { name: 'grass_block', solid: true } : x === 5 && y === -60 && z === -3 ? { name: 'oak_planks', solid: true } : { name: 'air', solid: false });
    const answer = probeGaze(read, { player: 'Yuu_7', eye, yaw: bot.entities[7]!.yaw, pitch: bot.entities[7]!.pitch, range: 32, bodyEye: [0.5, -58.38, 0.5], creatures: [] });
    expect(answer.hit).toBe(true);
    expect((answer as { block: { name: string; at: { x: number; y: number; z: number } } }).block).toMatchObject({ name: 'oak_planks', at: { x: 5, y: -60, z: -3 } });
    expect(gazeDirection(bot.entities[7]!.yaw, bot.entities[7]!.pitch)[1]).toBeLessThan(0);
  });
});
