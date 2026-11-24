import { afterEach, describe, expect, it } from 'vitest';
import { placementFromBot, playerPlacementOf, registerPlayerPlacementReader } from '../../src/services/minebot/integration/playerPlacement.js';

afterEach(() => registerPlayerPlacementReader(null));

const bot = {
  username: 'ShannonBot',
  game: { dimension: 'minecraft:overworld' },
  players: {
    Rai1241: { username: 'Rai1241', entity: { position: { x: 10.9, y: 64.2, z: -3.5 } } },
    Far: { username: 'Far' },
    ShannonBot: { username: 'ShannonBot', entity: { position: { x: 0, y: 70, z: 0 } } },
  },
};

describe('where a player stands, for the one speaking to her', () => {
  it('reads whole blocks and the dimension from a player the body can see, whatever the case of the name', () => {
    expect(placementFromBot(bot, 'rai1241')).toEqual({ x: 10, y: 64, z: -4, dimension: 'overworld' });
  });

  it('gives nothing for a player out of sight, an unknown name, the body itself, or no world', () => {
    expect(placementFromBot(bot, 'Far')).toBeUndefined();
    expect(placementFromBot(bot, 'Nobody')).toBeUndefined();
    expect(placementFromBot(bot, 'ShannonBot')).toBeUndefined();
    expect(placementFromBot(null, 'Rai1241')).toBeUndefined();
    expect(placementFromBot({ players: { A: { entity: { position: { x: Number.NaN, y: 1, z: 2 } } } } }, 'A')).toBeUndefined();
  });

  it('is read through the registered reader, and a reader that fails or is gone gives nothing', () => {
    expect(playerPlacementOf('Rai1241')).toBeUndefined();
    registerPlayerPlacementReader(name => placementFromBot(bot, name));
    expect(playerPlacementOf(' Rai1241 ')).toEqual({ x: 10, y: 64, z: -4, dimension: 'overworld' });
    expect(playerPlacementOf(undefined)).toBeUndefined();
    registerPlayerPlacementReader(() => { throw new Error('world gone'); });
    expect(playerPlacementOf('Rai1241')).toBeUndefined();
  });
});
