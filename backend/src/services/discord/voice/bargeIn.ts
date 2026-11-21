/**
 * dc-voice: barge-in. While Shannon is speaking a reply, a person who really talks over her cuts her off: playback stops, and the
 * owner of the reply sends the head `said` with `interrupted:true` and what was actually said.
 *
 * A voice on the line is not yet speech. The receiver's "speaking" is the other end's own voice detector: a game's sound, a keyboard,
 * and her own voice coming back through the person's speakers all trip it (a call of 47 minutes had 167 such noises, 3 to 19 a minute,
 * and every one of six replies was cut after 1.0 to 5.0 s). So the voice only decides how she sounds, and what was *heard* decides
 * whether she stops:
 *
 * - A person's voice that goes on for `duckVoiceMs` (0.8 s) makes her go quiet (`duckGain`, not silent): she keeps talking at that
 *   loudness, so a reflexive "un" or a noise costs nothing, and a person who does talk over her hears her give way at once.
 * - When the utterance has been transcribed (`settle`): words that overlapped her speech stop her (`stop('barge_in')`); anything
 *   else (the transcript was noise / empty / a set phrase for silence, or her own words coming back) gives her her loudness back.
 *   Words are what stop her even when the voice was too short to make her quiet ("ストップ" is 0.6 s).
 * - Voice during the first `graceMs` (0.5 s) of her speech does not count: the voiced time is counted from the later of "the person's
 *   run of speech began" and "her speech began + grace".
 * - Quiet is never kept for more than `settleMaxMs` (8 s): when the transcript does not come, she is loud again.
 *
 * A mouth line is not handled here: the mouth stops itself the moment anybody starts talking (rule 3). A short backchannel is meant to
 * overlap speech and is never cut.
 */
import type { PlaybackKind, PlaybackReport, SpeechPlayer } from './speechPlayer.js';
import type { SpeakerTracker } from './speakerTracker.js';

export interface BargeInOptions {
  tracker: SpeakerTracker;
  player: SpeechPlayer;
  /** Only people the bot is listening to can interrupt (PTT mode: the PTT person). */
  shouldListen: (userId: string) => boolean;
  /** Called after playback was stopped. */
  onBargeIn?: (event: { userId: string; report: PlaybackReport }) => void;
  /** A voice that goes on this long (after the grace) makes her quieter. Default 800 ms. */
  duckVoiceMs?: number;
  /** Her loudness while quieter, 0..1. Default 0.3. */
  duckGain?: number;
  /** The longest she stays quieter waiting for the transcript. Default 8000 ms. */
  settleMaxMs?: number;
  graceMs?: number;
  /** How much of a transcribed utterance must fall inside her speech (after the grace) to count as talking over her. Default 400 ms. */
  overlapMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

/** The numbers a deployment may set (`SHANNON_DC_VOICE_BARGE_*`); anything left out takes the default above. */
export type BargeInSettings = Pick<BargeInOptions, 'duckVoiceMs' | 'duckGain' | 'settleMaxMs'>;

/** What was heard from one collected utterance, for `settle`. `text` is absent when the transcript was noise, empty or failed. */
export interface BargeInHeard {
  userId: string;
  /** Epoch ms the collection ended (an utterance whose collection ended before she went quiet cannot be what made her go quiet). */
  closedAt: number;
  /** Epoch ms of the first / last packet, with `text` only. */
  startedAt?: number;
  endAt?: number;
  text?: string;
}

export type BargeInSettled = 'stopped' | 'resumed' | 'echo' | 'ignored';

const INTERRUPTIBLE: ReadonlySet<PlaybackKind> = new Set(['reply']);

/** Letters and digits only, so that spacing, punctuation and the 「、」 a transcript adds do not matter. */
function plain(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function bigrams(text: string): Set<string> {
  const set = new Set<string>();
  for (let at = 0; at + 1 < text.length; at += 1) set.add(text.slice(at, at + 2));
  return set;
}

/**
 * Whether `heard` is (mostly) what she herself is saying: her own voice coming back through the person's speakers. At least four
 * characters, and at least 60% of the heard text's two-character pieces are in what she is saying (a transcript of an echo is
 * rarely exact). Uncalibrated: no echo transcript has been seen yet (the record keeps no transcripts of noise); the 60% is a guess.
 */
export function echoesHer(heard: string, spoken: string[]): boolean {
  const text = plain(heard);
  if (text.length < 4) return false;
  const mine = bigrams(plain(spoken.join('')));
  const pieces = bigrams(text);
  if (pieces.size === 0 || mine.size === 0) return false;
  let inside = 0;
  for (const piece of pieces) if (mine.has(piece)) inside += 1;
  return inside / pieces.size >= 0.6;
}

export class BargeInMonitor {
  private readonly duckVoiceMs: number;
  private readonly duckGain: number;
  private readonly settleMaxMs: number;
  private readonly graceMs: number;
  private readonly overlapMs: number;
  private readonly now: () => number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** People whose voice made her quieter and whose transcript is awaited: userId -> when. */
  private readonly quietFor = new Map<string, number>();
  private expiry: NodeJS.Timeout | null = null;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly options: BargeInOptions) {
    this.duckVoiceMs = options.duckVoiceMs ?? 800;
    this.duckGain = options.duckGain ?? 0.3;
    this.settleMaxMs = options.settleMaxMs ?? 8_000;
    this.graceMs = options.graceMs ?? 500;
    this.overlapMs = options.overlapMs ?? 400;
    this.now = options.now ?? Date.now;
    this.offs.push(options.tracker.on('start', userId => this.watch(userId)));
    this.offs.push(options.tracker.on('end', userId => { this.checkSoon(userId); }));
    // Shannon starts speaking while somebody is already talking: they may interrupt too.
    this.offs.push(options.player.onSpeakingChange((speaking) => {
      if (speaking) for (const userId of options.tracker.speakingUsers()) this.watch(userId);
      else this.forgetQuiet();
    }));
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.forgetQuiet();
  }

  /**
   * An utterance of a person we listen to has been transcribed (or turned out to be noise): decide what it meant for her speech.
   * 'stopped': words over her speech, so she was stopped. 'echo': the words were her own voice (the caller need not answer them).
   * 'resumed': noise, so she got her loudness back. 'ignored': it had nothing to do with her speech.
   */
  settle(heard: BargeInHeard): BargeInSettled {
    const quietSince = this.quietFor.get(heard.userId);
    const mine = quietSince !== undefined && heard.closedAt >= quietSince;
    if (heard.text === undefined) {
      if (!mine) return 'ignored';
      this.releaseQuiet(heard.userId, 'noise');
      return 'resumed';
    }
    const shannon = this.speakingReply();
    if (!shannon || !this.options.shouldListen(heard.userId)) {
      if (mine) this.releaseQuiet(heard.userId, 'late');
      return 'ignored';
    }
    const from = Math.max(heard.startedAt ?? heard.closedAt, shannon.since + this.graceMs);
    const overlapped = (heard.endAt ?? heard.closedAt) - from;
    if (overlapped < this.overlapMs) {
      if (mine) this.releaseQuiet(heard.userId, 'late');
      return 'ignored';
    }
    const spoken = this.options.player.current()?.segmentTexts() ?? [];
    if (echoesHer(heard.text, spoken)) {
      this.options.log?.(`[DcVoice] barge-in echo user=${heard.userId} chars=${heard.text.length}`);
      if (mine) this.releaseQuiet(heard.userId, 'echo');
      return 'echo';
    }
    this.options.log?.(`[DcVoice] barge-in words user=${heard.userId} chars=${heard.text.length}${mine ? ` quietMs=${this.now() - quietSince!}` : ''}`);
    this.forgetQuiet();
    const report = this.options.player.stop('barge_in');
    if (report) this.options.onBargeIn?.({ userId: heard.userId, report });
    return 'stopped';
  }

  private speakingReply(): { since: number } | null {
    const speaking = this.options.player.speaking();
    return speaking && INTERRUPTIBLE.has(speaking.kind) ? { since: speaking.since } : null;
  }

  private watch(userId: string): void {
    if (!this.options.shouldListen(userId)) return;
    if (this.timers.has(userId)) return;
    this.check(userId);
  }

  /** A pause in the voice: re-evaluate (the run may have been a short blip). */
  private checkSoon(userId: string): void {
    if (this.timers.has(userId)) this.check(userId);
  }

  private check(userId: string): void {
    const existing = this.timers.get(userId);
    if (existing) { clearTimeout(existing); this.timers.delete(userId); }
    if (this.quietFor.has(userId)) return; // already quieter for this person
    const shannon = this.speakingReply();
    if (!shannon) return;
    const runStart = this.options.tracker.runStart(userId);
    if (runStart === undefined) return; // the person fell silent (longer than a breath)
    const voicedFrom = Math.max(runStart, shannon.since + this.graceMs);
    const remaining = voicedFrom + this.duckVoiceMs - this.now();
    if (remaining <= 0) {
      if (!this.options.tracker.isSpeaking(userId)) return;
      this.goQuiet(userId);
      return;
    }
    const timer = setTimeout(() => { this.timers.delete(userId); this.check(userId); }, remaining + 1);
    timer.unref?.();
    this.timers.set(userId, timer);
  }

  private goQuiet(userId: string): void {
    this.quietFor.set(userId, this.now());
    this.options.player.duck(this.duckGain);
    this.options.log?.(`[DcVoice] barge-in quiet user=${userId} gain=${this.duckGain}`);
    if (this.expiry === null) {
      this.expiry = setTimeout(() => {
        this.expiry = null;
        for (const quiet of [...this.quietFor.keys()]) this.releaseQuiet(quiet, 'expired');
      }, this.settleMaxMs);
      this.expiry.unref?.();
    }
  }

  private releaseQuiet(userId: string, why: 'noise' | 'echo' | 'late' | 'expired'): void {
    const since = this.quietFor.get(userId);
    if (since === undefined) return;
    this.quietFor.delete(userId);
    this.options.log?.(`[DcVoice] barge-in loud again user=${userId} why=${why} quietMs=${this.now() - since}`);
    if (this.quietFor.size === 0) {
      this.options.player.duck(1);
      if (this.expiry) { clearTimeout(this.expiry); this.expiry = null; }
    }
  }

  private forgetQuiet(): void {
    this.quietFor.clear();
    if (this.expiry) { clearTimeout(this.expiry); this.expiry = null; }
  }
}
