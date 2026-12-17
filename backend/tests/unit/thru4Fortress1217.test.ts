import { describe, expect, it } from 'vitest';
import { summarizeScan, isRuinedPortalMark } from '../../src/services/minebot/utils/worldScan.js';
import { stockFacts } from '../../src/services/minebot/utils/stockFacts.js';

// Thru 3 (12/16): one ruined portal (blackstone bricks beside obsidian) was counted as a bastion, and the region of a real fortress was told "a bastion, no fortress here".
// Thru 2: a bastion that crosses a region's edge put its end marks in the next region. All positions below are made up for these tests.
const reads = { pools: [], eyes: 0, wreck: null, spawnerKinds: [] };
const nether = { game: { dimension: 'the_nether' } } as any;
const hit = (x: number, z: number, name: string, centre = { x: 100, z: 100 }) => ({ x, y: 70, z, name, distance: Math.hypot(x - centre.x, z - centre.z) });
const scanOf = (found: Record<string, { count: number; hits: any[] }>) => ({ found: new Map(Object.entries(found)), chunks: 400, reachMetres: 250, ms: 40, longestSliceMs: 3, slices: 4, partial: false, coverage: 1 }) as any;
const BRICK = 'polished_blackstone_bricks';
const centre = { x: 100, y: 70, z: 100 };
const regionRow = (summary: any) => summary.rows.find((line: string) => line.startsWith('ネザーの区画'))!;

describe('a ruined portal is not a bastion', () => {
  // A portal frame of obsidian with a few blackstone bricks beside it, in an otherwise empty world.
  const portalWorld = (x: number, y: number, z: number) => (x >= 150 && x <= 154 && y >= 68 && y <= 72 && z === 160) ? { name: 'obsidian', solid: true } : { name: 'air', solid: false };
  it('a small cluster of bricks beside obsidian is left out of the bastion count and of the region answer', () => {
    const bricks = [hit(152, 162, BRICK), hit(153, 163, BRICK), hit(155, 160, BRICK)];
    expect(isRuinedPortalMark(portalWorld as any, bricks[0])).toBe(true);
    const summary = summarizeScan(nether, scanOf({ bastion: { count: 12, hits: bricks } }), centre, portalWorld as any, reads as any);
    expect(summary.text).not.toContain('砦の遺跡');
    expect(regionRow(summary)).toMatch(/は未確認/u);
    expect(regionRow(summary)).not.toMatch(/砦（/u);
  });
  it('the same marks with nothing beside them are a bastion; a large count is a bastion even beside obsidian', () => {
    const bricks = [hit(152, 262, BRICK), hit(153, 263, BRICK), hit(155, 260, BRICK)];
    const open = () => ({ name: 'air', solid: false });
    const bastion = summarizeScan(nether, scanOf({ bastion: { count: 12, hits: bricks } }), centre, open as any, reads as any);
    expect(regionRow(bastion)).toMatch(/は砦（この区画に要塞は無い）/u);
    const big = summarizeScan(nether, scanOf({ bastion: { count: 120, hits: bricks } }), centre, portalWorld as any, reads as any);
    expect(regionRow(big)).toMatch(/は砦（この区画に要塞は無い）/u);
  });
  it('a real fortress region stays a fortress when a ruined portal stands in it (thru 3)', () => {
    const summary = summarizeScan(nether, scanOf({
      fortress: { count: 30, hits: [hit(300, 300, 'nether_bricks')] },
      bastion: { count: 12, hits: [hit(152, 162, BRICK), hit(153, 163, BRICK)] },
    }), centre, portalWorld as any, reads as any);
    expect(regionRow(summary)).toMatch(/今の区画 .* は要塞/u);
  });
});

describe('a bastion mark near the region edge is not a firm answer', () => {
  const open = () => null;
  it('marks only within 60 m of the edge: not "no fortress here" but "not yet known", with the sentence in the summary', () => {
    // Region 0,0 spans 0..431; a mark 30 m from the west edge could be the end of the next region\'s bastion.
    const summary = summarizeScan(nether, scanOf({ bastion: { count: 40, hits: [hit(30, 200, BRICK), hit(35, 210, BRICK)] } }), centre, open as any, reads as any);
    expect(regionRow(summary)).toMatch(/今の区画 .* は未確認（砦の印が境に近い/u);
    expect(regionRow(summary)).not.toMatch(/この区画に要塞は無い/u);
    expect(summary.text).toContain('隣の区画の砦の端かもしれないので、この区画はまだ分からない');
  });
  it('one mark well inside the region makes it a bastion again', () => {
    const summary = summarizeScan(nether, scanOf({ bastion: { count: 40, hits: [hit(30, 200, BRICK), hit(250, 200, BRICK)] } }), centre, open as any, reads as any);
    expect(regionRow(summary)).toMatch(/は砦（この区画に要塞は無い）/u);
    expect(summary.text).not.toContain('まだ分からない');
  });
});

describe('the eight regions round the body', () => {
  const open = () => null;
  it('lists them nearest first, with the answer and the way and distance to the nearest edge', () => {
    // Body near the north-west corner of region 0,0: the nearest neighbours are north, west and north-west.
    const here = { x: 40, y: 70, z: 50 };
    const summary = summarizeScan(nether, scanOf({ fortress: { count: 20, hits: [hit(-200, 200, 'nether_bricks', here)] } }), here, open as any, reads as any);
    const first = summary.rows.find((line: string) => line.startsWith('ネザーの隣の区画（近い順 1〜4）'))!;
    const second = summary.rows.find((line: string) => line.startsWith('ネザーの隣の区画（近い順 5〜8）'))!;
    expect(first.split('、')).toHaveLength(4);
    expect(second.split('、')).toHaveLength(4);
    expect(first).toContain('北の区画：未確認・北 51m');
    expect(first).toContain('西の区画：要塞・西 41m');
    expect(first).toMatch(/北西の区画：未確認・北西 6\dm/u);
    expect(first.indexOf('西の区画')).toBeLessThan(first.indexOf('北の区画'));
    expect(first.length).toBeLessThanOrEqual(120);
    expect(second.length).toBeLessThanOrEqual(120);
    const rest = `${first}${second}`;
    for (const name of ['北東', '東', '南東', '南', '南西']) expect(rest).toContain(`${name}の区画`);
  });
  it('the Overworld has none', () => {
    const summary = summarizeScan({ game: { dimension: 'overworld' } } as any, scanOf({}), centre, open as any, reads as any);
    expect(summary.rows.some((line: string) => line.includes('隣の区画'))).toBe(false);
  });
});

describe('the spare pickaxe line names the next hand when wood is what is short', () => {
  const stone = [{ name: 'cobblestone', count: 5 }];
  it('says to take a log next time past trees when sticks, planks and logs are all missing', () => {
    const facts = stockFacts([{ name: 'stone_pickaxe', count: 1 } as any, ...stone as any], { tableAtHand: true });
    expect(facts.words).toContain('棒');
    expect(facts.words).toContain('次に木のそばを通る時に原木を取る');
  });
  it('does not say it when it is not wood that is short', () => {
    const facts = stockFacts([{ name: 'stone_pickaxe', count: 1 } as any, { name: 'oak_log', count: 3 } as any], { tableAtHand: true });
    expect(facts.words).not.toContain('次に木のそばを通る時に原木を取る');
  });
});
