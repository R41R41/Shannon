import { describe, expect, it } from 'vitest';
import { MAP_LEGEND, symbolFor } from '../../src/services/minebot/utils/localMap.js';
import { bridgeBlocksHeld, placeNamesOf } from '../../src/services/minebot/utils/primitives/go.js';

/** 12/16: the Nether, the head did not count the ground it stood on (crimson nylium) as footing and went to the surface for stone twice. */
const bot = (held: Record<string, number>) => ({
  registry: { blocksByName: new Proxy({}, { get: (_t, name) => (typeof name === 'string' ? { boundingBox: 'block' } : undefined) }) },
  inventory: { items: () => Object.entries(held).map(([name, count]) => ({ name, count, type: 1 })) },
});

describe('nylium is footing', () => {
  it('the map draws it as netherrack, and the legend says it can be dug up for footing', () => {
    expect(symbolFor({ name: 'crimson_nylium' })).toBe('n');
    expect(symbolFor({ name: 'warped_nylium' })).toBe('n');
    expect(symbolFor({ name: 'nether_wart_block' })).toBe('Y');
    expect(MAP_LEGEND).toContain('ナイリウム');
    expect(MAP_LEGEND).toContain('掘れば足場になる');
  });
  it('a go may lay nylium and wart blocks that the pack holds (canPlace by name)', () => {
    const place = placeNamesOf(bot({ crimson_nylium: 9, warped_wart_block: 5 }), ['crimson_nylium', 'warped_wart_block', 'sand']);
    expect(place.held).toEqual(['crimson_nylium', 'warped_wart_block']);
  });
  it('the stop that says what could be added to canPlace counts them too', () => {
    expect(bridgeBlocksHeld(bot({ crimson_nylium: 9, nether_wart_block: 5 }), ['cobblestone'])).toBe('crimson_nylium×9・nether_wart_block×5');
  });
});
