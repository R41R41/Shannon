import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

// With the dragonbed MOD on the server the booking is handed to it (11/29): the body only books, walks to the stand the MOD names and says what came of it. The way, the laying and the
// firing of the body's own booking have their own suite (minecraftBedReserve.test.ts); here they are replaced so that nothing of them may run.
const mocks = vi.hoisted(() => ({ probe: vi.fn(), plan: vi.fn(), go: vi.fn(), place: vi.fn(), burst: vi.fn() }));
vi.mock('../../src/services/minebot/utils/probeBedsite.js', () => ({ probeBedsite: mocks.probe }));
vi.mock('../../src/services/minebot/utils/routeBudget.js', async original => ({ ...await original<any>(), planFromBody: mocks.plan }));
vi.mock('../../src/services/minebot/utils/primitives/go.js', async original => ({ ...await original<any>(), go: mocks.go }));
vi.mock('../../src/services/minebot/utils/primitives/place.js', async original => ({ ...await original<any>(), place: mocks.place }));
vi.mock('../../src/services/minebot/utils/primitives/bedBurst.js', async original => ({ ...await original<any>(), bedBurst: mocks.burst }));
vi.mock('../../src/services/minebot/utils/bedBurstRuntime.js', () => ({ bedBurstWorld: () => ({ dragon: () => null }) }));

import { bedReserve, cancelBedReserve } from '../../src/services/minebot/utils/primitives/bedReserve.js';
import { modEndWords, modMayBePresent, parseModLine } from '../../src/services/minebot/utils/dragonBedMod.js';

afterEach(() => { vi.clearAllMocks(); });

const line = (ev: string, d: Record<string, unknown> = {}, id = 1) => `[dragonbed] ${JSON.stringify({ ev, id, d })}`;

/** A body in the End that is a real event emitter, with the chat it sends recorded and a server (the MOD or not) that answers it. */
function fixture(server: (command: string, say: (text: string) => void) => void) {
  const sent: string[] = [];
  const emitter = new EventEmitter();
  const dragon: any = { id: 43, name: 'ender_dragon', position: { x: 60, y: 90, z: 0.5 }, yaw: 0, metadata: [] as unknown[] };
  dragon.metadata[16] = 0; dragon.metadata[9] = 200; dragon.position.distanceTo = () => 60;
  const bot: any = Object.assign(emitter, {
    game: { dimension: 'the_end' }, entities: { 43: dragon }, health: 20,
    entity: { position: { x: 8.5, y: 63, z: -8.5, distanceTo: () => 10 }, onGround: true },
    inventory: { items: () => [{ name: 'red_bed', count: 9 }] },
    blockAt: () => ({ name: 'air' }),
    chat: (text: string) => { sent.push(text); setTimeout(() => server(text, (t: string) => emitter.emit('messagestr', t)), 5); },
  });
  const progress = vi.fn();
  const ctx = { bot, stop: new AbortController().signal, deadline: Date.now() + 120_000, facing: 'north' as const, base: { x: 8, y: 63, z: -9 }, progress };
  return { bot, ctx, sent, say: (text: string) => emitter.emit('messagestr', text), progress };
}
const after = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('the lines of the MOD', () => {
  it('reads a line inside the text the server sent, and nothing else', () => {
    expect(parseModLine(line('bed', { n: 2 }, 7))).toEqual({ ev: 'bed', id: 7, d: { n: 2 } });
    expect(parseModLine('<Steve> hello')).toBeNull();
    expect(parseModLine('[dragonbed] {broken')).toBeNull();
  });
  it('names why a booking ended in plain words', () => {
    expect(modEndWords('done')).toMatchObject({ ok: true, code: 'reserve_done' });
    expect(modEndWords('player_dead').text).toMatch(/体が死んだ/u);
    expect(modEndWords('weird').text).toMatch(/weird/u);
  });
});

describe('the booking handed to the MOD', () => {
  it('books at the MOD, walks to the stand it names when the head is out of reach, and tells every bed and the end in plain words', async () => {
    const f = fixture((command, say) => { if (command.startsWith('/dragonbed reserve')) say(line('reserved', { count: 3, seconds: 20 })); });
    mocks.go.mockImplementation(async () => ({ ok: true, text: '着いた' }));
    const run = bedReserve(f.ctx as any, { count: 3, seconds: 20 });
    await after(80);
    expect(f.sent).toEqual(['/dragonbed reserve 3 20']);
    f.say(line('seated', { phase: 6, dragonHp: 200 }));
    f.say(line('stand', { x: -3.5, y: 65, z: 1.5, walk: 9, expectedHead: 41 }));
    await after(250);
    expect(mocks.go).toHaveBeenCalledTimes(1);
    expect(mocks.go.mock.calls[0][1]).toMatchObject({ goals: [{ x: -4, y: 65, z: 1 }], range: 0.5 });
    f.say(line('bed', { n: 1, count: 3, dragonDamage: 44.25, playerDamage: 5.3, dragonHp: 155.7, playerHp: 14.7, phase: 6 }));
    f.say(line('bed', { n: 2, count: 3, dragonDamage: 53.5, playerDamage: 6.9, dragonHp: 102.2, playerHp: 13, phase: 4 }));
    f.say(line('bed', { n: 3, count: 3, dragonDamage: 54.9, playerDamage: 2.2, dragonHp: 47.3, playerHp: 11, phase: 6 }));
    f.say(line('burst_end', { reason: 'done', fired: 3, count: 3, dragonHp0: 200, dragonHp1: 47.3, playerHp0: 20, playerHp1: 11, playerDead: false, shots: [] }));
    const out = await run;
    expect(out.ok).toBe(true);
    expect(out.code).toBe('reserve_done');
    expect(out.progress).toEqual({ unit: 'item', done: 3, left: 0 });
    expect(out.text).toMatch(/撃った回数 3（予約は 3 回まで）/u);
    expect(out.text).toMatch(/1 発目（竜が座っている間に）: 竜の体力が 44.3 減って 155.7 になった。自分の傷は 5.3/u);
    expect(out.text).toMatch(/2 発目（竜が飛び立つ時に）/u);
    expect(out.text).toMatch(/教わった立ち位置へ歩いたのは 1 回/u);
    expect(out.text).not.toMatch(/→|phase|dragonbed|\{/u);
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(mocks.place).not.toHaveBeenCalled();
    expect(mocks.burst).not.toHaveBeenCalled();
    expect(f.sent).toEqual(['/dragonbed reserve 3 20']); // it ended by itself: no cancel is sent
  });

  it('a booking that is taken back cancels at the MOD too', async () => {
    const f = fixture((command, say) => { if (command.startsWith('/dragonbed reserve')) say(line('reserved', { count: 2, seconds: 30 })); });
    const run = bedReserve(f.ctx as any, { count: 2, seconds: 30 });
    await after(80);
    expect(cancelBedReserve(f.bot).text).toMatch(/取り消した/u);
    const out = await run;
    expect(out.code).toBe('reserve_cancelled');
    expect(f.sent).toEqual(['/dragonbed reserve 2 30', '/dragonbed cancel']);
  });

  it('a MOD that ends the booking by the dragon falling or the body dying says so, and a death is not ok', async () => {
    const f = fixture((command, say) => { if (command.startsWith('/dragonbed reserve')) say(line('reserved', {})); });
    const run = bedReserve(f.ctx as any, { count: 2, seconds: 30 });
    await after(80);
    f.say(line('burst_end', { reason: 'player_dead', fired: 1, dragonHp0: 200, dragonHp1: 150, playerDead: true }));
    const out = await run;
    expect(out.ok).toBe(false);
    expect(out.text).toMatch(/体が死んだので終わった/u);
    expect(out.progress).toEqual({ unit: 'item', done: 1, left: 1 });
  });

  it('lines of another booking (an older id) are let go', async () => {
    const f = fixture((command, say) => { if (command.startsWith('/dragonbed reserve')) say(line('reserved', {}, 5)); });
    const run = bedReserve(f.ctx as any, { count: 2, seconds: 30 });
    await after(80);
    f.say(line('bed', { n: 1, dragonDamage: 40, playerDamage: 1, dragonHp: 160, playerHp: 19, phase: 6 }, 4));
    f.say(line('burst_end', { reason: 'done', fired: 0, dragonHp0: 200, dragonHp1: 200 }, 5));
    const out = await run;
    expect(out.text).toMatch(/撃った回数 0/u);
    expect(out.text).not.toMatch(/1 発目/u);
  });
});

describe('a server without the MOD', () => {
  it('answers "Unknown or incomplete command": the body goes on the way it did (it waits for the dragon itself), and asks no more for a while', async () => {
    const f = fixture((command, say) => { if (command.startsWith('/dragonbed')) say('Unknown or incomplete command, see below for error'); });
    const out = await bedReserve(f.ctx as any, { count: 2, seconds: 1 });
    expect(f.sent).toEqual(['/dragonbed reserve 2 1']);
    expect(out.code).toBe('reserve_time_limit');
    expect(out.text).toMatch(/竜が降りて来る場面は無かった/u);
    expect(f.progress.mock.calls.map(call => String(call[0])).join('\n')).toMatch(/サーバー側の仕掛けは入っていない/u);
    expect(modMayBePresent(f.bot)).toBe(false);
    await bedReserve(f.ctx as any, { count: 2, seconds: 1 });
    expect(f.sent).toEqual(['/dragonbed reserve 2 1']);
  });

  it('a MOD that refuses is not used either, and the reason is said', async () => {
    const f = fixture((command, say) => { if (command.startsWith('/dragonbed')) say(line('reserve_refused', { reason: 'プレイヤーがいない' })); });
    const out = await bedReserve(f.ctx as any, { count: 2, seconds: 1 });
    expect(out.text).toMatch(/竜が降りて来る場面は無かった/u);
    expect(f.progress.mock.calls.map(call => String(call[0])).join('\n')).toMatch(/予約を断った（プレイヤーがいない）/u);
  });
});
