import { Vec3 } from 'vec3';
import { bedHalves, isBedName } from '../bedRules.js';
import { equipToHandVerified } from '../equipVerified.js';
import { type Cell } from '../localMap.js';
import { centreInColumn } from '../tunnelWalk.js';
import { noteOwned } from '../ownedBlocks.js';
import { blockAt, cellNow, cellText, DIRECTION_JA, DIRECTIONS, eyeDistance, findItem, guard, inventoryCount, isAirLike, placeText, stopped,
  StepStopped, USE_REACH, wait, waitUntil, type StepContext, type StepOutcome } from './common.js';
import { creatureInCell as creatureIn, laidSneaking, opensOnClick } from './placeFaces.js';
import { withProgress } from './progressUnits.js';
import { noteStation } from './stationLedger.js';
import { laidLate, LATE_ANSWER_MS } from './laidLate.js';
import { tableInReach } from './craft.js';
import { stepIntoReach } from './getNear.js';

/**
 * place: a block into each cell in order (design mb-llm-centric 2.3). The cell is the planner's: no place is chosen for it, the body
 * does not step aside, nothing is dug to make room. `against` names the neighbour it is set against (down, up, north, south, east,
 * west); without it the first solid neighbour, below first. It stops at a cell that is taken, one the body or a creature stands in, one
 * with nothing to set against, one out of reach, or when the server takes nothing; and says what the cell holds now.
 */
export interface PlaceArgs { block: string; at: Cell[]; against?: string }

const MAX_CELLS = 16;
const ORDER = ['down', 'north', 'south', 'west', 'east', 'up'];
/** What a block can be put into (as the game: air, water and lava, grass and the like). */
const REPLACEABLE = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'bubble_column', 'short_grass', 'grass', 'tall_grass', 'fern', 'large_fern',
  'dead_bush', 'seagrass', 'tall_seagrass', 'vine', 'glow_lichen', 'snow', 'fire', 'soul_fire', 'light', 'structure_void',
  // The Nether forests' floor plants (the game lets a block take their place; the warped forest's floor is covered with them, and a roof site there was refused for them):
  'warped_roots', 'crimson_roots', 'nether_sprouts', 'hanging_roots']);

/** The cells the body's box fills (0.6 wide, 1.8 tall), at its position now. */
export function bodyCells(position: { x: number; y: number; z: number }): Cell[] {
  const cells: Cell[] = [];
  for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) for (const dy of [0, 0.9, 1.79]) {
    const cell = { x: Math.floor(position.x + dx), y: Math.floor(position.y + dy), z: Math.floor(position.z + dz) };
    if (!cells.some(other => other.x === cell.x && other.y === cell.y && other.z === cell.z)) cells.push(cell);
  }
  return cells;
}
const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
/** The longest a place failure's text is let run (the act's line is 160 characters with the closed word and the cell's contents). */
const FAIL_TEXT_ROOM = 128;
const NEARBY_MAX = 3;

/**
 * Where the same block could go instead (run 27: six refusals on her own feet cell, on a rail, in the air, and nothing said what would
 * do): up to NEARBY_MAX air cells within the hand's reach of the eyes, not the body's own, with a solid neighbour to set against, nearest
 * to the asked cell first. "近くの置ける所: (1,64,0) 下の面に, (0,64,1) 西の面に" (the face is the neighbour's side it is set against).
 */
export function nearbyPlaceable(bot: any, asked: Cell, max = NEARBY_MAX): string[] {
  const at = bot.entity?.position;
  if (!at) return [];
  const own = bodyCells(at);
  const eyeY = at.y + 1.62;
  const found: Array<{ text: string; near: number; eye: number }> = [];
  const span = Math.ceil(USE_REACH);
  for (let x = Math.floor(at.x) - span; x <= Math.floor(at.x) + span; x++) {
    for (let y = Math.floor(eyeY) - span; y <= Math.floor(eyeY) + span; y++) {
      for (let z = Math.floor(at.z) - span; z <= Math.floor(at.z) + span; z++) {
        const eye = Math.hypot(at.x - (x + 0.5), eyeY - (y + 0.5), at.z - (z + 0.5));
        if (eye > USE_REACH || (x === asked.x && y === asked.y && z === asked.z) || own.some(cell => cell.x === x && cell.y === y && cell.z === z)) continue;
        const block = blockAt(bot, { x, y, z });
        if (!block || !AIR_NAMES.has(block.name)) continue;
        let face = '';
        for (const direction of ORDER) {
          const [dx, dy, dz] = DIRECTIONS[direction];
          const neighbour = blockAt(bot, { x: x + dx, y: y + dy, z: z + dz });
          if (neighbour && neighbour.boundingBox === 'block') { face = direction; break; }
        }
        if (!face || creatureIn(bot, { x, y, z })) continue;
        // Rounded, so that two cells equally near are told apart by where they are in the scan and not by the last bit of a float.
        found.push({ text: `${cellText({ x, y, z })} ${DIRECTION_JA[face]}の面に`, eye: Math.round(eye * 1000),
          near: Math.round(Math.hypot(x - asked.x, y - asked.y, z - asked.z) * 1000) });
      }
    }
  }
  return found.sort((a, b) => a.near - b.near || a.eye - b.eye).slice(0, max).map(entry => entry.text);
}

/** `text` with the nearby cells added while the whole fits `room` characters (none, when there is no room or no cell). */
function withNearby(bot: any, cell: Cell, text: string, room: number): string {
  let out = text;
  try {
    const listed: string[] = [];
    for (const entry of nearbyPlaceable(bot, cell)) {
      const next = `${text}。近くの置ける所: ${[...listed, entry].join(', ')}`;
      if (next.length > room) break;
      listed.push(entry); out = next;
    }
  } catch { /* the line stands without it */ }
  return out;
}

/** True when `cell` is only under the edge of the body's box: not in the column its middle stands in (a step to that column's middle frees it). */
function overlapOnly(bot: any, cell: Cell): boolean {
  const at = bot.entity?.position;
  return !!at && (Math.floor(at.x) !== cell.x || Math.floor(at.z) !== cell.z);
}

/** Which of the body's cells a cell is, in plain words (the feet's, the head's, or one between). */
function ownCellWord(bot: any, cell: Cell): string {
  const at = bot.entity.position;
  if (cell.y === Math.floor(at.y)) return '自分の足のマス';
  if (cell.y === Math.floor(at.y + 1.79)) return '自分の頭のマス';
  return '自分の体のマス';
}

/** How long a placed bed's other half is waited for (the server's next block update is a tick, 50 ms, behind the first). */
export const BED_HALF_WAIT_MS = 1500;

/**
 * A bed that did not come (11/30 stage 10: "did not answer", the cause not read): a bed takes two cells and its head lies where the body faces, so the cell past
 * `cell` in that direction is told with what it holds now. Said only for a bed; '' for anything else. The caller puts it before the rest of the cause:
 * a line is cut from the back (actReport stoppedLine), and the English answer of the place, which comes last, is the part that can go.
 */
export function bedHeadFact(bot: any, cell: Cell, block: string): string {
  if (!isBedName(block)) return '';
  const yaw = Number(bot.entity?.yaw);
  if (!Number.isFinite(yaw)) return '';
  const dx = -Math.sin(yaw), dz = -Math.cos(yaw);
  const side = Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west') : (dz > 0 ? 'south' : 'north');
  const [ox, oy, oz] = DIRECTIONS[side];
  const head = { x: cell.x + ox, y: cell.y + oy, z: cell.z + oz };
  return `ベッドは 2 マス使い、頭の側は体の向き（${DIRECTION_JA[side]}）の先 ${cellText(head)}（今 ${cellNow(bot, head)}）。`;
}

/**
 * The two halves of the bed just placed at `cell`: waits for the other one, notes both as the body's own, and says where each lies.
 * `failed` is the fact when the other half did not come ("ベッドの頭のマス (x,y,z) は air のまま").
 */
export async function bedBothHalves(ctx: StepContext, cell: Cell, waitMs = BED_HALF_WAIT_MS): Promise<{ failed?: string; words: string }> {
  const bot = ctx.bot;
  const halves = bedHalves(blockAt(bot, cell), cell);
  if (!halves) return { words: '' };
  const waitedFrom = Date.now();
  const ready = await waitUntil(ctx, () => isBedName(blockAt(bot, halves.other)?.name), waitMs);
  const late = Date.now() - waitedFrom;
  if (!ready) {
    return { words: '', failed: `${placeText(bot, cell)} に置いた ${blockAt(bot, cell)?.name ?? 'ベッド'} は半分しか無い: ベッドの${halves.part === 'foot' ? '頭' : '足'}のマス ${cellText(halves.other)} は`
      + ` ${cellNow(bot, halves.other)} のまま（向き ${halves.facing}。置く時の体の向きで頭の側が決まる）` };
  }
  try { noteOwned(bot, halves.other, String(blockAt(bot, halves.other)?.name ?? 'bed')); } catch { /* the ledger is a help */ }
  // The wait is said when there was one: the next run's log shows how late the head comes (it is the cause of "there's only half bed").
  return { words: `。ベッドは足 ${cellText(halves.foot)}・頭 ${cellText(halves.head)}（向き ${halves.facing}${late >= 20 ? `。頭は足より ${late}ms 遅れて届いた` : ''}）` };
}

/**
 * Continue contracts (1): progress in blocks (`done` the cells laid, `left` those neither laid nor already holding the block); every cell already holding the
 * block asked for is the aim already held, `goal: 'already'` (one laid is `done`, as before).
 */
export async function place(ctx: StepContext, args: PlaceArgs): Promise<StepOutcome> {
  const tally = { laid: 0, same: 0 };
  const total = (args.at ?? []).length;
  return withProgress(() => placeCells(ctx, args, tally), () => total ? { unit: 'block', done: tally.laid, left: Math.max(0, total - tally.laid - tally.same) } : undefined);
}

async function placeCells(ctx: StepContext, args: PlaceArgs, tally: { laid: number; same: number }): Promise<StepOutcome> {
  const bot = ctx.bot;
  const cells = args.at ?? [];
  if (!args.block) return stopped(bot, 'invalid_input', 'place には block（置くブロックの名前）が要る');
  if (!cells.length) return stopped(bot, 'invalid_input', 'place には at（置くマスの列）が要る');
  if (cells.length > MAX_CELLS) return stopped(bot, 'invalid_input', `place は 1 手で ${MAX_CELLS} マスまで`);
  if (!bot.registry?.blocksByName?.[args.block]) return stopped(bot, 'invalid_block', `${args.block} は置けるブロックの名前ではない（種や物は use で）`);
  if (args.against && !DIRECTIONS[args.against]) return stopped(bot, 'invalid_input', `against は ${Object.keys(DIRECTIONS).join('・')} のどれか`);
  const done: string[] = [];
  const result = (outcome: StepOutcome) => ({ ...outcome, text: `${done.length ? `${done.join('、')}。` : ''}${outcome.text}` });
  for (const cell of cells) {
    const there = blockAt(bot, cell);
    // The cell holds the block already (the hand's aim held before it began; nothing is laid, so none is needed in the pack).
    if (there?.name === args.block) { done.push(`${cellText(cell)} は既に ${args.block}（置かずに次へ）`); tally.same++; continue; }
    // Run 5 (2026-11-11): four tables put down within a few minutes, each new one with another standing in reach. A table in reach is the one to use: nothing is
    // laid (the one carried stays in the pack), the aim (a table to craft at) holds, and the next craft works.
    if (args.block === 'crafting_table') {
      const reach = tableInReach(bot);
      if (reach) {
        done.push(`近くに作業台 ${cellText({ x: reach.position.x, y: reach.position.y, z: reach.position.z })} があるので置かずにそれを使う`);
        tally.same++;
        continue;
      }
    }
    if (!findItem(bot, args.block)) return result(stopped(bot, 'missing_item', `${args.block} を持っていない（残り0）`, cell));
    if (!there) return result(stopped(bot, 'unloaded', `${placeText(bot, cell)} は未ロード`, cell));
    // What the line may run to: the act's line is clipped, and the cells done before this one are in front of it.
    const room = FAIL_TEXT_ROOM - (done.length ? done.join('、').length + 1 : 0);
    if (!REPLACEABLE.has(there.name)) {
      return result(stopped(bot, 'occupied', withNearby(bot, cell, `${placeText(bot, cell)} は埋まっている（そのマスは ${cellNow(bot, cell)}）`, room), cell));
    }
    // S1 lab (2026-11-08): a body that stops 0.1 off its column's middle (a go's range 0.6) has its box over the next column, and a wall
    // there was refused as the feet's cell three times running while blazes shot in. A cell of the next column is stepped off (sneaking,
    // to the middle of the feet's own column, 0.8 s at most) as a player does; the body's own column is still refused.
    if (bodyCells(bot.entity.position).some(own => own.x === cell.x && own.y === cell.y && own.z === cell.z) && overlapOnly(bot, cell)) {
      const feet = bot.entity.position;
      await centreInColumn(bot as never, new Vec3(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z)));
    }
    if (bodyCells(bot.entity.position).some(own => own.x === cell.x && own.y === cell.y && own.z === cell.z)) {
      return result(stopped(bot, 'body_in_cell', withNearby(bot, cell, `${placeText(bot, cell)} は${ownCellWord(bot, cell)}（先に動く。真下に置いて上がるなら pillarUp）`, room), cell));
    }
    const creature = creatureIn(bot, cell);
    if (creature) return result(stopped(bot, 'creature_in_cell', withNearby(bot, cell, `${placeText(bot, cell)} に ${creature.name} がいて置けない`, room), cell));
    const order = args.against ? [args.against] : ORDER;
    let reference: any = null, side = '';
    // A block that answers a click (a crafting table, a furnace) is set against only when no other face is beside the cell (the click would open it); then while sneaking.
    for (const quiet of [true, false]) {
      for (const direction of order) {
        const [dx, dy, dz] = DIRECTIONS[direction];
        const neighbour = blockAt(bot, { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz });
        if (neighbour && neighbour.boundingBox === 'block' && (!quiet || !opensOnClick(neighbour))) { reference = neighbour; side = direction; break; }
      }
      if (reference) break;
    }
    if (!reference) {
      let allAir = true;
      for (const [dx, dy, dz] of Object.values(DIRECTIONS)) if (!AIR_NAMES.has(String(blockAt(bot, { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz })?.name))) allAir = false;
      const why = args.against ? `${placeText(bot, cell)} の${DIRECTION_JA[args.against]}側は固いブロックではない（今 ${cellNow(bot, { x: cell.x + DIRECTIONS[args.against][0], y: cell.y + DIRECTIONS[args.against][1], z: cell.z + DIRECTIONS[args.against][2] })}）`
        : `${placeText(bot, cell)} は支えになる面が無い（${allAir ? '6面とも空気' : '6面とも固いブロックではない'}）`;
      return result(stopped(bot, 'nothing_to_set_against', withNearby(bot, cell, why, room), cell));
    }
    if (eyeDistance(bot, cell) > USE_REACH) await stepIntoReach(ctx, cell, USE_REACH);
    const distance = eyeDistance(bot, cell);
    if (distance > USE_REACH) return result(stopped(bot, 'out_of_reach', `${placeText(bot, cell)} に届かない（目から${distance.toFixed(1)}m、${USE_REACH}m まで）`, cell));
    if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow); } catch { /* closing */ } await wait(ctx, 100); }
    if (bot.heldItem?.name !== args.block) {
      const held = await guard(ctx, equipToHandVerified(bot, findItem(bot, args.block)), 5000);
      if (!held?.value.held) return result(stopped(bot, 'equip_failed', `${args.block} を手に持てなかった（${held?.value.detail ?? '時間切れ'}）`, cell));
    }
    const [dx, dy, dz] = DIRECTIONS[side];
    const face = new Vec3(-dx, -dy, -dz);
    const countBefore = inventoryCount(bot, args.block);
    let changed: StepOutcome | null = null;
    let lateNote = '';
    const beforeSend = () => {
      if (ctx.stop.aborted || Date.now() >= ctx.deadline) throw new StepStopped('placement_interrupted');
      // Equip and native look yield to moving entities. The initial cell check is no longer sufficient.
      if (bodyCells(bot.entity.position).some(own => own.x === cell.x && own.y === cell.y && own.z === cell.z)) {
        changed = stopped(bot, 'body_in_cell', `${placeText(bot, cell)} は${ownCellWord(bot, cell)}になったので置かない`, cell);
      } else {
        const now = creatureIn(bot, cell);
        if (now) changed = stopped(bot, 'creature_in_cell', `${placeText(bot, cell)} に ${now.name} が入ったので置かない`, cell);
      }
      if (changed) throw new Error('Placement cell changed before send');
    };
    try {
      beforeSend();
      const placed = await laidSneaking(bot, reference, () => guard(ctx, Promise.resolve(bot.placeBlock(reference, face, beforeSend)), 4000));
      if (!placed) throw new Error('timeout');
    } catch (error) {
      if (changed) return result(changed);
      if (error instanceof StepStopped || /Action interrupted/u.test(String((error as Error)?.message))) throw error;
      // The library waits for the server's block update; it may come late or the library may miss it: look at the cell itself.
      // An answer that is only late (the server saving, a lag) is waited for as go waits for it (LATE_ANSWER_MS); any other error is read after a moment.
      const message = String((error as Error)?.message ?? '');
      const late = /did not answer within|did not fire within|^timeout$/u.test(message);
      if (late) {
        if (await laidLate(bot, cell, args.block, () => ctx.stop.aborted || Date.now() >= ctx.deadline)) lateNote = 'サーバーの返事が遅れたが置けた';
      } else await wait(ctx, 300);
      if (blockAt(bot, cell)?.name !== args.block) {
        return result(stopped(bot, 'not_placed', `${placeText(bot, cell)} に ${args.block} を置けなかった（${bedHeadFact(bot, cell, args.block)}${DIRECTION_JA[side]}の ${reference.name} に当てた。今 ${cellNow(bot, cell)}。${late ? `${(LATE_ANSWER_MS / 1000).toFixed(1)} 秒待っても ${args.block} が見えない。` : ''}${message.slice(0, 60)}）`, cell));
      }
    }
    if (blockAt(bot, cell)?.name !== args.block) {
      // No error was thrown, so the answer is not late: a short look, not the late-answer wait.
      await wait(ctx, 300);
      if (blockAt(bot, cell)?.name !== args.block) return result(stopped(bot, 'not_placed', `${placeText(bot, cell)} は置いた後も ${cellNow(bot, cell)}（サーバーが受け付けない）`, cell));
    }
    try { noteOwned(bot, cell, args.block); } catch { /* the ledger is a help */ }
    try { noteStation(bot, args.block, cell); } catch { /* the list of stations to carry is a help */ }
    // r8 (runs 28 and 32): a bed is two blocks and the server sends the foot first and the head a moment later; the hand is over when both are
    // in the body's world, and says where each lies (the head lies where the body faced, which the planner did not choose).
    let bedWords = '';
    if (isBedName(args.block)) {
      const halves = await bedBothHalves(ctx, cell);
      if (halves.failed) return result(stopped(bot, 'not_placed', halves.failed, cell));
      bedWords = halves.words;
    }
    tally.laid++;
    done.push(`${cellText(cell)} に ${args.block} を置いた（${DIRECTION_JA[side]}の ${reference.name} に当てて。残り${Math.max(0, countBefore - 1)}）${lateNote ? `（${lateNote}）` : ''}${bedWords}`);
    ctx.progress?.(`${done.length}/${cells.length}`);
  }
  const allSame = tally.laid === 0 && tally.same === cells.length;
  return { ok: true, text: done.join('、'), at: cells[cells.length - 1], ...(allSame ? { goal: 'already' as const, code: 'already_placed' } : {}) };
}

export { REPLACEABLE as PLACE_REPLACEABLE, isAirLike };
