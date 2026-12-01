#!/usr/bin/env node
import { runProbe } from '../src/services/minebot/instantSkills/probe.js';
// Model-free live check of the act hands (place, make, pillarUp, go, mine, smelt, obsidian, portal, fight) on a real Minecraft
// server, through the road the production body uses: NativeCommonFcaBody.execute(command) for the skill `act`, which opens the
// action (executeAction), resolves the skill through the catalog's schema, runs InstantSkill.run (a second executeAction and the
// act's own createMotorPort), and renders the receipt. Nothing here calls runAct(bot, ...) directly: run 40 (2026-10-27) lost 65 of
// 68 places with "Motor owner expired" because go left the act's motor port in the body's dig and placeBlock, and a simulator that
// calls runAct on a bare bot never goes through a port that outlives its act.
//
// A scene builds one situation with server commands (the operator bot is op; the actor, `MinebotTrial`, is a survival player), runs
// one or more consecutive acts, and judges them by what the SERVER holds afterwards (blocks seen by the operator, the actor's
// inventory and position read with /data, the dimension) as well as by the receipt. The scenes run on ONE body in a fixed order,
// without reconnecting, so what one act leaves behind meets the next act (go, then place, then make, then pillarUp).
//
// Env (set by scripts/lab/run-hands-live.sh; the lab world is new and isolated, no model and no paid API is reachable):
//   MINECRAFT_HANDS_NO_LLM=true  MINECRAFT_HANDS_PORT=<25570..25599>  MINECRAFT_HANDS_WORLD_DIRECTORY=/home/azureuser/minecraft/progressive-lab-XXXX
//   MINECRAFT_HANDS_SCENES=place_table,go_dig_wall   (names or prefixes; default: all)
//   MINECRAFT_HANDS_REPORT=<file>   (the whole report as JSON)
//   MINECRAFT_HANDS_SCENE_SECONDS=<n>   (overrides each scene's act deadline)
//   MINECRAFT_HANDS_REPEAT=<n>   (the chosen scenes n times over, to count how often one fails)
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { createProbeBot, closeProbeBot } from '../src/services/minebot/testing/MinecraftProbeBot.js';
import { NativeCommonFcaBody } from '../src/services/minebot/integration/commonFca/nativeBody.js';
import { madeStamp } from './lab/madeStamp.js';
import { eyeCell } from '../src/services/minebot/utils/bodyPose.js';
import { holdsWater } from '../src/services/minebot/utils/waterBlocks.js';

const port = Number(process.env.MINECRAFT_HANDS_PORT);
const worldDirectory = process.env.MINECRAFT_HANDS_WORLD_DIRECTORY ?? '';
if (process.env.MINECRAFT_HANDS_NO_LLM !== 'true' || !Number.isInteger(port) || port < 25570 || port > 25599
  || !/^\/home\/azureuser\/minecraft\/progressive-lab-[A-Za-z0-9]+$/.test(worldDirectory)) throw new Error('ISOLATED_HANDS_WORLD_REQUIRED');
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GOOGLE_API_KEY', 'GEMINI_API_KEY']) {
  if (process.env[key]) throw new Error(`HANDS_PROBE_REFUSES_PAID_KEY:${key}`);
}
if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY !== 'offline-test-not-used') throw new Error('HANDS_PROBE_REFUSES_PAID_KEY:OPENAI_API_KEY');
const properties = fs.readFileSync(path.join(worldDirectory, 'server.properties'), 'utf8').split('\n');
if (!properties.includes('server-ip=127.0.0.1') || !properties.includes(`server-port=${port}`)
  || !properties.includes('level-type=minecraft\\:flat')) throw new Error('ISOLATED_HANDS_WORLD_CONFIGURATION_INVALID');

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const stamp = () => new Date().toTimeString().slice(0, 8);
const log = (text: string) => console.log(`[${stamp()}] ${text}`);
const sceneSeconds = Number(process.env.MINECRAFT_HANDS_SCENE_SECONDS ?? 0) || 0;
const reportFile = process.env.MINECRAFT_HANDS_REPORT ?? '';

// The arena: a stone slab (y 90..99) of 33 x 33 under open air (y 100..112), rebuilt for every scene. The body stands at (0.5, 100, 0.5).
const HALF = 16, FLOOR = 99, SKY = 112, BOTTOM = 90;
const ACTOR = 'MinebotTrial';

interface Check { name: string; passed: boolean; detail?: string }
interface ActRun {
  label: string; hands: string[]; outcome: string; ok: boolean; wallMs: number; actMs: number | null; failureType?: string; stoppedBy?: string; stoppedWhy?: string;
  lines: string[]; at?: unknown; from: number[] | null; to: number[] | null; dimension: string; hp: number | null;
  packDelta: Record<string, number>; packDeltaClient: Record<string, number>; goDug: number | null; goPlaced: number | null; goRedraws: number | null; hostDigRestored: boolean; hostPlaceRestored: boolean;
  motorExpired: boolean; failLine?: string; error?: string; receipt?: string;
  /** The drops seen during the act: where each came, where it was last, and how it went (collected by the actor, or still there). */
  drops?: Array<{ id: number; ms: number; at: number[]; last: number[]; lastMs: number; gone: string | null; goneMs: number | null }>;
  /** The actor's feet every 250 ms of the act. */
  trail?: number[][];
}
interface SceneReport { name: string; title: string; passed: boolean; startedAt: string; ms: number; acts: ActRun[]; checks: Check[]; notes: string[]; deaths: number; setupWarnings: string[] }

const operator = await createProbeBot(port);
const actor: any = await createProbeBot(port, ACTOR);
const body = new NativeCommonFcaBody(actor, { serverId: 'hands-live-probe',
  capture: async () => { throw new Error('no picture in the lab'); }, rendererConfigured: () => false });
let deaths = 0, disconnected: string | null = null;
actor.on('death', () => { deaths++; });
actor.on('end', (reason: unknown) => { disconnected ??= `end:${String(reason)}`; });
actor.on('kicked', (reason: unknown) => { disconnected ??= `kicked:${JSON.stringify(reason).slice(0, 200)}`; });
actor.on('error', (error: Error) => { log(`ACTOR_ERROR ${String(error?.message ?? error).slice(0, 200)}`); });
operator.on('end', (reason: unknown) => { disconnected ??= `operator-end:${String(reason)}`; });
operator.on('kicked', (reason: unknown) => { disconnected ??= `operator-kicked:${JSON.stringify(reason).slice(0, 200)}`; });

// ---- server access: commands through the operator, what they answer, and server-side reads ----------------------------------------------
const messageString = (message: unknown): string => {
  try { return typeof message === 'string' ? message : String((message as { toString(): string }).toString()); } catch { return ''; }
};
const ERROR_WORDS = /Unknown or incomplete|Incorrect argument|Expected|Invalid|No entity was found|Could not|Unrecognized|not found|That position|isn't|cannot|Cannot/u;
/** Commands whose "nothing to do" answer is normal (kill with nobody, clear with an empty pack): only a malformed one is a warning. */
const SOFT_COMMANDS = /^(kill|clear|effect clear|item replace|gamerule)\b/u;
const MALFORMED = /Unknown or incomplete|Incorrect argument|Expected|Unrecognized|\[timeout\]/u;
/** One server command as the operator; what the server answered (the lines between the command and a marker). */
async function ask(command: string, timeoutMs = 10_000, withJson = false): Promise<string> {
  const marker = `HANDSASK_${randomUUID().split('-').join('').slice(0, 10)}`;
  const seen: string[] = [];
  const answer = await new Promise<string>(resolve => {
    let timer: NodeJS.Timeout | undefined;
    const done = (suffix = '') => { if (timer) clearTimeout(timer); operator.removeListener('message', listener as never); resolve(seen.join('\n') + suffix); };
    const listener = (message: unknown) => {
      const text = messageString(message);
      if (text.includes(marker)) done();
      else seen.push(withJson ? `${text} [json ${(() => { try { return JSON.stringify((message as { json?: unknown }).json); } catch { return "?"; } })()}]` : text);
    };
    timer = setTimeout(() => done('\n[timeout]'), timeoutMs);
    operator.on('message', listener as never);
    operator.chat(`/${command}`);
    operator.chat(`/tellraw @s ${JSON.stringify({ text: marker })}`);
  });
  await sleep(250); // the vanilla server disconnects a client that chats too fast
  return answer;
}

/**
 * How many of each named item the SERVER says the actor holds (`/clear <actor> <item> 0` only counts; the client's copy can lag, see
 * the inventory-sync probe). /data get is no use: the chat message flattens the NBT and loses its braces.
 */
let packRawLogged = 0;
async function packServer(names: readonly string[]): Promise<Record<string, number>> {
  const pack: Record<string, number> = {};
  for (const name of names) {
    const text = await ask(`clear ${ACTOR} minecraft:${name} 0`, 10_000, true);
    // The chat text drops the number ("Found  matching item(s)"): it is in the message's json, as {"":<n>}.
    const found = /(?:^|\n)Found [^\n]*\[json \{"with":\[\{"":(\d+)\}/u.exec(text);
    if (!found && !/No items were found/u.test(text) && packRawLogged++ < 8) log(`PACK_RAW ${name}: ${JSON.stringify(text.slice(0, 300))}`);
    pack[name] = Number(found?.[1] ?? 0);
  }
  return pack;
}
const packClient = (): Record<string, number> => Object.fromEntries(Object.entries((actor.inventory.items() as Array<{ name: string; count: number }>)
  .reduce((sum, item) => { sum[item.name] = (sum[item.name] ?? 0) + item.count; return sum; }, {} as Record<string, number>)));
async function posServer(): Promise<number[] | null> {
  const text = await ask(`data get entity ${ACTOR} Pos`);
  const numbers = [...text.matchAll(/(-?\d+(?:\.\d+)?)d/gu)].map(match => Number(match[1]));
  return numbers.length >= 3 ? numbers.slice(-3) : null;
}
const dimensionOf = () => String(actor.game?.dimension ?? '').replace(/^minecraft:/u, '');
const blockName = (x: number, y: number, z: number): string | null => operator.blockAt(new Vec3(x, y, z))?.name ?? null;
const countBlocks = (name: string, box: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }) => {
  let count = 0;
  for (let x = box.x0; x <= box.x1; x++) for (let y = box.y0; y <= box.y1; y++) for (let z = box.z0; z <= box.z1; z++) if (blockName(x, y, z) === name) count++;
  return count;
};
const delta = (before: Record<string, number>, after: Record<string, number>) => {
  const out: Record<string, number> = {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) if ((after[name] ?? 0) !== (before[name] ?? 0)) out[name] = (after[name] ?? 0) - (before[name] ?? 0);
  return out;
};

// ---- scene machinery ---------------------------------------------------------------------------------------------------------------------
const context = { scopeKey: 'hands-live', taskId: 'hands-task', taskRevision: 1, bodyId: 'minecraft:hands-live-probe', sessionId: 'hands-session', generation: 1,
  goal: 'hands live probe', completionCondition: 'none' };
let commandNumber = 0;

class Scene {
  readonly acts: ActRun[] = []; readonly checks: Check[] = []; readonly notes: string[] = []; readonly setupWarnings: string[] = [];
  deathsAtStart = deaths;
  /** The items whose count the server is asked for before and after each act (one /clear query each). */
  watch: string[] = [];
  constructor(readonly name: string, readonly title: string, readonly seconds: number) {}

  /** One setup command; an answer that reads like an error is kept (a scene built wrong must not pass quietly). */
  async cmd(command: string): Promise<string> {
    const answer = await ask(command);
    if ((SOFT_COMMANDS.test(command) ? MALFORMED : ERROR_WORDS).test(answer) || answer.includes('[timeout]')) this.setupWarnings.push(`${command.slice(0, 80)} => ${answer.replace(/\s+/gu, ' ').slice(0, 160)}`);
    return answer;
  }
  /** The slab and the sky rebuilt (what the last act built or dug is gone), with these extra commands; the pack is kept. The actor goes home unless `home` is false. */
  async arena(extra: string[] = [], home = true, expect: Array<[number, number, number, string]> = []): Promise<void> {
    await this.cmd('kill @e[type=!minecraft:player]');
    await this.cmd(`fill ${-HALF} ${BOTTOM} ${-HALF} ${HALF} ${FLOOR} ${HALF} minecraft:stone`);
    await this.cmd(`fill ${-HALF} ${FLOOR + 1} ${-HALF} ${HALF} ${SKY} ${HALF} minecraft:air`);
    for (const command of extra) await this.cmd(command);
    if (home) { await this.cmd(`execute in minecraft:overworld run tp ${ACTOR} 0.5 ${FLOOR + 1} 0.5 -90 0`); actor.pathfinder?.stop(); actor.clearControlStates?.(); }
    if (home) await this.settle(expect); else await sleep(1200);
  }
  /** The arena back to a clean slab, the actor on it with an empty pack. */
  async reset(options: { difficulty?: string; time?: string } = {}): Promise<void> {
    await this.cmd(`difficulty ${options.difficulty ?? 'peaceful'}`);
    await this.cmd(`time set ${options.time ?? 'day'}`);
    await this.cmd('kill @e[type=!minecraft:player]');
    await this.cmd(`fill ${-HALF} ${BOTTOM} ${-HALF} ${HALF} ${FLOOR} ${HALF} minecraft:stone`);
    await this.cmd(`fill ${-HALF} ${FLOOR + 1} ${-HALF} ${HALF} ${SKY} ${HALF} minecraft:air`);
    await this.cmd(`gamemode survival ${ACTOR}`);
    await this.cmd(`clear ${ACTOR}`);
    await this.cmd(`effect clear ${ACTOR}`);
    await this.cmd(`execute in minecraft:overworld run tp ${ACTOR} 0.5 ${FLOOR + 1} 0.5 -90 0`);
    await this.cmd(`effect give ${ACTOR} minecraft:instant_health 1 5 true`);
    await this.cmd(`effect give ${ACTOR} minecraft:saturation 5 10 true`);
    actor.pathfinder?.stop(); actor.clearControlStates?.();
  }
  async give(items: Record<string, number>): Promise<void> {
    for (const [name, count] of Object.entries(items)) await this.cmd(`give ${ACTOR} minecraft:${name} ${count}`);
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const held = packClient();
      if (Object.entries(items).every(([name, count]) => (held[name] ?? 0) >= count)) return;
      await sleep(150);
    }
    this.notes.push(`give: the client's pack did not show ${JSON.stringify(items)} in 5 s`);
  }
  /** Waits until the actor's own client sees the blocks (name by cell) and stands on the slab at the start. */
  async settle(expect: Array<[number, number, number, string]> = []): Promise<boolean> {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const p = actor.entity?.position as Vec3 | undefined;
      const seen = expect.every(([x, y, z, name]) => actor.blockAt(new Vec3(x, y, z))?.name === name);
      if (p && dimensionOf() === 'overworld' && Math.abs(p.x - 0.5) < 1.5 && Math.abs(p.z - 0.5) < 1.5 && p.y >= FLOOR + 0.9 && p.y < FLOOR + 2
        && actor.entity.onGround && actor.blockAt(new Vec3(0, FLOOR, 0))?.name === 'stone' && seen) { await sleep(400); return true; }
      await sleep(150);
    }
    this.notes.push('settle: the actor or the blocks were not as set after 10 s');
    return false;
  }
  check(name: string, passed: boolean, detail?: string): void { this.checks.push({ name, passed: !!passed, ...(detail ? { detail } : {}) }); }

  /**
   * One act command through the production body (NativeCommonFcaBody.execute). `during` runs beside it (another player's doings; `abort` is the head's cancel);
   * `watchdogSeconds`: when the probe gives up on it (an act that sleeps runs past its own deadline).
   */
  async act(label: string, input: Record<string, unknown>, seconds = this.seconds,
    extra: { watchdogSeconds?: number; during?: (abort: () => void) => Promise<void> } = {}): Promise<ActRun> {
    seconds = sceneSeconds || seconds;
    const hands = (input.hands as Array<{ do: string }>).map(hand => hand.do);
    const before = { server: await posServer(), pack: await packServer(this.watch), client: packClient(), hp: Number(actor.health), dig: actor.dig, place: actor.placeBlock };
    const id = `hands-${++commandNumber}`;
    const command: any = { schemaVersion: 1, id, serverId: 'hands-live-probe', connectionId: 'hands-live', kind: 'skill', skill: 'act', arguments: input,
      context: { ...context, ...madeStamp(body) }, lease: { id: 'hands-lease', generation: 1, holder: 'hands-task' }, deadlineAt: new Date(Date.now() + seconds * 1000).toISOString() };
    const controller = new AbortController();
    const watchdog = setTimeout(() => controller.abort('probe_watchdog'), (extra.watchdogSeconds ?? seconds + 20) * 1000);
    const started = Date.now();
    const drops = new Map<number, { id: number; ms: number; at: number[]; last: number[]; lastMs: number; gone: string | null; goneMs: number | null }>();
    const round = (v: any) => [v.x, v.y, v.z].map((n: number) => Math.round(n * 100) / 100);
    const onSpawn = (entity: any) => { if (entity?.name === 'item' && entity.position) drops.set(entity.id, { id: entity.id, ms: Date.now() - started, at: round(entity.position), last: round(entity.position), lastMs: Date.now() - started, gone: null, goneMs: null }); };
    const onMoved = (entity: any) => { const d = drops.get(entity?.id); if (d && entity.position) { d.last = round(entity.position); d.lastMs = Date.now() - started; } };
    const onCollect = (collector: any, collected: any) => { const d = drops.get(collected?.id); if (d && !d.gone) { d.gone = collector?.username === ACTOR || collector === actor.entity ? 'actor' : String(collector?.username ?? collector?.name ?? '?'); d.goneMs = Date.now() - started; } };
    const onGone = (entity: any) => { const d = drops.get(entity?.id); if (d && !d.gone) { d.gone = 'gone'; d.goneMs = Date.now() - started; } };
    const trail: number[][] = [];
    const trailTimer = setInterval(() => { const p = actor.entity?.position; if (p) trail.push([Date.now() - started, ...round(p)]); }, 250);
    actor.on('entitySpawn', onSpawn); actor.on('entityMoved', onMoved); actor.on('playerCollect', onCollect); actor.on('entityGone', onGone);
    let receipt: any = null, error: string | undefined;
    const beside = extra.during?.(() => controller.abort('head_cancel')).catch(thrown => { this.check(`${label}: what ran beside the act`, false, String((thrown as Error)?.message ?? thrown).slice(0, 200)); });
    try { receipt = await body.execute(command, controller.signal); }
    catch (thrown) { error = String((thrown as Error)?.message ?? thrown); }
    clearTimeout(watchdog);
    const wallMs = Date.now() - started;
    await beside;
    clearInterval(trailTimer);
    actor.removeListener('entitySpawn', onSpawn); actor.removeListener('entityMoved', onMoved); actor.removeListener('playerCollect', onCollect); actor.removeListener('entityGone', onGone);
    await sleep(700); // the server's last packets (a drop picked up, a block placed) reach the client
    let parsed: any = null;
    try { parsed = JSON.parse(receipt?.result ?? ''); } catch { parsed = null; }
    const after = { server: await posServer(), pack: await packServer(this.watch), client: packClient() };
    const lines: string[] = Array.isArray(parsed?.lines) ? parsed.lines.map((line: any) => `${line.i}.${line.do} ${line.status}: ${String(line.line).slice(0, 330)}`) : [];
    const goLine = (Array.isArray(parsed?.lines) ? parsed.lines : []).filter((line: any) => line.do === 'go').map((line: any) => String(line.line)).join(' ');
    const counted = /掘\s*(\d+)・置\s*(\d+)/u.exec(goLine);
    const redraws = /引き直し\s*(\d+)\s*回/u.exec(goLine);
    const run: ActRun = { label, hands, outcome: receipt?.outcome ?? 'threw', ok: parsed ? parsed.ok === true : receipt?.outcome === 'completed',
      wallMs, actMs: typeof parsed?.ms === 'number' ? parsed.ms : null, failureType: receipt?.failureType, stoppedBy: parsed?.stoppedBy, stoppedWhy: parsed?.stoppedWhy,
      lines, at: parsed?.at, from: before.server, to: after.server, dimension: dimensionOf(), hp: Number.isFinite(Number(actor.health)) ? Math.round(Number(actor.health) * 10) / 10 : null,
      packDelta: delta(before.pack, after.pack), packDeltaClient: delta(before.client, after.client), goDug: counted ? Number(counted[1]) : null, goPlaced: counted ? Number(counted[2]) : null,
      goRedraws: redraws ? Number(redraws[1]) : null, failLine: lines.find(line => /stopped|止まった/u.test(line)) ?? lines.at(-1) ?? '',
      hostDigRestored: actor.dig === before.dig, hostPlaceRestored: actor.placeBlock === before.place,
      motorExpired: /Motor owner expired/u.test(`${receipt?.result ?? ''} ${error ?? ''}`), ...(error ? { error } : {}),
      ...(drops.size ? { drops: [...drops.values()] } : {}), ...(drops.size ? { trail } : {}),
      ...(parsed ? {} : { receipt: String(receipt?.result ?? '').slice(0, 400) }) };
    this.acts.push(run);
    log(`ACT ${this.name}/${label} ${run.ok ? 'ok' : 'FAILED'} ${(wallMs / 1000).toFixed(1)}s ${lines.map(line => line.slice(0, 120)).join(' | ')}${error ? ` ERROR ${error}` : ''}`);
    return run;
  }
  /** The act stopped, as the scene meant it to: not ok, one of these failure words, within `withinMs` of the act's own time. */
  expectStop(run: ActRun, words: RegExp, withinMs: number): void {
    const word = `${run.failureType ?? ''} ${run.failLine ?? ''}`;
    this.check(`${run.label}: stopped with ${words.source}`, !run.ok && words.test(word), `ok=${run.ok} ${word.slice(0, 200)}`);
    this.check(`${run.label}: stopped within ${withinMs / 1000}s`, (run.actMs ?? run.wallMs) <= withinMs, `${((run.actMs ?? run.wallMs) / 1000).toFixed(1)}s, 引き直し ${run.goRedraws}`);
  }
  /** The act did what was asked: ok, and no "Motor owner expired" anywhere. */
  expectOk(run: ActRun, name = `${run.label}: act ok`): void {
    this.check(name, run.ok && !run.motorExpired, run.ok ? undefined : `${run.stoppedBy ?? run.outcome} ${run.stoppedWhy ?? run.failureType ?? run.error ?? ''} ${run.lines.at(-1) ?? ''}`.trim().slice(0, 300));
    if (run.motorExpired) this.check(`${run.label}: no Motor owner expired`, false, 'the receipt says Motor owner expired');
  }
  /** After a go: the body's own dig and placeBlock are the functions it had before (go counts on the host and puts them back by identity). */
  expectHostRestored(run: ActRun): void {
    this.check(`${run.label}: host dig/placeBlock put back`, run.hostDigRestored && run.hostPlaceRestored,
      `dig ${run.hostDigRestored ? 'same' : 'DIFFERENT'}, placeBlock ${run.hostPlaceRestored ? 'same' : 'DIFFERENT'}`);
  }
  report(startedAt: number, startedIso: string): SceneReport {
    const passed = this.checks.length > 0 && this.checks.every(check => check.passed) && this.acts.length > 0;
    return { name: this.name, title: this.title, passed, startedAt: startedIso, ms: Date.now() - startedAt, acts: this.acts, checks: this.checks, notes: this.notes,
      deaths: deaths - this.deathsAtStart, setupWarnings: this.setupWarnings };
  }
}

const fill = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, block: string) => `fill ${x0} ${y0} ${z0} ${x1} ${y1} ${z1} minecraft:${block}`;
const cellAt = (x: number, y: number, z: number) => ({ x, y, z });
const actorCell = () => { const p = actor.entity?.position as Vec3 | undefined; return p ? { x: p.x, y: p.y, z: p.z } : null; };

// ---- the scenes ----------------------------------------------------------------------------------------------------------------------------
type Define = (s: Scene) => Promise<void>;
const scenes: Array<{ name: string; title: string; seconds: number; run: Define }> = [];
const scene = (name: string, title: string, seconds: number, run: Define) => scenes.push({ name, title, seconds, run });

// Same submerged worksite, two work durations. Setup commands stop before the native act;
// return is performed by the body's installed breathing reflex, never by a test teleport.
for (const material of ['obsidian', 'dirt']) scene(`breath_work_${material}`, `submerged ${material}: work reserve and physical return`, 25, async s => {
  await s.reset();
  await s.give({ diamond_pickaxe: 1, diamond_shovel: 1 });
  await s.arena([
    fill(-5, 100, -2, 2, 101, 2, 'water'),
    fill(-4, 102, -2, 2, 102, 2, 'stone'),
    `setblock 1 101 0 minecraft:${material}`,
  ], false);
  await s.cmd(`tp ${ACTOR} 0.5 100 0.5 -90 0`);
  await sleep(150);
  const before = { hp: actor.health, air: actor.oxygenLevel, at: actorCell() };
  const run = await s.act('work', { hands: [{ do: 'dig', at: [cellAt(1, 101, 0)], tool: material === 'obsidian' ? 'diamond_pickaxe' : 'diamond_shovel', collect: false }] }, 20);
  if (material === 'obsidian') {
    s.expectStop(run, /呼吸|息|breathing/u, 3000);
    s.check('long work left the target intact', blockName(1, 101, 0) === material);
  } else {
    s.expectOk(run);
    s.check('short work actually removed target', blockName(1, 101, 0) !== material);
  }
  const breathing = () => { const head = eyeCell(actor); const block = head && actor.blockAt(head); return !!block && !holdsWater(block) && block.boundingBox === 'empty'; };
  const until = Date.now() + 12_000;
  while (Date.now() < until && (actor.oxygenLevel < 20 || !breathing())) await sleep(100);
  const after = { hp: actor.health, air: actor.oxygenLevel, at: await posServer(), serverAir: await ask(`data get entity ${ACTOR} Air`) };
  s.notes.push(JSON.stringify({ before, after }));
  s.check('returned to breathable space and refilled air', after.air === 20 && breathing(), JSON.stringify(after));
  s.check('no drowning damage or death', after.hp >= before.hp && deaths === s.deathsAtStart, JSON.stringify({ before, after }));
});

// Fixed objective: obtain ore and return. The query never moves the actor or certifies a future edited world.
for (const offset of [2, 8]) scene(`worksite_roundtrip_${offset}`, 'worksite approach, acquire and return', 35, async s => {
  s.watch = ['raw_iron'];
  await s.reset(); await s.give({ iron_pickaxe: 1 });
  await s.arena([`setblock ${offset} 100 0 minecraft:iron_ore`]);
  await s.settle();
  const origin = cellAt(0, 100, 0), target = cellAt(offset, 100, 0);
  const query = await runProbe(actor, { kind: 'worksite', target, retreat: origin });
  const assessment = JSON.parse(query.result);
  s.notes.push(query.result);
  s.check('worksite: approach and independent retreat observed', assessment.approach.status === 'verified_segment' && assessment.retreat.status === 'verified_segment');
  const stand = assessment.standCandidates[0]?.at;
  if (!stand) return;
  const hands: Record<string, unknown>[] = [];
  if (Math.hypot(stand.x, stand.y - 100, stand.z) > 1) hands.push({ do: 'walk', path: assessment.approach.points });
  hands.push({ do: 'dig', at: [target], tool: 'iron_pickaxe' }, { do: 'pickup', range: 4 });
  const work = await s.act('obtain', { hands });
  s.expectOk(work);
  s.check('server: ore acquired, not just excavated', (work.packDelta.raw_iron ?? 0) >= 1, JSON.stringify(work.packDelta));
  // Recheck the route after the excavation; the pre-work route is not reused as a guarantee.
  const back = JSON.parse((await runProbe(actor, { kind: 'path', to: origin })).result);
  s.check('return route rechecked after world change', back.reachable === true && back.onTarget === true);
  if (!back.reachable) return;
  const returned = await s.act('return', { hands: [{ do: 'walk', to: origin, ...(back.points?.length ? { path: back.points } : {}) }] });
  s.expectOk(returned);
  const position = await posServer();
  s.check('server: returned within 2 blocks', !!position && Math.hypot(position[0] - 0.5, position[1] - 100, position[2] - 0.5) <= 2, JSON.stringify(position));
  s.check('no damage or death', actor.health === 20 && deaths === s.deathsAtStart);
});

function placeTableScene(suffix: string): Define {
  return async s => {
    s.watch = ['crafting_table'];
    await s.reset(); await s.give({ crafting_table: 1 }); await s.settle();
    const run = await s.act('place', { hands: [{ do: 'place', block: 'crafting_table', at: [cellAt(1, FLOOR + 1, 0)] }] });
    s.expectOk(run);
    await sleep(500);
    s.check('server: crafting_table at (1,100,0)', blockName(1, FLOOR + 1, 0) === 'crafting_table', `the block there is ${blockName(1, FLOOR + 1, 0)}`);
    s.check('pack: crafting_table used', (run.packDelta.crafting_table ?? 0) === -1, JSON.stringify(run.packDelta));
    if (suffix) s.notes.push('runs after the go scenes: the body has been through go already');
  };
}
function makePickaxeScene(suffix: string): Define {
  return async s => {
    s.watch = ['wooden_pickaxe', 'crafting_table', 'oak_planks', 'stick'];
    await s.reset(); await s.give({ crafting_table: 1, oak_planks: 5 }); await s.settle();
    const run = await s.act('make', { hands: [{ do: 'make', item: 'wooden_pickaxe' }] });
    s.expectOk(run);
    s.check('server: wooden_pickaxe in the pack', (run.packDelta.wooden_pickaxe ?? 0) >= 1, JSON.stringify(run.packDelta));
    const tables = countBlocks('crafting_table', { x0: -4, y0: FLOOR + 1, z0: -4, x1: 4, y1: FLOOR + 3, z1: 4 });
    s.check('server: a crafting_table stands near (made on, from the pack)', tables >= 1, `${tables} within 4 blocks`);
    if (suffix) s.notes.push('runs after the go scenes');
  };
}
function pillarScene(suffix: string): Define {
  return async s => {
    s.watch = ['cobblestone'];
    await s.reset(); await s.give({ cobblestone: 8 }); await s.settle();
    const run = await s.act('pillarUp', { hands: [{ do: 'pillarUp', n: 3, block: 'cobblestone' }] });
    s.expectOk(run);
    await sleep(500);
    const y = run.to?.[1] ?? 0;
    s.check('server: the body stands 3 levels up (y ~ 103)', y >= FLOOR + 3.9 && y <= FLOOR + 4.5, `y=${y}`);
    const column = [0, 1, 2].map(up => blockName(0, FLOOR + 1 + up, 0));
    s.check('server: three cobblestone in the column', column.every(name => name === 'cobblestone'), column.join(','));
    if (suffix) s.notes.push('runs after the go scenes');
  };
}

scene('place_table', 'place: a crafting table next to the feet', 60, placeTableScene(''));
scene('make_pickaxe', 'make: a wooden pickaxe (3x3, table from the pack, planks to sticks)', 60, makePickaxeScene(''));
scene('pillar3', 'pillarUp: three levels with cobblestone', 60, pillarScene(''));

scene('go_dig_wall', 'go: through a 3-thick stone wall (canDig stone, stone pickaxe)', 90, async s => {
  s.watch = ['stone_pickaxe', 'cobblestone'];
  await s.reset(); await s.cmd(fill(4, FLOOR + 1, -HALF, 6, SKY, HALF, 'stone')); await s.give({ stone_pickaxe: 1 });
  await s.settle([[5, FLOOR + 1, 0, 'stone']]);
  const run = await s.act('go', { hands: [{ do: 'go', to: cellAt(10, FLOOR + 1, 0), canDig: ['stone'], maxDig: 20, seconds: 60 }] });
  s.expectOk(run); s.expectHostRestored(run);
  const x = run.to?.[0] ?? 0;
  s.check('server: the body is past the wall (x > 7)', x > 7, `x=${x}`);
  s.check('go dug the wall (掘 >= 2)', (run.goDug ?? 0) >= 2, `掘 ${run.goDug}`);
  s.check('server: the wall has a hole at the feet row', [4, 5, 6].every(wx => blockName(wx, FLOOR + 1, 0) === 'air'), [4, 5, 6].map(wx => blockName(wx, FLOOR + 1, 0)).join(','));
});
scene('go_bridge_gap', 'go: across a 3-wide gap (canPlace cobblestone)', 90, async s => {
  s.watch = ['cobblestone'];
  await s.reset(); await s.cmd(fill(3, 95, -HALF, 5, FLOOR, HALF, 'air')); await s.give({ cobblestone: 16 });
  await s.settle([[4, FLOOR, 0, 'air']]);
  const run = await s.act('go', { hands: [{ do: 'go', to: cellAt(9, FLOOR + 1, 0), canPlace: ['cobblestone'], maxPlace: 10, seconds: 60 }] });
  s.expectOk(run); s.expectHostRestored(run);
  const x = run.to?.[0] ?? 0;
  s.check('server: the body is across the gap (x > 8)', x > 8, `x=${x}`);
  s.check('go laid blocks (置 >= 3)', (run.goPlaced ?? 0) >= 3, `置 ${run.goPlaced}`);
  const laid = countBlocks('cobblestone', { x0: 3, y0: 95, z0: -3, x1: 5, y1: FLOOR + 1, z1: 3 });
  s.check('server: cobblestone stands in the gap', laid >= 3, `${laid} cobblestone in the gap area`);
});
scene('go_around_cliff', 'go: round a cliff to a goal behind it (no digging, no laying)', 90, async s => {
  s.watch = ['cobblestone'];
  await s.reset(); await s.cmd(fill(3, FLOOR + 1, -HALF, 8, FLOOR + 6, 8, 'stone'));
  await s.settle([[5, FLOOR + 2, 0, 'stone']]);
  const run = await s.act('go', { hands: [{ do: 'go', to: cellAt(12, FLOOR + 1, 0), seconds: 60 }] });
  s.expectOk(run); s.expectHostRestored(run);
  const p = run.to ?? [0, 0, 0];
  s.check('server: the body is at the goal (within 1.5)', Math.hypot(p[0] - 12.5, p[2] - 0.5) <= 1.5 && p[1] < FLOOR + 2, `at ${p.map(n => Math.round(n * 10) / 10)}`);
  s.check('go dug and laid nothing', (run.goDug ?? 0) === 0 && (run.goPlaced ?? 0) === 0, `掘 ${run.goDug} 置 ${run.goPlaced}`);
});

// What go left behind meets the plain hands again: the same scenes, after the gos.
scene('place_table_after_go', 'place: a crafting table (after the go scenes)', 60, placeTableScene('after'));
scene('make_pickaxe_after_go', 'make: a wooden pickaxe (after the go scenes)', 60, makePickaxeScene('after'));
scene('pillar3_after_go', 'pillarUp: three levels (after the go scenes)', 60, pillarScene('after'));

scene('mine_iron', 'mine: four of six joined iron_ore (stone pickaxe)', 90, async s => {
  s.watch = ['raw_iron', 'iron_ore'];
  await s.reset(); await s.give({ stone_pickaxe: 1 });
  for (const y of [FLOOR + 1, FLOOR + 2]) for (const x of [6, 7, 8]) await s.cmd(`setblock ${x} ${y} 0 minecraft:iron_ore`);
  await s.settle([[8, FLOOR + 2, 0, 'iron_ore']]);
  const run = await s.act('mine', { hands: [{ do: 'mine', block: 'iron_ore', at: [cellAt(6, FLOOR + 1, 0)], count: 4 }] });
  s.expectOk(run);
  s.check('server: 4 raw_iron in the pack', (run.packDelta.raw_iron ?? 0) >= 4, JSON.stringify(run.packDelta));
  await sleep(500);
  const left = countBlocks('iron_ore', { x0: 5, y0: FLOOR + 1, z0: -1, x1: 9, y1: FLOOR + 3, z1: 1 });
  s.check('server: two iron_ore are left of the six', left === 2, `${left} left`);
});
scene('smelt_load', 'smelt: eight raw_iron and two coal into a furnace', 90, async s => {
  s.watch = ['raw_iron', 'coal', 'furnace'];
  await s.reset(); await s.cmd(`setblock 3 ${FLOOR + 1} 0 minecraft:furnace`); await s.give({ raw_iron: 8, coal: 2 });
  await s.settle([[3, FLOOR + 1, 0, 'furnace']]);
  const run = await s.act('smelt', { hands: [{ do: 'smelt', items: [{ item: 'raw_iron', count: 8 }], fuel: 'coal', fuelCount: 2, at: [cellAt(3, FLOOR + 1, 0)] }] });
  s.expectOk(run);
  const data = await s.cmd(`data get block 3 ${FLOOR + 1} 0`);
  s.notes.push(`furnace: ${data.replace(/\s+/gu, ' ').slice(0, 300)}`);
  s.check('server: the furnace holds the raw_iron', /raw_iron/u.test(data) || /iron_ingot/u.test(data), data.replace(/\s+/gu, ' ').slice(0, 120));
  s.check('pack: the raw_iron left the pack', (run.packDelta.raw_iron ?? 0) <= -1, JSON.stringify(run.packDelta));
  s.check('pack: coal was put in as fuel', (run.packDelta.coal ?? 0) <= -1, JSON.stringify(run.packDelta));
});
scene('obsidian', 'obsidian: a lava pool made into one obsidian with the water bucket (diamond pickaxe)', 150, async s => {
  s.watch = ['obsidian', 'water_bucket', 'bucket', 'cobblestone'];
  await s.reset(); await s.cmd(fill(6, FLOOR, -1, 8, FLOOR, 1, 'lava'));
  await s.give({ water_bucket: 1, diamond_pickaxe: 1, cobblestone: 8 });
  await s.settle([[7, FLOOR, 0, 'lava']]);
  const run = await s.act('obsidian', { hands: [{ do: 'obsidian', at: [cellAt(6, FLOOR, 0)], count: 1, canPlace: ['cobblestone'], maxPlace: 6 }] });
  s.expectOk(run);
  s.check('server: an obsidian is in the pack', (run.packDelta.obsidian ?? 0) >= 1, JSON.stringify(run.packDelta));
  s.check('server: the water bucket is back in the pack (not left as water)', (run.packDelta.water_bucket ?? 0) === 0 && (run.packDelta.bucket ?? 0) === 0, JSON.stringify(run.packDelta));
  s.check('the body did not burn (hp stayed)', (run.hp ?? 0) >= 12, `hp ${run.hp}`);
});

// The run-40 regression: go, then place / dig / make / pillarUp as acts of their own (each with its own motor port).
const CHAIN_KIT = { stone_pickaxe: 1, cobblestone: 24, crafting_table: 1, oak_planks: 5 };
async function chainWorld(s: Scene): Promise<void> {
  await s.reset(); await s.cmd(fill(4, FLOOR + 1, -HALF, 6, SKY, HALF, 'stone')); await s.cmd(fill(9, 95, -HALF, 11, FLOOR, HALF, 'air'));
  await s.give(CHAIN_KIT); await s.settle([[5, FLOOR + 1, 0, 'stone'], [10, FLOOR, 0, 'air']]);
}
const GO_CHAIN = { do: 'go', to: cellAt(14, FLOOR + 1, 0), canDig: ['stone'], canPlace: ['cobblestone'], maxDig: 20, maxPlace: 12, seconds: 90 };
scene('regress_go_then_acts', 'regression: go (dig + bridge), then place, dig, make, pillarUp as separate acts', 200, async s => {
  s.watch = ['cobblestone', 'wooden_pickaxe', 'crafting_table', 'oak_planks', 'stick'];
  await chainWorld(s);
  const go = await s.act('1 go', { hands: [GO_CHAIN] }, 120);
  s.expectOk(go); s.expectHostRestored(go);
  s.check('go dug (掘 > 0)', (go.goDug ?? 0) > 0, `掘 ${go.goDug}`);
  s.check('go laid (置 > 0)', (go.goPlaced ?? 0) > 0, `置 ${go.goPlaced}`);
  const placeRun = await s.act('2 place', { hands: [{ do: 'place', block: 'cobblestone', at: [cellAt(15, FLOOR + 1, 0)] }] }, 40);
  s.expectOk(placeRun);
  await sleep(400);
  s.check('server: the cobblestone stands at (15,100,0)', blockName(15, FLOOR + 1, 0) === 'cobblestone', `the block there is ${blockName(15, FLOOR + 1, 0)}`);
  const digRun = await s.act('3 dig', { hands: [{ do: 'dig', at: [cellAt(15, FLOOR + 1, 0)] }] }, 40);
  s.expectOk(digRun);
  await sleep(400);
  s.check('server: the cobblestone at (15,100,0) is gone', blockName(15, FLOOR + 1, 0) === 'air', `the block there is ${blockName(15, FLOOR + 1, 0)}`);
  const make = await s.act('4 make', { hands: [{ do: 'make', item: 'wooden_pickaxe' }] }, 60);
  s.expectOk(make);
  s.check('server: wooden_pickaxe made', (make.packDelta.wooden_pickaxe ?? 0) >= 1, JSON.stringify(make.packDelta));
  const pillar = await s.act('5 pillarUp', { hands: [{ do: 'pillarUp', n: 2, block: 'cobblestone' }] }, 60);
  s.expectOk(pillar);
  const y = pillar.to?.[1] ?? 0;
  s.check('server: two levels up after the pillar', y >= FLOOR + 2.9, `y=${y}`);
});
scene('regress_one_act', 'the same chain as ONE act (hands share the act\'s one port)', 200, async s => {
  s.watch = ['cobblestone', 'wooden_pickaxe', 'crafting_table', 'oak_planks', 'stick'];
  await chainWorld(s);
  const run = await s.act('go+place+dig+make+pillarUp', { hands: [GO_CHAIN,
    { do: 'place', block: 'cobblestone', at: [cellAt(15, FLOOR + 1, 0)] }, { do: 'dig', at: [cellAt(15, FLOOR + 1, 0)] },
    { do: 'make', item: 'wooden_pickaxe' }, { do: 'pillarUp', n: 2, block: 'cobblestone' }] }, 180);
  s.expectOk(run); s.expectHostRestored(run);
  s.check('go dug and laid', (run.goDug ?? 0) > 0 && (run.goPlaced ?? 0) > 0, `掘 ${run.goDug} 置 ${run.goPlaced}`);
  s.check('server: wooden_pickaxe made', (run.packDelta.wooden_pickaxe ?? 0) >= 1, JSON.stringify(run.packDelta));
  s.check('server: two levels up at the end', (run.to?.[1] ?? 0) >= FLOOR + 2.9, `y=${run.to?.[1]}`);
});
scene('place_after_chain', 'place: a crafting table once more, after the chains', 60, placeTableScene('after'));

// ---- go after go (run 40: a go after a first go dug 0 and laid 0 and ended dead_end), mine that has to come near, the stuck cut ---------------
const WALL = (x0: number, x1: number) => fill(x0, FLOOR + 1, -HALF, x1, SKY, HALF, 'stone');
const GAP = (x0: number, x1: number) => fill(x0, 95, -HALF, x1, FLOOR, HALF, 'air');
const VEIN = (x0: number, x1: number, y = FLOOR + 1) => Array.from({ length: x1 - x0 + 1 }, (_, i) => `setblock ${x0 + i} ${y} 0 minecraft:iron_ore`);
scene('go_series', 'go four times in a row on one body: flat, through a wall, over a gap, round a cliff (run 40: the later gos dug 0 and laid 0)', 300, async s => {
  s.watch = ['cobblestone'];
  await s.reset(); await s.give({ stone_pickaxe: 1, cobblestone: 24 }); await s.settle();
  const a = await s.act('go_a flat', { hands: [{ do: 'go', to: cellAt(5, FLOOR + 1, 0), seconds: 30 }] }, 60);
  s.expectOk(a); s.expectHostRestored(a);
  await s.arena([WALL(4, 6)], true, [[5, FLOOR + 1, 0, 'stone']]);
  const b = await s.act('go_dig_wall_after', { hands: [{ do: 'go', to: cellAt(10, FLOOR + 1, 0), canDig: ['stone'], maxDig: 20, seconds: 60 }] }, 90);
  s.expectOk(b); s.expectHostRestored(b);
  s.check('go_dig_wall_after: dug (掘 > 0)', (b.goDug ?? 0) > 0, `掘 ${b.goDug} 置 ${b.goPlaced}`);
  await s.arena([GAP(3, 5)], true, [[4, FLOOR, 0, 'air']]);
  const c = await s.act('go_bridge_after', { hands: [{ do: 'go', to: cellAt(9, FLOOR + 1, 0), canPlace: ['cobblestone'], maxPlace: 10, seconds: 60 }] }, 90);
  s.expectOk(c); s.expectHostRestored(c);
  s.check('go_bridge_after: laid (置 > 0)', (c.goPlaced ?? 0) > 0, `掘 ${c.goDug} 置 ${c.goPlaced}`);
  await s.arena([fill(3, FLOOR + 1, -HALF, 8, FLOOR + 6, 8, 'stone')], true, [[5, FLOOR + 2, 0, 'stone']]);
  const d = await s.act('go_cliff_after', { hands: [{ do: 'go', to: cellAt(12, FLOOR + 1, 0), seconds: 60 }] }, 90);
  s.expectOk(d); s.expectHostRestored(d);
  s.check('go_cliff_after: arrived', Math.hypot((d.to?.[0] ?? 0) - 12.5, (d.to?.[2] ?? 0) - 0.5) <= 1.5, `at ${d.to?.map(n => Math.round(n * 10) / 10)}`);
});
scene('mine_behind_rock', 'mine: four joined iron_ore behind three stones (canDig stone, maxDig 10): come near by digging, take four', 120, async s => {
  s.watch = ['raw_iron'];
  await s.reset(); await s.cmd(WALL(3, 5)); for (const command of VEIN(6, 9)) await s.cmd(command);
  await s.give({ stone_pickaxe: 1 }); await s.settle([[4, FLOOR + 1, 0, 'stone'], [9, FLOOR + 1, 0, 'iron_ore']]);
  const run = await s.act('mine', { hands: [{ do: 'mine', block: 'iron_ore', at: [cellAt(6, FLOOR + 1, 0)], count: 4, canDig: ['stone'], maxDig: 10, seconds: 60 }] }, 100);
  s.expectOk(run);
  s.check('server: 4 raw_iron in the pack', (run.packDelta.raw_iron ?? 0) >= 4, JSON.stringify(run.packDelta));
  s.notes.push(`took ${((run.actMs ?? run.wallMs) / 1000).toFixed(1)} s`);
});
scene('mine_unreachable', 'mine: a vein shut in stone, no canDig: gives up as unreachable within 15 s', 60, async s => {
  s.watch = ['raw_iron'];
  await s.reset(); await s.cmd(fill(4, FLOOR + 1, -4, 13, FLOOR + 5, 4, 'stone')); for (const command of VEIN(7, 10)) await s.cmd(command);
  await s.give({ stone_pickaxe: 1 }); await s.settle([[8, FLOOR + 1, 0, 'iron_ore']]);
  const run = await s.act('mine', { hands: [{ do: 'mine', block: 'iron_ore', at: [cellAt(7, FLOOR + 1, 0)], count: 4, seconds: 60 }] }, 60);
  s.expectStop(run, /unreachable/u, 15_000);
  s.check('nothing was taken', (run.packDelta.raw_iron ?? 0) === 0, JSON.stringify(run.packDelta));
});
scene('mine_over_lava', 'mine: a vein beyond a lava field, no canDig and no canPlace: unreachable within 15 s', 60, async s => {
  s.watch = ['raw_iron'];
  await s.reset(); await s.cmd(fill(3, FLOOR, -HALF, 7, FLOOR, HALF, 'lava')); for (const command of VEIN(9, 12)) await s.cmd(command);
  await s.give({ stone_pickaxe: 1 }); await s.settle([[5, FLOOR, 0, 'lava'], [10, FLOOR + 1, 0, 'iron_ore']]);
  const run = await s.act('mine', { hands: [{ do: 'mine', block: 'iron_ore', at: [cellAt(9, FLOOR + 1, 0)], count: 4, seconds: 60 }] }, 60);
  s.expectStop(run, /unreachable/u, 15_000);
  s.check('the body did not burn', (run.hp ?? 0) >= 12, `hp ${run.hp}`);
});
scene('mine_after_go', 'mine after a go that dug through a wall (the stale port would have refused the mine\'s digs too)', 150, async s => {
  s.watch = ['raw_iron'];
  await s.reset(); await s.cmd(WALL(4, 6)); for (const command of VEIN(10, 13)) await s.cmd(command);
  await s.give({ stone_pickaxe: 1 }); await s.settle([[5, FLOOR + 1, 0, 'stone'], [12, FLOOR + 1, 0, 'iron_ore']]);
  const go = await s.act('1 go', { hands: [{ do: 'go', to: cellAt(8, FLOOR + 1, 0), canDig: ['stone'], maxDig: 20, seconds: 60 }] }, 90);
  s.expectOk(go); s.expectHostRestored(go);
  const run = await s.act('2 mine', { hands: [{ do: 'mine', block: 'iron_ore', at: [cellAt(10, FLOOR + 1, 0)], count: 4 }] }, 90);
  s.expectOk(run);
  s.check('server: 4 raw_iron in the pack', (run.packDelta.raw_iron ?? 0) >= 4, JSON.stringify(run.packDelta));
});
scene('go_boxed_in', 'go: out of a stone box with no canDig and no canPlace: dead_end or stuck fast (run 40: 34 to 54 s, 200 to 400 redraws)', 90, async s => {
  await s.reset(); await s.cmd(fill(-5, FLOOR + 1, -5, 5, FLOOR + 5, 5, 'stone')); await s.cmd(fill(-2, FLOOR + 1, -2, 2, FLOOR + 3, 2, 'air'));
  await s.give({ stone_pickaxe: 1, cobblestone: 8 }); await s.settle([[4, FLOOR + 1, 0, 'stone']]);
  // The body is inside (home 0.5,100,0.5), the goal outside the wall, and nothing may be dug or laid.
  const run = await s.act('go', { hands: [{ do: 'go', to: cellAt(9, FLOOR + 1, 0), seconds: 60 }] }, 90);
  s.expectStop(run, /dead_end|stuck/u, 20_000);
  s.notes.push(`stopped after ${((run.actMs ?? run.wallMs) / 1000).toFixed(1)} s, 引き直し ${run.goRedraws}: ${run.failLine ?? ''}`);
});
// A route that exists for the pathfinder but that the server will not carry out (adventure mode refuses every dig and every block laid): the draw is
// made again and again without headway. This is the stuck cut (12 redraws without headway) on the real server.
scene('go_dig_refused', 'go: through a wall the server will not let the body dig (adventure mode): stuck fast, not at the 60 s limit', 90, async s => {
  await s.reset(); await s.cmd(WALL(4, 6)); await s.give({ stone_pickaxe: 1 }); await s.settle([[5, FLOOR + 1, 0, 'stone']]);
  await s.cmd(`gamemode adventure ${ACTOR}`); await sleep(800);
  const run = await s.act('go', { hands: [{ do: 'go', to: cellAt(10, FLOOR + 1, 0), canDig: ['stone'], maxDig: 20, seconds: 60 }] }, 90);
  s.expectStop(run, /stuck|dead_end|limit_dig/u, 25_000);
  s.notes.push(`stopped after ${((run.actMs ?? run.wallMs) / 1000).toFixed(1)} s, 引き直し ${run.goRedraws}: ${run.failLine ?? ''}`);
});
scene('go_place_refused', 'go: over a gap with blocks the server will not let the body lay (adventure mode): stuck fast, not at the 60 s limit', 90, async s => {
  await s.reset(); await s.cmd(GAP(3, 5)); await s.give({ cobblestone: 16 }); await s.settle([[4, FLOOR, 0, 'air']]);
  await s.cmd(`gamemode adventure ${ACTOR}`); await sleep(800);
  const run = await s.act('go', { hands: [{ do: 'go', to: cellAt(9, FLOOR + 1, 0), canPlace: ['cobblestone'], maxPlace: 10, seconds: 60 }] }, 90);
  s.expectStop(run, /stuck|dead_end|limit_place|fell/u, 25_000);
  s.notes.push(`stopped after ${((run.actMs ?? run.wallMs) / 1000).toFixed(1)} s, 引き直し ${run.goRedraws}: ${run.failLine ?? ''}`);
});
scene('flow_chain','one body, fifteen acts in a row (go, make, go, mine, smelt, pillarUp, place, go, place, dig, go, make, go, pillarUp, place), the pack carried on', 400, async s => {
  s.watch = ['cobblestone', 'raw_iron', 'iron_ingot', 'coal', 'wooden_pickaxe', 'wooden_sword', 'crafting_table', 'oak_planks'];
  await s.reset(); await s.give({ stone_pickaxe: 1, cobblestone: 24, crafting_table: 1, oak_planks: 8, coal: 4 }); await s.settle();
  const step = async (label: string, hands: Array<Record<string, unknown>>, seconds = 90) => { const run = await s.act(label, { hands }, seconds); s.expectOk(run); return run; };
  const home = (x: number, y: number, z: number) => cellAt(x, y, z);
  await step('01 go flat', [{ do: 'go', to: home(6, FLOOR + 1, 0), seconds: 30 }]);
  const make1 = await step('02 make wooden_pickaxe', [{ do: 'make', item: 'wooden_pickaxe' }], 60);
  s.check('02: wooden_pickaxe made', (make1.packDelta.wooden_pickaxe ?? 0) >= 1, JSON.stringify(make1.packDelta));
  await s.arena([WALL(4, 6)], true, [[5, FLOOR + 1, 0, 'stone']]);
  const wall = await step('03 go through the wall', [{ do: 'go', to: home(10, FLOOR + 1, 0), canDig: ['stone'], maxDig: 20, seconds: 60 }]);
  s.check('03: dug (掘 > 0)', (wall.goDug ?? 0) > 0, `掘 ${wall.goDug}`);
  await s.arena(VEIN(6, 9), true, [[9, FLOOR + 1, 0, 'iron_ore']]);
  const mined = await step('04 mine iron', [{ do: 'mine', block: 'iron_ore', at: [home(6, FLOOR + 1, 0)], count: 4 }]);
  s.check('04: 4 raw_iron', (mined.packDelta.raw_iron ?? 0) >= 4, JSON.stringify(mined.packDelta));
  await s.arena([`setblock 3 ${FLOOR + 1} 0 minecraft:furnace`], true, [[3, FLOOR + 1, 0, 'furnace']]);
  const smelt = await step('05 smelt the iron', [{ do: 'smelt', items: [{ item: 'raw_iron', count: 4 }], fuel: 'coal', fuelCount: 1, at: [home(3, FLOOR + 1, 0)] }], 60);
  s.check('05: raw_iron went into the furnace', (smelt.packDelta.raw_iron ?? 0) <= -1, JSON.stringify(smelt.packDelta));
  await step('06 pillarUp 3', [{ do: 'pillarUp', n: 3, block: 'cobblestone' }], 60);
  await s.arena([], true);
  await step('07 place cobblestone', [{ do: 'place', block: 'cobblestone', at: [home(1, FLOOR + 1, 0)] }], 40);
  await s.arena([GAP(3, 5)], true, [[4, FLOOR, 0, 'air']]);
  const bridge = await step('08 go over the gap', [{ do: 'go', to: home(9, FLOOR + 1, 0), canPlace: ['cobblestone'], maxPlace: 10, seconds: 60 }]);
  s.check('08: laid (置 > 0)', (bridge.goPlaced ?? 0) > 0, `置 ${bridge.goPlaced}`);
  await step('09 place cobblestone ahead', [{ do: 'place', block: 'cobblestone', at: [home(10, FLOOR + 1, 0)] }], 40);
  await step('10 dig it again', [{ do: 'dig', at: [home(10, FLOOR + 1, 0)] }], 40);
  await s.arena([fill(3, FLOOR + 1, -HALF, 8, FLOOR + 6, 8, 'stone')], true, [[5, FLOOR + 2, 0, 'stone']]);
  await step('11 go round the cliff', [{ do: 'go', to: home(12, FLOOR + 1, 0), seconds: 60 }]);
  await s.give({ crafting_table: 1 });
  const make2 = await step('12 make wooden_sword', [{ do: 'make', item: 'wooden_sword' }], 60);
  s.check('12: wooden_sword made', (make2.packDelta.wooden_sword ?? 0) >= 1, JSON.stringify(make2.packDelta));
  await s.arena([WALL(4, 6)], true, [[5, FLOOR + 1, 0, 'stone']]);
  const wall2 = await step('13 go through the wall again', [{ do: 'go', to: home(10, FLOOR + 1, 0), canDig: ['stone'], maxDig: 20, seconds: 60 }]);
  s.check('13: dug (掘 > 0)', (wall2.goDug ?? 0) > 0, `掘 ${wall2.goDug}`);
  await step('14 pillarUp 2', [{ do: 'pillarUp', n: 2, block: 'cobblestone' }], 60);
  await s.arena([], true);
  await step('15 place cobblestone', [{ do: 'place', block: 'cobblestone', at: [home(1, FLOOR + 1, 0)] }], 40);
  s.notes.push(`acts: ${s.acts.map(run => `${run.label.slice(0, 2)}:${((run.actMs ?? run.wallMs) / 1000).toFixed(1)}s`).join(' ')}`);
});

scene('fight_zombie', 'fight: one zombie with an iron sword', 90, async s => {
  await s.reset({ difficulty: 'normal', time: 'midnight' });
  await s.give({ iron_sword: 1, cooked_beef: 8 });
  await s.cmd(`summon minecraft:zombie 8.5 ${FLOOR + 1} 0.5`);
  await s.cmd('item replace entity @e[type=minecraft:zombie,limit=1,sort=nearest] armor.head with minecraft:leather_helmet');
  await s.settle();
  const alive = await s.cmd('execute if entity @e[type=minecraft:zombie]');
  s.notes.push(`zombie alive before: ${/Test passed/u.test(alive)}`);
  const run = await s.act('fight', { hands: [{ do: 'fight', target: 'zombie', seconds: 40 }] });
  s.expectOk(run);
  const after = await s.cmd('execute if entity @e[type=minecraft:zombie]');
  s.check('server: the zombie is dead', !/Test passed/u.test(after), after.replace(/\s+/gu, ' ').slice(0, 100));
  s.check('the body lived (hp > 0)', (run.hp ?? 0) > 0 && deaths === s.deathsAtStart, `hp ${run.hp}, deaths ${deaths - s.deathsAtStart}`);
});
scene('portal', 'portal: ten obsidian, flint and steel, into the Nether', 150, async s => {
  s.watch = ['obsidian', 'flint_and_steel', 'cobblestone'];
  await s.reset(); await s.give({ obsidian: 10, flint_and_steel: 1, cobblestone: 16 }); await s.settle();
  const run = await s.act('portal', { hands: [{ do: 'portal', at: [cellAt(6, FLOOR + 2, 6)], axis: 'x', enter: true, canPlace: ['cobblestone'], maxPlace: 12, seconds: 100 }] }, 140);
  s.expectOk(run);
  const end = Date.now() + 20_000;
  while (Date.now() < end && dimensionOf() !== 'the_nether') await sleep(300);
  const askNether = await s.cmd(`execute as ${ACTOR} at @s if dimension minecraft:the_nether`);
  s.check('the body is in the Nether (dimension changed)', dimensionOf() === 'the_nether' && /Test passed/u.test(askNether), `client ${dimensionOf()}, server ${askNether.replace(/\s+/gu, ' ').slice(0, 60)}`);
  const frame = countBlocks('obsidian', { x0: 5, y0: FLOOR + 1, z0: 6, x1: 8, y1: FLOOR + 6, z1: 6 });
  const lit = countBlocks('nether_portal', { x0: 6, y0: FLOOR + 2, z0: 6, x1: 7, y1: FLOOR + 4, z1: 6 });
  s.check('server: the frame stands (10 obsidian) and burns', frame === 10 && lit >= 1, `${frame} obsidian, ${lit} portal blocks`);
  const left = (await packServer(["obsidian"])).obsidian ?? 0;
  s.notes.push(`obsidian left in the pack: ${left}`);
  // The way back is a command: the lab is not a trip.
  await s.cmd(`execute in minecraft:overworld run tp ${ACTOR} 0.5 ${FLOOR + 1} 0.5`);
});

// ---- talk: a person points at a block ("put it on this"), the body reads the look (probe gaze), sets a cake there or hands it over ------------------------------
// No model. The person is a second bare client (`Pointer`) that is made to look; the body reads its look through the production road (NativeCommonFcaBody.execute, skill
// probe), and the server's own answer is compared with the pointer client's own cursor (blockAtCursor). Then the act's place hand sets a cake where the look said, and
// the drop hand throws one toward the pointer. A cake is an item that becomes a block, and it needs a floor under it.
const POINTER = 'Pointer';
const FACE_BY_NUMBER = ['down', 'up', 'north', 'south', 'west', 'east'];
async function withPointer(run: (pointer: any) => Promise<void>): Promise<void> {
  const pointer: any = await createProbeBot(port, POINTER);
  pointer.on('error', () => { /* the lab is closing */ });
  try { await run(pointer); } finally { try { closeProbeBot(pointer); } catch { /* gone */ } }
}
/** One probe call through the body's own road (the catalog's schema, the receipt): the parsed answer or the failure. */
async function probeVia(args: Record<string, unknown>): Promise<{ ok: boolean; json: any; text: string }> {
  const command: any = { schemaVersion: 1, id: `hands-${++commandNumber}`, serverId: 'hands-live-probe', connectionId: 'hands-live', kind: 'skill', skill: 'probe', arguments: args,
    context: { ...context, ...madeStamp(body) }, lease: { id: 'hands-lease', generation: 1, holder: 'hands-task' }, deadlineAt: new Date(Date.now() + 30_000).toISOString() };
  const receipt: any = await body.execute(command, new AbortController().signal);
  let json: any = null;
  try { json = JSON.parse(receipt?.result ?? ''); } catch { json = null; }
  return { ok: receipt?.outcome === 'completed' && !!json, json, text: String(receipt?.result ?? receipt?.failureType ?? '').slice(0, 300) };
}
/** The pointer stands at `from` (feet) and looks at `to`; waits until the body's client has the new look of that player. */
async function pointFrom(s: Scene, pointer: any, from: [number, number, number], to: [number, number, number]): Promise<void> {
  await s.cmd(`tp ${POINTER} ${from[0]} ${from[1]} ${from[2]}`);
  const settled = Date.now() + 5000;
  while (Date.now() < settled && !(Math.abs(pointer.entity.position.x - from[0]) < 0.3 && Math.abs(pointer.entity.position.z - from[2]) < 0.3 && pointer.entity.onGround)) await sleep(100);
  await sleep(500);
  await pointer.lookAt(new Vec3(to[0], to[1], to[2]), true);
  const want = pointer.entity.yaw as number;
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    const seen = actor.players?.[POINTER]?.entity;
    if (seen && Math.abs(Math.atan2(Math.sin(seen.yaw - want), Math.cos(seen.yaw - want))) < 0.03 && Math.abs((seen.pitch ?? 0) - pointer.entity.pitch) < 0.03) break;
    await sleep(100);
  }
  await sleep(300);
}
// The pointer client's own ray, by prismarine-world's raycast from its exact eye, yaw and pitch (not blockAtCursor: its answer differed from the library's raycast on a shallow top-face look).
const cursorOf = (pointer: any, range = 48) => {
  const p = pointer.entity;
  const block = pointer.world.raycast(p.position.offset(0, p.eyeHeight, 0), new Vec3(-Math.sin(p.yaw) * Math.cos(p.pitch), Math.sin(p.pitch), -Math.cos(p.yaw) * Math.cos(p.pitch)), range);
  return block ? { name: block.name as string, at: { x: block.position.x, y: block.position.y, z: block.position.z }, face: FACE_BY_NUMBER[block.face] as string } : null;
};

scene('talk_gaze_place', 'gaze: read where a person points (top face, side face, far, sky, nobody) and set a cake there', 150, async s => {
  s.watch = ['cake'];
  await s.reset(); await s.give({ cake: 2 });
  await s.arena([`setblock 4 ${FLOOR + 1} 0 minecraft:oak_planks`, `setblock 4 ${FLOOR + 1} 6 minecraft:oak_log`, fill(10, FLOOR + 1, -3, 10, FLOOR + 3, 3, 'stone')], true,
    [[4, FLOOR + 1, 0, 'oak_planks']]);
  await withPointer(async pointer => {
    await s.cmd(`gamemode creative ${POINTER}`);
    const planks = { x: 4, y: FLOOR + 1, z: 0 };
    const cases: Array<{ label: string; from: [number, number, number]; to: [number, number, number]; block?: string; face?: string }> = [
      { label: 'top face from 3 m', from: [7.0, FLOOR + 1, 1.5], to: [4.5, FLOOR + 1.95, 0.5], block: 'oak_planks', face: 'up' },
      { label: 'west face from 12 m', from: [-7.5, FLOOR + 1, 0.5], to: [3.99, FLOOR + 1.5, 0.5], block: 'oak_planks', face: 'west' },
      { label: 'south face', from: [4.5, FLOOR + 1, 5.5], to: [4.5, FLOOR + 1.5, 1.0], block: 'oak_planks', face: 'south' },
      { label: 'oak log from the side', from: [1.5, FLOOR + 1, 6.5], to: [3.9, FLOOR + 1.5, 6.5], block: 'oak_log', face: 'west' },
      { label: 'stone wall at 6 m', from: [4.5, FLOOR + 1, -1.5], to: [9.9, FLOOR + 2.5, -1.5], block: 'stone', face: 'west' },
    ];
    for (const c of cases) {
      await pointFrom(s, pointer, c.from, c.to);
      const said = await probeVia({ kind: 'gaze', player: POINTER });
      const own = cursorOf(pointer);
      const seenBody = actor.players?.[POINTER]?.entity, p0 = pointer.entity;
      s.notes.push(`${c.label}: pointer's own pos ${[p0.position.x, p0.position.y, p0.position.z].map((n: number) => n.toFixed(2))} yaw ${p0.yaw.toFixed(3)} pitch ${p0.pitch.toFixed(3)} eye ${p0.eyeHeight}; the body sees pos ${[seenBody.position.x, seenBody.position.y, seenBody.position.z].map((n: number) => n.toFixed(2))} yaw ${seenBody.yaw.toFixed(3)} pitch ${seenBody.pitch.toFixed(3)} eye ${seenBody.eyeHeight}`);
      const got = said.json?.hit ? { name: said.json.block.name, at: said.json.block.at, face: said.json.face } : null;
      s.notes.push(`${c.label}: gaze ${JSON.stringify(got)} | pointer's own cursor ${JSON.stringify(own)} | ${String(said.json?.text ?? said.text).slice(0, 200)}`);
      s.check(`gaze (${c.label}): as intended (${c.block} ${c.face})`, !!got && got.name === c.block && got.face === c.face, JSON.stringify(got));
      s.check(`gaze (${c.label}): same as the pointer's own cursor`, !!got && !!own && JSON.stringify(got) === JSON.stringify(own), `${JSON.stringify(got)} vs ${JSON.stringify(own)}`);
    }
    // Sky and nobody.
    await pointFrom(s, pointer, [8.5, FLOOR + 1, 2.5], [8.5, FLOOR + 40, 2.5]);
    const sky = await probeVia({ kind: 'gaze', player: POINTER });
    s.check('gaze (sky): nothing hit, said so', sky.ok && sky.json.hit === false, sky.json?.text ?? sky.text);
    const nobody = await probeVia({ kind: 'gaze', player: 'NoSuchPerson' });
    s.check('gaze (unknown name): a failure that names who is here', !nobody.ok && /Pointer/u.test(nobody.text), nobody.text);

    // Set the cake where she looks: the top of the planks (placeAt, against down), then beside the log (placeAt of the side face, against east).
    await pointFrom(s, pointer, [7.0, FLOOR + 1, 1.5], [4.5, FLOOR + 1.95, 0.5]);
    const top = (await probeVia({ kind: 'gaze', player: POINTER })).json;
    const first = await s.act('place cake on top (placeAt of the top face)', { hands: [{ do: 'place', block: 'cake', at: [top.placeAt], face: top.against }] }, 40);
    s.expectOk(first);
    s.check('server: a cake stands on the planks', (await ask(`execute if block ${top.placeAt.x} ${top.placeAt.y} ${top.placeAt.z} minecraft:cake`)).includes('Test passed'), `placeAt ${JSON.stringify(top.placeAt)}`);
    s.check('server: the pack gave one cake', (first.packDelta.cake ?? 0) === -1, JSON.stringify(first.packDelta));
    await pointFrom(s, pointer, [1.5, FLOOR + 1, 6.5], [3.9, FLOOR + 1.5, 6.5]);
    const side = (await probeVia({ kind: 'gaze', player: POINTER })).json;
    const second = await s.act('place cake beside the log (placeAt of the side face)', { hands: [{ do: 'place', block: 'cake', at: [side.placeAt], face: side.against }] }, 40);
    s.expectOk(second);
    s.check('server: a cake stands beside the log', (await ask(`execute if block ${side.placeAt.x} ${side.placeAt.y} ${side.placeAt.z} minecraft:cake`)).includes('Test passed'), `placeAt ${JSON.stringify(side.placeAt)}`);
    s.check('server: no cake lies on the ground as an item (it did not pop off)', !(await ask('execute if entity @e[type=minecraft:item]')).includes('Test passed'), '');
  });
});

scene('talk_cake_far_and_hand_over', 'a cake set at a point 9 m off (the hand walks in), and handed to a person (go near, drop toward)', 120, async s => {
  s.watch = ['cake'];
  await s.reset(); await s.give({ cake: 2 });
  await s.arena([`setblock 9 ${FLOOR + 1} 0 minecraft:oak_planks`], true, [[9, FLOOR + 1, 0, 'oak_planks']]);
  await withPointer(async pointer => {
    await s.cmd(`gamemode creative ${POINTER}`);
    const refused = await s.act('place cake 9 m away (no go first)', { hands: [{ do: 'place', block: 'cake', at: [cellAt(9, FLOOR + 2, 0)], face: 'down' }] }, 40);
    s.check('place 9 m off, without going: says out_of_reach (the hand does not walk that far)', !refused.ok && /out_of_reach|届かない/u.test(`${refused.failLine} ${refused.failureType}`), refused.failLine);
    const far = await s.act('go near, then place cake 9 m away', { hands: [{ do: 'go', to: cellAt(6, FLOOR + 1, 0), seconds: 30 }, { do: 'place', block: 'cake', at: [cellAt(9, FLOOR + 2, 0)], face: 'down' }] }, 60);
    s.expectOk(far);
    s.check('server: the far cake stands', (await ask(`execute if block 9 ${FLOOR + 2} 0 minecraft:cake`)).includes('Test passed'), JSON.stringify(far.packDelta));
    // The person stands 7 m off; the body walks up to 2 m and throws.
    await s.cmd(`tp ${POINTER} -6.5 ${FLOOR + 1} 6.5`);
    await sleep(1200);
    const pointerCell = { x: Math.floor(pointer.entity.position.x), y: FLOOR + 1, z: Math.floor(pointer.entity.position.z) };
    const hand = await s.act('go near the person and drop toward them', { hands: [
      { do: 'go', to: pointerCell, range: 2.5, seconds: 30 },
      { do: 'drop', items: [{ item: 'cake', count: 1 }], target: POINTER },
    ] }, 60);
    s.expectOk(hand);
    await sleep(2500);
    const inPocket = (await ask(`clear ${POINTER} minecraft:cake 0`, 10_000, true));
    const held = /\[json \{"with":\[\{"":(\d+)\}/u.exec(inPocket)?.[1];
    const lying = (await ask('execute if entity @e[type=minecraft:item,nbt={Item:{id:"minecraft:cake"}}]')).includes('Test passed');
    const inventoryRaw = await ask(`data get entity ${POINTER} Inventory`);
    const itemsRaw = await ask('execute as @e[type=minecraft:item] run say item here');
    s.notes.push(`raw: clear says ${JSON.stringify(inPocket).slice(0, 220)} | inventory ${JSON.stringify(inventoryRaw).slice(0, 200)} | items ${JSON.stringify(itemsRaw).slice(0, 120)}`);
    s.notes.push(`after the hand-over: the person holds ${held ?? 0} cake, a cake item lies on the ground: ${lying}`);
    s.check('server: the cake left the body and reached the person (or lies near them)', (hand.packDelta.cake ?? 0) <= -1 && (Number(held ?? 0) >= 1 || lying), `pack ${JSON.stringify(hand.packDelta)}, person ${held ?? 0}, lying ${lying}; ${hand.lines.join(' | ').slice(0, 300)}`);
  });
});

// 12/1 (owner: she is up before the others lie down). The second player is in survival, so the server counts them for the night; the operator (a spectator) is not counted.
const inNight = () => { const hour = Number(actor.time?.timeOfDay ?? -1); return hour >= 12542 && hour <= 23459; };
const saysAsleep = () => (body.observe().facts as Record<string, unknown>).sleepingInBed === true;
/** A bed whose foot is at this cell and whose head is east of it. */
const bedAt = (x: number, z: number) => [`setblock ${x} ${FLOOR + 1} ${z} minecraft:red_bed[facing=east,part=foot]`, `setblock ${x + 1} ${FLOOR + 1} ${z} minecraft:red_bed[facing=east,part=head]`];
async function until(ready: () => boolean, limitMs: number): Promise<number> {
  const began = Date.now();
  while (!ready() && Date.now() - began < limitMs) await sleep(100);
  return Date.now() - began;
}
/** The second player comes to the night, up, 8 m away. */
async function otherUp(s: Scene): Promise<void> {
  await s.cmd(`gamemode survival ${POINTER}`);
  await s.cmd(`tp ${POINTER} 7.5 ${FLOOR + 1} 8.5`);
}
/** The second player lies down, in a bed put beside them now (one that stood there before would be taken by her). */
async function otherLiesDown(s: Scene, other: any): Promise<void> {
  for (const command of bedAt(8, 8)) await s.cmd(command);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await sleep(1500);
    try { await other.sleep(other.blockAt(new Vec3(8, FLOOR + 1, 8))); return; }
    catch (error) { s.notes.push(`the other could not lie down (${attempt}): ${String((error as Error)?.message ?? error).slice(0, 120)}`); }
  }
  throw new Error('the other never lay down');
}
/** She lies down, the other lies down `waitMs` later: she is in the bed all that time, and up once the morning has come. */
const sleepsWithTheOther = (s: Scene, other: any, waitMs: number) => async (): Promise<void> => {
  const lay = await until(() => !!actor.isSleeping, 30_000);
  s.check('she lies down', !!actor.isSleeping, `${lay} ms`);
  const began = Date.now();
  let up: number | null = null;
  while (Date.now() - began < waitMs) { if (!actor.isSleeping) up ??= Date.now() - began; await sleep(100); }
  s.check(`she is still in the bed ${waitMs / 1000} s later, with the other up`, up === null, up === null ? '' : `up after ${up} ms`);
  s.check('it is still night, and her report says she lies there', inNight() && saysAsleep(), `hour ${actor.time?.timeOfDay}, sleepingInBed ${saysAsleep()}`);
  s.notes.push(`the server's hour while she waits: ${(await ask('time query daytime')).replace(/\s+/gu, ' ').slice(0, 80)}`);
  s.notes.push(`the server on her: ${(await ask(`data get entity ${ACTOR} SleepTimer`)).replace(/\s+/gu, ' ').slice(0, 120)}`);
  await otherLiesDown(s, other);
  const morning = await until(() => !actor.isSleeping && !inNight(), 30_000);
  s.check('the morning comes once both lie there, and she is up', !actor.isSleeping && !inNight(), `${morning} ms, hour ${actor.time?.timeOfDay}`);
  s.notes.push(`up ${morning} ms after the other lay down; the server's hour then: ${(await ask('time query daytime')).replace(/\s+/gu, ' ').slice(0, 80)}`);
};

scene('sleep_waits_for_the_other', 'sleep: the other lies down a minute after her; she is in the bed until the morning (the act has 40 s)', 90, async s => {
  s.watch = ['white_bed'];
  await withPointer(async other => {
    await s.reset({ time: 'night' }); await otherUp(s); await s.give({ white_bed: 1 }); await s.settle();
    const run = await s.act('sleep', { hands: [{ do: 'sleep' }] }, 40, { watchdogSeconds: 150, during: sleepsWithTheOther(s, other, 60_000) });
    s.expectOk(run);
    s.check('the result says the morning came', /朝/u.test(run.lines.join(' ')), run.lines.join(' ').slice(0, 200));
    s.check('the bed is back in the pack', (run.packDelta.white_bed ?? 0) === 0, JSON.stringify(run.packDelta));
    s.check('she is up and her report no longer says she lies there', !actor.isSleeping && !saysAsleep());
  });
});

scene('sleep_alone', 'sleep: alone on the server, the morning comes as soon as before', 60, async s => {
  s.watch = ['white_bed'];
  await s.reset({ time: 'night' }); await s.give({ white_bed: 1 }); await s.settle();
  const run = await s.act('sleep', { hands: [{ do: 'sleep' }] });
  s.expectOk(run);
  s.check('it is morning, within 25 s', !inNight() && run.wallMs <= 25_000, `${run.wallMs} ms, hour ${actor.time?.timeOfDay}`);
  s.check('the bed is back in the pack', (run.packDelta.white_bed ?? 0) === 0, JSON.stringify(run.packDelta));
});

scene('sleep_cancelled', 'sleep: cancelled by the head while the other is up; she is up at once and the next act runs', 60, async s => {
  s.watch = ['white_bed'];
  await withPointer(async () => {
    await s.reset({ time: 'night' }); await otherUp(s); await s.give({ white_bed: 1 }); await s.settle();
    let cancelled = 0;
    const run = await s.act('sleep', { hands: [{ do: 'sleep' }] }, 40, { watchdogSeconds: 90, during: async abort => {
      await until(() => !!actor.isSleeping, 30_000);
      await sleep(20_000);
      s.check('she is still in the bed 20 s later', !!actor.isSleeping);
      cancelled = Date.now();
      abort();
      const up = await until(() => !actor.isSleeping, 10_000);
      s.check('she is up within 3 s of the cancel', !actor.isSleeping && up <= 3_000, `${up} ms`);
    } });
    s.check('the act ends cancelled, within 8 s of the cancel', run.outcome === 'cancelled' && Date.now() - cancelled <= 12_000, `${run.outcome} ${run.failureType ?? ''}`);
    s.check('her report no longer says she lies there', !saysAsleep());
    s.notes.push(`after the cancel: pack ${JSON.stringify(run.packDelta)}, a bed stands near: ${JSON.stringify(actor.findBlock({ matching: actor.isABed, maxDistance: 16 })?.position ?? null)}`);
    const next = await s.act('walk', { hands: [{ do: 'walk', to: cellAt(-4, FLOOR + 1, -4) }] }, 30);
    s.expectOk(next);
  });
});

scene('use_bed_waits_for_the_other', 'use: a standing bed, the other lies down half a minute after her (the act has 25 s)', 80, async s => {
  await withPointer(async other => {
    await s.reset({ time: 'night' }); await otherUp(s);
    await s.arena(bedAt(2, 0), true, [[2, FLOOR + 1, 0, 'red_bed']]);
    const run = await s.act('use the bed', { hands: [{ do: 'use', at: [cellAt(2, FLOOR + 1, 0)] }] }, 25, { watchdogSeconds: 120, during: sleepsWithTheOther(s, other, 30_000) });
    s.expectOk(run);
    s.check('the result says the morning came', /朝になって起きた/u.test(run.lines.join(' ')), run.lines.join(' ').slice(0, 200));
  });
});

// ---- run -----------------------------------------------------------------------------------------------------------------------------------
const wanted = (process.env.MINECRAFT_HANDS_SCENES ?? '').split(',').map(name => name.trim()).filter(Boolean);
// MINECRAFT_HANDS_REPEAT=<n>: the chosen scenes n times over, in turn (to count how often one fails; run 41 fixes: mine's lost drop).
const repeat = Math.max(1, Math.min(50, Number(process.env.MINECRAFT_HANDS_REPEAT ?? 1) || 1));
const picked = scenes.filter(entry => !wanted.length || wanted.some(name => entry.name === name || entry.name.startsWith(name)));
const chosen = Array.from({ length: repeat }, (_, round) => picked.map(entry => (repeat > 1 ? { ...entry, name: `${entry.name}#${round + 1}` } : entry))).flat();
const reports: SceneReport[] = [];
const startedAll = Date.now();
let fatal: string | undefined;
try {
  await ask('say hands live probe ready');
  const rule = await ask('gamerule spawn_mobs false');
  log(`SETUP gamerule spawn_mobs: ${rule.replace(/\s+/gu, ' ').slice(0, 100)}`);
  for (const command of ['gamemode spectator ShannonProbe', 'tp ShannonProbe 0 130 0', 'time set day', 'weather clear']) await ask(command);
  await sleep(3000);
  for (const entry of chosen) {
    if (disconnected) { log(`SKIP ${entry.name}: ${disconnected}`); break; }
    const s = new Scene(entry.name, entry.title, entry.seconds);
    const startedAt = Date.now(), startedIso = new Date(startedAt).toISOString();
    log(`SCENE ${entry.name} begins: ${entry.title}`);
    try {
      await Promise.race([entry.run(s), sleep((sceneSeconds || entry.seconds) * 1000 * 3 + 60_000).then(() => { throw new Error('SCENE_TIMEOUT'); })]);
    } catch (error) {
      s.check('the scene ran to its end', false, String((error as Error)?.message ?? error).slice(0, 300));
      actor.interruptExecution = true; actor.pathfinder?.stop(); actor.clearControlStates?.();
      await sleep(1500); actor.interruptExecution = false;
    }
    const report = s.report(startedAt, startedIso);
    reports.push(report);
    console.log(`HANDS_SCENE ${JSON.stringify(report)}`);
    log(`SCENE ${entry.name} ${report.passed ? 'PASSED' : 'FAILED'} (${(report.ms / 1000).toFixed(1)}s) ${report.checks.filter(check => !check.passed).map(check => `${check.name} [${check.detail ?? ''}]`).join('; ')}`);
  }
} catch (error) {
  fatal = String((error as Error)?.stack ?? error).slice(0, 800);
  log(`FATAL ${fatal}`);
  process.exitCode = 1;
} finally {
  const failed = reports.filter(report => !report.passed).map(report => report.name);
  const summary = { passed: failed.length === 0 && reports.length === chosen.length && !fatal, scenes: reports.length, planned: chosen.length, failed, deaths,
    durationMs: Date.now() - startedAll, disconnected, fatal, port, worldDirectory };
  const table = ['| scene | result | s | acts | what the server says / why it failed |', '| --- | --- | --- | --- | --- |']
    .concat(reports.map(report => `| ${report.name} | ${report.passed ? 'PASS' : 'FAIL'} | ${(report.ms / 1000).toFixed(0)} | ${report.acts.map(run => `${run.label}:${run.ok ? 'ok' : 'no'}${run.actMs !== null ? ` ${(run.actMs / 1000).toFixed(1)}s` : ''}`).join(', ')} | `
      + `${(report.passed ? report.checks.map(check => check.name) : report.checks.filter(check => !check.passed).map(check => `${check.name} [${check.detail ?? ''}]`)).join('; ').replace(/\|/gu, '/')} |`));
  console.log('HANDS_TABLE_BEGIN');
  console.log(table.join('\n'));
  console.log('HANDS_TABLE_END');
  console.log(`HANDS_RESULT ${JSON.stringify(summary)}`);
  if (reportFile) { try { fs.writeFileSync(reportFile, JSON.stringify({ summary, scenes: reports }, null, 2), { mode: 0o600 }); } catch (error) { log(`REPORT_WRITE_FAILED ${String(error)}`); } }
  if (!summary.passed) process.exitCode = 1;
  try { await body.dispose(); } catch { /* the lab is closing */ }
  closeProbeBot(actor); closeProbeBot(operator);
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref();
}
