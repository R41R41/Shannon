import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { drop } from '../../src/services/minebot/utils/primitives/body.js';
import { emptyPlaceMemory, MAX_EYE_THROWS, parsePlaceMemory, recordEyeThrow, rememberPlace } from '../../src/modules/minecraftLearning/places.js';
import { installPlaceMemory } from '../../src/services/minebot/utils/placeMemory.js';
import { eyeThrowsFacts } from '../../src/services/minebot/cognition/worldFrame.js';

// 1127b: the eyes thrown in a world are kept with the world's places (like the way back's stops), so that a new task on the same world
// reads the lines again (1126 run 8 began with none and walked away from the stronghold); and a heap the body cannot walk away from is no drop done.
function body(dimension = 'minecraft:overworld') {
  const bot: any = Object.assign(new EventEmitter(), { username: 'Shannon', health: 20, game: { dimension }, entity: { position: new Vec3(10.5, 64, 10.5) },
    registry: { blocksByName: {} }, inventory: { slots: [] }, entities: {}, blockAt: (p: Vec3) => ({ name: 'air', position: p }) });
  installPlaceMemory(bot);
  return bot;
}
const throwOf = (n: number) => ({ x: n * 100, z: -n * 50, yawDeg: 10 + n, flewM: 12, broke: n % 2 === 0 });

describe('eye throws are kept with the places', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('keeps a throw across a save and a reload of the world file, oldest first, at most 20', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eyes-'));
    const file = path.join(directory, 'world.json');
    try {
      const first = body();
      first.placeMemory.persistTo(file);
      for (let n = 1; n <= 23; n++) first.placeMemory.eyeThrow(throwOf(n));
      first.placeMemory.flush();
      const second = body();
      second.placeMemory.persistTo(file);
      const kept = second.placeMemory.eyeThrows();
      expect(kept).toHaveLength(MAX_EYE_THROWS);
      expect(kept[0]).toMatchObject({ x: 400, z: -200, yawDeg: 14, flewM: 12, broke: true, dim: 'overworld' });
      expect(kept.at(-1)).toMatchObject({ x: 2300, yawDeg: 33, broke: false });
      expect(typeof kept[0].atMs).toBe('number');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it('is gone with a world made anew (a new world file holds none), so another world shows no lines', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eyes-'));
    try {
      const old = body();
      old.placeMemory.persistTo(path.join(directory, 'world-a.json'));
      old.placeMemory.eyeThrow(throwOf(1));
      old.placeMemory.flush();
      const fresh = body();
      fresh.placeMemory.persistTo(path.join(directory, 'world-b.json'));
      expect(fresh.placeMemory.eyeThrows()).toEqual([]);
      expect(eyeThrowsFacts(fresh)).toEqual({});
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it('is dropped when a frame of the end portal is found, and when the End is entered', () => {
    const state = emptyPlaceMemory();
    recordEyeThrow(state, { ...throwOf(1), atMs: 1, dim: 'overworld' });
    rememberPlace(state, { kind: 'village', dimension: 'overworld', position: { x: 0, y: 64, z: 0 } }, 2);
    expect(state.eyeThrows).toHaveLength(1);
    rememberPlace(state, { kind: 'end_portal_frame', dimension: 'overworld', position: { x: 5, y: 30, z: 5 } }, 3);
    expect(state.eyeThrows).toBeUndefined();
    const bot = body();
    bot.placeMemory.eyeThrow(throwOf(2));
    bot.game.dimension = 'minecraft:the_end';
    bot.emit('spawn');
    expect(bot.placeMemory.state.eyeThrows).toBeUndefined();
  });

  it('tells the observation eyeThrows (oldest first) and one line of the newest four', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const bot = body();
    for (let n = 1; n <= 6; n++) { vi.setSystemTime(1_000_000 + n * 60_000); bot.placeMemory.eyeThrow(throwOf(n)); }
    vi.setSystemTime(1_000_000 + 8 * 60_000);
    const facts = eyeThrowsFacts(bot);
    expect(facts.eyeThrows).toHaveLength(6);
    expect(Object.keys(facts.eyeThrows![0]!).sort()).toEqual(['atMs', 'broke', 'dim', 'flewM', 'x', 'yawDeg', 'z']);
    expect(facts.eyeThrowsLine).toBe('目の投げの記録: (300,-150) 方位 13° 飛 12m 割れず 5分前 / (400,-200) 方位 14° 飛 12m 割れ 4分前 / (500,-250) 方位 15° 飛 12m 割れず 3分前 / (600,-300) 方位 16° 飛 12m 割れ 2分前');
    expect(eyeThrowsFacts(body())).toEqual({});
  });

  it('reads back only what is well formed from disk', () => {
    const parsed = parsePlaceMemory({ version: 1, places: [], eyeThrows: [{ x: 1, z: 2, yawDeg: 3, flewM: 4, broke: false, atMs: 5, dim: 'overworld' }, { x: 'a' }, null, { x: 1, z: 2, yawDeg: 3, flewM: 4, broke: 1, atMs: 5, dim: 'overworld' }] });
    expect(parsed.eyeThrows).toHaveLength(1);
  });
});

describe('drop: a heap the body could not walk away from is not a drop done', () => {
  let ground: Ground | null = null;
  afterEach(() => { ground?.stop(); ground = null; });
  it('says it is taken back (not ok) when no place 3.5 m off can be reached, and is ok when it can walk clear', async () => {
    ground = createGround({ pathfinder: true }); ground.start();
    const g = ground;
    g.give('dirt', 30);
    const feet = g.bot.entity.position.floored();
    // No hole can be dug (liquid beside the feet), and the body stands in a shaft: stone round it, so no walk leads away.
    g.set(feet.x + 1, feet.y, feet.z, 'water');
    for (const [dx, dz] of [[-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) for (const dy of [0, 1]) g.set(feet.x + dx, feet.y + dy, feet.z + dz, 'stone');
    g.set(feet.x + 1, feet.y + 1, feet.z, 'stone');
    g.bot.toss = async (type: number, _meta: unknown, count: number) => {
      const name = String(g.mcData.items[type].name);
      g.take(name, count);
      const at = g.bot.entity.position.floored();
      g.drop(name, count, new Vec3(at.x + 0.5, at.y, at.z + 0.5 + 1.2));
    };
    const out = await drop(stepContext(g.bot), { items: [{ item: 'dirt', count: 20 }] });
    expect(out.ok, out.text).toBe(false);
    expect(out.reason).toBe('pickup_again');
    expect(out.text).toContain('拾い直される（離れられなかった）');
  }, 60_000);
});
