import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import {
  DEATHS_CHARACTERS, describeLastDeath, DIGEST_CHARACTERS, DRAGON_PLACES, emptyPlaceMemory, MAX_PLACES, observedDeaths, parsePlaceMemory, placesDigest, rankLost, recordDeath,
  rememberPlace,
} from '../../src/modules/minecraftLearning/places.js';
import { installPlaceMemory } from '../../src/services/minebot/utils/placeMemory.js';
import { captureWorldObservation } from '../../src/services/minebot/cognition/worldFrame.js';

const overworld = 'overworld';
const here = { dimension: overworld, position: { x: 0, y: 64, z: 0 } };

describe('what a long journey comes back to is never given up for room (run 15: 1,500 places of ore, water and lava in half an hour)', () => {
  it('keeps portals, villages, structures, the base and the newest deaths, and gives up the far and old ore first', () => {
    const state = emptyPlaceMemory();
    const t0 = 1_000_000;
    rememberPlace(state, { kind: 'nether_portal', dimension: overworld, position: { x: 900, y: 64, z: 0 }, note: '↔nether(112,70,0)', keep: 'portal' }, t0);
    rememberPlace(state, { kind: 'village', dimension: overworld, position: { x: -800, y: 70, z: 0 } }, t0);
    rememberPlace(state, { kind: 'crafting_table', dimension: overworld, position: { x: 700, y: 64, z: 0 }, keep: 'base' }, t0);
    for (let n = 0; n < 7; n++) rememberPlace(state, { kind: 'death', dimension: overworld, position: { x: n * 50, y: 64, z: 500 } }, t0 + n);
    // Ore near the body seen just now, and ore far off seen long ago.
    rememberPlace(state, { kind: 'iron_ore', dimension: overworld, position: { x: 3, y: 40, z: 3 } }, t0 + 60 * 60_000, here);
    for (let n = 0; n < MAX_PLACES; n++) rememberPlace(state, { kind: 'coal_ore', dimension: overworld, position: { x: 2000 + n * 10, y: 30, z: 0 } }, t0 + n, here);
    expect(state.places).toHaveLength(MAX_PLACES);
    for (const kind of ['nether_portal', 'village', 'crafting_table', 'iron_ore']) expect(state.places.some(place => place.kind === kind)).toBe(true);
    // The five newest deaths stay; the two oldest could go (coal was the crowded kind, so they did not need to).
    expect(state.places.filter(place => place.kind === 'death').length).toBeGreaterThanOrEqual(5);
    // Of the coal, what lies furthest off went first; the nearest stays.
    expect(state.places.some(place => place.kind === 'coal_ore' && place.position.x === 2000)).toBe(true);
    expect(state.places.some(place => place.kind === 'coal_ore' && place.position.x === 2000 + (MAX_PLACES - 1) * 10)).toBe(false);
  });

  it('takes one portal as one place, and the frames round an end portal as one', () => {
    const state = emptyPlaceMemory();
    for (const [x, y] of [[0, 64], [1, 64], [0, 65], [1, 65], [0, 66], [1, 66]]) rememberPlace(state, { kind: 'nether_portal', dimension: overworld, position: { x, y, z: 0 } }, 1);
    for (let n = 0; n < 12; n++) rememberPlace(state, { kind: 'end_portal_frame', dimension: overworld, position: { x: 100 + (n % 5), y: 30, z: (n * 7) % 5 } }, 1);
    expect(state.places.map(place => place.kind)).toEqual(['nether_portal', 'end_portal_frame']);
  });
});

describe('the remembered places fit what a decision keeps, with what the task needs first', () => {
  it('stays within 560 characters of JSON however many kinds there are (the summary drops a part over 600 whole)', () => {
    const state = emptyPlaceMemory();
    const kinds = ['water', 'lava', 'coal_ore', 'iron_ore', 'copper_ore', 'gold_ore', 'redstone_ore', 'lapis_ore', 'diamond_ore', 'emerald_ore', 'furnace', 'chest'];
    kinds.forEach((kind, n) => rememberPlace(state, { kind, dimension: overworld, position: { x: -1000 - n * 37, y: -54, z: 1000 + n * 41 } }, 1));
    const digest = placesDigest(state, here.position, overworld, 10);
    expect(JSON.stringify(digest).length).toBeLessThanOrEqual(DIGEST_CHARACTERS);
    expect(Object.keys(digest).length).toBeGreaterThan(5);
  });

  it('for the dragon, puts the base, the portal with its pair, the stronghold, the fortress and the village first', () => {
    const state = emptyPlaceMemory();
    for (let n = 0; n < 12; n++) rememberPlace(state, { kind: `kind_${n}`, dimension: overworld, position: { x: n, y: 64, z: n } }, 1);
    rememberPlace(state, { kind: 'bed', dimension: overworld, position: { x: 400, y: 64, z: 0 }, keep: 'respawn', note: 'リスポーン地点' }, 1);
    rememberPlace(state, { kind: 'crafting_table', dimension: overworld, position: { x: 450, y: 64, z: 0 }, keep: 'base', note: '拠点' }, 1);
    rememberPlace(state, { kind: 'nether_portal', dimension: overworld, position: { x: 600, y: 64, z: 0 }, keep: 'portal', note: '↔nether(-1234,64,-5678)' }, 1);
    rememberPlace(state, { kind: 'stronghold', dimension: overworld, position: { x: 1500, y: 20, z: -900 } }, 1);
    rememberPlace(state, { kind: 'village', dimension: overworld, position: { x: -300, y: 70, z: 10 } }, 1);
    const digest = placesDigest(state, here.position, overworld, 10, { ensure: DRAGON_PLACES });
    expect(digest.respawn).toBe('400m 東 (400,64,0) bed リスポーン地点');
    expect(digest.base).toBe('450m 東 (450,64,0) crafting_table 拠点');
    // Each place once: the base is not said again as the nearest crafting table, nor the respawn as the nearest bed.
    expect(digest.crafting_table).toBeUndefined(); expect(digest.bed).toBeUndefined();
    expect(digest.nether_portal).toContain('↔nether(-1234,64,-5678)');
    expect(digest.stronghold).toBeDefined(); expect(digest.village).toBeDefined();
    expect(JSON.stringify(digest).length).toBeLessThanOrEqual(DIGEST_CHARACTERS);
  });
});

describe('a death kept as one record (run 15 died four times and never went back)', () => {
  it('says how long ago, where, of what, what was dropped and how long it may still lie there', () => {
    const state = emptyPlaceMemory();
    const at = 10_000_000;
    recordDeath(state, { at, dimension: overworld, position: { x: 100, y: 64, z: -20 }, cause: 'Shannon was slain by Zombie',
      lost: [{ name: 'iron_pickaxe', count: 1 }, { name: 'bread', count: 5 }, { name: 'coal', count: 9 }, { name: 'torch', count: 12 }, { name: 'cobblestone', count: 64 }], nearMs: 60_000 });
    const line = describeLastDeath(state, at + 3 * 60_000, here)!;
    expect(line).toMatch(/^3分前 overworld \(100,64,-20\) 102m 東「/);
    expect(line).toContain('「Shannon was slain by Zombie」');
    expect(line).toContain('iron_pickaxe×1, bread×5, coal×9, torch×12 ほか1種');
    expect(line).toContain('最長約4分');
    expect(line).toContain('拾いに戻れる');
    expect(line.length).toBeLessThanOrEqual(200);
    state.deaths![0].nearMs = 5 * 60_000;
    expect(describeLastDeath(state, at + 6 * 60_000, here)).toContain('消えた見込み');
    expect(describeLastDeath(state, at + 31 * 60_000, here)).toBeUndefined();
    // Far off the whole time, the items did not age: still worth going back for after half an hour.
    state.deaths![0].nearMs = 0;
    expect(describeLastDeath(state, at + 40 * 60_000, here)).toContain('拾いに戻れる');
    // Read back from disk as written.
    expect(parsePlaceMemory(JSON.parse(JSON.stringify(state))).deaths).toEqual(state.deaths);
    // A day on, it is no longer said.
    expect(describeLastDeath(state, at + 25 * 60 * 60_000, here)).toBeUndefined();
  });

  it('keeps what to do at the end of the line when the line is long (fewer names, a shorter cause)', () => {
    const state = emptyPlaceMemory();
    recordDeath(state, { at: 0, dimension: 'the_nether', position: { x: -12345, y: 120, z: 23456 },
      cause: 'Shannon was shot by Wither Skeleton using Bow of Unbelievable Length', nearMs: 0,
      lost: ['netherite_pickaxe', 'diamond_chestplate', 'golden_carrot', 'blaze_rod', 'ender_pearl', 'obsidian'].map((name, n) => ({ name, count: n + 1 })) });
    const line = describeLastDeath(state, 60_000, { dimension: 'the_nether', position: { x: 0, y: 64, z: 0 } })!;
    expect(line.length).toBeLessThanOrEqual(200);
    expect(line.endsWith('→拾いに戻れる')).toBe(true);
  });

  it('tells the rods, pearls, diamonds and armour first, and what the rest holds of note (11/15c: c1 was told carrot, chicken, crafting_table, diamond_pickaxe ほか25種)', () => {
    const state = emptyPlaceMemory();
    const c1 = [['carrot', 1], ['chicken', 1], ['crafting_table', 1], ['diamond_pickaxe', 1], ['blaze_rod', 5], ['iron_helmet', 1], ['iron_chestplate', 1],
      ['iron_leggings', 1], ['iron_boots', 1], ['cobblestone', 40], ['ender_pearl', 2], ['bread', 3], ['white_bed', 7], ['arrow', 20]] as const;
    recordDeath(state, { at: 0, dimension: 'overworld', position: { x: 0, y: 64, z: 0 }, nearMs: 0, lost: [{ name: 'bread', count: 2 }] });
    recordDeath(state, { at: 60_000, dimension: 'the_nether', position: { x: 149, y: 74, z: 75 }, cause: 'Shannon was burned to a crisp whilst fighting Blaze', nearMs: 0,
      lost: rankLost(c1.map(([name, count]) => ({ name, count }))) });
    expect(state.deaths!.at(-1)!.lost.map(item => item.name)).toEqual(['blaze_rod', 'ender_pearl', 'diamond_pickaxe', 'iron_boots', 'iron_chestplate', 'iron_helmet',
      'iron_leggings', 'arrow', 'white_bed', 'carrot', 'chicken', 'crafting_table', 'bread', 'cobblestone']);
    const deaths = observedDeaths(state, 2 * 60_000);
    expect(deaths.at(-1)!.lostItems).toEqual(['blaze_rod×5', 'ender_pearl×2', 'diamond_pickaxe×1', 'iron_boots×1', 'ほか10種']);
    expect(deaths.at(-1)!.alsoCut).toEqual(['iron_chestplate×1', 'iron_helmet×1']);
    // Every entry is in a form the head reads (minecraftDeathReturn's ITEM and MORE): a note beside 「ほかN種」 hid the kinds cut from it (11/15e).
    expect(deaths.at(-1)!.lostItems.every(item => /^([a-z_]+)×(\d+)$/u.test(item) || /^ほか(\d+)種$/u.test(item))).toBe(true);
    // An older death keeps the short form; the whole stays within what a decision's summary keeps.
    expect(deaths[0]!.lostItems).toEqual(['bread×2']);
    expect(deaths[0]!.alsoCut).toBeUndefined();
    expect(JSON.stringify(deaths).length).toBeLessThanOrEqual(DEATHS_CHARACTERS);
    // The head reads the counts of the named entries (minecraftDeathReturn's dropped and countIn): the rods are among them.
    const counted = deaths.at(-1)!.lostItems.flatMap(item => { const found = /^([a-z_]+)×(\d+)$/u.exec(item); return found ? [[found[1], Number(found[2])]] : []; });
    expect(counted).toContainEqual(['blaze_rod', 5]);
    const line = describeLastDeath(state, 2 * 60_000, { dimension: 'overworld', position: { x: 0, y: 64, z: 0 } })!;
    expect(line).toContain('落とした物: blaze_rod×5, ender_pearl×2, diamond_pickaxe×1, iron_boots×1 ほか10種');
    // With room (no cause), the line says what the rest holds of note by name only: the head's reading of this part when world.deaths says
    // nothing (minecraftDeathReturn's dropped) counts none of the note's names twice.
    const roomy = emptyPlaceMemory();
    recordDeath(roomy, { at: 60_000, dimension: 'the_nether', position: { x: 149, y: 74, z: 75 }, nearMs: 0, lost: c1.map(([name, count]) => ({ name, count })) });
    const told = describeLastDeath(roomy, 2 * 60_000, { dimension: 'overworld', position: { x: 0, y: 64, z: 0 } })!;
    expect(told).toContain('落とした物: blaze_rod×5, ender_pearl×2, diamond_pickaxe×1, iron_boots×1 ほか10種（うち iron_chestplate・iron_helmet など）。');
    expect(/落とした物: ([^。]*)。/u.exec(told)![1]!.match(/[a-z_]+×\d+|ほか\d+種/gu)).toEqual(['blaze_rod×5', 'ender_pearl×2', 'diamond_pickaxe×1', 'iron_boots×1', 'ほか10種']);
    expect(line.length).toBeLessThanOrEqual(200);
    expect(line.endsWith('→拾いに戻れる')).toBe(true);
  });
});

/** A body enough for the place memory: events, a pack, blocks by position. */
function body() {
  const blocks = new Map<string, { name: string }>();
  const slots: any[] = [];
  const bot: any = Object.assign(new EventEmitter(), {
    username: 'Shannon', health: 20, game: { dimension: overworld }, entity: { position: new Vec3(10.5, 64, 10.5) },
    registry: { blocksByName: {} }, inventory: { slots }, entities: {},
    blockAt: (position: Vec3) => { const block = blocks.get(position.floored().toString()); return block ? { ...block, position } : { name: 'air', position }; },
    placeBlock: vi.fn(async (reference: any, face: Vec3) => { blocks.set(reference.position.plus(face).toString(), { name: bot.nextPlaced }); }),
  });
  installPlaceMemory(bot);
  const ticks = (n: number) => { for (let i = 0; i < n; i++) bot.emit('physicsTick'); };
  return { bot, blocks, slots, ticks };
}

describe('the body notes its deaths, its base, its portals and its chests as they happen', () => {
  it('records what was carried, the death message in either order, and drops nothing when the pack comes back (keepInventory)', async () => {
    vi.useFakeTimers();
    try {
      const { bot, slots, ticks } = body();
      slots[9] = { name: 'cobblestone', count: 64 }; slots[36] = { name: 'iron_pickaxe', count: 1 }; slots[5] = { name: 'iron_helmet', count: 1 };
      ticks(20);
      bot.emit('message', { translate: 'death.attack.lava', with: [{ toString: () => 'Shannon' }], toString: () => 'Shannon tried to swim in lava' });
      bot.health = 0; slots.length = 0; bot.emit('death');
      const death = bot.placeMemory.state.deaths.at(-1);
      expect(death).toMatchObject({ dimension: overworld, position: { x: 10, y: 64, z: 10 }, cause: 'Shannon tried to swim in lava' });
      expect(death.lost.map((item: any) => item.name)).toEqual(['iron_helmet', 'iron_pickaxe', 'cobblestone']);
      expect(bot.placeMemory.lastDeath()).toContain('拾いに戻れる');
      // Somebody else's death is not ours.
      bot.emit('message', { translate: 'death.attack.mob', with: [{ toString: () => 'Steve' }], toString: () => 'Steve was slain' });
      // Respawned with the pack: nothing lies there.
      bot.health = 20; slots[9] = { name: 'cobblestone', count: 64 }; slots[36] = { name: 'iron_pickaxe', count: 1 };
      bot.emit('spawn'); vi.advanceTimersByTime(2100);
      expect(bot.placeMemory.state.deaths.at(-1).lost).toEqual([]);
      expect(bot.placeMemory.lastDeath()).toContain('何も落としていない');
    } finally { vi.useRealTimers(); }
  });

  it('counts the five minutes only while near, and calls the items gone once back and none are there', () => {
    const { bot, ticks } = body();
    const now = Date.now();
    recordDeath(bot.placeMemory.state, { at: now - 10_000, dimension: overworld, position: { x: 500, y: 64, z: 0 }, lost: [{ name: 'bread', count: 3 }], nearMs: 0 });
    ticks(40);
    expect(bot.placeMemory.state.deaths.at(-1).nearMs).toBe(0); // 490 blocks off
    bot.entity.position = new Vec3(501, 64, 0); bot.entities = { 7: { name: 'item', position: new Vec3(500, 64, 0) } };
    ticks(20);
    expect(bot.placeMemory.state.deaths.at(-1).cleared).toBeUndefined();
    bot.entities = {};
    ticks(20);
    expect(bot.placeMemory.state.deaths.at(-1).cleared).toBe(true);
  });

  it('keeps the first crafting table, bed and furnace it sets down as its base (told by the world, whoever placed the call)', () => {
    const { bot, ticks } = body();
    const appear = (name: string, at: Vec3) => bot.emit('blockUpdate', { name: 'air', position: at }, { name, position: at });
    // Not held: someone else's table, or one that fell into view.
    appear('crafting_table', new Vec3(12, 64, 10));
    expect(bot.placeMemory.state.places).toEqual([]);
    bot.heldItem = { name: 'crafting_table' }; ticks(1); bot.heldItem = null;
    appear('crafting_table', new Vec3(12, 64, 11));
    appear('crafting_table', new Vec3(13, 64, 14));
    // Out of reach of the body.
    appear('crafting_table', new Vec3(40, 64, 10));
    const tables = bot.placeMemory.state.places.filter((place: any) => place.kind === 'crafting_table');
    expect(tables.map((place: any) => [place.position.x, place.keep ?? null])).toEqual([[12, 'base'], [13, null]]);
    bot.heldItem = { name: 'white_bed' }; ticks(1);
    appear('white_bed', new Vec3(9, 64, 10));
    expect(bot.placeMemory.state.places.find((place: any) => place.kind === 'bed')).toMatchObject({ keep: 'base', note: '拠点' });
  });

  it('keeps the bed of the respawn point, and lets the one before it be an ordinary bed again', () => {
    const { bot, blocks } = body();
    blocks.set(new Vec3(11, 64, 10).toString(), { name: 'red_bed' });
    bot.emit('message', { translate: 'block.minecraft.set_spawn', toString: () => 'Respawn point set' });
    expect(bot.placeMemory.state.places.find((place: any) => place.kind === 'bed')).toMatchObject({ keep: 'respawn', note: 'リスポーン地点' });
    bot.entity.position = new Vec3(60.5, 64, 10.5); blocks.set(new Vec3(61, 64, 10).toString(), { name: 'blue_bed' });
    bot.emit('message', { translate: 'block.minecraft.set_spawn', toString: () => 'Respawn point set' });
    const beds = bot.placeMemory.state.places.filter((place: any) => place.kind === 'bed');
    expect(beds.map((place: any) => [place.position.x, place.keep ?? null, place.note ?? null])).toEqual([[11, null, null], [61, 'respawn', 'リスポーン地点']]);
  });

  it('pairs the two ends of a portal gone through', () => {
    const { bot, blocks, ticks } = body();
    blocks.set(new Vec3(10, 64, 10).toString(), { name: 'nether_portal' });
    ticks(5);
    // The spawn comes with the health; the new position a moment later.
    bot.game.dimension = 'the_nether'; bot.emit('spawn'); bot.entity.position = new Vec3(1.5, 70, 1.5);
    ticks(10);
    const portals = bot.placeMemory.state.places.filter((place: any) => place.kind === 'nether_portal');
    expect(portals).toEqual([
      expect.objectContaining({ dimension: overworld, position: { x: 10, y: 64, z: 10 }, keep: 'portal', note: '↔nether(1,70,1)' }),
      expect.objectContaining({ dimension: 'the_nether', position: { x: 1, y: 70, z: 1 }, keep: 'portal', note: '↔overworld(10,64,10)' }),
    ]);
  });

  it('pairs them when the body comes out standing inside the other end, as the game sets it down, both ways (11/15c: no ↔ in any trial)', () => {
    const { bot, blocks, ticks } = body();
    blocks.set(new Vec3(10, 64, 10).toString(), { name: 'nether_portal' });
    blocks.set(new Vec3(1, 70, 1).toString(), { name: 'nether_portal' });
    ticks(80);
    bot.game.dimension = 'the_nether'; bot.entity.position = new Vec3(1.5, 70, 1.5); bot.emit('spawn');
    ticks(80);
    const pairs = () => bot.placeMemory.state.places.filter((place: any) => place.kind === 'nether_portal').map((place: any) => [place.dimension, place.note]);
    expect(pairs()).toEqual([[overworld, '↔nether(1,70,1)'], ['the_nether', '↔overworld(10,64,10)']]);
    // And back: out of the Nether end, set down inside the overworld one.
    bot.game.dimension = overworld; bot.entity.position = new Vec3(10.5, 64, 10.5); bot.emit('spawn');
    ticks(20);
    expect(pairs()).toEqual([[overworld, '↔nether(1,70,1)'], ['the_nether', '↔overworld(10,64,10)']]);
    // Stood in a portal, died, woke up elsewhere in a portal: not a pair.
    const other = body();
    other.blocks.set(new Vec3(10, 64, 10).toString(), { name: 'nether_portal' });
    other.blocks.set(new Vec3(1, 70, 1).toString(), { name: 'nether_portal' });
    other.ticks(10);
    other.bot.health = 0; other.bot.emit('death');
    other.bot.health = 20; other.bot.game.dimension = 'the_nether'; other.bot.entity.position = new Vec3(1.5, 70, 1.5); other.bot.emit('spawn'); other.ticks(20);
    expect(other.bot.placeMemory.state.places.filter((place: any) => place.kind === 'nether_portal' && place.note)).toEqual([]);
  });

  it('does not pair a portal with a respawn after dying beside it', () => {
    const { bot, blocks, ticks } = body();
    blocks.set(new Vec3(10, 64, 10).toString(), { name: 'nether_portal' });
    ticks(5);
    bot.health = 0; bot.emit('death');
    bot.health = 20; bot.game.dimension = 'the_nether'; bot.emit('spawn'); bot.entity.position = new Vec3(1.5, 70, 1.5); ticks(10);
    expect(bot.placeMemory.state.places.filter((place: any) => place.kind === 'nether_portal')).toEqual([]);
  });

  it('notes what a chest holds when it is opened and closed', () => {
    vi.useFakeTimers();
    try {
      const { bot } = body();
      bot.blockAtCursor = () => ({ name: 'chest', position: new Vec3(14, 64, 10) });
      const window: any = { containerItems: () => [{ name: 'iron_ingot', count: 12 }, { name: 'bread', count: 5 }, { name: 'iron_ingot', count: 3 }] };
      bot.currentWindow = window; bot.emit('windowOpen', window);
      vi.advanceTimersByTime(600);
      expect(bot.placeMemory.state.places.find((place: any) => place.kind === 'chest').note).toBe('中身: iron_ingot×15 bread×5');
      window.containerItems = () => [];
      bot.emit('windowClose', window);
      expect(bot.placeMemory.state.places.find((place: any) => place.kind === 'chest').note).toBe('中身: 空');
    } finally { vi.useRealTimers(); }
  });

  it('gives the deaths of the last day as records for the API, newest last, within 580 characters', () => {
    const state = emptyPlaceMemory();
    const now = 100 * 24 * 60 * 60_000;
    recordDeath(state, { at: now - 2 * 24 * 60 * 60_000, dimension: overworld, position: { x: 0, y: 0, z: 0 }, lost: [], nearMs: 0 });
    for (let n = 0; n < 4; n++) recordDeath(state, { at: now - (4 - n) * 60_000, dimension: 'minecraft:the_nether', position: { x: n, y: 70, z: -n },
      cause: 'Shannon was burnt to a crisp whilst fighting Blaze and a very long name', nearMs: 0,
      lost: ['netherite_sword', 'diamond_helmet', 'blaze_rod', 'ender_pearl', 'obsidian', 'bread'].map((name, k) => ({ name, count: k + 1 })) });
    const deaths = observedDeaths(state, now);
    expect(JSON.stringify(deaths).length).toBeLessThanOrEqual(580);
    expect(deaths.length).toBeGreaterThan(0);
    expect(deaths.at(-1)).toEqual({ at: new Date(now - 60_000).toISOString(), position: { x: 3, y: 70, z: -3 }, dimension: 'the_nether',
      cause: 'Shannon was burnt to a crisp whilst fighting Blaze and a ver', lostItems: ['ender_pearl×4', 'blaze_rod×3', 'obsidian×5', 'diamond_helmet×2', 'ほか2種'], alsoCut: ['netherite_sword×1'] });
    // The one two days old is not among them.
    expect(deaths.every(death => death.dimension === 'the_nether')).toBe(true);
  });

  it('puts the last death in the observation as one line', () => {
    const { bot } = body();
    recordDeath(bot.placeMemory.state, { at: Date.now() - 60_000, dimension: overworld, position: { x: 20, y: 64, z: 10 }, lost: [{ name: 'bread', count: 2 }], nearMs: 60_000 });
    const world = captureWorldObservation(bot);
    expect(world.lastDeath).toMatch(/^1分前 overworld \(20,64,10\) 10m 東 落とした物: bread×2/);
    expect(world.deaths).toEqual([expect.objectContaining({ position: { x: 20, y: 64, z: 10 }, dimension: overworld, lostItems: ['bread×2'] })]);
  });
});
