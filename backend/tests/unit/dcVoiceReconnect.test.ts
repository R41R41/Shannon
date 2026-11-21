import { VoiceConnectionDisconnectReason, VoiceConnectionStatus } from '@discordjs/voice';
import { describe, expect, it, vi } from 'vitest';
import { superviseDisconnect, superviseDisconnectOnce } from '../../src/services/discord/voice/voiceReconnect.js';

/** A connection that only has what the supervisor reads. `entersState` is scripted by status. */
function fake(initial: { status: string; reason?: unknown; closeCode?: number } = { status: VoiceConnectionStatus.Disconnected }) {
  const connection = {
    state: initial as { status: string; reason?: unknown; closeCode?: number },
    rejoin: vi.fn(() => { connection.state = { status: VoiceConnectionStatus.Signalling }; return true; }),
    destroy: vi.fn(() => { connection.state = { status: VoiceConnectionStatus.Destroyed }; }),
  };
  return connection;
}

const base = (connection: ReturnType<typeof fake>, extra: Partial<Parameters<typeof superviseDisconnect>[0]> = {}) => ({
  connection: connection as never,
  entersState: (async () => { throw new Error('timeout'); }) as never,
  isIntentional: () => false,
  giveUp: vi.fn(),
  sleep: async () => undefined,
  ...extra,
});

describe('superviseDisconnect', () => {
  it('leaves a connection alone when it reconnects by itself within the grace time', async () => {
    const connection = fake();
    const deps = base(connection, { entersState: (async (_c: never, status: string) => {
      if (status === VoiceConnectionStatus.Connecting) return connection;
      return new Promise(() => undefined);
    }) as never });
    expect(await superviseDisconnect(deps)).toBe('recovered');
    expect(connection.rejoin).not.toHaveBeenCalled();
    expect(deps.giveUp).not.toHaveBeenCalled();
  });

  it('rejoins a dropped connection and reports it when it is Ready again', async () => {
    const connection = fake({ status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 1006 });
    const onDown = vi.fn();
    const deps = base(connection, { onDown, entersState: (async (_c: never, status: string, ms: number) => {
      if (status === VoiceConnectionStatus.Ready && ms === 20_000) return connection;
      throw new Error('timeout');
    }) as never });
    expect(await superviseDisconnect(deps)).toBe('rejoined');
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    expect(onDown).toHaveBeenCalledTimes(1);
    expect(deps.giveUp).not.toHaveBeenCalled();
  });

  it('tries again with longer waits, then gives up after the last attempt', async () => {
    const connection = fake({ status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.AdapterUnavailable });
    connection.rejoin.mockImplementation(() => { connection.state = { status: VoiceConnectionStatus.Disconnected }; return true; });
    const waits: number[] = [];
    const deps = base(connection, { maxAttempts: 3, sleep: async (ms: number) => { waits.push(ms); } });
    expect(await superviseDisconnect(deps)).toBe('gave_up');
    expect(connection.rejoin).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([2_000, 4_000, 8_000]);
    expect(deps.giveUp).toHaveBeenCalledTimes(1);
  });

  it('does not push back in when she was removed from the channel (4014)', async () => {
    const connection = fake({ status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4014 });
    const deps = base(connection);
    expect(await superviseDisconnect(deps)).toBe('gave_up');
    expect(connection.rejoin).not.toHaveBeenCalled();
    expect(deps.giveUp).toHaveBeenCalledTimes(1);
  });

  it('never rejoins a leave she made herself', async () => {
    const connection = fake();
    const deps = base(connection, { isIntentional: () => true });
    expect(await superviseDisconnect(deps)).toBe('left');
    expect(connection.rejoin).not.toHaveBeenCalled();
  });

  it('stops trying when she is told to leave while it waits to rejoin', async () => {
    const connection = fake({ status: VoiceConnectionStatus.Disconnected });
    let intentional = false;
    const deps = base(connection, { isIntentional: () => intentional, sleep: async () => { intentional = true; } });
    expect(await superviseDisconnect(deps)).toBe('left');
    expect(connection.rejoin).not.toHaveBeenCalled();
  });
});

describe('superviseDisconnectOnce', () => {
  it('ignores a second Disconnected on a connection that is already supervised, so rejoin attempts are not doubled', async () => {
    const connection = fake({ status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.AdapterUnavailable });
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const deps = base(connection, { sleep: () => gate, maxAttempts: 1, entersState: (async (_c: never, status: string, ms: number) => {
      if (status === VoiceConnectionStatus.Ready && ms === 20_000) return connection;
      throw new Error('timeout');
    }) as never });
    const first = superviseDisconnectOnce(deps);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await superviseDisconnectOnce(deps)).toBeUndefined();
    release();
    expect(await first).toBe('rejoined');
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
  });

  it('supervises again after the first run has finished', async () => {
    const connection = fake({ status: VoiceConnectionStatus.Disconnected });
    const deps = base(connection, { isIntentional: () => true });
    expect(await superviseDisconnectOnce(deps)).toBe('left');
    expect(await superviseDisconnectOnce(deps)).toBe('left');
  });
});
