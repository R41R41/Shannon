import { describe, expect, it } from 'vitest';
import { forgetLob, landedIn, noteLobLanding, shiftFor, type LobAim } from '../../src/services/minebot/utils/primitives/lobDraw.js';

// 曲射の「撃った矢を見て次の 1 本を直す」。矢 1 本はばらつき（約 0.4 マス）で動くので、2 本以上が同じ向きにずれた時だけ狙いを動かす。
const cell = { x: 29, y: -1, z: 0 };
const eyes = { x: 0.5, y: 1.52, z: 0.5 };
const goal = { x: 29.5, y: 0, z: 0.5 };
const aimWith = (shift = { x: 0, z: 0 }) => ({ goal, cell, eyes, shift, plan: {} as never }) as LobAim;

describe('lob feedback: the next arrow is aimed from where the last ones came down', () => {
  it('one arrow moves nothing (the scatter is as large as its miss)', () => {
    const bot = {};
    expect(noteLobLanding(bot, aimWith(), { x: 31, z: 0.5 }, true)).toEqual({ x: 0, z: 0 });
  });

  it('two arrows that both fell 1.5 short move the aim 1.5 on', () => {
    const bot = {};
    noteLobLanding(bot, aimWith(), { x: 28, z: 0.4 }, true);
    const shift = noteLobLanding(bot, aimWith(), { x: 28.1, z: 0.6 }, true);
    expect(shift.x).toBeCloseTo(1.45, 1);
    expect(Math.abs(shift.z)).toBeLessThan(0.1);
    expect(shiftFor(bot, eyes, cell)).toEqual(shift);
  });

  it('two arrows that fell on either side of the cell move nothing', () => {
    const bot = {};
    noteLobLanding(bot, aimWith(), { x: 28.6, z: 0.5 }, true);
    expect(noteLobLanding(bot, aimWith(), { x: 30.4, z: 0.5 }, true)).toEqual({ x: 0, z: 0 });
  });

  it('a draw that was not as planned teaches nothing', () => {
    const bot = {};
    noteLobLanding(bot, aimWith(), { x: 24, z: 0.5 }, false);
    expect(noteLobLanding(bot, aimWith(), { x: 24, z: 0.5 }, false)).toEqual({ x: 0, z: 0 });
  });

  it('the lean is read against the aim the arrow was shot at: once the shift lands them on the cell it stays where it is', () => {
    const bot = {};
    noteLobLanding(bot, aimWith(), { x: 28, z: 0.5 }, true);
    const first = noteLobLanding(bot, aimWith(), { x: 28, z: 0.5 }, true);
    // The two arrows shot at the moved aim come down on the cell: each still fell 1.5 short of the point it was aimed at (the same lean), so the shift is not changed.
    noteLobLanding(bot, aimWith(first), { x: 29.5, z: 0.5 }, true);
    const second = noteLobLanding(bot, aimWith(first), { x: 29.5, z: 0.5 }, true);
    expect(second.x).toBeCloseTo(first.x, 1);
  });

  it('a different place or cell forgets what was learned', () => {
    const bot = {};
    noteLobLanding(bot, aimWith(), { x: 28, z: 0.5 }, true);
    noteLobLanding(bot, aimWith(), { x: 28, z: 0.5 }, true);
    expect(shiftFor(bot, { x: 5.5, y: 1.52, z: 0.5 }, cell)).toEqual({ x: 0, z: 0 });
    forgetLob(bot);
    expect(shiftFor(bot, eyes, cell)).toEqual({ x: 0, z: 0 });
  });

  it('a landing inside the cell (the arrow rests just above the top face) is a hit', () => {
    expect(landedIn(cell, { x: 29.4, y: 0.05, z: 0.6 })).toBe(true);
    expect(landedIn(cell, { x: 30.1, y: 0.05, z: 0.6 })).toBe(false);
    expect(landedIn(cell, { x: 29.4, y: -3, z: 0.6 })).toBe(false);
  });
});
