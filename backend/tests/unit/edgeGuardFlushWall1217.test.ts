import { describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import blockLoader from 'prismarine-block';

vi.mock('../../src/services/minebot/execution/ActionExecution.js', () => ({ activeActionCapabilities: () => ['act'] }));

const { stepOffDrop, releaseLeanBack, installEdgeGuard, SUPPORT_MARGIN } = await import('../../src/services/minebot/utils/edgeGuard.js');

const VERSION = '1.21.11';
const mcData = minecraftData(VERSION);
const Block = (blockLoader as any)(VERSION);

/** One column of floor under feet 40: the cell x 1..2, floor top at 40. Everywhere else air down to a lava lake at 30. */
const blockAt = (pos: Vec3) => {
  const x = Math.floor(pos.x), y = Math.floor(pos.y);
  const name = y <= 29 ? 'lava' : (x === 1 && y === 39 ? 'netherrack' : 'air');
  return new Block(mcData.blocksByName[name].id, 0, 0);
};

describe('12/17: a box that only touches a block is not on it', () => {
  it('the box edge exactly on the block line (flush against a wall) has no footing: the drop is lava', () => {
    expect(0.7 + 0.3).toBe(1);
    expect(stepOffDrop({ blockAt } as any, 0.7, 40, 0.5)).toBe(Infinity);
  });
  it('a box that overlaps the block by more than the margin still stands on it', () => {
    expect(stepOffDrop({ blockAt } as any, 0.8, 40, 0.5)).toBe(0);
    expect(stepOffDrop({ blockAt } as any, 1 - 0.3 + 2 * SUPPORT_MARGIN, 40, 0.5)).toBe(0);
  });
});

describe('12/17: the lean\'s back key is let go when the route is dropped', () => {
  const keys = (held: string[]) => {
    const state = new Set(held);
    return { state, getControlState: (name: string) => state.has(name), setControlState: (name: string, on: boolean) => { if (on) state.add(name); else state.delete(name); } };
  };
  it('back with the crouch is let go, the crouch stays', () => {
    const bot = keys(['back', 'sneak']);
    expect(releaseLeanBack(bot as any)).toBe(true);
    expect([...bot.state]).toEqual(['sneak']);
  });
  it('back alone (a flee backing away) is left', () => {
    const bot = keys(['back']);
    expect(releaseLeanBack(bot as any)).toBe(false);
    expect([...bot.state]).toEqual(['back']);
  });
  it('installed on the bot: path_reset and path_update let it go', () => {
    const handlers = new Map<string, () => void>();
    const bot = { ...keys(['back', 'sneak']), blockAt, physics: { simulatePlayer: vi.fn() }, registry: mcData, on: (event: string, fn: () => void) => { handlers.set(event, fn); } };
    installEdgeGuard(bot as any);
    expect([...handlers.keys()].sort()).toEqual(['path_reset', 'path_update']);
    handlers.get('path_reset')!();
    expect([...bot.state]).toEqual(['sneak']);
    bot.state.add('back');
    handlers.get('path_update')!();
    expect([...bot.state]).toEqual(['sneak']);
  });
});
