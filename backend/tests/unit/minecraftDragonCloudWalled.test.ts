import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as danger from '../../src/services/minebot/utils/dragonDanger.js';
import { dragonCloudEscapePlan, fleeHeadingPlan, fleeHeadingSafe, installFloorReflexes, runDragonRetreat } from '../../src/services/minebot/utils/floorReflexes.js';
import { floorConfig } from '../../src/services/minebot/utils/floorConfig.js';
import { pillarUp } from '../../src/services/minebot/utils/primitives/pillarUp.js';

vi.mock('../../src/services/minebot/utils/primitives/pillarUp.js', () => ({ pillarUp: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); });
// A real pillarUp answers { ok, text }; a bare mock answered nothing, and the rise read `.ok` of undefined (a TypeError told as the rise's own result).
beforeEach(() => { vi.mocked(pillarUp).mockReset(); vi.mocked(pillarUp).mockResolvedValue({ ok: true, text: '1 段積んだ' } as never); });

/** Endra 19: the body stood at (-11.45, 66, 0.45) with cobblestone at the four sides of its cell, level with its feet, and a dragon's cloud on it. */
const START = new Vec3(-11.45, 66, 0.45);
const WALLS = new Set(['-13,66,0', '-11,66,0', '-12,66,-1', '-12,66,1']);
const block = (name: string, position: Vec3) => ({ name, position, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] });
const solidAt = (x: number, y: number, z: number, walls: Set<string>) => y < 66 || walls.has(`${x},${y},${z}`);

/** A body with a real width (0.6): a step along its heading is cut where the box would overlap a solid cell, each axis on its own (a slide). */
function fixture(walls: Set<string> = WALLS, start = START) {
  let yaw = 0;
  const keys: Array<[string, boolean]> = [];
  const hits = (x: number, z: number) => {
    for (let cx = Math.floor(x - 0.3); cx <= Math.floor(x + 0.3 - 1e-9); cx++) for (let cz = Math.floor(z - 0.3); cz <= Math.floor(z + 0.3 - 1e-9); cz++) {
      if (walls.has(`${cx},66,${cz}`)) return true;
    }
    return false;
  };
  const bot: any = Object.assign(new EventEmitter(), {
    game: { dimension: 'minecraft:the_end' }, health: 20, food: 20,
    entity: { id: 1, position: start.clone(), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: {},
    registry: { entitiesByName: { area_effect_cloud: { metadataKeys: ['radius', 'particle'] } } },
    inventory: { items: () => [{ name: 'obsidian', type: 1, count: 3 }], slots: [] },
    blockAt: (p: Vec3) => block(solidAt(p.x, p.y, p.z, walls) ? 'end_stone' : 'air', p),
    look: vi.fn((y: number) => { yaw = y; }),
    setControlState: vi.fn((key: string, value: boolean) => {
      keys.push([key, value]);
      if (key === 'forward' && value) {
        const p = bot.entity.position, sx = -Math.sin(yaw) * 0.2158, sz = -Math.cos(yaw) * 0.2158;
        const nx = hits(p.x + sx, p.z) ? p.x : p.x + sx;
        const nz = hits(nx, p.z + sz) ? p.z : p.z + sz;
        bot.entity.position = new Vec3(nx, p.y, nz);
      }
    }),
    clearControlStates: vi.fn(), equip: vi.fn(async () => undefined), consume: vi.fn(async () => undefined),
  });
  bot.entities[20] = { id: 20, name: 'area_effect_cloud', position: start.clone(), metadata: [7, { type: 'dragon_breath' }] };
  return { bot, keys };
}
const hazardsOf = (bot: any) => danger.dragonHazards(bot);

describe('a cloud on a body shut in by blocks at its four sides', () => {
  it('has no walkable way out of the cloud (no heading at all, in any direction)', () => {
    const f = fixture();
    const open: number[] = [];
    for (let i = 0; i < 720; i++) {
      const yaw = i * Math.PI / 360;
      if (dragonCloudEscapePlan(f.bot, hazardsOf(f.bot), yaw)?.yaw === yaw) open.push(i / 2);
    }
    expect(open).toEqual([]);
    expect(dragonCloudEscapePlan(f.bot, hazardsOf(f.bot))).toBeNull();
  });

  it('does not take a heading that goes through the corner between two of the blocks', () => {
    const f = fixture();
    // Straight at the corner (-12, 0) of the cell, between the west block and the north block: the body is 0.6 wide and cannot pass.
    const yaw = Math.atan2(-0.55, -0.45) + Math.PI; // dx = -sin(yaw) = -0.55 / |d|, dz = -cos(yaw) = -0.45 / |d|
    expect(-Math.sin(yaw)).toBeLessThan(0); expect(-Math.cos(yaw)).toBeLessThan(0);
    expect(fleeHeadingSafe(f.bot, START, yaw)).toBe(false);
  });

  it('ends the run as stuck after about half a second, not the whole three seconds, and says it did not get away', async () => {
    const f = fixture();
    const done: any = await runDragonRetreat(f.bot, f.bot, 1);
    expect(done.moved).toBeLessThan(1);
    expect(done.ended).toBe('blocked');
  });

  it('through dragonTick, starts no walk and rises (a block under the feet) at once', async () => {
    vi.mocked(pillarUp).mockClear();
    const f = fixture();
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    f.bot.emit('physicsTick');
    await until(() => vi.mocked(pillarUp).mock.calls.length >= 1);
    expect(f.keys.filter(([k, v]) => k === 'forward' && v)).toEqual([]);
    expect(pillarUp).toHaveBeenCalled();
    expect((f.bot.reflexLedger.entriesSince(0) as any[]).some(entry => entry.kind === 'retreat' && /歩いて離れる道が無く/.test(entry.detail))).toBe(true);
  });
});

/** A body in the open whose steps do not move it (a wall the blocks do not show: a hitbox, a boat, a trapdoor), so that the plan finds a way and the walk gets nowhere. */
function pinned() {
  const f = fixture(new Set());
  f.bot.setControlState = vi.fn((key: string, value: boolean) => { f.keys.push([key, value]); });
  return f;
}
const until = async (check: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10)); };
describe('a run out of a cloud that does not get away', () => {
  it('ends as stuck after about ten ticks, not at the three-second cap', async () => {
    const f = pinned();
    const done: any = await runDragonRetreat(f.bot, f.bot, 1);
    expect(done.ended).toBe('stuck');
    expect(done.moved).toBeLessThan(0.5);
    const presses = f.keys.filter(([k, v]) => k === 'forward' && v).length;
    expect(presses).toBeGreaterThanOrEqual(10); expect(presses).toBeLessThanOrEqual(12);
  });

  it('is told as a failure, with the reason as a fact, and goes on to the rise', async () => {
    vi.mocked(pillarUp).mockClear();
    const f = pinned();
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    f.bot.emit('physicsTick');
    await until(() => vi.mocked(pillarUp).mock.calls.length >= 1);
    const entries = f.bot.reflexLedger.entriesSince(0) as any[];
    const retreat = entries.find(entry => entry.kind === 'retreat' && /離れられなかった/.test(entry.detail));
    expect(retreat).toBeDefined();
    expect(retreat.outcome).toBe('failed');
    expect(retreat.detail).toContain('周りが塞がれている');
    expect(entries.some(entry => entry.kind === 'retreat' && entry.outcome === 'done' && /離れた/.test(entry.detail))).toBe(false);
    expect(pillarUp).toHaveBeenCalled();
  });

  it('still tells a run that got away as done', async () => {
    const f = fixture(new Set());
    const done: any = await runDragonRetreat(f.bot, f.bot, 1);
    expect(done.ended).toBe('clear');
    expect(done.moved).toBeGreaterThan(3);
  });
});

describe('a cloud harm is not counted by the cover as shots', () => {
  const hit = (f: ReturnType<typeof fixture>, direct: number, cause = 51) => f.bot._client.emit('damage_event', { entityId: 1, sourceCauseId: cause, sourceDirectId: direct });
  const armed = (f: ReturnType<typeof fixture>) => {
    f.bot._client = new EventEmitter();
    f.bot.entities[50] = { id: 50, name: 'ender_dragon', position: new Vec3(30, 70, 0), metadata: [] };
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
  };
  it('does not count a hit through the cloud entity (the server names the dragon as the cause)', () => {
    const f = fixture(new Set()); armed(f);
    for (let i = 0; i < 3; i++) hit(f, 21); // the cloud is entity 20 (ids are the game's plus one)
    expect(f.bot.floorReflexes.shots ?? []).toEqual([]);
  });
  it('does not count a hit by the dragon while a cloud lies on the body, even when the cloud entity is gone from the list', () => {
    const f = fixture(new Set()); armed(f);
    for (let i = 0; i < 3; i++) hit(f, 999);
    expect(f.bot.floorReflexes.shots ?? []).toEqual([]);
  });
  it('still counts the dragon fireball, and a hit by the dragon away from every cloud', () => {
    const f = fixture(new Set()); armed(f);
    delete f.bot.entities[20]; // no cloud on the body
    f.bot.entities[60] = { id: 60, name: 'dragon_fireball', position: new Vec3(5, 66, 0.5) };
    hit(f, 61);
    expect(f.bot.floorReflexes.shots).toHaveLength(1);
    hit(f, 999);
    expect(f.bot.floorReflexes.shots).toHaveLength(2);
  });
});

/** The rise out of a cloud: what pillarUp is told (`n: 1` and the block), and what is said of it. pillarUp is a mock; a real one answers { ok, text }. */
const risen = (bot: any) => (bot.reflexLedger.entriesSince(0) as any[]).find(entry => entry.kind === 'retreat' && /足元に積んだ|足元に積んで/.test(entry.detail) && entry.outcome);
describe('the rise out of a cloud, after a run that did not get away', () => {
  it('a body shut in by blocks: the stuck run goes on to one block under the feet (pillarUp n 1, obsidian), told as done', async () => {
    const f = pinned(); // a way is found and the walk gets nowhere: the run ends as stuck, then the rise
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    f.bot.emit('physicsTick');
    await until(() => !!risen(f.bot));
    const entries = f.bot.reflexLedger.entriesSince(0) as any[];
    expect(entries.some(entry => entry.kind === 'retreat' && entry.outcome === 'failed' && /離れられなかった/.test(entry.detail))).toBe(true);
    expect(pillarUp).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pillarUp).mock.calls[0][1]).toEqual({ n: 1, block: 'obsidian' });
    expect(risen(f.bot).outcome).toBe('done');
    expect(risen(f.bot).detail).toContain('obsidian');
  });

  it('a body with no way out at all (the four sides blocked): the same one block, with no walk started first', async () => {
    const f = fixture();
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    f.bot.emit('physicsTick');
    await until(() => !!risen(f.bot));
    expect(f.keys.filter(([k, v]) => k === 'forward' && v)).toEqual([]);
    expect(vi.mocked(pillarUp).mock.calls[0][1]).toEqual({ n: 1, block: 'obsidian' });
    expect(risen(f.bot).outcome).toBe('done');
  });

  it('with nothing to put under the feet: no block is put, the reason is told as a fact, and the next look is 1.5 s on (not at the next tick)', async () => {
    const f = fixture();
    f.bot.inventory = { items: () => [], slots: [] };
    const t = 1_000_000;
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1, now: () => t });
    f.bot.emit('physicsTick');
    expect(pillarUp).not.toHaveBeenCalled();
    expect(f.bot.floorReflexes.dragonNextAt).toBe(t + 1500);
    const note = (f.bot.reflexLedger.entriesSince(0) as any[]).find(entry => entry.kind === 'cover_none');
    expect(note?.detail).toContain('足元に積めるブロックが無い');
    f.bot.emit('physicsTick'); // inside the 1.5 s: nothing again
    expect(pillarUp).not.toHaveBeenCalled();
    expect(f.bot.floorReflexes.dragonNextAt).toBe(t + 1500);
  });

  it('a run that got stuck with nothing to put: the next look is 1.5 s after the run, and no block is put', async () => {
    const f = pinned();
    f.bot.inventory = { items: () => [], slots: [] };
    const t = 2_000_000;
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1, now: () => t });
    f.bot.emit('physicsTick');
    await until(() => (f.bot.reflexLedger.entriesSince(0) as any[]).some(entry => entry.kind === 'retreat' && /離れられなかった/.test(entry.detail)) && f.bot.floorReflexes.busy === null);
    expect(pillarUp).not.toHaveBeenCalled();
    expect(f.bot.floorReflexes.dragonNextAt).toBe(t + 1500);
  });
});

/** The cover (a line cut, a wall) is for a shooter. With only the flee reflexes on (the dragon reflex off), what it does is the cover's alone. */
describe('the cover while a cloud lies on the body', () => {
  const coverConfig = () => floorConfig({ MINEBOT_FCA_REFLEXES: 'default', MINEBOT_FCA_REFLEX_OFF: 'retreat' });
  const shotsBy = (f: ReturnType<typeof fixture>) => {
    f.bot._client = new EventEmitter();
    f.bot.entities[30] = { id: 30, name: 'skeleton', type: 'hostile', position: new Vec3(9.5, 66, 0.5), height: 1.99, width: 0.6, metadata: [] };
    f.bot.entities[31] = { id: 31, name: 'arrow', position: new Vec3(5.5, 67, 0.5), metadata: [] };
    installFloorReflexes(f.bot, coverConfig(), { fleeTickMs: 1 });
    // real arrows: the skeleton (entity 30, id 31 on the wire) is the cause, the arrow (31, id 32) is the direct entity
    for (let i = 0; i < 3; i++) f.bot._client.emit('damage_event', { entityId: 1, sourceCauseId: 31, sourceDirectId: 32 });
  };
  const coverEntries = (bot: any) => (bot.reflexLedger.entriesSince(0) as any[]).filter(entry => entry.kind === 'cover' || entry.kind === 'cover_none');

  it('does not move while a cloud lies on the body, even with real arrows landing (the walk out or the rise is the dragon reflex alone)', async () => {
    const f = fixture(new Set());
    f.bot.entity.metadata = [1]; // burning
    shotsBy(f);
    expect(f.bot.floorReflexes.shots).toHaveLength(3); // real arrows are shots (they are not the cloud's harm) ...
    for (let i = 0; i < 5; i++) { f.bot.emit('physicsTick'); await new Promise(resolve => setTimeout(resolve, 5)); }
    expect(coverEntries(f.bot)).toEqual([]); // ... but the cover takes no hand
    expect(f.bot.floorReflexes.busy).toBeNull();
    expect(f.keys).toEqual([]);
    expect(f.bot.look).not.toHaveBeenCalled();
  });

  it('with no cloud on the body, the same real arrows move it as before (the cover starts)', async () => {
    const f = fixture(new Set());
    delete f.bot.entities[20];
    f.bot.entity.metadata = [1];
    shotsBy(f);
    expect(f.bot.floorReflexes.shots).toHaveLength(3);
    f.bot.emit('physicsTick');
    await until(() => coverEntries(f.bot).some(entry => entry.kind === 'cover'));
    expect(coverEntries(f.bot).some(entry => entry.kind === 'cover')).toBe(true);
  });
});
