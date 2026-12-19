import { Vec3 } from 'vec3';
import { equipToHandVerified } from '../equipVerified.js';
import { itemFoodPoints } from '../foodPoints.js';
import { feetCell, type Cell } from '../localMap.js';
import { cellText, findItem, guard, inventoryCount, stopped, StepStopped, wait, waitUntil, type StepContext, type StepOutcome } from './common.js';
import { findEntity } from './use.js';
import { holdShieldForDraw } from '../shieldBlock.js';
import { noteSelfDropped } from '../selfDropped.js';
import { chooseCap, closeDropPit, openDropPit, pitLookPoint, PIT_DEPTH, settleNewItems, walkClear, watchNewItems, type OpenedPit } from './dropPit.js';
import { lavaToThrowInto } from '../dumpPit.js';
import { isThrowable } from '../inventoryTidy.js';
import { getItemCustomName, itemMatchesCustomName, needsSlotPrecision, queryPredicate, tossFromSlot } from '../itemDisplayName.js';

/** The small parts of act (design mb-llm-centric 2.3): look, jump, sneak, equip, eat, drop. Each does what it says and reads back what came of it. */

export interface LookArgs { at?: Cell; entity?: string; yaw?: number; pitch?: number }
export async function look(ctx: StepContext, args: LookArgs): Promise<StepOutcome> {
  const bot = ctx.bot;
  if (args.entity !== undefined) {
    const target = findEntity(bot, args.entity, 64);
    if (!target) return stopped(bot, 'target_not_found', `${args.entity} が 64m 内にいない`);
    await guard(ctx, Promise.resolve(bot.lookAt(target.position.offset(0, (target.height ?? 1.6) * 0.8, 0), true)), 1000);
    return { ok: true, text: `${target.name}（id ${target.id}）を見た` };
  }
  if (args.at) {
    await guard(ctx, Promise.resolve(bot.lookAt(new Vec3(args.at.x + 0.5, args.at.y + 0.5, args.at.z + 0.5), true)), 1000);
    return { ok: true, text: `${cellText(args.at)} を見た` };
  }
  if (typeof args.yaw === 'number' || typeof args.pitch === 'number') {
    // Degrees as a map is read: yaw 0 north, 90 east (the body's own yaw turns the other way, from north to the west).
    const yaw = typeof args.yaw === 'number' ? -args.yaw * Math.PI / 180 : bot.entity.yaw;
    const pitch = typeof args.pitch === 'number' ? Math.max(-90, Math.min(90, args.pitch)) * Math.PI / 180 : bot.entity.pitch;
    await guard(ctx, Promise.resolve(bot.look(yaw, pitch, true)), 1000);
    return { ok: true, text: `方位 ${(((-yaw * 180 / Math.PI) % 360) + 360) % 360}°・仰角 ${(pitch * 180 / Math.PI).toFixed(0)}° を向いた` };
  }
  return stopped(bot, 'invalid_input', 'look には at・entity・yaw/pitch のどれかが要る');
}

export async function jump(ctx: StepContext, args: { n?: number }): Promise<StepOutcome> {
  const bot = ctx.bot;
  const times = Math.max(1, Math.min(10, Math.round(args.n ?? 1)));
  const start = feetCell(bot)!;
  for (let i = 0; i < times; i++) {
    await waitUntil(ctx, () => bot.entity?.onGround === true, 1500);
    bot.setControlState('jump', true);
    await waitUntil(ctx, () => bot.entity?.onGround === false, 500);
    bot.setControlState('jump', false);
    await waitUntil(ctx, () => bot.entity?.onGround === true, 1500);
  }
  const end = feetCell(bot)!;
  return { ok: true, text: `${times}回跳んだ（${cellText(start)}→${cellText(end)}）`, at: end };
}

export async function sneak(ctx: StepContext, args: { on?: boolean; seconds?: number }): Promise<StepOutcome> {
  const bot = ctx.bot;
  const on = args.on !== false;
  bot.setControlState('sneak', on);
  if (on && typeof args.seconds === 'number' && args.seconds > 0) {
    try { await wait(ctx, Math.min(30, args.seconds) * 1000); } finally { bot.setControlState('sneak', false); }
    return { ok: true, text: `${Math.min(30, args.seconds)}秒しゃがんだ` };
  }
  return { ok: true, text: on ? 'しゃがんだ（この act の間）' : 'しゃがむのをやめた' };
}

const SLOTS: Record<string, string> = { hand: 'hand', 'off-hand': 'off-hand', head: 'head', torso: 'torso', legs: 'legs', feet: 'feet' };
/** The inventory window's slot of each place an item is worn in (armour 5 to 8, the off hand 45). */
const EQUIP_SLOT_INDEX: Record<string, number> = { head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 };
/** The slot an armour piece is worn in (run 48: an equip with no slot for a chestplate held it in the hand and said so), or null for anything else. */
export function armourSlotOf(name: string): string | null {
  if (/_helmet$/u.test(name)) return 'head';
  if (/_chestplate$|^elytra$/u.test(name)) return 'torso';
  if (/_leggings$/u.test(name)) return 'legs';
  if (/_boots$/u.test(name)) return 'feet';
  return null;
}
/** What is left of an item's durability and its most, or null for an item that does not wear. */
function wearOf(item: any): { left: number; max: number } | null {
  const max = Number(item?.maxDurability);
  if (!Number.isFinite(max) || max <= 0) return null;
  return { left: Math.max(0, max - Number(item.durabilityUsed ?? 0)), max };
}
const wearText = (item: any): string => { const wear = wearOf(item); return wear ? `耐久 ${wear.left}/${wear.max}` : ''; };
const wearWords = (item: any): string => { const text = wearText(item); return text ? `（${text}）` : ''; };
/** The pack's copy of `name` with the most durability left (the first on a tie), leaving out the stack in `exceptSlot` (the held one, which the pack also lists). */
function mostLeftOf(bot: any, name: string, exceptSlot?: number, sameNameAs?: unknown): any {
  let best: any = null;
  for (const item of bot.inventory?.items?.() ?? []) {
    if (item.name !== name || (exceptSlot !== undefined && item.slot === exceptSlot)) continue;
    // A swap is for a piece of the same making: a named one is not put in the place of a plain one (or the other way round).
    if (sameNameAs !== undefined && getItemCustomName(item) !== getItemCustomName(sameNameAs)) continue;
    if (!best || (wearOf(item)?.left ?? 0) > (wearOf(best)?.left ?? 0)) best = item;
  }
  return best;
}
/**
 * 11/15 w1109r: the equip said "already" for the shield in hand at 106 then 50 left while a spare made for it (336 left) sat in the pack. A piece
 * in place is swapped for the pack's best of its name when that has clearly more left: a tenth of the most, or a fifth of what the better one has.
 */
export function worthSwapping(now: any, spare: any): boolean {
  const a = wearOf(now), b = wearOf(spare);
  if (!a || !b) return false;
  const gain = b.left - a.left;
  return gain > 0 && (gain >= a.max * 0.1 || gain >= b.left * 0.2);
}
export async function equip(ctx: StepContext, args: { item: string; slot?: string }): Promise<StepOutcome> {
  const bot = ctx.bot;
  // `args.item` is an id or a custom name. Asked by a custom name, the thing is that very stack (and its id is what decides the slot); asked by an id, a plain one comes first.
  const chosen = findItem(bot, args.item);
  const byName = !!chosen && getItemCustomName(chosen) != null && itemMatchesCustomName(chosen, args.item);
  const id: string = chosen?.name ?? args.item;
  const sameThing = (there: any): boolean => !!there && (byName ? there.name === id && itemMatchesCustomName(there, args.item) : there.name === args.item);
  const slot = SLOTS[args.slot ?? armourSlotOf(id) ?? 'hand'];
  if (!slot) return stopped(bot, 'invalid_input', `slot は ${Object.keys(SLOTS).join('・')} のどれか`);
  // Continue contracts (1): the item is already where it was to be put (in the hand, or in the armour or off-hand slot asked): the aim held when the hand began.
  // This is asked before the pack is searched: a piece that is worn is not in the pack (the auto-wear habit puts a piece on within a second of its being picked up,
  // and the planner's equip then found "not held" for gold boots that were on its feet).
  // w1109r: unless the pack holds one of the same name with clearly more durability left; then that one is put in its place.
  const nowThere = slot === 'hand' ? bot.heldItem : bot.inventory?.slots?.[EQUIP_SLOT_INDEX[slot] ?? -1];
  const placed = slot === 'hand' ? '手に持っている' : ` ${slot} に着けている`;
  const spare = !byName && nowThere?.name === args.item ? mostLeftOf(bot, args.item, slot === 'hand' ? nowThere?.slot : undefined, nowThere) : null;
  // Asked by its id while a named one of that id is in hand and a plain one lies in the pack: the plain one is wanted, so the named one in hand is not "already".
  const oddOneIn = !byName && !!nowThere && nowThere.name === args.item && getItemCustomName(nowThere) != null && !!chosen && getItemCustomName(chosen) == null;
  if (sameThing(nowThere) && !oddOneIn && !(spare && worthSwapping(nowThere, spare))) return { ok: true, goal: 'already', code: 'already_equipped', text: `${args.item} は既に${placed}${wearWords(nowThere)}（既に済）` };
  // The result says the wear after the words it always had ("X を手に持った" stays whole for whoever reads it).
  const after = (now: any): string => { const parts = [wearText(now), spare ? `${wearText(nowThere)} から持ち替え` : ''].filter(Boolean); return parts.length ? `（${parts.join('、')}）` : ''; };
  const item = spare ?? chosen;
  if (!item) return stopped(bot, 'missing_item', `${args.item} を持っていない`);
  // A swap for a piece of the same name reads back by its wear (the name was there before).
  const isIt = (there: any): boolean => (oddOneIn ? there?.name === args.item && getItemCustomName(there) == null : sameThing(there)) && (!spare || Number(there.durabilityUsed ?? 0) === Number(item.durabilityUsed ?? 0));
  if (slot === 'hand') {
    const held = await guard(ctx, equipToHandVerified(bot, item), 5000);
    if (held?.value.held && spare && !(await waitUntil(ctx, () => isIt(bot.heldItem), 1500, 50))) {
      return stopped(bot, 'equip_failed', `${args.item}${wearWords(item)} に持ち替えたはずだが、手は ${bot.heldItem?.name ?? '空'}${wearWords(bot.heldItem)} のまま`);
    }
    return held?.value.held ? { ok: true, text: `${args.item} を手に持った${after(bot.heldItem ?? item)}` } : stopped(bot, 'equip_failed', `${args.item} を手に持てなかった（${held?.value.detail ?? '時間切れ'}）`);
  }
  try { await guard(ctx, Promise.resolve(bot.equip(item, slot)), 3000); }
  catch (error) {
    if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error;
    return stopped(bot, 'equip_failed', `${args.item} を ${slot} に着けられなかった: ${String((error as Error)?.message ?? error).slice(0, 80)}`);
  }
  // Read back from the window (a piece of gold armour is what makes the piglins trade instead of fight, and a click the server did not take shows nowhere else).
  const index = EQUIP_SLOT_INDEX[slot];
  if (index !== undefined && !(await waitUntil(ctx, () => isIt(bot.inventory?.slots?.[index]), 1500, 50))) {
    const there = bot.inventory?.slots?.[index];
    return stopped(bot, 'equip_failed', `${args.item}${wearWords(item)} を ${slot} に着けたはずだが、そこは ${there?.name ?? '空'}${wearWords(there)} のまま`);
  }
  return { ok: true, text: `${args.item} を ${slot} に着けた${after(index !== undefined ? bot.inventory?.slots?.[index] ?? item : item)}` };
}

const ALWAYS_EDIBLE = new Set(['golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'potion', 'milk_bucket', 'honey_bottle']);
export async function eat(ctx: StepContext, args: { item: string }): Promise<StepOutcome> {
  const bot = ctx.bot;
  const item = findItem(bot, args.item);
  if (!item) return stopped(bot, 'missing_item', `${args.item} を持っていない`);
  // Continue contracts (1): a fed body that cannot eat holds the aim already (nothing is changed): ok, goal 'already', code food_full (a reflex that ate first makes this the usual case).
  if ((bot.food ?? 0) >= 20 && !ALWAYS_EDIBLE.has(args.item)) return { ok: true, goal: 'already', code: 'food_full', text: `満腹（20/20）なので ${args.item} は食べられない（既に済）` };
  const before = { count: inventoryCount(bot, args.item), food: bot.food as number, saturation: Number(bot.foodSaturation ?? 0) };
  const held = await guard(ctx, equipToHandVerified(bot, item), 5000);
  if (!held?.value.held) return stopped(bot, 'equip_failed', `${args.item} を手に持てなかった`);
  // A raised shield keeps the server from starting the meal at all (S1 lab 11/8: two meals at 17/20 among blazes and wither skeletons ate nothing,
  // as the bow's draw did, 5d516dc9): it comes down first, and the reflex keeps off the hands until the meal is down.
  const shield = holdShieldForDraw(bot, 4000);
  let shown = false;
  try {
    if (shield.lowered) await wait(ctx, 100);
    try { await guard(ctx, Promise.resolve(bot.consume()), 4000); }
    catch (error) { if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error; }
    shown = await waitUntil(ctx, () => inventoryCount(bot, args.item) < before.count || bot.food > before.food, 2500, 100);
  } finally { shield.release(); }
  if (!shown) return stopped(bot, 'not_eaten', `${args.item} を食べられなかった（満腹度 ${bot.food}/20、残り ${inventoryCount(bot, args.item)}）`);
  return { ok: true, text: `${args.item} を食べた（満腹度 ${before.food}→${bot.food}、隠し値 ${before.saturation.toFixed(1)}→${Number(bot.foodSaturation ?? 0).toFixed(1)}、1個 ${itemFoodPoints(bot, args.item)}点、残り ${inventoryCount(bot, args.item)}）` };
}

export interface DropArgs {
  items: Array<{ item: string; count?: number }>; toward?: string | Cell;
  /** tidy only: raw iron and raw gold may be thrown (a drop of the planner's own never throws them: they are smelted). */
  allowRaw?: boolean;
  /** Filled by the drop: what the hole held and what lay outside it (tidy's line). */
  stats?: { inside: number; outside: number; unverified: number; lava: number; level: number };
}
/** Raw iron and raw gold are one smelt from an ingot (armour, shield, bucket): a drop does not throw them away (design flow-1111 B-6). */
const RAW_ORE = /^raw_(iron|gold)$/u;

/** How many cells ahead (at the height of the head, where a thrown item leaves) a throw wants free, and how far it looks. */
const TOSS_WANTS = 4, TOSS_LOOKS = 6;
/** Items nearer than this to the feet are picked up again by a body that stays or walks over them (the pick-up reach is a block; a thrown item waits 2 s). */
const TOSS_AWAY = 3;
const solidAt = (bot: any, x: number, y: number, z: number): boolean => {
  try { return bot.blockAt?.(new Vec3(x, y, z), false)?.boundingBox === 'block'; } catch { return false; }
};

/** The eight ways a throw may go: the four compass ways and the four between them. */
const TOSS_WAYS: Array<{ name: string; ja: string; dx: number; dz: number }> = [
  { name: 'north', ja: '北', dx: 0, dz: -1 }, { name: 'northeast', ja: '北東', dx: 1, dz: -1 }, { name: 'east', ja: '東', dx: 1, dz: 0 },
  { name: 'southeast', ja: '南東', dx: 1, dz: 1 }, { name: 'south', ja: '南', dx: 0, dz: 1 }, { name: 'southwest', ja: '南西', dx: -1, dz: 1 },
  { name: 'west', ja: '西', dx: -1, dz: 0 }, { name: 'northwest', ja: '北西', dx: -1, dz: -1 },
];

/**
 * The way to throw when none was asked (mb-llmc-cand 3, run 37: eight stops on a full pack, about 150 s: the stones thrown at the feet while she
 * looked down a stair were picked up again by standing there): the one of the eight ways with the most free room at the head's height
 * (up to TOSS_LOOKS cells), the way behind her first among equals. The throw is level, so the items fly several blocks and do not fall at the feet.
 * end1109s02 S9 (11/9): in a tunnel dug on the slant through a mountain each compass way was free for one cell, the stones fell 1 m off, and the
 * next go walked over them: four throws of 89, 136, 200 and 251 each left 128-139, the rest picked up again. A slanted tunnel is open along its
 * slant, so the ways between are looked at too; and the way behind (where she came from) is preferred to the way she faces (where she goes next).
 */
function tossWay(bot: any, feet: Cell): { name: string; ja: string; dx: number; dz: number; free: number } {
  type Way = { name: string; ja: string; dx: number; dz: number; free: number; score: number };
  const yaw = Number(bot.entity?.yaw ?? 0);
  // Facing is (-sin yaw, -cos yaw); behind is the other way.
  const behindX = Math.sin(yaw), behindZ = Math.cos(yaw);
  let best: Way | null = null;
  for (const way of TOSS_WAYS) {
    const slant = way.dx !== 0 && way.dz !== 0;
    let free = 0;
    for (let i = 1; i <= TOSS_LOOKS; i++) {
      const x = feet.x + way.dx * i, y = feet.y + 1, z = feet.z + way.dz * i;
      if (solidAt(bot, x, y, z)) break;
      // On the slant an item passes a corner only where one of the two cells beside the corner is open.
      if (slant && solidAt(bot, x - way.dx, y, z) && solidAt(bot, x, y, z - way.dz)) break;
      free = i;
    }
    const length = slant ? Math.SQRT2 : 1;
    const toward = (way.dx * behindX + way.dz * behindZ) / length;
    const score = Math.min(free * length, TOSS_LOOKS) + 0.5 * toward;
    if (!best || score > best.score) best = { ...way, free, score };
  }
  return best!;
}

/**
 * The last pickaxe of each kind is never thrown (run 62, 1,756 s: the two spare stone pickaxes were thrown for room, the iron one broke at
 * 2,403 s, and she climbed from y 39 to 67 bare-handed). Asked for all of a kind, the drop throws all but one and says why.
 */
const KEEP_LAST = /_pickaxe$/u;

/**
 * A stack left on the cursor (a toss that failed midway: mineflayer picks a part of a stack up before it throws it) makes every drop click do nothing: the server and
 * prismarine-windows both refuse a drop click while something is held (11/13 check: the throws after it were all no-ops). It is put into an empty slot first, or
 * thrown outside the window when no slot is free.
 */
/**
 * A window left open turns every click into the open window's numbering: bot.clickWindow goes to bot.currentWindow when there is one. A furnace's window starts the pack at slot 3
 * (the pack's slot 9 is the furnace's 3), so a click on "slot 20" took the stack at the pack's slot 26 (the 11/27 check: a furnace take cancelled while the window was opening left it open;
 * tidy was asked for leaf litter, roots, nylium, a fungus and dirt and threw cooked pork, a bed, the eyes of ender and an axe, each exactly 6 slots further on). The window is closed first.
 */
async function closeOpenWindow(ctx: StepContext, bot: any): Promise<void> {
  if (!bot.currentWindow || typeof bot.closeWindow !== 'function') return;
  try { bot.closeWindow(bot.currentWindow); } catch { /* the window may already be closing */ }
  await wait(ctx, 150);
}

async function clearCursor(ctx: StepContext, bot: any): Promise<void> {
  if (!bot.inventory?.selectedItem) return;
  const slots: any[] = bot.inventory.slots ?? [];
  let empty = -999;
  for (let slot = 9; slot <= 44; slot++) if (!slots[slot]) { empty = slot; break; }
  await bot.clickWindow(empty, 0, 0);
  await wait(ctx, 50);
}

/**
 * Throws `count` of the kind; tools (one to a slot) go the most worn first, so the one kept is the best.
 * The throw is the Q key (window click mode 4, button 1: the whole stack) after the body has looked and one physics tick has passed, so it leaves along the look (run 8, 11/13:
 * the click outside the window threw wherever, and 53-106 of the thrown items lay outside the hole). A part of a stack is thrown with bot.toss, as before. A body with no
 * clickWindow (a stand-in) throws with toss and tossStack.
 */
async function tossWorstFirst(ctx: StepContext, bot: any, asked: (item: any) => boolean, count: number): Promise<void> {
  if (typeof bot.clickWindow === 'function') { await closeOpenWindow(ctx, bot); await clearCursor(ctx, bot); }
  const pack: any[] = bot.inventory?.items?.() ?? [];
  const entries = pack.filter(asked);
  // A kind that a named thing of the same id shares (or a thing asked for by its name): the part-stack throws go by slot, not by kind (bot.toss(type) takes whichever stack it finds first).
  const bySlot = needsSlotPrecision(entries, pack);
  const tossPart = async (remaining: number) => {
    if (!bySlot) { await bot.toss(entries[0].type, null, remaining); return; }
    for (const item of entries) { if (remaining <= 0) break; const n = Math.min(remaining, item.count); await tossFromSlot(bot, item, n); remaining -= n; }
  };
  const left = (item: any) => item.maxDurability > 0 ? item.maxDurability - (item.durabilityUsed ?? 0) : Infinity;
  if (typeof bot.clickWindow === 'function' && entries.every((item: any) => typeof item.slot === 'number')) {
    await wait(ctx, 100);
    let remaining = count;
    for (const item of [...entries].sort((x: any, y: any) => (left(x) === left(y) ? 0 : left(x) < left(y) ? -1 : 1) || y.count - x.count)) {
      if (remaining < item.count) continue;
      const stack = item.count;   // read before the click: the window may change the item itself
      await bot.clickWindow(item.slot, 1, 4);
      remaining -= stack;
      if (remaining <= 0) return;
    }
    if (remaining > 0) await tossPart(remaining);
    return;
  }
  if (typeof bot.tossStack === 'function' && entries.length > count && entries.every((item: any) => item.count === 1)) {
    for (const item of [...entries].sort((x: any, y: any) => (left(x) === left(y) ? 0 : left(x) < left(y) ? -1 : 1)).slice(0, count)) await bot.tossStack(item);
    return;
  }
  await tossPart(count);
}

/**
 * drop: put these away, or throw them toward a creature (a piglin, to trade gold) or a cell. With neither asked, the body digs a hole two cells deep beside it, throws into it and covers it (dropPit.ts);
 * where no hole can be dug the throw is level toward the freest of the eight ways (`tossWay`) and the body walks off from the heap itself. The line says where the items lay (read from the item entities).
 * A throw at a creature or a cell is only thrown: what lands where is the game's, and a trade's goods are taken up with pickup.
 */
export async function drop(ctx: StepContext, args: DropArgs): Promise<StepOutcome> {
  const stray: StrayThrown = { lost: [], words: '' };
  const out = await dropCore(ctx, args, stray);
  if (!stray.lost.length) return out;
  const wanted = Number(out.progress?.done ?? 0);
  if (out.ok && wanted <= 0) return { ...out, ok: false, reason: 'wrong_items_thrown', text: `頼んだ物は投げられなかった。${stray.words}。${out.text}` };
  return { ...out, text: `${out.text}。${stray.words}` };
}

/** Items the throw took out of the pack that were not asked for (read from the pack: a count that went down for a kind that is not in the plan). */
interface StrayThrown { lost: Array<{ item: string; n: number }>; words: string }

async function dropCore(ctx: StepContext, args: DropArgs, stray: StrayThrown): Promise<StepOutcome> {
  const bot = ctx.bot;
  if (!args.items?.length) return stopped(bot, 'invalid_input', 'drop には items（物と数の列）が要る');
  const stats = args.stats ?? { inside: 0, outside: 0, unverified: 0, lava: 0, level: 0 };
  // A window left open (a furnace's) is closed before anything is dug or thrown: the pack's clicks would go to it in its numbering.
  if (typeof bot.clickWindow === 'function') await closeOpenWindow(ctx, bot);
  // A cell given as the text "229,-52,194" is the cell, not the name of a creature.
  const cellText3 = typeof args.toward === 'string' ? /^\s*\(?(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\)?\s*$/u.exec(args.toward) : null;
  if (cellText3) args = { ...args, toward: { x: Number(cellText3[1]), y: Number(cellText3[2]), z: Number(cellText3[3]) } };
  const feet = feetCell(bot);
  // What is thrown, kind by kind: how many are held, how many are asked, how many go (the last pickaxe of a kind stays).
  const kept: string[] = [];
  const done: string[] = [];
  const plan: Array<{ item: string; id: string; asked: (item: any) => boolean; have: number; wanted: number; count: number; keepOne: boolean }> = [];
  const packNow: any[] = bot.inventory?.items?.() ?? [];
  /** How many of what an entry asks for the pack holds now (one rule for the whole throw, so a plain stack thrown away does not move the count over to a named one). */
  const heldOf = (entry: { asked: (item: any) => boolean }) => ((bot.inventory?.items?.() ?? []) as any[]).filter(entry.asked).reduce((sum, item) => sum + Number(item.count), 0);
  const rawKept: string[] = [];
  for (const want of args.items) {
    const asked = queryPredicate(packNow, want.item);
    const picked = packNow.filter(asked);
    const have = picked.reduce((sum, item) => sum + Number(item.count), 0);
    // What the words ask for, as an id (a thing asked for by its custom name is still of its id: the raw-ore and last-pickaxe rules go by that).
    const id = String(picked[0]?.name ?? want.item);
    if (!have) { done.push(`${want.item} を持っていない`); continue; }
    if (RAW_ORE.test(id) && !args.allowRaw) { rawKept.push(`${want.item}×${have}`); continue; }
    const wanted = Math.max(1, Math.round(want.count ?? have));
    const keepOne = KEEP_LAST.test(id);
    const count = Math.min(have - (keepOne ? 1 : 0), wanted);
    if (keepOne && count < wanted) kept.push(`${want.item} の最後の 1 本は投げない（ツルハシは種類ごとに 1 本残す。今の 1 本が壊れた時の予備で、無いと素手で掘ることになる。空きが要るなら丸石・土・砂利など別の物を投げる）`);
    if (count <= 0) continue;
    plan.push({ item: want.item, id, asked, have, wanted, count, keepOne });
  }
  if (rawKept.length) kept.push(`${rawKept.join('・')} は投げない（焼ける原石は tidy か smelt で焼く。鉄は防具・盾・バケツに要る）`);
  // With no creature or cell asked for, the things go into a hole beside the body, two cells deep, covered after (a throw level cannot promise a distance: run 7's 33 of 36 landed within 3 m).
  // The level throw below is for a creature or a cell (a piglin's gold), and for where no hole can be dug (said, with why).
  let opened: OpenedPit | null = null;
  let cap: ReturnType<typeof chooseCap> = null;
  let pitWhy = '';
  // Lava within a throw (2-4.8 m): what is thrown into it is gone and cannot be picked up again, so no hole is dug (only kinds that are thrown to be rid of).
  const intoLava = args.toward === undefined && feet && bot.entity?.position && plan.length && plan.every(entry => isThrowable(entry.item))
    ? lavaToThrowInto(bot as any, bot.entity.position.offset(0, 1.62, 0)) : null;
  if (args.toward === undefined && feet && bot.entity?.position && plan.length && !intoLava) {
    const result = await openDropPit(ctx);
    if ('plan' in result) {
      opened = result;
      cap = result.plan.cap ? chooseCap(bot, new Map(plan.map(entry => [entry.item, entry.count]))) : null;
      if (cap?.reserve) {
        const reserved = cap.block;
        const entry = plan.find(candidate => candidate.item === reserved);
        if (entry) { entry.count -= 1; entry.wanted -= 1; }
      }
    } else if (result.threat) {
      return stopped(bot, 'threat_exposed', 'drop 止まった threat_exposed: 敵が近い（捨てるのは後で。足元に投げると拾い直すので、穴は掘らず捨てなかった）');
    } else pitWhy = result.reason;
  }
  let way: ReturnType<typeof tossWay> | null = null;
  if (intoLava) {
    try { await guard(ctx, Promise.resolve(bot.lookAt(new Vec3(intoLava.x + 0.5, intoLava.y + 1, intoLava.z + 0.5), true)), 1000); } catch (error) { if (error instanceof StepStopped) throw error; }
  } else if (opened) {
    const eyeY = bot.entity.position.y + 1.62;
    try { await guard(ctx, Promise.resolve(bot.lookAt(pitLookPoint(opened.plan, eyeY), true)), 1000); } catch (error) { if (error instanceof StepStopped) throw error; }
  } else if (args.toward === undefined && feet && bot.entity?.position) {
    way = tossWay(bot, feet);
    const eyeY = bot.entity.position.y + 1.62;
    try { await guard(ctx, Promise.resolve(bot.lookAt(new Vec3(feet.x + 0.5 + way.dx * 8, eyeY, feet.z + 0.5 + way.dz * 8), true)), 1000); } catch (error) { if (error instanceof StepStopped) throw error; }
  }
  const itemIds = () => new Set(Object.values(bot.entities ?? {}).filter((e: any) => e?.name === 'item').map((e: any) => e.id));
  const before = opened ? opened.lyingBefore : itemIds();
  const watch = watchNewItems(bot, before);
  if (opened) opened.watch = watch;
  if (args.toward !== undefined) {
    if (typeof args.toward === 'object') await guard(ctx, Promise.resolve(bot.lookAt(new Vec3(args.toward.x + 0.5, args.toward.y + 0.5, args.toward.z + 0.5), true)), 1000);
    else {
      const target = findEntity(bot, args.toward, 16);
      if (!target) return stopped(bot, 'target_not_found', `${args.toward} が 16m 内にいない`);
      await guard(ctx, Promise.resolve(bot.lookAt(target.position.offset(0, 0.5, 0), true)), 1000);
    }
  }
  let thrown = 0, asked = 0;
  const thrownKinds: string[] = [];
  const wentBy = new Map<string, number>();
  const packAtStart = new Map<string, number>();
  for (const held of (bot.inventory?.items?.() ?? []) as any[]) packAtStart.set(String(held.name), (packAtStart.get(String(held.name)) ?? 0) + Number(held.count));
  const planned = new Set(plan.flatMap(entry => [entry.item, entry.id]));
  /** What left the pack beyond the plan (a kind not asked for whose count went down). */
  const unaskedLost = () => [...packAtStart].filter(([name]) => !planned.has(name)).map(([name, n]) => ({ item: name, n: n - ((bot.inventory?.items?.() ?? []) as any[]).filter(held => held.name === name).reduce((sum, held) => sum + Number(held.count), 0) })).filter(entry => entry.n > 0);
  for (const entry of plan) {
    asked += entry.keepOne ? entry.count : entry.wanted;
    if (entry.count > 0) {
      try { await guard(ctx, Promise.resolve(tossWorstFirst(ctx, bot, entry.asked, entry.count)), 4000); }
      catch (error) { if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error; }
      await wait(ctx, 80);
      watch.read();
    }
    const went = Math.max(0, entry.have - heldOf(entry));
    thrown += went;
    wentBy.set(entry.item, went);
    if (went > 0) thrownKinds.push(entry.item);
    done.push(`${entry.item}×${went} を投げた（残り${heldOf(entry)}）`);
    // A kind that was not asked for left the pack: the click hit another slot. No more is thrown; the stray stacks are taken up before the hole is closed.
    if (unaskedLost().length) break;
  }
  const lostNow = unaskedLost();
  if (lostNow.length) {
    stray.lost = lostNow;
    const things = lostNow.map(entry => `${entry.item}×${entry.n}`).join('・');
    const picked = await takeStrayBack(ctx, bot, lostNow, before);
    const still = unaskedLost();
    stray.words = `頼んでいない ${things} が出た→${still.length ? `拾い直そうとしたが ${still.map(entry => `${entry.item}×${entry.n}`).join('・')} は戻らなかった（${picked}。目は 5 分で消える。足元の穴や近くを見て拾う）` : `拾い直した（${picked}）`}。残りの投げは止めた`;
  }
  if (kept.length && !done.length) return stopped(bot, rawKept.length && !plan.length ? 'raw_kept' : 'last_pickaxe_kept', kept.join('。'));
  const progress = () => ({ unit: 'item' as const, done: thrown, left: Math.max(0, asked - thrown) });
  /** What the body took up again of what it threw (a stack read at its own feet is picked up by standing there): the items now held beyond what was left after the throw. */
  const returned = () => plan.map(entry => ({ item: entry.item, n: Math.max(0, heldOf(entry) - (entry.have - (wentBy.get(entry.item) ?? 0))) })).filter(entry => entry.n > 0);
  const takeBack = (back: Array<{ item: string; n: number }>) => { for (const entry of back) { wentBy.set(entry.item, Math.max(0, (wentBy.get(entry.item) ?? 0) - entry.n)); thrown = Math.max(0, thrown - entry.n); } };
  const backWords = (back: Array<{ item: string; n: number }>) => `${back.reduce((sum, entry) => sum + entry.n, 0)} 個を拾い直した（${back.map(entry => `${entry.item}×${entry.n}`).join('・')}）`;
  const keptWords = () => kept.length ? `。${kept.join('。')}` : '';
  // Into lava: what is thrown is gone.
  if (intoLava) {
    await wait(ctx, 200);
    stats.lava += thrown;
    return { ok: true, text: `${done.join('、')}。溶岩 ${cellText(intoLava)} へ投げ入れた（物は消える。穴は掘っていない）${keptWords()}`, progress: progress() };
  }
  // The hole: the stacks are let fall, the cover goes on, and what lies where is read (the items are the body's own from then on: no pick-up of its own looks at them).
  let where = '';
  // The body could not walk CLEAR_M off what it threw (water, a narrow shaft): the heap lies within its pickup reach and is taken back (1126 run 8: dirt 0 to 22). That is not a drop done.
  let stayedNear = false;
  const notClear = (text: string): StepOutcome => ({ ok: false, reason: 'pickup_again', text: `拾い直される（離れられなかった）: ${text}。投げた物は足元に残り、そこに居ると拾い直す。捨てるなら別の場所で（tidy・別の広い所）`, progress: progress() });
  if (opened) {
    const closed = await closeDropPit(ctx, opened, cap);
    stats.inside += closed.inside; stats.outside += closed.outside; stats.unverified += closed.unverified;
    where = `。横の穴（深さ ${PIT_DEPTH}）に投げ入れた: ${closed.words}`;
    if (closed.outside > 0) {
      const lying = closed.entities.filter((entity: any) => entity?.position).map((entity: any) => ({ x: Math.floor(entity.position.x), y: Math.floor(entity.position.y), z: Math.floor(entity.position.z) }));
      const away = await walkClear(ctx, lying);
      if (!away.clear) stayedNear = true;
      if (away.words) where += `。穴から跳ねた分は ${away.words}`;
    } else if (closed.unverified === 0) where += '。拾い直さない';
    const back = returned();
    if (back.length) { takeBack(back); where += `。${backWords(back)}`; }
    if (stayedNear) return notClear(`${done.join('、')}${where}${keptWords()}`);
    return { ok: true, text: `${done.join('、')}${where}${keptWords()}`, progress: progress() };
  }
  // Where the items lay: the item entities that were not there before. mineflayer keeps a thrown item where it was spawned (at the hand) until
  // the server tells its moves, about once a second (end1109s02: read at 0.35 s, a throw with six free cells was said to lie "0.0m" off): the
  // line waits until each new item has been seen to move, or TOSS_SETTLE_MS (dropPit.settleNewItems, the hole's wait too).
  if (bot.entity?.position && thrown > 0) {
    try {
      await wait(ctx, 150);
      await settleNewItems(ctx, watch);
      const origin = bot.entity.position;
      const fresh = Object.values(bot.entities ?? {}).filter((e: any) => e?.name === 'item' && e.position && !before.has(e.id));
      // A throw at a creature or a cell (a trade's gold) is picked up on purpose; a throw to be rid of things is the body's own and no pick-up of its own looks at it.
      if (args.toward === undefined) for (const kind of thrownKinds) noteSelfDropped(bot, kind, fresh.filter((e: any) => droppedName(e) === kind || droppedName(e) === null) as any[], Date.now(), true);
      const landed = fresh.filter((e: any) => origin.distanceTo(e.position) <= 16)
        .map((e: any) => ({ at: { x: Math.floor(e.position.x), y: Math.floor(e.position.y), z: Math.floor(e.position.z) }, d: Math.hypot(e.position.x - origin.x, e.position.z - origin.z) }))
        .sort((a, b) => a.d - b.d);
      const aim = way ? `${pitWhy ? `穴は使えなかった: ${pitWhy}。` : ''}${way.ja}へ水平に投げた（その向きの空きは頭の高さで ${way.free >= TOSS_LOOKS ? `${TOSS_LOOKS} マス以上` : `${way.free} マス`}）。` : '';
      if (landed.length) {
        const near = landed[0];
        where = `。${aim}落ちた先 ${cellText(near.at)}（足から横 ${near.d.toFixed(1)}m）`;
        if (near.d >= TOSS_AWAY) where += `。${TOSS_AWAY}m 以上離れたので、そこへ歩いて戻らない限り拾い直さない`;
        else if (args.toward === undefined) {
          // Near: the body walks off itself (a short go, nothing dug or laid) instead of telling the planner to.
          const away = await walkClear(ctx, landed.map(item => item.at));
          stayedNear = !away.clear;
          where += `。近い（${TOSS_AWAY}m 未満）ので${away.words || '離れた'}`;
        } else where += `。近い（${TOSS_AWAY}m 未満）: 拾い直すなら歩いて拾う`;
      } else if (aim) where = `。${aim.replace(/。$/u, '')}（落ちた先は読めなかった）`;
      stats.level += thrown;
      // What came back into the pack is said, and thrown again from where the body now stands (twice at most), then it walks clear of the heap once more.
      for (let round = 0; round < 2 && args.toward === undefined; round++) {
        await wait(ctx, 200);
        const back = returned();
        if (!back.length) break;
        takeBack(back);
        where += `。${backWords(back)}`;
        const here = feetCell(bot);
        if (!here || !bot.entity?.position) break;
        const again = tossWay(bot, here);
        try { await guard(ctx, Promise.resolve(bot.lookAt(new Vec3(here.x + 0.5 + again.dx * 8, bot.entity.position.y + 1.62, here.z + 0.5 + again.dz * 8), true)), 1000); } catch (error) { if (error instanceof StepStopped) throw error; }
        for (const entry of back) {
          try { await guard(ctx, Promise.resolve(tossWorstFirst(ctx, bot, plan.find(candidate => candidate.item === entry.item)!.asked, Math.min(entry.n, heldOf(plan.find(candidate => candidate.item === entry.item)!)))), 4000); }
          catch (error) { if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error; }
        }
        await wait(ctx, 800);
        const lyingNow = Object.values(bot.entities ?? {}).filter((e: any) => e?.name === 'item' && e.position && bot.entity.position.distanceTo(e.position) <= 16)
          .map((e: any) => ({ x: Math.floor(e.position.x), y: Math.floor(e.position.y), z: Math.floor(e.position.z) }));
        const away = await walkClear(ctx, lyingNow);
        stayedNear = !away.clear;
        if (away.words) where += `。再び投げて${away.words}`;
        for (const entry of plan) {
          const now = Math.max(0, entry.have - heldOf(entry));
          thrown += Math.max(0, now - (wentBy.get(entry.item) ?? 0));
          wentBy.set(entry.item, now);
        }
      }
    } catch (error) { if (error instanceof StepStopped) throw error; }
  }
  // Continue contracts (1): the items thrown (counted from the pack), of the items asked (a kept last pickaxe is not asked).
  if (stayedNear && args.toward === undefined) return notClear(`${done.join('、')}${where}${keptWords()}`);
  return { ok: true, text: `${done.join('、')}${where}${keptWords()}`, progress: progress() };
}

/**
 * Takes up again what a throw hit by mistake (an item entity of a kind that was not asked for, new since the throw began): by id, with the pickup hand, which walks to it and says what it took.
 * Said in a few words for the line; what is not taken stays in the pack's count, which the caller reads again.
 */
async function takeStrayBack(ctx: StepContext, bot: any, lost: Array<{ item: string; n: number }>, lyingBefore: Set<number>): Promise<string> {
  await wait(ctx, 400);
  const names = new Set(lost.map(entry => entry.item));
  const ids = Object.values(bot.entities ?? {}).filter((e: any) => e?.name === 'item' && e.position && !lyingBefore.has(e.id) && names.has(String(droppedName(e)))).map((e: any) => e.id as number);
  if (!ids.length) return '落ちた物が見えず拾えなかった';
  try {
    const { pickup } = await import('./pickup.js');
    const took = await pickup(ctx, { ids });
    return String(took.text).slice(0, 120);
  } catch (error) {
    if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error;
    return `拾いに失敗: ${String((error as Error)?.message ?? error).slice(0, 60)}`;
  }
}

const droppedName = (entity: any): string | null => { try { return entity?.getDroppedItem?.()?.name ?? null; } catch { return null; } };
