import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 11/30 fix 8, A3 (7th run, 21:28:19 to 21:28:27): the "did not arrive" mark kept a coming enderman out of the hunt's own pick (19.27: a named fight ended at 0.0 s), and was put on one 3 m off
// that had struck the body for 6 s (27.75), after which the pick went for one 53 m away. B: the walk's stop for an angry one takes the mark off it. D: one near and striking has no mark.
// What stays: one standing 6 m off, in a pit or behind a wall, does not strike and keeps its mark. Also A1's last part: a hand that gave up on its enderman keeps no `engageFor`.
const script = vi.hoisted(() => ({ left: 0, walks: 0, trapped: false, came: () => ({ id: 7, distance: 5 }) as { id: number; distance: number } | null }));
vi.mock('../../src/services/minebot/utils/huntEndermanMove.js', async (importOriginal: any) => ({
  ...(await importOriginal()),
  moveTarget: () => (script.left > 0 ? { x: 90.5, y: 64, z: 0.5, n: 3, d: 90 } : null),
  moveToGroup: async () => {
    script.walks++; script.left--;
    await new Promise(resolve => setTimeout(resolve, 3_000));
    // C1 (11/30 fix 8): the walk showed the body to be in a closed pocket of floor: the words of the walk and, apart, the pocket with its way out.
    if (script.trapped) return { moved: false, trapped: true, words: '歩いて出られない囲いの中にいて、群れへは近づけなかった（90m→90m）', pocketWords: '囲いの中: 歩いて行ける床が約 160 マス（東西 14・南北 12）だけで歩いては出られない・出方: go に canDig ["stone","dirt"]・maxDig 50 を付けて掘る' };
    const near = script.came();
    return near ? { moved: false, angry: near, words: `怒った #${near.id} が来たので止めた` } : { moved: false, useless: true, words: '歩き' };
  },
  stepOffRim: async () => ({ onRim: false, moved: false, words: '' }),
}));

import { endermanStuckAway, fight, noteStuckAngry } from '../../src/services/minebot/utils/primitives/fight.js';
import { installHitRecord } from '../../src/services/minebot/utils/hitRecord.js';
import { clearRememberedPearls, rememberedPearls } from '../../src/services/minebot/utils/huntPearls.js';

const registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
function body(health = 20) {
  const blocks: Record<string, string> = {};
  for (let y = 64; y <= 69; y++) for (let z = -14; z <= 14; z++) blocks[`6,${y},${z}`] = 'warped_stem';
  const listeners: Record<string, Array<(packet: any) => void>> = {};
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5), height: 1.8, yaw: 0, pitch: 0, onGround: true },
    registry, health, food: 20, game: { dimension: 'the_nether' },
    entities: { 7: { id: 7, name: 'enderman', position: new Vec3(12.5, 64, 0.5), isValid: true, height: 2.9, width: 0.6, metadata: [0, null, true, false] } } as Record<number, any>,
    inventory: { items: () => [], slots: new Array(46).fill(null) },
    _client: { on: (event: string, listener: (packet: any) => void) => { (listeners[event] ??= []).push(listener); } },
    blockAt: (p: Vec3) => {
      const at = p.floored();
      const name = blocks[`${at.x},${at.y},${at.z}`] ?? (at.y < 64 ? 'warped_nylium' : 'air');
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', position: at };
    },
  });
  installHitRecord(bot);
  const hit = (by: number) => { for (const listener of listeners.damage_event ?? []) listener({ entityId: 1, sourceCauseId: by + 1, sourceDirectId: by + 1 }); };
  return { bot, hit };
}
const ctx = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 300_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); script.left = 0; script.walks = 0; script.trapped = false; script.came = () => ({ id: 7, distance: 5 }); });
afterEach(() => { vi.useRealTimers(); });

describe('A3-B: the walk stopped for an angry one that comes: its old mark is taken off before the named fight', () => {
  it('marked and coming: the hunt\'s fight on it begins (before: refused at 0.0 s as "did not come")', async () => {
    const { bot } = body();
    noteStuckAngry(bot, 7, { x: 12, y: 64, z: 0 });
    script.left = 1;
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 90, pearls: 2 } as any);
    await vi.advanceTimersByTimeAsync(100_000);
    const out = await running;
    expect(script.walks).toBe(1);
    expect(out.text).toContain('怒った #7 が来たので止めた');
    expect(out.text).toContain('no_weapon');                       // the fight that began is the one at #7 (this made-up body holds no blade, and that is how it ends)
    expect(out.text).not.toContain('怒ったまま来なかった個体');
  });

  it('marked, 6 m off and standing there (no walk stopped for it): still refused by id, as before', async () => {
    const { bot } = body();
    bot.entities[7].position = new Vec3(0.5, 64, 6.5);
    noteStuckAngry(bot, 7, { x: 0, y: 64, z: 6 });
    expect(endermanStuckAway(bot, bot.entities[7])).toBe(true);
    const t0 = Date.now();
    const out: any = await fight(ctx(bot) as any, { target: '#7', seconds: 60 } as any);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(out.reason).toBe('enderman_did_not_arrive');
  });
});

describe('A3-D: an angry one within 4.5 m that struck the body in the last 5 s has no mark', () => {
  it('marked, 3 m off and it struck 1 s ago: not stuck, and the next hand may name it (the pick may take it); 6 s later with no new blow, the mark counts again', () => {
    const { bot, hit } = body();
    bot.entities[7].position = new Vec3(0.5, 64, 3.5);
    noteStuckAngry(bot, 7, { x: 0, y: 64, z: 3 });
    expect(endermanStuckAway(bot, bot.entities[7])).toBe(true);        // the mark, with no blow yet: as before
    hit(7);
    expect(endermanStuckAway(bot, bot.entities[7])).toBe(false);      // nativeBody's fightTargetNear reads this: the one next to the body is the next hand's danger
    expect(endermanStuckAway(bot, bot.entities[7], Date.now() + 6_000)).toBe(true);
  });

  it('marked, 3 m off, struck, named by its id: the fight is made (not refused)', async () => {
    const { bot, hit } = body();
    bot.entities[7].position = new Vec3(0.5, 64, 3.5);
    noteStuckAngry(bot, 7, { x: 0, y: 64, z: 3 });
    hit(7);
    const running = fight(ctx(bot) as any, { target: '#7', seconds: 20 } as any);
    await vi.advanceTimersByTimeAsync(30_000);
    const out: any = await running;
    expect(out.reason).not.toBe('enderman_did_not_arrive');
  });

  it('marked, 6 m off and it struck (an arrow\'s worth of reach is none for an enderman): beyond 4.5 m the blow does not count, the mark stays', () => {
    const { bot, hit } = body();
    bot.entities[7].position = new Vec3(0.5, 64, 6.5);
    noteStuckAngry(bot, 7, { x: 0, y: 64, z: 6 });
    hit(7);
    expect(endermanStuckAway(bot, bot.entities[7])).toBe(true);
  });

  it('marked, 3 m off, and the one that struck is another enderman: the mark of this one stays', () => {
    const { bot, hit } = body();
    bot.entities[7].position = new Vec3(0.5, 64, 3.5);
    bot.entities[8] = { id: 8, name: 'enderman', position: new Vec3(0.5, 64, 9.5), isValid: true, height: 2.9, width: 0.6, metadata: [0, null, true, false] };
    noteStuckAngry(bot, 7, { x: 0, y: 64, z: 3 });
    hit(8);
    expect(endermanStuckAway(bot, bot.entities[7])).toBe(true);
  });
});

describe('A1 (last part): a hand that gave up on its enderman as "did not arrive" keeps no `engageFor` for the next hand', () => {
  // The body on a floor at y=68 (feet 69); the enderman in a pit 5 below (as fightRoofWatch.test.ts).
  function pit(feetY = 69) {
    const { bot, hit } = body();
    const base = bot.blockAt;
    bot.blockAt = (p: Vec3) => {
      const at = p.floored();
      if ((at.y === feetY - 1 || at.y === feetY + 2) && Math.abs(at.x) <= 1 && Math.abs(at.z) <= 1) return { name: at.y === feetY + 2 ? 'cobblestone' : 'netherrack', boundingBox: 'block', position: at };
      if (at.x === 6) return { name: 'air', boundingBox: 'empty', position: at };
      return base(p);
    };
    const sword = { name: 'iron_sword', type: 1, count: 1, slot: 36 };
    bot.heldItem = sword;
    Object.assign(bot, { lookAt: async () => {}, look: async () => {}, setControlState: () => {}, clearControlStates: () => {}, swingArm: () => {}, attack: () => {}, setQuickBarSlot: () => {}, equip: async () => {}, getControlState: () => false, pathfinder: { stop: () => {}, setGoal: () => {}, isMoving: () => false } });
    bot.inventory = { items: () => [sword, { name: 'netherrack', type: 2, count: 64, slot: 37 }], slots: new Array(46).fill(null) };
    bot.entity.position = new Vec3(0.5, feetY, 0.5);
    bot.entities[7].position = new Vec3(0.5, feetY - 5, 2.5);
    return { bot, hit };
  }
  const run = async (bot: any, args: any, ms: number) => {
    const running = fight(ctx(bot) as any, args);
    await vi.advanceTimersByTimeAsync(ms);
    await vi.advanceTimersByTimeAsync(130_000);
    return running;
  };

  // D2: the "did not arrive" stop also puts the enderman out of the hunt's pick for the rest of the hunt (skipForHunt); one that then stands next to the body and strikes it is back in.
  const hunted = async (bot: any, hit: (by: number) => void, after: (step: number) => void) => {
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 120, pearls: 2 } as any);
    await vi.advanceTimersByTimeAsync(8_000);
    for (let i = 0; i < 25; i++) { after(i); await vi.advanceTimersByTimeAsync(1_000); }
    await vi.advanceTimersByTimeAsync(130_000);
    return running;
  };
  it('D2 (1): given up as "did not arrive", then 3 m off and striking the body: the hunt names it again', async () => {
    const { bot, hit } = pit();
    const out: any = await hunted(bot, hit, i => { if (i === 0) bot.entities[7].position = new Vec3(0.5, 69, 3.5); hit(7); });
    // The first hand ended as "did not arrive" (the word `最初の止まり`), and the hunt then named #7 again: it swung (before: no swing at all, the pick had nobody left).
    expect(out.text).toMatch(/最初の止まり/u);
    expect(out.text).toMatch(/（振り [1-9]\d*）/u);
  });
  it('D2 (2): given up, then standing 6 m off and striking nothing: left out as before', async () => {
    const { bot, hit } = pit();
    const out: any = await hunted(bot, hit, i => { if (i === 0) bot.entities[7].position = new Vec3(0.5, 69, 6.5); });
    expect(out.text).not.toMatch(/（振り [1-9]/u);
  });

  // E (11/30 fix 8): a hand that runs (roof, stare, wait) strikes back at ANOTHER enderman that struck the body in the last 3 s and is within a blow, between two steps of its own. Health 20; the
  // enderman's 40 hp is the odds' business of the reflexes only (the hand's blow asks no odds). Before the fix nothing struck it: the running hand holds meleeTick (floorReflexes 4713, 4750) and
  // engageTick (3989) off, and the hand's own blows go only at its target (fight.ts: `strikePoint(live)` of the target).
  const other = (bot: any, id: number, at: Vec3, name = 'enderman') => { bot.entities[id] = { id, name, position: at, isValid: true, height: name === 'enderman' ? 2.9 : 1.95, width: 0.6, metadata: [0, null, true, false] }; };
  const inHand = async (bot: any, act: () => void, afterMs = 1_500, beforeMs = 3_000, seconds = 40) => {
    const attacks: number[] = [];
    bot.attack = (e: any) => { attacks.push(e.id); };
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds, pearls: 2 } as any);
    // All of it before 5 s: then the hand gives #7 up (its legs cannot be struck from here, BLIND_MS) and the hunt takes #8 as its own, whose blows cannot be told from the blows back.
    await vi.advanceTimersByTimeAsync(beforeMs);
    attacks.length = 0;
    act();
    await vi.advanceTimersByTimeAsync(afterMs);
    const seen = [...attacks];
    await vi.advanceTimersByTimeAsync(60_000);
    const out: any = await running;
    return { seen, out };
  };
  it('E1: another enderman 2.5 m off struck the body: the hand strikes it within 2 s (before the fix: no blow at it at all)', async () => {
    const { bot, hit } = pit(64);
    const { seen } = await inHand(bot, () => { other(bot, 8, new Vec3(0.5, 64, 3.0)); hit(8); });
    expect(seen).toContain(8);
  });
  it('E1b: a hand that ends on its own enderman (4 s) tells its blows back in its line', async () => {
    const { bot, hit } = pit(64);
    const { seen, out } = await inHand(bot, () => { other(bot, 8, new Vec3(0.5, 64, 3.0)); hit(8); }, 1_500, 2_000, 4);
    expect(seen, out.text).toContain(8);
    expect(out.text, out.text).toMatch(/#8 に打たれたので打ち返した \d+ 回/u);
  });
  it('E3: the hand\'s own target struck the body: the hand strikes as before and the line has no word of another', async () => {
    const { bot, hit } = pit(64);
    const { seen, out } = await inHand(bot, () => { bot.entities[7].position = new Vec3(0.5, 64, 3.0); hit(7); });
    expect(seen.filter(id => id !== 7)).toEqual([]);
    expect(out.text, out.text).not.toContain('打ち返した');
  });
  it('E4: another enderman, angry but not striking, 3 m off: not struck', async () => {
    const { bot } = pit(64);
    const { seen, out } = await inHand(bot, () => { other(bot, 8, new Vec3(0.5, 64, 3.0)); });
    expect(seen, out.text).not.toContain(8);
    expect(out.text, out.text).not.toContain('打ち返した');
  });
  it('E4b: its blow is more than 3 s old when it comes within a blow (not "lately"): not struck', async () => {
    const { bot, hit } = pit(64);
    // At 0.5 s it strikes from 10 m off (no blow of the hand reaches it there); 3.2 s later it stands 2.5 m off; looked at until 4.7 s, before the hand gives #7 up (5 s).
    const { seen } = await inHand(bot, () => {
      other(bot, 8, new Vec3(0.5, 64, 10)); hit(8);
      setTimeout(() => { if (bot.entities[8]) bot.entities[8].position = new Vec3(0.5, 64, 3.0); }, 3_200);
    }, 4_200, 500);
    expect(seen).not.toContain(8);
  });
  it('E6: a creature of another kind struck the body: the hand does not strike it (the old break-in rule is the floor\'s)', async () => {
    const { bot, hit } = pit(64);
    const { seen } = await inHand(bot, () => { other(bot, 9, new Vec3(0.5, 64, 3.0), 'zombie'); hit(9); });
    expect(seen).not.toContain(9);
  });
  it('E5: after the blows the hand goes on with its own order and ends with a reason as before', async () => {
    const { bot, hit } = pit(64);
    const { out } = await inHand(bot, () => { other(bot, 8, new Vec3(0.5, 64, 3.0)); hit(8); }, 3_000);
    expect(out.reason).toBe('limit_time');
  });

  it('E7: the enderman the hand struck back at dies: its pearl is remembered, as that of a reflex\'s kill is (before: not, the blow does not go through `strikeReady`)', async () => {
    const { bot, hit } = pit(64);
    const attacks: number[] = [];
    bot.attack = (e: any) => { attacks.push(e.id); };
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 40, pearls: 2 } as any);
    await vi.advanceTimersByTimeAsync(3_000);
    other(bot, 8, new Vec3(0.5, 64, 3.0)); hit(8);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(attacks).toContain(8);
    const dead = bot.entities[8];
    delete bot.entities[8];
    bot.entities[900] = { id: 900, name: 'item', position: new Vec3(0.5, 64, 4.5), isValid: true, getDroppedItem: () => ({ name: 'ender_pearl', count: 1 }) };
    bot.emit('entityDead', dead);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rememberedPearls(bot).map(drop => drop.id)).toEqual([900]);
    // Nothing left to walk to: the hand ends as before.
    clearRememberedPearls(bot); delete bot.entities[900];
    await vi.advanceTimersByTimeAsync(60_000);
    await running;
  });

  it('given up on a pit enderman (marked): no word is left on endermen', async () => {
    const { bot } = pit();
    const out: any = await run(bot, { target: 'enderman', seconds: 120 }, 24_000);
    expect(out.reason).toBe('enderman_did_not_arrive');
    expect((bot.engagements ?? []).filter((entry: any) => entry.until !== undefined)).toHaveLength(0);
  });

  it('a hand that ends by its time with the angry one near and not given up on: the word is left, and it is the hand\'s (afterHand)', async () => {
    const { bot } = pit(64);
    bot.entities[7].position = new Vec3(0.5, 64, 3.9);
    const out: any = await run(bot, { target: 'enderman', seconds: 30 }, 40_000);
    expect(out.reason).toBe('limit_time');
    expect((bot.engagements ?? []).some((entry: any) => entry.afterHand === true && entry.kinds.includes('enderman'))).toBe(true);
  });
});

describe('C1 (11/30 fix 8): a hand whose walk showed the body in a closed pocket says it, and the way out, at the head of its line', () => {
  it('the pocket sentence comes right after the stop word and before the hunt numbers, whole inside the first 240 characters, and once', async () => {
    const { bot } = body();
    noteStuckAngry(bot, 7, { x: 12, y: 64, z: 0 });                  // nothing to pick: the hunt walks to a group
    script.left = 1; script.trapped = true;
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 90, pearls: 2 } as any);
    await vi.advanceTimersByTimeAsync(100_000);
    const out: any = await running;
    expect(out.text).toMatch(/^fight (?:済 |止まった [a-z_]+: )囲いの中: [^。]{20,120}。狩りの数: /u);
    const sentence = /囲いの中: [^。]+。/u.exec(out.text)![0];
    expect(out.text.indexOf(sentence) + sentence.length).toBeLessThanOrEqual(240);
    expect(sentence).toContain('go に canDig');
    expect(out.text.match(/出方/gu)).toHaveLength(1);                   // not said again behind
    expect(out.text).toContain('歩いて出られない囲いの中にいて');          // the walk's own words stay, short
  });
  it('no pocket (the walk was open): the line is the hunt line as it was, not a character of the sentence', async () => {
    const { bot } = body();
    script.left = 1; script.trapped = false;
    const running = fight(ctx(bot) as any, { target: 'enderman', seconds: 90, pearls: 2 } as any);
    await vi.advanceTimersByTimeAsync(100_000);
    const out: any = await running;
    expect(out.text).not.toContain('囲いの中');
    expect(out.text).not.toContain('出方');
  });
});
