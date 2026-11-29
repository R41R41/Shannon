/**
 * Boat crossings inside go (11/29): a go whose straight line runs over a long stretch of water (the sea, a big lake) puts a boat on the water, gets in, and has
 * the server-side MOD "BotBoatNavigatorMod" row it across (`/botboat goto <self> x y z`, the player's own command; the MOD lets a player name only themselves),
 * then gets out on the far shore and the go walks the rest as before. The head still writes only go.
 *
 * The MOD answers in system chat:
 *   `[BotBoat] planning: bot=<name> goal=x,y,z`                      the goto is accepted
 *   `BOTBOAT_RESULT bot=<name> status=arrived|partial_arrived|failed ... reason=<code>`  the goto ended
 *   `BOTBOAT_STATUS bot=<name> state=...`                             the answer to status (used as the hello)
 * A server without the MOD (or with one that does not let the body in) says "Unknown or incomplete command"; the body then swims as before and does not ask
 * that connection again for a while (the same shape as utils/dragonBedMod.ts).
 *
 * The planner of the MOD searches at most 256 cells out and 8000 cells in all (about 140 m of open water at a slant), so a crossing is rowed in legs of
 * BOAT_LEG_M along the line, each from where the boat is.
 */
import { Vec3 } from 'vec3';
import { UNKNOWN_COMMAND } from './dragonBedMod.js';
import { inOverworld } from './farLegs.js';
import { waitUntil, wait, type StepContext, type StepOutcome } from './primitives/common.js';
import { make } from './primitives/make.js';
import { tableInReach } from './primitives/craft.js';
import { noteBoatTrip } from './boatPlan.js';
import { nativeActionHost } from '../execution/ActionExecution.js';

export interface P2 { x: number; z: number }
export interface P3 { x: number; y: number; z: number }

/** A water stretch on the line shorter than this is swum as before. */
export const BOAT_MIN_RUN_M = 30;
/** A go nearer than this to its place never takes a boat. */
export const BOAT_MIN_GO_M = 30;
/** The water must begin within this many metres of the body (it walks to the shore first when it is not at it). */
export const BOAT_START_WITHIN_M = 48;
/** The body stands this near the water's start to put the boat down (else it walks there first). */
export const BOAT_SHORE_M = 3;
/** One goto of the MOD rows at most this far (its planner's reach over open water with room to spare). */
export const BOAT_LEG_M = 80;
/** The most gotos of one crossing (about 1 km). */
export const BOAT_MAX_LEGS = 14;
/** How long the MOD has to say a goto (or the hello) was heard. */
export const BOAT_HELLO_MS = 3000;
/** How far the line is read ahead of the body. */
export const BOAT_SCAN_M = 400;

/** A boat floating this near the body (one it got off, or was knocked off, earlier) is got back into before another is made. */
export const BOAT_REJOIN_M = 20;

/** What the caller of a crossing may widen: the go's own start is for water within 48 m; a leg of a long route (longRoute.ts) names its shore, so it looks as far as its leg. */
export interface CrossOptions { startWithin?: number; minRun?: number; scanM?: number }

/** What one sample of the line is: the face of water (its top cell's y), land, or not loaded. */
export type Sample = { kind: 'water'; y: number } | { kind: 'land' } | { kind: 'unknown' };
export type ColumnReader = (x: number, y: number, z: number) => string | null;

const WATERY = /^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/u;
const OVER_WATER = /^(air|cave_air|void_air|lily_pad)$/u;

/** The column at (x, z) read from a little over the body's feet down: water's face, land, or unknown (not loaded). */
export function sampleColumn(read: ColumnReader, x: number, z: number, feetY: number): Sample {
  for (let y = feetY + 3; y >= feetY - 8; y--) {
    const name = read(x, y, z);
    if (name === null) return { kind: 'unknown' };
    if (OVER_WATER.test(name)) continue;
    return WATERY.test(name) ? { kind: 'water', y } : { kind: 'land' };
  }
  return { kind: 'land' };
}

export interface WaterRun {
  /** Metres along the line from the body to the first water sample. */
  startM: number;
  /** Metres along the line to the last water sample. */
  endM: number;
  /** The water's face (the top water cell's y). */
  y: number;
  /** The cell of the first and the last water sample. */
  start: P3;
  end: P3;
  /** The water went on into ground not yet loaded (its far end is not known). */
  open: boolean;
}

const cellAlong = (from: P2, dir: P2, m: number): P2 => ({ x: Math.floor(from.x + dir.x * m), z: Math.floor(from.z + dir.z * m) });

/**
 * The first stretch of water on the straight line from `from` toward `to` that begins within `startWithin` metres and is at least `minRun` long (or runs on into
 * ground not loaded after that much), read a metre at a time. Null when there is none.
 */
export function waterRunAlong(read: ColumnReader, from: P3, to: P2, opts: { startWithin?: number; minRun?: number; scanM?: number } = {}): WaterRun | null {
  const startWithin = opts.startWithin ?? BOAT_START_WITHIN_M;
  const minRun = opts.minRun ?? BOAT_MIN_RUN_M;
  const total = Math.hypot(to.x - from.x, to.z - from.z);
  if (total < 1) return null;
  const dir = { x: (to.x - from.x) / total, z: (to.z - from.z) / total };
  const last = Math.min(Math.floor(total), opts.scanM ?? BOAT_SCAN_M);
  const feetY = Math.floor(from.y);
  let run: { startM: number; endM: number; y: number } | null = null;
  const done = (open: boolean): WaterRun | null => {
    if (!run || run.endM - run.startM + 1 < minRun) return null;
    const s = cellAlong(from, dir, run.startM), e = cellAlong(from, dir, run.endM);
    return { startM: run.startM, endM: run.endM, y: run.y, start: { x: s.x, y: run.y, z: s.z }, end: { x: e.x, y: run.y, z: e.z }, open };
  };
  for (let m = 0; m <= last; m++) {
    const at = cellAlong(from, dir, m);
    const sample = sampleColumn(read, at.x, at.z, feetY);
    if (run) {
      if (sample.kind === 'water' && sample.y === run.y) { run.endM = m; continue; }
      const found = done(sample.kind === 'unknown');
      if (found) return found;
      run = null;
    }
    if (sample.kind === 'unknown') return null;
    if (m > startWithin) return null;
    if (sample.kind === 'water') run = { startM: m, endM: m, y: sample.y };
  }
  // The line ended (at the place or the scan's reach) on water: the run's end is that sample.
  return done(false);
}

/** One line of the MOD for this body, or null. */
export interface BoatLine { kind: 'planning' | 'result' | 'status'; status?: string; reason?: string; waterEnd?: P3 | null; remaining?: number }
export function parseBoatLine(text: unknown, name: string): BoatLine | null {
  const s = String(text ?? '');
  const field = (key: string) => s.match(new RegExp(`(?:^|\\s)${key}=(\\S+)`, 'u'))?.[1];
  const cell = (value: string | undefined): P3 | null => {
    const parts = value?.split(',').map(Number);
    return parts && parts.length === 3 && parts.every(Number.isFinite) ? { x: parts[0], y: parts[1], z: parts[2] } : null;
  };
  if (s.startsWith('[BotBoat] planning:') && field('bot') === name) return { kind: 'planning' };
  if (s.startsWith('BOTBOAT_RESULT ') && field('bot') === name) {
    const remaining = Number(field('remaining_distance'));
    return { kind: 'result', status: field('status'), reason: field('reason'), waterEnd: cell(field('water_end')), ...(Number.isFinite(remaining) ? { remaining } : {}) };
  }
  if (s.startsWith('BOTBOAT_STATUS ') && field('bot') === name) return { kind: 'status', status: field('state') };
  return null;
}

/** The MOD's reason a goto failed, in plain words. */
export function boatFailWords(reason: string | undefined): string {
  switch (reason) {
    case 'stuck': return 'ボートが引っかかって進まなくなった';
    case 'timeout': return 'ボートが 1 分で着かなかった';
    case 'no_path': case 'no_navigable_water_prefix': return 'ボートで進める水の道が見つからなかった';
    case 'not_in_boat': return 'ボートから降りてしまっていた';
    case 'not_allowed': return 'サーバーがボートの操縦を許さなかった';
    default: return `ボートの操縦が止まった（${reason ?? '理由不明'}）`;
  }
}

/** When the MOD was found missing on this connection: no boat is tried again until this passes. */
const missingUntil = new WeakMap<object, number>();
export const BOAT_MOD_MISSING_MS = 120_000;
// Kept on the native body: each action has its own motor port, and a record keyed by the port is not there for the next action.
export const boatModMayBePresent = (bot: object, now = Date.now()) => now >= (missingUntil.get(nativeActionHost(bot)) ?? 0);
export const noteBoatModMissing = (bot: object, now = Date.now()) => { missingUntil.set(nativeActionHost(bot), now + BOAT_MOD_MISSING_MS); };

const BOAT_ITEM = /(?:^|_)(?:boat|raft)$/u;
const BOAT_WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak'];
const items = (bot: any): any[] => bot.inventory?.items?.() ?? [];

/** A boat the pack holds (a plain one before a chest boat). */
export function boatHeld(bot: any): any | null {
  const boats = items(bot).filter(item => BOAT_ITEM.test(String(item.name)));
  return boats.find(item => !/chest/u.test(item.name)) ?? boats[0] ?? null;
}

/** The boat the pack's wood makes (planks first, then logs), with whether there is enough for it and a crafting table. Null: no wood a boat is made of. */
export function boatFromWood(bot: any): { boat: string; enough: boolean } | null {
  let best: { boat: string; planks: number } | null = null;
  for (const wood of BOAT_WOODS) {
    let planks = 0;
    for (const item of items(bot)) {
      const name = String(item.name);
      if (name === `${wood}_planks`) planks += item.count;
      else if (new RegExp(`^(?:stripped_)?${wood}_(?:log|wood)$`, 'u').test(name)) planks += item.count * 4;
    }
    if (planks > 0 && (!best || planks > best.planks)) best = { boat: `${wood}_boat`, planks };
  }
  if (!best) return null;
  const table = tableInReach(bot) || items(bot).some(item => item.name === 'crafting_table');
  return { boat: best.boat, enough: best.planks >= (table ? 5 : 9) };
}

/** Degrees as the server reads a look (yaw 0 = south, pitch down positive) from the eye to a point. */
export function lookDegrees(eye: P3, at: P3): { yaw: number; pitch: number } {
  const dx = at.x - eye.x, dy = at.y - eye.y, dz = at.z - eye.z;
  return { yaw: (Math.atan2(-dx, dz) * 180) / Math.PI, pitch: (-Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI };
}

export interface CrossResult {
  /** A boat was got into and rowed (some of the way at least). */
  rowed: boolean;
  /** One sentence for the go's line (empty when the line had no long water). */
  said: string;
}

const NONE: CrossResult = { rowed: false, said: '' };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const isBoatEntity = (entity: any) => BOAT_ITEM.test(String(entity?.name ?? '')) || /^boat$/iu.test(String(entity?.name ?? ''));

/**
 * The boat part of a go, before its walk. Returns quietly (NONE) when the line has no long water, so a go over land is as before. `walkTo` is the go's own walk
 * (used to reach the shore when the water begins a little ahead).
 */
export async function crossByBoat(ctx: StepContext, goal: P3, walkTo: (cell: P3) => Promise<StepOutcome>, options: CrossOptions = {}): Promise<CrossResult> {
  const bot = ctx.bot;
  if (!inOverworld(bot) || typeof bot.blockAt !== 'function') return NONE;
  const name = String(bot.username ?? '');
  const feet = bot.entity?.position;
  if (!feet || !name) return NONE;
  if (Math.hypot(goal.x - feet.x, goal.z - feet.z) < BOAT_MIN_GO_M) return NONE;
  const read: ColumnReader = (x, y, z) => { const block = bot.blockAt(new Vec3(x, y, z), false); return block ? String(block.name) : null; };
  const inBoat = isBoatEntity(bot.vehicle);
  const run = waterRunAlong(read, feet, goal, options);
  if (!run && !inBoat) return NONE;
  const floating = inBoat ? null : floatingBoatNear(bot, BOAT_REJOIN_M);
  const sea = run ? `${run.open ? `${run.endM - run.startM + 1}m 以上` : `${run.endM - run.startM + 1}m`} の水` : '水';
  if (typeof bot.chat !== 'function' || typeof bot.on !== 'function') return NONE;
  if (!boatModMayBePresent(bot)) return NONE;
  const held = boatHeld(bot);
  const wood = held ? null : boatFromWood(bot);
  if (!inBoat && !held && !floating && !wood?.enough) {
    return { rowed: false, said: `行く先に${sea}があったが、ボートを作る板（5 枚、作業台が無ければ 9 枚）も原木も足りず、ボートは使わなかった` };
  }

  // The MOD's lines for this body, as they come.
  const lines: BoatLine[] = [];
  let unknown = false;
  const listener = (text: unknown, position?: unknown) => {
    if (position === 'chat') return;
    const line = parseBoatLine(text, name);
    if (line) { lines.push(line); return; }
    if (UNKNOWN_COMMAND.test(String(text ?? ''))) unknown = true;
  };
  bot.on('messagestr', listener);
  // mineflayer 4.35 clears bot.vehicle on set_passengers only when the body is in the new list, so a boat whose list no longer holds the body (the body got
  // off) left it seated in the copy (the local trial: the server said was_riding=false while bot.vehicle stayed). Cleared here for the crossing's time.
  const onPassengers = (packet: { entityId?: number; passengers?: number[] }) => {
    if (bot.vehicle && packet?.entityId === bot.vehicle.id && !(packet.passengers ?? []).includes(bot.entity?.id)) { const was = bot.vehicle; bot.vehicle = null; bot.emit?.('dismount', was); }
  };
  bot._client?.on?.('set_passengers', onPassengers);
  let rowing = false;
  try {
    // The hello: is the MOD here, and does it let the body in?
    bot.chat(`/botboat status ${name}`);
    await waitUntil(ctx, () => unknown || lines.length > 0, BOAT_HELLO_MS, 50);
    const hello = lines.shift();
    if (!hello || unknown || (hello.kind === 'result' && hello.status === 'failed')) { noteBoatModMissing(bot); return NONE; }
    lines.length = 0;

    if (!inBoat) {
      // A boat floating by (the body was cut off it by a reflex, or got off): back to it, no other is made.
      if (floating && floating.position.distanceTo(feet) > 3.5) {
        await walkTo({ x: Math.floor(floating.position.x), y: Math.floor(floating.position.y), z: Math.floor(floating.position.z) });
      } else if (run && run.startM > BOAT_SHORE_M) {
        // To the shore first when the water begins farther than an arm's length.
        const before = Math.max(0, run.startM - 1);
        const dir = { x: (goal.x - feet.x), z: (goal.z - feet.z) };
        const len = Math.hypot(dir.x, dir.z);
        const shore = { x: Math.floor(feet.x + (dir.x / len) * before), y: run.y + 1, z: Math.floor(feet.z + (dir.z / len) * before) };
        const walked = await walkTo(shore);
        if (!walked.ok) return { rowed: false, said: `行く先に${sea}があったが、岸まで歩けずボートは使わなかった` };
      }
      // The boat in hand: held, or made from the wood.
      let boat = boatHeld(bot);
      if (!boat && !floating && wood) {
        let made = await make(ctx, { item: wood.boat });
        if (!made.ok && made.reason === 'no_table') {
          const table = await make(ctx, { item: 'crafting_table' });
          if (table.ok) made = await make(ctx, { item: wood.boat });
        }
        boat = boatHeld(bot);
        if (!boat) return { rowed: false, said: `行く先に${sea}があったが、ボートを作れず（${String(made.text ?? '').slice(0, 80)}）、ボートは使わなかった` };
      }
      const seated = await boardBoat(ctx, boat, goal);
      if (!seated) return { rowed: false, said: `行く先に${sea}があったが、ボートを水に置いて乗れず、ボートは使わなかった` };
    }

    // Row in legs along the line, each from where the boat is now.
    // Where the boat is (a rider's own position is not moved by mineflayer while it rides: the boat's is).
    const boatAt = () => { const p = (isBoatEntity(bot.vehicle) ? bot.vehicle.position : null) ?? bot.entity.position; return { x: p.x, z: p.z }; };
    const startAt = boatAt();
    let failures = 0, lastFail = '', legs = 0, reachedShore = false;
    for (; legs < BOAT_MAX_LEGS && failures < 2; legs++) {
      if (!isBoatEntity(bot.vehicle)) { lastFail = 'not_in_boat'; break; }
      const here = bot.vehicle.position ?? bot.entity.position;
      const ahead = waterRunAlong(read, { x: here.x, y: here.y, z: here.z }, goal, { startWithin: 3, minRun: 2 });
      if (!ahead || (!ahead.open && ahead.endM < 3)) { reachedShore = true; break; }
      const legM = Math.min(ahead.endM, BOAT_LEG_M);
      const len = Math.hypot(goal.x - here.x, goal.z - here.z);
      const target = legM >= ahead.endM && !ahead.open ? ahead.end
        : { x: Math.floor(here.x + ((goal.x - here.x) / len) * legM), y: ahead.y, z: Math.floor(here.z + ((goal.z - here.z) / len) * legM) };
      lines.length = 0;
      rowing = true;
      const legFrom = boatAt(), legStarted = Date.now();
      bot.chat(`/botboat goto ${name} ${target.x} ${target.y} ${target.z}`);
      ctx.progress?.(`ボートで ${Math.round(legM)}m 先へ漕いでいる`);
      const heard = await waitUntil(ctx, () => lines.length > 0 || unknown, BOAT_HELLO_MS, 50);
      if (!heard || unknown) { lastFail = 'no_answer'; noteBoatModMissing(bot); break; }
      const ended = await waitUntil(ctx, () => lines.some(line => line.kind === 'result'), 15_000 + legM * 250, 100);
      rowing = false;
      const result = lines.find(line => line.kind === 'result');
      if (!ended || !result) { lastFail = 'timeout'; failures++; try { bot.chat(`/botboat stop ${name}`); } catch { /* gone */ } continue; }
      if (result.status === 'failed') { lastFail = result.reason ?? ''; failures++; continue; }
      failures = 0;
      // The pace this leg was rowed at goes to the book the long route's boat time is read from.
      const legNow = boatAt();
      noteBoatTrip(bot, Math.hypot(legNow.x - legFrom.x, legNow.z - legFrom.z), (Date.now() - legStarted) / 1000);
    }
    const now = boatAt();
    const rowedM = Math.round(Math.hypot(now.x - startAt.x, now.z - startAt.z));
    await getOut(ctx, bot);
    if (rowedM < 3) return { rowed: false, said: `行く先に${sea}があったが、ボートが進まず（${boatFailWords(lastFail)}）、泳ぐ道のままにした` };
    const tail = reachedShore ? '' : `。途中で${boatFailWords(lastFail)}ので降りた`;
    return { rowed: true, said: `${sea}を ${rowedM}m ボートで渡った${tail}` };
  } catch (error) {
    if (rowing) { try { bot.chat(`/botboat stop ${name}`); } catch { /* gone */ } }
    // Cut from outside (a reflex, the command's end): out of the boat so the next hand stands on its own feet.
    if (isBoatEntity(bot.vehicle)) { try { bot.chat(`/botboat leave ${name}`); } catch { /* gone */ } }
    throw error;
  } finally {
    bot.removeListener?.('messagestr', listener);
    bot._client?.removeListener?.('set_passengers', onPassengers);
  }
}

/** A boat entity floating within `within` m of the body, the nearest, or null. */
export function floatingBoatNear(bot: any, within: number): any | null {
  const feet = bot.entity?.position;
  if (!feet) return null;
  let best: any = null, bestD = within;
  for (const entity of Object.values(bot.entities ?? {}) as any[]) {
    if (entity === bot.entity || !isBoatEntity(entity) || !entity.position) continue;
    const d = entity.position.distanceTo?.(feet);
    if (typeof d === 'number' && d <= bestD) { best = entity; bestD = d; }
  }
  return best;
}

/** Puts the held boat on the water ahead (toward the goal) and gets in. True when seated. */
async function boardBoat(ctx: StepContext, boat: any, goal: P3): Promise<boolean> {
  const bot = ctx.bot;
  const feet = bot.entity.position;
  const read: ColumnReader = (x, y, z) => { const block = bot.blockAt(new Vec3(x, y, z), false); return block ? String(block.name) : null; };
  // A boat already floating close by (one left from before) is got into rather than another put down.
  const near = Object.values(bot.entities ?? {}).find((entity: any) => entity !== bot.entity && isBoatEntity(entity) && entity.position?.distanceTo?.(feet) < 4);
  let entity: any = near ?? null;
  if (!entity) {
    const len = Math.hypot(goal.x - feet.x, goal.z - feet.z) || 1;
    // The boat (1.375 wide) is refused by the server where it would touch a block: a shore block at the water's level beside the spot (the local trial: the first
    // cell off the bank was refused). A spot with water on all four sides is taken first, then any water within reach.
    let spot: P3 | null = null, loose: P3 | null = null;
    for (const m of [3, 2.5, 3.5, 2, 4]) {
      const x = Math.floor(feet.x + ((goal.x - feet.x) / len) * m), z = Math.floor(feet.z + ((goal.z - feet.z) / len) * m);
      const sample = sampleColumn(read, x, z, Math.floor(feet.y));
      if (sample.kind !== 'water') continue;
      const cell = { x, y: sample.y, z };
      const open = [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => { const side = sampleColumn(read, x + dx, z + dz, Math.floor(feet.y)); return side.kind === 'water' && side.y === sample.y; });
      if (open) { spot = cell; break; }
      loose ??= cell;
    }
    spot ??= loose;
    if (!spot) return false;
    try { await bot.equip(boat, 'hand'); } catch { return false; }
    const aim = { x: spot.x + 0.5, y: spot.y + 0.8, z: spot.z + 0.5 };
    const eye = { x: feet.x, y: feet.y + 1.62, z: feet.z };
    try { await bot.lookAt?.(new Vec3(aim.x, aim.y, aim.z), true); } catch { /* the packet below carries the look */ }
    const look = lookDegrees(eye, aim);
    // Twice: a use the server drops (the local trial: one sent within 3 s of joining, before the server counts the player as loaded) is sent again.
    for (let attempt = 0; attempt < 2 && !entity; attempt++) {
      const spawned = new Promise<any>(resolve => {
        const onSpawn = (e: any) => { if (isBoatEntity(e) && e.position?.distanceTo?.(new Vec3(aim.x, aim.y, aim.z)) < 4) { bot.off?.('entitySpawn', onSpawn); resolve(e); } };
        bot.on('entitySpawn', onSpawn);
        setTimeout(() => { bot.off?.('entitySpawn', onSpawn); resolve(null); }, 2000);
      });
      // The use carries the look (1.21: the server turns the player to the packet's yaw and pitch before it casts the ray), so it is written here with the
      // aim, not through activateItem (which sends 0, 0: a look level to the south).
      try { bot._client.write('use_item', { hand: 0, sequence: 1000 + attempt, rotation: { x: look.yaw, y: look.pitch } }); } catch { return false; }
      entity = await spawned;
    }
    if (!entity) return false;
  }
  for (let tries = 0; tries < 3 && !isBoatEntity(bot.vehicle); tries++) {
    try { bot.mount(entity); } catch { /* try again */ }
    await waitUntil(ctx, () => isBoatEntity(bot.vehicle), 1500, 50);
  }
  return isBoatEntity(bot.vehicle);
}

/**
 * Out of the boat, then the boat struck back into the pack when it is beside the body. The sneak (1.21's way) did not get a mineflayer body off on 1.21.11 in the
 * local trial (nor mineflayer's dismount, an input of jump alone), so the MOD's `/botboat leave <self>` follows it when the body is still seated.
 */
async function getOut(ctx: StepContext, bot: any): Promise<void> {
  const boat = bot.vehicle;
  if (!isBoatEntity(boat)) return;
  // 11/30: the sneak is let go whatever ends the wait (a reflex or the command's end cut it: the key stayed down for the next hand).
  try { bot.setControlState('sneak', true); } catch { /* gone */ }
  try { await waitUntil(ctx, () => !bot.vehicle, 600, 50); } finally { try { bot.setControlState('sneak', false); } catch { /* gone */ } }
  if (bot.vehicle) {
    try { bot.chat(`/botboat leave ${String(bot.username ?? '')}`); } catch { /* gone */ }
    await waitUntil(ctx, () => !bot.vehicle, 2000, 50);
  }
  // Struck it breaks and drops itself as an item (vanilla: each full-strength blow adds 10 to its wobble, which loses 1 a tick, and over 40 it breaks: about 8
  // blows a quarter second apart), then the item is walked to for a moment when it lies within a few metres.
  for (let hit = 0; hit < 12 && boat?.isValid !== false && bot.entities?.[boat.id]; hit++) {
    if (boat.position?.distanceTo?.(bot.entity.position) > 4) break;
    try { await bot.lookAt?.(boat.position, true); bot.attack(boat); } catch { break; }
    await wait(ctx, 250);
  }
  const before = items(bot).filter(item => BOAT_ITEM.test(String(item.name))).length;
  const drop: any = Object.values(bot.entities ?? {}).find((entity: any) => entity?.name === 'item' && entity.position?.distanceTo?.(bot.entity.position) < 5
    && BOAT_ITEM.test(String(entity.getDroppedItem?.()?.name ?? '')));
  if (drop) {
    try {
      await bot.lookAt?.(drop.position, true);
      bot.setControlState('forward', true);
      await waitUntil(ctx, () => items(bot).filter(item => BOAT_ITEM.test(String(item.name))).length > before || !bot.entities?.[drop.id], 1500, 50);
    } finally { try { bot.setControlState('forward', false); } catch { /* gone */ } }
  }
}
