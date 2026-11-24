import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeHandsSim, type Ground, type HandsSim, type Stack } from '../helpers/handsSim.js';
import { vertical, type VerticalArgs } from '../../src/services/minebot/utils/primitives/vertical.js';
import { pillarUp } from '../../src/services/minebot/utils/primitives/pillarUp.js';
import { laidSneaking, opensOnClick, creatureInCell } from '../../src/services/minebot/utils/primitives/placeFaces.js';
import { feetCell } from '../../src/services/minebot/utils/localMap.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// A block set against the top of a crafting table (or a furnace) the body put down was never laid: the right click opens the table, the server sends no
// block update, and the place waited out its 1.5 s twice (the climb stopped as place_unconfirmed). Here the server does that: a click on a station
// opens it unless the body sneaks. The body lays against another face when there is one, and sneaks when the station is the only one.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const PICK: Stack = { name: 'iron_pickaxe', count: 1 };
const DIG = ['stone', 'andesite', 'dirt', 'gravel'];
type Layer = (x: number, y: number, z: number) => string | null | undefined;
const cell = (name: string | null, x: number, y: number, z: number): Layer => (a, b, c) => (a === x && b === y && c === z ? name : undefined);
const world = (top: number, layers: Layer[]): Ground => (x, y, z) => {
  for (const layer of layers) { const name = layer(x, y, z); if (name !== undefined) return name; }
  if (Math.abs(x) > 40 || Math.abs(z) > 40) return null;
  return y < top ? 'stone' : 'air';
};
const ctxOf = (sim: HandsSim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 120_000, facing: 'north', base: feetCell(sim.bot)! });
async function drive<T>(sim: HandsSim, promise: Promise<T>, maxMs = 120_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
/** The server of a body that sneaks or does not: a click on a station opens it (nothing is laid) unless the body sneaks. */
function stationServer(sim: HandsSim) {
  const seen = { opened: 0, sneakingWhenLaid: [] as boolean[] };
  const real = sim.bot.placeBlock;
  sim.bot.placeBlock = async (reference: any, face: any, ...rest: any[]) => {
    if (opensOnClick(reference) && !sim.bot.getControlState('sneak')) {
      seen.opened++;
      await new Promise(resolve => setTimeout(resolve, 1500));
      throw new Error('No block has been placed : the server did not answer within 1500ms (something may be standing in the way)');
    }
    if (opensOnClick(reference)) seen.sneakingWhenLaid.push(true);
    return real(reference, face, ...rest);
  };
  return seen;
}
const stairsWest: VerticalArgs = { dir: 'up', shape: 'stairs', toward: 'west', toY: 65, canDig: DIG, canPlace: ['cobblestone'], liquid: 'stop' };
const items: Stack[] = [PICK, { name: 'cobblestone', count: 20 }];

describe('a place against a block that opens on a click', () => {
  it('names the blocks that open, and not the rock', () => {
    for (const name of ['crafting_table', 'furnace', 'chest', 'oak_door', 'lever', 'white_bed']) expect(opensOnClick({ name })).toBe(true);
    for (const name of ['stone', 'cobblestone', 'dirt', 'oak_planks', 'iron_ore']) expect(opensOnClick({ name })).toBe(false);
  });

  it('stairs up lay the step against the rock beside it, not the crafting table under it', async () => {
    // The step west of the body (-1,64,0) is an empty cell over a crafting table (-1,63,0); rock is at its north side.
    const sim = makeHandsSim(world(64, [cell('crafting_table', -1, 63, 0), cell('air', -1, 64, 0), cell('stone', -1, 64, -1)]), { start: [0.5, 64, 0.5], items });
    const server = stationServer(sim);
    const outcome = await drive(sim, vertical(ctxOf(sim), stairsWest));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(server.opened).toBe(0);
    expect(sim.nameAt(-1, 64, 0)).toBe('cobblestone');
  });

  it('stairs up lay against the table while sneaking when it is the only face beside the step', async () => {
    const sim = makeHandsSim(world(64, [cell('crafting_table', -1, 63, 0), cell('air', -1, 64, 0)]), { start: [0.5, 64, 0.5], items });
    const server = stationServer(sim);
    const outcome = await drive(sim, vertical(ctxOf(sim), stairsWest));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(server.opened).toBe(0);
    expect(sim.nameAt(-1, 64, 0)).toBe('cobblestone');
    expect(sim.bot.getControlState('sneak')).toBe(false);
  });

  it('a pillar standing on a furnace lays its level (sneaking for the place only)', async () => {
    const sim = makeHandsSim(world(64, [cell('furnace', 0, 64, 0)]), { start: [0.5, 65, 0.5], items: [{ name: 'cobblestone', count: 8 }] });
    const server = stationServer(sim);
    const outcome = await drive(sim, pillarUp(ctxOf(sim), { n: 2, block: 'cobblestone' }));
    expect(outcome.ok, outcome.text).toBe(true);
    expect(server.opened).toBe(0);
    expect(server.sneakingWhenLaid.length).toBeGreaterThan(0);
    expect(sim.bot.getControlState('sneak')).toBe(false);
  });

  it('gives the sneak key back as it was, and does not sneak against rock', async () => {
    vi.useRealTimers();
    const calls: boolean[] = [];
    const bot: any = { setControlState: (_: string, value: boolean) => calls.push(value), getControlState: () => false };
    await laidSneaking(bot, { name: 'stone' }, async () => 1);
    expect(calls).toEqual([]);
    await laidSneaking(bot, { name: 'crafting_table' }, async () => 1);
    expect(calls).toEqual([true, false]);
    const held: any = { setControlState: (_: string, value: boolean) => calls.push(value), getControlState: () => true };
    calls.length = 0;
    await laidSneaking(held, { name: 'crafting_table' }, async () => 1);
    expect(calls).toEqual([]);
  });
});

describe('a creature in the cell of a place', () => {
  it('is found by its box, not by the body, items or arrows', () => {
    const self = { id: 1 };
    const bot: any = { entity: self, entities: {
      1: self, 2: { name: 'zombie', position: { x: 10.7, y: 64, z: 5.5 }, width: 0.6, height: 1.95 },
      3: { name: 'item', position: { x: 10.5, y: 64, z: 5.5 } }, 4: { name: 'arrow', type: 'projectile', position: { x: 10.5, y: 64, z: 5.5 } } } };
    expect(creatureInCell(bot, { x: 10, y: 64, z: 5 })?.name).toBe('zombie');
    expect(creatureInCell(bot, { x: 12, y: 64, z: 5 })).toBeNull();
    expect(creatureInCell(bot, { x: 10, y: 66, z: 5 })).toBeNull();
  });
});

describe('creatureInCell', () => {
  const cell = { x: 0, y: 64, z: 0 };
  const entity = (name: string, extra: Record<string, unknown> = {}) => ({ name, position: { x: 0.5, y: 64, z: 0.5 }, ...extra });
  it('finds a creature whose box is in the cell, and ignores things with no box', async () => {
    const { creatureInCell } = await import('../../src/services/minebot/utils/primitives/placeFaces.js');
    const bot = (e: any) => ({ entity: {}, entities: { 1: e } });
    expect(creatureInCell(bot(entity('zombie')), cell)?.name).toBe('zombie');
    expect(creatureInCell(bot(entity('marker')), cell)).toBeNull();
    expect(creatureInCell(bot(entity('text_display')), cell)).toBeNull();
    expect(creatureInCell(bot(entity('arrow')), cell)).toBeNull();
    expect(creatureInCell(bot(entity('zombie', { position: { x: 3.5, y: 64, z: 0.5 } })), cell)).toBeNull();
  });
});
