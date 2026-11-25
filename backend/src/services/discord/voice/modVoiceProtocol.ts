/**
 * mod-voice: the wire format between the UI mod's server side and this body (a TCP connection on 127.0.0.1).
 *
 * A frame is `u32 length` (the number of bytes from `kind` on), `u8 kind`, the body. Numbers are big-endian (Java's DataOutput, Node's
 * readUInt32BE). The mod server sends AUTH first (the body's machine token, the same one the mod's backendToken holds); everything else
 * is dropped until it has. UUIDs are 16 raw bytes, text is UTF-8.
 *
 * mod server -> body                                   body -> mod server
 *   0x01 AUTH   token (UTF-8)                            0x81 AUTH_OK    u8 proto
 *   0x02 HELLO  uuid, u8 nameLen + name, u8 mode, u8 micOk   0x82 STATE      uuid, u8 state
 *   0x03 MODE   uuid, u8 mode, u8 micOk                  0x83 PLAY_START u32 playId, f32 gain, u8 n, uuid x n
 *   0x04 BYE    uuid                                     0x84 PLAY_AUDIO u32 playId, u32 seq, PCM s16le 24 kHz mono
 *   0x05 START  uuid, u32 seq, u8 flags (bit0 directed)  0x85 PLAY_END   u32 playId
 *   0x06 AUDIO  uuid, u32 seq, PCM s16le 16 kHz mono     0x86 PLAY_FLUSH u32 playId
 *   0x07 END    uuid, u32 seq, u16 rms, u8 flags (bit0 cancelled)   0x88 HEARD  uuid, u8 answered, u8 reason, text
 *   0x08 ACK    uuid, u32 playId, u32 playedMs
 *   0x09 LAT    uuid, u32 seq, u32 ms
 *   0x0A CTRL   uuid, u8 op (1 stop the voice, 3 speech mode, 4 speech rate; 2 is never used), u8 arg
 *   0x8A ON_AIR (body -> mod server) uuid (one person: the owner who asked), u16 big-endian minutes left (0: not on air)
 *   0x89 SPEECH (body -> mod server) uuid (all zero: everybody), u8 mode (0 chatty, 1 needed, 2 silent), u8 rate (0 low, 1 normal, 2 high)
 *
 * mode: 0 off, 1 push to talk, 2 always listening. state: 0 idle, 1 listening (being transcribed), 2 thinking, 3 speaking.
 */
export const MOD_PROTO = 1;
/** The largest frame this side accepts or sends (an AUDIO of 100 ms is 3.2 KB; a PLAY_AUDIO of 50 ms is 2.4 KB). */
export const MOD_MAX_FRAME_BYTES = 64 * 1024;

export const ToBody = {
  AUTH: 0x01, HELLO: 0x02, MODE: 0x03, BYE: 0x04, START: 0x05, AUDIO: 0x06, END: 0x07, ACK: 0x08, LAT: 0x09, CTRL: 0x0A,
} as const;

export const FromBody = {
  AUTH_OK: 0x81, STATE: 0x82, PLAY_START: 0x83, PLAY_AUDIO: 0x84, PLAY_END: 0x85, PLAY_FLUSH: 0x86, HEARD: 0x88, SPEECH: 0x89, ON_AIR: 0x8A,
} as const;

export type ModMode = 0 | 1 | 2;
export type ModState = 0 | 1 | 2 | 3;

/**
 * HEARD `reason` (answered = 0): why a heard sentence got no answer. 0x10 is the notice that no voice conversation can start. 0x11 and 0x12
 * carry the progress and the end of a join / leave of her body (the text is Japanese, written here). They are HEARD reasons, a different
 * number space from CTRL's 0x10 / 0x11 (join / leave): never mix the two.
 */
export const HeardReason = { NotAddressed: 0, Dropped: 1, RateLimited: 2, NoRoom: 0x10, Notice: 0x10, LifecycleProgress: 0x11, LifecycleDone: 0x12 } as const;

export interface Frame { kind: number; body: Buffer }

export function encodeFrame(kind: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = kind;
  body.copy(out, 5);
  return out;
}

/** Cuts a byte stream into frames. A length of 0 or above the limit is a protocol error (the caller closes the connection). */
export class FrameDecoder {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes = MOD_MAX_FRAME_BYTES) {}

  push(chunk: Buffer): Frame[] {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const frames: Frame[] = [];
    let at = 0;
    while (this.pending.length - at >= 4) {
      const length = this.pending.readUInt32BE(at);
      if (length < 1 || length > this.maxFrameBytes) throw new Error(`bad frame length ${length}`);
      if (this.pending.length - at - 4 < length) break;
      frames.push({ kind: this.pending[at + 4]!, body: Buffer.from(this.pending.subarray(at + 5, at + 4 + length)) });
      at += 4 + length;
    }
    this.pending = at === 0 ? this.pending : Buffer.from(this.pending.subarray(at));
    return frames;
  }
}

// ── UUIDs ────────────────────────────────────────────────────────────────────

export function uuidToString(bytes: Buffer): string {
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function uuidToBuffer(uuid: string): Buffer {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error(`not a UUID: ${uuid}`);
  return Buffer.from(hex, 'hex');
}

// ── mod server -> body: parsers (null when malformed) ───────────────────────

export interface HelloMsg { uuid: string; name: string; mode: ModMode; micOk: boolean }
export interface ModeMsg { uuid: string; mode: ModMode; micOk: boolean }
export interface StartMsg { uuid: string; seq: number; flags: number }
export interface AudioMsg { uuid: string; seq: number; pcm: Buffer }
export interface EndMsg { uuid: string; seq: number; rms: number; flags: number }
export interface AckMsg { uuid: string; playId: number; playedMs: number }
export interface LatMsg { uuid: string; seq: number; ms: number }
export interface CtrlMsg { uuid: string; op: number; arg: number }

/**
 * CTRL `op`: 1 stops what she says now (arg 0); 3 sets how she speaks (arg 0 chatty, 1 needed, 2 silent); 4 sets how often (arg 0 low, 1 normal,
 * 2 high); 0x10 asks her body to join the game server and 0x11 to leave it (arg 0). 2 is retired and never reused; 0x10..0x1F are for join / leave.
 */
export const CtrlOp = { Stop: 1, SpeechMode: 3, SpeechRate: 4, Login: 0x10, Logout: 0x11, OnAirStart: 0x20, OnAirStop: 0x21, OnAirAsk: 0x22 } as const;

/**
 * CTRL 0x20 / 0x21 / 0x22 are the owner's 「収録中」 button at the mod: on for `arg` x 10 minutes (1..72), off (arg 0), and "how much is left" (arg 0).
 * The owner alone is answered, with ON_AIR (minutes left, 0 for off); anybody else is told by a notice.
 */
export const ON_AIR_MINUTES_PER_STEP = 10;

const asMode = (value: number): ModMode | null => (value === 0 || value === 1 || value === 2 ? value : null);

export function cleanName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
}

export function parseHello(body: Buffer): HelloMsg | null {
  if (body.length < 16 + 1 + 2) return null;
  const nameLength = body[16]!;
  if (body.length !== 16 + 1 + nameLength + 2) return null;
  const name = cleanName(body.toString('utf8', 17, 17 + nameLength));
  const mode = asMode(body[17 + nameLength]!);
  if (!name || mode === null) return null;
  return { uuid: uuidToString(body), name, mode, micOk: body[18 + nameLength] !== 0 };
}

export function parseMode(body: Buffer): ModeMsg | null {
  if (body.length !== 18) return null;
  const mode = asMode(body[16]!);
  return mode === null ? null : { uuid: uuidToString(body), mode, micOk: body[17] !== 0 };
}

export function parseBye(body: Buffer): { uuid: string } | null {
  return body.length === 16 ? { uuid: uuidToString(body) } : null;
}

export function parseStart(body: Buffer): StartMsg | null {
  return body.length === 21 ? { uuid: uuidToString(body), seq: body.readUInt32BE(16), flags: body[20]! } : null;
}

export function parseAudio(body: Buffer): AudioMsg | null {
  if (body.length <= 20 || (body.length - 20) % 2 !== 0) return null;
  return { uuid: uuidToString(body), seq: body.readUInt32BE(16), pcm: body.subarray(20) };
}

export function parseEnd(body: Buffer): EndMsg | null {
  return body.length === 23 ? { uuid: uuidToString(body), seq: body.readUInt32BE(16), rms: body.readUInt16BE(20), flags: body[22]! } : null;
}

export function parseAck(body: Buffer): AckMsg | null {
  return body.length === 24 ? { uuid: uuidToString(body), playId: body.readUInt32BE(16), playedMs: body.readUInt32BE(20) } : null;
}

export function parseLat(body: Buffer): LatMsg | null {
  return body.length === 24 ? { uuid: uuidToString(body), seq: body.readUInt32BE(16), ms: body.readUInt32BE(20) } : null;
}

export function parseCtrl(body: Buffer): CtrlMsg | null {
  return body.length === 18 ? { uuid: uuidToString(body), op: body[16]!, arg: body[17]! } : null;
}

// ── body -> mod server: encoders ────────────────────────────────────────────

/** The uuid that means everybody the mod server has linked. */
export const ALL_PEOPLE_UUID = '00000000-0000-0000-0000-000000000000';

export const encodeAuthOk = (): Buffer => encodeFrame(FromBody.AUTH_OK, Buffer.from([MOD_PROTO]));

export function encodeState(uuid: string, state: ModState): Buffer {
  return encodeFrame(FromBody.STATE, Buffer.concat([uuidToBuffer(uuid), Buffer.from([state])]));
}

export function encodePlayStart(playId: number, gain: number, listeners: string[]): Buffer {
  const head = Buffer.alloc(9);
  head.writeUInt32BE(playId >>> 0, 0);
  head.writeFloatBE(gain, 4);
  head[8] = Math.min(255, listeners.length);
  return encodeFrame(FromBody.PLAY_START, Buffer.concat([head, ...listeners.slice(0, 255).map(uuidToBuffer)]));
}

export function encodePlayAudio(playId: number, seq: number, pcm: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(playId >>> 0, 0);
  head.writeUInt32BE(seq >>> 0, 4);
  return encodeFrame(FromBody.PLAY_AUDIO, Buffer.concat([head, pcm]));
}

function playIdFrame(kind: number, playId: number): Buffer {
  const body = Buffer.alloc(4);
  body.writeUInt32BE(playId >>> 0, 0);
  return encodeFrame(kind, body);
}

export const encodePlayEnd = (playId: number): Buffer => playIdFrame(FromBody.PLAY_END, playId);
export const encodePlayFlush = (playId: number): Buffer => playIdFrame(FromBody.PLAY_FLUSH, playId);

export function encodeHeard(uuid: string, answered: boolean, reason: number, text: string): Buffer {
  return encodeFrame(FromBody.HEARD, Buffer.concat([uuidToBuffer(uuid), Buffer.from([answered ? 1 : 0, reason & 0xff]), Buffer.from(text.slice(0, 1000), 'utf8')]));
}

/** 「収録中」 as it is now, for the one owner who asked: whole minutes left (0 when it is not on air), up to 65535. */
export function encodeOnAir(uuid: string, minutesLeft: number): Buffer {
  const minutes = Math.max(0, Math.min(0xffff, Math.ceil(minutesLeft)));
  return encodeFrame(FromBody.ON_AIR, Buffer.concat([uuidToBuffer(uuid), Buffer.from([minutes >> 8, minutes & 0xff])]));
}

/** How she speaks now, for one person or (ALL_PEOPLE_UUID) for everybody. */
export function encodeSpeech(uuid: string, mode: number, rate: number): Buffer {
  return encodeFrame(FromBody.SPEECH, Buffer.concat([uuidToBuffer(uuid), Buffer.from([mode & 0xff, rate & 0xff])]));
}
