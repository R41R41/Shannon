import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSim, type Ground, type Sim, type Stack } from '../helpers/physicsBody.js';
import { go, type GoArgs } from '../../src/services/minebot/utils/primitives/go.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// 11/24: a go climbed a stone roof level by level (the climb digs the cell over the head through the dig primitive) and its line said 掘 0.
// The pickaxe wore out unseen, and maxDig never applied to those digs. The climb's digs now count.
// The dig primitive digs with the body's own dig taken before the go wraps it (as unconfirmedDig is taken in the real body), so the go's counting does not see it.
const raw = vi.hoisted(() => ({ dig: null as null | ((block: any) => Promise<void>), blockAt: null as null | ((v: any) => any) }));
vi.mock('../../src/services/minebot/utils/primitives/dig.js', () => ({
  dig: async (_ctx: unknown, args: { at: Array<{ x: number; y: number; z: number }> }) => {
    for (const cell of args.at) await raw.dig!(raw.blockAt!(new (await import('vec3')).Vec3(cell.x, cell.y, cell.z)));
    return { ok: true, text: 'dug' };
  },
}));
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

const FLOOR = 64;
const ground: Ground = (x, y, z) => {
  if (Math.abs(x) > 30 || Math.abs(z) > 30) return null;
  if (y < FLOOR) return 'stone';
  // A stone mass over a 3x3 room; the top of the mass is the goal's level.
  if (x >= -3 && x <= 3 && z >= -3 && z <= 3 && y < FLOOR + 10) return Math.abs(x) <= 1 && Math.abs(z) <= 1 && y < FLOOR + 3 ? 'air' : 'stone';
  return 'air';
};
const ctxOf = (sim: Sim): StepContext => ({ bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 600_000, facing: 'north', base: { x: 0, y: FLOOR, z: 0 } });
async function drive<T>(sim: Sim, promise: Promise<T>, maxMs = 240_000): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
  return promise;
}
const items: Stack[] = [{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 40 }];

describe('go: the climb counts the cells it digs', () => {
  it('says the digs of a climb through a roof, and stops at maxDig', async () => {
    const sim = makeSim(ground, { start: [0.5, FLOOR, 0.5], items });
    raw.dig = sim.bot.dig; raw.blockAt = sim.bot.blockAt;
    const args: Omit<GoArgs, 'goals'> = { canDig: ['stone'], canPlace: ['cobblestone'], maxDig: 3, maxPlace: 40 };
    const outcome = await drive(sim, go(ctxOf(sim), { goals: [{ x: 0, y: FLOOR + 10, z: 0 }], ...args }));
    expect(outcome.text).not.toMatch(/掘 0・/u);
    expect(outcome.text).toMatch(/掘 3・/u);
    expect(outcome.reason).toBe("limit_dig");
  });
});
