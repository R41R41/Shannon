import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { endermanRoofSites, isTreeTopFloor } from '../../src/services/minebot/utils/huntEndermanCamp.js';
import { lowSiteWords } from '../../src/services/minebot/utils/primitives/fight.js';
import { runProbe } from '../../src/services/minebot/instantSkills/probe.js';

// run 10 (11/14, warped forest): the roof sites on fungus caps (wart blocks 6-8 above the nylium) won on openness; 4 minutes, 0 kills. It angered
// one from a cap, then went down into the cap where two stood and died in 7 s. The ground comes first, the floor is told, and the way down is said.
function body(blocks: Record<string, string>, entities: any[], at = new Vec3(0.5, 64, 0.5), ground = 64) {
  const all: Record<number, any> = {};
  for (const e of entities) all[e.id] = e;
  return {
    entity: { id: 1, position: at }, entities: all, registry: {},
    blockAt: (p: Vec3) => {
      const name = blocks[`${p.x},${p.y},${p.z}`] ?? (p.y < ground ? 'warped_nylium' : 'air');
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] };
    },
  };
}
const enderman = (id: number, x: number, y: number, z: number) => ({ id, name: 'enderman', position: new Vec3(x, y, z), isValid: true, height: 2.9, width: 0.6 });
// The sites are read nearest first only until a wall-clock budget (ROOF_SITES_BUDGET_MS, 300 ms); a full run's load spent it before the ground
// cell was reached (11/14). The clock stands still here, so these small worlds are read whole, as they are when the body is not starved.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('roof sites on a tree top (run 10)', () => {
  it('knows the parts of a tree from the ground', () => {
    for (const name of ['warped_wart_block', 'nether_wart_block', 'shroomlight', 'warped_stem', 'crimson_hyphae', 'oak_log', 'oak_leaves', 'minecraft:warped_wart_block']) expect(isTreeTopFloor(name)).toBe(true);
    for (const name of ['warped_nylium', 'crimson_nylium', 'netherrack', 'soul_soil', 'stone', 'grass_block', 'cobblestone']) expect(isTreeTopFloor(name)).toBe(false);
  });

  it('puts the ground before a wart cap that sees one more eye, and tells each floor', async () => {
    // A wart cap 2 high from x=3 east (the run-10 caps were 6-8 high; 2 keeps it within the height rule so only the floor differs). It hides the
    // enderman at x=30 from the nylium west of it; its top sees it and is open all round.
    const cap: Record<string, string> = {};
    for (let x = 3; x <= 14; x++) for (let z = -10; z <= 10; z++) for (let y = 64; y <= 65; y++) cap[`${x},${y},${z}`] = 'warped_wart_block';
    const bot = body(cap, [enderman(9, 30.5, 64, 0.5)]);
    const every = endermanRoofSites(bot, 8, 400).sites;
    const top = every.filter(s => s.treeTop);
    expect(top.length).toBeGreaterThan(0);
    expect(top[0].floor).toBe('warped_wart_block');
    expect(top.some(s => s.seen === 1)).toBe(true);
    expect(every[0].treeTop).toBe(false);
    expect(every[0].floor).toBe('warped_nylium');
    const report = JSON.parse((await runProbe(body(cap, [enderman(9, 30.5, 64, 0.5)]), { kind: 'roofsite', radius: 8 })).result);
    expect(report.sites[0]).toMatchObject({ treeTop: false, floor: 'warped_nylium' });
    expect(report.text).toContain('足元 warped_nylium');
    expect(report.text).not.toContain('木の上');
  });

  // 11/30: a roof on a tree top with no ground walkable round it (the endermen do not climb: the ring they jump to has no floor) is not offered at all.
  it('a tree top with no walkable ground round it is not offered', async () => {
    // Nothing but a 7x7 cap of wart blocks under the feet, in the air.
    const cap: Record<string, string> = {};
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) cap[`${x},69,${z}`] = 'warped_wart_block';
    const bot = body(cap, [], new Vec3(0.5, 70, 0.5), -64);
    const { sites } = endermanRoofSites(bot, 4, 5);
    expect(sites).toHaveLength(0);
    const report = JSON.parse((await runProbe(body(cap, [], new Vec3(0.5, 70, 0.5), -64), { kind: 'roofsite', radius: 4 })).result);
    expect(report.text).not.toContain('足元 warped_wart_block（木の上）');
  });

  // The same rule keeps what is right: a tree top wide enough to walk out to the ring they jump to (a canopy 35 across) is still offered, said to be one.
  it('a wide tree top whose cap walks out to the ring is still offered, said to be one', async () => {
    const cap: Record<string, string> = {};
    for (let x = -17; x <= 17; x++) for (let z = -17; z <= 17; z++) cap[`${x},69,${z}`] = 'warped_wart_block';
    const bot = body(cap, [], new Vec3(0.5, 70, 0.5), -64);
    const { sites } = endermanRoofSites(bot, 4, 5);
    expect(sites.length).toBeGreaterThan(0);
    expect(sites.every(site => site.treeTop && site.floor === 'warped_wart_block')).toBe(true);
    const report = JSON.parse((await runProbe(body(cap, [], new Vec3(0.5, 70, 0.5), -64), { kind: 'roofsite', radius: 4 })).result);
    expect(report.text).toContain('足元 warped_wart_block（木の上）');
  });
});

describe('the way down from an angry one below (run 10)', () => {
  it('names a site on the ground at its level before a cap at that level', () => {
    // The body on a cap at y 70; the enderman on the nylium at y 64; a small cap at x 5..7 whose top (y 65) is within the level read too.
    const blocks: Record<string, string> = {};
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) blocks[`${x},69,${z}`] = 'warped_wart_block';
    for (let x = 5; x <= 7; x++) for (let z = 5; z <= 7; z++) blocks[`${x},64,${z}`] = 'warped_wart_block';
    const bot = body(blocks, [enderman(4, 12.5, 64, 0.5)], new Vec3(0.5, 70, 0.5));
    const words = lowSiteWords(bot, 64);
    expect(words).toMatch(/^相手の高さの屋根の場所 \(-?\d+,64,-?\d+\)/u);
    expect(words).not.toContain('木の上');
  });

  it('with no site at its level, says not to come down beside it and where to put the roof', () => {
    const blocks: Record<string, string> = {};
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) blocks[`${x},69,${z}`] = 'warped_wart_block';
    const bot = body(blocks, [enderman(4, 6.5, 40, 0.5)], new Vec3(0.5, 70, 0.5), -64);
    const words = lowSiteWords(bot, 40);
    expect(words).toBe('屋根は相手から離れた地面（木の上でない所）に作るか、');
  });
});

describe('the way down keeps off an angry one (review of the run-10 fix)', () => {
  it('does not name the ground cell beside two angry ones under her cap', () => {
    // Her cap at y 69 over the nylium; two angry ones stand right under it, beside its centre. The way down named (0,64,0) beside them before.
    const blocks: Record<string, string> = {};
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) blocks[`${x},69,${z}`] = 'warped_wart_block';
    const angry = (id: number, x: number, z: number) => ({ ...enderman(id, x, 64, z), metadata: [] as any[] });
    const bot: any = body(blocks, [angry(4, 0.5, 1.5), angry(5, 1.5, 0.5)], new Vec3(0.5, 70, 0.5));
    const words = lowSiteWords(bot, 64, { x: 0, y: 64, z: 1 });
    const cell = words.match(/^相手の高さの屋根の場所 \((-?\d+),64,(-?\d+)\)/u);
    if (cell) expect(Math.max(Math.abs(Number(cell[1]) - 0), Math.abs(Number(cell[2]) - 1))).toBeGreaterThan(3);
    else expect(words).toBe('屋根は相手から離れた地面（木の上でない所）に作るか、');
  });
});
