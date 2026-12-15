import { captureFurnaceProperties } from './furnaceProperties.js';
import { type Cell } from '../localMap.js';
import { itemsPerFuel } from '../fuelValues.js';
import pathfinder from 'mineflayer-pathfinder';
import { getNear, stepIntoReach } from './getNear.js';
import { go } from './go.js';
import { goWith, walkMovements, type WayNotes } from './walk.js';
import { noteStationContents } from './stationLedger.js';
import { blockAt, cellText, eyeDistance, findItem, guard, inventoryCount, placeText, stopped, StepStopped, USE_REACH, wait,
  type StepContext, type StepOutcome } from './common.js';

/**
 * furnace: at the furnace given, put the input and the fuel, or take out a slot (design mb-llm-centric 2.3). It is neither placed nor
 * walked to. The answer always says what the three slots hold afterwards, and when the batch will be done (also kept for the
 * observation: `bot.activeFurnaces`, the marks' "焼き上がり n 秒後").
 *
 * `furnaceWork` is the same thing with its numbers kept (what went in, what the slots hold, how long the batch has to go): the smelt hand
 * (primitives/smelt) is built on it. `limitByFuel` (smelt only) puts the fuel first and then no more input than the fuel in the furnace
 * will smelt; the rest stays in the pack and is counted in `heldBack`.
 */
export interface FurnaceArgs {
  at: Cell; put?: { item: string; count?: number }; fuel?: { item: string; count?: number }; take?: 'output' | 'input' | 'fuel' | 'all';
  limitByFuel?: boolean;
  /**
   * With `take`: a batch that is due within this many seconds is waited for here, by the exact remainder, and then taken (run 6: the head wrote `wait 30, take`
   * and a take sent early took 5 of 8; the wait is the body's, exact, and only for the short remainder). A longer remainder is answered 「まだ」 as before.
   */
  waitDue?: number;
  /**
   * G6 (round 9): with `canDig`, a take or a put that is not in reach goes to the furnace by the hand `go` (range 2; digs only what canDig names, at most maxDig blocks).
   * Without it the way is the one it always was (getNear / stepIntoReach).
   */
  canDig?: readonly string[]; maxDig?: number;
}

/** What a furnace's three slots hold after the hand, and whether and for how long it burns. */
export interface FurnaceLook {
  kind: string;
  input: { name: string; count: number } | null; fuel: { name: string; count: number } | null; output: { name: string; count: number } | null;
  burning: boolean | null;
  /** Seconds until the fueled input is smelted (null: empty input or unobserved burn/progress). */
  remainingSec: number | null;
}
export interface FurnaceWork {
  outcome: StepOutcome;
  look?: FurnaceLook;
  /** What this call moved: input and fuel put in, and input left in the pack for want of fuel (limitByFuel). */
  moved: { input: number; fuel: number; heldBack: number; /** Items taken out of a slot (op take). */ took?: number };
  /** The input slot already held another item (or the furnace could not take the item): the name it holds. */
  occupiedBy?: string;
}

const KINDS = new Set(['furnace', 'blast_furnace', 'smoker']);
const { goals } = pathfinder;

/**
 * A furnace that holds a batch the body put in and has not taken out (due or not): breaking it would drop the slots and lose the batch
 * (the pick-up of placed furnaces, run 5 issue 2, skips these). Its cell is in `bot.activeFurnaces` from the put until the take.
 */
export function furnaceBusy(bot: unknown, cell: Cell): boolean {
  const here = String((bot as { game?: { dimension?: unknown } })?.game?.dimension ?? '');
  const batches = (bot as { activeFurnaces?: Array<{ pos: Cell; dimension?: string }> })?.activeFurnaces;
  return Array.isArray(batches) && batches.some(f => f?.pos && f.pos.x === cell.x && f.pos.y === cell.y && f.pos.z === cell.z && (!f.dimension || !here || f.dimension === here));
}
const slotText = (item: any) => item ? `${item.name}×${item.count}` : '空';
const stackOf = (item: any) => item ? { name: String(item.name), count: Number(item.count) } : null;

/** The fuel that smelts `items` more: coal or charcoal (8 each) or planks (1.5 each). */
export function fuelNeedWords(items: number): string {
  return `石炭か木炭 ${Math.ceil(items / 8 - 1e-9)} か板 ${Math.ceil(items / 1.5 - 1e-9)}`;
}
/** How many inputs the queued fuel plus observed remaining burn time can finish, including current progress. */
function fuelCoverage(window: any, state: { burning: boolean | null; seconds: number | null; progress: number | null }, secondsEach: number): number {
  const fuel = window.fuelItem();
  return (fuel ? fuel.count * itemsPerFuel(String(fuel.name)) : 0) + (state.seconds !== null ? state.seconds / secondsEach + (state.progress ?? 0) : state.burning ? 1 : 0);
}

/** Drops the batch written for a furnace cell (this dimension): the furnace is gone or its slots are empty. */
function forgetBatch(bot: any, cell: Cell): void {
  const host = bot as { activeFurnaces?: any[] };
  if (Array.isArray(host.activeFurnaces)) host.activeFurnaces = host.activeFurnaces.filter(f => !sameBatch(f, cell, bot));
}
const sameBatch = (f: any, cell: Cell, bot: any) => f?.pos?.x === cell.x && f.pos.y === cell.y && f.pos.z === cell.z
  && (!f.dimension || !bot.game?.dimension || f.dimension === String(bot.game.dimension));

export async function furnaceWork(ctx: StepContext, args: FurnaceArgs): Promise<FurnaceWork> {
  const bot = ctx.bot;
  const cell = args.at;
  const none = { input: 0, fuel: 0, heldBack: 0 };
  const fail = (outcome: StepOutcome): FurnaceWork => ({ outcome, moved: none });
  const block = blockAt(bot, cell);
  if (!block) return fail(stopped(bot, 'unloaded', `${placeText(bot, cell)} は未ロード`, cell));
  if (!KINDS.has(block.name)) {
    // The cell is read (loaded) and is no furnace any more (broken by something else): its batch is gone with it, and is no longer told as due.
    forgetBatch(bot, cell);
    return fail(stopped(bot, 'not_furnace', `${placeText(bot, cell)} は ${block.name}（かまどではない）`, cell));
  }
  if (eyeDistance(bot, cell) > USE_REACH) await stepIntoReach(ctx, cell, USE_REACH);
  const distance = eyeDistance(bot, cell);
  if (distance > USE_REACH) return fail(stopped(bot, 'out_of_reach', `${placeText(bot, cell)} の ${block.name} に届かない（目から${distance.toFixed(1)}m、${USE_REACH}m まで）`, cell));
  if (args.put && !findItem(bot, args.put.item)) return fail(stopped(bot, 'missing_item', `${args.put.item} を持っていない`, cell));
  if (args.fuel && !findItem(bot, args.fuel.item)) return fail(stopped(bot, 'missing_item', `燃料の ${args.fuel.item} を持っていない`, cell));
  if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow); } catch { /* closing */ } await wait(ctx, 100); }
  let window: any;
  const properties = captureFurnaceProperties(bot);
  const secondsEach = block.name === 'furnace' ? 10 : 5;
  // A window that is still opening when the hand is stopped (or gives up waiting) opens on its own a moment later and nobody closes it: every later click of the pack goes to it in its numbering
  // (the 11/27 check: a tidy threw the stacks 6 slots off). Closed as it arrives.
  const opening: Promise<any> = (async () => bot.openFurnace(block))();   // a synchronous throw is a rejection too, caught below
  const closeLate = () => { opening.then((late: any) => { try { if (late && bot.currentWindow === late) bot.closeWindow(late); else late?.close?.(); } catch { /* closed */ } }, () => { /* never opened */ }); };
  try {
    const opened = await guard(ctx, opening, 4000);
    if (!opened) { properties.close(); closeLate(); return fail(stopped(bot, 'not_opened', `${placeText(bot, cell)} の ${block.name} が開かなかった（時間切れ。視線の途中に何かある）`, cell)); }
    window = opened.value;
  } catch (error) {
    properties.close();
    closeLate();
    if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error;
    return fail(stopped(bot, 'not_opened', `${placeText(bot, cell)} の ${block.name} が開かなかった: ${String((error as Error)?.message ?? error).slice(0, 80)}`, cell));
  }
  const notes: string[] = [];
  const moved = { input: 0, fuel: 0, heldBack: 0, took: 0 };
  let outputTook = 0;   // what came out of the output slot (the batch's items taken), apart from a take of the input or fuel
  let occupiedBy: string | undefined;
  const putFuel = async () => {
    if (!args.fuel) return;
    let current = window.fuelItem();
    if (current && current.name !== args.fuel.item) {
      // Run 8: the slot held other fuel (planks) and the coal the body carried was left out; the slot holds one kind: the old fuel is taken back to the pack and the asked fuel goes in
      // (a flame already burning goes on with what it has; it is the stack waiting behind it that changes).
      const old = current;
      const swapped = findItem(bot, args.fuel.item) ? await guard(ctx, Promise.resolve(window.takeFuel()), 3000) : null;
      if (!swapped) {
        notes.push(`燃料の枠には既に ${old.name}×${old.count} があり、${args.fuel.item} は入れていない`);
        return;
      }
      notes.push(`枠の燃料 ${old.name}×${old.count} を取り出して入れ替えた`);
      current = window.fuelItem();
      if (current) return;
    }
    const have = inventoryCount(bot, args.fuel.item);
    const count = Math.min(have, Math.max(1, Math.round(args.fuel.count ?? 1)), 64 - (current?.count ?? 0));
    const item = findItem(bot, args.fuel.item);
    if (count > 0 && item) {
      const done = await guard(ctx, Promise.resolve(window.putFuel(item.type, null, count)), 3000);
      if (done) moved.fuel += count;
      notes.push(done ? `燃料 ${args.fuel.item}×${count} を入れた` : `燃料を入れられなかった（時間切れ）`);
      // Run 43 (+720, +944, +1,091: the planks and the wood went into the furnace; at the diamonds there was no table and no planks, 270 s back up):
      // wood burnt with no table carried and fewer than 4 planks left is said.
      const left = (bot.inventory?.items?.() ?? []).filter((entry: any) => /_planks$/u.test(String(entry?.name))).reduce((sum: number, entry: any) => sum + Number(entry.count ?? 0), 0);
      if (done && /_planks$|_log$|_wood$|_stem$|^crafting_table$/u.test(args.fuel.item) && !findItem(bot, 'crafting_table') && left < 4) {
        notes.push(`作業台なしで板は残り ${left}（作業台は板 4。燃料は石炭・木炭を先に）`);
      }
    }
  };
  const putInput = async () => {
    if (!args.put) return;
    const current = window.inputItem();
    if (current && current.name !== args.put.item) {
      occupiedBy = String(current.name);
      notes.push(`材料の枠には既に ${current.name}×${current.count} があり、${args.put.item} は入れていない（先に take:"input"）`);
      return;
    }
    const have = inventoryCount(bot, args.put.item);
    const room = 64 - (current?.count ?? 0);
    const asked = Math.min(have, Math.max(1, Math.round(args.put.count ?? have)), room);
    // smelt: no more than the fuel in the furnace smelts (what is in the slot and burning, with the input already there).
    const smeltable = args.limitByFuel ? Math.max(0, Math.floor(fuelCoverage(window, properties.read(window), secondsEach)) - (current?.count ?? 0)) : asked;
    const count = Math.min(asked, smeltable);
    if (args.limitByFuel && count < asked) moved.heldBack = asked - count;
    const item = findItem(bot, args.put.item);
    if (count > 0 && item) {
      const done = await guard(ctx, Promise.resolve(window.putInput(item.type, null, count)), 3000);
      if (done) moved.input += count;
      notes.push(done ? `${args.put.item}×${count} を入れた` : `${args.put.item} を入れられなかった（時間切れ）`);
    } else if (args.limitByFuel && moved.heldBack > 0) notes.push(`${args.put.item} は燃料が足りず入れていない（${moved.heldBack} 個）`);
  };
  try {
    if (args.take) {
      for (const slot of args.take === 'all' ? ['output', 'input', 'fuel'] : [args.take]) {
        const item = slot === 'output' ? window.outputItem() : slot === 'input' ? window.inputItem() : window.fuelItem();
        if (!item) continue;
        const taken = await guard(ctx, Promise.resolve(slot === 'output' ? window.takeOutput() : slot === 'input' ? window.takeInput() : window.takeFuel()), 3000);
        if (taken) { moved.took += Number(item.count ?? 0); if (slot === 'output') outputTook += Number(item.count ?? 0); }
        notes.push(taken ? `${slot === 'output' ? '出来上がり' : slot === 'input' ? '材料' : '燃料'}の ${item.name}×${item.count} を取った` : `${slot} を取れなかった（時間切れ）`);
      }
    }
    if (args.limitByFuel) { await putFuel(); await putInput(); } else { await putInput(); await putFuel(); }
    await wait(ctx, 200);
    const input = window.inputItem(), fuel = window.fuelItem(), output = window.outputItem();
    const state = properties.read(window), burning = state.burning;
    const progress = state.progress ?? 0;
    // Run 43 (+720 q69: raw_iron ×15 with one plank, 「焼き上がり 約150秒後」; the plank smelts 1.5, and five waits before a furnace out of fuel
    // came to about 420 s): the time is the fuel's, not the input's, and what the fuel will not smelt is said with what it takes.
    const coverage = fuelCoverage(window, properties.read(window), secondsEach);
    const fueled = input ? Math.min(input.count, Math.max(burning ? 1 : 0, Math.floor(coverage + 1e-9))) : 0;
    const unfueled = input ? input.count - fueled : 0;
    const remaining = input && burning !== null && state.progress !== null ? Math.max(0, fueled * secondsEach - progress * secondsEach) : null;
    noteStationContents(bot, cell, !!(input || output));
    const host = bot as { activeFurnaces?: any[] };
    // The batch written before is kept when this reading cannot rewrite it: the window gave no burn or progress packet (an early take is a short look and
    // often has none) or there is output not taken yet. Dropping it would hide the furnace from the ledger and let the pick-up of placed furnaces break one that
    // still holds a batch.
    const before = (host.activeFurnaces ?? []).find(f => sameBatch(f, cell, bot));
    host.activeFurnaces = (host.activeFurnaces ?? []).filter(f => f !== before && !(f.pos.x === cell.x && f.pos.y === cell.y && f.pos.z === cell.z));
    if (input && (fuel || burning) && remaining !== null) {
      host.activeFurnaces.push({ pos: { ...cell }, item: input.name, count: fueled, startedAt: Date.now(), readyAt: Date.now() + Math.round(remaining * 1000),
        dimension: String(bot.game?.dimension ?? ''), smeltSecondsEach: secondsEach, ...(unfueled > 0 ? { unfueledCount: unfueled } : {}) });
    } else if (before && (output || (input && remaining === null))) {
      // 12/16: a batch kept as it was written (no burn or progress packet) is kept less what this take took out of the output: the items are no longer "done in the furnace".
      // Only as many as the record itself counts as done by now (a record written from a window read does not count the output, and nothing is taken off it for what it never counted).
      const recordDone = Math.max(0, before.count - Math.ceil(Math.max(0, before.readyAt - Date.now()) / 1000 / secondsEach));
      const left = Math.max(0, before.count - Math.min(outputTook, recordDone));
      if (left > 0) host.activeFurnaces.push(left < before.count ? { ...before, count: left } : before);
    }
    const timing = !input ? '' : burning === null || remaining === null ? '。燃焼・進みの通知が未確認（燃料切れとは判断できない）' : !(fuel || burning) ? '。燃料が無く、燃えてもいない（このままでは焼けない）'
      : unfueled > 0 ? `。燃料で焼けるのは約 ${fueled} 個まで（材料 ${input.count}）。あと ${unfueled} 個分の燃料が要る（${fuelNeedWords(unfueled)}）。約${Math.round(remaining)}秒で止まる`
        : `。焼き上がり 約${Math.round(remaining)}秒後`;
    // Run 8: a take that came out short (the batch is still smelting): the furnace's state said in the same line, so the next hand is not a blind second take.
    const smeltingNote = args.take && moved.took > 0 && input && remaining !== null && (args.take === 'output' || args.take === 'all')
      ? `まだ ${input.count} 個が焼けている中（材料 ${input.name}×${input.count}・燃料 ${fuel ? `${fuel.name}×${fuel.count}` : '無し'}${burning ? '・燃焼中' : ''}・あと約${Math.round(remaining)}秒）。` : '';
    const items = [input, fuel, output].filter(Boolean).map((item: any) => `${item.name}×${item.count}`);
    const look: FurnaceLook = { kind: block.name, input: stackOf(input), fuel: stackOf(fuel), output: stackOf(output), burning, remainingSec: input ? remaining : null };
    return { moved, look, ...(occupiedBy ? { occupiedBy } : {}), outcome: { ok: true, at: cell, data: { container: { at: cell, kind: block.name, items } },
      // Run 43: the time and what the fuel will not smelt first (the hand's line is 160 characters), then what was moved and the slots.
      text: `${smeltingNote}${args.take && moved.took === 0 && input && remaining !== null && remaining > 0 ? `まだ出来ていない（あと約${Math.round(remaining)}秒。待たずに別の作業を進め、時間が来たらもう一度 take）。` : ''}${timing ? `${timing.replace(/^。/u, '')}。` : ''}${notes.length ? `${notes.join('、')}。` : ''}${cellText(cell)} の ${block.name}: 材料 ${slotText(input)}・燃料 ${slotText(fuel)}・出来上がり ${slotText(output)}${burning ? '（燃えている）' : ''}` } };
  } finally { properties.close(); try { window.close(); } catch { /* closed */ } }
}

/**
 * Walks toward a furnace whose chunk is not loaded (the body went off to work elsewhere while it burnt) until the chunk is read, the way a far `go` does
 * (GoalNearXZ: the route search plans only through loaded chunks, so the goal is a column and the walk is taken in legs while there is time).
 * Returns the block read at the cell afterwards (null: still not loaded).
 */
async function walkToLoad(ctx: StepContext, cell: Cell, notes: WayNotes): Promise<any> {
  const bot = ctx.bot;
  const navigator = bot.pathfinder as { movements?: unknown; setMovements(movements: unknown): void } | undefined;
  if (!navigator) return null;
  const previous = navigator.movements;
  try {
    navigator.setMovements(walkMovements(bot, true));
    for (let leg = 0; leg < 6 && !blockAt(bot, cell) && ctx.deadline - Date.now() > 1500; leg++) {
      const gone = await goWith(ctx, new goals.GoalNearXZ(cell.x + 0.5, cell.z + 0.5, 5), Math.max(1000, ctx.deadline - Date.now()), notes);
      if (gone.timedOut || gone.stuck || gone.error) break;
    }
  } finally { try { if (previous) navigator.setMovements(previous); } catch { /* kept */ } }
  return blockAt(bot, cell);
}

/** The way to a furnace dug through what the planner allowed (null: in reach already, or nothing to dig); the stop outcome when the way was not made. */
async function digTo(ctx: StepContext, args: FurnaceArgs): Promise<StepOutcome | null> {
  if (!args.canDig?.length || !(args.take || args.put || args.fuel)) return null;
  const block = blockAt(ctx.bot, args.at);
  if (block && KINDS.has(String(block.name)) && eyeDistance(ctx.bot, args.at) <= USE_REACH) return null;
  const gone = await go(ctx, { goals: [args.at], range: 2, canDig: [...args.canDig], maxDig: args.maxDig, seconds: Math.max(5, Math.min(60, Math.floor((ctx.deadline - Date.now()) / 1000))) });
  return gone.ok ? null : gone;
}

export async function furnace(ctx: StepContext, args: FurnaceArgs): Promise<StepOutcome> {
  const dug = await digTo(ctx, args);
  if (dug) return dug;
  // Run 5 (11/11): taking is a collect. The head sends a take for a furnace it has walked away from; the body walks there itself, to the chunk when it is
  // not loaded and then to where the furnace is in reach and seen (put and the smelt hand keep their rules: they are for a furnace the planner stands at).
  if (args.take && !args.canDig?.length) {
    const notes: WayNotes = { opened: [], leaves: 0 };
    let block = blockAt(ctx.bot, args.at);
    if (!block) block = await walkToLoad(ctx, args.at, notes);
    if (KINDS.has(String(block?.name))) {
      // getNear answers at once when the furnace is in reach and seen, so it is asked every time (no bound of its own that could differ from the hand's).
      const near = await getNear(ctx, args.at, notes, 4.2, Math.max(1000, ctx.deadline - Date.now()));
      if (!near.near) {
        return stopped(ctx.bot, near.timedOut ? 'limit_time' : 'unreachable',
          `${placeText(ctx.bot, args.at)} のかまどに近づけない（${near.timedOut ? '時間切れ' : near.stuck ? '4 秒進めず' : '道が無いか、見える所に立てない'}）`, args.at);
      }
    }
  }
  let waitedNote = '';
  if (args.take && args.waitDue && args.waitDue > 0) {
    const host = ctx.bot as { activeFurnaces?: Array<{ pos: Cell; dimension?: string; readyAt: number }> };
    const batch = (host.activeFurnaces ?? []).find(f => sameBatch(f, args.at, ctx.bot));
    const left = batch ? batch.readyAt - Date.now() : 0;
    if (left > 0 && left <= args.waitDue * 1000 && left + 700 < ctx.deadline - Date.now()) {
      await wait(ctx, left + 700);
      waitedNote = `焼き上がりまで約 ${Math.max(1, Math.round(left / 1000))} 秒を体が待って取りに来た。`;
    }
  }
  const worked = await furnaceWork(ctx, args);
  if (waitedNote) worked.outcome = { ...worked.outcome, text: `${waitedNote}${worked.outcome.text}` };
  // Continue contracts (1): progress in items (what was put into the slots and what was taken out of them).
  const moved = worked.moved.input + worked.moved.fuel + (worked.moved.took ?? 0);
  return worked.outcome.progress ? worked.outcome : { ...worked.outcome, progress: { unit: 'item', done: moved, left: null } };
}
