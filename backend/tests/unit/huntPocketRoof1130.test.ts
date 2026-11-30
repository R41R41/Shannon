import { afterEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { endermanRoofSites } from '../../src/services/minebot/utils/huntEndermanCamp.js';
import { roofWayWords } from '../../src/services/minebot/utils/primitives/fight.js';
import { runProbe } from '../../src/services/minebot/instantSkills/probe.js';

// 11/30 (run 8a, fifth try): the roof sites were read round a hollow that an enderman cannot walk into, and an angry one outside it was said to have "no way" from the time alone.
// Made-up world: a plain whose top is at y 63 (feet at 64) with a square pit 15 wide and 4 deep cut into it, the body on its floor (feet at y 60).
afterEach(() => { vi.useRealTimers(); });

const PIT = 7;
const inPit = (x: number, z: number) => Math.abs(x) <= PIT && Math.abs(z) <= PIT;
/** The plain's own block is a nether wart block (a tree top: a site on it loses 5 points), so that the sites of the pit rank above the plain's until the count puts them back. */
function body(entities: any[], options: { plain?: string; unloaded?: (x: number, y: number, z: number) => boolean } = {}) {
  const plain = options.plain ?? 'warped_wart_block';
  const all: Record<number, any> = {};
  for (const e of entities) all[e.id] = e;
  return {
    entity: { id: 99, position: new Vec3(0.5, 60, 0.5) }, entities: all, registry: {},
    blockAt: (p: Vec3) => {
      if (options.unloaded?.(p.x, p.y, p.z)) return null;
      const name = inPit(p.x, p.z) ? (p.y <= 59 ? 'stone' : 'air') : (p.y <= 63 ? plain : 'air');
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] };
    },
  };
}
const enderman = (id: number, x: number, y: number, z: number) => ({ id, name: 'enderman', position: new Vec3(x, y, z), isValid: true });
const inside = (s: { cell: { x: number; z: number } }) => inPit(s.cell.x, s.cell.z);

describe('roof sites an enderman cannot walk to are read after the others', () => {
  it('the enderman is outside the pit: the sites in it come after the plain\'s, it says the enderman cannot walk to it, and none is left out', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const bot = body([enderman(1, 40.5, 64, 0.5)]);
    const { sites } = endermanRoofSites(bot, 24, 400);
    expect(sites.length).toBeGreaterThan(5);
    const pit = sites.filter(inside), plain = sites.filter(s => !inside(s));
    expect(pit.length).toBeGreaterThan(0);
    expect(plain.length).toBeGreaterThan(0);
    // the plain's first, then the pit's: the order inside each stays the read's
    expect(sites.slice(0, plain.length).every(s => !inside(s))).toBe(true);
    expect(pit.every(s => s.walk && s.walk.comers === 0 && s.walk.of === 1)).toBe(true);
    expect(plain.every(s => !s.walk)).toBe(true);
  });

  it('one of the endermen stands in the pit: its sites keep the place the read gave them (and say how many can come)', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const bot = body([enderman(1, 40.5, 64, 0.5), enderman(2, 6.5, 60, 6.5)]);
    const { sites } = endermanRoofSites(bot, 24, 400);
    const pit = sites.filter(inside);
    expect(pit.length).toBeGreaterThan(0);
    expect(inside(sites[0])).toBe(true);
    // the first few are counted (the others keep their place as the read gave it)
    expect(pit.some(s => s.walk?.comers === 1 && s.walk.of === 2)).toBe(true);
    expect(pit.every(s => !s.walk || s.walk.comers === 1)).toBe(true);
  });

  it('no enderman about: nothing is counted, nothing is said, the sites are as the read gave them', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { sites } = endermanRoofSites(body([]), 24, 400);
    expect(sites.length).toBeGreaterThan(5);
    expect(sites.every(s => s.walk === undefined)).toBe(true);
    expect(inside(sites[0])).toBe(true);
  });

  it('cells beside the pit that are not loaded: the count is not made whole, no enderman is ruled out, the order is the read\'s', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const bot = body([enderman(1, 40.5, 64, 0.5)], { unloaded: (x, y) => x === PIT + 1 && y >= 60 && y <= 63 });
    const { sites } = endermanRoofSites(bot, 24, 400);
    expect(sites.filter(inside).every(s => s.walk === undefined)).toBe(true);
    expect(inside(sites[0])).toBe(true);
  });
});

describe('probe kind=roofsite says it', () => {
  // The plain round the pit is magma (no roof is laid on it): the only sites are the pit's.
  const magmaBot = (entities: any[]) => body(entities, { plain: 'magma_block' });

  it('no site can be walked to: said in the listing, with the size of the floor the body cannot walk out of and how a go gets out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const out = await runProbe(magmaBot([enderman(1, 40.5, 64, 0.5)]), { kind: 'roofsite', radius: 24 });
    const report = JSON.parse(out.result);
    expect(report.sites.length).toBeGreaterThan(0);
    expect(report.text).toContain('見えているエンダーマンは、ここまで歩いて来られない');
    expect(report.text).toContain('来られるのは 0/1 体');
    expect(report.text).toContain('歩いて行ける床が');
    expect(report.text).toContain('歩いてはここから出られない');
    expect(report.text).toContain('maxDig');
    expect(report.text).not.toMatch(/\(-?\d+,\s*-?\d+,\s*-?\d+\)\s*が/u);
  });

  it('some can come: the count is told, and the pit is not called a trap', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const out = await runProbe(magmaBot([enderman(1, 40.5, 64, 0.5), enderman(2, 6.5, 60, 6.5)]), { kind: 'roofsite', radius: 24 });
    const text = JSON.parse(out.result).text as string;
    expect(text).toContain('歩いて来られるのは 1/2 体');
    expect(text).not.toContain('ここまで歩いて来られない');
    expect(text).not.toContain('歩いてはここから出られない');
  });
});

describe('what the head is told of an angry enderman that stands off', () => {
  const roof = (entities: any[] = [], unloaded?: (x: number, y: number, z: number) => boolean) => body(entities, { unloaded, plain: 'magma_block' });

  it('the ground an enderman walks to the roof from was counted whole and it is not on it: no way, and said so', () => {
    expect(roofWayWords(roof(), { x: 30, y: 64, z: 0 })).toBe('屋根まで歩いて来られる道が無い');
  });

  it('it is on that ground: there is a way, the words say it does not come though', () => {
    expect(roofWayWords(roof(), { x: 6, y: 60, z: 6 })).toBe('屋根まで歩いて来られる道はあるのに近づかない');
  });

  it('the ground goes on (a plain), so nothing is known of this one: not known', () => {
    const plain = body([], { plain: 'stone' });
    plain.entity.position = new Vec3(0.5, 64, 0.5);
    plain.blockAt = (p: Vec3) => { const name = p.y <= 63 ? 'stone' : 'air'; return { name, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }; };
    expect(roofWayWords(plain, { x: 30, y: 64, z: 0 })).toBe('屋根まで歩いて来られる道は確かめられなかった');
  });

  it('cells beside the ground that are not loaded: not known (it was always "no way" before)', () => {
    expect(roofWayWords(roof([], (x, y) => x === PIT + 1 && y >= 60 && y <= 63), { x: 30, y: 64, z: 0 })).toBe('屋根まで歩いて来られる道は確かめられなかった');
  });

  it('the old words are gone from the head\'s line', () => {
    for (const cell of [{ x: 30, y: 64, z: 0 }, { x: 6, y: 60, z: 6 }]) expect(roofWayWords(roof(), cell)).not.toContain('歩ける道が無い');
  });
});
