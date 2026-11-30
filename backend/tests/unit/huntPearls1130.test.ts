import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// 11/30 fix 8, B (3rd to 7th tries: 16 pearls fell, 10 were taken). The walk is replaced by a step that puts the feet on the goal's cell and, after `takeDelayMs` (the game does not let a drop
// be taken for about half a second), takes up the item entities within a block and a half (as huntEndermanCampSight.test.ts).
vi.mock('../../src/services/minebot/utils/primitives/walk.js', async importOriginal => ({
  ...await importOriginal<object>(),
  // D1: the walk's movements are a stand-in whose list of moves is the one the test gives (`bot.moveList`); what the walk is left of it after the rim rule is what goWith sees.
  walkMovements: vi.fn((bot: any) => ({ canDig: true, maxDropDown: 3, getNeighbors: () => [...(bot.moveList ?? [])] })),
  goWith: vi.fn(async (ctx: StepContext, goal: any) => {
    const bot: any = ctx.bot;
    const seen = bot.pathfinder?.movements?.getNeighbors?.({ x: 0, y: 0, z: 0 });
    if (seen) { bot.sawMoves = seen; if (bot.moveList && !seen.length) return { reached: false, timedOut: true }; }
    if (bot.walkBlocked) return { reached: false, timedOut: true };
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    if (bot.takeDelayMs > 0) setTimeout(() => bot.takeItemsNear?.(), bot.takeDelayMs); else bot.takeItemsNear?.();
    return { reached: true };
  }),
}));
import { EndermanCamp, pickUpRemembered } from '../../src/services/minebot/utils/huntEndermanCamp.js';
import { goWith } from '../../src/services/minebot/utils/primitives/walk.js';
import { PEARL_WALK_M, forgetPearl, homeMsFor, noteBodyStruck, rememberPearl, rememberedPearls, walkMsFor } from '../../src/services/minebot/utils/huntPearls.js';
import { strikeReady } from '../../src/services/minebot/utils/floorReflexes.js';
import { installLife } from '../../src/services/minebot/utils/life.js';

/** A roof over (0,0,0) (caps at y=2), a stone floor under y=0, nothing else; the target enderman is taken out (what is tested is the pearls). */
function field() {
  const items: Array<{ name: string; count: number }> = [{ name: 'cobblestone', count: 64 }];
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, position: new Vec3(0.5, 0, 0.5), onGround: true, yaw: 0 }, entities: {} as Record<number, any>, registry: {}, game: { dimension: 'the_nether' }, health: 20, food: 20,
    gazeGuard: { enabled: true }, inventory: { slots: [], items: () => items }, items, takeDelayMs: 0,
    blockAt: (p: Vec3) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      const name = y < 0 ? (x === 2 && z === 0 ? 'air' : 'stone') : y === 2 && Math.abs(x) <= 1 && Math.abs(z) <= 1 ? 'cobblestone' : 'air';
      return { name, position: new Vec3(x, y, z), boundingBox: name === 'air' ? 'empty' : 'block' };
    },
    lookAt: vi.fn(async () => undefined), setControlState: vi.fn(),
    pathfinder: { movements: null, setMovements(m: any) { this.movements = m; }, setGoal: vi.fn() },
    takeItemsNear() {
      for (const e of Object.values(bot.entities) as any[]) {
        if (e.name !== 'item' || e.position.distanceTo(bot.entity.position) > 1.5) continue;
        const stack = e.getDroppedItem();
        const have = items.find(i => i.name === stack.name);
        if (have) have.count += stack.count; else items.push({ ...stack });
        delete bot.entities[e.id];
      }
    },
  });
  const live: any = { id: 200, name: 'enderman', position: new Vec3(3.5, 0, 0.5), isValid: true };
  const ctx: StepContext = { bot, stop: new AbortController().signal, deadline: Date.now() + 40_000, base: { x: 0, y: 0, z: 0 }, facing: 'north' };
  return { bot, ctx, live, items };
}
const item = (id: number, at: Vec3, name = 'ender_pearl') => ({ id, name: 'item', position: at, isValid: true, getDroppedItem: () => ({ name, count: 1 }) });
const pearlsIn = (items: Array<{ name: string; count: number }>) => items.find(i => i.name === 'ender_pearl')?.count ?? 0;
const walked = () => vi.mocked(goWith).mock.calls.length;
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });

describe('B1: a pearl farther than the 8 m round the body is walked to', () => {
  it('the numbers: one way to the farthest pearl the trip allows takes about 9 s; the limit is 29 m', () => {
    expect(PEARL_WALK_M).toBe(29);
    expect(walkMsFor(PEARL_WALK_M)).toBeLessThanOrEqual(10_500);
    expect(walkMsFor(3)).toBe(3_500);
    expect(homeMsFor(0)).toBe(5_000);
    expect(homeMsFor(29)).toBeLessThanOrEqual(9_000);
  });

  it('a pearl 15 m off (where the enderman died) is taken, and the body goes back under the roof; a scrap of cobblestone as far is left (before: "nothing within 8 m")', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.entities[500] = item(500, new Vec3(15.5, 0, 0.5));
    f.bot.entities[501] = item(501, new Vec3(25.5, 0, 0.5), 'cobblestone');
    const out = await camp.collectDrops(new Set(), { x: 15, y: 0, z: 0 });
    expect(out.pearls).toBe(1);
    expect(out.words).toBe('パールを 1 個拾って屋根の下へ戻った');
    expect(out.pearlsBefore).toBe(0); expect(out.pearlsAfter).toBe(1);
    expect(f.bot.entities[501]).toBeDefined();
    expect(f.bot.entity.position.x).toBeCloseTo(0.5);
    expect(rememberedPearls(f.bot)).toHaveLength(0);
  });

  it('a pearl 20 m off where the body stands but within 6 m of the death place is found by the death circle; a pearl 31 m off is seen (32 m) and not walked to', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.entities[500] = item(500, new Vec3(31.5, 0, 0.5));
    const out = await camp.collectDrops(new Set(), { x: 31, y: 0, z: 0 });
    expect(walked()).toBe(0);
    expect(out.pearls).toBe(0);
    expect(out.words).toMatch(/パール #500・体から 31m の所にある。覚えたので、静かになったら取りに行く/u);
    expect(out.words).not.toContain('無かった');
    expect(rememberedPearls(f.bot).map(drop => drop.id)).toEqual([500]);
    expect(out.found).toEqual([{ name: 'ender_pearl', distance: 31 }]);
  });

  it('nothing at all: the words to the head are short (what was looked at is in the body log), and never say a pearl fell and was not within 8 m', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    const out = await camp.collectDrops(new Set(), { x: 15, y: 0, z: 0 });
    expect(out.words).toBe('落とし物は見つからなかった');
    expect(out.found).toEqual([]);
  });

  it('remembered because it is too far, then walked to when the body is nearer: taken, forgotten, and the roof it came from is walked back to', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.entities[500] = item(500, new Vec3(31.5, 0, 0.5));
    await camp.collectDrops(new Set(), { x: 31, y: 0, z: 0 });
    expect(rememberedPearls(f.bot)).toHaveLength(1);
    f.bot.entity.position = new Vec3(20.5, 0, 0.5);
    const words = await pickUpRemembered(f.ctx);
    expect(words).toMatch(/^覚えていたパール 1 個の所へ行き、パール 1 個・屋根の下へ戻った$/u);
    expect(pearlsIn(f.items)).toBe(1);
    expect(rememberedPearls(f.bot)).toHaveLength(0);
  });

  it('two or more are remembered from one kill, and the nearest is walked to first, each taken', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.entities[500] = item(500, new Vec3(31.5, 0, 0.5));
    f.bot.entities[501] = item(501, new Vec3(33.5, 0, 0.5));
    await camp.collectDrops(new Set(), { x: 32, y: 0, z: 0 });
    expect(rememberedPearls(f.bot).map(drop => drop.id)).toEqual([500, 501]);
    f.bot.entity.position = new Vec3(24.5, 0, 0.5);
    expect(rememberedPearls(f.bot, Date.now(), f.bot.entity.position).map(drop => drop.id)).toEqual([500, 501]);
    const words = await pickUpRemembered(f.ctx);
    expect(words).toMatch(/^覚えていたパール 2 個の所へ行き、パール 2 個・屋根の下へ戻った$/u);
    expect(pearlsIn(f.items)).toBe(2);
    expect(rememberedPearls(f.bot)).toHaveLength(0);
  });

  it('a pearl that is no longer there is forgotten on the spot; one the walk does not reach is tried once more and then forgotten', async () => {
    const f = field();
    rememberPearl(f.bot, { id: 700, at: { x: 10, y: 0, z: 0 }, roof: null });
    expect(await pickUpRemembered(f.ctx)).toBeNull();
    expect(rememberedPearls(f.bot)).toHaveLength(0);
    f.bot.entities[701] = item(701, new Vec3(10.5, 0, 0.5));
    rememberPearl(f.bot, { id: 701, at: { x: 10, y: 0, z: 0 }, roof: null });
    f.bot.walkBlocked = true;
    expect(await pickUpRemembered(f.ctx)).toMatch(/覚えていたパール 1 個の所へ行き/u);
    expect(rememberedPearls(f.bot).map(drop => drop.tries)).toEqual([1]);
    const second = await pickUpRemembered(f.ctx);
    expect(second).toMatch(/2 回行ったが着けず、あきらめた/u);
    expect(rememberedPearls(f.bot)).toHaveLength(0);
  }, 20_000);

  it('forgotten: after 5 minutes, after a death, and in another dimension', () => {
    const f = field();
    const life = installLife(f.bot, { file: `${tmpdir()}/pearl-life-${randomUUID()}.json` });
    rememberPearl(f.bot, { id: 800, at: { x: 5, y: 0, z: 0 } }, Date.now() - 301_000);
    expect(rememberedPearls(f.bot)).toHaveLength(0);
    rememberPearl(f.bot, { id: 801, at: { x: 5, y: 0, z: 0 } });
    rememberPearl(f.bot, { id: 802, at: { x: 6, y: 0, z: 0 } }, Date.now() - 200_000);
    expect(rememberedPearls(f.bot).map(drop => drop.id)).toEqual([801, 802]);
    expect(rememberedPearls(f.bot, Date.now() + 150_000).map(drop => drop.id)).toEqual([801]);
    f.bot.emit('death');
    expect(life.number).toBe(2);
    expect(rememberedPearls(f.bot)).toHaveLength(0);
    rememberPearl(f.bot, { id: 803, at: { x: 5, y: 0, z: 0 } });
    expect(rememberedPearls(f.bot)).toHaveLength(1);
    f.bot.game.dimension = 'overworld';
    expect(rememberedPearls(f.bot)).toHaveLength(0);
    forgetPearl(f.bot, 803);
  });

  it('a pearl that cannot be walked to now (a second foe within 6 m) is remembered with its number, not lost', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
    f.bot.entities[301] = { id: 301, name: 'enderman', position: new Vec3(4.5, 0, 0.5), isValid: true, metadata: [0, null, true, false] };
    f.bot.entities[500] = item(500, new Vec3(12.5, 0, 0.5));
    const out = await camp.collectDrops(new Set(), { x: 12, y: 0, z: 0 });
    expect(out.pearls).toBe(0);
    expect(rememberedPearls(f.bot).map(drop => drop.id)).toEqual([500]);
    expect(f.bot.entity.position.x).toBeCloseTo(0.5);
  });

  it('the hand\'s own time is kept: with 1 s left no walk is begun, and the pearl is remembered', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.ctx.deadline = Date.now() + 1_000;
    f.bot.entities[500] = item(500, new Vec3(20.5, 0, 0.5));
    const out = await camp.collectDrops(new Set(), { x: 20, y: 0, z: 0 });
    expect(walked()).toBe(0);
    expect(out.words).toContain('拾う時間が尽きた');
    expect(rememberedPearls(f.bot).map(drop => drop.id)).toEqual([500]);
  });

  it('the old 8 m case is as before: a pearl 3 m off is taken from the roof\'s cell', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.entities[500] = item(500, new Vec3(2.5, 0, 0.5));
    const out = await camp.collectDrops(new Set(), { x: 3, y: 0, z: 0 });
    expect(out.pearls).toBe(1);
    expect(out.words).toBe('パールを 1 個拾って屋根の下へ戻った');
  });
});

describe('D1: far walks keep off the rims while an angry enderman is left', () => {
  const RIM = { x: 1, y: 0, z: 0 }, SAFE = { x: -1, y: 0, z: 0 };
  const angryFar = (f: ReturnType<typeof field>) => {
    f.bot.registry = { entitiesByName: { enderman: { metadataKeys: ['flags', 'carried', 'creepy', 'stared_at'] } } };
    f.bot.entities[301] = { id: 301, name: 'enderman', position: new Vec3(-20.5, 0, 0.5), isValid: true, metadata: [0, null, true, false] };
  };
  it('an angry one is left, the pearl 15 m off: the move beside the long fall is refused, the other is kept', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    angryFar(f); f.bot.moveList = [RIM, SAFE];
    f.bot.entities[500] = item(500, new Vec3(15.5, 0, 0.5));
    const out = await camp.collectDrops(new Set(), { x: 15, y: 0, z: 0 });
    expect(f.bot.sawMoves).toEqual([SAFE]);
    expect(out.pearls).toBe(1);
  });
  it('only the way along the rim: the pearl is not walked to, it is kept with one try counted', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    angryFar(f); f.bot.moveList = [RIM];
    f.bot.entities[500] = item(500, new Vec3(15.5, 0, 0.5));
    const out = await camp.collectDrops(new Set(), { x: 15, y: 0, z: 0 });
    expect(out.pearls).toBe(0);
    expect(rememberedPearls(f.bot).map(drop => [drop.id, drop.tries])).toEqual([[500, 1]]);
  }, 20_000);
  it('no angry one left: the move beside the long fall is as it was', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.moveList = [RIM, SAFE];
    f.bot.entities[500] = item(500, new Vec3(15.5, 0, 0.5));
    await camp.collectDrops(new Set(), { x: 15, y: 0, z: 0 });
    expect(f.bot.sawMoves).toEqual([RIM, SAFE]);
  });
  it('a pearl within 8 m (an angry one left): the walk is as it was', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    angryFar(f); f.bot.moveList = [RIM, SAFE];
    f.bot.entities[500] = item(500, new Vec3(6.5, 0, 0.5));
    await camp.collectDrops(new Set(), { x: 6, y: 0, z: 0 });
    expect(f.bot.sawMoves).toEqual([RIM, SAFE]);
  });
  it('the walk to a remembered pearl farther than 8 m keeps off the rims too', async () => {
    const f = field();
    angryFar(f); f.bot.moveList = [RIM, SAFE];
    f.bot.entities[500] = item(500, new Vec3(15.5, 0, 0.5));
    rememberPearl(f.bot, { id: 500, at: { x: 15, y: 0, z: 0 }, roof: null });
    await pickUpRemembered(f.ctx);
    expect(f.bot.sawMoves).toEqual([SAFE]);
  });
});

describe('B2: whether the pearl was taken is read from the pack, and the item is waited for up to 0.8 s', () => {
  it('the item can be taken 0.4 s after the body is there: taken, and no word of "could not reach it" (before: 0.2 s, and the line said both)', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.takeDelayMs = 400;
    f.bot.entities[500] = item(500, new Vec3(12.5, 0, 0.5));
    const out = await camp.collectDrops(new Set(), { x: 12, y: 0, z: 0 });
    expect(out.pearls).toBe(1);
    expect(out.words).toBe('パールを 1 個拾って屋根の下へ戻った');
  });

  it('never taken: the line names the number, the distance and the place', async () => {
    const f = field(), camp = new EndermanCamp(f.ctx, f.live);
    f.bot.takeDelayMs = 5_000;
    f.bot.entities[500] = item(500, new Vec3(12.5, 0, 0.5));
    const out = await camp.collectDrops(new Set(), { x: 12, y: 0, z: 0 });
    expect(out.pearls).toBe(0);
    expect(out.words).toMatch(/^パールは拾えなかった（パール #500・体から 12m の所 \(12,0,0\) へ歩いて着けなかった）・屋根の下へ戻った$/u);
    expect(rememberedPearls(f.bot).map(drop => [drop.id, drop.tries])).toEqual([[500, 1]]);
  }, 20_000);
});

describe('B3: an enderman that the body struck (a reflex) and that died: its new pearls are remembered, only that', () => {
  const dies = async (f: ReturnType<typeof field>, pearlAt: Vec3 | null, struckFirst: boolean) => {
    f.live.position = new Vec3(5.5, 0, 0.5);
    f.bot.entities[f.live.id] = f.live;
    if (struckFirst) await strikeReady(f.bot, f.bot, null, f.live, { equip: async () => undefined, delay: async () => undefined, attack: () => undefined });
    if (pearlAt) f.bot.entities[900] = item(900, pearlAt);
    f.bot.emit('entityDead', f.live);
    await new Promise(resolve => setTimeout(resolve, 900));
  };

  it('struck by a blow of the body, dead, a pearl 15 m from the body and 4 m from where it died: remembered (no walk is made here)', async () => {
    const f = field();
    await dies(f, new Vec3(9.5, 0, 0.5), true);
    expect(rememberedPearls(f.bot).map(drop => drop.id)).toEqual([900]);
    expect(walked()).toBe(0);
  });

  it('a pearl that lay before the blow is not the kill\'s', async () => {
    const f = field();
    f.bot.entities[900] = item(900, new Vec3(9.5, 0, 0.5));
    await dies(f, null, true);
    expect(rememberedPearls(f.bot)).toHaveLength(0);
  });

  it('never struck by the body (another player killed it): nothing is remembered', async () => {
    const f = field();
    await dies(f, new Vec3(9.5, 0, 0.5), false);
    expect(rememberedPearls(f.bot)).toHaveLength(0);
  });

  it('an enderman struck 25 s before it died is not the body\'s kill any more', async () => {
    const f = field();
    noteBodyStruck(f.bot, f.live, Date.now() - 25_000);
    f.bot.entities[900] = item(900, new Vec3(9.5, 0, 0.5));
    f.bot.emit('entityDead', f.live);
    await new Promise(resolve => setTimeout(resolve, 900));
    expect(rememberedPearls(f.bot)).toHaveLength(0);
  });
});
