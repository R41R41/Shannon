import { inventoryCount } from './common.js';

/**
 * What the body holds counting the armour it wears (11/29 shoot, 16:18:31 and 16:21:06): an iron helmet and iron boots were made and put on at once by
 * autoWearArmor, the pack did not grow, and make said "craft_failed: not increased" over a craft that had worked. The slots of the armour (5 head, 6 chest,
 * 7 legs, 8 feet) and the off hand (45, the shield) are counted with the pack.
 */
const WORN_SLOTS = [5, 6, 7, 8, 45];
export const isWearable = (name: string): boolean => /_(helmet|chestplate|leggings|boots)$|^shield$|^turtle_helmet$/u.test(name);

export function wornCount(bot: any, name: string): number {
  if (!isWearable(name)) return 0;
  const slots: any[] = bot.inventory?.slots ?? [];
  return WORN_SLOTS.reduce((sum, slot) => sum + (slots[slot]?.name === name ? Number(slots[slot].count ?? 1) : 0), 0);
}
/** The pack and the worn armour together. */
export const heldCount = (bot: any, name: string): number => inventoryCount(bot, name) + wornCount(bot, name);
