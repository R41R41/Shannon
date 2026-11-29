import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { BED_CARRY_NOTE, BED_OLD_RESPAWN_NOTE, installPlaceMemory, RESPAWN_KEPT_GATE_NOTE, RESPAWN_KEPT_NOTE, RESPAWN_NOTE } from '../../src/services/minebot/utils/placeMemory.js';

// 11/30: the respawn bed in the place memory. A bed left standing at the gate is the respawn point and says so; the one before it is told as one that may be
// taken; a bed that goes (broken, taken, "not valid" at a respawn) is dropped and a kept one is said as lost after the death; never a respawn in the Nether or the End.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] }); vi.setSystemTime(1_000_000); });
afterEach(() => { vi.useRealTimers(); });

function body(dimension = 'overworld') {
  const beds = new Set<string>();
  const bot: any = Object.assign(new EventEmitter(), { username: 'Shannon', health: 20, game: { dimension }, entity: { position: new Vec3(0.5, 64, 0.5) },
    registry: { blocksByName: {} }, inventory: { slots: [] }, entities: {},
    blockAt: (p: Vec3) => ({ name: beds.has(`${p.x},${p.y},${p.z}`) ? 'red_bed' : 'air', position: p }) });
  installPlaceMemory(bot);
  return { bot, beds };
}
const said = (key: string) => ({ translate: key });
const respawnOf = (bot: any) => bot.placeMemory.state.places.find((place: any) => place.keep === 'respawn');

describe('the respawn bed in the place memory', () => {
  it('a bed left by the gate is the respawn point with a note that it stays; the digest says it', () => {
    const { bot } = body();
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
    expect(respawnOf(bot)).toMatchObject({ kind: 'bed', position: { x: 5, y: 64, z: 2 }, note: RESPAWN_KEPT_GATE_NOTE });
    expect(Object.values(bot.placeMemory.digest(10)).join(' ')).toContain('拾わない');
    bot.placeMemory.focus = 'dragon';
    expect(bot.placeMemory.digest(10).respawn).toContain('拾わない');
  });

  it('a newer respawn bed makes the kept one before it a bed that may be taken, and is itself the point', () => {
    const { bot } = body();
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
    bot.placeMemory.noteBedLeft({ x: 300, y: 64, z: 2 }, 'respawn', 'stronghold');
    const old = bot.placeMemory.state.places.find((place: any) => place.position.x === 5);
    expect(old).toMatchObject({ note: BED_OLD_RESPAWN_NOTE });
    expect(old.keep).toBeUndefined();
    expect(respawnOf(bot).position.x).toBe(300);
  });

  it('a bed left only because it could not be taken is noted as one to carry, not as the respawn', () => {
    const { bot } = body();
    bot.placeMemory.noteBedLeft({ x: 9, y: 64, z: 9 }, 'carry');
    expect(respawnOf(bot)).toBeUndefined();
    expect(bot.placeMemory.state.places.find((place: any) => place.kind === 'bed')).toMatchObject({ note: BED_CARRY_NOTE });
  });

  it('never a respawn in the Nether or the End (also when the server says a point was set)', () => {
    for (const dimension of ['the_nether', 'the_end']) {
      const { bot } = body(dimension);
      bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
      bot.emit('message', said('block.minecraft.set_spawn'));
      expect(respawnOf(bot)).toBeUndefined();
    }
  });

  it('a kept bed that goes (the block turns to air) is dropped from the map and said as lost after the next death line', () => {
    const { bot } = body();
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
    bot.emit('blockUpdate', { name: 'red_bed' }, { name: 'air', position: new Vec3(5, 64, 2) });
    expect(respawnOf(bot)).toBeUndefined();
    expect(bot.placeMemory.state.places.some((place: any) => place.kind === 'bed')).toBe(false);
    expect(bot.placeMemory.lastDeath()).toContain('復活用に置いたベッド (5,64,2) はベッドが無くなった');
  });

  it('a block put next to the bed does not take the respawn away, and a bed block updating is no loss', () => {
    const { bot } = body();
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
    bot.emit('blockUpdate', { name: 'air' }, { name: 'cobblestone', position: new Vec3(6, 64, 2) });
    bot.emit('blockUpdate', { name: 'red_bed' }, { name: 'red_bed', position: new Vec3(5, 64, 2) });
    expect(respawnOf(bot)).toBeDefined();
  });

  it('a bed slept in and picked up the same morning leaves no respawn and no word of a loss (it was not left on purpose)', () => {
    const { bot } = body();
    bot.placeMemory.remember('bed', { x: 5, y: 64, z: 2 }, { keep: 'respawn', note: 'リスポーン地点' });
    bot.emit('blockUpdate', { name: 'red_bed' }, { name: 'air', position: new Vec3(5, 64, 2) });
    expect(respawnOf(bot)).toBeUndefined();
    expect(bot.placeMemory.lastDeath()).toBeUndefined();
  });

  it('"not valid" at a respawn (broken or blocked over) drops the point and says so after the death', () => {
    const { bot } = body();
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
    bot.emit('message', said('block.minecraft.spawn.not_valid'));
    expect(respawnOf(bot)).toBeUndefined();
    expect(bot.placeMemory.lastDeath()).toContain('使えなかった');
    expect(bot.placeMemory.lastDeath()).toContain('世界の出発点');
    vi.setSystemTime(1_000_000 + 21 * 60_000);
    expect(bot.placeMemory.lastDeath() ?? '').not.toContain('使えなかった');
  });

  it('a new respawn bed after a loss clears the word of the loss', () => {
    const { bot } = body();
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
    bot.emit('message', said('block.minecraft.spawn.not_valid'));
    bot.placeMemory.noteBedLeft({ x: 40, y: 64, z: 2 }, 'respawn', 'gate');
    expect(bot.placeMemory.lastDeath() ?? '').not.toContain('使えなかった');
  });
});

describe('what the note of a bed says as the beds change hands (review points 7 and the old beds)', () => {
  it('a bed left to carry that is the respawn point keeps the respawn note (it is not told as a bed to take up later)', () => {
    const { bot } = body();
    bot.placeMemory.remember('bed', { x: 5, y: 64, z: 2 }, { keep: 'respawn', note: RESPAWN_NOTE });
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'carry');
    expect(respawnOf(bot)).toMatchObject({ note: RESPAWN_NOTE });
  });

  it('a kept bed slept in again stays a kept bed when the server says the point is set (the note is not turned into the plain one)', () => {
    const { bot, beds } = body();
    bot.placeMemory.noteBedLeft({ x: 0, y: 64, z: 0 }, 'respawn', 'gate');
    beds.add('0,64,0');
    bot.emit('message', said('block.minecraft.set_spawn'));
    expect(respawnOf(bot)).toMatchObject({ position: { x: 0, y: 64, z: 0 }, note: RESPAWN_KEPT_GATE_NOTE });
  });

  it('an old bed slept in again is a kept bed again (and the one that was the point becomes the old one); with no place named a kept note is kept', () => {
    const { bot } = body();
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
    bot.placeMemory.noteBedLeft({ x: 300, y: 64, z: 2 }, 'respawn', 'stronghold');
    expect(bot.placeMemory.state.places.find((place: any) => place.position.x === 5).note).toBe(BED_OLD_RESPAWN_NOTE);
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn');
    expect(respawnOf(bot)).toMatchObject({ position: { x: 5, y: 64, z: 2 }, note: RESPAWN_KEPT_NOTE });
    expect(bot.placeMemory.state.places.find((place: any) => place.position.x === 300).note).toBe(BED_OLD_RESPAWN_NOTE);
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn', 'gate');
    bot.placeMemory.noteBedLeft({ x: 5, y: 64, z: 2 }, 'respawn');
    expect(respawnOf(bot).note).toBe(RESPAWN_KEPT_GATE_NOTE);
  });

  it('an old bed or one left to carry that goes (taken up, broken) is forgotten, with no word of a lost respawn; a bed of no note is left alone', () => {
    const { bot } = body();
    bot.placeMemory.remember('bed', { x: 5, y: 64, z: 2 }, { note: BED_OLD_RESPAWN_NOTE });
    bot.placeMemory.remember('bed', { x: 40, y: 64, z: 2 }, { note: BED_CARRY_NOTE });
    bot.placeMemory.remember('bed', { x: 80, y: 64, z: 2 });
    for (const x of [5, 40, 80]) bot.emit('blockUpdate', { name: 'red_bed' }, { name: 'air', position: new Vec3(x, 64, 2) });
    expect(bot.placeMemory.state.places.filter((place: any) => place.kind === 'bed').map((place: any) => place.position.x)).toEqual([80]);
    expect(bot.placeMemory.lastDeath()).toBeUndefined();
  });
});
