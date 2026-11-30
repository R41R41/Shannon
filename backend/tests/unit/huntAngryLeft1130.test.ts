import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { angryComing, angryLeft, angryLeftWords, forgetAngry, ANGRY_FRESH_MS, ANGRY_NEAR_M, rememberAngry } from '../../src/services/minebot/utils/huntAngryLeft.js';

// 11/30 (run 8a, fourth and sixth tries): the angry endermen the hunt has left, and the one that comes. Made-up places: the body at the origin.
const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
const enderman = (id: number, x: number, y: number, z: number, angry = true, extra: Record<string, unknown> = {}) =>
  ({ id, name: 'enderman', position: new Vec3(x, y, z), isValid: true, metadata: [0, null, angry, false], ...extra });
function body(list: any[] = []) {
  const entities: Record<number, any> = {};
  for (const e of list) entities[e.id] = e;
  return Object.assign(new EventEmitter(), { entity: { id: 1, position: new Vec3(0.5, 64, 0.5) }, registry, entities, game: { dimension: 'the_nether' } }) as any;
}

describe('angryLeft: the angry endermen the hunt has left', () => {
  it('angry and within range: counted, the nearest first; calm ones and other kinds are not', () => {
    const bot = body([enderman(1, 20.5, 64, 0.5), enderman(2, 8.5, 64, 0.5), enderman(3, 5.5, 64, 0.5, false), { ...enderman(4, 3.5, 64, 0.5), name: 'zombie' }]);
    expect(angryLeft(bot).map(one => one.id)).toEqual([2, 1]);
  });
  it('angry but beyond range: not counted (and counted again when it is within)', () => {
    const bot = body([enderman(1, ANGRY_NEAR_M + 20, 64, 0.5)]);
    expect(angryLeft(bot)).toEqual([]);
    bot.entities[1].position = new Vec3(ANGRY_NEAR_M - 10, 64, 0.5);
    expect(angryLeft(bot).map(one => one.id)).toEqual([1]);
  });
  it('one that is no longer angry, or that died, is dropped at once, and is not counted when it is not seen later', () => {
    const bot = body([enderman(1, 10.5, 64, 0.5), enderman(2, 12.5, 64, 0.5)]);
    expect(angryLeft(bot, 1_000).length).toBe(2);
    bot.entities[1].metadata[2] = false;
    delete bot.entities[2]; bot.emit('entityDead', { id: 2 });
    expect(angryLeft(bot, 2_000)).toEqual([]);
    expect(angryLeft(bot, 2_000 + 1)).toEqual([]);
  });
  it('one angry when last seen that is not in the list now counts for a minute, and not after (it may come back by a teleport)', () => {
    const bot = body([enderman(1, 10.5, 64, 0.5)]);
    expect(angryLeft(bot, 1_000).length).toBe(1);
    delete bot.entities[1];
    expect(angryLeft(bot, 1_000 + ANGRY_FRESH_MS - 1).map(one => [one.id, one.distance])).toEqual([[1, null]]);
    expect(angryLeft(bot, 1_000 + ANGRY_FRESH_MS + 1)).toEqual([]);
    // and it is gone from the memory: a late look does not bring it back
    expect(angryLeft(bot, 1_000 + 2)).toEqual([]);
  });
  it('one the hunt noted (it did not come) counts while it is about, and is dropped when it is killed', () => {
    const bot = body([]);
    rememberAngry(bot, 9, 5_000);
    expect(angryLeft(bot, 6_000).map(one => one.id)).toEqual([9]);
    bot.emit('entityDead', { id: 9 });
    expect(angryLeft(bot, 6_001)).toEqual([]);
  });
  // 12/1 run 8a, eighth try: the one just killed was still in the list for the death animation, still showing its flag; the look put it back in the memory, it left the list and counted
  // for the next 60 s, so the walks after a kill ended "the rim" with no angry one left.
  it('one that died is not counted when the list still holds it with its flag, nor after the list has dropped it', () => {
    const bot = body([enderman(7, 10.5, 64, 0.5)]);
    expect(angryLeft(bot, 1_000).map(one => one.id)).toEqual([7]);
    bot.emit('entityDead', bot.entities[7]);
    expect(angryLeft(bot, 1_100)).toEqual([]);
    delete bot.entities[7];
    expect(angryLeft(bot, 2_000)).toEqual([]);
    expect(angryLeft(bot, 30_000)).toEqual([]);
  });
  it('a kill the hunt counted (forgetAngry) is dropped too, and a note made late for it does not bring it back', () => {
    const bot = body([enderman(7, 10.5, 64, 0.5)]);
    expect(angryLeft(bot, 1_000).length).toBe(1);
    forgetAngry(bot, 7, 1_050);
    rememberAngry(bot, 7, 1_060);
    expect(angryLeft(bot, 1_100)).toEqual([]);
    delete bot.entities[7];
    expect(angryLeft(bot, 1_200)).toEqual([]);
  });
  it('says how each one is counted, for the log', () => {
    const bot = body([enderman(1, 20.5, 64, 0.5)]);
    rememberAngry(bot, 9, 500);
    const first = angryLeft(bot, 1_000);
    expect(first.map(one => [one.id, one.why])).toEqual([[1, 'angry'], [9, 'noted']]);
    delete bot.entities[1];
    const later = angryLeft(bot, 4_000);
    expect(later.find(one => one.id === 1)).toMatchObject({ why: 'remembered', distance: null, ageS: 3 });
    const words = angryLeftWords(later);
    expect(words).toContain('#1（見えない・見えなくなったが 1 分以内に怒っていた・3 秒前）');
    expect(words).toContain('#9');
  });
  it('another world (a dimension) forgets what was noted', () => {
    const bot = body([]);
    rememberAngry(bot, 9, 5_000);
    bot.game.dimension = 'overworld';
    expect(angryLeft(bot, 6_000)).toEqual([]);
  });
});

describe('angryComing: one that comes to the body in the walk', () => {
  it('one that closes in within 12 m is told, after it has gained a metre; one that stands where it is, not', () => {
    const bot = body([enderman(1, 11.5, 64, 0.5), enderman(2, 8.5, 70, 0.5)]);
    const look = angryComing();
    expect(look.check(bot, 1_000)).toBeNull();
    bot.entities[1].position = new Vec3(9.5, 64, 0.5);
    const found = look.check(bot, 1_300);
    expect(found?.id).toBe(1);
    expect(found?.distance).toBeCloseTo(9, 3);
  });
  it('one the walk is told to pass over (fought with no blow landed) is not told for closing in from farther than 4 m; within 4 m it is told as any other', () => {
    const bot = body([enderman(1, 11.5, 64, 0.5)]);
    const passed = angryComing(id => id === 1), plain = angryComing();
    expect(passed.check(bot, 1_000)).toBeNull();
    expect(plain.check(bot, 1_000)).toBeNull();
    bot.entities[1].position = new Vec3(8.5, 64, 0.5);
    expect(passed.check(bot, 1_400)).toBeNull();
    expect(plain.check(bot, 1_400)?.id).toBe(1);
    bot.entities[1].position = new Vec3(3.5, 64, 0.5);
    expect(passed.check(bot, 1_550)?.id).toBe(1);
    // Beside the body when the walk began, and closing in: told too.
    const beside = body([enderman(1, 4.2, 64, 0.5)]), look = angryComing(() => true);
    expect(look.check(beside, 1_000)).toBeNull();
    beside.entities[1].position = new Vec3(2.7, 64, 0.5);
    expect(look.check(beside, 1_400)?.id).toBe(1);
  });
  it('one that stands off within 12 m and does not close in is not told (a stuck one: 5 below in a hollow)', () => {
    const bot = body([enderman(2, 8.5, 59, 0.5)]);
    const look = angryComing();
    for (let t = 0; t < 10; t++) expect(look.check(bot, 1_000 + t * 150)).toBeNull();
  });
  it('one that appears within 4 m while the walk goes is told at once (a teleport)', () => {
    const bot = body([enderman(1, 30.5, 64, 0.5)]);
    const look = angryComing();
    expect(look.check(bot, 1_000)).toBeNull();
    bot.entities[1].position = new Vec3(3.5, 64, 0.5);
    expect(look.check(bot, 1_150)?.id).toBe(1);
  });
  it('one within 4 m when the walk began (one left by, a stuck one) is told only when it closes in, until it has been seen farther than 4 m', () => {
    const bot = body([enderman(1, 3.5, 64, 0.5)]);
    const look = angryComing();
    for (let t = 0; t < 6; t++) expect(look.check(bot, 1_000 + t * 150)).toBeNull();
    // it closes in: told
    bot.entities[1].position = new Vec3(2.2, 64, 0.5);
    expect(look.check(bot, 2_000)?.id).toBe(1);
    // seen farther than 4 m, and then within 4 m again (without closing in over the window): the 4 m rule is on again
    const other = body([enderman(2, 3.5, 64, 0.5)]);
    const again = angryComing();
    expect(again.check(other, 1_000)).toBeNull();
    other.entities[2].position = new Vec3(6.5, 64, 0.5);
    expect(again.check(other, 3_000)).toBeNull();
    other.entities[2].position = new Vec3(3.5, 64, 0.5);
    expect(again.check(other, 6_000)?.id).toBe(2);
  });
  it('one beyond 12 m is not told however fast it closes in; one that is not angry is never told', () => {
    const bot = body([enderman(1, 30.5, 64, 0.5), enderman(2, 3.5, 64, 0.5, false)]);
    const look = angryComing();
    expect(look.check(bot, 1_000)).toBeNull();
    bot.entities[1].position = new Vec3(20.5, 64, 0.5);
    expect(look.check(bot, 1_300)).toBeNull();
  });
  it('the nearest of two is the one told', () => {
    const bot = body([enderman(1, 9.5, 64, 0.5), enderman(2, 6.5, 64, 0.5)]);
    const look = angryComing();
    look.check(bot, 1_000);
    bot.entities[1].position = new Vec3(8.5, 64, 0.5); bot.entities[2].position = new Vec3(4.5, 64, 0.5);
    expect(look.check(bot, 1_300)?.id).toBe(2);
  });
});
