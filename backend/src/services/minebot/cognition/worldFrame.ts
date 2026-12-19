import { timedEngagement } from '../utils/engagement.js';
import { airLevel } from '../utils/airSupplyDefault.js';
import { potionIn } from '../utils/potionContents.js';
import { woodLine, woodNear } from '../utils/treeSearch.js';
import { stockFacts } from '../utils/stockFacts.js';
import { tableInReach } from '../utils/primitives/craft.js';
import { nearbyResources } from '../utils/nearbyResources.js';
import type { Vec3 } from 'vec3';
import type { NearbyEntityObservation, WorldDelta, WorldFrame, WorldInventoryStack, WorldObservation, WorldVector } from './types.js';
import { roundedExertion, type Exertion } from '../utils/exertionMeter.js';
import { closingSpeed, secondsToContact } from '../utils/threatTracker.js';
import { seesBodyAt, threatExposure } from '../utils/threatExposure.js';
import { REACH_MAX_MOBS, REACH_RANGE, reachBudgets, threatReachOf } from '../utils/threatReach.js';
import { isSelfDropped } from '../utils/selfDropped.js';
import { getItemCustomName, getItemLoreFirstLine } from '../utils/itemDisplayName.js';
import { isThreatEntity, NEUTRAL_UNTIL_STRUCK } from '../utils/hostileMobHints.js';
import { isSealedIn } from '../utils/shelter.js';
import { builtAroundStatus } from '../utils/builtAround.js';
import { creeperLit } from '../utils/creeperFuse.js';
import { backgroundJobs } from '../execution/backgroundJobs.js';
import { bedWool, cookRawNotice, descentKitNotice, type GateBody } from '../utils/nightGate.js';
import { toolKitNotice } from '../utils/toolWear.js';
import { nearbyNeeds } from '../utils/nearbyNeeds.js';
import { bodyReader, feetCell, localMapFor, recentStopLines, relativeWords } from '../utils/localMap.js';
import { campFrameLines, campSite } from '../utils/huntCamp.js';
import { ROUTE_GATE, ROUTE_RESPAWN } from '../utils/placeMemory.js';
import { earlierRouteLine } from './earlierRouteLine.js';
import { insideStructure, mapMarkLines, watchedEntityFacts } from '../utils/mapMarks.js';
import { deepWaterWords } from '../utils/primitives/waterExit.js';
import { feetWaterWords } from '../utils/primitives/footing.js';
import { foodPointsOf } from '../utils/foodPoints.js';
import { scanAtNow, worldScanView } from '../utils/worldScanState.js';
import { biomeFitsDimension } from '../utils/biomeNames.js';
import { isBurning } from '../utils/lavaSafety.js';

/** 1113 N1: the stops of the way back as one line (the Nether always; elsewhere from three stops), from the first stop on (said as the gate only when noted one); undefined with none. */
export function routeBackLine(bot: unknown, max = ROUTE_BACK_MAX): string | undefined {
  const memory = (bot as { placeMemory?: { routeStops?(): Array<{ x: number; y: number; z: number; dug: number; note?: string }> } } | undefined)?.placeMemory;
  const stops = memory?.routeStops?.() ?? [];
  if (!stops.length) return undefined;
  const dimension = String((bot as { game?: { dimension?: unknown } } | undefined)?.game?.dimension ?? 'overworld');
  if (!dimension.includes('the_nether') && stops.length < 3) return undefined;
  const dug = stops.reduce((sum, stop) => sum + stop.dug, 0);
  // Each stop after the first says how far it is from the first (the gate), flat: the stops are the landings of every go in time order, so the ones of a
  // walk back toward the gate are in it too, and the head read them as the way out and walked them backwards (1126 run 4: 186 m the wrong way, then back).
  // Only the distance is said; the order and the list are not touched (the reading is the head's).
  const anchor = stops[0]!;
  const distanceTo = anchor.note === ROUTE_RESPAWN ? 'リスポーンまで' : anchor.note === ROUTE_GATE ? 'ゲートまで' : '最初の点まで';
  const cells = stops.map((stop, i) => `(${stop.x},${stop.y},${stop.z})${i ? `[${distanceTo}${Math.round(Math.hypot(stop.x - anchor.x, stop.z - anchor.z))}m]` : ''}`);
  // The first stop is a gate only when the body came in by one (placeMemory notes it on the dimension change), in either dimension: a body that began in the Nether
  // (a trial's start) has an unnoted first stop, and saying it as a gate sent the head back to a portal that was never there (1115b c1, d0375・d0472・d0498).
  const first = stops[0]!.note;
  const origin = first === ROUTE_RESPAWN ? '（リスポーンから）' : first === ROUTE_GATE ? '（ゲートから）' : '';
  const line = (shown: string[]) => `来た道${origin}: ${shown.join('→')}（${stops.length} 点・往きは掘 ${dug}）`;
  // The head keeps the first ROUTE_BACK_MAX characters (routeField), so a long route has to give stops up. What the way back needs is the gate and the stops nearer
  // the gate than the body is now (1126 run 6: the old rule dropped the oldest after the gate, which were exactly those, and the head saw only the far loop).
  // The newest stop (by the body) is always kept. Dropped first: the stops at or beyond the body's own distance (oldest first); then, if it still does not fit,
  // the nearer ones that are farthest from the gate (the ones closest to the gate stay). A run of dropped stops is said as one …
  const here = (bot as { entity?: { position?: { x?: number; z?: number } } } | undefined)?.entity?.position;
  const last = stops[stops.length - 1]!;
  const now = typeof here?.x === 'number' && typeof here?.z === 'number' ? Math.hypot(here.x - anchor.x, here.z - anchor.z) : Math.hypot(last.x - anchor.x, last.z - anchor.z);
  const away = (i: number) => Math.hypot(stops[i]!.x - anchor.x, stops[i]!.z - anchor.z);
  const middle = Array.from({ length: Math.max(0, stops.length - 2) }, (_, k) => k + 1);
  const dropOrder = [...middle.filter(i => away(i) >= now), ...middle.filter(i => away(i) < now).sort((a, b) => away(b) - away(a) || a - b)];
  const render = (dropped: Set<number>) => {
    const shown: string[] = [];
    cells.forEach((cell, i) => { if (!dropped.has(i)) shown.push(cell); else if (shown[shown.length - 1] !== '…') shown.push('…'); });
    return line(shown);
  };
  const dropped = new Set<number>();
  for (const i of dropOrder) { if (render(dropped).length <= max) break; dropped.add(i); }
  return render(dropped);
}
/** The eyes thrown in this world (from this dimension), oldest first, and the newest four as one line; empty when none were thrown. */
export function eyeThrowsFacts(bot: unknown, now = Date.now()): { eyeThrows?: NonNullable<WorldObservation['eyeThrows']>; eyeThrowsLine?: string } {
  const memory = (bot as { placeMemory?: { eyeThrows?(): NonNullable<WorldObservation['eyeThrows']> } } | undefined)?.placeMemory;
  const throws = memory?.eyeThrows?.() ?? [];
  if (!throws.length) return {};
  const cells = throws.slice(-4).map(one => `(${Math.round(one.x)},${Math.round(one.z)}) 方位 ${Math.round(one.yawDeg)}° 飛 ${Math.round(one.flewM)}m ${one.broke ? '割れ' : '割れず'} ${Math.max(0, Math.round((now - one.atMs) / 60_000))}分前`);
  return { eyeThrows: throws, eyeThrowsLine: `目の投げの記録: ${cells.join(' / ')}` };
}
/** The characters of world.routeBack the head reads (services/api minecraftLlmcLive routeField). */
export const ROUTE_BACK_MAX = 200;

/**
 * world.routeBack: the way gone now (routeBackLine) and the way gone before (earlierRouteLine), both inside the ROUTE_BACK_MAX characters the head keeps. The earlier way is one
 * short sentence and its room is taken first; the way gone now is packed into what is left (the stops beyond that give way, as routeBackLine always did), so neither is cut in the middle
 * and the earlier way is not the one that goes when the way now is long. If the way now cannot be packed into what is left, it has the whole field and the earlier one is left out.
 */
export function composeRouteBack(bot: unknown): string | undefined {
  const earlier = earlierRouteLine(bot);
  if (!earlier) return routeBackLine(bot);
  const room = ROUTE_BACK_MAX - earlier.length - 1;
  const now = routeBackLine(bot, room);
  if (!now) return earlier;
  return now.length <= room ? `${now} ${earlier}` : routeBackLine(bot);
}

/** 1113 N2: the camp cells at a blaze spawner within this many metres, in sight (the block there is read as a spawner now). */
const CAMP_SIGHT_M = 24;
const CAMP_KEPT_MS = 2000;
const campKept = new WeakMap<object, { at: number; key: string; lines: string[] }>();
/**
 * 1113 N2: in the Nether, with a blaze spawner within 24 m that is in the loaded chunks, the top one or two cells campSite names (the order of `probe kind=camp`: a roof first). Read again after 2 s
 * or when the body or the spawner has moved on; empty when no spawner is in sight.
 */
export function campSitesLines(bot: unknown, now = Date.now()): string[] {
  const live = bot as { entity?: { position?: Vec3 }; game?: { dimension?: unknown }; placeMemory?: { recall?(kind?: string, limit?: number): Array<{ position: { x: number; y: number; z: number } }> } } | undefined;
  if (!String(live?.game?.dimension ?? '').includes('the_nether') || !live?.entity?.position) return [];
  const here = live.entity.position;
  const read = bodyReader(bot as never);
  const spawner = (live.placeMemory?.recall?.('spawner', 4) ?? []).map(place => place.position)
    .filter(at => Math.hypot(at.x + 0.5 - here.x, at.y + 0.5 - here.y, at.z + 0.5 - here.z) <= CAMP_SIGHT_M && read(at.x, at.y, at.z)?.name === 'spawner')
    .sort((a, b) => Math.hypot(a.x - here.x, a.y - here.y, a.z - here.z) - Math.hypot(b.x - here.x, b.y - here.y, b.z - here.z))[0];
  if (!spawner) return [];
  const key = `${spawner.x},${spawner.y},${spawner.z}|${Math.floor(here.x)},${Math.floor(here.y)},${Math.floor(here.z)}`;
  const kept = campKept.get(live as object);
  if (kept && kept.key === key && now - kept.at < CAMP_KEPT_MS) return kept.lines;
  const lines = campFrameLines(campSite(read, spawner, 2), 2);
  campKept.set(live as object, { at: now, key, lines });
  return lines;
}

/** The server's burning flag, for whatever stands in for a body here (a cached self-state has no metadata). */
function burning(bot: unknown): boolean {
  try { return isBurning(bot as never); } catch { return false; }
}

/** The shelter check, for whatever stands in for a body here (a cached self-state has no world to read). */
function sealedIn(bot: unknown): boolean {
  const body = bot as { entity?: { position?: { floored?: unknown } }; blockAt?: unknown } | undefined;
  if (typeof body?.blockAt !== 'function' || typeof body.entity?.position?.floored !== 'function') return false;
  try { return isSealedIn(body as any); } catch { return false; }
}

const MAX_NEARBY_ENTITIES = 16;
/** How far out a hostile's exposure is judged: beyond this it is no immediate concern either way. */
const EXPOSURE_RANGE = 32;
/** Within this, every hostile is said with whether it sees the body and whether it can get to it (canSee, canReachMe). */
const SIGHT_RANGE = 16;

interface WorldFrameEntityLike {
  id?: number;
  position?: unknown;
  name?: string;
  username?: string;
  displayName?: { toString(): string } | string;
  type?: string;
  isInWater?: boolean;
  metadata?: unknown[];
  effects?: Record<string, { id?: number; amplifier?: number }>;
}

/** Minimal structural view used by observation; avoids coupling cognition to Mineflayer internals. */
export interface WorldFrameBotLike {
  entity?: WorldFrameEntityLike;
  entities?: Record<string, WorldFrameEntityLike | undefined>;
  inventory?: { items?(): Array<{ name: string; count: number; maxDurability?: number; durabilityUsed?: number }> };
  currentWindow?: { type?: string; inventoryStart: number; inventoryEnd: number; slots: Array<{ name: string; count: number } | null> } | null;
  registry?: { effects?: Record<string, { name: string }>; entitiesByName?: Record<string, { type?: string }>; biomes?: Record<number, { name?: string }> };
  world?: { getBiome?(position: unknown): unknown };
  time?: { timeOfDay?: number };
  isRaining?: boolean;
  game?: { dimension?: unknown };
  heldItem?: { name?: string } | null;
  health?: number;
  food?: number;
  isInWater?: boolean;
  environmentState?: {
    dimension?: unknown;
    weather?: string;
    time?: string;
    biome?: string;
  };
  selfState?: {
    botPosition?: unknown;
    botHeldItem?: string;
    inventory?: Array<{ name: string; count: number }>;
  };
}

/** Present only on a live body: the hunger reserve, the exertion so far and the chosen pace. */
function bodyEconomy(bot: unknown): Pick<WorldObservation, 'saturation' | 'exertion' | 'movementPace'> {
  const body = bot as { foodSaturation?: unknown; exertion?: Exertion; movementPace?: unknown } | undefined;
  const exertion = roundedExertion(body?.exertion);
  return {
    ...(typeof body?.foodSaturation === 'number' && Number.isFinite(body.foodSaturation) ? { saturation: Math.round(body.foodSaturation * 10) / 10 } : {}),
    ...(exertion ? { exertion, movementPace: body?.movementPace === 'walk' ? 'walk' as const : 'sprint' as const } : {}),
  };
}

/** The player window's armour slots and off hand, in mineflayer's numbering. */
const WORN_SLOTS: ReadonlyArray<[number, string]> = [[5, '頭'], [6, '胴'], [7, '脚'], [8, '足'], [45, '左手']];

/**
 * What the body wears and holds in the off hand, in one line. The pack (`inventory`) is slots 9-44 only, so armour put
 * on and a shield in the off hand were in no observation: only get-equipment told of them.
 */
function wornLine(bot: unknown): Pick<WorldObservation, 'worn'> {
  const slots = (bot as { inventory?: { slots?: unknown } } | undefined)?.inventory?.slots;
  if (!Array.isArray(slots)) return {};
  return { worn: WORN_SLOTS.map(([slot, label]) => {
    const item = slots[slot] as { name?: string; maxDurability?: unknown; durabilityUsed?: unknown } | null | undefined;
    if (!item?.name) return `${label}: なし`;
    const max = item.maxDurability, used = item.durabilityUsed;
    return `${label}: ${item.name}${typeof max === 'number' && max > 0 && typeof used === 'number' ? `(残り${Math.max(0, max - used)}/${max})` : ''}`;
  }).join('、') };
}

/**
 * The stacks of one kind added up: the slots' count of a name, in the order of the first slot (the list is sorted by name). What sets a
 * stack apart is said by the stack itself, and such a stack is not added: a tool with its wear (`durability`), a potion with what it
 * is a potion of (`contents`) are kept as they are, one line a stack. A custom name or a lore line (`customName`, `lore`) sets a stack apart as well: the same id with another name is another line.
 */
export function mergeStacks<T extends { name: string; count: number; durability?: unknown; contents?: unknown; customName?: string; lore?: string }>(stacks: T[]): T[] {
  const merged: T[] = [];
  const at = new Map<string, number>();
  for (const stack of stacks) {
    if (stack.durability !== undefined || stack.contents !== undefined) { merged.push(stack); continue; }
    // Things of one id that have a different custom name or lore line are different things: not added.
    const key = `${stack.name}\u0000${stack.customName ?? ''}\u0000${stack.lore ?? ''}`;
    const seen = at.get(key);
    if (seen === undefined) { at.set(key, merged.length); merged.push({ ...stack }); } else merged[seen] = { ...merged[seen], count: merged[seen].count + stack.count };
  }
  return merged;
}

const NIGHTFALL_TICK = 13000;
const MORNING_TICK = 23000;
const HIT_RANGE = 24;

/**
 * The body's reserves as a planner can weigh them. Health, food and the clock were each in the observation
 * as bare numbers; what they came to was left to be worked out, and was not: bodies went back to their work
 * at 7 health with nothing to eat and no regeneration, at dusk, and the next mob finished them (paid runs
 * L64, L65, L70). Nothing here is a rule: the damage a hit does is what the body has measured.
 */
function survivalMargin(bot: unknown, health: number | null, food: number | null, timeOfDay: number | null,
  inventory: Array<{ name: string; count: number }>, threats: Array<{ name: string; distance: number; canReachMe?: boolean }>): WorldObservation['margin'] | undefined {
  if (health === null || food === null) return undefined;
  const body = bot as { registry?: { foodsByName?: Record<string, unknown> }; combatStats?: () => { mobs?: Record<string, { hits: number; damage: number }> } } | undefined;
  const foods = body?.registry?.foodsByName;
  const tick = timeOfDay === null ? null : ((timeOfDay % 24000) + 24000) % 24000;
  let hitsLeft: { from: string; hits: number } | undefined;
  try {
    const mobs = body?.combatStats?.().mobs;
    if (mobs) {
      let hardest: { from: string; perHit: number } | null = null;
      for (const threat of threats) {
        if (threat.canReachMe === false || threat.distance > HIT_RANGE) continue;
        const measured = mobs[threat.name];
        if (!measured || measured.hits <= 0) continue;
        const perHit = measured.damage / measured.hits;
        if (perHit > 0 && (!hardest || perHit > hardest.perHit)) hardest = { from: threat.name, perHit };
      }
      if (hardest) hitsLeft = { from: hardest.from, hits: Math.max(0, Math.ceil(health / hardest.perHit)) };
    }
  } catch { /* no measurements: nothing said */ }
  return {
    ...(tick !== null && tick < NIGHTFALL_TICK ? { darkInSeconds: Math.round((NIGHTFALL_TICK - tick) / 20) } : {}),
    ...(tick !== null && tick >= NIGHTFALL_TICK && tick < MORNING_TICK ? { darkInSeconds: 0, lightInSeconds: Math.round((MORNING_TICK - tick) / 20) } : {}),
    regenerating: food >= 18,
    foodItems: foods ? inventory.filter(item => item.name in foods).reduce((sum, item) => sum + item.count, 0) : 0,
    ...(hitsLeft ? { hitsLeft } : {}),
    ...(() => {
      // The night gate's kit, near nightfall, and the wool towards a bed (utils/nightGate): said only when something is short.
      try {
        const kit = timeOfDay === null ? undefined : descentKitNotice(bot as GateBody);
        const wool = bedWool(bot as GateBody);
        const cook = cookRawNotice(bot as GateBody);
        const tools = toolKitNotice(bot);
        return { ...(kit ? { descentKit: kit } : {}), ...(wool ? { bedWool: wool } : {}), ...(cook ? { cookRaw: cook } : {}), ...(tools ? { toolKit: tools } : {}) };
      } catch { return {}; }
    })(),
  };
}

const biomeCache = new WeakMap<object, { key: string; name: string }>();
/**
 * The biome under the body, read from the world itself. `environmentState.biome` is filled by `auto-update-state`, which the
 * common-FCA body never runs, so it stayed empty. Cached per 2-block cell (a biome does not change inside one) so the 100 ms
 * observation does not look it up each time; an unloaded cell is null, never an empty string. A name the body's dimension cannot have
 * (a section the server did not send answers 0, `badlands`, even in the Nether) is null too (utils/biomeNames).
 */
function biomeAt(bot: WorldFrameBotLike | undefined): string | null {
  const world = bot?.world, position = bot?.entity?.position as { x?: number; y?: number; z?: number } | undefined;
  if (!bot || typeof world?.getBiome !== 'function' || !position) return null;
  const x = finiteNumber(position.x), y = finiteNumber(position.y), z = finiteNumber(position.z);
  if (x === null || y === null || z === null) return null;
  const dimension = bot.game?.dimension ?? bot.environmentState?.dimension;
  const key = `${String(dimension ?? '')}|${Math.floor(x / 2)},${Math.floor(y / 2)},${Math.floor(z / 2)}`;
  const cached = biomeCache.get(bot);
  if (cached?.key === key) return cached.name;
  try {
    const id = world.getBiome(bot.entity!.position);
    const name = typeof id === 'number' ? bot.registry?.biomes?.[id]?.name : undefined;
    if (!biomeFitsDimension(dimension, name)) return null;
    biomeCache.set(bot, { key, name });
    return name;
  } catch { return null; }
}

/** Whether a crafting table stands within reach (a scan of the loaded blocks, kept 2 s: the observation is taken far more often). */
const tableSeen = new WeakMap<object, { at: number; value: boolean }>();
function tableAtHandCached(bot: object): boolean {
  const known = tableSeen.get(bot);
  if (known && Date.now() - known.at < 2000) return known.value;
  let value = false;
  try { value = !!tableInReach(bot as never); } catch { value = false; }
  tableSeen.set(bot, { at: Date.now(), value });
  return value;
}

/**
 * Furnaces still working, as said in the observation (the long instruction is the API's own wording). Under 900 characters, with the
 * number of furnaces left out said beside them (`jobsOmitted`): a mind that sees two of five must not think there are two.
 */
const JOBS_MAX_CHARS = 900;
function jobsFrame(bot: unknown): { jobs: NonNullable<WorldObservation['jobs']>; omitted: number } | undefined {
  const furnaces = (bot as { activeFurnaces?: unknown[] } | undefined)?.activeFurnaces;
  if (!Array.isArray(furnaces) || !furnaces.length) return undefined;
  const feet = feetCell(bot as Parameters<typeof feetCell>[0]);
  const jobs = backgroundJobs(bot as Parameters<typeof backgroundJobs>[0]).map(job => ({
    status: job.status, remainingEstimateMs: job.remainingEstimateMs, input: job.input, count: job.count,
    position: { x: job.position.x, y: job.position.y, z: job.position.z },
    // When and where, so the head can plan other work for the seconds the batch takes (it does not stand at the furnace).
    estimatedReadyAt: job.estimatedReadyAt, ...(job.expects ? { expects: job.expects } : {}),
    ...(feet && job.status !== 'different_dimension' ? { from: relativeWords(feet, { x: job.position.x, y: job.position.y, z: job.position.z }) } : {}),
    // 12/16: the seconds one item takes, so the head counts what is done now as the body does (a blast furnace does an item in 5 s, not 10).
    ...(typeof job.smeltSecondsEach === 'number' ? { smeltSecondsEach: job.smeltSecondsEach } : {}),
    ...(job.unfueledInputCount ? { unfueledInputCount: job.unfueledInputCount } : {}), completionVerified: false as const,
  }));
  const total = jobs.length;
  while (jobs.length > 1 && JSON.stringify(jobs).length > JOBS_MAX_CHARS) jobs.pop();
  return jobs.length ? { jobs, omitted: total - jobs.length } : undefined;
}

/** The entities by id, for the facts that need the live object (its height, its position as a vector). */
function entitiesById(bot: WorldFrameBotLike | undefined): Map<number, WorldFrameEntityLike> {
  const map = new Map<number, WorldFrameEntityLike>();
  for (const entity of Object.values(bot?.entities ?? {})) if (entity && typeof entity.id === 'number') map.set(entity.id, entity);
  return map;
}

/**
 * What an item entity says of itself (mb-llmc-cand 5, run 37: "#6545 item 0.7m" gave no name): its kind and count, and whether the body
 * threw it itself (drop-item's record; only the kinds that the tidy may throw are recorded, so absence is "not known to be ours").
 */
function droppedItemFacts(bot: unknown, entity: WorldFrameEntityLike): { itemName?: string; itemCount?: number; customName?: string; lore?: string; droppedByMe?: true } {
  if (entity.name !== 'item' && String(entity.displayName ?? '') !== 'Item') return {};
  let stack: { name?: string; count?: number } | null | undefined;
  try { stack = (entity as { getDroppedItem?(): { name?: string; count?: number } | null }).getDroppedItem?.(); } catch { stack = null; }
  const name = typeof stack?.name === 'string' && stack.name ? stack.name : undefined;
  const count = typeof stack?.count === 'number' && Number.isFinite(stack.count) && stack.count > 0 ? stack.count : undefined;
  const customName = getItemCustomName(stack) ?? undefined, lore = getItemLoreFirstLine(stack) ?? undefined;
  return { ...(name ? { itemName: name } : {}), ...(count ? { itemCount: count } : {}),
    ...(customName ? { customName } : {}), ...(lore ? { lore } : {}),
    ...(isSelfDropped(bot as object, entity as never) ? { droppedByMe: true as const } : {}) };
}

/** Within REACH_RANGE, for the nearest REACH_MAX_MOBS hostiles (already sorted by distance): lineOfSight, pathToMe, dy, shooter, reach. */
function addThreatReach(bot: WorldFrameBotLike, position: WorldVector, sorted: Array<NearbyEntityObservation & { id?: number }>, live: Map<number, WorldFrameEntityLike>): void {
  let budget = reachBudgets.frameMs;
  let judged = 0;
  for (const threat of sorted) {
    if (threat.distance > REACH_RANGE) break;
    if (threat.kind !== 'hostile' || judged >= REACH_MAX_MOBS) continue;
    const entity = typeof threat.id === 'number' ? live.get(threat.id) : undefined;
    if (!entity || typeof (entity.position as { offset?: unknown } | undefined)?.offset !== 'function') continue;
    const exposure = threat.canReachMe === false ? 'sealed' as const : threat.canSee === true ? 'seen' as const : threat.canReachMe === true ? 'reachable' as const : null;
    const feet = (bot.entity as { position: Vec3 }).position;
    let sees = false;
    try { sees = seesBodyAt(bot as never, entity as never, feet); } catch { sees = false; }
    const { reach, spentMs } = threatReachOf({ bot: bot as never, entity: entity as never, kind: threat.name, exposure, sees, budgetMs: budget });
    budget -= spentMs;
    judged++;
    if (!reach) continue;
    Object.assign(threat, { lineOfSight: sees, ...(reach.pathToMe ? { pathToMe: reach.pathToMe } : {}), dy: reach.dy, shooter: reach.shooter,
      reach: sees ? 'in_sight' : reach.pathToMe === 'yes' ? 'path_no_sight' : reach.pathToMe === 'no' ? 'walled' : 'unknown' });
  }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function vector(value: unknown): WorldVector | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { x?: unknown; y?: unknown; z?: unknown };
  const x = finiteNumber(candidate.x);
  const y = finiteNumber(candidate.y);
  const z = finiteNumber(candidate.z);
  return x === null || y === null || z === null ? null : { x, y, z };
}

function distance(a: WorldVector, b: WorldVector): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}

/** `threatReach`: also say how each near hostile stands to the body (a live body only; the reflex loops leave it out: it costs blocks read). */
export function captureWorldObservation(bot?: unknown, options: { threatReach?: boolean } = {}): WorldObservation {
  const observedBot = bot as WorldFrameBotLike | undefined;
  // A live body's observation (design mb-llm-centric 2.2, 2.6): the map, the marks beside it, food in points, and the ids and
  // health of creatures. Only for something that can read blocks; a stand-in with no world is observed without them.
  const live = !!observedBot?.entity && typeof (observedBot as { blockAt?: unknown }).blockAt === 'function';
  const position = vector(observedBot?.entity?.position ?? observedBot?.selfState?.botPosition);
  const window = observedBot?.currentWindow;
  const windowKnown = window && Number.isInteger(window.inventoryStart) && Number.isInteger(window.inventoryEnd)
    && window.inventoryStart >= 0 && window.inventoryEnd > window.inventoryStart && window.inventoryEnd <= window.slots.length;
  const slotted = (windowKnown ? window.slots.slice(window.inventoryStart, window.inventoryEnd).filter(item => item !== null)
    : observedBot?.inventory?.items?.() ?? observedBot?.selfState?.inventory ?? [])
    // A planner told not to re-query the inventory saw only names, so a worn
    // pickaxe broke unannounced and left a paid run (L13) stranded underground.
    .map(item => {
      const { maxDurability: max, durabilityUsed: used } = item as { maxDurability?: unknown; durabilityUsed?: unknown };
      // Every potion is the one item: what it is a potion of is said beside it (see potionContents).
      const contents = potionIn(item as { name?: string; components?: unknown });
      // A custom name and the lore's first line are said beside the id (never in its place: `name` stays the id the counts are read by); absent when there is none.
      const custom = getItemCustomName(item), lore = getItemLoreFirstLine(item);
      const said = { ...(custom ? { customName: custom } : {}), ...(lore ? { lore } : {}) };
      return typeof max === 'number' && max > 0 && typeof used === 'number' && Number.isFinite(used)
        ? { name: item.name, count: item.count, durability: { left: Math.max(0, max - used), max }, ...said }
        : contents ? { name: item.name, count: item.count, contents, ...said } : { name: item.name, count: item.count, ...said };
    })
    .filter(item => item.name && Number.isFinite(item.count) && item.count > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  // One line a kind (mb-llmc-cand). The stacks of a kind are the slots' business (53 and 30 cobbled_deepslate are
  // 83, and were two lines in 42 of 45 scenes); a tool with wear and a potion with its contents say what sets it apart, so they stay apart.
  const inventory = live ? mergeStacks(slotted) : slotted;

  const allEntities = position
    ? Object.values(observedBot?.entities ?? {})
      .filter((entity): entity is WorldFrameEntityLike => Boolean(entity?.position) && entity !== observedBot?.entity)
      .map(entity => {
        const entityPosition = vector(entity.position);
        if (!entityPosition) return null;
        const range = distance(position, entityPosition);
        // Only what the body has measured: approach rate and the time it leaves.
        const closing = closingSpeed(observedBot, entity.id);
        const contact = secondsToContact(range, closing);
        const registryKind = observedBot?.registry?.entitiesByName?.[entity.name ?? '']?.type ?? entity.type ?? 'unknown';
        // The game files a zombified piglin, a piglin and an enderman as "hostile"; the body's one rule (isThreatEntity) says
        // they leave her alone until struck (a piglin: while she wears gold). Rig end1109f01: an unprovoked zombified piglin
        // came 5 m near, cut the act as an urgent hostile and stood in the threats, so the decision struck it, its whole
        // group answered and she died. Such a one is 'neutral' here: among the creatures, not the threats.
        // The game files a hoglin as an "animal" and a ghast, magma cube, slime and phantom as a "mob": none was a threat to the head (1126 run 4: four hoglins at
        // 8-12 m, the threats held only piglins, the head stepped toward them and died). The same rule says it, by the name table: such a one is 'hostile' here.
        const neutralUntilStruck = NEUTRAL_UNTIL_STRUCK.includes(String(entity.name ?? '').toLowerCase());
        const threat = isThreatEntity(entity as never, registryKind, Date.now(), observedBot as never);
        const kind = registryKind === 'hostile' && neutralUntilStruck && !threat ? 'neutral'
          : registryKind !== 'hostile' && !neutralUntilStruck && threat && entity.type !== 'player' ? 'hostile' : registryKind;
        // A hostile with rock all round between it and the body: near, but it can neither see nor get here. Within SIGHT_RANGE every
        // hostile is said both ways: run 18's fast decisions twice set out to fight zombies behind a wall, with nothing in the
        // observation to tell them from the ones in the open (only the sealed ones were marked).
        // Nothing to judge with (no world to read): nothing is said, rather than threatExposure's "seen" taken for a fact.
        const exposure = kind === 'hostile' && range <= EXPOSURE_RANGE && typeof (observedBot as { blockAt?: unknown }).blockAt === 'function'
          ? threatExposure(observedBot as any, entity as any) : null;
        const reach = exposure === null ? {} : range <= SIGHT_RANGE ? { canReachMe: exposure !== 'sealed', canSee: exposure === 'seen' }
          : exposure === 'sealed' ? { canReachMe: false as const } : {};
        return {
          name: entity.name ?? entity.username ?? entity.displayName?.toString?.() ?? 'unknown',
          kind,
          distance: Math.round(range * 100) / 100,
          position: entityPosition,
          ...(closing !== null && Math.abs(closing) >= 0.3 ? { closingSpeed: Math.round(closing * 10) / 10 } : {}),
          ...(contact !== null ? { secondsToContact: Math.round(contact * 10) / 10 } : {}),
          ...(entity.name === 'creeper' ? { ignited: creeperLit(entity) } : {}),
          ...reach,
          // A live body: the id to name it by in act, and for the kinds of the way to the dragon their health and mood.
          ...(live ? { id: entity.id, ...watchedEntityFacts(observedBot as never, entity), ...droppedItemFacts(observedBot as never, entity) } : {}),
        };
      })
      .filter((entity): entity is NonNullable<typeof entity> => entity !== null)
      .sort((a, b) => a.distance - b.distance)
    : [];
  // How each of the nearest hostiles stands to the body (sight, a way, height, a shooter), within a time budget for the frame.
  if (live && options.threatReach && position) addThreatReach(observedBot as never, position, allEntities as never, entitiesById(observedBot));
  const nearbyEntities = allEntities.slice(0, MAX_NEARBY_ENTITIES);
  const landmarks = (observedBot as { landmarks?: WorldObservation['landmarks'] } | undefined)?.landmarks;
  // Separate budget: item crowds must not erase an observed hostile.
  const nearbyThreats = allEntities.filter(entity => entity.kind === 'hostile').slice(0, MAX_NEARBY_ENTITIES);

  const activeEffectsValue = (observedBot as unknown as { activeEffects?: unknown })?.activeEffects;
  const nativeEffects = observedBot?.entity?.effects;
  const activeEffects = nativeEffects ? Object.entries(nativeEffects).map(([id, effect]) => ({
    name: observedBot?.registry?.effects?.[String(effect.id ?? id)]?.name ?? `effect_${effect.id ?? id}`,
    amplifier: finiteNumber(effect.amplifier) ?? 0,
  })) : Array.isArray(activeEffectsValue)
    ? activeEffectsValue
      .filter(effect => effect && typeof effect === 'object')
      .map(effect => {
        const value = effect as { name?: unknown; amplifier?: unknown };
        return {
          name: typeof value.name === 'string' ? value.name : 'unknown',
          amplifier: finiteNumber(value.amplifier) ?? 0,
        };
      })
    : [];

  const observedAt = new Date().toISOString();
  const isInWater = observedBot?.entity?.isInWater ?? observedBot?.isInWater;
  const timeOfDay = finiteNumber(observedBot?.time?.timeOfDay);
  // The world clock as the tick of the day, 0-23999 (0 = 6:00, 6000 noon, 12000 sunset, 18000 midnight; mb-llmc-cand 4): `time` is its decimal
  // string (as before), `timeOfDay` the number; `isDay` (overworld only) is the sky's: false from 13000 to 22999, where monsters spawn under it.
  const tick = timeOfDay !== null ? ((Math.floor(timeOfDay) % 24000) + 24000) % 24000 : null;
  const time = tick !== null ? String(tick) : observedBot?.environmentState?.time || null;
  const inOverworld = String(observedBot?.game?.dimension ?? 'overworld').includes('overworld');
  // A thunderstorm is said apart from rain: the body may sleep in it by day (get-time-and-weather said so, and is no longer offered).
  const thunder = observedBot?.isRaining === true && Number((observedBot as { thunderState?: unknown }).thunderState) > 0;
  const weather = typeof observedBot?.isRaining === 'boolean' ? thunder ? 'thunder' : observedBot.isRaining ? 'rain' : 'clear' : observedBot?.environmentState?.weather || null;
  const fact = (value: unknown, source: 'native' | 'window' | 'cache', known: boolean) => ({ value: known ? value : null, observedAt, source, coverage: known ? 'known' as const : 'unknown' as const });
  return {
    observedAt,
    dimension: observedBot?.game?.dimension?.toString?.() ?? observedBot?.environmentState?.dimension?.toString?.() ?? null,
    position,
    health: finiteNumber(observedBot?.health),
    food: finiteNumber(observedBot?.food),
    // One 0-20 scale (utils/airSupplyDefault airLevel): a body on dry land can read 400.
    oxygen: airLevel((observedBot as unknown as { oxygenLevel?: unknown })?.oxygenLevel),
    ...bodyEconomy(observedBot),
    ...(observedBot?.entity ? (() => { const margin = survivalMargin(observedBot, finiteNumber(observedBot?.health), finiteNumber(observedBot?.food),
      // Dark and light are the overworld's (see describeSituation): elsewhere the clock says nothing of safety.
      String(observedBot?.game?.dimension ?? 'overworld').includes('overworld') ? timeOfDay : null, inventory, nearbyThreats); return margin ? { margin } : {}; })() : {}),
    isInWater: isInWater ?? false,
    // Said only when true (the head reads world.onFire as 燃えている): the server's own flag for a body on fire.
    ...(burning(observedBot) ? { onFire: true as const } : {}),
    // Said only when true: a planner that went back to its task from a summary did not know it stood in the
    // shelter it had just closed, asked for a shelter again, and was walked out of it (paid run L70).
    ...(sealedIn(observedBot) ? { sealedInShelter: true as const } : {}),
    weather,
    time,
    ...(tick !== null ? { timeOfDay: tick, ...(inOverworld ? { isDay: tick < 13000 || tick >= 23000 } : {}) } : {}),
    // The fallback (auto-update-state's) is judged by the dimension too.
    biome: biomeAt(observedBot) ?? (biomeFitsDimension(observedBot?.game?.dimension ?? observedBot?.environmentState?.dimension, observedBot?.environmentState?.biome)
      ? observedBot!.environmentState!.biome! : null),
    heldItem: observedBot?.heldItem?.name ?? observedBot?.selfState?.botHeldItem ?? null,
    ...wornLine(observedBot),
    inventory,
    activeEffects,
    nearbyEntities,
    nearbyThreats,
    ...(landmarks?.length ? { landmarks: structuredClone(landmarks) } : {}),
    ...(live ? (() => {
      const out: Pick<WorldObservation, 'localMap' | 'mapLandmarks' | 'recentStops' | 'foodPoints' | 'inside' | 'scan' | 'feetWater'> = {};
      try {
        const inside = [insideStructure(observedBot as never), deepWaterWords(observedBot)].filter(Boolean).join('・');
        if (inside) out.inside = inside;
      } catch { /* none */ }
      try { const water = feetWaterWords(observedBot); if (water) out.feetWater = water; } catch { /* none */ }
      try { const map = localMapFor(observedBot as never); if (map) out.localMap = map; } catch { /* no map this time */ }
      try { const marks = mapMarkLines(observedBot as never); if (marks.length) out.mapLandmarks = marks; } catch { /* none */ }
      try { const stops = recentStopLines(observedBot as never); if (stops.length) out.recentStops = stops; } catch { /* none */ }
      try { out.foodPoints = foodPointsOf(observedBot as never); } catch { /* none */ }
      // r4: the scan made at the last spawn (utils/worldScan), as it was made: the same object until the next spawn's scan replaces it.
      try { const scan = worldScanView(observedBot); if (scan) out.scan = scanAtNow(observedBot, scan); } catch { /* none */ }
      return out;
    })() : {}),
    ...(() => {
      try {
        const needs = observedBot?.entity ? nearbyNeeds(observedBot as any) : [];
        return needs.length ? { nearbyNeeds: needs } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      try {
        const remembered = (observedBot as { placeMemory?: { digest(limit?: number): Record<string, string> } } | undefined)?.placeMemory?.digest(10);
        return remembered && Object.keys(remembered).length ? { rememberedPlaces: remembered } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      // The biomes passed through, each by its nearest column (see placeMemory.biomes): where the grass was, not only where it is now.
      try {
        const line = (observedBot as { placeMemory?: { biomes?(): string } } | undefined)?.placeMemory?.biomes?.();
        return line ? { biomesSeen: line } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      // The map (see placeMemory.map): every kind of place known, for a planner laying out a whole route.
      try {
        const map = (observedBot as { placeMemory?: { map?(): string } } | undefined)?.placeMemory?.map?.();
        // Where wood is (trees in sight, or that there are none; a shipwreck's hull, a village's houses): the first line, for a planner that
        // would otherwise take a river's bank for a wood (run 24: no log within 128 m, a village looked for, a shipwreck never named as wood).
        let wood = '';
        try { wood = woodLine(observedBot as never); } catch { wood = ''; }
        const text = [wood, map].filter(Boolean).join('\n');
        return text ? { mapSummary: wood && map ? `${wood}\n${map.slice(0, Math.max(0, 3000 - wood.length - 1))}` : text } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      try {
        const near = woodNear(observedBot as never);
        const resources = nearbyResources(observedBot as never);
        return { ...(near ? { woodNear: near } : {}), ...(resources.length ? { nearbyResources: resources } : {}) };
      } catch { return {}; }
    })(),
    ...(() => {
      // The wood and the pickaxes in plain words (a spare stone pickaxe, tables carried): the planner has no other count of the uses left.
      try {
        const items = (observedBot as { inventory?: { items?(): Array<{ name: string; count: number; maxDurability?: number; durabilityUsed?: number }> } } | undefined)?.inventory?.items?.();
        if (!items) return {};
        let atHand = false;
        atHand = tableAtHandCached(observedBot as object);
        return { stock: stockFacts(items, { tableAtHand: atHand }) };
      } catch { return {}; }
    })(),
    ...(() => {
      // How the body came to be here (client.ts): a reconnect is not a respawn.
      try {
        const arrival = (observedBot as { arrival?: { kind: 'login' | 'reconnect' | 'respawn' | 'portal'; at: number } } | undefined)?.arrival;
        const secondsAgo = arrival ? Math.round((Date.now() - arrival.at) / 1000) : Infinity;
        return arrival && secondsAgo <= 120 ? { arrival: { kind: arrival.kind, secondsAgo, died: arrival.kind === 'respawn' } } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      // The last death, while its dropped items may still lie there or for half an hour: a cue to go back for them.
      try {
        const memory = (observedBot as { placeMemory?: { lastDeath?(): string | undefined; deaths?(): WorldObservation['deaths'] } } | undefined)?.placeMemory;
        const line = memory?.lastDeath?.(), deaths = memory?.deaths?.();
        // `deaths` is for the API's recall (a death raises its "died" cue); `lastDeath` is the line to act on.
        return { ...(line ? { lastDeath: line } : {}), ...(deaths?.length ? { deaths } : {}) };
      } catch { return {}; }
    })(),
    ...(live ? (() => {
      // 1113 N1, N2: the way back from the gate, and the camp cells at a blaze spawner in sight.
      const out: Pick<WorldObservation, 'routeBack' | 'campSites'> = {};
      try {
        // 11/30: the way gone before (kept by placeMemory) follows the way back in the same field, within what the head keeps of it (ROUTE_BACK_MAX).
        const said = composeRouteBack(observedBot);
        if (said) out.routeBack = said;
      } catch { /* none */ }
      try { const camp = campSitesLines(observedBot); if (camp.length) out.campSites = camp; } catch { /* none */ }
      return out;
    })() : {}),
    ...(() => { try { return eyeThrowsFacts(observedBot); } catch { return {}; } })(),
    ...(() => {
      try {
        const built = builtAroundStatus(observedBot);
        return built ? { builtAround: built } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      try {
        const taken = timedEngagement(observedBot as object);
        return taken ? { acceptedThreats: `${taken.kinds.join('・')}（残り${taken.secondsLeft}秒）` } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      try {
        const stops = (observedBot as { recentInterruptions?: () => string | null } | undefined)?.recentInterruptions?.();
        return stops ? { recentInterruptions: stops } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      try {
        const reflexes = (observedBot as { reflexLedger?: { summary(): WorldObservation['reflexes'] } } | undefined)?.reflexLedger?.summary();
        return reflexes ? { reflexes } : {};
      } catch { return {}; }
    })(),
    ...(() => {
      // Only where the P8 layer is loaded (the reflex ledger is its mark: common-FCA mode): the legacy planner has its own
      // `get-background-jobs` and keeps the observation it had.
      try {
        if (!(observedBot as { reflexLedger?: unknown } | undefined)?.reflexLedger) return {};
        const frame = jobsFrame(observedBot);
        return frame ? { jobs: frame.jobs, ...(frame.omitted ? { jobsOmitted: frame.omitted } : {}) } : {};
      } catch { return {}; }
    })(),
    facts: {
      water: fact(isInWater, observedBot?.entity?.isInWater !== undefined ? 'native' : 'cache', isInWater !== undefined),
      inventory: fact(inventory, windowKnown ? 'window' : 'native', Boolean(windowKnown || observedBot?.inventory?.items)),
      time: fact(time, timeOfDay !== null ? 'native' : 'cache', time !== null),
      weather: fact(weather, typeof observedBot?.isRaining === 'boolean' ? 'native' : 'cache', weather !== null),
      effects: fact(activeEffects, nativeEffects ? 'native' : 'cache', Boolean(nativeEffects || Array.isArray(activeEffectsValue))),
    },
    container: windowKnown ? { type: window.type ?? 'unknown', items: window.slots.slice(0, window.inventoryStart)
      .filter(item => item !== null).map(item => ({ name: item.name, count: item.count,
        ...(getItemCustomName(item) ? { customName: getItemCustomName(item)! } : {}), ...(getItemLoreFirstLine(item) ? { lore: getItemLoreFirstLine(item)! } : {}) })),
      fuel: finiteNumber((window as unknown as { fuel?: unknown }).fuel),
      progress: finiteNumber((window as unknown as { progress?: unknown }).progress) } : null,
  };
}

/** Timestamps describe samples, not changes in world content. */
export function worldContentDigest(world: WorldObservation): string {
  const { observedAt, facts, runId: _run, revision: _revision, ...content } = world as WorldFrame;
  return JSON.stringify({ ...content, facts: facts ? Object.fromEntries(Object.entries(facts)
    .map(([name, { observedAt: _timestamp, ...fact }]) => [name, fact])) : undefined });
}

export function diffWorldFrames(before: WorldFrame, after: WorldFrame): WorldDelta {
  const beforeInventory = inventoryCounts(before.inventory);
  const afterInventory = inventoryCounts(after.inventory);
  const names = new Set([...beforeInventory.keys(), ...afterInventory.keys()]);
  const inventoryDelta: WorldInventoryStack[] = [];
  for (const name of names) {
    const count = (afterInventory.get(name) ?? 0) - (beforeInventory.get(name) ?? 0);
    if (count !== 0) inventoryDelta.push({ name, count });
  }
  inventoryDelta.sort((a, b) => a.name.localeCompare(b.name));

  return {
    positionDelta: before.position && after.position
      ? {
          x: after.position.x - before.position.x,
          y: after.position.y - before.position.y,
          z: after.position.z - before.position.z,
        }
      : null,
    healthDelta: before.health === null || after.health === null ? null : after.health - before.health,
    foodDelta: before.food === null || after.food === null ? null : after.food - before.food,
    dimensionChanged: before.dimension !== after.dimension,
    inventoryDelta,
  };
}

function inventoryCounts(items: WorldInventoryStack[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  return counts;
}
