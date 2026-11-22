/**
 * dc-voice: per-person capture of speech from the Discord receiver.
 *
 * One independent collection per speaking person (several people at once never mix). A collection ends after
 * `afterSilenceMs` (600 ms) of silence (the receiver's `AfterSilence`), or is cut at `maxMs` (30 s). Anything
 * shorter than `minMs` (0.5 s) of speech is thrown away, unless `acceptShort` says such a blip is worth hearing right now. A stream marked `pcm16kMono` (the mod's) carries 16 kHz mono chunks: they are joined, not decoded,
 * and its end is the speaker's own (a `cancelled` one is thrown away). The collector also feeds the SpeakerTracker with every
 * non-ignored speaker's start/end.
 */
import type { SpeakerTracker } from './speakerTracker.js';
import { pcmMs48kStereo } from './pcm.js';

export interface ReceiverLike {
  speaking: {
    on(event: 'start' | 'end', listener: (userId: string) => void): unknown;
    off(event: 'start' | 'end', listener: (userId: string) => void): unknown;
  };
  subscribe(userId: string, options: { end: { behavior: number; duration: number } }): StreamLike;
}

export interface StreamLike {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'end' | 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  destroy(error?: Error): unknown;
  /** The mod's stream: its chunks are already 16 kHz mono s16le (20 ms each), so the collector joins them and does not decode. */
  pcm16kMono?: boolean;
  /** The person pressed the talk key for this utterance (the head answers without being named). */
  directed?: boolean;
  /** The speaker took it back: the utterance is thrown away. */
  cancelled?: boolean;
  /** Loudness the speaker's side measured (u16 on the s16 scale); used to tell two mics that heard the same voice apart. */
  rms?: number;
}

export interface Utterance {
  userId: string;
  /** 48 kHz stereo s16le (empty when the audio came as pcm16kMono). */
  pcm: Buffer;
  /** 16 kHz mono s16le, when the audio came from the mod (no decode, no downmix). */
  pcm16kMono?: Buffer;
  /** The person pressed the talk key for it. */
  directed?: boolean;
  /** The loudness the speaker's side measured, when it did. */
  rms?: number;
  /** Epoch ms of the first packet. */
  startedAt: number;
  /** Epoch ms of the last packet (latency baseline). */
  endAt: number;
  /** Epoch ms the collection ended (last packet + the silence wait). */
  closedAt: number;
  /** Speech length (silence gaps are not sent by Discord, so this is voiced time). */
  durationMs: number;
  /** last packet -> stream end. */
  endpointMs: number;
  /** True when it was cut at the maximum length. */
  cut: boolean;
}

export interface UtteranceCollectorOptions {
  receiver: ReceiverLike;
  tracker: SpeakerTracker;
  /** EndBehaviorType.AfterSilence (passed in so this file has no discord dependency). */
  endBehaviorAfterSilence: number;
  /** Opus packets -> 48 kHz stereo s16le. */
  decode: (packets: Buffer[]) => Buffer;
  /** Bots and anyone who should not even be tracked. */
  isIgnored: (userId: string) => boolean;
  /** Whether to transcribe this person (open mic: everyone; PTT: the PTT person). */
  shouldCollect: (userId: string) => boolean;
  onUtterance: (utterance: Utterance) => void;
  /** Asked for an utterance shorter than `minMs`: true keeps it (she is speaking: "wait" is that short). */
  acceptShort?: (durationMs: number) => boolean;
  onDiscard?: (info: { userId: string; durationMs: number; reason: 'short' | 'empty' | 'cancelled' }) => void;
  afterSilenceMs?: number;
  minMs?: number;
  /** The shortest utterance of a stream that says it was meant for her (the push-to-talk key held): "うん" is a whole answer. */
  minDirectedMs?: number;
  maxMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface Collection {
  userId: string;
  stream: StreamLike;
  packets: Buffer[];
  startedAt: number;
  lastPacketAt: number;
  closed: boolean;
}

const PACKET_MS = 20;
/** 16 kHz mono s16le. */
const BYTES_PER_MS_16K_MONO = 32;

export class UtteranceCollector {
  private readonly active = new Map<string, Collection>();
  private readonly now: () => number;
  private readonly afterSilenceMs: number;
  private readonly minMs: number;
  private readonly minDirectedMs: number;
  private readonly maxPackets: number;
  private started = false;
  private disposed = false;

  private readonly onStart = (userId: string): void => {
    if (this.disposed || this.options.isIgnored(userId)) return;
    this.options.tracker.start(userId);
    if (this.options.shouldCollect(userId)) this.begin(userId);
  };

  private readonly onEnd = (userId: string): void => {
    if (this.disposed || this.options.isIgnored(userId)) return;
    this.options.tracker.end(userId);
  };

  constructor(private readonly options: UtteranceCollectorOptions) {
    this.now = options.now ?? Date.now;
    this.afterSilenceMs = options.afterSilenceMs ?? 600;
    this.minMs = options.minMs ?? 500;
    this.minDirectedMs = Math.min(this.minMs, options.minDirectedMs ?? 200);
    this.maxPackets = Math.floor((options.maxMs ?? 30_000) / PACKET_MS);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.options.receiver.speaking.on('start', this.onStart);
    this.options.receiver.speaking.on('end', this.onEnd);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.options.receiver.speaking.off('start', this.onStart);
    this.options.receiver.speaking.off('end', this.onEnd);
    for (const collection of [...this.active.values()]) {
      collection.closed = true;
      try { collection.stream.destroy(); } catch { /* already gone */ }
    }
    this.active.clear();
  }

  /** How long this person's current collection has been running (0 when not collecting). */
  collectingMs(userId: string): number {
    const collection = this.active.get(userId);
    return collection ? this.now() - collection.startedAt : 0;
  }

  isCollecting(userId: string): boolean { return this.active.has(userId); }

  /**
   * Lets go of the collections of people who are no longer listened to (`shouldCollect` is false for them now): what they were saying is not
   * answered. Others (push-to-talk, the mod) go on. Returns how many were dropped.
   */
  dropUnlistened(): number {
    let dropped = 0;
    for (const collection of [...this.active.values()]) {
      if (this.options.shouldCollect(collection.userId)) continue;
      collection.closed = true;
      this.active.delete(collection.userId);
      try { collection.stream.destroy(); } catch { /* already gone */ }
      this.options.onDiscard?.({ userId: collection.userId, durationMs: 0, reason: 'cancelled' });
      dropped += 1;
    }
    return dropped;
  }

  private begin(userId: string): void {
    if (this.active.has(userId)) return;
    let stream: StreamLike;
    try {
      stream = this.options.receiver.subscribe(userId, {
        end: { behavior: this.options.endBehaviorAfterSilence, duration: this.afterSilenceMs },
      });
    } catch (error) {
      this.options.log?.(`subscribe failed (${userId}): ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const now = this.now();
    const collection: Collection = { userId, stream, packets: [], startedAt: now, lastPacketAt: now, closed: false };
    this.active.set(userId, collection);
    stream.on('error', (error: Error) => {
      this.options.log?.(`receive stream error (${userId}): ${error.message}`);
    });
    stream.on('data', (chunk: Buffer) => {
      if (collection.closed) return;
      if (collection.packets.length === 0) collection.startedAt = this.now();
      collection.packets.push(chunk);
      collection.lastPacketAt = this.now();
      if (collection.packets.length >= this.maxPackets) this.finish(collection, true);
    });
    const onClose = () => this.finish(collection, false);
    stream.on('end', onClose);
    stream.on('close', onClose);
  }

  private finish(collection: Collection, cut: boolean): void {
    if (collection.closed) return;
    collection.closed = true;
    if (this.active.get(collection.userId) === collection) this.active.delete(collection.userId);
    if (cut) {
      try { collection.stream.destroy(); } catch { /* already gone */ }
    }
    const { userId } = collection;
    const stream = collection.stream;
    if (stream.cancelled) {
      this.options.onDiscard?.({ userId, durationMs: 0, reason: 'cancelled' });
    } else if (collection.packets.length === 0) {
      this.options.onDiscard?.({ userId, durationMs: 0, reason: 'empty' });
    } else {
      const closedAt = this.now();
      const mono = stream.pcm16kMono === true;
      let pcm: Buffer;
      try {
        pcm = mono ? Buffer.concat(collection.packets) : this.options.decode(collection.packets);
      } catch {
        pcm = Buffer.alloc(0);
      }
      const durationMs = mono ? pcm.length / BYTES_PER_MS_16K_MONO : pcmMs48kStereo(pcm.length);
      if (durationMs < (stream.directed === true ? this.minDirectedMs : this.minMs) && !this.options.acceptShort?.(durationMs)) {
        this.options.onDiscard?.({ userId, durationMs, reason: 'short' });
      } else if (!this.disposed) {
        this.options.onUtterance({
          userId,
          pcm: mono ? Buffer.alloc(0) : pcm,
          ...(mono ? { pcm16kMono: pcm } : {}),
          ...(stream.directed === true ? { directed: true } : {}),
          ...(typeof stream.rms === 'number' ? { rms: stream.rms } : {}),
          startedAt: collection.startedAt,
          endAt: collection.lastPacketAt,
          closedAt,
          durationMs,
          endpointMs: Math.max(0, closedAt - collection.lastPacketAt),
          cut,
        });
      }
    }
    // The person kept talking past the cut: carry on with a fresh collection (no new 'start' will come).
    if (cut && !this.disposed && this.options.tracker.isSpeaking(userId) && this.options.shouldCollect(userId)) {
      this.begin(userId);
    }
  }
}
