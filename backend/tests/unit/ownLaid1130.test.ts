import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetOwnLaid, isOwnDam, isOwnLaid, markOwnDam, noteOwnLaid, ownLaidCount, OWN_KEPT, OWN_TTL_MS } from '../../src/services/minebot/utils/primitives/ownLaid.js';
import { humanBuiltNear } from '../../src/services/minebot/utils/primitives/builtGuard.js';
import { installPromptPlace } from '../../src/services/minebot/utils/promptPlace.js';
import { createMotorPort } from '../../src/services/minebot/execution/ActionExecution.js';

// 11/30, the second review of the dig fix: what the body laid itself is written down in ONE place (its placeBlock, utils/promptPlace, when the server answered and the block stood), kept for the
// native body, bounded, and dropped when the cell is something else, in another dimension, or the record is old. A failed place and a block another player laid never come into it.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); vi.setSystemTime(new Date('2026-11-30T12:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

const keyOf = (c: { x: number; y: number; z: number }) => `${c.x},${c.y},${c.z}`;
/** A body with a world of named blocks (a Map), a dimension, and the events of a block update. */
function body(dimension = 'overworld') {
  const blocks = new Map<string, string>();
  const bot: any = Object.assign(new EventEmitter(), {
    game: { dimension }, blocks,
    blockAt: (p: { x: number; y: number; z: number }) => { const name = blocks.get(keyOf({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })); return name ? { name, position: p } : null; },
  });
  return bot;
}
const at = (x: number, y: number, z: number) => ({ x, y, z });

describe('the list of what the body laid (ownLaid)', () => {
  it('a block noted is the body\'s while it stands as it was laid; another block at the cell, or a block update that changes it, ends the record', () => {
    const bot = body();
    bot.blocks.set('1,64,0', 'cobblestone');
    noteOwnLaid(bot, at(1, 64, 0));
    expect(isOwnLaid(bot, at(1, 64, 0))).toBe(true);
    expect(isOwnLaid(bot, at(1, 64, 0), 'cobblestone')).toBe(true);
    expect(isOwnLaid(bot, at(1, 64, 0), 'oak_planks')).toBe(false);   // a person put something else there
    expect(isOwnLaid(bot, at(1, 64, 0))).toBe(false);                 // and the record went with it
    noteOwnLaid(bot, at(2, 64, 0), 'stone');
    bot.blocks.set('2,64,0', 'stone');
    expect(isOwnLaid(bot, at(2, 64, 0))).toBe(true);
    bot.emit('blockUpdate', { name: 'stone' }, { name: 'air', position: new Vec3(2, 64, 0) });   // broken
    bot.blocks.delete('2,64,0');
    expect(isOwnLaid(bot, at(2, 64, 0))).toBe(false);
    noteOwnLaid(bot, at(3, 64, 0), 'stone');
    bot.emit('blockUpdate', { name: 'air' }, { name: 'stone', position: new Vec3(3, 64, 0) });   // the same block (the body's own place told by the server): kept
    expect(isOwnLaid(bot, at(3, 64, 0), 'stone')).toBe(true);
  });

  it('a record is kept for 3 hours and no longer', () => {
    const bot = body();
    noteOwnLaid(bot, at(1, 64, 0), 'stone');
    vi.setSystemTime(Date.now() + OWN_TTL_MS - 1000);
    expect(isOwnLaid(bot, at(1, 64, 0), 'stone')).toBe(true);
    vi.setSystemTime(Date.now() + 2000);
    expect(isOwnLaid(bot, at(1, 64, 0), 'stone')).toBe(false);
  });

  it('at most OWN_KEPT cells are kept: the oldest go first, the newest stay', () => {
    const bot = body();
    for (let i = 0; i < OWN_KEPT + 50; i++) noteOwnLaid(bot, at(i, 64, 0), 'stone');
    expect(ownLaidCount(bot)).toBeLessThanOrEqual(OWN_KEPT);
    expect(isOwnLaid(bot, at(0, 64, 0), 'stone')).toBe(false);
    expect(isOwnLaid(bot, at(OWN_KEPT + 49, 64, 0), 'stone')).toBe(true);
  });

  it('a cell is told with the dimension: the Nether\'s cell is not the Overworld\'s', () => {
    const bot = body();
    noteOwnLaid(bot, at(1, 64, 0), 'stone');
    bot.game.dimension = 'the_nether';
    expect(isOwnLaid(bot, at(1, 64, 0), 'stone')).toBe(false);
    bot.game.dimension = 'overworld';
    expect(isOwnLaid(bot, at(1, 64, 0), 'stone')).toBe(true);
  });

  it('it is the native body\'s, not the motor port\'s: written through one port, read through another and through the body', () => {
    const bot = body();
    const first = createMotorPort(bot), second = createMotorPort(bot);
    expect(first).not.toBe(second);
    noteOwnLaid(first, at(1, 64, 0), 'stone');
    expect(isOwnLaid(second, at(1, 64, 0), 'stone')).toBe(true);
    expect(isOwnLaid(bot, at(1, 64, 0), 'stone')).toBe(true);
    forgetOwnLaid(bot, at(1, 64, 0));
    expect(isOwnLaid(first, at(1, 64, 0), 'stone')).toBe(false);
  });

  it('a block laid where a liquid was or against one is a dam (not dug back); the dry bridge block is not; a seal can be marked afterwards', () => {
    const bot = body();
    bot.blocks.set('5,64,5', 'water');
    noteOwnLaid(bot, at(5, 64, 6), 'cobblestone');      // laid beside the water
    noteOwnLaid(bot, at(9, 64, 9), 'cobblestone');      // nothing near
    noteOwnLaid(bot, at(7, 64, 7), 'cobblestone', true); // told: laid where a liquid was
    expect(isOwnDam(bot, at(5, 64, 6), 'cobblestone')).toBe(true);
    expect(isOwnDam(bot, at(9, 64, 9), 'cobblestone')).toBe(false);
    expect(isOwnDam(bot, at(7, 64, 7), 'cobblestone')).toBe(true);
    markOwnDam(bot, at(9, 64, 9));
    expect(isOwnDam(bot, at(9, 64, 9), 'cobblestone')).toBe(true);
    expect(isOwnLaid(bot, at(9, 64, 9), 'cobblestone')).toBe(true);
  });

  it('a bed is laid in one go and fills two cells: both are the body\'s; a door both; a chest next to a chest of its own both', () => {
    const bot = body();
    bot.blocks.set('0,64,0', 'red_bed'); bot.blocks.set('1,64,0', 'red_bed');
    noteOwnLaid(bot, at(0, 64, 0), 'red_bed');
    expect(isOwnLaid(bot, at(1, 64, 0), 'red_bed')).toBe(true);
    bot.blocks.set('5,64,0', 'oak_door'); bot.blocks.set('5,65,0', 'oak_door');
    noteOwnLaid(bot, at(5, 64, 0), 'oak_door');
    expect(isOwnLaid(bot, at(5, 65, 0), 'oak_door')).toBe(true);
    bot.blocks.set('8,64,0', 'chest'); bot.blocks.set('8,64,1', 'chest');
    noteOwnLaid(bot, at(8, 64, 0), 'chest');
    expect(isOwnLaid(bot, at(8, 64, 1), 'chest')).toBe(true);
  });
});

describe('the one place that writes it: the body\'s placeBlock (promptPlace)', () => {
  /** A body whose library answers a placement after `nativeMs`: it sets the block (`becomes`) in the world when it does, or refuses. */
  function placing(nativeMs: number, outcome: 'placed' | 'refused', becomes = 'cobblestone', before?: string) {
    const bot = body();
    if (before) bot.blocks.set('1,64,0', before);
    bot._placeBlockWithOptions = (_reference: unknown, _face: unknown) => new Promise<void>((resolve, reject) => setTimeout(() => {
      if (outcome === 'placed') { bot.blocks.set('1,64,0', becomes); resolve(); } else reject(new Error('No block has been placed : the block is still air'));
    }, nativeMs));
    bot.placeBlock = (reference: unknown, face: unknown) => bot._placeBlockWithOptions(reference, face);
    bot.heldItem = { name: becomes };
    return bot;
  }
  const reference = { position: new Vec3(1, 63, 0), name: 'stone' };
  const up = new Vec3(0, 1, 0);

  it('a place the server answered is written down, with the block that stands there', async () => {
    const bot = placing(20, 'placed');
    installPromptPlace(bot, 500);
    const placed = bot.placeBlock(reference, up);
    await vi.advanceTimersByTimeAsync(30);
    await placed;
    expect(isOwnLaid(bot, at(1, 64, 0), 'cobblestone')).toBe(true);
    expect(isOwnDam(bot, at(1, 64, 0), 'cobblestone')).toBe(false);
  });
  it('a place laid into a liquid (a seal) is written down as a dam', async () => {
    const bot = placing(20, 'placed', 'cobblestone', 'water');
    installPromptPlace(bot, 500);
    const placed = bot.placeBlock(reference, up);
    await vi.advanceTimersByTimeAsync(30);
    await placed;
    expect(isOwnDam(bot, at(1, 64, 0), 'cobblestone')).toBe(true);
  });
  it('a place the library refused, and one the server did not answer in time (even if it stood later), are not written down', async () => {
    const refused = placing(20, 'refused');
    installPromptPlace(refused, 500);
    const failing = refused.placeBlock(reference, up).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(30);
    expect(await failing).toContain('still air');
    expect(isOwnLaid(refused, at(1, 64, 0), 'cobblestone')).toBe(false);
    const slow = placing(400, 'placed');
    installPromptPlace(slow, 100);
    const late = slow.placeBlock(reference, up).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(150);
    expect(await late).toContain('did not answer');
    await vi.advanceTimersByTimeAsync(400);
    expect(isOwnLaid(slow, at(1, 64, 0), 'cobblestone')).toBe(false);
  });
  it('a block that appears in the world with no place of the body\'s (another player\'s) is not written down', () => {
    const bot = placing(1, 'placed');
    installPromptPlace(bot);
    bot.blocks.set('4,64,4', 'oak_planks');
    bot.emit('blockUpdate', { name: 'air' }, { name: 'oak_planks', position: new Vec3(4, 64, 4) });
    expect(isOwnLaid(bot, at(4, 64, 4), 'oak_planks')).toBe(false);
  });
  it('the two ends of a bed laid by the body are both its own', async () => {
    const bot = placing(20, 'placed', 'red_bed');
    bot.blocks.set('2,64,0', 'red_bed');   // the head, put down by the server with the foot
    installPromptPlace(bot, 500);
    const placed = bot.placeBlock(reference, up);
    await vi.advanceTimersByTimeAsync(30);
    await placed;
    expect(isOwnLaid(bot, at(1, 64, 0), 'red_bed')).toBe(true);
    expect(isOwnLaid(bot, at(2, 64, 0), 'red_bed')).toBe(true);
  });
});

describe('what people built near a cell (builtGuard), the body\'s own camp left out', () => {
  const house = (extra: Array<[number, number, number, string]> = []) => {
    const bot = body();
    for (const [x, y, z, name] of extra) bot.blocks.set(`${x},${y},${z}`, name);
    bot.blocks.set('0,63,0', 'oak_planks');
    return bot;
  };
  it('a bed of people within 8 cells is the reason; the body\'s own bed (both ends) is not', () => {
    const people = house([[3, 63, 2, 'red_bed'], [4, 63, 2, 'red_bed']]);
    expect(humanBuiltNear(people, at(0, 63, 0))).toContain('red_bed');
    const mine = house([[3, 63, 2, 'red_bed'], [4, 63, 2, 'red_bed']]);
    noteOwnLaid(mine, at(3, 63, 2), 'red_bed');
    expect(humanBuiltNear(mine, at(0, 63, 0))).toBeNull();
    const oneEnd = house([[3, 63, 2, 'red_bed'], [4, 63, 2, 'red_bed']]);
    noteOwnLaid(oneEnd, at(3, 63, 2), 'red_bed', false);
    oneEnd.blocks.set('4,63,2', 'red_bed');
    expect(humanBuiltNear(oneEnd, at(0, 63, 0))).toBeNull();   // the other end came with it
  });
  it('a chest alone is natural in the Nether, in a dungeon (a spawner) and in a stronghold (cracked bricks); in a house of the Overworld it is a person\'s', () => {
    expect(humanBuiltNear(house([[3, 63, 2, 'chest']]), at(0, 63, 0))).toContain('chest');
    const nether = house([[3, 63, 2, 'chest']]); nether.game.dimension = 'the_nether';
    expect(humanBuiltNear(nether, at(0, 63, 0))).toBeNull();
    expect(humanBuiltNear(house([[3, 63, 2, 'chest'], [-4, 63, 1, 'spawner']]), at(0, 63, 0))).toBeNull();
    expect(humanBuiltNear(house([[3, 63, 2, 'chest'], [-4, 63, 1, 'cracked_stone_bricks']]), at(0, 63, 0))).toBeNull();
    expect(humanBuiltNear(house([[3, 63, 2, 'iron_door']]), at(0, 63, 0))).toContain('iron_door');
  });
  it('a crafting table, a furnace or a bed is a person\'s even in the Nether or beside a spawner (a base is a base)', () => {
    const nether = house([[3, 63, 2, 'crafting_table']]); nether.game.dimension = 'the_nether';
    expect(humanBuiltNear(nether, at(0, 63, 0))).toContain('crafting_table');
    expect(humanBuiltNear(house([[3, 63, 2, 'furnace'], [-4, 63, 1, 'spawner']]), at(0, 63, 0))).toContain('furnace');
  });
  it('a village that cannot be read does not throw: the marks, then the things near decide', () => {
    const bot = house([[3, 63, 2, 'white_bed']]);
    Object.defineProperty(bot, 'landmarks', { get() { throw new Error('unreadable'); }, configurable: true });
    expect(humanBuiltNear(bot, at(0, 63, 0))).toContain('white_bed');
    const empty = house();
    Object.defineProperty(empty, 'landmarks', { get() { throw new Error('unreadable'); }, configurable: true });
    expect(humanBuiltNear(empty, at(0, 63, 0))).toBeNull();
  });
});
