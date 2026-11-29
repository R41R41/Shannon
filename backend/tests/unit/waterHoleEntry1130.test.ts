import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeHandsSim, type Ground, type HandsSim, type Stack } from '../helpers/handsSim.js';
import { installFloorReflexes } from '../../src/services/minebot/utils/floorReflexes.js';
import { floorConfig } from '../../src/services/minebot/utils/floorConfig.js';
import { ensureReflexLedger } from '../../src/services/minebot/utils/reflexLedger.js';
import { activeActionCapabilities } from '../../src/services/minebot/execution/ActionExecution.js';
import { feetCell } from '../../src/services/minebot/utils/localMap.js';
import * as holeModule from '../../src/services/minebot/utils/primitives/waterHoleExit.js';

// 11/30: the entrance of the way out of a water hole (contract-dig.md section 4): installFloorReflexes holds holeTick, and act.ts names the reflex.
// waterHoleExitWanted is wrapped (the real one runs) so that the calls to it can be counted.
vi.mock('../../src/services/minebot/utils/primitives/waterHoleExit.js', async original => {
  const actual = await original<typeof import('../../src/services/minebot/utils/primitives/waterHoleExit.js')>();
  return { ...actual, waterHoleExitWanted: vi.fn(actual.waterHoleExitWanted) };
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); vi.mocked(holeModule.waterHoleExitWanted).mockClear(); });
afterEach(() => { vi.useRealTimers(); });

const PICK: Stack = { name: 'iron_pickaxe', count: 1 };
const COBBLE: Stack = { name: 'cobblestone', count: 5 };
const WATER = 'floor-water-hole';
/** A hole one block wide in rock, two blocks of water over its floor, air over the water. `water` is the name of the water cells ('water~1' is a flow). */
const holeGround = (water = 'water'): Ground => (x, y, z) => {
  if (x === 0 && z === 0 && y >= 49 && y <= 60) return y <= 50 ? water : 'air';
  if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
  return y < 70 ? 'stone' : 'air';
};
/** A lake 160 m long: water from y=49 to 52, air above. */
const lakeGround: Ground = (x, y, z) => (Math.abs(x) > 90 || Math.abs(z) > 30 ? null : y < 49 ? 'stone' : y <= 52 ? 'water' : y < 70 ? 'air' : 'air');
const make = (ground: Ground = holeGround(), hand: string | null = 'go', start: [number, number, number] = [0.5, 49, 0.5]) => {
  const sim = makeHandsSim(ground, { start, items: [PICK, COBBLE] });
  const bot = sim.bot as any;
  if (hand !== null) bot.actHandNow = hand;
  installFloorReflexes(bot, floorConfig({}), { now: Date.now });
  return sim;
};
/** Runs the body for `ms` (50 ms a step); `each` runs before every step. Returns the first time (ms) the reflex held the body, or null. */
async function run(sim: HandsSim, ms: number, each?: (t: number) => void): Promise<number | null> {
  let first: number | null = null;
  for (let t = 0; t < ms; t += 50) {
    each?.(t);
    sim.tick(); await vi.advanceTimersByTimeAsync(50);
    if (first === null && activeActionCapabilities(sim.bot).includes(WATER)) first = t;
  }
  return first;
}

describe('the way out of a water hole: the entrance in installFloorReflexes (11/30)', () => {
  it('1. a body stuck in the hole under a go: the reflex starts between 7 and 14 s and the body is out of the water', async () => {
    const sim = make();
    const at = await run(sim, 14_000);
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThanOrEqual(7_000 - 100);
    expect(at!).toBeLessThanOrEqual(14_000);
    await run(sim, 6_000);
    expect(feetCell(sim.bot)!.y).toBeGreaterThanOrEqual(51);
  }, 60_000);

  it('2. another owner has the body (the head\'s fight, the fort, a reflex that holds, a boat): 14 s and it does not start', async () => {
    const holds: Array<[string, (sim: HandsSim, t: number) => void]> = [
      ['the head\'s fight', sim => { (sim.bot as any).headCombat = [{ skill: 'fight', kinds: ['*'], startedAt: Date.now() }]; }],
      ['the fort', sim => { (sim.bot as any).floorReflexes.fort = { running: true, beat: Date.now(), nextAt: 0, checkAt: 0, seen: new Map() }; }],
      ['a reflex that holds (the lava reflex)', sim => { (sim.bot as any).lavaReflex = { engaged: true }; }],
      ['a boat', sim => { (sim.bot as any).vehicle = { id: 1, name: 'boat' }; }],
    ];
    for (const [name, hold] of holds) {
      const sim = make();
      const at = await run(sim, 14_000, t => hold(sim, t));
      expect(at, name).toBeNull();
    }
  }, 120_000);

  it('3. no hand running and still water: it does not start; a flow that keeps pushing: it does', async () => {
    const still = make(holeGround(), null);
    expect(await run(still, 14_000)).toBeNull();
    const pushed = make(holeGround('water~1'), null);
    expect(await run(pushed, 14_000)).not.toBeNull();
  }, 60_000);

  it('4. a dash across a lake (about 56 m in 14 s, the feet touching the bottom now and then): it does not start', async () => {
    const sim = make(lakeGround, 'go', [-30.5, 49, 0.5]);
    const bot = sim.bot as any;
    const x0 = bot.entity.position.x;
    const at = await run(sim, 14_000, () => { bot.entity.position.x += 0.2; bot.entity.onGround = true; });
    expect(at).toBeNull();
    expect(bot.entity.position.x - x0).toBeGreaterThan(40);
  }, 60_000);

  it('5. the ledger gets one "breath" entry that says the water hole, and act.ts names the reflex for its stop text', async () => {
    const sim = make();
    const ledger = ensureReflexLedger(sim.bot as never);
    expect(await run(sim, 14_000)).not.toBeNull();
    await run(sim, 8_000);
    expect(ledger.counts().breath ?? 0).toBe(1);
    const act = readFileSync(fileURLToPath(new URL('../../src/services/minebot/instantSkills/act.ts', import.meta.url)), 'utf8');
    expect(act).toMatch(/'floor-water-hole': '水の穴にはまって動けない時/u);
  }, 60_000);

  it('6. load: 1000 steps (50 s) of a body out of the water ask the decision at most once in 250 ms', async () => {
    const sim = make(holeGround(), 'go', [5.5, 52, 5.5]);   // standing on rock above the hole
    await run(sim, 50_000);
    expect(vi.mocked(holeModule.waterHoleExitWanted).mock.calls.length).toBeLessThanOrEqual(201);
  }, 120_000);

  it('7. the breathing reflex is working (engaged): it does not start', async () => {
    const sim = make();
    expect(await run(sim, 14_000, () => { (sim.bot as any).breathingReflex = { engaged: true }; })).toBeNull();
  }, 60_000);
});
