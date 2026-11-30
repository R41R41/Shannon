import { afterEach, describe, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { EndermanCamp } from '../../src/services/minebot/utils/huntEndermanCamp.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// 11/30 fix 8, A2 (7th run, 21:28:21 to 27): `advance` hands an angry enderman within 4.2 m to the fight before any roof is laid, but `strikePoint` wanted the body at the roof's centre
// (±0.2 m); a body that had walked up stood beside it, struck nothing for 5 s and gave the enderman up. With no roof laid and none standing, the centre is not asked for.
function field(roof: boolean) {
  const blocks: Record<string, string> = {};
  const bot: any = {
    entity: { id: 1, position: new Vec3(0.5, 0, 0.5), onGround: true, yaw: 0 }, entities: {}, registry: {},
    gazeGuard: { enabled: true }, inventory: { slots: [], items: () => [{ name: 'cobblestone', count: 64 }] }, fixtureBlocks: blocks,
    blockAt: (p: Vec3) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      const name = blocks[`${x},${y},${z}`] ?? (y < 0 ? 'stone' : roof && y === 2 && Math.abs(x) <= 1 && Math.abs(z) <= 1 ? 'cobblestone' : 'air');
      return { name, position: new Vec3(x, y, z), boundingBox: name === 'air' ? 'empty' : 'block' };
    },
    lookAt: vi.fn(async () => undefined), setControlState: vi.fn(),
  };
  const live = { id: 200, name: 'enderman', position: new Vec3(2.0, 0, 0.5), isValid: true };
  bot.entities[live.id] = live;
  const ctx: StepContext = { bot, stop: new AbortController().signal, deadline: Date.now() + 14_000, base: { x: 0, y: 0, z: 0 }, facing: 'north' };
  return { bot, ctx, live };
}
afterEach(() => { vi.useRealTimers(); });

describe('the strike at a close angry enderman before any roof is laid', () => {
  for (const [dx, dz] of [[0.3, 0], [0.45, 0.1], [-0.4, 0.3], [0.1, -0.45]] as Array<[number, number]>) {
    it(`no roof laid or standing, the body ${dx},${dz} m off the cell's centre, the enderman 1.5 m away and angry: the fight is handed on and a blow can be struck`, async () => {
      const f = field(false), camp = new EndermanCamp(f.ctx, f.live);
      try {
        camp.angeredAt = Date.now();
        f.bot.entity.position = new Vec3(0.5 + dx, 0, 0.5 + dz);
        expect((await camp.advance(f.live, Date.now(), 1.5, true)).kind).toBe('fight');
        expect(camp.strikePoint(f.live)).not.toBeNull();
      } finally { camp.release(); }
    });
  }

  it('the other tests are as before: out of reach (the enderman 6 m off) there is no point, and no centre is a pass for an enderman behind a wall', async () => {
    const f = field(false), camp = new EndermanCamp(f.ctx, f.live);
    try {
      camp.angeredAt = Date.now();
      f.bot.entity.position = new Vec3(0.9, 0, 0.5);
      f.live.position = new Vec3(6.5, 0, 0.5);
      expect(camp.strikePoint(f.live)).toBeNull();
      f.live.position = new Vec3(2.0, 0, 0.5);
      f.bot.fixtureBlocks['1,0,0'] = 'netherrack'; f.bot.fixtureBlocks['1,1,0'] = 'netherrack';
      expect(camp.strikePoint(f.live)).toBeNull();
    } finally { camp.release(); }
  });

  it('a roof that stands already (the plan has nothing to lay): the strike is from its centre only, as before', async () => {
    const f = field(true), camp = new EndermanCamp(f.ctx, f.live);
    try {
      camp.angeredAt = Date.now();
      f.bot.entity.position = new Vec3(0.9, 0, 0.5);
      expect(camp.strikePoint(f.live)).toBeNull();
      f.bot.entity.position = new Vec3(0.5, 0, 0.5);
      expect(camp.strikePoint(f.live)).not.toBeNull();
    } finally { camp.release(); }
  });

  it('a roof being laid (one cap down): the strike is from its centre only, as before', async () => {
    const f = field(false), camp = new EndermanCamp(f.ctx, f.live);
    try {
      camp.angeredAt = Date.now();
      f.bot.entity.position = new Vec3(0.9, 0, 0.5);
      expect(camp.strikePoint(f.live)).not.toBeNull();
      (camp as any).laid = 1;
      expect(camp.strikePoint(f.live)).toBeNull();
      f.bot.entity.position = new Vec3(0.5, 0, 0.5);
      expect(camp.strikePoint(f.live)).not.toBeNull();
    } finally { camp.release(); }
  });
});
