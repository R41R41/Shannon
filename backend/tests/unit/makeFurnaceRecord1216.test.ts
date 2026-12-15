import { afterEach, describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { furnace } from '../../src/services/minebot/utils/primitives/furnace.js';
import { planFurnaceTake, smeltSecondsOf } from '../../src/services/minebot/utils/primitives/makeFurnace.js';
import { backgroundJobs } from '../../src/services/minebot/execution/backgroundJobs.js';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';

// 12/16: the record of a batch keeps the seconds one item takes; a take takes its items off a record that was kept as written.
let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; });
const cell = { x: 10, y: 64, z: 8 };
/** A window that gave no burn or progress packet (an early take is a short look): the record is not rewritten from it. */
const silent = (g: Ground) => { const open = g.bot.openFurnace.bind(g.bot); g.bot.openFurnace = async (block: any) => { const window = await open(block); window.totalFuel = null; window.totalProgress = null; return window; }; };

describe('a take takes its items off a batch kept as written (M2)', () => {
  it('9 items due in 40 s, 4 of them in the output slot: the record keeps 5 (the five that are not done)', async () => {
    const g = ground = createGround({ pathfinder: false }); g.start(); g.set(10, 64, 8, 'furnace'); silent(g);
    g.furnaceAt(new Vec3(10, 64, 8)).input = { name: 'raw_iron', count: 5, type: g.mcData.itemsByName.raw_iron.id };
    g.furnaceAt(new Vec3(10, 64, 8)).output = { name: 'iron_ingot', count: 4, type: g.mcData.itemsByName.iron_ingot.id };
    g.bot.activeFurnaces = [{ pos: { ...cell }, item: 'raw_iron', count: 9, startedAt: Date.now() - 50_000, readyAt: Date.now() + 40_000, dimension: String(g.bot.game?.dimension ?? ''), smeltSecondsEach: 10 }];
    const outcome = await furnace(stepContext(g.bot), { at: cell, take: 'output' });
    expect(outcome.ok).toBe(true);
    expect(g.countOf('iron_ingot')).toBe(4);
    const kept = g.bot.activeFurnaces.find((batch: any) => batch.pos.x === 10);
    expect(kept?.count).toBe(5);
    expect(kept?.smeltSecondsEach).toBe(10);
  });
  it('taking more than the record counts as done takes off only what it counts (a record from a window read does not count the output)', async () => {
    const g = ground = createGround({ pathfinder: false }); g.start(); g.set(10, 64, 8, 'furnace'); silent(g);
    g.furnaceAt(new Vec3(10, 64, 8)).input = { name: 'raw_iron', count: 5, type: g.mcData.itemsByName.raw_iron.id };
    g.furnaceAt(new Vec3(10, 64, 8)).output = { name: 'iron_ingot', count: 8, type: g.mcData.itemsByName.iron_ingot.id };
    g.bot.activeFurnaces = [{ pos: { ...cell }, item: 'raw_iron', count: 9, startedAt: Date.now() - 50_000, readyAt: Date.now() + 40_000, dimension: String(g.bot.game?.dimension ?? ''), smeltSecondsEach: 10 }];
    await furnace(stepContext(g.bot), { at: cell, take: 'output' });
    expect(g.bot.activeFurnaces.find((batch: any) => batch.pos.x === 10)?.count).toBe(4);   // 9 minus the 5 the record counted as done
  });
});

describe('the seconds one item takes (smeltSecondsEach)', () => {
  const now = 7_000_000;
  const batch = (extra: object = {}) => ({ pos: { x: 5, y: 64, z: 0 }, item: 'raw_iron', count: 8, readyAt: now + 40_000, dimension: 'overworld', ...extra });
  it('the record wins over the block at its place, and an old record reads the block', () => {
    const bot: any = { blockAt: () => ({ name: 'furnace' }) };
    expect(smeltSecondsOf(bot, batch({ smeltSecondsEach: 5 }) as any)).toBe(5);
    expect(smeltSecondsOf(bot, batch() as any)).toBe(10);
    expect(smeltSecondsOf({ blockAt: () => ({ name: 'blast_furnace' }) }, batch() as any)).toBe(5);
    expect(smeltSecondsOf({ blockAt: () => null }, batch() as any)).toBe(10);
  });
  it('the same seconds left over a shorter time each leave fewer items done: a blast furnace record is waited for longer than a furnace one', () => {
    const blast = planFurnaceTake(new Map([['iron_ingot', 4]]), [batch({ smeltSecondsEach: 5 }) as any], now, null, b => smeltSecondsOf({ blockAt: () => null }, b));
    const plain = planFurnaceTake(new Map([['iron_ingot', 4]]), [batch({ smeltSecondsEach: 10 }) as any], now, null, b => smeltSecondsOf({ blockAt: () => null }, b));
    expect(blast?.[0].waitS).toBe(20);   // 8 items due in 40 s, 5 s each: the fourth is done 20 s from now
    expect(plain?.[0].waitS).toBe(0);    // 10 s each: four are done already
  });
  it('the jobs list says it, 10 for a record that has none', () => {
    const bot: any = { game: { dimension: 'overworld' }, activeFurnaces: [{ ...batch({ smeltSecondsEach: 5 }), startedAt: now - 1000 }, { ...batch(), pos: { x: 6, y: 64, z: 0 }, startedAt: now - 1000 }] };
    const jobs = backgroundJobs(bot, now);
    expect(jobs.map(job => job.smeltSecondsEach)).toEqual([5, 10]);
  });
});
