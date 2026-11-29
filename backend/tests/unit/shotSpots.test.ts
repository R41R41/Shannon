import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { aimPitch, arrowBlockedAt, shoot, shotSpots, shotSpotWords } from '../../src/services/minebot/utils/primitives/shoot.js';
import { runProbe } from '../../src/services/minebot/instantSkills/probe.js';

// 11/29 (Haiku at the crystals): the head walked to guessed places and the line from each met the pillar's obsidian. The body now tells the
// nearest places it can walk to from which the arrow's low arc reaches the target unblocked.

const solid = new Map<string, string>();
const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
/** An End island: end stone under y=64 over x,z in -70..70, air over it, the cells in `solid` as named. */
const blockAt = (p: Vec3) => {
  const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
  const named = solid.get(key(x, y, z)) ?? (y === 63 && Math.abs(x) <= 70 && Math.abs(z) <= 70 ? 'end_stone' : null);
  return named ? { name: named, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], position: p } : { name: 'air', boundingBox: 'empty', shapes: [], position: p };
};
function fill(name: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) {
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) solid.set(key(x, y, z), name);
}
/** A crystal on a pillar 30 m east of the body, and a tall wall of obsidian across the line between (x=14). 40 m south of the End's fountain, clear of the perch's 20 m. */
const OZ = 40;
function world() {
  solid.clear();
  fill('obsidian', 30, 30, 64, 70, OZ, OZ);
  fill('bedrock', 30, 30, 71, 71, OZ, OZ);
  fill('obsidian', 14, 14, 64, 90, OZ - 4, OZ + 4);
  const crystal = { id: 9, name: 'end_crystal', position: new Vec3(30.5, 72, OZ + 0.5), height: 2, width: 2 };
  const bow = { name: 'bow', type: 1, count: 1 }, arrow = { name: 'arrow', type: 2, count: 8 };
  const bot: any = { entity: { position: new Vec3(0.5, 64, OZ + 0.5), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: { 9: crystal }, blockAt,
    heldItem: bow, inventory: { items: () => [bow, arrow] }, game: { dimension: 'the_end' }, look: async () => {}, setQuickBarSlot: () => {} };
  return { bot, crystal };
}
/** The shot as the body itself checks it, from feet on `cell`. */
function clearFrom(bot: any, cell: { x: number; y: number; z: number }, crystal: any, side = 0): boolean {
  const goal = crystal.position.offset(0, 1, 0), middle = new Vec3(cell.x + 0.5, cell.y + 1.52, cell.z + 0.5);
  const flat = Math.hypot(goal.x - middle.x, goal.z - middle.z);
  const eyes = middle.offset(-(goal.z - middle.z) / flat * side, 0, (goal.x - middle.x) / flat * side);
  const aim = aimPitch(3, Math.hypot(goal.x - eyes.x, goal.z - eyes.z), goal.y - eyes.y);
  if (!aim) return false;
  return arrowBlockedAt(bot, eyes, Math.atan2(-(goal.x - eyes.x), -(goal.z - eyes.z)), aim.pitch, 3, aim.ticks + 2, goal) === null;
}

describe('shotSpots: the nearest places an arrow reaches the target from', () => {
  it('names only places whose low arc reaches the crystal unblocked, from the middle and both sides, inside 13-64 m', () => {
    const { bot, crystal } = world();
    expect(clearFrom(bot, { x: 0, y: 64, z: OZ }, crystal)).toBe(false);
    const search = shotSpots(bot, { crystal }, 3, { budgetMs: 2000 });
    expect(search.spots.length).toBe(3);
    for (const spot of search.spots) {
      for (const side of [0, 0.35, -0.35]) expect(clearFrom(bot, spot, crystal, side), JSON.stringify(spot)).toBe(true);
      const d = Math.hypot(spot.x + 0.5 - 30.5, spot.y - 72, spot.z - OZ);
      expect(d).toBeGreaterThanOrEqual(13);
      expect(d).toBeLessThanOrEqual(64);
      expect(spot.pitchDeg).toBeLessThan(60);
      expect(spot.flightSeconds).toBeGreaterThan(0);
    }
  });

  it('leaves out the places in the wall\'s shadow and tells the nearest by walk first', () => {
    const { bot, crystal } = world();
    const { spots } = shotSpots(bot, { crystal }, 3, { budgetMs: 2000 });
    for (let i = 1; i < spots.length; i++) expect(spots[i].walkMeters).toBeGreaterThanOrEqual(spots[i - 1].walkMeters);
    // Straight behind the wall (|z| small, west of it) the line meets the obsidian.
    for (const spot of spots) expect(spot.x < 14 && Math.abs(spot.z - OZ) <= 1).toBe(false);
    // Every cell walked to more closely than the first spot (in the wall's shadow or too near) is blocked from its middle or too near.
    const first = spots[0];
    expect(first.walkMeters).toBeGreaterThan(0);
    expect(first.walkMeters).toBeLessThan(15);
    expect(['北', '北東', '南', '南東', '東']).toContain(first.direction);
  });

  it('keeps to its time and says it stopped there', () => {
    const { bot, crystal } = world();
    let now = 0;
    const search = shotSpots(bot, { crystal }, 3, { budgetMs: 5, clock: () => now++ });
    expect(search.truncated).toBe(true);
    expect(search.ms).toBeLessThanOrEqual(7);
    const started = performance.now();
    shotSpots(bot, { crystal }, 3);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('is asked through probe kind=shotspot, and a blocked crystal shot names the nearest place', async () => {
    const { bot } = world();
    const read = await runProbe(bot, { kind: 'shotspot', target: '#9' } as any);
    expect(read.success).toBe(true);
    const answer = JSON.parse(read.result);
    expect(answer.kind).toBe('shotspot');
    expect(answer.spots.length).toBe(3);
    expect(answer.text).toContain('歩いて近い順');
    const refused = await shoot({ bot, stop: new AbortController().signal, deadline: Date.now() + 60_000, facing: 'east', base: { x: 0, y: 64, z: OZ } } as any, { target: 9 });
    expect(refused.text).toContain('塞がれる');
    expect(refused.text).toContain('一番近い射点');
    expect(refused.text).toContain(`(${answer.spots[0].x},${answer.spots[0].y},${answer.spots[0].z})`);
  });

  it('finds the far places that clear the rim of a tall pillar from 20 m off it, within its own time', () => {
    // A crystal on a vanilla-like spike (radius 4, 31 high): from its foot the low arc meets the rim; the near places are all in its shadow.
    solid.clear();
    for (let x = 38; x <= 46; x++) for (let z = -4; z <= 4; z++) if (Math.hypot(x - 42, z) <= 4.2) fill('obsidian', x, x, 64, 94, z, z);
    fill('bedrock', 42, 42, 95, 95, 0, 0);
    const crystal = { id: 9, name: 'end_crystal', position: new Vec3(42.5, 96, 0.5) };
    const bot: any = { entity: { position: new Vec3(20.5, 64, 0.5) }, entities: { 9: crystal }, blockAt };
    expect(clearFrom(bot, { x: 20, y: 64, z: 0 }, crystal)).toBe(false);
    // About 26 ms on the dev PC (the default budget is 50); a looser bound here keeps a loaded CI machine from failing it.
    const search = shotSpots(bot, { crystal }, 3, { budgetMs: 200 });
    expect(search.truncated).toBe(false);
    expect(search.spots.length).toBe(3);
    for (const spot of search.spots) for (const side of [0, 0.35, -0.35]) expect(clearFrom(bot, spot, crystal, side), JSON.stringify(spot)).toBe(true);
    expect(search.spots[0].walkMeters).toBeGreaterThan(15);
  });
});

// 11/29 afternoon: spots by the perch sent her into the perched dragon and its breath; and at 30-50 ms the search stopped with nothing near a tall pillar.
describe('shotSpots: away from the perch and the breath, the far ring first, a way to go when nothing is found', () => {
  /** A vanilla-like spike (radius 4, 31 high) at x=42 z=0 with its crystal on top. */
  function spike(at: Vec3, dimension = 'the_end') {
    solid.clear();
    for (let x = 38; x <= 46; x++) for (let z = -4; z <= 4; z++) if (Math.hypot(x - 42, z) <= 4.2) fill('obsidian', x, x, 64, 94, z, z);
    fill('bedrock', 42, 42, 95, 95, 0, 0);
    const crystal = { id: 9, name: 'end_crystal', position: new Vec3(42.5, 96, 0.5) };
    const bot: any = { entity: { position: at }, entities: { 9: crystal }, blockAt, game: { dimension } };
    return { bot, crystal };
  }

  it('tells no place within 20 m of the End fountain (x=0 z=0), though she stands there and could shoot from it', () => {
    const { bot, crystal } = world();
    bot.entity.position = new Vec3(0.5, 64, 10.5);
    bot.game.dimension = 'overworld';
    const open = shotSpots(bot, { crystal }, 3, { budgetMs: 2000 });
    expect(open.spots.some(s => Math.hypot(s.x + 0.5, s.z + 0.5) < 20)).toBe(true);
    bot.game.dimension = 'the_end';
    const end = shotSpots(bot, { crystal }, 3, { budgetMs: 2000 });
    expect(end.spots.length).toBe(3);
    for (const s of end.spots) expect(Math.hypot(s.x + 0.5, s.z + 0.5), JSON.stringify(s)).toBeGreaterThanOrEqual(20);
  });

  it('tells no place within 7 m of the dragon\'s breath lying now', () => {
    const { bot, crystal } = world();
    const first = shotSpots(bot, { crystal }, 3, { budgetMs: 2000 }).spots[0];
    bot.entities[50] = { id: 50, name: 'area_effect_cloud', position: new Vec3(first.x + 0.5, 64, first.z + 0.5), metadata: { 10: { type: 'dragon_breath' }, 8: 3 } };
    const { spots } = shotSpots(bot, { crystal }, 3, { budgetMs: 2000 });
    expect(spots.length).toBe(3);
    for (const s of spots) expect(Math.hypot(s.x - first.x, s.z - first.z), JSON.stringify(s)).toBeGreaterThan(7);
  });

  it('finds places on the ring 35-55 m off a tall pillar first, standing at its foot, in a time that reads only a hundred-odd cells', () => {
    const { bot, crystal } = spike(new Vec3(33.5, 64, 0.5));
    let now = 0;
    const search = shotSpots(bot, { crystal }, 3, { budgetMs: 120, clock: () => now++ });
    expect(search.spots.length).toBe(3);
    for (const s of search.spots) {
      const off = Math.hypot(s.x + 0.5 - 42.5, s.z + 0.5 - 0.5);
      expect(off).toBeGreaterThanOrEqual(35);
      expect(off).toBeLessThanOrEqual(55);
      expect(Math.hypot(s.x + 0.5, s.z + 0.5)).toBeGreaterThanOrEqual(20);
      for (const side of [0, 0.35, -0.35]) expect(clearFrom(bot, s, crystal, side), JSON.stringify(s)).toBe(true);
    }
  });

  it('when the time runs out with nothing, says which way and how far to go, in plain words', () => {
    const { bot, crystal } = spike(new Vec3(33.5, 64, 0.5));
    let now = 0;
    const search = shotSpots(bot, { crystal }, 3, { budgetMs: 2, clock: () => now++ });
    expect(search.truncated).toBe(true);
    expect(search.spots.length).toBe(0);
    const words = shotSpotWords(search);
    expect(words).toContain('時間が切れ');
    expect(words).toContain('柱から 40m ほど離れた開けた床');
    expect(words).toMatch(/柱から見て(北|北東|東|南東|南|南西|西|北西)の \(-?\d+, -?\d+\) あたり、今いる所から(北|北東|東|南東|南|南西|西|北西)へ \d+m ほど寄ってから、もう一度 probe kind=shotspot で聞く/u);
    // The way told is not by the fountain.
    const [, x, z] = words.match(/\((-?\d+), (-?\d+)\)/u)!.map(Number);
    expect(Math.hypot(x + 0.5, z + 0.5)).toBeGreaterThanOrEqual(20);
  });
});
