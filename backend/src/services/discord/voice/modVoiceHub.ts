/**
 * mod-voice: the TCP end of the UI mod's server side (127.0.0.1 only, one link at a time).
 *
 * The hub knows who is connected through the link (a person is a Minecraft UUID and name, a mode and whether the mic works), turns frames
 * into events for whoever listens (`ModReceiver`, the room), and sends frames back (what she says, state, what was heard). It holds no
 * conversation logic. A person's id here is the one the head sees: a Discord id when the Minecraft name resolves to one, else `mc:<uuid>`.
 * See modVoiceProtocol.ts for the frames.
 */
import net from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import {
  ALL_PEOPLE_UUID, FrameDecoder, ToBody,
  encodeAuthOk, encodeHeard, encodeOnAir, encodePlayAudio, encodePlayEnd, encodePlayFlush, encodePlayStart, encodeSpeech, encodeState,
  parseAck, parseAudio, parseBye, parseCtrl, parseEnd, parseHello, parseLat, parseMode, parseStart,
  type Frame, type ModMode, type ModState,
} from './modVoiceProtocol.js';

export interface ModPerson {
  uuid: string;
  /** Minecraft name. */
  name: string;
  mode: ModMode;
  micOk: boolean;
  /** The id the head and the room use for this person (set by whoever admits the person into a room). */
  id?: string;
}

export interface ModVoiceHubOptions {
  port: number;
  host?: string;
  /** The body's machine token (read at each AUTH). */
  token: () => string;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  /** An AUTH that does not come within this time closes the connection. */
  authTimeoutMs?: number;
  /** PLAY_AUDIO is dropped while this many bytes wait to be written to the link. */
  maxWriteBacklogBytes?: number;
}

export interface HubEventMap {
  /** A person said HELLO (`fresh`: not known before on this link). */
  hello: [person: ModPerson, fresh: boolean];
  mode: [person: ModPerson, before: { mode: ModMode; micOk: boolean }];
  bye: [person: ModPerson];
  start: [person: ModPerson, seq: number, flags: number];
  audio: [person: ModPerson, seq: number, pcm: Buffer];
  end: [person: ModPerson, seq: number, rms: number, flags: number];
  ack: [person: ModPerson, playId: number, playedMs: number];
  lat: [person: ModPerson, seq: number, ms: number];
  /** A control order from the person (CtrlOp): stop the voice, set how she speaks. */
  ctrl: [person: ModPerson, op: number, arg: number];
  link: [connected: boolean];
}

type Listener<K extends keyof HubEventMap> = (...args: HubEventMap[K]) => void;
type AnyListener = (...args: never[]) => void;

export class ModVoiceHub {
  private server: net.Server | null = null;
  private socket: net.Socket | null = null;
  private readonly byUuid = new Map<string, ModPerson>();
  private readonly listeners = new Map<keyof HubEventMap, Set<AnyListener>>();

  constructor(private readonly options: ModVoiceHubOptions) {}

  on<K extends keyof HubEventMap>(event: K, listener: Listener<K>): () => void {
    const set = this.listeners.get(event) ?? new Set<AnyListener>();
    this.listeners.set(event, set);
    set.add(listener as unknown as AnyListener);
    return () => { set.delete(listener as unknown as AnyListener); };
  }

  private emit<K extends keyof HubEventMap>(event: K, ...args: HubEventMap[K]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      try { (listener as unknown as (...a: HubEventMap[K]) => void)(...args); } catch (error) {
        this.options.warn?.(`[ModVoice] a ${event} listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Starts listening. Resolves with the bound port (0 asks for a free one). A port already in use rejects. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer(socket => this.accept(socket));
      server.once('error', reject);
      server.listen(this.options.port, this.options.host ?? '127.0.0.1', () => {
        server.off('error', reject);
        server.on('error', error => this.options.warn?.(`[ModVoice] server error: ${error.message}`));
        server.unref();
        this.server = server;
        resolve((server.address() as net.AddressInfo).port);
      });
    });
  }

  async close(): Promise<void> {
    this.dropLink();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }

  linked(): boolean { return this.socket !== null; }

  persons(): ModPerson[] { return [...this.byUuid.values()]; }

  person(uuid: string): ModPerson | undefined { return this.byUuid.get(uuid); }

  personById(id: string): ModPerson | undefined {
    for (const person of this.byUuid.values()) if (person.id === id) return person;
    return undefined;
  }

  /** Connected, mode not off, mic open: what she may take from this person (the Discord input of the same person is then left out). */
  modActive(id: string): boolean {
    const person = this.personById(id);
    return person !== undefined && person.mode !== 0 && person.micOk;
  }

  /** Connected and mode not off: she may be heard through the mod by this person. */
  modHearing(id: string): boolean {
    const person = this.personById(id);
    return person !== undefined && person.mode !== 0;
  }

  // ── sending ────────────────────────────────────────────────────────────────

  sendState(uuid: string, state: ModState): void { this.write(encodeState(uuid, state)); }

  sendHeard(uuid: string, answered: boolean, reason: number, text: string): void { this.write(encodeHeard(uuid, answered, reason, text)); }

  /** 「収録中」 for the one owner who asked: whole minutes left (0 when it is not on air). */
  sendOnAir(uuid: string, minutesLeft: number): void { this.write(encodeOnAir(uuid, minutesLeft)); }

  /** How she speaks now: to one person, or (uuid null) to everybody the mod server has linked. */
  sendSpeech(uuid: string | null, mode: number, rate: number): void { this.write(encodeSpeech(uuid ?? ALL_PEOPLE_UUID, mode, rate)); }

  sendPlayStart(playId: number, gain: number, listeners: string[]): void { this.write(encodePlayStart(playId, gain, listeners)); }

  sendPlayAudio(playId: number, seq: number, pcm: Buffer): void {
    const backlog = this.socket?.writableLength ?? 0;
    if (backlog > (this.options.maxWriteBacklogBytes ?? 1_048_576)) return; // a link that does not drain: the audio is let go, not held
    this.write(encodePlayAudio(playId, seq, pcm));
  }

  sendPlayEnd(playId: number): void { this.write(encodePlayEnd(playId)); }

  sendPlayFlush(playId: number): void { this.write(encodePlayFlush(playId)); }

  private write(frame: Buffer): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;
    try { socket.write(frame); } catch { /* the link is going away */ }
  }

  // ── receiving ──────────────────────────────────────────────────────────────

  private accept(socket: net.Socket): void {
    socket.setNoDelay(true);
    const decoder = new FrameDecoder();
    let authed = false;
    const authTimer = setTimeout(() => {
      if (!authed) { this.options.warn?.('[ModVoice] link did not authenticate in time'); socket.destroy(); }
    }, this.options.authTimeoutMs ?? 5_000);
    authTimer.unref?.();
    socket.on('data', (chunk) => {
      let frames: Frame[];
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        this.options.warn?.(`[ModVoice] closing a link: ${error instanceof Error ? error.message : String(error)}`);
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (!authed) {
          if (frame.kind !== ToBody.AUTH || !this.tokenMatches(frame.body.toString('utf8'))) {
            this.options.warn?.('[ModVoice] a link was refused (first frame is not a valid AUTH)');
            socket.destroy();
            return;
          }
          authed = true;
          clearTimeout(authTimer);
          this.adopt(socket);
          continue;
        }
        if (this.socket !== socket) return;
        this.handle(frame);
      }
    });
    socket.on('error', () => { /* the close below handles it */ });
    socket.on('close', () => {
      clearTimeout(authTimer);
      if (this.socket === socket) this.dropLink();
    });
  }

  private tokenMatches(received: string): boolean {
    const expected = this.options.token();
    if (expected.length < 32 || /\s/.test(expected)) return false;
    if (Buffer.byteLength(received) !== Buffer.byteLength(expected)) return false;
    return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
  }

  /** The newest link replaces the older one (a restarted mod server). */
  private adopt(socket: net.Socket): void {
    if (this.socket && this.socket !== socket) this.dropLink();
    this.socket = socket;
    socket.write(encodeAuthOk());
    this.options.log?.('[ModVoice] mod server linked');
    this.emit('link', true);
  }

  private dropLink(): void {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    socket.destroy();
    for (const person of [...this.byUuid.values()]) {
      this.byUuid.delete(person.uuid);
      this.emit('bye', person);
    }
    this.options.log?.('[ModVoice] mod server link closed');
    this.emit('link', false);
  }

  private handle(frame: Frame): void {
    switch (frame.kind) {
      case ToBody.HELLO: {
        const hello = parseHello(frame.body);
        if (!hello) return;
        const known = this.byUuid.get(hello.uuid);
        const person: ModPerson = known ?? { uuid: hello.uuid, name: hello.name, mode: hello.mode, micOk: hello.micOk };
        person.name = hello.name;
        person.mode = hello.mode;
        person.micOk = hello.micOk;
        this.byUuid.set(person.uuid, person);
        this.emit('hello', person, known === undefined);
        return;
      }
      case ToBody.MODE: {
        const message = parseMode(frame.body);
        const person = message && this.byUuid.get(message.uuid);
        if (!message || !person) return;
        const before = { mode: person.mode, micOk: person.micOk };
        person.mode = message.mode;
        person.micOk = message.micOk;
        this.emit('mode', person, before);
        return;
      }
      case ToBody.BYE: {
        const message = parseBye(frame.body);
        const person = message && this.byUuid.get(message.uuid);
        if (!person) return;
        this.byUuid.delete(person.uuid);
        this.emit('bye', person);
        return;
      }
      case ToBody.START: {
        const message = parseStart(frame.body);
        const person = message && this.byUuid.get(message.uuid);
        if (message && person) this.emit('start', person, message.seq, message.flags);
        return;
      }
      case ToBody.AUDIO: {
        const message = parseAudio(frame.body);
        const person = message && this.byUuid.get(message.uuid);
        if (message && person) this.emit('audio', person, message.seq, message.pcm);
        return;
      }
      case ToBody.END: {
        const message = parseEnd(frame.body);
        const person = message && this.byUuid.get(message.uuid);
        if (message && person) this.emit('end', person, message.seq, message.rms, message.flags);
        return;
      }
      case ToBody.ACK: {
        const message = parseAck(frame.body);
        const person = message && this.byUuid.get(message.uuid);
        if (message && person) this.emit('ack', person, message.playId, message.playedMs);
        return;
      }
      case ToBody.LAT: {
        const message = parseLat(frame.body);
        const person = message && this.byUuid.get(message.uuid);
        if (message && person) this.emit('lat', person, message.seq, message.ms);
        return;
      }
      case ToBody.CTRL: {
        const message = parseCtrl(frame.body);
        const person = message && this.byUuid.get(message.uuid);
        if (message && person) this.emit('ctrl', person, message.op, message.arg);
        return;
      }
      default:
        // AUTH again or an unknown kind: ignored (a newer mod may send more than this body knows).
        return;
    }
  }
}
