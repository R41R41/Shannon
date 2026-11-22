/**
 * Her body going into / out of the game server, as seen from the body (the Discord and mod side): one part with three jobs, so that the
 * state "she is on her way in" is not split between parts.
 *
 *   - the request: a person at the mod (or the owner's slash command) asks; the head decides and runs it (`POST /v1/body/minecraft/lifecycle-request`,
 *     the head puts it through the same operator door as the CLI). Who may ask is decided before this (the owner only).
 *   - the follow-up: one request at a time is tracked until the watcher sees the end (joined / absent) or its deadline passes, and every
 *     person who asked is told the end, so a failure after the head accepted is never silent.
 *   - the watcher: reads whether she is in the game once a second, whoever put her there (this part, the head, the operations CLI), and tells
 *     listeners when that changes (the Discord call stops listening while she is in the game and starts again after she has left).
 *
 * The texts are what the mod shows (HEARD) and what the Discord command answers.
 */
import { logger } from '../../utils/logger.js';

export type LifecycleAction = 'login' | 'logout';
export type LifecycleVia = 'mod' | 'discord_slash';
export type LifecyclePhase = 'joined' | 'absent' | 'unknown';

export type LifecycleHeadReply =
  | { ok: true; lifecycleId: string | null; state: 'accepted' | 'already' | 'pending' }
  | { ok: false; code: string; message?: string };

export interface LifecycleHeadBody { action: LifecycleAction; via: LifecycleVia; actor: string; requestId?: string }

/** `done` is true when this is the end of the request (the waiting is over), false for a progress line. */
export type LifecycleNotify = (done: boolean, text: string) => void;

export interface LifecycleRequestInput {
  action: LifecycleAction;
  via: LifecycleVia;
  /** The Minecraft name (mod) or Discord id (slash command) of whoever asked; for the log and the head's log only. */
  actor: string;
  requestId?: string;
  notify: LifecycleNotify;
}

export const LIFECYCLE_TEXT = {
  accepted: { login: '入ります。少し待ってください', logout: '出ます' },
  inProgress: { login: '入っている途中です', logout: '出ている途中です' },
  already: { login: 'もう入っています', logout: 'もう出ています' },
  finished: { login: '入りました', logout: '出ました' },
  // keyed by the action that was asked for: the other direction is under way
  reverse: { login: 'いまは入れません（出ている途中です）', logout: 'いまは出られません（入っている途中です）' },
  ownerOnly: '入る・出るは持ち主だけです',
  serverStopped: 'サーバーが動いていないので入れません',
  waiting: { login: 'いまは入れません（前の操作を待っています）', logout: 'いまは出られません（前の操作を待っています）' },
  notReady: { login: 'いまは入れません（準備ができていません）', logout: 'いまは出られません（準備ができていません）' },
  headUnreachable: '頭につながりません',
  timeout: { login: '入れませんでした（時間切れ）', logout: '出られませんでした（時間切れ）' },
} as const;

/** What a refusal of the head is called to the person (the head's codes, `lifecycle-request`). */
export function refusalText(action: LifecycleAction, code: string): string {
  if (code === 'server_not_running') return action === 'login' ? LIFECYCLE_TEXT.serverStopped : LIFECYCLE_TEXT.notReady.logout;
  if (code === 'unresolved_operation' || code === 'lease_conflict' || code === 'in_progress') return LIFECYCLE_TEXT.waiting[action];
  return LIFECYCLE_TEXT.notReady[action];
}

export interface ShannonLifecycleDeps {
  /** Whether she is in the game now (the native body's own state). */
  phase: () => LifecyclePhase;
  /** Asks the head. null when it cannot be reached (no link, network, a status other than 200, an answer of the wrong shape). */
  head: (body: LifecycleHeadBody) => Promise<LifecycleHeadReply | null>;
  now?: () => number;
  log?: (line: string) => void;
  pollMs?: number;
  /** `absent` has to last this long before she counts as out of the game (a reconnect blinks). */
  absentMs?: number;
  loginDeadlineMs?: number;
  logoutDeadlineMs?: number;
}

interface Pending {
  action: LifecycleAction;
  via: LifecycleVia;
  /** The head has not answered yet. */
  asking: boolean;
  /** When the head accepted (the deadline counts from here). */
  since: number;
  waiters: LifecycleNotify[];
  startedAt: number;
}

export class ShannonLifecycle {
  private pending: Pending | null = null;
  private inGameNow = false;
  private absentSince: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(inGame: boolean) => void>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly pollMs: number;
  private readonly absentMs: number;
  private readonly loginDeadlineMs: number;
  private readonly logoutDeadlineMs: number;

  constructor(private readonly deps: ShannonLifecycleDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (line => logger.info(line, 'cyan'));
    this.pollMs = deps.pollMs ?? 1000;
    this.absentMs = deps.absentMs ?? 3000;
    this.loginDeadlineMs = deps.loginDeadlineMs ?? 90_000;
    this.logoutDeadlineMs = deps.logoutDeadlineMs ?? 30_000;
  }

  // ── the watcher ─────────────────────────────────────────────────────────

  /** Starts reading her state once a second, and once now. */
  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  inGame(): boolean { return this.inGameNow; }

  /** The direction that is in progress, if any (for tests and logs). */
  pendingAction(): LifecycleAction | null { return this.pending?.action ?? null; }

  /** Calls `listener` whenever the flag changes; returns how to stop. */
  onInGame(listener: (inGame: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** One reading. Exposed so a test can drive it. */
  tick(): void {
    let phase: LifecyclePhase;
    try { phase = this.deps.phase(); } catch { phase = 'unknown'; }
    const t = this.now();
    if (phase === 'joined') {
      this.absentSince = null;
      this.setInGame(true, phase);
    } else if (phase === 'absent') {
      this.absentSince ??= t;
      if (this.inGameNow && t - this.absentSince >= this.absentMs) this.setInGame(false, phase);
    } else {
      this.absentSince = null; // unknown keeps what was last known
    }
    this.followUp(phase, t);
  }

  private setInGame(value: boolean, phase: LifecyclePhase): void {
    if (this.inGameNow === value) return;
    this.inGameNow = value;
    this.log(`[ShannonLifecycle] inGame=${value} (phase=${phase})`);
    for (const listener of [...this.listeners]) {
      try { listener(value); } catch (error) { logger.warn(`[ShannonLifecycle] a listener failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  // ── the request and its follow-up ───────────────────────────────────────

  async request(input: LifecycleRequestInput): Promise<void> {
    const { action, via, actor, notify } = input;
    const current = this.pending;
    if (current) {
      if (current.action === action) {
        current.waiters.push(notify); // also told when it ends
        this.logRequest(input, 'pending');
        notify(false, LIFECYCLE_TEXT.inProgress[action]);
      } else {
        this.logRequest(input, 'refused:in_progress');
        notify(true, LIFECYCLE_TEXT.reverse[action]);
      }
      return;
    }
    const entry: Pending = { action, via, asking: true, since: this.now(), waiters: [notify], startedAt: this.now() };
    this.pending = entry;
    let reply: LifecycleHeadReply | null = null;
    try { reply = await this.deps.head({ action, via, actor, ...(input.requestId ? { requestId: input.requestId } : {}) }); } catch { reply = null; }
    if (reply === null) {
      this.logRequest(input, 'head_unreachable');
      this.finish(entry, LIFECYCLE_TEXT.headUnreachable);
    } else if (!reply.ok) {
      this.logRequest(input, `refused:${reply.code}`);
      this.finish(entry, refusalText(action, reply.code));
    } else if (reply.state === 'already') {
      this.logRequest(input, 'already');
      this.finish(entry, LIFECYCLE_TEXT.already[action]);
    } else {
      this.logRequest(input, reply.state);
      entry.asking = false;
      entry.since = this.now();
      const text = reply.state === 'accepted' ? LIFECYCLE_TEXT.accepted[action] : LIFECYCLE_TEXT.inProgress[action];
      for (const waiter of [...entry.waiters]) waiter(false, text);
    }
  }

  private followUp(phase: LifecyclePhase, t: number): void {
    const entry = this.pending;
    if (!entry || entry.asking) return;
    if (entry.action === 'login' && phase === 'joined') return this.end(entry, 'joined', LIFECYCLE_TEXT.finished.login);
    if (entry.action === 'logout' && phase === 'absent') return this.end(entry, 'absent', LIFECYCLE_TEXT.finished.logout);
    const deadline = entry.action === 'login' ? this.loginDeadlineMs : this.logoutDeadlineMs;
    if (t - entry.since >= deadline) this.end(entry, 'timeout', LIFECYCLE_TEXT.timeout[entry.action]);
  }

  private end(entry: Pending, result: 'joined' | 'absent' | 'timeout', text: string): void {
    this.log(`[ShannonLifecycle] done ${entry.action} result=${result} ms=${Math.max(0, this.now() - entry.startedAt)}`);
    this.finish(entry, text);
  }

  private finish(entry: Pending, text: string): void {
    if (this.pending === entry) this.pending = null;
    for (const waiter of entry.waiters.splice(0)) {
      try { waiter(true, text); } catch (error) { logger.warn(`[ShannonLifecycle] a notice failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  private logRequest(input: LifecycleRequestInput, result: string): void {
    this.log(`[ShannonLifecycle] request ${input.action} via=${input.via} name=${input.actor} result=${result}`);
  }
}

// ── the head ──────────────────────────────────────────────────────────────

export const LIFECYCLE_HEAD_TIMEOUT_MS = 8000;
const REQUEST_PATH = '/v1/body/minecraft/lifecycle-request';

/**
 * The request to the head, with the same address and token as the body's other operator channel (her companion body settings). Anything that
 * is not a 200 with an answer of the right shape (a head that does not know the path answers 404 or 403) is "cannot be reached".
 */
export function headRequester(options: {
  link: () => Promise<{ url: string; token: string } | null>;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): ShannonLifecycleDeps['head'] {
  const fetcher = options.fetcher ?? fetch;
  return async (body) => {
    const link = await options.link().catch(() => null);
    if (!link) return null;
    let response: Response;
    try {
      response = await fetcher(`${link.url.replace(/\/+$/, '')}${REQUEST_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${link.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: body.action, via: body.via, actor: body.actor, ...(body.requestId ? { requestId: body.requestId } : {}) }),
        signal: AbortSignal.timeout(options.timeoutMs ?? LIFECYCLE_HEAD_TIMEOUT_MS),
      });
    } catch { return null; }
    if (response.status !== 200) return null;
    const value = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!value || typeof value !== 'object') return null;
    if (value.ok === true && (value.state === 'accepted' || value.state === 'already' || value.state === 'pending')) {
      return { ok: true, lifecycleId: typeof value.lifecycleId === 'string' ? value.lifecycleId : null, state: value.state };
    }
    if (value.ok === false && typeof value.code === 'string') {
      return { ok: false, code: value.code, ...(typeof value.message === 'string' ? { message: value.message } : {}) };
    }
    return null;
  };
}

// ── the singleton ─────────────────────────────────────────────────────────

let shared: ShannonLifecycle | null = null;
let phaseSource: (() => LifecyclePhase) | null = null;

/** The one in the process. Its phase comes from the native body (`MinebotClient.lifecycleState`), found right after it is first made. */
export function getShannonLifecycle(): ShannonLifecycle {
  if (shared) return shared;
  const lifecycle = shared = new ShannonLifecycle({
    phase: () => phaseSource?.() ?? 'unknown',
    head: headRequester({ link: async () => (await import('./configuredMinecraftLifecycle.js')).lifecycleHeadLink() }),
  });
  void import('../minebot/client.js').then(async ({ MinebotClient }) => {
    const { CONFIG } = await import('../minebot/config/MinebotConfig.js');
    const client = MinebotClient.getInstance(CONFIG.IS_DEV);
    phaseSource = () => client.lifecycleState().phase;
    lifecycle.tick();
  }).catch(error => logger.warn(`[ShannonLifecycle] the body's state cannot be read (no watch): ${error instanceof Error ? error.message : String(error)}`));
  return lifecycle;
}

/** Tests: forget the singleton. */
export function resetShannonLifecycleForTests(): void {
  shared?.stop();
  shared = null;
  phaseSource = null;
}
