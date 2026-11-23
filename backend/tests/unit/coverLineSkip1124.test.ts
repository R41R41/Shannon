import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { ambushLine, shootersInReach, shootersSeeing, type FloorBody } from '../../src/services/minebot/utils/floorReflexes.js';

// 11/24 (trial): the line block was set in the cell the shooter stood in, six times in a row about 50 ms apart. A cell with a creature in it and a cell that
// already failed in the episode are not chosen.

function field() {
  const self = { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5) };
  const bot = {
    entity: self, entities: { 1: self } as Record<number, any>, health: 20, food: 20, heldItem: null,
    inventory: { items: () => [{ name: 'cobblestone', count: 32 }], slots: new Array(46).fill(null) },
    setControlState: () => undefined, look: () => undefined, on: () => undefined,
    blockAt: (p: Vec3) => {
      const at = p.floored(), name = at.y < 64 ? 'stone' : 'air';
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', position: at };
    },
  } as unknown as FloorBody;
  return bot;
}
const seeingOf = (bot: FloorBody) => shootersSeeing(bot, shootersInReach(bot, bot.entity!.position), bot.entity!.position);
const key = (cell: { x: number; y: number; z: number }) => `${cell.x},${cell.y},${cell.z}`;

describe('the line block is not set where it cannot be', () => {
  it('never chooses the cell a creature stands in (a skeleton 1.5 m off)', () => {
    const bot = field();
    bot.entities![2] = { id: 2, name: 'skeleton', position: new Vec3(1.9, 64, 0.5), height: 1.99, width: 0.6 } as any;
    bot.entities![3] = { id: 3, name: 'zombie', position: new Vec3(1.5, 64, 1.5), height: 1.95, width: 0.6 } as any;
    const line = ambushLine(bot, seeingOf(bot));
    if (line) {
      for (const id of [2, 3]) {
        const p = bot.entities![id].position as Vec3;
        expect(line.cell.x === Math.floor(p.x) && line.cell.z === Math.floor(p.z) && line.cell.y === 64).toBe(false);
      }
    }
  });
  it('does not choose a cell that already failed in the episode, and moves on to another', () => {
    const bot = field();
    bot.entities![2] = { id: 2, name: 'skeleton', position: new Vec3(9.5, 64, 0.5), height: 1.99 } as any;
    const first = ambushLine(bot, seeingOf(bot));
    expect(first).not.toBeNull();
    const again = ambushLine(bot, seeingOf(bot), new Set([key(first!.cell)]));
    if (again) expect(key(again.cell)).not.toBe(key(first!.cell));
  });
});
