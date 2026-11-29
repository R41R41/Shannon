import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gatherSealBlocks, GATHER_MS, isWetHeavy, prefers, waterCount, WET_HEAVY } from '../../src/services/minebot/utils/primitives/mineWet.js';

// mine: the water round an ore is counted before the cell is chosen (REPORT chapter 10, G). The scene is the stone and water round the 11/29 16:24 hole (the iron there was dug beside a cave
// of 179 water sources; the hole filled and the body stood in water for 150 s), moved to small numbers: fixtures/continue/dig/wetCave1130.json, layers[dy][dz + 8][dx + 6].
const scene = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/continue/dig/wetCave1130.json', import.meta.url)), 'utf8')) as { layers: Record<string, string[]> };
const at = (x: number, y: number, z: number) => scene.layers[String(y)]?.[z + 8]?.[x + 6];
const isWater = (cell: { x: number; y: number; z: number }) => at(cell.x, cell.y, cell.z) === '~';
const count = (x: number, y: number, z: number) => waterCount(isWater, { x, y, z });

describe('mine: how wet the ore is', () => {
  it('the coal beside the water cave is wet (the cells the 16:24 vein runs through); the coal two metres off in the dry rock is not', () => {
    for (const [x, y, z] of [[1, 0, -2], [1, 0, -3], [1, 1, -2], [1, 0, -1], [2, 0, -4]]) {
      expect(at(x, y, z), `ore at ${x},${y},${z}`).toBe('o');
      expect(isWetHeavy(count(x, y, z)), `${x},${y},${z} ${JSON.stringify(count(x, y, z))}`).toBe(true);
    }
    for (const [x, y, z] of [[0, 3, 5], [-1, 3, 5], [0, 2, 6], [0, 4, 6]]) {
      expect(at(x, y, z), `ore at ${x},${y},${z}`).toBe('o');
      expect(isWetHeavy(count(x, y, z))).toBe(false);
    }
  });
  it('an ore with two faces on water is wet whatever the box holds; one face with little water round it is not', () => {
    expect(count(1, 0, 1).faces).toBe(2);
    expect(isWetHeavy(count(1, 0, 1))).toBe(true);
    expect(count(2, 0, 0)).toMatchObject({ faces: 1 });
    expect(count(2, 0, 0).around).toBeLessThan(WET_HEAVY);
    expect(isWetHeavy(count(2, 0, 0))).toBe(false);
  });
  it('the count of a cell by itself: 0 for a cell far from water; the cell itself is not counted', () => {
    expect(count(0, 3, 6)).toEqual({ around: 0, faces: 0 });
    expect(waterCount(() => true, { x: 0, y: 0, z: 0 })).toEqual({ around: 124, faces: 6 });
  });
});

describe('mine: which ore is taken first', () => {
  const dry = (near: boolean, dist: number) => ({ near, dist, heavy: false });
  const wet = (near: boolean, dist: number) => ({ near, dist, heavy: true });
  it('a dry ore before a wet one, however far; then the hand\'s own order (within reach first, then the nearer)', () => {
    expect(prefers(dry(false, 20), wet(true, 1))).toBe(true);
    expect(prefers(wet(true, 1), dry(false, 20))).toBe(false);
    expect(prefers(dry(true, 5), dry(false, 1))).toBe(true);
    expect(prefers(dry(true, 3), dry(true, 5))).toBe(true);
    expect(prefers(wet(true, 3), wet(true, 5))).toBe(true);
    expect(prefers(wet(false, 3), null)).toBe(true);
  });
  it('the 16:24 cells: of the wet vein next to the cave and the dry coal 5 away, the dry one is picked; only the wet ones left, the nearest of them', () => {
    const cells = [[1, 0, -2], [1, 0, -3], [0, 3, 5], [0, 2, 6]] as const;
    const rank = (list: ReadonlyArray<readonly [number, number, number]>) => {
      let pick: { near: boolean; dist: number; heavy: boolean; cell: readonly [number, number, number] } | null = null;
      for (const cell of list) {
        const candidate = { near: false, dist: Math.hypot(cell[0], cell[1] - 1, cell[2]), heavy: isWetHeavy(count(...cell)), cell };
        if (prefers(candidate, pick)) pick = candidate;
      }
      return pick!;
    };
    expect(rank(cells).heavy).toBe(false);
    const wetOnly = rank([cells[0], cells[1]]);
    expect(wetOnly.heavy).toBe(true);
    expect(wetOnly.cell).toEqual([1, 0, -2]);
  });
});

describe('mine: the blocks to seal a wet ore with come from natural rock only', () => {
  const botOf = (name: string) => ({
    entity: { position: { x: 0.5, y: 64, z: 0.5, offset(dx: number, dy: number, dz: number) { return { x: 0.5 + dx, y: 64 + dy, z: 0.5 + dz }; } }, height: 1.8 },
    inventory: { items: () => [] as unknown[] },
    blockAt: (cell: { x: number; y: number; z: number }) => (cell.y >= 63 && cell.y <= 67 ? { name, boundingBox: 'block', position: cell } : { name: 'air', boundingBox: 'empty', position: cell }),
  });
  const ctxOf = (bot: unknown) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'north', base: { x: 0, y: 64, z: 0 } }) as never;
  it.each(['cobblestone', 'cobbled_deepslate', 'oak_planks', 'stone_bricks', 'glass'])('a wall of %s (a house) gives none', async name => {
    const out = await gatherSealBlocks(ctxOf(botOf(name)), { x: 0, y: 64, z: 0 });
    expect(out.dug).toBe(0);
  });
  it('the time it may take is the one given (GATHER_MS in all, over the whole mine); none left, none taken', async () => {
    expect(GATHER_MS).toBe(8000);
    const out = await gatherSealBlocks(ctxOf(botOf('stone')), { x: 0, y: 64, z: 0 }, { ms: 0 });
    expect(out.dug).toBe(0);
    const none = await gatherSealBlocks(ctxOf(botOf('stone')), { x: 0, y: 64, z: 0 }, { max: 0 });
    expect(none.dug).toBe(0);
  });
});
