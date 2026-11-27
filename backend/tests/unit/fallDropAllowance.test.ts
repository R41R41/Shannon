import { describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import blockLoader from 'prismarine-block';

vi.mock('../../src/services/minebot/execution/ActionExecution.js', () => ({ activeActionCapabilities: () => ['act'] }));

const { judgeAppliedTick, fallIsDangerous, edgeRisk, ALLOWED_DROP_HEALTH_LEFT } = await import('../../src/services/minebot/utils/edgeGuard.js');

const VERSION = '1.21.11';
const mcData = minecraftData(VERSION);
const Block = (blockLoader as any)(VERSION);

/**
 * A pillar top (feet 104) over a floor 40 below it (feet 64): the pillar covers x from -5 to 0 and z from -5 to 5. `voidBeyond` takes the floor away from x > 6 (the rim of the island).
 */
const world = (voidBeyond = false) => (pos: Vec3) => {
  const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
  const onPillar = x <= 0 && x >= -5 && z >= -5 && z <= 5;
  const floor = voidBeyond && x > 6 ? false : y <= 63;
  return new Block(mcData.blocksByName[(onPillar && y <= 103) || floor ? 'end_stone' : 'air'].id, 0, 0);
};
const stepping = (health: number, blockAt: (pos: Vec3) => any) => ({
  entity: { position: new Vec3(0.12, 104, 0.5), velocity: new Vec3(0.28, -0.08, 0), onGround: true },
  health, blockAt, getControlState: (name: string) => name === 'forward', setControlState: vi.fn(),
});

describe('the drop rule with a drop above the plain ones (the water-bucket clutch is the landing)', () => {
  it('a 40-block drop asked as maxDrop 40 (allowance 41) is not dangerous at health 18 or more, and still is below it or deeper than asked', () => {
    expect(fallIsDangerous(40, 20, 41)).toBe(false);
    expect(fallIsDangerous(40, 18, 41)).toBe(false);
    expect(fallIsDangerous(40, 17.9, 41)).toBe(true);
    expect(fallIsDangerous(42, 20, 41)).toBe(true);
    expect(fallIsDangerous(Infinity, 20, 41)).toBe(true);
  });
  it('the plain rule is as it was: the 10-and-under allowance still leaves 8 points, a big drop with no allowance is dangerous', () => {
    expect(ALLOWED_DROP_HEALTH_LEFT).toBe(8);
    expect(fallIsDangerous(11, 20, 11)).toBe(false);
    expect(fallIsDangerous(11, 10, 11)).toBe(true);
    expect(fallIsDangerous(6, 10, 9)).toBe(true);
    expect(fallIsDangerous(40, 20)).toBe(true);
    expect(fallIsDangerous(40, 20, 11)).toBe(true);
  });
});

describe('the edge guard at a pillar rim with that allowance', () => {
  it('lets the step off the rim go where the ground below and round it holds a landing', () => {
    const bot = { blockAt: world() };
    expect(edgeRisk(bot, 1.5, 104, 0.5, 20, 41)).toBeNull();
    expect(edgeRisk(bot, 1.5, 104, 0.5, 20, 0)).toBe(40);
    expect(judgeAppliedTick(stepping(20, world()) as any, { position: new Vec3(0.12, 104, 0.5), onGround: true }, null, 41)).toBeNull();
  });
  it('holds the body at the rim when the health is low, when the drop is deeper than asked, or when the ground two blocks round the step is the void', () => {
    expect(edgeRisk({ blockAt: world() }, 1.5, 104, 0.5, 17, 41)).toBe(40);
    expect(edgeRisk({ blockAt: world() }, 1.5, 104, 0.5, 20, 30)).toBe(40);
    // The step cell has ground under it (x 1 to 6), the cell two blocks out of it is over the void: refused as a fall into the void.
    expect(edgeRisk({ blockAt: world(true) }, 5.5, 104, 0.5, 20, 41)).toBe(Infinity);
    expect(edgeRisk({ blockAt: world(true) }, 1.5, 104, 0.5, 20, 41)).toBeNull();
  });
});
