/**
 * dc-voice: one conversation turn through the head.
 *
 * After speech-to-text, `POST /v1/platform/voice/turn` is called and its NDJSON is played as it arrives:
 *   decision (within 4 s, or the old path takes this utterance)  ->  filler (pre-voiced, instant)  ->  sentences.
 * Each sentence is voiced by the head's ElevenLabs endpoint (up to 2 sentences requested in parallel, played in order,
 * as one continuous stream); a sentence whose voice request fails is said by VOICEPEAK. An `error` line after the
 * decision ends the turn quietly: what was already said stays said, the old path is NOT used to say it again.
 * A person talking over the reply (barge-in) stops playback; the head is told with `said` (interrupted + spokenText).
 * An utterance that overlapped a reply that is still being spoken runs as an `interjection`: it is asked of the head at once (not after
 * her reply is over), nothing of it plays before the head has decided, and the decision `respond` is what stops the reply
 * (`interjection.decided`); a decision not to answer leaves her reply alone.
 *
 * The call's talk is not posted to the Discord text channel (it would fill the channel with the conversation). What she heard
 * is shown in the game once, the moment the head's decision says respond (or, when the head cannot be reached, as the old path
 * takes the utterance), through `showHeard`; what she says reaches the game as the speech player's own subtitle lines.
 * A `respond: false` decision, a rate limit and an abort show nothing (what she did not answer stays only in the queue's "heard").
 */
import { randomUUID } from 'node:crypto';
import type {
  ShannonCoreVoiceClient,
  VoiceHeardItem,
  VoiceTurnOpenResult,
  VoiceTurnRequest,
} from '../../integration/shannonCoreVoiceClient.js';
import type { FillerSource } from '../../discord/voice/speechFillerStore.js';
import type { PlaybackReport, PlaybackSession, SpeechPlayer } from '../../discord/voice/speechPlayer.js';
import type { HeardEntry, TurnItem, TurnRunResult } from '../../discord/voice/turnQueue.js';
import type { SpeechMode, SpeechRate, SpeechState } from '../../common/speechMode.js';
import { voiceSentence } from '../../discord/voice/sentenceVoice.js';
import { formatTurnLog, type TurnMetrics, type TurnPath } from '../../discord/voice/dcVoiceMetrics.js';
import { getVoiceTimingStats, type VoiceTimingStats } from '../../discord/voice/voiceCast.js';

export interface DcVoiceTurnEnv {
  conversationId: string;
  voiceChannelId: string;
  /** The conversation's channel name, when known (one head titles a conversation nobody bound by it). */
  title?(): string | undefined;
  client: Pick<ShannonCoreVoiceClient, 'turn' | 'speech' | 'said'>;
  /** Where the first sound of a reply is counted per call voice (`voice_cast` shows it); default: the shared one. */
  voiceStats?: Pick<VoiceTimingStats, 'recordReply' | 'recordSynthesis'>;
  fillers: FillerSource;
  /**
   * Whether any recorded sound ("うん。" and the like) may be played in a turn: before the decision (to a person alone in the call, or to words
   * said with the talk key held) or the one the head names. False when SHANNON_DC_VOICE_FILLER is off (owner 2026-10-21: the old voice; owner
   * 2026-11-25: none at all, the talk key included). Absent: yes.
   */
  soloFillers?: boolean;
  player: Pick<SpeechPlayer, 'open'>;
  /**
   * When the voice was last stopped by hand (ms on `now`; 0 or absent: never). A turn that began before it, or whose words were over before
   * it, gets no sound: its playback is closed as soon as it opens (a reply still being thought over when the stop came is not spoken).
   */
  silencedAt?(): number;
  /** How she speaks now; read once at the start of a turn (a change during it takes effect from the next). Absent: chatty. */
  speech?(): SpeechState;
  /** Sets how she speaks (only called for the owner, who this turn confirmed through `speakerIsOwner`). */
  setSpeech?(change: { mode?: SpeechMode; rate?: SpeechRate }, by: string): void;
  /** Puts a line in the game's chat (the mod's `/bot_chat`); resolves whether it got there. Where a reply goes when she is silent. */
  gameLine?(text: string): Promise<boolean>;
  /** Whether Shannon is speaking right now. */
  speakingNow(): boolean;
  /** Whether an utterance that began at `startedAt` came while Shannon was speaking or within 8 s after. */
  followsShannonTurn(startedAt: number): boolean;
  /** How long before an utterance began she last finished speaking (ms; 0: speaking), undefined when not lately: the head's follow-up window. */
  shannonSpokeMsAgo?(startedAt: number): number | undefined;
  /** The speaker's Minecraft name by Discord name, when known (so the head can tell who in the world is talking). */
  speakerMinecraftName?(displayName: string, userId?: string): string | undefined;
  /** Whether this person at the mod is the owner (by the mod's own name for them). Never true for a person who speaks only on Discord. */
  speakerIsOwner?(userId: string): boolean;
  /** Where the speaker stands in the game (whole blocks), when the body can see them: told to the head with the turn. Absent or undefined: not known. */
  speakerPosition?(minecraftName: string | undefined, userId: string): { x: number; y: number; z: number; dimension?: string } | undefined;
  /** Whether she is in the conversation's Discord call now (false: only the game's voice). Absent: not said. */
  inCall?(): boolean;
  /** Brings her into the Discord call of this speaker (else the owner's), when the head's reply says someone asked her to. Called once the turn's own voice is over. */
  joinCall?(userId: string): void | Promise<void>;
  participants(): string[];
  heard(excludeUserId: string): HeardEntry[];
  situation(): string | undefined;
  /** VOICEPEAK for one sentence (WAV). */
  voicepeakWav(text: string): Promise<Buffer>;
  /** The old path (invokeGraph -> VOICEPEAK) for this utterance; resolves when its playback is over. */
  legacy(item: TurnItem): Promise<void>;
  /** Show what was heard and is answered, to the people in the game (not to a Discord text channel). */
  showHeard(heard: { name: string; text: string }): void;
  /** What was heard and not answered, for the speaker's own screen (the head decided against answering, or a rate limit). */
  showUnanswered?(heard: { userId: string; name: string; text: string }, reason: 'not_addressed' | 'rate_limited'): void;
  now?: () => number;
  /** Metric line sink. */
  log?: (line: string) => void;
  warn?: (line: string) => void;
  signal?: AbortSignal;
  decisionTimeoutMs?: number;
  maxParallelSpeech?: number;
  /** After an interruption, how long to keep reading the head's remaining lines so it can finish its record. */
  drainMs?: number;
  /** The same, when it was a person who cut her off (a new turn is waiting for this one to be told). Default 1000 ms (at most `drainMs`). */
  drainAfterBargeMs?: number;
  /**
   * This turn is a person's words over a reply that is still being spoken. `decided(true)` is awaited the moment the head decides to
   * answer, before anything of this turn plays or is posted (it is where the reply is stopped); `decided(false)` when it decides not to.
   * No early backchannel is started (it would cut her off before the head has decided anything).
   */
  interjection?: { decided(respond: boolean): void | Promise<void> };
  newRequestId?: () => string;
  /** For choosing among backchannels (tests). */
  random?: () => number;
}

export interface DcVoiceTurnResult extends TurnRunResult {
  path: TurnPath;
  /** Background work after the turn returned (draining after an interruption, `said`). Never rejects. */
  settled: Promise<void>;
  /** An interjection whose head could not be reached: nothing was said or posted and the old path was not used; the caller queues the utterance instead. */
  undecided?: boolean;
}

class Limiter {
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= this.limit) await new Promise<void>(resolve => this.waiting.push(resolve));
    this.running += 1;
    try {
      return await task();
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

export async function runDcVoiceTurn(env: DcVoiceTurnEnv, item: TurnItem): Promise<DcVoiceTurnResult> {
  const now = env.now ?? Date.now;
  const turnStartedAt = now();
  const requestId = env.newRequestId?.() ?? randomUUID();
  const metrics: TurnMetrics = {
    id: requestId.slice(0, 8),
    user: item.userId,
    endpointMs: item.endpointMs,
    sttMs: item.sttMs,
    path: 'head',
    respond: false,
    inChars: item.text.length,
  };
  const voiceStats = env.voiceStats ?? getVoiceTimingStats();
  /** The call voice of this reply: the name the head gave to the first sentence it voiced. */
  const spoken: { voice?: string } = {};
  const finishLog = () => {
    if (spoken.voice) {
      metrics.voice = spoken.voice;
      // The first sentence, not a filler: a filler's sound says nothing of the voice.
      if (metrics.firstSentenceMs !== undefined) voiceStats.recordReply(spoken.voice, metrics.firstSentenceMs);
    }
    env.log?.(formatTurnLog(metrics));
  };
  let heardPosted = false;
  /** What she heard, once, when it is known she answers. */
  const postHeard = () => {
    if (heardPosted) return;
    heardPosted = true;
    env.showHeard({ name: item.name, text: item.text });
  };
  const speech = env.speech?.() ?? { mode: 'chatty' as const, rate: 'normal' as const };
  /** Silent: nothing of this turn is voiced (no filler, no sentence, no old-path voice); the reply is written in the game's chat. */
  const silent = speech.mode === 'silent';
  const spokeAgo = env.shannonSpokeMsAgo?.(item.startedAt);
  const minecraftName = env.speakerMinecraftName?.(item.name, item.userId);
  const placement = env.speakerPosition?.(minecraftName, item.userId);
  const inCall = env.inCall?.();
  const request: VoiceTurnRequest = {
    requestId,
    conversationId: env.conversationId,
    voiceChannelId: env.voiceChannelId,
    ...(env.title?.()?.trim() ? { conversationTitle: env.title?.()?.trim() } : {}),
    sourceUserId: item.userId,
    sourceDisplayName: item.name,
    ...(minecraftName ? { speakerMinecraftName: minecraftName } : {}),
    ...(env.speakerIsOwner?.(item.userId) ? { speakerIsOwner: true } : {}),
    ...(placement ? { speakerPosition: placement } : {}),
    ...(typeof inCall === 'boolean' ? { inCall } : {}),
    userMessage: item.text,
    observedAt: new Date(item.endAt).toISOString(),
    participants: [...new Set([...env.participants(), item.userId])].slice(0, 50),
    heard: env.heard(item.userId).map(toHeardItem),
    followsShannonTurn: env.followsShannonTurn(item.startedAt),
    ...(item.directed ? { directed: true } : {}),
    speakingNow: env.speakingNow(),
    ...(spokeAgo === undefined ? {} : { shannonSpokeMsAgo: spokeAgo }),
    ...(env.situation() ? { situation: env.situation() } : {}),
    ...(env.speech ? { speechMode: speech.mode, speechRate: speech.rate } : {}),
    sttMs: item.sttMs,
    utteranceMs: item.utteranceMs,
  };

  /**
   * A change of how she speaks that the head asked for in this turn. It is applied when the turn's own voice is over ("OK, I'll be quiet" is
   * said aloud, then she is silent), and only when this speaker is the owner: the head says it only for the owner, the body checks again.
   */
  let pendingSpeech: { mode?: SpeechMode; rate?: SpeechRate } | null = null;
  const takeSpeech = (line: { mode?: SpeechMode; rate?: SpeechRate }) => {
    if (!env.speakerIsOwner?.(item.userId)) { env.warn?.('turn speech line from a speaker who is not the owner: ignored'); return; }
    pendingSpeech = { ...pendingSpeech, ...(line.mode ? { mode: line.mode } : {}), ...(line.rate ? { rate: line.rate } : {}) };
  };
  const applySpeech = () => {
    const change = pendingSpeech;
    pendingSpeech = null;
    if (change) { try { env.setSpeech?.(change, item.userId); } catch (error) { env.warn?.(`setSpeech failed: ${error instanceof Error ? error.message : String(error)}`); } }
  };

  /**
   * Someone asked her to come into the call (the head's `call` line). She goes in when the turn's own voice is over ("いくね" is said, then she
   * comes), for whoever asked: the body looks for the call that speaker is in, else the owner's.
   */
  let pendingJoin = false;
  const applyCall = () => {
    if (!pendingJoin) return;
    pendingJoin = false;
    try {
      void Promise.resolve(env.joinCall?.(item.userId)).catch((error: unknown) => env.warn?.(`joinCall failed: ${error instanceof Error ? error.message : String(error)}`));
    } catch (error) { env.warn?.(`joinCall failed: ${error instanceof Error ? error.message : String(error)}`); }
  };

  // Written from callbacks, so kept in an object (control-flow narrowing would otherwise pin these to null).
  const state: { stopped: PlaybackReport | null; error: { status: number; error: string } | null } = { stopped: null, error: null };
  const speechController = new AbortController();
  const onTurnAbort = () => speechController.abort();
  env.signal?.addEventListener('abort', onTurnAbort, { once: true });
  const pb: { ref: { session: PlaybackSession; stoppedPromise: Promise<PlaybackReport> } | null } = { ref: null };
  const ensurePlayback = () => {
    if (pb.ref) return pb.ref;
    const session = env.player.open('reply', {
      onSegmentStart: (start) => {
        const sinceEnd = start.at - item.endAt;
        if (metrics.firstAudioMs === undefined) metrics.firstAudioMs = sinceEnd;
        if (start.kind === 'filler' && metrics.fillerStartMs === undefined) metrics.fillerStartMs = sinceEnd;
        if (start.kind === 'sentence' && metrics.firstSentenceMs === undefined) metrics.firstSentenceMs = sinceEnd;
      },
    });
    const stoppedPromise = session.whenDone().then((report) => {
      if (report.reason !== 'completed') {
        state.stopped = report;
        speechController.abort();
      }
      return report;
    });
    pb.ref = { session, stoppedPromise };
    const silencedAt = env.silencedAt?.() ?? 0;
    if (silencedAt > 0 && (silencedAt >= turnStartedAt || silencedAt >= item.endAt)) session.stop('manual');
    return pb.ref;
  };
  /** The head will not (or cannot) say anything more: let an early backchannel finish, then move on. */
  const settleEarlyPlayback = async (): Promise<void> => {
    if (!pb.ref) return;
    pb.ref.session.finish();
    await pb.ref.stoppedPromise;
  };

  // A person alone in the VC will certainly be answered: start a short backchannel now, without waiting for the
  // head's decision (the head can be slow when its process is busy), and tell the head which one it was.
  let fillerQueued = false;
  const early = env.interjection || silent ? null : pickEarlyFiller(env, item, request.participants);
  if (early) {
    request.fillerId = early.id;
    const writer = ensurePlayback().session.addSegment(early.text, 'filler');
    writer.writeMono24k(early.pcm);
    writer.end();
    fillerQueued = true;
  }

  const open: VoiceTurnOpenResult = await env.client.turn(request, {
    signal: env.signal,
    decisionTimeoutMs: env.decisionTimeoutMs,
  });

  if (open.status === 'rate_limited') {
    metrics.note = 'rate_limited';
    env.showUnanswered?.({ userId: item.userId, name: item.name, text: item.text }, 'rate_limited');
    await settleEarlyPlayback();
    env.signal?.removeEventListener('abort', onTurnAbort);
    metrics.totalMs = now() - item.endAt;
    finishLog();
    return { responded: false, path: 'head', settled: Promise.resolve() };
  }
  if (open.status === 'unavailable') {
    if (open.reason === 'aborted') {
      metrics.path = 'none';
      metrics.note = 'aborted';
      env.signal?.removeEventListener('abort', onTurnAbort);
      finishLog();
      return { responded: true, path: 'none', settled: Promise.resolve() };
    }
    if (env.interjection) {
      // Her reply is still going on and the old path would cut it off: leave the utterance to the queue, which waits for her to finish.
      metrics.path = 'none';
      metrics.note = `head_${open.reason}${open.httpStatus ? `_${open.httpStatus}` : ''}`;
      env.signal?.removeEventListener('abort', onTurnAbort);
      finishLog();
      return { responded: false, path: 'none', undecided: true, settled: Promise.resolve() };
    }
    // Before the first line: hand this utterance to the old path.
    metrics.path = 'legacy';
    metrics.respond = true;
    metrics.note = `head_${open.reason}${open.httpStatus ? `_${open.httpStatus}` : ''}`;
    postHeard(); // the old path always answers
    await settleEarlyPlayback(); // the legacy path plays through the same player: let the backchannel end first
    env.signal?.removeEventListener('abort', onTurnAbort);
    try {
      if (!silent) await env.legacy(item); // the old path only speaks: a silent she has nothing to say it with
    } catch (error) {
      env.warn?.(`legacy path failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    metrics.totalMs = now() - item.endAt;
    finishLog();
    return { responded: true, path: 'legacy', settled: Promise.resolve() };
  }

  // From here on the head owns the turn.
  metrics.decisionMs = open.decisionMs;
  const onAbort = () => open.cancel();
  env.signal?.addEventListener('abort', onAbort, { once: true });
  const cleanup = () => env.signal?.removeEventListener('abort', onAbort);

  const consumeSilently = async (): Promise<void> => {
    try {
      for await (const line of open.lines) {
        if (line.type === 'error') env.warn?.(`turn error line: ${line.status} ${line.error}`);
      }
    } catch { /* the client does not throw; stay safe */ }
  };

  if (!open.decision.respond) {
    await env.interjection?.decided(false);
    await Promise.race([consumeSilently(), sleep(2_000)]);
    open.cancel();
    cleanup();
    env.showUnanswered?.({ userId: item.userId, name: item.name, text: item.text }, 'not_addressed');
    await settleEarlyPlayback();
    env.signal?.removeEventListener('abort', onTurnAbort);
    metrics.totalMs = now() - item.endAt;
    finishLog();
    return { responded: false, path: 'head', settled: Promise.resolve() };
  }

  /**
   * She is silent: nothing is synthesized or played (no playback is opened, no filler); each sentence of the reply is written in the game's
   * chat, in order (the mod's chat bubble; a person without the mod cannot read it). The `speech` and `intent` lines and the end work as
   * they do for a spoken reply, and the lines the head wrote are all kept (nothing is cut, so there is nothing to tell it with `said`).
   */
  const runSilentReply = async (): Promise<DcVoiceTurnResult> => {
    const written: string[] = [];
    let chain: Promise<unknown> = Promise.resolve();
    try {
      for await (const line of open.lines) {
        if (line.type === 'sentence') {
          written.push(line.text);
          const text = line.text;
          chain = chain.then(() => env.gameLine?.(text)).catch(() => undefined);
        } else if (line.type === 'intent') {
          env.warn?.(`turn intent: ${line.kind} delivered=${line.delivered === true}`);
        } else if (line.type === 'speech') {
          takeSpeech(line);
        } else if (line.type === 'call') {
          pendingJoin = true;
        } else if (line.type === 'error') {
          state.error = { status: line.status, error: line.error };
          break;
        } else if (line.type === 'done') {
          break;
        }
      }
    } catch { /* the client does not throw; stay safe */ }
    await chain;
    cleanup();
    env.signal?.removeEventListener('abort', onTurnAbort);
    metrics.totalMs = now() - item.endAt;
    metrics.outChars = written.join('').length;
    metrics.note = state.error ? `error:${state.error.error}` : 'silent_text';
    if (!written.length) metrics.path = 'none';
    finishLog();
    applySpeech();
    applyCall();
    return { responded: written.length > 0, path: metrics.path, settled: Promise.resolve() };
  };

  await env.interjection?.decided(true); // she is stopped here (and the turn she was in told what she said), before this one speaks
  metrics.respond = true;
  postHeard(); // she answers: show what she heard, ahead of the reply's own post
  if (silent) return await runSilentReply();
  const { session: playback, stoppedPromise } = ensurePlayback();
  if (open.decision.filler && !fillerQueued && env.soloFillers !== false) {
    const stored = env.fillers.get(open.decision.filler.id);
    if (stored) {
      const writer = playback.addSegment(stored.text || open.decision.filler.text, 'filler');
      writer.writeMono24k(stored.pcm);
      writer.end();
      fillerQueued = true;
    }
  }
  const limiter = new Limiter(env.maxParallelSpeech ?? 2);
  const sentences: string[] = [];
  const jobs: Array<Promise<unknown>> = [];
  const consume = (async (): Promise<void> => {
    try {
      for await (const line of open.lines) {
        if (line.type === 'sentence') {
          sentences.push(line.text);
          if (state.stopped) continue;
          const writer = playback.addSegment(line.text, 'sentence');
          jobs.push(limiter.run(() => voiceSentence(
            {
              client: env.client, voicepeakWav: env.voicepeakWav, log: env.warn,
              onVoice: (info) => {
                spoken.voice ??= info.voiceName;
                voiceStats.recordSynthesis(info.voiceName, info.firstChunkMs);
              },
            },
            writer,
            { text: line.text, voiceText: line.voiceText, signal: speechController.signal },
          )));
        } else if (line.type === 'intent') {
          env.warn?.(`turn intent: ${line.kind} delivered=${line.delivered === true}`);
        } else if (line.type === 'speech') {
          takeSpeech(line);
        } else if (line.type === 'call') {
          pendingJoin = true;
        } else if (line.type === 'error') {
          state.error = { status: line.status, error: line.error };
          break; // nothing after an error line is spoken
        } else if (line.type === 'done') {
          break;
        }
      }
    } catch { /* the client does not throw; stay safe */ }
  })();

  // Wait for the lines to end, or for playback to be cut off, whichever comes first.
  await Promise.race([consume, stoppedPromise]);

  const finalize = (report: PlaybackReport): { settled: Promise<void>; interrupted: boolean } => {
    const interrupted = report.reason !== 'completed';
    const spokenSentences = report.segments
      .filter(segment => segment.kind === 'sentence')
      .map(segment => segment.text.slice(0, segment.playedChars))
      .join('');
    metrics.totalMs = now() - item.endAt;
    metrics.outChars = interrupted ? spokenSentences.length : sentences.join('').length;
    const spokenSomething = report.segments.some(segment => segment.playedChars > 0);
    if (interrupted) metrics.note = `interrupted:${report.reason}`;
    else if (state.error) metrics.note = `error:${state.error.error}`;
    if (!sentences.length && fillerQueued && spokenSomething) metrics.path = 'filler_only';
    if (!interrupted) {
      env.signal?.removeEventListener('abort', onTurnAbort);
      cleanup();
      finishLog();
      return { settled: Promise.resolve(), interrupted };
    }
    // Interrupted: let the head finish writing its record (read its remaining lines), then tell it what was said.
    const settled = (async () => {
      const drainMs = env.drainMs ?? 8_000;
      await Promise.race([consume, sleep(report.reason === 'barge_in' ? Math.min(drainMs, env.drainAfterBargeMs ?? 1_000) : drainMs)]);
      open.cancel();
      cleanup();
      env.signal?.removeEventListener('abort', onTurnAbort);
      const intended = sentences.join('');
      const said = await env.client.said({
        conversationId: env.conversationId,
        text: intended || report.spokenText,
        source: 'reply',
        at: new Date(now()).toISOString(),
        interrupted: true,
        spokenText: report.spokenText,
      });
      if (said.status !== 'ok') env.warn?.(`said (interrupted) failed: ${said.reason}`);
      finishLog();
    })().catch(() => undefined);
    return { settled, interrupted };
  };

  if (state.stopped) {
    const result = finalize(state.stopped);
    applySpeech();
    applyCall();
    return { responded: true, path: metrics.path, settled: result.settled };
  }
  // Lines are over (done / error / broken stream): no more sentences, let the audio finish.
  await Promise.all(jobs);
  playback.finish();
  const report = await stoppedPromise;
  const result = finalize(report);
  applySpeech(); // her own words are over: now she changes
  applyCall(); // and now she comes
  const spokenSomething = report.segments.some(segment => segment.playedChars > 0);
  return { responded: spokenSomething || sentences.length > 0, path: metrics.path, settled: result.settled };
}

const URGENT_WORDS = /止まっ|止まれ|危な|あぶな|逃げ|助けて|やばい|死ぬ|落ち|燃え|ストップ/;
const APOLOGY_OR_THANKS = /ごめん|すみません|申し訳|ありがと|感謝|助かった|お礼/;
let lastEarlyFillerId = '';

/**
 * The backchannel to start before the decision: for one person alone in the VC (when switched on) or for words said with the talk key held, a message of at least 8
 * characters, and not for urgent words, apologies or thanks (a "うん" would be wrong there). Short clips first.
 */
export function pickEarlyFiller(
  env: Pick<DcVoiceTurnEnv, 'fillers' | 'random' | 'soloFillers'>,
  item: Pick<TurnItem, 'userId' | 'text'> & { directed?: boolean },
  participants: string[],
): { id: string; text: string; pcm: Buffer } | null {
  // With the recorded sounds off (SHANNON_DC_VOICE_FILLER) nothing is played, the talk key included.
  if (env.soloFillers === false) return null;
  // Alone in the call, or words said with the talk key held (the head always answers those).
  const alone = participants.length === 1 && participants[0] === item.userId;
  if (!alone && item.directed !== true) return null;
  const text = item.text.trim();
  if (text.length < 8 || URGENT_WORDS.test(text) || APOLOGY_OR_THANKS.test(text)) return null;
  const all = env.fillers.ids()
    .map(id => env.fillers.get(id))
    .filter((filler): filler is NonNullable<typeof filler> => filler !== undefined && filler.pcm.length > 0);
  if (all.length === 0) return null;
  const short = all.filter(filler => filler.text.length <= 6);
  const pool = (short.length > 0 ? short : all).filter(filler => filler.id !== lastEarlyFillerId);
  const choices = pool.length > 0 ? pool : all;
  const chosen = choices[Math.floor((env.random ?? Math.random)() * choices.length) % choices.length]!;
  lastEarlyFillerId = chosen.id;
  return chosen;
}

function toHeardItem(entry: HeardEntry): VoiceHeardItem {
  return { userId: entry.userId, name: entry.name, text: entry.text, at: new Date(entry.at).toISOString() };
}
