import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import { EndermanCamp } from '../../src/services/minebot/utils/huntEndermanCamp.js';
import { moveTarget } from '../../src/services/minebot/utils/huntEndermanMove.js';
import { roofWalkable, StareClock, STARE_CONE_MS, STARE_GAP_MS } from '../../src/services/minebot/utils/huntEndermanStare.js';
import { goResumeWords, huntHand, reflexCutGo, resumeBlocked, resumeHands } from '../../src/services/minebot/integration/commonFca/goResume.js';
import type { StepContext } from '../../src/services/minebot/utils/primitives/common.js';

// ---- the stare clock: a stretch with the line cut counts neither toward the cone nor the wall (review 5)
describe('the stare clock and a cut line', () => {
  it('a look that comes back after a long gap does not carry the gap into the cone time', () => {
    const c = new StareClock();
    c.sample(1_000, true, false);
    c.sample(1_300, true, false);
    // 8 s with no sample (the line was cut, the loop did not look); back in the cone
    expect(c.sample(9_300, true, false)).toBe('keep');
    expect(c.inConeMs).toBe(300);
    let verdict = 'keep';
    for (let ms = 9_400; ms <= 9_300 + STARE_CONE_MS; ms += 100) verdict = c.sample(ms, true, false);
    expect(verdict).toBe('missed');
  });
  it('the wall cap does not count the gap either', () => {
    const c = new StareClock();
    c.sample(1_000, false, false);
    expect(c.sample(1_000 + STARE_GAP_MS + 5_000, false, false)).toBe('keep');
  });
});

// ---- the roof's ground read has a clock (review 8)
describe('roofWalkable with a deadline', () => {
  const flat = (x: number, y: number, z: number) => ({ name: y < 64 ? 'netherrack' : 'air', solid: y < 64 });
  it('a flat floor is walkable out to the ring; a read already past its time is not (the area read so far stands)', () => {
    expect(roofWalkable(flat as any, { x: 0, y: 64, z: 0 })).toBe(true);
    expect(roofWalkable(flat as any, { x: 0, y: 64, z: 0 }, undefined, Date.now() - 1)).toBe(false);
  });
});

// ---- the move: only when none whose eyes are in sight is left (review 3)
describe('moveTarget counts the ones in sight', () => {
  const bot = (...xs: number[]) => ({ entity: { id: 1, position: new Vec3(0.5, 64, 0.5) },
    entities: Object.fromEntries(xs.map((x, i) => [i + 10, { id: i + 10, name: 'enderman', position: new Vec3(x, 64, 0.5), isValid: true }])) }) as any;
  it('two endermen at 20 m behind a hill are no one in sight: the hunt moves to their group', () => {
    const group = moveTarget(bot(20.5, 24.5), 64, () => false, () => false, 1);
    expect(group?.n).toBe(2);
  });
  it('one in sight is enough to stay (below 1), and the force of three failures moves anyway', () => {
    const b = bot(20.5, 24.5);
    expect(moveTarget(b, 64, () => false, e => e.id === 10, 1)).toBeNull();
    expect(moveTarget(b, 64, () => false, e => e.id === 10, 1, true)?.n).toBe(2);
  });
  it('the ones skipped are left out of the group', () => {
    expect(moveTarget(bot(20.5, 24.5), 64, e => e.id === 10, () => false, 1, true)).toBeNull();
  });
});

// ---- the camp knows whether the body is under its finished roof, and walks back to it (review 2)
function camp(roof: boolean) {
  const blocks: Record<string, string> = {};
  const bot: any = {
    entity: { id: 1, position: new Vec3(0.5, 0, 0.5), onGround: true, yaw: 0 }, entities: {}, registry: {}, gazeGuard: { enabled: true },
    inventory: { slots: [], items: () => [{ name: 'cobblestone', count: 64 }] },
    blockAt: (p: Vec3) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      const name = blocks[`${x},${y},${z}`] ?? (y < 0 ? 'stone' : roof && y === 2 && Math.abs(x) <= 1 && Math.abs(z) <= 1 ? 'cobblestone' : 'air');
      return { name, position: new Vec3(x, y, z), boundingBox: name === 'air' ? 'empty' : 'block' };
    },
    lookAt: vi.fn(async () => undefined), setControlState: vi.fn(),
  };
  const live = { id: 200, name: 'enderman', position: new Vec3(12.5, 0, 0.5), isValid: true };
  bot.entities[live.id] = live;
  const ctx: StepContext = { bot, stop: new AbortController().signal, deadline: Date.now() + 14_000, base: { x: 0, y: 0, z: 0 }, facing: 'north' };
  return { bot, ctx, live };
}
describe('EndermanCamp.insideRoof / goHome', () => {
  it('under the finished roof: inside; one step out of its 3x3: not', async () => {
    const f = camp(true), c = new EndermanCamp(f.ctx, f.live);
    try {
      expect(c.insideRoof()).toBe(true);
      expect(await c.goHome()).toBe(true);
      f.bot.entity.position = new Vec3(5.5, 0, 0.5);
      expect(c.insideRoof()).toBe(false);
    } finally { c.release(); }
  });
  it('a roof not yet laid is no roof: not inside, and there is nowhere to go home to', async () => {
    const f = camp(false), c = new EndermanCamp(f.ctx, f.live);
    try {
      expect(c.insideRoof()).toBe(false);
      expect(await c.goHome()).toBe(false);
    } finally { c.release(); }
  });
});

// ---- the act goes on with the hunt after a reflex cut it (goResume, as for a go)
describe('goResume for the kind\'s hunt', () => {
  const hunt = { do: 'fight', target: 'enderman', pearls: 12, seconds: 300 };
  const cutReport = (hand: Record<string, unknown>) => ({ stoppedBy: 'reflex', doneMet: false, lines: [{ i: 1, do: hand.do, status: 'stopped', end: 'cut' }] }) as any;

  it('knows the hunt hand: the kind by name, not an id, not a flight, not a den', () => {
    expect(huntHand(hunt)).toBe(true);
    expect(huntHand({ do: 'fight', target: '#5' })).toBe(false);
    expect(huntHand({ do: 'fight', target: 'enderman', stance: 'flee' })).toBe(false);
    expect(huntHand({ do: 'fight', target: 'enderman', den: {} })).toBe(false);
    expect(huntHand({ do: 'fight', target: 'zombie' })).toBe(false);
  });
  it('a reflex that cut the hunt hand is one to go on from', () => {
    expect(reflexCutGo(cutReport(hunt), [hunt], undefined)).toEqual({ index: 0 });
    expect(reflexCutGo(cutReport({ do: 'fight', target: '#5' }), [{ do: 'fight', target: '#5' }], undefined)).toBeNull();
  });
  it('goes on with the seconds that are left and the same pearls (a total carried, not how many more)', () => {
    const next = resumeHands([hunt], 0, 100);
    expect(next.seconds).toBe(200);
    expect(next.hands[0]).toMatchObject({ do: 'fight', target: 'enderman', seconds: 200, pearls: 12 });
  });
  it('is blocked at a health under its limit, with another creature near, or with the pearls got', () => {
    const body = (health: number, mobs: any[] = []) => ({ health, entity: { position: new Vec3(0, 64, 0) }, entities: Object.fromEntries(mobs.map(m => [m.id, m])), registry: {}, inventory: { slots: new Array(46).fill(null) } }) as any;
    expect(resumeBlocked(body(20), hunt)).toBeNull();
    expect(resumeBlocked(body(11), hunt)).toContain('狩りの下限 12');
    expect(resumeBlocked(body(11), { ...hunt, retreatHp: 10 })).toBeNull();
    expect(resumeBlocked(body(20, [{ id: 9, name: 'piglin', position: new Vec3(4, 64, 0), isValid: true }]), hunt)).toContain('エンダーマン以外の敵が近い');
    expect(resumeBlocked(body(20), hunt, 11)).toBeNull();
    expect(resumeBlocked(body(20), hunt, 12)).toContain('目標の合計');
  });
  it('says it in its own words', () => {
    expect(goResumeWords(['melee'], 1, 2_000, '', 'エンダーマン狩り')).toContain('同じ エンダーマン狩り を続けた');
  });
});
