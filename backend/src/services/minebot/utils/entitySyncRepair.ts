/**
 * Mineflayer 4.35 keeps the yaw and pitch of an entity in radians (yaw 0 north, pitch up is +), and converts the notchian ones (F3's degrees: yaw 0 south,
 * pitch down is +) when a packet gives them. Its `sync_entity_position` handler (1.21.3+, the packet a server sends when it teleports an entity and every
 * so often for one that stands still) stores the packet's degrees as they are. A person who was teleported, or who stood still while the server synced them,
 * then reads as looking 721.9° up when they look 12.6° down, until they turn again (the next entity_look carries a byte and is converted properly).
 * `probe gaze` reads another player's look from `entity.yaw` and `entity.pitch`, so the look it traced was the wrong one.
 * This runs after Mineflayer's own handler and stores the converted values; if a later Mineflayer converts them itself, it stores the same numbers.
 * Mineflayer loads its plugins (and so registers its handler) after `createBot` has returned, once the connection is up: a listener added at once would run first and be
 * overwritten. It is added at the first spawn, when every plugin is in.
 */
const TO_RADIANS = Math.PI / 180;
const FULL_TURN = Math.PI * 2;
const euclideanMod = (value: number, modulus: number): number => ((value % modulus) + modulus) % modulus;

/** Mineflayer's `conversions.fromNotchianYaw`: degrees as F3 shows them to radians (0 north). */
export const yawFromNotchian = (degrees: number): number => euclideanMod(Math.PI - degrees * TO_RADIANS, FULL_TURN);
/** Mineflayer's `conversions.fromNotchianPitch`: degrees as F3 shows them (down +) to radians (up +). */
export const pitchFromNotchian = (degrees: number): number => euclideanMod(-degrees * TO_RADIANS + Math.PI, FULL_TURN) - Math.PI;

export interface EntitySyncBot {
  entities: Record<string | number, { yaw: number; pitch: number } | undefined>;
  once(event: 'spawn', listener: () => void): unknown;
  _client: { on(event: 'sync_entity_position', listener: (packet: { entityId: number; yaw: number; pitch: number }) => void): unknown };
}

export function installEntitySyncRepair(bot: EntitySyncBot): void {
  bot.once('spawn', () => {
    bot._client.on('sync_entity_position', packet => {
      const entity = bot.entities?.[packet.entityId];
      if (!entity || !Number.isFinite(packet.yaw) || !Number.isFinite(packet.pitch)) return;
      entity.yaw = yawFromNotchian(packet.yaw);
      entity.pitch = pitchFromNotchian(packet.pitch);
    });
  });
}
