import { describe, expect, it } from 'vitest';
import { earlierRouteLine } from '../../src/services/minebot/cognition/earlierRouteLine.js';
import { composeRouteBack, ROUTE_BACK_MAX, routeBackLine } from '../../src/services/minebot/cognition/worldFrame.js';
import { ROUTE_GATE } from '../../src/services/minebot/utils/placeMemory.js';

const way = (stops: Array<[number, number, number, number]>, patch: Record<string, unknown> = {}) => ({
  stops: stops.map(([x, y, z, dug]) => ({ x, y, z, dug })), endedMinAgo: 20, nearest: { x: stops[0]![0], y: stops[0]![1], z: stops[0]![2], metres: 26 }, joins: true, ...patch,
});
const bodyWith = (ways: ReturnType<typeof way>[]) => ({ placeMemory: { earlierRoutes: () => ways } });

describe('the way gone before, said to the head', () => {
  it('is one short sentence: when, where it began and ended, the nearest stop and how far, what was dug', () => {
    const line = earlierRouteLine(bodyWith([way([[20, 49, 0, 0], [45, 20, 0, 60], [70, -24, 0, 40]])]))!;
    expect(line).toBe('前の道（約20分前）: (20,49,0)→(70,-24,0)、近い点(20,49,0)まで26m（掘った所100。通りながら確かめる）');
    expect(line.length).toBeLessThanOrEqual(80);
  });

  it('says nothing for a way that does not join, for none, and for a body without the memory', () => {
    expect(earlierRouteLine(bodyWith([way([[20, 49, 0, 0]], { joins: false })]))).toBeUndefined();
    expect(earlierRouteLine(bodyWith([]))).toBeUndefined();
    expect(earlierRouteLine({})).toBeUndefined();
    expect(earlierRouteLine({ placeMemory: {} })).toBeUndefined();
  });

  it('takes the newest way that joins, says a way just left as "さっき", leaves "掘った所" out when nothing was dug, and writes one stop once', () => {
    const line = earlierRouteLine(bodyWith([way([[1, 60, 1, 0]], { joins: false }), way([[5, 60, 5, 0]], { endedMinAgo: 0 }), way([[9, 60, 9, 0]])]))!;
    expect(line).toContain('さっき');
    expect(line).toContain('(5,60,5)');
    expect(line).not.toContain('(9,60,9)');
    expect(line).not.toContain('掘った所');
    expect(line).not.toContain('→');
  });

  it('stays short for a long way (only where it began and ended, and the nearest stop), whatever the number of stops', () => {
    const stops: Array<[number, number, number, number]> = Array.from({ length: 36 }, (_, i) => [i * 10, 60, 0, 1]);
    const line = earlierRouteLine(bodyWith([way(stops)]))!;
    expect(line).toContain('(0,60,0)→(350,60,0)');
    expect(line.length).toBeLessThanOrEqual(90);
  });
});

describe('world.routeBack: the way now and the way before inside the 200 characters the head keeps', () => {
  // Five-digit coordinates (wider than any a world gives for these tests) so that the packing is tried with the longest cells.
  const cellsOf = (count: number, step: number) => Array.from({ length: count }, (_, i) => ({ x: -12_000 + i * step, y: 64 - (i % 5), z: 23_000 - i * step, dug: i % 3 }));
  const bodyOf = (stops: ReturnType<typeof cellsOf>, ways: ReturnType<typeof way>[], dimension: string) => ({
    game: { dimension }, entity: { position: { x: stops.at(-1)?.x ?? 0, y: 64, z: stops.at(-1)?.z ?? 0 } },
    placeMemory: { routeStops: () => stops.map((stop, i) => ({ ...stop, ...(i === 0 ? { note: ROUTE_GATE } : {}) })), earlierRoutes: () => ways },
  });
  const earlier = way([[-12_000, 49, 23_000, 0], [-11_950, 20, 22_950, 60], [-11_900, -24, 22_900, 40]], { nearest: { x: -12_000, y: 49, z: 23_000, metres: 26 } });
  const sentence = earlierRouteLine({ placeMemory: { earlierRoutes: () => [earlier] } })!;

  for (const [count, dimension] of [[1, 'the_nether'], [2, 'the_nether'], [3, 'the_nether'], [3, 'overworld'], [8, 'overworld'], [30, 'the_nether']] as const) {
    it(`the way now has ${count} stop${count > 1 ? 's' : ''} (${dimension}): the earlier way is whole inside the first ${ROUTE_BACK_MAX} characters, and so is the way now (its first and newest stop, its closing words)`, () => {
      const stops = cellsOf(count, 9);
      const said = composeRouteBack(bodyOf(stops, [earlier], dimension))!;
      const kept = said.slice(0, ROUTE_BACK_MAX);
      expect(said.length).toBeLessThanOrEqual(ROUTE_BACK_MAX);
      expect(kept).toBe(said);
      expect(kept).toContain(sentence);
      expect(kept).toMatch(/^来た道/u);
      const at = (stop: { x: number; y: number; z: number }) => `(${stop.x},${stop.y},${stop.z})`;
      expect(kept).toContain(at(stops[0]!));
      expect(kept).toContain(at(stops.at(-1)!));
      expect(kept).toMatch(/往きは掘 \d+）/u);
    });
  }

  it('with no earlier way the way now has the whole field, as before; with no way now the earlier one alone', () => {
    const stops = cellsOf(30, 9);
    const alone = composeRouteBack(bodyOf(stops, [], 'the_nether'))!;
    expect(alone).toBe(routeBackLine(bodyOf(stops, [], 'the_nether')));
    expect(alone.length).toBeLessThanOrEqual(ROUTE_BACK_MAX);
    expect(composeRouteBack(bodyOf(cellsOf(2, 9), [earlier], 'overworld'))).toBe(sentence);
  });

  it('the way before is never the part that goes when the way now is long: the same sentence is there for 3 stops and for 30', () => {
    const few = composeRouteBack(bodyOf(cellsOf(3, 9), [earlier], 'the_nether'))!, many = composeRouteBack(bodyOf(cellsOf(30, 9), [earlier], 'the_nether'))!;
    expect(few.endsWith(sentence)).toBe(true);
    expect(many.endsWith(sentence)).toBe(true);
  });
});
