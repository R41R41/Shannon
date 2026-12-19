import { type Cell } from '../localMap.js';
import { containerInventoryItems, getItemCustomName, getItemLoreFirstLine, needsSlotPrecision, queryPredicate, transferFromSlot } from '../itemDisplayName.js';
import { blockAt, cellText, eyeDistance, freeSlots, guard, placeText, stopped, StepStopped, USE_REACH, wait,
  type StepContext, type StepOutcome } from './common.js';

/**
 * chest: open the container given and take or put what is named (design mb-llm-centric 2.3). Whose chest it is (a village's) is the
 * planner's to weigh: nothing is refused for it. The answer always lists what the container holds afterwards.
 */
export interface ChestArgs { at: Cell; take?: Array<{ item: string; count?: number }>; put?: Array<{ item: string; count?: number }>; takeAll?: boolean }

const CONTAINERS = /^(chest|trapped_chest|barrel|ender_chest|.*shulker_box)$/u;

/**
 * How many of an item the container holds, and how many the pack holds as the open window shows it. The pack (bot.inventory) is only
 * brought up to date when the window closes (mineflayer copies the window's inventory slots then), so counting it while the window is open
 * said "iron_pickaxe×0 を取った" for everything taken (run 28, 599 s, the smith's chest). The window's own slots are counted instead.
 */
function inContainer(window: any, asked: (item: any) => boolean): number {
  return (window.containerItems?.() ?? []).filter(asked).reduce((sum: number, item: any) => sum + item.count, 0);
}
function packItems(bot: any, window: any): any[] {
  return typeof window.items === 'function' ? window.items() ?? [] : bot.inventory?.items?.() ?? [];
}
function inPack(bot: any, window: any, asked: (item: any) => boolean): number {
  return packItems(bot, window).filter(asked).reduce((sum: number, item: any) => sum + item.count, 0);
}

/**
 * What the container holds, one string a kind: `ID×N`; a thing with a custom name `ID「名前」×N`, with a lore line too `ID「名前」(説明)×N`.
 * The id comes first and `×N` last (the head reads the count by `^id×N`); the strings are kept apart as a list, never cut out of one line by spaces (a name may hold spaces).
 * Things of one id with different names or lore are not added together.
 */
function contentsList(window: any): string[] {
  const counts = new Map<string, number>();
  for (const item of window.containerItems?.() ?? []) {
    const custom = getItemCustomName(item), lore = getItemLoreFirstLine(item);
    const label = `${item.name}${custom ? `「${custom.replace(/\s+/gu, ' ')}」` : ''}${lore ? `(${lore.replace(/\s+/gu, ' ')})` : ''}`;
    counts.set(label, (counts.get(label) ?? 0) + item.count);
  }
  return [...counts.entries()].map(([label, count]) => `${label}×${count}`);
}
const contents = (window: any): string => contentsList(window).join(' ') || '空';

export async function chest(ctx: StepContext, args: ChestArgs): Promise<StepOutcome> {
  const bot = ctx.bot;
  const cell = args.at;
  const block = blockAt(bot, cell);
  if (!block) return stopped(bot, 'unloaded', `${placeText(bot, cell)} は未ロード`, cell);
  // Scene replay 2026-10-21: a furnace was opened with chest three times in seven; the hand for it is furnace (op=take).
  if (!CONTAINERS.test(block.name)) return stopped(bot, 'not_container', `${placeText(bot, cell)} は ${block.name}（箱・樽ではない${/furnace|smoker/u.test(block.name) ? '。かまどは furnace の手' : ''}）`, cell);
  const distance = eyeDistance(bot, cell);
  if (distance > USE_REACH) return stopped(bot, 'out_of_reach', `${placeText(bot, cell)} の ${block.name} に届かない（目から${distance.toFixed(1)}m、${USE_REACH}m まで）`, cell);
  if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow); } catch { /* closing */ } await wait(ctx, 100); }
  let window: any;
  try {
    const opened = await guard(ctx, Promise.resolve(bot.openContainer(block)), 4000);
    if (!opened) return stopped(bot, 'not_opened', `${placeText(bot, cell)} の ${block.name} が開かなかった（時間切れ。上が塞がっているか、視線の途中に何かある）`, cell);
    window = opened.value;
  } catch (error) {
    if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error;
    return stopped(bot, 'not_opened', `${placeText(bot, cell)} の ${block.name} が開かなかった: ${String((error as Error)?.message ?? error).slice(0, 80)}`, cell);
  }
  const notes: string[] = [];
  let moved = 0;
  try {
    const before = contents(window);
    // takeAll: every kind inside, as far as the pack has room.
    // takeAll asks for each kind by what sets it apart: its custom name, else its id.
    const wanted = args.takeAll ? [...new Set((window.containerItems?.() ?? []).map((item: any) => String(getItemCustomName(item) ?? item.name)))].map(item => ({ item: item as string, count: undefined as number | undefined })) : args.take ?? [];
    for (const want of wanted) {
      const all: any[] = window.containerItems?.() ?? [];
      const asked = queryPredicate(all, want.item);
      const inside = all.filter(asked);
      // A thing taken by its name, or an id that a named thing shares: moved stack by stack (withdraw(type) would take whichever stack of that kind comes first).
      const bySlot = needsSlotPrecision(inside, all);
      const available = inside.reduce((sum: number, item: any) => sum + item.count, 0);
      if (!available) { notes.push(`${want.item} は入っていない`); continue; }
      if (freeSlots(bot) === 0 && inPack(bot, window, asked) === 0) { notes.push(`${want.item} を取る空きが持ち物に無い`); continue; }
      const count = Math.min(available, Math.max(1, Math.round(want.count ?? available)));
      const had = inPack(bot, window, asked);
      let failed = '';
      try {
        if (bySlot) {
          let remaining = count;
          for (const stack of inside) {
            if (remaining <= 0) break;
            const n = Math.min(remaining, stack.count);
            await guard(ctx, Promise.resolve(transferFromSlot(bot, window, stack, n, 'withdraw')), 4000);
            remaining -= n;
          }
        } else await guard(ctx, Promise.resolve(window.withdraw(inside[0].type, null, count)), 4000);
      }
      catch (error) { if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error; failed = String((error as Error)?.message ?? error).slice(0, 60); }
      // Taken: what left the container, or what came into the pack's slots of the window (whichever the window shows more of).
      const taken = Math.max(available - inContainer(window, asked), inPack(bot, window, asked) - had, 0);
      moved += taken;
      notes.push(`${want.item}×${taken} を取った${taken < count ? `（頼んだのは ${count}${failed ? `。${failed}` : ''}）` : ''}`);
    }
    for (const give of args.put ?? []) {
      const pack = packItems(bot, window);
      const asked = queryPredicate(pack, give.item);
      const have = inPack(bot, window, asked);
      if (!have) { notes.push(`${give.item} を持っていない`); continue; }
      const count = Math.min(have, Math.max(1, Math.round(give.count ?? have)));
      const item = pack.find(asked);
      // Stacks as the window numbers them (the pack part of the container window); a thing given by its name, or an id that a named thing shares, is moved stack by stack.
      const numbered: any[] = Array.isArray(window.slots) && Number.isInteger(window.inventoryStart) && Number.isInteger(window.inventoryEnd) ? containerInventoryItems(window) : pack;
      const stacks = numbered.filter(asked);
      const bySlot = typeof window.inventoryStart === 'number' && needsSlotPrecision(stacks, numbered);
      const held = inContainer(window, asked);
      try {
        if (bySlot) {
          let remaining = count;
          for (const stack of stacks) {
            if (remaining <= 0) break;
            const n = Math.min(remaining, stack.count);
            await guard(ctx, Promise.resolve(transferFromSlot(bot, window, stack, n, 'deposit')), 4000);
            remaining -= n;
          }
        } else await guard(ctx, Promise.resolve(window.deposit(item.type, null, count)), 4000);
      }
      catch (error) { if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error; }
      const put = Math.max(inContainer(window, asked) - held, have - inPack(bot, window, asked), 0);
      moved += put;
      notes.push(`${give.item}×${put} を入れた`);
    }
    await wait(ctx, 150);
    const after = contents(window);
    const items = contentsList(window).slice(0, 27);
    // Continue contracts (1): progress in items (taken out of the container plus put into it).
    return { ok: true, at: cell, progress: { unit: 'item', done: moved, left: null }, data: { container: { at: cell, kind: block.name, items } }, text: `${notes.length ? `${notes.join('、')}。` : ''}${cellText(cell)} の ${block.name} の中身: ${after}${notes.length && before !== after ? `（前は ${before}）` : ''}` };
  } finally { try { window.close(); } catch { /* closed */ } }
}
