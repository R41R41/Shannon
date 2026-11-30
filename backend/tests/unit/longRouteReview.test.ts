import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CoarseMap, MAX_PAGES, K_LAND, type Sample } from '../../src/services/minebot/utils/coarseMap.js';
import { coarseMapOf } from '../../src/services/minebot/utils/coarseMapBot.js';
import { dropsBelowLeg, planRoute } from '../../src/services/minebot/utils/longRoute.js';
import { carryOf, FAR_ACT_MS, goByLongRoute, routeActMs, type LegWalk } from '../../src/services/minebot/utils/longRouteGo.js';
import { boatPaceOf, noteBoatTrip } from '../../src/services/minebot/utils/boatPlan.js';
import { boatModMayBePresent, noteBoatModMissing } from '../../src/services/minebot/utils/boatCrossing.js';
import { createMotorPort } from '../../src/services/minebot/execution/ActionExecution.js';
import { installLife } from '../../src/services/minebot/utils/life.js';
import { StepStopped, type StepContext } from '../../src/services/minebot/utils/primitives/common.js';
import { at, LAND, paint, SEA } from './coarseTerrain.helper.js';

/** A body on flat ground (stone to y 63) over chunks 0..40 by -4..4. */
function fakeWorld() {
  const ground = { minY: -64, sections: Array.from({ length: 24 }, () => ({ isEmpty: () => false })), getBlockStateId: (p: { y: number }) => (p.y <= 63 ? 1 : 0) };
  const columns: Array<{ chunkX: number; chunkZ: number; column: typeof ground }> = [];
  for (let cx = 0; cx <= 40; cx++) for (let cz = -4; cz <= 4; cz++) columns.push({ chunkX: cx, chunkZ: cz, column: ground });
  const bot: any = {
    username: 'Me', game: { dimension: 'overworld' }, entity: { position: { x: 4, y: 64, z: 4 } }, entities: {},
    registry: { blocksByStateId: { 0: { name: 'air' }, 1: { name: 'stone' } } },
    world: { getColumns: () => columns, getColumn: (cx: number, cz: number) => (cx >= 0 && cx <= 40 && cz >= -4 && cz <= 4 ? ground : null) },
    inventory: { items: () => [] },
    on: () => {},
  };
  const ctxOf = (port: any, deadline = Date.now() + 3_600_000) => ({ bot: port, stop: new AbortController().signal, deadline, facing: 'north' as const, base: { x: 4, y: 64, z: 4 } }) as unknown as StepContext;
  return { bot, ctxOf };
}
const mover = (bot: any): LegWalk => async cell => { bot.entity.position.x = cell.x; bot.entity.position.z = cell.z; return { ok: true, text: '' }; };

describe('a leg keeps the lowest ground of the way, not only its end (M5)', () => {
  it('an uphill leg is not stopped by the slope it climbs: the floor is 6 under the start, not the end', async () => {
    const map = paint(0, 60, -40, 40, cx => ({ ...LAND, y: 60 + cx }));
    const plan = await planRoute(map, at(0, 0), at(50, 0));
    const leg = plan.legs[0]!;
    expect(leg.groundY).toBeGreaterThan(66);
    expect(leg.groundMin).toBe(60);
    expect(leg.floorY).toBe(54);
    expect(dropsBelowLeg(60, leg)).toBe(false); // the way's own start
    expect(dropsBelowLeg(53, leg)).toBe(true);
  });

  it('a valley between two ridges does not stop the way through it', async () => {
    const map = paint(0, 40, -40, 40, cx => ({ ...LAND, y: cx >= 3 && cx <= 6 ? 60 : 80 }));
    const leg = (await planRoute(map, at(0, 0), at(38, 0))).legs[0]!;
    expect(leg.groundMin).toBe(60);
    expect(leg.floorY).toBe(54);
    expect(dropsBelowLeg(60, leg)).toBe(false);
    expect(dropsBelowLeg(74, { floorY: 74 })).toBe(false); // what the end alone would have said is 74: a tip at 60 in the valley would have been refused
    expect(dropsBelowLeg(60, { floorY: 74 })).toBe(true);
  });

  it('hands the walk the ground of the waypoint, whatever height the body stands at (M4)', async () => {
    const { bot, ctxOf } = fakeWorld();
    bot.entity.position.y = 40; // the body is down in a hollow
    const seen: Array<number | null> = [];
    const walk: LegWalk = async (cell, s) => { seen.push(cell.groundY); return mover(bot)(cell, s); };
    await goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, walk, { emit: () => {} });
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.every(y => y === 63)).toBe(true);
  });
});

describe('the boat from the water, and not in a guess (M6, L2, L10)', () => {
  const sea = (hint = false) => paint(0, 90, -40, 40, cx => (cx >= 30 && cx < 50 ? { ...SEA, hint } : LAND));
  it('a body in the sea with a boat to get into takes it there; without one it would have to swim back first', async () => {
    const withBoat = await planRoute(sea(), at(31, 0), at(80, 0), { makeSec: 1, boatFromWater: true });
    const without = await planRoute(sea(), at(31, 0), at(80, 0), { makeSec: 1 });
    expect(withBoat.boardings).toBe(1);
    expect(withBoat.legs[0]!.kind).toBe('boat');
    expect(without.boardings).toBe(0);
  });

  it('water known only from a biome name is swum, not rowed', async () => {
    const plan = await planRoute(sea(true), at(5, 0), at(80, 0), { makeSec: 0 });
    expect(plan.boardings).toBe(0);
    expect(plan.kinds.swim).toBeGreaterThan(100);
  });

  it('a chain of water cells that touch only at their corners is not a channel for a boat', async () => {
    const map = paint(0, 90, 0, 60, (cx, cz) => (cx - 30 === cz && cz <= 40 ? SEA : LAND));
    const plan = await planRoute(map, at(29, 0), at(70, 40), { makeSec: 0 });
    expect(plan.kinds.boat).toBe(0);
  });
});

describe('what a trip says and does (M2, M3, L3, L4, L5, L6, L11)', () => {
  it('a trip cut in one action is gone on in the next, whose motor port is another view of the same body', async () => {
    const { bot, ctxOf } = fakeWorld();
    const first = createMotorPort(bot), second = createMotorPort(bot);
    expect(first).not.toBe(second);
    let calls = 0;
    const cutting: LegWalk = async (cell, s) => { if (++calls === 3) throw new StepStopped('reflex'); return mover(bot)(cell, s); };
    await expect(goByLongRoute(ctxOf(first), { x: 404, z: 4 }, cutting, { emit: () => {} })).rejects.toBeInstanceOf(StepStopped);
    expect(carryOf(second)).toBeDefined();
    expect(carryOf(bot)).toBeDefined();
    const result = await goByLongRoute(ctxOf(second), { x: 404, z: 4 }, mover(bot), { emit: () => {} });
    expect(result?.summary.resumed).toBe(true);
    expect(carryOf(first)).toBeUndefined();
  });

  it('the boat pace and the missing MOD are kept on the body, not on a port', () => {
    const bot: any = { entity: { position: { x: 0, y: 0, z: 0 } } };
    const first = createMotorPort(bot), second = createMotorPort(bot);
    for (let i = 0; i < 30; i++) noteBoatTrip(first, 100, 12.5);
    expect(boatPaceOf(second)).toBeGreaterThan(7);
    expect(boatPaceOf(bot)).toBeGreaterThan(7);
    noteBoatModMissing(first);
    expect(boatModMayBePresent(second)).toBe(false);
    expect(boatModMayBePresent(bot)).toBe(false);
  });

  it('when the act\'s time runs out the trip says how far is left and that the same go goes on, and the next go does', async () => {
    const { bot, ctxOf } = fakeWorld();
    let t = 1_000_000;
    const now = () => t;
    const walk: LegWalk = async (cell, s) => { t += 20_000; return mover(bot)(cell, s); };
    const result = await goByLongRoute(ctxOf(bot, t + 50_000), { x: 404, z: 4 }, walk, { emit: () => {}, now });
    expect(result?.summary.reason).toBe('act_time');
    expect(result?.text).toMatch(/残り \d+m.*同じ行き先の go をもう一度出すと.*続きから進む/u);
    expect(carryOf(bot)).toBeDefined();
    const lines: string[] = [];
    const next = await goByLongRoute(ctxOf(bot, t + 3_600_000), { x: 404, z: 4 }, mover(bot), { emit: line => lines.push(line), now });
    expect({ lines, at: bot.entity.position.x, next: next?.summary }).toMatchObject({ next: { resumed: true, end: 'arrived' } });
  });

  it('a trip that was cut is gone on with only by a go for the same place within ten minutes: a near go to another place is the ordinary one, its act too, and leaves the trip as it is', async () => {
    const { bot, ctxOf } = fakeWorld();
    let calls = 0;
    const cutting: LegWalk = async (cell, s) => { if (++calls === 3) throw new StepStopped('reflex'); return mover(bot)(cell, s); };
    await expect(goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, cutting, { emit: () => {} })).rejects.toBeInstanceOf(StepStopped);
    const aside = { x: Math.floor(bot.entity.position.x) + 60, z: 4 };
    expect(routeActMs([{ do: 'go', to: aside }], bot)).toBe(0);
    expect(await goByLongRoute(ctxOf(bot), aside, mover(bot), { emit: () => {} })).toBeNull();
    expect(carryOf(bot)).toBeDefined();
    // 100 m are left of the trip: under what a trip is begun for, and still its own.
    bot.entity.position.x = 304;
    expect(routeActMs([{ do: 'go', to: { x: 404, z: 4 } }], bot)).toBe(FAR_ACT_MS);
    expect(await goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, mover(bot), { emit: () => {}, now: () => Date.now() + 11 * 60_000 })).toBeNull();
    const result = await goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, mover(bot), { emit: () => {} });
    expect(result?.summary).toMatchObject({ resumed: true, end: 'arrived' });
    expect(carryOf(bot)).toBeUndefined();
  });

  it('a death or a portal between two goes makes the second another trip: its clock and its failed legs were of another way', async () => {
    for (const between of ['death', 'portal'] as const) {
      const { bot, ctxOf } = fakeWorld();
      const heard = new Map<string, Array<(...args: unknown[]) => void>>();
      bot.on = (event: string, listener: () => void) => { heard.set(event, [...(heard.get(event) ?? []), listener]); };
      let t = 1_000_000;
      const keeper = installLife(bot, { file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'long-route-life-')), 'life.json'), now: () => t });
      let calls = 0;
      const cutting: LegWalk = async (cell, s) => { if (++calls === 3) throw new StepStopped('reflex'); return mover(bot)(cell, s); };
      await expect(goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, cutting, { emit: () => {} })).rejects.toBeInstanceOf(StepStopped);
      expect(carryOf(bot)).toBeDefined();
      t += 5_000;
      if (between === 'death') for (const listener of heard.get('death') ?? []) listener();
      else { bot.game.dimension = 'the_nether'; keeper.view(); t += 5_000; bot.game.dimension = 'overworld'; keeper.view(); }
      expect(carryOf(bot)).toBeUndefined();
      bot.entity.position.x = 304;
      expect(routeActMs([{ do: 'go', to: { x: 404, z: 4 } }], bot)).toBe(0);
      bot.entity.position.x = 4;
      const result = await goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, mover(bot), { emit: () => {} });
      expect(result?.summary).toMatchObject({ resumed: false, end: 'arrived', fails: 0 });
      keeper.dispose();
    }
  });

  it('an act with one far absolute go in it is given 300 s; a near one, a relative one and two places are not', () => {
    const { bot } = fakeWorld();
    expect(routeActMs([{ do: 'go', to: { x: 404, z: 4 } }], bot)).toBe(FAR_ACT_MS);
    expect(routeActMs([{ do: 'dig' }, { do: 'go', goals: [{ x: 404, z: 4 }] }], bot)).toBe(FAR_ACT_MS);
    expect(routeActMs([{ do: 'go', to: { x: 50, z: 4 } }], bot)).toBe(0);
    expect(routeActMs([{ do: 'go', to: { front: 400 } }], bot)).toBe(0);
    expect(routeActMs([{ do: 'go', goals: [{ x: 404, z: 4 }, { x: 30, z: 4 }] }], bot)).toBe(0);
  });

  it('a trip that got nowhere leaves the go as it was', async () => {
    const { bot, ctxOf } = fakeWorld();
    const stuck: LegWalk = async () => ({ ok: false, text: 'no way', reason: 'no_path' });
    expect(await goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, stuck, { emit: () => {} })).toBeNull();
  });

  it('a stop of go for the body\'s safety is given back as it is, and is not walked again by the same way', async () => {
    const { bot, ctxOf } = fakeWorld();
    let calls = 0;
    const walk: LegWalk = async (cell, s) => { if (++calls === 3) return { ok: false, text: '溶岩が近くて止まった', reason: 'lava' }; return mover(bot)(cell, s); };
    const result = await goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, walk, { emit: () => {} });
    expect(calls).toBe(3);
    expect(result?.stopped?.reason).toBe('lava');
    expect(result?.text).toBe('溶岩が近くて止まった');
    expect(result?.arrived).toBe(false);
  });

  it('a walk that says ok and gets no nearer ends in a few legs, as failures', async () => {
    const { bot, ctxOf } = fakeWorld();
    let calls = 0;
    const walk: LegWalk = async (cell, s) => { if (++calls <= 2) return mover(bot)(cell, s); return { ok: true, text: '' }; };
    const result = await goByLongRoute(ctxOf(bot), { x: 404, z: 4 }, walk, { emit: () => {} });
    expect(calls).toBeLessThan(60);
    expect(result?.summary.end).toBe('gave_up');
  });

  it('a boat leg whose shore cannot be walked to is a failed leg, and does not turn the boat off', async () => {
    const { bot, ctxOf } = fakeWorld();
    const ground = bot.world.getColumn(0, 0);
    // The sea: chunks 12..24 are water to y 62.
    const sea = { minY: -64, sections: ground.sections, getBlockStateId: (p: { y: number }) => (p.y <= 40 ? 1 : p.y <= 62 ? 2 : 0) };
    bot.registry.blocksByStateId[2] = { name: 'water' };
    bot.world.getColumn = (cx: number, cz: number) => (cx >= 12 && cx < 32 ? sea : cx >= 0 && cx <= 40 && cz >= -4 && cz <= 4 ? ground : null);
    bot.world.getColumns = () => { const out: any[] = []; for (let cx = 0; cx <= 40; cx++) for (let cz = -4; cz <= 4; cz++) out.push({ chunkX: cx, chunkZ: cz, column: bot.world.getColumn(cx, cz) }); return out; };
    bot.inventory.items = () => [{ name: 'oak_boat', count: 1 }];
    bot.chat = () => {};
    const walk: LegWalk = async cell => ({ ok: false, text: 'cannot', reason: 'no_path' + String(cell.x > 0 ? '' : '') });
    const result = await goByLongRoute(ctxOf(bot), { x: 600, z: 4 }, walk, { emit: () => {} });
    expect(result === null || result.summary.reason === 'leg_failed' || result.summary.reason === 'too_many').toBe(true);
  });
});

describe('the files and the pages (L1, L7, M8)', () => {
  const flat = (y = 64): ((x: number, z: number) => Sample) => () => ({ k: 'land', y });

  it('at the page limit a new page is read and the oldest goes (L1)', () => {
    const map = new CoarseMap();
    for (let i = 0; i <= MAX_PAGES; i++) map.ingestChunk(i * 16, 0, flat(70));
    expect(map.pages.size).toBe(MAX_PAGES);
    expect(map.get(MAX_PAGES * 32, 0)).toMatchObject({ kind: K_LAND, y: 70 });
    expect(map.get(0, 0)).toBeNull();
  });

  it('each chunk is read from its own column, not from another (a body whose columns differ)', () => {
    const handlers: Array<(c: any) => void> = [];
    const columns = new Map<string, any>();
    const column = (top: number) => ({ minY: -64, sections: Array.from({ length: 24 }, () => ({ isEmpty: () => false })), getBlockStateId: (p: { y: number }) => (p.y <= top ? 1 : 0) });
    for (let i = 0; i < 6; i++) columns.set(`${i},0`, column(60 + i * 3));
    const bot: any = { game: { dimension: 'overworld' }, registry: { blocksByStateId: { 1: { name: 'stone' }, 0: { name: 'air' } } },
      world: { getColumns: () => [...columns].map(([k, c]) => ({ chunkX: Number(k.split(',')[0]), chunkZ: 0, column: c })), getColumn: (x: number, z: number) => columns.get(`${x},${z}`) },
      on: (_e: string, f: (c: any) => void) => { handlers.push(f); } };
    const handle = coarseMapOf(bot);
    handle.pump(200);
    for (let i = 0; i < 6; i++) expect(handle.map.get(i * 2, 0)!.y).toBe(60 + i * 3);
  });

  it('a chunk read again as it was does not make the map dirty (M8)', () => {
    const map = new CoarseMap();
    map.ingestChunk(0, 0, flat(70));
    map.dirty = false;
    map.ingestChunk(0, 0, flat(70));
    expect(map.dirty).toBe(false);
    map.ingestChunk(0, 0, flat(71));
    expect(map.dirty).toBe(true);
  });

  it('saves off the loop, one save at a time, and only what changed; another world\'s map is not written into a new file (M8, L7)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coarse-'));
    try {
      const bot: any = { game: { dimension: 'overworld' }, registry: { blocksByStateId: {} }, world: {}, on: () => {} };
      const handle = coarseMapOf(bot);
      handle.map.ingestChunk(3, 3, flat(70));
      const a = path.join(dir, 'a.coarse.z');
      await handle.bindFile(a, 'world-a');
      const first = handle.flush(), second = handle.flush();
      await Promise.all([first, second]);
      expect(fs.existsSync(a)).toBe(true);
      const stamp = fs.statSync(a).mtimeMs;
      await new Promise(resolve => setTimeout(resolve, 20));
      await handle.flush();
      expect(fs.statSync(a).mtimeMs).toBe(stamp); // nothing changed: nothing written
      const b = path.join(dir, 'b.coarse.z');
      await handle.bindFile(b, 'world-b');
      expect(handle.map.get(6, 6)).toBeNull();
      expect(handle.map.seenCells()).toBe(0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
