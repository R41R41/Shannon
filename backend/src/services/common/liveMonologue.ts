/**
 * How she handles her live lines (her own thoughts said aloud while she works): spoken as now, written only, or none. One value for the
 * whole body, held in memory (the owner's UI mod sends its setting again each time it connects, so a restart does not lose it; until then
 * the lines are spoken, as they always were). Who may change it is decided by the caller (the owner only); this only holds the value.
 */
export type MonologueMode = 'voice' | 'text' | 'off';

/** The kind of the line that ends a request ("done, where do I put it?"): it is said even when the monologue is off. */
export const TASK_DONE_KIND = 'task_done';

/** The mod's CTRL arg for a monologue setting: 0 voice, 1 text only, 2 none. */
export function monologueFromArg(arg: number): MonologueMode | null {
  return arg === 0 ? 'voice' : arg === 1 ? 'text' : arg === 2 ? 'off' : null;
}

/** Discord's `/voice_monologue` choice values. */
export function monologueFromName(name: string | null | undefined): MonologueMode | null {
  return name === 'voice' || name === 'text' || name === 'off' ? name : null;
}

export function monologueNotice(mode: MonologueMode): string {
  return mode === 'voice' ? '独り言：声で言う' : mode === 'text' ? '独り言：文字だけ' : '独り言：なし（できた時の一言だけ言う）';
}

export const MONOLOGUE_OWNER_ONLY_NOTICE = '独り言の切り替えは持ち主だけです';

export class LiveMonologue {
  private mode: MonologueMode = 'voice';
  private readonly listeners = new Set<(mode: MonologueMode, by: string | undefined) => void>();

  get(): MonologueMode { return this.mode; }

  set(mode: MonologueMode, by?: string): void {
    const changed = mode !== this.mode;
    this.mode = mode;
    if (changed) for (const listener of [...this.listeners]) { try { listener(mode, by); } catch { /* a listener never blocks the change */ } }
  }

  onChange(listener: (mode: MonologueMode, by: string | undefined) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

let shared: LiveMonologue = new LiveMonologue();

export function getLiveMonologue(): LiveMonologue { return shared; }

/** Tests only. */
export function resetLiveMonologueForTests(): void { shared = new LiveMonologue(); }
