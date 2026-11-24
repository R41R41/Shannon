import { describe, expect, it } from 'vitest';
import { MinecraftLifecycleNative, nativePlayerNames, type LifecycleNativePorts } from '../../src/services/integration/minecraftLifecycleNative.js';
import { validLifecycleState } from '../../src/services/integration/minecraftLifecycleContract.js';

const botUuid = 'b9191317-c52d-4d67-85fe-ab831e6db146';
const akiUuid = '11111111-2222-3333-4444-555555555555', minaUuid = '66666666-7777-8888-9999-aaaaaaaaaaaa';
const listing = (entries: Array<[string, string]>) => `There are ${entries.length} of a max of 20 players online: ${entries.map(([name, uuid]) => `${name} (${uuid})`).join(', ')}`;

describe('the names of the players in the native list', () => {
  it('reads each name by its uuid, and nothing from output that does not read as the list', () => {
    expect([...nativePlayerNames(listing([['Aki_1', akiUuid], ['Mina', minaUuid]]))!]).toEqual([[akiUuid, 'Aki_1'], [minaUuid, 'Mina']]);
    expect(nativePlayerNames('There are 0 of a max of 20 players online: ')).toEqual(new Map());
    expect(nativePlayerNames('There are 2 of a max of 20 players online: Aki (' + akiUuid + ')')).toBeNull();
    expect(nativePlayerNames('There are 1 of a max of 20 players online: Aki')).toBeNull();
    expect(nativePlayerNames('Unknown or incomplete command')).toBeNull();
  });
});

describe('the frame the body sends', () => {
  function native(output: string, onlineMode = true, phase: 'joined' | 'absent' = 'absent') {
    const ports: LifecycleNativePorts = {
      serverId: 'home', botUuid, onlineMode, processState: async () => 'running', command: async () => output, start: async () => undefined,
      botState: () => ({ phase, serverId: phase === 'joined' ? 'home' : null, uuid: phase === 'joined' ? botUuid : null }),
      login: async () => undefined, logout: async () => undefined, authorize: async () => true,
    };
    return new MinecraftLifecycleNative(ports);
  }

  it('carries the names of the same players the count has, without her own', async () => {
    const state = await native(listing([['Aki_1', akiUuid], ['Shannon_Bot', botUuid], ['Mina', minaUuid]]), true, 'joined').observe();
    expect(state).toMatchObject({ running: 'running', bot: 'joined', otherPlayers: 2, playerNames: ['Aki_1', 'Mina'] });
    expect(validLifecycleState(state, Date.parse(state.observedAt))).toBe(true);
  });

  it('carries an empty list when nobody else is there', async () => {
    expect(await native('There are 0 of a max of 20 players online: ').observe()).toMatchObject({ otherPlayers: 0, playerNames: [] });
  });

  it('sends no names when the list does not carry one for every player (the count stays)', async () => {
    const state = await native(`There are 2 of a max of 20 players online: ${akiUuid}, ${minaUuid}`).observe();
    expect(state.otherPlayers).toBe(2);
    expect(state).not.toHaveProperty('playerNames');
  });
});
