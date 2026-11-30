import { Vec3 } from 'vec3';
import { digBlockVerified, ServerDigUnconfirmedError } from '../digBlockVerified.js';
import { threatsExposedBy, ThreatExposedError, type ExposingThreat } from '../exposureGuard.js';
import { LavaReleaseError, lavaReleasedBy } from '../lavaSafety.js';
import { fallIsDangerous, stepOffDrop } from '../edgeGuard.js';
import { fallsOntoBody } from '../fallingAbove.js';
import { chooseTool, canHarvest, usesLeft, wearCostSeconds } from '../toolChoice.js';
import { PROTECTED_UTILITY_BLOCKS } from '../../constants.js';
import { ownedAt, ownerWords } from '../ownedBlocks.js';
import { bodyReader, cellKey, feetCell, relativeWords, type Cell } from '../localMap.js';
import { blockInSight, eyeOf } from '../probeTools.js';
import { blockAt, cellNow, cellText, DIG_REACH, eyeDistance, findItem, guard, inventoryCount, isAirLike, letGo, NETHERRACK_PACK_CAP, placeText, stopped, StepStopped, wait, waitUntil,
  type StepContext, type StepOutcome } from './common.js';
import { pickup } from './pickup.js';
import { withProgress } from './progressUnits.js';
import { assessBreathingDig, assessBreathingWork, breathingWorkWords } from '../breathingWork.js';
import { digSlowed, installVanillaDigTime } from '../digTimeIn.js';
import { emptyTheHand, junkInHand, takeTool, worthSwitching } from '../holdForDig.js';
import { steadyInWater } from './footing.js';
import { noteDugCell } from './dugCells.js';
import { growthOf } from './growthReading.js';
import { bodyEnclosed, harmfulWetFaces, noteSealed, sealWetFaces, waterReachesBody } from './wetWall.js';
import { damBlockHeld, waterLevel } from './stanch.js';
import { place } from './place.js';
import { stepIntoReach } from './getNear.js';
import { guardDrop, dropWouldBurn } from './dropGuard.js';
import { dimensionOf } from './walk.js';
import { dropRisk } from '../dropFate.js';

/**
 * dig: the cells in order (design mb-llm-centric 2.3). The tool is the one asked for, else the quickest carried that makes the block
 * drop; none is made, none is placed, no way round is dug (only, with `openSight`, the one or two blocks hiding a cell). It stops, saying exactly why, at a cell it cannot reach, one nothing can
 * break, one that needs a tool not carried, a chest or bed or furnace (it may be a village's: `take` digs it), one that would let a
 * shut-out hostile at the body (`exposeOk` digs it), and (the safety rules that stay) one that would let lava onto the body or drop the
 * body a dangerous height. A cell already empty is said and passed.
 */
export interface DigArgs {
  at: Cell[]; tool?: string; collect?: boolean; take?: boolean; exposeOk?: boolean | string[];
  /**
   * Run 42 (+820, replayed): dig a thin block the walk passes through but that holds the body up (a carpet, a snow layer: open to the walk, a
   * collision box to the feet). Without it such a cell is "already open" and nothing is dug. Not a hand's field: go's climb sets it for its floor.
   */
  thin?: boolean;
  /**
   * A plant the walk passes through (sugar cane, grass, a flower, a berry bush) that the planner names as the cell to dig is broken like any block, not passed by as "already open"
   * (the cane stand and the grass of a meadow gave nothing to a dig that skipped them: no cane, no wheat seeds). Air, water and lava stay "already open". Set by the planner's hand
   * only (act): the walk's own digs (a way cleared, fire doused, a roof) keep skipping plants as before.
   */
  plants?: boolean;
  /**
   * Run 62 (282–667 s, the village's beds: not_visible six times, each a bed or planks behind one cobblestone, glass pane or stair of the
   * house wall): a cell asked for but hidden by one or two ordinary blocks within reach has those dug first, as a player breaks the wall in
   * front of it. Each passes the same checks as a cell asked for; a chest, bed or furnace in the way still stops. Set by the planner's hand
   * only (act): mine, go and the reflexes that dig keep their own ways round.
   */
  openSight?: boolean;
  /**
   * Run 6: use's bucket opens the one wall between a dry floor and a water source, fills at once and closes the wall again (utils/primitives/fillStand); only that hand may dig a
   * block that water touches. Not a hand's field.
   */
  wallOpen?: boolean;
  /**
   * Run 8 (11/13, six obsidian burnt): the drop of the cell is kept from lava before it is dug (utils/primitives/dropGuard): the lava over and beside it put out with a cheap block,
   * the air it would fall through into lava filled, lava right under it covered by water poured on top (a water bucket carried, taken back after). 'require': a cell whose drop
   * would still burn is not dug (said; with nothing dug the stop is drop_would_burn); 'try': it is dug anyway. Default: 'require' for a block worth its drop (obsidian, an ore)
   * that is collected. Not a hand's field.
   */
  keepDrop?: 'require' | 'try';
  /**
   * Water over the cell is the hand's own cover (obsidian's covered dig: it falls into the hole and sets the lava under it): neither sealed before the dig nor plugged after it.
   * Not a hand's field.
   */
  keepWater?: boolean;
  /** The blocks the drop's guard may lay (the obsidian hand's canPlace; default the cheap ones), at most `guardMaxPlace`, each laid told to `onGuardPlaced`. Not a hand's field. */
  guardBlocks?: readonly string[];
  guardMaxPlace?: number;
  onGuardPlaced?: (count: number) => void;
}

/** The blocks whose drop is the reason to dig them (a guard is worth its blocks): obsidian, and ore. Ancient debris and netherite do not burn. */
export function worthKeeping(name: string): boolean {
  return name === 'obsidian' || name === 'crying_obsidian' || name.endsWith('_ore');
}

/** At most this many blocks opened in one hand to see the cells asked. */
const MAX_OPENED = 3;
/** The blocks between the eye and a cell asked that may be dug to see it (null: none to dig, or one that may not be dug). */
function sightOpening(bot: any, between: Array<{ at: Cell; name: string }>, used: number): Cell[] | null {
  if (!between.length || between.length > 2 || used + between.length > MAX_OPENED) return null;
  for (const { at } of between) {
    const block = blockAt(bot, at);
    if (!block || isAirLike(block) || block.name === 'water' || block.name === 'lava' || PROTECTED_UTILITY_BLOCKS.has(block.name)) return null;
    if (UNBREAKABLE.has(block.name) || block.diggable === false || block.hardness === null || block.hardness < 0) return null;
    if (eyeDistance(bot, at) > DIG_REACH) return null;
  }
  return between.map(entry => entry.at);
}

/** Whether the planner has let this kind in: every kind (true), or the kinds it named. */
export function exposeAllows(exposeOk: boolean | string[] | undefined, kind: string): boolean {
  if (exposeOk === true) return true;
  return Array.isArray(exposeOk) && exposeOk.some(name => String(name).toLowerCase().replace(/^minecraft:/u, '') === kind.toLowerCase());
}

const MAX_CELLS = 16;
/** What a stop for the water says first (run 6: the same words 14 times, the planner repeating the same dig): the action, not the arithmetic. */
const BREATHING_NEXT = '頭が水: 足元に dirt か cobblestone を置くか流れの外へ。同じ手は繰り返さない。';

/**
 * The water beside or over a cell (a dig lets it in: water runs down and sideways, never up). Run 6: the body's own dig of the stone between its tunnel and an underground lake
 * flooded the tunnel and it spent 480 s in it; go and mine already refuse this, a planner's dig did not. Null when no water touches the cell.
 */
export function waterBeside(bot: any, cell: Cell): Cell | null {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]] as const) {
    const at = { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz };
    if (blockAt(bot, at)?.name === 'water') return at;
  }
  return null;
}
export { bodyEnclosed };
const UNBREAKABLE = new Set(['bedrock', 'barrier', 'end_portal_frame', 'end_portal', 'end_gateway', 'command_block', 'structure_block', 'reinforced_deepslate']);

/**
 * The fall the body takes if this cell is gone (null: not in the body's column under its feet, or a fall it survives). Run 27 (2026-10-22):
 * a dig straight down took the next cell while the body was still dropping into the one before, so "the cell under the feet" was not
 * that cell and nothing was checked; the body fell 19 hearts into a cave. Any cell of the column under the feet now counts, as the
 * fall to the first floor left without it (lava below: no landing).
 */
export function footingDrop(bot: any, cell: Cell): number | null {
  const position = bot.entity?.position;
  if (!position || cell.y > Math.floor(position.y - 0.01)) return null;
  const corners = [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]];
  if (!corners.some(([dx, dz]) => Math.floor(position.x + dx) === cell.x && Math.floor(position.z + dz) === cell.z)) return null;
  const without = { blockAt: (at: Vec3) => (Math.floor(at.x) === cell.x && Math.floor(at.y) === cell.y && Math.floor(at.z) === cell.z
    ? { name: 'air', boundingBox: 'empty' } : bot.blockAt(at)) as any };
  let drop = 0;
  try { drop = stepOffDrop(without, position.x, position.y, position.z); } catch { return null; }
  return fallIsDangerous(drop, bot.health ?? 20) ? drop : null;
}

/**
 * The water the body drops into if this cell of its footing is gone (null: not its footing, the body already in water, or no water under it).
 * Run 58 (hold 1): `mine` refused the iron ore under the body (water beside it); the model judged "water is harmless" and dug the same block
 * with `dig`. footingDrop passes a fall into water (no damage), and the body sank into an aquifer roofed with stone whose only air was the
 * one-wide hole above: two minutes of failed climbs. The fall is said before the dig, with the way around it.
 */
export function footingWater(bot: any, cell: Cell): { at: Cell; name: string } | null {
  const position = bot.entity?.position;
  if (!position || cell.y > Math.floor(position.y - 0.01)) return null;
  const corners = [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]];
  if (!corners.some(([dx, dz]) => Math.floor(position.x + dx) === cell.x && Math.floor(position.z + dz) === cell.z)) return null;
  const here = blockAt(bot, { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) });
  if (here?.name === 'water') return null;
  for (let y = cell.y - 1; y >= cell.y - 40; y--) {
    const below = blockAt(bot, { x: cell.x, y, z: cell.z });
    if (!below) return null;
    if (below.name === 'water') return { at: { x: cell.x, y, z: cell.z }, name: 'water' };
    if (!isAirLike(below)) return null;
  }
  return null;
}

/**
 * end1109o05: the model named tool=iron_pickaxe for plain stone and the iron pickaxe went 250 → 17 in 35 minutes, the wear-aware choice
 * overridden by the name. The carried tool that also makes the block drop and wears less than the one asked for, or null (an enchanted
 * tool is kept as asked: silk touch or fortune is why it was named).
 */
export function cheaperThanAsked(bot: any, block: any, asked: any): any | null {
  if (!asked || (asked.enchants?.length ?? 0) > 0) return null;
  const tools = (bot.inventory?.items?.() ?? []) as any[];
  const cheaper = chooseTool(block, tools, { requireHarvest: true, effects: bot.entity?.effects });
  return cheaper && cheaper.type !== asked.type && wearCostSeconds(cheaper) < wearCostSeconds(asked) ? cheaper : null;
}

async function holdTool(ctx: StepContext, block: any, asked: string | undefined, fast = false): Promise<{ held: string; fail?: StepOutcome }> {
  const bot = ctx.bot;
  if (asked === 'hand') {
    if (bot.heldItem) { try { await guard(ctx, Promise.resolve(bot.unequip('hand')), 3000); } catch (error) { if (error instanceof StepStopped) throw error; } }
    return { held: '素手' };
  }
  let item: any = null;
  let kept = '';
  if (asked) {
    item = findItem(bot, asked);
    if (!item) return { held: '', fail: stopped(bot, 'missing_item', `${asked} を持っていない（${block.name} を掘る道具に指定された）`) };
    // Run 6: wear is not saved when every second is breath (a body in water or off its feet digs 5 to 25 times slower: the wooden pickaxe asked-down from the iron one took 26 s of a 15 s breath).
    const cheaper = fast ? null : cheaperThanAsked(bot, block, item);
    if (cheaper) { kept = `（${item.name} は取っておいた）`; item = cheaper; }
  } else {
    const tools = (bot.inventory?.items?.() ?? []) as any[];
    item = chooseTool(block, tools, { requireHarvest: true, effects: bot.entity?.effects, fastest: fast });
    if (!item && block.harvestTools && !tools.some(tool => canHarvest(block, tool))) {
      return { held: '', fail: stopped(bot, 'no_harvest_tool', `${block.name} は持っている道具では何も落ちない（掘る道具が無い）。何も落ちなくても掘るなら tool:"hand"`) };
    }
  }
  if (!item) {
    // The bare hand is the best there is for this block (no tool does it better, or none is carried): food or a block left in the hand (a meal, a place) is put away, so the film shows no mutton chopping logs.
    if (!asked && !fast && junkInHand(bot)) { try { await guard(ctx, emptyTheHand(bot), 3000); } catch (error) { if (error instanceof StepStopped) throw error; } }
    return { held: bot.heldItem?.name ?? '素手' };
  }
  if (bot.heldItem?.type === item.type) return { held: `${item.name}${kept}` };
  // A tool the head named is taken as named. The tool the choice names is taken when the change pays (what it saves in time and wear is more than the change takes) or the block drops nothing without it;
  // a held tool that is as good stays (a hand that dug logs, then a stone, then a log does not change three times for a tenth of a second).
  const needed = !!block.harvestTools && !canHarvest(block, bot.heldItem) && canHarvest(block, item);
  if (!asked && !needed && !worthSwitching(bot, block, item, { fast })) return { held: bot.heldItem?.name ?? '素手' };
  const outcome = await guard(ctx, takeTool(bot, item, { needed: needed || !!asked }), 5000);
  if (outcome?.value.did !== 'switched') {
    // A change that does not come stops the dig only when the dig cannot do its work without it: the head named the tool, or the block drops nothing without it. Otherwise the block is dug with the hand as it is.
    if (asked || (block.harvestTools && !canHarvest(block, bot.heldItem))) return { held: '', fail: stopped(bot, 'equip_failed', `${item.name} を手に持てなかった（${outcome?.value.detail ?? '時間切れ'}）`) };
    return { held: bot.heldItem?.name ?? '素手' };
  }
  return { held: `${item.name}${kept}` };
}

/**
 * Continue contracts (1): progress in blocks (`done` the cells dug, `left` those not dug and not already open); every cell already open (air, water, lava: nothing to
 * dig) is the aim already held, `goal: 'already'` (one dug is `done`, as before).
 */
export async function dig(ctx: StepContext, args: DigArgs): Promise<StepOutcome> {
  const tally: DigTally = { dug: 0, open: 0, current: null, poured: [] };
  const total = (args.at ?? []).length;
  // Water put on top of a block for its drop goes back into the bucket however the hand ends (a stop between the pour and the dig included).
  const run = async () => {
    try { return await digCells(ctx, args, tally); } finally {
      for (const water of tally.poured.splice(0)) { try { await takeWaterBack(ctx, water); } catch { /* the hand is over */ } }
    }
  };
  return withProgress(run, outcome => {
    if (!total) return undefined;
    // A hand cut in the middle of a cell (the act's stop came while the dig was being confirmed) counts that cell when the world already shows it open.
    const cutOpen = outcome === null && tally.current && isAirLike(blockAt(ctx.bot, tally.current)) ? 1 : 0;
    const dug = tally.dug + cutOpen;
    return { unit: 'block', done: dug, left: Math.max(0, total - dug - tally.open) };
  });
}

interface DigTally { dug: number; open: number; /** The cell being dug now (cleared once it is counted). */ current: Cell | null; /** Water put on top for a drop, not yet taken back. */ poured: Cell[] }

/** A body that has gone this far (m) beyond DIG_REACH of the block it is digging is clearly not digging it any more (the server breaks a block only within ~5.5 m of its face; the run saw 7.8 m): checked this often. */
export const DIG_DRIFT_MARGIN = 1;
export const DIG_DRIFT_CHECK_MS = 200;
/** The dig must be this long past the time the block takes before a body out of reach ends it (a dig that finishes in its time is let finish: the simulated server does not look at the reach). */
export const DIG_DRIFT_OVERDUE_MS = 3000;

async function digCells(ctx: StepContext, args: DigArgs, tally: DigTally): Promise<StepOutcome> {
  const bot = ctx.bot;
  installVanillaDigTime(bot);
  const cells = args.at ?? [];
  if (!cells.length) return stopped(bot, 'invalid_input', 'dig には at（掘るマスの列）が要る');
  if (cells.length > MAX_CELLS) return stopped(bot, 'invalid_input', `dig は 1 手で ${MAX_CELLS} マスまで`);
  const done: string[] = [];
  const before = new Set(Object.keys(bot.entities ?? {}).map(Number));
  const dugCells: Cell[] = [];
  /** The cane above a broken cane: it falls with it, its drops lie up there. */
  const fellCells: Cell[] = [];
  const plantWords: string[] = [];
  const result = (outcome: StepOutcome) => ({ ...outcome, text: `${done.length ? `${done.join('、')}。` : ''}${outcome.text}` });
  // The cells asked, with any block dug to see one of them put just before it (openSight); those are not counted as cells of the hand.
  const queue = [...cells];
  const opening = new Map<string, string>();
  /** The drop's guard (run 8): blocks laid, cells not dug for a drop that would burn, and water put on top not yet taken back. */
  let guardPlaced = 0;
  const refusedBurn: string[] = [];
  let dangerPick: StepOutcome | null = null;
  const pouredCells = tally.poured;
  for (let index = 0; index < queue.length; index++) {
    const cell = queue[index];
    const seeing = opening.get(cellKey(cell));
    const block = blockAt(bot, cell);
    if (!block) return result(stopped(bot, 'unloaded', `${placeText(bot, cell)} は未ロード`, cell));
    if (seeing && (isAirLike(block) || block.name === 'water' || block.name === 'lava')) continue;
    const plantBroken = !!args.plants && isBreakablePlant(block);
    const unripe = unripeCrop(bot, block);
    if ((isAirLike(block) && !plantBroken && !(args.thin && block.boundingBox === 'block')) || block.name === 'water' || block.name === 'lava') { done.push(`${cellText(cell)} は既に ${cellNow(bot, cell)}（掘らずに次へ）`); tally.open++; continue; }
    if (UNBREAKABLE.has(block.name) || block.diggable === false || block.hardness === null || block.hardness < 0) {
      return result(stopped(bot, 'unbreakable', `${placeText(bot, cell)} の ${block.name} は壊せない`, cell));
    }
    // r8 (run 32: the body's own bed, placed 200 s before, stopped its dig): a protected block the body put there itself (its ledger, utils/
    // ownedBlocks) or the bed it sleeps in is dug without a word from the planner; any other may be a village's or another player's, and the
    // stop says whose it is not known to be.
    let own: ReturnType<typeof ownedAt> = null;
    if (PROTECTED_UTILITY_BLOCKS.has(block.name) && !args.take) {
      own = ownedAt(bot, cell, block.name);
      if (!own) {
        return result(stopped(bot, 'protected', `${placeText(bot, cell)} は ${block.name}（誰の物か分からない: 自分で置いた記録もスポーン地点のベッドでもない。村や他人の物かもしれない。`
          + `壊すなら takeOk:true）`, cell));
      }
    }
    // The body still dropping into the cell dug before: wait until it stands (at most 1 s) so its column is read where it lands.
    if (bot.entity && bot.entity.onGround === false && !bot.entity.isInWater) await waitUntil(ctx, () => bot.entity?.onGround !== false || !!bot.entity?.isInWater, 1000);
    const falls = fallsOntoBody(bot, cell, at => blockAt(bot, at));
    if (falls) {
      return result(stopped(bot, 'falling_above', `${placeText(bot, cell)} の上 ${cellText(falls.at)} が ${falls.name}。掘ると落ちてきて足と頭を埋める（窒息する）。`
        + '次の候補: 横の安全な別の列へ移り、別向きの vertical か go で別の上り口へ（向きだけでは同じ頭上）', cell));
    }
    const fall = footingDrop(bot, cell);
    if (fall !== null) return result(stopped(bot, 'footing', `${placeText(bot, cell)} は足の下の柱。掘ると${Number.isFinite(fall) ? `${fall}段落ちる` : '下に着く所が無いか溶岩'}（先に横へ動くか、下を確かめる）`, cell));
    const wet = footingWater(bot, cell);
    if (wet) return result(stopped(bot, 'footing', `${placeText(bot, cell)} は足の下の柱。掘ると下の水 ${cellText(wet.at)} に落ちる。落ちても傷は無いが、水の中は床が無く、`
      + `天井が石なら上がれなくなる（息も減る）。横の固い床へ動いてから横向きに掘るか、先に水を塞ぐ`, cell));
    if (eyeDistance(bot, cell) > DIG_REACH) await stepIntoReach(ctx, cell, DIG_REACH);
    const distance = eyeDistance(bot, cell);
    if (distance > DIG_REACH) return result(stopped(bot, 'out_of_reach', `${placeText(bot, cell)} の ${block.name} に届かない（目から${distance.toFixed(1)}m、${DIG_REACH}m まで）`, cell));
    // The eye has to see a face of it (run 28: 31 digs "Digging aborted" at cells behind stone, the reason never said). Cells dug before in
    // this hand are air now, so a row dug from the near end opens its own way.
    const position = bot.entity?.position;
    const sight = position ? blockInSight(bodyReader(bot), eyeOf(position), cell) : { visible: true, between: [] };
    if (!sight.visible) {
      const way = args.openSight && !seeing ? sightOpening(bot, sight.between, opening.size) : null;
      if (way) {
        for (const at of way) opening.set(cellKey(at), `${cellText(cell)} の ${block.name} を見るため`);
        queue.splice(index, 0, ...way);
        index--;
        continue;
      }
      return result(stopped(bot, 'not_visible', `${placeText(bot, cell)} の ${block.name} が見えない：間に ${sight.between.map(b => `${cellText(b.at)} ${b.name}`).join('、') || '固いブロック'}（目から${distance.toFixed(1)}m）`, cell));
    }
    // Run 8: the drop kept from lava (dropGuard), and the lava a dig would let onto the body put out first (as the old crushReleasingLava did; run 8 stopped twice on lava_behind).
    const keep = args.keepDrop ?? (args.collect !== false && !args.take && worthKeeping(String(block.name)) ? 'require' : undefined);
    let ownWater = !!args.keepWater;
    let pouredOver: Cell | null = null;
    const guardOptions = (aroundOnly: boolean) => ({ ...(args.guardBlocks ? { blocks: args.guardBlocks } : {}),
      maxPlace: Math.max(0, (args.guardMaxPlace ?? GUARD_MAX_PLACE) - guardPlaced), water: keep === 'require' && !args.keepWater, aroundOnly });
    if ((keep && dropWouldBurn(bot, cell)) || lavaReleasedBy(bot, vecOf(cell))) {
      const guarded = await guardDrop(ctx, cell, guardOptions(!keep));
      guardPlaced += guarded.placed.length;
      if (guarded.placed.length) args.onGuardPlaced?.(guarded.placed.length);
      if (guarded.poured) { pouredOver = guarded.poured; pouredCells.push(guarded.poured); }
      if (guarded.poured || guarded.covered) ownWater = true;
      if (guarded.words && (guarded.placed.length || guarded.poured)) done.push(guarded.words);
      if (keep === 'require' && guarded.left) {
        if (pouredOver) { await takeWaterBack(ctx, pouredOver); pouredCells.splice(pouredCells.indexOf(pouredOver), 1); }
        const where = guarded.left.where === 'under' ? '下' : guarded.left.where === 'fall' ? '落ちる先' : guarded.left.where === 'over' ? '上' : '横';
        refusedBurn.push(`${cellText(cell)} は掘らなかった: ${where} ${cellText(guarded.left.at)} が溶岩で落とし物が焼ける`
          + `（${guarded.left.why}。石を持てば体が埋める${dimensionOf(bot).includes('nether') ? '（ネザーでは水は使えない）' : '・下の溶岩は水入りバケツで上に水をかける'}。焼けてよいなら collect:false）`);
        continue;
      }
    }
    const lava = lavaReleasedBy(bot, vecOf(cell));
    if (lava) return result(stopped(bot, 'lava_behind', `${placeText(bot, cell)} を掘ると、隣の溶岩 ${cellText({ x: lava.x, y: lava.y, z: lava.z })} が体の所へ流れ込む`, cell));
    // Water behind the cell (run 7, 11/11): its side and top faces are sealed with a cheap block before it is dug, so it opens dry (wetWall). What cannot be sealed is left; a body shut in a tunnel is
    // then stopped as before (a lake's wall opened on it floods what it stands in), an open shore is dug on. A bucket is filled through such a wall by use (wallOpen: the body opens, fills and plugs it).
    // A body already standing in water (a lake bed, a river's logs) digs on: its footing is wet and a seal would be laid cell after cell for nothing.
    const standingWet = ['water', 'flowing_water'].includes(String(blockAt(bot, feetCell(bot) ?? cell)?.name));
    // Run 8 (11/13, 28 blocks laid on water over obsidian dug from above it): only the water that would reach the body is sealed (harmfulWetFaces), and never the hand's own cover.
    if (!args.wallOpen && !args.take && !ownWater && !standingWet) {
      const wetNow = harmfulWetFaces(bot, cell);
      if (wetNow.length) {
        const sealed = await sealWetFaces(ctx, cell);
        if (sealed.words) done.push(sealed.words);
        const feetNow = feetCell(bot);
        if (sealed.left.length && feetNow && Math.hypot(cell.x - feetNow.x, cell.z - feetNow.z) <= 3 && blockAt(bot, feetNow)?.name !== 'water' && bodyEnclosed(bot, feetNow)) {
          return result(stopped(bot, 'water_behind', `${placeText(bot, cell)} の ${block.name} は隣の ${cellText(sealed.left[0].at)} が水で、掘ると流れ込む（坑道が水没して出られなくなる）。`
            + `${sealed.block ? `塞ごうとして ${sealed.left.length} 面残った。` : `dirt か cobblestone を ${wetNow.length} 個持てば体が塞いで掘る。`}水を汲みたいなら use bucket（体が壁を開けて汲んで塞ぐ）。水を避けて掘るなら別の列から`, cell));
        }
      }
    }
    let threats: ExposingThreat[] = [];
    try { threats = threatsExposedBy(bot, vecOf(cell)); } catch { threats = []; }
    const letIn = threats.filter(threat => !exposeAllows(args.exposeOk, threat.name));
    if (letIn.length) {
      const feet = feetCell(bot);
      const who = letIn.map(threat => `${threat.name}（id ${threat.id ?? '?'}、${cellText(threat.position)}${feet ? ` 自分から${relativeWords(feet, threat.position)}` : ''}、${threat.distance.toFixed(1)}m）`).join('、');
      return result(stopped(bot, 'threat_exposed', `${placeText(bot, cell)} を開けると、今は届かない ${who} から見える・届くようになる。開けるなら exposeOk:true か exposeOk:["${letIn[0].name}"]（受け入れる種類）`, cell));
    }
    const exposing = threats.length > 0;
    let tool = await holdTool(ctx, block, args.tool, digSlowed(bot));
    if (tool.fail) return result({ ...tool.fail, at: cell });
    // Lava that ran in while the blocks were laid and the tool taken up (a flow reaches a cell every second and a half): put out once more.
    if (keep && dropRisk(bot as never, vecOf(cell)).around.length) {
      const again = await guardDrop(ctx, cell, { ...guardOptions(true), water: false });
      guardPlaced += again.placed.length;
      if (again.placed.length) {
        args.onGuardPlaced?.(again.placed.length);
        if (again.words) done.push(again.words);
        tool = await holdTool(ctx, block, args.tool, digSlowed(bot));
        if (tool.fail) return result({ ...tool.fail, at: cell });
      }
    }
    let workMs = typeof bot.digTime === 'function' ? Number(bot.digTime(block)) : NaN;
    // Other hands use this dig too: changing mine to dig cannot spend the return breath.
    let breath = assessBreathingWork(bot, Number.isFinite(workMs) ? workMs / 1000 : Infinity, cell);
    if (!breath.allowed) {
      // Run 6 (14 refusals with the same words in a row): before the dig is refused for the water the body is in, the body is put on its feet (a block under the feet,
      // the stream stopped, a bank), and the dig is judged again from there.
      const steady = await steadyInWater(ctx, { toward: cell });
      if (steady.acted) {
        if (steady.words) done.push(steady.words);
        const again = await holdTool(ctx, block, args.tool, digSlowed(bot));
        if (again.fail) return result({ ...again.fail, at: cell });
        workMs = typeof bot.digTime === 'function' ? Number(bot.digTime(block)) : NaN;
        breath = assessBreathingWork(bot, Number.isFinite(workMs) ? workMs / 1000 : Infinity, cell);
      }
    }
    if (!breath.allowed) return stopped(bot, 'breathing_work',
      `水中掘削を始めない: ${BREATHING_NEXT}${breathingWorkWords(breath)}${done.length ? `。済: ${done.join('、')}` : ''}`, cell);
    const guardState = bot.exposureDigGuard as { allowAt?: string } | undefined;
    if (exposing && guardState) guardState.allowAt = cellKey(cell);
    const caneStack = plantBroken && block.name === 'sugar_cane' ? caneAbove(bot, cell) : [];
    const started = Date.now();
    tally.current = cell;
    // Run 46 (hold 6, the oplog of q22: 49 s between one dig of obsidian and the next operation): the water poured over the lava ran across the floor and carried the body
    // 7 m away from the block while it dug (under water the dig is slow: the wait ran to its end). A body that has left the reach of the block it digs stops the dig at once and says so.
    let drifted = false;
    let breathStopped: ReturnType<typeof assessBreathingWork> | undefined;
    let readFailures = 0;
    let stopWatching = () => {};
    const expected = typeof bot.digTime === 'function' ? Number(bot.digTime(block)) || 0 : 0;
    const digStarted = Date.now();
    const drift = new Promise<'drifted' | 'breathing_work'>(resolve => {
      const timer = setInterval(() => {
        // Re-read the body and exit: entering water or losing a route invalidates the start-time estimate. An error thrown in a timer would not
        // reach this dig's catch, and a watcher that cannot read for three ticks in a row is blind: the dig then ends as an unknown breath.
        let current: ReturnType<typeof assessBreathingWork> | undefined;
        try { current = assessBreathingDig(bot, block, cell, digStarted); readFailures = 0; } catch { readFailures++; }
        if (readFailures >= 3) current = { allowed: false, airSeconds: null, returnSeconds: null, workSeconds: null, neededSeconds: null, reason: 'air_unknown', escapeWork: false };
        if (current && !current.allowed) { breathStopped = current; clearInterval(timer); resolve('breathing_work'); return; }
        // only a dig that is overdue (water over the block slows it fivefold; a body washed away never finishes it) and whose body is out of reach
        if (Date.now() - digStarted > expected + DIG_DRIFT_OVERDUE_MS && eyeDistance(bot, cell) > DIG_REACH + DIG_DRIFT_MARGIN) { drifted = true; clearInterval(timer); resolve('drifted'); }
      }, DIG_DRIFT_CHECK_MS);
      stopWatching = () => clearInterval(timer);
    });
    try {
      const digging = digBlockVerified(bot, block, undefined, { keepHeld: true });
      digging.catch(() => undefined);
      const dug = await guard(ctx, Promise.race([digging, drift]), expected * 2 + 12_000);
      stopWatching();
      if (breathStopped) {
        letGo(bot);
        return stopped(bot, 'breathing_work', `掘削中止: ${BREATHING_NEXT}${breathingWorkWords(breathStopped, true)}${done.length ? `。済: ${done.join('、')}` : ''}`, cell);
      }
      if (drifted) {
        letGo(bot);
        return result(stopped(bot, 'out_of_reach', `${placeText(bot, cell)} の ${block.name} を掘っている間に体が流されて届かなくなった（目から${eyeDistance(bot, cell).toFixed(1)}m、${DIG_REACH}m まで。水の流れか押された）。立ち直して掘り直す`, cell));
      }
      if (!dug) { letGo(bot); return result(stopped(bot, 'timeout', `${placeText(bot, cell)} の ${block.name} が時間内に掘れなかった（今 ${cellNow(bot, cell)}）`, cell)); }
    } catch (error) {
      if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) { letGo(bot); throw error; }
      if (error instanceof ThreatExposedError) return result(stopped(bot, 'threat_exposed', `${(error as Error).message}（開けるなら exposeOk:true）`, cell));
      if (error instanceof LavaReleaseError) return result(stopped(bot, 'lava_behind', (error as Error).message, cell));
      if (error instanceof ServerDigUnconfirmedError) {
        const reach = eyeDistance(bot, cell);
        const moved = reach > DIG_REACH + DIG_DRIFT_MARGIN
          ? `採掘中に射程外へ移動した（目から${reach.toFixed(1)}m）。水流や押し出しを避けた足場と視線を確かめる。` : '';
        return result(stopped(bot, 'dig_unconfirmed', `${moved}${placeText(bot, cell)} の ${block.name} をサーバーが壊したと言わない（今 ${cellNow(bot, cell)}）`, cell));
      }
      return result(stopped(bot, 'dig_failed', `${placeText(bot, cell)} の ${block.name} を掘れなかった: ${String((error as Error)?.message ?? error).slice(0, 100)}（今 ${cellNow(bot, cell)}）`, cell));
    } finally { stopWatching(); if (guardState && guardState.allowAt === cellKey(cell)) guardState.allowAt = undefined; }
    dugCells.push(cell);
    fellCells.push(...caneStack);
    if (plantBroken) plantWords.push(plantNote(String(block.name), cell, caneStack.length));
    noteDugCell(bot, cell, String(block.name));
    if (!seeing) tally.dug++;
    tally.current = null;
    await wait(ctx, 150);
    let now = blockAt(bot, cell);
    // Water came in with the hole (the cells behind it were not read, or could not be sealed): a cheap block goes back into the cell at once, where the body can reach it, before the flood spreads.
    let plugged = '';
    // Run 8: not the hand's own cover, and only water that reaches the body (a hole under the feet is left open: its drop lies in it).
    if (!args.wallOpen && !args.take && !ownWater && now?.name === 'water' && damBlockHeld(bot) && eyeDistance(bot, cell) <= DIG_REACH
      && waterReachesBody(bot, cell, feetCell(bot), waterLevel(bot, cell) ?? 7)) {
      const dam = damBlockHeld(bot)!;
      const plug = await place(ctx, { block: dam, at: [cell] });
      now = blockAt(bot, cell);
      if (plug.ok && now?.name !== 'water') noteSealed(bot, cell);
      plugged = plug.ok && now?.name !== 'water' ? `（水が流れ込んだので ${dam} で穴を塞いだ）` : '';
    }
    // The water put on top for the drop: the hole has filled from it and set the lava under it; it goes back into the bucket at once (an empty bucket is the next stop).
    let pourWords = '';
    if (pouredOver) {
      await waitUntil(ctx, () => !dropRisk(bot as never, vecOf(cell)).under, 1500);
      pourWords = await takeWaterBack(ctx, pouredOver) ? '（上の水はバケツに戻した）' : `（上の水 ${cellText(pouredOver)} をバケツに戻せなかった）`;
      pouredCells.splice(pouredCells.indexOf(pouredOver), 1);
    }
    const burnt = keep && !ownWater && (now?.name === 'lava' || !!dropRisk(bot as never, vecOf(cell)).under) ? '（落とし物は溶岩で焼けたかもしれない）' : '';
    const refilled = plugged || (now && !isAirLike(now) && now.name !== 'water' && now.name !== 'lava' ? `（掘った後、今は ${now.name}: 上から落ちてきた）` : now && (now.name === 'water' || now.name === 'lava') ? `（掘った後、${now.name} が流れ込んだ）` : '');
    const left = usesLeft(bot.heldItem);
    done.push(`${cellText(cell)} ${block.name} を掘った（${seeing ? `${seeing}、` : ''}${tool.held}、${((Date.now() - started) / 1000).toFixed(1)}秒${left !== null && left <= 10 ? `、${bot.heldItem?.name} 残り${left}回` : ''}${own ? `。${ownerWords(own)}` : ''}）${refilled}${pourWords}${burnt}${unripe}`);
    ctx.progress?.(`${done.length}/${cells.length}`);
  }
  done.push(...plantWords);
  if (args.collect !== false && dugCells.length) {
    await wait(ctx, 250);
    const near = Object.values(bot.entities ?? {}).filter((entity: any) => entity?.name === 'item' && !before.has(entity.id)
      && [...dugCells, ...fellCells].some(cell => entity.position && Math.hypot(entity.position.x - cell.x - 0.5, entity.position.y - cell.y, entity.position.z - cell.z - 0.5) <= 2.5)) as any[];
    // Round 9: netherrack past the pack's cap (NETHERRACK_PACK_CAP) is left where it fell (it filled the pack, and tidy threw the roof's cobblestone away with it).
    const wanted = near.filter(entity => { let stack: { name?: string } | null = null; try { stack = entity.getDroppedItem?.() ?? null; } catch { stack = null; } return !(stack?.name === 'netherrack' && inventoryCount(bot, 'netherrack') >= NETHERRACK_PACK_CAP); });
    if (wanted.length) {
      const picked = await pickup(ctx, { ids: wanted.map(entity => entity.id), canDig: [] });
      // 11/30: the pick-up let the drops go (enemies that cannot be beaten, or health at the flee's line): the hand ends with that said first (the line is cut from the back), and the reflexes have the body.
      if (!picked.ok && picked.reason === 'danger') dangerPick = picked;
      else done.push(picked.text);
    } else if (plantWords.length) done.push(fellCells.length ? '落ちた物は見つからなかった（探す範囲の外に散ったかもしれない。周りを見て落ちた物を pickup する）' : '落ちた物は無かった（草や花は壊しても何も落とさないことが多い）');
  }
  for (const water of pouredCells.splice(0)) await takeWaterBack(ctx, water);
  if (dangerPick) return { ...dangerPick, text: `${dangerPick.text}${done.length ? `（ここまで: ${done.join('、')}）` : ''}` };
  if (refusedBurn.length) {
    // Nothing dug: the stop says why (the obsidian hand does not stand elsewhere for it: the lava is under the block wherever the body stands).
    if (!dugCells.length) return result(stopped(bot, 'drop_would_burn', refusedBurn.join('、'), cells[cells.length - 1]));
    done.push(...refusedBurn);
  }
  const allOpen = tally.dug === 0 && tally.open === cells.length;
  return { ok: true, text: done.join('、'), at: cells[cells.length - 1], ...(allOpen ? { goal: 'already' as const, code: 'already_open' } : {}) };
}

/** A block the walk passes through that grows (a plant, not air, water, lava or an invisible marker): what `plants` lets a dig break. */
export function isBreakablePlant(block: any): boolean {
  const name = String(block?.name ?? '');
  if (!block || !isAirLike(block) || block.boundingBox === 'block' || block.diggable === false) return false;
  return !['air', 'cave_air', 'void_air', 'water', 'lava', 'light', 'structure_void'].includes(name) && block.hardness !== null && !(block.hardness < 0);
}

/** The cells above a cane cell that go down with it (breaking the lowest cane of a stand drops the whole stand above it). */
function caneAbove(bot: any, cell: Cell): Cell[] {
  const above: Cell[] = [];
  for (let y = cell.y + 1; y <= cell.y + 6; y++) {
    if (blockAt(bot, { x: cell.x, y, z: cell.z })?.name !== 'sugar_cane') break;
    above.push({ x: cell.x, y, z: cell.z });
  }
  return above;
}

/**
 * A crop dug before its last stage: it gives only a seed (the planting is lost and the growth starts again). Said after the dig, from the stage read before it, so that the next
 * decision reads what the dig did; the dig itself is not refused (a field that is to be cleared is dug at any stage).
 */
export function unripeCrop(bot: any, block: any): string {
  const growth = /^(wheat|beetroots)$/u.test(String(block?.name ?? '')) ? growthOf(bot, block) : null;
  return growth && growth.age < growth.max
    ? `。育ち ${growth.age}/${growth.max} の途中の株だったので、出たのは種 1 個ほど（植えた分は戻らない。育ち切る ${growth.max}/${growth.max} まで待つか、骨粉を use してから dig）` : '';
}

function plantNote(name: string, cell: Cell, fell: number): string {
  if (name === 'sugar_cane') return `${cellText(cell)} のサトウキビを壊した${fell ? `（その上の ${fell} 本も一緒に落ちた）` : '（上に伸びた分は無かった）'}。根元の 1 つ上を壊すと根が残って伸び続ける`;
  if (/^(short_grass|tall_grass|grass|fern|large_fern)$/u.test(name)) return `${cellText(cell)} の ${name} を壊した（草は壊すと時々 wheat_seeds を落とす。8 回に 1 回ほど）`;
  return `${cellText(cell)} の ${name} を壊した`;
}

const vecOf = (cell: Cell) => new Vec3(cell.x, cell.y, cell.z);
/** The most blocks one dig lays to keep its drops from lava. */
const GUARD_MAX_PLACE = 8;

/** Water this hand put on a block taken back into the bucket (a few tries, from where the body stands). True when the source is gone from there. */
async function takeWaterBack(ctx: StepContext, water: Cell): Promise<boolean> {
  const bot = ctx.bot;
  const { use } = await import('./use.js');
  const gone = () => blockAt(bot, water)?.name !== 'water' || waterLevel(bot, water) !== 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (gone()) return true;
    if (!findItem(bot, 'bucket')) return false;
    try { await use(ctx, { item: 'bucket', at: water }); } catch (error) { if (error instanceof StepStopped) throw error; }
    if (gone()) return true;
  }
  return gone();
}
