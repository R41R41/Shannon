import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { LIFECYCLE_CAPABILITY_FRESH_WORLD, sendableReceipt, wantsFreshWorld, type MinecraftLifecycleCommand, type MinecraftLifecycleReceipt, type MinecraftLifecycleState } from './minecraftLifecycleContract.js';
import { FreshWorldRefused, type FreshWorldGuard } from '../minecraft/freshWorld.js';
import { ShutdownWindow } from '../minecraft/shutdownWindow.js';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/**
 * Interruptions after which the native keeps observing, never acting, until the original deadline. The effect was already sent;
 * when its own postcondition appears in that window, the original command completed (2026-10-13: a start was revoked one second
 * before the server finished booting, and every later command was held). A deadline or a closing operator ends observation.
 */
const OBSERVE_THROUGH = new Set(['authority_revoked', 'operator_disconnected']);
/** Observations of one command, bounded by its deadline (the API gives 120 s); a cold start took about 31 s. */
const OBSERVATIONS = 480;
/**
 * RCON failures that prove the stop command was never delivered (no connection, wrong password, unusable configuration): the
 * server keeps running and the shutdown window opened for it is closed again. Any other failure (timeout, closed or cut
 * connection, abort, bad packet) may follow a stop that ran, so the window stays open (bounded, see ShutdownWindow).
 */
const STOP_NOT_DELIVERED = new Set(['LIFECYCLE_RCON_CONFIG', 'LIFECYCLE_RCON_UNAVAILABLE', 'LIFECYCLE_RCON_AUTH']);
/**
 * One server-thread command that runs only while no one but the configured bot is in the world: Minecraft evaluates the
 * selector and runs the effect in the same tick. Uses a configured account UUID only. Offline servers exempt nobody, including
 * a name resembling Shannon. Only the two fixed effects below exist; nothing from a model or an API caller reaches it.
 */
export function guardedServerCommand(botUuid: string, onlineMode: boolean, effect: 'stop' | 'time set day'): string {
  if (!UUID.test(botUuid)) throw Error('LIFECYCLE_BOT_UUID_INVALID');
  if (effect !== 'stop' && effect !== 'time set day') throw Error('LIFECYCLE_EFFECT_INVALID');
  if (!onlineMode) return `execute unless entity @a run ${effect}`;
  const bytes = Buffer.from(botUuid.replace(/-/g, ''), 'hex');
  const words = [0, 4, 8, 12].map(offset => bytes.readInt32BE(offset));
  return `execute unless entity @a[nbt=!{UUID:[I;${words.join(',')}]}] run ${effect}`;
}
export function guardedStopCommand(botUuid: string, onlineMode: boolean): string {
  return guardedServerCommand(botUuid, onlineMode, 'stop');
}
/** Minecraft's native list-uuids output; mismatches never become a zero-player observation. */
export function nativePlayers(text: string): readonly string[] | null {
  const match = /^There are (\d+) of a max of \d+ players online:(.*)$/s.exec(text.trim());
  if (!match) return null;
  const players = match[2].match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi)?.map(v => v.toLowerCase()) ?? [];
  return players.length === Number(match[1]) && new Set(players).size === players.length ? players : null;
}

/**
 * The player names of Minecraft's native list-uuids output, by uuid ("name (uuid)" for each), or null when the output does not read as that.
 * Names are only for telling who is there; every decision is made from the uuids (`nativePlayers`).
 */
export function nativePlayerNames(text: string): ReadonlyMap<string, string> | null {
  const match = /^There are (\d+) of a max of \d+ players online:(.*)$/s.exec(text.trim());
  if (!match) return null;
  const names = new Map<string, string>();
  for (const entry of match[2].matchAll(/([A-Za-z0-9_]{1,16})\s*\(([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\)/gi)) names.set(entry[2].toLowerCase(), entry[1]);
  return names.size === Number(match[1]) ? names : null;
}

/** Small bounded RCON transport. Every command is supplied by this module, never by a model or API caller. */
export function rconCommand(config: { port: number; password: string }, command: string, signal?: AbortSignal, timeoutMs = 2500): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 || !config.password || command.length > 512) return reject(Error('LIFECYCLE_RCON_CONFIG'));
    const socket = createConnection({ host: '127.0.0.1', port: config.port });
    let pending = Buffer.alloc(0), output = '', outputBytes = 0, authorized = false, markerSent = false, finished = false;
    const finish = (error?: Error) => { if (finished) return; finished = true; clearTimeout(timeout); signal?.removeEventListener('abort', aborted); socket.destroy(); error ? reject(Object.assign(error, { responseText: output })) : resolve(output); };
    const aborted = () => finish(Error('LIFECYCLE_RCON_ABORTED'));
    const timeout = setTimeout(() => finish(Error('LIFECYCLE_RCON_TIMEOUT')), timeoutMs);
    const packet = (id: number, type: number, body: string) => {
      const payload = Buffer.from(body, 'utf8'), message = Buffer.alloc(payload.length + 14);
      message.writeInt32LE(payload.length + 10, 0); message.writeInt32LE(id, 4); message.writeInt32LE(type, 8); payload.copy(message, 12); return message;
    };
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) return aborted();
    socket.on('connect', () => socket.write(packet(1, 3, config.password)));
    socket.on('error', error => finish(Object.assign(Error('LIFECYCLE_RCON_UNAVAILABLE'), { code: (error as NodeJS.ErrnoException).code })));
    socket.on('close', () => { if (!finished) finish(Error('LIFECYCLE_RCON_CLOSED')); });
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length + outputBytes > 262144) return finish(Error('LIFECYCLE_RCON_TOO_LARGE'));
      while (pending.length >= 4) {
        const size = pending.readInt32LE(0); if (size < 10 || size > 262144) return finish(Error('LIFECYCLE_RCON_PACKET'));
        if (pending.length < size + 4) break;
        const frame = pending.subarray(0, size + 4); pending = pending.subarray(size + 4);
        const id = frame.readInt32LE(4), type = frame.readInt32LE(8);
        if (frame[frame.length - 1] || frame[frame.length - 2]) return finish(Error('LIFECYCLE_RCON_PACKET'));
        if (id === -1 && type === 2 && !authorized) return finish(Error('LIFECYCLE_RCON_AUTH'));
        if (!authorized) {
          // Source RCON may precede its auth reply with an empty response-value packet.
          if (id === 1 && type === 0 && size === 10) continue;
          if (id !== 1 || type !== 2 || size !== 10) return finish(Error('LIFECYCLE_RCON_PACKET'));
          authorized = true;
          // Minecraft handles requests serially. Never batch the effect with an empty marker request.
          socket.write(packet(2, 2, command));
        } else if (id === 2 && type === 0) {
          outputBytes += size - 10;
          if (outputBytes + pending.length > 262144) return finish(Error('LIFECYCLE_RCON_TOO_LARGE'));
          output += frame.toString('utf8', 12, frame.length - 2);
          // A separate response marker bounds completion across multiple response frames. It is sent
          // only after the command answered; neither a close nor timeout retries the native command.
          if (!markerSent) { markerSent = true; socket.write(packet(3, 2, '')); }
        } else if (id === 3 && type === 0 && markerSent) return finish();
        else return finish(Error('LIFECYCLE_RCON_PACKET'));
      }
    });
  });
}

export interface LifecycleNativePorts {
  serverId: string; botUuid: string; onlineMode: boolean;
  /** Exact configured process identity, not a cached Web status. Error maps to unknown, never stopped. */
  processState(): Promise<'running' | 'stopped' | 'unknown'>;
  command(text: string, signal?: AbortSignal): Promise<string>;
  /** `deadlineAt`: when the head's command lapses (ms), so a start may decide whether a second try of its request still fits. */
  start(signal: AbortSignal, deadlineAt?: number): Promise<void>;
  /**
   * Fresh world (optional port): called only for a `start` with `options.freshWorld`, after a fresh read proved the server stopped
   * and the final authority recheck passed, immediately before `start`. The old world is kept under another name, never deleted:
   * `movedTo` is that name (null when there was no world directory). Throws FreshWorldRefused when nothing was changed (including
   * when a step after the id was written failed and the previous id was put back); any other error means the state is not known.
   * Absent: a fresh-world start is refused, and the body does not advertise the capability. `guard` is asked immediately before
   * the id is written and again immediately before the world is moved.
   */
  prepareFreshWorld?(signal: AbortSignal, guard: FreshWorldGuard): Promise<{ worldId: string; movedTo: string | null }>;
  botState(): { phase: 'joined' | 'absent' | 'unknown'; serverId: string | null; uuid: string | null };
  login(signal: AbortSignal): Promise<void>;
  logout(signal: AbortSignal): Promise<void>;
  now?(): number;
  /**
   * While open (this native's own accepted stop, or the registered stop script), `observe` opens no RCON connection: a client
   * accepted while the server thread is stopping can never finish, and the server never exits (2026-10-21). Shared with the
   * stop script's caller; absent, the native keeps its own window.
   */
  shutdown?: ShutdownWindow;
  /** Allows no replacement actions while a native operation remains unresolved. */
  operationHeld?(): boolean;
  /** Rechecks the original lease, sources and own-time pause/budget after fresh native reads, immediately before effect. */
  authorize(command: MinecraftLifecycleCommand, signal: AbortSignal): Promise<boolean>;
  /** Existing machine admission guard, before final authority recheck (for example a paid isolated lab already running). */
  admission?(action: MinecraftLifecycleCommand['action']): Promise<boolean>;
}
export class MinecraftLifecycleNative {
  private busy = false;
  /** Command ids whose world reset was attempted in this process (the operator's journal already admits an id once, across restarts). */
  private readonly freshWorldAttempted = new Set<string>();
  private readonly shutdown: ShutdownWindow;
  constructor(readonly ports: LifecycleNativePorts) {
    guardedStopCommand(ports.botUuid, ports.onlineMode);
    this.shutdown = ports.shutdown ?? new ShutdownWindow(() => this.now());
  }
  private now(): number { return (this.ports.now ?? Date.now)(); }
  /** What this body can do beyond the base protocol, told to the API in every poll (it attaches an option only to a body that says so). */
  capabilities(): readonly string[] { return this.ports.prepareFreshWorld ? [LIFECYCLE_CAPABILITY_FRESH_WORLD] : []; }
  async observe(): Promise<MinecraftLifecycleState> {
    const local = this.ports.botState();
    let running: MinecraftLifecycleState['running'] = 'unknown', players: readonly string[] | null = null, names: ReadonlyMap<string, string> | null = null;
    try {
      const process = await this.ports.processState();
      if (process === 'running') {
        // Read after the process state, so a shutdown that began during that read is seen. While the server stops itself, nothing
        // connects to RCON (see ShutdownWindow): the players and the running state stay unknown until the process is gone.
        if (!this.shutdown.active()) { const listed = await this.ports.command('list uuids'); players = nativePlayers(listed); if (players) { running = 'running'; names = nativePlayerNames(listed); } }
      }
      else if (process === 'stopped') {
        this.shutdown.clear();
        // A live RCON listener contradicts the process report; refusal proves stopped only for the configured port.
        try { await this.ports.command('list uuids'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') running = 'stopped'; }
      }
    } catch { /* stays unknown; process/RCON uncertainty is not absence */ }
    const localMatches = local.serverId === this.ports.serverId && local.uuid === this.ports.botUuid;
    // The same players the count has: the names of those the list wrote (all of them, or none are sent).
    const others = players ? players.filter(uuid => !this.ports.onlineMode || uuid !== this.ports.botUuid) : null;
    const playerNames = names && others && others.every(uuid => names!.has(uuid)) ? others.map(uuid => names!.get(uuid)!) : null;
    const bot = local.phase === 'absent' ? 'absent' : localMatches && players?.includes(this.ports.botUuid) && local.phase === 'joined' ? 'joined' : 'unknown';
    return { serverId: this.ports.serverId, observedAt: new Date(this.now()).toISOString(), running, bot,
      otherPlayers: others ? others.length : running === 'stopped' ? 0 : null, ...(playerNames ? { playerNames } : {}) };
  }
  async execute(c: MinecraftLifecycleCommand, signal: AbortSignal): Promise<MinecraftLifecycleReceipt> {
    let state = await this.observe();
    // Set once the world was really prepared: every later receipt of this command (completed or not) says which world it is.
    let made: { worldId: string; movedTo: string | null } | null = null;
    // A value the API would not accept is never sent (it would refuse the whole poll): it is left out and the receipt stays.
    const receipt = (outcome: MinecraftLifecycleReceipt['outcome'], code: MinecraftLifecycleReceipt['code'], inputsReleased = true, stopGuard?: MinecraftLifecycleReceipt['stopGuard']): MinecraftLifecycleReceipt => sendableReceipt({
      id: c.id, connectionId: c.connectionId, serverId: c.serverId, action: c.action, outcome, code, inputsReleased, state, observedAt: new Date(this.now()).toISOString(), ...(stopGuard ? { stopGuard } : {}),
      ...(made ? { worldId: made.worldId, movedTo: made.movedTo } : {}) });
    if (c.serverId !== this.ports.serverId || this.busy || this.ports.operationHeld?.()) return receipt('refused', 'state_unknown');
    if (!Number.isFinite(Date.parse(c.issuedAt)) || Date.parse(c.issuedAt) > this.now() || Date.parse(c.issuedAt) >= Date.parse(c.deadlineAt)
      || !Number.isFinite(Date.parse(c.deadlineAt)) || signal.aborted || Date.parse(c.deadlineAt) <= this.now()) return receipt('cancelled', 'deadline');
    this.busy = true;
    const freshWorld = wantsFreshWorld(c);
    try {
      // A new world is never made under a running server (and "already running" would hide that the world was not reset), only
      // for the owner's own request (the API puts the option on a start of the owner's request or the operator's, whose authority
      // origin is `owner_request` too; her own time never carries it), and never twice for one command id.
      if (freshWorld && (state.running === 'running' || !this.ports.prepareFreshWorld || this.freshWorldAttempted.has(c.id)
        || c.authority?.origin !== 'owner_request')) return receipt('refused', 'error');
      if (c.action === 'start' && state.running === 'running') return receipt('completed', 'already_running');
      if (c.action === 'stop' && state.running === 'stopped') return receipt('completed', 'already_stopped');
      if (c.action === 'login' && state.bot === 'joined') return receipt('completed', 'already_joined');
      if (c.action === 'logout' && state.bot === 'absent') return receipt('completed', 'already_absent');
      // Logging out also cancels a pending reconnect. It is scoped to the configured native body, and requires no server shutdown.
      if (c.action !== 'logout' && (state.running === 'unknown' || state.bot === 'unknown')
        || (c.action === 'login' || c.action === 'set_day') && state.running !== 'running') return receipt('refused', 'state_unknown');
      // Stopping and changing the time both act on everyone in the world: never while anyone else is there.
      if ((c.action === 'stop' || c.action === 'set_day') && state.otherPlayers !== 0) return receipt('refused', state.otherPlayers === null ? 'state_unknown' : 'players_present');
      if (this.ports.admission && !await this.ports.admission(c.action)) return receipt('refused', 'state_unknown');
      if (!await this.ports.authorize(c, signal) || signal.aborted || Date.parse(c.deadlineAt) <= this.now()) return receipt('cancelled', 'authority_revoked');
      const checkedAt = new Date(this.now()).toISOString();
      let stopAccepted = false;
      // One native server command evaluates @a and executes stop on the same server thread/tick. No API snapshot can grant stop.
      if (c.action === 'stop') {
        // Opened before the command is sent, so no poll connects behind it; closed again only when the server provably keeps running.
        const closeWindow = this.shutdown.begin();
        try {
          stopAccepted = (await this.ports.command(guardedStopCommand(this.ports.botUuid, this.ports.onlineMode), signal)).trim() === 'Stopping the server';
          if (!stopAccepted) closeWindow();
        }
        catch (error) {
          stopAccepted = (error as { responseText?: string }).responseText?.trim() === 'Stopping the server';
          if (!stopAccepted && STOP_NOT_DELIVERED.has((error as Error).message)) closeWindow();
        }
      }
      else if (c.action === 'set_day') {
        // The guard and the effect are one server-thread command; the reply names the new time only when it ran.
        let reply = '', answered = true;
        try { reply = (await this.ports.command(guardedServerCommand(this.ports.botUuid, this.ports.onlineMode, 'time set day'), signal)).trim(); }
        catch (error) { answered = false; reply = (error as { responseText?: string }).responseText?.trim() ?? ''; }
        if (/^Set the time to \d+$/.test(reply)) return receipt('completed', 'changed');
        // A lost or cut reply may follow a command that ran: unknown, whoever is in the world now. Only an answered empty reply
        // (the guard's own test failed) proves nothing changed.
        state = await this.observe();
        if (answered && !reply && state.otherPlayers !== null && state.otherPlayers > 0) return receipt('refused', 'players_present');
        return receipt('unknown', 'state_unknown', false);
      }
      else if (c.action === 'start') {
        if (freshWorld) {
          // The stopped proof is read again here, after the awaits above, and only a proven stop lets the world be touched.
          this.freshWorldAttempted.add(c.id);
          state = await this.observe();
          if (state.running !== 'stopped') return receipt('refused', state.running === 'running' ? 'error' : 'state_unknown');
          const guard: FreshWorldGuard = {
            stop: () => signal.aborted ? 'aborted' : Date.parse(c.deadlineAt) <= this.now() ? 'deadline' : null,
            authorized: () => this.ports.authorize(c, signal),
          };
          try { const prepared = await this.ports.prepareFreshWorld!(signal, guard); made = { worldId: prepared.worldId, movedTo: prepared.movedTo }; }
          catch (error) { if (error instanceof FreshWorldRefused) return receipt('refused', 'error'); throw error; }
          signal.throwIfAborted();
        }
        await this.ports.start(signal, Date.parse(c.deadlineAt));
      }
      else if (c.action === 'login') await this.ports.login(signal);
      else await this.ports.logout(signal);
      // Only observation follows the effect. An interruption in OBSERVE_THROUGH stops nothing more, because nothing more is sent.
      let interrupted = false;
      for (let i = 0; i < OBSERVATIONS; i++) {
        state = await this.observe();
        if (c.action === 'start' && state.running === 'running' || c.action === 'stop' && stopAccepted && state.running === 'stopped'
          || c.action === 'login' && state.bot === 'joined' || c.action === 'logout' && state.bot === 'absent') {
          return receipt('completed', 'changed', true, c.action === 'stop' ? { admissionClosed: true, otherPlayers: 0, checkedAt } : undefined);
        }
        if (c.action === 'stop' && state.running === 'running' && state.otherPlayers !== null && state.otherPlayers > 0) return receipt('refused', 'players_present');
        if (c.action === 'stop' && !stopAccepted && state.running === 'stopped') return receipt('unknown', 'state_unknown', false);
        if (Date.parse(c.deadlineAt) <= this.now()) break;
        if (signal.aborted) { interrupted = true; if (!OBSERVE_THROUGH.has(String(signal.reason))) break; }
        await delay(250);
      }
      return receipt('unknown', interrupted || signal.aborted ? 'authority_revoked' : 'state_unknown', false);
    } catch { state = await this.observe(); return receipt('unknown', 'error', false); }
    finally { this.busy = false; }
  }
}
