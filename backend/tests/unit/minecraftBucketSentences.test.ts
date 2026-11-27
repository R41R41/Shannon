import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { mapMarkLines, OBSIDIAN_MAX_HITS } from '../../src/services/minebot/utils/mapMarks.js';
import { FALLEN_DROP_CELLS, fallenDropWords } from '../../src/services/minebot/utils/primitives/pickup.js';

/**
 * Two sentences the head reads (sentences only, no behaviour): a count that stopped at the scan's cap is said as a floor ("32 or more"), and a drop that fell five cells or more under the
 * body's footing is said to have fallen off it (a stone dug out of a bridge the body laid is not under the feet: digging the bridge again cuts the way back).
 */
const require = createRequire(import.meta.url);

function worldWith(blocks: Array<[number, number, number, string]>) {
  const registry = require('prismarine-registry')('1.20.4');
  const Chunk = require('prismarine-chunk')(registry);
  const World = require('prismarine-world')(registry);
  const world = new World(null, null);
  const columns = new Map<string, any>();
  for (const [x, y, z, name] of blocks) {
    const key = `${x >> 4},${z >> 4}`;
    let column = columns.get(key);
    if (!column) { column = new Chunk({ minY: 0, worldHeight: 256 }); columns.set(key, column); }
    column.setBlockStateId(new Vec3(x & 15, y, z & 15), registry.blocksByName[name].defaultState);
  }
  for (const [key, column] of columns) { const [cx, cz] = key.split(',').map(Number); world.sync.setColumn(cx, cz, column); }
  return { registry, world };
}

const bodyIn = (built: ReturnType<typeof worldWith>, feet: Vec3) => Object.assign(new EventEmitter(), {
  entity: { id: 1, position: feet, yaw: 0, onGround: true }, entities: {}, game: { dimension: 'overworld' }, registry: built.registry, world: built.world.sync,
  blockAt: (position: Vec3, extra?: boolean) => built.world.sync.getBlock(position, extra),
}) as never;

const obsidianLine = (count: number): string | undefined => {
  const blocks: Array<[number, number, number, string]> = [];
  for (let i = 0; i < count; i++) blocks.push([6 + (i % 8), 40 + Math.floor(i / 8), 6, 'obsidian']);
  return mapMarkLines(bodyIn(worldWith(blocks), new Vec3(0.5, 40, 0.5)), 1_000, true).find(line => line.includes('黒曜石'));
};

describe('the obsidian count in the landmarks', () => {
  it('a few are counted as they are', () => {
    const line = obsidianLine(3);
    expect(line).toContain('×3');
    expect(line).not.toContain('以上');
  });
  it('a count that reached the scan cap is a floor: 範囲内 32 個以上（最寄りはこの座標）', () => {
    expect(OBSIDIAN_MAX_HITS).toBe(32);
    for (const count of [32, 40]) {
      const line = obsidianLine(count);
      expect(line).toContain('範囲内 32 個以上（最寄りはこの座標）');
      expect(line).not.toContain('×32');
    }
  });
  it('one under the cap (31) is still the number', () => {
    expect(obsidianLine(31)).toContain('×31');
  });
});

describe('a drop that fell off the footing', () => {
  const bodyAt = (y: number) => ({ entity: { position: new Vec3(0.5, y, 0.5) } });
  it('five cells or more under the body: the stone fell off the footing, and digging a bridge cuts the way back', () => {
    expect(FALLEN_DROP_CELLS).toBe(5);
    expect(fallenDropWords(bodyAt(101), { y: 61 })).toBe('その石は足場の外へ落ちて拾えない。自作の橋なら掘ると来た道が切れる');
    expect(fallenDropWords(bodyAt(101), { y: 96 })).toContain('足場の外へ落ちて');
  });
  it('nearer than that, or no body: nothing is added', () => {
    expect(fallenDropWords(bodyAt(101), { y: 97 })).toBe('');
    expect(fallenDropWords(bodyAt(101), { y: 100 })).toBe('');
    expect(fallenDropWords({}, { y: 61 })).toBe('');
  });
});
