import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { SkillExecutor, skillCategory } from './SkillExecutor.js';
import type { ActionPhase, ActionProgress, ActionStatus, ActionTrace } from './actionTypes.js';
import type { SkillResult } from '../types/skillParams.js';
import { logger } from '../../../utils/logger.js';
import type { Handover, HandoverReservation } from '../integration/commonFca/continueContract.js';
import { motorHosts, nativeActionHost, BodyMap, BodySet } from './motorHosts.js';
import { shieldActivation } from './shieldActivation.js';
import { awakeTimeout, sleptMs } from '../utils/bedClock.js';
import { bedBurstPackets, type BedBurstSend } from '../utils/bedBurst.js';

interface ActionHost {
  executingSkill: boolean;
  interruptExecution: boolean;
  clearControlStates?(): void;
  stopDigging?(): void;
  deactivateItem?(): void;
  pathfinder?: { stop(): void; setGoal?(goal: null): void };
}
interface Context {
  bot: ActionHost;
  controller: AbortController;
  progress: ActionProgress;
  trace: ActionTrace;
  phaseStartedAt: number;
  physical: boolean;
  legacyExecutingSkill: boolean;
  /** A separately owned critical ConstantSkill, not part of the main task run. */
  safetyLease: boolean;
  /** Rank of the lease this action runs on: a reflex pre-empts only what ranks below it. */
  priority: number;
  settled: boolean;
  root?: Context;
  /** How many actions this one is nested in (0 for a root action). */
  depth?: number;
  /** Continue contracts (4, 8): this root action's place in the count of owners, the effective motor operations it sent, and when the first and the lock came. */
  seq: number;
  motorOps: number;
  lockAt: number;
  firstMotorAt?: number;
  /** Continue contracts (4): the owner has handed the shield to the resident shield for as long as it holds (a fight, an attack, a handover). */
  shieldDelegated?: boolean;
  /** Continue contracts (4): the handover this action was taken over through (set when it took the lock from a reflex it had reserved). */
  handover?: Handover;
  /** Internal floor-melee adoption of an already active idle guard; never an A6 confirmed handover. */
  idleShield?: IdleShieldStamp;
}
interface IdleShieldStamp { state: object; since: number; epoch: number; entity: unknown; client: unknown; dimension: unknown }
/**
 * The deepest a skill may call skills inside skills. Ordinary work goes four or five deep (mine-block, dig-block-at, drop-item,
 * move-to); run 22 went on without end (dig-block-at's tidy, drop-item's pit dug through dig-block-at, its tidy again...) on
 * microtasks only, and the process stopped answering for 200 s. A call past this is refused, never run.
 */
export const MAX_NESTED_ACTIONS = 12;
const contextStorage = new AsyncLocalStorage<Context>();
const executors = new WeakMap<object, SkillExecutor>();
const generations = new WeakMap<object, number>();
const sessionIds = new WeakMap<object, string>();
const active = new WeakMap<object, Set<Context>>();
/** The count of owners: a root action that moves the body (a physical one) takes the next number when it gets the lock; queries and nested actions do not. */
const holderSeqs = new WeakMap<object, number>();
export function holderSeqOf(bot: object): number { return holderSeqs.get(actionHost(bot)) ?? 0; }
const actionHost = nativeActionHost;
/** Motor wrappers are views of one native bot, never a new memory/world identity. */
export { nativeActionHost, BodyMap, BodySet };

export function currentAction(bot: object): Context | undefined {
  const context = contextStorage.getStore();
  return context?.bot === actionHost(bot) ? context : undefined;
}
/**
 * Whether a skill about to run is the command itself, not a skill called inside another: no action yet (the legacy planner), or
 * only the action the common-FCA body opened for this very command (nativeBody runs `skill.run` inside an action of the skill's own
 * name). Every skill's preflight was skipped under common FCA, because there an action is always open: run 17's wait-time refusal
 * and the night gate of move-to, stair-mine and dig-block-at never ran (2026-10-20).
 */
export function isCommandLevel(bot: object, capability: string): boolean {
  const context = currentAction(bot);
  return !context || (!context.root && context.progress.capability === capability);
}
export function actionSignal(bot: object): AbortSignal | undefined {
  return currentAction(bot)?.controller.signal;
}
export function assertActionActive(bot: object): void {
  const context = currentAction(bot);
  if (context && (context.controller.signal.aborted || context.settled || (context.root ?? context).trace.quiescent)) throw new Error('Action interrupted');
}

/** The physical lease holders and waiters, for diagnostics. */
export function actionLeaseStatus(bot: object): { activeLocks: string[]; waitQueue: number } | null {
  return executors.get(actionHost(bot))?.getStatus() ?? null;
}
/** Capabilities of the actions currently running on this bot, for diagnostics. */
export function activeActionCapabilities(bot: object): string[] {
  return [...(active.get(actionHost(bot)) ?? [])].filter(context => !context.settled).map(context => context.progress.capability);
}
/** Capabilities of the physical actions running now (a query holds nothing of the body and is not among them). */
export function physicalActionCapabilities(bot: object): string[] {
  return [...(active.get(actionHost(bot)) ?? [])].filter(context => context.physical && !context.settled).map(context => context.progress.capability);
}
export function physicalActionBusy(bot: object): boolean { return [...(active.get(actionHost(bot)) ?? [])].some(context => context.physical); }
export function hasActiveSafetyLease(bot: object): boolean {
  return [...(active.get(actionHost(bot)) ?? [])].some(context => context.physical && context.safetyLease && !context.settled);
}
/** The capabilities (skill names) of the safety reflexes holding the body now: auto-swim surfacing, the lava escape. */
export function safetyLeaseCapabilities(bot: object): string[] {
  return [...(active.get(actionHost(bot)) ?? [])].filter(context => context.physical && context.safetyLease && !context.settled)
    .map(context => context.progress.capability);
}
export async function waitForActionQuiescence(bot: object): Promise<void> {
  while (physicalActionBusy(bot)) await new Promise(resolve => setTimeout(resolve, 10));
}

/** Guard at each motor call, including after an awaited protocol operation.
 * Native methods retain their receiver. Queries and event subscriptions stay intact.
 *
 * Always one layer over the native bot, whatever is passed: a nested skill (callSkill) passed its parent's port, and each nesting
 * wrapped one more Proxy round the last, so that every property read walked all the layers and anything keyed on the bot object
 * (the tidy's hold) saw a new bot at every level (run 22). The parent's fence is not lost: a child action is aborted with its parent,
 * and the child's own owner is checked here.
 */
export type SleepMotorGuard = (operation: 'sleep' | 'wake' | 'leave_bed') => boolean | void;
const sleepGuards = new WeakMap<Context, SleepMotorGuard>();
const sleepClients = new WeakSet<object>();
function assertSleepOwner(owner: Context | undefined, guard: SleepMotorGuard, operation: Parameters<SleepMotorGuard>[0]): void {
  const root = owner?.root ?? owner;
  if (!owner || owner.settled || root?.settled || owner.trace.quiescent || root?.trace.quiescent
    || (operation === 'sleep' && (owner.controller.signal.aborted || root?.controller.signal.aborted))) throw new Error('Sleep motor owner expired');
  if (guard(operation) === false) throw new Error('Sleep motor guard refused');
}
/** Native sleep calls activateBlock internally; its final write can follow an await after the public method returned.
 * Only a context that explicitly installed the sleep guard is checked. All other owners/packets keep the original write. */
function guardSleepClient(client: { write?: (name: string, params: Record<string, unknown>) => unknown } | undefined): void {
  if (!client?.write || sleepClients.has(client)) return;
  const write = client.write;
  client.write = function(name, params, ...rest: unknown[]) {
    const owner = contextStorage.getStore(), guard = owner && sleepGuards.get(owner);
    if (guard && name === 'block_place') assertSleepOwner(owner, guard, 'sleep');
    if (guard && name === 'entity_action' && params?.actionId === 'leave_bed') assertSleepOwner(owner, guard, 'leave_bed');
    return Reflect.apply(write, this, [name, params, ...rest]);
  };
  sleepClients.add(client);
}
export function createMotorPort<T extends object>(given: T, sleepGuard?: SleepMotorGuard): T {
  const bot = actionHost(given), owner = currentAction(bot);
  if (sleepGuard && owner) { sleepGuards.set(owner, sleepGuard); guardSleepClient((bot as { _client?: Parameters<typeof guardSleepClient>[0] })._client); }
  return portFor(given, owner, sleepGuard);
}

/** What a motor operation was, for the record of the operations (continue contracts, 8): the time, the kind, a short detail. */
export interface MotorOp { at: number; op: string; detail?: string; actionId: string; capability: string }
const opSinks = new WeakMap<object, (op: MotorOp) => void>();
const recentOpRings = new WeakMap<object, MotorOp[]>();
/** The continuous record of the operations (the lab benches and the production use one entrance): told every effective operation, from the start. */
export function setMotorOpSink(bot: object, sink: ((op: MotorOp) => void) | null): void {
  if (sink) opSinks.set(actionHost(bot), sink); else opSinks.delete(actionHost(bot));
}
/** The last operations (16), oldest first, whoever sent them: what a hand's start record carries. */
export function recentMotorOps(bot: object): MotorOp[] { return [...(recentOpRings.get(actionHost(bot)) ?? [])]; }

/** Operations that only let go of something: they are not "a hand that moved" (the count of effective operations leaves them out). */
function releasesOnly(key: string, args: unknown[]): boolean {
  if (key === 'clearControlStates' || key === 'stopDigging' || key === 'deactivateItem' || key === 'stop') return true;
  if (key === 'setControlState') return args[1] === false;
  if (key === 'setGoal') return args[0] === null || args[0] === undefined;
  return false;
}
function opDetail(key: string, args: unknown[]): string | undefined {
  try {
    if (key === 'setControlState') return `${String(args[0])}=${String(args[1])}`;
    const first = args[0] as { position?: { x: number; y: number; z: number }; x?: number; y?: number; z?: number; name?: string } | undefined;
    const at = first?.position ?? (typeof first?.x === 'number' ? first : undefined);
    if (at) return `${first?.name ? `${first.name} ` : ''}(${Math.floor(at.x as number)},${Math.floor(at.y as number)},${Math.floor(at.z as number)})`;
    if (typeof args[0] === 'string') return args[0].slice(0, 40);
  } catch { /* a detail is a help */ }
  return undefined;
}
/** An effective motor operation of `owner`'s root action: counted on it, recorded, told to the record. */
function noteMotorOp<T extends object>(bot: T, owner: Context | undefined, key: string, args: unknown[]): void {
  if (!owner || releasesOnly(key, args)) return;
  const root = owner.root ?? owner, at = Date.now();
  root.motorOps++;
  if (root.firstMotorAt === undefined && root.handover) noteShieldState(bot, 'first_op', { op: key });
  root.firstMotorAt ??= at;
  const op: MotorOp = { at, op: key, ...(opDetail(key, args) ? { detail: opDetail(key, args) } : {}), actionId: root.progress.actionId, capability: root.progress.capability };
  const ring = recentOpRings.get(bot) ?? [];
  recentOpRings.set(bot, ring);
  ring.push(op);
  if (ring.length > 16) ring.shift();
  try { opSinks.get(bot)?.(op); } catch { /* the record never stops a motor operation */ }
}

/** The motor port of one owner: what `createMotorPort` makes for the action that is running, and what the resident shield acts through while an owner has delegated it (4). */
function portFor<T extends object>(given: T, owner: Context | undefined, sleepGuard?: SleepMotorGuard): T {
  const bot = actionHost(given);
  const assertMotorActive = () => {
    if (owner && (owner.controller.signal.aborted || owner.settled || (owner.root ?? owner).trace.quiescent)) throw new Error('Motor owner expired');
    assertActionActive(bot);
  };
  const writes = new Set(['equip', 'moveSlotItem', 'setQuickBarSlot', 'consume', 'look', 'lookAt', 'attack', 'activateItem', 'deactivateItem',
    'setControlState', 'clearControlStates', 'dig', 'unconfirmedDig', 'stopDigging', 'placeBlock', 'activateBlock', 'openContainer', 'openFurnace']);
  const paths = new Set(['setGoal', 'goto', 'stop', 'setMovements']);
  // Optional only for the sleep adapter. A wake may release a cancelled owner's bed while it still owns its lease;
  // a settled/reclaimed owner may never wake a successor. Existing unguarded ports retain their behavior.
  const assertSleep = (operation: Parameters<SleepMotorGuard>[0]) => {
    if (sleepGuard) assertSleepOwner(owner, sleepGuard, operation);
  };
  const path = (value: any) => new Proxy(value, { get(target, key) {
    const field = Reflect.get(target, key, target);
    return typeof field === 'function' ? (...args: unknown[]) => { if (paths.has(String(key))) { assertMotorActive(); noteMotorOp(bot, owner, String(key), args); } return field.apply(target, args); } : field;
  } });
  const port = new Proxy(bot, { get(target, key) {
    const field = Reflect.get(target, key, target);
    if (key === 'pathfinder' && field) return path(field);
    if (sleepGuard && key === '_client' && field) { guardSleepClient(field); return new Proxy(field, { get(client, name) {
      const value = Reflect.get(client, name, client);
      if (name === 'write' && typeof value === 'function') return (packet: string, params: Record<string, unknown>) => {
        if (packet !== 'entity_action' || params?.actionId !== 'leave_bed') throw new Error('Sleep motor port only permits leave_bed');
        assertSleep('leave_bed'); return value.call(client, packet, params);
      };
      return typeof value === 'function' ? value.bind(client) : value;
    } }); }
    if (sleepGuard && (key === 'sleep' || key === 'wake') && typeof field === 'function') return (...args: unknown[]) => {
      assertSleep(key); if (key === 'sleep') noteMotorOp(bot, owner, key, args); return field.apply(target, args);
    };
    return typeof field === 'function' ? (...args: unknown[]) => { if (writes.has(String(key))) { assertMotorActive(); noteMotorOp(bot, owner, String(key), args); } return field.apply(target, args); } : field;
  } });
  motorHosts.set(port, bot);
  return port;
}

/** Native protocol emitters run outside the registering action's async context. */
export function bindActionCallback<Args extends unknown[]>(
  bot: object, callback: (...args: Args) => void,
): (...args: Args) => void {
  const context = currentAction(bot);
  if (!context) return callback;
  return (...args) => {
    // A queued native event must not revive cancelled/completed action progress.
    if (context.controller.signal.aborted || context.settled || (context.root ?? context).trace.quiescent) return;
    contextStorage.run(context, () => callback(...args));
  };
}

type BedCell = { x: number; y: number; z: number };
export interface OwnedBedUse { foot: BedCell; head: BedCell; actionId: string }
/** The evidence consumer captures its task now, rather than attributing a delayed old use to the next task. */
const bedUseCaptures = new WeakMap<object, Set<() => (use: OwnedBedUse) => void>>();
export function watchOwnedBedUses(bot: object, capture: () => (use: OwnedBedUse) => void): () => void {
  const host = actionHost(bot), captures = bedUseCaptures.get(host) ?? new Set();
  bedUseCaptures.set(host, captures); captures.add(capture);
  return () => { captures.delete(capture); };
}

/** A deliberately narrow raw motor port. It can send only the actor's actual position and this bed's generated packets.
 * Every synchronous packet is fenced separately; event callbacks cannot revive an expired act or borrow a later owner. */
export function createBedBurstMotor(bot: object, foot: BedCell, head: BedCell, fence: () => string | null) {
  const host: any = actionHost(bot), owner = currentAction(bot), root = owner && (owner.root ?? owner), client = host._client;
  if (!owner || !root || !owner.physical || root.safetyLease || root.progress.capability !== 'act') throw new Error('Bed burst requires an owned act');
  // Validate the fixed layout before exposing a writer, even if no burst is eventually sent.
  bedBurstPackets(foot, head, 0, 0, false, 1);
  const fixedFoot = { ...foot }, fixedHead = { ...head };
  const sinks = [...(bedUseCaptures.get(host) ?? [])].map(capture => capture());
  const entity = host.entity, dimension = host.game?.dimension;
  let closed = false, lifeChanged = false;
  const invalidate = () => { lifeChanged = true; };
  const lifeEvents = ['death', 'respawn', 'spawn', 'game', 'end'];
  for (const event of lifeEvents) host.on(event, invalidate);
  const close = () => { closed = true; for (const event of lifeEvents) host.removeListener(event, invalidate); };
  const assert = () => {
    if (closed || owner.controller.signal.aborted || owner.settled || root.settled || root.trace.quiescent
      || !(active.get(host)?.has(root)) || host._client !== client) throw new Error('Motor owner expired');
    if ([...(active.get(host) ?? [])].some(other => other.physical && !other.settled && (other.root ?? other) !== root)) throw new Error('Motor owner conflict');
    if (lifeChanged || host.entity !== entity || host.game?.dimension !== dimension || !(host.health > 0)) throw new Error('Bed burst life or world changed');
    const refusal = fence(); if (refusal) throw new Error(`Bed burst fence: ${refusal}`);
  };
  return {
    assert,
    close,
    position: () => {
      assert();
      const p = host.entity?.position;
      if (!p || ![p.x, p.y, p.z].every(Number.isFinite)) throw new Error('Bed burst position unknown');
      client.write('position', { x: p.x, y: p.y, z: p.z, flags: { onGround: !!host.entity.onGround, hasHorizontalCollision: false } });
      noteMotorOp(host, owner, 'bed_burst.position', [p]);
    },
    burst: (sequence: number, yaw: number, pitch: number, tick: () => number, sent: (receipt: BedBurstSend) => void) => {
      assert();
      for (const packet of bedBurstPackets(fixedFoot, fixedHead, yaw, pitch, !!host.entity.onGround, sequence)) {
        assert();
        const p = host.entity.position;
        const receipt: BedBurstSend = { ...packet, tick: tick(), position: { x: p.x, y: p.y, z: p.z }, yaw: host.entity.yaw,
          pitch: host.entity.pitch, written: false };
        client.write(packet.name, packet.data);
        receipt.written = true;
        noteMotorOp(host, owner, `bed_burst.${packet.stage}`, [packet.stage === 'use' ? fixedHead : fixedFoot]);
        if (packet.stage === 'use') for (const sink of sinks) { try { sink({ foot: { ...fixedFoot }, head: { ...fixedHead }, actionId: root.progress.actionId }); } catch { /* evidence never authorizes a motor operation */ } }
        sent(receipt);
      }
    },
  };
}

function emit(context: Context): void {
  const progress = structuredClone(context.progress);
  context.trace.events.push(progress);
  context.trace.events = context.trace.events.slice(-128);
  try {
    (context.bot as unknown as { emit?: (event: string, value: ActionProgress) => unknown })
      .emit?.('minebotActionProgress', progress);
  } catch { /* a telemetry consumer must not break physical execution */ }
}
export function reportActionProgress(
  bot: object, phase: ActionPhase, evidence: Record<string, unknown> = {},
  madeProgress = false, status: ActionStatus = 'running',
): void {
  const local = currentAction(bot);
  if (!local) return;
  assertActionActive(bot);
  const context = local.root ?? local;
  const now = Date.now();
  const previousPhase = context.progress.phase;
  context.trace.phaseMs[previousPhase] = (context.trace.phaseMs[previousPhase] ?? 0) + now - context.phaseStartedAt;
  context.phaseStartedAt = now;
  context.progress = { ...context.progress, phase, status, evidence: structuredClone(evidence),
    sequence: context.progress.sequence + 1, updatedAt: now,
    lastProgressAt: madeProgress ? now : context.progress.lastProgressAt,
    elapsedMs: now - context.progress.startedAt };
  emit(context);
}

export function cancelActiveActions(bot: object, reason = 'interrupted'): void {
  for (const context of active.get(actionHost(bot)) ?? []) context.controller.abort(reason);
}
/**
 * Cancel running actions except critical survival skills that hold a safety
 * lease (e.g. auto-swim surfacing). An emergency must take the body from the
 * task, not from the reflex keeping the bot alive: a breathing-priority
 * interrupt on every suffocation tick cancelled auto-swim 22 times in 8s and
 * the bot drowned.
 */
export function cancelNonSurvivalActions(bot: object, reason = 'interrupted'): void {
  for (const context of active.get(actionHost(bot)) ?? []) if (!context.safetyLease) context.controller.abort(reason);
}
/**
 * Take the body for a reflex of the given rank: cancel what runs below it, and
 * yield (false) when the body is held at or above it. Without ranks a
 * pre-empting auto-eat cancelled the counterattack the body had chosen two
 * seconds earlier and then blocked the escape while it chewed; the bot stood
 * still under a zombie and died (paid run L18).
 */
export function preemptLowerPriorityActions(bot: object, priority: number, reason = 'interrupted'): boolean {
  const running = [...(active.get(actionHost(bot)) ?? [])].filter(context => !context.settled);
  if (running.some(context => context.physical && context.priority >= priority)) return false;
  const cut = running.filter(context => !context.controller.signal.aborted);
  for (const context of running) context.controller.abort(reason);
  // Said to the body's reflex ledger, if it has one: which actions this reflex really cut off (P8, `interrupted_by_reflex`).
  if (cut.length) {
    try {
      (actionHost(bot) as { reflexLedger?: { preempted(by: string, aborted: string[], ids?: string[]): void } }).reflexLedger
        ?.preempted(reason, cut.map(context => context.progress.capability), cut.map(context => context.progress.actionId));
    } catch { /* a report must not change what the reflex did */ }
  }
  return true;
}
/**
 * Idle work (priority below 0: nothing is waiting for it) gives way to a command at once. Safety leases are never idle work.
 * Returns how many were cancelled.
 */
export function cancelIdleActions(bot: object, reason = 'interrupted'): number {
  let cancelled = 0;
  for (const context of [...(active.get(actionHost(bot)) ?? [])]) {
    if (context.priority < 0 && !context.safetyLease && !context.settled && !context.controller.signal.aborted) { context.controller.abort(reason); cancelled++; }
  }
  return cancelled;
}
export function cancelAction(bot: object, actionId: string, reason = 'interrupted'): boolean {
  const context = [...(active.get(actionHost(bot)) ?? [])].find(c => c.progress.actionId === actionId);
  if (!context) return false;
  context.controller.abort(reason);
  return true;
}
export function cancelCapability(bot: object, capability: string, reason = 'interrupted'): void {
  for (const context of active.get(actionHost(bot)) ?? []) if (context.progress.capability === capability) context.controller.abort(reason);
}

/** A task-scoped signal also reaches nested runImpl calls via AsyncLocalStorage. */
const taskSignals = new AsyncLocalStorage<{ bot: object; signal?: AbortSignal }>();
export function withActionSignal<T>(bot: object, signal: AbortSignal | undefined, work: () => T): T {
  return taskSignals.run({ bot: actionHost(bot), signal }, work);
}

/** How long a cancelled action may keep the body before its lease is taken back. */
const LEASE_RECLAIM_MS = 15_000;
/** Everything that makes the native body stop, including plugins that drive it on their own. */
function physicalStops(bot: ActionHost, reason?: unknown): Array<() => unknown> {
  // Continue contracts (4): a stop for a handover leaves the shield up (the reservation holds its right; if the handover fails, the reservation's removal lowers it).
  const keepShield = reason === 'handover';
  return [() => (bot as any).collectBlock?.cancelTask?.(), () => bot.pathfinder?.stop(), () => bot.pathfinder?.setGoal?.(null),
    () => bot.stopDigging?.(), ...(keepShield ? [] : [() => bot.deactivateItem?.()]), () => bot.clearControlStates?.()];
}

/* ----- continue contracts (4): the shield's right, the handover reservation ----- */
/**
 * The root action that moves the body and has handed the shield to the resident shield (a fight, an attack, a handover). The resident shield then
 * raises and lowers it through that owner's motor port; an owner that has lapsed refuses it.
 */
export function delegateShield(bot: object, on = true): void {
  const context = currentAction(bot);
  if (context) (context.root ?? context).shieldDelegated = on;
}
/** The port the resident shield acts through: the delegated owner's, or null when no owner has delegated (the shield then acts on its own). */
export function shieldPort<T extends object>(bot: T): T | null {
  const owner = [...(active.get(actionHost(bot)) ?? [])].find(context => !context.root && context.physical && !context.settled && context.shieldDelegated);
  return owner ? portFor(bot, owner) : null;
}
/** Whether any owner holds the shield's right (delegated) now. */
export function shieldHeldByOwner(bot: object): boolean {
  return [...(active.get(actionHost(bot)) ?? [])].some(context => !context.root && context.physical && !context.settled && context.shieldDelegated);
}
/** The first value of the reservation's window (ms). The isolated lab measures it (contract 13). */
export const HANDOVER_WINDOW_MS = 300;
const reservations = new WeakMap<object, HandoverReservation>();
/**
 * A-6 (2, 9): what the resident shield's state was when a reservation was made, so that at the claim "the shield was up without a break" is measured, not
 * assumed: no lowering and no `deactivateItem` since the reservation, and the shield still up and still in use.
 */
const reservationShield = new WeakMap<HandoverReservation, { lowered: number; deactivateCalls: number }>();
interface ShieldHost { shieldBlock?: { up?: boolean; lowered?: number; deactivateCalls?: number }; usingHeldItem?: boolean; deactivateItem?: unknown }
export interface ShieldView { up: boolean; flag: boolean; using: boolean | null; lowered: number; deactivateCalls: number; hasDeactivate: boolean }
function shieldViewOf(host: object): ShieldView {
  const h = host as ShieldHost;
  return { up: h.shieldBlock?.up === true && h.usingHeldItem !== false, flag: h.shieldBlock?.up === true, using: typeof h.usingHeldItem === 'boolean' ? h.usingHeldItem : null, lowered: h.shieldBlock?.lowered ?? 0,
    deactivateCalls: h.shieldBlock?.deactivateCalls ?? 0, hasDeactivate: typeof h.deactivateItem === 'function' };
}
const noteSinks = new WeakMap<object, (kind: string, data: Record<string, unknown>) => void>();
/** The record of the operations also takes the notes of the shield's state (the measurement reads them beside the operations). */
export function setShieldNoteSink(bot: object, sink: ((kind: string, data: Record<string, unknown>) => void) | null): void {
  if (sink) noteSinks.set(actionHost(bot), sink); else noteSinks.delete(actionHost(bot));
}
/** The command a handover was claimed for (the first operation's row names it). */
const claimedFor = new WeakMap<object, { command: string; was: { lowered: number; deactivateCalls: number } | undefined }>();
/**
 * The actual state of the shield at one point of a handover, as the operation record's row `{ kind: 'motor_state', at, command, point, shield, deactivateItem }`
 * (the form the head's judge reads): `point` is `reservation`, `stop`, `acquire` or `first_op`; `shield` is whether the shield is up then; `deactivateItem` whether
 * `deactivateItem` was called on the body since the reservation. The count of lowerings and whether the shield is in use are beside them.
 */
export function noteShieldState(bot: object, point: 'reservation' | 'stop' | 'acquire' | 'first_op', extra: Record<string, unknown> = {}): void {
  try {
    const host = actionHost(bot);
    const sink = noteSinks.get(host);
    if (!sink) return;
    const reservation = reservations.get(host), claimed = claimedFor.get(host);
    const was = reservation ? reservationShield.get(reservation) : claimed?.was;
    const view = shieldViewOf(host);
    const command = (extra.command as string | undefined) ?? reservation?.forCommand ?? claimed?.command;
    sink('motor_state', { ...(command ? { command } : {}), point, shield: view.up, flagUp: view.flag, deactivateItem: was ? view.deactivateCalls - was.deactivateCalls > 0 : false, using: view.using, hasDeactivate: view.hasDeactivate,
      ...(was ? { loweredSince: view.lowered - was.lowered, deactivatedSince: view.deactivateCalls - was.deactivateCalls } : {}), ...extra });
  } catch { /* a note never changes what the body did */ }
}
const reservationTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
const rootSettledAt = new WeakMap<object, { actionId: string; at: number }>();
export function reservationOf(bot: object): HandoverReservation | null { return reservations.get(actionHost(bot)) ?? null; }
function lowerShield(bot: object): void {
  const host = actionHost(bot) as { deactivateItem?(): void; shieldBlock?: { up?: boolean } };
  if (host.shieldBlock) { if (host.shieldBlock.up) (host.shieldBlock as { lowered?: number }).lowered = ((host.shieldBlock as { lowered?: number }).lowered ?? 0) + 1; host.shieldBlock.up = false; }
  try { host.deactivateItem?.(); } catch { /* nothing held */ }
}
/**
 * The reservation of a handover: made from the reflex action that is about to be stopped, before it is stopped. Whoever takes the body next and is not
 * the command it is for removes it (and lowers the shield it held); the command it is for checks and takes it in the same moment as the lock (executeAction).
 * It lapses by itself after `HANDOVER_WINDOW_MS`, the reservation's removal lowering the shield.
 */
export function reserveHandover(bot: object, input: Pick<HandoverReservation, 'fromActionId' | 'reflex' | 'target' | 'life' | 'forCommand' | 'shield'>, now = Date.now(), windowMs = HANDOVER_WINDOW_MS): HandoverReservation {
  const host = actionHost(bot);
  dropReservation(host, 'replaced');
  const reservation: HandoverReservation = { ...input, holderSeq: holderSeqs.get(host) ?? 0, at: new Date(now).toISOString(), until: new Date(now + windowMs).toISOString() };
  reservations.set(host, reservation);
  { const view = shieldViewOf(host); reservationShield.set(reservation, { lowered: view.lowered, deactivateCalls: view.deactivateCalls }); }
  noteShieldState(host, 'reservation', { command: input.forCommand, reserved: input.shield, reflex: input.reflex });
  const timer = setTimeout(() => { if (reservations.get(host) === reservation) dropReservation(host, 'expired'); }, windowMs + 5);
  timer.unref?.();
  reservationTimers.set(host, timer);
  return reservation;
}
/** The reservation is removed; the shield it held is lowered. True when a reservation was removed. */
export function dropReservation(bot: object, _why: 'expired' | 'other_holder' | 'replaced' | 'refused' | 'cancelled' | 'death' = 'cancelled'): boolean {
  const host = actionHost(bot);
  const reservation = reservations.get(host);
  clearTimeout(reservationTimers.get(host)); reservationTimers.delete(host);
  if (!reservation) return false;
  reservations.delete(host);
  if (reservation.shield && !shieldHeldByOwner(host)) lowerShield(host);
  return true;
}
/** The bot's root actions that move the body now: for the observation's state.control (4). */
export function physicalRoots(bot: object): Array<{ actionId: string; capability: string; priority: number; safetyLease: boolean; startedAt: number; seq: number; shieldDelegated: boolean }> {
  return [...(active.get(actionHost(bot)) ?? [])].filter(context => !context.root && context.physical && !context.settled)
    .map(context => ({ actionId: context.progress.actionId, capability: context.progress.capability, priority: context.priority, safetyLease: context.safetyLease,
      startedAt: context.progress.startedAt, seq: context.seq, shieldDelegated: context.shieldDelegated === true }));
}
/** Effective motor operations the running root action has sent (0 outside an action). */
export function motorOpsOf(bot: object): number {
  const context = currentAction(bot);
  return context ? (context.root ?? context).motorOps : 0;
}
/** The handover the running action was taken over through, if it was (continue contracts, 4). */
export function handoverOf(bot: object): Handover | undefined {
  const context = currentAction(bot);
  return context ? (context.root ?? context).handover : undefined;
}

function readyIdleShield(bot: object): IdleShieldStamp | null {
  const host: any = actionHost(bot), state = host.shieldBlock;
  const index = host.registry?.entitiesByName?.player?.metadataKeys?.indexOf('living_entity_flags') ?? -1;
  const flags = index >= 0 ? host.entity?.metadata?.[index] : undefined;
  const activation = shieldActivation(state), since = state?.activatedAt;
  if (!state?.enabled || !state.up || host.usingHeldItem !== true || !(host.health > 0)
    || host.inventory?.slots?.[host.getEquipmentDestSlot?.('off-hand') ?? 45]?.name !== 'shield'
    || typeof flags !== 'number' || (flags & 3) !== 3 || !Number.isFinite(since) || Date.now() - since < 250
    || !activation || activation.at !== since || activation.epoch !== (state.lifeEpoch ?? 0) || activation.entity !== host.entity || activation.client !== host._client
    || activation.dimension !== host.game?.dimension) return null;
  return { state, since, epoch: state.lifeEpoch ?? 0, entity: host.entity, client: host._client, dimension: host.game?.dimension };
}
/** Only the acquiring floor safety owner may reuse this measured, same-life guard. No new raise is made ready here. */
export function inheritedIdleShield(bot: object): 'kept' | 'lost' | null {
  const context = currentAction(bot), root = context?.root ?? context, held = root?.idleShield, now = readyIdleShield(bot);
  if (!held) return null;
  return context && root && !context.controller.signal.aborted && !root.settled && !root.trace.quiescent && now
    && held.state === now.state && held.since === now.since && held.epoch === now.epoch && held.entity === now.entity
    && held.client === now.client && held.dimension === now.dimension ? 'kept' : 'lost';
}

/** The root action's counts and times copied to its trace (what the result's execution carries to the body's receipt). */
function syncTrace(context: Context): void {
  context.trace.lockAt = context.lockAt;
  if (context.firstMotorAt !== undefined) context.trace.firstMotorAt = context.firstMotorAt;
  context.trace.motorOps = context.motorOps;
  context.trace.holderSeq = context.seq;
}

/** The time an action's own timeout leaves out: the time lain in a bed waiting for the morning (utils/bedClock). A reader runs beside the sleep, so its timeout counts everything. */
const sleptFor = (bot: object, capability: string): (() => number) => skillCategory(capability) === 'query' ? () => 0 : () => sleptMs(bot);

export async function executeAction(
  bot: ActionHost, capability: string, timeoutMs: number, work: () => Promise<SkillResult>, options: { legacyExecutingSkill?: boolean; priority?: number; waitForQuiescence?: boolean; safetyLease?: boolean;
    /** Internal only: the floor selected a shield step/full barrier. No skill/schema parameter exposes this. */
    preserveIdleMeleeShield?: boolean;
    /** Continue contracts (4): this action is the command a handover was reserved for; verify is its last check (the target is still there, the life is the same). */
    handover?: { command: string; verify(): boolean } } = {},
): Promise<SkillResult> {
  bot = actionHost(bot);
  const parent = currentAction(bot);
  if (parent) {
    assertActionActive(bot);
    const depth = (parent.depth ?? 0) + 1;
    if (depth > MAX_NESTED_ACTIONS) {
      logger.warn(`[Minebot:ActionExecution] ${capability} refused: ${depth} actions deep (more than ${MAX_NESTED_ACTIONS}; a skill calling itself round a loop)`);
      return { success: false, failureType: 'nesting_too_deep', recoverable: true,
        result: `${capability}: スキルの入れ子が${MAX_NESTED_ACTIONS}段を超えたため実行しませんでした（同じ手順が自分を呼び続けている）` };
    }
    // One physical lease, immutable linked child signals. Preserve each child's
    // own deadline without resetting the parent's emergency cancellation.
    const controller = new AbortController();
    const abort = () => controller.abort(parent.controller.signal.reason);
    parent.controller.signal.addEventListener('abort', abort, { once: true });
    const child: Context = { ...parent, controller, settled: false, root: parent.root ?? parent, depth };
    const startedAt = Date.now();
    const stop = () => {
      if (parent.controller.signal.aborted || skillCategory(capability) === 'query') return; // root performs containment
      for (const operation of [() => bot.pathfinder?.stop(), () => bot.pathfinder?.setGoal?.(null),
        () => bot.stopDigging?.(), () => bot.deactivateItem?.(), () => bot.clearControlStates?.()]) {
        try { operation(); } catch { /* keep cancellation observable */ }
      }
    };
    controller.signal.addEventListener('abort', stop, { once: true });
    const clearTimer = timeoutMs > 0 ? awakeTimeout(sleptFor(bot, capability), timeoutMs, () => controller.abort('timeout')) : undefined;
    try {
      return await contextStorage.run(child, async () => {
        try {
          const result = await work();
          assertActionActive(bot);
          return { ...result, duration: Date.now() - startedAt };
        } catch (error) {
          if (!controller.signal.aborted) throw error;
          const reason = controller.signal.reason === 'timeout' ? 'timeout' : 'interrupted';
          return { success: false, failureType: reason, recoverable: true,
            result: `${capability}: ${reason}`, duration: Date.now() - startedAt };
        }
      });
    } finally {
      child.settled = true;
      clearTimer?.();
      parent.controller.signal.removeEventListener('abort', abort);
      controller.signal.removeEventListener('abort', stop);
    }
  }
  let executor = executors.get(bot);
  if (!executor) { executor = new SkillExecutor(); executors.set(bot, executor); }
  const controller = new AbortController();
  const task = taskSignals.getStore();
  const externalSignal = task?.bot === bot ? task.signal : undefined;
  const abortFromTask = () => controller.abort(externalSignal?.reason ?? 'interrupted');
  externalSignal?.addEventListener('abort', abortFromTask, { once: true });
  if (externalSignal?.aborted) abortFromTask();
  const queuedAt = Date.now();
  let release: (() => void);
  let handover: Handover | undefined;
  /** In the moment the lock is granted (nobody else can have taken the body since): a reservation is taken over by the command it is for, else removed. */
  const claim = () => {
    const reservation = reservations.get(bot);
    if (!reservation || executor!.getCategory(capability) === 'query') return;
    if (options.safetyLease || options.handover?.command !== reservation.forCommand) { dropReservation(bot, 'other_holder'); return; }
    const settled = rootSettledAt.get(bot);
    const within = Date.now() <= Date.parse(reservation.until), sameOwner = (holderSeqs.get(bot) ?? 0) === reservation.holderSeq;
    let valid = false;
    try { valid = options.handover.verify(); } catch { valid = false; }
    const confirmed = within && sameOwner && valid;
    const reflexSettledAt = new Date(settled && settled.actionId === reservation.fromActionId ? settled.at : Date.now()).toISOString();
    // A-6 (2): 'kept' only when the shield was up without a break since the reservation (nothing lowered it, no deactivateItem, still up and in use);
    // a handover that is confirmed but found it down says 'dropped' (the act then raises it as its own, the resident shield acts through its port).
    const was = reservationShield.get(reservation), view = shieldViewOf(bot);
    const unbroken = !!was && view.up && view.using !== false && view.lowered === was.lowered && view.deactivateCalls === was.deactivateCalls;
    handover = { from: reservation.reflex, target: reservation.target, waitedMs: Math.max(0, Date.now() - Date.parse(reservation.at)), reflexSettledAt, confirmed,
      shield: !reservation.shield ? 'none' : !confirmed ? 'lowered' : unbroken ? 'kept' : 'dropped' };
    claimedFor.set(bot, { command: reservation.forCommand, was });
    noteShieldState(bot, 'acquire', { command: reservation.forCommand, confirmed, result: handover.shield });
    if (confirmed) { reservations.delete(bot); clearTimeout(reservationTimers.get(bot)); reservationTimers.delete(bot); }
    else dropReservation(bot, within ? 'refused' : 'expired');
  };
  try { release = await executor.acquire(capability, controller.signal, options.priority, claim); }
  catch (error) {
    externalSignal?.removeEventListener('abort', abortFromTask);
    return { success: false, failureType: controller.signal.aborted ? 'interrupted' : 'lock_timeout',
      recoverable: true, result: String(error), duration: Date.now() - queuedAt };
  }
  const startedAt = Date.now();
  const generation = (generations.get(bot) ?? 0) + 1;
  generations.set(bot, generation);
  const executionSessionId = sessionIds.get(bot) ?? randomUUID();
  sessionIds.set(bot, executionSessionId);
  const physical = executor.getCategory(capability) !== 'query';
  const seq = physical ? (holderSeqs.get(bot) ?? 0) + 1 : holderSeqs.get(bot) ?? 0;
  if (physical) holderSeqs.set(bot, seq);
  const context: Context = { bot, controller, physical, legacyExecutingSkill: options.legacyExecutingSkill ?? true, seq, motorOps: 0, lockAt: startedAt,
    ...(handover?.confirmed && handover.shield === 'kept' ? { shieldDelegated: true } : {}), ...(handover ? { handover } : {}),
    safetyLease: options.safetyLease === true, priority: options.priority ?? 0, settled: false, phaseStartedAt: startedAt,
    progress: { actionId: randomUUID(), executionSessionId, generation, sequence: 0, capability, physical, phase: 'execute',
      status: 'running', startedAt, updatedAt: startedAt, lastProgressAt: startedAt,
      elapsedMs: 0, evidence: {} },
    trace: { actionId: '', generation, queueMs: startedAt - queuedAt, phaseMs: {}, events: [], quiescent: false } };
  context.trace.actionId = context.progress.actionId;
  const contexts = active.get(bot) ?? new Set<Context>();
  active.set(bot, contexts);
  contexts.add(context);
  if (physical) {
    const shield = (bot as { shieldBlock?: { idleMeleeGuard?: boolean } }).shieldBlock;
    if (shield?.idleMeleeGuard) {
      const idleShield = options.preserveIdleMeleeShield && context.safetyLease && capability === 'floor-melee' ? readyIdleShield(bot) : null;
      shield.idleMeleeGuard = false;
      if (idleShield) { context.idleShield = idleShield; context.shieldDelegated = true; }
      else if (!(handover?.confirmed && handover.shield === 'kept')) lowerShield(bot);
    }
    // Only after acquiring ownership: the previous cancelled action has settled.
    bot.interruptExecution = false;
    if (context.legacyExecutingSkill) bot.executingSkill = true;
  }
  let clearLimit: (() => void) | undefined;
  let containmentWarning: ReturnType<typeof setTimeout> | undefined;
  // The legacy flag is raised whenever any physical action is cancelled. A
  // survival skill on its own safety lease must not fall with the task it
  // pre-empted; it still stops on its own signal, timeout or task cancel.
  const interruptPoll = physical && !context.safetyLease ? setInterval(() => {
    if (bot.interruptExecution) controller.abort('interrupted');
  }, 50) : undefined;
  if (timeoutMs > 0) clearLimit = awakeTimeout(sleptFor(bot, capability), timeoutMs, () => controller.abort('timeout'));
  let leaseReclaim: ReturnType<typeof setTimeout> | undefined;
  const guardLifeHost = bot as ActionHost & { on?(event: string, listener: () => void): unknown; removeListener?(event: string, listener: () => void): unknown };
  const guardLifeEvents = context.idleShield ? ['death', 'respawn', 'spawn', 'game', 'end'] : [];
  const guardLifeChanged = () => controller.abort('life_or_world_changed');
  /** Once only: when runImpl settles, or when a cancelled action that never does has its lease reclaimed. */
  const settle = () => {
    if (context.settled) return;
    clearLimit?.();
    if (containmentWarning) clearTimeout(containmentWarning);
    if (leaseReclaim) clearTimeout(leaseReclaim);
    if (interruptPoll) clearInterval(interruptPoll);
    externalSignal?.removeEventListener('abort', abortFromTask);
    controller.signal.removeEventListener('abort', onAbort);
    for (const event of guardLifeEvents) guardLifeHost.removeListener?.(event, guardLifeChanged);
    const now = Date.now();
    if (context.trace.containment) context.trace.containment.settledAt = now;
    context.settled = true;
    context.trace.phaseMs[context.progress.phase] = (context.trace.phaseMs[context.progress.phase] ?? 0) + now - context.phaseStartedAt;
    context.trace.quiescent = true;
    syncTrace(context);
    if (physical) rootSettledAt.set(bot, { actionId: context.progress.actionId, at: now });
    contexts.delete(context);
    bot.executingSkill = [...contexts].some(c => c.physical && c.legacyExecutingSkill);
    release();
  };
  let cancelResolve: (result: SkillResult) => void = () => {};
  const cancelled = new Promise<SkillResult>(resolve => { cancelResolve = resolve; });
  const onAbort = () => {
    if (interruptPoll) clearInterval(interruptPoll);
    context.trace.containment = { cancelledAt: Date.now(), warningAt: null, settledAt: null };
    syncTrace(context);
    if (physical) {
      containmentWarning = setTimeout(() => {
        if (context.settled) return;
        context.trace.containment!.warningAt = Date.now();
        context.progress = { ...context.progress, sequence: context.progress.sequence + 1,
          updatedAt: Date.now(), evidence: { ...context.progress.evidence, containment: 'body_not_quiescent', leaseRetained: true } };
        emit(context);
        logger.warn(`[Minebot:ActionContainment] Action ${context.progress.actionId} (${capability}) remains fenced after cancellation; physical lease retained`);
      }, 2000);
      containmentWarning.unref();
      // Retaining the lease protects the successor from a body still in
      // motion, but not for ever: a cancelled pick-up waited inside a plugin
      // call that never returned, and every later action timed out on the
      // lock for the rest of the run (paid run L29). Its controls are fenced
      // and stopped again; after this bound the body goes to the next action.
      // Exact handoff callers require actual unwind; a timed reclamation is not a stop acknowledgement.
      if (!options.waitForQuiescence) leaseReclaim = setTimeout(() => {
        if (context.settled) return;
        logger.error(`[Minebot:ActionContainment] Action ${context.progress.actionId} (${capability}) did not settle ${LEASE_RECLAIM_MS / 1000}s after cancellation; its lease is reclaimed`);
        for (const stop of physicalStops(bot, controller.signal.reason)) { try { stop(); } catch { /* keep reclaiming */ } }
        context.trace.containment!.reclaimedAt = Date.now();
        settle();
      }, LEASE_RECLAIM_MS);
      leaseReclaim?.unref();
    }
    context.progress = { ...context.progress, status: 'cancelling', updatedAt: Date.now(),
      sequence: context.progress.sequence + 1 };
    emit(context);
    if (physical) {
      bot.interruptExecution = true; // compatibility for loops not yet using actionSignal
      for (const stop of physicalStops(bot, controller.signal.reason)) {
        try { stop(); } catch { /* cleanup must not hide cancellation */ }
      }
    }
    const reason = controller.signal.reason === 'timeout' ? 'timeout' : 'interrupted';
    cancelResolve({ success: false, failureType: reason, recoverable: true,
      result: `${capability}: ${reason}（実行済みの効果は取り消されません）`,
      duration: Date.now() - startedAt, execution: structuredClone(context.trace) });
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });
  for (const event of guardLifeEvents) guardLifeHost.on?.(event, guardLifeChanged);
  emit(context);
  if (controller.signal.aborted) onAbort();
  const running = contextStorage.run(context, async () => {
    try {
      assertActionActive(bot);
      const result = await work();
      assertActionActive(bot);
      return result;
    } catch (error) {
      return { success: false, failureType: controller.signal.aborted ? 'interrupted' : 'execution_error',
        recoverable: true, result: String(error), error: error instanceof Error ? error.message : String(error) };
    } finally {
      // A cancelled caller may already have returned, but its lease is kept
      // until runImpl actually settles. A late finally cannot unlock a successor.
      settle();
    }
  }).then(result => {
    context.progress = { ...context.progress, status: controller.signal.aborted ? 'cancelled' : result.success ? 'completed' : 'failed',
      sequence: context.progress.sequence + 1, updatedAt: Date.now(), elapsedMs: Date.now() - startedAt };
    emit(context);
    return { ...result, duration: Date.now() - startedAt, execution: structuredClone(context.trace) };
  });
  return options.waitForQuiescence ? running : Promise.race([running, cancelled]);
}
