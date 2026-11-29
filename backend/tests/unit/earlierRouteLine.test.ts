import { describe, expect, it } from 'vitest';
import { earlierRouteLine } from '../../src/services/minebot/cognition/earlierRouteLine.js';

const way = (stops: Array<[number, number, number, number]>, patch: Record<string, unknown> = {}) => ({
  stops: stops.map(([x, y, z, dug]) => ({ x, y, z, dug })), endedMinAgo: 20, nearest: { x: stops[0]![0], y: stops[0]![1], z: stops[0]![2], metres: 26 }, joins: true, ...patch,
});
const bodyWith = (ways: ReturnType<typeof way>[]) => ({ placeMemory: { earlierRoutes: () => ways } });

describe('the way gone before, said to the head', () => {
  it('says the first descent as plain words: when, how far the nearest stop is, the stops, what was dug', () => {
    const line = earlierRouteLine(bodyWith([way([[20, 49, 0, 0], [45, 20, 0, 60], [70, -24, 0, 40]])]));
    expect(line).toBe('前に通った道（約 20 分前・いまの位置から一番近い点は (20,49,0) で 26m）: (20,49,0)→(45,20,0)→(70,-24,0)'
      + '（3 点・そのとき掘った所 100。ブロックが変わっていないか、通りながら確かめる）');
  });

  it('says nothing for a way that does not join, for none, and for a body without the memory', () => {
    expect(earlierRouteLine(bodyWith([way([[20, 49, 0, 0]], { joins: false })]))).toBeUndefined();
    expect(earlierRouteLine(bodyWith([]))).toBeUndefined();
    expect(earlierRouteLine({})).toBeUndefined();
    expect(earlierRouteLine({ placeMemory: {} })).toBeUndefined();
  });

  it('takes the newest way that joins, and says a way just left as "さっき"', () => {
    const line = earlierRouteLine(bodyWith([way([[1, 60, 1, 0]], { joins: false }), way([[5, 60, 5, 0]], { endedMinAgo: 0 }), way([[9, 60, 9, 0]])]));
    expect(line).toContain('さっき');
    expect(line).toContain('(5,60,5)');
    expect(line).not.toContain('(9,60,9)');
  });

  it('writes the first, the last and some between for a long way, with a gap mark', () => {
    const stops: Array<[number, number, number, number]> = Array.from({ length: 12 }, (_, i) => [i * 10, 60, 0, 1]);
    const line = earlierRouteLine(bodyWith([way(stops)]))!;
    expect(line).toContain('(0,60,0)');
    expect(line).toContain('(110,60,0)');
    expect(line).toContain('…');
    expect(line).toContain('12 点');
  });

  it('is left out when it does not fit in the room the way back leaves (the head keeps 200 characters)', () => {
    expect(earlierRouteLine(bodyWith([way([[20, 49, 0, 0], [70, -24, 0, 40]])]), 40)).toBeUndefined();
    expect(earlierRouteLine(bodyWith([way([[20, 49, 0, 0], [70, -24, 0, 40]])]))).toBeDefined();
  });
});
