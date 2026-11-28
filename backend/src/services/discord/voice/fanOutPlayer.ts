/**
 * mod-voice: the `SpeechPlayer`'s output, shared between the Discord call and the mod's listeners.
 *
 * `SpeechPlayer` writes one continuous 48 kHz stereo stream per playback and drives a `PlayerPort` (play/stop/state) plus a `createResource`.
 * This is that port. Each playback goes to
 *  - the Discord AudioPlayer, when the call is attached and either a person is in it or nobody hears her through the mod (then it is exactly
 *    the old single-player path: the stream goes to Discord untouched), and
 *  - the `ModSink`, when somebody hears her through the mod (24 kHz mono, in real time, to the people the room named).
 * Who runs the clock (`playbackDuration`, the idle that ends a playback) is Discord when it plays, else the sink's own simulated client
 * (a 150 ms prebuffer, played in real time, ending when the stream ended and everything sent has played). With nobody to hear it at all the
 * sink still keeps the clock and sends nothing, so a playback ends in the time its audio takes. Discord can come and go (`attachDiscord`,
 * `detachDiscord`) without the room being rebuilt.
 */
import { PassThrough, type Readable } from 'node:stream';
import type { PlayerPort, ResourceLike } from './speechPlayer.js';

/** What the mod side receives; `ids` are the people's ids (the room turns them into UUIDs). */
export interface ModAudioOut {
  /** Who should hear her through the mod if she began to speak now. */
  listeners(): string[];
  start(playId: number, gain: number, ids: string[]): void;
  audio(playId: number, seq: number, pcm24kMono: Buffer): void;
  end(playId: number): void;
  flush(playId: number): void;
}

/** The Discord AudioPlayer, as far as this needs it. */
export interface DiscordLeg {
  play(resource: ResourceLike): void;
  stop(force?: boolean): void;
  onStateChange(listener: (status: string) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  createResource(stream: Readable): ResourceLike;
}

const BYTES_PER_MS_24K_MONO = 48;

/** 48 kHz stereo s16le -> 24 kHz mono s16le, chunk by chunk (two frames make a sample; a chunk may end inside them). */
export class Stereo48kToMono24k {
  private carry: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer {
    const data = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk;
    const samples = Math.floor(data.length / 8);
    this.carry = Buffer.from(data.subarray(samples * 8));
    const out = Buffer.allocUnsafe(samples * 2);
    for (let i = 0; i < samples; i += 1) {
      const at = i * 8;
      const sum = data.readInt16LE(at) + data.readInt16LE(at + 2) + data.readInt16LE(at + 4) + data.readInt16LE(at + 6);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / 4))), i * 2);
    }
    return out;
  }
}

export interface ModSinkOptions {
  out: ModAudioOut;
  playId: number;
  /** The people who hear it; empty: the sink only keeps the clock. */
  listeners: string[];
  gain?: number;
  now?: () => number;
  /** How far ahead of the client's playing position audio is sent. */
  leadMs?: number;
  /** The audio the client collects before it starts to play. */
  prebufferMs?: number;
  chunkMs?: number;
  tickMs?: number;
  onStatus?: (status: 'playing' | 'idle') => void;
}

/**
 * How far ahead of the client the audio is sent by default. The sink sends on a 20 ms timer, so whenever the body's event loop stalls longer
 * than this the client plays everything it holds and its voice breaks up. 11/29 run (Sonnet, from scratch): in 7 of 33 minutes the loop stalled
 * more than 250 ms (at most 598 ms), and the owner's client logged playbacks that ran dry right before he had to stop the voice by hand. A cut
 * (`stop`) still flushes the client at once; only a volume change (`setVolume`) reaches what is already sent up to this much later.
 */
export const MOD_SINK_LEAD_MS = 1_000;

/**
 * One playback to the mod. A simulated client keeps the position: it plays in real time while it has audio, waits to collect `prebufferMs`
 * after it ran dry, and the sink keeps `leadMs` ahead of it. The position stands in for Discord's `playbackDuration`.
 */
export class ModSink {
  private readonly now: () => number;
  private readonly leadMs: number;
  private readonly prebufferMs: number;
  private readonly chunkBytes: number;
  private readonly queue: Buffer[] = [];
  private queuedBytes = 0;
  private readonly converter = new Stereo48kToMono24k();
  private sentMs = 0;
  private playedMs = 0;
  private playing = false;
  private announcedPlaying = false;
  private begun = false;
  private ended = false;
  private endSent = false;
  private over = false;
  private seq = 0;
  private lastAt = 0;
  private timer: NodeJS.Timeout | null = null;
  /** The loudness of what is sent from now on (1 = as it was made); `SpeechPlayer.duck` moves it while she speaks. */
  private volume = 1;

  constructor(private readonly options: ModSinkOptions) {
    this.now = options.now ?? Date.now;
    this.leadMs = options.leadMs ?? MOD_SINK_LEAD_MS;
    this.prebufferMs = options.prebufferMs ?? 150;
    this.chunkBytes = (options.chunkMs ?? 50) * BYTES_PER_MS_24K_MONO;
  }

  get playId(): number { return this.options.playId; }

  get isOver(): boolean { return this.over; }

  /** The loudness of the audio sent from now on (0..1). What is already with the client plays as it was sent (at most `leadMs`). */
  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
  }

  get currentVolume(): number { return this.volume; }

  /** The simulated client's playing position, in ms. */
  get playbackMs(): number {
    this.advance();
    return this.playedMs;
  }

  private get audible(): boolean { return this.options.listeners.length > 0; }

  begin(): void {
    if (this.begun || this.over) return;
    this.begun = true;
    this.lastAt = this.now();
    if (this.audible) this.options.out.start(this.options.playId, this.options.gain ?? 1, this.options.listeners);
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? 20);
    this.timer.unref?.();
    this.tick();
  }

  /** 48 kHz stereo from the playback stream. */
  write(stereo48k: Buffer): void {
    if (this.over || this.ended) return;
    const mono = this.converter.push(stereo48k);
    if (mono.length === 0) return;
    this.queue.push(mono);
    this.queuedBytes += mono.length;
    if (this.begun) this.tick();
  }

  /** The playback stream ended: nothing more will be written. */
  end(): void {
    if (this.over || this.ended) return;
    this.ended = true;
    if (this.begun) this.tick();
  }

  /** Cut off now: what the client has buffered is dropped. */
  stop(): void {
    if (this.over) return;
    const unplayed = this.sentMs > this.playedMs + 1;
    this.finishUp();
    if (this.audible && this.begun && (unplayed || !this.endSent)) this.options.out.flush(this.options.playId);
  }

  private advance(): void {
    const at = this.now();
    const dt = Math.max(0, at - this.lastAt);
    this.lastAt = at;
    if (this.playing) {
      this.playedMs = Math.min(this.sentMs, this.playedMs + dt);
      if (this.playedMs >= this.sentMs) this.playing = false; // ran dry: the client waits to collect audio again
    }
  }

  private take(bytes: number): Buffer {
    const parts: Buffer[] = [];
    let need = bytes;
    while (need > 0 && this.queue.length > 0) {
      const head = this.queue[0]!;
      if (head.length <= need) { parts.push(head); this.queue.shift(); need -= head.length; } else {
        parts.push(head.subarray(0, need));
        this.queue[0] = head.subarray(need);
        need = 0;
      }
    }
    const out = Buffer.concat(parts);
    this.queuedBytes -= out.length;
    return out;
  }

  private scaled(chunk: Buffer): Buffer {
    if (this.volume >= 1) return chunk;
    const out = Buffer.allocUnsafe(chunk.length);
    const samples = Math.floor(chunk.length / 2);
    for (let i = 0; i < samples; i += 1) {
      out.writeInt16LE(Math.round(chunk.readInt16LE(i * 2) * this.volume), i * 2);
    }
    return out;
  }

  private tick(): void {
    if (this.over) return;
    this.advance();
    while (this.queuedBytes > 0 && this.sentMs - this.playedMs < this.leadMs) {
      if (this.queuedBytes < this.chunkBytes && !this.ended) break; // a partial chunk waits for its rest
      const chunk = this.scaled(this.take(Math.min(this.chunkBytes, this.queuedBytes)));
      if (this.audible) this.options.out.audio(this.options.playId, this.seq, chunk);
      this.seq += 1;
      this.sentMs += chunk.length / BYTES_PER_MS_24K_MONO;
    }
    const buffered = this.sentMs - this.playedMs;
    if (!this.playing && buffered > 0 && (buffered >= this.prebufferMs || (this.ended && this.queuedBytes === 0))) {
      this.playing = true;
      if (!this.announcedPlaying) { this.announcedPlaying = true; this.options.onStatus?.('playing'); }
    }
    if (this.ended && this.queuedBytes === 0 && !this.endSent) {
      this.endSent = true;
      if (this.audible) this.options.out.end(this.options.playId);
    }
    if (this.endSent && this.playedMs >= this.sentMs) {
      this.finishUp();
      this.options.onStatus?.('idle');
    }
  }

  private finishUp(): void {
    this.over = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.queue.length = 0;
    this.queuedBytes = 0;
  }
}

export class FanOutResource implements ResourceLike {
  constructor(
    readonly master: 'discord' | 'sink',
    readonly discordResource: ResourceLike | null,
    readonly sink: ModSink | null,
  ) {}

  get playbackDuration(): number {
    return this.master === 'discord' ? this.discordResource?.playbackDuration ?? 0 : this.sink?.playbackMs ?? 0;
  }

  /** Quieter or louder while it plays: both ends (the Discord stream, when it has a volume stage, and what is sent to the mod). */
  readonly volume = {
    setVolume: (volume: number): void => {
      this.discordResource?.volume?.setVolume(volume);
      this.sink?.setVolume(volume);
    },
  };
}

export interface FanOutPlayerOptions {
  mod: ModAudioOut;
  /** How many people (not bots) are in the Discord call. */
  discordHumans: () => number;
  now?: () => number;
  sink?: Pick<ModSinkOptions, 'leadMs' | 'prebufferMs' | 'chunkMs' | 'tickMs'>;
}

export class FanOutPlayer {
  private leg: DiscordLeg | null = null;
  private legOffs: Array<() => void> = [];
  private current: FanOutResource | null = null;
  private playIds = 0;
  private readonly stateListeners = new Set<(status: string) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();

  constructor(private readonly options: FanOutPlayerOptions) {}

  readonly port: PlayerPort = {
    play: (resource) => this.play(resource as FanOutResource),
    stop: (force) => this.stop(force),
    onStateChange: (listener) => { this.stateListeners.add(listener); return () => { this.stateListeners.delete(listener); }; },
    onError: (listener) => { this.errorListeners.add(listener); return () => { this.errorListeners.delete(listener); }; },
  };

  readonly createResource = (stream: Readable): ResourceLike => this.makeResource(stream);

  hasDiscord(): boolean { return this.leg !== null; }

  attachDiscord(leg: DiscordLeg): void {
    this.detachDiscord();
    this.leg = leg;
    this.legOffs = [
      leg.onStateChange((status) => { if (this.current?.master === 'discord') this.dispatchState(status); }),
      leg.onError((error) => { if (this.current?.master === 'discord') for (const listener of [...this.errorListeners]) listener(error); }),
    ];
  }

  /**
   * The call is gone. What was playing with it as the clock is cut everywhere (the playback ends as an error: the turn then tells the head
   * how much was said). A playback the call was not part of is not touched; the next one is played to whoever is there.
   */
  detachDiscord(): void {
    for (const off of this.legOffs.splice(0)) off();
    const leg = this.leg;
    this.leg = null;
    const current = this.current;
    if (leg && current?.master === 'discord') {
      try { leg.stop(true); } catch { /* already gone */ }
      this.current = null;
      current.sink?.stop();
      for (const listener of [...this.errorListeners]) listener(new Error('the Discord call went away'));
    }
  }

  dispose(): void {
    this.legOffs.splice(0).forEach(off => off());
    this.current?.sink?.stop();
    this.current = null;
    this.leg = null;
    this.stateListeners.clear();
    this.errorListeners.clear();
  }

  private dispatchState(status: string): void {
    for (const listener of [...this.stateListeners]) listener(status);
  }

  private makeResource(stream: Readable): FanOutResource {
    const listeners = this.options.mod.listeners();
    const leg = this.leg;
    const discordOn = leg !== null && (this.options.discordHumans() > 0 || listeners.length === 0);
    const needSink = !discordOn || listeners.length > 0;
    const master: 'discord' | 'sink' = discordOn ? 'discord' : 'sink';
    let resource: FanOutResource;
    const sink = needSink
      ? new ModSink({
        ...this.options.sink,
        out: this.options.mod,
        playId: (this.playIds += 1),
        listeners,
        now: this.options.now,
        onStatus: (status) => { if (this.current === resource && master === 'sink') this.dispatchState(status); },
      })
      : null;
    let discordResource: ResourceLike | null = null;
    if (discordOn && leg) {
      if (sink) {
        const forDiscord = new PassThrough({ highWaterMark: 16 * 1024 * 1024 });
        this.tee(stream, sink, forDiscord);
        discordResource = leg.createResource(forDiscord);
      } else {
        discordResource = leg.createResource(stream); // nobody through the mod: the old single-player path, untouched
      }
    } else if (sink) {
      this.tee(stream, sink, null);
    }
    resource = new FanOutResource(master, discordResource, sink);
    return resource;
  }

  private tee(stream: Readable, sink: ModSink, forDiscord: PassThrough | null): void {
    let ended = false;
    stream.on('data', (chunk: Buffer) => {
      forDiscord?.write(chunk);
      sink.write(chunk);
    });
    stream.on('end', () => {
      ended = true;
      forDiscord?.end();
      sink.end();
    });
    stream.on('close', () => {
      if (ended) return;
      forDiscord?.destroy();
      sink.stop();
    });
  }

  private play(resource: FanOutResource): void {
    this.current = resource;
    if (resource.discordResource && this.leg) this.leg.play(resource.discordResource);
    resource.sink?.begin();
  }

  private stop(force?: boolean): void {
    const current = this.current;
    this.current = null;
    if (!current) return;
    if (current.discordResource && this.leg) {
      try { this.leg.stop(force); } catch { /* the player may already be gone */ }
    }
    current.sink?.stop();
  }
}
