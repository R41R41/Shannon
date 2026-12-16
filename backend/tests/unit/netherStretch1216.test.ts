import { describe, expect, it } from 'vitest';
import { NETHER_PLACE_KEPT, netherStretch, stretchBy } from '../../src/services/minebot/utils/goBudget.js';

// 12/16: a go given maxPlace 100 widened itself to 119 and one given 17 to 24 in the Nether, past the 32 blocks the head keeps. The widening is made there only while 32 stay in the pack.
describe('the widening of the place limit in the Nether keeps 32 blocks', () => {
  it('keeps the same number as the head\'s line', () => { expect(NETHER_PLACE_KEPT).toBe(32); });
  it('widens (by what stretchBy gives) when 32 remain after the limit and the widening, and not otherwise', () => {
    const by = stretchBy(7, 17, 0);
    expect(by).toBe(7);
    expect(netherStretch(by, 60, 17)).toBe(7);
    expect(netherStretch(by, 56, 17)).toBe(7);
    expect(netherStretch(by, 55, 17)).toBe(0);
    expect(netherStretch(19, 150, 100)).toBe(0);
    expect(netherStretch(19, 151, 100)).toBe(19);
  });
});
