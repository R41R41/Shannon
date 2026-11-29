import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 11/30: the body breaks the portal room's silverfish spawner by itself (floorReflexes spawnerTick): the conditions, the lease, the ledger, and what the hands below do while it runs.
const scan = vi.hoisted(() => ({ spawner: null as null | { x: number; y: number; z: number }, frames: [] as Array<{ x: number; y: number; z: number }> }));
vi.mock('../../src/services/minebot/utils/loadedBlockScan.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/loadedBlockScan.js')>();
  return { ...actual, scanLoadedBlocks: vi.fn((_bot: unknown, names: Iterable<string>, options: { maxDistance?: number } = {}) => {
    const wanted = new Set(names), hits: Array<{ name: string; position: Vec3; distance: number }> = [];
    if (wanted.has('spawner') && scan.spawner) hits.push({ name: 'spawner', position: new Vec3(scan.spawner.x, scan.spawner.y, scan.spawner.z), distance: 3 });
    if (wanted.has('end_portal_frame')) for (const frame of scan.frames) hits.push({ name: 'end_portal_frame', position: new Vec3(frame.x, frame.y, frame.z), distance: 5 });
    return { hits: hits.filter(hit => hit.distance <= (options.maxDistance ?? Infinity)), columns: 1, reachMetres: 20, sectionsScanned: 1 };
  }) };
});
const hands = vi.hoisted(() => ({ walks: 0, digs: 0, onDig: null as null | (() => void) }));
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({ walk: vi.fn(async () => { hands.walks++; return { ok: true, text: 'walked' }; }) }));
vi.mock('../../src/services/minebot/utils/primitives/dig.js', () => ({ dig: vi.fn(async () => { hands.digs++; hands.onDig?.(); return { ok: true, text: 'dug' }; }) }));

const { installFloorReflexes } = await import('../../src/services/minebot/utils/floorReflexes.js');
const { floorConfig } = await import('../../src/services/minebot/utils/floorConfig.js');

const SPAWNER = { x: -3, y: 65, z: 5 };
const frames = [] as Array<{ x: number; y: number; z: number }>;
for (let i = 0; i <= 4; i++) for (const [x, z] of [[i, 0], [i, 4], [0, i], [4, i]]) if (!frames.some(f => f.x === x && f.z === z)) frames.push({ x, y: 64, z });
const world = { gone: false };
const room = (x: number, y: number, z: number): string | null => {
  if (frames.some(f => f.x === x && f.z === z && f.y === y)) return 'end_portal_frame';
  if (x >= 1 && x <= 3 && z >= 1 && z <= 3 && y === 63) return 'lava';
  if (x === SPAWNER.x && z === SPAWNER.z && y === SPAWNER.y) return world.gone ? null : 'spawner';
  if (x === SPAWNER.x && z === SPAWNER.z && y < SPAWNER.y && y >= 62) return 'stone_bricks';
  if (y <= 63 && x >= -6 && x <= 6 && z >= -6 && z <= 7) return 'stone_bricks';
  if (y >= 68 && x >= -6 && x <= 6 && z >= -6 && z <= 7) return 'stone_bricks';
  return null;
};
function fixture(options: { health?: number; at?: Vec3; dimension?: string } = {}) {
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, name: 'player', position: options.at ?? new Vec3(5.5, 64, 2.5), yaw: 0, pitch: 0, onGround: true, metadata: [0], velocity: new Vec3(0, 0, 0) },
    health: options.health ?? 20, food: 20, game: { dimension: options.dimension ?? 'overworld' }, entities: {},
    inventory: { items: () => [{ name: 'iron_pickaxe', type: 9, count: 1 }], slots: new Array(46).fill(null) },
    heldItem: null, controlState: {}, usingHeldItem: false, registry: { entitiesByName: {}, blocksByName: {}, items: {} }, world: {},
    _client: { on: () => undefined },
    setControlState: vi.fn(), getControlState: vi.fn(() => false), clearControlStates: vi.fn(), stopDigging: vi.fn(), look: vi.fn(), lookAt: vi.fn(async () => undefined),
    equip: vi.fn(async () => undefined), activateItem: vi.fn(), deactivateItem: vi.fn(), attack: vi.fn(),
    blockAt: (p: Vec3) => {
      const at = p.floored(), name = room(at.x, at.y, at.z);
      return { name: name ?? 'air', boundingBox: name ? 'block' : 'empty', diggable: true, hardness: 1.5, position: at,
        ...(name === 'spawner' ? { blockEntity: { SpawnData: { entity: { id: 'minecraft:silverfish' } } } } : {}) };
    },
  });
  installFloorReflexes(bot, floorConfig({}), { fleeTickMs: 1 });
  return bot;
}
const entries = (bot: any) => bot.reflexLedger.entriesSince(0) as Array<{ kind: string; detail: string; outcome: string }>;
const idle = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms));
afterEach(() => { scan.spawner = null; scan.frames = []; hands.walks = 0; hands.digs = 0; hands.onDig = null; world.gone = false; vi.useRealTimers(); });

describe('the body starts the break itself', () => {
  it('in the portal room (frame within 16 m, a silverfish spawner within 12 m, health 8+, on the ground): walks, digs, and the ledger says it was done', async () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const bot = fixture();
    hands.onDig = () => { world.gone = true; };
    bot.emit('physicsTick');
    await idle(500);
    const spawner = entries(bot).filter(entry => entry.kind === 'spawner');
    expect(spawner.length).toBeGreaterThan(0);
    expect(spawner[0].detail).toMatch(/スポナーを壊した/u);
    expect(spawner[0].outcome).toBe('done');
    expect(hands.digs).toBe(1);
    expect(hands.walks).toBe(1);
    // It does not start again: the spawner is gone.
    scan.spawner = null;
    bot.emit('physicsTick');
    await idle(100);
    expect(hands.digs).toBe(1);
  });

  it('not at under 8 health, not in the Nether, not in the air, not without a frame near, not while a spawner hand runs', async () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const cases: Array<[string, (bot: any) => void]> = [
      ['low health', bot => { bot.health = 7.9; }],
      ['nether', bot => { bot.game.dimension = 'the_nether'; }],
      ['in the air', bot => { bot.entity.onGround = false; }],
      ['a spawner hand runs', bot => { bot.actHandNow = 'break_spawner'; }],
    ];
    for (const [, change] of cases) {
      const bot = fixture();
      change(bot);
      bot.emit('physicsTick');
      await idle(150);
      expect(entries(bot).filter(entry => entry.kind === 'spawner')).toHaveLength(0);
    }
    scan.frames = [];
    const far = fixture();
    far.emit('physicsTick');
    await idle(150);
    expect(entries(far).filter(entry => entry.kind === 'spawner')).toHaveLength(0);
    expect(hands.digs).toBe(0);
  });

  it('the dig that does not break it is told to the head in the ledger; the third failure ends the tries, and the body does not go on by itself', async () => {
    scan.frames = frames; scan.spawner = SPAWNER;
    const bot = fixture();
    for (let n = 0; n < 6; n++) { bot.emit('physicsTick'); await idle(1700); }
    const lines = entries(bot).filter(entry => entry.kind === 'spawner');
    expect(lines.some(entry => /壊れなかった/u.test(entry.detail))).toBe(true);
    expect(lines.some(entry => /自分では続けない/u.test(entry.detail))).toBe(true);
    expect(hands.digs).toBeLessThanOrEqual(3);
  }, 20_000);
});
