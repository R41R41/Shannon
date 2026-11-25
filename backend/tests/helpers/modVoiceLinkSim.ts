/**
 * The mod server's side of the mod-voice link, for tests: a TCP client that says what the UI mod's server would say (AUTH, HELLO, START,
 * AUDIO, END, ...) and records what the body sends back (state, the playbacks, what was heard). Audio is a synthetic signal (a constant level
 * per "tag", so a fake speech-to-text can read the tag back), sent in bundles the way the client mod sends them.
 */
import net from 'node:net';
import {
  FrameDecoder, FromBody, ToBody, encodeFrame, uuidToBuffer, uuidToString,
  type ModMode,
} from '../../src/services/discord/voice/modVoiceProtocol.js';

// ── mod server -> body: encoders ──

export function encodeAuth(token: string): Buffer { return encodeFrame(ToBody.AUTH, Buffer.from(token, 'utf8')); }

export function encodeHello(uuid: string, name: string, mode: ModMode, micOk: boolean): Buffer {
  const nameBytes = Buffer.from(name, 'utf8').subarray(0, 255);
  return encodeFrame(ToBody.HELLO, Buffer.concat([uuidToBuffer(uuid), Buffer.from([nameBytes.length]), nameBytes, Buffer.from([mode, micOk ? 1 : 0])]));
}

export function encodeModeChange(uuid: string, mode: ModMode, micOk: boolean): Buffer {
  return encodeFrame(ToBody.MODE, Buffer.concat([uuidToBuffer(uuid), Buffer.from([mode, micOk ? 1 : 0])]));
}

export const encodeBye = (uuid: string): Buffer => encodeFrame(ToBody.BYE, uuidToBuffer(uuid));

export function encodeStart(uuid: string, seq: number, flags: number): Buffer {
  const tail = Buffer.alloc(5);
  tail.writeUInt32BE(seq >>> 0, 0);
  tail[4] = flags;
  return encodeFrame(ToBody.START, Buffer.concat([uuidToBuffer(uuid), tail]));
}

export function encodeAudio(uuid: string, seq: number, pcm: Buffer): Buffer {
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(seq >>> 0, 0);
  return encodeFrame(ToBody.AUDIO, Buffer.concat([uuidToBuffer(uuid), tail, pcm]));
}

export function encodeEnd(uuid: string, seq: number, rms: number, flags: number): Buffer {
  const tail = Buffer.alloc(7);
  tail.writeUInt32BE(seq >>> 0, 0);
  tail.writeUInt16BE(Math.max(0, Math.min(65535, Math.round(rms))), 4);
  tail[6] = flags;
  return encodeFrame(ToBody.END, Buffer.concat([uuidToBuffer(uuid), tail]));
}

export function encodeAck(uuid: string, playId: number, playedMs: number): Buffer {
  const tail = Buffer.alloc(8);
  tail.writeUInt32BE(playId >>> 0, 0);
  tail.writeUInt32BE(playedMs >>> 0, 4);
  return encodeFrame(ToBody.ACK, Buffer.concat([uuidToBuffer(uuid), tail]));
}

export function encodeLat(uuid: string, seq: number, ms: number): Buffer {
  const tail = Buffer.alloc(8);
  tail.writeUInt32BE(seq >>> 0, 0);
  tail.writeUInt32BE(ms >>> 0, 4);
  return encodeFrame(ToBody.LAT, Buffer.concat([uuidToBuffer(uuid), tail]));
}

export function encodeCtrl(uuid: string, op: number, arg: number): Buffer {
  return encodeFrame(ToBody.CTRL, Buffer.concat([uuidToBuffer(uuid), Buffer.from([op, arg])]));
}

// ── body -> mod server: parsers ──

export interface PlayStartMsg { playId: number; gain: number; listeners: string[] }
export interface PlayAudioMsg { playId: number; seq: number; pcm: Buffer }
export interface HeardMsg { uuid: string; answered: boolean; reason: number; text: string }

export function parsePlayStart(body: Buffer): PlayStartMsg | null {
  if (body.length < 9) return null;
  const count = body[8]!;
  if (body.length !== 9 + 16 * count) return null;
  const listeners: string[] = [];
  for (let i = 0; i < count; i += 1) listeners.push(uuidToString(body.subarray(9 + 16 * i, 25 + 16 * i)));
  return { playId: body.readUInt32BE(0), gain: body.readFloatBE(4), listeners };
}

export function parsePlayAudio(body: Buffer): PlayAudioMsg | null {
  return body.length >= 8 ? { playId: body.readUInt32BE(0), seq: body.readUInt32BE(4), pcm: body.subarray(8) } : null;
}

export function parsePlayId(body: Buffer): number | null { return body.length === 4 ? body.readUInt32BE(0) : null; }

export function parseState(body: Buffer): { uuid: string; state: number } | null {
  return body.length === 17 ? { uuid: uuidToString(body), state: body[16]! } : null;
}

export function parseHeard(body: Buffer): HeardMsg | null {
  return body.length >= 18 ? { uuid: uuidToString(body), answered: body[16] !== 0, reason: body[17]!, text: body.toString('utf8', 18) } : null;
}

// ── audio ──

/** `ms` of 16 kHz mono s16le at a constant level `tag * 100` (the fake speech-to-text reads the tag back from the first sample). */
export function voicePcm(ms: number, tag: number): Buffer {
  const out = Buffer.alloc(ms * 32);
  for (let at = 0; at < out.length; at += 2) out.writeInt16LE(tag * 100, at);
  return out;
}

export function rmsOf(pcm16: Buffer): number {
  const samples = Math.floor(pcm16.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) { const v = pcm16.readInt16LE(i * 2); sum += v * v; }
  return Math.sqrt(sum / samples);
}

export interface ReceivedFrame { at: number; kind: number; body: Buffer }

export interface Playback {
  playId: number;
  listeners: string[];
  startedAt: number;
  firstAudioAt: number | null;
  audio: Buffer[];
  seqs: number[];
  endedAt: number | null;
  flushedAt: number | null;
}

export interface SpeakOptions {
  seq?: number;
  directed?: boolean;
  cancelled?: boolean;
  /** Each bundle's length of audio (the client mod sends 100 ms). */
  bundleMs?: number;
  /** 1: real time (each bundle is sent when its audio has been spoken); 10: ten times faster. */
  speed?: number;
  rms?: number;
}

export class ModLinkSim {
  readonly frames: ReceivedFrame[] = [];
  private readonly decoder = new FrameDecoder();
  private seqs = 0;
  closed = false;
  authOk = false;

  private constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk) => {
      for (const frame of this.decoder.push(chunk)) {
        if (frame.kind === FromBody.AUTH_OK) this.authOk = true;
        this.frames.push({ at: Date.now(), kind: frame.kind, body: frame.body });
      }
    });
    socket.on('close', () => { this.closed = true; });
    socket.on('error', () => undefined);
  }

  /** Connects; with a token, sends AUTH and waits for AUTH_OK (or for the body to close the link). */
  static async connect(port: number, token: string | null): Promise<ModLinkSim> {
    const socket = net.connect(port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    const sim = new ModLinkSim(socket);
    if (token !== null) {
      sim.send(encodeAuth(token));
      await sim.waitFor(() => sim.authOk || sim.closed, 2_000, 'AUTH_OK');
    }
    return sim;
  }

  send(frame: Buffer): void { this.socket.write(frame); }

  close(): void { this.socket.destroy(); }

  hello(uuid: string, name: string, mode: ModMode = 1, micOk = true): void { this.send(encodeHello(uuid, name, mode, micOk)); }

  setMode(uuid: string, mode: ModMode, micOk = true): void { this.send(encodeModeChange(uuid, mode, micOk)); }

  bye(uuid: string): void { this.send(encodeBye(uuid)); }

  ctrl(uuid: string, op: number, arg = 0): void { this.send(encodeCtrl(uuid, op, arg)); }

  /** START, the audio in bundles, END. Resolves with when the START and the END were sent. */
  async speak(uuid: string, pcm: Buffer, options: SpeakOptions = {}): Promise<{ seq: number; startSentAt: number; endSentAt: number }> {
    const seq = options.seq ?? (this.seqs += 1);
    const bundleBytes = (options.bundleMs ?? 100) * 32;
    const pace = (options.bundleMs ?? 100) / (options.speed ?? 1);
    const startSentAt = Date.now();
    this.send(encodeStart(uuid, seq, options.directed ? 1 : 0));
    for (let at = 0; at < pcm.length; at += bundleBytes) {
      this.send(encodeAudio(uuid, seq, pcm.subarray(at, Math.min(at + bundleBytes, pcm.length))));
      if (at + bundleBytes < pcm.length && pace > 0) await new Promise<void>(resolve => setTimeout(resolve, pace));
    }
    const endSentAt = Date.now();
    this.send(encodeEnd(uuid, seq, options.rms ?? rmsOf(pcm), options.cancelled ? 1 : 0));
    return { seq, startSentAt, endSentAt };
  }

  async waitFor(condition: () => boolean, timeoutMs = 3_000, label = 'condition'): Promise<void> {
    const startedAt = Date.now();
    while (!condition()) {
      if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`);
      await new Promise<void>(resolve => setTimeout(resolve, 2));
    }
  }

  /** The playbacks the body sent, in order of PLAY_START. */
  playbacks(): Playback[] {
    const byId = new Map<number, Playback>();
    for (const frame of this.frames) {
      if (frame.kind === FromBody.PLAY_START) {
        const start = parsePlayStart(frame.body)!;
        byId.set(start.playId, { playId: start.playId, listeners: start.listeners, startedAt: frame.at, firstAudioAt: null, audio: [], seqs: [], endedAt: null, flushedAt: null });
      } else if (frame.kind === FromBody.PLAY_AUDIO) {
        const audio = parsePlayAudio(frame.body)!;
        const playback = byId.get(audio.playId);
        if (playback) { playback.firstAudioAt ??= frame.at; playback.audio.push(audio.pcm); playback.seqs.push(audio.seq); }
      } else if (frame.kind === FromBody.PLAY_END) {
        const playback = byId.get(parsePlayId(frame.body)!);
        if (playback) playback.endedAt = frame.at;
      } else if (frame.kind === FromBody.PLAY_FLUSH) {
        const playback = byId.get(parsePlayId(frame.body)!);
        if (playback) playback.flushedAt = frame.at;
      }
    }
    return [...byId.values()];
  }

  states(uuid?: string): number[] {
    return this.frames.filter(frame => frame.kind === FromBody.STATE).map(frame => parseState(frame.body)!).filter(s => !uuid || s.uuid === uuid).map(s => s.state);
  }

  /** The SPEECH frames (how she speaks) the body sent: `uuid` is all zero for everybody. */
  speech(): Array<{ uuid: string; mode: number; rate: number }> {
    return this.frames.filter(frame => frame.kind === FromBody.SPEECH && frame.body.length === 18)
      .map(frame => ({ uuid: uuidToString(frame.body), mode: frame.body[16]!, rate: frame.body[17]! }));
  }

  /** The ON_AIR frames (「収録中」 minutes left, 0 for off) the body sent, with the one person each was for. */
  onAir(): Array<{ uuid: string; minutes: number }> {
    return this.frames.filter(frame => frame.kind === FromBody.ON_AIR && frame.body.length === 18)
      .map(frame => ({ uuid: uuidToString(frame.body), minutes: frame.body.readUInt16BE(16) }));
  }

  heard(uuid?: string): HeardMsg[] {
    return this.frames.filter(frame => frame.kind === FromBody.HEARD).map(frame => parseHeard(frame.body)!).filter(h => !uuid || h.uuid === uuid);
  }
}
