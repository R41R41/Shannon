/**
 * What the body holds of wood and pickaxes, said the way the planner reads it (11/29 shoot, the stock owner's items 1, 2 and 5).
 *
 * The shoot made 14 crafting tables and took none back (about a third of the 47 logs it cut), went into the Nether three times with 0 to 4 logs
 * and no table, and at 18:00 its iron pickaxe broke with no table and two planks: eight minutes by hand. Three things are counted here, pure
 * (a list of stacks in, numbers and words out):
 *   - wood in logs (a log, or a stem of the Nether, is 1; four planks are 1; eight sticks are 1);
 *   - the pickaxes: how many of each kind and the uses they have left (one stone pickaxe is 131 uses);
 *   - whether a spare stone pickaxe can be made now, and what is short when it cannot.
 */
export interface StackLike { name: string; count: number; maxDurability?: number; durabilityUsed?: number }

/** Uses of one stone pickaxe: below this many left in all, a spare is made now. */
export const STONE_PICKAXE_USES = 131;
/** Stone pickaxes the body keeps in the pack (one is worn out in about 20 minutes of Nether digging). */
export const SPARE_STONE_PICKAXES = 2;
/** Blocks that make a stone pickaxe (the head and the tool's recipe takes any of these). */
export const STONE_TOOL_BLOCKS = ['cobblestone', 'cobbled_deepslate', 'blackstone'];

const LOG = /_log$|(?:crimson|warped)_stem$/u;
const STRIPPED_OR_WOOD = /_(wood|hyphae)$/u;
const PLANKS = /_planks$/u;
const TIERS = ['wooden', 'stone', 'golden', 'iron', 'diamond', 'netherite'] as const;
export type PickaxeKind = typeof TIERS[number];
/** Stack-up of the tiers in words. */
const KIND_WORD: Record<PickaxeKind, string> = { wooden: '木', stone: '石', golden: '金', iron: '鉄', diamond: 'ダイヤ', netherite: 'ネザライト' };
const DEFAULT_DURABILITY: Record<PickaxeKind, number> = { wooden: 59, stone: 131, golden: 32, iron: 250, diamond: 1561, netherite: 2031 };

const sum = (items: StackLike[], test: (name: string) => boolean) => items.filter(item => test(item.name)).reduce((total, item) => total + item.count, 0);

export interface WoodCount { logs: number; planks: number; sticks: number; equivalent: number }
/** Wood held: a log (or a crimson or warped stem) is 1, four planks 1, eight sticks 1. */
export function woodCount(items: StackLike[]): WoodCount {
  const logs = sum(items, name => LOG.test(name) || STRIPPED_OR_WOOD.test(name));
  const planks = sum(items, name => PLANKS.test(name));
  const sticks = sum(items, name => name === 'stick');
  return { logs, planks, sticks, equivalent: Math.round((logs + planks / 4 + sticks / 8) * 10) / 10 };
}

export interface PickaxeGroup { kind: PickaxeKind; count: number; usesLeft: number }
export interface PickaxeCount { groups: PickaxeGroup[]; stone: number; usesLeftTotal: number }
/** The pickaxes held, by kind, with the uses left (a tool with no durability read counts as new). */
export function pickaxeCount(items: StackLike[]): PickaxeCount {
  const byKind = new Map<PickaxeKind, PickaxeGroup>();
  for (const item of items) {
    const match = /^(wooden|stone|golden|iron|diamond|netherite)_pickaxe$/u.exec(item.name);
    if (!match) continue;
    const kind = match[1] as PickaxeKind;
    const max = Number(item.maxDurability) > 0 ? Number(item.maxDurability) : DEFAULT_DURABILITY[kind];
    const left = Math.max(0, max - Number(item.durabilityUsed ?? 0));
    const group = byKind.get(kind) ?? { kind, count: 0, usesLeft: 0 };
    group.count += item.count;
    group.usesLeft += left * item.count;
    byKind.set(kind, group);
  }
  const groups = TIERS.map(kind => byKind.get(kind)).filter((group): group is PickaxeGroup => !!group);
  return { groups, stone: byKind.get('stone')?.count ?? 0, usesLeftTotal: groups.reduce((total, group) => total + group.usesLeft, 0) };
}

export interface SpareKit {
  /** Stone pickaxes the pack can make now, up to `want`. */
  canMake: number;
  /** What is short for the first one, in words ("丸石 3 個"). */
  short: string[];
}
/**
 * Stone pickaxes that can be made from the pack: 3 blocks of cobblestone (or cobbled deepslate, blackstone) and 2 sticks each; the sticks are
 * made from planks (2 planks make 4 sticks) and the planks from logs. The table is not counted here (the caller says whether one is at hand).
 */
export function spareKit(items: StackLike[], want: number): SpareKit {
  const blocks = sum(items, name => STONE_TOOL_BLOCKS.includes(name));
  const wood = woodCount(items);
  const planksAvailable = wood.planks + wood.logs * 4;
  let canMake = 0;
  for (let n = 1; n <= want; n++) {
    const sticksNeeded = Math.max(0, n * 2 - wood.sticks);
    const planksNeeded = Math.ceil(sticksNeeded / 4) * 2;
    if (blocks >= 3 * n && planksAvailable >= planksNeeded) canMake = n; else break;
  }
  const short: string[] = [];
  if (canMake < 1) {
    if (blocks < 3) short.push(`丸石 ${3 - blocks} 個`);
    const planksNeeded = Math.ceil(Math.max(0, 2 - wood.sticks) / 4) * 2;
    if (planksAvailable < planksNeeded) short.push(`棒 ${Math.max(1, 2 - wood.sticks)} 本ぶんの板か原木`);
  }
  return { canMake, short };
}

export interface StockFacts {
  /** Crafting tables carried. */
  tables: number;
  woodLogEquivalent: number;
  pickaxes: PickaxeGroup[];
  usesLeftTotal: number;
  spareNow: 'yes' | 'no';
  spareDue: boolean;
  words: string;
}

/** Whether a spare stone pickaxe is due: fewer than SPARE_STONE_PICKAXES stone ones, or all the pickaxes' uses under one stone pickaxe's worth. */
export const spareDueOf = (count: PickaxeCount): boolean => count.stone < SPARE_STONE_PICKAXES || count.usesLeftTotal < STONE_PICKAXE_USES;

/**
 * The stock as the planner reads it: numbers and one short paragraph in plain Japanese. `tableAtHand`: a crafting table stands within reach
 * (the body has not carried it, but it can be used where it is).
 */
export function stockFacts(items: StackLike[], options: { tableAtHand?: boolean } = {}): StockFacts {
  const wood = woodCount(items);
  const pickaxes = pickaxeCount(items);
  const tables = sum(items, name => name === 'crafting_table');
  const tableUsable = tables > 0 || options.tableAtHand === true;
  const kit = spareKit(items, SPARE_STONE_PICKAXES - Math.min(SPARE_STONE_PICKAXES, pickaxes.stone) || 1);
  const spareNow = tableUsable && kit.canMake > 0 ? 'yes' : 'no';
  const due = spareDueOf(pickaxes);
  const lines: string[] = [];
  const have = pickaxes.groups.length
    ? pickaxes.groups.map(group => `${KIND_WORD[group.kind]} ${group.count} 本（あと ${group.usesLeft} 回）`).join('、')
    : 'ツルハシは持っていない';
  const tableWords = tables > 0 ? `作業台を ${tables} つ持っている` : options.tableAtHand ? '作業台が手の届く所にある' : '作業台を持っていない';
  const tail = (kit.canMake > 0 && tableUsable) ? `（${tableWords}、丸石と棒もある）`
    : `（足りない物：${[...(tableUsable ? [] : ['作業台']), ...kit.short].join('・') || '無し'}）`;
  const head = pickaxes.groups.length ? `ツルハシ：${have}。` : `${have}。`;
  // What is missing is wood (sticks, planks, logs): the next hand is said too, so that the spare is not left unmade until the last pickaxe breaks (12/17: 15 minutes of bare hands).
  const woodShort = spareNow !== 'yes' && kit.short.some(entry => entry.startsWith('棒'));
  const woodNext = woodShort ? '。次に木のそばを通る時に原木を取る' : '';
  if (pickaxes.usesLeftTotal < STONE_PICKAXE_USES) {
    lines.push(spareNow === 'yes' ? `${head}残りの合計が ${STONE_PICKAXE_USES} 回を切ったので、今、石のツルハシの予備を作る${tail}。`
      : `${head}残りの合計が ${STONE_PICKAXE_USES} 回を切った。予備の石のツルハシはまだ作れない${tail}${woodNext}。`);
  } else lines.push(spareNow === 'yes' ? `${head}予備は今作れる${tail}。` : `${head}予備はまだ作れない${tail}${woodNext}。`);
  const detail = `原木 ${wood.logs}・板 ${wood.planks}・棒 ${wood.sticks}`;
  lines.push(`木は原木換算で ${wood.equivalent} 本ぶん（${detail}）。`);
  return { tables, woodLogEquivalent: wood.equivalent, pickaxes: pickaxes.groups, usesLeftTotal: pickaxes.usesLeftTotal, spareNow, spareDue: due, words: lines.join('').slice(0, 300) };
}
