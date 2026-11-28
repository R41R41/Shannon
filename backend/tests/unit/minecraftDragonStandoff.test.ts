import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dragonHazards, noteDragon } from '../../src/services/minebot/utils/dragonDanger.js';
import { installFloorReflexes } from '../../src/services/minebot/utils/floorReflexes.js';
import { floorConfig } from '../../src/services/minebot/utils/floorConfig.js';
import { actionSignal, executeAction } from '../../src/services/minebot/execution/ActionExecution.js';
import { landingZone, landingZoneHit } from '../../src/services/minebot/utils/dragonLandingZone.js';
import { flightYawDeg, perchScanNeed, readCharge, scanNeedOf, simulateCharge, zoneExitDistance } from '../../src/services/minebot/utils/dragonStandoff.js';
import { bodyBoxAt } from '../../src/services/minebot/utils/dragonParts.js';

afterEach(() => { vi.restoreAllMocks(); });

/**
 * The End as these tests see it: end stone at y 63 (feet at 64), the pillar's bedrock at x 0, z 0 up to y 67 (so the perch is (0.5, 68, 0.5)), and `shelf`: a block of end stone at the height of the
 * perch's neighbours for a body that stands inside the landing boxes (the boxes begin 2 under the landed dragon's feet).
 */
function fixture(phase: number, options: { at?: Vec3; shelf?: boolean } = {}) {
  let yaw = 0;
  const walked: Vec3[] = [];
  const dragon: any = { id: 24, name: 'ender_dragon', position: new Vec3(0.5, 68, 0.5), yaw: Math.PI / 2, metadata: [] };
  dragon.metadata[16] = phase;
  const solid = (p: Vec3) => (p.y < 64 || (options.shelf && p.y < 66 && p.y >= 64 && Math.abs(p.x) <= 20 && Math.abs(p.z) <= 20)) ? 'end_stone'
    : p.x === 0 && p.z === 0 && p.y >= 64 && p.y <= 67 ? 'bedrock' : 'air';
  const bot: any = Object.assign(new EventEmitter(), {
    game: { dimension: 'minecraft:the_end' }, health: 20, food: 20,
    entity: { id: 1, position: options.at ?? new Vec3(0.5, options.shelf ? 66 : 64, 0.5), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: { 24: dragon },
    registry: { entitiesByName: {} },
    inventory: { items: () => [{ name: 'iron_sword', type: 1, count: 1 }], slots: [] },
    blockAt: (p: Vec3) => { const name = solid(p); return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }; },
    look: vi.fn((y: number) => { yaw = y; }),
    setControlState: vi.fn((key: string, value: boolean) => {
      if (key === 'forward' && value) { bot.entity.position = bot.entity.position.offset(-Math.sin(yaw) * 0.6, 0, -Math.cos(yaw) * 0.6); walked.push(bot.entity.position.clone()); }
    }),
    clearControlStates: vi.fn(), equip: vi.fn(async () => undefined), consume: vi.fn(async () => undefined),
  });
  return { bot, dragon, walked };
}
/** A hold that gives the body up when it is cut, as a real one does (it ends by itself after 3 s). */
const cuttable = (bot: any) => new Promise(resolve => {
  const timer = setTimeout(() => resolve({ success: true, result: 'x' }), 3000);
  actionSignal(bot)?.addEventListener('abort', () => { clearTimeout(timer); resolve({ success: false, failureType: 'interrupted', result: 'cut' }); });
});
const retreats = (bot: any): string[] => bot.reflexLedger.entriesSince(0).filter((entry: any) => entry.kind === 'retreat').map((entry: any) => String(entry.detail));
const waitFor = async (until: () => boolean, ms = 2500) => { const end = Date.now() + ms; while (!until() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5)); };

describe('3. a charge is read by flying the dragon at the place the body stood when it began', () => {
  const start = { position: { x: 0.5, y: 68, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, yawDeg: flightYawDeg(Math.PI / 2) };

  it('(a) the flight speeds up from rest to about 23 blocks a second, as the 22nd run saw (11.8 m/s a second in)', () => {
    const flight = simulateCharge(start, { x: 60.5, y: 66, z: 0.5 }, 60);
    const speed = (k: number) => Math.hypot(flight[k].velocity.x, flight[k].velocity.z) * 20;
    expect(speed(10)).toBeGreaterThan(8); expect(speed(10)).toBeLessThan(16);
    expect(speed(40)).toBeGreaterThan(18); expect(speed(40)).toBeLessThan(26);
  });

  it('(b) at 30 m (the 19th to 22nd runs: 30 to 38 m) the warning comes more than 1.2 s before the dragon is there; read from the look every 150 ms, which is all the client has', () => {
    const f = fixture(8, { at: new Vec3(30.5, 64, 0.5) });
    const target = { x: 30.5, y: 64, z: 0.5 };
    const truth = readCharge(start, target, [bodyBoxAt(target)], 0.1, 10).eta!;
    const flight = simulateCharge(start, target, 200);
    let warned: number | null = null, told = NaN;
    for (let k = 0; k <= 160 && flight[k] && warned === null; k += 3) {
      f.dragon.position = new Vec3(flight[k].position.x, flight[k].position.y, flight[k].position.z);
      const charge = dragonHazards(f.bot, { now: 10_000 + k * 50, flight: true }).find(h => h.kind === 'charge');
      if (charge) { warned = k / 20; told = Number(/約([0-9.]+)秒後/u.exec(charge.why)![1]); }
    }
    expect(warned).not.toBeNull();
    expect(truth - warned!).toBeGreaterThan(1.2);
    // the time it tells is the time left, to within the tenth of a second and the look's age
    expect(Math.abs(told - (truth - warned!))).toBeLessThan(0.45);
  });

  it('(c) the target does not follow the body: a body that has gone 25 m to the side since the charge began is not charged at', () => {
    const f = fixture(8, { at: new Vec3(30.5, 64, 0.5) });
    const target = { x: 30.5, y: 64, z: 0.5 };
    const flight = simulateCharge(start, target, 200);
    f.dragon.position = new Vec3(0.5, 68, 0.5);
    dragonHazards(f.bot, { now: 10_000, flight: true });
    f.bot.entity.position = new Vec3(30.5, 64, 25.5);
    let any = false;
    for (let k = 3; k <= 60 && flight[k]; k += 3) {
      f.dragon.position = new Vec3(flight[k].position.x, flight[k].position.y, flight[k].position.z);
      if (dragonHazards(f.bot, { now: 10_000 + k * 50, flight: true }).some(h => h.kind === 'charge')) any = true;
    }
    expect(any).toBe(false);
  });

  it('(d) a dragon seen only once, away from its perch, cannot be told from any other course: no hazard', () => {
    const f = fixture(8, { at: new Vec3(30.5, 64, 0.5) });
    f.dragon.position = new Vec3(-20, 66.5, 0.5);
    expect(dragonHazards(f.bot, { now: 10_000, flight: true }).length).toBe(0);
  });
});

describe('1. the perch scan: the body stays within 20 blocks of the dragon while it looks around (phase 6)', () => {
  it('(a) the rule is vanilla\'s: 20 blocks in 3D from the dragon and 10 up or down; the margin starts the walk at 17', () => {
    const dragon = { x: 0.5, y: 68, z: 0.5 };
    expect(scanNeedOf({ x: 16.5, y: 64, z: 0.5 }, dragon)).toBeNull();
    const far = scanNeedOf({ x: 30.5, y: 64, z: 0.5 }, dragon);
    expect(far).not.toBeNull();
    expect(far!.distance).toBeGreaterThan(30);
    // the goal is on the way to the dragon, 14.5 away in 3D
    expect(Math.hypot(far!.goal.x - dragon.x, far!.goal.z - dragon.z, far!.goal.y - dragon.y)).toBeCloseTo(14.5, 0);
    // already running: it goes on to 15.5 rather than stopping at 17
    expect(scanNeedOf({ x: 16.5, y: 64, z: 0.5 }, dragon, true)).not.toBeNull();
    expect(scanNeedOf({ x: 14.5, y: 64, z: 0.5 }, dragon, true)).toBeNull();
  });

  it('(b) 30 m off, the body walks back before the 100th tick (5 s), over the planner\'s hand, and says so in plain words', async () => {
    const f = fixture(6, { at: new Vec3(30.5, 64, 0.5) });
    expect(perchScanNeed(f.bot)).not.toBeNull();
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    f.bot.emit('physicsTick');
    await waitFor(() => f.walked.length > 20 && !f.bot.floorReflexes.busy);
    const last = f.walked[f.walked.length - 1];
    expect(Math.hypot(last.x - 0.5, last.z - 0.5)).toBeLessThan(17);
    expect(Math.abs(last.z - 0.5)).toBeLessThan(1); // straight along the way to the perch
    const told = retreats(f.bot);
    expect(told.some(line => /竜が止まり木で見回している.*体当たりされないよう止まり木の近くへ戻/u.test(line))).toBe(true);
    expect(told.some(line => /止まり木の近くへ戻った/u.test(line))).toBe(true);
  });

  it('(b2) a walk that cannot come inside the 20 blocks before the 100th tick is not begun (it would bring the body nearer a charge with less time to see it)', () => {
    expect(perchScanNeed(fixture(6, { at: new Vec3(45.5, 64, 0.5) }).bot)).not.toBeNull();
    expect(perchScanNeed(fixture(6, { at: new Vec3(56.5, 64, 0.5) }).bot)).toBeNull();
  });

  it('(c) inside the margin the body is left alone, and so is a body while the dragon is not scanning', async () => {
    const near = fixture(6, { at: new Vec3(12.5, 64, 0.5) });
    installFloorReflexes(near.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    near.bot.emit('physicsTick');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(near.walked.length).toBe(0);
    for (const phase of [5, 7, 0]) {
      const far = fixture(phase, { at: new Vec3(30.5, 64, 0.5) });
      expect(perchScanNeed(far.bot), `phase ${phase}`).toBeNull();
    }
  });

  it('(d) a fight\'s lease does not hold the body out there, a fall\'s clutch does', async () => {
    for (const [capability, walks] of [['floor-melee', true], ['floor-clutch', false]] as const) {
      const f = fixture(6, { at: new Vec3(30.5, 64, 0.5) });
      installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
      const lease = executeAction(f.bot, capability, 1500, (() => cuttable(f.bot)) as never,
        { priority: capability === 'floor-clutch' ? 380 : 250, safetyLease: true, waitForQuiescence: false, legacyExecutingSkill: true });
      await new Promise(resolve => setTimeout(resolve, 20));
      f.bot.emit('physicsTick');
      await waitFor(() => f.walked.length > 5, 400);
      expect(f.walked.length > 5, capability).toBe(walks);
      await lease.catch(() => undefined);
    }
  });
});

describe('2. the landing approach (phase 2): out of the landing box before the dragon is down', () => {
  /** The dragon comes in along -z toward the perch at 12 blocks a second from 70 blocks out, 12 up, and the test steps its clock; returns the first second the body is told to leave. */
  const approach = (f: ReturnType<typeof fixture>, until = 6.0) => {
    let told: number | null = null, eta = NaN;
    for (let k = 0; k <= until * 20; k += 3) {
      const t = k / 20;
      f.dragon.position = new Vec3(0.87, 80 - Math.min(12, 4 * t), 70.5 - 12 * t);
      const hazard = dragonHazards(f.bot, { now: 20_000 + k * 50, flight: true }).find(h => h.kind === 'landing');
      if (hazard && told === null) { told = t; eta = Number(/早ければ約([0-9.]+)秒後/u.exec(hazard.why)![1]); }
    }
    return { told, eta };
  };

  it('(a) a body on the shelf is inside the landing box, and the walk out is a few seconds (zoneExitDistance)', () => {
    const zone = landingZone({ x: 0.5, y: 68, z: 0.5 });
    const at = { x: 6.5, y: 66, z: 0.5 };
    expect(landingZoneHit(zone, at)).not.toBeNull();
    const exit = zoneExitDistance(zone, at)!;
    expect(exit).toBeGreaterThan(1); expect(exit).toBeLessThan(12);
    expect(zoneExitDistance(zone, { x: 6.5, y: 64, z: 0.5 })).toBe(0); // on the floor: the boxes begin higher
  });

  it('(b) it is told when the soonest the dragon can be down is the walk out plus a second: not at the first look, and not at the last second', () => {
    const f = fixture(2, { at: new Vec3(6.5, 66, 0.5), shelf: true });
    const zone = landingZone({ x: 0.5, y: 68, z: 0.5 });
    const exit = zoneExitDistance(zone, { x: 6.5, y: 66, z: 0.5 })!;
    const walk = exit / 4.3 + 0.3;
    const { told, eta } = approach(f);
    expect(told).not.toBeNull();
    expect(told!).toBeGreaterThan(0.3);
    // when it is told, the dragon's soonest time is about the walk plus the second (the look every 150 ms and the speed read over the last samples allow a few tenths)
    expect(eta).toBeLessThanOrEqual(walk + 1 + 0.01);
    expect(eta).toBeGreaterThan(walk + 1 - 0.8);
  });

  it('(c) the body that is on the floor (below the boxes) and the one past the box are never told', () => {
    const floor = fixture(2, { at: new Vec3(6.5, 64, 0.5) });
    expect(approach(floor).told).toBeNull();
    const outside = fixture(2, { at: new Vec3(30.5, 66, 0.5), shelf: true });
    expect(approach(outside).told).toBeNull();
  });

  it('(d) once told it stays told until the body is out of the box (the walk out shortens faster than the dragon\'s soonest time)', () => {
    const f = fixture(2, { at: new Vec3(6.5, 66, 0.5), shelf: true });
    let told = false, lost = false;
    for (let k = 0; k <= 130; k += 3) {
      const t = k / 20;
      f.dragon.position = new Vec3(0.87, 80 - Math.min(12, 4 * t), 70.5 - 12 * t);
      const on = dragonHazards(f.bot, { now: 20_000 + k * 50, flight: true }).some(h => h.kind === 'landing');
      if (on) told = true; else if (told) lost = true;
    }
    expect(told).toBe(true);
    expect(lost).toBe(false);
  });

  it('(e) the floor walks the body out of the box with the dragon still coming (also over a fight\'s lease), and tells it as a retreat', async () => {
    for (const lease of [false, true]) {
      const f = fixture(2, { at: new Vec3(6.5, 66, 0.5), shelf: true });
      installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
      const held = lease ? executeAction(f.bot, 'floor-melee', 4000, (() => cuttable(f.bot)) as never,
        { priority: 250, safetyLease: true, waitForQuiescence: false, legacyExecutingSkill: true }) : null;
      await new Promise(resolve => setTimeout(resolve, 20));
      const zone = landingZone({ x: 0.5, y: 68, z: 0.5 });
      for (let k = 0; k <= 130 && f.walked.length < 3; k += 3) {
        const t = k / 20;
        f.dragon.position = new Vec3(0.87, 80 - Math.min(12, 4 * t), 70.5 - 12 * t);
        f.bot.emit('physicsTick');
        await new Promise(resolve => setTimeout(resolve, 8));
      }
      await waitFor(() => f.walked.length > 3, 1500);
      await waitFor(() => !f.bot.floorReflexes.busy, 1500);
      expect(f.walked.length, `lease ${lease}`).toBeGreaterThan(3);
      expect(landingZoneHit(zone, { x: f.bot.entity.position.x, y: 66, z: f.bot.entity.position.z }), `lease ${lease}`).toBeNull();
      expect(retreats(f.bot).some(line => /止まり木へ降りてくる/u.test(line)), `lease ${lease}`).toBe(true);
      await held?.catch(() => undefined);
    }
  });
});

describe('noteDragon is safe to call with nothing to note', () => {
  it('does nothing outside the End and with no dragon', () => {
    const f = fixture(8);
    f.bot.game.dimension = 'minecraft:overworld';
    expect(() => noteDragon(f.bot, 1000)).not.toThrow();
    const g = fixture(8); g.bot.entities = {};
    expect(() => noteDragon(g.bot, 1000)).not.toThrow();
  });
});
