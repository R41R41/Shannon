import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { Vec3 } from 'vec3';
import { FALLING_STEP_COST, FLOW_AGAINST_COST, FLOW_PLACE_COST, FLOW_STEP_COST, flowDirection, flowStepCost, installFlowAvoid, waterLevelOf } from '../../src/services/minebot/utils/setMovements.js';
import { installSprintSwim, PLAIN_WATER_ACCELERATION, SPRINT_SWIM_ACCELERATION, surfaceSwimControls, swimControls, swimmableLevel } from '../../src/services/minebot/utils/primitives/swim.js';

const water = (level: number) => ({ name: 'water', metadata: level, getProperties: () => ({ level }) });

describe('flowing water in the route search (11/29: the body was carried off by a stream)', () => {
  it('prices a step into a current, more for falling water, and leaves a source and still water as they were', () => {
    expect(flowStepCost(water(0))).toBe(0);
    expect(flowStepCost(water(3))).toBe(FLOW_STEP_COST);
    expect(flowStepCost(water(8))).toBe(FALLING_STEP_COST);
    expect(flowStepCost({ name: 'stone' })).toBe(0);
    expect(waterLevelOf({ name: 'air' })).toBeNull();
  });

  it('reads the way a current runs from the water beside it', () => {
    // Level 2 here, a source to the west (x-1) and level 3 to the east (x+1): it runs east.
    const beside = (dx: number, _dz: number) => (dx === -1 ? water(0) : dx === 1 ? water(3) : { name: 'stone' });
    expect(flowDirection(beside, 2)).toEqual({ x: 2, z: 0 });
    expect(flowDirection(beside, 0)).toBeNull();
  });

  it('adds the against-the-current price to a step upstream, not downstream, and makes a floor laid into a current dearer than swimming it', () => {
    // A stream along x at y=0: source at x=0, levels rising to the east.
    const world = (x: number, y: number, _z: number) => (y === 0 && x >= 0 && x <= 7 ? water(x) : y < 0 ? { name: 'stone' } : { name: 'air' });
    const node = { x: 3, y: 0, z: 0 };
    const movements: any = {
      getBlock: (p: any, dx: number, dy: number, dz: number) => world(p.x + dx, p.y + dy, p.z + dz),
      getNeighbors: () => [
        Object.assign(new Vec3(2, 0, 0), { cost: 5, toPlace: [] }), // upstream
        Object.assign(new Vec3(4, 0, 0), { cost: 5, toPlace: [] }), // downstream
        Object.assign(new Vec3(4, 1, 0), { cost: 3, toPlace: [{ x: 4, y: 0, z: 0 }] }), // a floor laid into the current
      ],
    };
    installFlowAvoid(movements);
    const [up, down, floor] = movements.getNeighbors(node);
    expect(up.cost).toBe(5 + FLOW_AGAINST_COST);
    expect(down.cost).toBe(5);
    expect(floor.cost).toBe(3 + FLOW_PLACE_COST);
    expect(floor.cost).toBeGreaterThan(down.cost + FLOW_STEP_COST);
  });
});

describe('sprint-swimming (11/29: "泳いで渡ってほしい。水上を歩くと遅い")', () => {
  it('swims through a current and a source, not falling water', () => {
    expect(swimmableLevel(0)).toBe(true);
    expect(swimmableLevel(5)).toBe(true);
    expect(swimmableLevel(8)).toBe(false);
    expect(swimmableLevel(undefined)).toBe(false);
  });

  it('doubles the push in water while sprint and forward are held (the top speed of vanilla sprint-swim)', () => {
    const bot: any = new EventEmitter();
    const keys: Record<string, boolean> = {};
    bot.physics = { liquidAcceleration: PLAIN_WATER_ACCELERATION };
    bot.entity = { isInWater: true };
    bot.getControlState = (key: string) => !!keys[key];
    const off = installSprintSwim(bot);
    installSprintSwim(bot)();
    expect(bot.listenerCount('physicsTick')).toBe(1);
    keys.sprint = true; keys.forward = true;
    bot.emit('physicsTick');
    expect(bot.physics.liquidAcceleration).toBe(SPRINT_SWIM_ACCELERATION);
    keys.forward = false;
    bot.emit('physicsTick');
    expect(bot.physics.liquidAcceleration).toBe(PLAIN_WATER_ACCELERATION);
    keys.forward = true; bot.entity.isInWater = false;
    bot.emit('physicsTick');
    expect(bot.physics.liquidAcceleration).toBe(PLAIN_WATER_ACCELERATION);
    off();
    expect(bot.listenerCount('physicsTick')).toBe(0);
  });

  it('steers along a river\'s flowing face with the sprint held, and a short swim too', () => {
    // A river along x: flowing water (level 2) at y=62, air above, stone under.
    const bot: any = {
      entity: { position: new Vec3(0.5, 62.1, 0.5) },
      blockAt: (p: Vec3) => {
        if (Math.abs(p.z) > 3 || p.x < -5 || p.x > 60) return { name: 'stone' };
        if (p.y === 62) return { name: 'water', getProperties: () => ({ level: 2 }) };
        return p.y > 62 ? { name: 'air' } : { name: 'stone' };
      },
    };
    expect(surfaceSwimControls(bot, { x: 40.5, y: 62.2, z: 0.5 })).toMatchObject({ forward: true, jump: true, sprint: true });
    expect(swimControls(bot, { x: 6.5, y: 62.2, z: 0.5 })).toMatchObject({ forward: true, sprint: true });
  });

  it('still leaves falling water to the route search', () => {
    const bot: any = {
      entity: { position: new Vec3(0.5, 62.1, 0.5) },
      blockAt: (p: Vec3) => (p.y === 62 ? { name: 'water', getProperties: () => ({ level: 8 }) } : p.y > 62 ? { name: 'air' } : { name: 'stone' }),
    };
    expect(surfaceSwimControls(bot, { x: 40.5, y: 62.2, z: 0.5 })).toBeNull();
    expect(swimControls(bot, { x: 6.5, y: 62.2, z: 0.5 })).toBeNull();
    vi.fn();
  });
});
