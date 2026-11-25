import { companionPrimaryModel, type CompanionPrimaryModel } from './companionPrimaryModel.js';
import { randomUUID } from 'node:crypto';
import type { GameMomentDetail, GameMomentType } from './companionGameMoments.js';

/**
 * Minebot as Shannon's Minecraft body (shannon-ios docs/minecraft-body-contract.md). Her one mind is the
 * companion server: it writes what she says in game chat, remembers who said what, and keeps her death as an
 * experience. The body only sends what a player wrote to her and closed game facts, never coordinates,
 * inventories or chat she was not part of.
 */
export interface CompanionTurn {
  reply: string;
  /** `request`: the task was queued as a request on the companion; the claim loop takes it, the body does not act on it here. */
  intent?: { kind: 'none' | 'task' | 'stop'; goal: string; request?: { id: string } };
  duplicate: boolean;
  ignored?: string;
}

/** The body's present, sent with each turn so her mind knows what she is doing. Game state only. */
export interface CompanionBodyNow {
  task?: string;
  dimension?: 'overworld' | 'the_nether' | 'the_end';
  health?: number;
  food?: number;
  timeOfDay?: 'day' | 'night' | 'dawn' | 'dusk';
  recentAdvancements?: string[];
  busyWith?: 'campaign' | 'request' | 'idle';
}

/** A request her mind queued for this body (phase 4): from the owner's phone, voice, or his own game chat. */
export interface CompanionRequest {
  id: string;
  goal: string;
  surface: 'text' | 'voice' | 'minecraft';
  createdAt: string;
  leaseExpiresAt: string;
  primaryModel?: CompanionPrimaryModel;
}

export type CompanionProgressPhase = 'accepted' | 'started' | 'working';
export type CompanionReportOutcome = 'done' | 'failed' | 'stopped';
export type CompanionReportCode = 'gave_up' | 'died' | 'error' | 'timeout' | 'queue_full' | 'run_over' | 'cancelled' | 'unsupported' | 'unknown';
export interface CompanionGained { item: string; count: number }

/** The operations on the request queue the head keeps (docs/minecraft-body-contract.md, `POST /v1/body/minecraft/queue`). */
export type QueueOp = 'add' | 'delete' | 'move' | 'start' | 'stop' | 'cancel' | 'hold' | 'resume';
export type QueuePlacement = 'end' | 'next' | 'now';
export type QueueEntryState = 'queued' | 'running' | 'paused' | 'stopped' | 'done' | 'failed' | 'cancelled';
export interface QueueEntryView {
  id: string; seq: number; goal: string; state: QueueEntryState; pos: number; origin: string; taskId?: string; createdAt: string; note?: string;
}
export interface QueueSnapshot { rev: number; autoRun: boolean; entries: QueueEntryView[]; recent: QueueEntryView[] }
export interface QueueArgs { id?: string; before?: string | null; goal?: string; placement?: QueuePlacement; requestId?: string }
/** The head's answer to an operation: `code` is ok, not_found, bad_state, running, queue_full or invalid; `waiting: 'body'` when the body has no frame yet. */
export interface QueueReply { ok: boolean; code: string; waiting?: 'body'; queue?: QueueSnapshot }

/** The owner's hand on one node of a request's plan (the head's `POST /v1/body/minecraft/plan`): skip it, hold it, put it back. The request goes on. */
export type PlanOpName = 'skip' | 'hold' | 'resume';
/**
 * The head's answer: `code` is ok, no_task, no_plan, no_such_node, ambiguous, node_done, not_blocked, unchanged or invalid; `unsupported` is ours, for a head
 * that does not know the route (older: it answers 404), so the mod is told 「まだ使えません」 instead of nothing.
 */
export interface PlanOpReply { ok: boolean; code: string; node?: { id: string; title: string }; detail?: string }

const QUEUE_STATES: readonly string[] = ['queued', 'running', 'paused', 'stopped', 'done', 'failed', 'cancelled'];
const plain = (value: unknown, max: number): string => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
function queueEntry(value: unknown): QueueEntryView | null {
  const entry = value as Partial<QueueEntryView> | null;
  if (!entry || typeof entry.id !== 'string' || !entry.id || !QUEUE_STATES.includes(String(entry.state))) return null;
  return { id: entry.id.slice(0, 64), seq: Number.isFinite(Number(entry.seq)) ? Number(entry.seq) : 0, goal: plain(entry.goal, 120), state: entry.state as QueueEntryState,
    pos: Number.isFinite(Number(entry.pos)) ? Number(entry.pos) : 0, origin: plain(entry.origin, 16), createdAt: plain(entry.createdAt, 40),
    ...(typeof entry.taskId === 'string' && entry.taskId ? { taskId: entry.taskId.slice(0, 64) } : {}), ...(entry.note ? { note: plain(entry.note, 80) } : {}) };
}
/** The queue as the head sent it, kept as far as it is well formed (at most 40 waiting and 10 ended lines); null when it is not a queue. */
export function queueSnapshot(value: unknown): QueueSnapshot | null {
  const raw = value as { rev?: unknown; autoRun?: unknown; entries?: unknown; recent?: unknown } | null;
  if (!raw || typeof raw.rev !== 'number' || !Array.isArray(raw.entries)) return null;
  const list = (items: unknown, max: number) => (Array.isArray(items) ? items : []).map(queueEntry).filter((entry): entry is QueueEntryView => !!entry).slice(0, max);
  return { rev: raw.rev, autoRun: raw.autoRun === true, entries: list(raw.entries, 40), recent: list(raw.recent, 10) };
}

export interface CompanionBodyOptions {
  /** Loopback only: the body talks to a companion on the same machine. */
  baseUrl: string;
  /** The paired device token of this body. */
  token: string;
  serverId: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  /** Exact primary models supported by this executor and its configured credentials. */
  supportedPrimaryModels?: () => readonly string[];
}

const TURN_TIMEOUT_MS = 30_000;
const EVENT_TIMEOUT_MS = 5_000;
/** The head answers the stop once the body's acknowledgement came or after about 3 s. */
const STOP_TIMEOUT_MS = 8_000;
const QUEUE_TIMEOUT_MS = 8_000;
const MIND_TIMEOUT_MS = 5_000;
const SERVER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const CAUSE = /^[a-z0-9_.-]{1,32}:[a-z0-9_./-]{1,64}$/;
const REQUEST_ID = /^[0-9a-f-]{36}$/;
/** The companion holds a claim open for at most 25 seconds; the body waits a little longer for the answer. */
export const COMPANION_CLAIM_WAIT_SECONDS = 25;
const CLAIM_TIMEOUT_MS = (COMPANION_CLAIM_WAIT_SECONDS + 10) * 1000;

export function companionBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('COMPANION_URL_MUST_BE_LOOPBACK');
  }
  return url.origin;
}

export class CompanionBodyClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private sequence = 0;

  constructor(private readonly options: CompanionBodyOptions) {
    this.baseUrl = companionBaseUrl(options.baseUrl);
    if (!SERVER_ID.test(options.serverId)) throw new Error('COMPANION_SERVER_ID_INVALID');
    if (options.token.length < 16) throw new Error('COMPANION_TOKEN_MISSING');
    this.fetcher = options.fetcher ?? fetch;
  }

  /** One message a player wrote to her. Null when the companion could not answer: the body then stays silent or answers itself. */
  async turn(input: { speakerUuid: string; speakerName: string; message: string; kind?: 'channel' | 'dm'; observedAt?: Date;
    body?: CompanionBodyNow }): Promise<CompanionTurn | null> {
    const body = {
      requestId: `${this.options.serverId}-${Date.now()}-${++this.sequence}`,
      serverId: this.options.serverId,
      conversation: { kind: input.kind ?? 'channel' },
      speaker: { uuid: input.speakerUuid, name: input.speakerName },
      message: input.message.slice(0, 600),
      observedAt: (input.observedAt ?? new Date()).toISOString(),
      ...(input.body ? { body: input.body } : {}),
    };
    // A network failure or 5xx may be retried once with the same requestId: the companion answers it only once.
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.post('/v1/body/minecraft/turns', body, this.options.timeoutMs ?? TURN_TIMEOUT_MS).catch(() => null);
      if (response && response.status < 500) {
        if (!response.ok) return null;
        const data = await response.json().catch(() => null) as CompanionTurn | null;
        return data && typeof data.reply === 'string' && data.reply.trim() ? data : null;
      }
    }
    return null;
  }

  /** Her Minecraft body died. `othersPresent`: other players were on the server. */
  async died(cause: string, othersPresent: boolean, at = new Date()): Promise<boolean> {
    const event = { id: `${this.options.serverId}-death-${at.getTime()}-${randomUUID().slice(0, 8)}`, type: 'game.died',
      audience: othersPresent ? 'others' : 'owner', occurredAt: at.toISOString(),
      cause: CAUSE.test(cause) ? cause : 'minecraft:generic' };
    const response = await this.post('/v1/body/events', { scopeKey: 'owner', events: [event] }, EVENT_TIMEOUT_MS).catch(() => null);
    return !!response?.ok;
  }

  /**
   * A closed game event of phase 2 (`game.hurt`, `game.danger`, `game.milestone`, `game.night_survived`, `game.owner_near`): her mind
   * feels it. Sent once and never retried (a lost one is a feeling missed, not a fact lost). False when it was not stored.
   */
  async gameEvent(type: GameMomentType, detail: GameMomentDetail, othersPresent: boolean, at = new Date()): Promise<boolean> {
    const cause = detail.cause && CAUSE.test(detail.cause) ? { cause: detail.cause } : {};
    const strength = type === 'game.hurt' ? { strength: Math.max(0, Math.min(1, Math.round((detail.strength ?? 0) * 100) / 100)) } : {};
    const event = { id: `${this.options.serverId}-${type.slice(5)}-${at.getTime()}-${randomUUID().slice(0, 8)}`, type,
      audience: othersPresent ? 'others' : 'owner', occurredAt: at.toISOString(), ...(type === 'game.night_survived' || type === 'game.owner_near' ? {} : cause), ...strength };
    const response = await this.post('/v1/body/events', { scopeKey: 'owner', events: [event] }, EVENT_TIMEOUT_MS).catch(() => null);
    return !!response?.ok;
  }

  /**
   * The long-poll claim of requests (phase 4). `holding`: the requests this body is still working on (their leases are
   * renewed; any other it was handed is closed on the companion). Null when the companion could not be reached.
   */
  async claim(holding: readonly string[], waitSeconds = COMPANION_CLAIM_WAIT_SECONDS, signal?: AbortSignal): Promise<{ request: CompanionRequest | null; cancel: string[] } | null> {
    const timeout = AbortSignal.timeout((Math.min(COMPANION_CLAIM_WAIT_SECONDS, waitSeconds) + 10) * 1000);
    const response = await this.post('/v1/body/minecraft/claim', { scopeKey: 'owner', waitSeconds: Math.min(COMPANION_CLAIM_WAIT_SECONDS, Math.max(0, Math.floor(waitSeconds))), holding: holding.slice(0, 4),
      supportedPrimaryModels: [...(this.options.supportedPrimaryModels?.() ?? [])] },
      CLAIM_TIMEOUT_MS, signal ? AbortSignal.any([signal, timeout]) : timeout).catch(() => null);
    if (!response?.ok) return null;
    const data = await response.json().catch(() => null) as { request?: unknown; cancel?: unknown } | null;
    if (!data) return null;
    const cancel = Array.isArray(data.cancel) ? data.cancel.filter((id): id is string => typeof id === 'string' && REQUEST_ID.test(id)) : [];
    const request = data.request as Partial<CompanionRequest> | null | undefined;
    const pin = request?.primaryModel === undefined ? undefined : companionPrimaryModel(request.primaryModel);
    if (request?.primaryModel !== undefined && (!pin || !this.options.supportedPrimaryModels?.().includes(pin.model))) {
      if (typeof request.id === 'string' && REQUEST_ID.test(request.id)) await this.report(request.id, 'failed', { code: 'unsupported' });
      return { request: null, cancel };
    }
    const valid = request && typeof request.id === 'string' && REQUEST_ID.test(request.id) && typeof request.goal === 'string' && request.goal.trim()
      ? { id: request.id, goal: request.goal.slice(0, 120), surface: (['text', 'voice', 'minecraft'].includes(String(request.surface)) ? request.surface : 'text') as CompanionRequest['surface'],
        createdAt: String(request.createdAt ?? ''), leaseExpiresAt: String(request.leaseExpiresAt ?? ''), ...(pin ? { primaryModel: pin } : {}) } : null;
    return { request: valid, cancel };
  }

  /** The body is working on a request. `cancel: true`: the owner asked it to stop. Null when the companion could not be reached. */
  async progress(id: string, phase: CompanionProgressPhase, step?: string): Promise<{ state: string; cancel: boolean } | null> {
    const label = step?.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    const response = await this.post(`/v1/body/minecraft/requests/${id}/progress`, { scopeKey: 'owner', phase, ...(label ? { step: label } : {}) }, EVENT_TIMEOUT_MS).catch(() => null);
    if (!response?.ok) return null;
    const data = await response.json().catch(() => null) as { state?: unknown; cancel?: unknown } | null;
    return data && typeof data.state === 'string' ? { state: data.state, cancel: data.cancel === true } : null;
  }

  /**
   * The result of a request: an outcome, a code, and the items gained (closed facts only). Null when the companion
   * could not be reached (try again); a 404 answers `{ state: 'unknown', recorded: false }` (nothing to retry).
   */
  async report(id: string, outcome: CompanionReportOutcome, detail: { code?: CompanionReportCode; gained?: readonly CompanionGained[] } = {}): Promise<{ state: string; recorded: boolean } | null> {
    const gained = (detail.gained ?? []).filter(entry => /^[a-z0-9_]{1,64}$/.test(entry.item) && Number.isInteger(entry.count) && entry.count > 0)
      .slice(0, 6).map(entry => ({ item: entry.item, count: Math.min(100_000, entry.count) }));
    const response = await this.post(`/v1/body/minecraft/requests/${id}/report`, { scopeKey: 'owner', outcome,
      ...(outcome !== 'done' && detail.code ? { code: detail.code } : {}), ...(gained.length ? { gained } : {}) }, EVENT_TIMEOUT_MS).catch(() => null);
    if (!response) return null;
    if (response.status === 404 || response.status === 400 || response.status === 403) return { state: 'unknown', recorded: false };
    if (!response.ok) return null;
    const data = await response.json().catch(() => null) as { state?: unknown; recorded?: unknown } | null;
    return data && typeof data.state === 'string' ? { state: data.state, recorded: data.recorded === true } : null;
  }

  /**
   * The owner's 「やめる」 in the UI mod, straight to the head's stop of the body task(s) (dragon26: said to her as a message it was refused as
   * `turn_not_visible` and the task ran on). `taskId` narrows it to the task the mod shows. Null when the head could not be reached or did
   * not take it (the caller then says it to her as before).
   */
  async stopTasks(taskId?: string): Promise<{ stopped: string[]; open: number } | null> {
    const response = await this.post('/v1/body/minecraft/stop', taskId ? { taskId } : {}, STOP_TIMEOUT_MS).catch(() => null);
    if (!response?.ok) return null;
    const data = await response.json().catch(() => null) as { stopped?: unknown; open?: unknown } | null;
    if (!data || !Array.isArray(data.stopped)) return null;
    return { stopped: data.stopped.filter((id): id is string => typeof id === 'string').slice(0, 8), open: typeof data.open === 'number' ? data.open : 0 };
  }

  /**
   * One operation on the head's request queue (the UI mod's queue tab, and the buttons that mean a queue operation). A refusal comes with its `code` too
   * (a 4xx with a body is an answer, not a failure). Null when the head could not be reached or did not answer in the contract's shape.
   */
  async queue(op: QueueOp, args: QueueArgs = {}): Promise<QueueReply | null> {
    const body = { op, ...(args.id ? { id: args.id } : {}), ...(args.before !== undefined ? { before: args.before } : {}),
      ...(args.goal !== undefined ? { goal: args.goal.slice(0, 120) } : {}), ...(args.placement ? { placement: args.placement } : {}),
      ...(args.requestId ? { requestId: args.requestId.slice(0, 64) } : {}) };
    const response = await this.post('/v1/body/minecraft/queue', body, QUEUE_TIMEOUT_MS).catch(() => null);
    if (!response) return null;
    const data = await response.json().catch(() => null) as { ok?: unknown; code?: unknown; waiting?: unknown; queue?: unknown } | null;
    if (!data || typeof data.code !== 'string') return null;
    const queue = queueSnapshot(data.queue);
    return { ok: data.ok === true, code: data.code.slice(0, 32), ...(data.waiting === 'body' ? { waiting: 'body' as const } : {}), ...(queue ? { queue } : {}) };
  }

  /**
   * The owner's hand on one node of the plan of a request (the mod's button on a node). `task`: the task or the list's entry the mod shows; absent: the
   * request that runs. A refusal comes with its `code`. Null when the head could not be reached; `unsupported` when it has no such route (an older head).
   */
  async planOp(op: PlanOpName, node: string, task?: string): Promise<PlanOpReply | null> {
    const body = { op, node: node.replace(/[ -]/g, ' ').trim().slice(0, 60), ...(task ? { task: task.slice(0, 80) } : {}) };
    const response = await this.post('/v1/body/minecraft/plan', body, QUEUE_TIMEOUT_MS).catch(() => null);
    if (!response) return null;
    if (response.status === 404 || response.status === 503) return { ok: false, code: 'unsupported' };
    const data = await response.json().catch(() => null) as { ok?: unknown; code?: unknown; node?: { id?: unknown; title?: unknown }; detail?: unknown } | null;
    if (!data || typeof data.code !== 'string') return null;
    const found = data.node && typeof data.node.id === 'string' && typeof data.node.title === 'string' ? { id: plain(data.node.id, 40), title: plain(data.node.title, 80) } : null;
    return { ok: data.ok === true, code: data.code.slice(0, 32), ...(found ? { node: found } : {}), ...(typeof data.detail === 'string' ? { detail: plain(data.detail, 200) } : {}) };
  }

  /**
   * The head's queue. With `since` equal to the head's revision the answer is `{ unchanged: true }` (nothing to draw again). Null when the head could not
   * be reached or has no queue (an older head answers 404).
   */
  async queueSnapshot(since?: number): Promise<QueueSnapshot | { rev: number; unchanged: true } | null> {
    const query = since !== undefined && Number.isInteger(since) && since >= 0 ? `?since=${since}` : '';
    const response = await this.fetcher(`${this.baseUrl}/v1/body/minecraft/queue${query}`, { method: 'GET', headers: { authorization: `Bearer ${this.options.token}` },
      signal: AbortSignal.timeout(QUEUE_TIMEOUT_MS) }).catch(() => null);
    if (!response?.ok) return null;
    const data = await response.json().catch(() => null) as { rev?: unknown; unchanged?: unknown } | null;
    if (data && typeof data.rev === 'number' && data.unchanged === true) return { rev: data.rev, unchanged: true };
    return queueSnapshot(data);
  }

  /**
   * How she feels, for the game screen (`GET /v1/body/mind`, docs/body-contract.md of the head): the answer as the head sent it, to be checked by the caller, or
   * null when the head could not be reached or has no such route (an older head answers 404).
   */
  async mind(): Promise<unknown | null> {
    const response = await this.fetcher(`${this.baseUrl}/v1/body/mind?scopeKey=owner`, { method: 'GET', headers: { authorization: `Bearer ${this.options.token}` },
      signal: AbortSignal.timeout(MIND_TIMEOUT_MS) }).catch(() => null);
    if (!response?.ok) return null;
    return response.json().catch(() => null);
  }

  private post(path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    return this.fetcher(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.options.token}` },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    });
  }
}

/** Game chat lines are at most 256 characters; a longer reply is split at sentence ends where it can be. */
export function chatLines(reply: string, limit = 256): string[] {
  const lines: string[] = [];
  let rest = reply.replace(/\s+/g, ' ').trim();
  while (rest.length > limit) {
    const cut = Math.max(rest.lastIndexOf('。', limit - 1), rest.lastIndexOf('！', limit - 1), rest.lastIndexOf('？', limit - 1));
    const at = cut >= limit / 2 ? cut + 1 : limit;
    lines.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) lines.push(rest);
  return lines;
}

/** Vanilla time of day (0..24000 ticks) as the four parts the companion knows. */
export function timeOfDayPart(ticks: number): 'day' | 'night' | 'dawn' | 'dusk' {
  const t = ((ticks % 24000) + 24000) % 24000;
  if (t < 1000 || t >= 23000) return 'dawn';
  if (t < 12000) return 'day';
  if (t < 13800) return 'dusk';
  return 'night';
}

/** `advancements.story.smelt_iron.title` (the key in the chat announcement) as `minecraft:story/smelt_iron`. */
export function advancementId(titleKey: string): string | null {
  const match = /^advancements\.([a-z_]+)\.([a-z0-9_]+)\.title$/.exec(titleKey);
  return match ? `minecraft:${match[1]}/${match[2]}` : null;
}

/**
 * The damage type behind a vanilla death message (`death.attack.lava`, `death.fell.accident.ladder`), as the
 * namespaced id the companion knows. Unknown or unusual messages are `minecraft:generic`.
 */
export function deathCause(translationKey: string): string {
  if (translationKey.startsWith('death.fell.')) return 'minecraft:fall';
  const match = /^death\.attack\.([A-Za-z]+)/.exec(translationKey);
  if (!match) return 'minecraft:generic';
  const name = match[1].replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
  if (name === 'mob') return 'minecraft:mob_attack';
  if (name === 'player') return 'minecraft:player_attack';
  return `minecraft:${name}`;
}
