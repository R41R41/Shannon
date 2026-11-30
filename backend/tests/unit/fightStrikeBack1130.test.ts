import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 11/30 fix 8, A1 (7th run, 21:28:23 to 21:28:33): an angry enderman struck the body for ~12 s and no reflex struck back. Two things held the blow back: the 20 s grace of a hand that had
// ENDED (`headFightsKind`), and the `engageFor` the hand puts up as it ends (`engagedWithAny`). Both are tried through the real reflex entrance (one physics tick at a time).
vi.mock('../../src/services/minebot/utils/loadedBlockScan.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/minebot/utils/loadedBlockScan.js')>();
  return { ...actual, scanLoadedBlocks: vi.fn(() => ({ hits: [], columns: 1, reachMetres: 20, sectionsScanned: 1 })) };
});
vi.mock('../../src/services/minebot/utils/primitives/walk.js', () => ({ walk: vi.fn(async () => ({ ok: true, text: 'walked' })) }));
vi.mock('../../src/services/minebot/utils/primitives/dig.js', () => ({ dig: vi.fn(async () => ({ ok: true, text: 'dug' })) }));

const owner = await import('../../src/services/minebot/utils/combatOwner.js');
const floor = await import('../../src/services/minebot/utils/floorReflexes.js');
const engagement = await import('../../src/services/minebot/utils/engagement.js');
const { floorConfig } = await import('../../src/services/minebot/utils/floorConfig.js');
const { installHitRecord } = await import('../../src/services/minebot/utils/hitRecord.js');
const { ensureReflexLedger } = await import('../../src/services/minebot/utils/reflexLedger.js');

const IRON_SWORD = { name: 'iron_sword', type: 1, count: 1 }, SHIELD = { name: 'shield', type: 2, count: 1 };
const angryEnderman = (id: number, x: number, z = 0.5) => ({ id, name: 'enderman', type: 'hostile', health: 10, height: 2.9, width: 0.6, position: new Vec3(x, 64, z), metadata: [0, 0, true] as unknown[], isValid: true });

/** A body on a floor (or on a one-cell pillar when `rim`), the hit record installed from the server's damage packets, the real floor reflexes installed. */
function fixture(enemies: any[], options: { health?: number; rim?: boolean } = {}) {
  const listeners: Record<string, Array<(packet: any) => void>> = {};
  const handlers: Record<string, (packet: any) => void> = new Proxy({}, { get: (_target, event: string) => (packet: any) => { for (const listener of listeners[event] ?? []) listener(packet); } });
  const world = options.rim ? (x: number, y: number, z: number) => (y <= 63 && x === 0 && z === 0 ? 'stone' : null) : (_x: number, y: number) => (y <= 63 ? 'stone' : null);
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, metadata: [0], velocity: new Vec3(0, 0, 0) },
    health: options.health ?? 18, food: 20, game: { dimension: 'overworld', difficulty: 'normal' }, entities: {} as Record<number, any>,
    inventory: { items: () => [IRON_SWORD, SHIELD], slots: Object.assign(new Array(46).fill(null), { 45: SHIELD }) }, heldItem: IRON_SWORD, controlState: {}, usingHeldItem: false,
    registry: { entitiesByName: { enderman: { type: 'hostile', metadataKeys: ['a', 'b', 'creepy'] } }, blocksByName: {}, items: {} },
    _client: { on: (event: string, listener: (packet: any) => void) => { (listeners[event] ??= []).push(listener); } },
    setControlState: vi.fn((key: string, value: boolean) => { bot.controlState[key] = value; }), getControlState: vi.fn(() => false),
    clearControlStates: vi.fn(() => { bot.controlState = {}; }), stopDigging: vi.fn(), look: vi.fn(), lookAt: vi.fn(async () => undefined),
    equip: vi.fn(async (item: any) => { bot.heldItem = item; }), activateItem: vi.fn(), deactivateItem: vi.fn(), attack: vi.fn(), world: {},
    blockAt: (p: Vec3) => { const at = p.floored(), name = world(at.x, at.y, at.z); return { name: name ?? 'air', boundingBox: name ? 'block' : 'empty', diggable: true, hardness: 1.5, position: at }; },
  });
  installHitRecord(bot);
  floor.installFloorReflexes(bot, floorConfig({}), { fleeTickMs: 1 });
  // The reflexes read the fall of health tick by tick: one tick at the health the body has, so that the next fall is seen as one.
  bot.emit('physicsTick');
  // The enemies come after that tick (with them there, a winnable fight is begun by the rule in the warm-up tick itself, before the test has put up any word).
  for (const entity of enemies) bot.entities[entity.id] = entity;
  return { bot, handlers };
}
const entries = (bot: any) => bot.reflexLedger.entriesSince(0) as Array<{ kind: string; detail: string; outcome: string }>;
const meleeEntries = (bot: any) => entries(bot).filter(entry => entry.kind === 'melee');
const idle = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms));
function struck(bot: any, handlers: Record<string, (packet: any) => void>, by: number, health: number): void {
  handlers.damage_event({ entityId: 1, sourceCauseId: by + 1, sourceDirectId: by + 1 });
  bot.health = health; bot.emit('health');
}
// One tick, after the reflexes' own gaps (150 and 250 ms) from the warm-up tick of the fixture.
const tick = async (bot: any) => { await idle(300); bot.emit('physicsTick'); await idle(300); };
afterEach(() => { vi.restoreAllMocks(); delete process.env.MINEBOT_HEAD_COMBAT_OWNER; });

describe('A1: the hand that ended does not hold the blow back (the grace of 20 s holds the flee and the wall, not the strike)', () => {
  it('headRunsKind: a running hand names its kind; an ended one (inside its grace) does not; headFightsKind still counts the grace', () => {
    const { bot } = fixture([angryEnderman(5, 3)]);
    const t0 = Date.now();
    const end = owner.markHeadCombat(bot, 'fight', ['enderman'], t0, 5);
    expect(owner.headRunsKind(bot, 'enderman', t0 + 100)).toBe(true);
    expect(owner.headRunsKind(bot, 'piglin', t0 + 100)).toBe(false);
    end();
    expect(owner.headRunsKind(bot, 'enderman', t0 + 5_000)).toBe(false);
    expect(owner.headFightsKind(bot, 'enderman', t0 + 5_000)).toBe(true);
    bot.health = 5;
    expect(owner.headRunsKind(bot, 'enderman', t0 + 5_000)).toBe(false);
  });

  it('the grace of an ended hand, the enderman it named angry and 2.6 m off and striking the body: a reflex strikes back (before the fix: none, for ~12 s)', async () => {
    const { bot, handlers } = fixture([angryEnderman(5, 3.1)]);
    const end = owner.markHeadCombat(bot, 'fight', ['enderman'], Date.now(), 5); end();
    struck(bot, handlers, 5, 17.8);
    await tick(bot);
    expect(bot.attack).toHaveBeenCalled();
    expect(bot.attack.mock.calls.every(([target]: [any]) => target.id === 5)).toBe(true);
  });

  it('a hand that RUNS and names the kind keeps the reflexes off it, struck or not (the hand strikes it itself)', async () => {
    const { bot, handlers } = fixture([angryEnderman(5, 3.1)]);
    owner.markHeadCombat(bot, 'fight', ['enderman'], Date.now(), 5);
    struck(bot, handlers, 5, 17.8);
    await tick(bot);
    expect(bot.attack).not.toHaveBeenCalled();
    expect(meleeEntries(bot)).toHaveLength(0);
  });
});

describe('A1: the hand\'s own `engageFor` (afterHand) lets a blow back through for an enderman that has struck the body in the last 3 s', () => {
  it('struck just now: the blow back is struck', async () => {
    const { bot, handlers } = fixture([angryEnderman(5, 3.1)]);
    engagement.engageFor(bot, ['enderman'], 20_000, Date.now(), { afterHand: true });
    struck(bot, handlers, 5, 17.8);
    await tick(bot);
    expect(bot.attack).toHaveBeenCalled();
  });

  it('not struck (the enderman is only near): left alone, as before', async () => {
    const { bot } = fixture([angryEnderman(5, 3.1)]);
    engagement.engageFor(bot, ['enderman'], 20_000, Date.now(), { afterHand: true });
    await tick(bot);
    expect(bot.attack).not.toHaveBeenCalled();
    expect(meleeEntries(bot)).toHaveLength(0);
  });

  it('struck, but 5 s ago: not "lately" (the 3 s window); another kind did not strike', async () => {
    const { bot, handlers } = fixture([angryEnderman(5, 3.1)]);
    engagement.engageFor(bot, ['enderman'], 20_000, Date.now(), { afterHand: true });
    struck(bot, handlers, 5, 17.8);
    expect(owner.struckByKindLately(bot, 'enderman', Date.now() + 5_000)).toBe(false);
    expect(owner.struckByKindLately(bot, 'enderman', Date.now())).toBe(true);
    expect(owner.struckByKindLately(bot, 'piglin', Date.now())).toBe(false);
  });

  it('the planner\'s own engageFor (accept-threat, not afterHand) keeps its meaning whole: struck or not, the reflexes leave the kind to it', async () => {
    const { bot, handlers } = fixture([angryEnderman(5, 3.1)]);
    engagement.engageFor(bot, ['enderman'], 20_000);
    struck(bot, handlers, 5, 17.8);
    await tick(bot);
    expect(bot.attack).not.toHaveBeenCalled();
    expect(meleeEntries(bot)).toHaveLength(0);
  });

  it('a step back or a wall is not made for it (end1109p02): on a rim, struck, the only hand is a blow; the same body with no word on the kind makes the rim\'s hands', async () => {
    const held = fixture([angryEnderman(5, 2.1)], { rim: true });
    engagement.engageFor(held.bot, ['enderman'], 20_000, Date.now(), { afterHand: true });
    struck(held.bot, held.handlers, 5, 17.8);
    await tick(held.bot);
    expect(meleeEntries(held.bot).filter(entry => !/打ち返/u.test(entry.detail))).toHaveLength(0);
    const free = fixture([angryEnderman(5, 2.1)], { rim: true });
    struck(free.bot, free.handlers, 5, 17.8);
    await tick(free.bot);
    expect(entries(free.bot).length).toBeGreaterThan(0);
  });

  it('a different kind of enemy is not let through or held by it: a brute striking the body is the reflexes own, whatever the word on endermen', async () => {
    const brute = { id: 9, name: 'piglin_brute', type: 'hostile', health: 50, height: 1.95, width: 0.6, position: new Vec3(2.6, 64, 0.5), metadata: [] as unknown[], isValid: true };
    const { bot, handlers } = fixture([angryEnderman(5, 6.1), brute]);
    bot.registry.entitiesByName.piglin_brute = { type: 'hostile' };
    engagement.engageFor(bot, ['enderman'], 20_000, Date.now(), { afterHand: true });
    struck(bot, handlers, 9, 17.8);
    await tick(bot);
    // The brute is judged by the reflexes (a hand or a refusal told in the ledger), as any enemy the word does not name.
    expect(entries(bot).some(entry => /piglin_brute/u.test(entry.detail))).toBe(true);
  });
});

describe('D4: struckByKindLately reads names as the hold does', () => {
  it('a zombified piglin that struck is not a piglin, and a wither skeleton is not a skeleton; the same name is', () => {
    const zp = { id: 20, name: 'zombified_piglin', type: 'hostile', health: 20, position: new Vec3(3, 64, 0.5), metadata: [] as unknown[], isValid: true };
    const ws = { id: 21, name: 'wither_skeleton', type: 'hostile', health: 20, position: new Vec3(3, 64, 2.5), metadata: [] as unknown[], isValid: true };
    const { bot, handlers } = fixture([zp, ws]);
    struck(bot, handlers, 20, 17); struck(bot, handlers, 21, 15);
    const t = Date.now();
    expect(owner.struckByKindLately(bot, 'piglin', t)).toBe(false);
    expect(owner.struckByKindLately(bot, 'skeleton', t)).toBe(false);
    expect(owner.struckByKindLately(bot, 'zombified_piglin', t)).toBe(true);
    expect(owner.struckByKindLately(bot, 'wither_skeleton', t)).toBe(true);
  });
});

describe('engageFor / engagedWithAny: the hand\'s word is told apart from the planner\'s', () => {
  it('exceptAfterHand leaves out the hand\'s word only', () => {
    const bot: any = {};
    engagement.engageFor(bot, ['enderman'], 20_000, Date.now(), { afterHand: true });
    expect(engagement.engagedWithAny(bot, ['enderman'], { exceptAccepted: true })).toBe(true);
    expect(engagement.engagedWithAny(bot, ['enderman'], { exceptAccepted: true, exceptAfterHand: true })).toBe(false);
    engagement.engageFor(bot, ['enderman'], 20_000);          // the planner's word takes the place of the last (one at a time, as before)
    expect(engagement.engagedWithAny(bot, ['enderman'], { exceptAccepted: true, exceptAfterHand: true })).toBe(true);
    expect(engagement.timedEngagement(bot)?.kinds).toEqual(['enderman']);
  });
});

describe('A4: a meal that failed says why in its ledger line', () => {
  it('the server never answers: the line is `eat`, failed, and carries the reason', async () => {
    const bot: any = Object.assign(new EventEmitter(), { entity: { id: 1, name: 'player', position: new Vec3(0, 65, 0), yaw: 0, pitch: 0, onGround: true },
      health: 5, food: 10, game: { dimension: 'overworld' }, entities: {}, inventory: { items: () => [{ name: 'bread', count: 3 }], slots: new Array(46).fill(null) },
      controlState: {}, executingSkill: false, interruptExecution: false,
      clearControlStates: vi.fn(), setControlState: vi.fn(), look: vi.fn(async () => {}), equip: vi.fn(async () => {}),
      consume: vi.fn(async () => { throw new Error('the server never answered'); }) });
    const ledger = ensureReflexLedger(bot);
    floor.installFloorReflexes(bot, floorConfig({}), { now: () => Date.now() });
    bot.emit('physicsTick');
    await vi.waitFor(() => expect(ledger.entriesSince(-1).some(entry => entry.kind === 'eat' && entry.outcome === 'failed')).toBe(true), { timeout: 3000, interval: 20 });
    const line = ledger.entriesSince(-1).find(entry => entry.kind === 'eat' && entry.outcome === 'failed')!;
    expect(line.detail).toMatch(/^食事（bread）（できなかった: .+）$/u);
  });
});
