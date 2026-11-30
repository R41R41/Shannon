import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { pickEnderman, tallyEndermanFight } from '../../src/services/minebot/utils/primitives/fight.js';
import { pileHeld, PILE_HOLD_MS, refusalWords as refusalWordsOf, unwalkableAmong, REACH_KEEP_MS } from '../../src/services/minebot/utils/huntReach.js';
import { bodyReader } from '../../src/services/minebot/utils/localMap.js';

// 12/1, run 8a, ninth try: what the pick knows before it angers one. Made-up worlds only: a floor at y 63 (feet at 64), the body at the origin under a 3 by 3 cap at feet+2.
const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
type Ground = (x: number, z: number) => boolean;
/** A closed island: a 27 by 13 floor round the body (351 cells), and a second platform far off that no step joins to it. Everything else is void. */
const island: Ground = (x, z) => (Math.abs(z) <= 6 && x >= -13 && x <= 13) || (Math.abs(z) <= 4 && x >= 28 && x <= 36);
const plain: Ground = () => true;
function world(ground: Ground, entities: any[] = [], unloaded: (x: number, y: number, z: number) => boolean = () => false) {
  const all: Record<number, any> = {};
  for (const e of entities) all[e.id] = e;
  return {
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5) }, registry, entities: all, game: { dimension: 'minecraft:the_nether' },
    blockAt: (p: Vec3) => {
      const at = p.floored();
      if (unloaded(at.x, at.y, at.z)) return null;
      const roof = at.y === 66 && Math.abs(at.x) <= 1 && Math.abs(at.z) <= 1;
      const solid = roof || (at.y <= 63 && ground(at.x, at.z));
      const name = solid ? 'stone' : 'air';
      return { name, boundingBox: solid ? 'block' : 'empty', position: at };
    },
  } as any;
}
const enderman = (id: number, x: number, z = 0.5, angry = false, y = 64) => ({ id, name: 'enderman', position: new Vec3(x, y, z), isValid: true, metadata: [0, null, angry, false] });

describe('the pick leaves out one that cannot walk to the roof, only when the ground was counted whole', () => {
  it('a closed island: the one on the far platform is not angered, the one on the island is', () => {
    expect(pickEnderman(world(island, [enderman(1, 13.5), enderman(2, 32.5)]))?.id).toBe(1);
    // Nearer to the body than the island one, and still the one that cannot come: the island's is taken.
    expect(pickEnderman(world(island, [enderman(3, 30.5), enderman(4, 13.5, 3.5)]))?.id).toBe(4);
  });

  it('nobody left that can come: the pick takes nobody and says why (so the plain nearest search does not anger one)', () => {
    const bot = world(island, [enderman(2, 32.5), enderman(5, 34.5, 2.5)]);
    expect(pickEnderman(bot)).toBeNull();
    expect(refusalWordsOf(bot)).toContain('歩いて来られる道が無い');
  });

  it('open ground (the count passes its limit): nobody is left out, as before', () => {
    const bot = world(plain, [enderman(2, 32.5), enderman(5, 34.5, 2.5)]);
    expect(pickEnderman(bot)).not.toBeNull();
    expect(refusalWordsOf(bot)).toBeNull();
  });

  it('a cell beside the walk that is not loaded: the count says it does not know, and nobody is left out', () => {
    const bot = world(island, [enderman(2, 32.5)], (x, _y, z) => x === 14 && Math.abs(z) <= 1);
    expect(unwalkableAmong(bot, bodyReader(bot), { x: 0, y: 64, z: 0 }, [bot.entities[2]]).size).toBe(0);
    expect(pickEnderman(bot)?.id).toBe(2);
  });

  it('an angry one is never left out (it comes whatever is done, and by a teleport)', () => {
    expect(pickEnderman(world(island, [enderman(2, 32.5, 0.5, true)]))?.id).toBe(2);
  });

  it('the count is made once for a roof and kept (REACH_KEEP_MS), then made again', () => {
    const bot = world(island, [enderman(2, 32.5)]);
    let reads = 0;
    const read = (x: number, y: number, z: number) => { reads++; return bodyReader(bot)(x, y, z); };
    const here = { x: 0, y: 64, z: 0 };
    const gone = [bot.entities[2]];
    const t0 = 1_000_000;
    expect([...unwalkableAmong(bot, read, here, gone, t0)]).toEqual([2]);
    const first = reads;
    expect(first).toBeGreaterThan(0);
    expect([...unwalkableAmong(bot, read, here, gone, t0 + REACH_KEEP_MS - 1)]).toEqual([2]);
    expect(reads).toBe(first);
    unwalkableAmong(bot, read, here, gone, t0 + REACH_KEEP_MS + 1);
    expect(reads).toBeGreaterThan(first);
  });
});

describe('the pick angers no new one while a pile of angry ones that were passed over stands within 12 m', () => {
  const pile = () => {
    const bot = world(plain, [enderman(1, 8.5, 0.5, true), enderman(2, 6.5, 3.5, true), enderman(9, 40.5)]);
    // Passed over: two hands each, 15 s, no blow landed (fight.ts noHitPass), so they are not the pick's first.
    for (const id of [1, 2]) { tallyEndermanFight(bot, id, 15_000, 0); tallyEndermanFight(bot, id, 15_000, 0); }
    return bot;
  };

  it('two of them: nobody is angered and the words say why; one of them: the far one is taken as before', () => {
    const bot = pile();
    expect(pickEnderman(bot)).toBeNull();
    expect(refusalWordsOf(bot)).toContain('新しく怒らせない');
    delete bot.entities[2];
    expect(pickEnderman(bot)?.id).toBe(9);
    const one = pile();
    one.entities[2].position = new Vec3(60.5, 64, 0.5);
    expect(pickEnderman(one)?.id).toBe(9);
  });

  it('the hold ends after PILE_HOLD_MS, and starts again only once the pile has gone', () => {
    const bot = pile();
    const t0 = Date.now();
    expect(pileHeld(bot, t0).held).toBe(true);
    expect(pileHeld(bot, t0 + PILE_HOLD_MS - 1000).held).toBe(true);
    expect(pileHeld(bot, t0 + PILE_HOLD_MS + 1000).held).toBe(false);
    expect(pileHeld(bot, t0 + PILE_HOLD_MS + 2000).held).toBe(false);
    delete bot.entities[1]; delete bot.entities[2];
    expect(pileHeld(bot, t0 + PILE_HOLD_MS + 3000).pile).toBe(0);
  });

  it('a pile that is far off (beyond 12 m) does not hold the pick', () => {
    const bot = world(plain, [enderman(1, 20.5, 0.5, true), enderman(2, 22.5, 3.5, true), enderman(9, 40.5)]);
    for (const id of [1, 2]) { tallyEndermanFight(bot, id, 15_000, 0); tallyEndermanFight(bot, id, 15_000, 0); }
    expect(pickEnderman(bot)?.id).toBe(9);
  });
});
