/**
 * dc-voice: barge-in. While Shannon is speaking a reply, a person who talks to her cuts her off: playback stops, and the owner of the
 * reply sends the head `said` with `interrupted:true` and what was actually said.
 *
 * A voice on the line is not yet speech, and speech is not yet speech *to her*. The receiver's "speaking" is the other end's own voice
 * detector: a game's sound, a keyboard and her own voice coming back through the person's speakers all trip it, and people talk to each
 * other while she is speaking. So the voice only decides how she sounds, and the head decides whether she stops:
 *
 * - A person's voice that goes on for `duckVoiceMs` (0.8 s) makes her go quieter, and the longer it goes on the quieter she gets
 *   (`duckGain` at 0.8 s, `deepGain` from `deepVoiceMs` = 2 s on, in between in a straight line). She never changes loudness in a jump:
 *   the loudness follows its target at one full range per `rampMs` (250 ms), up and down. It is how a person gives way to somebody who
 *   is talking, and takes the floor back when it was not meant for them.
 * - When the utterance has been transcribed (`settle`): anything that is not words (noise / empty / a set phrase for silence) gives her
 *   her loudness back, and so do her own words coming back ('echo'). Words that overlapped her speech are 'overlap': the caller asks the
 *   head, and when the head decides to answer (`decided(userId, true)`) she stops (`stop('barge_in')`); when it decides not to (people
 *   talking to each other, a thought aloud, a mis-hearing) she is loud again and goes on. There is no list of stop words here: a person
 *   who says her name or "wait" is answered by the head, and that is what stops her.
 * - Voice during the first `graceMs` (0.5 s) of her speech does not count: the voiced time is counted from the later of "the person's
 *   run of speech began" and "her speech began + grace".
 * - Quiet is never kept for more than `settleMaxMs` (8 s) after the voice ended: when the transcript or the head's decision does not
 *   come, she is loud again.
 * - While she is speaking (and for `shortGraceMs` after), a short utterance is not thrown away as a blip (`listensToShort`): "wait" and
 *   "hey" are shorter than the half second a collection needs otherwise.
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
  /**
   * Whether the person is speaking with the talk key held (it is meant for her). Their voice makes her quieter from its first moment (as
   * if it had gone on `duckVoiceMs`) and then deeper as it goes on; it does not stop her by itself: the words and the head's decision do.
   */
  isDirected?: (userId: string) => boolean;
  /** Called after playback was stopped. */
  onBargeIn?: (event: { userId: string; report: PlaybackReport }) => void;
  /** A voice that goes on this long (after the grace) makes her quieter. Default 800 ms. */
  duckVoiceMs?: number;
  /** Her loudness when the voice has gone on `duckVoiceMs`, 0..1. Default 0.3. */
  duckGain?: number;
  /** From a voice this long on she is as quiet as she gets. Default 2000 ms. */
  deepVoiceMs?: number;
  /** Her loudness from `deepVoiceMs` on, 0..1 (at most `duckGain`). Default 0.2 (the head takes about two seconds to decide: she stays audible meanwhile). */
  deepGain?: number;
  /** Time her loudness takes to travel its whole range, up or down. Default 250 ms. */
  rampMs?: number;
  /** How often her loudness is moved while it changes. Default 50 ms. */
  stepMs?: number;
  /** The longest she stays quieter after the voice, waiting for the transcript and the decision. Default 8000 ms. */
  settleMaxMs?: number;
  graceMs?: number;
  /** How much of a transcribed utterance must fall inside her speech (after the grace) to count as talking over her. Default 200 ms. */
  overlapMs?: number;
  /** The shortest utterance still sent to the transcript while she speaks. Default 300 ms. */
  shortFloorMs?: number;
  /** How long after she was last speaking a short utterance is still sent to the transcript. Default 1500 ms. */
  shortGraceMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

/** The numbers a deployment may set (`SHANNON_DC_VOICE_BARGE_*`, `SHANNON_DC_VOICE_SHORT_FLOOR_MS`); anything left out takes the default above. */
export type BargeInSettings = Pick<BargeInOptions, 'duckVoiceMs' | 'duckGain' | 'deepVoiceMs' | 'deepGain' | 'rampMs' | 'settleMaxMs' | 'shortFloorMs'>;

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

/**
 * 'overlap': words over her speech, so the head is to be asked whether they are for her (she stays as quiet as she is until `decided`).
 * 'echo': the words were her own voice (the caller need not answer them). 'resumed': noise, so she got her loudness back.
 * 'ignored': it had nothing to do with her speech.
 */
export type BargeInSettled = 'overlap' | 'resumed' | 'echo' | 'ignored';

const INTERRUPTIBLE: ReadonlySet<PlaybackKind> = new Set(['reply']);
/** Her own speech, for the short-utterance window (a backchannel is not: it is made while the person talks). */
const SPEECH: ReadonlySet<PlaybackKind> = new Set(['reply', 'mouth']);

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

interface Hold {
  since: number;
  /** The last moment this person's voice was heard (the longest wait counts from here). */
  voiceAt: number;
  /** How quiet this person's voice asks her to be (from how long their latest run has gone on); it stays while their words await the decision. */
  depth: number;
}

export class BargeInMonitor {
  private readonly duckVoiceMs: number;
  private readonly duckGain: number;
  private readonly deepVoiceMs: number;
  private readonly deepGain: number;
  private readonly rampMs: number;
  private readonly stepMs: number;
  private readonly settleMaxMs: number;
  private readonly graceMs: number;
  private readonly overlapMs: number;
  private readonly shortFloorMs: number;
  private readonly shortGraceMs: number;
  private readonly now: () => number;
  /** People whose voice made her quieter and whose transcript and decision are awaited. */
  private readonly holds = new Map<string, Hold>();
  /** The loudness she has now (what was last given to the player). */
  private gain = 1;
  /** When the loudness was last moved (null while it is where it should be). */
  private movedAt: number | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private lastSpeechEndAt: number | null = null;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly options: BargeInOptions) {
    this.duckVoiceMs = options.duckVoiceMs ?? 800;
    this.duckGain = options.duckGain ?? 0.3;
    this.deepVoiceMs = Math.max(this.duckVoiceMs + 1, options.deepVoiceMs ?? 2_000);
    this.deepGain = Math.min(this.duckGain, options.deepGain ?? 0.2);
    this.rampMs = Math.max(1, options.rampMs ?? 250);
    this.stepMs = Math.max(10, options.stepMs ?? 50);
    this.settleMaxMs = options.settleMaxMs ?? 8_000;
    this.graceMs = options.graceMs ?? 500;
    this.overlapMs = options.overlapMs ?? 200;
    this.shortFloorMs = options.shortFloorMs ?? 300;
    this.shortGraceMs = options.shortGraceMs ?? 1_500;
    this.now = options.now ?? Date.now;
    this.offs.push(options.tracker.on('start', () => this.tick()));
    this.offs.push(options.tracker.on('end', () => this.tick()));
    // Shannon starts speaking while somebody is already talking: they may interrupt too.
    this.offs.push(options.player.onSpeakingChange((speaking, kind) => {
      this.reset(); // a new playback starts at normal loudness, and a finished one has nothing to wait for
      if (speaking) this.tick();
      else if (SPEECH.has(kind)) this.lastSpeechEndAt = this.now();
    }));
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.reset();
  }

  /**
   * Whether an utterance this short is still worth transcribing: she is speaking (or just was), and a short "wait" / "hey" is the one
   * thing that can reach her then. Any other time a blip is thrown away (noise would cost a transcript each).
   */
  listensToShort(durationMs: number): boolean {
    if (durationMs < this.shortFloorMs) return false;
    const speaking = this.options.player.speaking();
    if (speaking && SPEECH.has(speaking.kind)) return true;
    return this.lastSpeechEndAt !== null && this.now() - this.lastSpeechEndAt <= this.shortGraceMs;
  }

  /**
   * An utterance of a person we listen to has been transcribed (or turned out to be noise): decide what it meant for her speech.
   * 'overlap' leaves her as quiet as she is: the caller asks the head and reports back with `decided`.
   */
  settle(heard: BargeInHeard): BargeInSettled {
    const hold = this.holds.get(heard.userId);
    const mine = hold !== undefined && heard.closedAt >= hold.since;
    if (heard.text === undefined) {
      if (!mine) return 'ignored';
      this.release(heard.userId, 'noise');
      return 'resumed';
    }
    const shannon = this.speakingReply();
    if (!shannon || !this.options.shouldListen(heard.userId)) {
      if (mine) this.release(heard.userId, 'late');
      return 'ignored';
    }
    const from = Math.max(heard.startedAt ?? heard.closedAt, shannon.since + this.graceMs);
    const overlapped = (heard.endAt ?? heard.closedAt) - from;
    if (overlapped < this.overlapMs) {
      if (mine) this.release(heard.userId, 'late');
      return 'ignored';
    }
    const spoken = this.options.player.current()?.segmentTexts() ?? [];
    if (echoesHer(heard.text, spoken)) {
      this.options.log?.(`[DcVoice] barge-in echo user=${heard.userId} chars=${heard.text.length}`);
      if (mine) this.release(heard.userId, 'echo');
      return 'echo';
    }
    this.options.log?.(`[DcVoice] barge-in words user=${heard.userId} chars=${heard.text.length}${hold ? ` quietMs=${this.now() - hold.since}` : ''}`);
    return 'overlap';
  }

  /**
   * The head's decision about words that were 'overlap': it answers (`true`) so she stops now, or it does not (`false`: the words were
   * not for her) so she is loud again and goes on. 'none': there was nothing of hers left to stop.
   */
  decided(userId: string, respond: boolean): 'stopped' | 'resumed' | 'none' {
    if (!respond) {
      this.release(userId, 'not_to_her');
      return 'resumed';
    }
    if (!this.speakingReply()) {
      this.release(userId, 'late');
      return 'none';
    }
    this.options.log?.(`[DcVoice] barge-in stop user=${userId} gain=${this.gain.toFixed(2)}`);
    this.reset();
    const report = this.options.player.stop('barge_in');
    if (!report) return 'none';
    this.options.onBargeIn?.({ userId, report });
    return 'stopped';
  }

  private speakingReply(): { since: number } | null {
    const speaking = this.options.player.speaking();
    return speaking && INTERRUPTIBLE.has(speaking.kind) ? { since: speaking.since } : null;
  }

  /** How quiet she is to be for a voice that has gone on `voicedMs`: 1 before `duckVoiceMs`, `duckGain` there, `deepGain` from `deepVoiceMs`. */
  private targetFor(voicedMs: number): number {
    if (voicedMs < this.duckVoiceMs) return 1;
    if (voicedMs >= this.deepVoiceMs) return this.deepGain;
    const along = (voicedMs - this.duckVoiceMs) / (this.deepVoiceMs - this.duckVoiceMs);
    return this.duckGain + (this.deepGain - this.duckGain) * along;
  }

  /** Look at who is talking over her and move her loudness one step toward where it should be. Runs on voice events and every `stepMs` while anything is going on. */
  private tick(): void {
    const shannon = this.speakingReply();
    if (!shannon) {
      this.stopTicker();
      return;
    }
    const at = this.now();
    for (const userId of this.options.tracker.speakingUsers()) {
      if (!this.options.shouldListen(userId)) continue;
      const runStart = this.options.tracker.runStart(userId);
      if (runStart === undefined) continue;
      // The talk key held: meant for her, so it counts from its first moment (no grace, no wait for 0.8 s) and is at least `duckGain` deep.
      const directed = this.options.isDirected?.(userId) === true;
      const voicedMs = directed ? Math.max(at - runStart, this.duckVoiceMs) : at - Math.max(runStart, shannon.since + this.graceMs);
      if (voicedMs < this.duckVoiceMs) continue;
      const depth = this.targetFor(voicedMs);
      const hold = this.holds.get(userId);
      if (hold) { hold.voiceAt = at; hold.depth = depth; } else {
        this.holds.set(userId, { since: at, voiceAt: at, depth });
        this.options.log?.(`[DcVoice] barge-in quiet user=${userId}${directed ? ' directed' : ''}`);
      }
    }
    for (const [userId, hold] of [...this.holds]) {
      if (!this.options.tracker.isSpeaking(userId) && at - hold.voiceAt >= this.settleMaxMs) this.release(userId, 'expired', false);
    }
    this.moveGain(this.wantedGain(), at);
    const anyoneSpeaking = this.options.tracker.speakingUsers().some(userId => this.options.shouldListen(userId));
    if (this.holds.size > 0 || this.gain < 1 || anyoneSpeaking) this.startTicker();
    else this.stopTicker();
  }

  /** The quietest any person's voice now asks for (made anew every time, so the person whose words are settled no longer holds her down); 1 with nobody. */
  private wantedGain(): number {
    let wanted = 1;
    for (const hold of this.holds.values()) wanted = Math.min(wanted, hold.depth);
    return wanted;
  }

  /** Move the loudness toward `wanted` by the time since it last moved (a full range takes `rampMs`). */
  private moveGain(wanted: number, at: number): void {
    if (this.gain === wanted) {
      this.movedAt = null;
      return;
    }
    const elapsed = this.movedAt === null ? this.stepMs : Math.min(at - this.movedAt, this.rampMs);
    this.movedAt = at;
    if (elapsed <= 0) return;
    const step = elapsed / this.rampMs;
    const next = this.gain < wanted ? Math.min(wanted, this.gain + step) : Math.max(wanted, this.gain - step);
    this.gain = next;
    this.options.player.duck(next);
  }

  private startTicker(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.tick(), this.stepMs);
    this.ticker.unref?.();
  }

  private stopTicker(): void {
    if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
  }

  private release(userId: string, why: 'noise' | 'echo' | 'late' | 'expired' | 'not_to_her', retick = true): void {
    const hold = this.holds.get(userId);
    if (!hold) return;
    this.holds.delete(userId);
    this.options.log?.(`[DcVoice] barge-in loud again user=${userId} why=${why} quietMs=${this.now() - hold.since}`);
    if (retick) this.tick(); // moves her loudness to what the people left ask for (back to normal with nobody), and keeps the ticker going until it is there
  }

  /** Forget everything that was waited for; the loudness is normal again (the playback it belonged to is over or replaced). */
  private reset(): void {
    this.holds.clear();
    this.gain = 1;
    this.movedAt = null;
    this.stopTicker();
  }
}
