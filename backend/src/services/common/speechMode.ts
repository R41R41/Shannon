/**
 * How she speaks: one value for the whole body (the owner's choice), kept in a small file so a restart does not lose it.
 *
 *   chatty (default)  her live lines (her own thoughts said aloud while she works) are voiced; `rate` says how often
 *   needed            no live lines; she voices only a reply, a question to a person, the end of a request and a danger
 *   silent            no voice at all; replies and the lines she may still send are written (the game's chat); no live lines
 *
 * The rate (low / normal / high) only matters while chatty; it is kept through the other modes. Who may change this is decided by the
 * caller (the owner only); this holds the value, saves it and tells the listeners when it changed.
 *
 * What the owner chose is remembered through a restart for `SPEECH_REMEMBER_MS` and then goes back to the default (chatty, normal): the
 * file records when it was written. A choice of a day before (a button tried in passing) must not decide how she sounds the next day, and the
 * default is how she talks while she plays.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type SpeechMode = 'chatty' | 'needed' | 'silent';
export type SpeechRate = 'low' | 'normal' | 'high';
export interface SpeechState { mode: SpeechMode; rate: SpeechRate }

export const DEFAULT_SPEECH: SpeechState = { mode: 'chatty', rate: 'normal' };

/** How long a value the owner chose is kept across a restart (12 hours); an older one is the default. */
export const SPEECH_REMEMBER_MS = 12 * 60 * 60 * 1000;

/**
 * The kinds of live line that are still said (or, when silent, written) when she is not chatty: the end of a request and the
 * question that goes with it, a request for help when stuck, a danger, and the voice of what happens to her and around her (a hit, a scare,
 * getting away, winning, coming back, a find, the view, a person near, hunger, night and morning). The head's writer keeps the same list
 * (`@shannon/mind`); a test compares them. What is left out is the monologue of her work (a step, a plan, a material, a thought, a stage
 * of the run, and the words she says for being quiet).
 */
export const SPEECH_NEEDED_KINDS: readonly string[] = [
  'task_done', 'stuck', 'near_death', 'died',
  'attacked', 'scared', 'surprised', 'got_away', 'killed', 'respawned', 'scenery', 'player_near', 'hungry', 'night_fell', 'morning', 'slept',
  'diamond_found', 'armor_complete', 'tool_made', 'dimension_entered', 'structure_found', 'item_got', 'dragon_stage', 'blaze_seen', 'lava_escape', 'lava_near',
];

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
  /**
   * When somebody last chose how she speaks (ms), or undefined when nobody has (or the file had no time: one written before the time was kept). Only a `set` that names who chose
   * (`by`: the mod's button, `/voice_speech`, a voice request of the owner) moves it, and it moves when the same mode is chosen again too: the head puts a choice made after a
   * request above the request's own reading of the voice. A `set` with no `by` (the body putting a value back itself) leaves it alone. It is kept in the file with the way she
   * speaks (`chosenAt`), so a restart of the body does not lose it; the file's `at` is the write time, which a put-back moves too, and is not the choice.
   */
  private choseAt: number | undefined;
  private readonly listeners = new Set<SpeechListener>();

  /** `file`: where the value is kept (read now, written at every change); none keeps it in memory only. `now`: the clock (tests). */
  constructor(private readonly file?: string, private readonly warn?: (line: string) => void, private readonly now: () => number = Date.now) {
    if (file) { const read = readSpeechRecord(file, now()); this.state = read.state; this.choseAt = read.chosenAt; }
  }

  get(): SpeechState { return { ...this.state }; }

  /** The time of the last choice by a person (ms), or undefined (see `choseAt`). */
  chosenAt(): number | undefined { return this.choseAt; }

  /** Returns whether anything changed (a choice made again is not a change, but it is still a choice: `chosenAt` moves). A listener never blocks the change. */
  set(change: { mode?: SpeechMode; rate?: SpeechRate }, by?: string): boolean {
    const chose = by !== undefined && (change.mode !== undefined || change.rate !== undefined);
    if (chose) this.choseAt = this.now();
    const next: SpeechState = { mode: change.mode ?? this.state.mode, rate: change.rate ?? this.state.rate };
    // The same way chosen again changes nothing she does, but the time of the choice is kept all the same.
    if (next.mode === this.state.mode && next.rate === this.state.rate) { if (chose) this.save(); return false; }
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
      fs.writeFileSync(temp, JSON.stringify({ version: 1, mode: this.state.mode, rate: this.state.rate, at: this.now(), ...(this.choseAt !== undefined ? { chosenAt: this.choseAt } : {}) }));
      fs.renameSync(temp, this.file);
    } catch (error) {
      this.warn?.(`[Speech] could not save ${path.basename(this.file)}: ${error instanceof Error ? error.message : String(error)}`);
      try { fs.rmSync(temp, { force: true }); } catch { /* ignored */ }
    }
  }
}

/**
 * A missing or broken file, or a value this body does not know, is the default; so is a value written more than `SPEECH_REMEMBER_MS` before
 * `now` (when it was written is `at` in the file, else the file's own time).
 */
export function readSpeechFile(file: string, now: number = Date.now()): SpeechState {
  return readSpeechRecord(file, now).state;
}

/** The same, with the time of the last choice by a person (`chosenAt`) when the file has one (not in a file written before it was kept, and not for a value that has run out). */
export function readSpeechRecord(file: string, now: number = Date.now()): { state: SpeechState; chosenAt?: number } {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : fs.statSync(file).mtimeMs;
    if (now - at > SPEECH_REMEMBER_MS) return { state: { ...DEFAULT_SPEECH } };
    const chosen = typeof raw.chosenAt === 'number' && Number.isFinite(raw.chosenAt) && raw.chosenAt <= now ? raw.chosenAt : undefined;
    return { state: { mode: speechModeFromName(raw.mode) ?? DEFAULT_SPEECH.mode, rate: speechRateFromName(raw.rate) ?? DEFAULT_SPEECH.rate }, ...(chosen !== undefined ? { chosenAt: chosen } : {}) };
  } catch {
    return { state: { ...DEFAULT_SPEECH } };
  }
}

export const SPEECH_FILE = fileURLToPath(new URL('../../../saves/speech_mode.json', import.meta.url));

let shared: SpeechStore | null = null;

export function getSpeechState(): SpeechStore {
  shared ??= new SpeechStore(process.env.VITEST ? undefined : SPEECH_FILE, line => console.warn(line));
  return shared;
}

/** Tests only: a fresh, in-memory store (or one over a file). */
export function resetSpeechStateForTests(file?: string, now?: () => number): SpeechStore {
  shared = new SpeechStore(file, undefined, now);
  return shared;
}
