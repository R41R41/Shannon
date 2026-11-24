/**
 * dc-voice: everything for one guild's VC conversation through the head, wired together:
 *
 *   receiver -> UtteranceCollector (per person) -> STT (the head, Groq) -> TurnQueue (one turn at a time) -> runDcVoiceTurn
 *                  |                                                           |
 *             SpeakerTracker  <-  BargeInMonitor / BackchannelMonitor      SpeechPlayer (one continuous raw stream)
 *                  ^
 *             the mouth (VoiceMouth) waits on it, and speaks through `speakLine`
 *
 * No discord.js here: the Discord pieces (receiver, AudioPlayer, member lookups) arrive through `DcVoiceGuildDeps`,
 * which is what lets the whole thing run against fakes in tests.
 */
import { makeWav, pcm48kStereoTo16kMono, pcmLevelDb } from './pcm.js';
import { BackchannelMonitor } from './backchannel.js';
import type { SpeechMode, SpeechRate, SpeechState } from '../../common/speechMode.js';
import { BargeInMonitor, type BargeInSettings } from './bargeIn.js';
import { SpeakerTracker } from './speakerTracker.js';
import { voiceSentence } from './sentenceVoice.js';
import { RoomDedup, rmsOfPcm16 } from './roomDedup.js';
import { getVoiceTimingStats } from './voiceCast.js';
import { TurnQueue, type HeardEntry, type TurnItem } from './turnQueue.js';
import { UtteranceCollector, type ReceiverLike, type Utterance } from './utteranceCollector.js';
import type { FillerSource } from './speechFillerStore.js';
import type { SpeechPlayer } from './speechPlayer.js';
import type { MouthHost, MouthLineHandle } from './voiceMouthCore.js';
import type { EventLoopDelayLogger } from './dcVoiceMetrics.js';
import type { ShannonCoreVoiceClient } from '../../integration/shannonCoreVoiceClient.js';
import type { DcVoiceStt } from '../../llm/voice/dcVoiceStt.js';
import { runDcVoiceTurn } from '../../llm/voice/dcVoiceTurn.js';

export interface DcVoiceGuildDeps {
  guildId: string;
  textChannelId: string;
  voiceChannelId: string;
  /** The voice channel id to tell the head now, when it can change (the room goes on while the Discord call comes and goes); else `voiceChannelId`. */
  currentVoiceChannelId?: () => string;
  /** The text channel's own name, for the head to title a conversation nobody bound (one head). */
  title?: () => string | undefined;
  receiver: ReceiverLike;
  /** EndBehaviorType.AfterSilence */
  endBehaviorAfterSilence: number;
  decodeOpus: (packets: Buffer[]) => Buffer;
  isBot: (userId: string) => boolean;
  displayName: (userId: string) => string;
  /** Everybody in the VC except bots. */
  humanIds: () => string[];
  /** Open mic: everyone. PTT: the PTT person only. */
  shouldListen: (userId: string) => boolean;
  player: SpeechPlayer;
  client: ShannonCoreVoiceClient;
  fillers: FillerSource;
  /** Whether a recorded sound may play before the decision to a person alone in the call (see `DcVoiceTurnEnv.soloFillers`). Absent: yes. */
  soloFillers?: boolean;
  stt: DcVoiceStt;
  voicepeakWav: (text: string) => Promise<Buffer>;
  /** The old path for one utterance; resolves when its playback is over. */
  legacy: (item: TurnItem) => Promise<void>;
  /** Show what was heard and answered in the game (the Discord text channel does not get the call's talk). */
  showHeard: (heard: { name: string; text: string }) => void;
  /** What was heard and not answered (the head decided against it, the turn was dropped while waiting, a rate limit): for the speaker's own screen. */
  showUnanswered?: (heard: { userId: string; name: string; text: string }, reason: 'not_addressed' | 'dropped' | 'rate_limited') => void;
  /** Where this person's utterance stands: being transcribed, being thought over by the head, or done. */
  onTurnState?: (userId: string, state: 'listening' | 'thinking' | 'idle') => void;
  /** The Minecraft name of a speaker (by Discord name; by id for a person at the mod), when known; it goes to the head with each turn. */
  minecraftName?: (displayName: string, userId?: string) => string | undefined;
  /** Where a speaker stands in the game, by their Minecraft name (whole blocks), when the body can see them; it goes to the head with each turn. */
  speakerPosition?: (minecraftName: string | undefined, userId: string) => { x: number; y: number; z: number; dimension?: string } | undefined;
  /** Whether she is in this room's Discord call now. */
  inCall?: () => boolean;
  /** Brings her into the Discord call of this speaker (else the owner's): the head's reply said someone asked her to. */
  joinCall?: (userId: string) => void | Promise<void>;
  /** Whether a person at the mod is the owner (their id there may be `mc:<uuid>`, which the head cannot tell from a guest). */
  isOwner?: (userId: string) => boolean;
  /** Whether two microphones in the room may have heard the same voice (a person at the mod is in it); with none, every utterance stands alone. */
  dedupEnabled?: () => boolean;
  /** The mouth, or null when it is switched off. */
  mouth: { attach(host: MouthHost): () => void; getSituation(): string | undefined; silence?(hushMs: number): void; queuedCount?(): number } | null;
  backchannel: boolean;
  /** How readily a voice over her reply makes her quieter (the numbers; see `BargeInMonitor`), and how long a new turn waits for the one she was cut out of. */
  bargeIn?: BargeInSettings & { orderWaitMs?: number };
  /** Whether the person is speaking with the talk key held now (meant for her): their voice makes her quieter at once, without the first 0.8 s. */
  isDirected?: (userId: string) => boolean;
  /** How long her mouth stays quiet after a stop by hand (`silence`). Default 20 s. */
  stopHushMs?: number;
  /** How she speaks now (the body's one value); absent: chatty. Read at the start of each turn. */
  speech?: () => SpeechState;
  /** Sets how she speaks, for a person the turn has confirmed as the owner. `by` is the speaker's id (the log only). */
  setSpeech?: (change: { mode?: SpeechMode; rate?: SpeechRate }, by: string) => void;
  /** Puts a line in the game's chat (the mod's `/bot_chat`); resolves whether it got there. Where a reply is written when she is silent. */
  gameLine?: (text: string) => Promise<boolean>;
  loopMonitor?: EventLoopDelayLogger;
  log: (line: string) => void;
  warn: (line: string) => void;
  now?: () => number;
  /** Test hooks. */
  decisionTimeoutMs?: number;
  drainMs?: number;
}

interface SpeechSpan { start: number; end: number | null }

const FOLLOW_WINDOW_MS = 8_000;
const DEFAULT_STOP_HUSH_MS = 20_000;

/** Words that mean "stop talking" and nothing else (the whole utterance; "stop" / "止まって" are left out: they mean stop the work). */
const SILENCE_PHRASE = /^(?:黙って|だまって|黙れ|だまれ|静かに|しずかに|うるさい|声を止めて|しゃべるのやめて|喋るのやめて|しゃべらないで|喋らないで)(?:ください|くれ|よ|ね)*$/u;

/** Whether an utterance is only a spoken "be quiet" (see `SILENCE_PHRASE`); a longer sentence that merely starts with one is not. */
export function isSilencePhrase(text: string): boolean {
  const plain = text.normalize('NFKC').replace(/[\s\p{P}\p{S}ー〜~]/gu, '').replace(/^(?:ちょっと|ねえ|ねぇ|シャノン)+/u, '');
  return plain.length > 0 && SILENCE_PHRASE.test(plain);
}

export class DcVoiceGuildSession implements MouthHost {
  readonly guildId: string;
  readonly conversationId: string;
  readonly client: ShannonCoreVoiceClient;
  readonly tracker: SpeakerTracker;
  readonly queue: TurnQueue;
  readonly collector: UtteranceCollector;
  private readonly now: () => number;
  private readonly abort = new AbortController();
  private readonly spans: SpeechSpan[] = [];
  private lastConversationAt = 0;
  private disposed = false;
  private barge: BargeInMonitor | null = null;
  /** The person's words that are being asked of the head (one at a time) while her reply is still being spoken, until the head has decided. */
  private interjection: Promise<void> | null = null;
  /** The same person's whole turn (to the end of what she says in it), until it is over. */
  private interjected: Promise<void> | null = null;
  /** The turn the queue is running (or ran last), resolved once the head has been told what she said of it (`said`). */
  private turnEnded: Promise<void> = Promise.resolve();
  private readonly cleanups: Array<() => void> = [];
  private readonly background = new Set<Promise<unknown>>();
  private readonly dedup: RoomDedup;
  private detachMouth: (() => void) | null = null;
  private audience = true;
  private silencedAt = 0;

  constructor(private readonly deps: DcVoiceGuildDeps) {
    this.guildId = deps.guildId;
    this.conversationId = `discord:${deps.guildId}:${deps.textChannelId}`;
    this.client = deps.client;
    this.now = deps.now ?? Date.now;
    this.tracker = new SpeakerTracker({ now: this.now });
    this.dedup = new RoomDedup({ now: this.now });
    this.queue = new TurnQueue({
      now: this.now,
      run: async (item) => {
        // An interjection (see `interject`) owns the speaker until it is over.
        while (this.interjection || this.interjected) await Promise.allSettled([this.interjection, this.interjected]);
        let ended!: () => void;
        this.turnEnded = new Promise<void>((resolve) => { ended = resolve; });
        deps.onTurnState?.(item.userId, 'thinking');
        try {
          const result = await runDcVoiceTurn(this.turnEnv(), item);
          this.lastConversationAt = this.now();
          this.track(result.settled);
          void result.settled.then(ended, ended);
          return { responded: result.responded };
        } catch (error) {
          ended();
          throw error;
        } finally {
          deps.onTurnState?.(item.userId, 'idle');
        }
      },
      onDrop: (item, reason) => {
        deps.warn(`[DcVoice] turn dropped (${reason}) user=${item.userId} chars=${item.text.length}`);
        deps.showUnanswered?.({ userId: item.userId, name: item.name, text: item.text }, 'dropped');
      },
    });
    this.collector = new UtteranceCollector({
      receiver: deps.receiver,
      tracker: this.tracker,
      endBehaviorAfterSilence: deps.endBehaviorAfterSilence,
      decode: deps.decodeOpus,
      isIgnored: deps.isBot,
      shouldCollect: deps.shouldListen,
      onUtterance: (utterance) => this.track(this.handleUtterance(utterance)),
      acceptShort: durationMs => this.barge?.listensToShort(durationMs) ?? false,
      onDiscard: (info) => {
        deps.log(`[DcVoice] discard user=${info.userId} reason=${info.reason} ms=${Math.round(info.durationMs)}`);
        this.barge?.settle({ userId: info.userId, closedAt: this.now() });
      },
      now: this.now,
      log: deps.warn,
    });
  }

  start(): void {
    this.collector.start();
    // When did Shannon speak? (for `followsShannonTurn`)
    this.cleanups.push(this.deps.player.onSpeakingChange((speaking, kind) => {
      const now = this.now();
      if (speaking) {
        this.spans.push({ start: now, end: null });
        if (this.spans.length > 30) this.spans.shift();
      } else {
        const open = [...this.spans].reverse().find(span => span.end === null);
        if (open) open.end = now;
        if (kind !== 'backchannel') this.lastConversationAt = now;
      }
    }));
    const { orderWaitMs: _orderWaitMs, ...bargeSettings } = this.deps.bargeIn ?? {};
    const barge = this.barge = new BargeInMonitor({
      ...bargeSettings,
      tracker: this.tracker,
      player: this.deps.player,
      shouldListen: this.deps.shouldListen,
      ...(this.deps.isDirected ? { isDirected: this.deps.isDirected } : {}),
      now: this.now,
      log: this.deps.log,
      onBargeIn: ({ userId, report }) => this.deps.log(
        `[DcVoice] barge-in user=${userId} playedMs=${report.playedMs} spokenChars=${report.spokenText.length}`,
      ),
    });
    this.cleanups.push(() => barge.dispose());
    if (this.deps.backchannel) {
      const backchannel = new BackchannelMonitor({
        tracker: this.tracker,
        collector: this.collector,
        player: this.deps.player,
        fillers: this.deps.fillers,
        // A silent she makes no sound at all, a backchannel included.
        shouldListen: (userId: string) => this.deps.shouldListen(userId) && this.deps.speech?.().mode !== 'silent',
        humanCount: () => this.deps.humanIds().length,
        lastConversationAt: () => this.lastConversationAt,
        now: this.now,
        log: this.deps.log,
      });
      this.cleanups.push(() => backchannel.dispose());
    }
    if (this.deps.mouth) {
      if (this.audience) this.detachMouth = this.deps.mouth.attach(this);
      this.cleanups.push(() => { const detach = this.detachMouth; this.detachMouth = null; detach?.(); });
    }
    if (this.deps.loopMonitor) this.cleanups.push(this.deps.loopMonitor.acquire());
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
    for (const cleanup of this.cleanups.splice(0)) {
      try { cleanup(); } catch { /* best effort */ }
    }
    this.collector.dispose();
    this.queue.dispose();
    this.deps.player.dispose();
  }

  /**
   * Whether anybody can hear her (the Discord call is attached, or somebody listens through the mod). While nobody can, the mouth is not
   * attached, so its lines are turned away as `not_in_voice` and nothing is voiced for nobody. A room that always has its call (the Discord
   * path) never calls this.
   */
  setAudience(present: boolean): void {
    if (this.audience === present) return;
    this.audience = present;
    if (!this.deps.mouth || this.disposed) return;
    if (present && !this.detachMouth) {
      this.detachMouth = this.deps.mouth.attach(this);
    } else if (!present && this.detachMouth) {
      const detach = this.detachMouth;
      this.detachMouth = null;
      detach();
    }
  }

  /**
   * Stops her voice now (the mod's key, `/voice_stop`, a spoken "be quiet"): what plays is cut (`player.stop('manual')`; the mod is told to
   * drop what it holds), the mouth's waiting lines are closed and held quiet for a while, and a reply the head is still working on is not
   * spoken. Words said after this are answered as usual.
   */
  silence(reason: 'ctrl' | 'slash' | 'voice_phrase' | 'mode', userId?: string): void {
    if (this.disposed) return;
    this.silencedAt = this.now();
    const playing = this.deps.player.current() !== null;
    this.deps.player.stop('manual');
    // A switch to silent mutes the mouth by itself (`muted`), so it needs no hush that would outlast a switch back.
    this.deps.mouth?.silence?.(reason === 'mode' ? 0 : (this.deps.stopHushMs ?? DEFAULT_STOP_HUSH_MS));
    this.deps.log(`[DcVoice] silence reason=${reason}${userId ? ` user=${userId}` : ''} playing=${playing}`);
  }

  /** She has just gone into the game and the call's open microphones are no longer listened to: what is being collected from them is let go (push-to-talk and the mod go on). */
  dropOpenMicSpeech(): number {
    if (this.disposed) return 0;
    const dropped = this.collector.dropUnlistened();
    if (dropped > 0) this.deps.log(`[DcVoice] open-mic speech dropped: ${dropped}`);
    return dropped;
  }

  /** Whether something of hers is playing or the mouth has lines waiting (a spoken "be quiet" only counts then). */
  soundsNow(): boolean { return this.deps.player.current() !== null; }

  /** Resolves when all work started so far (STT, turns, drains) has settled. Tests. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  // ── MouthHost ─────────────────────────────────────────────────────────────

  conversationActive(): boolean { return this.queue.isActive(); }

  playbackBusy(): boolean { return this.deps.player.current() !== null; }

  onConversationChange(listener: () => void): () => void {
    const offQueue = this.queue.onChange(() => listener());
    const offPlayer = this.deps.player.onSpeakingChange(() => listener());
    return () => { offQueue(); offPlayer(); };
  }

  participants(): string[] { return this.deps.humanIds().slice(0, 50); }

  heard(): HeardEntry[] { return this.queue.heard(); }

  speakLine(text: string, tags: string | undefined): MouthLineHandle {
    const session = this.deps.player.open('mouth');
    const writer = session.addSegment(text, 'line');
    const controller = new AbortController();
    void voiceSentence(
      {
        client: this.deps.client, voicepeakWav: this.deps.voicepeakWav, log: this.deps.warn,
        onVoice: (info) => getVoiceTimingStats().recordSynthesis(info.voiceName, info.firstChunkMs),
      },
      writer,
      { text, style: tags, signal: controller.signal },
    ).then(() => session.finish(), () => session.finish());
    const done = session.whenDone().then((report) => {
      if (report.reason === 'completed') {
        return { status: report.spokenText ? 'spoken' as const : 'failed' as const, spokenText: report.spokenText };
      }
      return { status: 'stopped' as const, spokenText: report.spokenText };
    });
    return {
      done,
      stop: (reason) => {
        controller.abort();
        session.stop(reason);
      },
    };
  }

  // ── conversation ──────────────────────────────────────────────────────────

  private track<T>(promise: Promise<T>): void {
    const tracked = promise.catch(() => undefined).finally(() => { this.background.delete(tracked); });
    this.background.add(tracked);
  }

  private async handleUtterance(utterance: Utterance): Promise<void> {
    if (this.disposed) return;
    const release = this.queue.reserve();
    this.deps.onTurnState?.(utterance.userId, 'listening');
    let queued = false;
    let entry: ReturnType<RoomDedup['register']> | null = null;
    try {
      const mono = utterance.pcm16kMono ?? pcm48kStereoTo16kMono(utterance.pcm);
      const wav = makeWav(mono, 16_000, 1);
      if (this.deps.dedupEnabled?.() ?? true) entry = this.dedup.register(utterance.userId, utterance.startedAt, utterance.rms ?? rmsOfPcm16(mono));
      const result = await this.deps.stt(wav, { durationMs: utterance.durationMs, speakerId: utterance.userId });
      if (this.disposed) return;
      if (result.status !== 'ok') {
        if (entry) await this.dedup.settle(entry, null);
        this.deps.log(`[DcVoice] stt user=${utterance.userId} status=${result.status} ms=${result.sttMs} utt=${Math.round(utterance.durationMs)} level=${pcmLevelDb(mono)}`);
        this.barge?.settle({ userId: utterance.userId, closedAt: utterance.closedAt });
        return;
      }
      // Another mic that heard the same voice (the louder one stays).
      if (entry && await this.dedup.settle(entry, result.text) === 'drop') {
        this.deps.log(`[DcVoice] same voice heard twice: dropped user=${utterance.userId} chars=${result.text.length}`);
        this.barge?.settle({ userId: utterance.userId, closedAt: utterance.closedAt });
        return;
      }
      if (this.disposed) return;
      // Her own voice coming back through the person's speakers is not a turn: it is not answered (and does not reach the head).
      // Words over a reply that is still being spoken are an 'overlap': the head decides whether they are for her, and her stopping follows.
      // An utterance made with the talk key held is meant for her, so it is never taken for her own voice.
      if (isSilencePhrase(result.text) && (this.soundsNow() || (this.deps.mouth?.queuedCount?.() ?? 0) > 0)) {
        this.deps.log(`[DcVoice] silence phrase user=${utterance.userId} chars=${result.text.length}`);
        this.barge?.settle({ userId: utterance.userId, closedAt: utterance.closedAt });
        this.silence('voice_phrase', utterance.userId);
        return;
      }
      const settled = this.barge?.settle({
        userId: utterance.userId, closedAt: utterance.closedAt, startedAt: utterance.startedAt, endAt: utterance.endAt, text: result.text,
      });
      if (settled === 'echo' && !utterance.directed) return;
      // The `🎤 name: text` post is not made here: runDcVoiceTurn makes it once she has decided to answer (an utterance she does not answer stays out of the channel).
      const name = this.deps.displayName(utterance.userId);
      this.lastConversationAt = this.now();
      const input = {
        userId: utterance.userId,
        name,
        text: result.text,
        startedAt: utterance.startedAt,
        endAt: utterance.endAt,
        sttMs: result.sttMs,
        utteranceMs: utterance.durationMs,
        endpointMs: utterance.endpointMs,
        ...(utterance.directed ? { directed: true } : {}),
      };
      if (settled === 'overlap' && !this.interjection) {
        queued = true; // the interjection reports this person's state itself
        this.interject({ ...input, queuedAt: this.now(), parts: 1 });
      } else {
        // One head question at a time while she speaks: this one waits its turn in the queue, and she need not stay quieter for it.
        if (settled === 'overlap') this.barge?.decided(utterance.userId, false);
        queued = true;
        this.queue.submit(input);
      }
    } finally {
      if (entry && entry.text === null) void this.dedup.settle(entry, null); // left early (an error): the others do not wait for it
      release();
      // A turn that was queued reports its own end (the queue's run); the rest are done here.
      if (!queued) this.deps.onTurnState?.(utterance.userId, 'idle');
    }
  }

  /**
   * Words that overlapped her reply while she is still speaking it: ask the head now, beside the reply (the queue would hold them until
   * her reply was over). The head's decision does the rest (`decided`): to answer stops her, not to answer leaves her reply alone and
   * the words are only remembered as heard. A head that cannot be reached leaves it to the queue.
   *
   * Two things are tracked apart. `interjection` lasts from the question to the decision (and the stop that follows it): while it is set,
   * another overlap waits in the queue (one question to the head at a time). `interjected` lasts to the end of the whole turn, so the
   * queue does not start a turn while this one is speaking. Once the decision is made the next overlap, over the reply this turn is now
   * speaking, is asked of the head again and stops this one.
   */
  private interject(item: TurnItem): void {
    const hold = this.queue.reserve();
    this.deps.onTurnState?.(item.userId, 'thinking');
    let askDone!: () => void;
    const asking = new Promise<void>((resolve) => { askDone = resolve; });
    let ended!: () => void;
    const turnEnded = new Promise<void>((resolve) => { ended = resolve; });
    let reported = false;
    const decision = async (respond: boolean): Promise<void> => {
      reported = true;
      try {
        await this.decided(item.userId, respond, turnEnded);
      } finally {
        if (this.interjection === asking) this.interjection = null;
        askDone();
      }
    };
    const done = (async () => {
      try {
        const result = await runDcVoiceTurn({ ...this.turnEnv(), interjection: { decided: decision } }, item);
        this.lastConversationAt = this.now();
        void result.settled.then(ended, ended);
        this.track(result.settled);
        if (result.undecided) this.queue.submit(item);
        else if (!result.responded) this.queue.remember(item);
      } catch {
        ended();
        this.queue.remember(item);
      }
    })().finally(() => {
      // A head that never decided (could not be reached, or turned the question away) must not leave her quiet.
      if (!reported) this.barge?.decided(item.userId, false);
      if (this.interjection === asking) this.interjection = null;
      askDone();
      if (this.interjected === done) this.interjected = null;
      this.deps.onTurnState?.(item.userId, 'idle');
      hold();
    });
    this.interjection = asking;
    this.interjected = done;
    this.track(done);
  }

  /**
   * The head decided about an interjection (see `BargeInMonitor.decided`). When it stops her, the turn she was in tells the head what she
   * said before this one goes on. From here on the turn that speaks is this one (`turnEnded`), which a later interjection waits for in turn.
   */
  private async decided(userId: string, respond: boolean, thisTurnEnded: Promise<void>): Promise<void> {
    const outcome = this.barge?.decided(userId, respond);
    if (!respond) return;
    const previous = this.turnEnded;
    this.turnEnded = thisTurnEnded;
    if (outcome !== 'stopped') return;
    const wait = new Promise<void>((resolve) => { const timer = setTimeout(resolve, this.deps.bargeIn?.orderWaitMs ?? 2_000); timer.unref?.(); });
    await Promise.race([previous, wait]);
  }

  /**
   * How long before an utterance began she last finished speaking, in ms (0: she was speaking when it began); undefined when she has not
   * lately. The head counts its follow-up window (~20 s, `SHANNON_ADDRESSED`) from this.
   */
  private shannonSpokeMsAgo(startedAt: number): number | undefined {
    let latest: number | undefined;
    for (const span of this.spans) {
      if (span.start > startedAt) continue;
      if (span.end === null || span.end >= startedAt) return 0;
      latest = Math.max(latest ?? -Infinity, span.end);
    }
    return latest === undefined ? undefined : Math.max(0, startedAt - latest);
  }

  private followsShannonTurn(startedAt: number): boolean {
    return this.spans.some(span => span.start <= startedAt && (span.end === null || startedAt <= span.end + FOLLOW_WINDOW_MS));
  }

  private turnEnv() {
    return {
      conversationId: this.conversationId,
      voiceChannelId: this.deps.currentVoiceChannelId?.() ?? this.deps.voiceChannelId,
      title: () => this.deps.title?.(),
      client: this.deps.client,
      fillers: this.deps.fillers,
      soloFillers: this.deps.soloFillers,
      player: this.deps.player,
      silencedAt: () => this.silencedAt,
      speech: this.deps.speech,
      setSpeech: this.deps.setSpeech,
      gameLine: this.deps.gameLine,
      speakingNow: () => this.deps.player.speaking() !== null,
      followsShannonTurn: (startedAt: number) => this.followsShannonTurn(startedAt),
      shannonSpokeMsAgo: (startedAt: number) => this.shannonSpokeMsAgo(startedAt),
      speakerMinecraftName: (name: string, userId?: string) => this.deps.minecraftName?.(name, userId),
      speakerIsOwner: (userId: string) => this.deps.isOwner?.(userId) === true,
      speakerPosition: this.deps.speakerPosition,
      inCall: this.deps.inCall,
      joinCall: this.deps.joinCall,
      showUnanswered: this.deps.showUnanswered,
      participants: () => this.deps.humanIds(),
      heard: (userId: string) => this.queue.heard(userId),
      situation: () => this.deps.mouth?.getSituation(),
      voicepeakWav: this.deps.voicepeakWav,
      legacy: this.deps.legacy,
      showHeard: this.deps.showHeard,
      now: this.now,
      log: this.deps.log,
      warn: this.deps.warn,
      signal: this.abort.signal,
      decisionTimeoutMs: this.deps.decisionTimeoutMs,
      drainMs: this.deps.drainMs,
    };
  }
}
