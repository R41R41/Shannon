import { Vec3 } from 'vec3';
import { sleepBookingFacts } from '../../utils/primitives/sleep.js';
import { NativeGoalEvidence, GOAL_EVIDENCE_SKILL } from './goalEvidence.js';
import { primitiveState, primitiveCandidates, executePrimitive } from './primitives.js';
import { captureWorldObservation } from '../../cognition/worldFrame.js';
import { floorActive, floorSilenced, meleeEpisode, reflexHeld } from '../../utils/floorReflexes.js';
import { floorConfig } from '../../utils/floorConfig.js';
import { linkWatchOf } from '../../utils/linkWatch.js';
import type { ReflexLedger } from '../../utils/reflexLedger.js';
import { activeActionCapabilities, cancelIdleActions, currentAction, cancelNonSurvivalActions, createMotorPort, executeAction,
  hasActiveSafetyLease, physicalActionBusy, safetyLeaseCapabilities, withActionSignal } from '../../execution/ActionExecution.js';
import { bodySkillCatalog, isDragonGoal, SkillInputError, type BodySkill } from './skillCatalog.js';
import type { BodyCandidateDraft, BodyObservation, BodyTaskContext, BodyValue } from './bodyControlContract.js';
import type { MinecraftControlCommand as Command, MinecraftControlReceipt as Receipt, MinecraftQueueProgress } from './minecraftControlContract.js';
import { conditionHolds, conditionUndecidable, conditionWords, type ActCondition } from '../../utils/actConditions.js';
import type { CommonFcaActuator } from './controlLoop.js';
import { BodyEventWatcher } from './bodyEvents.js';
import { closeInAdvised, combatOwnerOf, holdMeleeForHead } from '../../utils/combatOwner.js';

/**
 * Whether an act's first hand that moves the body is a fight (`fight` or `attack`): the planner's fight, which the melee reflex gives way to.
 * A-6 (1): the hand list is read the way the handover reads it (`firstMovingHand`): a look, a sneak, a wait, an equip of what is already held and a
 * meal at full food do not move the body, so `equip` of the sword already in hand and then `fight #same` is a fight first too.
 */
export function fightsFirst(bot: unknown, args: unknown): boolean {
  const hands = Array.isArray(args) ? args[0] as Array<{ do?: unknown }> | undefined : (args as { hands?: Array<{ do?: unknown }> } | undefined)?.hands;
  if (!Array.isArray(hands)) return false;
  const first = firstMovingHand(bot, hands as never)?.do;
  return first === 'fight' || first === 'attack';
}
import { craftDoneDespiteCut, craftWitness, type CraftWitness } from '../../utils/cutCraftRecovery.js';
import { renderActReport, takeActReport, type ActReport } from '../../utils/actReport.js';
import { GO_RESUME_MAX, GO_RESUME_MIN_SECONDS, goResumeWords, huntHand, mergeResumed, reflexCutGo, reflexKindOf, resumeBlocked, resumeHands, type ReflexKind } from './goResume.js';
import { incidentsOf, withIncidentText, type HoldRelease } from '../../utils/incidents.js';
import { createHash, randomUUID } from 'node:crypto';
import { installLife, type LifeKeeper } from '../../utils/life.js';
import { freeSlots, inventoryCount } from '../../utils/primitives/common.js';
import { findEntity, isDying } from '../../utils/primitives/use.js';
import { endermanStuckAway } from '../../utils/primitives/fight.js';
import { bedReserveNotResumedWhy, dropBedReserve, resumeBedReserve, suspendedBedReserve } from '../../utils/primitives/bedReserve.js';
import { FIGHT_THREAT_RANGE_M } from './bodyQueue.js';
import { deathLedgerOf } from '../../utils/deathLedger.js';
import { lapseOf, madenessOf, type BodyNow, type Lapse } from './lapse.js';
import type { BodyTimes, BodyVersion, HandStart, ItemOutcome } from './continueContract.js';
import { EventStore, EVENTS_SKILL } from './eventStore.js';
import { controlViewOf, type CommandTag } from './controlView.js';
import { handoverStillHolds, planHandover, stopReflexForHandover, type HandoverPlan, firstMovingHand } from '../../utils/handover.js';
import { dropReservation, noteShieldState, recentMotorOps, reserveHandover, setMotorOpSink, setShieldNoteSink } from '../../execution/ActionExecution.js';
import { setActContext } from '../../utils/actContext.js';
import { installOpLog, OpLog, opLogDirectory, opLogOf, packSummary } from '../../utils/opLog.js';
import { blackBoxOf } from '../../utils/blackbox.js';
import { bodyRevision } from '../../utils/bodyRevision.js';
import { feetCell } from '../../utils/localMap.js';
import { installPackTap, setReflexEventPrefix } from '../../utils/packEvents.js';
import { utilitiesOf } from '../../utils/utilitiesScan.js';
import { installHitRecord, recentHitsOf } from '../../utils/hitRecord.js';
import { installKillRecord, ownKillsOf } from '../../utils/killRecord.js';
import { harmCause } from '../../utils/harm.js';
import { endObservation } from '../../utils/dragonState.js';
import { liesInBed, sleptMs } from '../../utils/bedClock.js';

/** The body process's start-up id: a new one at each start. A command made for another start is not run (continue contracts, 2). */
const BODY_BOOT = `bb-${randomUUID().slice(0, 8)}`;
/** How often the server's tick is asked for (a first value, 10 s; contract 8 decides it after the load is measured). */
const TICK_EVERY_MS = 10_000;

/** A body without the incidents (a test's): nothing is held, and no world is moved. */
const NO_INCIDENTS: HoldRelease = { done: true, hold: null, unfreeze: null };

const delay = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));
/** The floor's action names, as the planner reads them in a receipt. */
const REFLEX_LABELS: Record<string, string> = { 'floor-eat': '食事', 'floor-armor': '防具の装着', 'floor-retreat': '退避', 'floor-flee': '低体力の逃走', 'floor-last-stand': '逃げ道が無い時の最後の手', 'floor-cover': '燃えて射手から見えている時に射線を切る', 'floor-melee': '近接の敵が近い時の最小の 1 手（打ち返す・間にブロック・2 段上がる・空所の縁から離れる）',
  'floor-dragon': '竜の息・火の玉・止まり木の体から離れる（エンド）', 'floor-fort': '怒ったエンダーマンに襲われて、水を置いて池の中で戦う', 'floor-spawner': '近くの銀魚のスポナーを体が先に壊しに入った', 'floor-water-hole': '水の穴にはまって動けない時の、体の出方（丸石を 1 個置く・壁を掘る）',
  'auto-swim': '泳ぎ（呼吸の確保）' };
/** A reflex's action name as the planner reads it: the table, else the name without its `floor-` / `constant:` / `auto-` prefix. */
function reflexLabel(by: string): string {
  const bare = by.replace(/^constant:/u, '');
  return REFLEX_LABELS[by] ?? REFLEX_LABELS[bare] ?? `反射（${bare.replace(/^(floor|auto)-/u, '')}）`;
}
export interface NativeBodyOptions {
  serverId: string; now?: () => number;
  /** The reflex note on receipts and the `interrupted_by_reflex` failure type (default: MINEBOT_FCA_REFLEX_OFF has no `ledger-tag`). */
  reflexTag?: boolean;
  capture(signal: AbortSignal): Promise<{ dataUrl: string; capturedAt: string }>;
  disposeCapture?(): Promise<void>;
  /** False when no first-person picture can come from this connection, so the API does not offer visual control. */
  rendererConfigured?(): boolean;
  /** Whether the body tells the API what changes while it works (bodyEvents; default: on unless MINEBOT_BODY_EVENTS=off). */
  events?: boolean;
}
/** One native bot, one ActionExecution resource arbiter, no game planner or model. */
/**
 * How long a release waits for a safety reflex that holds the body to end by itself: a meal takes about 1.6 s, a retreat at
 * most 1 s, armour under 0.5 s. With the 300 ms cleanup after it, the whole leaves room inside the 5 s an API stop or release
 * command allows (minecraftReflexAdapter, delivery included) and the 5 s of a lifecycle logout; a longer hold (a lava escape)
 * still ends held, as before.
 */
const SAFETY_RELEASE_WAIT_MS = 3000;
/**
 * How long the release after a command waits for auto-swim to have the body back at the air: a surfacing from a few blocks down takes
 * 2 to 5 s, under an ice sheet longer. Only after a command (an API stop or release keeps the 3 s above).
 */
const BREATH_RELEASE_WAIT_MS = 12_000;
/** The wait for auto-swim ends at least this long before the command's deadline: the cleanup (300 ms) and the receipt follow it. */
const RECEIPT_MARGIN_MS = 1500;
/** r10: a command waits for a reflex that holds the body, polling this often; the reflex must stay let go this long (the flee's next segment); a command with less than REFLEX_MIN_RUN_MS left is not started. */
const REFLEX_POLL_MS = 20;
const REFLEX_GRACE_MS = 80;
const REFLEX_MIN_RUN_MS = 1000;
/** Whether the act is the booking alone (one `bed_reserve` hand that books, not the one that cancels): the only act the body starts again by itself after a reflex. */
export function isBedReserveOnly(args: unknown): boolean {
  const hands = Array.isArray(args) ? args[0] as Array<{ do?: unknown; on?: unknown }> | undefined : (args as { hands?: Array<{ do?: unknown; on?: unknown }> } | undefined)?.hands;
  return Array.isArray(hands) && hands.length === 1 && hands[0]?.do === 'bed_reserve' && hands[0]?.on !== false;
}
/** bed_reserve (11/28): a booking a reflex cut off is started again after the reflex at most this many times in one command. */
const BED_RESUME_MAX = 6;
/** No command for this long, the dragon's focus goes back to the ordinary one (decisions between commands take seconds). */
const DRAGON_CATALOG_IDLE_MS = 90_000;
/**
 * The skill's own failure kind for the API to sort retries by (agreed 2026-10-14: retry the same, change the situation,
 * get material first, or fix the input). move-to's old name for "no route" is said as the agreed no_path.
 */
function failureOf(result: { failureType?: string; recoverable?: boolean }): Pick<Receipt, 'failureType' | 'recoverable'> | undefined {
  const type = typeof result.failureType === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(result.failureType)
    ? (result.failureType === 'path_not_found' ? 'no_path' : result.failureType) : undefined;
  if (!type && typeof result.recoverable !== 'boolean') return undefined;
  return { ...(type ? { failureType: type } : {}), ...(typeof result.recoverable === 'boolean' ? { recoverable: result.recoverable } : {}) };
}
/** A check before anything runs refused the command: no hand moved, so the receipt is a known failure that holds nothing (like an input of the wrong shape). */
class NotRunError extends Error {
  constructor(readonly code: string) { super(code); }
}
const NOT_RUN_WORDS: Record<string, { words: string; type: string }> = {
  BODY_SKILL_NOT_ALLOWED: { words: 'その名前の手は無いか、入力が大きすぎる', type: 'invalid_input' },
  BODY_DEADLINE: { words: '期限が過ぎていて、始められない', type: 'deadline' },
  BODY_EVIDENCE_ARGUMENTS: { words: '入力の形が正しくない（この手は入力を取らない）', type: 'invalid_input' },
  BODY_EVENTS_ARGUMENTS: { words: '入力の形が正しくない', type: 'invalid_input' },
  BODY_STALE_CANDIDATE: { words: '候補の期限か世代が古い', type: 'stale' },
  BODY_PRECONDITION: { words: '候補の前提が今は合わない', type: 'stale' },
  BODY_CANDIDATE_NOT_SUPPORTED: { words: 'その候補は実行できない', type: 'invalid_input' },
  BODY_COMMAND_UNSUPPORTED: { words: 'その種類の命令は実行できない', type: 'invalid_input' },
};
export class NativeCommonFcaBody implements CommonFcaActuator {
  private readonly catalog;
  /** What the planner is offered (the same for every task). */
  private readonly offered;
  private readonly runnable;
  private dragonTask = false;
  private running = 0;
  private idleSince = 0;
  /**
   * What the planner is offered. The body learns the task only from a command, so the dragon's focus of the remembered places with no
   * command for a while goes back to the ordinary one: the next request may be anything (fishing after the dragon).
   */
  get skills() {
    if (this.dragonTask && this.running === 0 && this.now() - this.idleSince > DRAGON_CATALOG_IDLE_MS) this.setDragonTask(false);
    return this.offered;
  }
  /** The task's kind also says which remembered places the observation puts first (the dragon's: base, portals, structures). */
  private setDragonTask(dragon: boolean) {
    this.dragonTask = dragon;
    if (this.bot.placeMemory) this.bot.placeMemory.focus = dragon ? 'dragon' : null;
  }
  private readonly goalEvidence: NativeGoalEvidence;
  readonly events?: BodyEventWatcher;
  /** Continue contracts: the life number, the connection and head ids, the events not carried by a receipt, and what the control view names. */
  readonly life: LifeKeeper;
  private connectionId = '';
  private headBoot: string | null = null;
  private readonly eventStore = new EventStore(() => this.now());
  private readonly tags = new Map<string, CommandTag>();
  private readonly waits = new Map<string, { since: number; behind: string }>();
  private cleaning: { command: string; since: number } | null = null;
  private readonly timings = new Map<string, Partial<BodyTimes>>();
  private readonly units = new Map<string, ItemOutcome>();
  private readonly opLog: OpLog;
  private tickTimer?: ReturnType<typeof setInterval>;
  private tickBusy = false;
  private lastObservedAt = 0;
  private sequence = 0;
  private connected = true;
  private imageAvailable = false;
  private lastPosition: Vec3 | null = null;
  private movedAt = 0;
  private lastSafety: Record<string, BodyValue> | null = null;
  private readonly reflexTag: boolean;
  private readonly onEnd = () => { this.connected = false; };
  private readonly onVerticalEvidence = (evidence: { kind?: string } & Record<string, unknown>) => { try {
    // The evidence's own `at` is a block's coordinates: it goes in the line as `pos`; the line's `at` stays the ISO time (the contract's form).
    const { at: cell, ...rest } = evidence as { at?: unknown } & Record<string, unknown>;
    this.opLog.note(String(evidence.kind ?? 'vertical_evidence'), { ...rest, ...(cell !== undefined ? { pos: cell } : {}) });
  } catch { /* the record is a help */ } };
  /** The running act's hand and pass, from its `minebotActStep` events (the task queue's progress in the poll); cleared when a command begins. */
  private stepProgress: Omit<MinecraftQueueProgress, 'id'> | null = null;
  private readonly onStep = (event: { index?: number; total?: number; iteration?: number; repeat?: number; status?: string }) => {
    if (event.status !== 'in_progress' || typeof event.index !== 'number' || typeof event.total !== 'number') return;
    this.stepProgress = { hand: event.index + 1, of: event.total, iteration: event.iteration ?? 1, repeat: event.repeat ?? 1 };
  };
  private readonly onProgress = (progress: any) => {
    if (progress.capability === 'auto-swim') this.lastSafety = { capability: 'auto-swim', status: String(progress.status),
      actionId: String(progress.actionId), observedAt: new Date(this.now()).toISOString() };
  };
  constructor(private readonly bot: any, private readonly options: NativeBodyOptions) {
    this.reflexTag = options.reflexTag ?? floorConfig().ledgerTag;
    // The planner is offered act, view, probe (r4) and the readers (design mb-llm-centric).
    this.catalog = bodySkillCatalog(bot.instantSkills.getSkills() as BodySkill[], bot);
    if (this.catalog.runnable.some(skill => skill.name === GOAL_EVIDENCE_SKILL.name)) throw Error('BODY_RESERVED_SKILL');
    this.offered = [...this.catalog.definitions, GOAL_EVIDENCE_SKILL];
    this.runnable = [...this.catalog.runnable, GOAL_EVIDENCE_SKILL, EVENTS_SKILL];
    this.goalEvidence = new NativeGoalEvidence(bot, () => this.now());
    if (options.events ?? process.env.MINEBOT_BODY_EVENTS !== 'off') this.events = new BodyEventWatcher(bot, () => this.now());
    bot.on('end', this.onEnd); bot.on('minebotActionProgress', this.onProgress); bot.on('minebotActStep', this.onStep);
    // Continue contracts: the body counts its own lives (5), records every effective operation from the start (8) and asks for the server's tick.
    // Built before login: bot.username arrives later. The entry is the body's own name's (read once it is known, and kept): never a shared
    // "body" entry, which the next login (the name known at once) would leave for another count in the same epoch (run 59 leg 2).
    let lifeName: string | null = bot.username ?? bot._client?.username ?? null;
    const lifeKey = () => { lifeName ??= bot.username ?? bot._client?.username ?? null; return lifeName ? `${options.serverId}|${lifeName}` : null; };
    this.life = installLife(bot, { key: lifeKey, note: (what, data) => { try { blackBoxOf(bot)?.note(what, data); } catch { /* a note is a help */ } } });
    this.opLog = opLogOf(bot) ?? installOpLog(bot, new OpLog(opLogDirectory()));
    setMotorOpSink(bot, op => this.opLog.op(op));
    setShieldNoteSink(bot, (_kind, data) => this.opLog.motorState(data));
    installPackTap(bot);
    // The block updates and pushbacks that corrected a vertical hand's counts go into the continuous record (the boundary-2 check reads them with the operations).
    bot.on('minebotVerticalEvidence', this.onVerticalEvidence);
    installHitRecord(bot, () => this.now());
    installKillRecord(bot, () => this.now());
    deathLedgerOf(bot);   // the deaths this connection sees, from the start (an attack on a creature seen to die a moment ago is "already")
    setReflexEventPrefix(bot, () => `reflex:${this.connectionId}`);
    this.tickTimer = setInterval(() => { void this.askTick(); }, TICK_EVERY_MS);
    this.tickTimer.unref?.();
  }
  /** The server's tick, as its answer says it (a frozen game or an unreadable answer is not 0 ms), told as an event. */
  private async askTick(): Promise<void> {
    const scene = incidentsOf(this.bot)?.sceneSaver();
    if (!scene || !this.events || this.tickBusy) return;
    this.tickBusy = true;
    try {
      const tick = await scene.tickQuery(() => this.now());
      this.events.emit('server.tick', 'server', { raw: tick.raw, parsedMspt: tick.parsedMspt, frozen: tick.frozen, at: tick.at, error: tick.error });
    } catch { /* a tick is a measurement; it never stops the body */ } finally { this.tickBusy = false; }
  }
  /** The loop tells the connection it runs in (the observation's bodyRun and the lapse checks use it). */
  bindConnection(connectionId: string): void { this.connectionId = connectionId; }
  /** The head's start-up id, from the last reply in this connection ("the head now", contract 2). */
  noteHead(headBoot: string): void { this.headBoot = headBoot; }
  /** A death: the loop drops what waits and stops what runs (it registers here; the life keeper's own listener is first). */
  onDeath(listener: () => void): () => void {
    this.bot.on('death', listener);
    return () => this.bot.removeListener('death', listener);
  }
  /** The loop is carrying out a stop or a release (the control view names it). */
  markCleanup(command: string | null): void { this.cleaning = command ? { command, since: this.now() } : null; }
  /** A receipt was acknowledged: the record of its events can go once its pages are taken. */
  receiptAcknowledged(command: string): void { this.eventStore.acknowledgeReceipt(command); }
  /** A skill the loop may run beside the owner's command: the offered readers and the internal `events` reader. */
  isReadOnly(skill: string | undefined): boolean { return skill === EVENTS_SKILL.name || this.runnable.find(entry => entry.name === skill)?.readOnly === true; }
  bodyVersion(): BodyVersion {
    return { revision: bodyRevision(), catalogHash: createHash('sha256').update(JSON.stringify(this.catalog.definitions)).digest('hex').slice(0, 16) };
  }
  private bodyNow(): BodyNow { return { life: this.life.view(), bodyBoot: BODY_BOOT, connectionId: this.connectionId, headBoot: this.headBoot }; }
  /** The first lapse of this command (2, 5), or null. `dimension`: whether the dimension generation counts. */
  lapseOf(command: Command, dimension: boolean): Lapse | null {
    return lapseOf(madenessOf(command.context, command.queue?.madeIn), this.bodyNow(), { dimension });
  }
  /** Whether this command moves the body (a skill that is not a reader, or a reflex operation): the ones that carry a life and are checked against the lapses. */
  movesBody(command: Command): boolean {
    if (command.kind === 'reflex') return true;
    return command.kind === 'skill' && !this.isReadOnly(command.skill);
  }
  private controlView() {
    return controlViewOf(this.bot, { commands: this.tags, cleanup: this.cleaning, waiting: this.waits }, this.now());
  }
  /**
   * R3-2 (the safety cut): the target of a fight or attack hand of an act that is alive within FIGHT_THREAT_RANGE_M of the body now (its name), else null. A target named by its kind is the nearest of the kind;
   * one named by its id is that creature; a creature that is dying does not count. The loop asks it when an item has ended without a done, before anything waiting behind it may start.
   */
  fightTargetNear(command: Command): string | null {
    try {
      if (command.kind !== 'skill' || command.skill !== 'act') return null;
      const hands = (command.arguments as { hands?: unknown } | undefined)?.hands;
      if (!Array.isArray(hands)) return null;
      for (const hand of hands as Array<{ do?: unknown; target?: unknown }>) {
        if ((hand?.do !== 'fight' && hand?.do !== 'attack') || (typeof hand.target !== 'string' && typeof hand.target !== 'number')) continue;
        const spec = typeof hand.target === 'string' && /^#\d+$/u.test(hand.target.trim()) ? Number(hand.target.trim().slice(1)) : hand.target;
        const entity = typeof spec === 'number' ? (this.bot as { entities?: Record<number, any> }).entities?.[spec] : findEntity(this.bot, spec, FIGHT_THREAT_RANGE_M);
        const at = this.bot.entity?.position;
        // end1109p07b: an enderman that stuck angry and has not come since cannot reach the body: the gate dropped the very moves out to open ground
        // (q43, q80) for #574 held on the ledges about the pocket. It is no danger to the next item.
        if (entity?.position && at && entity.position.distanceTo(at) <= FIGHT_THREAT_RANGE_M && !isDying(this.bot, entity) && !endermanStuckAway(this.bot, entity)) return String(entity.name ?? hand.target);
      }
    } catch { /* a judgement that cannot be made is no danger: the item's own end decides */ }
    return null;
  }
  /** 11/11: the commands (act items) the body's melee reflex cut off, until the loop has asked (bounded). */
  private readonly meleeCut = new Set<string>();
  /** The reflex that cut this command off, when it was the melee reflex (the engagement rule's strike), else null. The loop asks once, when the item has ended. */
  reflexCutBy(command: Command): string | null {
    return this.meleeCut.delete(command.id) ? 'floor-melee' : null;
  }
  /** Task queue: whether an item's condition holds now, and in words what is lacking when it does not. */
  check(condition: ActCondition): { ok: boolean; words: string; unknown?: boolean } {
    try {
      if (conditionHolds(this.bot, condition)) return { ok: true, words: '' };
      return { ok: false, words: conditionWords(this.bot, condition), ...(conditionUndecidable(this.bot, condition) ? { unknown: true } : {}) };
    } catch { return { ok: false, words: '前提を確かめられなかった', unknown: true }; }
  }
  /** The operator cancelled a held task (2026-10-28): its hold ends and the world moves again (`utils/incidents`). */
  async cancelIncident(id: string): Promise<HoldRelease> { return (await incidentsOf(this.bot)?.cancel(id)) ?? NO_INCIDENTS; }
  /** Run 44, resume 1: the operator resumed a held task: the head's release ends the hold and moves the world before the act is sent again. */
  async resumeIncident(id: string): Promise<HoldRelease> { return (await incidentsOf(this.bot)?.resume(id)) ?? NO_INCIDENTS; }
  /** Amendment A-12 (body): the head found a stall and asks for the hold (a release with `context.incident.take`): the world stopped, the box with its notes, the scene, the hold. */
  async takeIncident(context: BodyTaskContext): Promise<(HoldRelease & { held?: boolean; frozen?: boolean | null; freeze?: string; notHeld?: string; box?: string | null; scene?: string | null; again?: boolean }) | null> {
    const taken = await incidentsOf(this.bot)?.take(context as never);
    if (!taken) return null;
    const incident = taken.incident;
    return { done: taken.done, hold: taken.hold, unfreeze: null, held: incident ? incident.held : taken.hold !== null, frozen: incident ? incident.frozen : taken.hold !== null ? true : null,
      ...(incident?.freeze ? { freeze: incident.freeze } : {}), ...(incident?.notHeld ? { notHeld: incident.notHeld } : {}),
      box: incident ? incident.box : null, scene: incident ? incident.scene : null, ...(taken.again ? { again: true } : {}) };
  }
  /** Task queue: how far the running act is, or null when none has begun a hand. */
  /** All the time lain in a bed waiting for the morning (the loop's clocks leave it out). */
  sleptMs(): number { return sleptMs(this.bot); }
  progress(): Omit<MinecraftQueueProgress, 'id'> | null { return this.running > 0 ? this.stepProgress : null; }
  private now() { return (this.options.now ?? Date.now)(); }
  observe(): BodyObservation {
    const world = captureWorldObservation(this.bot, { threatReach: true }), now = this.now();
    const position = this.bot.entity?.position;
    if (position && (!this.lastPosition || position.distanceTo(this.lastPosition) > 0.1)) {
      this.movedAt = now; this.lastPosition = position.clone();
    }
    const moving = ['forward', 'back', 'left', 'right', 'jump'].some(name => this.bot.controlState?.[name]);
    const facts: Record<string, null | string | number | boolean> = {
      // alive is false only for a body known to be dead (health 0): a body just back in after a drop has no health yet and is not dead
      // (run 24: a reconnect was taken for a respawn and a shelter was dug on magma); `connected` says whether it is there at all.
      connected: this.connected && !!this.bot.entity, alive: typeof this.bot.health === 'number' ? this.bot.health > 0 : true,
      onGround: this.bot.entity?.onGround === true, dimension: String(this.bot.game?.dimension ?? ''),
      // Seconds since the dimension last changed (a portal), null when it has not this connection.
      dimensionSinceSec: this.bot.dimensionChange ? Math.round((now - this.bot.dimensionChange.at) / 1000) : null,
      // Digs the server did not confirm (put back by utils/digConfirmation): in all, and in the last 30 s -- a streak is a server or a link that is behind.
      digRestored: Number(this.bot.ghostBlocksRestored ?? 0), digRestoredRecent: Number(this.bot.digUnconfirmedRecent?.() ?? 0),
      linkBehind: linkWatchOf(this.bot)?.behind() === true,
      yaw: Number(this.bot.entity?.yaw ?? 0), pitch: Number(this.bot.entity?.pitch ?? 0),
      equipped: this.bot.heldItem?.name ?? null, window: this.bot.currentWindow?.type ?? null,
      danger: (this.bot.health ?? 20) <= 8 || (this.bot.oxygenLevel ?? 20) <= 6 || (world.nearbyThreats ?? []).some(t => t.distance <= 5 && t.canReachMe !== false),
      floorActive: floorActive(this.bot),
      // r10: the reflex that holds the body now (`floor-flee`, `floor-last-stand`, `floor-cover` ...), also in the gap between two of its hands, or
      // null. An act that comes now waits for it (see `afterReflex`); the head need not send one until this is null.
      reflexHeld: reflexHeld(this.bot),
      // run62 #12: what is wearing the body down now, read from its own state (`hot_floor@x,y,z`, `lava`, `in_fire`, `on_fire`, `wither`,
      // `poison`, `starve`, `drown`, `suffocation`), or null when nothing is. Never 'unknown'.
      hurtBy: (() => { try { const cause = harmCause(this.bot as any); return cause === 'environment' ? null : cause; } catch { return null; } })(),
      // What the floor's budget is holding back right now (arrow, eat, armor, budget), or null: why no reflex came.
      floorSilenced: floorSilenced(this.bot),
      // Who holds the body in a fight: `head` (the planner's fight skill runs, or began within 20 s with its target near: the floor does
      // not run or wall in), `reflex` (a floor reflex is running the body away), or null. closeInAdvised: a lone skeleton, iron, a sword,
      // health 10 or more: close in and fight rather than run (run 21).
      combatOwner: combatOwnerOf(this.bot),
      closeInAdvised: closeInAdvised(this.bot),
      stuck: !!moving && now - this.movedAt > 1500, visualRequired: false, imageAvailable: this.imageAvailable,
      rendererConfigured: this.options.rendererConfigured?.() ?? null,
      // Continue contracts (5): the life number the commands are made for.
      life: this.life.number,
    };
    // 12/1: only while she lies in a bed waiting for the morning. The head's own clocks stop by it, as the body's do (utils/bedClock).
    if (liesInBed(this.bot)) facts.sleepingInBed = true;
    // 12/16: whether the body keeps a sleep booking (and why the last one was dropped: a portal, a death, 25 minutes): the head sent sleep six times in 16 s, not knowing a portal had cleared it.
    Object.assign(facts, sleepBookingFacts(this.bot as never));
    this.lastObservedAt = now;
    const primitives = primitiveState(this.bot); Object.assign(facts, primitives.facts);
    return { schemaVersion: 1, bodyId: `minecraft:${this.options.serverId}`, sequence: ++this.sequence,
      stateAt: new Date(now).toISOString(), receivedAt: new Date(now).toISOString(), connected: facts.connected === true,
      // Run 44: the hold the body keeps (its file survives a restart), for the head to compare with its own (a hold of a task that is gone is ended).
      // Continue contracts (3): the benches, furnaces, chests and beds near, with the proof of the scan (the head's `near` is judged from it).
      state: JSON.parse(JSON.stringify({ world: { ...world, utilities: utilitiesOf(this.bot, this.sequence, now), freeSlots: freeSlots(this.bot),
        // The End fight (2026-11-02), under the names the head reads: the dragon's phase and health, the crystals left, the perch's pillar, the breath lying about. Only in the End.
        ...(() => { try { return endObservation(this.bot, now) ?? {}; } catch { return {}; } })() },
        primitives: primitives.state, activeCapabilities: activeActionCapabilities(this.bot), localSafety: this.lastSafety,
        incidentHold: incidentsOf(this.bot)?.held() ?? null,
        // Continue contracts: the life (5), the start-up and connection ids (5), who holds the body (4).
        // ownKills: the creatures the body hit and the server showed dying, 30 s (utils/killRecord). An empty list is "none"; a body without the field is an older one.
        combat: { recentHits: recentHitsOf(this.bot), ownKills: ownKillsOf(this.bot) },
        life: this.life.view(), bodyRun: { bodyBoot: BODY_BOOT, connectionId: this.connectionId }, control: this.controlView() })), facts };
  }
  candidates(observation: BodyObservation): BodyCandidateDraft[] {
    return primitiveCandidates(observation, this.now());
  }
  async execute(command: Command, signal: AbortSignal): Promise<Receipt> {
    // The task each command carries says which remembered places the observation puts first.
    if (typeof command.context?.goal === 'string') this.setDragonTask(isDragonGoal(command.context.goal));
    this.running++;
    if (command.kind === 'skill' && command.skill === 'act') this.stepProgress = null;
    const timing: Partial<BodyTimes> = {};
    this.timings.set(command.id, timing);
    if (this.movesBody(command)) this.tags.set(command.id, { command: command.id, ...(command.queue?.item ? { item: command.queue.item } : {}), life: Number(command.context?.life ?? this.life.number), since: this.now() });
    try { return this.finish(command, await this.executeCommand(command, signal, timing), timing); }
    catch (error) {
      if (!(error instanceof NotRunError)) throw error;
      const known = NOT_RUN_WORDS[error.code] ?? { words: '実行前の確かめで断られた', type: 'invalid_input' };
      this.notRun(command);
      return this.finish(command, this.receipt(command, 'failed', true, `${command.skill ?? command.kind} は${known.words}ので、何も実行していません（手は動いていない）`, undefined, { failureType: known.type, recoverable: true }), timing);
    }
    finally {
      this.running--; this.idleSince = this.now();
      this.timings.delete(command.id); this.tags.delete(command.id); this.waits.delete(command.id); this.units.delete(command.id);
    }
  }
  /** The receipt with what the contracts add (1, 8): the unit's two axes (an act) and the times the body took. The loop adds the accept and the start. */
  private finish(command: Command, receipt: Receipt, timing: Partial<BodyTimes>): Receipt {
    const endedAt = new Date(this.now()).toISOString();
    const unit = this.units.get(command.id);
    return { ...receipt, ...(unit ? { unit: { ...unit, released: receipt.inputsReleased, ...(unit.code ? {} : receipt.failureType ? { code: receipt.failureType } : {}) } } : {}),
      bodyTimes: { ...timing, ...(receipt.outcome !== 'completed' ? { failedAt: endedAt } : {}), endedAt } as BodyTimes };
  }
  /** An act that never moved the body: not started, not run (the table's `not_started` and `not_run`). */
  private notRun(command: Command): void {
    if (command.kind === 'skill' && command.skill === 'act') this.units.set(command.id, { goal: 'not_started', end: 'not_run', released: true });
  }
  private async executeCommand(command: Command, signal: AbortSignal, timing: Partial<BodyTimes>): Promise<Receipt> {
    if (command.kind === 'capture') {
      // Capture never owns motor inputs. Missing exact assets or cancelled observation are a
      // known no-image result, not an uncertain physical effect. Existing cleanup holds remain held.
      try {
        signal.throwIfAborted();
        if (!this.connected || !this.bot.entity) throw Error('BODY_DISCONNECTED');
        const image = await this.options.capture(signal); signal.throwIfAborted();
        this.imageAvailable = true;
        return this.receipt(command, 'completed', true, undefined, image);
      } catch {
        this.imageAvailable = false;
        return this.receipt(command, signal.aborted ? 'cancelled' : 'failed', true, 'BODY_CAPTURE_UNAVAILABLE');
      }
    }
    signal.throwIfAborted();
    if (!this.connected || !this.bot.entity) throw Error('BODY_DISCONNECTED');
    // Continue contracts (2, 5): a command that moves the body carries the life number and what its decision read; one that does not, or whose
    // body, connection, head, life or (first) dimension is not the one now, is not started: the hands did not move.
    if (this.movesBody(command)) {
      const lapse = this.lapseOf(command, true);
      if (lapse) {
        this.notRun(command);
        return this.receipt(command, 'failed', true, `${lapse.why}（手は動いていない）`, undefined, { failureType: lapse.code, recoverable: true });
      }
    }
    // Each skill runs for its own time (build-around-self five minutes, mine-block three), never past the command's deadline
    // (the API sets that deadline from the catalog's maxDurationMs; until it does, its two minutes still bound every skill).
    const limit = command.kind === 'skill' ? this.runnable.find(skill => skill.name === command.skill)?.maxDurationMs ?? 120_000 : 120_000;
    // A queue item's time is its own, from its start (it may have waited); any other command's is the deadline the API set.
    const givenUntil = command.queue ? this.now() + Number(command.queue.maxMs) : Date.parse(command.deadlineAt);
    // The time lain in a bed waiting for the morning is not the command's (utils/bedClock).
    const sleptBefore = sleptMs(this.bot);
    const dueBy = (): number => givenUntil + sleptMs(this.bot) - sleptBefore;
    const milliseconds = Math.min(limit, dueBy() - this.now());
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw new NotRunError('BODY_DEADLINE');
    // r10: a read-only command that runs beside another (a probe beside an act) is no part of the goal's evidence: its start would stamp
    // the evidence with its id, and its cancel would clear the attacks the act made.
    const beside = this.running > 1 && command.kind === 'skill' && this.runnable.find(skill => skill.name === command.skill)?.readOnly === true;
    if (!beside) this.goalEvidence.begin(command);
    const cancelled = () => { if (!beside) this.goalEvidence.cancel(command.context); };
    signal.addEventListener('abort', cancelled, { once: true });
    try {
      if (command.kind === 'skill' && command.skill === GOAL_EVIDENCE_SKILL.name) {
        if (!command.arguments || typeof command.arguments !== 'object' || Array.isArray(command.arguments) || Object.keys(command.arguments).length) throw new NotRunError('BODY_EVIDENCE_ARGUMENTS');
        return this.receipt(command, 'completed', true, JSON.stringify(this.goalEvidence.snapshot()));
      }
      // Continue contracts (3): the internal reader of the inventory events a receipt could not carry. It changes nothing and asks nothing of the lock.
      if (command.kind === 'skill' && command.skill === EVENTS_SKILL.name) {
        const input = command.arguments as { command?: unknown; fromSeq?: unknown; max?: unknown } | undefined;
        if (!input || typeof input.command !== 'string' || !Number.isInteger(input.fromSeq) || (input.fromSeq as number) < 0
          || (input.max !== undefined && (!Number.isInteger(input.max) || (input.max as number) < 1))) throw new NotRunError('BODY_EVENTS_ARGUMENTS');
        return this.receipt(command, 'completed', true, JSON.stringify(this.eventStore.page(input.command, input.fromSeq as number, input.max as number | undefined)));
      }
      let capability: string, work: () => Promise<{ success: boolean; result: string; failureType?: string; recoverable?: boolean }>;
      let args: unknown[] = [];
      if (command.kind === 'skill') {
        let resolved: ReturnType<typeof this.catalog.resolve>;
        try { resolved = this.catalog.resolve(command.skill ?? '', command.arguments ?? {}); }
        catch (error) {
          // A hand whose input has the wrong shape ran nothing: a known failure the body is not held by, and the words say which field to mend.
          if (error instanceof SkillInputError) { this.notRun(command); return this.receipt(command, 'failed', true, error.words, undefined, { failureType: 'invalid_input', recoverable: true }); }
          if (error instanceof Error && error.message === 'BODY_SKILL_NOT_ALLOWED') throw new NotRunError('BODY_SKILL_NOT_ALLOWED');
          throw error;
        }
        // `args` is read when the skill runs: a go cut by a reflex is run again with the hands left (goResume, below).
        capability = resolved.skill.skillName; args = resolved.args; work = () => resolved.skill.run(...args);
      } else if (command.kind === 'reflex' && command.operation) {
        const operation = command.operation, candidate = operation.candidate;
        if (JSON.stringify(operation.context) !== JSON.stringify(command.context) || candidate.sessionId !== command.context.sessionId
          || candidate.generation !== command.context.generation || candidate.taskRevision !== command.context.taskRevision
          || Date.parse(candidate.expiresAt) <= this.now() || Date.parse(operation.deadlineAt) <= this.now()) throw new NotRunError('BODY_STALE_CANDIDATE');
        const observation = this.observe();
        if (candidate.preconditions.some(item => observation.facts[item.key] !== item.value)) throw new NotRunError('BODY_PRECONDITION');
        // Only arguments generated by this adapter are admitted; no provider authored operation is executable.
        const current = this.candidates(observation).find(item => item.kind === candidate.kind && item.operation === candidate.operation
          && JSON.stringify(item.arguments) === JSON.stringify(candidate.arguments));
        if (!current || current.preconditions.some(required => !candidate.preconditions.some(p => p.key === required.key && p.value === required.value))
          || candidate.kind !== 'action' || candidate.maxDurationMs > 5000) throw new NotRunError('BODY_CANDIDATE_NOT_SUPPORTED');
        capability = 'common-fca-reflex';
        work = async () => {
          await executePrimitive(this.bot, createMotorPort(this.bot), candidate, signal);
          return { success: true, result: 'bounded primitive finished' };
        };
      } else throw new NotRunError('BODY_COMMAND_UNSUPPORTED');
      // A command is what idle work (a pickup walk) yields to, at once; then the ledger's position is taken, so only what the
      // reflexes do from here on is told with this command's result.
      // A read-only query (get-position and the like) does not need the body: it never cancels idle work.
      // The action's own id, so a reflex that cut off another action of the same name is not blamed for this one.
      let actionId: string | undefined;
      // A craft is remembered by what the pack held when it began: a reflex that cuts it off after the piece is made (the armour
      // reflex wears it at once) must not turn a made piece into a failure (run 21, below).
      const crafted: { witness: CraftWitness | null } = { witness: null };
      const started = work;
      const readOnly = command.kind === 'skill' && this.runnable.find(skill => skill.name === capability)?.readOnly === true;
      const lapsedAfterLock: { value: Lapse | null } = { value: null };
      work = () => {
        // Continue contracts (2, 5): in the moment the lock is taken (the third place the lapses are looked at): a death or a changed connection
        // while the command waited for the lock ends it here, before any operation.
        if (!readOnly) {
          lapsedAfterLock.value = this.lapseOf(command, true);
          if (lapsedAfterLock.value) return Promise.resolve({ success: false, result: `${lapsedAfterLock.value.why}（手は動いていない）`, failureType: lapsedAfterLock.value.code, recoverable: true });
        }
        actionId = currentAction(this.bot)?.progress.actionId; crafted.witness = craftWitness(this.bot as never, capability, args); return started();
      };
      if (!readOnly) cancelIdleActions(this.bot, 'fca_command');
      if (command.kind === 'skill' && !readOnly) this.events?.begin(command);
      const ledger: ReflexLedger | undefined = this.reflexTag ? this.bot.reflexLedger : undefined;
      let mark = ledger?.mark() ?? 0;
      // r10 (run 34, +576: an urgent act met a flee that was digging down; it waited for the lock behind the reflex, was handed the lock in
      // the moment between two of the flee's segments and cut by the next, and its receipt came 4 s later, at its deadline, bare): a command
      // that moves the body and comes while a reflex holds it waits for the reflex to let go, and starts then (the time left of its deadline
      // is its time); the receipt says it did. If the reflex does not let go in time the command is not started, and that is said.
      let lead = '';
      let runMs = milliseconds;
      let handoverPlan: HandoverPlan | null = null;
      let handoverAt = 0;
      if (!readOnly && command.kind === 'skill') {
        // Run 45 (+929): the planner's fight at a zombie waited 6.4 s for the melee reflex (a hand, then the next, each 2 blows) and began after
        // she died. A fight act that comes while the melee reflex is at it takes the fight over: the melee starts no next hand (a fight of the
        // planner's holds it), and the act waits only for the hand that runs.
        const yieldMelee = capability === 'act' && fightsFirst(this.bot, args) && meleeEpisode(this.bot) ? holdMeleeForHead(this.bot) : null;
        // Continue contracts (4): an act for the very enemy the melee reflex (or a last stand's hit) is after takes the body from it at once: the
        // reservation first, then the reflex is stopped for the reason `handover` (the shield stays up, the keys are let go), and the act gets the lock and
        // the shield's right in the same moment. Nothing else is taken from: a flee, lava, a wall, a retreat, a dig out, breath, a meal, armour.
        if (capability === 'act' && fightsFirst(this.bot, args)) {
          handoverPlan = planHandover(this.bot, { hands: args[0] });
          if (handoverPlan) {
            handoverAt = Date.now();
            reserveHandover(this.bot, { fromActionId: handoverPlan.actionId, reflex: handoverPlan.reflex, target: handoverPlan.target,
              life: Number(command.context?.life ?? this.life.number), forCommand: command.id, shield: handoverPlan.shield });
            stopReflexForHandover(this.bot, handoverPlan);
            noteShieldState(this.bot, 'stop', { command: command.id, reflex: handoverPlan.reflex });
            this.waits.set(command.id, { since: this.now(), behind: handoverPlan.reflex });
            // The reflex's action settles (a few milliseconds); within the reservation's window the lock is ours without the usual grace.
            while (Date.now() - handoverAt < 300 && !signal.aborted && (physicalActionBusy(this.bot) || reflexHeld(this.bot))) await delay(2);
            this.waits.delete(command.id);
            timing.reflexWaitMs = Date.now() - handoverAt;
            // The reflex was stopped by us: the note of its cut is not a reflex that took the body from this act.
            mark = ledger?.mark() ?? 0;
          }
        }
        let held: { by: string; ms: number; outcome: 'free' | 'late' | 'aborted' } | null;
        try {
          if (!handoverPlan) this.waits.set(command.id, { since: this.now(), behind: reflexHeld(this.bot) ?? '-' });
          held = await this.afterReflex(signal, dueBy());
        } finally { yieldMelee?.(); this.waits.delete(command.id); }
        if (held) {
          timing.reflexWaitMs = (timing.reflexWaitMs ?? 0) + held.ms;
          const short = held.by.replace(/^constant:/u, '').replace(/^(floor|auto)-/u, '');
          const who = `反射 ${short}（${reflexLabel(held.by)}）`, waited = `${(held.ms / 1000).toFixed(1)}秒`;
          if (handoverPlan) dropReservation(this.bot, 'expired');
          if (held.outcome === 'aborted') { this.notRun(command); return this.receipt(command, 'cancelled', true, `${who}の最中に取り消された（始める前。${waited}待った。体は何も動かしていない）`); }
          if (held.outcome === 'late') {
            this.notRun(command);
            return this.receipt(command, 'failed', true, `${who}の最中で、時間内に放されなかったため始められなかった（${waited}待った。体は何も動かしていない）。放された後に頼み直す`,
              undefined, { failureType: 'interrupted_by_reflex', recoverable: true });
          }
          lead = `${who}の最中のため、放された後に始めた（待ち ${waited}）`;
          runMs = Math.min(limit, dueBy() - this.now());
        }
      }
      // 2026-10-28: a task held on a heavy failure runs no act until the resume that names the hold (utils/incidents).
      const incidents = command.kind === 'skill' && capability === 'act' ? incidentsOf(this.bot) : null;
      // Amendment A-12 (body): an act that carries the head's take holds the task first (the act is then refused as held, with the incident in the receipt); a world that cannot be stopped
      // is not held: the act runs, and its receipt carries the incident (`notHeld`).
      const taken = incidents && (command.context as { incident?: { take?: unknown } } | undefined)?.incident?.take ? await incidents.take(command.context as never).catch(() => null) : null;
      const heldWords = incidents ? await incidents.beforeAct(command.context as never) : null;
      if (heldWords) {
        this.notRun(command);
        const words = taken?.incident ? withIncidentText(JSON.stringify({ held: heldWords }), taken.incident) : heldWords;
        return this.receipt(command, 'failed', true, words, undefined, { failureType: 'held', recoverable: false });
      }
      try {
      const actStartedAt = Date.now();
      const pearlsHeldNow = (): number => { try { return inventoryCount(this.bot as never, 'ender_pearl'); } catch { return 0; } };
      /** When each hand of the act running now began (by its number in that run): what a cut go has used of its seconds. */
      const handStarts = new Map<number, number>();
      // Continue contracts (3, 8): what the act knows of the command (ids for its events, where each hand began, the lapses before each hand).
      const beginActContext = () => {
        setActContext(this.bot, { command: command.id, ...(command.queue?.item ? { item: command.queue.item } : {}), ...(command.queue?.queue ? { queue: command.queue.queue } : {}),
          life: Number(command.context?.life ?? this.life.number), ...(this.headBoot ? { headBoot: this.headBoot } : {}), bodyBoot: BODY_BOOT,
          onHandStart: info => { handStarts.set(info.hand, Date.now()); this.recordHandStart(command, info); },
          lapse: first => { const bad = this.lapseOf(command, first); return bad ? { code: bad.code, why: bad.why } : null; } });
        (this.bot as { nextObsSeq?: () => number }).nextObsSeq = () => this.sequence + 1;
      };
      timing.startedAt = new Date(actStartedAt).toISOString();
      let result: Awaited<ReturnType<typeof executeAction>>;
      const runAct = async (ms: number, handover?: typeof handoverPlan) => {
        if (capability === 'act') beginActContext();
        try {
          return await withActionSignal(this.bot, signal, () => executeAction(this.bot, capability, ms,
            work, { waitForQuiescence: true, ...(handover ? { handover: { command: command.id, verify: () => handoverStillHolds(this.bot, handover, Number(command.context?.life ?? this.life.number)) } } : {}) }));
        } finally { if (capability === 'act') { setActContext(this.bot, null); this.opLog.setScope(null); } }
      };
      result = await runAct(runMs, handoverPlan);
      // bed_reserve (11/28, the 21st run): the act whose only hand is the booking was cut by a reflex (the lease of the reflex ends every action). The booking is kept by the hand with what is left of it;
      // here the body waits for the reflex to let go (the same wait a command gets, `afterReflex`) and starts the act again, so that the burst does not depend on the head's next turn (4 to 11 seconds).
      // The head gets the one receipt of the last run, with the count of the stops and the waits in its first words.
      let bedWaits = 0, bedWaitedMs = 0, bedNotResumed = '';
      if (capability === 'act' && !readOnly && isBedReserveOnly(args)) {
        // Why a cut booking was not started again, in plain words (the head reads it where the receipt tells of the stop).
        while (!result.success && !signal.aborted && bedWaits < BED_RESUME_MAX) {
          const left = suspendedBedReserve(this.bot);
          if (!left) { bedNotResumed = bedReserveNotResumedWhy(this.bot) ?? ''; break; }
          const waited = await this.afterReflex(signal, dueBy());
          if (waited && waited.outcome !== 'free') { bedNotResumed = waited.outcome === 'late' ? '反射が放されるのを待ったが、命令の残り時間に間に合わなかったため' : '命令が取り消されたため'; break; }
          if (waited) bedWaitedMs += waited.ms;
          const remaining = Math.min(limit, dueBy() - this.now());
          if (signal.aborted) { bedNotResumed = '命令が取り消されたため'; break; }
          if (remaining < 5_000) { bedNotResumed = '命令の残り時間が 5 秒に満たないため'; break; }
          if (!suspendedBedReserve(this.bot) || !resumeBedReserve(this.bot)) { bedNotResumed = bedReserveNotResumedWhy(this.bot) ?? '予約がもう残っていなかったため'; break; }
          bedWaits++;
          result = await runAct(remaining);
        }
        if (!result.success && !signal.aborted && bedWaits >= BED_RESUME_MAX && suspendedBedReserve(this.bot)) bedNotResumed = `反射が ${BED_RESUME_MAX} 回続けて入ったため`;
        // A booking that is left cut (no time, the command ended, the reflex came again and again) is forgotten: the head books again from what the receipt says is left.
        dropBedReserve(this.bot);
      }
      if (bedWaits > 0) lead = [lead, `ベッド爆破の予約が反射のため ${bedWaits} 回止まり、そのたびに反射が放された後で体が再開した（反射を待った時間は合わせて ${(bedWaitedMs / 1000).toFixed(1)}秒）`].filter(Boolean).join('。');
      if (bedNotResumed) lead = [lead, `ベッド爆破の予約は、${bedNotResumed}、再開しないで捨てた（残りが要るなら、頭がこの残りで予約し直す）`].filter(Boolean).join('。');
      // 11/29 (the End run): a go a reflex cut in the middle (the dragon's breath, the melee step) is gone on by the body once the reflex has let go (goResume), with the hands
      // after it, at most GO_RESUME_MAX times; unsafe (low health, an enemy still near, the place in the breath) or past the cap, it goes back to the head with why.
      let heldAct: ActReport | null = null;
      if (capability === 'act' && !readOnly && command.kind === 'skill' && !isBedReserveOnly(args) && !result.success && !signal.aborted) {
        const kinds: ReflexKind[] = [];
        let resumes = 0, waitedMs = 0, cutAt = 0, handedBack = '', resumedWhat = 'go';
        for (;;) {
          const report = takeActReport(this.bot, actStartedAt);
          if (!report) break;
          heldAct = heldAct ? mergeResumed(heldAct, report, cutAt) : report;
          if (result.success || signal.aborted) break;
          const hands = args[0] as Array<Record<string, unknown>>;
          const cut = Array.isArray(hands) ? reflexCutGo(report, hands, args[5]) : null;
          if (!cut) break;
          kinds.push(reflexKindOf(report.stoppedWhy));
          if (resumes >= GO_RESUME_MAX) { handedBack = `続けた回数が上限の ${GO_RESUME_MAX} 回に達したため`; break; }
          const goBegan = handStarts.get(cut.index + 1) ?? actStartedAt;
          const waited = await this.afterReflex(signal, dueBy());
          if (waited && waited.outcome !== 'free') { handedBack = waited.outcome === 'late' ? '反射が放されるのを命令の残り時間内に待てなかったため' : '命令が取り消されたため'; break; }
          if (waited) waitedMs += waited.ms;
          const remaining = Math.min(limit, dueBy() - this.now());
          // The kind's hunt (a fight hand at enderman): told in its own words; its `pearls` is a total carried, so what is carried now says whether it is done.
          const hunting = huntHand(hands[cut.index] as never);
          resumedWhat = hunting ? 'エンダーマン狩り' : 'go';
          const next = resumeHands(hands, cut.index, (Date.now() - goBegan) / 1000);
          const blocked = signal.aborted ? '命令が取り消されたため' : remaining < 5_000 ? '命令の残り時間が 5 秒に満たないため'
            : next.seconds < GO_RESUME_MIN_SECONDS ? `${resumedWhat} の秒数がほぼ尽きていたため` : resumeBlocked(this.bot as never, hands[cut.index], hunting ? pearlsHeldNow() : 0);
          if (blocked) { handedBack = blocked; break; }
          cutAt += cut.index + 1;
          args = [next.hands, ...args.slice(1)];
          resumes++;
          handStarts.clear();
          result = await runAct(remaining);
        }
        if (kinds.length && (resumes > 0 || handedBack)) lead = [lead, goResumeWords(kinds, resumes, waitedMs, handedBack, resumedWhat)].filter(Boolean).join('。');
      }
      const trace = (result as { execution?: { lockAt?: number; firstMotorAt?: number; motorOps?: number } }).execution;
      if (trace?.lockAt) timing.lockAt = new Date(trace.lockAt).toISOString();
      if (trace?.firstMotorAt) timing.firstMotorAt = new Date(trace.firstMotorAt).toISOString();
      if (typeof trace?.motorOps === 'number') timing.motorOps = trace.motorOps;
      let outcome: Receipt['outcome'] = signal.aborted ? 'cancelled' : result.success ? 'completed' : 'failed';
      const released = readOnly || await this.release(AbortSignal.timeout(300), dueBy() - RECEIPT_MARGIN_MS);
      let failure = outcome === 'failed' ? failureOf(result) : undefined;
      let text = result.result;
      // A body reflex that took the body (a meal, a step back from a creeper) is not the model's failure: say so, and let it
      // look at the world again. Never for an API cancel, an operator stop or a deadline (those are `cancelled` / `timeout`).
      const cut = ledger && outcome === 'failed' && !signal.aborted && result.failureType === 'interrupted' ? ledger.cutOff(mark, capability, actionId) : undefined;
      // Run 21: the armour reflex wears a piece the moment the craft has put it in the pack and cancels the craft with it. The piece
      // exists (carried or worn): the command did what it was for, so it is a success, not an `interrupted_by_reflex` that makes the
      // planner drop the rest of its response. Judged after the release, so the pack is what the reflex left it.
      const made = cut && crafted.witness ? craftDoneDespiteCut(this.bot as never, crafted.witness) : null;
      if (cut && made) {
        outcome = 'completed'; failure = undefined;
        text = `${made.text}。体の反射「${reflexLabel(cut.by)}」が先に動いたため中断の形になりましたが、クラフトは完了しています`;
      } else if (cut) {
        failure = { failureType: 'interrupted_by_reflex', recoverable: true };
        text = `${text ?? capability}。体の反射「${reflexLabel(cut.by)}」が先に動いたため中断（反射が終わってから、観測を見て再開できる）`;
      }
      const note = ledger?.noteSince(mark);
      // An act says its own steps (utils/actReport): when a reflex or a cancel cut it, the action layer's answer is a bare
      // "interrupted", so the act's report is told instead, with the reflex's note and the map as it is after the reflex let go.
      const act = capability === 'act' ? (heldAct ?? takeActReport(this.bot, actStartedAt)) : null;
      if (lapsedAfterLock.value) {
        // The lock came, and the lapse was found in that moment: no hand began.
        this.notRun(command);
        return this.receipt(command, 'failed', released, text, undefined, { failureType: lapsedAfterLock.value.code, recoverable: true });
      }
      if (act) {
        // Continue contracts (4): a handover that was planned but not taken (the window passed, the reflex was replaced) is told as not confirmed.
        if (handoverPlan && !act.handover) act.handover = { from: handoverPlan.reflex, target: handoverPlan.target, waitedMs: Math.max(0, Date.now() - handoverAt),
          reflexSettledAt: new Date(handoverAt).toISOString(), confirmed: false, shield: handoverPlan.shield ? 'lowered' : 'none' };
        // Continue contracts (3): all the events of this act are kept for the head until it has them; the receipt carries as many as fit.
        this.eventStore.add(command.id, act.events ?? []);
        text = renderActReport(this.bot, act, note, lead || undefined);
        if (!/"eventsMore"/u.test(text)) this.eventStore.markComplete(command.id);
        // 2026-10-28: an act that did not succeed writes the black box (a heavy one also the scene, and holds a task that asked for it); the
        // receipt says which (`incident`), so that the head can hold the task and the operator can find the files.
        const incident = (incidents ? await incidents.afterAct(command, act, Date.now() - actStartedAt).catch(() => null) : null) ?? taken?.incident ?? null;
        text = withIncidentText(text, incident);
        if (outcome === 'failed' && !failure) failure = { failureType: act.failureType ?? 'failed', recoverable: true };
        if (outcome === 'failed' && act.stoppedBy === 'reflex') failure = { failureType: 'interrupted_by_reflex', recoverable: true };
        const deciding = act.lines.find(line => (line.status === 'stopped' || line.status === 'failed') && line.code) ?? act.lines.find(line => line.status === 'stopped');
        const unitCode = deciding?.code ?? act.failureType;
        if (cut?.by === 'floor-melee') { this.meleeCut.add(command.id); if (this.meleeCut.size > 32) this.meleeCut.delete(this.meleeCut.values().next().value as string); }
        this.units.set(command.id, { goal: act.outcome?.goal ?? 'unknown', end: act.outcome?.end ?? 'finished', released, ...(unitCode ? { code: unitCode } : {}) });
        return this.receipt(command, outcome, released, text, undefined, failure);
      }
      if (capability === 'act') this.units.set(command.id, { goal: outcome === 'completed' ? 'done' : 'unknown', end: signal.aborted ? 'cut' : 'finished', released });
      if (lead) text = text ? `${lead}。${text}` : lead;
      if (note) text = `${(text ?? '').slice(0, 16_000 - note.length - 1)}${text ? ' ' : ''}${note}`;
      return this.receipt(command, outcome, released, text, undefined, failure);
      } finally { incidents?.endAct(); }
    } finally { signal.removeEventListener('abort', cancelled); this.events?.end(command.id); }
  }
  /** The body's record of where a hand began (8): the time, the feet, health, the pack, who held the body, the last 16 operations. */
  private recordHandStart(command: Command, info: { hand: number; pass: number }): void {
    try {
      const feet = feetCell(this.bot);
      const life = Number(command.context?.life ?? this.life.number);
      this.opLog.setScope({ command: command.id, ...(command.queue?.item ? { item: command.queue.item } : {}), hand: info.hand, pass: info.pass, life });
      const record: HandStart = {
        ids: { command: command.id, ...(command.queue?.item ? { item: command.queue.item } : {}), ...(command.queue?.queue ? { queue: command.queue.queue } : {}),
          hand: info.hand, ...(info.pass > 1 ? { pass: info.pass } : {}), life, bodyBoot: BODY_BOOT, ...(this.headBoot ? { headBoot: this.headBoot } : {}),
          obsSeq: this.sequence, obsAt: new Date(this.lastObservedAt || this.now()).toISOString() },
        at: new Date(this.now()).toISOString(), pos: feet ?? { x: 0, y: 0, z: 0 }, hp: Math.round((this.bot.health ?? 0) * 10) / 10,
        food: this.bot.food ?? 0, saturation: Math.round((this.bot.foodSaturation ?? 0) * 10) / 10, inventory: packSummary(this.bot),
        holder: this.controlView().holder,
        lastOps: recentMotorOps(this.bot).map(op => ({ at: new Date(op.at).toISOString(), op: op.op, ...(op.detail ? { detail: op.detail } : {}) })),
      };
      this.opLog.handStart(record);
    } catch { /* the record never stops a hand */ }
  }
  /**
   * r10: waits while a reflex holds the body (`reflexHeld`), until it lets go and stays let go for REFLEX_GRACE_MS (the flee's next segment
   * follows its last within a tick), the command's deadline is within REFLEX_MIN_RUN_MS (`late`), or the command is cancelled (`aborted`).
   * Null when no reflex held the body to begin with; `free` otherwise, with the reflex first met (or last seen) and how long it was waited for.
   */
  private async afterReflex(signal: AbortSignal, deadline: number): Promise<{ by: string; ms: number; outcome: 'free' | 'late' | 'aborted' } | null> {
    let by = reflexHeld(this.bot);
    if (!by) return null;
    const began = Date.now(), until = deadline - REFLEX_MIN_RUN_MS;
    for (;;) {
      if (signal.aborted) return { by, ms: Date.now() - began, outcome: 'aborted' };
      if (this.now() >= until) return { by, ms: Date.now() - began, outcome: 'late' };
      const held = reflexHeld(this.bot);
      if (held) by = held;
      else {
        await delay(REFLEX_GRACE_MS);
        if (!reflexHeld(this.bot)) return { by, ms: Date.now() - began, outcome: 'free' };
        continue;
      }
      await delay(REFLEX_POLL_MS);
    }
  }
  private receipt(command: Command, outcome: Receipt['outcome'], inputsReleased: boolean, result?: string, image?: Receipt['image'],
    failure?: Pick<Receipt, 'failureType' | 'recoverable'>): Receipt {
    const observedAt = new Date(this.now()).toISOString();
    return { id: command.id, connectionId: command.connectionId, outcome, inputsReleased, observedAt,
      ...(result ? { result: result.slice(0, 16_000) } : {}), ...(image ? { image } : {}), ...(failure ?? {}),
      ...(command.operation ? { action: { schemaVersion: 1, operationId: command.operation.operationId, bodyId: command.context.bodyId,
        sessionId: command.context.sessionId, generation: command.context.generation, outcome, inputsReleased, observedAt,
        evidenceId: command.id, observation: this.observe() } } : {}) };
  }
  async release(signal: AbortSignal, until = Infinity): Promise<boolean> {
    cancelNonSurvivalActions(this.bot, 'common_fca_release');
    // Critical air reflex owns the same arbiter; never acknowledge stopped while it is moving. A safety reflex (the floor's
    // eat/armour/retreat, lava, breath) ends by itself within seconds: wait for it, bounded, instead of reporting the body held
    // (2026-10-14 review: an interrupted action came back inputsReleased=false and every later command was refused).
    // Only a caller still waiting gets the extension; one that has already given up is answered at once, as before.
    // Surfacing for air takes longer than a meal: run 19 had two commands come back held (the API's FCA_BODY_OUTCOME_UNKNOWN and
    // a recovery of 17 s and 3 s) while auto-swim took 3.3 s and longer to reach the air. It is waited for up to
    // BREATH_RELEASE_WAIT_MS, not past `until` (the command's own deadline less the cleanup and receipt time) unless the 3 s every
    // safety reflex gets reach further. Only after a skill command (an `until` given): an API stop or release keeps the 3 s. Once
    // auto-swim has been seen holding the body, the longer bound stays (a meal that follows the surfacing does not cut it short).
    const extend = !signal.aborted, started = Date.now();
    let breathing = false;
    const bound = () => {
      breathing ||= Number.isFinite(until) && safetyLeaseCapabilities(this.bot).includes('auto-swim');
      return breathing ? Math.max(started + SAFETY_RELEASE_WAIT_MS, Math.min(until, started + BREATH_RELEASE_WAIT_MS)) : started + SAFETY_RELEASE_WAIT_MS;
    };
    // end1108h17 S7 (11/8): at a blaze camp the cover reflex stepped twice, 48 ms apart. The release waited for the first, and the second
    // began while the plugin cleanup awaited: the receipt said inputs held, the head declared the outcome unknown and the task paused 21 s
    // into the run. A safety reflex that begins during the release is waited for too, within the same bound.
    for (let round = 0; ; round += 1) {
      let waited = round > 0;
      while (physicalActionBusy(this.bot)) {
        // One that began during the cleanup is waited for only within the bound, whether or not the caller still waits.
        if (signal.aborted || round > 0) {
          if (!extend || !hasActiveSafetyLease(this.bot) || Date.now() >= bound()) return false;
          waited = true;
        }
        await delay(10);
      }
      // The caller's time was spent waiting for the safety reflex: the cleanup that follows gets its own short bound.
      if (waited) signal = AbortSignal.timeout(300);
      try {
        if (signal.aborted) return false;
        let removeAbort = () => {};
        const interrupted = new Promise<false>(resolve => { const abort = () => resolve(false);
          signal.addEventListener('abort', abort, { once: true }); removeAbort = () => signal.removeEventListener('abort', abort); });
        try {
          const stopped = await Promise.race([Promise.resolve(this.bot.collectBlock?.cancelTask?.()).then(() => true), interrupted]);
          if (!stopped || signal.aborted) return false;
        } finally { removeAbort(); }
        // A critical safety owner may start while plugin cleanup awaited: waited for as above (a non-safety one still answers held).
        if (physicalActionBusy(this.bot)) {
          if (extend && hasActiveSafetyLease(this.bot) && Date.now() < bound()) continue;
          return false;
        }
        this.bot.pathfinder?.stop(); this.bot.pathfinder?.setGoal(null);
        this.bot.stopDigging?.(); this.bot.deactivateItem?.(); this.bot.clearControlStates();
        return !physicalActionBusy(this.bot) && !Object.values(this.bot.controlState ?? {}).some(Boolean);
      } catch { return false; }
    }
  }
  closeEvidence(context: Command['context']): void { this.goalEvidence.cancel(context); }
  async dispose(): Promise<void> {
    clearInterval(this.tickTimer);
    this.bot.removeListener('minebotVerticalEvidence', this.onVerticalEvidence);
    setMotorOpSink(this.bot, null);
    this.goalEvidence.dispose();
    this.bot.removeListener('end', this.onEnd); this.bot.removeListener('minebotActionProgress', this.onProgress); this.bot.removeListener('minebotActStep', this.onStep);
    await this.options.disposeCapture?.();
  }
}
