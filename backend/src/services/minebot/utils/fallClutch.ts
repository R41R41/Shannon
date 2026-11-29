import { Vec3 } from 'vec3';
import { bodyReader, type BlockReader } from './localMap.js';
import { dropUnder } from './voidFooting.js';
import { isEnd } from './dragonState.js';
import { actionSignal, assertActionActive, bindActionCallback, nativeActionHost } from '../execution/ActionExecution.js';
import { lifeOf } from './life.js';
import { waitForObservation } from '../execution/observedWait.js';

/**
 * A fall that would cripple or kill, stopped with a bucket of water (the clutch every player knows). In the End a body that climbed a pillar for a caged crystal is up to 40 blocks over the ground, and
 * the dragon's wings push what is near: a fall of 30 blocks is 27 points of damage, and armour does not take any of it. Water laid on the ground under the body as it comes down takes the fall.
 *
 * The bucket reaches 4.5 blocks from the eye (4.4 including the horizontal aim is used). Pour synchronously on move, after Mineflayer writes position/position_look, using the CURRENT eye.
 * physicsTick precedes that write: a use there is processed from the previous sent position, not a future one (r224/r225). Forecasts choose the landing support only, never the eye used for reach/aim.
 * There is no guaranteed airborne in-reach sample at high speed. Observe the target cell's actual blockUpdate for two ticks after sending; a use packet alone does not prove water was placed.
 * Only in the End, only with a bucket of water
 * in the hand/hotbar, only where a short forecast sees a solid floor (not water, lava, the void or what is not loaded) and the fall would cost at least CLUTCH_MIN_DAMAGE.
 *
 * A hand/hotbar bucket is selected in one packet. Pack equip stays refused in this integration: native inventory accepts a local window click before writing its packet, so a write-only expiry fence cannot prevent stale slot/cursor mutation.
 * No native equip/window click is started during this fall; hand/hotbar selection is the existing synchronous motor operation.
 * The water poured is taken up again afterwards. A clutch cut off between the pour and the taking-up leaves a note in the floor's memory (`FallMemory.scoop`: the cell of the water), and the floor takes the
 * water up later, in a quiet moment, with a new hold on the body (`scoopWanted`, `scoopBack`): a water source and an empty bucket left behind would end the clutch for the next fall.
 *
 * Independent review 2026-11-02, round 8, of the taking-up: (1) the water is taken only where the body would stand without it (`standsDry`: the first thing under its feet that is not air is a solid floor, at most
 * SCOOP_SAFE_DROP cells down), asked when the floor decides and again just before the use: a body held up by a waterfall over a drop would be dropped; (2) the hand is given back: the clutch and the taking-up take the
 * bucket into the hand, and an attack at the dragon strikes with whatever the hand holds, so a body that ends with the bucket in its hand hits the dragon with it: both go back to the slot the hand was on when they
 * end with the body still their own (not when cut off: what the stronger reflex chose stays); (3) only the water the note names is taken: a source nearby that is not that one is not a substitute.
 *
 * Independent review 2026-11-03, round 10, leaning to the side of not taking and not giving back: (1) `standsDry` asks for a full cube under the middle of the body (its collision shape, not the walk's floor class:
 * an end rod or a ladder is no floor to take the water from); (2) the hand is given back by the item the note names, not by the slot number alone (the sword may have moved, and a slot may hold something else now); a body that
 * is dead or gone gets nothing; (3) the use is made only when the first source of water along the look is the one the note names (a source in the body's own cell is hit first), and the note is dropped only when that
 * source is really gone, not because the bucket came back full.
 */
export const CLUTCH_FALLING_VY = -0.75;
export const CLUTCH_MIN_DAMAGE = 5;
/** Current Euclidean eye-to-face distance: 0.1m short of the bucket's 4.5m ray, allowing rounding and an off-centre aim. */
export const CLUTCH_REACH = 4.4;
const EYE_HEIGHT = 1.62;
const LOOK_DOWN = 70;
const GAP_MS = 6000;
const CLUTCH_TICKS = 160;
const CLUTCH_WAIT_MS = 8000;
const SCOOP_TRIES = 3;
/** A note of water left behind is kept this long, tried this many times (one try per SCOOP_GAP_MS at the most), and only while the body is within SCOOP_NEAR blocks of the water. */
export const SCOOP_PENDING_MS = 90_000;
export const SCOOP_PENDING_TRIES = 3;
export const SCOOP_GAP_MS = 2000;
export const SCOOP_NEAR = 4;
/** The fort's note is kept this long and tried this many times (the fight in the pond may last a minute before the water can be taken). */
export const FORT_SCOOP_PENDING_MS = 600_000;
export const FORT_SCOOP_PENDING_TRIES = 6;
export const SCOOP_BUCKET_WAIT_MS = 3000;
/** Cells of air between the feet and the floor with which the body still counts as standing without the water (a fall of three blocks costs nothing; one is kept for the feet's fraction and a body that is moving). */
export const SCOOP_SAFE_DROP = 1;
/** The slots of the hotbar in the player's window. */
const HOTBAR_FIRST = 36, HOTBAR_LAST = 44;

interface BodyEntity { position: Vec3; velocity?: Vec3; yaw?: number; pitch?: number; onGround?: boolean; isInWater?: boolean; eyeHeight?: number; width?: number }
type Item = { name: string; type?: number; slot?: number };
export interface FallBody {
  entity?: BodyEntity;
  health?: number;
  game?: { dimension?: string };
  heldItem?: Item | null;
  /** The hotbar slot (0 to 8) the hand is on; null until the server has told it. */
  quickBarSlot?: number | null;
  inventory?: { items(): Item[] };
  look?(yaw: number, pitch: number, force?: boolean): unknown;
  lookAt?(target: Vec3, force?: boolean): unknown;
  setQuickBarSlot?(slot: number): void;
  equip?(item: Item, destination: 'hand'): Promise<void>;
  clickWindow?(slot: number, mouseButton: number, mode: number): Promise<unknown>;
  currentWindow?: unknown;
  food?: number;
  activateItem?(offHand?: boolean): void;
  deactivateItem?(): void;
  blockAt?(position: Vec3): { name?: string; metadata?: number; shapes?: unknown } | null;
  on?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  _client?: { write: (...args: any[]) => unknown };
}
/**
 * Water poured and not yet taken up: the cell of the source (over the ground it was poured on), when it was poured, the floor's tries since, when the last one began, and the hotbar slot the hand was on
 * before the clutch took the bucket (to be given back; absent when the bucket was in the hand already).
 */
export interface PendingScoop { x: number; y: number; z: number; at: number; tries: number; lastAt?: number; hand?: number; handName?: string;
  /** The water of the water fort (utils/waterFortRun): a pond a body stood in, taken up when it is done, kept longer and taken from where the body stands in the water (`fortDry`). */
  fort?: boolean }
/** The last pour's target, send time, elapsed physics ticks (up to two), and actual target-cell confirmation. */
export interface PourObservation { x: number; y: number; z: number; at: number; ticks: number; status: 'sent_unconfirmed' | 'water_observed' }
/** The floor's fall history, recovery note, and bounded evidence of the last pour. */
export interface FallMemory {
  from?: number; clutchAt?: number; scoop?: PendingScoop;
  /** The bucket carried from the pack to the hotbar in a quiet time (`carryWanted`, `carryBucket`): how often it was tried, when last, and what the last swap was. */
  carry?: CarryNote;
  /** Last use and its actual target-cell update, retained even when scoop-back deletes its own note. At most one observation per pour. */
  pour?: PourObservation;
  waterObserved?: PourObservation[];
}
interface FallStamp {
  entity: FallBody['entity']; client: FallBody['_client']; dimension: string | undefined;
  life: number | undefined; epoch: string | undefined; dimSince: string | undefined; valid: boolean;
}
interface FallScope { signal: AbortSignal; check(): void; current(): boolean; close(): void }
const memoryLives = new WeakMap<FallMemory, FallStamp>();
const fallScopes = new WeakMap<object, FallScope>();
const noteLives = new WeakMap<FallMemory, { note: PendingScoop; close(): void }>();
const LIFE_EVENTS = ['death', 'respawn', 'spawn', 'game', 'end'];

function closeNoteLife(memory: FallMemory): void { noteLives.get(memory)?.close(); }
/** A probe/legacy body without a keeper still watches the bounded note between two owners. It issues no motor operations. */
function retainNoteLife(bot: FallBody, memory: FallMemory): void {
  const old = noteLives.get(memory), stamp = memoryLives.get(memory), note = memory.scoop;
  if (old?.note === note && stamp?.valid) return;
  old?.close();
  if (!note || !stamp || lifeOf(nativeActionHost(bot))) return;
  if (!sameLife(bot, stamp)) { if (memory.scoop === note) delete memory.scoop; return; }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true; clearTimeout(timer);
    for (const event of LIFE_EVENTS) bot.removeListener?.(event, lapsedNote);
    if (noteLives.get(memory)?.note === note) noteLives.delete(memory);
  };
  const lapsedNote = () => {
    stamp.valid = false;
    if (memory.scoop === note) delete memory.scoop;
    close();
  };
  const timer = setTimeout(() => { if (memory.scoop === note) delete memory.scoop; close(); },
    Math.max(0, SCOOP_PENDING_MS - Math.max(0, Date.now() - note.at)));
  timer.unref?.();
  noteLives.set(memory, { note, close });
  for (const event of LIFE_EVENTS) bot.on?.(event, lapsedNote);
}

function lifeStamp(bot: FallBody): FallStamp {
  const life = lifeOf(nativeActionHost(bot))?.view(); // Reuse the installed keeper; never install or own its store here.
  return { entity: bot.entity, client: bot._client, dimension: bot.game?.dimension,
    life: life?.life, epoch: life?.deathEpoch, dimSince: life?.dimensionSince,
    valid: !!bot.entity && (bot.health ?? 20) > 0 };
}
function sameLife(bot: FallBody, stamp: FallStamp): boolean {
  const now = lifeStamp(bot);
  if (!stamp.valid || !now.valid || now.entity !== stamp.entity || now.client !== stamp.client || now.dimension !== stamp.dimension
    || now.life !== stamp.life || now.epoch !== stamp.epoch || now.dimSince !== stamp.dimSince) stamp.valid = false;
  return stamp.valid;
}
function memoryInLife(bot: FallBody, memory: FallMemory): FallStamp {
  const old = memoryLives.get(memory);
  if (old && sameLife(bot, old)) return old;
  if (old) {
    closeNoteLife(memory);
    delete memory.from; delete memory.clutchAt; delete memory.scoop; delete memory.pour; delete memory.waterObserved; delete memory.carry;
  }
  const stamp = lifeStamp(bot);
  memoryLives.set(memory, stamp);
  return stamp;
}
/** A life lapse permanently closes this work and its note; owner preemption alone keeps a same-life scoop note. */
async function inFallScope<T>(bot: FallBody, port: FallBody, memory: FallMemory, work: () => Promise<T>, onLifeEnd: () => T): Promise<T> {
  if (fallScopes.has(port)) return work();
  const stamp = memoryInLife(bot, memory), controller = new AbortController(), owner = actionSignal(port);
  let closed = false;
  const abort = () => controller.abort();
  const lapsed = () => { stamp.valid = false; abort(); };
  const current = () => {
    if (!sameLife(bot, stamp)) abort();
    return !closed && !controller.signal.aborted && !owner?.aborted;
  };
  const scope: FallScope = { signal: controller.signal, current,
    check() { if (!current()) throw new Error('Motor owner expired: fall life or world changed'); assertActionActive(port); },
    close() {
      if (closed) return;
      closed = true; abort(); owner?.removeEventListener('abort', ownerEnded);
      retainNoteLife(bot, memory); // Hand the note's life fence over before removing the running scope's listeners.
      for (const event of LIFE_EVENTS) bot.removeListener?.(event, lapsed);
    } };
  const ownerEnded = () => scope.close();
  fallScopes.set(port, scope);
  for (const event of LIFE_EVENTS) bot.on?.(event, lapsed);
  closeNoteLife(memory); // The running scope now owns the same fence.
  owner?.addEventListener('abort', ownerEnded, { once: true });
  if (owner?.aborted) ownerEnded();
  try { return await work(); }
  catch (error) { if (!stamp.valid) return onLifeEnd(); throw error; }
  finally { scope.close(); if (fallScopes.get(port) === scope) fallScopes.delete(port); }
}
function assertFallActive(port: FallBody): void { fallScopes.get(port)?.check(); assertActionActive(port); }
function fallSignal(port: FallBody): AbortSignal | undefined {
  const scope = fallScopes.get(port);
  scope?.current();
  return scope?.signal ?? actionSignal(port);
}

type Outcome = { success: boolean; result: string };

/** The ground under (x, y, z) as the top of its first solid block, how far under the feet that is, and what the fall would end in. */
export function groundUnder(read: BlockReader, at: { x: number; y: number; z: number }): { top: number; drop: number; kind: 'floor' | 'water' | 'lava' | 'void' | 'unknown' } {
  const cellY = Math.floor(at.y + 1e-3);
  const under = dropUnder(read, Math.floor(at.x), cellY, Math.floor(at.z), LOOK_DOWN);
  const kind = under.unknown ? 'unknown' : under.lava ? 'lava' : under.water ? 'water' : under.bottomless ? 'void' : 'floor';
  return { top: cellY - under.drop, drop: under.drop, kind };
}

/**
 * Where the item `name` is that can be used at once: in the hand (`held`), or in a slot of the hotbar (`slot` 0 to 8: selecting it is one packet). Null for a pack slot or none: moving a stack is clicks.
 */
export function inHand(bot: FallBody, name: string): { held: boolean; slot: number } | null {
  if (bot.heldItem?.name === name) return { held: true, slot: -1 };
  const item = bot.inventory?.items().find(entry => entry.name === name && typeof entry.slot === 'number' && entry.slot >= HOTBAR_FIRST && entry.slot <= HOTBAR_LAST);
  return item ? { held: false, slot: (item.slot as number) - HOTBAR_FIRST } : null;
}

/**
 * A go that may drop further than the plain guard lets (maxDrop above BIG_DROP_PLAIN_MAX, to BIG_DROP_MAX): only in the End, where this clutch stops the fall, and only when it can be counted on. What is missing, in words the
 * planner can act on (`missing`, empty when `ok`): a bucket of water in the hotbar or the hand (a bucket in the pack is carried to the hotbar in a quiet moment, and the clutch uses no pack equip in a fall), health
 * for the landing that fails (BIG_DROP_HEALTH), and no dragon hazard on the body now (a ball's line, a cloud, the perch's reach: the clutch is cut off by a blow). That the ground under the step is solid and inside the
 * island, with solid ground under the columns two blocks round it too, is read at each step by the edge guard (`edgeRisk`), which holds the body at a rim whose landing is the void.
 */
export const BIG_DROP_PLAIN_MAX = 10;
export const BIG_DROP_MAX = 70;
export const BIG_DROP_HEALTH = 18;
/**
 * `hazards` is the dragon hazards on the body now, or their count. A cloud a fireball gone from sight is about to lay (`pending`) is not counted: it is not on the
 * ground yet, and the drop is what takes the body out of it (a cloud that is lying, a ball's line, the perch's reach still hold the drop).
 */
export function bigDropReadiness(bot: FallBody & { game?: { dimension?: string } }, hazards: () => number | readonly { pending?: boolean }[] = () => 0): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!isEnd(bot)) return { ok: false, missing: [`エンド以外（落下止めの水はエンドだけで効く）`] };
  if (!inHand(bot, 'water_bucket')) {
    const inPack = bot.inventory?.items().some(entry => entry.name === 'water_bucket');
    missing.push(inPack ? '水の入ったバケツが荷の中にある（hotbar か手に出るまで待つ。静かな時に自動で出す）' : '水の入ったバケツを持っていない');
  }
  const health = bot.health ?? 20;
  if (health < BIG_DROP_HEALTH) missing.push(`体力 ${Math.round(health * 10) / 10} が ${BIG_DROP_HEALTH} に足りない`);
  let hazard = 0;
  try { const seen = hazards(); hazard = typeof seen === 'number' ? seen : seen.filter(entry => !entry.pending).length; } catch { hazard = 0; }
  if (hazard > 0) missing.push('竜の火の玉・息の雲・止まり木の体が体に届いている');
  return { ok: missing.length === 0, missing };
}

type WaterBucket = { held: boolean; slot: number };
/** Pack equip stays refused: native inventory mutates local slots/cursor before its final packet write. */
function waterBucket(bot: FallBody): WaterBucket | null { return inHand(bot, 'water_bucket'); }

/**
 * Whether the clutch starts at this physics tick, and why. Keeps `memory.from` (the highest y since the body last stood) to know how far the body has already fallen: the damage is the whole fall less three.
 */
export function clutchWanted(bot: FallBody, memory: FallMemory, now: number): string | null {
  memoryInLife(bot, memory);
  const body = bot.entity;
  if (!body || !isEnd(bot)) return null;
  const y = body.position.y;
  if (body.onGround || body.isInWater) { memory.from = y; return null; }
  memory.from = Math.max(memory.from ?? y, y);
  if ((body.velocity?.y ?? 0) > CLUTCH_FALLING_VY) return null;
  if (memory.clutchAt !== undefined && now - memory.clutchAt < GAP_MS) return null;
  const have = waterBucket(bot);
  if ((bot.health ?? 20) <= 0 || !have) return null;
  const read = bodyReader(bot as never), support = forecastSupports(bot, read, body).pop();
  if (!support) return null;
  const drop = Math.max(0, y - support.source.y);
  const total = memory.from - support.source.y;
  const damage = total - 3;
  return damage >= CLUTCH_MIN_DAMAGE ? `落ちて${total.toFixed(0)}ブロック（地面まであと${drop.toFixed(0)}、受ける被害およそ${damage.toFixed(0)}）` : null;
}

/**
 * The bucket used along the look, now: the packet carries the body's rotation (activateItemFacing says why), and nothing waits for a look to settle. Through the motor `port`: a body whose owner has
 * been taken (a stronger reflex holds it) sends nothing, the port throws there (independent review 2026-11-02, round 5: after the interruption the pour still went out through the bare bot).
 */
export function pourNow(port: FallBody, facing?: { yaw: number; pitch: number }): void {
  assertFallActive(port);
  const client = port._client, entity = port.entity;
  if (!client || !entity || !port.activateItem) return;
  const original = client.write;
  let active = true;
  const write = function (this: unknown, name: string, data: any, ...rest: any[]) {
    if (active && name === 'use_item' && data?.rotation) {
      assertFallActive(port);
      data = { ...data, rotation: { x: (180 / Math.PI) * (Math.PI - (facing?.yaw ?? entity.yaw ?? 0)), y: (180 / Math.PI) * -(facing?.pitch ?? entity.pitch ?? 0) } };
    }
    return (original as any).call(this, name, data, ...rest);
  } as typeof client.write;
  client.write = write;
  try { port.activateItem(false); } finally {
    active = false; // A successor may retain this writer in its chain: the old owner no longer transforms or guards packets.
    if (client.write === write) client.write = original;
  }
}

/** A pause that ends at once when the action that holds the body is taken from it (the wall escape, the lava escape ...): the clutch lets go of the body in that tick, not a poll later. */
function abortableDelay(port: FallBody, ms: number): Promise<void> {
  return new Promise(resolve => {
    const signal = fallSignal(port);
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}
const interrupted = (port: FallBody) => fallSignal(port)?.aborted === true;
const lostOwnership = (error: unknown) => /Action interrupted|Motor owner expired/u.test(String((error as Error)?.message ?? error));
const TAKEN: Outcome = { success: false, result: '強い反射に操作を取られて中断した' };
const CUT_AFTER_POUR: Outcome = { success: false, result: '強い反射に操作を取られて中断した（水はあけた：あとで汲み直す）' };

const isSource = (bot: FallBody, cell: Vec3): boolean => {
  try { const block = bot.blockAt?.(cell); return block?.name === 'water' && Number(block.metadata ?? 0) === 0; } catch { return false; }
};
const isWater = (bot: FallBody, cell: Vec3): boolean => { try { return bot.blockAt?.(cell)?.name === 'water'; } catch { return false; } };

/**
 * Whether the body would stand, with the water near it gone: under its feet the first cell that is not air is a solid floor (not water, lava, the void or what is not loaded), at most SCOOP_SAFE_DROP cells
 * down. A body held up by water (swimming in a waterfall, over a drop) does not: taking the source away would drop it (independent review 2026-11-02, round 8).
 */
function standsDry(bot: FallBody): boolean {
  const at = bot.entity?.position;
  if (!at) return false;
  try {
    const ground = groundUnder(bodyReader(bot as never), at);
    if (ground.kind !== 'floor' || ground.drop > SCOOP_SAFE_DROP) return false;
    // The walk's floor class counts a ladder or an end rod as a floor; what holds the body is a full cube under the middle of its feet (a body half over an edge is not asked: not taking the water is the safe side).
    return fullCube(bot, new Vec3(Math.floor(at.x), Math.floor(at.y + 1e-3) - 1 - ground.drop, Math.floor(at.z)));
  } catch { return false; }
}

/** Whether the block in the cell has one collision box that fills the whole cell. No shape known: no. */
function fullCube(bot: FallBody, cell: Vec3): boolean {
  try {
    const shapes = bot.blockAt?.(cell)?.shapes;
    return Array.isArray(shapes) && shapes.some(box => Array.isArray(box) && box.length >= 6 && box[0] <= 0.001 && box[1] <= 0.001 && box[2] <= 0.001 && box[3] >= 0.999 && box[4] >= 0.999 && box[5] >= 0.999);
  } catch { return false; }
}

/** The fort's water may be taken where the body stands in it: the cell under the source is a full cube (the body stays on that floor without the water) and the body is no higher than a step above it. */
function fortDry(bot: FallBody, pending: PendingScoop): boolean {
  const at = bot.entity?.position;
  if (!at) return false;
  return fullCube(bot, new Vec3(pending.x, pending.y - 1, pending.z)) && Math.abs(at.y - pending.y) <= 1.2;
}
const dryEnough = (bot: FallBody, pending: PendingScoop): boolean => pending.fort ? fortDry(bot, pending) : standsDry(bot);

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
/**
 * Whether a use of the bucket along the look, from the eye to the water's middle, takes the source of the note and no other: walking the look, the first source of water (the bucket takes only sources) or the first thing that
 * is neither air nor water must be that cell. A source in the cell of the body itself is hit first (round 10); a cell that is not loaded stops the look.
 */
function firstSourceIsOurs(bot: FallBody, source: Vec3): boolean {
  const eye = bot.entity?.position;
  if (!eye) return false;
  const from = new Vec3(eye.x, eye.y + EYE_HEIGHT, eye.z), to = source.offset(0.5, 0.4, 0.5);
  const length = from.distanceTo(to), steps = Math.max(1, Math.ceil(length / 0.05));
  let last = '';
  for (let i = 0; i <= steps; i++) {
    const p = from.plus(to.minus(from).scaled(i / steps));
    const cell = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    const id = `${cell.x},${cell.y},${cell.z}`;
    if (id === last) continue;
    last = id;
    if (cell.x === source.x && cell.y === source.y && cell.z === source.z) return isSource(bot, cell);
    let block: { name?: string } | null | undefined;
    try { block = bot.blockAt?.(cell); } catch { return false; }
    if (!block?.name) return false;
    if (AIR_NAMES.has(block.name)) continue;
    if (block.name === 'water') { if (isSource(bot, cell)) return false; continue; }
    return false;
  }
  return false;
}

/** A hand to give back: the hotbar slot it was on and the item it held (round 10: a slot number alone may hold something else by then). */
interface HandBack { slot: number; name?: string }

/**
 * The hand back to the item it held, when the body is still the caller's own: not when it was cut off or lost (whoever took it chose the hand), not when the body is dead or gone, and not when the item is nowhere in
 * the hotbar (no guess by the slot number). The slot it was on if it is still there, else the slot it is in now.
 */
function giveBackHand(bot: FallBody, port: FallBody, hand: HandBack | undefined): void {
  if (!hand || interrupted(port) || !bot.entity || (bot.health ?? 20) <= 0) return;
  let slot = hand.slot;
  if (hand.name !== undefined) {
    const at = (candidate: number) => bot.inventory?.items().find(entry => entry.slot === HOTBAR_FIRST + candidate)?.name === hand.name;
    if (!at(slot)) {
      const found = bot.inventory?.items().find(entry => entry.name === hand.name && typeof entry.slot === 'number' && entry.slot >= HOTBAR_FIRST && entry.slot <= HOTBAR_LAST);
      if (!found) return;
      slot = (found.slot as number) - HOTBAR_FIRST;
    }
  }
  if (bot.quickBarSlot === slot) return;
  try { assertFallActive(port); port.setQuickBarSlot?.(slot); } catch { /* the body is no longer ours */ }
}

/** The cell of the water that was poured, when it is a source now: the one the note names and no other (a source nearby that is not that one is no substitute). */
const sourceOf = (bot: FallBody, pending: PendingScoop): Vec3 | null => {
  const cell = new Vec3(pending.x, pending.y, pending.z);
  return isSource(bot, cell) ? cell : null;
};

/** The attempts of the taking-up (`scoopBack` gives the hand back after them). */
async function takeUp(bot: FallBody, port: FallBody, memory: FallMemory, pending: PendingScoop): Promise<Outcome & { scooped: boolean }> {
  for (let attempt = 0; attempt < SCOOP_TRIES; attempt++) {
    if (interrupted(port)) return { ...TAKEN, scooped: false };
    if ((bot.health ?? 20) <= 0) { delete memory.scoop; return { success: false, result: '体が倒れていて汲み直せない', scooped: false }; }
    const source = sourceOf(bot, pending);
    if (!source) { delete memory.scoop; return { success: true, result: '汲み直す水の源がもう無い', scooped: false }; }
    // The water may be what holds the body up: the source is taken only where the body would stand without it (the note stays for a later try).
    if (!dryEnough(bot, pending)) return { success: false, result: '水を抜くと足場が無い（水に支えられている）ので汲み直さない', scooped: false };
    try {
      if (bot.heldItem?.name !== 'bucket') {
        const empty = inHand(bot, 'bucket');
        if (!empty) { delete memory.scoop; return { success: false, result: '空のバケツが手にも hotbar にも無く、水は残した', scooped: false }; }
        assertFallActive(port); port.setQuickBarSlot?.(empty.slot);
      }
      assertFallActive(port); await port.lookAt?.(source.offset(0.5, 0.4, 0.5), true);
      if (interrupted(port)) return { ...TAKEN, scooped: false };
      // Asked again just before the use: the body and the water are not where they were a look ago.
      if (!dryEnough(bot, pending) || !isSource(bot, source)) return { success: false, result: '汲む直前に足場か水が変わったので汲み直さない', scooped: false };
      // The first source along the look is the one used: another one in the body's own cell would be taken instead of the note's. Not used then, and the note is dropped (once).
      if (!firstSourceIsOurs(bot, source)) { delete memory.scoop; return { success: false, result: '照準の先で最初の水の源が記録の水ではないので汲まない（メモは捨てた）', scooped: false }; }
      pourNow(port);
      assertFallActive(port); port.deactivateItem?.();
      for (let waited = 0; waited < 600 && bot.heldItem?.name !== 'water_bucket' && !interrupted(port); waited += 50) await abortableDelay(port, 50);
    } catch (error) { if (lostOwnership(error)) throw error; }
    if (bot.heldItem?.name === 'water_bucket') {
      // A full bucket is not yet the note's water gone: the server's word that the source went follows the item's by a tick or two.
      for (let waited = 0; waited < 500 && isSource(bot, source) && !interrupted(port); waited += 25) await abortableDelay(port, 25);
      if (interrupted(port)) return { ...TAKEN, scooped: false };
      delete memory.scoop;
      return isSource(bot, source)
        ? { success: false, result: '満水になったが記録の水の源は残っている（別の水を汲んだ：メモは捨てた）', scooped: true }
        : { success: true, result: '水を汲み直した', scooped: true };
    }
  }
  return { success: false, result: '水を汲み直せなかった', scooped: false };
}

/**
 * The water poured is taken up again: the empty bucket in the hand (its hotbar slot selected, one packet), the look at the source, the use. Through `port`, every wait ending when the action is taken. A
 * taking-up that is cut off, or that does not take, leaves the note in `memory.scoop` for the floor to finish later; a note that can no longer be kept (no source left, no empty bucket to use, the body dead) is dropped.
 * Ended with the body still its own, the hand goes back (`giveBackHand`): to the hand it was found on, or, when the empty bucket is in it (what a clutch that was cut off left there), to the hand the clutch took the
 * bucket from (`pending.hand`).
 */
export async function scoopBack(bot: FallBody, port: FallBody, memory: FallMemory): Promise<Outcome & { scooped: boolean }> {
  return inFallScope(bot, port, memory, () => scoopInLife(bot, port, memory), () => ({ ...TAKEN, scooped: false }));
}
async function scoopInLife(bot: FallBody, port: FallBody, memory: FallMemory): Promise<Outcome & { scooped: boolean }> {
  const pending = memory.scoop;
  if (!pending) return { success: true, result: '汲み直す水は無い', scooped: false };
  const found: HandBack | undefined = typeof bot.quickBarSlot === 'number' ? { slot: bot.quickBarSlot, ...(bot.heldItem?.name ? { name: bot.heldItem.name } : {}) } : undefined;
  const giveBack = bot.heldItem?.name === 'bucket' && pending.hand !== undefined ? { slot: pending.hand, ...(pending.handName !== undefined ? { name: pending.handName } : {}) } : found;
  const done = await takeUp(bot, port, memory, pending);
  giveBackHand(bot, port, giveBack);
  return done;
}

/**
 * Whether the floor takes up the water of a clutch that was cut off, now: the body stands (or swims) where it would stand without the water (`standsDry`), within SCOOP_NEAR blocks of the water, not tried
 * within SCOOP_GAP_MS, and an empty bucket is in the hand or the hotbar. A note that is too old, tried too often, or whose empty bucket is no longer to be had is dropped here.
 */
export function scoopWanted(bot: FallBody, memory: FallMemory, now: number): boolean {
  memoryInLife(bot, memory);
  const pending = memory.scoop, body = bot.entity;
  if (!pending || !body) { if (!pending) closeNoteLife(memory); return false; }
  if (now - pending.at > (pending.fort ? FORT_SCOOP_PENDING_MS : SCOOP_PENDING_MS) || pending.tries >= (pending.fort ? FORT_SCOOP_PENDING_TRIES : SCOOP_PENDING_TRIES)) { delete memory.scoop; closeNoteLife(memory); return false; }
  if (!inHand(bot, 'bucket')) {
    // The server's word that the bucket is empty is on its way for a moment after the pour: the note is not dropped for want of the empty bucket before then.
    if (now - pending.at > SCOOP_BUCKET_WAIT_MS) { delete memory.scoop; closeNoteLife(memory); }
    return false;
  }
  if ((bot.health ?? 20) <= 0 || !(body.onGround || body.isInWater) || !dryEnough(bot, pending)) return false;
  if (pending.lastAt !== undefined && now - pending.lastAt < SCOOP_GAP_MS) return false;
  return Math.hypot(body.position.x - (pending.x + 0.5), body.position.y - pending.y, body.position.z - (pending.z + 0.5)) <= SCOOP_NEAR;
}

type PourTarget = { source: Vec3; yaw: number; pitch: number };

type ForecastSupport = { source: Vec3; feet: Vec3 };
/** Shared by start and pour: next 1..8 footprints, stopping at the first collision. Still a bounded 70-cell column read, not proof of a bottomless world. */
function forecastSupports(bot: FallBody, read: BlockReader, body: BodyEntity): ForecastSupport[] {
  const v = body.velocity;
  if (!v || ![v.x, v.y, v.z].every(Number.isFinite) || v.y > CLUTCH_FALLING_VY) return [];
  const half = (body.width ?? 0.6) / 2 - 1e-6, supports: ForecastSupport[] = [];
  const columns = new Map<string, Vec3 | null>();
  let predicted = body.position.clone(), vy = v.y;
  for (let tick = 0; tick < 8; tick++) {
    vy = (vy - 0.08) * 0.98;
    predicted = predicted.offset(v.x, vy, v.z);
    let support: Vec3 | null = null, nearest = Infinity;
    for (let x = Math.floor(predicted.x - half); x <= Math.floor(predicted.x + half); x++) {
      for (let z = Math.floor(predicted.z - half); z <= Math.floor(predicted.z + half); z++) {
        const key = `${x},${z}`;
        if (!columns.has(key)) {
          const ground = groundUnder(read, { x: x + 0.5, y: body.position.y, z: z + 0.5 });
          columns.set(key, ground.kind === 'floor' && fullCube(bot, new Vec3(x, ground.top - 1, z)) ? new Vec3(x, ground.top, z) : null);
        }
        const candidate = columns.get(key);
        if (!candidate) continue;
        const distance = Math.hypot(x + 0.5 - predicted.x, z + 0.5 - predicted.z);
        if (!support || candidate.y > support.y || (candidate.y === support.y && distance < nearest)) {
          support = candidate; nearest = distance;
        }
      }
    }
    if (support) {
      supports.push({ source: support, feet: predicted });
      if (predicted.y <= support.y) break;
    }
  }
  return supports;
}

/**
 * A short ballistic forecast, with the observed horizontal velocity held constant (no steering).
 * The first full-cube support across the landing footprint wins, including a higher adjacent cell.
 * groundUnder deliberately remains a centre-column reader: its top is blockY + 1, not blockY.
 * Water is aimed at the support's top-face centre, rather than the cell the body is leaving.
 */
function targetForPour(bot: FallBody, read: BlockReader, body: BodyEntity): PourTarget | null {
  const v = body.velocity;
  if (!v || ![v.x, v.y, v.z].every(Number.isFinite) || v.y > CLUTCH_FALLING_VY) return null;
  const eyeHeight = body.eyeHeight ?? EYE_HEIGHT;
  const useEye = body.position.offset(0, eyeHeight, 0);
  // At the pour window even a slow eligible fall lands within eight ticks. No distant trajectory is trusted.
  for (const { source: support, feet } of forecastSupports(bot, read, body)) {
    if (feet.y > support.y) continue;
    // The source must have room, and the eye must still be above the face at use time.
    if (!AIR_NAMES.has(read(support.x, support.y, support.z)?.name ?? '') || useEye.y <= support.y) return null;
    const aim = support.offset(0.5, 0, 0.5).minus(useEye);
    if (aim.norm() > CLUTCH_REACH) return null;
    // Reject a top face hidden by a nearer solid/unknown cell. Do not pour on a lower floor beside a raised rim.
    const length = aim.norm(), direction = aim.scaled(1 / length);
    for (let d = 0; d < length - 0.01; d += 0.1) {
      const at = useEye.plus(direction.scaled(d));
      const block = read(Math.floor(at.x), Math.floor(at.y), Math.floor(at.z));
      if (!block || !AIR_NAMES.has(block.name)) return null;
    }
    return { source: support, yaw: Math.atan2(-aim.x, -aim.z), pitch: Math.atan2(aim.y, Math.hypot(aim.x, aim.z)) };
  }
  return null;
}

/** The use runs inside move, after the position write, without yielding. physicsTick only counts waits; blockUpdate confirms the target, never a slot update. */
function pourOnMove(bot: FallBody, port: FallBody, memory: FallMemory, clock: () => number, before: HandBack | undefined): Promise<Outcome | null> {
  if (!bot.on || !bot.removeListener) return Promise.resolve({ success: false, result: '移動packet後を監視できないため水をあけない' });
  const read = bodyReader(bot as never), signal = fallSignal(port);
  return new Promise((resolve, reject) => {
    let ticks = 0, done = false;
    let sent: PourObservation | undefined;
    const finish = (result: Outcome | null, error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      bot.removeListener?.('physicsTick', onTick);
      bot.removeListener?.('move', onMove);
      bot.removeListener?.('blockUpdate', onBlock);
      bot.removeListener?.('end', ended);
      signal?.removeEventListener('abort', aborted);
      if (error !== undefined) reject(error); else resolve(result);
    };
    const ended = () => finish({ success: false, result: sent ? '水の使用送信後に接続が切れた' : '水をあける前に落下が終わった' });
    const aborted = () => finish(sent ? CUT_AFTER_POUR : TAKEN);
    const onTick = bindActionCallback(port, () => {
      if (interrupted(port)) { aborted(); return; }
      if (sent) {
        // Keep the whole second tick, including network updates after its move. Close at the next physics event.
        if (sent.ticks >= 2) finish(null); else sent.ticks++;
      } else if (++ticks > CLUTCH_TICKS) ended();
    });
    const onBlock = (_old: unknown, block: { name?: string; position?: Vec3 } | null) => {
      if (interrupted(port)) { aborted(); return; }
      if (!sent || done || block?.name !== 'water') return;
      const p = block.position;
      if (!p || p.x !== sent.x || p.y !== sent.y || p.z !== sent.z) return;
      sent.status = 'water_observed';
      memory.waterObserved = [{ ...sent, at: clock() }];
      finish(null);
    };
    const onMove = bindActionCallback(port, () => {
      try {
        if (done) return;
        if (sent) return;
        if (signal?.aborted) { aborted(); return; }
        const body = bot.entity;
        if (!body || (bot.health ?? 20) <= 0 || body.onGround) { finish({ success: false, result: '水をあける前に着地した' }); return; }
        if (body.isInWater || groundUnder(read, body.position).kind === 'water') { finish({ success: true, result: '落ちる先が水だった' }); return; }
        const target = targetForPour(bot, read, body);
        if (target) {
          if (bot.heldItem?.name !== 'water_bucket') { finish({ success: false, result: '水をあける前に手のバケツが変わった' }); return; }
          memory.scoop = { x: target.source.x, y: target.source.y, z: target.source.z, at: clock(), tries: 0, ...(before !== undefined ? { hand: before.slot, ...(before.name !== undefined ? { handName: before.name } : {}) } : {}) };
          sent = memory.pour = { x: target.source.x, y: target.source.y, z: target.source.z, at: clock(), ticks: 0, status: 'sent_unconfirmed' };
          memory.waterObserved = [];
          // Bound observation even when physics stalls; the timer never triggers a use or invents a water update.
          clearTimeout(timer);
          timer = setTimeout(() => finish(null), 150);
          // No awaited look: in particular vy <= -2 can cross the entire window next tick.
          // The packet carries its own aim even if look has not updated entity.pitch/yaw yet.
          try { pourNow(port, target); } catch (error) { delete memory.scoop; delete memory.pour; delete memory.waterObserved; throw error; }
          return;
        }
      } catch (error) { finish(null, error); }
    });
    // The timer only releases a stalled/disconnected body; it never decides to pour.
    let timer = setTimeout(ended, CLUTCH_WAIT_MS);
    bot.on?.('physicsTick', onTick);
    bot.on?.('move', onMove);
    bot.on?.('blockUpdate', onBlock);
    bot.on?.('end', ended);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
  });
}

/** The clutch itself (`runFallClutch` gives the hand back after it). */
async function clutch(bot: FallBody, port: FallBody, memory: FallMemory, clock: () => number, have: WaterBucket, before: HandBack | undefined): Promise<Outcome> {
  try {
    if (interrupted(port)) return TAKEN;
    if (!have.held) { assertFallActive(port); port.setQuickBarSlot?.(have.slot); }
    if (bot.heldItem?.name !== 'water_bucket') return { success: false, result: 'バケツを手に持てなかった' };
    // A visual preparation only: the eventual use has its own rotation and waits for no look promise.
    assertFallActive(port); void Promise.resolve(port.look?.(bot.entity?.yaw ?? 0, -Math.PI / 2, true)).catch(() => undefined);
  } catch (error) {
    if (lostOwnership(error)) throw error;
    return { success: false, result: `バケツを手に持てなかった（${String((error as Error)?.message ?? error).slice(0, 40)}）` };
  }
  const notPoured = await pourOnMove(bot, port, memory, clock, before);
  if (notPoured) return notPoured;
  for (let waited = 0; waited < 1500 && bot.entity && !bot.entity.onGround && !bot.entity.isInWater && !interrupted(port); waited += 25) await abortableDelay(port, 25);
  if (!interrupted(port)) await abortableDelay(port, 150);
  // The server's word that the bucket is empty (the slot update) comes some ticks after the pour.
  for (let waited = 0; waited < 500 && bot.heldItem?.name === 'water_bucket' && !interrupted(port); waited += 25) await abortableDelay(port, 25);
  if (interrupted(port)) return CUT_AFTER_POUR;
  const body = bot.entity;
  if (!body) { delete memory.scoop; return { success: false, result: '水をあけた後、体が無くなった' }; }
  const wet = body.isInWater === true || isWater(bot, new Vec3(Math.floor(body.position.x), Math.floor(body.position.y + 1e-3), Math.floor(body.position.z)));
  let tail: string;
  if (bot.heldItem?.name === 'water_bucket') { delete memory.scoop; tail = '（バケツは満たされたまま）'; }
  else {
    const back = await scoopBack(bot, port, memory);
    if (interrupted(port)) return CUT_AFTER_POUR;
    tail = back.scooped ? '（水は汲み直した）' : memory.pour?.status !== 'water_observed' ? '（記録の水セルは未確認）' : memory.scoop ? '（水は残した：あとで汲み直す）' : '（水は残した）';
  }
  return { success: wet, result: wet ? `水を地面にあけて落下を止めた${tail}` : memory.pour?.status === 'water_observed' ? `水をあけたが、水の中に着地できなかった${tail}` : `水の使用を送ったが、水の設置と着水を確認できなかった${tail}` };
}

/**
 * The clutch: the bucket in the hand, a downward look prepared without waiting, the pour on the first post-position move whose current-eye ray reaches the landing face while airborne, and water taken up again once the body stands (a water source left on the island is
 * harmless, but the bucket is wanted for the next fall). Returns what happened, in words the ledger can carry. Everything that acts on the body goes through `port`, and every wait ends when the action is taken.
 * The pour is noted in `memory.scoop` before it goes out and the note is dropped only when the water is taken up (or is not there to take): whatever cuts the clutch off after the pour leaves it for the floor.
 * The hand the bucket was taken from is given back when the clutch ends with the body still its own, and is in the note for a taking-up that comes later (`PendingScoop.hand`).
 */
export async function runFallClutch(bot: FallBody, port: FallBody, memory: FallMemory = {}, clock: () => number = Date.now): Promise<Outcome> {
  return inFallScope(bot, port, memory, () => clutchInLife(bot, port, memory, clock), () => TAKEN);
}
async function clutchInLife(bot: FallBody, port: FallBody, memory: FallMemory, clock: () => number): Promise<Outcome> {
  const have = waterBucket(bot);
  if (!have || !bot.entity) return { success: false, result: '水の入ったバケツを手か hotbar に持っていない（荷の中からは落下中に持ち替えない）' };
  const before: HandBack | undefined = !have.held && typeof bot.quickBarSlot === 'number' ? { slot: bot.quickBarSlot, ...(bot.heldItem?.name ? { name: bot.heldItem.name } : {}) } : undefined;
  const priorPour = memory.pour;
  const result = await clutch(bot, port, memory, clock, have, before);
  giveBackHand(bot, port, before);
  const pour = memory.pour;
  if (!pour || pour === priorPour) return result;
  const observation = pour.status === 'water_observed' ? `waterObserved=あり（${pour.ticks}tick後）` : `waterObserved=なし（${pour.ticks}tick監視、設置未確認）`;
  return { ...result, result: `${result.result}：${observation}` };
}

/**
 * The bucket of water carried to the hotbar, in a quiet time. The clutch uses a bucket in the hand or the hotbar only (a pack equip in a fall is a window click that a stronger reflex cannot stop), so a bucket that
 * sits in the pack when the fall comes does nothing: a body on a one-block pillar 42 blocks over the ground was pushed off by the dragon with the bucket in the pack and the hotbar full, and was killed by the fall.
 * This is the housekeeping that lets the clutch work, not a new hand in a fall: one swap click (mode 2, the number key: no free slot, no cursor, nothing is thrown away) between the bucket's pack slot and a
 * hotbar slot that is empty or holds what the body can do without there (junk rock, sticks, a second stack of a scaffold block already in the hotbar). Never a tool, a weapon, armour, food, a bed, obsidian, a bow
 * or the slot the hand is on: with no such slot nothing is moved. At most CARRY_TRIES_PER_LIFE swaps are made in a life, CARRY_GAP_MS apart (a bucket that is back in the pack later, after a use or a pack shuffle, is carried again within that count; a swap and its swap back cannot go on).
 */
export const CARRY_TRIES_PER_LIFE = 3;
export const CARRY_GAP_MS = 4000;
const CARRY_SETTLE_MS = 1500;
/** Quiet: the body has not been hurt for this long (a hit that is to be followed by another, a dragon's pass). */
export const CARRY_QUIET_AFTER_HURT_MS = 3000;
export interface CarryNote { tries: number; lastAt?: number; detail?: string }
export interface CarryPlan { from: number; to: number; gives: string | null; giveCount: number }

/** What a hotbar slot may be asked to give up: 0 empty, 1 junk rock / sticks / saplings, 2 a second stack of a scaffold block that is also in the hotbar; null: never. */
function carryGiveRank(name: string, slotIndex: number, hotbar: Array<{ name: string } | undefined>): number | null {
  if (name === 'stick' || /_sapling$|_propagule$/u.test(name)) return 1;
  if (['andesite', 'diorite', 'granite', 'tuff', 'deepslate', 'dirt', 'coarse_dirt', 'rooted_dirt', 'mud', 'gravel', 'sand', 'basalt', 'smooth_basalt', 'calcite'].includes(name)) return 1;
  if (['cobblestone', 'cobbled_deepslate', 'netherrack'].includes(name) && hotbar.some((other, index) => index !== slotIndex && other?.name === name)) return 2;
  return null;
}

/** The swap that would put a water bucket from the pack into the hotbar, or null: no bucket in the pack, one in the hand or the hotbar already, or no slot that may be given up. A pure reading. */
export function carryPlan(bot: FallBody): CarryPlan | null {
  const items = bot.inventory?.items() ?? [];
  if (inHand(bot, 'water_bucket')) return null;
  const bucket = items.find(item => item.name === 'water_bucket' && typeof item.slot === 'number' && item.slot >= 9 && item.slot < HOTBAR_FIRST);
  if (!bucket) return null;
  const hand = typeof bot.quickBarSlot === 'number' ? bot.quickBarSlot : -1;
  const hotbar: Array<(Item & { count?: number }) | undefined> = [];
  for (let i = 0; i <= HOTBAR_LAST - HOTBAR_FIRST; i++) hotbar.push(items.find(item => item.slot === HOTBAR_FIRST + i) as (Item & { count?: number }) | undefined);
  let best: { index: number; rank: number } | null = null;
  for (let i = 0; i < hotbar.length; i++) {
    if (i === hand) continue;
    const stack = hotbar[i];
    const rank = stack ? carryGiveRank(stack.name, i, hotbar as Array<{ name: string } | undefined>) : 0;
    if (rank === null) continue;
    if (!best || rank < best.rank) best = { index: i, rank };
  }
  if (!best) return null;
  const given = hotbar[best.index];
  return { from: bucket.slot as number, to: HOTBAR_FIRST + best.index, gives: given?.name ?? null, giveCount: given?.count ?? 0 };
}

/**
 * Whether the carry is to be made now, and which swap. Only the reading of the body and the pack: that nothing else needs the body is the caller's (the floor's quiet-time gate, like `scoopTick`). The body stands
 * (not in the air, not in a fall, not in water), has not been hurt for CARRY_QUIET_AFTER_HURT_MS, has no window open and nothing on the cursor, and the swap is not tried more than CARRY_TRIES_PER_LIFE times,
 * nor within CARRY_GAP_MS of the last (a swap counts as one try whether or not it left the bucket in the hotbar).
 */
export function carryWanted(bot: FallBody, memory: FallMemory, now: number, hurtAt = -Infinity): CarryPlan | null {
  memoryInLife(bot, memory);
  const body = bot.entity;
  if (!body || (bot.health ?? 20) <= 0 || !body.onGround || body.isInWater || (body.velocity?.y ?? 0) < -0.1) return null;
  if (now - hurtAt < CARRY_QUIET_AFTER_HURT_MS) return null;
  if (bot.currentWindow || typeof bot.clickWindow !== 'function') return null;
  const cursor = (bot.inventory as { cursor?: unknown } | undefined)?.cursor;
  if (cursor) return null;
  const note = memory.carry;
  if (note && (note.tries >= CARRY_TRIES_PER_LIFE || (note.lastAt !== undefined && now - note.lastAt < CARRY_GAP_MS))) return null;
  return carryPlan(bot);
}

/** One try is counted, synchronously, when the swap is decided (before its action is even started): the next physics tick must not decide the same swap again while the first is under way. */
export function noteCarryTry(memory: FallMemory, now: number): CarryNote {
  const note = memory.carry ??= { tries: 0 };
  note.tries++; note.lastAt = now;
  return note;
}

/** The swap, made through the motor `port` as one window click, and read back: the bucket is in the hotbar when it ends well. The try is counted by the caller (`noteCarryTry`). */
export async function carryBucket(bot: FallBody, port: FallBody, memory: FallMemory, plan: CarryPlan): Promise<Outcome> {
  const note = memory.carry ??= { tries: 0 };
  const slotName = `${plan.gives ?? '空き'}${plan.gives ? `×${plan.giveCount}` : ''}`;
  if (interrupted(port) || !port.clickWindow) return { success: false, result: '持ち替えの操作を取られて中断した' };
  try {
    await port.clickWindow(plan.from, plan.to - HOTBAR_FIRST, 2);
    const sources = typeof bot.on === 'function' ? [{ source: bot as { on: FallBody['on']; removeListener: FallBody['removeListener'] } as never, event: 'heldItemChanged' }] : [];
    await waitForObservation(port, () => !!inHand(bot, 'water_bucket'), CARRY_SETTLE_MS, sources as never);
  } catch (error) {
    note.detail = `swap failed: ${String((error as Error)?.message ?? error).slice(0, 120)}`;
    return { success: false, result: `水バケツを hotbar へ移せなかった（${note.detail}）` };
  }
  const moved = inHand(bot, 'water_bucket');
  if (!moved) { note.detail = 'the bucket was not seen in the hotbar after the swap'; return { success: false, result: '水バケツを hotbar へ移したが、hotbar に見えない（次の静かな時に確かめる）' }; }
  note.detail = `pack ${plan.from} <-> hotbar ${plan.to - HOTBAR_FIRST}（${slotName}と入れ替え）`;
  return { success: true, result: `水バケツを荷から hotbar ${plan.to - HOTBAR_FIRST} へ移した（${slotName} は荷の ${plan.from} へ。落下の水止めに使える）` };
}
