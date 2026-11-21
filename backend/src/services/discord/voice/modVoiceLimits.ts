/**
 * mod-voice: the least that keeps one person (or one broken mod) from using up the voice path.
 *
 * The mod server holds the same kind of limits first; these are the body's own, so a link that is not the mod (a test, a mistake) is held too.
 * Per person: at most `maxFramesPerSec` AUDIO frames in a second, `maxAudioBytes` of PCM in one frame, `voicedMsPerMin` of audio in a minute
 * (past it: `restMs` of silence from this person), and `maxUtteranceMs` in one utterance. Overall: at most `maxTalkers` people at once.
 * All numbers; none of it is a switch.
 */
export interface ModVoiceLimitConfig {
  maxTalkers: number;
  voicedMsPerMin: number;
  restMs: number;
  maxUtteranceMs: number;
  maxAudioBytes: number;
  maxFramesPerSec: number;
}

export const DEFAULT_MOD_VOICE_LIMITS: ModVoiceLimitConfig = {
  maxTalkers: 4,
  voicedMsPerMin: 40_000,
  restMs: 60_000,
  maxUtteranceMs: 30_000,
  maxAudioBytes: 3_300,
  maxFramesPerSec: 50,
};

export type AdmitStart = { ok: true } | { ok: false; reason: 'talkers' | 'rest' };
/** 'ok': take it. 'drop': leave this frame out. 'stop': end this person's utterance here (the frame is not taken). */
export type AdmitAudio = 'ok' | 'drop' | 'stop';

interface PersonLimits {
  frameTimes: number[];
  voiced: Array<{ at: number; ms: number }>;
  restUntil: number;
  utteranceMs: number;
  talking: boolean;
}

/** 16 kHz mono s16le: 32 bytes per ms. */
const BYTES_PER_MS_16K = 32;

export class ModVoiceLimits {
  private readonly people = new Map<string, PersonLimits>();

  constructor(private readonly config: ModVoiceLimitConfig = DEFAULT_MOD_VOICE_LIMITS, private readonly now: () => number = Date.now) {}

  private of(id: string): PersonLimits {
    let state = this.people.get(id);
    if (!state) {
      state = { frameTimes: [], voiced: [], restUntil: 0, utteranceMs: 0, talking: false };
      this.people.set(id, state);
    }
    return state;
  }

  talkers(): number {
    let count = 0;
    for (const state of this.people.values()) if (state.talking) count += 1;
    return count;
  }

  admitStart(id: string): AdmitStart {
    const state = this.of(id);
    const now = this.now();
    if (now < state.restUntil) return { ok: false, reason: 'rest' };
    if (!state.talking && this.talkers() >= this.config.maxTalkers) return { ok: false, reason: 'talkers' };
    state.talking = true;
    state.utteranceMs = 0;
    return { ok: true };
  }

  admitAudio(id: string, bytes: number): AdmitAudio {
    const state = this.of(id);
    const now = this.now();
    if (!state.talking || now < state.restUntil) return 'drop';
    if (bytes > this.config.maxAudioBytes) return 'drop';
    state.frameTimes = state.frameTimes.filter(at => now - at < 1_000);
    if (state.frameTimes.length >= this.config.maxFramesPerSec) return 'drop';
    state.voiced = state.voiced.filter(entry => now - entry.at < 60_000);
    const ms = bytes / BYTES_PER_MS_16K;
    const voicedMs = state.voiced.reduce((sum, entry) => sum + entry.ms, 0);
    if (voicedMs + ms > this.config.voicedMsPerMin) {
      state.restUntil = now + this.config.restMs;
      return 'stop';
    }
    if (state.utteranceMs + ms > this.config.maxUtteranceMs) return 'stop';
    state.frameTimes.push(now);
    state.voiced.push({ at: now, ms });
    state.utteranceMs += ms;
    return 'ok';
  }

  /** Whether this person is resting after going over the minute's budget (for a notice). */
  resting(id: string): boolean { return this.now() < (this.people.get(id)?.restUntil ?? 0); }

  end(id: string): void {
    const state = this.people.get(id);
    if (state) state.talking = false;
  }

  forget(id: string): void { this.people.delete(id); }
}
