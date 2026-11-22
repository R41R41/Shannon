/**
 * How she speaks: one value for the whole body (the owner's choice), kept in a small file so a restart does not lose it.
 *
 *   chatty (default)  her live lines (her own thoughts said aloud while she works) are voiced; `rate` says how often
 *   needed            no live lines; she voices only a reply, a question to a person, the end of a request and a danger
 *   silent            no voice at all; replies and the lines she may still send are written (the game's chat); no live lines
 *
 * The rate (low / normal / high) only matters while chatty; it is kept through the other modes. Who may change this is decided by the
 * caller (the owner only); this holds the value, saves it and tells the listeners when it changed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type SpeechMode = 'chatty' | 'needed' | 'silent';
export type SpeechRate = 'low' | 'normal' | 'high';
export interface SpeechState { mode: SpeechMode; rate: SpeechRate }

export const DEFAULT_SPEECH: SpeechState = { mode: 'chatty', rate: 'normal' };

/**
 * The kinds of live line that are still said (or, when silent, written) when she is not chatty: the end of a request and the
 * question that goes with it, a request for help when stuck, and a danger. The head's writer keeps the same list (`@shannon/mind`);
 * a test compares them. Everything else in the live kinds is a monologue.
 */
export const SPEECH_NEEDED_KINDS: readonly string[] = ['task_done', 'stuck', 'near_death', 'died'];

export function isNeededKind(kind: string | undefined): boolean {
  return kind !== undefined && SPEECH_NEEDED_KINDS.includes(kind);
}

const MODES: readonly SpeechMode[] = ['chatty', 'needed', 'silent'];
const RATES: readonly SpeechRate[] = ['low', 'normal', 'high'];

/** The mod's CTRL arg: 0 chatty, 1 needed, 2 silent. */
export function speechModeFromArg(arg: number): SpeechMode | null { return MODES[arg] ?? null; }
export function speechRateFromArg(arg: number): SpeechRate | null { return RATES[arg] ?? null; }
export function speechModeToArg(mode: SpeechMode): number { return MODES.indexOf(mode); }
export function speechRateToArg(rate: SpeechRate): number { return RATES.indexOf(rate); }

/** Discord's `/voice_speech` choice values (and the head's words). */
export function speechModeFromName(name: unknown): SpeechMode | null {
  return typeof name === 'string' && (MODES as readonly string[]).includes(name) ? name as SpeechMode : null;
}
export function speechRateFromName(name: unknown): SpeechRate | null {
  return typeof name === 'string' && (RATES as readonly string[]).includes(name) ? name as SpeechRate : null;
}

const MODE_JA: Record<SpeechMode, string> = { chatty: 'よく話す', needed: '必要な時だけ', silent: '話さない' };
const RATE_JA: Record<SpeechRate, string> = { low: '少なめ', normal: 'ふつう', high: '多め' };

/** `話し方：よく話す（ふつう）`; the other two modes carry no rate. */
export function speechLabel(mode: SpeechMode, rate: SpeechRate): string {
  return mode === 'chatty' ? `話し方：${MODE_JA[mode]}（${RATE_JA[rate]}）` : `話し方：${MODE_JA[mode]}`;
}

export const SPEECH_OWNER_ONLY_NOTICE = '話し方の切り替えは持ち主だけです';

export type SpeechListener = (state: SpeechState, by: string | undefined) => void;

export class SpeechStore {
  private state: SpeechState = { ...DEFAULT_SPEECH };
  private readonly listeners = new Set<SpeechListener>();

  /** `file`: where the value is kept (read now, written at every change); none keeps it in memory only. */
  constructor(private readonly file?: string, private readonly warn?: (line: string) => void) {
    if (file) this.state = readSpeechFile(file);
  }

  get(): SpeechState { return { ...this.state }; }

  /** Returns whether anything changed. A listener never blocks the change. */
  set(change: { mode?: SpeechMode; rate?: SpeechRate }, by?: string): boolean {
    const next: SpeechState = { mode: change.mode ?? this.state.mode, rate: change.rate ?? this.state.rate };
    if (next.mode === this.state.mode && next.rate === this.state.rate) return false;
    this.state = next;
    this.save();
    for (const listener of [...this.listeners]) { try { listener({ ...next }, by); } catch { /* ignored */ } }
    return true;
  }

  onChange(listener: SpeechListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** A temporary file and a rename; a file that cannot be written does not stop her. */
  private save(): void {
    if (!this.file) return;
    const temp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify({ version: 1, mode: this.state.mode, rate: this.state.rate }));
      fs.renameSync(temp, this.file);
    } catch (error) {
      this.warn?.(`[Speech] could not save ${path.basename(this.file)}: ${error instanceof Error ? error.message : String(error)}`);
      try { fs.rmSync(temp, { force: true }); } catch { /* ignored */ }
    }
  }
}

/** A missing or broken file, or a value this body does not know, is the default. */
export function readSpeechFile(file: string): SpeechState {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    return { mode: speechModeFromName(raw.mode) ?? DEFAULT_SPEECH.mode, rate: speechRateFromName(raw.rate) ?? DEFAULT_SPEECH.rate };
  } catch {
    return { ...DEFAULT_SPEECH };
  }
}

export const SPEECH_FILE = fileURLToPath(new URL('../../../saves/speech_mode.json', import.meta.url));

let shared: SpeechStore | null = null;

export function getSpeechState(): SpeechStore {
  shared ??= new SpeechStore(process.env.VITEST ? undefined : SPEECH_FILE, line => console.warn(line));
  return shared;
}

/** Tests only: a fresh, in-memory store (or one over a file). */
export function resetSpeechStateForTests(file?: string): SpeechStore {
  shared = new SpeechStore(file);
  return shared;
}
