import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { countPocket, POCKET_MAX_MS } from '../../src/services/minebot/utils/walkPocket.js';
import { diagonalStepsFrom, walkStepsFrom } from '../../src/services/minebot/utils/probeTools.js';
import { keepOutOfPockets } from '../../src/services/minebot/utils/huntEndermanMove.js';
import type { BlockReader, Cell, MapBlock } from '../../src/services/minebot/utils/localMap.js';

// 11/30 fix 8 (C3): the count of the floor a body can walk on ('out') takes the diagonal steps of the route search too (mineflayer-pathfinder getMoveDiagonal: across on the level, up one, down one),
// and probe path's search and the rim retreat's search do not (they call walkStepsFrom with no option, as before). In the 7th run five of the six places counted "closed" had a way out that was only a diagonal step.
// Made-up worlds only. The body stands on a platform at (0,64,0) (the ground's top is y 63) with a "cross" of deep holes round it (arms of 5 cells, wider than the safe parkour), so that no four-way step
// leaves it; the cells across the corners are the plain, and the plain goes on (so 'open' is the limit of cells).
const STONE: MapBlock = { name: 'stone', solid: true };
const AIR: MapBlock = { name: 'air', solid: false };
const WATER: MapBlock = { name: 'water', solid: false, level: 0 };
type Kind = 'flat' | 'up' | 'down';
interface World { reader: BlockReader; blocks: Map<string, MapBlock> }
const k = (x: number, y: number, z: number) => `${x},${y},${z}`;
/** `kind`: where the cells across the corners lie: on the level of the platform, one above it ('up') or one below it ('down'). `cross`: holes on the four sides (else the whole ring of 5 cells is a hole: nothing at all to walk to). */
function world(kind: Kind, options: { cross?: boolean; extra?: Record<string, MapBlock> } = {}): World {
  const cross = options.cross ?? true;
  const blocks = new Map<string, MapBlock>(Object.entries(options.extra ?? {}));
  const top = (x: number, z: number): number => {
    if (x === 0 && z === 0) return 63;
    const hole = cross ? (z === 0 && Math.abs(x) <= 5) || (x === 0 && Math.abs(z) <= 5) : Math.abs(x) <= 5 && Math.abs(z) <= 5;
    if (hole) return 40;
    return kind === 'up' ? 64 : kind === 'down' ? 62 : 63;
  };
  const reader: BlockReader = (x, y, z) => blocks.get(k(x, y, z)) ?? (y <= top(x, z) ? STONE : AIR);
  return { reader, blocks };
}
const F: Cell = { x: 0, y: 64, z: 0 };
const stepsOf = (read: BlockReader, diagonal: boolean): string[] => { const out: string[] = []; walkStepsFrom(read, F, (x, y, z) => out.push(k(x, y, z)), diagonal ? { diagonal: true } : {}); return out; };
const out = (read: BlockReader) => countPocket(read, [F], { way: 'out' });

describe('C3: the diagonal steps of the route search are counted by the pocket count (way out), and by nothing else', () => {
  for (const kind of ['flat', 'up', 'down'] as const) {
    it(`${kind}: a floor whose only way out is a diagonal step ${kind === 'flat' ? 'across on the level' : kind === 'up' ? 'up one' : 'down one'} is open (before: closed, 1 cell)`, () => {
      const { reader } = world(kind);
      expect(stepsOf(reader, false)).toEqual([]);                       // four-way: no step (the count's old answer: closed)
      expect(stepsOf(reader, true).length).toBeGreaterThan(0);
      const pocket = out(reader);
      expect(pocket.state).toBe('open');
      expect(pocket.cells).toBeGreaterThan(1);
    });
  }

  it('a floor really shut in (the ring all hole) stays closed with its one cell', () => {
    for (const kind of ['flat', 'up', 'down'] as const) {
      const { reader } = world(kind, { cross: false });
      const pocket = out(reader);
      expect(pocket.state).toBe('closed');
      expect(pocket.cells).toBe(1);
    }
  });

  it('the diagonal step is not made past a corner shut on both sides (a wall on each of the two cells beside the way)', () => {
    const extra: Record<string, MapBlock> = {};
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const y of [64, 65, 66]) extra[k(x, y, z)] = STONE;
    const { reader } = world('flat', { extra });
    expect(stepsOf(reader, true)).toEqual([]);
    expect(out(reader).state).toBe('closed');
  });

  it('one of the two sides open is enough (feet and head), the other shut: the step is made', () => {
    const extra: Record<string, MapBlock> = {};
    for (const y of [64, 65, 66]) extra[k(0, y, 1)] = STONE;          // the cell (0,1) is shut; the cells (1,0) and (-1,0) are the hole's open air
    const { reader } = world('flat', { extra });
    const steps = stepsOf(reader, true);
    expect(steps).toContain(k(1, 64, 1));
    expect(steps).toContain(k(-1, 64, 1));
  });

  it('a climb diagonally up is not made when the head has no room (a block two above the feet)', () => {
    const { reader } = world('up', { extra: { [k(0, 66, 0)]: STONE } });
    expect(stepsOf(reader, true)).toEqual([]);
    expect(out(reader).state).toBe('closed');
  });

  it('a flat diagonal into water is not counted (the body\'s own diagonalInWater)', () => {
    const extra: Record<string, MapBlock> = {};
    for (const [x, z] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) { extra[k(x, 64, z)] = WATER; extra[k(x, 65, z)] = WATER; }
    const { reader } = world('flat', { extra });
    expect(stepsOf(reader, true)).toEqual([]);
    expect(out(reader).state).toBe('closed');
  });

  it('probe path\'s search and the rim retreat call walkStepsFrom with no option: four-way, as before; diagonalStepsFrom is its own function', () => {
    const { reader } = world('flat');
    const four = stepsOf(reader, false);
    const diag: string[] = [];
    diagonalStepsFrom(reader, F, (x, y, z) => diag.push(k(x, y, z)));
    expect(four).toEqual([]);
    expect(diag.length).toBeGreaterThan(0);
    expect(stepsOf(reader, true)).toEqual(diag);
  });

  it('the count of a place of 800 cells and more stays within its time (the cost of the diagonal steps)', () => {
    const plain: BlockReader = (x, y, z) => (y <= 63 ? STONE : AIR);
    const began = performance.now();
    const pocket = countPocket(plain, [F], { way: 'out' });
    const ms = performance.now() - began;
    expect(pocket.state).toBe('open');
    expect(ms).toBeLessThan(POCKET_MAX_MS);
    // before/after, the same plain: the steps of 800 cells read four-way and with the diagonals (the count adds to the first the second's reads)
    const time = (diagonal: boolean): number => {
      const t0 = performance.now();
      for (let i = 0; i < 800; i++) walkStepsFrom(plain, { x: i % 28, y: 64, z: Math.floor(i / 28) }, () => undefined, diagonal ? { diagonal: true } : {});
      return performance.now() - t0;
    };
    time(false); time(true);
    console.log(`C3-TIME count of ${pocket.cells} cells (open, plain) ${ms.toFixed(1)} ms; steps of 800 cells four-way ${time(false).toFixed(1)} ms, with diagonals ${time(true).toFixed(1)} ms`);
  });
});

describe('C3: keepOutOfPockets does not refuse a drop into a place that can be left by a diagonal step', () => {
  const bot = (read: BlockReader, feet: Cell) => ({
    entity: { id: 1, position: new Vec3(feet.x + 0.5, feet.y, feet.z + 0.5), onGround: true },
    game: { dimension: 'minecraft:the_nether' }, entities: {} as Record<number, any>,
    blockAt: (p: Vec3) => { const at = p.floored(), block = read(at.x, at.y, at.z); return block ? { name: block.name, boundingBox: block.solid ? 'block' : 'empty', position: at } : null; },
  }) as any;
  // the route's last step is a drop of one (from 65 to 64): the landing is the platform
  const dropRoute = [new Vec3(0, 65, -1), new Vec3(0, 64, 0)];
  const goalFar = { isEnd: (node: { x: number; y: number; z: number }) => Math.hypot(node.x - 90, node.y - 64, node.z) <= 8 };
  const movementsOf = (moves: Vec3[]) => ({ getNeighbors: () => moves });

  it('the platform with a diagonal way out: counted, open, nothing refused', () => {
    const { reader } = world('flat');
    const movements = movementsOf([new Vec3(0, 64, 0)]);
    const { said, check } = keepOutOfPockets(movements, bot(reader, { x: 10, y: 64, z: 0 }), goalFar);
    expect(check(dropRoute)).toBe(false);
    expect(said).toMatchObject({ counted: 1, replans: 0, refused: 0 });
    expect(movements.getNeighbors().length).toBe(1);
  });

  it('the platform really shut in (the ring all hole): the drop onto it is refused, as before', () => {
    const { reader } = world('flat', { cross: false });
    const movements = movementsOf([new Vec3(0, 64, 0)]);
    const { said, check } = keepOutOfPockets(movements, bot(reader, { x: 10, y: 64, z: 0 }), goalFar);
    expect(check(dropRoute)).toBe(true);
    expect(said).toMatchObject({ counted: 1, replans: 1 });
  });
});
