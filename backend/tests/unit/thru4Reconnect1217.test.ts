import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Any setting the client's imports read at load answers an empty value.
const stub = vi.hoisted(() => { const deep = (): any => new Proxy(function () {}, { get: (_t, key) => key === Symbol.toPrimitive ? () => '' : deep(), apply: () => deep() }); return { config: deep() }; });
vi.mock('../../src/config/env.js', () => stub);
import { MinebotClient } from '../../src/services/minebot/client.js';

/** A bot that is only an emitter: the client reads its `entity`, `player`, `quit` and the 'spawn' and 'end' events. */
const fakeBot = (joined = false) => Object.assign(new EventEmitter(), { entity: joined ? {} : undefined, player: joined ? { uuid: 'u' } : undefined, quit: vi.fn(), minebotEnded: false });
const flush = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); };

function makeClient() {
  const client: any = Object.create(MinebotClient.prototype);
  Object.assign(client, { lastBotData: { serverName: 'home', serviceCommand: 'start' }, autoReconnecting: false, reconnectStarting: false, pendingReconnect: null,
    reconnectBudget: new (class { n = 0; next() { this.n++; return { allowed: this.n <= 5, delayMs: 8000, attempt: this.n }; } noteSpawned() {} })(),
    lifecycleBusy: false, explicitlyDisconnected: false, connectionEnded: true, reconnectEpoch: 0, bot: null, skillAgent: null });
  client.stopBot = vi.fn(async () => true);
  return client;
}

describe('thru 4: the automatic re-login', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('an end that comes while the new connection is being judged is a failure, and one more try is booked, once', async () => {
    const client = makeClient();
    const starts: any[] = [];
    client.startBot = vi.fn(async () => {
      const bot = fakeBot(false); starts.push(bot); client.bot = bot; client.connectionEnded = false;
      // The new connection drops before it joins: the client's own 'end' handler books it through scheduleAutoReconnect.
      setTimeout(() => { client.connectionEnded = true; bot.minebotEnded = true; client.scheduleAutoReconnect('connection_lost', 'socketClosed'); bot.emit('end', 'socketClosed'); }, 1000);
      return true;
    });
    client.scheduleAutoReconnect('connection_lost', 'first');
    await flush(8000 + 2000 + 1500); // the pause, the pause before the start, and the end
    expect(client.startBot).toHaveBeenCalledTimes(1);
    expect(client.autoReconnecting).toBe(true); // the second try is already booked (the flag is raised again by it)
    await flush(8000 + 2000 + 1500);
    expect(client.startBot).toHaveBeenCalledTimes(2);
  });

  it('a join that never comes is closed and tried once more', async () => {
    const client = makeClient();
    const bots: any[] = [];
    client.startBot = vi.fn(async () => { const bot = fakeBot(false); bots.push(bot); client.bot = bot; client.connectionEnded = false; return true; });
    client.scheduleAutoReconnect('connection_lost', 'first');
    await flush(8000 + 2000 + 45_000 + 500);
    expect(bots[0].quit).toHaveBeenCalledTimes(1);
    expect(client.pendingReconnect).toBeNull();
    await flush(8000 + 2000 + 100);
    expect(client.startBot).toHaveBeenCalledTimes(2);
  });

  it('a body that joined is a success, and nothing is booked again', async () => {
    const client = makeClient();
    client.startBot = vi.fn(async () => { const bot = fakeBot(true); client.bot = bot; client.connectionEnded = false; return true; });
    client.scheduleAutoReconnect('connection_lost', 'first');
    await flush(8000 + 2000 + 500);
    expect(client.startBot).toHaveBeenCalledTimes(1);
    expect(client.autoReconnecting).toBe(false);
    await flush(60_000);
    expect(client.startBot).toHaveBeenCalledTimes(1);
  });

  it('after an explicit stop nothing is booked again', async () => {
    const client = makeClient();
    client.startBot = vi.fn(async () => {
      const bot = fakeBot(false); client.bot = bot; client.connectionEnded = false;
      setTimeout(() => { client.explicitlyDisconnected = true; client.reconnectEpoch++; client.connectionEnded = true; client.scheduleAutoReconnect('connection_lost', 'x'); }, 500);
      return true;
    });
    client.scheduleAutoReconnect('connection_lost', 'first');
    await flush(8000 + 2000 + 2000);
    await flush(60_000);
    expect(client.startBot).toHaveBeenCalledTimes(1);
  });
});
