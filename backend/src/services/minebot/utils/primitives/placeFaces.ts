/**
 * Blocks that answer a click with something of their own (a window opens, a lever flips, a note sounds) instead of taking a block laid against them.
 * A block set against the top of a crafting table the body had put down itself was never laid: the click opened the table (the server sent no block
 * update, and the place was refused twice for "did not answer within 1500ms", the climb stopped as place_unconfirmed). A player lays against them
 * only while sneaking.
 */
const OPENS_ON_CLICK = /^(?:crafting_table|furnace|blast_furnace|smoker|chest|trapped_chest|ender_chest|barrel|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|cartography_table|fletching_table|smithing_table|loom|grindstone|stonecutter|hopper|dropper|dispenser|beacon|lectern|note_block|jukebox|cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|crafter|lever|repeater|comparator|daylight_detector|bell|decorated_pot|(?:[a-z_]+_)?shulker_box|(?:[a-z_]+_)?bed|(?:[a-z_]+_)?door|(?:[a-z_]+_)?trapdoor|(?:[a-z_]+_)?fence_gate|(?:[a-z_]+_)?button|(?:[a-z_]+_)?sign|(?:[a-z_]+_)?hanging_sign|command_block|repeating_command_block|chain_command_block|respawn_anchor|(?:[a-z_]+_)?candle_cake|cake)$/u;

export const opensOnClick = (block: any): boolean => !!block && OPENS_ON_CLICK.test(String(block.name ?? ''));

/** One more tick of the server's (50 ms) after the sneak is sent, so the place is read with the body sneaking. */
const SNEAK_SETTLE_MS = 120;

/**
 * Runs `send` (the place against `reference`) with the body sneaking when the block clicked answers a click, then gives the key back as it was.
 * A reference that does not answer a click is placed against as before (no sneak, no wait).
 */
export async function laidSneaking<T>(bot: any, reference: any, send: () => Promise<T>): Promise<T> {
  if (!opensOnClick(reference) || typeof bot?.setControlState !== 'function') return send();
  const was = typeof bot.getControlState === 'function' ? !!bot.getControlState('sneak') : false;
  if (!was) {
    bot.setControlState('sneak', true);
    await new Promise<void>(resolve => setTimeout(resolve, SNEAK_SETTLE_MS));
  }
  try { return await send(); }
  finally { if (!was) { try { bot.setControlState('sneak', false); } catch { /* released */ } } }
}

/** Entities with no box to stand in the way of a block (the server lays a block over them). */
const NO_BODY = /^(?:item|experience_orb|marker|interaction|area_effect_cloud|lightning_bolt|(?:block|item|text)_display|arrow|spectral_arrow|trident|snowball|egg|ender_pearl|fireball|small_fireball|wind_charge|breeze_wind_charge)$/u;

/**
 * A creature whose box is in `cell` (a zombie leaning into the body's column, a cow beside it): the server lays no block where one stands and sends
 * no answer, so a place sent then waits its whole 1.5 s for nothing (the last stand's pillar, three zombies round it: three places in a row, 1.5 s each).
 */
export function creatureInCell(bot: any, cell: { x: number; y: number; z: number }): any {
  for (const entity of Object.values(bot?.entities ?? {}) as any[]) {
    if (!entity?.position || entity === bot.entity || NO_BODY.test(String(entity.name ?? '')) || entity.type === 'projectile') continue;
    const half = (entity.width ?? 0.6) / 2, height = entity.height ?? 1.8;
    if (entity.position.x + half > cell.x && entity.position.x - half < cell.x + 1 && entity.position.z + half > cell.z && entity.position.z - half < cell.z + 1
      && entity.position.y + height > cell.y && entity.position.y < cell.y + 1) return entity;
  }
  return null;
}
