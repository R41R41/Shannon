/**
 * mod-voice: two microphones in one room that heard the same voice.
 *
 * Two utterances by different people that began within `windowMs` of each other and say nearly the same thing (edit distance under
 * `ratio` of the longer one) are one voice picked up twice: the louder one (the speaker's own mic) is kept and the other is dropped. Both
 * sides wait for each other (an utterance that is still being transcribed is waited for, up to `waitMs`), so exactly one is kept whichever
 * is transcribed first. A lone speaker never waits. Loudness is the rms the mod measured, or computed from the audio on the Discord path.
 */
export interface DedupEntry {
  userId: string;
  startedAt: number;
  rms: number;
  /** Set when its transcript is known (null while it is being transcribed; '' when there is none). */
  text: string | null;
  dropped: boolean;
  settled: Promise<void>;
  resolveSettled: () => void;
  /** How many other utterances are waiting for this one's transcript. */
  waiters: number;
}

export interface RoomDedupOptions {
  windowMs?: number;
  ratio?: number;
  /** The shortest transcript (normalised) that is compared; "うん" said by two people is two people. */
  minChars?: number;
  waitMs?: number;
  now?: () => number;
}

const KEEP_MS = 10_000;

function normalise(text: string): string {
  return text.toLowerCase().replace(/[\s、。，．,.!?！？「」『』（）()…ー~〜-]/g, '');
}

export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

export class RoomDedup {
  private entries: DedupEntry[] = [];
  private readonly windowMs: number;
  private readonly ratio: number;
  private readonly minChars: number;
  private readonly waitMs: number;
  private readonly now: () => number;

  constructor(options: RoomDedupOptions = {}) {
    // The mod's always-listening mode starts an utterance about 0.4 s after the voice began; a push-to-talk one starts at once.
    this.windowMs = options.windowMs ?? 800;
    this.ratio = options.ratio ?? 0.2;
    this.minChars = options.minChars ?? 4;
    this.waitMs = options.waitMs ?? 2_500;
    this.now = options.now ?? Date.now;
  }

  /** An utterance has been collected and is about to be transcribed. */
  register(userId: string, startedAt: number, rms: number): DedupEntry {
    const at = this.now();
    this.entries = this.entries.filter(entry => at - entry.startedAt < KEEP_MS);
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
    const entry: DedupEntry = { userId, startedAt, rms, text: null, dropped: false, settled, resolveSettled, waiters: 0 };
    this.entries.push(entry);
    return entry;
  }

  /** The utterance's transcript is known (or it has none): resolves to whether it stays. */
  async settle(entry: DedupEntry, text: string | null): Promise<'keep' | 'drop'> {
    entry.text = text ?? '';
    const mine = normalise(entry.text);
    let result: 'keep' | 'drop' = 'keep';
    try {
      for (const other of this.entries) {
        if (mine.length < this.minChars) break;
        if (other === entry || other.userId === entry.userId || Math.abs(other.startedAt - entry.startedAt) > this.windowMs) continue;
        if (other.text === null) {
          other.waiters += 1;
          await Promise.race([other.settled, new Promise<void>(resolve => { const timer = setTimeout(resolve, this.waitMs); timer.unref?.(); })]);
          other.waiters -= 1;
        }
        if (other.text === null || other.dropped) continue;
        const theirs = normalise(other.text);
        if (theirs.length < this.minChars) continue;
        if (editDistance(mine, theirs) / Math.max(mine.length, theirs.length) >= this.ratio) continue;
        // The same voice twice: the louder stays; a tie goes to the one that began first.
        const mineWins = entry.rms > other.rms || (entry.rms === other.rms && entry.startedAt <= other.startedAt);
        if (!mineWins) { entry.dropped = true; result = 'drop'; break; }
      }
    } finally {
      entry.resolveSettled();
    }
    // Somebody waited for this one: let that one go on first, so the turns keep the order the transcripts came in.
    if (entry.waiters > 0) await new Promise<void>(resolve => setImmediate(resolve));
    return result;
  }
}

/** The rms of 16 kHz mono s16le (the scale of an int16 sample), for an utterance that came without one. */
export function rmsOfPcm16(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) { const value = pcm.readInt16LE(i * 2); sum += value * value; }
  return Math.sqrt(sum / samples);
}
