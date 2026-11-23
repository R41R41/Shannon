import { createUiModPusher } from '../uiModPush.js';

/**
 * How she feels, shown in ShannonUIMod (the sign over her head and the mind window; owner decision 2026-11-24).
 *
 * Her mind answers `GET /v1/body/mind` with the feeling she has (its kind, strength and reason) and the last ten minutes of it. This reads
 * that every few seconds, adds what the body already holds of her task (the line she is thinking and the plan node in hand: `mindContext`
 * of the bridge) and posts it to the mod's `/mood`. It posts when something changed, at most once every 3 seconds, and again every 20 seconds
 * while nothing does, because the mod hides a mood that has not been renewed for 45 seconds. Times go to the mod as "seconds ago", so the
 * clocks of the machines never have to agree. Best effort: the mod or an older mind being absent never reaches the body, and nothing here
 * goes back into what the body does.
 */

export interface MindView {
  generatedAt: string;
  pollAfterSeconds: number;
  feeling: { primary: string; intensity: number; cause: string; since?: string };
  mood: { valence: number; arousal: number; openness: number };
  flow: Array<{ at: string; primary: string; intensity: number }>;
}

/** What the body holds of her task while it runs. */
export interface MindContext { thinking: string; node: { title: string; reason?: string } | null }

/** What the mod's `/mood` takes. */
export interface MoodPush {
  feeling: string; intensity: number; cause: string; sinceSeconds: number; valence: number; arousal: number;
  flow: Array<{ feeling: string; intensity: number; agoSeconds: number }>;
  thinking: string; node?: { title: string; reason?: string };
}

const KIND = /^[A-Za-z]{1,32}$/;
const MAX_FLOW = 32;
export const MIND_PUSH_MIN_MS = 3000;
export const MIND_PUSH_HEARTBEAT_MS = 20_000;
/** A view this old is not posted again: the mind has gone quiet and the mod should hide the mood by itself. */
export const MIND_VIEW_FRESH_MS = 40_000;
const READ_FAILS_BEFORE_SLOW = 3;

const unit = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null);
const text = (value: unknown, max: number): string => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** The head's answer as far as it is well formed (schema 1, closed kind names, numbers in range), else null. */
export function mindView(raw: unknown): MindView | null {
  const value = raw as { schemaVersion?: unknown; generatedAt?: unknown; pollAfterSeconds?: unknown; feeling?: Record<string, unknown>; mood?: Record<string, unknown>; flow?: unknown } | null;
  if (!value || value.schemaVersion !== 1 || typeof value.generatedAt !== 'string' || !Number.isFinite(Date.parse(value.generatedAt))) return null;
  const feeling = value.feeling;
  const intensity = unit(feeling?.intensity);
  if (!feeling || typeof feeling.primary !== 'string' || !KIND.test(feeling.primary) || intensity === null) return null;
  const poll = typeof value.pollAfterSeconds === 'number' && Number.isFinite(value.pollAfterSeconds) ? Math.min(30, Math.max(2, value.pollAfterSeconds)) : 4;
  const flow: MindView['flow'] = [];
  for (const point of Array.isArray(value.flow) ? value.flow.slice(-MAX_FLOW) : []) {
    const item = point as { at?: unknown; primary?: unknown; intensity?: unknown } | null;
    const strength = unit(item?.intensity);
    if (!item || typeof item.at !== 'string' || !Number.isFinite(Date.parse(item.at)) || typeof item.primary !== 'string' || !KIND.test(item.primary) || strength === null) continue;
    flow.push({ at: item.at, primary: item.primary, intensity: strength });
  }
  const since = typeof feeling.since === 'string' && Number.isFinite(Date.parse(feeling.since)) ? feeling.since : undefined;
  return {
    generatedAt: value.generatedAt, pollAfterSeconds: poll,
    feeling: { primary: feeling.primary, intensity, cause: text(feeling.cause, 240), ...(since ? { since } : {}) },
    mood: { valence: Number(value.mood?.valence) || 0, arousal: unit(value.mood?.arousal) ?? 0, openness: unit(value.mood?.openness) ?? 0 },
    flow,
  };
}

/** The view and the task's context as the mod takes them; {@code receivedAgoMs} is how long ago the view arrived (this machine's clock). */
export function moodPush(view: MindView, context: MindContext | null, receivedAgoMs: number): MoodPush {
  const generated = Date.parse(view.generatedAt);
  const ago = (iso: string) => Math.max(0, Math.round((generated - Date.parse(iso)) / 1000 + Math.max(0, receivedAgoMs) / 1000));
  const push: MoodPush = {
    feeling: view.feeling.primary, intensity: view.feeling.intensity, cause: view.feeling.cause,
    sinceSeconds: view.feeling.since ? ago(view.feeling.since) : -1,
    valence: view.mood.valence, arousal: view.mood.arousal,
    flow: view.flow.map(point => ({ feeling: point.primary, intensity: point.intensity, agoSeconds: ago(point.at) })),
    thinking: context ? text(context.thinking, 240) : '',
  };
  if (context?.node?.title) push.node = { title: text(context.node.title, 120), ...(context.node.reason ? { reason: text(context.node.reason, 240) } : {}) };
  return push;
}

/** What makes two pushes the same: everything except the ages, which only tick on, and strength within a twentieth. */
export function moodKey(push: MoodPush): string {
  const step = (value: number) => Math.round(value * 20);
  return JSON.stringify([push.feeling, step(push.intensity), push.cause, push.thinking, push.node ?? null, step(push.arousal),
    push.flow.map(point => [point.feeling, step(point.intensity)])]);
}

export interface UiModMindOptions {
  baseUrl: () => string;
  /** Her mind's `GET /v1/body/mind`, already checked by {@link mindView}; null when it could not be read (an older mind answers 404). */
  read: () => Promise<MindView | null>;
  context: () => MindContext | null;
  fetcher?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export class UiModMind {
  private view: MindView | null = null;
  private viewAt = 0;
  private fails = 0;
  private reading = false;
  private lastKey = '';
  private lastFeeling = '';
  private lastPushAt = Number.NEGATIVE_INFINITY;
  private closed = true;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private tickTimer?: ReturnType<typeof setInterval>;
  private readonly push: (route: string, value: unknown) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: UiModMindOptions) {
    this.now = options.now ?? Date.now;
    this.push = createUiModPusher(options.baseUrl, options.timeoutMs ?? 2000, options.fetcher);
  }

  start(): void {
    if (!this.closed) return;
    this.closed = false;
    void this.poll();
    this.tickTimer = setInterval(() => this.evaluate(), 1000);
    this.tickTimer.unref();
  }

  stop(): void {
    this.closed = true;
    clearTimeout(this.pollTimer); clearInterval(this.tickTimer);
    this.view = null; this.lastKey = ''; this.lastFeeling = '';
  }

  /** One read of her mind, then the next one scheduled. Public for the tests. */
  async poll(): Promise<void> {
    if (this.closed || this.reading) return;
    this.reading = true;
    let delay = (this.view?.pollAfterSeconds ?? 4) * 1000;
    try {
      const view = await this.options.read().catch(() => null);
      if (this.closed) return;
      if (view) {
        if (this.fails >= READ_FAILS_BEFORE_SLOW) this.log('[UiModMind] mind readable again');
        this.fails = 0; this.view = view; this.viewAt = this.now(); delay = view.pollAfterSeconds * 1000;
        this.evaluate();
      } else {
        // Nothing of the answer is logged. An older mind has no such route: the poll slows down and the mod shows nothing.
        if (++this.fails === READ_FAILS_BEFORE_SLOW) this.log('[UiModMind] mind unreadable x3');
        if (this.fails >= READ_FAILS_BEFORE_SLOW) delay = Math.min(30_000, 5000 * 2 ** Math.min(3, this.fails - READ_FAILS_BEFORE_SLOW));
      }
    } finally {
      this.reading = false;
      if (!this.closed) { this.pollTimer = setTimeout(() => { void this.poll(); }, delay); this.pollTimer.unref?.(); }
    }
  }

  /** Posts the mood when it changed (at most every 3 s) or when 20 s passed since the last post; never from a view that went quiet. */
  evaluate(): boolean {
    const view = this.view;
    if (this.closed || !view) return false;
    const now = this.now();
    if (now - this.viewAt > MIND_VIEW_FRESH_MS) return false;
    const push = moodPush(view, this.options.context(), now - this.viewAt);
    const key = moodKey(push);
    const since = now - this.lastPushAt;
    if (since < MIND_PUSH_MIN_MS || (key === this.lastKey && since < MIND_PUSH_HEARTBEAT_MS)) return false;
    if (push.feeling !== this.lastFeeling) this.log(`[UiModMind] mood ${push.feeling}`);
    this.lastFeeling = push.feeling;
    this.lastKey = key; this.lastPushAt = now;
    void this.push('/mood', push);
    return true;
  }

  private log(line: string): void {
    try { this.options.log?.(line); } catch { /* a log never fails a push */ }
  }
}
