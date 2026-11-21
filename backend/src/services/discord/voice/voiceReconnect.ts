/**
 * dc-voice: keeps one voice connection alive. discord.js leaves a connection in `Disconnected` and does nothing more, so
 * without this a dropped call stayed dropped. The order, for one `Disconnected`:
 *   1. Wait 5 s for it to reconnect by itself (Discord moving her to another channel, a session resume).
 *   2. If it did not and the close was 4014 (she was kicked or the channel was removed), give up: she does not push back in.
 *   3. Otherwise `rejoin()` up to `maxAttempts` times, waiting longer each time, each given 20 s to become Ready.
 *   4. After that, `giveUp()` (destroy and clean up, as a disconnect did before).
 * A leave she was told to make (`isIntentional`) is never rejoined. Reaching Ready again is handled by the caller's own Ready
 * listener (the receiver and the head-served session are rebuilt there).
 */
import { VoiceConnectionDisconnectReason, VoiceConnectionStatus, type VoiceConnection } from '@discordjs/voice';

export interface ReconnectDeps {
  connection: Pick<VoiceConnection, 'rejoin' | 'destroy'> & { state: { status: string; reason?: unknown; closeCode?: number } };
  /** `entersState` of @discordjs/voice, or a fake. Rejects when the state is not reached in time. */
  entersState: (connection: never, status: never, timeoutMs: number) => Promise<unknown>;
  isIntentional: () => boolean;
  /** The connection is lost for good: destroy and clean up. */
  giveUp: () => void;
  /** The connection is down for now (stop the head-served session so the mouth does not talk into nothing). */
  onDown?: () => void;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  maxAttempts?: number;
  backoffMs?: (attempt: number) => number;
}

export async function superviseDisconnect(deps: ReconnectDeps): Promise<'recovered' | 'rejoined' | 'gave_up' | 'left'> {
  const { connection } = deps;
  const wait = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const enters = (status: string, ms: number) =>
    deps.entersState(connection as never, status as never, ms);
  if (deps.isIntentional()) { deps.giveUp(); return 'left'; }
  deps.onDown?.();
  try {
    await Promise.race([enters(VoiceConnectionStatus.Signalling, 5_000), enters(VoiceConnectionStatus.Connecting, 5_000)]);
    return 'recovered';
  } catch { /* it is not reconnecting by itself */ }
  if (connection.state.status === VoiceConnectionStatus.Destroyed) return 'gave_up';
  const state = connection.state;
  if (state.reason === VoiceConnectionDisconnectReason.WebSocketClose && state.closeCode === 4014) {
    deps.log?.('[Discord Voice] removed from the channel (4014); not rejoining');
    deps.giveUp();
    return 'gave_up';
  }
  const attempts = deps.maxAttempts ?? 5;
  const backoff = deps.backoffMs ?? ((attempt: number) => Math.min(30_000, 2_000 * 2 ** (attempt - 1)));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await wait(backoff(attempt));
    if (deps.isIntentional()) { deps.giveUp(); return 'left'; }
    if (connection.state.status === VoiceConnectionStatus.Destroyed) return 'gave_up';
    if (connection.state.status === VoiceConnectionStatus.Ready) return 'recovered';
    deps.log?.(`[Discord Voice] rejoining (attempt ${attempt}/${attempts})`);
    try {
      if (connection.state.status === VoiceConnectionStatus.Disconnected) connection.rejoin();
      await enters(VoiceConnectionStatus.Ready, 20_000);
      return 'rejoined';
    } catch { /* try again */ }
  }
  deps.log?.('[Discord Voice] could not rejoin; giving up');
  deps.giveUp();
  return 'gave_up';
}

const supervised = new WeakSet<object>();

/**
 * One supervisor per connection at a time. A rejoin that fails drops the connection to `Disconnected` again while the first
 * supervisor is still counting its attempts; a second one would get its own 5 attempts and rejoin on top of the first.
 * Returns undefined when this connection is already supervised (that `Disconnected` is part of the run in progress).
 */
export async function superviseDisconnectOnce(deps: ReconnectDeps): Promise<Awaited<ReturnType<typeof superviseDisconnect>> | undefined> {
  if (supervised.has(deps.connection)) return undefined;
  supervised.add(deps.connection);
  try {
    return await superviseDisconnect(deps);
  } finally {
    supervised.delete(deps.connection);
  }
}
