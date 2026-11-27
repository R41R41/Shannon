import { describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import blockLoader from 'prismarine-block';
import physicsPkg from 'prismarine-physics';

vi.mock('../../src/services/minebot/execution/ActionExecution.js', () => ({ activeActionCapabilities: () => ['act'] }));

const { installEdgeGuard } = await import('../../src/services/minebot/utils/edgeGuard.js');

const VERSION = '1.21.11';
const mcData = minecraftData(VERSION);
const Block = (blockLoader as any)(VERSION);
const { Physics, PlayerState } = physicsPkg as any;

/**
 * A pillar top 40 blocks over the island floor, on real client physics with the edge guard installed, the body walking off the rim with the allowance a go with maxDrop 40 sets (41). The pillar fills x -6 to 0 and
 * z -5 to 5; the island floor is solid below y 64 for x up to `rim` (the island ends there: past it is the void).
 */
function world(rim: number) {
  const getBlock = (pos: Vec3) => {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    const pillar = x <= 0 && x >= -6 && z >= -5 && z <= 5 && y <= 103;
    const floor = x <= rim && y <= 63;
    const block = new Block(mcData.blocksByName[pillar || floor ? 'end_stone' : 'air'].id, 0, 0);
    block.position = new Vec3(x, y, z);
    return block;
  };
  return { getBlock, blockAt: getBlock };
}

function walkOff(w: ReturnType<typeof world>, { health = 20, allowed = 41, ticks = 160 } = {}) {
  const physics = Physics(mcData, w);
  const control: Record<string, boolean> = { forward: true, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
  const bot: any = {
    version: VERSION, health, jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0, inventory: { slots: [] },
    entity: { position: new Vec3(-1.5, 104, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, isInLava: false, isInWeb: false,
      isCollidedHorizontally: false, isCollidedVertically: false, elytraFlying: false, yaw: -Math.PI / 2, pitch: 0, effects: {}, attributes: {} },
    physics, registry: mcData, controlState: control,
    pathfinder: { movements: { exclusionAreasStep: [] as any[] }, setMovements(m: any) { this.movements = m; } },
    blockAt: w.blockAt, getControlState: (name: string) => control[name], setControlState: (name: string, value: boolean) => { control[name] = value; },
  };
  installEdgeGuard(bot);
  bot.edgeGuard.allowedDrop = allowed;
  let left = -1, landed = -1;
  for (let tick = 0; tick < ticks; tick++) {
    control.forward = true;
    physics.simulatePlayer(new PlayerState(bot, control), w).apply(bot);
    if (left < 0 && bot.entity.position.y < 103.9) left = tick;
    if (left >= 0 && landed < 0 && bot.entity.onGround) landed = tick;
  }
  return { bot, left, landed, seconds: left >= 0 && landed >= 0 ? (landed - left) / 20 : null, y: bot.entity.position.y };
}

describe('real client physics: a body with the 40-block allowance walking off a pillar rim', () => {
  it('trial 1 and 2: inward side (the island floor is under and round the step): walks off and comes down on the floor (the fall of 40 blocks takes about 1.7 seconds on the physics of the client)', () => {
    for (const rim of [40, 12]) {
      const r = walkOff(world(rim));
      expect(r.left, `rim ${rim}`).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeCloseTo(64, 0);
      expect(r.seconds!).toBeGreaterThan(1.4);
      expect(r.seconds!).toBeLessThan(2.2);
      expect(r.left * 0.05).toBeLessThan(2); // from standing at the rim: the walk to the step
    }
  });
  it('trial 3: the rim of the island (the void two blocks past the step): held on the pillar top, no fall', () => {
    const r = walkOff(world(2));
    expect(r.left).toBe(-1);
    expect(r.y).toBe(104);
    expect(r.bot.edgeGuard.stops).toBeGreaterThan(0);
  });
  it('health 17 or the plain allowance: held on the pillar top', () => {
    expect(walkOff(world(40), { health: 17 }).left).toBe(-1);
    expect(walkOff(world(40), { allowed: 11 }).left).toBe(-1);
    expect(walkOff(world(40), { allowed: 0 }).left).toBe(-1);
  });
});
