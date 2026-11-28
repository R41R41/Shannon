import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installEndCreditsReturn } from '../../src/services/minebot/utils/endCreditsReturn.js';

// 11/29 run 28: the body walked into the End's exit portal and stayed in the credits, in no dimension.
describe('the end credits are skipped as a player\'s Esc skips them', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function body(payloadRespawn = false) {
    const client = Object.assign(new EventEmitter(), { write: vi.fn() });
    const bot = { _client: client, supportFeature: (name: string) => name === 'respawnIsPayload' && payloadRespawn };
    installEndCreditsReturn(bot);
    return { client };
  }

  it('answers win_game with the 1.21 perform_respawn (actionId 0) a moment later, with or without the credits shown', () => {
    for (const reason of ['win_game', 4]) {
      for (const gameMode of [1, 0]) {
        const { client } = body();
        client.emit('game_state_change', { reason, gameMode });
        expect(client.write).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1_500);
        expect(client.write).toHaveBeenCalledWith('client_command', { actionId: 0 });
      }
    }
  });

  it('says nothing for the other game states, and uses payload where the version has it', () => {
    const { client } = body();
    client.emit('game_state_change', { reason: 'change_game_mode', gameMode: 3 });
    client.emit('game_state_change', { reason: 'start_raining', gameMode: 0 });
    vi.advanceTimersByTime(5_000);
    expect(client.write).not.toHaveBeenCalled();
    const old = body(true);
    old.client.emit('game_state_change', { reason: 'win_game', gameMode: 1 });
    vi.advanceTimersByTime(1_500);
    expect(old.client.write).toHaveBeenCalledWith('client_command', { payload: 0 });
  });

  it('a write that throws (the connection gone) does not throw out', () => {
    const client = Object.assign(new EventEmitter(), { write: vi.fn(() => { throw new Error('closed'); }) });
    installEndCreditsReturn({ _client: client });
    client.emit('game_state_change', { reason: 'win_game', gameMode: 1 });
    expect(() => vi.advanceTimersByTime(1_500)).not.toThrow();
  });
});
