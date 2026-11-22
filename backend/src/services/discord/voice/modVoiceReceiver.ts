/**
 * mod-voice: the mod's people as a `ReceiverLike`, so the same collector, tracker, barge-in and queue serve them as serve Discord.
 *
 * A START frame says "speaking" (the person's id, `start`) and the collector subscribes to that person inside the same call (it does not
 * subscribe to somebody it does not listen to, and then the audio is dropped here). AUDIO frames become 20 ms chunks of 16 kHz mono on that
 * stream, which is marked `pcm16kMono`. The speaker's own END closes the utterance: `speaking` `end`, then the stream's `end` (a cancelled
 * one is thrown away by the collector). The 600 ms of silence the collector asks for is not used: the mod decided where it ends.
 */
import { EventEmitter } from 'node:events';
import type { ModVoiceHub, ModPerson } from './modVoiceHub.js';
import type { ModVoiceLimits } from './modVoiceLimits.js';
import type { ReceiverLike, StreamLike } from './utteranceCollector.js';

/** 16 kHz mono s16le, 20 ms. */
const CHUNK_BYTES = 640;

class ModStream extends EventEmitter implements StreamLike {
  readonly pcm16kMono = true;
  directed = false;
  cancelled = false;
  rms: number | undefined;
  private closed = false;

  destroy(): this {
    if (!this.closed) { this.closed = true; this.emit('close'); }
    return this;
  }

  /** The stream is over (a normal end). */
  finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('end');
  }
}

interface Utterance {
  uuid: string;
  id: string;
  seq: number;
  directed: boolean;
  stream: ModStream | null;
  /** Bytes that do not fill a 20 ms chunk yet. */
  carry: Buffer;
}

export interface ModReceiverOptions {
  hub: ModVoiceHub;
  /** Whether this receiver's room has taken this person (one hub, rooms of several guilds). */
  owns: (uuid: string) => boolean;
  limits: ModVoiceLimits;
  /** Told when a person is held by a limit (once per start). */
  onLimited?: (person: ModPerson, reason: 'talkers' | 'rest') => void;
  log?: (line: string) => void;
}

export class ModReceiver implements ReceiverLike {
  readonly speaking = new EventEmitter();
  private readonly active = new Map<string, Utterance>();
  private readonly offs: Array<() => void> = [];
  private disposed = false;

  constructor(private readonly options: ModReceiverOptions) {
    const { hub } = options;
    this.offs.push(hub.on('start', (person, seq, flags) => this.onStart(person, seq, flags)));
    this.offs.push(hub.on('audio', (person, seq, pcm) => this.onAudio(person, seq, pcm)));
    this.offs.push(hub.on('end', (person, seq, rms, flags) => this.onEnd(person, seq, rms, flags)));
    this.offs.push(hub.on('mode', (person) => { if (!hub.modActive(person.id ?? '')) this.cancelPerson(person); }));
    this.offs.push(hub.on('bye', (person) => this.cancelPerson(person)));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    for (const utterance of [...this.active.values()]) this.close(utterance, true);
    this.speaking.removeAllListeners();
  }

  /** Whether this person is in the middle of an utterance. */
  isSpeaking(id: string): boolean { return this.active.has(id); }

  /** Whether the utterance this person is saying now was made with the talk key held (it is meant for her). */
  isDirected(id: string): boolean { return this.active.get(id)?.directed ?? false; }

  subscribe(userId: string): StreamLike {
    const utterance = this.active.get(userId);
    const stream = new ModStream();
    if (!utterance) {
      // Nothing is being said: a stream that ends at once, so the collector does not wait on it for good.
      setImmediate(() => stream.finish());
      return stream;
    }
    stream.directed = utterance.directed;
    utterance.stream = stream;
    return stream;
  }

  private onStart(person: ModPerson, seq: number, flags: number): void {
    const id = person.id;
    if (this.disposed || !id || !this.options.owns(person.uuid) || !this.options.hub.modActive(id)) return;
    const before = this.active.get(id);
    if (before) this.close(before, false); // a new START without the END: the earlier one ends where it was
    const verdict = this.options.limits.admitStart(id);
    if (!verdict.ok) {
      this.options.onLimited?.(person, verdict.reason);
      return;
    }
    const utterance: Utterance = { uuid: person.uuid, id, seq, directed: (flags & 1) !== 0, stream: null, carry: Buffer.alloc(0) };
    this.active.set(id, utterance);
    this.speaking.emit('start', id);
  }

  private onAudio(person: ModPerson, seq: number, pcm: Buffer): void {
    const id = person.id;
    const utterance = id ? this.active.get(id) : undefined;
    if (this.disposed || !utterance || utterance.seq !== seq || utterance.uuid !== person.uuid) return;
    const verdict = this.options.limits.admitAudio(utterance.id, pcm.length);
    if (verdict === 'stop') { this.close(utterance, false); return; }
    if (verdict === 'drop' || !utterance.stream) return;
    this.feed(utterance, pcm);
  }

  private onEnd(person: ModPerson, seq: number, rms: number, flags: number): void {
    const id = person.id;
    const utterance = id ? this.active.get(id) : undefined;
    if (this.disposed || !utterance || utterance.seq !== seq || utterance.uuid !== person.uuid) return;
    if (utterance.stream) utterance.stream.rms = rms;
    this.close(utterance, (flags & 1) !== 0);
  }

  /** Throws away what this id is saying (its id is about to change). */
  cancelId(id: string): void {
    const utterance = this.active.get(id);
    if (utterance) this.close(utterance, true);
  }

  private cancelPerson(person: ModPerson): void {
    const id = person.id;
    const utterance = id ? this.active.get(id) : undefined;
    if (utterance) this.close(utterance, true);
  }

  private feed(utterance: Utterance, pcm: Buffer): void {
    const stream = utterance.stream!;
    const data = utterance.carry.length > 0 ? Buffer.concat([utterance.carry, pcm]) : pcm;
    let at = 0;
    while (data.length - at >= CHUNK_BYTES) {
      stream.emit('data', Buffer.from(data.subarray(at, at + CHUNK_BYTES)));
      at += CHUNK_BYTES;
    }
    utterance.carry = Buffer.from(data.subarray(at));
  }

  /** The person's utterance is over: `speaking` end, then the stream's end (or its discard). */
  private close(utterance: Utterance, cancelled: boolean): void {
    if (this.active.get(utterance.id) !== utterance) return;
    this.active.delete(utterance.id);
    this.options.limits.end(utterance.id);
    const stream = utterance.stream;
    if (stream && utterance.carry.length > 0 && !cancelled) stream.emit('data', utterance.carry);
    this.speaking.emit('end', utterance.id);
    if (stream) {
      if (cancelled) stream.cancelled = true;
      stream.finish();
    }
  }
}
