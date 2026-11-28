import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dragonHazards } from '../../src/services/minebot/utils/dragonDanger.js';
import { installFloorReflexes } from '../../src/services/minebot/utils/floorReflexes.js';
import { floorConfig } from '../../src/services/minebot/utils/floorConfig.js';

afterEach(() => { vi.restoreAllMocks(); });

const block = (name: string, position: Vec3) => ({ name, position, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] });
/** A body on an open floor (y 64) in the End and a dragon that the test moves: a synthetic fixture, not a lab coordinate. */
function fixture(phase = 8) {
  let yaw = 0;
  const walked: Vec3[] = [];
  const dragon: any = { id: 24, name: 'ender_dragon', position: new Vec3(-60, 66.5, 0.5), yaw: -Math.PI / 2, metadata: [] };
  dragon.metadata[16] = phase;
  const bot: any = Object.assign(new EventEmitter(), {
    game: { dimension: 'minecraft:the_end' }, health: 20, food: 20,
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5), onGround: true, velocity: new Vec3(0, 0, 0) }, entities: { 24: dragon },
    registry: { entitiesByName: {} },
    inventory: { items: () => [{ name: 'iron_sword', type: 1, count: 1 }], slots: [] },
    blockAt: (p: Vec3) => block(p.y < 64 ? 'end_stone' : 'air', p),
    look: vi.fn((y: number) => { yaw = y; }),
    setControlState: vi.fn((key: string, value: boolean) => {
      if (key === 'forward' && value) { bot.entity.position = bot.entity.position.offset(-Math.sin(yaw) * 0.6, 0, -Math.cos(yaw) * 0.6); walked.push(bot.entity.position.clone()); }
    }),
    clearControlStates: vi.fn(), equip: vi.fn(async () => undefined), consume: vi.fn(async () => undefined),
  });
  return { bot, dragon, walked };
}
/** Two looks 200 ms apart at 23 blocks a second along +x (the speed read from the 20th run: 11.5 blocks in 0.5 s). */
function seen(bot: any, dragon: any, from: Vec3, now = 10_000, options: { flight?: boolean } = { flight: true }) {
  dragon.position = from.clone(); dragonHazards(bot, { now, ...options });
  dragon.position = from.offset(4.6, 0, 0);
  return dragonHazards(bot, { now: now + 200, ...options });
}

describe('a dragon in flight that comes at the body is a hazard (19th and 20th runs, 11/28)', () => {
  it('(a) a dragon charging along x with its wings at the body: the line, the time and why are told', () => {
    const f = fixture();
    const hazards = seen(f.bot, f.dragon, new Vec3(-40, 66.5, 0.5));
    const charge = hazards.find(h => h.kind === 'charge');
    expect(charge).toBeTruthy();
    expect(charge!.why).toMatch(/飛んでくる竜.*秒後に体へ届く/u);
    expect(charge!.line!.length).toBeGreaterThan(10);
  });

  it('(b) the floor reflex asks for the flight, the routes that choose where to stand do not', () => {
    const f = fixture();
    expect(seen(f.bot, f.dragon, new Vec3(-40, 66.5, 0.5), 10_000, {}).some(h => h.kind === 'charge')).toBe(false);
  });

  it('(c) a dragon circling above the wing box (feet 8 over the body), one flying away, one seen only once, and a body 16 blocks off the line are not hazards', () => {
    const high = fixture(0);
    expect(seen(high.bot, high.dragon, new Vec3(-40, 73.5, 0.5)).length).toBe(0);
    const away = fixture();
    away.dragon.position = new Vec3(40, 66.5, 0.5); dragonHazards(away.bot, { now: 1000, flight: true });
    away.dragon.position = new Vec3(44.6, 66.5, 0.5);
    expect(dragonHazards(away.bot, { now: 1200, flight: true }).length).toBe(0);
    const once = fixture();
    once.dragon.position = new Vec3(-20, 66.5, 0.5);
    expect(dragonHazards(once.bot, { now: 1000, flight: true }).length).toBe(0);
    // circling (0) keeps the straight line; a charge (8) turns at the body wherever it stands, which minecraftDragonStandoff.test.ts reads
    const wide = fixture(0);
    wide.bot.entity.position = new Vec3(0.5, 64, 16.5);
    expect(seen(wide.bot, wide.dragon, new Vec3(-40, 66.5, 0.5)).length).toBe(0);
  });

  it('(d) the sit, the take-off and the hover keep their own rules: no charge line there', () => {
    for (const phase of [4, 5, 6, 7, 10]) {
      const f = fixture(phase);
      expect(seen(f.bot, f.dragon, new Vec3(-40, 66.5, 0.5)).some(h => h.kind === 'charge')).toBe(false);
    }
  });

  it('(d2) the landing (2 approach, 3 landing) is read like the flight, and told as a landing (the 21st run, 11/28: a wing blow at the perch with no zone drawn)', () => {
    for (const phase of [2, 3]) {
      const f = fixture(phase);
      const charge = seen(f.bot, f.dragon, new Vec3(-40, 66.5, 0.5)).find(h => h.kind === 'charge');
      expect(charge, `phase ${phase}`).toBeTruthy();
      expect(charge!.why).toMatch(/着地する竜/u);
    }
  });

  it('(d3) a landing dragon stops at the perch: its boxes are not drawn past it (without a perch in sight the line goes on)', () => {
    const run = (perch: boolean) => {
      const f = fixture(3);
      f.bot.blockAt = (p: Vec3) => block(p.y < 64 ? 'end_stone' : perch && p.x === 0 && p.z === 0 && p.y === 68 ? 'bedrock' : 'air', p);
      f.dragon.position = new Vec3(-10, 70.5, 0.5); dragonHazards(f.bot, { now: 10_000, flight: true });
      f.dragon.position = new Vec3(-5.4, 70.5, 0.5);
      // a body 45 blocks past the perch along the line, at the height of the wings: a line that went on would meet it
      f.bot.entity.position = new Vec3(40.5, 69, 0.5);
      return dragonHazards(f.bot, { now: 10_200, flight: true }).some(h => h.kind === 'charge');
    };
    expect(run(false)).toBe(true);
    expect(run(true)).toBe(false);
  });

  it('(e) dragonTick walks across the dragon\'s line (not along it) and tells it as a retreat', async () => {
    const f = fixture();
    installFloorReflexes(f.bot, floorConfig({ MINEBOT_FCA_REFLEXES: 'default' }), { fleeTickMs: 1 });
    f.dragon.position = new Vec3(-20, 66.5, 0.5);
    f.bot.emit('physicsTick');
    await new Promise(resolve => setTimeout(resolve, 160));
    f.dragon.position = new Vec3(-15.4, 66.5, 0.5); // 4.6 blocks in the 160 ms and a bit: about 23 blocks a second
    f.bot.emit('physicsTick');
    const end = Date.now() + 2000;
    while (f.walked.length === 0 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
    while (f.bot.floorReflexes.busy && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
    expect(f.walked.length).toBeGreaterThan(3);
    const last = f.walked[f.walked.length - 1];
    expect(Math.abs(last.z - 0.5)).toBeGreaterThan(Math.abs(last.x - 0.5) * 3);
    const kinds = f.bot.reflexLedger.entriesSince(0).map((entry: any) => entry.kind);
    expect(kinds).toContain('retreat');
  });
});
