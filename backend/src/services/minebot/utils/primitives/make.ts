import { Vec3 } from 'vec3';
import { feetCell, relativeWords, type Cell } from '../localMap.js';
import { cellText, freeSlots, guard, inventoryCount, stopped, StepStopped, wait, type StepContext, type StepOutcome } from './common.js';
import { nearestTable, ROUND_SETTLE_MS, tableInReach } from './craft.js';
import { placeNearby } from './placeSpot.js';
import { go } from './go.js';
import { bedNameWords } from './bedWords.js';
import { withProgress } from './progressUnits.js';
import { craftEvents } from './craftEvents.js';
import { withWoodForms } from './woodRecipes.js';
import { resolveWoodName, syncPack } from './craftSync.js';
import { woodNear } from '../treeSearch.js';
import { takeFromFurnaces, ingotCounts, furnaceFacts } from './makeFurnace.js';
import { heldCount, wornCount } from './wornArmour.js';
import { BodyMap } from '../../execution/motorHosts.js';

/**
 * make: one item, and the parts it is made of, in a chain of crafts (hands-contract.md 4). The planner says what and how many; the body
 * works the parts out of what the pack holds: planks from logs, sticks from planks, the tool from both. A 3x3 recipe needs a crafting
 * table within reach: one standing near is used, else the one the pack holds is put down (and left there); with neither it stops
 * (`no_table`). When the pack cannot make it, nothing is made: the stop lists what is missing (`missing: oak_log×2・cobblestone×3`),
 * counted in the things the body cannot craft itself. It does not gather materials, and makes one kind of item and what it is made of.
 */
export interface MakeArgs { item: string; count?: number }

interface Step { item: string; recipe: any; times: number; per: number }
interface State { stock: Map<string, number>; steps: Step[]; short: Map<string, number>; nodes: number }

const MAX_NODES = 40_000;
const MAX_CANDIDATES = 16;
/** A table this near (metres) is walked to when none is within reach (end1109o05). */
const TABLE_WALK_M = 16;
/** With a table carried, one this near (metres) is still walked to first: it is not put down again beside one (run 5: a table put down 10 m from one standing). */
const CARRIED_REUSE_WALK_M = 8;
/** A table seen through rock or over a cliff is not walked to for the carried one's sake: the same height band, four seconds (the carried table goes down at once otherwise). */
const CARRIED_REUSE_DY = 2;
const CARRIED_REUSE_SECONDS = 4;
const nameOf = (bot: any, id: number): string => String(bot.registry?.items?.[id]?.name ?? id);

/** What a recipe takes: its ingredients by item name and count (the negative entries of the recipe's delta). */
function ingredientsOf(bot: any, recipe: any): Map<string, number> {
  const out = new Map<string, number>();
  for (const entry of recipe.delta ?? []) if (entry.count < 0) out.set(nameOf(bot, entry.id), (out.get(nameOf(bot, entry.id)) ?? 0) - entry.count);
  return out;
}
const perCraft = (recipe: any): number => Math.max(1, Number(recipe.result?.count ?? 1));
/** Every recipe of an item, those of the 3x3 table too. */
function recipesFor(bot: any, name: string): any[] {
  const item = bot.registry?.itemsByName?.[name];
  if (!item) return [];
  try { return withWoodForms(bot, name, (bot.recipesAll?.(item.id, null, true) ?? []) as any[]); } catch { return []; }
}
const clone = (state: State): State => ({ stock: new Map(state.stock), steps: [...state.steps], short: new Map(state.short), nodes: state.nodes });
const shortTotal = (state: State) => [...state.short.values()].reduce((sum, n) => sum + n, 0);
/** Of materials that are as short as each other, the common kind is the one told (oak before cherry, cobblestone before cobbled deepslate). */
const commonness = (state: State) => [...state.short].reduce((sum, [name, n]) => sum + n * (/^(oak_|cobblestone$|stick$|iron_ingot$|gold_ingot$|diamond$|string$|leather$)/u.test(name) ? 0 : 1), 0);

/**
 * Gets `qty` of `name` into the state's stock by crafting what the stock lacks, from what it holds: the recipe whose parts the pack
 * (and, failing that, the parts' own recipes) can give. A thing that cannot be crafted and is not held is recorded in `short`. The parts of
 * a craft are taken out of the stock as they are found, so two parts do not count the same log twice. True when the stock has `qty`.
 */
function obtain(bot: any, name: string, qty: number, state: State, path: readonly string[]): boolean {
  const have = state.stock.get(name) ?? 0;
  if (have >= qty) return true;
  const deficit = qty - have;
  if (++state.nodes > MAX_NODES) { state.short.set(name, (state.short.get(name) ?? 0) + deficit); return false; }
  const recipes = recipesFor(bot, name).filter(recipe => {
    const parts = ingredientsOf(bot, recipe);
    if (!parts.size || [...parts.keys()].some(part => part === name || path.includes(part))) return false;
    // A recipe that undoes another (an ingot from its block or its nuggets) is used only with what is held: the block is not made from the ingot to make the ingot.
    return ![...parts].some(([part, count]) => (state.stock.get(part) ?? 0) < count && recipesFor(bot, part).some(back => ingredientsOf(bot, back).has(name)));
  }).map(recipe => {
    const parts = ingredientsOf(bot, recipe);
    // The ones whose parts are in hand (or one craft from it: planks from the logs held) are tried first: a tool has a recipe for every kind of plank.
    let covered = 0;
    for (const [part, count] of parts) {
      const held = state.stock.get(part) ?? 0;
      covered += held >= count ? 1 : held > 0 ? 0.6 : recipesFor(bot, part).some(made => [...ingredientsOf(bot, made).keys()].every(inner => (state.stock.get(inner) ?? 0) > 0)) ? 0.5 : 0;
    }
    return { recipe, covered: covered / parts.size };
  }).sort((a, b) => b.covered - a.covered).slice(0, MAX_CANDIDATES);
  if (!recipes.length) { state.short.set(name, (state.short.get(name) ?? 0) + deficit); return false; }
  let best: { state: State; ok: boolean } | null = null;
  for (const { recipe } of recipes) {
    const trial = clone(state);
    const per = perCraft(recipe), times = Math.ceil(deficit / per);
    let ok = true;
    for (const [part, count] of ingredientsOf(bot, recipe)) {
      const wanted = count * times;
      if (!obtain(bot, part, wanted, trial, [...path, name])) ok = false;
      trial.stock.set(part, Math.max(0, (trial.stock.get(part) ?? 0) - wanted));
    }
    if (ok) {
      trial.steps.push({ item: name, recipe, times, per });
      trial.stock.set(name, have + times * per);
    }
    const better = !best || (ok && !best.ok) || (ok === best.ok && (ok ? trial.steps.length < best.state.steps.length
      : shortTotal(trial) < shortTotal(best.state) || (shortTotal(trial) === shortTotal(best.state) && commonness(trial) < commonness(best.state))));
    if (better) best = { state: trial, ok };
    if (ok && trial.steps.length === state.steps.length + 1) break;   // nothing is cheaper than one craft
    if (trial.nodes > MAX_NODES) break;
  }
  state.stock = best!.state.stock; state.steps = best!.state.steps; state.short = best!.state.short; state.nodes = best!.state.nodes;
  return best!.ok;
}

const stacksOut = (made: Map<string, number>) => [...made.entries()].map(([name, count]) => `${name}×${count}`);

/**
 * Continue contracts (1): progress in items (`done` what the pack gained of the item, `left` the count not yet made). `count` is how many MORE to make (the target is the
 * number held now plus count): a pack that holds that many already is not "already".
 */
/** Items that are stations themselves: a make of one that also set a table down must not leave its cell to be read as the station. */
const STATION_ITEMS = new Set(['furnace', 'blast_furnace', 'smoker']);

export async function make(ctx: StepContext, input: MakeArgs): Promise<StepOutcome> {
  const bot = ctx.bot;
  // A generic wood name (「planks」) is the kind the pack holds (`craftSync.ts`, task 193a86b0).
  const args: MakeArgs = { ...input, item: resolveWoodName(bot, String(input.item ?? '')) };
  const wanted = Math.max(1, Math.min(64, Math.round(args.count ?? 1)));
  // The pack as the server holds it before the progress is counted and the plan made from it (task 193a86b0: the copy said stripped_oak_log×3
  // where the server held oak_log×10; a copy short of the result would count the resync as made).
  if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow); } catch { /* closing */ } await wait(ctx, 100); }
  await syncPack(bot);
  const had = heldCount(bot, String(args.item ?? ''));
  return withProgress(() => makeItem(ctx, args), () => {
    const gained = Math.max(0, heldCount(bot, String(args.item ?? '')) - had);
    return { unit: 'item', done: gained, left: Math.max(0, wanted - gained) };
  });
}

/**
 * Whether making `input.item` from the pack takes a recipe of the 3x3 table (planks, sticks and the table itself are made in the hand). The plan is the one `make` makes;
 * a pack that cannot make the item at all says false (make itself says what is short, and there is no table to go to for it).
 */
export function makeNeedsTable(bot: any, input: MakeArgs): boolean {
  try {
    const name = resolveWoodName(bot, String(input.item ?? ''));
    if (!bot.registry?.itemsByName?.[name]) return false;
    const count = Math.max(1, Math.min(64, Math.round(input.count ?? 1)));
    const stock = new Map<string, number>();
    for (const entry of (bot.inventory?.items?.() ?? []) as Array<{ name: string; count: number }>) stock.set(entry.name, (stock.get(entry.name) ?? 0) + entry.count);
    const state: State = { stock, steps: [], short: new Map(), nodes: 0 };
    if (!obtain(bot, name, (stock.get(name) ?? 0) + count, state, [])) return false;
    return state.steps.some(step => step.recipe.requiresTable === true);
  } catch { return false; }
}

/** Keyed by the native body (each act reads it through a new motor port, and a record on the port is gone with it); a repeat count is forgotten after MISSING_KEEP_MS. */
const lastMissing = new BodyMap<{ key: string; times: number; at: number }>();
const MISSING_KEEP_MS = 600_000;
/**
 * Run 8: a make that stops for want of materials said only what was short; the body then stood at the same table and tried again, with the iron in a furnace that was not done.
 * The ingot counts, from the second stop at the same place for the same reason what to do instead, then the furnaces the body knows of (what is in them, the seconds to the batch) and the way to a table.
 * `between`: a sentence that goes first, then the repeat advice, then `after` (what the body took from the furnaces this time), then the places (the ingot counts and the seconds: the line is cut from the back, and the places are the long part).
 * The advice does not count the stops (act.ts says it, "同じ所・同じ理由でN回目", at the end of the line).
 */
export function missingContext(bot: any, lacking: string, between = '', after = ''): string {
  const feet = feetCell(bot);
  const parts: string[] = [];
  const now = Date.now();
  const dimension = String(bot.game?.dimension ?? '');
  const furnaces = ((bot.activeFurnaces ?? []) as any[]).filter(f => f?.pos && (!f.dimension || !dimension || f.dimension === dimension));
  let eta = 0;
  const places: string[] = [];
  for (const f of furnaces.slice(0, 2)) {
    const seconds = Math.max(0, Math.round((Number(f.readyAt) - now) / 1000));
    places.push(`かまど ${cellText(f.pos)}${feet ? `（${relativeWords(feet, f.pos)}）` : ''} ${f.item}×${f.count}${seconds > 0 ? ` あと約${seconds}秒` : ' 焼き上がり済み（take で取れる）'}`);
  }
  const table = nearestTable(bot);
  if (table && feet) places.push(`作業台 ${cellText(table)} まで ${Math.round(Math.hypot(table.x - feet.x, table.y - feet.y, table.z - feet.z))}m`);
  // The seconds in the advice are the ones of what is lacking (the ingots' short count), the same as in the ingot counts (rounded up), not of every furnace (beef, a batch that is all done much later).
  let backed = 0, unbacked = 0;
  for (const entry of lacking.split('・')) {
    const m = /^([a-z_]+)×(\d+)$/u.exec(entry.trim());
    const facts = m ? furnaceFacts(bot, m[1], Number(m[2]), now) : null;
    if (facts && facts.seconds !== null && facts.near > 0) { eta = Math.max(eta, Math.ceil(facts.seconds)); backed++; } else unbacked++;
  }
  const key = `${feet ? `${feet.x},${feet.y},${feet.z}` : '-'}|${lacking}`;
  const previous = lastMissing.get(bot);
  const times = previous && previous.key === key && now - previous.at < MISSING_KEEP_MS ? previous.times + 1 : 1;
  lastMissing.set(bot, { key, times, at: now });
  // 12/16: what the head decides on comes first and the places (long strings of cells) last: the shoot's 28 stops were cut from the back before the repeat advice (28 of 28).
  if (between) parts.push(between);
  if (times >= 2) parts.push(backed > 0 && unbacked > 0 ? 'ほかの足りない物を先に集めてから、もう一度' : eta > 0 ? `焼き上がる約${eta}秒後まで別の作業を進めてから、もう一度` : '材料を先に集める（同じ make を重ねても足りないまま）');
  if (after) parts.push(after);
  parts.push(...places);
  return parts.length ? `。${parts.join('。')}` : '';
}

/** When a log is what a make lacks: how much wood stands near (the frame's own scan), and the mine that would cover it. Empty when no log is lacking or nothing was scanned. */
function woodShortWords(bot: any, short: Map<string, number>): string {
  const logName = [...short.keys()].find(part => /_log$/u.test(part));
  if (!logName) return '';
  const near = woodNear(bot);
  if (!near) return '';
  const need = short.get(logName) ?? 1;
  if (!near.logs) return `。${near.withinM}m 以内に原木なし`;
  return `。近くに原木 ${near.logs} 本・木 ${near.trees} 本（${near.withinM}m 以内）。mine ${logName} count=${need} ${near.logs >= need ? 'で足りる' : 'では足りない（遠くの木も要る）'}`;
}

async function makeItem(ctx: StepContext, args: MakeArgs): Promise<StepOutcome> {
  const bot = ctx.bot;
  const name = String(args.item ?? '');
  const item = bot.registry?.itemsByName?.[name];
  if (!item) return fail(bot, 'no_recipe', `${name} は物の名前ではない${bedNameWords(bot, name) ?? ''}`);
  const count = Math.max(1, Math.min(64, Math.round(args.count ?? 1)));
  if (!recipesFor(bot, name).length) return fail(bot, 'no_recipe', `${name} の作り方が無い（かまどで焼く物・掘る物・取引で得る物かもしれない）`);
  const planFromPack = () => {
    const stock = new Map<string, number>();
    for (const entry of (bot.inventory?.items?.() ?? []) as Array<{ name: string; count: number }>) stock.set(entry.name, (stock.get(entry.name) ?? 0) + entry.count);
    const before = stock.get(name) ?? 0;
    const state: State = { stock, steps: [], short: new Map(), nodes: 0 };
    return { stock, before, state, ok: obtain(bot, name, before + count, state, []) };
  };
  let plan = planFromPack();
  // 11/30, 12/16: what is short may be in a furnace of the body's own (the short count done, or done within 30 s, in this or another furnace): it is taken, the body waits for it, and the make goes on.
  let furnaceWords = '';
  if (!plan.ok) {
    try {
      const gain = await takeFromFurnaces(ctx, plan.state.short, feetCell(bot));
      if (gain) { furnaceWords = gain.words; plan = planFromPack(); }
    } catch (error) { if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error; }
  }
  const { stock, state } = plan;
  if (!plan.ok) {
    const lacking = [...state.short.entries()].map(([part, n]) => `${part}×${n}`);
    const held = stacksOut(new Map([...stock.entries()].filter(([, n]) => n > 0).slice(0, 8)));
    // The hand's line is cut from the back (actReport.stoppedLine: 240, 340 with a root cause): what the head can act on goes right after what is short, in this order: the counts of the ingots and the seconds, the repeat advice, what was taken from the furnaces, the furnaces' places and the table, then the long account of what is held.
    return fail(bot, 'missing', `${lacking.join('・') || '?'}${missingContext(bot, lacking.join('・'), ingotCounts(bot, state.short).replace(/^。/u, ''), furnaceWords ? `この make で、${furnaceWords}` : '')}（作る物 ${name}×${count} と途中の物の分。何も作っていない${held.length ? `。持っている ${held.join(' ')}` : ''}）${woodShortWords(bot, state.short)}`);
  }
  // Room in the pack for what comes of it: a pack with no free slot takes the item only into a stack it already has.
  if (freeSlots(bot) === 0) {
    const room = ((bot.inventory?.items?.() ?? []) as any[]).some(entry => entry.name === name && entry.count < Number(item.stackSize ?? 64));
    if (!room) return fail(bot, 'full', `持ち物が満杯で ${name} を入れる所が無い（何も作っていない）`);
  }
  let table: any = null, placedAt: Cell | null = null, tableMade = false;
  const made = new Map<string, number>();
  /** The pieces made on the way (planks for the sticks): the events of what is made of them say so (intermediate). */
  const madeNames = new Set<string>();
  if (state.steps.some(step => step.recipe.requiresTable === true)) {
    table = tableInReach(bot);
    if (!table) {
      if (inventoryCount(bot, 'crafting_table') > 0) table = await walkToTable(ctx, CARRIED_REUSE_WALK_M, CARRIED_REUSE_SECONDS, CARRIED_REUSE_DY);
      if (table) {
        // a known table close by is the one used; the carried one stays in the pack
      } else if (inventoryCount(bot, 'crafting_table') > 0) {
        const put = await placeNearby(ctx, 'crafting_table');
        if ('fail' in put) return fail(bot, 'no_table', `作業台が要る。持っている crafting_table を置けなかった: ${put.fail.text}`);
        placedAt = put.cell;
        table = bot.blockAt?.(new Vec3(put.cell.x, put.cell.y, put.cell.z), false) ?? null;
        if (!table || table.name !== 'crafting_table') table = tableInReach(bot);
        if (!table) return fail(bot, 'no_table', `作業台を ${cellText(put.cell)} に置いたが、使える作業台として見えない`);
      } else {
        // end1109o05: a table 6.8 m off, out of the 4.5 m reach: four makes and walks stopped over 10 minutes. A table within TABLE_WALK_M
        // is walked to (the way only, nothing dug or placed) and then used.
        table = await walkToTable(ctx, TABLE_WALK_M);
      }
      // None in reach, none carried, none to walk to: the body makes one from planks (four planks, or a log), from what the plan leaves in the pack. A table is worth four planks; losing one is cheaper than going back for it.
      let planksNote = '';
      if (!table && inventoryCount(bot, 'crafting_table') === 0) {
        const tableState = clone(state);
        tableState.steps = [];
        if (obtain(bot, 'crafting_table', 1, tableState, [])) {
          for (const step of tableState.steps) {
            const gained = await craftStep(ctx, step, null, 'crafting_table', madeNames);
            if (gained.fail) return gained.fail;
          }
          const put = await placeNearby(ctx, 'crafting_table');
          if ('fail' in put) return fail(bot, 'no_table', `板から作った作業台を置けなかった: ${put.fail.text}`);
          placedAt = put.cell;
          tableMade = true;
          table = bot.blockAt?.(new Vec3(put.cell.x, put.cell.y, put.cell.z), false) ?? null;
          if (!table || table.name !== 'crafting_table') table = tableInReach(bot);
          if (!table) return fail(bot, 'no_table', `作業台を ${cellText(put.cell)} に置いたが、使える作業台として見えない`);
        } else {
          const held = [...stock.entries()].filter(([entry, n]) => n > 0 && /(_planks|_log|_stem|_hyphae)$/u.test(entry)).map(([entry, n]) => `${entry}×${n}`);
          planksNote = `。作業台を作る分の板 4 枚が足りない（持っている: ${held.join('・') || '板も原木も無い'}）`;
        }
      }
      if (!table) {
        const near = nearestTable(bot);
        const feet = feetCell(bot);
        return fail(bot, 'no_table', `${name} の途中に作業台（3x3）が要る。手の届く所に作業台が無く、持ってもいない${near && feet ? `（いちばん近い作業台 ${cellText(near)} 自分から${relativeWords(feet, near)}）` : near ? `（いちばん近い作業台 ${cellText(near)}）` : ''}${planksNote}`);
      }
    }
  }
  for (const step of state.steps) {
    const gained = await craftStep(ctx, step, table, name, madeNames);
    if (gained.fail) return { ...gained.fail, text: `${gained.fail.text}${made.size ? `（ここまでに作った: ${stacksOut(made).join('・')}）` : ''}` };
    made.set(step.item, (made.get(step.item) ?? 0) + gained.n);
  }
  const final = made.get(name) ?? 0;
  made.delete(name);
  const parts = stacksOut(made);
  return { ok: true, text: `make 済 ${name}×${final}${parts.length ? `（${parts.join('・')} も作った）` : ''}${placedAt ? `。作業台を ${cellText(placedAt)} に置いた${tableMade ? '（板から作った）' : ''}${STATION_ITEMS.has(name) ? `（その座標は作業台。作った ${name} は持ち物にあり、まだどこにも置かれていない。置くのは smelt）` : ''}` : ''}（今 ${heldCount(bot, name)} 個${wornCount(bot, name) > 0 ? `。うち ${wornCount(bot, name)} 個は体が自動で着た` : ''}）${furnaceWords ? `。${furnaceWords}` : ''}` };
}

/** The nearest known table within `limit` metres, walked to (the way only) and returned when it is in reach then; else null. */
async function walkToTable(ctx: StepContext, limit: number, seconds = 20, maxDy = Infinity): Promise<any> {
  const bot = ctx.bot;
  const near = nearestTable(bot);
  const feet = feetCell(bot);
  if (!near || !feet || Math.hypot(near.x - feet.x, near.y - feet.y, near.z - feet.z) > limit || Math.abs(near.y - feet.y) > maxDy) return null;
  const beside = [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([dx, dz]) => [0, -1, 1].map(dy => ({ x: near.x + dx, y: near.y + dy, z: near.z + dz })));
  await go(ctx, { goals: beside, range: 1, maxDrop: 3, seconds });
  return tableInReach(bot);
}

function fail(bot: any, reason: string, text: string): StepOutcome {
  return stopped(bot, reason, `make 止まった ${reason}: ${text}`);
}

/** One craft of a plan: `times` of the recipe, in the table's window when it is a 3x3. What the pack gained of the result is counted, not assumed. */
async function craftStep(ctx: StepContext, step: Step, table: any, target: string, madeNames: Set<string>): Promise<{ n: number; fail?: StepOutcome }> {
  const bot = ctx.bot;
  // The armour on the body counts with the pack: autoWearArmor puts a made piece on within a second, and the pack does not grow (11/29: "not increased" over two good crafts).
  const before = heldCount(bot, step.item);
  const held = () => heldCount(bot, step.item);
  if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow); } catch { /* closing */ } await wait(ctx, 100); }
  const intermediate = step.item !== target;
  const record = craftEvents(ctx, step.recipe, step.item, intermediate, madeNames);
  try {
    try {
      if (step.recipe.requiresTable === true || step.times === 1) {
        const crafted = await guard(ctx, Promise.resolve(bot.craft(step.recipe, step.times, step.recipe.requiresTable === true ? table : undefined)), 4000 + step.times * 400);
        if (!crafted) return { n: 0, fail: fail(bot, 'craft_failed', `${step.item} を作る途中で時間切れ（今 ${held()} 個）`) };
      } else {
        // In the hand, a round at a time, as the craft hand does (utils/primitives/craft): mineflayer's own loop starts the next round before the last one's result has
        // settled. S5's rig (c1, 2026-11-05): make ender_eye 12 made the twelve powder and then failed the eyes with "missing ingredient", and the head went to hunt
        // endermen for pearls it held.
        for (let round = 0; round < step.times; round++) {
          const roundStart = held();
          const crafted = await guard(ctx, Promise.resolve(bot.craft(step.recipe, 1, undefined)), 4000);
          if (!crafted) return { n: Math.max(0, held() - before), fail: fail(bot, 'craft_failed', `${step.item} を作る途中で時間切れ（${round}/${step.times} 回目まで。今 ${held()} 個）`) };
          if (round + 1 < step.times) await wait(ctx, ROUND_SETTLE_MS);
          if (held() <= roundStart && round + 1 < step.times) await wait(ctx, ROUND_SETTLE_MS);
        }
      }
    } catch (error) {
      if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error;
      await syncPack(bot);
      return { n: 0, fail: fail(bot, freeSlots(bot) === 0 ? 'full' : 'craft_failed', `${step.item} を作れなかった: ${String((error as Error)?.message ?? error).slice(0, 100)}`) };
    }
    await wait(ctx, 150);
    let gained = held() - before;
    // The server's pack decides whether the result came (the copy and the server came apart in task 193a86b0).
    if (gained <= 0 && await syncPack(bot)) gained = held() - before;
    if (gained <= 0) return { n: 0, fail: fail(bot, freeSlots(bot) === 0 ? 'full' : 'craft_failed', `${step.item} が増えていない（前 ${before} 個、今 ${held()} 個）`) };
    return { n: gained };
  } finally { record(); if (intermediate && held() > before) madeNames.add(step.item); }
}
